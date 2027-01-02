#include "thread_label.h"
#include "http_server.h"
#include "secure_usb.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/time.h>
#ifdef __linux__
#include <sys/sendfile.h>
#endif
#include <time.h>
#include <unistd.h>

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif
#ifndef SOCK_CLOEXEC
#define HTTP_SOCK_CLOEXEC 0
#else
#define HTTP_SOCK_CLOEXEC SOCK_CLOEXEC
#endif

#include "app.h"
#include "books.h"
#include "link_settings.h"
#include "manifest_cache.h"
#include "net_info.h"
#include "pathutil.h"
#include "power_manager.h"
#include "stock_db.h"
#include "podcast_dl.h"
#include "soundcloud_api.h"
#include "soundcloud_session.h"
#include "transfer_stats.h"
#include "ws_server.h"
#include "disc_crc32.h"

/* Browser playback keeps several media/range requests open at once, and a
 * paused or stalled client can hold its worker until the send timeout. Keep
 * enough HTTP slots for those streams plus page/API requests so one slow
 * listener cannot exhaust the pool and turn every request into a 503. */
#define HTTP_MAX_WORKERS 32
#define HTTP_MAX_WEBSOCKETS 8
/* Serialize HTTP publishers on older kernels without RENAME_NOREPLACE. */
static pthread_mutex_t publish_lock = PTHREAD_MUTEX_INITIALIZER;
/* Model package folder swap gate: /models requests take the read side, the
 * update backend takes the write side across the non-atomic two renames. */
static pthread_rwlock_t models_swap_lock = PTHREAD_RWLOCK_INITIALIZER;
#define HTTP_HEADER_LIMIT (16 * 1024)
#define HTTP_COPY_SIZE (64 * 1024)
#define HTTP_TIMEOUT_SEC 300
#define HTTP_SEND_TIMEOUT_SEC 30
#define HTTP_KEEPALIVE_TIMEOUT_SEC 5
#define HTTP_MAX_REQUESTS_PER_CONN 64
#define SOUNDCLOUD_MAX_PART_TRANSFERS 4
#define SOUNDCLOUD_QUERY_MAX_PARAMS 4
#define SOUNDCLOUD_QUERY_VALUE_MAX 1024
#define SOUNDCLOUD_SESSION_PARAM_MAX 128
#define LIBRARY_INDEX_MAX_BYTES (16 * 1024 * 1024)
#define LIBRARY_INDEX_DIR ".fiio-disc-host"
#define LIBRARY_INDEX_FILE ".fiio-disc-host/library.json"
#define CLAP_INDEX_MAX_BYTES (16 * 1024 * 1024)
#define CLAP_INDEX_VPATH "/.fiio-disc-host/clap-index.json"
#define CLAP_INDEX_FILE ".fiio-disc-host/clap-index.json"
#define WAVE_INDEX_VPATH "/.fiio-disc-host/wave-index.json"
#define WAVE_INDEX_FILE ".fiio-disc-host/wave-index.json"
#define HOST_STATE_FILE ".fiio-disc-host/state.json"
#define HOST_STATE_MAX_BYTES (4 * 1024 * 1024)

struct http_server {
    int listen_fd;
    bool secure, released;
    struct {
        int fd;
        bool websocket;
    } clients[HTTP_MAX_WORKERS + HTTP_MAX_WEBSOCKETS];
    int wake_pipe[2];
    _Atomic bool stopping;
    pthread_t accept_thread;
    pthread_mutex_t lock;
    int workers;
    int websockets;
    int soundcloud_parts_active;
    sc_sessions *soundcloud_sessions;
    char root[PATH_MAX];
    /* In-memory diagnostics counters (no disk writes). */
    uint64_t requests_total;
    uint64_t keepalive_reused;
    uint64_t bytes_sent;
    uint64_t gzip_served;
    uint64_t not_modified;
    uint64_t manifest_requests;
    uint64_t status_requests;
};

static void note_request(struct http_server *server, bool reused)
{
    if (!server)
        return;
    pthread_mutex_lock(&server->lock);
    ++server->requests_total;
    if (reused)
        ++server->keepalive_reused;
    pthread_mutex_unlock(&server->lock);
}

static void note_response(struct http_server *server, uint64_t bytes,
                          bool gzip, bool was_304, bool is_manifest, bool is_status)
{
    if (!server)
        return;
    pthread_mutex_lock(&server->lock);
    server->bytes_sent += bytes;
    if (gzip)
        ++server->gzip_served;
    if (was_304)
        ++server->not_modified;
    if (is_manifest)
        ++server->manifest_requests;
    if (is_status)
        ++server->status_requests;
    pthread_mutex_unlock(&server->lock);
}

/* ------------------------------------------------------------------ */
/* Socket helpers                                                      */
/* ------------------------------------------------------------------ */

static void set_timeouts_sec(int fd, int recv_sec, int send_sec)
{
    struct timeval rcv = {.tv_sec = recv_sec, .tv_usec = 0};
    struct timeval snd = {.tv_sec = send_sec, .tv_usec = 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcv, sizeof(rcv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &snd, sizeof(snd));
}

/* Sends as much as possible; returns the number of bytes written or -1. */
static long send_all(int fd, const void *data, size_t length)
{
    const char *cursor = (const char *)data;
    size_t remaining = length;
    while (remaining) {
        ssize_t sent = host_send(fd, cursor, remaining, MSG_NOSIGNAL);
        if (sent <= 0) {
            if (sent < 0 && errno == EINTR)
                continue;
            return -1;
        }
        cursor += sent;
        remaining -= (size_t)sent;
    }
    return (long)length;
}

/* ------------------------------------------------------------------ */
/* Growing text buffer                                                 */
/* ------------------------------------------------------------------ */

typedef struct {
    char *data;
    size_t length;
    size_t capacity;
    bool failed;
} text_buffer;

static void buffer_reserve(text_buffer *buffer, size_t extra)
{
    if (buffer->failed || buffer->length + extra <= buffer->capacity)
        return;
    size_t capacity = buffer->capacity ? buffer->capacity : 4096;
    while (capacity < buffer->length + extra) {
        if (capacity > SIZE_MAX / 2) {
            buffer->failed = true;
            return;
        }
        capacity *= 2;
    }
    char *grown = realloc(buffer->data, capacity);
    if (!grown) {
        buffer->failed = true;
        return;
    }
    buffer->data = grown;
    buffer->capacity = capacity;
}

static void buffer_append(text_buffer *buffer, const char *text, size_t length)
{
    buffer_reserve(buffer, length + 1);
    if (buffer->failed)
        return;
    memcpy(buffer->data + buffer->length, text, length);
    buffer->length += length;
    buffer->data[buffer->length] = '\0';
}

static void buffer_string(text_buffer *buffer, const char *text)
{
    buffer_append(buffer, text, strlen(text));
}

static void buffer_printf(text_buffer *buffer, const char *format, ...)
{
    char piece[1024];
    va_list args;
    va_start(args, format);
    int written = vsnprintf(piece, sizeof(piece), format, args);
    va_end(args);
    if (written < 0)
        return;
    if ((size_t)written >= sizeof(piece)) {
        va_start(args, format);
        written = vsnprintf(piece, sizeof(piece) - 1, format, args);
        va_end(args);
        if (written < 0)
            return;
        piece[sizeof(piece) - 1] = '\0';
    }
    buffer_append(buffer, piece, (size_t)written);
}

static void buffer_escape(text_buffer *buffer, const char *text, size_t length)
{
    for (size_t i = 0; i < length; ++i) {
        unsigned char c = (unsigned char)text[i];
        switch (c) {
        case '&': buffer_string(buffer, "&amp;"); break;
        case '<': buffer_string(buffer, "&lt;"); break;
        case '>': buffer_string(buffer, "&gt;"); break;
        case '"': buffer_string(buffer, "&quot;"); break;
        case '\'': buffer_string(buffer, "&#39;"); break;
        default:
            buffer_append(buffer, (const char *)&c, 1);
        }
    }
}

/* Appends the URL-encoded form of text. */
static void buffer_url_encode(text_buffer *buffer, const char *text, size_t length)
{
    for (size_t i = 0; i < length; ++i) {
        unsigned char c = (unsigned char)text[i];
        if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~' || c == '/')
            buffer_append(buffer, (const char *)&c, 1);
        else
            buffer_printf(buffer, "%%%02X", c);
    }
}

/* ------------------------------------------------------------------ */
/* Small formatting helpers                                            */
/* ------------------------------------------------------------------ */

static void format_size(uint64_t bytes, char *out, size_t out_size)
{
    static const char *units[] = {"B", "KB", "MB", "GB", "TB"};
    double value = (double)bytes;
    int unit = 0;
    while (value >= 1024.0 && unit < 4) {
        value /= 1024.0;
        ++unit;
    }
    if (unit == 0)
        snprintf(out, out_size, "%llu B", (unsigned long long)bytes);
    else if (value < 10)
        snprintf(out, out_size, "%.1f %s", value, units[unit]);
    else
        snprintf(out, out_size, "%.0f %s", value, units[unit]);
}

static void format_mtime(time_t seconds, char *out, size_t out_size)
{
    struct tm broken;
    if (!localtime_r(&seconds, &broken)) {
        snprintf(out, out_size, "-");
        return;
    }
    strftime(out, out_size, "%Y-%m-%d %H:%M", &broken);
}

static const char *content_type(const char *path)
{
    static const struct {
        const char *extension;
        const char *type;
    } types[] = {
        {".html", "text/html; charset=utf-8"},
        {".htm", "text/html; charset=utf-8"},
        {".css", "text/css; charset=utf-8"},
        {".js", "text/javascript; charset=utf-8"},
        {".json", "application/json"},
        {".txt", "text/plain; charset=utf-8"},
        {".md", "text/plain; charset=utf-8"},
        {".png", "image/png"},
        {".jpg", "image/jpeg"},
        {".jpeg", "image/jpeg"},
        {".gif", "image/gif"},
        {".webp", "image/webp"},
        {".bmp", "image/bmp"},
        {".svg", "image/svg+xml"},
        {".ico", "image/x-icon"},
        {".mp3", "audio/mpeg"},
        {".flac", "audio/flac"},
        {".wav", "audio/wav"},
        {".m4a", "audio/mp4"},
        {".aac", "audio/aac"},
        {".ogg", "audio/ogg"},
        {".opus", "audio/opus"},
        {".mp4", "video/mp4"},
        {".m4v", "video/mp4"},
        {".mjs", "text/javascript; charset=utf-8"},
        {".woff", "font/woff"},
        {".woff2", "font/woff2"},
        {".ttf", "font/ttf"},
        {".otf", "font/otf"},
        {".wasm", "application/wasm"},
        {".dsf", "audio/x-dsf"},
        {".ape", "audio/x-ape"},
        {".wv", "audio/x-wavpack"},
        {".alac", "audio/mp4"},
        {".mkv", "video/x-matroska"},
        {".avi", "video/x-msvideo"},
        {".mov", "video/quicktime"},
        {".pdf", "application/pdf"},
        {".epub", "application/epub+zip"},
        {".fb2", "application/fb2+xml"},
        {".zip", "application/zip"},
    };
    const char *dot = strrchr(path, '.');
    if (dot) {
        for (size_t i = 0; i < sizeof(types) / sizeof(types[0]); ++i) {
            if (strcasecmp(dot, types[i].extension) == 0)
                return types[i].type;
        }
    }
    return "application/octet-stream";
}

/* ------------------------------------------------------------------ */
/* Requests and responses                                              */
/* ------------------------------------------------------------------ */

static void send_status_conn(int fd, int status, const char *reason,
                             const char *content_type_header, long long length,
                             const char *extra_headers, bool keep_alive)
{
    char head[1536];
    const char *conn_hdr = keep_alive
        ? "Connection: keep-alive\r\nKeep-Alive: timeout=5, max=64\r\n"
        : "Connection: close\r\n";
    int written;
    if (status == 304 || status == 204) {
        if (content_type_header && content_type_header[0]) {
            written = snprintf(head, sizeof(head),
                               "HTTP/1.1 %d %s\r\n"
                               "Server: FiiO-Disc-Host/%s\r\n"
                               "Content-Type: %s\r\n"
                               "%s"
                               "%s"
                               "\r\n",
                               status, reason, APP_VERSION, content_type_header,
                               conn_hdr, extra_headers ? extra_headers : "");
        } else {
            written = snprintf(head, sizeof(head),
                               "HTTP/1.1 %d %s\r\n"
                               "Server: FiiO-Disc-Host/%s\r\n"
                               "%s"
                               "%s"
                               "\r\n",
                               status, reason, APP_VERSION,
                               conn_hdr, extra_headers ? extra_headers : "");
        }
    } else {
        written = snprintf(head, sizeof(head),
                           "HTTP/1.1 %d %s\r\n"
                           "Server: FiiO-Disc-Host/%s\r\n"
                           "Content-Type: %s\r\n"
                           "Content-Length: %lld\r\n"
                           "%s"
                           "%s"
                           "\r\n",
                           status, reason, APP_VERSION,
                           content_type_header ? content_type_header : "",
                           length, conn_hdr, extra_headers ? extra_headers : "");
    }
    if (written > 0 && (size_t)written < sizeof(head))
        send_all(fd, head, (size_t)written);
}

static void send_simple_conn(int fd, int status, const char *reason, const char *message,
                             bool keep_alive)
{
    char body[512];
    int written = snprintf(body, sizeof(body),
                           "<!DOCTYPE html><html><head><meta charset=\"utf-8\">"
                           "<meta name=\"viewport\" content=\"width=device-width,"
                           "initial-scale=1\"><title>%d</title></head>"
                           "<body style=\"background:#101a29;color:#f1f7ff;font-family:sans-serif;"
                           "padding:2em\"><h1>%d %s</h1><p>%s</p></body></html>",
                           status, status, reason, message);
    if (written <= 0)
        return;
    send_status_conn(fd, status, reason, "text/html; charset=utf-8", (long long)written,
                     NULL, keep_alive);
    send_all(fd, body, (size_t)written);
}

static void send_simple(int fd, int status, const char *reason, const char *message)
{
    send_simple_conn(fd, status, reason, message, false);
}

static bool header_contains_token(const char *value, const char *token)
{
    if (!value || !token)
        return false;
    size_t tlen = strlen(token);
    const char *p = value;
    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',')
            ++p;
        const char *start = p;
        while (*p && *p != ',' && *p != ';')
            ++p;
        const char *end = p;
        while (end > start && (end[-1] == ' ' || end[-1] == '\t'))
            --end;
        if ((size_t)(end - start) == tlen && strncasecmp(start, token, tlen) == 0) {
            /* Skip explicit q=0 rejection (e.g. gzip;q=0). */
            if (*p == ';') {
                const char *q = strstr(p, "q=");
                const char *comma = strchr(p, ',');
                if (q && (!comma || q < comma)) {
                    double qval = strtod(q + 2, NULL);
                    if (qval <= 0.0)
                        goto skip_params;
                }
            }
            return true;
        }
    skip_params:
        while (*p && *p != ',')
            ++p;
    }
    return false;
}

static bool should_keep_alive(const char *version, const char *conn_header, int req_count)
{
    if (req_count + 1 >= HTTP_MAX_REQUESTS_PER_CONN)
        return false;
    if (conn_header && conn_header[0]) {
        if (header_contains_token(conn_header, "close"))
            return false;
        if (header_contains_token(conn_header, "keep-alive"))
            return true;
    }
    return strcasecmp(version, "HTTP/1.1") == 0;
}

static bool etag_equal_weak(const char *a, const char *b)
{
    if (a[0] == 'W' && a[1] == '/')
        a += 2;
    if (b[0] == 'W' && b[1] == '/')
        b += 2;
    return strcmp(a, b) == 0;
}

static bool etag_matches(const char *if_none_match, const char *etag)
{
    if (!if_none_match || !if_none_match[0] || !etag || !etag[0])
        return false;
    const char *p = if_none_match;
    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',')
            ++p;
        if (!*p)
            break;
        if (*p == '*')
            return true;
        char token[96];
        size_t len = 0;
        while (*p && *p != ',' && len + 1 < sizeof(token))
            token[len++] = *p++;
        while (len > 0 && (token[len - 1] == ' ' || token[len - 1] == '\t'))
            --len;
        token[len] = '\0';
        if (etag_equal_weak(token, etag))
            return true;
    }
    return false;
}

static bool is_gzip_compressible_ext(const char *path)
{
    const char *dot = strrchr(path, '.');
    if (!dot)
        return false;
    return strcasecmp(dot, ".html") == 0 || strcasecmp(dot, ".htm") == 0 ||
           strcasecmp(dot, ".js") == 0 || strcasecmp(dot, ".mjs") == 0 ||
           strcasecmp(dot, ".css") == 0 || strcasecmp(dot, ".svg") == 0 ||
           strcasecmp(dot, ".json") == 0;
}

/* Percent-decodes target into out; false when out is too small. */
static bool url_decode(const char *target, char *out, size_t out_size)
{
    size_t used = 0;
    while (*target) {
        if (used + 1 >= out_size)
            return false;
        if (*target == '%' && isxdigit((unsigned char)target[1]) &&
            isxdigit((unsigned char)target[2])) {
            char hex[3] = {target[1], target[2], 0};
            out[used++] = (char)strtol(hex, NULL, 16);
            target += 3;
        } else {
            out[used++] = *target++;
        }
    }
    out[used] = '\0';
    return true;
}

static bool header_value(const char *headers, const char *name, char *out, size_t out_size)
{
    size_t name_length = strlen(name);
    const char *cursor = headers;
    while (*cursor) {
        const char *line_end = strstr(cursor, "\r\n");
        size_t line_length = line_end ? (size_t)(line_end - cursor) : strlen(cursor);
        if (line_length > name_length + 1 && strncasecmp(cursor, name, name_length) == 0 &&
            cursor[name_length] == ':') {
            const char *value = cursor + name_length + 1;
            size_t length = line_length - name_length - 1;
            while (length && (*value == ' ' || *value == '\t')) {
                ++value;
                --length;
            }
            while (length && (value[length - 1] == ' ' || value[length - 1] == '\t'))
                --length;
            if (length >= out_size)
                length = out_size - 1;
            memcpy(out, value, length);
            out[length] = '\0';
            return true;
        }
        if (!line_end)
            break;
        cursor = line_end + 2;
    }
    return false;
}

#include "http_files.inc"

/* HTTP Basic auth: any username, the configured access secret as password. */
static int base64_value(char c)
{
    if (c >= 'A' && c <= 'Z')
        return c - 'A';
    if (c >= 'a' && c <= 'z')
        return c - 'a' + 26;
    if (c >= '0' && c <= '9')
        return c - '0' + 52;
    if (c == '+')
        return 62;
    if (c == '/')
        return 63;
    return -1;
}

static bool basic_auth_ok(const char *authorization)
{
    if (strncasecmp(authorization, "Basic ", 6) != 0)
        return false;
    const char *cursor = authorization + 6;
    unsigned char decoded[192];
    size_t length = 0;
    int accumulator = 0;
    int bits = 0;
    for (; *cursor; ++cursor) {
        if (*cursor == '=')
            break;
        if (*cursor == ' ' || *cursor == '\t' || *cursor == '\r' || *cursor == '\n')
            continue;
        int value = base64_value(*cursor);
        if (value < 0)
            return false;
        accumulator = (accumulator << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (length + 1 < sizeof(decoded))
                decoded[length++] = (unsigned char)(accumulator >> bits);
            accumulator &= (1 << bits) - 1;
        }
    }
    decoded[length] = '\0';
    const char *colon = strchr((char *)decoded, ':');
    if (!colon)
        return false;
    return strcmp(colon + 1, access_secret()) == 0;
}

/* ------------------------------------------------------------------ */
/* Directory listing                                                   */
/* ------------------------------------------------------------------ */

typedef struct {
    char name[256];
    bool directory;
    uint64_t size;
    time_t modified;
} listing_entry;

static int compare_entries(const void *left, const void *right)
{
    const listing_entry *a = left;
    const listing_entry *b = right;
    if (a->directory != b->directory)
        return a->directory ? -1 : 1;
    int result = strcasecmp(a->name, b->name);
    return result < 0 ? -1 : (result > 0 ? 1 : 0);
}

static bool read_directory(const char *full_path, listing_entry **out, size_t *count_out)
{
    DIR *directory = opendir(full_path);
    if (!directory)
        return false;

    size_t capacity = 64;
    listing_entry *entries = malloc(capacity * sizeof(*entries));
    if (!entries) {
        closedir(directory);
        return false;
    }
    size_t count = 0;
    struct dirent *item;
    while ((item = readdir(directory)) != NULL) {
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0)
            continue;
        if (file_name_is_hidden(item->d_name))
            continue;
        char child[PATH_MAX];
        if (snprintf(child, sizeof(child), "%s/%s", full_path, item->d_name)
                >= (int)sizeof(child))
            continue;
        struct stat info;
        if (lstat(child, &info) != 0)
            continue;
        if (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode))
            continue;
        if (count == capacity) {
            capacity *= 2;
            listing_entry *grown = realloc(entries, capacity * sizeof(*entries));
            if (!grown)
                break;
            entries = grown;
        }
        listing_entry *entry = &entries[count++];
        snprintf(entry->name, sizeof(entry->name), "%s", item->d_name);
        entry->directory = S_ISDIR(info.st_mode);
        entry->size = entry->directory ? 0 : (uint64_t)info.st_size;
        entry->modified = info.st_mtime;
    }
    closedir(directory);
    qsort(entries, count, sizeof(*entries), compare_entries);
    *out = entries;
    *count_out = count;
    return true;
}

/* Explorer-style leading icon for a listing row. */
static const char *icon_for_name(const char *name, bool directory)
{
    if (directory)
        return "\xf0\x9f\x93\x81"; /* 📁 */
    const char *dot = strrchr(name, '.');
    if (dot) {
        static const char *audio[] = {".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg",
                                      ".opus", ".wma", NULL};
        static const char *video[] = {".mp4", ".mkv", ".avi", ".mov", ".webm", NULL};
        static const char *image[] = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", NULL};
        for (int i = 0; audio[i]; ++i)
            if (!strcasecmp(dot, audio[i]))
                return "\xf0\x9f\x8e\xb5"; /* 🎵 */
        for (int i = 0; video[i]; ++i)
            if (!strcasecmp(dot, video[i]))
                return "\xf0\x9f\x8e\xac"; /* 🎬 */
        for (int i = 0; image[i]; ++i)
            if (!strcasecmp(dot, image[i]))
                return "\xf0\x9f\x96\xbc"; /* 🖼 */
    }
    return "\xf0\x9f\x93\x84"; /* 📄 */
}

static bool is_image_name(const char *name)
{
    const char *dot = strrchr(name, '.');
    if (!dot)
        return false;
    static const char *exts[] = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", NULL};
    for (int i = 0; exts[i]; ++i)
        if (!strcasecmp(dot, exts[i]))
            return true;
    return false;
}

/* Explorer-style preview for a listing row: images preview themselves,
 * other files pick up a sidecar cover next to them (same basename with an
 * image extension) or a directory-level folder.jpg/cover.jpg/poster.jpg.
 * The directory-level lookup is memoized per render. */
static bool cat_path(char *out, size_t out_size, const char *a, const char *b)
{
    size_t la = strlen(a);
    size_t lb = strlen(b);
    if (la + lb + 1 > out_size)
        return false;
    memcpy(out, a, la);
    memcpy(out + la, b, lb + 1);
    return true;
}

static bool cover_for(const char *dir_full, const char *dir_vpath,
                      const listing_entry *entry, char *memo_dir, char *memo_file,
                      bool *memo_done, char *out, size_t out_size)
{
    if (is_image_name(entry->name))
        return cat_path(out, out_size, dir_vpath, entry->name);
    if (strcmp(memo_dir, dir_vpath) != 0) {
        snprintf(memo_dir, PATH_MAX, "%s", dir_vpath);
        memo_file[0] = '\0';
        *memo_done = false;
    }
    char candidate[PATH_MAX];
    if (!*memo_done) {
        *memo_done = true;
        static const char *names[] = {"folder.jpg", "folder.png", "cover.jpg",
                                      "cover.png", "poster.jpg", NULL};
        for (int i = 0; names[i] && !memo_file[0]; ++i) {
            if (snprintf(candidate, sizeof(candidate), "%s/%s", dir_full, names[i])
                    >= (int)sizeof(candidate))
                continue;
            struct stat info;
            if (stat(candidate, &info) == 0 && S_ISREG(info.st_mode))
                snprintf(memo_file, 256, "%s", names[i]);
        }
    }
    char base[280];
    snprintf(base, sizeof(base), "%s", entry->name);
    char *dot = strrchr(base, '.');
    size_t stem = dot ? (size_t)(dot - base) : strlen(base);
    static const char *exts[] = {".jpg", ".jpeg", ".png", ".webp", NULL};
    for (int i = 0; exts[i]; ++i) {
        if (snprintf(candidate, sizeof(candidate), "%s/%.*s%s", dir_full,
                     (int)stem, base, exts[i]) >= (int)sizeof(candidate))
            continue;
        struct stat info;
        if (stat(candidate, &info) == 0 && S_ISREG(info.st_mode)) {
            char suffix[300];
            snprintf(suffix, sizeof(suffix), "%.*s%s", (int)stem, base, exts[i]);
            return cat_path(out, out_size, dir_vpath, suffix);
        }
    }
    if (memo_file[0])
        return cat_path(out, out_size, dir_vpath, memo_file);
    return false;
}

static void append_crumbs(text_buffer *html, const char *vpath)
{
    buffer_string(html, "<nav class=\"crumbs\"><a href=\"/files/\">Card</a>");
    char encoded[1024];
    const char *cursor = vpath;
    while (*cursor) {
        while (*cursor == '/')
            ++cursor;
        if (!*cursor)
            break;
        const char *slash = strchr(cursor, '/');
        size_t part = slash ? (size_t)(slash - cursor) : strlen(cursor);
        char name[256];
        if (part >= sizeof(name))
            part = sizeof(name) - 1;
        memcpy(name, cursor, part);
        name[part] = '\0';
        size_t used = 0;
        encoded[used++] = '/';
        for (size_t i = 0; i < part && used + 4 < sizeof(encoded); ++i) {
            unsigned char c = (unsigned char)name[i];
            if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~')
                encoded[used++] = (char)c;
            else
                used += (size_t)snprintf(encoded + used, sizeof(encoded) - used, "%%%02X", c);
        }
        encoded[used] = '\0';
        buffer_string(html, "<a href=\"/files");
        buffer_escape(html, encoded, strlen(encoded));
        buffer_string(html, "\">");
        buffer_escape(html, name, part);
        buffer_string(html, "</a>/");
        cursor = slash ? slash + 1 : cursor + part;
    }
    buffer_string(html, "</nav>");
}

static void render_listing(text_buffer *html, const char *vpath, const char *full_path)
{
    listing_entry *entries = NULL;
    size_t count = 0;
    bool listed = read_directory(full_path, &entries, &count);

    struct statvfs vfs;
    bool has_space = statvfs(full_path, &vfs) == 0;
    uint64_t total = has_space ? (uint64_t)vfs.f_blocks * vfs.f_frsize : 0;
    uint64_t free_bytes = has_space ? (uint64_t)vfs.f_bfree * vfs.f_frsize : 0;
    char total_text[32] = "-";
    char free_text[32] = "-";
    if (has_space) {
        format_size(total, total_text, sizeof(total_text));
        format_size(free_bytes, free_text, sizeof(free_text));
    }

    buffer_string(html,
        "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
        "<title>FiiO Disc - ");
    buffer_escape(html, vpath, strlen(vpath));
    buffer_string(html,
        "</title><style>"
        ":root{color-scheme:light}"
        "body{margin:0;background:#ffffff;color:#2e2a20;"
        "font:15px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}"
        "main{max-width:900px;margin:0 auto;padding:0 16px 40px}"
        "h1{font-size:20px;margin:14px 0 2px}"
        "h1 .dot{color:#e03a2e}"
        ".crumbs{margin:6px 0;font-size:14px;word-break:break-all}"
        ".crumbs a{color:#9e2a20;text-decoration:none;padding:2px 7px;border-radius:10px}"
        ".crumbs a:hover{background:#fde8e5}"
        ".meta{color:#6e6a5e;font-size:13px;margin:4px 0 14px}"
        "#file,#dir{display:none}"
        "#progress{display:none;margin-bottom:14px}"
        "#bar{height:8px;background:#fde8e5;border:1px solid #e7b7b0;border-radius:4px;"
        "overflow:hidden}"
        "#barfill{height:100%;width:0;background:#e03a2e;transition:width .1s}"
        "#plabel{font-size:12px;color:#6e6a5e}"
        "table{width:100%;border-collapse:collapse}"
        "th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#6e6a5e;"
        "text-align:left;padding:6px 8px;border-bottom:2px solid #e03a2e}"
        "td{padding:7px 8px;border-bottom:1px solid #f6ddd8;vertical-align:middle}"
        "tr[data-name]{cursor:pointer;user-select:none}"
        "tr[data-name]:hover{background:#fff2f0}"
        "tr.selected{background:#fbd8d3}"
        "td.sel{width:30px}"
        "td.size,td.date{white-space:nowrap;color:#6e6a5e;font-size:13px}"
        "td.name{word-break:break-all}"
        "td.name a{color:#9e2a20;text-decoration:none}"
        "td.name a:hover{text-decoration:underline}"
        "tr.dir td.name a{font-weight:600}"
        ".ico{margin-right:6px}"
        "#toolbar{display:flex;gap:8px;justify-content:flex-end;margin:0 0 8px}"
        ".vbtn{border:1px solid #e7b7b0;background:#ffffff;color:#6e6a5e;"
        "border-radius:999px;padding:5px 14px;cursor:pointer;font:inherit;font-size:13px}"
        ".vbtn.on{background:#e03a2e;border-color:#e03a2e;color:#ffffff}"
        "#grid{display:none;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));"
        "gap:10px;padding:4px 0 10px}"
        "body.grid #grid{display:grid}"
        "body.grid table{display:none}"
        ".tile{position:relative;border-radius:12px;padding:8px 6px 6px;text-align:center;"
        "cursor:pointer;user-select:none}"
        ".tile:hover{background:#fff2f0}"
        ".tile.selected{background:#fbd8d3}"
        ".tile .thumb{width:104px;height:78px;margin:0 auto 6px;border-radius:6px;"
        "background:#fde8e5;border:1px solid #e7b7b0;display:flex;align-items:center;"
        "justify-content:center;overflow:hidden}"
        ".tile .thumb img{width:100%;height:100%;object-fit:cover;display:block}"
        ".tile .thumb .ico{font-size:42px}"
        ".tile .tname{font-size:12px;line-height:1.3;word-break:break-all;"
        "display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;"
        "overflow:hidden;color:#2e2a20}"
        ".tile input{position:absolute;top:4px;left:4px;margin:0}"
        "#dropveil{position:fixed;top:0;left:0;right:0;bottom:0;"
        "background:rgba(255,242,240,.94);border:3px dashed #e03a2e;display:none;"
        "align-items:center;justify-content:center;font-size:22px;color:#9e2a20;"
        "z-index:9;pointer-events:none}"
        "body.dropping #dropveil{display:flex}"
        "#selectbar{position:fixed;left:0;right:0;bottom:0;background:#fde8e5;"
        "border-top:1px solid #e7b7b0;padding:10px 16px;display:flex;gap:10px;"
        "align-items:center;justify-content:center;transform:translateY(110%);"
        "transition:transform .15s}"
        "#selectbar.show{transform:none}"
        "#selectbar .count{font-size:14px;margin-right:6px}"
        "#selectbar button{border:0;border-radius:999px;padding:7px 18px;cursor:pointer;"
        "font:inherit}"
        "#dlbtn{background:#e03a2e;color:#ffffff}"
        "#dlbtn:hover{background:#f2685c}"
        "#delbtn{background:#ffffff;color:#b3261e;border:1px solid #e7b7b0}"
        "#clearbtn{background:transparent;color:#6e6a5e}"
        "footer{max-width:900px;margin:18px auto 24px;padding:0 16px;color:#6e6a5e;"
        "font-size:12px}"
        "@media (max-width:480px){td.size,th.size{display:none}}"
        "</style></head><body><main>");

    buffer_string(html, "<h1><span class=\"dot\">●</span> FiiO Disc Host</h1>");
    append_crumbs(html, vpath);
    buffer_printf(html, "<p class=\"meta\">%s free of %s</p>", free_text, total_text);

    buffer_string(html,
        "<div id=\"toolbar\">"
        "<button class=\"vbtn\" onclick=\"document.getElementById('file').click()\">"
        "choose files</button>"
        "<button class=\"vbtn\" onclick=\"document.getElementById('dir').click()\">"
        "choose folder</button>"
        "<input type=\"file\" id=\"file\" multiple>"
        "<input type=\"file\" id=\"dir\" webkitdirectory>"
        "<button id=\"btnlist\" class=\"vbtn\" onclick=\"setView('list')\">&#9776; List</button>"
        "<button id=\"btngrid\" class=\"vbtn\" onclick=\"setView('grid')\">&#9638; Grid</button>"
        "</div>"
        "<div id=\"progress\"><div id=\"bar\"><div id=\"barfill\"></div></div>"
        "<span id=\"plabel\"></span></div>");

    buffer_string(html,
        "<table><thead><tr><th class=\"sel\"></th><th class=\"name\">Name</th>"
        "<th class=\"size\">Size</th><th class=\"date\">Modified</th></tr></thead>"
        "<tbody>");
    if (strcmp(vpath, "/") != 0)
        buffer_string(html, "<tr class=\"up\"><td class=\"sel\"></td>"
                            "<td class=\"name\" colspan=\"3\"><a href=\"../\">..</a></td></tr>");
    if (!listed) {
        buffer_string(html, "<tr><td colspan=\"4\">Cannot read this folder</td></tr>");
    } else {
        char memo_dir[PATH_MAX] = {0};
        char memo_file[256];
        bool memo_done = false;
        for (size_t i = 0; i < count; ++i) {
            const listing_entry *entry = &entries[i];
            /* Hidden files and the Windows recycle bin stay out of the
             * browser, exactly like the /api/manifest walk. */
            if (file_name_is_hidden(entry->name))
                continue;
            char size_text[32] = "-";
            char date_text[32] = "-";
            if (!entry->directory)
                format_size(entry->size, size_text, sizeof(size_text));
            format_mtime(entry->modified, date_text, sizeof(date_text));
            char cover_path[PATH_MAX] = {0};
            bool has_cover = !entry->directory &&
                             cover_for(full_path, vpath, entry, memo_dir, memo_file,
                                       &memo_done, cover_path, sizeof(cover_path));
            buffer_string(html, "<tr data-name=\"");
            buffer_escape(html, entry->name, strlen(entry->name));
            buffer_printf(html, "\" data-dir=\"%d\" data-icon=\"%s\"",
                          entry->directory ? 1 : 0,
                          icon_for_name(entry->name, entry->directory));
            if (has_cover) {
                buffer_string(html, " data-cover=\"/files");
                buffer_url_encode(html, cover_path, strlen(cover_path));
                buffer_string(html, "\"");
            }
            buffer_printf(html,
                           "><td class=\"sel\">"
                           "<input type=\"checkbox\" tabindex=\"-1\"></td>"
                           "<td class=\"name\"><span class=\"ico\">%s</span><a href=\"",
                           icon_for_name(entry->name, entry->directory));
            buffer_url_encode(html, entry->name, strlen(entry->name));
            if (entry->directory)
                buffer_string(html, "/");
            buffer_string(html, "\">");
            buffer_escape(html, entry->name, strlen(entry->name));
            buffer_string(html, "</a></td>");
            buffer_printf(html, "<td class=\"size\">%s</td><td class=\"date\">%s</td></tr>",
                          size_text, date_text);
        }
    }
    buffer_string(html, "</tbody></table><div id=\"grid\"></div></main>"
        "<div id=\"selectbar\"><span class=\"count\" id=\"selcount\"></span>"
        "<button id=\"dlbtn\">Download</button>"
        "<button id=\"delbtn\">Delete</button>"
        "<button id=\"clearbtn\">Clear</button></div>"
        "<div id=\"dropveil\">Release to upload here</div>"
        "<footer>Served by FiiO Disc Host over Wi-Fi.</footer>"
        "<script>"
        "var dir=decodeURIComponent(location.pathname);"
        "function join(p){return dir+(dir.charAt(dir.length-1)=='/'?'':'/')+p}"
        "function rowPath(tr){return dir+tr.dataset.name+(tr.dataset.dir=='1'?'/':'')}"
        "/* ---------- selection (rows and grid tiles stay in sync) ---------- */"
        "var rows=[].slice.call(document.querySelectorAll('tr[data-name]'));"
        "var bar=document.getElementById('selectbar'),count=document.getElementById('selcount'),"
        "grid=document.getElementById('grid'),tiles={},lastIndex=-1;"
        "function box(tr){return tr.querySelector('input')}"
        "function setRow(tr,on){box(tr).checked=on;tr.classList.toggle('selected',on);"
        "var t=tiles[tr.dataset.name];if(t){t.classList.toggle('selected',on);"
        "var tb=t.querySelector('input');if(tb)tb.checked=on}}"
        "function selectedRows(){return rows.filter(function(tr){return box(tr).checked})}"
        "function refresh(){var n=selectedRows().length;"
        "bar.classList.toggle('show',n>0);count.textContent=n+' selected'}"
        "function handleSelect(tr,idx,e){"
        "if(e.shiftKey&&lastIndex>=0){"
        "var a=Math.min(lastIndex,idx),b=Math.max(lastIndex,idx);"
        "for(var i=a;i<=b;i++)setRow(rows[i],true);"
        "}else setRow(tr,!box(tr).checked);"
        "lastIndex=idx;refresh()}"
        "rows.forEach(function(tr,idx){"
        "tr.addEventListener('click',function(e){"
        "if(e.target.tagName=='A')return;"
        "if(e.target.tagName=='INPUT'){setRow(tr,e.target.checked);lastIndex=idx;"
        "refresh();return}"
        "if(tr.dataset.dir=='1'&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey){"
        "location.href=dir+encodeURIComponent(tr.dataset.name)+'/';return}"
        "e.preventDefault();handleSelect(tr,idx,e)});"
        "tr.addEventListener('dblclick',function(e){"
        "if(e.target.tagName=='A'||e.target.tagName=='INPUT')return;"
        "if(tr.dataset.dir!='1')location.href=dir+encodeURIComponent(tr.dataset.name)});});"
        "/* ---------- grid view: tiles with cover previews ---------- */"
        "rows.forEach(function(tr,idx){"
        "var tile=document.createElement('div');tile.className='tile';"
        "var tb=document.createElement('input');tb.type='checkbox';tb.tabIndex=-1;"
        "var thumb=document.createElement('div');thumb.className='thumb';"
        "if(tr.dataset.cover){var img=document.createElement('img');img.loading='lazy';"
        "img.src=tr.dataset.cover;thumb.appendChild(img)}"
        "else{var ico=document.createElement('span');ico.className='ico';"
        "ico.textContent=tr.dataset.icon||'';thumb.appendChild(ico)}"
        "var nm=document.createElement('div');nm.className='tname';"
        "nm.textContent=tr.dataset.name;"
        "tile.appendChild(tb);tile.appendChild(thumb);tile.appendChild(nm);"
        "grid.appendChild(tile);tiles[tr.dataset.name]=tile;"
        "tb.addEventListener('click',function(e){e.stopPropagation();"
        "setRow(tr,tb.checked);lastIndex=idx;refresh()});"
        "tile.addEventListener('click',function(e){"
        "if(e.target.tagName=='INPUT')return;"
        "if(tr.dataset.dir=='1'&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey){"
        "location.href=dir+encodeURIComponent(tr.dataset.name)+'/';return}"
        "handleSelect(tr,idx,e)});"
        "tile.addEventListener('dblclick',function(e){"
        "if(e.target.tagName=='INPUT')return;"
        "if(tr.dataset.dir!='1')location.href=dir+encodeURIComponent(tr.dataset.name)});});"
        "function setView(v){document.body.classList.toggle('grid',v=='grid');"
        "try{localStorage.setItem('view',v)}catch(e){}"
        "document.getElementById('btnlist').classList.toggle('on',v!='grid');"
        "document.getElementById('btngrid').classList.toggle('on',v=='grid')}"
        "var savedView='list';"
        "try{savedView=localStorage.getItem('view')||'list'}catch(e){}"
        "if(location.hash.indexOf('view=grid')>=0)savedView='grid';"
        "setView(savedView);"
        "document.getElementById('clearbtn').onclick=function(){"
        "rows.forEach(function(tr){setRow(tr,false)});lastIndex=-1;refresh()};"
        "document.getElementById('dlbtn').onclick=function(){"
        "var paths=selectedRows().map(rowPath);if(!paths.length)return;"
        "location.href='/__zip?'+paths.map(function(p){return 'p='+encodeURIComponent(p)}).join('&')};"
        "document.getElementById('delbtn').onclick=function(){"
        "var sel=selectedRows();if(!sel.length)return;"
        "if(!confirm('Delete '+sel.length+' item(s)?'))return;"
        "var failed=0,i=0;"
        "function nextDel(){"
        "if(i>=sel.length){if(failed)alert(failed+' item(s) not deleted "
        "(only empty folders can be deleted)');location.reload();return}"
        "var tr=sel[i];i++;"
        "fetch(rowPath(tr),{method:'DELETE'}).then(function(r){if(!r.ok)failed++;nextDel()},"
        "function(){failed++;nextDel()})}"
        "nextDel()};"
        "/* ---------- upload (files and folders) ---------- */"
        "var fileInput=document.getElementById('file'),"
        "dirInput=document.getElementById('dir'),prog=document.getElementById('progress'),"
        "fill=document.getElementById('barfill'),label=document.getElementById('plabel');"
        "function put(rel,blob,onprogress){return new Promise(function(res,rej){"
        "var x=new XMLHttpRequest();"
        "x.open('PUT',dir+rel.split('/').map(encodeURIComponent).join('/'),true);"
        "x.upload.onprogress=function(e){"
        "if(e.lengthComputable&&onprogress)onprogress(e.loaded,e.total)};"
        "x.onload=function(){x.status>=200&&x.status<300?res():rej(x.status)};"
        "x.onerror=function(){rej(0)};x.send(blob)})}"
        "function ensureDirs(rel){"
        "var parts=rel.split('/');parts.pop();var acc='';var chain=[];"
        "parts.forEach(function(p){acc+=p+'/';chain.push(acc)});"
        "return chain.reduce(function(pr,d){"
        "return pr.then(function(){return fetch(join(d),{method:'MKCOL'}).then(function(){},function(){})})},"
        "Promise.resolve())}"
        "function upload(list){"
        "if(!list||!list.length)return;prog.style.display='block';"
        "var total=0,done=0,i=0;"
        "list.forEach(function(it){total+=it.file.size});"
        "function next(){"
        "if(i>=list.length){label.textContent='Done - reloading...';"
        "setTimeout(function(){location.reload()},600);return}"
        "var it=list[i];i++;"
        "label.textContent='Uploading '+it.rel;"
        "ensureDirs(it.rel).then(function(){return put(it.rel,it.file,function(loaded,t){"
        "var p=(done+loaded)/(total||1)*100;fill.style.width=p+'%';"
        "label.textContent='Uploading '+it.rel+' ('+Math.round(p)+'%)';})})"
        ".then(function(){done+=it.file.size;next()},function(){"
        "label.textContent='Upload failed: '+it.rel;setTimeout(next,800)})}"
        "next()}"
        "function fromInput(files){"
        "var out=[];for(var i=0;i<files.length;i++){var f=files[i];"
        "out.push({rel:f.webkitRelativePath||f.name,file:f})}return out}"
        "fileInput.onchange=function(){upload(fromInput(fileInput.files));fileInput.value=''};"
        "dirInput.onchange=function(){upload(fromInput(dirInput.files));dirInput.value=''};"
        "function walk(entry,prefix){"
        "return new Promise(function(res){"
        "if(entry.isFile){entry.file(function(f){res([{rel:prefix+f.name,file:f}])},"
        "function(){res([])})}"
        "else if(entry.isDirectory){"
        "var reader=entry.createReader(),out=[];"
        "(function batch(){reader.readEntries(function(list){"
        "if(!list.length){res(out);return}"
        "Promise.all(list.map(function(e){return walk(e,prefix+entry.name+'/')}))"
        ".then(function(arrs){arrs.forEach(function(a){out.push.apply(out,a)});batch()})},"
        "function(){res(out)})})()}else res([])})}"
        "function itemsToFiles(items){"
        "var ps=[];for(var i=0;i<items.length;i++){var it=items[i];"
        "var en=it.webkitGetAsEntry?it.webkitGetAsEntry():null;"
        "if(en)ps.push(walk(en,''));"
        "else{var f=it.getAsFile?it.getAsFile():null;"
        "if(f)ps.push(Promise.resolve([{rel:f.name,file:f}]))}}"
        "return Promise.all(ps).then(function(arrs){var out=[];"
        "arrs.forEach(function(a){out.push.apply(out,a)});return out})}"
        "var dragDepth=0;"
        "document.addEventListener('dragenter',function(e){e.preventDefault();dragDepth++;"
        "document.body.classList.add('dropping')});"
        "document.addEventListener('dragover',function(e){e.preventDefault()});"
        "document.addEventListener('dragleave',function(e){e.preventDefault();"
        "if(--dragDepth<=0){dragDepth=0;document.body.classList.remove('dropping')}});"
        "document.addEventListener('drop',function(e){"
        "e.preventDefault();dragDepth=0;document.body.classList.remove('dropping');"
        "if(!e.dataTransfer)return;"
        "if(e.dataTransfer.items&&e.dataTransfer.items.length)"
        "itemsToFiles(e.dataTransfer.items).then(upload);"
        "else upload(fromInput(e.dataTransfer.files))});"
        "if(location.hash=='#sel=all'){rows.forEach(function(tr){setRow(tr,true)});refresh()}"
        "</script></body></html>");

    free(entries);
}

/* ------------------------------------------------------------------ */
/* ZIP download (/__zip?p=...): explorer-style multi-select download   */
/* ------------------------------------------------------------------ */

static disc_crc_table zip_crc;
static pthread_once_t zip_crc_once = PTHREAD_ONCE_INIT;

static void crc32_init(void)
{
    disc_crc_init(&zip_crc);
}

static void buffer_put16(text_buffer *buffer, uint16_t value)
{
    char bytes[2] = {(char)(value & 0xFF), (char)((value >> 8) & 0xFF)};
    buffer_append(buffer, bytes, sizeof(bytes));
}

static void buffer_put32(text_buffer *buffer, uint32_t value)
{
    char bytes[4] = {(char)(value & 0xFF), (char)((value >> 8) & 0xFF),
                     (char)((value >> 16) & 0xFF), (char)((value >> 24) & 0xFF)};
    buffer_append(buffer, bytes, sizeof(bytes));
}

static void zip_dos_time(time_t when, uint16_t *time_out, uint16_t *date_out)
{
    struct tm broken;
    gmtime_r(&when, &broken);
    int year = broken.tm_year + 1900;
    if (year < 1980) {
        *time_out = 0;
        *date_out = (1 << 5) | 1; /* 1980-01-01 */
        return;
    }
    *time_out = (uint16_t)((broken.tm_sec / 2) | (broken.tm_min << 5) | (broken.tm_hour << 11));
    *date_out = (uint16_t)(broken.tm_mday | ((broken.tm_mon + 1) << 5) | ((year - 1980) << 9));
}

/* One central-directory record per archived entry. */
typedef struct {
    char *name;
    uint16_t time, date;
    uint32_t crc, size, offset;
} zip_record;

typedef struct {
    int fd;
    zip_record *records;
    uint32_t count, capacity;
    uint32_t offset; /* stream position of the next local header */
    bool failed;
} zip_writer;

/* Streams one file: local header (data-descriptor mode), the bytes, the
 * descriptor, then records the central-directory entry. */
static void zip_add_file(zip_writer *zip, const char *full_path, const char *entry_name)
{
    if (zip->failed || zip->count >= 20000)
        return;
    struct stat info;
    if (stat(full_path, &info) != 0 || !S_ISREG(info.st_mode))
        return;
    uint16_t ztime, zdate;
    zip_dos_time(info.st_mtime, &ztime, &zdate);
    size_t name_length = strlen(entry_name);

    text_buffer local = {0};
    buffer_string(&local, "PK\x03\x04");
    buffer_put16(&local, 20);
    buffer_put16(&local, 0x0808); /* UTF-8 names + data descriptor */
    buffer_put16(&local, 0);      /* stored (no compression) */
    buffer_put16(&local, ztime);
    buffer_put16(&local, zdate);
    buffer_put32(&local, 0);
    buffer_put32(&local, 0);
    buffer_put32(&local, 0);
    buffer_put16(&local, (uint16_t)name_length);
    buffer_put16(&local, 0);
    buffer_append(&local, entry_name, name_length);
    if (local.failed || send_all(zip->fd, local.data, local.length) < 0) {
        zip->failed = true;
        free(local.data);
        return;
    }
    uint32_t header_size = (uint32_t)local.length;
    free(local.data);

    uint32_t crc = 0;
    uint64_t remaining = (uint64_t)info.st_size;
    char *chunk = malloc(HTTP_COPY_SIZE);
    int file = chunk ? open(full_path, O_RDONLY | O_CLOEXEC) : -1;
    if (!chunk || file < 0) {
        zip->failed = true;
        free(chunk);
        if (file >= 0)
            close(file);
        return;
    }
    while (remaining) {
        size_t want = remaining > HTTP_COPY_SIZE ? HTTP_COPY_SIZE : (size_t)remaining;
        ssize_t got = read(file, chunk, want);
        if (got < 0) {
            if (errno == EINTR)
                continue;
            got = 0;
        }
        if (got == 0)
            break;
        crc = ~disc_crc_feed(&zip_crc, ~crc, (const unsigned char *)chunk, (size_t)got);
        if (send_all(zip->fd, chunk, (size_t)got) < 0)
            break;
        transfer_stats_count_download((uint64_t)got);
        power_network_activity();
        remaining -= (size_t)got;
    }
    close(file);
    free(chunk);
    if (remaining) {
        zip->failed = true;
        return;
    }

    text_buffer descriptor = {0};
    buffer_string(&descriptor, "PK\x07\x08");
    buffer_put32(&descriptor, crc);
    buffer_put32(&descriptor, (uint32_t)info.st_size);
    buffer_put32(&descriptor, (uint32_t)info.st_size);
    if (descriptor.failed || send_all(zip->fd, descriptor.data, descriptor.length) < 0) {
        zip->failed = true;
        free(descriptor.data);
        return;
    }
    free(descriptor.data);

    if (zip->count == zip->capacity) {
        uint32_t capacity = zip->capacity ? zip->capacity * 2 : 64;
        zip_record *grown = realloc(zip->records, capacity * sizeof(*grown));
        if (!grown) {
            zip->failed = true;
            return;
        }
        zip->records = grown;
        zip->capacity = capacity;
    }
    zip_record *record = &zip->records[zip->count++];
    record->name = strdup(entry_name);
    record->time = ztime;
    record->date = zdate;
    record->crc = crc;
    record->size = (uint32_t)info.st_size;
    record->offset = zip->offset;
    if (!record->name)
        zip->failed = true;
    zip->offset += header_size + (uint32_t)info.st_size + 16;
}

static void zip_add_directory(zip_writer *zip, const char *full_path, const char *prefix)
{
    if (zip->failed)
        return;
    listing_entry *entries = NULL;
    size_t count = 0;
    if (!read_directory(full_path, &entries, &count))
        return;
    for (size_t i = 0; i < count && !zip->failed; ++i) {
        char child[PATH_MAX];
        char entry_name[PATH_MAX];
        if (snprintf(child, sizeof(child), "%s/%s", full_path, entries[i].name)
                >= (int)sizeof(child))
            continue;
        if (entries[i].directory) {
            if (snprintf(entry_name, sizeof(entry_name), "%s%s/", prefix, entries[i].name)
                    >= (int)sizeof(entry_name))
                continue;
            zip_add_directory(zip, child, entry_name);
        } else {
            if (snprintf(entry_name, sizeof(entry_name), "%s%s", prefix, entries[i].name)
                    >= (int)sizeof(entry_name))
                continue;
            zip_add_file(zip, child, entry_name);
        }
    }
    free(entries);
}

/* GET/HEAD /__zip?p=<urlencoded>&p=... - streams the selected entries as a
 * stored (uncompressed) ZIP so large music files transfer without any
 * server-side compression. */
static void handle_zip(int fd, const char *root, const char *query, bool head_only)
{
    char head[384];
    int written = snprintf(head, sizeof(head),
                           "HTTP/1.1 200 OK\r\n"
                           "Server: FiiO-Disc-Host/%s\r\n"
                           "Content-Type: application/zip\r\n"
                           "Content-Disposition: attachment; filename=\"download.zip\"\r\n"
                           "Cache-Control: no-store\r\n"
                           "Connection: close\r\n\r\n",
                           APP_VERSION);
    if (written <= 0 || (size_t)written >= sizeof(head) || send_all(fd, head, (size_t)written) < 0)
        return;
    if (head_only)
        return;

    pthread_once(&zip_crc_once, crc32_init);
    zip_writer zip = {.fd = fd};
    if (query) {
        const char *cursor = query;
        while ((cursor = strstr(cursor, "p=")) != NULL && !zip.failed) {
            cursor += 2;
            const char *end = strchr(cursor, '&');
            size_t length = end ? (size_t)(end - cursor) : strlen(cursor);
            if (!length || length >= PATH_MAX) {
                cursor = end ? end + 1 : cursor + length;
                continue;
            }
            char encoded[PATH_MAX];
            memcpy(encoded, cursor, length);
            encoded[length] = '\0';
            cursor = end ? end + 1 : cursor + length;
            char vpath[PATH_MAX];
            if (!url_decode(encoded, vpath, sizeof(vpath)) ||
                !file_vpath_is_valid(vpath, false))
                continue;
            char full[PATH_MAX];
            if (!pathutil_resolve(root, vpath, full, sizeof(full)))
                continue;
            struct stat info;
            if (lstat(full, &info) != 0 ||
                (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode)))
                continue;
            /* Archive root name: the selected item's own basename. */
            char base[PATH_MAX];
            snprintf(base, sizeof(base), "%s", vpath);
            size_t base_length = strlen(base);
            while (base_length > 1 && base[base_length - 1] == '/')
                base[--base_length] = '\0';
            char *slash = strrchr(base, '/');
            if (slash)
                memmove(base, slash + 1, strlen(slash + 1) + 1);
            if (S_ISDIR(info.st_mode)) {
                char prefix[PATH_MAX + 8];
                snprintf(prefix, sizeof(prefix), "%s/", base);
                zip_add_directory(&zip, full, prefix);
            } else {
                zip_add_file(&zip, full, base);
            }
        }
    }

    /* Central directory + end record. */
    text_buffer central = {0};
    if (!zip.failed) {
        for (uint32_t i = 0; i < zip.count; ++i) {
            const zip_record *record = &zip.records[i];
            size_t name_length = strlen(record->name);
            buffer_string(&central, "PK\x01\x02");
            buffer_put16(&central, 20);
            buffer_put16(&central, 20);
            buffer_put16(&central, 0x0808);
            buffer_put16(&central, 0);
            buffer_put16(&central, record->time);
            buffer_put16(&central, record->date);
            buffer_put32(&central, record->crc);
            buffer_put32(&central, record->size);
            buffer_put32(&central, record->size);
            buffer_put16(&central, (uint16_t)name_length);
            buffer_put16(&central, 0);
            buffer_put16(&central, 0);
            buffer_put16(&central, 0);
            buffer_put16(&central, 0);
            buffer_put32(&central, 0);
            buffer_put32(&central, record->offset);
            buffer_append(&central, record->name, name_length);
        }
    }
    uint32_t cd_size = (uint32_t)central.length;
    if (!zip.failed) {
        buffer_string(&central, "PK\x05\x06");
        buffer_put16(&central, 0);
        buffer_put16(&central, 0);
        buffer_put16(&central, (uint16_t)zip.count);
        buffer_put16(&central, (uint16_t)zip.count);
        buffer_put32(&central, cd_size);
        buffer_put32(&central, zip.offset);
        buffer_put16(&central, 0);
    }
    bool ok = !zip.failed && central.data && !central.failed &&
              send_all(fd, central.data, central.length) >= 0;
    (void)ok;
    for (uint32_t i = 0; i < zip.count; ++i)
        free(zip.records[i].name);
    free(zip.records);
    free(central.data);
}

/* ------------------------------------------------------------------ */
/* File transfer                                                       */
/* ------------------------------------------------------------------ */

static bool send_file_range(int fd, int file, off_t start, long long length,
                            uint64_t *sent_out, bool user_request)
{
    long long remaining = length;
    off_t offset = start;
    uint64_t sent_total = 0;

#ifdef __linux__
    /* TLS must pass every byte through SSL_write. */
    while (!tls_active() && remaining > 0) {
        size_t want = remaining > 262144 ? 262144 : (size_t)remaining;
        ssize_t sent = sendfile(fd, file, &offset, want);
        if (sent > 0) {
            transfer_stats_count_download((uint64_t)sent);
            if (user_request) power_network_activity();
            sent_total += (uint64_t)sent;
            remaining -= sent;
            continue;
        }
        if (sent < 0 && errno == EINTR)
            continue;
        if (sent < 0 && (errno == EINVAL || errno == ENOSYS) && sent_total == 0)
            break; /* fall through to read/send */
        if (sent_out)
            *sent_out = sent_total;
        return false;
    }
    if (remaining == 0) {
        if (sent_out)
            *sent_out = sent_total;
        return true;
    }
#endif

    if (offset && lseek(file, offset, SEEK_SET) == (off_t)-1) {
        if (sent_out)
            *sent_out = sent_total;
        return false;
    }
    char *chunk = malloc(HTTP_COPY_SIZE);
    if (!chunk) {
        if (sent_out)
            *sent_out = sent_total;
        return false;
    }
    bool ok = true;
    while (remaining > 0) {
        size_t want = remaining > HTTP_COPY_SIZE ? HTTP_COPY_SIZE : (size_t)remaining;
        ssize_t got = read(file, chunk, want);
        if (got < 0) {
            if (errno == EINTR)
                continue;
            ok = false;
            break;
        }
        if (got == 0) {
            ok = false;
            break;
        }
        if (send_all(fd, chunk, (size_t)got) < 0) {
            ok = false;
            break;
        }
        transfer_stats_count_download((uint64_t)got);
        if (user_request) power_network_activity();
        sent_total += (uint64_t)got;
        remaining -= got;
    }
    free(chunk);
    if (sent_out)
        *sent_out = sent_total;
    return ok;
}

typedef struct {
    const char *range;
    const char *if_none_match;
    const char *extra_headers;
    const char *cache_control;
    const char *etag_path;
    bool head_only;
    bool keep_alive;
    bool allow_gzip;
    bool client_accepts_gzip;
    bool background;
} serve_opts_t;

static bool serve_file_ex(struct http_server *server, int fd, const char *full_path,
                          const serve_opts_t *opts)
{
    struct stat info;
    if (stat(full_path, &info) != 0 || !S_ISREG(info.st_mode)) {
        send_simple_conn(fd, 404, "Not Found", "File not found.", opts->keep_alive);
        return opts->keep_alive;
    }

    char etag[64];
    make_card_file_etag(&info, opts->etag_path, etag, sizeof(etag));
    const char *cache_ctl = opts->cache_control ? opts->cache_control : "private, no-cache";
    const char *tail = opts->extra_headers ? opts->extra_headers : "";

    /* Conditional GET revalidation (only for full requests, not Range). */
    if ((!opts->range || !opts->range[0]) && etag_matches(opts->if_none_match, etag)) {
        char extra[512];
        snprintf(extra, sizeof(extra), "ETag: %s\r\nCache-Control: %s\r\n%s",
                 etag, cache_ctl, tail);
        send_status_conn(fd, 304, "Not Modified", NULL, 0, extra, opts->keep_alive);
        note_response(server, 0, false, true, false, false);
        return opts->keep_alive;
    }

    /* Serve pre-compressed .gz asset when available and client accepts gzip. */
    char gz_path[PATH_MAX + 4];
    const char *open_path = full_path;
    struct stat serve_info = info;
    bool using_gzip = false;
    if (opts->allow_gzip && opts->client_accepts_gzip &&
        (!opts->range || !opts->range[0]) && is_gzip_compressible_ext(full_path)) {
        if (snprintf(gz_path, sizeof(gz_path), "%s.gz", full_path) < (int)sizeof(gz_path)) {
            struct stat gz_info;
            if (stat(gz_path, &gz_info) == 0 && S_ISREG(gz_info.st_mode) &&
                gz_info.st_size < info.st_size) {
                open_path = gz_path;
                serve_info = gz_info;
                using_gzip = true;
            }
        }
    }

    int file = open(open_path, O_RDONLY | O_CLOEXEC);
    if (file < 0 && using_gzip) {
        using_gzip = false;
        open_path = full_path;
        serve_info = info;
        file = open(open_path, O_RDONLY | O_CLOEXEC);
    }
    if (file < 0) {
        send_simple_conn(fd, 403, "Forbidden", "Cannot open this file.", opts->keep_alive);
        return opts->keep_alive;
    }

    long long total = (long long)serve_info.st_size;
    long long start = 0;
    long long end = total > 0 ? total - 1 : -1;
    bool partial = false;
    bool unsatisfiable = false;
    if (!using_gzip && opts->range && strncasecmp(opts->range, "bytes=", 6) == 0) {
        const char *spec = opts->range + 6;
        while (*spec == ' ' || *spec == '\t')
            ++spec;
        /* Single byte-range only; ignore multi-range lists per RFC 9110. */
        if (strchr(spec, ',') == NULL) {
            const char *dash = strchr(spec, '-');
            if (dash) {
                if (dash == spec) {
                    /* Suffix range: bytes=-N (last N bytes of the file). */
                    char *endp = NULL;
                    long long suffix = strtoll(dash + 1, &endp, 10);
                    while (endp && (*endp == ' ' || *endp == '\t'))
                        ++endp;
                    if (endp != dash + 1 && endp && *endp == '\0' && suffix >= 0) {
                        if (suffix == 0 || total == 0) {
                            unsatisfiable = true;
                        } else {
                            start = suffix >= total ? 0 : total - suffix;
                            end = total - 1;
                            partial = true;
                        }
                    }
                } else {
                    /* Closed (bytes=A-B) or open (bytes=A-) range. */
                    char *from_end = NULL;
                    long long from = strtoll(spec, &from_end, 10);
                    if (from_end == dash && from >= 0) {
                        const char *rhs = dash + 1;
                        while (*rhs == ' ' || *rhs == '\t')
                            ++rhs;
                        if (*rhs == '\0') {
                            if (total == 0 || from >= total) {
                                unsatisfiable = true;
                            } else {
                                start = from;
                                end = total - 1;
                                partial = true;
                            }
                        } else {
                            char *to_end = NULL;
                            long long to = strtoll(rhs, &to_end, 10);
                            while (to_end && (*to_end == ' ' || *to_end == '\t'))
                                ++to_end;
                            if (to_end != rhs && to_end && *to_end == '\0' && to >= 0) {
                                if (total == 0 || from > to || from >= total) {
                                    unsatisfiable = true;
                                } else {
                                    start = from;
                                    end = to >= total ? total - 1 : to;
                                    partial = true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (unsatisfiable) {
        close(file);
        char range_header[128];
        snprintf(range_header, sizeof(range_header), "Content-Range: bytes */%lld\r\n", total);
        send_status_conn(fd, 416, "Range Not Satisfiable", "text/plain", 0, range_header,
                         opts->keep_alive);
        return opts->keep_alive;
    }

    char extra[640];
    const char *gz_hdr = using_gzip ? "Content-Encoding: gzip\r\nVary: Accept-Encoding\r\n" : "";
    if (partial) {
        snprintf(extra, sizeof(extra),
                 "Content-Range: bytes %lld-%lld/%lld\r\nETag: %s\r\nCache-Control: %s\r\n%s%s",
                 start, end, total, etag, cache_ctl, gz_hdr, tail);
        send_status_conn(fd, 206, "Partial Content", content_type(full_path), end - start + 1,
                         extra, opts->keep_alive);
    } else {
        snprintf(extra, sizeof(extra),
                 "Accept-Ranges: bytes\r\nETag: %s\r\nCache-Control: %s\r\n%s%s",
                 etag, cache_ctl, gz_hdr, tail);
        send_status_conn(fd, 200, "OK", content_type(full_path), total, extra, opts->keep_alive);
    }

    bool ok = true;
    uint64_t sent_bytes = 0;
    if (!opts->head_only && total > 0)
        ok = send_file_range(fd, file, (off_t)start, end - start + 1, &sent_bytes, !opts->background);

    close(file);
    note_response(server, sent_bytes, using_gzip, false, false, false);
    return ok && opts->keep_alive;
}

/* Uploads the request body into full_path. The data lands in a hidden
 * sibling temporary file first and is renamed into place so readers never
 * see a half file and a visible ".part" file is never exposed in listings.
 * Guarded PUT requests check their validator before streaming and again
 * while holding publish_lock immediately before publication; a failed
 * condition removes the temporary file and changes nothing.
 * "buffered"/"buffered_length" are body bytes that already arrived together
 * with the request headers and must be written before reading the socket.
 * Returns true if the connection framing is clean and can stay alive. */
static bool handle_put(int fd, const char *full_path, long long body_length,
                       const char *buffered, size_t buffered_length,
                       size_t *consumed_from_buffered, bool keep_alive,
                       const put_guard_t *guard)
{
    if (consumed_from_buffered)
        *consumed_from_buffered = 0;
    if (body_length < 0) {
        send_simple_conn(fd, 411, "Length Required", "Send a Content-Length header.", false);
        return false;
    }
    if (guard && ((guard->if_match && guard->if_match[0]) ||
                  (guard->if_none_match && guard->if_none_match[0]))) {
        int status = file_put_condition_status(full_path, guard->vpath,
                                               guard->if_match, guard->if_none_match);
        if (status != 0) {
            send_simple_conn(fd, status,
                             status == 409 ? "Conflict" : "Precondition Failed",
                             status == 409 ? "That name is a directory."
                                           : "The file changed or already exists.", false);
            return false;
        }
    }
    char temp_path[PATH_MAX];
    const char *slash = strrchr(full_path, '/');
    int written;
    if (!slash) {
        written = snprintf(temp_path, sizeof(temp_path), ".fiio-put-XXXXXX");
    } else if (slash == full_path) {
        written = snprintf(temp_path, sizeof(temp_path), "/.fiio-put-XXXXXX");
    } else {
        written = snprintf(temp_path, sizeof(temp_path), "%.*s/.fiio-put-XXXXXX",
                           (int)(slash - full_path), full_path);
    }
    if (written < 0 || (size_t)written >= sizeof(temp_path)) {
        send_simple_conn(fd, 400, "Bad Request", "Path too long.", false);
        return false;
    }
    int file = mkstemp(temp_path);
    if (file < 0) {
        int error = errno;
        send_simple_conn(fd, error == ENOENT ? 409 : (error == EACCES || error == EPERM || error == EROFS) ? 403 : 500,
                         error == ENOENT ? "Conflict" : (error == EACCES || error == EPERM || error == EROFS) ? "Forbidden" : "Internal Server Error",
                         error == ENOENT ? "Parent folder is missing or not writable."
                                         : "Cannot create this file.", false);
        return false;
    }
    (void)fchmod(file, 0644);

    char *chunk = malloc(HTTP_COPY_SIZE);
    if (!chunk) {
        close(file);
        unlink(temp_path);
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", false);
        return false;
    }

    long long remaining = body_length;
    size_t buffered_left = buffered_length;
    size_t consumed = 0;
    bool failed = false;
    while (remaining > 0) {
        size_t want = remaining > HTTP_COPY_SIZE ? HTTP_COPY_SIZE : (size_t)remaining;
        ssize_t got;
        if (buffered_left > 0) {
            size_t take = buffered_left < want ? buffered_left : want;
            memcpy(chunk, buffered, take);
            buffered += take;
            buffered_left -= take;
            consumed += take;
            got = (ssize_t)take;
        } else {
            got = host_recv(fd, chunk, want, 0);
            if (got < 0) {
                if (errno == EINTR)
                    continue;
                failed = true;
                break;
            }
            if (got == 0)
                break;
        }
        ssize_t produced = write(file, chunk, (size_t)got);
        if (produced != got) {
            failed = true;
            break;
        }
        transfer_stats_add_upload((uint64_t)produced);
        power_network_activity();
        remaining -= got;
        transfer_progress(fd, body_length - remaining, body_length);
    }
    transfer_progress(fd, 0, 0);
    close(file);
    free(chunk);
    if (consumed_from_buffered)
        *consumed_from_buffered = consumed;

    if (failed || remaining > 0) {
        unlink(temp_path);
        send_simple_conn(fd, 400, "Bad Request", "Upload was interrupted.", false);
        return false;
    }
    pthread_mutex_lock(&publish_lock);
    if (guard && ((guard->if_match && guard->if_match[0]) ||
                  (guard->if_none_match && guard->if_none_match[0]))) {
        int status = file_put_condition_status(full_path, guard->vpath,
                                               guard->if_match, guard->if_none_match);
        if (status != 0) {
            pthread_mutex_unlock(&publish_lock);
            unlink(temp_path);
            send_simple_conn(fd, status,
                             status == 409 ? "Conflict" : "Precondition Failed",
                             status == 409 ? "That name is a directory."
                                           : "The file changed or already exists.", keep_alive);
            return keep_alive;
        }
    }
    struct stat target_info;
    bool existed = false;
    if (lstat(full_path, &target_info) == 0) {
        if (S_ISDIR(target_info.st_mode)) {
            pthread_mutex_unlock(&publish_lock);
            unlink(temp_path);
            send_simple_conn(fd, 409, "Conflict", "That name is a directory.", keep_alive);
            return keep_alive;
        }
        if (!S_ISREG(target_info.st_mode)) {
            pthread_mutex_unlock(&publish_lock);
            unlink(temp_path);
            send_simple_conn(fd, 403, "Forbidden", "That name is not a regular file.", keep_alive);
            return keep_alive;
        }
        existed = true;
    } else if (errno != ENOENT) {
        pthread_mutex_unlock(&publish_lock);
        unlink(temp_path);
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect the destination.", keep_alive);
        return keep_alive;
    }
    int published = rename(temp_path, full_path);
    char validator[96] = {0};
    if (published == 0 && guard && guard->vpath) {
        file_version_bump(guard->vpath);
        /* Return the version of this write, even if a second editor
         * publishes a newer version while the response is in flight. */
        if (lstat(full_path, &target_info) == 0) {
            char etag[64];
            make_card_file_etag(&target_info, guard->vpath, etag, sizeof(etag));
            snprintf(validator, sizeof(validator), "ETag: %s\r\n", etag);
        }
        if (!guard->skip_manifest && !file_vpath_is_internal(guard->vpath))
            manifest_cache_changed(guard->vpath, NULL);
    }
    pthread_mutex_unlock(&publish_lock);
    if (published != 0) {
        unlink(temp_path);
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot finish the upload.", keep_alive);
        return keep_alive;
    }
    send_status_conn(fd, existed ? 204 : 201, existed ? "No Content" : "Created",
                     NULL, 0, validator, keep_alive);
    return keep_alive;
}

/* ------------------------------------------------------------------ */
/* Web player manifest, library status, shared index & metrics         */
/* ------------------------------------------------------------------ */

static bool query_has_flag(const char *query, const char *name)
{
    if (!query || !name)
        return false;
    size_t nlen = strlen(name);
    const char *p = query;
    while (*p) {
        if (strncmp(p, name, nlen) == 0 &&
            (p[nlen] == '=' || p[nlen] == '&' || p[nlen] == '\0')) {
            if (p[nlen] != '=')
                return true;
            return p[nlen + 1] == '1' || p[nlen + 1] == 't' || p[nlen + 1] == 'y';
        }
        const char *amp = strchr(p, '&');
        if (!amp)
            break;
        p = amp + 1;
    }
    return false;
}

static bool handle_manifest(struct http_server *server, int fd, const char *root,
                            const char *query, const char *if_none_match,
                            bool head_only, bool keep_alive)
{
    bool force = query_has_flag(query, "refresh");
    manifest_snapshot_t *snap = manifest_cache_get(root, force);
    if (!snap) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot build manifest.", keep_alive);
        return keep_alive;
    }

    char extra[192];
    snprintf(extra, sizeof(extra), "ETag: %s\r\nCache-Control: no-cache\r\n", snap->etag);

    if (!force && etag_matches(if_none_match, snap->etag)) {
        send_status_conn(fd, 304, "Not Modified", NULL, 0, extra, keep_alive);
        note_response(server, 0, false, true, true, false);
        manifest_snapshot_release(snap);
        return keep_alive;
    }

    send_status_conn(fd, 200, "OK", "application/json", (long long)snap->length, extra,
                     keep_alive);
    bool ok = true;
    uint64_t sent = 0;
    if (!head_only && snap->data && snap->length > 0) {
        if (send_all(fd, snap->data, snap->length) < 0)
            ok = false;
        else {
            sent = (uint64_t)snap->length;
            transfer_stats_count_download(sent);
        }
    }
    note_response(server, sent, false, false, true, false);
    manifest_snapshot_release(snap);
    return ok && keep_alive;
}

static bool handle_library_status(struct http_server *server, int fd, const char *root,
                                  bool head_only, bool keep_alive)
{
    manifest_status_t st;
    manifest_cache_status(root, &st);
    unsigned long long disk_total = 0;
    unsigned long long disk_free = 0;
    struct statvfs vfs;
    if (statvfs(root, &vfs) == 0) {
        disk_total = (unsigned long long)vfs.f_blocks * (unsigned long long)vfs.f_frsize;
        disk_free = (unsigned long long)vfs.f_bavail * (unsigned long long)vfs.f_frsize;
    }
    char body[640];
    int len = snprintf(body, sizeof(body),
                       "{\"deviceId\":\"%s\",\"cardId\":\"%s\",\"revision\":\"%llu\","
                       "\"etag\":%s%s%s,\"tracks\":%zu,\"entries\":%zu,"
                       "\"truncated\":%s,\"cached\":%s,\"dirty\":%s,\"scanning\":%s,"
                       "\"diskTotal\":%llu,\"diskFree\":%llu}",
                       st.device_id, st.card_id, (unsigned long long)st.revision,
                       st.etag[0] ? "" : "\"", st.etag[0] ? st.etag : "", st.etag[0] ? "" : "\"",
                       st.track_count, st.entry_count,
                       st.truncated ? "true" : "false",
                       st.cached ? "true" : "false",
                       st.dirty ? "true" : "false",
                       st.building ? "true" : "false",
                       disk_total, disk_free);
    if (len < 0)
        len = 0;
    send_status_conn(fd, 200, "OK", "application/json", (long long)len,
                     "Cache-Control: no-store\r\n", keep_alive);
    if (!head_only && len > 0) {
        if (send_all(fd, body, (size_t)len) < 0)
            return false;
    }
    note_response(server, (uint64_t)len, false, false, false, true);
    return keep_alive;
}

static bool send_json_response(int fd, const stock_db_json_t *json, bool head_only, bool keep_alive)
{
    if (!json || !json->data) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot build JSON response.", keep_alive);
        return keep_alive;
    }
    send_status_conn(fd, 200, "OK", "application/json", (long long)json->length,
                     "Cache-Control: no-store\r\n", keep_alive);
    if (!head_only && json->length > 0 && send_all(fd, json->data, json->length) < 0)
        return false;
    return keep_alive;
}

static bool extract_json_path_field(const char *body, size_t len, char *out, size_t out_size)
{
    const char *key = strstr(body, "\"path\"");
    if (!key)
        return false;
    const char *colon = strchr(key + 6, ':');
    if (!colon)
        return false;
    const char *p = colon + 1;
    while ((size_t)(p - body) < len && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n'))
        ++p;
    if ((size_t)(p - body) >= len || *p != '"')
        return false;
    ++p;
    size_t used = 0;
    while ((size_t)(p - body) < len && *p != '"' && used + 1 < out_size) {
        if (*p == '\\' && (size_t)(p + 1 - body) < len) {
            ++p;
            out[used++] = *p++;
        } else {
            out[used++] = *p++;
        }
    }
    out[used] = '\0';
    return used > 0 && out[0] == '/';
}

static bool read_request_body_buf(int fd, long long body_length, const char *buffered,
                                  size_t buffered_length, size_t *consumed_body,
                                  char *out, size_t out_cap)
{
    if (consumed_body)
        *consumed_body = 0;
    if (body_length <= 0 || (size_t)body_length >= out_cap)
        return false;
    size_t got_total = 0;
    size_t take = buffered_length < (size_t)body_length ? buffered_length : (size_t)body_length;
    if (take > 0) {
        memcpy(out, buffered, take);
        got_total = take;
    }
    if (consumed_body)
        *consumed_body = take;
    while (got_total < (size_t)body_length) {
        ssize_t n = host_recv(fd, out + got_total, (size_t)body_length - got_total, 0);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (n == 0)
            break;
        got_total += (size_t)n;
    }
    out[got_total] = '\0';
    return got_total == (size_t)body_length;
}

static bool extract_json_string_field(const char *json, const char *key,
                                      char *out, size_t out_size)
{
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p)
        return false;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')
        ++p;
    if (*p != ':')
        return false;
    ++p;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')
        ++p;
    if (*p != '"')
        return false;
    ++p;
    size_t n = 0;
    while (*p && *p != '"' && n + 1 < out_size) {
        if (*p == '\\' && p[1]) {
            ++p;
            out[n++] = *p++;
        } else {
            out[n++] = *p++;
        }
    }
    out[n] = '\0';
    return n > 0 && *p == '"';
}

static size_t extract_json_string_array(const char *json, const char *key,
                                        char **items, size_t max_items)
{
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p)
        return 0;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')
        ++p;
    if (*p != ':')
        return 0;
    ++p;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')
        ++p;
    if (*p != '[')
        return 0;
    ++p;
    size_t count = 0;
    while (*p && count < max_items) {
        while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n' || *p == ',')
            ++p;
        if (*p == ']' || !*p)
            break;
        if (*p != '"')
            break;
        ++p;
        char buf[1024];
        size_t n = 0;
        while (*p && *p != '"' && n + 1 < sizeof(buf)) {
            if (*p == '\\' && p[1]) {
                ++p;
                buf[n++] = *p++;
            } else {
                buf[n++] = *p++;
            }
        }
        buf[n] = '\0';
        if (*p != '"')
            break;
        ++p;
        if (n > 0) {
            char *copy = malloc(n + 1);
            if (!copy)
                break;
            memcpy(copy, buf, n + 1);
            items[count++] = copy;
        }
    }
    return count;
}

static bool handle_stock_db_playlist_save(int fd, long long body_length, const char *buffered,
                                          size_t buffered_length, size_t *consumed_body,
                                          bool keep_alive)
{
    if (body_length <= 0 || body_length > 262144) {
        if (consumed_body)
            *consumed_body = 0;
        send_simple_conn(fd, 400, "Bad Request", "Invalid body length.", false);
        return false;
    }
    char *body = malloc((size_t)body_length + 1);
    if (!body) {
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", false);
        return false;
    }
    if (!read_request_body_buf(fd, body_length, buffered, buffered_length, consumed_body,
                               body, (size_t)body_length + 1)) {
        free(body);
        send_simple_conn(fd, 400, "Bad Request", "Incomplete body.", false);
        return false;
    }
    char name[256] = {0};
    if (!extract_json_string_field(body, "name", name, sizeof(name))) {
        free(body);
        send_simple_conn(fd, 400, "Bad Request", "Missing playlist name.", keep_alive);
        return keep_alive;
    }
    char **paths = calloc(512, sizeof(char *));
    size_t count = paths ? extract_json_string_array(body, "paths", paths, 512) : 0;
    free(body);

    stock_db_json_t out = {0};
    stock_db_upsert_playlist(name, (const char *const *)paths, count, &out);
    for (size_t i = 0; i < count; ++i)
        free(paths[i]);
    free(paths);
    bool ok = send_json_response(fd, &out, false, keep_alive);
    stock_db_json_free(&out);
    return ok;
}

static bool handle_stock_db_playlist_delete(int fd, long long body_length, const char *buffered,
                                            size_t buffered_length, size_t *consumed_body,
                                            bool keep_alive)
{
    char body[2049];
    if (!read_request_body_buf(fd, body_length, buffered, buffered_length, consumed_body,
                               body, sizeof(body))) {
        send_simple_conn(fd, 400, "Bad Request", "Invalid body length.", false);
        return false;
    }
    char name[256] = {0};
    if (!extract_json_string_field(body, "name", name, sizeof(name))) {
        send_simple_conn(fd, 400, "Bad Request", "Missing playlist name.", keep_alive);
        return keep_alive;
    }
    stock_db_json_t out = {0};
    stock_db_delete_playlist(name, &out);
    bool ok = send_json_response(fd, &out, false, keep_alive);
    stock_db_json_free(&out);
    return ok;
}

static bool handle_stock_db_toggle(int fd, long long body_length, const char *buffered,
                                   size_t buffered_length, size_t *consumed_body,
                                   bool keep_alive)
{
    if (consumed_body)
        *consumed_body = 0;
    if (body_length <= 0 || body_length > 4096) {
        send_simple_conn(fd, 400, "Bad Request", "Invalid body length.", false);
        return false;
    }
    char body[4097];
    size_t got_total = 0;
    size_t take = buffered_length < (size_t)body_length ? buffered_length : (size_t)body_length;
    if (take > 0) {
        memcpy(body, buffered, take);
        got_total = take;
    }
    if (consumed_body)
        *consumed_body = take;
    while (got_total < (size_t)body_length) {
        ssize_t n = host_recv(fd, body + got_total, (size_t)body_length - got_total, 0);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (n == 0)
            break;
        got_total += (size_t)n;
    }
    body[got_total] = '\0';
    char vpath[1024];
    if (!extract_json_path_field(body, got_total, vpath, sizeof(vpath))) {
        send_simple_conn(fd, 400, "Bad Request", "Missing valid path field.", keep_alive);
        return keep_alive;
    }
    stock_db_json_t out = {0};
    stock_db_toggle_favorite(vpath, &out);
    bool ok = send_json_response(fd, &out, false, keep_alive);
    stock_db_json_free(&out);
    return ok;
}

static bool extract_json_str(const char *body, const char *key, char *out, size_t out_size)
{
    if (!out || out_size == 0)
        return false;
    out[0] = '\0';
    char needle[64];
    if (snprintf(needle, sizeof(needle), "\"%s\"", key) >= (int)sizeof(needle))
        return false;
    const char *p = strstr(body, needle);
    if (!p)
        return false;
    p += strlen(needle);
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')
        ++p;
    if (*p != ':')
        return false;
    ++p;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')
        ++p;
    if (*p != '"')
        return false;
    ++p;
    size_t j = 0;
    while (*p && *p != '"' && j + 1 < out_size) {
        if (*p == '\\' && p[1]) {
            ++p;
            if (*p == 'n') out[j++] = '\n';
            else if (*p == 'r') out[j++] = '\r';
            else if (*p == 't') out[j++] = '\t';
            else out[j++] = *p;
            ++p;
        } else {
            out[j++] = *p++;
        }
    }
    out[j] = '\0';
    return j > 0;
}

static bool send_json_buf(int fd, int status, const char *reason, const char *json,
                          bool head_only, bool keep_alive)
{
    size_t len = strlen(json);
    send_status_conn(fd, status, reason, "application/json", (long long)len,
                     "Cache-Control: no-store\r\n", keep_alive);
    if (!head_only && len > 0) {
        if (send_all(fd, json, len) < 0)
            return false;
    }
    return keep_alive;
}

/* ------------------------------------------------------------------ */
/* SoundCloud API                                                      */
/* ------------------------------------------------------------------ */

typedef struct {
    char name[24];
    char value[SOUNDCLOUD_QUERY_VALUE_MAX];
} soundcloud_query_param;

typedef struct {
    soundcloud_query_param items[SOUNDCLOUD_QUERY_MAX_PARAMS];
    size_t count;
} soundcloud_query;

static bool soundcloud_path(const char *vpath)
{
    if (!vpath)
        return false;
    return strcmp(vpath, "/api/soundcloud") == 0 ||
           strncmp(vpath, "/api/soundcloud/", 16) == 0;
}

static const char *soundcloud_reason(int status)
{
    switch (status) {
    case 200: return "OK";
    case 204: return "No Content";
    case 400: return "Bad Request";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 410: return "Gone";
    case 422: return "Unprocessable Entity";
    case 429: return "Too Many Requests";
    case 502: return "Bad Gateway";
    case 503: return "Service Unavailable";
    default: return "Internal Server Error";
    }
}

static bool soundcloud_send_json_extra(int fd, int status, const char *reason, const char *json,
                                       const char *allow, long retry_after, bool keep_alive)
{
    size_t len = json ? strlen(json) : 0;
    char extra[192];
    snprintf(extra, sizeof(extra), "Cache-Control: no-store\r\n");
    size_t used = strlen(extra);
    if (allow && allow[0] && used < sizeof(extra)) {
        int n = snprintf(extra + used, sizeof(extra) - used, "Allow: %s\r\n", allow);
        if (n > 0 && (size_t)n < sizeof(extra) - used)
            used += (size_t)n;
        else
            extra[used] = '\0';
    }
    if (retry_after > 0 && used < sizeof(extra)) {
        int n = snprintf(extra + used, sizeof(extra) - used, "Retry-After: %ld\r\n", retry_after);
        if (n > 0 && (size_t)n < sizeof(extra) - used)
            used += (size_t)n;
        else
            extra[used] = '\0';
    }
    send_status_conn(fd, status, reason, "application/json; charset=utf-8", (long long)len,
                     extra, keep_alive);
    if (len > 0 && send_all(fd, json, len) < 0)
        return false;
    return keep_alive;
}

static bool soundcloud_send_error(int fd, int status, const char *code, long retry_after,
                                  bool include_retry, const char *allow, bool keep_alive)
{
    char body[160];
    if (include_retry) {
        long retry = retry_after > 0 ? retry_after : 1;
        snprintf(body, sizeof(body), "{\"code\":\"%s\",\"retryAfterSec\":%ld}", code, retry);
        return soundcloud_send_json_extra(fd, status, soundcloud_reason(status), body, allow,
                                          retry, keep_alive);
    }
    snprintf(body, sizeof(body), "{\"code\":\"%s\"}", code);
    return soundcloud_send_json_extra(fd, status, soundcloud_reason(status), body, allow, 0,
                                      keep_alive);
}

static bool soundcloud_send_api_error(int fd, sc_api_result result, const sc_api_status *st,
                                      const char *allow, bool keep_alive)
{
    int status;
    switch (result) {
    case SC_API_ERR_ARGUMENT:
    case SC_API_ERR_UNSUPPORTED_URL:
        status = 400;
        break;
    case SC_API_ERR_NOT_FOUND:
    case SC_API_ERR_NO_COVER:
        status = 404;
        break;
    case SC_API_ERR_UNAVAILABLE:
        status = 422;
        break;
    case SC_API_ERR_RATE_LIMITED:
        status = 429;
        break;
    case SC_API_ERR_SERVICE_UNAVAILABLE:
        status = 503;
        break;
    default:
        status = 502;
        break;
    }
    long retry_after = 0;
    bool include_retry = false;
    if (result == SC_API_ERR_RATE_LIMITED) {
        include_retry = true;
        retry_after = st && st->retry_after > 0 ? st->retry_after : 1;
    } else if (result == SC_API_ERR_SERVICE_UNAVAILABLE && st && st->retry_after > 0) {
        include_retry = true;
        retry_after = st->retry_after;
    }
    return soundcloud_send_error(fd, status, sc_api_error_code(result), retry_after,
                                 include_retry, allow, keep_alive);
}

static bool soundcloud_send_session_error(int fd, sc_session_result result,
                                          const sc_session_status *st, const char *allow,
                                          bool keep_alive)
{
    int status = sc_session_error_http_status(result);
    if (status == 0)
        return false;
    long retry_after = 0;
    bool include_retry = false;
    if (result == SC_SESSION_ERR_RATE_LIMITED) {
        include_retry = true;
        retry_after = st && st->retry_after > 0 ? st->retry_after : 1;
    } else if (result == SC_SESSION_ERR_UNAVAILABLE && st && st->retry_after > 0) {
        include_retry = true;
        retry_after = st->retry_after;
    }
    return soundcloud_send_error(fd, status, sc_session_error_code(result), retry_after,
                                 include_retry, allow, keep_alive);
}

static void soundcloud_json_string(text_buffer *out, const char *text)
{
    buffer_append(out, "\"", 1);
    if (text) {
        for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
            unsigned char c = *p;
            switch (c) {
            case '"': buffer_string(out, "\\\""); break;
            case '\\': buffer_string(out, "\\\\"); break;
            case '\b': buffer_string(out, "\\b"); break;
            case '\f': buffer_string(out, "\\f"); break;
            case '\n': buffer_string(out, "\\n"); break;
            case '\r': buffer_string(out, "\\r"); break;
            case '\t': buffer_string(out, "\\t"); break;
            default:
                if (c < 0x20)
                    buffer_printf(out, "\\u%04x", (unsigned)c);
                else
                    buffer_append(out, (const char *)p, 1);
            }
        }
    }
    buffer_append(out, "\"", 1);
}

static void soundcloud_json_track(text_buffer *out, const sc_track *track)
{
    buffer_string(out, "{\"id\":");
    soundcloud_json_string(out, track->id);
    buffer_string(out, ",\"title\":");
    soundcloud_json_string(out, track->title);
    buffer_string(out, ",\"artist\":");
    soundcloud_json_string(out, track->artist);
    buffer_string(out, ",\"permalink\":");
    soundcloud_json_string(out, track->permalink);
    buffer_printf(out, ",\"durationMs\":%lld,\"hasCover\":%s,\"unavailableReason\":",
                  (long long)track->duration_ms, track->has_cover ? "true" : "false");
    if (track->unavailable_reason)
        soundcloud_json_string(out, track->unavailable_reason);
    else
        buffer_string(out, "null");
    buffer_append(out, "}", 1);
}

static bool soundcloud_hex(char c, unsigned *value)
{
    if (c >= '0' && c <= '9') {
        *value = (unsigned)(c - '0');
        return true;
    }
    if (c >= 'a' && c <= 'f') {
        *value = (unsigned)(c - 'a' + 10);
        return true;
    }
    if (c >= 'A' && c <= 'F') {
        *value = (unsigned)(c - 'A' + 10);
        return true;
    }
    return false;
}

static bool soundcloud_utf8_valid(const unsigned char *text, size_t len)
{
    size_t i = 0;
    while (i < len) {
        unsigned char c = text[i++];
        if (c < 0x80)
            continue;
        size_t need;
        unsigned cp, minimum;
        if ((c & 0xE0) == 0xC0) {
            need = 1;
            cp = c & 0x1F;
            minimum = 0x80;
        } else if ((c & 0xF0) == 0xE0) {
            need = 2;
            cp = c & 0x0F;
            minimum = 0x800;
        } else if ((c & 0xF8) == 0xF0) {
            need = 3;
            cp = c & 0x07;
            minimum = 0x10000;
        } else {
            return false;
        }
        if (need > len - i)
            return false;
        for (size_t k = 0; k < need; ++k) {
            unsigned char next = text[i++];
            if ((next & 0xC0) != 0x80)
                return false;
            cp = (cp << 6) | (next & 0x3F);
        }
        if (cp < minimum || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF))
            return false;
    }
    return true;
}

static bool soundcloud_decode_component(const char *source, size_t len, char *out, size_t out_size)
{
    size_t used = 0;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)source[i];
        if (c == '%') {
            if (i + 2 >= len)
                return false;
            unsigned hi = 0, lo = 0;
            if (!soundcloud_hex(source[i + 1], &hi) || !soundcloud_hex(source[i + 2], &lo))
                return false;
            c = (unsigned char)((hi << 4) | lo);
            i += 2;
        } else if (c == '+') {
            c = ' ';
        }
        if (c == 0 || used + 1 >= out_size)
            return false;
        out[used++] = (char)c;
    }
    out[used] = '\0';
    return soundcloud_utf8_valid((const unsigned char *)out, used);
}

static bool soundcloud_query_parse(const char *query, const char *const *allowed,
                                   size_t allowed_count, soundcloud_query *out)
{
    memset(out, 0, sizeof(*out));
    if (!query || !query[0])
        return true;
    const char *cursor = query;
    for (;;) {
        const char *amp = strchr(cursor, '&');
        size_t part_len = amp ? (size_t)(amp - cursor) : strlen(cursor);
        if (part_len == 0)
            return false;
        const char *eq = memchr(cursor, '=', part_len);
        if (!eq)
            return false;
        size_t name_len = (size_t)(eq - cursor);
        size_t value_len = part_len - name_len - 1;
        if (name_len == 0 || out->count >= SOUNDCLOUD_QUERY_MAX_PARAMS)
            return false;
        char name[24];
        if (!soundcloud_decode_component(cursor, name_len, name, sizeof(name)))
            return false;
        bool known = false;
        for (size_t i = 0; i < allowed_count; ++i) {
            if (strcmp(name, allowed[i]) == 0) {
                known = true;
                break;
            }
        }
        if (!known)
            return false;
        for (size_t i = 0; i < out->count; ++i) {
            if (strcmp(out->items[i].name, name) == 0)
                return false;
        }
        soundcloud_query_param *param = &out->items[out->count];
        if (!soundcloud_decode_component(eq + 1, value_len, param->value, sizeof(param->value)))
            return false;
        memcpy(param->name, name, strlen(name) + 1);
        out->count++;
        if (!amp)
            break;
        cursor = amp + 1;
    }
    return true;
}

static const char *soundcloud_param(const soundcloud_query *query, const char *name)
{
    for (size_t i = 0; i < query->count; ++i)
        if (strcmp(query->items[i].name, name) == 0)
            return query->items[i].value;
    return NULL;
}

static bool soundcloud_handle_search(struct http_server *server, int fd, const char *root,
                                     const char *query, bool keep_alive)
{
    (void)server;
    static const char *const allowed[] = {"q", "offset"};
    soundcloud_query params;
    if (!soundcloud_query_parse(query, allowed, 2, &params))
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    const char *q = soundcloud_param(&params, "q");
    if (!q)
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    const char *offset = soundcloud_param(&params, "offset");
    sc_page page;
    memset(&page, 0, sizeof(page));
    sc_api_status status;
    sc_api_result result = sc_search_tracks(sc_http_default_transport(), root, q, offset,
                                            &page, &status);
    if (result != SC_API_OK)
        return soundcloud_send_api_error(fd, result, &status, "GET", keep_alive);
    text_buffer body = {0};
    buffer_string(&body, "{\"items\":[");
    for (size_t i = 0; i < page.count; ++i) {
        if (i)
            buffer_string(&body, ",");
        soundcloud_json_track(&body, &page.items[i]);
    }
    buffer_string(&body, "],\"nextOffset\":");
    if (page.has_next_offset)
        buffer_printf(&body, "%llu", (unsigned long long)page.next_offset);
    else
        buffer_string(&body, "null");
    buffer_append(&body, "}", 1);
    sc_page_free(&page);
    if (body.failed || !body.data) {
        free(body.data);
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", keep_alive);
        return keep_alive;
    }
    bool ok = soundcloud_send_json_extra(fd, 200, "OK", body.data, NULL, 0, keep_alive);
    free(body.data);
    return ok;
}

static bool soundcloud_handle_resolve(struct http_server *server, int fd, const char *root,
                                      const char *query, bool keep_alive)
{
    (void)server;
    static const char *const allowed[] = {"url"};
    soundcloud_query params;
    if (!soundcloud_query_parse(query, allowed, 1, &params))
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    const char *url = soundcloud_param(&params, "url");
    if (!url)
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    sc_track track;
    memset(&track, 0, sizeof(track));
    sc_api_status status;
    sc_api_result result = sc_resolve_track(sc_http_default_transport(), root, url, &track,
                                            &status);
    if (result != SC_API_OK)
        return soundcloud_send_api_error(fd, result, &status, "GET", keep_alive);
    text_buffer body = {0};
    soundcloud_json_track(&body, &track);
    sc_track_free(&track);
    if (body.failed || !body.data) {
        free(body.data);
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", keep_alive);
        return keep_alive;
    }
    bool ok = soundcloud_send_json_extra(fd, 200, "OK", body.data, NULL, 0, keep_alive);
    free(body.data);
    return ok;
}

static bool soundcloud_handle_prepare(struct http_server *server, int fd, const char *root,
                                      const char *query, bool keep_alive)
{
    static const char *const allowed[] = {"id"};
    soundcloud_query params;
    if (!soundcloud_query_parse(query, allowed, 1, &params))
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    const char *id = soundcloud_param(&params, "id");
    if (!id)
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    sc_prepared_session prepared;
    memset(&prepared, 0, sizeof(prepared));
    sc_api_status status;
    sc_api_result result = sc_session_prepare(server->soundcloud_sessions,
                                              sc_http_default_transport(), root, id,
                                              &prepared, &status);
    if (result != SC_API_OK)
        return soundcloud_send_api_error(fd, result, &status, "GET", keep_alive);
    text_buffer body = {0};
    buffer_string(&body, "{\"session\":");
    soundcloud_json_string(&body, prepared.session);
    buffer_string(&body, ",\"quality\":");
    soundcloud_json_string(&body, prepared.quality);
    buffer_printf(&body, ",\"partCount\":%zu,\"durationMs\":%lld,\"hasInit\":%s}",
                  prepared.part_count, (long long)prepared.duration_ms,
                  prepared.has_init ? "true" : "false");
    if (body.failed || !body.data) {
        free(body.data);
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", keep_alive);
        return keep_alive;
    }
    bool ok = soundcloud_send_json_extra(fd, 200, "OK", body.data, NULL, 0, keep_alive);
    free(body.data);
    return ok;
}

static bool soundcloud_handle_cover(struct http_server *server, int fd, const char *root,
                                    const char *query, bool keep_alive)
{
    (void)server;
    static const char *const allowed[] = {"id"};
    soundcloud_query params;
    if (!soundcloud_query_parse(query, allowed, 1, &params))
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    const char *id = soundcloud_param(&params, "id");
    if (!id)
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    sc_cover_image cover;
    memset(&cover, 0, sizeof(cover));
    sc_api_status status;
    sc_api_result result = sc_cover(sc_http_default_transport(), root, id, &cover, &status);
    if (result != SC_API_OK)
        return soundcloud_send_api_error(fd, result, &status, "GET", keep_alive);
    send_status_conn(fd, 200, "OK", cover.mime_type, (long long)cover.len,
                     "Cache-Control: no-store\r\n", keep_alive);
    bool ok = cover.len == 0 || send_all(fd, cover.data, cover.len) >= 0;
    sc_cover_free(&cover);
    return ok && keep_alive;
}

typedef struct {
    int fd;
    bool headers_sent;
    bool failed;
    uint64_t bytes;
} soundcloud_part_sink;

static bool soundcloud_send_part_head(int fd)
{
    char head[384];
    int written = snprintf(head, sizeof(head),
                           "HTTP/1.1 200 OK\r\n"
                           "Server: FiiO-Disc-Host/%s\r\n"
                           "Content-Type: application/octet-stream\r\n"
                           "Transfer-Encoding: chunked\r\n"
                           "Cache-Control: no-store\r\n"
                           "Connection: close\r\n"
                           "\r\n",
                           APP_VERSION);
    if (written <= 0 || (size_t)written >= sizeof(head))
        return false;
    return send_all(fd, head, (size_t)written) >= 0;
}

static int soundcloud_part_sink_write(void *userdata, const unsigned char *data, size_t len)
{
    soundcloud_part_sink *sink = userdata;
    if (len == 0)
        return 0;
    if (sink->failed)
        return 1;
    if (!sink->headers_sent) {
        if (!soundcloud_send_part_head(sink->fd)) {
            sink->failed = true;
            return 1;
        }
        sink->headers_sent = true;
    }
    char prefix[32];
    int n = snprintf(prefix, sizeof(prefix), "%zx\r\n", len);
    if (n <= 0 || (size_t)n >= sizeof(prefix) ||
        send_all(sink->fd, prefix, (size_t)n) < 0 ||
        send_all(sink->fd, data, len) < 0 ||
        send_all(sink->fd, "\r\n", 2) < 0) {
        sink->failed = true;
        return 1;
    }
    sink->bytes += len;
    transfer_stats_count_download((uint64_t)len);
    power_network_activity();
    return 0;
}

static bool soundcloud_handle_part(struct http_server *server, int fd, const char *root,
                                   const char *query, bool keep_alive)
{
    static const char *const allowed[] = {"session", "index"};
    soundcloud_query params;
    if (!soundcloud_query_parse(query, allowed, 2, &params))
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);
    const char *session = soundcloud_param(&params, "session");
    const char *index = soundcloud_param(&params, "index");
    if (!session || !index || !session[0] || strlen(session) > SOUNDCLOUD_SESSION_PARAM_MAX)
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "GET", keep_alive);

    pthread_mutex_lock(&server->lock);
    bool has_slot = server->soundcloud_parts_active < SOUNDCLOUD_MAX_PART_TRANSFERS;
    if (has_slot)
        ++server->soundcloud_parts_active;
    pthread_mutex_unlock(&server->lock);
    if (!has_slot)
        return soundcloud_send_error(fd, 503, "upstream_unavailable", 1, true, "GET", keep_alive);

    soundcloud_part_sink sink;
    memset(&sink, 0, sizeof(sink));
    sink.fd = fd;
    sc_http_sink http_sink = {
        .userdata = &sink,
        .write = soundcloud_part_sink_write,
    };
    sc_session_status status;
    sc_session_result result = sc_session_send_part(server->soundcloud_sessions,
                                                    sc_http_default_transport(), root,
                                                    session, index, &http_sink, &status);
    bool completed = false;
    if (result == SC_SESSION_OK) {
        if (!sink.headers_sent)
            completed = soundcloud_send_part_head(fd);
        if (completed || sink.headers_sent)
            completed = send_all(fd, "0\r\n\r\n", 5) >= 0 && !sink.failed;
        if (completed)
            note_response(server, sink.bytes, false, false, false, false);
    }
    pthread_mutex_lock(&server->lock);
    if (server->soundcloud_parts_active > 0)
        --server->soundcloud_parts_active;
    pthread_mutex_unlock(&server->lock);

    if (result == SC_SESSION_OK)
        return false;
    if (sink.headers_sent || sink.failed || result == SC_SESSION_ERR_ABORTED)
        return false;
    return soundcloud_send_session_error(fd, result, &status, "GET", keep_alive);
}

static bool soundcloud_handle_session(struct http_server *server, int fd, const char *query,
                                      bool keep_alive)
{
    static const char *const allowed[] = {"session"};
    soundcloud_query params;
    if (!soundcloud_query_parse(query, allowed, 1, &params))
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "DELETE", keep_alive);
    const char *session = soundcloud_param(&params, "session");
    if (!session || !session[0] || strlen(session) > SOUNDCLOUD_SESSION_PARAM_MAX)
        return soundcloud_send_error(fd, 400, "bad_request", 0, false, "DELETE", keep_alive);
    sc_session_close(server->soundcloud_sessions, session);
    send_status_conn(fd, 204, "No Content", NULL, 0, "Cache-Control: no-store\r\n", keep_alive);
    return keep_alive;
}

static bool handle_soundcloud(struct http_server *server, int fd, const char *root,
                              const char *vpath, const char *method, const char *query,
                              bool keep_alive)
{
    if (strcmp(vpath, "/api/soundcloud/search") == 0) {
        if (strcmp(method, "GET") != 0)
            return soundcloud_send_error(fd, 405, "method_not_allowed", 0, false, "GET", keep_alive);
        return soundcloud_handle_search(server, fd, root, query, keep_alive);
    }
    if (strcmp(vpath, "/api/soundcloud/resolve") == 0) {
        if (strcmp(method, "GET") != 0)
            return soundcloud_send_error(fd, 405, "method_not_allowed", 0, false, "GET", keep_alive);
        return soundcloud_handle_resolve(server, fd, root, query, keep_alive);
    }
    if (strcmp(vpath, "/api/soundcloud/prepare") == 0) {
        if (strcmp(method, "GET") != 0)
            return soundcloud_send_error(fd, 405, "method_not_allowed", 0, false, "GET", keep_alive);
        return soundcloud_handle_prepare(server, fd, root, query, keep_alive);
    }
    if (strcmp(vpath, "/api/soundcloud/part") == 0) {
        if (strcmp(method, "GET") != 0)
            return soundcloud_send_error(fd, 405, "method_not_allowed", 0, false, "GET", keep_alive);
        return soundcloud_handle_part(server, fd, root, query, keep_alive);
    }
    if (strcmp(vpath, "/api/soundcloud/cover") == 0) {
        if (strcmp(method, "GET") != 0)
            return soundcloud_send_error(fd, 405, "method_not_allowed", 0, false, "GET", keep_alive);
        return soundcloud_handle_cover(server, fd, root, query, keep_alive);
    }
    if (strcmp(vpath, "/api/soundcloud/session") == 0) {
        if (strcmp(method, "DELETE") != 0)
            return soundcloud_send_error(fd, 405, "method_not_allowed", 0, false, "DELETE", keep_alive);
        return soundcloud_handle_session(server, fd, query, keep_alive);
    }
    return soundcloud_send_error(fd, 404, "not_found", 0, false, NULL, keep_alive);
}

#include "torrent_bridge.h"

static bool handle_podcast_download(int fd, const char *root, long long body_length,
                                    const char *buffered, size_t buffered_length,
                                    size_t *consumed_body, bool keep_alive)
{
    if (consumed_body)
        *consumed_body = 0;
    if (body_length <= 0 || body_length > 8192) {
        send_simple_conn(fd, 400, "Bad Request", "Invalid body length.", false);
        return false;
    }
    char body[8193];
    size_t got_total = 0;
    size_t take = buffered_length < (size_t)body_length ? buffered_length : (size_t)body_length;
    if (take > 0) {
        memcpy(body, buffered, take);
        got_total = take;
    }
    if (consumed_body)
        *consumed_body = take;
    while (got_total < (size_t)body_length) {
        ssize_t n = host_recv(fd, body + got_total, (size_t)body_length - got_total, 0);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (n == 0)
            break;
        got_total += (size_t)n;
    }
    body[got_total] = '\0';

    char url[1024] = "";
    char dest[PATH_MAX] = "";
    char title[256] = "";
    char cover_url[1024] = "";
    extract_json_str(body, "url", url, sizeof(url));
    extract_json_str(body, "dest", dest, sizeof(dest));
    extract_json_str(body, "title", title, sizeof(title));
    extract_json_str(body, "coverUrl", cover_url, sizeof(cover_url));

    char resp[512];
    int code = podcast_dl_enqueue(root, url, dest, title, cover_url, resp, sizeof(resp));
    const char *reason = code == 200 ? "OK" :
                         code == 202 ? "Accepted" :
                         code == 403 ? "Forbidden" :
                         code == 429 ? "Too Many Requests" :
                         code == 501 ? "Not Implemented" : "Bad Request";
    return send_json_buf(fd, code, reason, resp, false, keep_alive);
}

static bool handle_metrics(struct http_server *server, int fd, const char *root,
                           bool head_only, bool keep_alive)
{
    manifest_status_t st;
    manifest_cache_status(root, &st);
    uint64_t reqs, reused, bytes, gz, nm, mreq, sreq;
    int workers;
    pthread_mutex_lock(&server->lock);
    reqs = server->requests_total;
    reused = server->keepalive_reused;
    bytes = server->bytes_sent;
    gz = server->gzip_served;
    nm = server->not_modified;
    mreq = server->manifest_requests;
    sreq = server->status_requests;
    workers = server->workers;
    pthread_mutex_unlock(&server->lock);

    char body[768];
    int len = snprintf(body, sizeof(body),
                       "{\"requests\":%llu,\"keepAliveReused\":%llu,\"bytesSent\":%llu,"
                       "\"gzipServed\":%llu,\"notModified\":%llu,"
                       "\"manifestRequests\":%llu,\"statusRequests\":%llu,"
                       "\"manifestHits\":%llu,\"manifestMisses\":%llu,"
                       "\"manifestBuildMs\":%llu,\"activeWorkers\":%d,"
                       "\"powerState\":\"%s\",\"powerMode\":%d,"
                       "\"loopIterations\":%llu,\"wakeups\":%llu}",
                       (unsigned long long)reqs, (unsigned long long)reused,
                       (unsigned long long)bytes, (unsigned long long)gz,
                       (unsigned long long)nm, (unsigned long long)mreq,
                       (unsigned long long)sreq,
                       (unsigned long long)st.cache_hits,
                       (unsigned long long)st.cache_misses,
                       (unsigned long long)st.last_build_ms,
                       workers,
                       power_manager_state_name(power_manager_state()),
                       (int)power_manager_mode(),
                       (unsigned long long)power_manager_loop_iterations(),
                       (unsigned long long)power_manager_wakeups());
    if (len < 0)
        len = 0;
    send_status_conn(fd, 200, "OK", "application/json", (long long)len,
                     "Cache-Control: no-store\r\n", keep_alive);
    if (!head_only && len > 0) {
        if (send_all(fd, body, (size_t)len) < 0)
            return false;
    }
    return keep_alive;
}

static bool handle_library_index_put(int fd, const char *root, long long body_length,
                                     const char *buffered, size_t buffered_length,
                                     size_t *consumed_from_buffered, bool keep_alive)
{
    if (consumed_from_buffered)
        *consumed_from_buffered = 0;
    if (body_length < 0 || body_length > LIBRARY_INDEX_MAX_BYTES) {
        send_simple_conn(fd, body_length < 0 ? 411 : 413,
                         body_length < 0 ? "Length Required" : "Payload Too Large",
                         "Library index exceeds limit or missing Content-Length.", false);
        return false;
    }
    char dir_path[PATH_MAX];
    char idx_path[PATH_MAX];
    if (snprintf(dir_path, sizeof(dir_path), "%s/%s", root, LIBRARY_INDEX_DIR) >= (int)sizeof(dir_path) ||
        snprintf(idx_path, sizeof(idx_path), "%s/%s", root, LIBRARY_INDEX_FILE) >= (int)sizeof(idx_path)) {
        send_simple_conn(fd, 500, "Internal Server Error", "Path too long.", false);
        return false;
    }
    mkdir(dir_path, 0755);
    return handle_put(fd, idx_path, body_length, buffered, buffered_length,
                      consumed_from_buffered, keep_alive, NULL);
}

typedef struct {
    const char *route;
    const char *vpath;
    const char *file;
    const char *name;
    const char *cap;
} shared_index_endpoint_t;

/* Fixed route/file pairs sharing the guarded index transfer semantics. The
 * client never supplies a path; each route maps to one hidden card file. */
static const shared_index_endpoint_t shared_index_endpoints[] = {
    {"/api/clap/index", CLAP_INDEX_VPATH, CLAP_INDEX_FILE, "CLAP index", "CLAP index"},
    {"/api/wave/index", WAVE_INDEX_VPATH, WAVE_INDEX_FILE, "wave index", "Wave index"},
};

static int clap_index_error_status(int error)
{
    if (error == EACCES || error == EPERM || error == EROFS || error == ELOOP)
        return 403;
    if (error == ENOENT || error == ENOTDIR)
        return 409;
    return 500;
}

static void clap_index_send_error(int fd, int status, bool keep_alive,
                                  const shared_index_endpoint_t *endpoint)
{
    const char *reason = status == 403 ? "Forbidden" :
                         status == 409 ? "Conflict" : "Internal Server Error";
    char message[128];
    if (status == 403)
        snprintf(message, sizeof(message), "Cannot access the %s.", endpoint->name);
    else if (status == 409)
        snprintf(message, sizeof(message), "The %s path is invalid.", endpoint->name);
    else
        snprintf(message, sizeof(message), "Cannot inspect the %s.", endpoint->name);
    send_simple_conn(fd, status, reason, message, keep_alive);
}

/* Resolves the fixed hidden index path without following symlinks in
 * its directory or leaf. Returns 200 when a regular file exists, 204 when
 * the file is absent (ENOENT only), or an error status. */
static int clap_index_inspect(const char *dir_path, const char *full_path)
{
    struct stat info;
    if (lstat(dir_path, &info) != 0)
        return errno == ENOENT ? 204 : clap_index_error_status(errno);
    if (S_ISLNK(info.st_mode))
        return 403;
    if (!S_ISDIR(info.st_mode))
        return 409;
    if (lstat(full_path, &info) != 0)
        return errno == ENOENT ? 204 : clap_index_error_status(errno);
    if (S_ISLNK(info.st_mode))
        return 403;
    if (S_ISDIR(info.st_mode))
        return 409;
    if (!S_ISREG(info.st_mode))
        return 403;
    return 200;
}

static int clap_index_content_length(const char *headers, long long *length_out)
{
    char raw[32];
    int found = file_header_exact(headers, "Content-Length", raw, sizeof(raw));
    if (found == 0)
        return 411;
    if (found < 0 || !raw[0])
        return 400;
    uint64_t value = 0;
    for (const char *p = raw; *p; ++p) {
        if (!isdigit((unsigned char)*p))
            return 400;
        if (value <= CLAP_INDEX_MAX_BYTES)
            value = value * 10 + (unsigned)(*p - '0');
    }
    if (value == 0)
        return 400;
    if (value > CLAP_INDEX_MAX_BYTES)
        return 413;
    *length_out = (long long)value;
    return 0;
}

/* Accepts one concrete strong entity-tag; reject weak, wildcard and lists. */
static bool clap_index_strong_etag(const char *value)
{
    if (!value || value[0] != '"')
        return false;
    size_t length = strlen(value);
    if (length < 3 || value[length - 1] != '"')
        return false;
    for (size_t i = 1; i + 1 < length; ++i) {
        unsigned char c = (unsigned char)value[i];
        if (c == '"' || c == ',' || c < 0x21 || c == 0x7f)
            return false;
    }
    return true;
}

static bool handle_clap_index_put(int fd, const char *root, const char *request_headers,
                                  const char *buffered, size_t buffered_length,
                                  size_t *consumed_from_buffered, bool keep_alive,
                                  const shared_index_endpoint_t *endpoint)
{
    if (consumed_from_buffered)
        *consumed_from_buffered = 0;
    long long body_length = -1;
    int length_status = clap_index_content_length(request_headers, &body_length);
    if (length_status != 0) {
        const char *reason = length_status == 411 ? "Length Required" :
                             length_status == 413 ? "Payload Too Large" : "Bad Request";
        char oversized[128];
        snprintf(oversized, sizeof(oversized), "%s exceeds 16 MiB.", endpoint->cap);
        const char *message = length_status == 411 ? "Send a Content-Length header." :
                              length_status == 413 ? oversized :
                              "Send a non-empty valid Content-Length.";
        send_simple_conn(fd, length_status, reason, message, false);
        return false;
    }

    char if_match[128] = {0};
    char if_none_match[128] = {0};
    int match_found = file_header_exact(request_headers, "If-Match", if_match, sizeof(if_match));
    int none_found = file_header_exact(request_headers, "If-None-Match", if_none_match,
                                       sizeof(if_none_match));
    if (match_found < 0 || none_found < 0) {
        send_simple_conn(fd, 400, "Bad Request", "Condition header is too long.", false);
        return false;
    }
    match_found = match_found == 1;
    none_found = none_found == 1;
    if (!match_found && !none_found) {
        send_simple_conn(fd, 428, "Precondition Required",
                         "Send If-None-Match: * or If-Match with an ETag.", false);
        return false;
    }
    if (match_found && none_found) {
        send_simple_conn(fd, 400, "Bad Request", "Send exactly one condition.", false);
        return false;
    }
    if (none_found && !etag_header_is_star(if_none_match)) {
        send_simple_conn(fd, 400, "Bad Request", "Use If-None-Match: * to create.", false);
        return false;
    }
    if (match_found && !clap_index_strong_etag(if_match)) {
        send_simple_conn(fd, 400, "Bad Request", "If-Match needs one strong ETag.", false);
        return false;
    }

    char dir_path[PATH_MAX];
    char full_path[PATH_MAX];
    if (snprintf(dir_path, sizeof(dir_path), "%s/%s", root, LIBRARY_INDEX_DIR)
            >= (int)sizeof(dir_path) ||
        snprintf(full_path, sizeof(full_path), "%s/%s", root, endpoint->file)
            >= (int)sizeof(full_path)) {
        send_simple_conn(fd, 500, "Internal Server Error", "Path too long.", false);
        return false;
    }

    struct stat dir_info;
    if (lstat(dir_path, &dir_info) == 0) {
        if (S_ISLNK(dir_info.st_mode)) {
            clap_index_send_error(fd, 403, false, endpoint);
            return false;
        }
        if (!S_ISDIR(dir_info.st_mode)) {
            clap_index_send_error(fd, 409, false, endpoint);
            return false;
        }
    } else if (errno == ENOENT) {
        if (none_found) {
            if (mkdir(dir_path, 0755) != 0 && errno != EEXIST) {
                clap_index_send_error(fd, clap_index_error_status(errno), false, endpoint);
                return false;
            }
            struct stat created;
            if (lstat(dir_path, &created) != 0) {
                clap_index_send_error(fd, clap_index_error_status(errno), false, endpoint);
                return false;
            }
            if (S_ISLNK(created.st_mode) || !S_ISDIR(created.st_mode)) {
                clap_index_send_error(fd, S_ISLNK(created.st_mode) ? 403 : 409, false, endpoint);
                return false;
            }
        }
    } else {
        clap_index_send_error(fd, clap_index_error_status(errno), false, endpoint);
        return false;
    }

    struct stat target_info;
    if (lstat(full_path, &target_info) == 0) {
        if (S_ISLNK(target_info.st_mode)) {
            clap_index_send_error(fd, 403, false, endpoint);
            return false;
        }
        if (S_ISDIR(target_info.st_mode)) {
            clap_index_send_error(fd, 409, false, endpoint);
            return false;
        }
        if (!S_ISREG(target_info.st_mode)) {
            clap_index_send_error(fd, 403, false, endpoint);
            return false;
        }
    } else if (errno != ENOENT) {
        clap_index_send_error(fd, clap_index_error_status(errno), false, endpoint);
        return false;
    }

    put_guard_t guard = {
        .if_match = match_found ? if_match : NULL,
        .if_none_match = none_found ? if_none_match : NULL,
        .vpath = endpoint->vpath,
        .skip_manifest = true,
    };
    return handle_put(fd, full_path, body_length, buffered, buffered_length,
                      consumed_from_buffered, keep_alive, &guard);
}

/* Caller must hold publish_lock: publication and its condition check must be
 * one step on kernels without RENAME_NOREPLACE. */
static int move_without_replace(const char *from, const char *to)
{
#ifdef SYS_renameat2
    if (syscall(SYS_renameat2, AT_FDCWD, from, AT_FDCWD, to, 1 /* RENAME_NOREPLACE */) == 0)
        return 0;
    if (errno != ENOSYS && errno != EINVAL && errno != EOPNOTSUPP)
        return errno;
#endif
    struct stat st;
    int error = lstat(to, &st) == 0 ? EEXIST : errno;
    if (error == ENOENT)
        error = rename(from, to) == 0 ? 0 : errno;
    return error;
}

#include "http_files_ops.inc"

/* Handles one request parsed from headers/request_headers.
 * Returns true if the connection should stay open for another request. */
/* One short-lived SDP exchange per invitation. No socket I/O under lock. */
static void board_signal(int fd, const char *method, const char *query, const char *headers,
                         long long length, const char *body, size_t buffered)
{
    static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
    static struct invitation {
        char key[33];
        char peer[33];
        time_t until;
        bool answered;
        char sdp[8193];
    } slots[8];
    bool post = !strcmp(method, "POST");
    bool answer = query && !strncmp(query, "answer=", 7);
    bool lobby = query && !strncmp(query, "lobby=", 6);
    char marker[16] = {0};
    header_value(headers, "X-Disc-Board", marker, sizeof(marker));
    if (strcmp(marker, "1") || (!post && strcmp(method, "GET")) || (post && lobby) ||
        !query || (!answer && !lobby && strncmp(query, "offer=", 6))) {
        send_simple_conn(fd, 400, "Bad Request", "Invalid request.", false);
        return;
    }
    const char *key = query + (answer ? 7 : 6);
    char peer[33] = {0};
    if (post && !answer) {
        header_value(headers, "X-Disc-Board-Peer", peer, sizeof(peer));
        if (strlen(peer) != 32 || strspn(peer, "0123456789abcdef") != 32)
            peer[0] = '\0';
    }
    char *data = malloc(sizeof(slots[0].sdp));
    if (!data || strlen(key) != 32 || strspn(key, "0123456789abcdef") != 32 ||
        (post && (length < 4 || length > 8192 ||
                  !read_request_body_buf(fd, length, body, buffered, NULL, data, 8193) ||
                  strncmp(data, "v=0", 3) || strlen(data) != (size_t)length))) {
        free(data);
        send_simple_conn(fd, 400, "Bad Request", "Invalid invitation.", false);
        return;
    }
    int status = 404;
    char found_peer[33] = {0};
    pthread_mutex_lock(&lock);
    time_t now = time(NULL);
    struct invitation *slot = NULL, *available = NULL;
    for (size_t i = 0; i < sizeof(slots)/sizeof(slots[0]); ++i) {
        if (slots[i].until <= now) {
            available = &slots[i];
        } else if (lobby) {
            if (!slots[i].answered && slots[i].peer[0] && strcmp(slots[i].peer, key) && !slot)
                slot = &slots[i];
        } else if (!strcmp(slots[i].key, key)) {
            slot = &slots[i];
        } else if (post && !answer && peer[0] && !slots[i].answered && !strcmp(slots[i].peer, peer)) {
            memset(&slots[i], 0, sizeof(slots[i]));
            available = &slots[i];
        }
    }
    if (lobby) {
        if (slot) {
            strcpy(data, slot->key);
            strcpy(found_peer, slot->peer);
            status = 200;
        } else {
            status = 204;
        }
    } else if (post && !answer && !slot && available) {
        slot = available;
        strcpy(slot->key, key);
        strcpy(slot->peer, peer);
        slot->until = now + 90;
        slot->answered = false;
        strcpy(slot->sdp, data);
        status = 204;
    } else if (post && answer && slot && !slot->answered) {
        strcpy(slot->sdp, data);
        slot->answered = true;
        status = 204;
    } else if (!post && slot && answer == slot->answered) {
        strcpy(data, slot->sdp);
        if (answer)
            memset(slot, 0, sizeof(*slot));
        status = 200;
    } else if (!post && answer && slot) {
        status = 204;
    }
    pthread_mutex_unlock(&lock);
    size_t size = status == 200 ? strlen(data) : 0;
    char extra[96];
    if (status == 200 && found_peer[0])
        snprintf(extra, sizeof(extra), "Cache-Control: no-store\r\nX-Disc-Board-Peer: %s\r\n", found_peer);
    else
        strcpy(extra, "Cache-Control: no-store\r\n");
    send_status_conn(fd, status, status == 404 ? "Not Found" : status == 204 ? "No Content" : "OK",
                     "text/plain", size, extra, false);
    if (size)
        send_all(fd, data, size);
    free(data);
}


void http_server_models_swap_lock(void)
{
    pthread_rwlock_wrlock(&models_swap_lock);
}

void http_server_models_swap_unlock(void)
{
    pthread_rwlock_unlock(&models_swap_lock);
}

static bool handle_request(struct http_server *server, int fd, const char *root,
                           char *headers, char *request_headers,
                           const char *buffered_body, size_t buffered_body_length,
                           size_t *consumed_body, int req_count, bool *transfer_started)
{
    if (consumed_body)
        *consumed_body = 0;

    char method[16] = {0};
    char target[1024] = {0};
    char version[16] = {0};
    if (sscanf(headers, "%15s %1023s %15s", method, target, version) != 3) {
        send_simple_conn(fd, 400, "Bad Request", "Malformed request line.", false);
        return false;
    }
    {
        const char *line_end = strstr(headers, "\r\n");
        const char *first_space = memchr(headers, ' ', line_end ? (size_t)(line_end - headers) : strlen(headers));
        if (first_space) {
            const char *second_space = memchr(first_space + 1, ' ',
                                             line_end ? (size_t)(line_end - first_space - 1)
                                                      : strlen(first_space + 1));
            if (second_space && (size_t)(second_space - first_space - 1) >= sizeof(target)) {
                send_simple_conn(fd, 414, "URI Too Long", "Request path is too long.", false);
                return false;
            }
        }
    }

    char content_length[32] = {0};
    char range[128] = {0};
    char conn_header[64] = {0};
    char accept_encoding[128] = {0};
    char if_none_match[192] = {0};
    header_value(request_headers, "Content-Length", content_length, sizeof(content_length));
    header_value(request_headers, "Range", range, sizeof(range));
    header_value(request_headers, "Connection", conn_header, sizeof(conn_header));
    header_value(request_headers, "Accept-Encoding", accept_encoding, sizeof(accept_encoding));
    header_value(request_headers, "If-None-Match", if_none_match, sizeof(if_none_match));

    bool keep_alive = !server->stopping && should_keep_alive(version, conn_header, req_count);
    /* A rejected PUT whose body has not been read must not leave the body in a
     * keep-alive stream for the next request. Route handlers that reject
     * before consuming a PUT body close the connection for this response. */
    bool reject_keep_alive = strcmp(method, "PUT") == 0 ? false : keep_alive;
    bool accept_gz = header_contains_token(accept_encoding, "gzip");

    bool method_known =
        strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0 ||
        strcmp(method, "PUT") == 0 || strcmp(method, "POST") == 0 ||
        strcmp(method, "DELETE") == 0 || strcmp(method, "MOVE") == 0 ||
        strcmp(method, "COPY") == 0 ||
        strcmp(method, "MKCOL") == 0 || strcmp(method, "OPTIONS") == 0;
    if (!method_known) {
        send_status_conn(fd, 405, "Method Not Allowed", "text/plain", 0,
                         "Allow: GET, HEAD, PUT, DELETE, MOVE, COPY, MKCOL, OPTIONS\r\n", keep_alive);
        return keep_alive;
    }
    if (strcmp(method, "OPTIONS") == 0) {
        send_status_conn(fd, 200, "OK", "text/plain", 0,
                         "Allow: GET, HEAD, PUT, DELETE, MOVE, COPY, MKCOL, OPTIONS\r\n", keep_alive);
        return keep_alive;
    }

    if (target[0] != '/') {
        send_simple_conn(fd, 400, "Bad Request", "Use an absolute URL path.", false);
        return false;
    }
    const char *query = NULL;
    char *mark = strpbrk(target, "?#");
    if (mark) {
        bool is_query = *mark == '?';
        *mark = '\0';
        if (is_query)
            query = mark + 1;
    }
    char vpath[PATH_MAX];
    if (!url_decode(target, vpath, sizeof(vpath))) {
        send_simple_conn(fd, 400, "Bad Request", "Path too long.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/websocket") == 0) {
        /* Keep the socket tracked for shutdown while freeing its HTTP slot. */
        pthread_mutex_lock(&server->lock);
        bool has_slot = server->websockets < HTTP_MAX_WEBSOCKETS;
        if (has_slot) {
            for (int i = 0; i < server->workers; ++i) {
                if (server->clients[i].fd == fd) {
                    server->clients[i].websocket = true;
                    ++server->websockets;
                    break;
                }
            }
        }
        pthread_mutex_unlock(&server->lock);
        if (has_slot)
            ws_handle_upgrade(fd, request_headers);
        else
            send_simple(fd, 503, "Service Unavailable", "Too many WebSocket connections.");
        return false;
    }

#ifdef DISC_USB
    if (strcmp(vpath, "/api/usb/certificate.cer") == 0 && !strcmp(method, "GET")) {
        unsigned char cert[2048];
        char host[64] = {0};
        header_value(request_headers, "Host", host, sizeof(host));
        host[strcspn(host, ":")] = '\0';
        int n = secure_usb_cert(fd, host, cert, sizeof(cert));
        if (!n) {
            send_simple_conn(fd, 404, "Not Found", "Certificate unavailable", false);
            return false;
        }
        send_status_conn(fd, 200, "OK", "application/pkix-cert", n,
                         "Content-Disposition: attachment; filename=\"Disc-Host.cer\"\r\n"
                         "Cache-Control: no-store\r\n", false);
        send_all(fd, cert, n);
        return false;
    }
    if (!tls_active() && link_settings_enabled(LINK_USB) &&
        (!query || strcmp(query, "setup=cert") != 0) &&
        (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) &&
        (strcmp(vpath, "/") == 0 || strcmp(vpath, "/index.html") == 0)) {
        char st[160];
        if (secure_usb_status(st, sizeof(st), false)) {
            /* Only retain a numeric Host matching this connection. Never
             * copy an arbitrary Host header into Location. */
            char host[64] = {0}, local[INET_ADDRSTRLEN], extra[1152];
            struct sockaddr_in addr;
            socklen_t len = sizeof(addr);
            const char *name = "fiio-host.local";
            header_value(request_headers, "Host", host, sizeof(host));
            host[strcspn(host, ":")] = '\0';
            if (!getsockname(fd, (struct sockaddr *)&addr, &len) && addr.sin_family == AF_INET &&
                inet_ntop(AF_INET, &addr.sin_addr, local, sizeof(local)) && !strcmp(host, local))
                name = local;
            snprintf(extra, sizeof(extra), "Location: https://%s/%s%s\r\nCache-Control: no-store\r\n",
                     name, query ? "?" : "", query ? query : "");
            send_status_conn(fd, 302, "Found", NULL, 0, extra, keep_alive);
            return keep_alive;
        }
    }
#endif
    /* With an access password set, every request needs HTTP Basic auth. */
    if (access_required()) {
        char authorization[256] = {0};
        header_value(request_headers, "Authorization", authorization, sizeof(authorization));
        bool authorized = basic_auth_ok(authorization);
#ifdef DISC_USB
        char usb_token[96] = {0};
        if (!authorized && header_value(request_headers, "X-Disc-USB", usb_token, sizeof(usb_token)))
            authorized = secure_usb_authorized(fd, usb_token);
#endif
        if (!authorized) {
            send_status_conn(fd, 401, "Unauthorized", "text/plain", 0,
                             "WWW-Authenticate: Basic realm=\"FiiO Host\"\r\n", reject_keep_alive);
            return reject_keep_alive;
        }
    }

#ifdef DISC_USB
    if (!strcmp(vpath, "/api/usb") && !strcmp(method, "GET")) {
        char status[160];
        secure_usb_status(status, sizeof(status), tls_active());
        return send_json_buf(fd, 200, "OK", status, false, keep_alive);
    }
#endif
    if (!strcmp(vpath, "/api/debug/power")) {
        if (strcmp(method, "GET") && strcmp(method, "HEAD")) {
            send_simple_conn(fd, 405, "Method Not Allowed", "Use GET or HEAD.", false);
            return false;
        }
        char snapshot[12288];
        if (!power_debug_json(snapshot, sizeof(snapshot))) {
            send_simple_conn(fd, 500, "Internal Server Error", "Snapshot unavailable.", false);
            return false;
        }
        return send_json_buf(fd, 200, "OK", snapshot, !strcmp(method, "HEAD"), keep_alive);
    }
    if (!strcmp(vpath, "/api/playback/ping")) {
        if (strcmp(method, "POST")) {
            send_simple_conn(fd, 405, "Method Not Allowed", "Use POST.", reject_keep_alive);
            return reject_keep_alive;
        }
        if (content_length[0] && strtoll(content_length, NULL, 10) != 0) {
            send_simple_conn(fd, 400, "Bad Request", "Ping takes no body.", false);
            return false;
        }
    }
    bool is_get_or_head = strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0;
    bool is_books_api = !strcmp(vpath, "/api/books") || !strncmp(vpath, "/api/books/", 11);
    bool is_opds_route = !strcmp(vpath, "/opds") || !strncmp(vpath, "/opds/", 6);
    /* Read-only queue, library, USB and status polls run unattended.
     * The torrent worker reports mutations and peer payload separately. */
    bool soundcloud = soundcloud_path(vpath);
    bool user_request = soundcloud ||
        (strcmp(vpath, "/api/torrents") &&
         (strncmp(vpath, "/api/", 5) || !is_get_or_head || is_books_api || is_opds_route ||
          !strcmp(vpath, "/api/podcasts/proxy") ||
          (!strcmp(vpath, "/api/manifest") && query && !strcmp(query, "refresh=1"))));
    /* Idle WebSockets and dashboard polls must not pin wlan0 awake. */
    if (user_request || !is_get_or_head) {
        power_manager_transfer_begin();
        *transfer_started = true;
    }
    if (user_request) power_network_activity();

    if (soundcloud)
        return handle_soundcloud(server, fd, root, vpath, method, query, keep_alive);

    if (!strcmp(vpath, "/api/playback/ping")) {
        send_status_conn(fd, 204, "No Content", NULL, 0, NULL, keep_alive);
        return keep_alive;
    }

    if (is_books_api || is_opds_route) {
        books_response_t br;
        memset(&br, 0, sizeof(br));
        bool books_head = strcmp(method, "HEAD") == 0;
        if (is_books_api) {
            long long body_len = content_length[0] ? strtoll(content_length, NULL, 10) : 0;
            const char *body_ptr = NULL;
            size_t body_size = 0;
            char *body_buf = NULL;
            if (body_len < 0 || body_len > 65536) {
                send_simple(fd, 413, "Payload Too Large", "Book edit body exceeds 64 KiB.");
                return false;
            }
            if (body_len > 0) {
                body_buf = malloc((size_t)body_len + 1);
                if (!body_buf) {
                    send_simple(fd, 500, "Internal Server Error", "Out of memory.");
                    return false;
                }
                if (!read_request_body_buf(fd, body_len, buffered_body, buffered_body_length,
                                           consumed_body, body_buf, (size_t)body_len + 1)) {
                    free(body_buf);
                    send_simple(fd, 400, "Bad Request", "Incomplete request body.");
                    return false;
                }
                body_ptr = body_buf;
                body_size = (size_t)body_len;
            }
            books_handle_api(root, method, vpath, query, body_ptr, body_size, books_head, &br);
            free(body_buf);
        } else {
            books_handle_opds(root, method, vpath, query, books_head, &br);
        }
        bool result = keep_alive;
        if (br.kind == BOOKS_RESPONSE_FILE) {
            serve_opts_t opts = {
                .range = range,
                .if_none_match = if_none_match,
                .extra_headers = br.extra_headers,
                .cache_control = "no-store",
                .head_only = books_head,
                .keep_alive = keep_alive,
                .allow_gzip = false,
                .client_accepts_gzip = false,
            };
            result = serve_file_ex(server, fd, br.file_path, &opts);
        } else if (br.kind == BOOKS_RESPONSE_BUFFER) {
            send_status_conn(fd, br.status, br.reason, br.content_type,
                             (long long)br.length, br.extra_headers, keep_alive);
            if (!books_head && br.length > 0 && br.data &&
                send_all(fd, br.data, br.length) < 0)
                result = false;
            else
                note_response(server, (uint64_t)br.length, false, false, false, false);
        }
        books_response_free(&br);
        return result;
    }

    if (!strcmp(vpath, "/api/board")) {
        board_signal(fd, method, query, request_headers, strtoll(content_length, NULL, 10),
                     buffered_body, buffered_body_length);
        return false;
    }
    if (!strcmp(vpath, "/api/power")) {
        if (!strcmp(method, "PUT")) {
            char values[32], tail;
            unsigned wifi, off;
            if (!header_value(request_headers, "X-Idle-Minutes", values, sizeof(values)) ||
                sscanf(values, "%4u,%4u%c", &wifi, &off, &tail) != 2 || !power_network_save(wifi, off)) {
                send_simple_conn(fd, 400, "Bad Request", "Cannot save idle timers.", false);
                return false;
            }
        } else if (strcmp(method, "GET")) {
            send_simple_conn(fd, 405, "Method Not Allowed", "Use GET or PUT.", false);
            return false;
        }
        network_policy policy = power_network_policy();
        char json[80];
        snprintf(json, sizeof(json), "{\"wifi\":%u,\"off\":%u}", policy.wifi_minutes, policy.off_minutes);
        return send_json_buf(fd, 200, "OK", json, false, keep_alive);
    }
    if (!strcmp(vpath, "/api/shares")) {
        share_settings cfg;
        share_load(&cfg);
        if (!strcmp(method, "PUT")) {
            char encoded[1024], key[32], ports[32], tail;
            bool valid = header_value(request_headers, "X-Ports", ports, sizeof(ports)) &&
                         sscanf(ports, "%5d,%5d%c", &cfg.dlna_port, &cfg.sftp_port, &tail) == 2;
            for (int i = 0; valid && i < 4; ++i) {
                snprintf(key, sizeof(key), "X-Folder-%d", i);
                valid = header_value(request_headers, key, encoded, sizeof(encoded)) &&
                        !strstr(encoded, "%00") &&
                        url_decode(encoded, cfg.folder[i], sizeof(cfg.folder[i]));
            }
            if (!valid || !share_save(&cfg)) {
                send_simple_conn(fd, 400, "Bad Request", "Check folders and ports.", false);
                return false;
            }
#ifdef DISC_USB
            char off[4];
            if (header_value(request_headers, "X-USB-Wifi-Off", off, sizeof(off)) &&
                (!strcmp(off, "1") || !strcmp(off, "0")))
                link_settings_set(LINK_USB_WIFI_OFF, off[0] == '1');
#endif
        } else if (strcmp(method, "GET")) {
            send_simple_conn(fd, 405, "Method Not Allowed", "Use GET or PUT.", false);
            return false;
        }
        char json[1280];
        const char *off = "null";
        const char *wifi_up = "null";
#ifdef DISC_USB
        off = link_settings_enabled(LINK_USB_WIFI_OFF) ? "true" : "false";
        int state = wlan0_up();
        if (state >= 0) wifi_up = state ? "true" : "false";
#endif
        for (int i = 0; i < 4; ++i)
            for (char *p = cfg.folder[i]; *p; ++p)
                if ((unsigned char)*p < 32 || *p == '"' || *p == '\\') *p = '?';
        snprintf(json, sizeof(json),
                 "{\"folders\":[\"%s\",\"%s\",\"%s\",\"%s\"],\"dlna\":%d,\"sftp\":%d,\"pin\":%s,\"wifiOff\":%s,\"wifiUp\":%s}",
                 cfg.folder[0], cfg.folder[1], cfg.folder[2], cfg.folder[3],
                 cfg.dlna_port, cfg.sftp_port, access_required() ? "true" : "false", off, wifi_up);
        return send_json_buf(fd, 200, "OK", json, false, keep_alive);
    }
    if (strcmp(vpath, "/__zip") == 0) {
        if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) {
            handle_zip(fd, root, query, strcmp(method, "HEAD") == 0);
            return false; /* streaming ZIP has no Content-Length */
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    bool head_only = strcmp(method, "HEAD") == 0;

    if (strcmp(vpath, "/") == 0 || strcmp(vpath, "/index.html") == 0) {
        if (is_get_or_head) {
            char web_index[PATH_MAX];
            snprintf(web_index, sizeof(web_index), "%s/index.html", WEB_ROOT);
            serve_opts_t opts = {
                .range = range,
                .if_none_match = if_none_match,
                .extra_headers = "X-Fio-Disc-Host: 1\r\n",
                .cache_control = "no-cache",
                .head_only = head_only,
                .keep_alive = keep_alive,
                .allow_gzip = true,
                .client_accepts_gzip = accept_gz,
            };
            return serve_file_ex(server, fd, web_index, &opts);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/manifest") == 0) {
        if (is_get_or_head)
            return handle_manifest(server, fd, root, query, if_none_match, head_only, keep_alive);
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/library/status") == 0) {
        if (is_get_or_head)
            return handle_library_status(server, fd, root, head_only, keep_alive);
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/library/index") == 0) {
        if (is_get_or_head) {
            char idx_path[PATH_MAX];
            if (snprintf(idx_path, sizeof(idx_path), "%s/%s", root, LIBRARY_INDEX_FILE)
                    >= (int)sizeof(idx_path)) {
                send_simple_conn(fd, 500, "Internal Server Error", "Path too long.", reject_keep_alive);
                return reject_keep_alive;
            }
            serve_opts_t opts = {
                .background = true,
                .range = range,
                .if_none_match = if_none_match,
                .cache_control = "no-cache",
                .head_only = head_only,
                .keep_alive = keep_alive,
                .allow_gzip = false,
                .client_accepts_gzip = accept_gz,
            };
            return serve_file_ex(server, fd, idx_path, &opts);
        }
        if (strcmp(method, "PUT") == 0) {
            long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
            return handle_library_index_put(fd, root, body, buffered_body,
                                            buffered_body_length, consumed_body, keep_alive);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET or PUT.", reject_keep_alive);
        return reject_keep_alive;
    }

    const shared_index_endpoint_t *index_endpoint = NULL;
    for (size_t i = 0; i < sizeof(shared_index_endpoints) / sizeof(shared_index_endpoints[0]); ++i) {
        if (strcmp(vpath, shared_index_endpoints[i].route) == 0) {
            index_endpoint = &shared_index_endpoints[i];
            break;
        }
    }
    if (index_endpoint) {
        if (is_get_or_head) {
            char dir_path[PATH_MAX];
            char idx_path[PATH_MAX];
            if (snprintf(dir_path, sizeof(dir_path), "%s/%s", root, LIBRARY_INDEX_DIR)
                    >= (int)sizeof(dir_path) ||
                snprintf(idx_path, sizeof(idx_path), "%s/%s", root, index_endpoint->file)
                    >= (int)sizeof(idx_path)) {
                send_simple_conn(fd, 500, "Internal Server Error", "Path too long.", reject_keep_alive);
                return reject_keep_alive;
            }
            int status = clap_index_inspect(dir_path, idx_path);
            if (status == 204) {
                send_status_conn(fd, 204, "No Content", NULL, 0,
                                 "Cache-Control: no-cache\r\n", keep_alive);
                return keep_alive;
            }
            if (status != 200) {
                clap_index_send_error(fd, status, keep_alive, index_endpoint);
                return keep_alive;
            }
            serve_opts_t opts = {
                .background = true,
                .range = range,
                .if_none_match = if_none_match,
                .cache_control = "no-cache",
                .etag_path = index_endpoint->vpath,
                .head_only = head_only,
                .keep_alive = keep_alive,
                .allow_gzip = false,
                .client_accepts_gzip = false,
            };
            return serve_file_ex(server, fd, idx_path, &opts);
        }
        if (strcmp(method, "PUT") == 0)
            return handle_clap_index_put(fd, root, request_headers, buffered_body,
                                         buffered_body_length, consumed_body, keep_alive,
                                         index_endpoint);
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET, HEAD or PUT.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/host/state") == 0) {
        if (is_get_or_head) {
            char state_path[PATH_MAX];
            if (snprintf(state_path, sizeof(state_path), "%s/%s", root, HOST_STATE_FILE)
                    >= (int)sizeof(state_path)) {
                send_simple_conn(fd, 500, "Internal Server Error", "Path too long.", reject_keep_alive);
                return reject_keep_alive;
            }
            serve_opts_t opts = {
                .background = true,
                .range = range,
                .if_none_match = if_none_match,
                .cache_control = "no-store",
                .head_only = head_only,
                .keep_alive = keep_alive,
                .allow_gzip = false,
                .client_accepts_gzip = false,
            };
            return serve_file_ex(server, fd, state_path, &opts);
        }
        if (strcmp(method, "PUT") == 0) {
            long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
            if (body < 0 || body > HOST_STATE_MAX_BYTES) {
                send_simple_conn(fd, body < 0 ? 411 : 413,
                                 body < 0 ? "Length Required" : "Payload Too Large",
                                 "Host state exceeds limit or missing Content-Length.", false);
                return false;
            }
            char dir_path[PATH_MAX];
            char state_path[PATH_MAX];
            if (snprintf(dir_path, sizeof(dir_path), "%s/%s", root, LIBRARY_INDEX_DIR) >= (int)sizeof(dir_path) ||
                snprintf(state_path, sizeof(state_path), "%s/%s", root, HOST_STATE_FILE) >= (int)sizeof(state_path)) {
                send_simple_conn(fd, 500, "Internal Server Error", "Path too long.", false);
                return false;
            }
            mkdir(dir_path, 0755);
            bool result = handle_put(fd, state_path, body, buffered_body, buffered_body_length,
                                     consumed_body, keep_alive, NULL);
            books_catalog_invalidate();
            return result;
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET or PUT.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/stock-db/status") == 0) {
        if (is_get_or_head) {
            stock_db_json_t out = {0};
            stock_db_status_json(&out);
            bool ok = send_json_response(fd, &out, head_only, keep_alive);
            stock_db_json_free(&out);
            return ok;
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/stock-db/favorites") == 0) {
        if (is_get_or_head) {
            stock_db_json_t out = {0};
            stock_db_favorites_json(&out);
            bool ok = send_json_response(fd, &out, head_only, keep_alive);
            stock_db_json_free(&out);
            return ok;
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/stock-db/favorites/toggle") == 0) {
        if (strcmp(method, "POST") == 0 || strcmp(method, "PUT") == 0) {
            long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
            return handle_stock_db_toggle(fd, body, buffered_body, buffered_body_length,
                                          consumed_body, keep_alive);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use POST or PUT.", reject_keep_alive);
        return reject_keep_alive;
    }

#ifdef __linux__
    if (!strcmp(vpath, "/api/torrents")) {
        char marker[8];
        if (strcmp(method, "POST") || !header_value(request_headers, "X-Disc-Torrent", marker, sizeof(marker)) ||
            strcmp(marker, "1")) {
            send_simple_conn(fd, 403, "Forbidden", "Invalid torrent request.", false);
            return false;
        }
        return torrent_request(fd, root, strtoll(content_length, NULL, 10), buffered_body, buffered_body_length);
    }
#endif
    if (strcmp(vpath, "/api/podcasts/detect") == 0) {
        if (is_get_or_head) {
            char resp[256];
            podcast_dl_detect_json(root, resp, sizeof(resp));
            return send_json_buf(fd, 200, "OK", resp, head_only, keep_alive);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/podcasts/downloads") == 0) {
        if (is_get_or_head) {
            char resp[24576];
            podcast_dl_list_json(resp, sizeof(resp));
            return send_json_buf(fd, 200, "OK", resp, head_only, keep_alive);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/podcasts/download") == 0) {
        if (strcmp(method, "POST") == 0 || strcmp(method, "PUT") == 0) {
            long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
            return handle_podcast_download(fd, root, body, buffered_body,
                                           buffered_body_length, consumed_body, keep_alive);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use POST.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/podcasts/proxy") == 0) {
        if (is_get_or_head) {
            char encoded[1024] = "";
            const char *q = strstr(query, "url=");
            if (q) {
                q += 4;
                size_t n = 0;
                while (q[n] && q[n] != '&' && n + 1 < sizeof(encoded)) {
                    encoded[n] = q[n];
                    ++n;
                }
                encoded[n] = '\0';
            }
            char target_url[1024];
            if (!encoded[0] || !url_decode(encoded, target_url, sizeof(target_url))) {
                send_simple_conn(fd, 400, "Bad Request", "Missing url parameter.", reject_keep_alive);
                return reject_keep_alive;
            }
            char *body = NULL;
            size_t body_len = 0;
            int code = podcast_dl_proxy(root, target_url, &body, &body_len);
            if (code != 200 || !body) {
                const char *reason = code == 413 ? "Payload Too Large" :
                                     code == 504 ? "Gateway Timeout" :
                                     code == 501 ? "Not Implemented" :
                                     code == 400 ? "Bad Request" : "Bad Gateway";
                send_simple_conn(fd, code, reason, code == 501 ? "libcurl not available." :
                                 code == 413 ? "RSS feed exceeds 4 MiB." : "Feed fetch failed.", reject_keep_alive);
                return reject_keep_alive;
            }
            send_status_conn(fd, 200, "OK", "application/xml; charset=utf-8",
                             (long long)body_len, "Cache-Control: no-store\r\n", keep_alive);
            bool ok = true;
            if (!head_only && body_len > 0)
                ok = send_all(fd, body, body_len) >= 0;
            free(body);
            return ok ? keep_alive : false;
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/stock-db/playlists") == 0) {
        if (is_get_or_head) {
            stock_db_json_t out = {0};
            stock_db_playlists_json(&out);
            bool ok = send_json_response(fd, &out, head_only, keep_alive);
            stock_db_json_free(&out);
            return ok;
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/stock-db/playlists/save") == 0) {
        if (strcmp(method, "POST") == 0 || strcmp(method, "PUT") == 0) {
            long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
            return handle_stock_db_playlist_save(fd, body, buffered_body, buffered_body_length,
                                                 consumed_body, keep_alive);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use POST or PUT.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/stock-db/playlists/delete") == 0) {
        if (strcmp(method, "POST") == 0 || strcmp(method, "PUT") == 0) {
            long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
            return handle_stock_db_playlist_delete(fd, body, buffered_body, buffered_body_length,
                                                   consumed_body, keep_alive);
        }
        send_simple_conn(fd, 405, "Method Not Allowed", "Use POST or PUT.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/api/metrics") == 0) {
        if (is_get_or_head)
            return handle_metrics(server, fd, root, head_only, keep_alive);
        send_simple_conn(fd, 405, "Method Not Allowed", "Use GET.", reject_keep_alive);
        return reject_keep_alive;
    }

    if (strcmp(vpath, "/files") == 0 || strncmp(vpath, "/files/", 7) == 0) {
        long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
        return handle_file_route(server, fd, root, target, query, method,
                                 request_headers, if_none_match, range, body,
                                 buffered_body, buffered_body_length, consumed_body,
                                 head_only, keep_alive);
    }

    /* Versioned Wave classifier package (/models/wave-classifiers/v1/...).
     * Its files live beside the web UI, outside web/, and are immutable; the
     * page loads them same-origin so CSP script-src 'self' still applies. */
    if (strncmp(vpath, "/models/", 8) == 0) {
        if (!is_get_or_head) {
            send_simple_conn(fd, 405, "Method Not Allowed", "Use GET or HEAD.", reject_keep_alive);
            return reject_keep_alive;
        }
        bool served = reject_keep_alive;
        pthread_rwlock_rdlock(&models_swap_lock);
        struct stat models_root_info;
        if (stat(MODELS_ROOT, &models_root_info) != 0 || !S_ISDIR(models_root_info.st_mode)) {
            send_simple_conn(fd, 404, "Not Found", "No such file.", reject_keep_alive);
        } else {
            char model_full[PATH_MAX];
            if (!pathutil_resolve(MODELS_ROOT, vpath + 7, model_full, sizeof(model_full))) {
                send_simple_conn(fd, 403, "Forbidden", "Path outside the model package.", reject_keep_alive);
            } else {
                struct stat model_info;
                if (stat(model_full, &model_info) != 0 || !S_ISREG(model_info.st_mode)) {
                    send_simple_conn(fd, 404, "Not Found", "No such file.", reject_keep_alive);
                } else {
                    serve_opts_t opts = {
                        .range = range,
                        .if_none_match = if_none_match,
                        .cache_control = "public, max-age=31536000, immutable",
                        .head_only = head_only,
                        .keep_alive = keep_alive,
                        .allow_gzip = false,
                        .client_accepts_gzip = accept_gz,
                    };
                    served = serve_file_ex(server, fd, model_full, &opts);
                }
            }
        }
        pthread_rwlock_unlock(&models_swap_lock);
        return served;
    }

    /* Anything else at the root is a static asset of the web UI. */
    {
        char web_full[PATH_MAX];
        if (!pathutil_resolve(WEB_ROOT, vpath, web_full, sizeof(web_full))) {
            send_simple_conn(fd, 403, "Forbidden", "Path outside the web root.", reject_keep_alive);
            return reject_keep_alive;
        }
        if (is_get_or_head) {
            struct stat web_info;
            if (stat(web_full, &web_info) == 0 && S_ISREG(web_info.st_mode)) {
                /* Hashed Vite assets under /assets/ are immutable for 1 year. */
                const char *cache_ctl = strncmp(vpath, "/assets/", 8) == 0
                    ? "public, max-age=31536000, immutable"
                    : "public, max-age=3600";
                serve_opts_t opts = {
                    .range = range,
                    .if_none_match = if_none_match,
                    .cache_control = cache_ctl,
                    .head_only = head_only,
                    .keep_alive = keep_alive,
                    .allow_gzip = true,
                    .client_accepts_gzip = accept_gz,
                };
                return serve_file_ex(server, fd, web_full, &opts);
            }
        }
        send_simple_conn(fd, 404, "Not Found", "No such file.", reject_keep_alive);
        return reject_keep_alive;
    }
}

static void handle_connection(struct http_server *server, int fd, const char *root)
{
    char *headers = malloc(HTTP_HEADER_LIMIT + 1);
    if (!headers) {
        send_simple(fd, 500, "Internal Server Error", "Out of memory.");
        return;
    }

    size_t used = 0;
    for (int req_count = 0; !server->stopping && req_count < HTTP_MAX_REQUESTS_PER_CONN; ++req_count) {
        /* Shorter receive timeout while waiting for the next keep-alive request
         * so idle sockets release worker threads quickly. */
        set_timeouts_sec(fd, HTTP_KEEPALIVE_TIMEOUT_SEC, HTTP_SEND_TIMEOUT_SEC);

        char *body_start = used > 0 ? strstr(headers, "\r\n\r\n") : NULL;
        bool complete = body_start != NULL;
        while (!complete && used + 1 < HTTP_HEADER_LIMIT) {
            ssize_t got = host_recv(fd, headers + used, HTTP_HEADER_LIMIT - used, 0);
            if (got < 0) {
                if (errno == EINTR)
                    continue;
                break;
            }
            if (got == 0)
                break;
            used += (size_t)got;
            headers[used] = '\0';
            body_start = strstr(headers, "\r\n\r\n");
            if (body_start) {
                complete = true;
                break;
            }
        }
        if (!complete)
            break;

        /* Active request window: extend socket timeout and let the route classify activity. */
        set_timeouts_sec(fd, HTTP_TIMEOUT_SEC, HTTP_SEND_TIMEOUT_SEC);
        bool transfer_started = false;
        note_request(server, req_count > 0);

        *body_start = '\0';
        char *request_headers = strstr(headers, "\r\n");
        request_headers = request_headers ? request_headers + 2 : headers;
        const char *buffered_body = body_start + 4;
        size_t header_end = (size_t)(body_start - headers) + 4;
        size_t buffered_body_length = used - header_end;
        size_t consumed_body = 0;

        bool keep_alive = handle_request(server, fd, root, headers, request_headers,
                                         buffered_body, buffered_body_length,
                                         &consumed_body, req_count, &transfer_started);
        if (transfer_started) power_manager_transfer_end();

        if (!keep_alive)
            break;

        /* Preserve any pipelined next-request bytes that arrived early. */
        size_t consumed_total = header_end + consumed_body;
        if (consumed_total < used) {
            size_t leftover = used - consumed_total;
            memmove(headers, headers + consumed_total, leftover);
            used = leftover;
            headers[used] = '\0';
        } else {
            used = 0;
            headers[0] = '\0';
        }
    }

    free(headers);
}

/* ------------------------------------------------------------------ */
/* Server lifecycle                                                    */
/* ------------------------------------------------------------------ */

typedef struct {
    struct http_server *server;
    int fd;
} worker_arg;

static void *worker_thread(void *argument)
{
    worker_arg *arg = (worker_arg *)argument;
    struct http_server *server = arg->server;
    thread_label(server->secure ? "https-worker" : "http-worker");
    struct sockaddr_in peer;
    socklen_t len = sizeof(peer);
    char ip[INET_ADDRSTRLEN];
    if (!getpeername(arg->fd, (struct sockaddr *)&peer, &len) && peer.sin_family == AF_INET &&
        inet_ntop(AF_INET, &peer.sin_addr, ip, sizeof(ip)))
        transfer_connected(arg->fd, ip);
#ifdef DISC_USB
    set_timeouts_sec(arg->fd, 8, 8);
    if (!server->secure || tls_accept_client(arg->fd))
        handle_connection(server, arg->fd, server->root);
    tls_finish();
#else
    handle_connection(server, arg->fd, server->root);
#endif
    transfer_disconnected(arg->fd);
    pthread_mutex_lock(&server->lock);
    for (int i=0; i<server->workers; ++i)
        if (server->clients[i].fd == arg->fd) {
            if (server->clients[i].websocket)
                --server->websockets;
            server->clients[i] = server->clients[--server->workers];
            break;
        }
    bool last = server->released && !server->workers;
    pthread_mutex_unlock(&server->lock);
    close(arg->fd);
    free(arg);
    if (last) {
        sc_sessions_destroy(server->soundcloud_sessions);
        pthread_mutex_destroy(&server->lock);
        free(server);
    }
    return NULL;
}

static void *accept_thread(void *argument)
{
    struct http_server *server = (struct http_server *)argument;
    thread_label(server->secure ? "https-listen" : "http-listen");
    while (!server->stopping) {
        /* Block indefinitely on listen_fd and wake_pipe[0]: zero periodic timer
         * wakeups while idle, instant wakeup on shutdown. */
        struct pollfd fds[2];
        nfds_t nfds = 0;
        fds[nfds].fd = server->listen_fd;
        fds[nfds].events = POLLIN;
        fds[nfds].revents = 0;
        ++nfds;
        int wake_idx = -1;
        if (server->wake_pipe[0] >= 0) {
            wake_idx = (int)nfds;
            fds[nfds].fd = server->wake_pipe[0];
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            ++nfds;
        }
        int ready = poll(fds, nfds, -1);
        if (ready < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (server->stopping || (wake_idx >= 0 && fds[wake_idx].revents))
            break;
        if (fds[0].revents & (POLLHUP | POLLNVAL)) break;
        if (fds[0].revents & POLLERR) {
            int error;
            socklen_t len = sizeof(error);
            getsockopt(server->listen_fd, SOL_SOCKET, SO_ERROR, &error, &len);
            if (!(fds[0].revents & POLLIN)) usleep(250000);
        }
        if (!(fds[0].revents & POLLIN))
            continue;
#ifdef __linux__
        int fd = accept4(server->listen_fd, NULL, NULL, SOCK_CLOEXEC);
#else
        int fd = accept(server->listen_fd, NULL, NULL);
        if (fd >= 0)
            fcntl(fd, F_SETFD, fcntl(fd, F_GETFD) | FD_CLOEXEC);
#endif
        if (fd < 0) {
            if (errno == EINTR || errno == EAGAIN)
                continue;
            break;
        }
        worker_arg *arg = malloc(sizeof(*arg));
        if (!arg) {
            close(fd);
            continue;
        }
        arg->server = server;
        arg->fd = fd;
        pthread_attr_t attributes;
        pthread_attr_init(&attributes);
        pthread_attr_setstacksize(&attributes, 192 * 1024);
        pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
        pthread_t thread;

        pthread_mutex_lock(&server->lock);
        bool overloaded = server->workers - server->websockets >= HTTP_MAX_WORKERS;
        int thread_error = 0;
        if (!overloaded) {
            int slot = server->workers++;
            server->clients[slot].fd = fd;
            server->clients[slot].websocket = false;
            thread_error = pthread_create(&thread, &attributes, worker_thread, arg);
            if (thread_error)
                --server->workers;
        }
        pthread_mutex_unlock(&server->lock);
        pthread_attr_destroy(&attributes);

        if (overloaded || thread_error) {
            free(arg);
            if (!server->secure) {
                if (overloaded)
                    send_simple(fd, 503, "Service Unavailable", "Too many HTTP connections. Try again shortly.");
                else
                    send_simple(fd, 500, "Internal Server Error", "Cannot start a worker.");
            }
            close(fd);
        }
    }
    return NULL;
}

static http_server *start_listener(const char *root, int port, char *error, size_t error_size, bool secure)
{
    if (error && error_size)
        error[0] = '\0';

    char root_real[PATH_MAX];
    if (!realpath(root, root_real)) {
        if (error && error_size)
            snprintf(error, error_size, "Share root %s is missing", root);
        return NULL;
    }

    manifest_cache_init();

    int fd = socket(AF_INET, SOCK_STREAM | HTTP_SOCK_CLOEXEC, 0);
#ifndef SOCK_CLOEXEC
    if (fd >= 0)
        fcntl(fd, F_SETFD, fcntl(fd, F_GETFD) | FD_CLOEXEC);
#endif
    if (fd < 0) {
        if (error && error_size)
            snprintf(error, error_size, "socket: %s", strerror(errno));
        return NULL;
    }
    int yes = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_ANY);
    address.sin_port = htons((unsigned short)port);
    if (bind(fd, (struct sockaddr *)&address, sizeof(address)) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "port %d: %s", port, strerror(errno));
        close(fd);
        return NULL;
    }
    if (listen(fd, 16) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "listen: %s", strerror(errno));
        close(fd);
        return NULL;
    }

    struct http_server *server = calloc(1, sizeof(*server));
    if (!server) {
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        close(fd);
        return NULL;
    }
    server->secure = secure;
    server->listen_fd = fd;
    server->wake_pipe[0] = -1;
    server->wake_pipe[1] = -1;
    if (pipe2(server->wake_pipe, O_CLOEXEC | O_NONBLOCK) != 0) {
        server->wake_pipe[0] = -1;
        server->wake_pipe[1] = -1;
    }
    snprintf(server->root, sizeof(server->root), "%s", root_real);
    pthread_mutex_init(&server->lock, NULL);
    server->soundcloud_sessions = sc_sessions_create(NULL);
    if (!server->soundcloud_sessions) {
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        pthread_mutex_destroy(&server->lock);
        if (server->wake_pipe[0] >= 0)
            close(server->wake_pipe[0]);
        if (server->wake_pipe[1] >= 0)
            close(server->wake_pipe[1]);
        free(server);
        close(fd);
        return NULL;
    }

    if (pthread_create(&server->accept_thread, NULL, accept_thread, server) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "thread: %s", strerror(errno));
        sc_sessions_destroy(server->soundcloud_sessions);
        pthread_mutex_destroy(&server->lock);
        if (server->wake_pipe[0] >= 0)
            close(server->wake_pipe[0]);
        if (server->wake_pipe[1] >= 0)
            close(server->wake_pipe[1]);
        free(server);
        close(fd);
        return NULL;
    }
    return server;
}

http_server *http_server_start(const char *root, int port, char *error, size_t error_size)
{
    http_server *server = start_listener(root, port, error, error_size, false);
#ifdef __linux__
    char state[PATH_MAX];
    if (server && snprintf(state, sizeof(state), "%s/.fiio-disc-host/torrents", server->root) < (int)sizeof(state)
        && access(state, F_OK) == 0) {
        pthread_mutex_lock(&torrent_lock);
        torrent_open(server->root);
        pthread_mutex_unlock(&torrent_lock);
    }
#endif
    return server;
}

#ifdef DISC_USB
http_server *http_server_start_secure(const char *root)
{
    return start_listener(root, 443, NULL, 0, true);
}
#endif

void http_server_stop(http_server *server)
{
    if (!server)
        return;
#ifdef __linux__
    if (!server->secure) {
        pthread_mutex_lock(&torrent_lock);
        torrent_close();
        pthread_mutex_unlock(&torrent_lock);
    }
#endif
    server->stopping = true;
    if (server->wake_pipe[1] >= 0) {
        char byte = 1;
        ssize_t ignored = write(server->wake_pipe[1], &byte, 1);
        (void)ignored;
    }
    shutdown(server->listen_fd, SHUT_RDWR);
    pthread_join(server->accept_thread, NULL);
    close(server->listen_fd);
    if (server->wake_pipe[0] >= 0)
        close(server->wake_pipe[0]);
    if (server->wake_pipe[1] >= 0)
        close(server->wake_pipe[1]);
    pthread_mutex_lock(&server->lock);
    server->released = true;
    bool last = !server->workers;
    for (int i=0; i<server->workers; ++i)
        shutdown(server->clients[i].fd, SHUT_RDWR);
    pthread_mutex_unlock(&server->lock);
    if (last) {
        sc_sessions_destroy(server->soundcloud_sessions);
        pthread_mutex_destroy(&server->lock);
        free(server);
    }
}
