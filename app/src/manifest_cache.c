#include "manifest_cache.h"

#include "app.h"

#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>

#define MANIFEST_LIMIT 20000
#define MANIFEST_MAX_DEPTH 24
#define MANIFEST_MAX_BYTES (16 * 1024 * 1024)
#define DEVICE_ID_FILE APP_DATA_ROOT "/device_id"

typedef struct {
    char *data;
    size_t length;
    size_t capacity;
    bool failed;
} mc_buffer;

static pthread_mutex_t cache_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t build_cond = PTHREAD_COND_INITIALIZER;

static manifest_snapshot_t *current_snapshot;
static char device_id[32];
static char last_root[PATH_MAX];
static char last_card_id[32];
static uint64_t current_revision;
static uint64_t last_build_ms;
static uint64_t cache_hits;
static uint64_t cache_misses;
static bool dirty = true;
static bool building;
static bool initialized;

static uint64_t monotonic_ms64(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)(now.tv_nsec / 1000000L);
}

static uint64_t realtime_ms64(void)
{
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)(now.tv_nsec / 1000000L);
}

static void mc_reserve(mc_buffer *buffer, size_t extra)
{
    if (buffer->failed || buffer->length + extra <= buffer->capacity)
        return;
    if (buffer->length + extra > MANIFEST_MAX_BYTES) {
        buffer->failed = true;
        return;
    }
    size_t capacity = buffer->capacity ? buffer->capacity : 8192;
    while (capacity < buffer->length + extra) {
        if (capacity > MANIFEST_MAX_BYTES / 2) {
            capacity = MANIFEST_MAX_BYTES;
            break;
        }
        capacity *= 2;
    }
    if (buffer->length + extra > capacity) {
        buffer->failed = true;
        return;
    }
    char *grown = realloc(buffer->data, capacity);
    if (!grown) {
        buffer->failed = true;
        return;
    }
    buffer->data = grown;
    buffer->capacity = capacity;
}

static void mc_append(mc_buffer *buffer, const char *text, size_t length)
{
    mc_reserve(buffer, length + 1);
    if (buffer->failed)
        return;
    memcpy(buffer->data + buffer->length, text, length);
    buffer->length += length;
    buffer->data[buffer->length] = '\0';
}

static void mc_string(mc_buffer *buffer, const char *text)
{
    mc_append(buffer, text, strlen(text));
}

static void mc_printf(mc_buffer *buffer, const char *format, ...)
{
    char piece[1024];
    va_list args;
    va_start(args, format);
    int written = vsnprintf(piece, sizeof(piece), format, args);
    va_end(args);
    if (written <= 0)
        return;
    size_t len = (size_t)written >= sizeof(piece) ? sizeof(piece) - 1 : (size_t)written;
    mc_append(buffer, piece, len);
}

static void mc_json_escaped(mc_buffer *buffer, const char *s)
{
    const unsigned char *p = (const unsigned char *)s;
    while (*p) {
        const unsigned char *start = p;
        while (*p && *p != '"' && *p != '\\' && *p >= 0x20)
            ++p;
        if (p > start)
            mc_append(buffer, (const char *)start, (size_t)(p - start));
        if (!*p)
            break;
        if (*p == '"' || *p == '\\')
            mc_printf(buffer, "\\%c", *p);
        else
            mc_printf(buffer, "\\u%04X", *p);
        ++p;
    }
}

static bool is_playable_audio(const char *name)
{
    const char *dot = strrchr(name, '.');
    if (!dot)
        return false;
    static const char *exts[] = {
        ".mp3", ".flac", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".wav", NULL
    };
    for (int i = 0; exts[i]; ++i) {
        if (strcasecmp(dot, exts[i]) == 0)
            return true;
    }
    return false;
}

static void load_or_create_device_id(void)
{
    if (device_id[0])
        return;
#ifndef _WIN32
    FILE *file = fopen(DEVICE_ID_FILE, "r");
    if (file) {
        if (fgets(device_id, sizeof(device_id), file)) {
            device_id[strcspn(device_id, "\r\n")] = '\0';
        }
        fclose(file);
    }
    if (device_id[0])
        return;
#endif
    unsigned char raw[4] = {0};
    bool got = false;
    FILE *urandom = fopen("/dev/urandom", "rb");
    if (urandom) {
        got = fread(raw, 1, sizeof(raw), urandom) == sizeof(raw);
        fclose(urandom);
    }
    if (!got) {
        unsigned seed = (unsigned)time(NULL) ^ (unsigned)getpid();
        raw[0] = (unsigned char)(seed >> 24);
        raw[1] = (unsigned char)(seed >> 16);
        raw[2] = (unsigned char)(seed >> 8);
        raw[3] = (unsigned char)seed;
    }
    snprintf(device_id, sizeof(device_id), "disc-%02x%02x%02x%02x",
             raw[0], raw[1], raw[2], raw[3]);
#ifndef _WIN32
    mkdir(APP_DATA_ROOT, 0755);
    file = fopen(DEVICE_ID_FILE, "w");
    if (file) {
        fprintf(file, "%s\n", device_id);
        fclose(file);
    }
#endif
}

static void compute_card_id(const char *root, char *out, size_t out_size)
{
    struct stat st;
    unsigned long long fsid = 0;
    unsigned long long blocks = 0;
    unsigned long long ino = 0;
#ifndef _WIN32
    struct statvfs vfs;
    if (statvfs(root, &vfs) == 0) {
        fsid = (unsigned long long)vfs.f_fsid;
        blocks = (unsigned long long)vfs.f_blocks;
    }
#endif
    if (stat(root, &st) == 0)
        ino = (unsigned long long)st.st_ino;
    /* Simple 64-bit FNV-1a hash of filesystem metadata + root path. */
    uint64_t hash = 14695981039346656037ULL;
    const unsigned char *p = (const unsigned char *)root;
    while (*p) {
        hash ^= *p++;
        hash *= 1099511628211ULL;
    }
    hash ^= fsid;
    hash *= 1099511628211ULL;
    hash ^= blocks;
    hash *= 1099511628211ULL;
    hash ^= ino;
    hash *= 1099511628211ULL;
    snprintf(out, out_size, "card-%08x", (unsigned)(hash ^ (hash >> 32)));
}

static void walk_dir(mc_buffer *entries, const char *full_dir, const char *vdir,
                     int depth, size_t *entry_count, size_t *track_count,
                     bool *truncated)
{
    DIR *dir = opendir(full_dir);
    if (!dir)
        return;
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        if (*truncated || entries->failed)
            break;
        if (entry->d_name[0] == '.' ||
            strcmp(entry->d_name, "System Volume Information") == 0)
            continue;
        char full[PATH_MAX];
        char vpath[PATH_MAX];
        if (snprintf(full, sizeof(full), "%s/%s", full_dir, entry->d_name) >=
                (int)sizeof(full) ||
            snprintf(vpath, sizeof(vpath), "%s/%s", vdir, entry->d_name) >=
                (int)sizeof(vpath))
            continue;
        struct stat info;
        if (lstat(full, &info) != 0 || (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode)))
            continue;
        if (*entry_count >= MANIFEST_LIMIT) {
            *truncated = true;
            break;
        }
        bool is_dir = S_ISDIR(info.st_mode);
        ++*entry_count;
        if (!is_dir && is_playable_audio(entry->d_name))
            ++*track_count;
        mc_string(entries, *entry_count > 1 ? ",{" : "{");
        mc_string(entries, "\"name\":\"");
        mc_json_escaped(entries, entry->d_name);
        mc_string(entries, "\",\"path\":\"");
        mc_json_escaped(entries, vpath);
        mc_printf(entries, "\",\"is_dir\":%d,\"size\":%lld,\"mtime\":%lld}",
                  is_dir ? 1 : 0, (long long)info.st_size,
                  (long long)info.st_mtime);
        if (is_dir && depth + 1 < MANIFEST_MAX_DEPTH)
            walk_dir(entries, full, vpath, depth + 1, entry_count, track_count,
                     truncated);
    }
    closedir(dir);
}

static void release_locked(manifest_snapshot_t *snapshot)
{
    if (!snapshot)
        return;
    --snapshot->refcount;
    if (snapshot->refcount <= 0) {
        free(snapshot->data);
        free(snapshot);
    }
}

void manifest_cache_init(void)
{
    pthread_mutex_lock(&cache_lock);
    if (!initialized) {
        load_or_create_device_id();
        initialized = true;
    }
    pthread_mutex_unlock(&cache_lock);
}

const char *manifest_cache_device_id(void)
{
    pthread_mutex_lock(&cache_lock);
    load_or_create_device_id();
    const char *id = device_id;
    pthread_mutex_unlock(&cache_lock);
    return id;
}

void manifest_cache_invalidate(void)
{
    pthread_mutex_lock(&cache_lock);
    dirty = true;
    ++current_revision;
    pthread_mutex_unlock(&cache_lock);
}

manifest_snapshot_t *manifest_cache_get(const char *root, bool force_rebuild)
{
    if (!root || !root[0])
        return NULL;

    char card_id[32];
    compute_card_id(root, card_id, sizeof(card_id));

    pthread_mutex_lock(&cache_lock);
    if (!initialized) {
        load_or_create_device_id();
        initialized = true;
    }

    /* Detect root change or TF-card swap automatically. */
    bool card_changed = strcmp(last_root, root) != 0 ||
                        strcmp(last_card_id, card_id) != 0;
    if (card_changed) {
        snprintf(last_root, sizeof(last_root), "%s", root);
        snprintf(last_card_id, sizeof(last_card_id), "%s", card_id);
        dirty = true;
        ++current_revision;
    }

    if (!force_rebuild && !dirty && current_snapshot) {
        manifest_snapshot_t *snap = current_snapshot;
        ++snap->refcount;
        ++cache_hits;
        pthread_mutex_unlock(&cache_lock);
        return snap;
    }

    while (building) {
        pthread_cond_wait(&build_cond, &cache_lock);
        if (!force_rebuild && !dirty && current_snapshot) {
            manifest_snapshot_t *snap = current_snapshot;
            ++snap->refcount;
            ++cache_hits;
            pthread_mutex_unlock(&cache_lock);
            return snap;
        }
    }

    building = true;
    ++cache_misses;
    uint64_t target_revision = current_revision ? current_revision : 1;
    if (current_revision == 0 || force_rebuild)
        target_revision = ++current_revision;
    char dev_copy[32];
    snprintf(dev_copy, sizeof(dev_copy), "%s", device_id);
    pthread_mutex_unlock(&cache_lock);

    /* Perform the filesystem walk outside the lock so status queries stay instant. */
    uint64_t start_ms = monotonic_ms64();
    mc_buffer entries = {0};
    size_t entry_count = 0;
    size_t track_count = 0;
    bool truncated = false;
    walk_dir(&entries, root, "", 0, &entry_count, &track_count, &truncated);

    mc_buffer out = {0};
    char etag[64];
    snprintf(etag, sizeof(etag), "\"%s-%llu\"", card_id,
             (unsigned long long)target_revision);
    mc_printf(&out,
              "{\"root\":\"/\",\"deviceId\":\"%s\",\"cardId\":\"%s\","
              "\"revision\":\"%llu\",\"tracks\":%zu,\"truncated\":%s,\"entries\":[",
              dev_copy, card_id, (unsigned long long)target_revision,
              track_count, truncated ? "true" : "false");
    if (entries.data && !entries.failed)
        mc_append(&out, entries.data, entries.length);
    mc_string(&out, "]}");
    free(entries.data);
    uint64_t elapsed_ms = monotonic_ms64() - start_ms;

    manifest_snapshot_t *built = NULL;
    if (!out.failed && out.data) {
        built = calloc(1, sizeof(*built));
        if (built) {
            built->data = out.data;
            built->length = out.length;
            built->revision = target_revision;
            built->updated_at_ms = realtime_ms64();
            built->build_ms = elapsed_ms;
            built->entry_count = entry_count;
            built->track_count = track_count;
            built->truncated = truncated;
            snprintf(built->device_id, sizeof(built->device_id), "%s", dev_copy);
            snprintf(built->card_id, sizeof(built->card_id), "%s", card_id);
            snprintf(built->etag, sizeof(built->etag), "%s", etag);
            built->refcount = 1; /* owned by current_snapshot */
        } else {
            free(out.data);
        }
    } else {
        free(out.data);
    }

    pthread_mutex_lock(&cache_lock);
    building = false;
    last_build_ms = elapsed_ms;
    if (built) {
        release_locked(current_snapshot);
        current_snapshot = built;
        if (current_revision == target_revision)
            dirty = false;
        ++built->refcount; /* caller's ref */
    }
    pthread_cond_broadcast(&build_cond);
    pthread_mutex_unlock(&cache_lock);
    return built;
}

void manifest_snapshot_release(manifest_snapshot_t *snapshot)
{
    if (!snapshot)
        return;
    pthread_mutex_lock(&cache_lock);
    release_locked(snapshot);
    pthread_mutex_unlock(&cache_lock);
}

void manifest_cache_status(const char *root, manifest_status_t *out)
{
    if (!out)
        return;
    memset(out, 0, sizeof(*out));
    char card_id[32] = {0};
    if (root && root[0])
        compute_card_id(root, card_id, sizeof(card_id));

    pthread_mutex_lock(&cache_lock);
    if (!initialized) {
        load_or_create_device_id();
        initialized = true;
    }
    if (card_id[0] && last_card_id[0] && strcmp(last_card_id, card_id) != 0) {
        snprintf(last_root, sizeof(last_root), "%s", root);
        snprintf(last_card_id, sizeof(last_card_id), "%s", card_id);
        dirty = true;
        ++current_revision;
    }
    snprintf(out->device_id, sizeof(out->device_id), "%s", device_id);
    snprintf(out->card_id, sizeof(out->card_id), "%s",
             card_id[0] ? card_id : last_card_id);
    out->revision = current_revision;
    out->dirty = dirty;
    out->building = building;
    out->last_build_ms = last_build_ms;
    out->cache_hits = cache_hits;
    out->cache_misses = cache_misses;
    if (current_snapshot) {
        out->cached = true;
        out->updated_at_ms = current_snapshot->updated_at_ms;
        out->entry_count = current_snapshot->entry_count;
        out->track_count = current_snapshot->track_count;
        out->truncated = current_snapshot->truncated;
        snprintf(out->etag, sizeof(out->etag), "%s", current_snapshot->etag);
    } else if (out->card_id[0] && current_revision > 0) {
        snprintf(out->etag, sizeof(out->etag), "\"%s-%llu\"", out->card_id,
                 (unsigned long long)current_revision);
    }
    pthread_mutex_unlock(&cache_lock);
}
