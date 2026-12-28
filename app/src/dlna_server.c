#include "dlna_server.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/sendfile.h>
#include <sys/stat.h>
#include <unistd.h>
#include <time.h>

#include "net_info.h"
#include "pathutil.h"
#include "transfer_stats.h"
#include "power_manager.h"

#define DLNA_SSDP_ADDR "239.255.255.250"
#define DLNA_SSDP_PORT 1900
#define DLNA_UUID      "uuid:4f696946-4469-7363-486f-7374444c4e41"

struct dlna_server {
    char root[PATH_MAX];
    int port;
    int http_fd;
    int ssdp_fd;
    int stop_pipe[2];
    _Atomic int stop;
    int client;
    pthread_mutex_t lock;
    pthread_t http_thread;
    pthread_t ssdp_thread;
};

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} dbuf;

static void db_reserve(dbuf *b, size_t extra)
{
    if (b->len + extra + 1 <= b->cap) return;
    size_t ncap = b->cap ? b->cap * 2 : 1024;
    while (ncap < b->len + extra + 1) ncap *= 2;
    char *nd = realloc(b->data, ncap);
    if (!nd) return;
    b->data = nd;
    b->cap = ncap;
}

static void db_str(dbuf *b, const char *s)
{
    if (!s) return;
    size_t n = strlen(s);
    db_reserve(b, n);
    if (b->len + n + 1 <= b->cap) {
        memcpy(b->data + b->len, s, n);
        b->len += n;
        b->data[b->len] = '\0';
    }
}

static void db_xml(dbuf *b, const char *s)
{
    for (const char *p = s; p && *p; ++p) {
        switch (*p) {
        case '&':  db_str(b, "&amp;"); break;
        case '<':  db_str(b, "&lt;"); break;
        case '>':  db_str(b, "&gt;"); break;
        case '"':  db_str(b, "&quot;"); break;
        case '\'': db_str(b, "&apos;"); break;
        default: {
            char c[2] = {*p, '\0'};
            db_str(b, c);
            break;
        }
        }
    }
}

static void db_url(dbuf *b, const char *s)
{
    static const char hex[] = "0123456789ABCDEF";
    for (const unsigned char *p = (const unsigned char *)s; p && *p; ++p) {
        unsigned char c = *p;
        if (isalnum(c) || c == '/' || c == '-' || c == '_' || c == '.' || c == '~') {
            char t[2] = {(char)c, '\0'};
            db_str(b, t);
        } else {
            char t[4] = {'%', hex[c >> 4], hex[c & 0xF], '\0'};
            db_str(b, t);
        }
    }
}

static void db_printf(dbuf *b, const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    int need = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (need <= 0) return;
    db_reserve(b, (size_t)need);
    if (b->len + (size_t)need + 1 <= b->cap) {
        va_start(ap, fmt);
        vsnprintf(b->data + b->len, (size_t)need + 1, fmt, ap);
        va_end(ap);
        b->len += (size_t)need;
    }
}

static const char *media_mime(const char *name, const char **upnp_class)
{
    const char *dot = strrchr(name, '.');
    if (!dot) return NULL;
    if (!strcasecmp(dot, ".mp3"))  { *upnp_class = "object.item.audioItem.musicTrack"; return "audio/mpeg"; }
    if (!strcasecmp(dot, ".flac")) { *upnp_class = "object.item.audioItem.musicTrack"; return "audio/flac"; }
    if (!strcasecmp(dot, ".wav"))  { *upnp_class = "object.item.audioItem.musicTrack"; return "audio/wav"; }
    if (!strcasecmp(dot, ".m4a"))  { *upnp_class = "object.item.audioItem.musicTrack"; return "audio/mp4"; }
    if (!strcasecmp(dot, ".aac"))  { *upnp_class = "object.item.audioItem.musicTrack"; return "audio/aac"; }
    if (!strcasecmp(dot, ".ogg"))  { *upnp_class = "object.item.audioItem.musicTrack"; return "audio/ogg"; }
    if (!strcasecmp(dot, ".opus")) { *upnp_class = "object.item.audioItem.musicTrack"; return "audio/opus"; }
    if (!strcasecmp(dot, ".mp4") || !strcasecmp(dot, ".m4v")) { *upnp_class = "object.item.videoItem"; return "video/mp4"; }
    if (!strcasecmp(dot, ".mkv"))  { *upnp_class = "object.item.videoItem"; return "video/x-matroska"; }
    if (!strcasecmp(dot, ".avi"))  { *upnp_class = "object.item.videoItem"; return "video/x-msvideo"; }
    if (!strcasecmp(dot, ".mov"))  { *upnp_class = "object.item.videoItem"; return "video/quicktime"; }
    if (!strcasecmp(dot, ".webm")) { *upnp_class = "object.item.videoItem"; return "video/webm"; }
    if (!strcasecmp(dot, ".jpg") || !strcasecmp(dot, ".jpeg")) { *upnp_class = "object.item.imageItem.photo"; return "image/jpeg"; }
    if (!strcasecmp(dot, ".png"))  { *upnp_class = "object.item.imageItem.photo"; return "image/png"; }
    if (!strcasecmp(dot, ".webp")) { *upnp_class = "object.item.imageItem.photo"; return "image/webp"; }
    return NULL;
}

static bool send_all_dlna(int fd, const void *data, size_t len)
{
    const char *p = (const char *)data;
    while (len > 0) {
        ssize_t n = send(fd, p, len, MSG_NOSIGNAL);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            return false;
        }
        p += n;
        len -= (size_t)n;
    }
    return true;
}

static void send_xml_resp(int fd, int status, const char *reason, const char *ctype, const char *body, size_t len)
{
    char hdr[512];
    int hlen = snprintf(hdr, sizeof(hdr),
                        "HTTP/1.1 %d %s\r\n"
                        "Content-Type: %s\r\n"
                        "Content-Length: %zu\r\n"
                        "Connection: close\r\n\r\n",
                        status, reason, ctype, len);
    if (hlen > 0) send_all_dlna(fd, hdr, (size_t)hlen);
    if (len > 0) send_all_dlna(fd, body, len);
}

static bool url_decode_dlna(const char *src, char *out, size_t cap)
{
    size_t o = 0;
    for (const char *p = src; *p && o + 1 < cap; ++p) {
        if (*p == '%' && isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2])) {
            char hex[3] = {p[1], p[2], '\0'};
            out[o++] = (char)strtol(hex, NULL, 16);
            p += 2;
        } else {
            out[o++] = *p;
        }
    }
    out[o] = '\0';
    return true;
}

static void extract_xml_tag(const char *xml, const char *tag, char *out, size_t cap)
{
    out[0] = '\0';
    char open_tag[64], close_tag[64];
    snprintf(open_tag, sizeof(open_tag), "<%s>", tag);
    snprintf(close_tag, sizeof(close_tag), "</%s>", tag);
    const char *s = strstr(xml, open_tag);
    if (!s) return;
    s += strlen(open_tag);
    const char *e = strstr(s, close_tag);
    if (!e) return;
    size_t n = (size_t)(e - s);
    if (n >= cap) n = cap - 1;
    memcpy(out, s, n);
    out[n] = '\0';
}

static void get_local_ip(char *out, size_t cap)
{
    out[0] = '\0';
    if (!net_info_ipv4(out, cap, NULL, 0) || !out[0])
        snprintf(out, cap, "127.0.0.1");
}

static void build_didl_browse(struct dlna_server *srv, const char *object_id,
                              const char *local_ip, dbuf *didl, int *out_count, int *out_total,
                              bool metadata, unsigned long start, unsigned long limit)
{
    *out_count = 0;
    *out_total = 0;
    db_str(didl, "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" "
                 "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" "
                 "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">");

    char rel[PATH_MAX], selected[256] = "";
    if (!object_id || !*object_id || strcmp(object_id, "0") == 0) {
        rel[0] = '\0';
    } else if (strncmp(object_id, "dir:", 4) == 0) {
        url_decode_dlna(object_id + 4, rel, sizeof(rel));
    } else if (metadata && !strncmp(object_id, "file:", 5)) {
        url_decode_dlna(object_id + 5, rel, sizeof(rel));
    } else {
        db_str(didl, "</DIDL-Lite>");
        return;
    }

    if (metadata) {
        if (!rel[0]) {
            db_str(didl, "<container id=\"0\" parentID=\"-1\" restricted=\"1\">"
                         "<dc:title>FiiO Disc Host</dc:title>"
                         "<upnp:class>object.container</upnp:class></container></DIDL-Lite>");
            *out_count = *out_total = 1;
            return;
        }
        char *slash = strrchr(rel, '/');
        const char *leaf = slash ? slash + 1 : rel;
        if (strlen(leaf) >= sizeof(selected)) {
            db_str(didl, "</DIDL-Lite>");
            return;
        }
        strcpy(selected, leaf);
        if (slash) *slash = 0;
        else rel[0] = 0;
    }
    char full_dir[PATH_MAX];
    if (!pathutil_resolve(srv->root, rel[0] ? rel : "/", full_dir, sizeof(full_dir))) {
        db_str(didl, "</DIDL-Lite>");
        return;
    }

    DIR *d = opendir(full_dir);
    if (!d) {
        db_str(didl, "</DIDL-Lite>");
        return;
    }

    dbuf parent = {0};
    db_str(&parent, rel[0] ? "dir:" : "0");
    if (rel[0]) db_url(&parent, rel);
    const char *parent_id = parent.data ? parent.data : "0";
    struct dirent *de;
    while (!srv->stop && (de = readdir(d)) != NULL) {
        if (metadata && strcmp(selected, de->d_name)) continue;
        if (de->d_name[0] == '.') continue;
        if (strcmp(de->d_name, "System Volume Information") == 0) continue;
        char entry_rel[PATH_MAX + 256];
        if (rel[0]) snprintf(entry_rel, sizeof(entry_rel), "%s/%s", rel, de->d_name);
        else snprintf(entry_rel, sizeof(entry_rel), "%s", de->d_name);

        char entry_full[PATH_MAX + 256];
        snprintf(entry_full, sizeof(entry_full), "%s/%s", full_dir, de->d_name);
        struct stat st;
        if (lstat(entry_full, &st) != 0) continue;
        const char *uclass = NULL;
        const char *mime = S_ISREG(st.st_mode) ? media_mime(de->d_name, &uclass) : NULL;
        if (!S_ISDIR(st.st_mode) && !mime) continue;
        unsigned long index = (unsigned long)(*out_total)++;
        if (!metadata && (index < start || (limit && index - start >= limit))) continue;

        if (S_ISDIR(st.st_mode)) {
            db_str(didl, "<container id=\"dir:");
            db_url(didl, entry_rel);
            db_str(didl, "\" parentID=\"");
            db_xml(didl, parent_id);
            db_str(didl, "\" restricted=\"1\">");
            db_str(didl, "<dc:title>");
            db_xml(didl, de->d_name);
            db_str(didl, "</dc:title><upnp:class>object.container.storageFolder</upnp:class></container>");
            (*out_count)++;
        } else if (S_ISREG(st.st_mode)) {
            db_str(didl, "<item id=\"file:");
            db_url(didl, entry_rel);
            db_str(didl, "\" parentID=\"");
            db_xml(didl, parent_id);
            db_str(didl, "\" restricted=\"1\">");
            db_str(didl, "<dc:title>");
            db_xml(didl, de->d_name);
            db_printf(didl, "</dc:title><upnp:class>%s</upnp:class>", uclass);
            db_printf(didl, "<res protocolInfo=\"http-get:*:%s:*\" size=\"%lld\">http://%s:%d/dlna/media/",
                      mime, (long long)st.st_size, local_ip, srv->port);
            db_url(didl, entry_rel);
            db_str(didl, "</res></item>");
            (*out_count)++;
        }
    }
    free(parent.data);
    closedir(d);
    db_str(didl, "</DIDL-Lite>");
}

static void handle_dlna_client(struct dlna_server *srv, int fd)
{
    char req[8192];
    size_t got = 0;
    for (;;) {
        ssize_t n = recv(fd, req + got, sizeof(req) - 1 - got, 0);
        if (n <= 0) return;
        got += (size_t)n;
        req[got] = '\0';
        char *end = strstr(req, "\r\n\r\n");
        if (!end) continue;
        const char *cl = strcasestr(req, "\r\nContent-Length:");
        if (!cl || cl >= end || strtoul(cl + 17, NULL, 10) <= got - (size_t)(end + 4 - req))
            break;
    }

    char method[16] = {0}, target[1024] = {0};
    if (sscanf(req, "%15s %1023s", method, target) != 2) return;
    power_network_activity();

    char ip[64];
    get_local_ip(ip, sizeof(ip));

    if (strcmp(target, "/dlna/desc.xml") == 0) {
        dbuf b = {0};
        db_printf(&b,
                  "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
                  "<root xmlns=\"urn:schemas-upnp-org:device-1-0\">"
                  "<specVersion><major>1</major><minor>0</minor></specVersion>"
                  "<device>"
                  "<deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>"
                  "<friendlyName>FiiO Disc Host</friendlyName>"
                  "<manufacturer>FiiO</manufacturer>"
                  "<modelName>Disc Host</modelName>"
                  "<UDN>%s</UDN>"
                  "<serviceList>"
                  "<service>"
                  "<serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType>"
                  "<serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>"
                  "<SCPDURL>/dlna/cds.xml</SCPDURL>"
                  "<controlURL>/dlna/control/cds</controlURL>"
                  "<eventSubURL>/dlna/event/cds</eventSubURL>"
                  "</service>"
                  "<service>"
                  "<serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>"
                  "<serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>"
                  "<SCPDURL>/dlna/cms.xml</SCPDURL>"
                  "<controlURL>/dlna/control/cms</controlURL>"
                  "<eventSubURL>/dlna/event/cms</eventSubURL>"
                  "</service>"
                  "</serviceList>"
                  "</device></root>",
                  DLNA_UUID);
        send_xml_resp(fd, 200, "OK", "text/xml; charset=\"utf-8\"", b.data, b.len);
        free(b.data);
        return;
    }

    if (strcmp(target, "/dlna/cds.xml") == 0) {
        static const char cds_xml[] =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
            "<scpd xmlns=\"urn:schemas-upnp-org:service-1-0\">"
            "<specVersion><major>1</major><minor>0</minor></specVersion>"
            "<actionList><action><name>Browse</name></action></actionList>"
            "<serviceStateTable/>"
            "</scpd>";
        send_xml_resp(fd, 200, "OK", "text/xml; charset=\"utf-8\"", cds_xml, sizeof(cds_xml) - 1);
        return;
    }

    if (strcmp(target, "/dlna/cms.xml") == 0) {
        static const char cms_xml[] =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
            "<scpd xmlns=\"urn:schemas-upnp-org:service-1-0\">"
            "<specVersion><major>1</major><minor>0</minor></specVersion>"
            "<actionList><action><name>GetProtocolInfo</name></action></actionList>"
            "<serviceStateTable/>"
            "</scpd>";
        send_xml_resp(fd, 200, "OK", "text/xml; charset=\"utf-8\"", cms_xml, sizeof(cms_xml) - 1);
        return;
    }

    if (strcmp(target, "/dlna/control/cds") == 0 && strcmp(method, "POST") == 0) {
        const char *body = strstr(req, "\r\n\r\n");
        char obj_id[4096] = "0", flag[32] = "", start[24] = "", limit[24] = "";
        if (body) {
            extract_xml_tag(body + 4, "ObjectID", obj_id, sizeof(obj_id));
            extract_xml_tag(body + 4, "BrowseFlag", flag, sizeof(flag));
            extract_xml_tag(body + 4, "StartingIndex", start, sizeof(start));
            extract_xml_tag(body + 4, "RequestedCount", limit, sizeof(limit));
        }
        dbuf didl = {0}, soap = {0};
        int cnt = 0, total = 0;
        build_didl_browse(srv, obj_id, ip, &didl, &cnt, &total,
                          !strcmp(flag, "BrowseMetadata"), strtoul(start, NULL, 10),
                          strtoul(limit, NULL, 10));
        db_str(&soap,
               "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
               "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" "
               "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">"
               "<s:Body><u:BrowseResponse xmlns:u=\"urn:schemas-upnp-org:service:ContentDirectory:1\">"
               "<Result>");
        db_xml(&soap, didl.data ? didl.data : "");
        db_printf(&soap,
                  "</Result><NumberReturned>%d</NumberReturned>"
                  "<TotalMatches>%d</TotalMatches><UpdateID>1</UpdateID>"
                  "</u:BrowseResponse></s:Body></s:Envelope>",
                  cnt, total);
        send_xml_resp(fd, 200, "OK", "text/xml; charset=\"utf-8\"", soap.data, soap.len);
        free(didl.data);
        free(soap.data);
        return;
    }

    if (strcmp(target, "/dlna/control/cms") == 0 && strcmp(method, "POST") == 0) {
        static const char soap[] =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" "
            "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">"
            "<s:Body><u:GetProtocolInfoResponse xmlns:u=\"urn:schemas-upnp-org:service:ConnectionManager:1\">"
            "<Source>http-get:*:audio/*:*,http-get:*:video/*:*,http-get:*:image/*:*</Source>"
            "<Sink/></u:GetProtocolInfoResponse></s:Body></s:Envelope>";
        send_xml_resp(fd, 200, "OK", "text/xml; charset=\"utf-8\"", soap, sizeof(soap) - 1);
        return;
    }

    if (strncmp(target, "/dlna/media/", 12) == 0 &&
        (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
        char decoded[PATH_MAX], full[PATH_MAX];
        url_decode_dlna(target + 12, decoded, sizeof(decoded));
        const char *media_class;
        if (!media_mime(decoded, &media_class) || decoded[0] == '.' || strstr(decoded, "/.") ||
            !pathutil_resolve(srv->root, decoded, full, sizeof(full))) {
            send_xml_resp(fd, 403, "Forbidden", "text/plain", "Forbidden", 9);
            return;
        }
        int f = open(full, O_RDONLY);
        if (f < 0) {
            send_xml_resp(fd, 404, "Not Found", "text/plain", "Not found", 9);
            return;
        }
        struct stat st;
        if (fstat(f, &st) != 0 || !S_ISREG(st.st_mode)) {
            close(f);
            send_xml_resp(fd, 404, "Not Found", "text/plain", "Not found", 9);
            return;
        }
        long long total = (long long)st.st_size;
        long long start = 0, end = total > 0 ? total - 1 : 0;
        bool partial = false;
        const char *rh = strcasestr(req, "\r\nRange: bytes=");
        if (rh) {
            rh += strlen("\r\nRange: bytes=");
            long long r0 = 0, r1 = -1;
            if (sscanf(rh, "%lld-%lld", &r0, &r1) >= 1 && r0 >= 0 && r0 < total) {
                start = r0;
                end = (r1 >= r0 && r1 < total) ? r1 : total - 1;
                partial = true;
            }
        }
        const char *uclass = NULL;
        const char *mime = media_mime(decoded, &uclass);
        if (!mime) mime = "application/octet-stream";
        long long length = total > 0 ? (end - start + 1) : 0;
        char hdr[512];
        int hlen;
        if (partial) {
            hlen = snprintf(hdr, sizeof(hdr),
                            "HTTP/1.1 206 Partial Content\r\n"
                            "Content-Type: %s\r\n"
                            "Content-Range: bytes %lld-%lld/%lld\r\n"
                            "Content-Length: %lld\r\n"
                            "Accept-Ranges: bytes\r\n"
                            "Connection: close\r\n\r\n",
                            mime, start, end, total, length);
        } else {
            hlen = snprintf(hdr, sizeof(hdr),
                            "HTTP/1.1 200 OK\r\n"
                            "Content-Type: %s\r\n"
                            "Content-Length: %lld\r\n"
                            "Accept-Ranges: bytes\r\n"
                            "Connection: close\r\n\r\n",
                            mime, length);
        }
        if (hlen > 0) send_all_dlna(fd, hdr, (size_t)hlen);
        if (strcmp(method, "GET") == 0 && length > 0) {
            off_t offset = (off_t)start;
            bool buffered = false;
            char buf[32768];
            long long rem = length;
            while (rem > 0 && !srv->stop) {
                ssize_t n;
                if (!buffered) {
                    n = sendfile(fd, f, &offset, rem > 262144 ? 262144 : (size_t)rem);
                    if (n < 0 && (errno == EINVAL || errno == ENOSYS || errno == EOPNOTSUPP)) {
                        buffered = true;
                        continue;
                    }
                } else {
                    size_t want = rem > (long long)sizeof(buf) ? sizeof(buf) : (size_t)rem;
                    n = pread(f, buf, want, offset);
                    if (n > 0 && !send_all_dlna(fd, buf, (size_t)n)) break;
                    if (n > 0) offset += n;
                }
                if (n < 0 && errno == EINTR) continue;
                if (n <= 0) break;
                power_network_activity();
                transfer_stats_add_download((uint64_t)n);
                rem -= n;
            }
        }
        close(f);
        return;
    }

    send_xml_resp(fd, 404, "Not Found", "text/plain", "Not found", 9);
}

static void *dlna_http_loop(void *arg)
{
    struct dlna_server *srv = (struct dlna_server *)arg;
    while (!srv->stop) {
        struct pollfd pfd = {.fd = srv->http_fd, .events = POLLIN};
        if (poll(&pfd, 1, -1) <= 0 || srv->stop) continue;
        int cfd = accept(srv->http_fd, NULL, NULL);
        if (cfd < 0) continue;
        struct timeval timeout = { .tv_sec = 5 };
        setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
        setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
        pthread_mutex_lock(&srv->lock);
        srv->client = cfd;
        pthread_mutex_unlock(&srv->lock);
        if (!srv->stop) handle_dlna_client(srv, cfd);
        pthread_mutex_lock(&srv->lock);
        srv->client = -1;
        pthread_mutex_unlock(&srv->lock);
        close(cfd);
    }
    return NULL;
}

static void *dlna_ssdp_loop(void *arg)
{
    struct dlna_server *srv = (struct dlna_server *)arg;
    char ip[64], buf[2048];
    struct sockaddr_in mcast;
    memset(&mcast, 0, sizeof(mcast));
    mcast.sin_family = AF_INET;
    mcast.sin_port = htons(DLNA_SSDP_PORT);
    inet_pton(AF_INET, DLNA_SSDP_ADDR, &mcast.sin_addr);

    static const char *targets[] = {
        "upnp:rootdevice", DLNA_UUID, "urn:schemas-upnp-org:device:MediaServer:1",
        "urn:schemas-upnp-org:service:ContentDirectory:1",
        "urn:schemas-upnp-org:service:ConnectionManager:1"
    };
    time_t next_announce = 0;
    for (;;) {
        bool goodbye = srv->stop;
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        bool announce = goodbye || now.tv_sec >= next_announce;
        struct sockaddr_in dest = mcast;
        const char *search = "ssdp:all";
        if (!announce) {
            struct pollfd fds[] = {
                {.fd = srv->ssdp_fd, .events = POLLIN},
                {.fd = srv->stop_pipe[0], .events = POLLIN}
            };
            int wait_ms = (next_announce - now.tv_sec) * 1000 - now.tv_nsec / 1000000;
            if (poll(fds, 2, wait_ms) <= 0 || srv->stop) continue;
            socklen_t len = sizeof(dest);
            ssize_t n = recvfrom(srv->ssdp_fd, buf, sizeof(buf)-1, 0, (struct sockaddr *)&dest, &len);
            if (n <= 0) continue;
            buf[n] = 0;
            if (strncmp(buf, "M-SEARCH", 8)) continue;
            search = strcasestr(buf, "\r\nST:");
            if (!search) continue;
            search += 5;
            while (*search == ' ' || *search == '\t') search++;
            buf[(search - buf) + strcspn(search, "\r\n")] = 0;
        } else {
            next_announce = now.tv_sec + 60;
        }
        get_local_ip(ip, sizeof(ip));
        for (size_t i = 0; i < sizeof(targets)/sizeof(targets[0]); ++i) {
            const char *target = targets[i];
            if (strcasecmp(search, "ssdp:all") && strcasecmp(search, target)) continue;
            char response[768];
            int len = snprintf(response, sizeof(response),
                "%s%sCACHE-CONTROL: max-age=120\r\n"
                "LOCATION: http://%s:%d/dlna/desc.xml\r\n"
                "SERVER: Linux/4.4 UPnP/1.0 DiscHost/1.0\r\n"
                "%s: %s\r\nUSN: " DLNA_UUID "%s%s\r\n\r\n",
                announce ? "NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n" : "HTTP/1.1 200 OK\r\nEXT:\r\n",
                !announce ? "" : goodbye ? "NTS: ssdp:byebye\r\n" : "NTS: ssdp:alive\r\n",
                ip, srv->port, announce ? "NT" : "ST", target,
                i == 1 ? "" : "::", i == 1 ? "" : target);
            if (len > 0 && (size_t)len < sizeof(response))
                (void)sendto(srv->ssdp_fd, response, (size_t)len, 0, (struct sockaddr *)&dest, sizeof(dest));
        }
        if (goodbye) break;
    }
    return NULL;
}

dlna_server *dlna_server_start(const char *root, int http_port, char *error, size_t error_size)
{
    if (error && error_size) error[0] = '\0';
    struct dlna_server *srv = calloc(1, sizeof(*srv));
    if (!srv) return NULL;
    snprintf(srv->root, sizeof(srv->root), "%s", root);
    srv->port = http_port > 0 ? http_port : 8200;
    pthread_mutex_init(&srv->lock, NULL);

    srv->http_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (srv->http_fd < 0) {
        if (error && error_size) snprintf(error, error_size, "DLNA socket failed");
        free(srv);
        return NULL;
    }
    int yes = 1;
    setsockopt(srv->http_fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)srv->port);
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(srv->http_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(srv->http_fd, 8) != 0) {
        if (error && error_size) snprintf(error, error_size, "DLNA bind :%d failed", srv->port);
        close(srv->http_fd);
        free(srv);
        return NULL;
    }

    srv->ssdp_fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (srv->ssdp_fd >= 0) {
        setsockopt(srv->ssdp_fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
        struct sockaddr_in saddr;
        memset(&saddr, 0, sizeof(saddr));
        saddr.sin_family = AF_INET;
        saddr.sin_port = htons(DLNA_SSDP_PORT);
        saddr.sin_addr.s_addr = htonl(INADDR_ANY);
        if (bind(srv->ssdp_fd, (struct sockaddr *)&saddr, sizeof(saddr)) == 0) {
            struct ip_mreq mreq;
            memset(&mreq, 0, sizeof(mreq));
            inet_pton(AF_INET, DLNA_SSDP_ADDR, &mreq.imr_multiaddr);
            mreq.imr_interface.s_addr = htonl(INADDR_ANY);
            if (setsockopt(srv->ssdp_fd, IPPROTO_IP, IP_ADD_MEMBERSHIP, &mreq, sizeof(mreq))) {
                close(srv->ssdp_fd);
                srv->ssdp_fd = -1;
            }
        } else {
            close(srv->ssdp_fd);
            srv->ssdp_fd = -1;
        }
    }

    srv->client = -1;
    srv->stop_pipe[0] = -1;
    if (srv->ssdp_fd < 0 || pipe2(srv->stop_pipe, O_CLOEXEC) ||
        pthread_create(&srv->http_thread, NULL, dlna_http_loop, srv)) {
        if (error && error_size) snprintf(error, error_size, "DLNA discovery unavailable");
        if (srv->stop_pipe[0] >= 0) {
            close(srv->stop_pipe[0]);
            close(srv->stop_pipe[1]);
        }
        if (srv->ssdp_fd >= 0) close(srv->ssdp_fd);
        close(srv->http_fd);
        pthread_mutex_destroy(&srv->lock);
        free(srv);
        return NULL;
    }
    if (pthread_create(&srv->ssdp_thread, NULL, dlna_ssdp_loop, srv)) {
        close(srv->ssdp_fd);
        srv->ssdp_fd = -1;
        dlna_server_stop(srv);
        return NULL;
    }
    return srv;
}

void dlna_server_stop(dlna_server *srv)
{
    if (!srv) return;
    pthread_mutex_lock(&srv->lock);
    srv->stop = 1;
    if (srv->client >= 0) shutdown(srv->client, SHUT_RDWR);
    pthread_mutex_unlock(&srv->lock);
    close(srv->stop_pipe[1]);
    shutdown(srv->http_fd, SHUT_RDWR);
    pthread_join(srv->http_thread, NULL);
    if (srv->ssdp_fd >= 0) {
        pthread_join(srv->ssdp_thread, NULL);
        close(srv->ssdp_fd);
    }
    close(srv->stop_pipe[0]);
    close(srv->http_fd);
    pthread_mutex_destroy(&srv->lock);
    free(srv);
}
