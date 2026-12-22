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
#include "pathutil.h"
#include "transfer_stats.h"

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
                           "Server: FiiO-Disc-Transmitter/%s\r\n"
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

static void append_crumbs(text_buffer *html, const char *vpath)
{
    buffer_string(html, "<nav class=\"crumbs\"><a href=\"/\">Card</a>");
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
        buffer_string(html, "<a href=\"");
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
        ":root{color-scheme:dark}body{margin:0;background:#101a29;color:#f1f7ff;"
        "font:15px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}"
        "main{max-width:860px;margin:0 auto;padding:16px}"
        "h1{font-size:20px;margin:8px 0 2px}"
        ".crumbs{margin:6px 0;font-size:14px;word-break:break-all}"
        ".crumbs a{color:#54aeff;text-decoration:none}.crumbs a:hover{text-decoration:underline}"
        ".meta{color:#8b9db2;font-size:13px;margin:4px 0 14px}"
        "#drop{border:2px dashed #355170;border-radius:12px;padding:14px;text-align:center;"
        "color:#aec4db;margin-bottom:14px;transition:.15s}"
        "#drop.hot{border-color:#54aeff;color:#f1f7ff;background:#192a3f}"
        "#drop label{color:#54aeff;cursor:pointer;text-decoration:underline}"
        "#drop input{display:none}"
        "#progress{display:none;margin-bottom:14px}"
        "#bar{height:8px;background:#192a3f;border-radius:4px;overflow:hidden}"
        "#barfill{height:100%;width:0;background:#54aeff;transition:width .1s}"
        "#plabel{font-size:12px;color:#8b9db2}"
        "table{width:100%;border-collapse:collapse}"
        "th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#8b9db2;"
        "text-align:left;padding:6px 8px;border-bottom:1px solid #355170}"
        "td{padding:7px 8px;border-bottom:1px solid #192a3f;vertical-align:middle}"
        "td.size,td.date{white-space:nowrap;color:#aec4db;font-size:13px}"
        "td.name{word-break:break-all}"
        "tr.dir a{color:#f2c14e}tr.file a{color:#54aeff}"
        "a{color:#54aeff;text-decoration:none}a:hover{text-decoration:underline}"
        "footer{max-width:860px;margin:18px auto 30px;padding:0 16px;color:#8b9db2;font-size:12px}"
        "@media (max-width:480px){td.size,th.size{display:none}}"
        "</style></head><body><main>");

    buffer_string(html, "<h1>FiiO Disc Transmitter</h1>");
    append_crumbs(html, vpath);
    buffer_printf(html, "<p class=\"meta\">%s free of %s</p>", free_text, total_text);

    buffer_string(html,
        "<div id=\"drop\">Drop files here or <label for=\"file\">choose files</label>"
        "<input type=\"file\" id=\"file\" multiple></div>"
        "<div id=\"progress\"><div id=\"bar\"><div id=\"barfill\"></div></div>"
        "<span id=\"plabel\"></span></div>");

    buffer_string(html,
        "<table><thead><tr><th class=\"name\">Name</th><th class=\"size\">Size</th>"
        "<th class=\"date\">Modified</th></tr></thead><tbody>");
    if (strcmp(vpath, "/") != 0)
        buffer_string(html, "<tr class=\"dir\"><td class=\"name\" colspan=\"3\">"
                            "<a href=\"../\">..</a></td></tr>");
    if (!listed) {
        buffer_string(html, "<tr><td colspan=\"3\">Cannot read this folder</td></tr>");
    } else {
        for (size_t i = 0; i < count; ++i) {
            const listing_entry *entry = &entries[i];
            char size_text[32] = "-";
            char date_text[32] = "-";
            if (!entry->directory)
                format_size(entry->size, size_text, sizeof(size_text));
            format_mtime(entry->modified, date_text, sizeof(date_text));
            buffer_string(html, "<tr class=\"");
            buffer_string(html, entry->directory ? "dir" : "file");
            buffer_string(html, "\"><td class=\"name\"><a href=\"");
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
    buffer_string(html, "</tbody></table></main>"
        "<footer>Served by FiiO Disc Transmitter over Wi-Fi. Uploads use HTTP PUT.</footer>"
        "<script>"
        "var dir=decodeURIComponent(location.pathname);"
        "var drop=document.getElementById('drop'),fileInput=document.getElementById('file'),"
        "prog=document.getElementById('progress'),fill=document.getElementById('barfill'),"
        "label=document.getElementById('plabel');"
        "function put(name,blob,onprogress){return new Promise(function(res,rej){"
        "var x=new XMLHttpRequest();x.open('PUT',dir+(dir.charAt(dir.length-1)=='/'?'':'/')+"
        "encodeURIComponent(name),true);x.upload.onprogress=function(e){"
        "if(e.lengthComputable&&onprogress)onprogress(e.loaded,e.total)};"
        "x.onload=function(){x.status>=200&&x.status<300?res():rej(x.status)};"
        "x.onerror=function(){rej(0)};x.send(blob)})}"
        "function upload(files){if(!files||!files.length)return;prog.style.display='block';"
        "var total=0,done=0,i=0;"
        "for(i=0;i<files.length;i++)total+=files[i].size;"
        "function next(){"
        "if(i>=files.length){label.textContent='Done - reloading...';"
        "setTimeout(function(){location.reload()},600);return}"
        "var f=files[i];i++;"
        "label.textContent='Uploading '+f.name;"
        "put(f.name,f,function(loaded,t){var p=(done+loaded)/total*100;"
        "fill.style.width=p+'%';"
        "label.textContent='Uploading '+f.name+' ('+Math.round(p)+'%)';})"
        ".then(function(){done+=f.size;next()},function(){"
        "label.textContent='Upload failed: '+f.name;setTimeout(next,1200)})}"
        "next()}"
        "fileInput.onchange=function(){upload(fileInput.files);fileInput.value=''};"
        "['dragenter','dragover'].forEach(function(t){document.addEventListener(t,function(e){"
        "e.preventDefault();drop.classList.add('hot')})});"
        "['dragleave','drop'].forEach(function(t){document.addEventListener(t,function(e){"
        "e.preventDefault();drop.classList.remove('hot')})});"
        "document.addEventListener('drop',function(e){if(e.dataTransfer)upload(e.dataTransfer.files)});"
        "</script></body></html>");

    free(entries);
}

/* ------------------------------------------------------------------ */
/* File transfer                                                       */
/* ------------------------------------------------------------------ */

static void serve_file(int fd, const char *full_path, const char *range, bool head_only)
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
        char *dash = strchr(spec, '-');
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

    if (partial) {
        char range_header[128];
        snprintf(range_header, sizeof(range_header),
                 "Content-Range: bytes %lld-%lld/%lld\r\n", start, end, total);
        send_status(fd, 206, "Partial Content", content_type(full_path), end - start + 1,
                    range_header);
    } else {
        send_status(fd, 200, "OK", content_type(full_path), total,
                    "Accept-Ranges: bytes\r\n");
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
    char *query = strpbrk(target, "?#");
    if (query)
        *query = '\0';
    char vpath[PATH_MAX];
    if (!url_decode(target, vpath, sizeof(vpath))) {
        free(headers);
        send_simple(fd, 400, "Bad Request", "Path too long.");
        return;
    }

    char full[PATH_MAX];
    bool resolved = pathutil_resolve(root, vpath, full, sizeof(full));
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
            size_t length = strlen(vpath);
            if (length && vpath[length - 1] != '/') {
                /* Redirect to the canonical trailing-slash form so relative
                 * links inside the listing resolve correctly. */
                text_buffer location = {0};
                buffer_string(&location, "HTTP/1.1 301 Moved Permanently\r\nLocation: ");
                buffer_url_encode(&location, vpath, length);
                buffer_string(&location, "/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                if (location.data) {
                    send_all(fd, location.data, location.length);
                }
                free(location.data);
                free(headers);
                return;
            }
            text_buffer html = {0};
            render_listing(&html, vpath, full);
            if (html.data && !html.failed) {
                char head[320];
                int written = snprintf(head, sizeof(head),
                                       "HTTP/1.1 200 OK\r\n"
                                       "Server: FiiO-Disc-Transmitter/%s\r\n"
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
        serve_file(fd, full, range, head_only);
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