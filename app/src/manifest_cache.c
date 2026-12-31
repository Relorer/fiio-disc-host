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
#define MC_JOURNAL_MAX 512

typedef struct {
    char *data;
    size_t length;
    size_t capacity;
    bool failed;
} mc_buffer;

typedef struct mc_dir mc_dir;

typedef struct {
    char *name;
    bool is_dir;
    long long size;
    long long mtime;
    mc_dir *child;
} mc_entry;

struct mc_dir {
    char *path;
    int depth;
    mc_entry *children;
    size_t count;
    size_t capacity;
    bool complete;
};

typedef struct {
    mc_dir *root;
    size_t total_entries;
    bool truncated;
    uint64_t applied_seq;
} mc_index;

typedef struct {
    uint64_t seq;
    char *vpath;
    char *second_vpath;
} mc_journal_rec;

typedef struct {
    char *name;
    bool is_dir;
    long long size;
    long long mtime;
} mc_fresh_entry;

typedef struct {
    char **items;
    size_t count;
    size_t capacity;
} mc_strlist;

/* Heap-allocated path scratch space so recursive walk/render frames keep
 * small stacks even on the Host's 192 KiB Linux worker stacks. */
typedef struct {
    char *a;
    char *b;
    char *c;
    char *d;
} mc_paths;

typedef struct {
    const char *name;
    size_t index;
} mc_name_ref;

static pthread_mutex_t cache_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t stats_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t build_cond = PTHREAD_COND_INITIALIZER;

static manifest_snapshot_t *current_snapshot;
static mc_index *current_index;
static char device_id[32];
static char last_root[PATH_MAX];
static char last_card_id[32];
static uint64_t current_revision;
static uint64_t last_build_ms;
static uint64_t cache_hits;
static uint64_t cache_misses;
static uint64_t event_seq;
static uint64_t full_required_seq;
static uint64_t full_builds;
static uint64_t incremental_builds;
static uint64_t directory_scans;
static mc_journal_rec journal[MC_JOURNAL_MAX];
static size_t journal_count;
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

static void mc_note_directory_scan(void)
{
    pthread_mutex_lock(&stats_lock);
    ++directory_scans;
    pthread_mutex_unlock(&stats_lock);
}

static uint64_t mc_read_directory_scans(void)
{
    pthread_mutex_lock(&stats_lock);
    uint64_t value = directory_scans;
    pthread_mutex_unlock(&stats_lock);
    return value;
}

static bool mc_paths_init(mc_paths *paths)
{
    memset(paths, 0, sizeof(*paths));
    paths->a = malloc(PATH_MAX);
    paths->b = malloc(PATH_MAX);
    paths->c = malloc(PATH_MAX);
    paths->d = malloc(PATH_MAX);
    if (!paths->a || !paths->b || !paths->c || !paths->d) {
        free(paths->a);
        free(paths->b);
        free(paths->c);
        free(paths->d);
        memset(paths, 0, sizeof(*paths));
        return false;
    }
    return true;
}

static void mc_paths_free(mc_paths *paths)
{
    free(paths->a);
    free(paths->b);
    free(paths->c);
    free(paths->d);
    memset(paths, 0, sizeof(*paths));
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

/* ------------------------------------------------------------------ */
/* Path and string helpers                                             */
/* ------------------------------------------------------------------ */

static bool mc_full_path(const char *root, const char *vpath, char *out, size_t out_size)
{
    if (!root || !vpath || !out || out_size == 0)
        return false;
    int written;
    if (strcmp(vpath, "/") == 0) {
        written = snprintf(out, out_size, "%s", root);
    } else {
        size_t rlen = strlen(root);
        if (rlen && root[rlen - 1] == '/')
            written = snprintf(out, out_size, "%.*s%s", (int)(rlen - 1), root, vpath);
        else
            written = snprintf(out, out_size, "%s%s", root, vpath);
    }
    return written >= 0 && (size_t)written < out_size;
}

static bool mc_child_vpath(const char *parent, const char *name, char *out, size_t out_size)
{
    int written;
    if (strcmp(parent, "/") == 0)
        written = snprintf(out, out_size, "/%s", name);
    else
        written = snprintf(out, out_size, "%s/%s", parent, name);
    return written >= 0 && (size_t)written < out_size;
}

static bool mc_parent_path(const char *vpath, char *parent, size_t parent_size,
                           const char **name, size_t *name_len)
{
    if (!vpath || vpath[0] != '/' || vpath[1] == '\0')
        return false;
    const char *slash = strrchr(vpath, '/');
    if (!slash || slash[1] == '\0')
        return false;
    *name = slash + 1;
    *name_len = strlen(*name);
    if (slash == vpath) {
        if (parent_size < 2)
            return false;
        parent[0] = '/';
        parent[1] = '\0';
        return true;
    }
    size_t length = (size_t)(slash - vpath);
    if (length + 1 > parent_size)
        return false;
    memcpy(parent, vpath, length);
    parent[length] = '\0';
    return true;
}

static int mc_vpath_depth(const char *vpath)
{
    if (!vpath || strcmp(vpath, "/") == 0)
        return 0;
    int depth = 0;
    for (const char *p = vpath; *p; ++p) {
        if (*p == '/')
            ++depth;
    }
    return depth;
}

static bool mc_valid_change_path(const char *path)
{
    if (!path || path[0] != '/' || path[1] == '\0')
        return false;
    size_t len = strlen(path);
    if (len >= PATH_MAX || path[len - 1] == '/')
        return false;
    const char *p = path + 1;
    while (*p) {
        const char *slash = strchr(p, '/');
        size_t seg = slash ? (size_t)(slash - p) : strlen(p);
        if (seg == 0)
            return false;
        if (seg == 1 && p[0] == '.')
            return false;
        if (seg == 2 && p[0] == '.' && p[1] == '.')
            return false;
        if (!slash)
            break;
        p = slash + 1;
        if (*p == '\0')
            return false;
    }
    return true;
}

/* ------------------------------------------------------------------ */
/* Index tree                                                          */
/* ------------------------------------------------------------------ */

static mc_dir *mc_dir_new(const char *path, int depth)
{
    mc_dir *dir = calloc(1, sizeof(*dir));
    if (!dir)
        return NULL;
    dir->path = strdup(path);
    if (!dir->path) {
        free(dir);
        return NULL;
    }
    dir->depth = depth;
    return dir;
}

static mc_dir *mc_dir_new_child(const char *parent_path, const char *name, int depth)
{
    size_t plen = strlen(parent_path);
    size_t nlen = strlen(name);
    bool parent_is_root = strcmp(parent_path, "/") == 0;
    size_t need = (parent_is_root ? 1 : plen + 1) + nlen + 1;
    if (need > PATH_MAX)
        return NULL;
    char *path = malloc(need);
    if (!path)
        return NULL;
    if (parent_is_root) {
        path[0] = '/';
        memcpy(path + 1, name, nlen + 1);
    } else {
        memcpy(path, parent_path, plen);
        path[plen] = '/';
        memcpy(path + plen + 1, name, nlen + 1);
    }
    mc_dir *dir = calloc(1, sizeof(*dir));
    if (!dir) {
        free(path);
        return NULL;
    }
    dir->path = path;
    dir->depth = depth;
    return dir;
}

static void mc_dir_free(mc_dir *dir);

static void mc_entry_free(mc_entry *entry)
{
    if (!entry)
        return;
    free(entry->name);
    entry->name = NULL;
    if (entry->child) {
        mc_dir *child = entry->child;
        entry->child = NULL;
        mc_dir_free(child);
    }
}

static void mc_dir_free(mc_dir *dir)
{
    if (!dir)
        return;
    for (size_t i = 0; i < dir->count; ++i)
        mc_entry_free(&dir->children[i]);
    free(dir->children);
    free(dir->path);
    free(dir);
}

static void mc_index_free(mc_index *index)
{
    if (!index)
        return;
    mc_dir_free(index->root);
    free(index);
}

static size_t mc_dir_count(const mc_dir *dir)
{
    if (!dir)
        return 0;
    size_t count = dir->count;
    for (size_t i = 0; i < dir->count; ++i) {
        if (dir->children[i].is_dir && dir->children[i].child)
            count += mc_dir_count(dir->children[i].child);
    }
    return count;
}

static mc_entry *mc_find_child_len(mc_dir *dir, const char *name, size_t name_len)
{
    for (size_t i = 0; i < dir->count; ++i) {
        mc_entry *entry = &dir->children[i];
        if (strlen(entry->name) == name_len &&
            memcmp(entry->name, name, name_len) == 0)
            return entry;
    }
    return NULL;
}

static int mc_name_ref_compare(const void *a, const void *b)
{
    const mc_name_ref *ra = a;
    const mc_name_ref *rb = b;
    return strcmp(ra->name, rb->name);
}

static size_t mc_name_ref_lookup(const mc_name_ref *refs, size_t count,
                                 const char *name)
{
    size_t low = 0;
    size_t high = count;
    while (low < high) {
        size_t mid = low + (high - low) / 2;
        int cmp = strcmp(refs[mid].name, name);
        if (cmp < 0)
            low = mid + 1;
        else if (cmp > 0)
            high = mid;
        else
            return refs[mid].index;
    }
    return SIZE_MAX;
}

static mc_dir *mc_find_dir(mc_dir *root, const char *vpath)
{
    if (!root || !vpath || vpath[0] != '/')
        return NULL;
    if (strcmp(vpath, "/") == 0)
        return root;
    mc_dir *dir = root;
    const char *p = vpath + 1;
    while (*p) {
        const char *slash = strchr(p, '/');
        size_t len = slash ? (size_t)(slash - p) : strlen(p);
        mc_entry *entry = mc_find_child_len(dir, p, len);
        if (!entry || !entry->is_dir || !entry->child)
            return NULL;
        dir = entry->child;
        if (!slash)
            break;
        p = slash + 1;
    }
    return dir;
}

static bool mc_dir_append(mc_dir *dir, const char *name, size_t name_len,
                          bool is_dir, long long size, long long mtime)
{
    if (dir->count == dir->capacity) {
        size_t capacity = dir->capacity ? dir->capacity * 2 : 16;
        mc_entry *grown = realloc(dir->children, capacity * sizeof(*grown));
        if (!grown)
            return false;
        dir->children = grown;
        dir->capacity = capacity;
    }
    mc_entry *entry = &dir->children[dir->count];
    memset(entry, 0, sizeof(*entry));
    entry->name = malloc(name_len + 1);
    if (!entry->name)
        return false;
    memcpy(entry->name, name, name_len);
    entry->name[name_len] = '\0';
    entry->is_dir = is_dir;
    entry->size = size;
    entry->mtime = mtime;
    entry->child = NULL;
    ++dir->count;
    return true;
}

/* Fill a directory chunk from the filesystem. In strict mode any listing or
 * metadata error returns false so the caller can fall back to a full walk. In
 * non-strict mode (the full walk) entries are skipped on errors and the global
 * entry limit sets index->truncated, matching the historical manifest. */
static bool mc_walk_dir(mc_index *index, const char *root, mc_dir *dir,
                        bool strict, mc_paths *paths)
{
    if (!mc_full_path(root, dir->path, paths->b, PATH_MAX)) {
        dir->complete = false;
        return !strict;
    }
    mc_note_directory_scan();
    DIR *d = opendir(paths->b);
    if (!d) {
        dir->complete = false;
        return !strict;
    }
    struct dirent *entry;
    bool failed = false;
    bool read_error = false;
    for (;;) {
        if (index->truncated && !strict)
            break;
        errno = 0;
        entry = readdir(d);
        if (!entry) {
            if (errno != 0)
                read_error = true;
            break;
        }
        if (entry->d_name[0] == '.' ||
            strcmp(entry->d_name, "System Volume Information") == 0)
            continue;
        if (!mc_child_vpath(dir->path, entry->d_name, paths->a, PATH_MAX) ||
            !mc_full_path(root, paths->a, paths->b, PATH_MAX))
            continue;
        struct stat info;
        if (lstat(paths->b, &info) != 0) {
            if (strict) {
                failed = true;
                break;
            }
            continue;
        }
        if (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode))
            continue;
        if (strict) {
            if (index->total_entries >= MANIFEST_LIMIT) {
                failed = true;
                break;
            }
        } else if (index->total_entries >= MANIFEST_LIMIT) {
            index->truncated = true;
            break;
        }
        bool is_dir = S_ISDIR(info.st_mode);
        if (!mc_dir_append(dir, entry->d_name, strlen(entry->d_name), is_dir,
                           (long long)info.st_size, (long long)info.st_mtime)) {
            failed = true;
            break;
        }
        ++index->total_entries;
        mc_entry *added = &dir->children[dir->count - 1];
        if (is_dir && dir->depth + 1 < MANIFEST_MAX_DEPTH) {
            mc_dir *child = mc_dir_new(paths->a, dir->depth + 1);
            if (!child) {
                failed = true;
                break;
            }
            added->child = child;
            if (!mc_walk_dir(index, root, child, strict, paths)) {
                failed = true;
                break;
            }
        }
    }
    if (closedir(d) != 0)
        read_error = true;
    if (read_error || failed)
        return false;
    if (!index->truncated)
        dir->complete = true;
    return true;
}

static bool mc_index_full_build(const char *root, mc_index *index)
{
    index->root = mc_dir_new("/", 0);
    if (!index->root)
        return false;
    mc_paths paths;
    if (!mc_paths_init(&paths))
        return false;
    bool ok = mc_walk_dir(index, root, index->root, false, &paths);
    mc_paths_free(&paths);
    return ok;
}

/* Replace the contents of a directory chunk with a fresh strict walk of just
 * that subtree. Used for changed/create/move/copy directory paths. */
static bool mc_rescan_dir(mc_index *index, const char *root, mc_dir *dir,
                          mc_paths *paths)
{
    size_t old_count = mc_dir_count(dir);
    index->total_entries -= old_count;
    for (size_t i = 0; i < dir->count; ++i)
        mc_entry_free(&dir->children[i]);
    free(dir->children);
    dir->children = NULL;
    dir->count = 0;
    dir->capacity = 0;
    dir->complete = false;
    return mc_walk_dir(index, root, dir, true, paths);
}

/* Re-read one directory's immediate entries, keeping already-scanned child
 * directory subtrees for unchanged directories. Matching uses a sorted name
 * index so a flat 20k folder stays O(n log n) instead of O(n squared). */
static bool mc_refresh_listing(mc_index *index, const char *root, mc_dir *dir,
                               mc_paths *paths)
{
    if (!mc_full_path(root, dir->path, paths->b, PATH_MAX))
        return false;
    mc_note_directory_scan();
    DIR *d = opendir(paths->b);
    if (!d)
        return false;

    mc_fresh_entry *fresh = NULL;
    size_t fresh_count = 0;
    size_t fresh_capacity = 0;
    bool failed = false;
    bool read_error = false;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(d);
        if (!entry) {
            if (errno != 0)
                read_error = true;
            break;
        }
        if (entry->d_name[0] == '.' ||
            strcmp(entry->d_name, "System Volume Information") == 0)
            continue;
        if (!mc_child_vpath(dir->path, entry->d_name, paths->a, PATH_MAX) ||
            !mc_full_path(root, paths->a, paths->b, PATH_MAX))
            continue;
        struct stat info;
        if (lstat(paths->b, &info) != 0) {
            failed = true;
            break;
        }
        if (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode))
            continue;
        if (fresh_count >= MANIFEST_LIMIT) {
            failed = true;
            break;
        }
        if (fresh_count == fresh_capacity) {
            size_t capacity = fresh_capacity ? fresh_capacity * 2 : 32;
            if (capacity > MANIFEST_LIMIT)
                capacity = MANIFEST_LIMIT;
            mc_fresh_entry *grown = realloc(fresh, capacity * sizeof(*grown));
            if (!grown) {
                failed = true;
                break;
            }
            fresh = grown;
            fresh_capacity = capacity;
        }
        char *name = strdup(entry->d_name);
        if (!name) {
            failed = true;
            break;
        }
        mc_fresh_entry *item = &fresh[fresh_count++];
        item->name = name;
        item->is_dir = S_ISDIR(info.st_mode);
        item->size = (long long)info.st_size;
        item->mtime = (long long)info.st_mtime;
    }
    if (closedir(d) != 0)
        read_error = true;
    if (failed || read_error) {
        for (size_t i = 0; i < fresh_count; ++i)
            free(fresh[i].name);
        free(fresh);
        return false;
    }

    mc_entry *new_children = NULL;
    bool *old_used = NULL;
    mc_name_ref *old_refs = NULL;
    if (fresh_count > 0) {
        new_children = calloc(fresh_count, sizeof(*new_children));
        if (!new_children)
            failed = true;
    }
    if (!failed && dir->count > 0) {
        old_used = calloc(dir->count, sizeof(*old_used));
        old_refs = calloc(dir->count, sizeof(*old_refs));
        if (!old_used || !old_refs)
            failed = true;
    }
    if (failed) {
        free(new_children);
        free(old_used);
        free(old_refs);
        for (size_t i = 0; i < fresh_count; ++i)
            free(fresh[i].name);
        free(fresh);
        return false;
    }
    for (size_t j = 0; j < dir->count; ++j) {
        old_refs[j].name = dir->children[j].name;
        old_refs[j].index = j;
    }
    if (dir->count > 0)
        qsort(old_refs, dir->count, sizeof(*old_refs), mc_name_ref_compare);

    for (size_t i = 0; i < fresh_count; ++i) {
        mc_fresh_entry *item = &fresh[i];
        size_t matched = SIZE_MAX;
        if (old_refs) {
            size_t candidate = mc_name_ref_lookup(old_refs, dir->count, item->name);
            if (candidate != SIZE_MAX && !old_used[candidate])
                matched = candidate;
        }
        mc_entry *dest = &new_children[i];
        dest->name = item->name;
        item->name = NULL;
        dest->is_dir = item->is_dir;
        dest->size = item->size;
        dest->mtime = item->mtime;
        dest->child = NULL;
        if (matched != SIZE_MAX) {
            old_used[matched] = true;
            mc_entry *old = &dir->children[matched];
            if (old->is_dir != item->is_dir) {
                if (old->child) {
                    index->total_entries -= mc_dir_count(old->child);
                    mc_dir_free(old->child);
                    old->child = NULL;
                }
            } else if (item->is_dir) {
                dest->child = old->child;
                old->child = NULL;
            }
        } else {
            ++index->total_entries;
        }
    }
    for (size_t j = 0; j < dir->count; ++j) {
        if (!old_used[j]) {
            mc_entry *old = &dir->children[j];
            index->total_entries -= 1 + (old->child ? mc_dir_count(old->child) : 0);
            if (old->child) {
                mc_dir_free(old->child);
                old->child = NULL;
            }
        }
    }
    /* old_refs points at these names, so free them only after all lookups. */
    for (size_t j = 0; j < dir->count; ++j) {
        free(dir->children[j].name);
        dir->children[j].name = NULL;
    }
    free(old_refs);
    free(old_used);
    free(dir->children);
    dir->children = new_children;
    dir->count = fresh_count;
    dir->capacity = fresh_count;
    dir->complete = true;
    free(fresh);
    return index->total_entries <= MANIFEST_LIMIT;
}

/* ------------------------------------------------------------------ */
/* Snapshot rendering                                                  */
/* ------------------------------------------------------------------ */

typedef struct {
    mc_buffer *out;
    char *path;
    size_t length;
    size_t entry_count;
    size_t track_count;
    bool first;
} mc_render_ctx;

static void mc_render_dir(mc_render_ctx *ctx, const mc_dir *dir)
{
    for (size_t i = 0; i < dir->count; ++i) {
        if (ctx->out->failed)
            return;
        const mc_entry *entry = &dir->children[i];
        size_t old_length = ctx->length;
        size_t name_length = strlen(entry->name);
        if (old_length + 1 + name_length + 1 > PATH_MAX) {
            ctx->out->failed = true;
            return;
        }
        ctx->path[ctx->length++] = '/';
        memcpy(ctx->path + ctx->length, entry->name, name_length);
        ctx->length += name_length;
        ctx->path[ctx->length] = '\0';
        if (!ctx->first)
            mc_string(ctx->out, ",");
        ctx->first = false;
        mc_string(ctx->out, "{\"name\":\"");
        mc_json_escaped(ctx->out, entry->name);
        mc_string(ctx->out, "\",\"path\":\"");
        mc_json_escaped(ctx->out, ctx->path);
        mc_printf(ctx->out, "\",\"is_dir\":%d,\"size\":%lld,\"mtime\":%lld}",
                  entry->is_dir ? 1 : 0, entry->size, entry->mtime);
        ++ctx->entry_count;
        if (!entry->is_dir && is_playable_audio(entry->name))
            ++ctx->track_count;
        if (entry->is_dir && entry->child)
            mc_render_dir(ctx, entry->child);
        ctx->length = old_length;
        ctx->path[old_length] = '\0';
    }
}

static manifest_snapshot_t *mc_snapshot_build(const mc_index *index, const char *root,
                                              const char *dev_copy, const char *card_id,
                                              uint64_t target_revision)
{
    (void)root;
    mc_buffer entries = {0};
    mc_render_ctx ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.out = &entries;
    ctx.first = true;
    ctx.path = malloc(PATH_MAX);
    if (!ctx.path)
        return NULL;
    mc_render_dir(&ctx, index->root);
    size_t entry_count = ctx.entry_count;
    size_t track_count = ctx.track_count;
    free(ctx.path);
    if (entries.failed) {
        free(entries.data);
        return NULL;
    }

    char etag[64];
    snprintf(etag, sizeof(etag), "\"%s-%llu\"", card_id,
             (unsigned long long)target_revision);
    mc_buffer out = {0};
    mc_printf(&out,
              "{\"root\":\"/\",\"deviceId\":\"%s\",\"cardId\":\"%s\","
              "\"revision\":\"%llu\",\"tracks\":%zu,\"truncated\":%s,\"entries\":[",
              dev_copy, card_id, (unsigned long long)target_revision,
              track_count, index->truncated ? "true" : "false");
    if (entries.data && entries.length)
        mc_append(&out, entries.data, entries.length);
    mc_string(&out, "]}");
    free(entries.data);
    if (out.failed || !out.data) {
        free(out.data);
        return NULL;
    }

    manifest_snapshot_t *built = calloc(1, sizeof(*built));
    if (!built) {
        free(out.data);
        return NULL;
    }
    built->data = out.data;
    built->length = out.length;
    built->revision = target_revision;
    built->updated_at_ms = realtime_ms64();
    built->build_ms = 0; /* filled in by the caller after rendering */
    built->entry_count = entry_count;
    built->track_count = track_count;
    built->truncated = index->truncated;
    snprintf(built->device_id, sizeof(built->device_id), "%s", dev_copy);
    snprintf(built->card_id, sizeof(built->card_id), "%s", card_id);
    snprintf(built->etag, sizeof(built->etag), "%s", etag);
    built->refcount = 1; /* owned by current_snapshot once committed */
    return built;
}

/* ------------------------------------------------------------------ */
/* Incremental change application                                      */
/* ------------------------------------------------------------------ */

static bool mc_strlist_contains(const mc_strlist *list, const char *value)
{
    for (size_t i = 0; i < list->count; ++i) {
        if (strcmp(list->items[i], value) == 0)
            return true;
    }
    return false;
}

static bool mc_strlist_add(mc_strlist *list, const char *value)
{
    if (list->count == list->capacity) {
        size_t capacity = list->capacity ? list->capacity * 2 : 8;
        char **grown = realloc(list->items, capacity * sizeof(*grown));
        if (!grown)
            return false;
        list->items = grown;
        list->capacity = capacity;
    }
    char *copy = strdup(value);
    if (!copy)
        return false;
    list->items[list->count++] = copy;
    return true;
}

static void mc_strlist_free(mc_strlist *list)
{
    for (size_t i = 0; i < list->count; ++i)
        free(list->items[i]);
    free(list->items);
    list->items = NULL;
    list->count = 0;
    list->capacity = 0;
}

static bool mc_update_ancestors(mc_index *index, const char *root,
                                const char *from_path, mc_paths *paths)
{
    if (snprintf(paths->d, PATH_MAX, "%s", from_path) >= PATH_MAX)
        return false;
    while (strcmp(paths->d, "/") != 0) {
        const char *name = NULL;
        size_t name_len = 0;
        if (!mc_parent_path(paths->d, paths->a, PATH_MAX, &name, &name_len))
            return false;
        if (!mc_full_path(root, paths->d, paths->b, PATH_MAX))
            return false;
        struct stat info;
        if (lstat(paths->b, &info) != 0 || !S_ISDIR(info.st_mode))
            return false;
        mc_dir *parent_dir = mc_find_dir(index->root, paths->a);
        if (!parent_dir)
            return false;
        mc_entry *entry = mc_find_child_len(parent_dir, name, name_len);
        if (!entry || !entry->is_dir)
            return false;
        entry->size = (long long)info.st_size;
        entry->mtime = (long long)info.st_mtime;
        if (snprintf(paths->d, PATH_MAX, "%s", paths->a) >= PATH_MAX)
            return false;
    }
    return true;
}

static bool mc_apply_path(mc_index *index, const char *root, const char *vpath,
                          mc_strlist *refreshed, mc_paths *paths)
{
    const char *name = NULL;
    size_t name_len = 0;
    if (!mc_parent_path(vpath, paths->c, PATH_MAX, &name, &name_len))
        return false;
    mc_dir *parent_dir = mc_find_dir(index->root, paths->c);
    if (!parent_dir) {
        struct stat info;
        if (!mc_full_path(root, paths->c, paths->b, PATH_MAX))
            return false;
        if (lstat(paths->b, &info) == 0) {
            /* Filesystem has a directory the warm index never saw. */
            return false;
        }
        if (errno != ENOENT && errno != ENOTDIR)
            return false;
        /* A shallower journal entry that removed an ancestor already
         * dropped this subtree from the index. */
        return true;
    }

    struct stat parent_info;
    if (!mc_full_path(root, paths->c, paths->b, PATH_MAX) ||
        lstat(paths->b, &parent_info) != 0 || !S_ISDIR(parent_info.st_mode))
        return false;

    if (!mc_strlist_contains(refreshed, paths->c)) {
        if (!mc_refresh_listing(index, root, parent_dir, paths))
            return false;
        if (!mc_strlist_add(refreshed, paths->c))
            return false;
    }

    if (!mc_full_path(root, vpath, paths->d, PATH_MAX))
        return false;
    struct stat info;
    if (lstat(paths->d, &info) == 0) {
        if (S_ISDIR(info.st_mode)) {
            int depth = mc_vpath_depth(vpath);
            if (depth < MANIFEST_MAX_DEPTH) {
                mc_entry *entry = mc_find_child_len(parent_dir, name, name_len);
                if (!entry || !entry->is_dir)
                    return false;
                if (!entry->child) {
                    entry->child = mc_dir_new_child(paths->c, name, depth);
                    if (!entry->child)
                        return false;
                }
                if (!mc_rescan_dir(index, root, entry->child, paths))
                    return false;
            }
        }
    } else if (errno != ENOENT) {
        return false;
    }
    return mc_update_ancestors(index, root, paths->c, paths);
}

static bool mc_fill_unscanned(mc_index *index, const char *root, mc_dir *dir,
                              mc_paths *paths)
{
    for (size_t i = 0; i < dir->count; ++i) {
        mc_entry *entry = &dir->children[i];
        if (!entry->is_dir)
            continue;
        int child_depth = dir->depth + 1;
        if (child_depth >= MANIFEST_MAX_DEPTH)
            continue;
        if (!entry->child) {
            entry->child = mc_dir_new_child(dir->path, entry->name, child_depth);
            if (!entry->child)
                return false;
            if (!mc_walk_dir(index, root, entry->child, true, paths))
                return false;
        } else if (!mc_fill_unscanned(index, root, entry->child, paths)) {
            return false;
        }
    }
    return true;
}

static int mc_path_string_compare(const void *a, const void *b)
{
    const char *pa = *(const char *const *)a;
    const char *pb = *(const char *const *)b;
    return strcmp(pa, pb);
}

static bool mc_apply_changes(mc_index *index, const char *root,
                             const mc_journal_rec *records, size_t count)
{
    size_t path_capacity = count * 2 + 1;
    char **paths = calloc(path_capacity, sizeof(*paths));
    if (!paths)
        return false;
    size_t path_count = 0;
    for (size_t i = 0; i < count; ++i) {
        if (records[i].vpath)
            paths[path_count++] = records[i].vpath;
        if (records[i].second_vpath)
            paths[path_count++] = records[i].second_vpath;
    }
    qsort(paths, path_count, sizeof(*paths), mc_path_string_compare);
    size_t unique = 0;
    for (size_t i = 0; i < path_count; ++i) {
        if (unique == 0 || strcmp(paths[i], paths[unique - 1]) != 0)
            paths[unique++] = paths[i];
    }
    path_count = unique;

    mc_paths scratch;
    if (!mc_paths_init(&scratch)) {
        free(paths);
        return false;
    }
    mc_strlist refreshed = {0};
    bool ok = true;
    const char *covered = NULL;
    size_t covered_len = 0;
    for (size_t i = 0; i < path_count && ok; ++i) {
        const char *path = paths[i];
        if (covered &&
            strncmp(path, covered, covered_len) == 0 &&
            path[covered_len] == '/')
            continue;
        if (!mc_apply_path(index, root, path, &refreshed, &scratch)) {
            ok = false;
            break;
        }
        covered = path;
        covered_len = strlen(path);
    }
    free(paths);
    mc_strlist_free(&refreshed);
    if (!ok) {
        mc_paths_free(&scratch);
        return false;
    }
    if (!mc_fill_unscanned(index, root, index->root, &scratch)) {
        mc_paths_free(&scratch);
        return false;
    }
    mc_paths_free(&scratch);
    if (index->truncated || index->total_entries > MANIFEST_LIMIT)
        return false;
    return true;
}

/* ------------------------------------------------------------------ */
/* Journal and device state                                            */
/* ------------------------------------------------------------------ */

static void journal_clear_locked(void)
{
    for (size_t i = 0; i < journal_count; ++i) {
        free(journal[i].vpath);
        free(journal[i].second_vpath);
        journal[i].vpath = NULL;
        journal[i].second_vpath = NULL;
    }
    journal_count = 0;
}

static void journal_remove_upto_locked(uint64_t cutoff)
{
    size_t out = 0;
    for (size_t i = 0; i < journal_count; ++i) {
        if (journal[i].seq <= cutoff) {
            free(journal[i].vpath);
            free(journal[i].second_vpath);
        } else {
            if (out != i)
                journal[out] = journal[i];
            ++out;
        }
    }
    journal_count = out;
}

static void mark_full_required_locked(uint64_t seq)
{
    if (seq > full_required_seq)
        full_required_seq = seq;
    journal_clear_locked();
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

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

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
    uint64_t seq = ++event_seq;
    mark_full_required_locked(seq);
    pthread_mutex_unlock(&cache_lock);
}

void manifest_cache_changed(const char *vpath, const char *second_vpath)
{
    bool valid = mc_valid_change_path(vpath) &&
                 (second_vpath == NULL || mc_valid_change_path(second_vpath));
    pthread_mutex_lock(&cache_lock);
    dirty = true;
    ++current_revision;
    uint64_t seq = ++event_seq;
    if (!valid) {
        mark_full_required_locked(seq);
        pthread_mutex_unlock(&cache_lock);
        return;
    }
    /* Coalesce repeated reports of the exact same change. Updating seq keeps
     * a build that already started from discarding the newer state. */
    for (size_t i = 0; i < journal_count; ++i) {
        mc_journal_rec *rec = &journal[i];
        bool same_second = (rec->second_vpath == NULL && second_vpath == NULL) ||
                           (rec->second_vpath && second_vpath &&
                            strcmp(rec->second_vpath, second_vpath) == 0);
        if (same_second && strcmp(rec->vpath, vpath) == 0) {
            rec->seq = seq;
            pthread_mutex_unlock(&cache_lock);
            return;
        }
    }
    if (journal_count >= MC_JOURNAL_MAX) {
        mark_full_required_locked(seq);
        pthread_mutex_unlock(&cache_lock);
        return;
    }
    char *first = strdup(vpath);
    char *second = second_vpath ? strdup(second_vpath) : NULL;
    if (!first || (second_vpath && !second)) {
        free(first);
        free(second);
        mark_full_required_locked(seq);
        pthread_mutex_unlock(&cache_lock);
        return;
    }
    mc_journal_rec *rec = &journal[journal_count++];
    rec->seq = seq;
    rec->vpath = first;
    rec->second_vpath = second;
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
        uint64_t seq = ++event_seq;
        mark_full_required_locked(seq);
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
    uint64_t target_seq = event_seq;
    uint64_t applied_seq = current_index ? current_index->applied_seq : 0;
    bool force_full = force_rebuild || !current_snapshot || !current_index ||
                      current_index->truncated ||
                      full_required_seq > applied_seq ||
                      journal_count == 0;
    char dev_copy[32];
    snprintf(dev_copy, sizeof(dev_copy), "%s", device_id);

    mc_journal_rec *copies = NULL;
    size_t copy_count = 0;
    if (!force_full) {
        copies = calloc(journal_count, sizeof(*copies));
        if (copies) {
            for (size_t i = 0; i < journal_count; ++i) {
                if (journal[i].seq > target_seq)
                    continue;
                copies[copy_count].seq = journal[i].seq;
                copies[copy_count].vpath = strdup(journal[i].vpath);
                copies[copy_count].second_vpath = journal[i].second_vpath
                                                      ? strdup(journal[i].second_vpath)
                                                      : NULL;
                if (!copies[copy_count].vpath ||
                    (journal[i].second_vpath && !copies[copy_count].second_vpath)) {
                    for (size_t k = 0; k <= copy_count; ++k) {
                        free(copies[k].vpath);
                        free(copies[k].second_vpath);
                    }
                    free(copies);
                    copies = NULL;
                    copy_count = 0;
                    break;
                }
                ++copy_count;
            }
        }
        if (!copies) {
            force_full = true;
        }
    }
    /* Only one builder runs at a time and readers use immutable JSON
     * snapshots, so a warm build takes ownership of current_index and
     * mutates it in place. A failed warm build discards it and lets the next
     * request rebuild from a full walk. */
    mc_index *working_index = NULL;
    if (!force_full) {
        working_index = current_index;
        current_index = NULL;
    }
    pthread_mutex_unlock(&cache_lock);

    /* Perform filesystem work outside the lock so status queries stay fast. */
    uint64_t start_ms = monotonic_ms64();
    mc_index *new_index = NULL;
    bool built_incremental = false;
    if (!force_full && working_index) {
        if (mc_apply_changes(working_index, root, copies, copy_count)) {
            working_index->applied_seq = target_seq;
            new_index = working_index;
            working_index = NULL;
            built_incremental = true;
        } else {
            mc_index_free(working_index);
            working_index = NULL;
        }
    }
    for (size_t i = 0; i < copy_count; ++i) {
        free(copies[i].vpath);
        free(copies[i].second_vpath);
    }
    free(copies);

    if (!built_incremental) {
        new_index = calloc(1, sizeof(*new_index));
        if (!new_index || !mc_index_full_build(root, new_index)) {
            mc_index_free(new_index);
            new_index = NULL;
        } else {
            new_index->applied_seq = target_seq;
        }
    }

    manifest_snapshot_t *built = NULL;
    if (new_index) {
        built = mc_snapshot_build(new_index, root, dev_copy, card_id,
                                  target_revision);
        if (!built) {
            mc_index_free(new_index);
            new_index = NULL;
        }
    }
    /* build_ms covers the filesystem update and the JSON snapshot render. */
    uint64_t elapsed_ms = monotonic_ms64() - start_ms;
    if (built)
        built->build_ms = elapsed_ms;

    pthread_mutex_lock(&cache_lock);
    building = false;
    last_build_ms = elapsed_ms;
    if (built && new_index) {
        release_locked(current_snapshot);
        current_snapshot = built;
        if (current_index && current_index != new_index)
            mc_index_free(current_index);
        current_index = new_index;
        journal_remove_upto_locked(target_seq);
        if (built_incremental)
            ++incremental_builds;
        else
            ++full_builds;
        dirty = current_revision > target_revision || journal_count > 0 ||
                full_required_seq > current_index->applied_seq;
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
        uint64_t seq = ++event_seq;
        mark_full_required_locked(seq);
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
    out->full_builds = full_builds;
    out->incremental_builds = incremental_builds;
    out->directory_scans = mc_read_directory_scans();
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
