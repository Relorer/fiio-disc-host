#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "soundcloud_http.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#ifdef UPDATES_HAVE_CURL
#include <curl/curl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/stat.h>

#include "power_manager.h"
#endif

#define SC_HTTP_HOST_MAX 256

typedef struct {
    char host[SC_HTTP_HOST_MAX];
    char path[SC_HTTP_MAX_URL];
} sc_url_parts;

const char *sc_http_result_name(sc_http_result result)
{
    switch (result) {
    case SC_HTTP_OK:
        return "ok";
    case SC_HTTP_ERR_ARGUMENT:
        return "argument";
    case SC_HTTP_ERR_INVALID_URL:
        return "invalid_url";
    case SC_HTTP_ERR_FORBIDDEN_URL:
        return "forbidden_url";
    case SC_HTTP_ERR_FORBIDDEN_ADDR:
        return "forbidden_addr";
    case SC_HTTP_ERR_TOO_MANY_REDIRECTS:
        return "too_many_redirects";
    case SC_HTTP_ERR_TIMEOUT:
        return "timeout";
    case SC_HTTP_ERR_TLS:
        return "tls";
    case SC_HTTP_ERR_TRANSPORT:
        return "transport";
    case SC_HTTP_ERR_STATUS:
        return "status";
    case SC_HTTP_ERR_TOO_LARGE:
        return "too_large";
    case SC_HTTP_ERR_ABORTED:
        return "aborted";
    case SC_HTTP_ERR_NO_MEMORY:
        return "no_memory";
    }
    return "unknown";
}

/* ------------------------------------------------------------------ */
/* Address policy                                                       */
/* ------------------------------------------------------------------ */

static bool ipv4_is_public(const unsigned char *b)
{
    unsigned a = b[0];
    unsigned b1 = b[1];
    if (a == 0 || a == 10 || a == 127 || a >= 224)
        return false;
    if (a == 100 && b1 >= 64 && b1 <= 127)
        return false; /* CGNAT */
    if (a == 169 && b1 == 254)
        return false; /* link-local */
    if (a == 172 && b1 >= 16 && b1 <= 31)
        return false;
    if (a == 192 && b1 == 168)
        return false;
    if (a == 192 && b1 == 0 && (b[2] == 0 || b[2] == 2))
        return false; /* IETF protocol / TEST-NET-1 */
    if (a == 198 && (b1 == 18 || b1 == 19))
        return false; /* benchmarking */
    if (a == 198 && b1 == 51 && b[2] == 100)
        return false; /* TEST-NET-2 */
    if (a == 203 && b1 == 0 && b[2] == 113)
        return false; /* TEST-NET-3 */
    return true;
}

static bool ipv6_is_public(const unsigned char b[16])
{
    static const unsigned char zero[12] = {0};
    /* IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d). */
    if (!memcmp(b, zero, 10) && b[10] == 0xff && b[11] == 0xff)
        return ipv4_is_public(b + 12);
    if (!memcmp(b, zero, 12))
        return false; /* unspecified, loopback, IPv4-compatible */
    if (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b &&
        !memcmp(b + 4, zero, 8))
        return ipv4_is_public(b + 12);
    if (b[0] == 0xfe && (b[1] & 0xc0) == 0x80)
        return false; /* link-local */
    if ((b[0] & 0xfe) == 0xfc)
        return false; /* unique local */
    if (b[0] == 0xff)
        return false; /* multicast */
    if (b[0] == 0x01 && b[1] == 0x00 && !memcmp(b + 2, zero, 6))
        return false; /* discard-only */
    if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8)
        return false; /* documentation */
    if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x00)
        return false; /* Teredo */
    /* Global unicast is 2000::/3. */
    return (b[0] & 0xe0) == 0x20;
}

bool sc_http_ip_is_public(const char *ip)
{
    if (!ip || !ip[0])
        return false;
    struct in_addr v4;
    if (inet_pton(AF_INET, ip, &v4) == 1)
        return ipv4_is_public((const unsigned char *)&v4);
    struct in6_addr v6;
    if (inet_pton(AF_INET6, ip, &v6) == 1)
        return ipv6_is_public((const unsigned char *)&v6);
    return false;
}

/* ------------------------------------------------------------------ */
/* URL parsing and allowlist                                           */
/* ------------------------------------------------------------------ */

static bool host_is_valid(const char *host)
{
    size_t len = strlen(host);
    if (len == 0 || len > 253)
        return false;
    size_t label = 0;
    for (size_t i = 0; i <= len; ++i) {
        char c = host[i];
        if (i == len || c == '.') {
            if (label == 0 || label > 63)
                return false;
            if (i > 0 && host[i - 1] == '-')
                return false;
            label = 0;
            continue;
        }
        if (!isalnum((unsigned char)c) && c != '-')
            return false;
        if (label == 0 && c == '-')
            return false;
        label++;
    }
    return true;
}

static sc_http_result parse_url(const char *url, sc_url_parts *parts)
{
    if (!url || !url[0] || strlen(url) >= SC_HTTP_MAX_URL)
        return SC_HTTP_ERR_INVALID_URL;
    for (const unsigned char *p = (const unsigned char *)url; *p; ++p) {
        if (*p <= 0x20 || *p >= 0x7f)
            return SC_HTTP_ERR_INVALID_URL;
        if (*p == '#' || *p == '\\' || *p == '"' || *p == '<' || *p == '>' || *p == '^' ||
            *p == '`' || *p == '{' || *p == '|' || *p == '}')
            return SC_HTTP_ERR_INVALID_URL;
    }
    if (strncasecmp(url, "https://", 8) != 0) {
        const char *sep = strstr(url, "://");
        if (sep && sep > url)
            return SC_HTTP_ERR_FORBIDDEN_URL;
        return SC_HTTP_ERR_INVALID_URL;
    }
    const char *authority = url + 8;
    const char *authority_end = authority;
    while (*authority_end && *authority_end != '/' && *authority_end != '?')
        authority_end++;
    size_t authority_len = (size_t)(authority_end - authority);
    if (authority_len == 0 || authority_len > 300)
        return authority_len == 0 ? SC_HTTP_ERR_INVALID_URL : SC_HTTP_ERR_FORBIDDEN_URL;

    char auth[320];
    memcpy(auth, authority, authority_len);
    auth[authority_len] = '\0';
    if (strchr(auth, '@'))
        return SC_HTTP_ERR_FORBIDDEN_URL; /* userinfo is never allowed */

    char host[SC_HTTP_HOST_MAX];
    if (auth[0] == '[') {
        char *close = strchr(auth, ']');
        if (!close)
            return SC_HTTP_ERR_INVALID_URL;
        if (close[1]) {
            if (close[1] != ':' || strcmp(close + 2, "443") != 0)
                return SC_HTTP_ERR_FORBIDDEN_URL;
        }
        char inner[INET6_ADDRSTRLEN];
        size_t inner_len = (size_t)(close - (auth + 1));
        if (inner_len == 0 || inner_len >= sizeof(inner))
            return SC_HTTP_ERR_INVALID_URL;
        memcpy(inner, auth + 1, inner_len);
        inner[inner_len] = '\0';
        struct in6_addr v6;
        if (inet_pton(AF_INET6, inner, &v6) != 1)
            return SC_HTTP_ERR_INVALID_URL;
        return sc_http_ip_is_public(inner) ? SC_HTTP_ERR_FORBIDDEN_URL : SC_HTTP_ERR_FORBIDDEN_ADDR;
    }
    char *colon = strchr(auth, ':');
    if (colon) {
        if (strchr(colon + 1, ':'))
            return SC_HTTP_ERR_INVALID_URL;
        const char *port = colon + 1;
        if (!port[0])
            return SC_HTTP_ERR_INVALID_URL;
        for (const char *p = port; *p; ++p)
            if (!isdigit((unsigned char)*p))
                return SC_HTTP_ERR_INVALID_URL;
        char *end = NULL;
        long value = strtol(port, &end, 10);
        if (!end || *end || value < 1 || value > 65535)
            return SC_HTTP_ERR_INVALID_URL;
        if (value != 443)
            return SC_HTTP_ERR_FORBIDDEN_URL;
        *colon = '\0';
    }
    if (strlen(auth) >= sizeof(host))
        return SC_HTTP_ERR_INVALID_URL;
    strcpy(host, auth);

    struct in_addr v4;
    if (inet_pton(AF_INET, host, &v4) == 1) {
        return sc_http_ip_is_public(host) ? SC_HTTP_ERR_FORBIDDEN_URL : SC_HTTP_ERR_FORBIDDEN_ADDR;
    }
    if (!host_is_valid(host))
        return SC_HTTP_ERR_INVALID_URL;
    snprintf(parts->host, sizeof(parts->host), "%s", host);

    const char *rest = authority_end;
    const char *path_end = rest;
    if (*rest == '/') {
        while (*path_end && *path_end != '?')
            path_end++;
    }
    size_t path_len = (size_t)(path_end - rest);
    if (path_len == 0) {
        snprintf(parts->path, sizeof(parts->path), "/");
    } else {
        if (path_len >= sizeof(parts->path))
            return SC_HTTP_ERR_INVALID_URL;
        memcpy(parts->path, rest, path_len);
        parts->path[path_len] = '\0';
    }
    if (strstr(parts->path, "//"))
        return SC_HTTP_ERR_INVALID_URL;
    for (const char *p = parts->path; p[0] && p[1] && p[2]; ++p) {
        if (p[0] != '%')
            continue;
        char hi = (char)tolower((unsigned char)p[1]);
        char lo = (char)tolower((unsigned char)p[2]);
        if ((hi == '2' && (lo == 'e' || lo == 'f')) || (hi == '5' && lo == 'c'))
            return SC_HTTP_ERR_INVALID_URL;
    }
    const char *seg = parts->path;
    while (*seg) {
        while (*seg == '/')
            seg++;
        const char *end = seg;
        while (*end && *end != '/')
            end++;
        size_t seg_len = (size_t)(end - seg);
        if ((seg_len == 1 && seg[0] == '.') || (seg_len == 2 && seg[0] == '.' && seg[1] == '.'))
            return SC_HTTP_ERR_INVALID_URL;
        seg = end;
    }
    return SC_HTTP_OK;
}

static bool host_equals(const char *host, const char *expected)
{
    return strcasecmp(host, expected) == 0;
}

static bool has_prefix(const char *text, const char *prefix)
{
    return strncmp(text, prefix, strlen(prefix)) == 0;
}

static bool has_suffix(const char *text, const char *suffix)
{
    size_t text_len = strlen(text);
    size_t suffix_len = strlen(suffix);
    return text_len >= suffix_len && !strcmp(text + text_len - suffix_len, suffix);
}

static bool path_is_track_id(const char *path)
{
    if (!has_prefix(path, "/tracks/"))
        return false;
    const char *id = path + strlen("/tracks/");
    size_t len = strlen(id);
    if (len < 1 || len > 20)
        return false;
    for (size_t i = 0; i < len; ++i)
        if (!isdigit((unsigned char)id[i]))
            return false;
    return true;
}

static bool path_is_playback(const char *path)
{
    if (!strcmp(path, "/") || strlen(path) < 2)
        return false;
    return has_suffix(path, ".m3u8") || has_suffix(path, ".mp4") || has_suffix(path, ".m4s") ||
           has_suffix(path, ".aac");
}

static bool policy_allows(sc_http_purpose purpose, const char *host, const char *path,
                          bool allow_test_hosts)
{
    switch (purpose) {
    case SC_HTTP_PURPOSE_WEB:
        if (!host_equals(host, "soundcloud.com") && !host_equals(host, "www.soundcloud.com"))
            return false;
        return !strcmp(path, "/");
    case SC_HTTP_PURPOSE_API:
        if (!host_equals(host, "api-v2.soundcloud.com"))
            return false;
        if (!strcmp(path, "/search/tracks") || !strcmp(path, "/resolve"))
            return true;
        if (path_is_track_id(path))
            return true;
        return has_prefix(path, "/media/") && path[strlen("/media/")] != '\0';
    case SC_HTTP_PURPOSE_ASSET:
        if (!host_equals(host, "a-v2.sndcdn.com"))
            return false;
        return has_prefix(path, "/assets/") && path[strlen("/assets/")] != '\0';
    case SC_HTTP_PURPOSE_COVER:
        if (!host_equals(host, "i1.sndcdn.com"))
            return false;
        return has_prefix(path, "/artworks-") && path[strlen("/artworks-")] != '\0';
    case SC_HTTP_PURPOSE_PLAYBACK:
        if (!host_equals(host, "playback.media-streaming.soundcloud.cloud") &&
            !(allow_test_hosts &&
              host_equals(host, "playback.media-streaming.soundcloud.test")))
            return false;
        return path_is_playback(path);
    }
    return false;
}

static sc_http_result validate_url(const char *url, sc_http_purpose purpose,
                                   bool allow_test_hosts, sc_url_parts *parts)
{
    sc_http_result res = parse_url(url, parts);
    if (res != SC_HTTP_OK)
        return res;
    if (!policy_allows(purpose, parts->host, parts->path, allow_test_hosts))
        return SC_HTTP_ERR_FORBIDDEN_URL;
    return SC_HTTP_OK;
}

sc_http_result sc_http_validate_url(const char *url, sc_http_purpose purpose,
                                    bool allow_test_hosts)
{
    sc_url_parts parts;
    return validate_url(url, purpose, allow_test_hosts, &parts);
}

static size_t origin_length(const char *url)
{
    const char *after = url + strlen("https://");
    const char *end = strpbrk(after, "/?");
    return end ? (size_t)(end - url) : strlen(url);
}

static sc_http_result copy_string(char *out, size_t out_size, const char *text)
{
    if (strlen(text) >= out_size)
        return SC_HTTP_ERR_INVALID_URL;
    strcpy(out, text);
    return SC_HTTP_OK;
}

/* Resolves a Location header against the current URL without normalizing
 * dot-segments; the next validate_url() rejects them. */
static sc_http_result resolve_redirect(const char *base, const char *location, char *out,
                                       size_t out_size)
{
    if (!location || !location[0])
        return SC_HTTP_ERR_INVALID_URL;
    const char *colon = strchr(location, ':');
    const char *slash = strpbrk(location, "/?");
    bool has_scheme = colon && colon > location && (!slash || colon < slash);
    if (has_scheme)
        return copy_string(out, out_size, location);
    if (location[0] == '/' && location[1] == '/') {
        if (snprintf(out, out_size, "https:%s", location) >= (int)out_size)
            return SC_HTTP_ERR_INVALID_URL;
        return SC_HTTP_OK;
    }
    size_t origin_len = origin_length(base);
    if (location[0] == '/') {
        if (origin_len + strlen(location) >= out_size)
            return SC_HTTP_ERR_INVALID_URL;
        memcpy(out, base, origin_len);
        strcpy(out + origin_len, location);
        return SC_HTTP_OK;
    }
    if (location[0] == '?') {
        const char *question = strchr(base, '?');
        size_t base_len = question ? (size_t)(question - base) : strlen(base);
        if (base_len + strlen(location) >= out_size)
            return SC_HTTP_ERR_INVALID_URL;
        memcpy(out, base, base_len);
        strcpy(out + base_len, location);
        return SC_HTTP_OK;
    }
    const char *question = strchr(base, '?');
    size_t base_len = question ? (size_t)(question - base) : strlen(base);
    size_t dir_len = origin_len;
    if (base_len > origin_len) {
        const char *slash_pos = NULL;
        for (const char *p = base + origin_len; p < base + base_len; ++p)
            if (*p == '/')
                slash_pos = p;
        if (slash_pos)
            dir_len = (size_t)(slash_pos - base) + 1;
    }
    size_t location_len = strlen(location);
    bool needs_slash = dir_len == origin_len && (dir_len == 0 || base[dir_len - 1] != '/');
    if (dir_len + (needs_slash ? 1 : 0) + location_len >= out_size)
        return SC_HTTP_ERR_INVALID_URL;
    memcpy(out, base, dir_len);
    if (needs_slash)
        out[dir_len++] = '/';
    strcpy(out + dir_len, location);
    return SC_HTTP_OK;
}

/* ------------------------------------------------------------------ */
/* Redirect loop, sinks and bounded buffer                              */
/* ------------------------------------------------------------------ */

typedef struct {
    const sc_http_sink *target;
    size_t limit;
    size_t bytes;
    bool too_large;
    bool aborted;
} sc_http_guard;

static int guard_write(void *userdata, const unsigned char *data, size_t len)
{
    sc_http_guard *guard = userdata;
    if (guard->too_large || guard->aborted)
        return 1;
    if (len > guard->limit - guard->bytes) {
        guard->too_large = true;
        return 1;
    }
    if (guard->target && guard->target->write) {
        if (guard->target->write(guard->target->userdata, data, len) != 0) {
            guard->aborted = true;
            return 1;
        }
    }
    guard->bytes += len;
    return 0;
}

#ifdef UPDATES_HAVE_CURL
static sc_http_result curl_perform(void *ctx, const sc_http_request *request, const char *url,
                                   const sc_http_sink *sink, sc_http_transport_response *out);
static const sc_http_transport builtin_transport = {
    .perform = curl_perform,
    .ctx = NULL,
    .allow_test_hosts = false,
    .resolve = NULL,
};
#endif

static _Atomic(const sc_http_transport *) g_default_transport;

void sc_http_set_default_transport(const sc_http_transport *transport)
{
    atomic_store(&g_default_transport, transport);
}

const sc_http_transport *sc_http_default_transport(void)
{
    return atomic_load(&g_default_transport);
}

typedef uint64_t (*sc_http_clock_ms_fn)(void);
static _Atomic(sc_http_clock_ms_fn) g_http_test_clock_ms;

void sc_http_set_clock_for_tests(uint64_t (*clock_ms)(void))
{
    atomic_store(&g_http_test_clock_ms, clock_ms);
}

static uint64_t http_now_ms(void)
{
    sc_http_clock_ms_fn clock_fn = atomic_load(&g_http_test_clock_ms);
    if (clock_fn)
        return clock_fn();
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)now.tv_nsec / 1000000u;
}

sc_http_result sc_http_get(const sc_http_transport *transport, const sc_http_request *request,
                           const sc_http_sink *sink, sc_http_response *response)
{
    sc_http_response local;
    memset(&local, 0, sizeof(local));
    if (response)
        *response = local;
    if (!request || !request->url || !request->url[0] || request->max_bytes == 0)
        return SC_HTTP_ERR_ARGUMENT;
    if (request->has_range &&
        (request->range_length == 0 ||
         request->range_offset > UINT64_MAX - (request->range_length - 1)))
        return SC_HTTP_ERR_ARGUMENT;
    if (sink && !sink->write)
        return SC_HTTP_ERR_ARGUMENT;
    if (!transport)
        transport = sc_http_default_transport();
    if (!transport) {
#ifdef UPDATES_HAVE_CURL
        transport = &builtin_transport;
#else
        return SC_HTTP_ERR_TRANSPORT;
#endif
    }
    if (!transport->perform)
        return SC_HTTP_ERR_ARGUMENT;

    char current[SC_HTTP_MAX_URL];
    if (copy_string(current, sizeof(current), request->url) != SC_HTTP_OK)
        return SC_HTTP_ERR_INVALID_URL;
    long connect_budget_ms = request->connect_timeout_ms > 0
                                 ? request->connect_timeout_ms
                                 : SC_HTTP_DEFAULT_CONNECT_TIMEOUT_MS;
    long transfer_budget_ms = request->transfer_timeout_ms > 0
                                  ? request->transfer_timeout_ms
                                  : SC_HTTP_DEFAULT_TRANSFER_TIMEOUT_MS;
    uint64_t deadline_ms = http_now_ms() + (uint64_t)transfer_budget_ms;
    int redirects = 0;
    for (;;) {
        uint64_t now_ms = http_now_ms();
        if (now_ms >= deadline_ms)
            return SC_HTTP_ERR_TIMEOUT;
        long remaining_ms = (long)(deadline_ms - now_ms);
        sc_http_request hop_request = *request;
        hop_request.connect_timeout_ms =
            connect_budget_ms < remaining_ms ? connect_budget_ms : remaining_ms;
        hop_request.transfer_timeout_ms = remaining_ms;
        sc_url_parts parts;
        sc_http_result check =
            validate_url(current, request->purpose, transport->allow_test_hosts, &parts);
        if (check != SC_HTTP_OK)
            return check;
        if (transport->resolve) {
            char ip[64] = "";
            sc_http_result resolved = transport->resolve(transport->ctx, parts.host, ip, sizeof(ip));
            if (resolved != SC_HTTP_OK)
                return resolved;
            if (!ip[0] || !sc_http_ip_is_public(ip))
                return SC_HTTP_ERR_FORBIDDEN_ADDR;
        }

        sc_http_guard guard = {
            .target = sink,
            .limit = request->max_bytes,
        };
        sc_http_sink guarded = {
            .userdata = &guard,
            .write = guard_write,
        };
        sc_http_transport_response tr;
        memset(&tr, 0, sizeof(tr));
        tr.content_length = -1;
        sc_http_result res =
            transport->perform(transport->ctx, &hop_request, current, &guarded, &tr);
        if (guard.too_large)
            return SC_HTTP_ERR_TOO_LARGE;
        if (guard.aborted)
            return SC_HTTP_ERR_ABORTED;
        if (res != SC_HTTP_OK)
            return res;
        if (tr.bytes != guard.bytes)
            return SC_HTTP_ERR_TRANSPORT;
        if (tr.status < 100 || tr.status > 599)
            return SC_HTTP_ERR_TRANSPORT;
        if ((tr.status < 200 || tr.status >= 300) && guard.bytes != 0)
            return SC_HTTP_ERR_TRANSPORT;

        if (tr.status == 301 || tr.status == 302 || tr.status == 303 || tr.status == 307 ||
            tr.status == 308) {
            if (!tr.location[0]) {
                local.status = tr.status;
                snprintf(local.content_type, sizeof(local.content_type), "%s", tr.content_type);
                snprintf(local.content_range, sizeof(local.content_range), "%s", tr.content_range);
                local.retry_after = tr.retry_after > 0 ? tr.retry_after : 0;
                if (response)
                    *response = local;
                return SC_HTTP_ERR_STATUS;
            }
            if (redirects >= SC_HTTP_MAX_REDIRECTS)
                return SC_HTTP_ERR_TOO_MANY_REDIRECTS;
            char next[SC_HTTP_MAX_URL];
            sc_http_result resolved = resolve_redirect(current, tr.location, next, sizeof(next));
            if (resolved != SC_HTTP_OK)
                return resolved;
            redirects++;
            strcpy(current, next);
            continue;
        }

        local.status = tr.status;
        snprintf(local.content_type, sizeof(local.content_type), "%s", tr.content_type);
        snprintf(local.content_range, sizeof(local.content_range), "%s", tr.content_range);
        local.retry_after = tr.retry_after > 0 ? tr.retry_after : 0;
        local.bytes = guard.bytes;
        if (tr.status < 200 || tr.status >= 300) {
            local.bytes = 0;
            if (response)
                *response = local;
            return SC_HTTP_ERR_STATUS;
        }
        if (tr.content_length >= 0) {
            if ((unsigned long long)tr.content_length > request->max_bytes)
                return SC_HTTP_ERR_TOO_LARGE;
            if ((unsigned long long)tr.content_length != (unsigned long long)guard.bytes)
                return SC_HTTP_ERR_TRANSPORT;
        }
        if (response)
            *response = local;
        return SC_HTTP_OK;
    }
}

/* Returns non-zero to abort (buffer overflow or allocation failure). */
int sc_http_buffer_write(void *userdata, const unsigned char *data, size_t len)
{
    sc_http_buffer *buffer = userdata;
    if (!buffer)
        return 1;
    if (len > buffer->limit - buffer->len)
        return 1;
    size_t need = buffer->len + len + 1; /* trailing NUL */
    if (need > buffer->capacity) {
        size_t capacity = buffer->capacity ? buffer->capacity : 256;
        while (capacity < need) {
            if (capacity > buffer->limit / 2 + 1) {
                capacity = buffer->limit + 1;
                break;
            }
            capacity *= 2;
        }
        if (capacity < need)
            capacity = need;
        unsigned char *grown = realloc(buffer->data, capacity);
        if (!grown)
            return 1;
        buffer->data = grown;
        buffer->capacity = capacity;
    }
    if (len)
        memcpy(buffer->data + buffer->len, data, len);
    buffer->len += len;
    buffer->data[buffer->len] = '\0';
    return 0;
}

void sc_http_buffer_init(sc_http_buffer *buffer, size_t limit)
{
    if (!buffer)
        return;
    memset(buffer, 0, sizeof(*buffer));
    buffer->limit = limit;
}

void sc_http_buffer_free(sc_http_buffer *buffer)
{
    if (!buffer)
        return;
    free(buffer->data);
    memset(buffer, 0, sizeof(*buffer));
}

sc_http_result sc_http_get_text(const sc_http_transport *transport, const sc_http_request *request,
                                char **out_body, size_t *out_len, sc_http_response *response)
{
    if (!out_body || !out_len)
        return SC_HTTP_ERR_ARGUMENT;
    *out_body = NULL;
    *out_len = 0;
    if (!request || request->max_bytes == 0)
        return SC_HTTP_ERR_ARGUMENT;
    sc_http_buffer buffer;
    sc_http_buffer_init(&buffer, request->max_bytes);
    sc_http_sink sink = {
        .userdata = &buffer,
        .write = sc_http_buffer_write,
    };
    sc_http_result res = sc_http_get(transport, request, &sink, response);
    if (res != SC_HTTP_OK) {
        sc_http_buffer_free(&buffer);
        return res;
    }
    if (!buffer.data) {
        buffer.data = malloc(1);
        if (!buffer.data)
            return SC_HTTP_ERR_NO_MEMORY;
        buffer.data[0] = '\0';
    }
    *out_body = (char *)buffer.data;
    *out_len = buffer.len;
    return SC_HTTP_OK;
}

/* ------------------------------------------------------------------ */
/* Built-in libcurl transport (production)                              */
/* ------------------------------------------------------------------ */

#ifdef UPDATES_HAVE_CURL

static pthread_once_t g_sc_curl_once = PTHREAD_ONCE_INIT;

static void sc_curl_global_init(void)
{
    curl_global_init(CURL_GLOBAL_DEFAULT);
}

static void sc_ensure_curl_init(void)
{
    pthread_once(&g_sc_curl_once, sc_curl_global_init);
}

static const char *sc_find_ca_bundle(const char *root, char *buf, size_t buf_size)
{
    struct stat st;
    static const char *const shipped[] = {"fiio-disc-host", "fiio-disc-podcasts"};
    static const char *const system[] = {
        "/apps/fiio-disc-host/ca-certificates.crt",
        "/apps/fiio-disc-podcasts/ca-certificates.crt",
        "/etc/ssl/certs/ca-certificates.crt",
        "/usr/lib/ssl/certs/ca-certificates.crt",
        "/etc/ssl/cert.pem",
    };
    if (root && root[0]) {
        for (unsigned i = 0; i < sizeof(shipped) / sizeof(shipped[0]); ++i) {
            if (snprintf(buf, buf_size, "%s/apps/%s/ca-certificates.crt", root, shipped[i]) <
                    (int)buf_size &&
                stat(buf, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0)
                return buf;
        }
    }
    for (unsigned i = 0; i < sizeof(system) / sizeof(system[0]); ++i) {
        if (snprintf(buf, buf_size, "%s", system[i]) < (int)buf_size && stat(buf, &st) == 0 &&
            S_ISREG(st.st_mode) && st.st_size > 0)
            return buf;
    }
    return NULL;
}

typedef struct {
    int status;
    long long content_length;
    char content_type[128];
    char location[SC_HTTP_MAX_URL];
    char content_range[128];
    long retry_after;
    bool headers_stopped;
    bool header_error;
    bool too_large;
    bool aborted;
    bool forbidden_addr;
    size_t bytes;
    size_t max_bytes;
    const sc_http_sink *sink;
} sc_curl_ctx;

static bool sockaddr_is_public(const struct sockaddr *sa, socklen_t len)
{
    if (!sa)
        return false;
    if (sa->sa_family == AF_INET) {
        if (len < (socklen_t)sizeof(struct sockaddr_in))
            return false;
        const struct sockaddr_in *sin = (const struct sockaddr_in *)sa;
        return ipv4_is_public((const unsigned char *)&sin->sin_addr);
    }
    if (sa->sa_family == AF_INET6) {
        if (len < (socklen_t)sizeof(struct sockaddr_in6))
            return false;
        const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)sa;
        return ipv6_is_public((const unsigned char *)&sin6->sin6_addr);
    }
    return false;
}

static curl_socket_t curl_opensocket_cb(void *clientp, curlsocktype purpose,
                                        struct curl_sockaddr *address)
{
    (void)purpose;
    sc_curl_ctx *ctx = clientp;
    if (!address || (address->family != AF_INET && address->family != AF_INET6) ||
        address->addrlen > (socklen_t)sizeof(struct sockaddr_storage)) {
        ctx->forbidden_addr = true;
        return CURL_SOCKET_BAD;
    }
    struct sockaddr_storage storage;
    memset(&storage, 0, sizeof(storage));
    memcpy(&storage, &address->addr, (size_t)address->addrlen);
    if (!sockaddr_is_public((const struct sockaddr *)&storage, address->addrlen)) {
        ctx->forbidden_addr = true;
        return CURL_SOCKET_BAD;
    }
    return socket(address->family, address->socktype, address->protocol);
}

static bool header_name_is(const char *line, size_t name_len, const char *name)
{
    size_t len = strlen(name);
    return name_len == len && strncasecmp(line, name, len) == 0;
}

static bool parse_unsigned_decimal(const char *text, long long *out)
{
    if (!text || !*text)
        return false;
    long long value = 0;
    for (const char *p = text; *p; ++p) {
        if (!isdigit((unsigned char)*p))
            return false;
        int digit = *p - '0';
        if (value > (LLONG_MAX - digit) / 10)
            return false;
        value = value * 10 + digit;
    }
    *out = value;
    return true;
}

static void trim_header_value(const char *start, const char *end, const char **out_start,
                              size_t *out_len)
{
    while (start < end && (*start == ' ' || *start == '\t'))
        start++;
    while (end > start && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == '\r' ||
                           end[-1] == '\n'))
        end--;
    *out_start = start;
    *out_len = (size_t)(end - start);
}

static size_t curl_header_cb(char *buffer, size_t size, size_t nitems, void *userdata)
{
    sc_curl_ctx *ctx = userdata;
    size_t total = size * nitems;
    if (total == 0)
        return 0;
    if ((total == 2 && buffer[0] == '\r' && buffer[1] == '\n') ||
        (total == 1 && buffer[0] == '\n')) {
        if (ctx->status < 200 || ctx->status >= 300) {
            ctx->headers_stopped = true;
            return 0;
        }
        if (ctx->content_length >= 0 &&
            (unsigned long long)ctx->content_length > ctx->max_bytes) {
            ctx->too_large = true;
            return 0;
        }
        return total;
    }
    if (total >= 5 && !strncasecmp(buffer, "HTTP/", 5)) {
        const char *space = memchr(buffer, ' ', total);
        if (!space) {
            ctx->header_error = true;
            return 0;
        }
        const char *p = space + 1;
        const char *end = buffer + total;
        while (p < end && (*p == ' ' || *p == '\t'))
            p++;
        int status = 0;
        int digits = 0;
        while (p < end && isdigit((unsigned char)*p) && digits < 3) {
            status = status * 10 + (*p - '0');
            p++;
            digits++;
        }
        if (digits != 3 || status < 100 || status > 599) {
            ctx->header_error = true;
            return 0;
        }
        ctx->status = status;
        ctx->content_length = -1;
        ctx->content_type[0] = '\0';
        ctx->location[0] = '\0';
        ctx->content_range[0] = '\0';
        ctx->retry_after = 0;
        return total;
    }
    const char *colon = memchr(buffer, ':', total);
    if (!colon)
        return total;
    size_t name_len = (size_t)(colon - buffer);
    const char *value = NULL;
    size_t value_len = 0;
    trim_header_value(colon + 1, buffer + total, &value, &value_len);
    if (header_name_is(buffer, name_len, "Location")) {
        if (value_len == 0 || value_len >= sizeof(ctx->location)) {
            ctx->header_error = true;
            return 0;
        }
        memcpy(ctx->location, value, value_len);
        ctx->location[value_len] = '\0';
    } else if (header_name_is(buffer, name_len, "Content-Type")) {
        if (value_len >= sizeof(ctx->content_type))
            value_len = sizeof(ctx->content_type) - 1;
        memcpy(ctx->content_type, value, value_len);
        ctx->content_type[value_len] = '\0';
    } else if (header_name_is(buffer, name_len, "Content-Length")) {
        char number[32];
        if (value_len == 0 || value_len >= sizeof(number)) {
            ctx->header_error = true;
            return 0;
        }
        memcpy(number, value, value_len);
        number[value_len] = '\0';
        long long parsed = 0;
        if (!parse_unsigned_decimal(number, &parsed)) {
            ctx->header_error = true;
            return 0;
        }
        ctx->content_length = parsed;
    } else if (header_name_is(buffer, name_len, "Content-Range")) {
        if (value_len >= sizeof(ctx->content_range)) {
            ctx->header_error = true;
            return 0;
        }
        memcpy(ctx->content_range, value, value_len);
        ctx->content_range[value_len] = '\0';
    } else if (header_name_is(buffer, name_len, "Retry-After")) {
        char number[32];
        if (value_len > 0 && value_len < sizeof(number)) {
            memcpy(number, value, value_len);
            number[value_len] = '\0';
            long long parsed = 0;
            if (parse_unsigned_decimal(number, &parsed) && parsed >= 0) {
                ctx->retry_after = parsed > LONG_MAX ? LONG_MAX : (long)parsed;
            }
        }
    }
    return total;
}

static size_t curl_write_cb(char *ptr, size_t size, size_t nmemb, void *userdata)
{
    sc_curl_ctx *ctx = userdata;
    size_t total = size * nmemb;
    if (ctx->status < 200 || ctx->status >= 300)
        return total; /* discard redirect/error bodies */
    if (ctx->too_large || ctx->aborted)
        return 0;
    if (ctx->content_length >= 0 &&
        (unsigned long long)ctx->content_length > ctx->max_bytes) {
        ctx->too_large = true;
        return 0;
    }
    if (total > ctx->max_bytes - ctx->bytes) {
        ctx->too_large = true;
        return 0;
    }
    if (ctx->sink && ctx->sink->write &&
        ctx->sink->write(ctx->sink->userdata, (const unsigned char *)ptr, total) != 0) {
        ctx->aborted = true;
        return 0;
    }
    ctx->bytes += total;
    return total;
}

static bool curl_result_is_tls(CURLcode res)
{
    return res == CURLE_PEER_FAILED_VERIFICATION || res == CURLE_SSL_CERTPROBLEM ||
           res == CURLE_SSL_CONNECT_ERROR || res == CURLE_SSL_CIPHER ||
           res == CURLE_SSL_CACERT_BADFILE || res == CURLE_SSL_ISSUER_ERROR ||
           res == CURLE_SSL_ENGINE_NOTFOUND || res == CURLE_SSL_ENGINE_SETFAILED;
}

static sc_http_result curl_perform(void *unused, const sc_http_request *request, const char *url,
                                   const sc_http_sink *sink, sc_http_transport_response *out)
{
    (void)unused;
    memset(out, 0, sizeof(*out));
    out->content_length = -1;
    char ca_buf[PATH_MAX];
    const char *ca = sc_find_ca_bundle(request->root, ca_buf, sizeof(ca_buf));
    if (!ca)
        return SC_HTTP_ERR_TLS;
    sc_ensure_curl_init();
    CURL *curl = curl_easy_init();
    if (!curl)
        return SC_HTTP_ERR_TRANSPORT;

    sc_curl_ctx ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.content_length = -1;
    ctx.max_bytes = request->max_bytes;
    ctx.sink = sink;
    long connect_ms = request->connect_timeout_ms > 0 ? request->connect_timeout_ms
                                                       : SC_HTTP_DEFAULT_CONNECT_TIMEOUT_MS;
    long transfer_ms = request->transfer_timeout_ms > 0 ? request->transfer_timeout_ms
                                                         : SC_HTTP_DEFAULT_TRANSFER_TIMEOUT_MS;

    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
#if LIBCURL_VERSION_NUM >= 0x075500
    curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "https");
#else
    curl_easy_setopt(curl, CURLOPT_PROTOCOLS, (long)CURLPROTO_HTTPS);
#endif
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L);
    curl_easy_setopt(curl, CURLOPT_CAINFO, ca);
    curl_easy_setopt(curl, CURLOPT_SSLVERSION, (long)CURL_SSLVERSION_TLSv1_2);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, connect_ms);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, transfer_ms);
    curl_easy_setopt(curl, CURLOPT_NETRC, (long)CURL_NETRC_IGNORED);
    curl_easy_setopt(curl, CURLOPT_PROXY, "");
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "fiio-disc-host/soundcloud");
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, curl_header_cb);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &ctx);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_cb);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &ctx);
    curl_easy_setopt(curl, CURLOPT_OPENSOCKETFUNCTION, curl_opensocket_cb);
    curl_easy_setopt(curl, CURLOPT_OPENSOCKETDATA, &ctx);
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 1L);
    char range_buf[64];
    if (request->has_range) {
        snprintf(range_buf, sizeof(range_buf), "%llu-%llu",
                 (unsigned long long)request->range_offset,
                 (unsigned long long)(request->range_offset + request->range_length - 1));
        curl_easy_setopt(curl, CURLOPT_RANGE, range_buf);
    }

    power_network_activity();
    CURLcode res = curl_easy_perform(curl);
    power_network_activity();

    char *primary_ip = NULL;
    if (curl_easy_getinfo(curl, CURLINFO_PRIMARY_IP, &primary_ip) != CURLE_OK)
        primary_ip = NULL;
    if (primary_ip && primary_ip[0] && !sc_http_ip_is_public(primary_ip))
        ctx.forbidden_addr = true;
    long http_code = 0;
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_code);
    if (ctx.status == 0 && http_code > 0)
        ctx.status = (int)http_code;
    curl_easy_cleanup(curl);

    if (ctx.forbidden_addr)
        return SC_HTTP_ERR_FORBIDDEN_ADDR;
    if (ctx.too_large)
        return SC_HTTP_ERR_TOO_LARGE;
    if (ctx.aborted)
        return SC_HTTP_ERR_ABORTED;
    if (ctx.header_error)
        return SC_HTTP_ERR_TRANSPORT;
    bool stopped = ctx.headers_stopped &&
                   (res == CURLE_WRITE_ERROR || res == CURLE_ABORTED_BY_CALLBACK);
    if (res != CURLE_OK && !stopped) {
        if (res == CURLE_OPERATION_TIMEDOUT)
            return SC_HTTP_ERR_TIMEOUT;
        if (curl_result_is_tls(res))
            return SC_HTTP_ERR_TLS;
        return SC_HTTP_ERR_TRANSPORT;
    }
    if (ctx.status < 100 || ctx.status > 599)
        return SC_HTTP_ERR_TRANSPORT;

    out->status = ctx.status;
    out->content_length = ctx.content_length;
    out->retry_after = ctx.retry_after;
    out->bytes = ctx.bytes;
    snprintf(out->content_type, sizeof(out->content_type), "%s", ctx.content_type);
    snprintf(out->location, sizeof(out->location), "%s", ctx.location);
    snprintf(out->content_range, sizeof(out->content_range), "%s", ctx.content_range);
    if (ctx.status >= 200 && ctx.status < 300) {
        if (ctx.content_length >= 0 &&
            (unsigned long long)ctx.content_length != (unsigned long long)ctx.bytes)
            return SC_HTTP_ERR_TRANSPORT;
    }
    return SC_HTTP_OK;
}

#endif /* UPDATES_HAVE_CURL */
