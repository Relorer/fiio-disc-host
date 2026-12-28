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
 * binary install puts the old web folder back. The app icon is a third asset,
 * put in place after the binary is published and treated as cosmetic: an icon
 * that cannot be fetched never fails the update.
 *
 * The repository to poll is configurable: env HOST_UPDATE_REPO, then the
 * file APP_DATA_ROOT "/update-source", then the APP_UPDATE_REPO macro.
 * The firmware-sysroot build (build_v273.sh) defines UPDATES_HAVE_CURL and
 * links libcurl; other builds fall back to demo releases so the whole flow
 * stays exercisable (Windows preview, syntax checks). */
#include "thread_label.h"
#include "updates_backend.h"
#include "power_manager.h"

#include "app.h"
#include "localization.h"
#include "web_bundle.h"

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
/* The same release's app icon (the PNG the card's file browser shows next to
 * app.json), so the icon the user sees on the player follows the release too. */
#ifndef APP_UPDATE_ICON_ASSET
#define APP_UPDATE_ICON_ASSET "fiio-disc-host-icon.png"
#endif
/* The same release's isolated BitTorrent worker binary ("transfer"). */
#ifndef APP_UPDATE_TRANSFER_ASSET
#define APP_UPDATE_TRANSFER_ASSET "fiio-disc-host-transfer-fw273-v1.bin"
#endif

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
/* Minimal JSON reader (enough for the GitHub releases payload)        */
/* ------------------------------------------------------------------ */

/* The parser is only compiled with libcurl; the demo releases path does
 * not need it and -Werror would flag it as unused otherwise. */
#ifdef UPDATES_HAVE_CURL

typedef enum { JV_NULL, JV_BOOL, JV_NUM, JV_STR, JV_ARR, JV_OBJ } json_type;

typedef struct json_val json_val;
struct json_val {
    json_type type;
    char *str;
    double num;
    bool boolean;
    json_val *children;
    char **keys;
    int count;
};

static const char *json_skip(const char *p)
{
    while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')
        ++p;
    return p;
}

/* Append one UTF-8 encoded codepoint (caller guarantees < 0x110000). */
static bool json_push_cp(char **buf, size_t *used, size_t *capacity, unsigned cp)
{
    char enc[4];
    int n = 0;
    if (cp < 0x80) {
        enc[n++] = (char)cp;
    } else if (cp < 0x800) {
        enc[n++] = (char)(0xC0 | cp >> 6);
        enc[n++] = (char)(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
        enc[n++] = (char)(0xE0 | cp >> 12);
        enc[n++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        enc[n++] = (char)(0x80 | (cp & 0x3F));
    } else {
        enc[n++] = (char)(0xF0 | cp >> 18);
        enc[n++] = (char)(0x80 | ((cp >> 12) & 0x3F));
        enc[n++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        enc[n++] = (char)(0x80 | (cp & 0x3F));
    }
    for (int i = 0; i < n; ++i) {
        if (*used + 1 >= *capacity) {
            size_t grown_size = *capacity * 2;
            char *grown = realloc(*buf, grown_size);
            if (!grown)
                return false;
            *buf = grown;
            *capacity = grown_size;
        }
        (*buf)[(*used)++] = enc[i];
    }
    return true;
}

static const char *json_hex4(const char *p, unsigned *out)
{
    unsigned cp = 0;
    for (int i = 0; i < 4; ++i) {
        char h = *p++;
        unsigned digit;
        if (h >= '0' && h <= '9')
            digit = (unsigned)(h - '0');
        else if (h >= 'a' && h <= 'f')
            digit = (unsigned)(h - 'a' + 10);
        else if (h >= 'A' && h <= 'F')
            digit = (unsigned)(h - 'A' + 16);
        else
            return NULL;
        cp = cp * 16 + digit;
    }
    *out = cp;
    return p;
}

static const char *json_string(json_val *out, const char *p)
{
    if (*p != '"')
        return NULL;
    ++p;
    size_t capacity = 64, used = 0;
    char *value = malloc(capacity);
    if (!value)
        return NULL;
    for (;;) {
        char ch = *p;
        if (ch == '\0') {
            free(value);
            return NULL;
        }
        if (ch == '"') {
            ++p;
            break;
        }
        if (ch == '\\') {
            ++p;
            char esc = *p++;
            if (!esc) {
                free(value);
                return NULL;
            }
            switch (esc) {
            case 'n': ch = '\n'; break;
            case 't': ch = '\t'; break;
            case 'r': ch = '\r'; break;
            case 'b': ch = '\b'; break;
            case 'f': ch = '\f'; break;
            case 'u': {
                unsigned cp = 0;
                p = json_hex4(p, &cp);
                if (!p) {
                    free(value);
                    return NULL;
                }
                /* Combine surrogate pairs into the astral codepoint. */
                if (cp >= 0xD800 && cp <= 0xDBFF && p[0] == '\\' && p[1] == 'u') {
                    unsigned low = 0;
                    const char *after = json_hex4(p + 2, &low);
                    if (after && low >= 0xDC00 && low <= 0xDFFF) {
                        cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
                        p = after;
                    }
                }
                if (!json_push_cp(&value, &used, &capacity, cp)) {
                    free(value);
                    return NULL;
                }
                continue;
            }
            default:
                ch = esc;
            }
        } else {
            ++p;
        }
        /* Literal JSON text is already UTF-8. Only Unicode escapes need encoding. */
        if (used + 1 >= capacity) {
            char *grown = realloc(value, capacity * 2);
            if (!grown) {
                free(value);
                return NULL;
            }
            value = grown;
            capacity *= 2;
        }
        value[used++] = ch;
    }
    value[used] = '\0';
    out->type = JV_STR;
    out->str = value;
    return p;
}

static void json_free(json_val *value)
{
    for (int i = 0; i < value->count; ++i) {
        if (value->keys)
            free(value->keys[i]);
        json_free(&value->children[i]);
    }
    free(value->children);
    free(value->keys);
    if (value->type == JV_STR)
        free(value->str);
    value->children = NULL;
    value->keys = NULL;
}

static const char *json_value(json_val *out, const char *p);

static const char *json_array(json_val *out, const char *p)
{
    out->type = JV_ARR;
    ++p;
    int capacity = 8;
    out->children = malloc((size_t)capacity * sizeof(*out->children));
    if (!out->children)
        return NULL;
    p = json_skip(p);
    if (*p == ']')
        return p + 1;
    for (;;) {
        if (out->count == capacity) {
            capacity *= 2;
            json_val *grown = realloc(out->children, (size_t)capacity * sizeof(*grown));
            if (!grown)
                return NULL;
            out->children = grown;
        }
        p = json_value(&out->children[out->count], p);
        if (!p) {
            json_free(&out->children[out->count]);
            return NULL;
        }
        ++out->count;
        p = json_skip(p);
        if (*p == ',') {
            ++p;
            continue;
        }
        if (*p == ']')
            return p + 1;
        return NULL;
    }
}

static const char *json_object(json_val *out, const char *p)
{
    out->type = JV_OBJ;
    ++p;
    int capacity = 8;
    out->children = malloc((size_t)capacity * sizeof(*out->children));
    out->keys = malloc((size_t)capacity * sizeof(*out->keys));
    if (!out->children || !out->keys)
        return NULL;
    p = json_skip(p);
    if (*p == '}')
        return p + 1;
    for (;;) {
        json_val key;
        memset(&key, 0, sizeof(key));
        p = json_skip(p);
        p = json_string(&key, p);
        if (!p)
            return NULL;
        p = json_skip(p);
        if (*p != ':') {
            free(key.str);
            return NULL;
        }
        ++p;
        if (out->count == capacity) {
            capacity *= 2;
            json_val *grown = realloc(out->children, (size_t)capacity * sizeof(*grown));
            if (grown)
                out->children = grown;
            char **keys = realloc(out->keys, (size_t)capacity * sizeof(*keys));
            if (keys)
                out->keys = keys;
            if (!grown || !keys)
                return NULL;
        }
        p = json_value(&out->children[out->count], p);
        if (!p) {
            json_free(&out->children[out->count]);
            free(key.str);
            return NULL;
        }
        out->keys[out->count] = key.str;
        key.str = NULL;
        ++out->count;
        p = json_skip(p);
        if (*p == ',') {
            ++p;
            continue;
        }
        if (*p == '}')
            return p + 1;
        return NULL;
    }
}

static const char *json_value(json_val *out, const char *p)
{
    memset(out, 0, sizeof(*out));
    p = json_skip(p);
    if (*p == '"')
        return json_string(out, p);
    if (*p == '{')
        return json_object(out, p);
    if (*p == '[')
        return json_array(out, p);
    if (!strncmp(p, "true", 4)) {
        out->type = JV_BOOL;
        out->boolean = true;
        return p + 4;
    }
    if (!strncmp(p, "false", 5)) {
        out->type = JV_BOOL;
        return p + 5;
    }
    if (!strncmp(p, "null", 4)) {
        out->type = JV_NULL;
        return p + 4;
    }
    char *end = NULL;
    double num = strtod(p, &end);
    if (end && end != p) {
        out->type = JV_NUM;
        out->num = num;
        return end;
    }
    return NULL;
}

static const json_val *json_get(const json_val *object, const char *key)
{
    for (int i = 0; i < object->count; ++i)
        if (!strcmp(object->keys[i], key))
            return &object->children[i];
    return NULL;
}

#endif /* UPDATES_HAVE_CURL */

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
    if (total > 6 && strncasecmp(buffer, "Date:", 5) == 0) {
        const char *val = buffer + 5;
        while (*val == ' ' || *val == '\t')
            ++val;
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

#ifdef UPDATES_HAVE_CURL

/* Maps a releases payload onto `pending`. Split out of list_releases() so the
 * asset rules - which release is installable and which halves it carries -
 * can be tested against a canned payload. */
static void fill_releases(const json_val *root)
{
    memset(&pending, 0, sizeof(pending));
    for (int i = 0; i < root->count && pending.count < 20; ++i) {
        const json_val *entry = &root->children[i];
        if (entry->type != JV_OBJ)
            continue;
        const json_val *tag = json_get(entry, "tag_name");
        const json_val *draft = json_get(entry, "draft");
        const json_val *pre = json_get(entry, "prerelease");
        const json_val *assets = json_get(entry, "assets");
        const json_val *body = json_get(entry, "body");
        if (!tag || tag->type != JV_STR || !tag->str)
            continue;
        if ((draft && draft->type == JV_BOOL && draft->boolean) ||
            (pre && pre->type == JV_BOOL && pre->boolean) ||
            !assets || assets->type != JV_ARR)
            continue;
        if (version_number(tag->str) < 0)
            continue;
        release_t *item = &pending.items[pending.count++];
        memset(item, 0, sizeof(*item));
        copy_str(item->tag, sizeof(item->tag), tag->str);
        if (body && body->type == JV_STR)
            copy_str(item->notes, sizeof(item->notes), body->str);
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
            bool binary = !strcmp(name->str, APP_UPDATE_ASSET);
            bool web = !strcmp(name->str, APP_UPDATE_WEB_ASSET);
            bool icon = !strcmp(name->str, APP_UPDATE_ICON_ASSET);
            bool transfer = !strcmp(name->str, APP_UPDATE_TRANSFER_ASSET);
            if (!binary && !web && !icon && !transfer)
                continue;
            unsigned bytes = (unsigned)size->num;
            /* GitHub adds the digest only once an upload finished, so an
             * asset without one, or outside the card's limits, is skipped. The
             * icon is a small PNG, so its tight cap refuses a wrong upload. */
            unsigned lowest = (binary || transfer) ? 4096u : 1024u;
            unsigned highest = icon ? 512u * 1024u : 32u * 1024u * 1024u;
            bool usable = strlen(digest->str) == 71 && !strncmp(digest->str, "sha256:", 7) &&
                          bytes >= lowest && bytes <= highest;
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
            } else if (usable && icon) {
                item->icon_size = bytes;
                copy_str(item->icon_digest, sizeof(item->icon_digest), digest->str);
            } else if (usable && transfer) {
                item->transfer_size = bytes;
                copy_str(item->transfer_digest, sizeof(item->transfer_digest), digest->str);
            }
        }
    }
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
    return true;
}

#else /* !UPDATES_HAVE_CURL: demo releases for preview/syntax-check builds */

static bool list_releases(void)
{
    int current = version_number("v" APP_VERSION);
    const char *tags[3] = {"v9.9.9", "v0.0.3", "v0.0.2"};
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

/* What a downloaded part file has to look like before its digest is believed:
 * every asset type is guarded by its own magic, so a wrong or truncated file
 * never reaches the app. The asset size floors in fill_releases() guarantee
 * the offsets read here exist. */
enum asset_kind { ASSET_BINARY, ASSET_ARCHIVE, ASSET_IMAGE };

/* Maps the downloaded file, checks it starts the way its asset type must and
 * compares its SHA-256 with the digest GitHub reports for the asset. The
 * firmware ships OpenSSL 1.1; the other sonames are tried too so the digest
 * check never depends on one exact library name. */
static bool verify_download(FILE *file, unsigned size, const char *digest, int kind)
{
    struct stat info;
    if (fflush(file) || fsync(fileno(file)) || fstat(fileno(file), &info) ||
        info.st_size != (off_t)size) {
        update_log("verify: size mismatch or sync error");
        return false;
    }
    static const char *sonames[] = {"libcrypto.so.1.1", "libcrypto.so.3",
                                    "libcrypto.so.1.0.0", "libcrypto.so"};
    void *lib = NULL;
    for (size_t i = 0; i < sizeof(sonames) / sizeof(sonames[0]) && !lib; ++i)
        lib = dlopen(sonames[i], RTLD_NOW);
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
        /* A binary has to be a MIPS ELF, an archive has to open with a ustar
         * record, an icon with a PNG signature and its IHDR chunk: the guards
         * exist so a wrong file is never read into the app. */
        bool shape = kind == ASSET_BINARY
                         ? (!memcmp(bytes, "\177ELF\1\1", 6) && bytes[18] == 8 &&
                            bytes[19] == 0)
                         : kind == ASSET_ARCHIVE
                         ? !memcmp(bytes + 257, "ustar", 5)
                         : !memcmp(bytes, "\x89PNG\r\n\x1a\n", 8) && !memcmp(bytes + 12, "IHDR", 4);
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
                       kind == ASSET_BINARY ? "ELF"
                                            : kind == ASSET_ARCHIVE ? "ustar" : "PNG");
        }
        munmap(map, size);
    }
    dlclose(lib);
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

/* The release's app icon: the PNG the card's file browser shows next to
 * app.json. It is cosmetic and not tied to the binary's ABI, so it is fetched
 * after the binary is in place, and a failure costs nothing but the old
 * picture: what replaces it is fully verified first and a rename is atomic, so
 * no backup of the old file is needed. */
static bool install_icon(const release_t *release)
{
    char path[192], part[200], url[352];
    snprintf(path, sizeof(path), APP_TF_ROOT "/apps/fiio-disc-host/icon.png");
    snprintf(part, sizeof(part), "%s.part", path);
    snprintf(url, sizeof(url),
             "https://github.com/%s/releases/download/%s/%s", repo_name(), release->tag,
             APP_UPDATE_ICON_ASSET);
    update_log("icon: start size=%u url=%s", release->icon_size, url);
    FILE *file = fopen(part, "w+b");
    if (!file) {
        update_log("icon: cannot create %s (%s)", part, strerror(errno));
        return false;
    }
    bool downloaded = curl_fetch(url, NULL, file, release->icon_size, NULL);
    bool verified = downloaded &&
                    verify_download(file, release->icon_size, release->icon_digest, ASSET_IMAGE);
    int mode_ok = fchmod(fileno(file), 0644) == 0;
    if (!mode_ok)
        update_log("icon: fchmod failed (%s)", strerror(errno));
    bool ok = downloaded && verified && mode_ok;
    if (fclose(file))
        ok = false;
    if (ok && rename(part, path)) {
        update_log("icon: rename failed (%s)", strerror(errno));
        ok = false;
    }
    if (!ok) {
        remove(part);
        update_log("icon: not installed");
        return false;
    }
    sync();
    return true;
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
        /* The release's icon travels with it too, but it is only a picture in
         * the card's file browser: it can never undo an update that already
         * worked, so its result is just logged. */
        if (release->icon_size && !install_icon(release))
            update_log("icon: the card keeps the icon it has");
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
#endif /* UPDATES_HAVE_CURL && !_WIN32 */

/* ------------------------------------------------------------------ */
/* Worker thread                                                        */
/* ------------------------------------------------------------------ */

enum { JOB_NONE = 0, JOB_CHECK, JOB_INSTALL };

static int job_kind;
static bool job_ok;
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
    } else {
#if defined(UPDATES_HAVE_CURL) && !defined(_WIN32)
        job_ok = install_release();
#else
        job_ok = true;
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
    } else {
        updates.installed = job_ok;
        updates.status = job_ok ? UPDATE_STATUS_INSTALLED : UPDATE_STATUS_FAILED;
    }
    updates.busy = false;
    job_kind = JOB_NONE;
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
