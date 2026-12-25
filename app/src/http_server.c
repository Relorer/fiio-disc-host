#include "http_server.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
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
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "app.h"
#include "link_settings.h"
#include "pathutil.h"
#include "transfer_stats.h"
#include "ws_server.h"

#define HTTP_MAX_WORKERS 4
#define HTTP_HEADER_LIMIT (16 * 1024)
#define HTTP_COPY_SIZE (32 * 1024)
#define HTTP_TIMEOUT_SEC 300
#define HTTP_ACCEPT_POLL_MS 400

struct http_server {
    int listen_fd;
    volatile bool stopping;
    pthread_t accept_thread;
    pthread_mutex_t lock;
    int workers;
    char root[PATH_MAX];
};

/* ------------------------------------------------------------------ */
/* Socket helpers                                                      */
/* ------------------------------------------------------------------ */

static void set_timeouts(int fd)
{
    struct timeval timeout = {.tv_sec = HTTP_TIMEOUT_SEC, .tv_usec = 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
}

/* Sends as much as possible; returns the number of bytes written or -1. */
static long send_all(int fd, const void *data, size_t length)
{
    const char *cursor = (const char *)data;
    size_t remaining = length;
    while (remaining) {
        ssize_t sent = send(fd, cursor, remaining, MSG_NOSIGNAL);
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
        {".dsf", "audio/x-dsf"},
        {".ape", "audio/x-ape"},
        {".wv", "audio/x-wavpack"},
        {".alac", "audio/mp4"},
        {".mkv", "video/x-matroska"},
        {".avi", "video/x-msvideo"},
        {".mov", "video/quicktime"},
        {".pdf", "application/pdf"},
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

static void send_status(int fd, int status, const char *reason, const char *content_type_header,
                        long long length, const char *extra_headers)
{
    char head[768];
    int written = snprintf(head, sizeof(head),
                           "HTTP/1.1 %d %s\r\n"
                           "Server: FiiO-Disc-Host/%s\r\n"
                           "Content-Type: %s\r\n"
                           "Content-Length: %lld\r\n"
                           "Connection: close\r\n"
                           "%s"
                           "\r\n",
                           status, reason, APP_VERSION,
                           content_type_header ? content_type_header : "",
                           length, extra_headers ? extra_headers : "");
    if (written > 0 && (size_t)written < sizeof(head))
        send_all(fd, head, (size_t)written);
}

static void send_simple(int fd, int status, const char *reason, const char *message)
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
    send_status(fd, status, reason, "text/html; charset=utf-8", (long long)written, NULL);
    send_all(fd, body, (size_t)written);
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
        char child[PATH_MAX];
        if (snprintf(child, sizeof(child), "%s/%s", full_path, item->d_name)
                >= (int)sizeof(child))
            continue;
        struct stat info;
        if (stat(child, &info) != 0)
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
            if (entry->name[0] == '.' ||
                strcmp(entry->name, "System Volume Information") == 0)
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

/* Standard CRC-32 (polynomial 0xEDB88320), table built lazily. */
static uint32_t crc32_table[256];
static bool crc32_ready;

static void crc32_init(void)
{
    for (uint32_t i = 0; i < 256; ++i) {
        uint32_t value = i;
        for (int bit = 0; bit < 8; ++bit)
            value = (value & 1) ? 0xEDB88320u ^ (value >> 1) : value >> 1;
        crc32_table[i] = value;
    }
    crc32_ready = true;
}

static uint32_t crc32_update(uint32_t crc, const unsigned char *data, size_t length)
{
    if (!crc32_ready)
        crc32_init();
    crc = ~crc;
    for (size_t i = 0; i < length; ++i)
        crc = crc32_table[(crc ^ data[i]) & 0xFF] ^ (crc >> 8);
    return ~crc;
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
        crc = crc32_update(crc, (const unsigned char *)chunk, (size_t)got);
        if (send_all(zip->fd, chunk, (size_t)got) < 0)
            break;
        transfer_stats_add_download((uint64_t)got);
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

    crc32_init();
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
            if (!url_decode(encoded, vpath, sizeof(vpath)))
                continue;
            char full[PATH_MAX];
            if (!pathutil_resolve(root, vpath, full, sizeof(full)))
                continue;
            struct stat info;
            if (stat(full, &info) != 0)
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

static void serve_file(int fd, const char *full_path, const char *range, bool head_only,
                       const char *extra_headers)
{
    struct stat info;
    if (stat(full_path, &info) != 0 || !S_ISREG(info.st_mode)) {
        send_simple(fd, 404, "Not Found", "File not found.");
        return;
    }
    int file = open(full_path, O_RDONLY | O_CLOEXEC);
    if (file < 0) {
        send_simple(fd, 403, "Forbidden", "Cannot open this file.");
        return;
    }

    long long total = (long long)info.st_size;
    long long start = 0;
    long long end = total - 1;
    bool partial = false;
    bool unsatisfiable = false;
    if (range && strncasecmp(range, "bytes=", 6) == 0) {
        const char *spec = range + 6;
        const char *dash = strchr(spec, '-');
        if (dash) {
            long long from = dash == spec ? 0 : strtoll(spec, NULL, 10);
            long long to = dash[1] ? strtoll(dash + 1, NULL, 10) : total - 1;
            if (from < 0)
                from = 0;
            if (to >= total)
                to = total - 1;
            if (from > to) {
                unsatisfiable = true;
            } else if (from > 0 || to < total - 1) {
                start = from;
                end = to;
                partial = true;
            }
        }
    }

    if (unsatisfiable) {
        char range_header[128];
        snprintf(range_header, sizeof(range_header), "Content-Range: bytes */%lld\r\n", total);
        send_status(fd, 416, "Range Not Satisfiable", "text/plain", 0, range_header);
        return;
    }

    char extra[192];
    const char *tail = extra_headers ? extra_headers : "";
    if (partial) {
        snprintf(extra, sizeof(extra), "Content-Range: bytes %lld-%lld/%lld\r\n%s",
                 start, end, total, tail);
        send_status(fd, 206, "Partial Content", content_type(full_path), end - start + 1,
                    extra);
    } else {
        snprintf(extra, sizeof(extra), "Accept-Ranges: bytes\r\n%s", tail);
        send_status(fd, 200, "OK", content_type(full_path), total, extra);
    }

    if (!head_only) {
        if (start && lseek(file, start, SEEK_SET) == (off_t)-1)
            goto close_file;
        long long remaining = end - start + 1;
        char *chunk = malloc(HTTP_COPY_SIZE);
        if (!chunk)
            goto close_file;
        while (remaining > 0) {
            size_t want = remaining > HTTP_COPY_SIZE ? HTTP_COPY_SIZE : (size_t)remaining;
            ssize_t got = read(file, chunk, want);
            if (got < 0) {
                if (errno == EINTR)
                    continue;
                break;
            }
            if (got == 0)
                break;
            if (send_all(fd, chunk, (size_t)got) < 0)
                break;
            transfer_stats_add_download((uint64_t)got);
            remaining -= got;
        }
        free(chunk);
    }

close_file:
    close(file);
}

/* Uploads the request body into full_path. The data lands in a ".part"
 * file first and is renamed into place so readers never see a half file.
 * "buffered"/"buffered_length" are body bytes that already arrived together
 * with the request headers and must be written before reading the socket. */
static void handle_put(int fd, const char *full_path, long long body_length,
                       const char *buffered, size_t buffered_length)
{
    if (body_length < 0) {
        send_simple(fd, 411, "Length Required", "Send a Content-Length header.");
        return;
    }
    char part_path[PATH_MAX + 8];
    if (snprintf(part_path, sizeof(part_path), "%s.part", full_path) >= (int)sizeof(part_path)) {
        send_simple(fd, 400, "Bad Request", "Path too long.");
        return;
    }
    struct stat info;
    bool existed = stat(full_path, &info) == 0 && S_ISREG(info.st_mode);

    char *chunk = malloc(HTTP_COPY_SIZE);
    if (!chunk) {
        send_simple(fd, 500, "Internal Server Error", "Out of memory.");
        return;
    }
    int file = open(part_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (file < 0) {
        free(chunk);
        send_simple(fd, 403, "Forbidden", "Cannot create this file.");
        return;
    }

    long long remaining = body_length;
    size_t buffered_left = buffered_length;
    bool failed = false;
    while (remaining > 0) {
        size_t want = remaining > HTTP_COPY_SIZE ? HTTP_COPY_SIZE : (size_t)remaining;
        ssize_t got;
        if (buffered_left > 0) {
            size_t take = buffered_left < want ? buffered_left : want;
            memcpy(chunk, buffered, take);
            buffered += take;
            buffered_left -= take;
            got = (ssize_t)take;
        } else {
            got = recv(fd, chunk, want, 0);
            if (got < 0) {
                if (errno == EINTR)
                    continue;
                failed = true;
                break;
            }
            if (got == 0)
                break;
        }
        ssize_t written = write(file, chunk, (size_t)got);
        if (written != got) {
            failed = true;
            break;
        }
        transfer_stats_add_upload((uint64_t)written);
        remaining -= got;
    }
    close(file);
    free(chunk);

    if (failed || remaining > 0) {
        unlink(part_path);
        send_simple(fd, 400, "Bad Request", "Upload was interrupted.");
        return;
    }
    if (rename(part_path, full_path) != 0) {
        unlink(part_path);
        send_simple(fd, 500, "Internal Server Error", "Cannot finish the upload.");
        return;
    }
    if (!existed)
        send_status(fd, 201, "Created", NULL, 0, NULL);
    else
        send_status(fd, 204, "No Content", NULL, 0, NULL);
}

/* ------------------------------------------------------------------ */
/* Connection handling                                                 */
/* ------------------------------------------------------------------ */

/* Reads and answers one request. Never closes fd; the caller owns it. */
/* ------------------------------------------------------------------ */
/* Web player manifest                                                 */
/* ------------------------------------------------------------------ */

/* One recursive JSON listing of the share for the web player's in-browser
 * library scan: name, virtual path, kind, size and mtime of every entry.
 * Dot files and the Windows recycle bin are skipped; the walk stops at
 * MANIFEST_LIMIT entries and reports truncation instead of lying. */
#define MANIFEST_LIMIT 20000
#define MANIFEST_MAX_DEPTH 24

static void buffer_json_escaped(text_buffer *html, const char *s)
{
    for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
        if (*p == '"' || *p == '\\')
            buffer_printf(html, "\\%c", *p);
        else if (*p < 0x20)
            buffer_printf(html, "\\u%04X", *p);
        else
            buffer_append(html, (const char *)p, 1);
    }
}

static void manifest_walk(text_buffer *html, const char *full_dir, const char *vdir,
                          int depth, size_t *count, bool *truncated)
{
    DIR *dir = opendir(full_dir);
    if (!dir)
        return;
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        if (*truncated)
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
        if (stat(full, &info) != 0)
            continue;
        if (*count >= MANIFEST_LIMIT) {
            *truncated = true;
            break;
        }
        ++*count;
        buffer_string(html, *count > 1 ? ",{" : "{");
        buffer_string(html, "\"name\":\"");
        buffer_json_escaped(html, entry->d_name);
        buffer_string(html, "\",\"path\":\"");
        buffer_json_escaped(html, vpath);
        buffer_string(html, "\"");
        buffer_printf(html, ",\"is_dir\":%d,\"size\":%lld,\"mtime\":%lld",
                      S_ISDIR(info.st_mode) ? 1 : 0, (long long)info.st_size,
                      (long long)info.st_mtime);
        buffer_string(html, "}");
        if (S_ISDIR(info.st_mode) && depth + 1 < MANIFEST_MAX_DEPTH)
            manifest_walk(html, full, vpath, depth + 1, count, truncated);
    }
    closedir(dir);
}

static void handle_manifest(int fd, const char *root, bool head_only)
{
    text_buffer entries = {0};
    text_buffer html = {0};
    size_t count = 0;
    bool truncated = false;
    manifest_walk(&entries, root, "", 0, &count, &truncated);
    buffer_string(&html, "{\"root\":\"/\",\"truncated\":");
    buffer_string(&html, truncated ? "true" : "false");
    buffer_string(&html, ",\"entries\":[");
    if (entries.data)
        buffer_append(&html, entries.data, entries.length);
    buffer_string(&html, "]}");
    char head[320];
    int written = snprintf(head, sizeof(head),
                           "HTTP/1.1 200 OK\r\n"
                           "Server: FiiO-Disc-Host/%s\r\n"
                           "Content-Type: application/json\r\n"
                           "Content-Length: %zu\r\n"
                           "Cache-Control: no-store\r\n"
                           "Connection: close\r\n\r\n",
                           APP_VERSION, html.length);
    if (written > 0 && (size_t)written < sizeof(head)) {
        send_all(fd, head, (size_t)written);
        if (!head_only && html.data)
            send_all(fd, html.data, html.length);
    }
    free(html.data);
    free(entries.data);
}

static void handle_connection(int fd, const char *root)
{
    set_timeouts(fd);

    char *headers = malloc(HTTP_HEADER_LIMIT + 1);
    if (!headers) {
        send_simple(fd, 500, "Internal Server Error", "Out of memory.");
        return;
    }
    size_t used = 0;
    bool complete = false;
    while (used + 1 < HTTP_HEADER_LIMIT) {
        ssize_t got = recv(fd, headers + used, HTTP_HEADER_LIMIT - used, 0);
        if (got < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (got == 0)
            break;
        used += (size_t)got;
        headers[used] = '\0';
        if (strstr(headers, "\r\n\r\n")) {
            complete = true;
            break;
        }
    }
    if (!complete) {
        free(headers);
        return;
    }

    /* Terminate the header block; the request line and the headers live in
     * [headers, body_start), any body bytes that arrived in the same segment
     * stay in [body_start + 4, headers + used). */
    char *body_start = strstr(headers, "\r\n\r\n");
    *body_start = '\0';
    char *request_headers = strstr(headers, "\r\n");
    request_headers = request_headers ? request_headers + 2 : headers;
    const char *buffered_body = body_start + 4;
    size_t buffered_body_length = used - (size_t)(body_start - headers) - 4;

    char method[16] = {0};
    char target[1024] = {0};
    char version[16] = {0};
    if (sscanf(headers, "%15s %1023s %15s", method, target, version) != 3) {
        free(headers);
        send_simple(fd, 400, "Bad Request", "Malformed request line.");
        return;
    }
    (void)version;

    char content_length[32] = {0};
    char range[128] = {0};
    header_value(request_headers, "Content-Length", content_length, sizeof(content_length));
    header_value(request_headers, "Range", range, sizeof(range));

    bool method_known =
        strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0 ||
        strcmp(method, "PUT") == 0 || strcmp(method, "DELETE") == 0 ||
        strcmp(method, "MKCOL") == 0 || strcmp(method, "OPTIONS") == 0;
    if (!method_known) {
        free(headers);
        send_status(fd, 405, "Method Not Allowed", "text/plain", 0,
                    "Allow: GET, HEAD, PUT, DELETE, MKCOL, OPTIONS\r\n");
        return;
    }
    if (strcmp(method, "OPTIONS") == 0) {
        free(headers);
        send_status(fd, 200, "OK", "text/plain", 0,
                    "Allow: GET, HEAD, PUT, DELETE, MKCOL, OPTIONS\r\n");
        return;
    }

    if (target[0] != '/') {
        free(headers);
        send_simple(fd, 400, "Bad Request", "Use an absolute URL path.");
        return;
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
        free(headers);
        send_simple(fd, 400, "Bad Request", "Path too long.");
        return;
    }

    /* The gateway socket cannot carry Basic auth (browsers do not attach it
     * to WebSocket handshakes). It only answers the connect handshake and
     * exposes no card data, so it stays open like the LAN reference does. */
    if (strcmp(vpath, "/api/websocket") == 0) {
        ws_handle_upgrade(fd, request_headers);
        free(headers);
        return;
    }

    /* With an access password set, every request needs HTTP Basic auth. */
    if (access_required()) {
        char authorization[256] = {0};
        header_value(request_headers, "Authorization", authorization, sizeof(authorization));
        if (!basic_auth_ok(authorization)) {
            free(headers);
            send_status(fd, 401, "Unauthorized", "text/plain", 0,
                        "WWW-Authenticate: Basic realm=\"FiiO Host\"\r\n");
            return;
        }
    }

    if (strcmp(vpath, "/__zip") == 0) {
        if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)
            handle_zip(fd, root, query, strcmp(method, "HEAD") == 0);
        else {
            free(headers);
            send_simple(fd, 405, "Method Not Allowed", "Use GET.");
        }
        free(headers);
        return;
    }

    /* The Disc Player web UI ships in the package's web/ folder and is
     * served at the root; the classic file browser and every card operation
     * (listing, GET, PUT, DELETE, MKCOL) live under /files. */
    if (strcmp(vpath, "/") == 0 || strcmp(vpath, "/index.html") == 0) {
        if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) {
            char web_index[PATH_MAX];
            snprintf(web_index, sizeof(web_index), "%s/index.html", WEB_ROOT);
            /* The marker the page reads to enable card mode: only this app
             * serves the web UI together with /api/manifest, so it stamps
             * its SPA shell. A fetch of "/" always succeeds, unlike a probe
             * of a route foreign backends do not have. */
            serve_file(fd, web_index, range, strcmp(method, "HEAD") == 0,
                       "Cache-Control: no-store\r\n"
                       "X-Fio-Disc-Host: 1\r\n");
        } else {
            free(headers);
            send_simple(fd, 405, "Method Not Allowed", "Use GET.");
        }
        free(headers);
        return;
    }
    if (strcmp(vpath, "/api/manifest") == 0) {
        if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)
            handle_manifest(fd, root, strcmp(method, "HEAD") == 0);
        else {
            free(headers);
            send_simple(fd, 405, "Method Not Allowed", "Use GET.");
        }
        free(headers);
        return;
    }

    char share_vpath[PATH_MAX];
    if (strcmp(vpath, "/files") == 0) {
        snprintf(share_vpath, sizeof(share_vpath), "/");
    } else if (strncmp(vpath, "/files/", 7) == 0) {
        snprintf(share_vpath, sizeof(share_vpath), "%s", vpath + 6);
    } else {
        /* Anything else at the root is a static asset of the web UI. */
        char web_full[PATH_MAX];
        if (!pathutil_resolve(WEB_ROOT, vpath, web_full, sizeof(web_full))) {
            free(headers);
            send_simple(fd, 403, "Forbidden", "Path outside the web root.");
            return;
        }
        if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) {
            struct stat web_info;
            if (stat(web_full, &web_info) == 0 && S_ISREG(web_info.st_mode)) {
                serve_file(fd, web_full, range, strcmp(method, "HEAD") == 0,
                           "Cache-Control: no-store\r\n");
                free(headers);
                return;
            }
        }
        free(headers);
        send_simple(fd, 404, "Not Found", "No such file.");
        return;
    }

    char full[PATH_MAX];
    bool resolved = pathutil_resolve(root, share_vpath, full, sizeof(full));
    if (!resolved) {
        free(headers);
        send_simple(fd, 403, "Forbidden", "Path outside the share.");
        return;
    }

    if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) {
        bool head_only = strcmp(method, "HEAD") == 0;
        struct stat info;
        if (stat(full, &info) != 0) {
            free(headers);
            send_simple(fd, 404, "Not Found", "No such file or folder.");
            return;
        }
        if (S_ISDIR(info.st_mode)) {
            if (strcmp(vpath, "/files") == 0) {
                /* Canonical form of the browser root carries the slash. */
                text_buffer location = {0};
                buffer_string(&location,
                              "HTTP/1.1 301 Moved Permanently\r\nLocation: /files/"
                              "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                if (location.data) {
                    send_all(fd, location.data, location.length);
                }
                free(location.data);
                free(headers);
                return;
            }
            size_t length = strlen(vpath);
            if (length && vpath[length - 1] != '/') {
                /* Redirect to the canonical trailing-slash form so relative
                 * links inside the listing resolve correctly. */
                text_buffer location = {0};
                buffer_string(&location,
                              "HTTP/1.1 301 Moved Permanently\r\nLocation: /files");
                buffer_url_encode(&location, vpath + 6, length - 6);
                buffer_string(&location, "/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                if (location.data) {
                    send_all(fd, location.data, location.length);
                }
                free(location.data);
                free(headers);
                return;
            }
            text_buffer html = {0};
            render_listing(&html, share_vpath, full);
            if (html.data && !html.failed) {
                char head[320];
                int written = snprintf(head, sizeof(head),
                                       "HTTP/1.1 200 OK\r\n"
                                       "Server: FiiO-Disc-Host/%s\r\n"
                                       "Content-Type: text/html; charset=utf-8\r\n"
                                       "Content-Length: %zu\r\n"
                                       "Cache-Control: no-store\r\n"
                                       "Connection: close\r\n\r\n",
                                       APP_VERSION, html.length);
                if (written > 0 && (size_t)written < sizeof(head)) {
                    send_all(fd, head, (size_t)written);
                    if (!head_only)
                        send_all(fd, html.data, html.length);
                }
            } else {
                send_simple(fd, 500, "Internal Server Error", "Cannot build the listing.");
            }
            free(html.data);
            free(headers);
            return;
        }
        free(headers);
        serve_file(fd, full, range, head_only, NULL);
        return;
    }

    if (strcmp(method, "PUT") == 0) {
        struct stat info;
        if (stat(full, &info) == 0 && S_ISDIR(info.st_mode)) {
            free(headers);
            send_simple(fd, 409, "Conflict", "That name is a directory.");
            return;
        }
        long long body = content_length[0] ? strtoll(content_length, NULL, 10) : -1;
        handle_put(fd, full, body, buffered_body, buffered_body_length);
        free(headers);
        return;
    }

    if (strcmp(method, "DELETE") == 0) {
        if (strcmp(full, root) == 0) {
            free(headers);
            send_simple(fd, 403, "Forbidden", "The share root cannot be deleted.");
            return;
        }
        struct stat info;
        if (lstat(full, &info) != 0) {
            free(headers);
            send_simple(fd, 404, "Not Found", "No such file or folder.");
            return;
        }
        int result = S_ISDIR(info.st_mode) ? rmdir(full) : unlink(full);
        if (result != 0) {
            free(headers);
            send_simple(fd, errno == ENOTEMPTY ? 409 : 403,
                        errno == ENOTEMPTY ? "Conflict" : "Forbidden", strerror(errno));
            return;
        }
        free(headers);
        send_status(fd, 204, "No Content", NULL, 0, NULL);
        return;
    }

    if (strcmp(method, "MKCOL") == 0) {
        if (mkdir(full, 0755) == 0) {
            free(headers);
            send_status(fd, 201, "Created", NULL, 0, NULL);
        } else if (errno == EEXIST) {
            free(headers);
            send_simple(fd, 405, "Method Not Allowed", "That name already exists.");
        } else {
            free(headers);
            send_simple(fd, 409, "Conflict", "Parent folder missing or no permission.");
        }
        return;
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
    handle_connection(arg->fd, server->root);
    close(arg->fd);
    free(arg);
    pthread_mutex_lock(&server->lock);
    --server->workers;
    pthread_mutex_unlock(&server->lock);
    return NULL;
}

static void *accept_thread(void *argument)
{
    struct http_server *server = (struct http_server *)argument;
    while (!server->stopping) {
        struct pollfd poll_fd = {.fd = server->listen_fd, .events = POLLIN, .revents = 0};
        int ready = poll(&poll_fd, 1, HTTP_ACCEPT_POLL_MS);
        if (ready <= 0)
            continue;
        int fd = accept(server->listen_fd, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR || errno == EAGAIN)
                continue;
            break;
        }
        pthread_mutex_lock(&server->lock);
        bool overloaded = server->workers >= HTTP_MAX_WORKERS;
        if (!overloaded)
            ++server->workers;
        pthread_mutex_unlock(&server->lock);
        if (overloaded) {
            send_simple(fd, 503, "Service Unavailable", "Too many transfers, try again.");
            close(fd);
            continue;
        }
        worker_arg *arg = malloc(sizeof(*arg));
        if (!arg) {
            pthread_mutex_lock(&server->lock);
            --server->workers;
            pthread_mutex_unlock(&server->lock);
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
        if (pthread_create(&thread, &attributes, worker_thread, arg) != 0) {
            pthread_attr_destroy(&attributes);
            pthread_mutex_lock(&server->lock);
            --server->workers;
            pthread_mutex_unlock(&server->lock);
            free(arg);
            send_simple(fd, 500, "Internal Server Error", "Cannot start a worker.");
            close(fd);
            continue;
        }
        pthread_attr_destroy(&attributes);
    }
    return NULL;
}

http_server *http_server_start(const char *root, int port, char *error, size_t error_size)
{
    if (error && error_size)
        error[0] = '\0';

    char root_real[PATH_MAX];
    if (!realpath(root, root_real)) {
        if (error && error_size)
            snprintf(error, error_size, "Share root %s is missing", root);
        return NULL;
    }

    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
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
    if (listen(fd, 8) != 0) {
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
    server->listen_fd = fd;
    snprintf(server->root, sizeof(server->root), "%s", root_real);
    pthread_mutex_init(&server->lock, NULL);

    if (pthread_create(&server->accept_thread, NULL, accept_thread, server) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "thread: %s", strerror(errno));
        pthread_mutex_destroy(&server->lock);
        free(server);
        close(fd);
        return NULL;
    }
    return server;
}

void http_server_stop(http_server *server)
{
    if (!server)
        return;
    server->stopping = true;
    shutdown(server->listen_fd, SHUT_RDWR);
    pthread_join(server->accept_thread, NULL);
    close(server->listen_fd);
    pthread_mutex_destroy(&server->lock);
    free(server);
}