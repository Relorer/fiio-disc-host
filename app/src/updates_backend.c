/* Update backend: GitHub releases check + install over the running binary.
 *
 * The state machine, status strings and install semantics mirror the
 * podcasts app backend one-to-one:
 *   check  -> list releases -> newer release with the firmware asset becomes
 *             "available"; install -> download to ".part", verify size and
 *             SHA-256 (OpenSSL via dlopen), chmod 0755, back up the running
 *             binary and rename the part file over it.
 *
 * The release's web UI is a second asset: it is downloaded, digest-checked and
 * unpacked (web_bundle_install) before the binary is put in place, so a broken
 * archive never leaves a new binary serving an old interface, and a failed
 * binary install puts the old web folder back. After restart the new binary
 * applies its bundled icon artwork for the current theme.
 *
 * The repository to poll is configurable: env HOST_UPDATE_REPO, then the
 * file APP_DATA_ROOT "/update-source", then the APP_UPDATE_REPO macro.
 * The firmware-sysroot build (build_v273.sh) defines UPDATES_HAVE_CURL and
 * links libcurl; other builds fall back to demo releases so the whole flow
 * stays exercisable (Windows preview, syntax checks). */
#include "thread_label.h"
#include "updates_backend.h"
#include "json_util.h"
#include "power_manager.h"

#include "app.h"
#include "localization.h"
#include "models_bundle.h"
#include "web_bundle.h"

#include <dirent.h>
#include <errno.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

/* Append one line to data/update.log on the card. The card is served over
 * HTTP, so a failing check or install can be diagnosed from a computer
 * without a serial cable. Failures here must never affect the update itself. */
static void update_log(const char *fmt, ...)
{
#ifdef _WIN32
    /* The Windows preview has no card to log to. */
    (void)fmt;
    return;
#else
    mkdir(APP_DATA_ROOT, 0755);
    FILE *file = fopen(APP_DATA_ROOT "/update.log", "a");
    if (!file)
        return;
    struct timeval tv;
    gettimeofday(&tv, NULL);
    struct tm broken;
    localtime_r(&tv.tv_sec, &broken);
    char stamp[32];
    strftime(stamp, sizeof(stamp), "%Y-%m-%d %H:%M:%S", &broken);
    fprintf(file, "%s.%03d ", stamp, (int)(tv.tv_usec / 1000));
    va_list args;
    va_start(args, fmt);
    vfprintf(file, fmt, args);
    va_end(args);
    fputc('\n', file);
    fclose(file);
#endif
}

#ifndef APP_UPDATE_REPO
#define APP_UPDATE_REPO "Relorer/fiio-disc-host"
#endif
#ifndef APP_UPDATE_ASSET
#define APP_UPDATE_ASSET "fiio-disc-host-fw273-v1.bin"
#endif
/* The same release's web UI as a ustar archive of the package's web/ folder;
 * releases without it update the binary only (web_size stays 0). */
#ifndef APP_UPDATE_WEB_ASSET
#define APP_UPDATE_WEB_ASSET "fiio-disc-host-web.tar"
#endif
/* The same release's isolated BitTorrent worker binary ("transfer"). */
#ifndef APP_UPDATE_TRANSFER_ASSET
#define APP_UPDATE_TRANSFER_ASSET "fiio-disc-host-transfer-fw273-v1.bin"
#endif
/* The release's Wave classifier model package. The full package is ~1.12 GiB,
 * so it gets its own size cap instead of the 32 MiB cap for the other assets. */
#ifndef APP_UPDATE_MODELS_ASSET
#define APP_UPDATE_MODELS_ASSET "fiio-disc-host-models.tar"
#endif
#define APP_UPDATE_MODELS_MIN (1024u)
#define APP_UPDATE_MODELS_MAX (1536u * 1024u * 1024u)
/* The part file lives in the app's hidden card directory, outside both the
 * web root and the /models root and blocked from /files like the other app
 * state files. The big package also uses its own timeout values: a 1.12 GiB
 * transfer on a slow Wi-Fi link must not be judged by the small-asset limits. */
#define APP_UPDATE_MODELS_PRIVATE_DIR APP_TF_ROOT "/.fiio-disc-host"
#define APP_UPDATE_MODELS_PART APP_UPDATE_MODELS_PRIVATE_DIR "/models.tar.part"
#ifndef APP_UPDATE_MODELS_LOW_SPEED_LIMIT
#define APP_UPDATE_MODELS_LOW_SPEED_LIMIT 128L
#endif
#ifndef APP_UPDATE_MODELS_LOW_SPEED_TIME
#define APP_UPDATE_MODELS_LOW_SPEED_TIME 60L
#endif
#ifndef APP_UPDATE_MODELS_TIMEOUT
#define APP_UPDATE_MODELS_TIMEOUT (6L * 3600L)
#endif
/* Archive + unpacked tree (a tar is never smaller than its files) + reserve,
 * counted while the currently installed models tree stays on the card. */
#define APP_UPDATE_MODELS_RESERVE (128ull * 1024ull * 1024ull)

/* Canonical status keys: they must match status_translations[] in
 * localization.c so localization_status() can translate them. */
#define UPDATE_STATUS_CHECKING "Checking for updates..."
#define UPDATE_STATUS_CHECK_FAILED "Check failed. Check Wi-Fi."
#define UPDATE_STATUS_NO_RELEASES "No releases found."
#define UPDATE_STATUS_DOWNLOADING "Downloading"
#define UPDATE_STATUS_INSTALLED "Installed. Close and reopen Host."
#define UPDATE_STATUS_FAILED "Update failed. Check Wi-Fi and card space."
#define UPDATE_STATUS_NO_CURL "Cannot start update."
#define UPDATE_STATUS_CLOCK_ERROR "Check date/time on player (TLS error)."
#define UPDATE_STATUS_CA_MISSING "CA certificates missing. Reinstall app."
#define UPDATE_STATUS_RATE_LIMIT "GitHub rate limit. Try again later."

/* Only the UI thread publishes updates. The worker fills pending or
 * installs the selected release and reports progress independently. */
static updates_t updates;
static int download_percent;
static updates_t pending;
static int release_index = -1;
static const char *last_check_error;

/* ------------------------------------------------------------------ */
/* Version helpers                                                      */
/* ------------------------------------------------------------------ */

static int version_number(const char *tag)
{
    int major = 0, minor = 0, patch = 0, end = 0;
    if (!tag || !*tag || strspn(tag + 1, "0123456789.") != strlen(tag + 1) ||
        sscanf(tag, "v%3d.%3d.%3d%n", &major, &minor, &patch, &end) != 3 ||
        (size_t)end != strlen(tag))
        return -1;
    return major * 1000000 + minor * 1000 + patch;
}

/* ------------------------------------------------------------------ */
/* Repository configuration                                             */
/* ------------------------------------------------------------------ */

/* Only the curl-backed builds read the repository name; the demo backend
 * in non-curl builds would leave it unused (-Werror). */
#ifdef UPDATES_HAVE_CURL
static const char *repo_name(void)
{
    const char *env = getenv("HOST_UPDATE_REPO");
    if (env && *env)
        return env;
    static char line[128];
    FILE *file = fopen(APP_DATA_ROOT "/update-source", "r");
    if (file) {
        if (fgets(line, sizeof(line), file)) {
            size_t n = strlen(line);
            while (n && (line[n - 1] == '\n' || line[n - 1] == '\r'))
                line[--n] = '\0';
            if (n) {
                fclose(file);
                return line;
            }
        }
        fclose(file);
    }
    return APP_UPDATE_REPO;
}
#endif /* UPDATES_HAVE_CURL */

/* ------------------------------------------------------------------ */
/* Network (firmware sysroot build only)                                */
/* ------------------------------------------------------------------ */

#ifdef UPDATES_HAVE_CURL
#include <curl/curl.h>

typedef struct {
    char *data;
    size_t used, capacity;
} sink_t;

static size_t sink_write(void *ptr, size_t size, size_t nmemb, void *userdata)
{
    sink_t *sink = userdata;
    size_t chunk = size * nmemb;
    if (chunk > 4u * 1024u * 1024u - sink->used)
        return 0;
    if (sink->used + chunk + 1 > sink->capacity) {
        size_t capacity = sink->capacity ? sink->capacity * 2 : 4096;
        while (capacity < sink->used + chunk + 1)
            capacity *= 2;
        char *grown = realloc(sink->data, capacity);
        if (!grown)
            return 0;
        sink->data = grown;
        sink->capacity = capacity;
    }
    memcpy(sink->data + sink->used, ptr, chunk);
    sink->used += chunk;
    sink->data[sink->used] = '\0';
    return chunk;
}

typedef struct {
    unsigned total;
    volatile int *percent;
} progress_t;

static int progress_hook(void *userdata, curl_off_t dltotal, curl_off_t downloaded,
                         curl_off_t ultotal, curl_off_t nxml)
{
    progress_t *progress = userdata;
    (void)dltotal;
    (void)ultotal;
    (void)nxml;
    /* A side download (the release's icon) reports nothing: the bar on the
     * screen belongs to the binary that is being installed. */
    if (progress->total && progress->percent && downloaded > 0) {
        int percent = (int)(downloaded * 100 / (curl_off_t)progress->total);
        if (percent > 99)
            percent = 99;
        __atomic_store_n(progress->percent, percent, __ATOMIC_RELAXED);
    }
    return 0;
}

static size_t file_write(void *ptr, size_t size, size_t nmemb, void *userdata)
{
#ifdef DISC_USB
    if (size && nmemb) power_network_activity();
#endif
    return fwrite(ptr, size, nmemb, (FILE *)userdata);
}

static size_t date_header_cb(char *buffer, size_t size, size_t nitems, void *userdata)
{
    size_t total = size * nitems;
    time_t *out = userdata;
    /* libcurl supplies a byte span without a terminating NUL. */
    char date[128];
    if (total > 6 && total - 5 < sizeof date && strncasecmp(buffer, "Date:", 5) == 0) {
        memcpy(date, buffer + 5, total - 5);
        date[total - 5] = 0;
        const char *val = date + strspn(date, " \t");
        time_t parsed = curl_getdate(val, NULL);
        /* Sanity-check range: 2024-01-01 .. 2038-01-19 (32-bit time_t safe) */
        if (parsed >= 1704067200L && parsed < 2147483640L)
            *out = parsed;
    }
    return total;
}

/* Best-effort clock recovery when the player's RTC resets (e.g. to 2020-03-01),
 * which breaks TLS certificate validation against GitHub. Keeps strict TLS
 * verification enabled on the actual GitHub request. */
static bool sync_clock_from_http(void)
{
#ifdef _WIN32
    return false;
#else
    static const char *const urls[] = {
        "http://www.google.com/generate_204",
        "http://github.com/",
        NULL
    };
    for (int i = 0; urls[i]; ++i) {
        CURL *curl = curl_easy_init();
        if (!curl)
            return false;
        time_t net_time = 0;
        curl_easy_setopt(curl, CURLOPT_URL, urls[i]);
        curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
        curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
        curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
        curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 5L);
        curl_easy_setopt(curl, CURLOPT_TIMEOUT, 8L);
        curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, date_header_cb);
        curl_easy_setopt(curl, CURLOPT_HEADERDATA, &net_time);
        CURLcode code = curl_easy_perform(curl);
        curl_easy_cleanup(curl);
        if (code == CURLE_OK && net_time >= 1704067200L && net_time < 2147483640L) {
            struct timeval tv = {.tv_sec = net_time, .tv_usec = 0};
            if (settimeofday(&tv, NULL) == 0) {
                update_log("clock: synced from %s to %ld", urls[i], (long)net_time);
                return true;
            }
            update_log("clock: settimeofday failed for %ld", (long)net_time);
            return false;
        }
    }
    update_log("clock: failed to obtain HTTP Date");
    return false;
#endif
}

static bool curl_fetch_once(const char *url, sink_t *body, FILE *file, unsigned total,
                            volatile int *percent, int *out_curl_code, long *out_http_code)
{
    CURL *curl = curl_easy_init();
    if (!curl)
        return false;
    char ca_path[160];
    snprintf(ca_path, sizeof(ca_path), APP_TF_ROOT "/apps/fiio-disc-host/ca-certificates.crt");
    bool ok;
    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 8L);
    curl_easy_setopt(curl, CURLOPT_FAILONERROR, 1L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "Host/" APP_VERSION);
    if (access(ca_path, R_OK) == 0)
        curl_easy_setopt(curl, CURLOPT_CAINFO, ca_path);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, file ? 1800L : 25L);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, 128L);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME, 20L);
    progress_t progress = {.total = total, .percent = percent};
#if LIBCURL_VERSION_NUM >= 0x075500
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS_STR, "https");
#else
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS, CURLPROTO_HTTPS);
#endif
    if (file) {
        curl_easy_setopt(curl, CURLOPT_MAXFILESIZE_LARGE, (curl_off_t)total);
        curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
        curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, progress_hook);
        curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &progress);
        curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, file_write);
        curl_easy_setopt(curl, CURLOPT_WRITEDATA, file);
    } else {
        curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 1L);
        curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, sink_write);
        curl_easy_setopt(curl, CURLOPT_WRITEDATA, body);
    }
#ifdef DISC_USB
    power_network_activity();
#endif
    CURLcode code = curl_easy_perform(curl);
    long http = 0;
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http);
    if (out_curl_code)
        *out_curl_code = (int)code;
    if (out_http_code)
        *out_http_code = http;
    ok = code == CURLE_OK;
    if (!ok) {
        update_log("fetch failed: %s %s (curl=%d http=%ld)", url,
                   curl_easy_strerror(code), (int)code, http);
    }
    curl_easy_cleanup(curl);
    return ok;
}

static bool curl_fetch(const char *url, sink_t *body, FILE *file, unsigned total,
                       volatile int *percent)
{
    int code = 0;
    long http = 0;
    if (curl_fetch_once(url, body, file, total, percent, &code, &http))
        return true;

    /* On TLS verification failure with a clearly wrong clock (e.g. reset to 2020),
     * auto-sync system time from HTTP Date and retry once. */
    if (code == CURLE_PEER_FAILED_VERIFICATION && time(NULL) < 1704067200L) {
        if (sync_clock_from_http()) {
            if (body)
                body->used = 0;
            if (file)
                rewind(file);
            if (curl_fetch_once(url, body, file, total, percent, &code, &http))
                return true;
        }
    }

    if (code == CURLE_PEER_FAILED_VERIFICATION || code == CURLE_SSL_CACERT_BADFILE)
        last_check_error = code == CURLE_SSL_CACERT_BADFILE ? UPDATE_STATUS_CA_MISSING
                                                            : UPDATE_STATUS_CLOCK_ERROR;
    else if (http == 403 || http == 429)
        last_check_error = UPDATE_STATUS_RATE_LIMIT;
    else
        last_check_error = UPDATE_STATUS_CHECK_FAILED;
    return false;
}
#endif /* UPDATES_HAVE_CURL */

/* ------------------------------------------------------------------ */
/* Release listing                                                      */
/* ------------------------------------------------------------------ */

static void copy_str(char *dst, size_t dst_size, const char *src)
{
    snprintf(dst, dst_size, "%s", src && *src ? src : "");
}

/* SHA-256 digests from GitHub have the form "sha256:<64 hex digits>". */
static bool valid_sha256_digest(const char *digest)
{
    if (!digest || strlen(digest) != 71 || strncmp(digest, "sha256:", 7))
        return false;
    for (int i = 7; i < 71; ++i) {
        char c = digest[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
              (c >= 'A' && c <= 'F')))
            return false;
    }
    return true;
}

uint64_t updates_backend_models_space_needed(uint64_t archive_bytes)
{
    if (archive_bytes > (UINT64_MAX - APP_UPDATE_MODELS_RESERVE) / 2u)
        return UINT64_MAX;
    return archive_bytes * 2u + APP_UPDATE_MODELS_RESERVE;
}

#ifdef PREVIEW
static bool preview_models_asset = true;
static bool preview_models_fail;

void updates_backend_preview_models_asset(bool present)
{
    preview_models_asset = present;
}

void updates_backend_preview_models_fail(bool fail)
{
    preview_models_fail = fail;
}
#endif

#ifdef UPDATES_HAVE_CURL

/* Fills one release object; returns false when the entry is not a usable
 * versioned release. Split out so the tag lookup can reuse the same rules. */
static bool fill_release(const json_val *entry, release_t *item)
{
    if (entry->type != JV_OBJ)
        return false;
    const json_val *tag = json_get(entry, "tag_name");
    const json_val *draft = json_get(entry, "draft");
    const json_val *pre = json_get(entry, "prerelease");
    const json_val *assets = json_get(entry, "assets");
    const json_val *body = json_get(entry, "body");
    if (!tag || tag->type != JV_STR || !tag->str)
        return false;
    if ((draft && draft->type == JV_BOOL && draft->boolean) ||
        (pre && pre->type == JV_BOOL && pre->boolean) ||
        !assets || assets->type != JV_ARR)
        return false;
    if (version_number(tag->str) < 0)
        return false;
    memset(item, 0, sizeof(*item));
    copy_str(item->tag, sizeof(item->tag), tag->str);
    if (body && body->type == JV_STR)
        copy_str(item->notes, sizeof(item->notes), body->str);
    bool models_seen = false, models_duplicate = false;
    for (int a = 0; a < assets->count; ++a) {
        const json_val *asset = &assets->children[a];
        if (asset->type != JV_OBJ)
            continue;
        const json_val *name = json_get(asset, "name");
        const json_val *size = json_get(asset, "size");
        const json_val *digest = json_get(asset, "digest");
        if (!name || name->type != JV_STR || !size || size->type != JV_NUM ||
            !digest || digest->type != JV_STR)
            continue;
        bool models = !strcmp(name->str, APP_UPDATE_MODELS_ASSET);
        if (models) {
            /* Duplicate names cannot come from a healthy upload: fail closed
             * for the model package only, leaving the OTA asset untouched. */
            if (models_seen) {
                models_duplicate = true;
                continue;
            }
            models_seen = true;
            /* Compare the JSON number against the limits before casting to
             * unsigned, so huge or negative values cannot wrap into range. */
            bool usable = valid_sha256_digest(digest->str) &&
                          size->num >= (double)APP_UPDATE_MODELS_MIN &&
                          size->num <= (double)APP_UPDATE_MODELS_MAX &&
                          size->num == (double)(unsigned)size->num;
            if (usable) {
                item->models_size = (unsigned)size->num;
                copy_str(item->models_digest, sizeof(item->models_digest), digest->str);
            }
            continue;
        }
        bool binary = !strcmp(name->str, APP_UPDATE_ASSET);
        bool web = !strcmp(name->str, APP_UPDATE_WEB_ASSET);
        bool transfer = !strcmp(name->str, APP_UPDATE_TRANSFER_ASSET);
        if (!binary && !web && !transfer)
            continue;
        /* GitHub adds the digest only once an upload finished, so an
         * asset without one, or outside the card's limits, is skipped. */
        unsigned lowest = (binary || transfer) ? 4096u : 1024u;
        unsigned highest = 32u * 1024u * 1024u;
        bool in_range = size->num >= (double)lowest && size->num <= (double)highest;
        unsigned bytes = in_range ? (unsigned)size->num : 0;
        bool usable = in_range && valid_sha256_digest(digest->str);
        if (binary) {
            item->size = bytes;
            if (usable) {
                copy_str(item->digest, sizeof(item->digest), digest->str);
                item->available =
                    version_number(item->tag) > version_number("v" APP_VERSION);
            }
        } else if (usable && web) {
            item->web_size = bytes;
            copy_str(item->web_digest, sizeof(item->web_digest), digest->str);
        } else if (usable && transfer) {
            item->transfer_size = bytes;
            copy_str(item->transfer_digest, sizeof(item->transfer_digest), digest->str);
        }
    }
    if (models_duplicate) {
        item->models_size = 0;
        item->models_digest[0] = '\0';
    }
    return true;
}

/* Maps a releases payload onto `pending`. Split out of list_releases() so the
 * asset rules - which release is installable and which halves it carries -
 * can be tested against a canned payload. */
static void fill_releases(const json_val *root)
{
    memset(&pending, 0, sizeof(pending));
    for (int i = 0; i < root->count && pending.count < 20; ++i) {
        release_t item;
        if (fill_release(&root->children[i], &item))
            pending.items[pending.count++] = item;
    }
}

static int find_release(const char *tag)
{
    for (int i = 0; i < pending.count; ++i)
        if (!strcmp(pending.items[i].tag, tag))
            return i;
    return -1;
}

/* Parses a single /releases/tags/<current> object and appends it to the list
 * when the exact current tag is missing from the limited releases payload. */
static bool append_tag_release(const json_val *root)
{
    char tag[24];
    snprintf(tag, sizeof(tag), "v%s", APP_VERSION);
    if (root->type != JV_OBJ || pending.count >= 20)
        return false;
    release_t item;
    if (!fill_release(root, &item) || strcmp(item.tag, tag) != 0)
        return false;
    if (find_release(tag) >= 0)
        return false;
    pending.items[pending.count++] = item;
    return true;
}

static bool fetch_current_release(void)
{
    char tag[24], url[256];
    snprintf(tag, sizeof(tag), "v%s", APP_VERSION);
    snprintf(url, sizeof(url), "https://api.github.com/repos/%s/releases/tags/%s",
             repo_name(), tag);
    sink_t sink = {0};
    bool ok = curl_fetch(url, &sink, NULL, 0, NULL);
    if (!ok || !sink.used) {
        free(sink.data);
        update_log("models: cannot fetch release %s", tag);
        return false;
    }
    json_val root;
    const char *end = json_value(&root, sink.data);
    free(sink.data);
    if (!end || root.type != JV_OBJ) {
        json_free(&root);
        return false;
    }
    bool added = append_tag_release(&root);
    json_free(&root);
    if (added)
        update_log("models: release %s fetched by tag", tag);
    return added;
}

static bool list_releases(void)
{
    last_check_error = NULL;
    char url[256];
    snprintf(url, sizeof(url),
             "https://api.github.com/repos/%s/releases?per_page=2", repo_name());
    sink_t sink = {0};
    bool ok = curl_fetch(url, &sink, NULL, 0, NULL);
    if (!ok || !sink.used) {
        free(sink.data);
        return false;
    }
    json_val root;
    const char *end = json_value(&root, sink.data);
    free(sink.data);
    if (!end || root.type != JV_ARR) {
        json_free(&root); /* json_value always initializes root first */
        return false;
    }
    fill_releases(&root);
    json_free(&root);
    /* The list is newest-first and may be limited (or only carry newer
     * releases), so make sure the exact running tag is present for the model
     * package lookup even when it falls outside that list. */
    char current[24];
    snprintf(current, sizeof(current), "v%s", APP_VERSION);
    if (find_release(current) < 0)
        fetch_current_release();
    /* A missing optional current release must not turn a valid check into a
     * failed one. */
    last_check_error = NULL;
    return true;
}

#else /* !UPDATES_HAVE_CURL: demo releases for preview/syntax-check builds */

static bool list_releases(void)
{
    int current = version_number("v" APP_VERSION);
    char current_tag[24];
    snprintf(current_tag, sizeof(current_tag), "v%s", APP_VERSION);
    const char *tags[3] = {"v9.9.9", current_tag, "v0.0.2"};
    memset(&pending, 0, sizeof(pending));
    for (int i = 0; i < 3; ++i) {
        release_t *item = &pending.items[pending.count++];
        copy_str(item->tag, sizeof(item->tag), tags[i]);
        snprintf(item->notes, sizeof(item->notes),
                 "Demo release %s (built without libcurl).", tags[i]);
        item->size = 1234567;
        copy_str(item->digest, sizeof(item->digest),
                 "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
        item->available = version_number(tags[i]) > current;
        if (!strcmp(tags[i], current_tag)) {
            item->models_size = 1173037127u;
            copy_str(item->models_digest, sizeof(item->models_digest),
                     "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789");
        }
    }
    return true;
}

#endif /* UPDATES_HAVE_CURL */

/* ------------------------------------------------------------------ */
/* Install (firmware build with libcurl only)                           */
/* ------------------------------------------------------------------ */

#if defined(UPDATES_HAVE_CURL) && !defined(_WIN32)
#include <dlfcn.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/statvfs.h>
#if defined(__linux__)
#include <sys/syscall.h>
#endif

/* What a downloaded part file has to look like before its digest is believed:
 * every asset type is guarded by its own magic, so a wrong or truncated file
 * never reaches the app. The asset size floors in fill_releases() guarantee
 * the offsets read here exist. */
enum asset_kind { ASSET_BINARY, ASSET_ARCHIVE };

/* The firmware ships OpenSSL 1.1; the other sonames are tried too so the
 * digest check never depends on one exact library name. On macOS the host
 * harness uses Homebrew's libcrypto (the system LibreSSL refuses dlopen).
 * The handle stays loaded for the process lifetime: unloading libcrypto
 * leaves its pthread key destructor dangling and crashes on thread exit. */
static void *open_libcrypto(void)
{
    static void *cached;
    if (cached)
        return cached;
#ifdef __APPLE__
    static const char *sonames[] = {"/opt/homebrew/lib/libcrypto.dylib",
                                    "/usr/local/lib/libcrypto.dylib"};
#else
    static const char *sonames[] = {"libcrypto.so.1.1", "libcrypto.so.3",
                                    "libcrypto.so.1.0.0", "libcrypto.so"};
#endif
    for (size_t i = 0; i < sizeof(sonames) / sizeof(sonames[0]); ++i) {
        void *lib = dlopen(sonames[i], RTLD_NOW);
        if (lib) {
            cached = lib;
            return lib;
        }
    }
    return NULL;
}

/* Maps the downloaded file, checks it starts the way its asset type must and
 * compares its SHA-256 with the digest GitHub reports for the asset. */
static bool verify_download(FILE *file, unsigned size, const char *digest, int kind)
{
    struct stat info;
    if (fflush(file) || fsync(fileno(file)) || fstat(fileno(file), &info) ||
        info.st_size != (off_t)size) {
        update_log("verify: size mismatch or sync error");
        return false;
    }
    void *lib = open_libcrypto();
    if (!lib) {
        update_log("verify: no libcrypto");
        return false;
    }
    unsigned char *(*sha)(const unsigned char *, size_t, unsigned char *) =
        dlsym(lib, "SHA256");
    void *map = mmap(NULL, size, PROT_READ, MAP_PRIVATE, fileno(file), 0);
    bool ok = false;
    if (map != MAP_FAILED && sha) {
        const unsigned char *bytes = map;
        /* Check the file type before accepting a verified release asset. */
        bool shape = kind == ASSET_BINARY
                         ? (!memcmp(bytes, "\177ELF\1\1", 6) && bytes[18] == 8 &&
                            bytes[19] == 0)
                         : !memcmp(bytes + 257, "ustar", 5);
        unsigned char out[32];
        if (shape && sha(bytes, size, out)) {
            char hex[65];
            for (int i = 0; i < 32; ++i)
                snprintf(hex + 2 * i, 3, "%02x", out[i]);
            ok = !strcmp(hex, digest + 7);
            if (!ok)
                update_log("verify: digest mismatch");
        } else {
            update_log("verify: bad %s header or missing SHA256",
                       kind == ASSET_BINARY ? "ELF" : "ustar");
        }
        munmap(map, size);
    }
    return ok;
}

/* FAT has no hard links: copy the running binary before renaming the part
 * file over it, so a failed rename cannot lose the app. */
static bool publish_binary(const char *path, const char *part)
{
    char backup[192];
    snprintf(backup, sizeof(backup), "%s.bak", path);
    FILE *src = fopen(path, "rb");
    if (!src) {
        update_log("publish: cannot read running binary");
        return false;
    }
    FILE *dst = fopen(backup, "wb");
    bool ok = dst != NULL;
    if (!ok)
        update_log("publish: cannot create backup");
    char buffer[16384];
    while (ok) {
        size_t n = fread(buffer, 1, sizeof(buffer), src);
        if (!n)
            break;
        ok = fwrite(buffer, 1, n, dst) == n;
    }
    ok = ok && !ferror(src) && !fflush(dst) && !fsync(fileno(dst));
    fclose(src);
    if (dst && fclose(dst))
        ok = false;
    if (!ok) {
        update_log("publish: backup copy failed");
        return false;
    }
    if (rename(part, path)) {
        update_log("publish: rename failed (%s)", strerror(errno));
        return false;
    }
    sync();
    return true;
}

/* The release's web UI: download, digest-check, unpack over the app's web/
 * folder. The HTTP server opens the folder per request, so the running server
 * serves the new files at once; only open browser pages need a reload. */
static bool install_web_bundle(const release_t *release)
{
    char part[256], url[352], why[160] = "the archive could not be read";
    snprintf(part, sizeof(part), APP_TF_ROOT "/apps/fiio-disc-host/web-bundle.tar.part");
    snprintf(url, sizeof(url),
             "https://github.com/%s/releases/download/%s/%s", repo_name(), release->tag,
             APP_UPDATE_WEB_ASSET);
    update_log("web: start size=%u url=%s", release->web_size, url);
    FILE *file = fopen(part, "w+b");
    if (!file) {
        update_log("web: cannot create %s (%s)", part, strerror(errno));
        return false;
    }
    bool downloaded = curl_fetch(url, NULL, file, release->web_size, &download_percent);
    bool verified = downloaded &&
                    verify_download(file, release->web_size, release->web_digest, ASSET_ARCHIVE);
    if (!downloaded)
        copy_str(why, sizeof(why), "download failed");
    else if (!verified)
        copy_str(why, sizeof(why), "digest or size mismatch");
    if (fclose(file))
        verified = false;
    bool installed = false;
    if (verified) {
        FILE *archive = fopen(part, "rb");
        if (archive) {
            installed = web_bundle_install(archive, WEB_ROOT, why, sizeof(why));
            fclose(archive);
        }
    }
    if (!installed)
        update_log("web: not installed (%s)", why);
    remove(part);
    return installed;
}

static bool install_transfer(const release_t *release)
{
    char path[192], part[200], url[352];
    snprintf(path, sizeof(path), APP_TF_ROOT "/apps/fiio-disc-host/transfer");
    snprintf(part, sizeof(part), "%s.part", path);
    snprintf(url, sizeof(url),
             "https://github.com/%s/releases/download/%s/%s", repo_name(), release->tag,
             APP_UPDATE_TRANSFER_ASSET);
    update_log("transfer: start size=%u url=%s", release->transfer_size, url);
    FILE *file = fopen(part, "w+b");
    if (!file) {
        update_log("transfer: cannot create %s (%s)", part, strerror(errno));
        return false;
    }
    bool downloaded = curl_fetch(url, NULL, file, release->transfer_size, NULL);
    bool verified = downloaded &&
                    verify_download(file, release->transfer_size, release->transfer_digest, ASSET_BINARY);
    int access_ok = access(part, X_OK) == 0;
    int chmod_result = access_ok ? 0 : fchmod(fileno(file), 0755);
    if (!access_ok && chmod_result)
        update_log("transfer: fchmod failed (%s)", strerror(errno));
    bool ok = downloaded && verified && (access_ok || !chmod_result);
    if (fclose(file))
        ok = false;
    if (ok && rename(part, path)) {
        update_log("transfer: rename failed (%s)", strerror(errno));
        ok = false;
    }
    if (!ok) {
        remove(part);
        update_log("transfer: not installed");
        return false;
    }
    sync();
    return true;
}

static bool install_release(void)
{
    const release_t *release = &updates.items[release_index];
    char path[192], part[200], url[352];
    snprintf(path, sizeof(path), APP_TF_ROOT "/apps/fiio-disc-host/fiio-disc-host");
    snprintf(part, sizeof(part), "%s.part", path);
    snprintf(url, sizeof(url),
             "https://github.com/%s/releases/download/%s/%s", repo_name(), release->tag,
             APP_UPDATE_ASSET);
    update_log("install: start %s size=%u url=%s", release->tag, release->size, url);
    struct statvfs space;
    if (statvfs(APP_TF_ROOT, &space) == 0)
        update_log("install: card free bytes=%llu",
                   (unsigned long long)space.f_bavail * space.f_bsize);
    FILE *file = fopen(part, "w+b");
    if (!file) {
        update_log("install: cannot create %s (%s)", part, strerror(errno));
        return false;
    }
    bool downloaded = curl_fetch(url, NULL, file, release->size, &download_percent);
    if (!downloaded)
        update_log("install: download failed");
    bool verified =
        downloaded && verify_download(file, release->size, release->digest, ASSET_BINARY);
    int access_ok = access(part, X_OK) == 0;
    int chmod_result = access_ok ? 0 : fchmod(fileno(file), 0755);
    if (!access_ok && chmod_result)
        update_log("install: fchmod failed (%s)", strerror(errno));
    bool ok = downloaded && verified && (access_ok || !chmod_result);
    if (fclose(file))
        ok = false;
    /* The web UI goes in first: once the archive is validated the binary is the
     * last thing to change, so a broken archive never leaves a new binary
     * serving an old interface, and a failing publish puts the old folder back. */
    bool web_swapped = false;
    if (ok && release->web_size) {
        web_swapped = install_web_bundle(release);
        ok = web_swapped;
    }
    if (ok && publish_binary(path, part)) {
        if (web_swapped)
            web_bundle_prune(WEB_ROOT);
        if (release->transfer_size && !install_transfer(release))
            update_log("transfer: the card keeps the transfer worker it has");
        update_log("install: done");
        return true;
    }
    if (!ok)
        update_log("install: failed");
    if (web_swapped) {
        char why[160] = {0};
        if (!web_bundle_rollback(WEB_ROOT, why, sizeof(why)))
            update_log("web: rollback failed (%s)", why);
    }
    remove(part);
    return false;
}

/* ------------------------------------------------------------------ */
/* Wave model package download                                          */
/* ------------------------------------------------------------------ */

/* 64-bit card-space plan: the .part archive plus the unpacked tree (a tar is
 * never smaller than the files it carries) plus a reserve, while the models
 * tree already installed stays on the card during the swap. */
static uint64_t models_space_needed(uint64_t archive_bytes)
{
    return updates_backend_models_space_needed(archive_bytes);
}

#ifdef UPDATES_TEST_HOOKS
/* Test-only: lets the harness force the statvfs preflight result without
 * filling a real filesystem. */
static bool models_test_space_override;
static bool models_test_space_ok;
static uint64_t models_test_space_available;
/* Test-only: replaces the GitHub package URL with a local fixture server. */
static const char *models_test_package_url;
#endif

/* Checks free space on the card before the download starts. The statvfs
 * multiplication and the archive calculation are kept in uint64_t: a 32-bit
 * MIPS device would otherwise wrap a multi-gigabyte requirement. */
static bool models_space_preflight(const char *root, uint64_t archive_bytes)
{
    uint64_t available = 0;
    bool ok = false;
#ifdef UPDATES_TEST_HOOKS
    if (models_test_space_override) {
        available = models_test_space_available;
        ok = models_test_space_ok;
    } else
#endif
    {
        struct statvfs space;
        if (statvfs(root, &space) == 0) {
            uint64_t unit = space.f_frsize ? (uint64_t)space.f_frsize
                                           : (uint64_t)space.f_bsize;
            uint64_t blocks = (uint64_t)space.f_bavail;
            available = unit && blocks > UINT64_MAX / unit ? UINT64_MAX
                                                           : blocks * unit;
            ok = true;
        }
    }
    if (!ok) {
        update_log("models: statvfs failed for %s", root);
        return false;
    }
    uint64_t needed = models_space_needed(archive_bytes);
    update_log("models: card free=%llu need=%llu archive=%llu",
               (unsigned long long)available, (unsigned long long)needed,
               (unsigned long long)archive_bytes);
    if (available < needed) {
        update_log("models: not enough card space free=%llu need=%llu",
                   (unsigned long long)available, (unsigned long long)needed);
        return false;
    }
    return true;
}

typedef struct {
    FILE *file;
    uint64_t expected, written;
    volatile int *percent;
    bool overflow, write_error;
} models_sink_t;

static void models_report_progress(models_sink_t *sink, uint64_t done)
{
    if (!sink->percent || !sink->expected)
        return;
    int percent = done >= sink->expected ? 99 : (int)(done * 100u / sink->expected);
    if (percent > 99)
        percent = 99;
    __atomic_store_n(sink->percent, percent, __ATOMIC_RELAXED);
}

/* Writes only up to the expected asset size: a server that sends extra bytes
 * aborts the transfer instead of growing the .part past the manifest size. */
static size_t models_write(void *ptr, size_t size, size_t nmemb, void *userdata)
{
    models_sink_t *sink = userdata;
#ifdef DISC_USB
    if (size && nmemb)
        power_network_activity();
#endif
    if (!size || !nmemb)
        return 0;
    if (nmemb > SIZE_MAX / size) {
        sink->overflow = true;
        return 0;
    }
    size_t chunk = size * nmemb;
    if (sink->written > sink->expected ||
        (uint64_t)chunk > sink->expected - sink->written) {
        sink->overflow = true;
        return 0;
    }
    if (fwrite(ptr, 1, chunk, sink->file) != chunk || ferror(sink->file)) {
        sink->write_error = true;
        return 0;
    }
    sink->written += (uint64_t)chunk;
    models_report_progress(sink, sink->written);
    return chunk;
}

static int models_progress(void *userdata, curl_off_t dltotal, curl_off_t downloaded,
                           curl_off_t ultotal, curl_off_t nxml)
{
    models_sink_t *sink = userdata;
    (void)dltotal;
    (void)ultotal;
    (void)nxml;
    if (downloaded > 0)
        models_report_progress(sink, (uint64_t)downloaded);
    return 0;
}

/* Model-specific fetch: the package is over a gigabyte, so it has its own
 * slow-link timeout instead of the small-asset values used by the web/binary
 * download, and it always writes through models_sink_t with the byte cap. */
static bool models_curl_fetch(const char *url, models_sink_t *sink)
{
    CURL *curl = curl_easy_init();
    if (!curl) {
        update_log("models: curl init failed");
        return false;
    }
    char ca_path[160];
    snprintf(ca_path, sizeof(ca_path), APP_TF_ROOT "/apps/fiio-disc-host/ca-certificates.crt");
    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 8L);
    curl_easy_setopt(curl, CURLOPT_FAILONERROR, 1L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "Host/" APP_VERSION);
    if (access(ca_path, R_OK) == 0)
        curl_easy_setopt(curl, CURLOPT_CAINFO, ca_path);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, (long)APP_UPDATE_MODELS_TIMEOUT);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, (long)APP_UPDATE_MODELS_LOW_SPEED_LIMIT);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME, (long)APP_UPDATE_MODELS_LOW_SPEED_TIME);
    curl_easy_setopt(curl, CURLOPT_MAXFILESIZE_LARGE, (curl_off_t)sink->expected);
#if LIBCURL_VERSION_NUM >= 0x075500
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS_STR, "https");
#else
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS, CURLPROTO_HTTPS);
#endif
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, models_progress);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, sink);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, models_write);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, sink);
#ifdef DISC_USB
    power_network_activity();
#endif
    CURLcode code = curl_easy_perform(curl);
    long http = 0;
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http);
    if (code != CURLE_OK)
        update_log("models: fetch failed: %s (curl=%d http=%ld)", url,
                   curl_easy_strerror(code), (int)code, http);
    curl_easy_cleanup(curl);
    return code == CURLE_OK;
}

static bool models_digest_matches(const unsigned char out[32], const char *digest)
{
    static const char hexdigits[] = "0123456789abcdef";
    for (int i = 0; i < 32; ++i) {
        char hi = hexdigits[out[i] >> 4];
        char lo = hexdigits[out[i] & 15];
        char want_hi = digest[7 + 2 * i];
        char want_lo = digest[7 + 2 * i + 1];
        if (want_hi >= 'A' && want_hi <= 'F')
            want_hi = (char)(want_hi - 'A' + 'a');
        if (want_lo >= 'A' && want_lo <= 'F')
            want_lo = (char)(want_lo - 'A' + 'a');
        if (hi != want_hi || lo != want_lo)
            return false;
    }
    return true;
}

/* Streams the .part through SHA-256 in bounded chunks: the model archive is
 * ~1.12 GiB, so it is never mapped whole into memory. The file size is
 * checked again while reading. */
static bool verify_models_part(FILE *file, unsigned size, const char *digest)
{
    void *lib = open_libcrypto();
    if (!lib) {
        update_log("models: verify: no libcrypto");
        return false;
    }
    int (*init)(void *) = dlsym(lib, "SHA256_Init");
    int (*update)(void *, const void *, size_t) = dlsym(lib, "SHA256_Update");
    int (*final)(unsigned char *, void *) = dlsym(lib, "SHA256_Final");
    if (!init || !update || !final) {
        update_log("models: verify: no streaming SHA256");
        return false;
    }
    union {
        uint64_t align[32];
        unsigned char bytes[256];
    } ctx;
    unsigned char out[32];
    const size_t chunk = 64u * 1024u;
    unsigned char *buffer = malloc(chunk);
    uint64_t total = 0;
    bool ok = false;
    if (!buffer) {
        update_log("models: verify: out of memory");
    } else if (fseek(file, 0, SEEK_SET) != 0) {
        update_log("models: verify: seek failed");
    } else if (!init(&ctx)) {
        update_log("models: verify: SHA256_Init failed");
    } else {
        size_t n;
        while ((n = fread(buffer, 1, chunk, file)) > 0) {
            if (!update(&ctx, buffer, n)) {
                update_log("models: verify: SHA256_Update failed");
                break;
            }
            total += n;
            if (total > (uint64_t)size) {
                update_log("models: verify: size mismatch (extra bytes)");
                break;
            }
        }
        if (ferror(file)) {
            update_log("models: verify: read failed");
        } else if (total != (uint64_t)size) {
            update_log("models: verify: size mismatch (%llu != %u)",
                       (unsigned long long)total, size);
        } else if (!final(out, &ctx)) {
            update_log("models: verify: SHA256_Final failed");
        } else {
            ok = models_digest_matches(out, digest);
            if (!ok)
                update_log("models: verify: digest mismatch");
        }
    }
    free(buffer);
    return ok;
}

/* Downloads one model package URL into the given part file, verifies exact
 * size and streaming SHA-256 before returning, and removes the part on any
 * failure. Success leaves the verified .part for the unpack/publish stage. */
static bool download_models_part(const char *url, unsigned size, const char *digest,
                                 const char *part, volatile int *percent)
{
    if (!valid_sha256_digest(digest) || size < APP_UPDATE_MODELS_MIN ||
        size > APP_UPDATE_MODELS_MAX) {
        update_log("models: invalid package metadata");
        remove(part);
        return false;
    }
    if (percent)
        __atomic_store_n(percent, 0, __ATOMIC_RELAXED);
    if (mkdir(APP_UPDATE_MODELS_PRIVATE_DIR, 0755) != 0 && errno != EEXIST) {
        update_log("models: cannot create %s (%s)", APP_UPDATE_MODELS_PRIVATE_DIR,
                   strerror(errno));
        remove(part);
        return false;
    }
    if (!models_space_preflight(APP_TF_ROOT, size)) {
        remove(part);
        update_log("models: part removed");
        return false;
    }
    FILE *file = fopen(part, "w+b");
    if (!file) {
        update_log("models: cannot create %s (%s)", part, strerror(errno));
        remove(part);
        return false;
    }
    models_sink_t sink = {.file = file, .expected = size, .percent = percent};
    bool ok = models_curl_fetch(url, &sink);
    if (sink.overflow) {
        update_log("models: server sent more than %u bytes", size);
        ok = false;
    } else if (sink.write_error) {
        update_log("models: write failed (%s)", strerror(errno));
        ok = false;
    } else if (ok && sink.written != (uint64_t)size) {
        update_log("models: size mismatch after download (%llu != %u)",
                   (unsigned long long)sink.written, size);
        ok = false;
    }
    if (ok && (fflush(file) || ferror(file))) {
        update_log("models: flush failed (%s)", strerror(errno));
        ok = false;
    }
    if (ok && fsync(fileno(file)) != 0) {
        update_log("models: fsync failed (%s)", strerror(errno));
        ok = false;
    }
    if (ok) {
        struct stat info;
        if (fstat(fileno(file), &info) != 0 || !S_ISREG(info.st_mode) ||
            (uint64_t)info.st_size != (uint64_t)size) {
            update_log("models: size check failed");
            ok = false;
        }
    }
    if (ok)
        ok = verify_models_part(file, size, digest);
    if (fclose(file) != 0) {
        update_log("models: close failed (%s)", strerror(errno));
        ok = false;
    }
    if (!ok) {
        remove(part);
        update_log("models: part removed");
        return false;
    }
    if (percent)
        __atomic_store_n(percent, 100, __ATOMIC_RELAXED);
    update_log("models: part ready size=%u path=%s", size, part);
    return true;
}

bool updates_backend_models_download_part(const release_t *release, volatile int *percent)
{
    if (!release || !release->models_size ||
        !valid_sha256_digest(release->models_digest)) {
        update_log("models: release has no usable model package");
        remove(APP_UPDATE_MODELS_PART);
        return false;
    }
    char url[352];
#ifdef UPDATES_TEST_HOOKS
    if (models_test_package_url)
        copy_str(url, sizeof(url), models_test_package_url);
    else
#endif
        snprintf(url, sizeof(url),
                 "https://github.com/%s/releases/download/%s/%s", repo_name(),
                 release->tag, APP_UPDATE_MODELS_ASSET);
    update_log("models: start size=%u url=%s", release->models_size, url);
    return download_models_part(url, release->models_size, release->models_digest,
                                APP_UPDATE_MODELS_PART, percent);
}

/* ------------------------------------------------------------------ */
/* Wave model package publish and crash recovery                       */
/* ------------------------------------------------------------------ */

/* Only MODELS_ROOT/wave-classifiers/v1 is ever replaced. Staging, backup and
 * the operation journal live in the private hidden app folder on the same
 * card filesystem, outside both HTTP roots and hidden from /files. */
#define APP_UPDATE_MODELS_LIVE MODELS_ROOT "/wave-classifiers/v1"
#define APP_UPDATE_MODELS_UNPACK_BASE APP_UPDATE_MODELS_PRIVATE_DIR "/models"
#define APP_UPDATE_MODELS_STAGE_ROOT APP_UPDATE_MODELS_PRIVATE_DIR "/models.new"
#define APP_UPDATE_MODELS_STAGE_V1 APP_UPDATE_MODELS_STAGE_ROOT "/wave-classifiers/v1"
#define APP_UPDATE_MODELS_BACKUP_ROOT APP_UPDATE_MODELS_PRIVATE_DIR "/models.bak"
#define APP_UPDATE_MODELS_BACKUP_V1 APP_UPDATE_MODELS_BACKUP_ROOT "/wave-classifiers/v1"
#define APP_UPDATE_MODELS_STATE APP_UPDATE_MODELS_PRIVATE_DIR "/models.state"
#define APP_UPDATE_MODELS_STATE_TMP APP_UPDATE_MODELS_PRIVATE_DIR "/models.state.tmp"

enum models_phase {
    MODELS_PHASE_PREPARED = 1,
    MODELS_PHASE_BACKING_UP,
    MODELS_PHASE_EXCHANGING,
    MODELS_PHASE_INSTALLING,
    MODELS_PHASE_INSTALLED,
    MODELS_PHASE_COMMITTED
};

typedef struct {
    int phase;
    bool had_live;
    bool backup_in_stage;
    unsigned long long live_ino;
    unsigned long long stage_ino;
} models_journal_t;

static void (*models_swap_acquire)(void);
static void (*models_swap_release)(void);

enum {
    MODELS_TEST_CRASH_NONE = 0,
    MODELS_TEST_CRASH_AFTER_PREPARED,
    MODELS_TEST_CRASH_AFTER_EXCHANGING_INTENT,
    MODELS_TEST_CRASH_AFTER_EXCHANGE,
    MODELS_TEST_CRASH_AFTER_BACKING_UP_INTENT,
    MODELS_TEST_CRASH_AFTER_LIVE_BACKUP,
    MODELS_TEST_CRASH_AFTER_INSTALLING_INTENT,
    MODELS_TEST_CRASH_AFTER_LIVE_INSTALL,
    MODELS_TEST_CRASH_AFTER_INSTALLED,
    MODELS_TEST_CRASH_AFTER_VERIFY,
    MODELS_TEST_CRASH_AFTER_COMMITTED,
    MODELS_TEST_CRASH_AFTER_BACKUP_REMOVED
};

#ifdef UPDATES_TEST_HOOKS
static int models_test_crash_at;
static unsigned long long models_test_fail_rename_mask;
static int models_test_rename_call;
static unsigned long long models_test_fail_state_mask;
static int models_test_state_call;
static bool models_test_force_no_exchange;
static bool models_test_fail_verify;

static void models_test_crash(int point)
{
    if (models_test_crash_at == point) {
        fflush(NULL);
        exit(77);
    }
}
#else
static void models_test_crash(int point)
{
    (void)point;
}
#endif

void updates_backend_models_set_swap_gate(void (*acquire)(void), void (*release)(void))
{
    models_swap_acquire = acquire;
    models_swap_release = release;
}

static void models_swap_lock(void)
{
    if (models_swap_acquire)
        models_swap_acquire();
}

static void models_swap_unlock(void)
{
    if (models_swap_release)
        models_swap_release();
}

static bool models_path_exists(const char *path)
{
    struct stat info;
    return lstat(path, &info) == 0;
}

static bool models_path_is_dir(const char *path)
{
    struct stat info;
    return stat(path, &info) == 0 && S_ISDIR(info.st_mode);
}

static void models_sync_dir(const char *path)
{
    int flags = O_RDONLY;
#ifdef O_DIRECTORY
    flags |= O_DIRECTORY;
#endif
    int fd = open(path, flags);
    if (fd < 0)
        return;
    while (fsync(fd) != 0 && errno == EINTR) {
    }
    close(fd);
}

static bool models_mkdir_p(const char *path)
{
    char copy[512];
    int written = snprintf(copy, sizeof(copy), "%s", path);
    if (written <= 0 || (size_t)written >= sizeof(copy))
        return false;
    for (char *p = copy + 1; *p; ++p) {
        if (*p != '/')
            continue;
        *p = '\0';
        if (mkdir(copy, 0755) != 0 && errno != EEXIST)
            return false;
        *p = '/';
    }
    if (mkdir(copy, 0755) != 0 && errno != EEXIST)
        return false;
    struct stat info;
    return stat(copy, &info) == 0 && S_ISDIR(info.st_mode);
}

static bool models_remove_tree(const char *path, int depth)
{
    struct stat info;
    if (lstat(path, &info) != 0)
        return errno == ENOENT;
    bool ok = true;
    if (S_ISDIR(info.st_mode)) {
        if (depth > 12)
            return false;
        DIR *folder = opendir(path);
        if (!folder)
            return false;
        struct dirent *entry;
        while ((entry = readdir(folder)) != NULL) {
            if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
                continue;
            char child[640];
            int written = snprintf(child, sizeof(child), "%s/%s", path, entry->d_name);
            if (written <= 0 || (size_t)written >= sizeof(child))
                ok = false;
            else if (!models_remove_tree(child, depth + 1))
                ok = false;
        }
        closedir(folder);
        if (rmdir(path) != 0 && errno != ENOENT)
            ok = false;
    } else if (unlink(path) != 0 && errno != ENOENT) {
        ok = false;
    }
    return ok;
}

static void models_sync_parent(const char *path)
{
    char copy[512];
    int written = snprintf(copy, sizeof(copy), "%s", path);
    if (written <= 0 || (size_t)written >= sizeof(copy))
        return;
    char *slash = strrchr(copy, '/');
    if (!slash || slash == copy)
        return;
    *slash = '\0';
    models_sync_dir(copy);
}

static bool models_move(const char *from, const char *to)
{
#ifdef UPDATES_TEST_HOOKS
    ++models_test_rename_call;
    if (models_test_rename_call <= 63 &&
        (models_test_fail_rename_mask & (1ULL << (models_test_rename_call - 1)))) {
        errno = EIO;
        return false;
    }
#endif
    if (rename(from, to) != 0)
        return false;
    models_sync_parent(from);
    models_sync_parent(to);
    return true;
}

/* Directory exchange where the filesystem supports it: atomic replacement of
 * the live v1 folder with the verified staging folder. Cards/filesystems
 * without exchange return false before changing anything, so the caller can
 * fall back to the gated two-rename swap. */
static bool models_exchange_dirs(const char *left, const char *right)
{
#ifdef UPDATES_TEST_HOOKS
    if (models_test_force_no_exchange) {
        errno = ENOTSUP;
        return false;
    }
#endif
#if defined(__APPLE__)
    if (renamex_np(left, right, RENAME_SWAP) != 0)
        return false;
#elif defined(__linux__) && defined(SYS_renameat2) && defined(AT_FDCWD)
    if (syscall(SYS_renameat2, AT_FDCWD, left, AT_FDCWD, right, 2u) != 0)
        return false;
#else
    errno = ENOSYS;
    return false;
#endif
    models_sync_parent(left);
    models_sync_parent(right);
    return true;
}

/* Checks the small identity of a model package tree: the directory and a
 * readable manifest declaring the wave-model-package format. Full manifest
 * and member validation happened during unpack; this confirms the published
 * tree is complete before the backup is removed. */
static bool models_verify_tree(const char *v1)
{
#ifdef UPDATES_TEST_HOOKS
    if (models_test_fail_verify && !strcmp(v1, APP_UPDATE_MODELS_LIVE))
        return false;
#endif
    struct stat info;
    if (stat(v1, &info) != 0 || !S_ISDIR(info.st_mode))
        return false;
    char manifest[512];
    int written = snprintf(manifest, sizeof(manifest), "%s/manifest.json", v1);
    if (written <= 0 || (size_t)written >= sizeof(manifest))
        return false;
    if (stat(manifest, &info) != 0 || !S_ISREG(info.st_mode) ||
        info.st_size <= 0 || info.st_size > 1024 * 1024)
        return false;
    FILE *file = fopen(manifest, "rb");
    if (!file)
        return false;
    char buffer[4096];
    size_t got = fread(buffer, 1, sizeof(buffer) - 1, file);
    bool ok = !ferror(file);
    fclose(file);
    if (!ok)
        return false;
    buffer[got] = '\0';
    return strstr(buffer, "\"format\"") != NULL &&
           strstr(buffer, "\"wave-model-package\"") != NULL;
}

static bool models_state_write(const models_journal_t *journal)
{
#ifdef UPDATES_TEST_HOOKS
    ++models_test_state_call;
    if (models_test_state_call <= 63 &&
        (models_test_fail_state_mask & (1ULL << (models_test_state_call - 1)))) {
        update_log("models: operation state write failed (test hook)");
        return false;
    }
#endif
    if (!models_mkdir_p(APP_UPDATE_MODELS_PRIVATE_DIR))
        return false;
    FILE *file = fopen(APP_UPDATE_MODELS_STATE_TMP, "wb");
    if (!file)
        return false;
    int written = fprintf(file,
                          "version=1\nphase=%d\nhad_live=%d\nbackup_in_stage=%d\n"
                          "live_ino=%llu\nstage_ino=%llu\n",
                          journal->phase, journal->had_live ? 1 : 0,
                          journal->backup_in_stage ? 1 : 0,
                          journal->live_ino, journal->stage_ino);
    bool ok = written > 0 && fflush(file) == 0 && fsync(fileno(file)) == 0;
    if (fclose(file))
        ok = false;
    if (ok && rename(APP_UPDATE_MODELS_STATE_TMP, APP_UPDATE_MODELS_STATE) != 0)
        ok = false;
    if (!ok) {
        remove(APP_UPDATE_MODELS_STATE_TMP);
        update_log("models: cannot persist operation state");
        return false;
    }
    models_sync_dir(APP_UPDATE_MODELS_PRIVATE_DIR);
    return true;
}

static bool models_state_clear(void)
{
    bool ok = unlink(APP_UPDATE_MODELS_STATE) == 0 || errno == ENOENT;
    remove(APP_UPDATE_MODELS_STATE_TMP);
    models_sync_dir(APP_UPDATE_MODELS_PRIVATE_DIR);
    return ok;
}

static bool models_state_read(models_journal_t *journal)
{
    memset(journal, 0, sizeof(*journal));
    FILE *file = fopen(APP_UPDATE_MODELS_STATE, "rb");
    if (!file)
        return false;
    char line[128];
    bool version_ok = false, phase_ok = false;
    while (fgets(line, sizeof(line), file)) {
        int value = 0;
        unsigned long long large = 0;
        if (sscanf(line, "version=%d", &value) == 1 && value == 1)
            version_ok = true;
        else if (sscanf(line, "phase=%d", &value) == 1 &&
                 value >= MODELS_PHASE_PREPARED && value <= MODELS_PHASE_COMMITTED) {
            journal->phase = value;
            phase_ok = true;
        } else if (sscanf(line, "had_live=%d", &value) == 1) {
            journal->had_live = value != 0;
        } else if (sscanf(line, "backup_in_stage=%d", &value) == 1) {
            journal->backup_in_stage = value != 0;
        } else if (sscanf(line, "live_ino=%llu", &large) == 1) {
            journal->live_ino = large;
        } else if (sscanf(line, "stage_ino=%llu", &large) == 1) {
            journal->stage_ino = large;
        }
    }
    bool read_ok = !ferror(file);
    fclose(file);
    return read_ok && version_ok && phase_ok;
}

/* Puts the last verified tree back in place (or removes an uncommitted first
 * install) and clears the journal. Idempotent so recovery can be retried. */
static bool models_rollback_tree(const models_journal_t *journal)
{
    if (journal->had_live) {
        if (journal->backup_in_stage) {
            if (models_path_is_dir(APP_UPDATE_MODELS_STAGE_V1)) {
                if (models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                    if (!models_mkdir_p(APP_UPDATE_MODELS_BACKUP_ROOT "/wave-classifiers"))
                        return false;
                    models_remove_tree(APP_UPDATE_MODELS_BACKUP_V1, 0);
                    if (!models_move(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_BACKUP_V1))
                        return false;
                }
                if (!models_mkdir_p(MODELS_ROOT "/wave-classifiers") ||
                    !models_move(APP_UPDATE_MODELS_STAGE_V1, APP_UPDATE_MODELS_LIVE))
                    return false;
            } else if (!models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                return false;
            }
        } else if (models_path_is_dir(APP_UPDATE_MODELS_BACKUP_V1)) {
            if (models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                if (!models_mkdir_p(APP_UPDATE_MODELS_STAGE_ROOT "/wave-classifiers"))
                    return false;
                models_remove_tree(APP_UPDATE_MODELS_STAGE_V1, 0);
                if (!models_move(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_STAGE_V1))
                    return false;
            }
            if (!models_mkdir_p(MODELS_ROOT "/wave-classifiers") ||
                !models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE))
                return false;
        } else if (!models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
            return false;
        }
    } else if (models_path_exists(APP_UPDATE_MODELS_LIVE)) {
        if (!models_remove_tree(APP_UPDATE_MODELS_LIVE, 0))
            return false;
    }
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    models_state_clear();
    models_sync_dir(MODELS_ROOT);
    return true;
}

/* Publishes the already unpacked and manifest-checked staging tree. An
 * exchange-capable filesystem swaps the folders atomically; otherwise the
 * old tree is moved to the private backup, the new tree takes its place, and
 * the HTTP swap gate holds new /models requests across both renames. */
static bool models_publish_staged(void)
{
#ifdef UPDATES_TEST_HOOKS
    models_test_rename_call = 0;
    models_test_state_call = 0;
#endif
    if (!models_mkdir_p(APP_UPDATE_MODELS_PRIVATE_DIR))
        return false;
    if (!models_path_is_dir(APP_UPDATE_MODELS_STAGE_V1)) {
        update_log("models: no staged package to publish");
        return false;
    }
    if (!models_verify_tree(APP_UPDATE_MODELS_STAGE_V1)) {
        update_log("models: staged package verification failed");
        models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
        return false;
    }
    if (!models_mkdir_p(MODELS_ROOT "/wave-classifiers")) {
        update_log("models: cannot create model package folder");
        models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
        return false;
    }
    bool had_live = models_path_is_dir(APP_UPDATE_MODELS_LIVE);
    models_journal_t journal;
    memset(&journal, 0, sizeof(journal));
    journal.phase = MODELS_PHASE_PREPARED;
    journal.had_live = had_live;
    if (had_live) {
        struct stat info;
        if (stat(APP_UPDATE_MODELS_LIVE, &info) != 0)
            return false;
        journal.live_ino = (unsigned long long)info.st_ino;
    }
    if (!models_state_write(&journal)) {
        models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
        return false;
    }
    models_test_crash(MODELS_TEST_CRASH_AFTER_PREPARED);

    if (had_live) {
        struct stat staged_info;
        bool exchange_tried = false;
#ifdef UPDATES_TEST_HOOKS
        exchange_tried = !models_test_force_no_exchange;
#else
        exchange_tried = true;
#endif
        if (exchange_tried && stat(APP_UPDATE_MODELS_STAGE_V1, &staged_info) == 0) {
            journal.stage_ino = (unsigned long long)staged_info.st_ino;
            journal.phase = MODELS_PHASE_EXCHANGING;
            if (!models_state_write(&journal)) {
                models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
                models_state_clear();
                return false;
            }
            models_test_crash(MODELS_TEST_CRASH_AFTER_EXCHANGING_INTENT);
            if (models_exchange_dirs(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_STAGE_V1)) {
                models_test_crash(MODELS_TEST_CRASH_AFTER_EXCHANGE);
                journal.phase = MODELS_PHASE_INSTALLED;
                journal.backup_in_stage = true;
                if (!models_state_write(&journal)) {
                    if (models_exchange_dirs(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_STAGE_V1)) {
                        models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
                        models_state_clear();
                    }
                    return false;
                }
                models_test_crash(MODELS_TEST_CRASH_AFTER_INSTALLED);
                if (!models_verify_tree(APP_UPDATE_MODELS_LIVE)) {
                    update_log("models: published tree verification failed");
                    models_rollback_tree(&journal);
                    return false;
                }
                models_test_crash(MODELS_TEST_CRASH_AFTER_VERIFY);
                journal.phase = MODELS_PHASE_COMMITTED;
                if (!models_state_write(&journal)) {
                    models_rollback_tree(&journal);
                    return false;
                }
                models_test_crash(MODELS_TEST_CRASH_AFTER_COMMITTED);
                models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
                models_test_crash(MODELS_TEST_CRASH_AFTER_BACKUP_REMOVED);
                models_state_clear();
                models_sync_dir(MODELS_ROOT);
                sync();
                update_log("models: published by folder exchange");
                return true;
            }
            update_log("models: folder exchange unavailable (%s), using backup rename",
                       strerror(errno));
        }

        models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
        if (!models_mkdir_p(APP_UPDATE_MODELS_BACKUP_ROOT "/wave-classifiers")) {
            models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
            models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
            models_state_clear();
            return false;
        }
        journal.phase = MODELS_PHASE_BACKING_UP;
        journal.backup_in_stage = false;
        if (!models_state_write(&journal)) {
            models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
            models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
            models_state_clear();
            return false;
        }
        models_swap_lock();
        models_test_crash(MODELS_TEST_CRASH_AFTER_BACKING_UP_INTENT);
        if (!models_move(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_BACKUP_V1)) {
            update_log("models: backup rename failed (%s)", strerror(errno));
            models_swap_unlock();
            models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
            models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
            models_state_clear();
            return false;
        }
        models_test_crash(MODELS_TEST_CRASH_AFTER_LIVE_BACKUP);
        journal.phase = MODELS_PHASE_INSTALLING;
        if (!models_state_write(&journal)) {
            bool restored = models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE);
            models_swap_unlock();
            if (restored) {
                models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
                models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
                models_state_clear();
            }
            return false;
        }
        models_test_crash(MODELS_TEST_CRASH_AFTER_INSTALLING_INTENT);
        if (!models_move(APP_UPDATE_MODELS_STAGE_V1, APP_UPDATE_MODELS_LIVE)) {
            update_log("models: install rename failed (%s)", strerror(errno));
            bool restored = models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE);
            models_swap_unlock();
            if (restored) {
                update_log("models: old model package restored");
                models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
                models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
                models_state_clear();
            } else {
                update_log("models: immediate restore failed, keeping journal");
            }
            return false;
        }
        models_swap_unlock();
        models_test_crash(MODELS_TEST_CRASH_AFTER_LIVE_INSTALL);
        journal.phase = MODELS_PHASE_INSTALLED;
        if (!models_state_write(&journal)) {
            models_rollback_tree(&journal);
            return false;
        }
    } else {
        journal.phase = MODELS_PHASE_INSTALLING;
        if (!models_state_write(&journal)) {
            models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
            models_state_clear();
            return false;
        }
        models_test_crash(MODELS_TEST_CRASH_AFTER_INSTALLING_INTENT);
        if (!models_move(APP_UPDATE_MODELS_STAGE_V1, APP_UPDATE_MODELS_LIVE)) {
            update_log("models: first install rename failed (%s)", strerror(errno));
            models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
            models_state_clear();
            return false;
        }
        models_test_crash(MODELS_TEST_CRASH_AFTER_LIVE_INSTALL);
        journal.phase = MODELS_PHASE_INSTALLED;
        if (!models_state_write(&journal)) {
            models_rollback_tree(&journal);
            return false;
        }
    }
    models_test_crash(MODELS_TEST_CRASH_AFTER_INSTALLED);
    if (!models_verify_tree(APP_UPDATE_MODELS_LIVE)) {
        update_log("models: published tree verification failed");
        models_rollback_tree(&journal);
        return false;
    }
    models_test_crash(MODELS_TEST_CRASH_AFTER_VERIFY);
    journal.phase = MODELS_PHASE_COMMITTED;
    if (!models_state_write(&journal)) {
        models_rollback_tree(&journal);
        return false;
    }
    models_test_crash(MODELS_TEST_CRASH_AFTER_COMMITTED);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_test_crash(MODELS_TEST_CRASH_AFTER_BACKUP_REMOVED);
    models_state_clear();
    models_sync_dir(MODELS_ROOT);
    sync();
    update_log("models: published with backup");
    return true;
}

bool updates_backend_models_recover(void)
{
    if (!models_path_exists(APP_UPDATE_MODELS_STATE)) {
        bool cleaned = false;
        if (models_path_exists(APP_UPDATE_MODELS_STAGE_ROOT)) {
            models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
            cleaned = true;
        }
        if (models_path_exists(APP_UPDATE_MODELS_BACKUP_ROOT)) {
            models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
            cleaned = true;
        }
        remove(APP_UPDATE_MODELS_STATE_TMP);
        if (cleaned)
            models_sync_dir(APP_UPDATE_MODELS_PRIVATE_DIR);
        return true;
    }
    models_journal_t journal;
    if (!models_state_read(&journal)) {
        update_log("models: unreadable operation state, restoring backup if needed");
        bool ok = true;
        if (!models_path_is_dir(APP_UPDATE_MODELS_LIVE) &&
            models_path_is_dir(APP_UPDATE_MODELS_BACKUP_V1)) {
            ok = models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                 models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE);
        }
        if (!ok)
            return false;
        models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
        models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
        models_state_clear();
        sync();
        return true;
    }
    bool ok = true;
    switch (journal.phase) {
    case MODELS_PHASE_PREPARED:
        break;
    case MODELS_PHASE_BACKING_UP:
        if (journal.had_live) {
            if (models_path_is_dir(APP_UPDATE_MODELS_BACKUP_V1)) {
                if (models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                    struct stat info;
                    if (stat(APP_UPDATE_MODELS_LIVE, &info) == 0 &&
                        (unsigned long long)info.st_ino == journal.live_ino) {
                        models_remove_tree(APP_UPDATE_MODELS_BACKUP_V1, 0);
                    } else {
                        models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
                        ok = models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                             models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE);
                    }
                } else {
                    ok = models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                         models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE);
                }
            } else if (!models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                update_log("models: recovery: no verified model package to restore");
                ok = false;
            }
        }
        break;
    case MODELS_PHASE_EXCHANGING:
        if (journal.had_live) {
            struct stat live_info, stage_info;
            bool have_live = stat(APP_UPDATE_MODELS_LIVE, &live_info) == 0 &&
                             S_ISDIR(live_info.st_mode);
            bool have_stage = stat(APP_UPDATE_MODELS_STAGE_V1, &stage_info) == 0 &&
                              S_ISDIR(stage_info.st_mode);
            bool exchanged = (have_live &&
                              (unsigned long long)live_info.st_ino == journal.stage_ino) ||
                             (!have_live && have_stage &&
                              (unsigned long long)stage_info.st_ino == journal.live_ino);
            if (exchanged) {
                if (have_live && have_stage) {
                    if (!models_exchange_dirs(APP_UPDATE_MODELS_LIVE,
                                              APP_UPDATE_MODELS_STAGE_V1)) {
                        models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
                        ok = models_mkdir_p(APP_UPDATE_MODELS_BACKUP_ROOT "/wave-classifiers") &&
                             models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                             models_move(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_BACKUP_V1) &&
                             models_move(APP_UPDATE_MODELS_STAGE_V1, APP_UPDATE_MODELS_LIVE);
                    }
                } else if (!have_live && have_stage) {
                    ok = models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                         models_move(APP_UPDATE_MODELS_STAGE_V1, APP_UPDATE_MODELS_LIVE);
                }
            }
        }
        break;
    case MODELS_PHASE_INSTALLING:
        if (journal.had_live) {
            if (models_path_is_dir(APP_UPDATE_MODELS_BACKUP_V1)) {
                if (models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                    if (!models_mkdir_p(APP_UPDATE_MODELS_STAGE_ROOT "/wave-classifiers")) {
                        ok = false;
                        break;
                    }
                    models_remove_tree(APP_UPDATE_MODELS_STAGE_V1, 0);
                    if (!models_move(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_STAGE_V1)) {
                        ok = false;
                        break;
                    }
                }
                ok = models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                     models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE);
            } else if (!models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                ok = false;
            }
        } else if (models_path_exists(APP_UPDATE_MODELS_LIVE)) {
            ok = models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
        }
        break;
    case MODELS_PHASE_INSTALLED:
        if (journal.had_live) {
            if (journal.backup_in_stage) {
                if (models_path_is_dir(APP_UPDATE_MODELS_STAGE_V1)) {
                    if (models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                        if (!models_mkdir_p(APP_UPDATE_MODELS_BACKUP_ROOT "/wave-classifiers")) {
                            ok = false;
                            break;
                        }
                        models_remove_tree(APP_UPDATE_MODELS_BACKUP_V1, 0);
                        if (!models_move(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_BACKUP_V1)) {
                            ok = false;
                            break;
                        }
                    }
                    ok = models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                         models_move(APP_UPDATE_MODELS_STAGE_V1, APP_UPDATE_MODELS_LIVE);
                } else if (!models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                    ok = false;
                }
            } else if (models_path_is_dir(APP_UPDATE_MODELS_BACKUP_V1)) {
                if (models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                    if (!models_mkdir_p(APP_UPDATE_MODELS_STAGE_ROOT "/wave-classifiers")) {
                        ok = false;
                        break;
                    }
                    models_remove_tree(APP_UPDATE_MODELS_STAGE_V1, 0);
                    if (!models_move(APP_UPDATE_MODELS_LIVE, APP_UPDATE_MODELS_STAGE_V1)) {
                        ok = false;
                        break;
                    }
                }
                ok = models_mkdir_p(MODELS_ROOT "/wave-classifiers") &&
                     models_move(APP_UPDATE_MODELS_BACKUP_V1, APP_UPDATE_MODELS_LIVE);
            } else if (!models_path_is_dir(APP_UPDATE_MODELS_LIVE)) {
                ok = false;
            }
        } else if (models_path_exists(APP_UPDATE_MODELS_LIVE)) {
            ok = models_remove_tree(APP_UPDATE_MODELS_LIVE, 0);
        }
        break;
    case MODELS_PHASE_COMMITTED:
        break;
    default:
        ok = false;
        break;
    }
    if (!ok) {
        update_log("models: recovery incomplete phase=%d", journal.phase);
        return false;
    }
    models_remove_tree(APP_UPDATE_MODELS_STAGE_ROOT, 0);
    models_remove_tree(APP_UPDATE_MODELS_BACKUP_ROOT, 0);
    models_state_clear();
    models_sync_dir(MODELS_ROOT);
    sync();
    update_log("models: recovered phase=%d", journal.phase);
    return true;
}

static bool install_models_from_part(const char *part_path)
{
    FILE *archive = fopen(part_path, "rb");
    if (!archive) {
        update_log("models: cannot open part %s (%s)", part_path, strerror(errno));
        return false;
    }
    char why[256] = {0};
    bool unpacked = models_bundle_unpack(archive, APP_UPDATE_MODELS_UNPACK_BASE,
                                         why, sizeof(why));
    fclose(archive);
    remove(part_path);
    if (!unpacked) {
        update_log("models: unpack failed (%s)", why);
        return false;
    }
    return models_publish_staged();
}

static bool install_models_release(const release_t *release)
{
    if (!updates_backend_models_recover()) {
        update_log("models: previous operation could not be recovered");
        return false;
    }
    if (!release || !release->models_size)
        return false;
    if (!updates_backend_models_download_part(release, &download_percent)) {
        update_log("models: package download failed");
        return false;
    }
    return install_models_from_part(APP_UPDATE_MODELS_PART);
}

#else
void updates_backend_models_set_swap_gate(void (*acquire)(void), void (*release)(void))
{
    (void)acquire;
    (void)release;
}

bool updates_backend_models_recover(void)
{
    return true;
}
#endif /* UPDATES_HAVE_CURL && !_WIN32 */

/* ------------------------------------------------------------------ */
/* Worker thread                                                        */
/* ------------------------------------------------------------------ */

enum { JOB_NONE = 0, JOB_CHECK, JOB_INSTALL, JOB_MODELS };

static int job_kind;
static bool job_ok;
static int models_release_index = -1;
#ifdef UPDATES_HAVE_CURL
static int finished;
static pthread_t worker_thread;
#endif

static void run_job(void)
{
    if (job_kind == JOB_CHECK) {
        job_ok = list_releases();
        if (job_ok)
            update_log("check: %d releases", pending.count);
        else
            update_log("check: list failed");
    } else if (job_kind == JOB_INSTALL) {
#if defined(UPDATES_HAVE_CURL) && !defined(_WIN32)
        job_ok = install_release();
#else
        job_ok = true;
#endif
    } else if (job_kind == JOB_MODELS) {
#if defined(UPDATES_HAVE_CURL) && !defined(_WIN32)
        job_ok = models_release_index >= 0 && models_release_index < updates.count &&
                 install_models_release(&updates.items[models_release_index]);
#else
#ifdef PREVIEW
        job_ok = !preview_models_fail;
#else
        job_ok = true;
#endif
#endif
    }
}

static void finish_job(void)
{
    if (job_kind == JOB_CHECK) {
        if (job_ok)
            updates = pending;
        updates.status = !job_ok ? (last_check_error ? last_check_error : UPDATE_STATUS_CHECK_FAILED) :
                         updates.count ? NULL : UPDATE_STATUS_NO_RELEASES;
    } else if (job_kind == JOB_INSTALL) {
        updates.installed = job_ok;
        updates.status = job_ok ? UPDATE_STATUS_INSTALLED : UPDATE_STATUS_FAILED;
    } else if (job_kind == JOB_MODELS) {
        updates.models_installed = job_ok;
        updates.status = job_ok ? NULL : UPDATE_STATUS_FAILED;
        update_log("models: job %s", job_ok ? "done" : "failed");
    }
    updates.busy = false;
    job_kind = JOB_NONE;
    models_release_index = -1;
}

#ifdef UPDATES_HAVE_CURL
static void *worker_main(void *unused)
{
    thread_label("updates");
    (void)unused;
    run_job();
    __atomic_store_n(&finished, true, __ATOMIC_RELEASE);
    return NULL;
}
#endif

static void start_job(int kind)
{
    job_kind = kind;
    updates.busy = true;
    updates.percent = download_percent = 0;
    updates.status = kind == JOB_CHECK ? UPDATE_STATUS_CHECKING : UPDATE_STATUS_DOWNLOADING;
#ifdef UPDATES_HAVE_CURL
    finished = false;
    if (pthread_create(&worker_thread, NULL, worker_main, NULL)) {
        job_kind = JOB_NONE;
        updates.busy = false;
        updates.status = UPDATE_STATUS_NO_CURL;
    }
#else
    run_job();
    finish_job();
#endif
}

/* Public API                                                           */
/* ------------------------------------------------------------------ */

const updates_t *updates_backend(void)
{
#ifdef UPDATES_HAVE_CURL
    if (updates.busy) {
        updates.percent = __atomic_load_n(&download_percent, __ATOMIC_RELAXED);
        if (__atomic_load_n(&finished, __ATOMIC_ACQUIRE)) {
            pthread_join(worker_thread, NULL);
            finish_job();
        }
    }
#endif
    return &updates;
}

void updates_backend_boot(void)
{
    update_log("launch %s", APP_VERSION);
}

void updates_backend_check(void)
{
    if (!updates_backend()->busy && !updates.installed)
        start_job(JOB_CHECK);
}

void updates_backend_install(int index)
{
    if (updates_backend()->busy || updates.installed || index < 0 ||
        index >= updates.count || !updates.items[index].available)
        return;
    release_index = index;
    start_job(JOB_INSTALL);
}

bool updates_backend_models_install(int index)
{
    if (updates_backend()->busy || index < 0 || index >= updates.count)
        return false;
    const release_t *release = &updates.items[index];
    if (!release->models_size)
        return false;
#if defined(UPDATES_HAVE_CURL) && !defined(_WIN32)
    if (!valid_sha256_digest(release->models_digest))
        return false;
#else
    (void)release;
#endif
    models_release_index = index;
    start_job(JOB_MODELS);
    return true;
}

models_offer_t updates_backend_models_offer(const updates_t *u)
{
    models_offer_t offer = {.found = false, .has_package = false, .index = -1,
                            .size = 0, .space = 0};
    if (!u)
        return offer;
    char current[24];
    snprintf(current, sizeof(current), "v%s", APP_VERSION);
    for (int i = 0; i < u->count; ++i) {
        const release_t *item = &u->items[i];
        if (strcmp(item->tag, current) != 0)
            continue;
        offer.found = true;
        if (!item->models_size || !valid_sha256_digest(item->models_digest))
            break;
#ifdef PREVIEW
        if (!preview_models_asset)
            break;
#endif
        offer.has_package = true;
        offer.index = i;
        offer.size = item->models_size;
        offer.space = updates_backend_models_space_needed(item->models_size);
        break;
    }
    return offer;
}

models_flow_t updates_models_flow_step(models_flow_t flow, models_event_t event,
                                       const models_offer_t *offer,
                                       const updates_t *u, bool *start_install)
{
    if (start_install)
        *start_install = false;
    switch (event) {
    case MODELS_EVENT_OPEN:
        return offer && offer->has_package ? MODELS_FLOW_CONFIRM : MODELS_FLOW_MANUAL;
    case MODELS_EVENT_CONFIRM:
        if (flow != MODELS_FLOW_CONFIRM)
            return flow;
        if (!offer || !offer->has_package)
            return MODELS_FLOW_MANUAL;
        if (!u || u->busy)
            return flow;
        if (start_install)
            *start_install = true;
        return MODELS_FLOW_RUNNING;
    case MODELS_EVENT_RETRY:
        if (flow != MODELS_FLOW_ERROR)
            return flow;
        if (!offer || !offer->has_package || !u || u->busy)
            return flow;
        if (start_install)
            *start_install = true;
        return MODELS_FLOW_RUNNING;
    case MODELS_EVENT_CANCEL:
    case MODELS_EVENT_CLOSE:
        return flow == MODELS_FLOW_RUNNING ? flow : MODELS_FLOW_NONE;
    case MODELS_EVENT_TICK:
        if (flow != MODELS_FLOW_RUNNING)
            return flow;
        if (!u)
            return MODELS_FLOW_ERROR;
        if (u->busy)
            return MODELS_FLOW_RUNNING;
        return u->models_installed ? MODELS_FLOW_SUCCESS : MODELS_FLOW_ERROR;
    default:
        return flow;
    }
}
