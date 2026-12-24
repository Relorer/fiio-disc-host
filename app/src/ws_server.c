/* Minimal RFC6455 gateway socket for the web UI (see ws_server.h).
 *
 * Only the connect handshake is answered; the card library and the audio
 * live in the browser. One owner socket at a time, like the reference
 * gateway: a second upgrade attempt gets HTTP 409. */
#include "ws_server.h"

#include <errno.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>

/* ------------------------------------------------------------------ SHA-1 */

typedef struct {
    uint32_t h[5];
    uint64_t length;      /* bytes fed so far */
    unsigned char block[64];
    size_t fill;
} sha1_ctx;

static uint32_t rol(uint32_t value, int bits)
{
    return (value << bits) | (value >> (32 - bits));
}

static void sha1_block(sha1_ctx *ctx, const unsigned char *p)
{
    uint32_t w[80];
    for (int i = 0; i < 16; ++i)
        w[i] = ((uint32_t)p[i * 4] << 24) | ((uint32_t)p[i * 4 + 1] << 16) |
               ((uint32_t)p[i * 4 + 2] << 8) | p[i * 4 + 3];
    for (int i = 16; i < 80; ++i)
        w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = ctx->h[0], b = ctx->h[1], c = ctx->h[2], d = ctx->h[3], e = ctx->h[4];
    for (int i = 0; i < 80; ++i) {
        uint32_t f, k;
        if (i < 20) {
            f = (b & c) | (~b & d);
            k = 0x5a827999;
        } else if (i < 40) {
            f = b ^ c ^ d;
            k = 0x6ed9eba1;
        } else if (i < 60) {
            f = (b & c) | (b & d) | (c & d);
            k = 0x8f1bbcdc;
        } else {
            f = b ^ c ^ d;
            k = 0xca62c1d6;
        }
        uint32_t temp = rol(a, 5) + f + e + k + w[i];
        e = d;
        d = c;
        c = rol(b, 30);
        b = a;
        a = temp;
    }
    ctx->h[0] += a;
    ctx->h[1] += b;
    ctx->h[2] += c;
    ctx->h[3] += d;
    ctx->h[4] += e;
}

static void sha1_init(sha1_ctx *ctx)
{
    ctx->h[0] = 0x67452301;
    ctx->h[1] = 0xefcdab89;
    ctx->h[2] = 0x98badcfe;
    ctx->h[3] = 0x10325476;
    ctx->h[4] = 0xc3d2e1f0;
    ctx->length = 0;
    ctx->fill = 0;
}

static void sha1_update(sha1_ctx *ctx, const unsigned char *data, size_t len)
{
    ctx->length += len;
    while (len) {
        size_t want = 64 - ctx->fill;
        if (want > len)
            want = len;
        memcpy(ctx->block + ctx->fill, data, want);
        ctx->fill += want;
        data += want;
        len -= want;
        if (ctx->fill == 64) {
            sha1_block(ctx, ctx->block);
            ctx->fill = 0;
        }
    }
}

static void sha1_final(sha1_ctx *ctx, unsigned char out[20])
{
    uint64_t bits = ctx->length * 8;
    unsigned char pad = 0x80;
    sha1_update(ctx, &pad, 1);
    unsigned char zero = 0;
    while (ctx->fill != 56)
        sha1_update(ctx, &zero, 1);
    unsigned char tail[8];
    for (int i = 0; i < 8; ++i)
        tail[i] = (unsigned char)(bits >> (56 - i * 8));
    sha1_update(ctx, tail, 8);
    for (int i = 0; i < 5; ++i) {
        out[i * 4] = (unsigned char)(ctx->h[i] >> 24);
        out[i * 4 + 1] = (unsigned char)(ctx->h[i] >> 16);
        out[i * 4 + 2] = (unsigned char)(ctx->h[i] >> 8);
        out[i * 4 + 3] = (unsigned char)ctx->h[i];
    }
}

/* ---------------------------------------------------------------- base64 */

static const char B64[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void base64(const unsigned char *data, size_t len, char *out)
{
    size_t o = 0;
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = (uint32_t)data[i] << 16;
        if (i + 1 < len)
            v |= (uint32_t)data[i + 1] << 8;
        if (i + 2 < len)
            v |= data[i + 2];
        out[o++] = B64[(v >> 18) & 63];
        out[o++] = B64[(v >> 12) & 63];
        out[o++] = i + 1 < len ? B64[(v >> 6) & 63] : '=';
        out[o++] = i + 2 < len ? B64[v & 63] : '=';
    }
    out[o] = '\0';
}

/* ------------------------------------------------------------ socket I/O */

static int read_exact(int fd, void *buffer, size_t len)
{
    unsigned char *p = buffer;
    while (len) {
        ssize_t got = recv(fd, p, len, 0);
        if (got == 0)
            return -1; /* peer closed */
        if (got < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        p += (size_t)got;
        len -= (size_t)got;
    }
    return 0;
}

static int write_all(int fd, const void *buffer, size_t len)
{
    const unsigned char *p = buffer;
    while (len) {
        ssize_t sent = send(fd, p, len, 0);
        if (sent < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        p += (size_t)sent;
        len -= (size_t)sent;
    }
    return 0;
}

/* Text frame, unmasked like every server-to-client frame. */
static int ws_send_text(int fd, const char *payload, size_t len)
{
    unsigned char head[10];
    size_t head_len = 2;
    head[0] = 0x81; /* FIN + text */
    if (len < 126) {
        head[1] = (unsigned char)len;
    } else if (len < 65536) {
        head[1] = 126;
        head[2] = (unsigned char)(len >> 8);
        head[3] = (unsigned char)len;
        head_len = 4;
    } else {
        head[1] = 127;
        for (int i = 0; i < 8; ++i)
            head[2 + i] = (unsigned char)(len >> (56 - i * 8));
        head_len = 10;
    }
    if (write_all(fd, head, head_len) != 0)
        return -1;
    return write_all(fd, payload, len);
}

/* One gateway record: 4 lowercase hex tag digits + 4 uppercase hex length
 * digits (the header included) + payload. */
static int ws_send_record(int fd, const char *tag, const char *payload)
{
    char frame[512];
    int length = 8 + (payload ? (int)strlen(payload) : 0);
    snprintf(frame, sizeof(frame), "%s%04X%s", tag, length, payload ? payload : "");
    return ws_send_text(fd, frame, strlen(frame));
}

static int hex_digit(char c)
{
    if (c >= '0' && c <= '9')
        return c - '0';
    if (c >= 'a' && c <= 'f')
        return c - 'a' + 10;
    if (c >= 'A' && c <= 'F')
        return c - 'A' + 10;
    return -1;
}

/* The handshake answers; everything else (token:, request:, unknown reads)
 * is ignored — the reference gateway leaves unanswered reads to retire
 * sessions the client itself started, and we start none. */
static void ws_handle_record(int fd, const char *message, size_t length)
{
    if (length < 8)
        return;
    for (int i = 0; i < 8; ++i)
        if (hex_digit(message[i]) < 0)
            return; /* not a record: control frame or junk */
    int total = 0;
    for (int i = 4; i < 8; ++i)
        total = total * 16 + hex_digit(message[i]);
    if (total < 8 || total > 65535 || (size_t)total > length + 8)
        return;
    char tag[5] = {message[0], message[1], message[2], message[3], '\0'};
    if (!strcmp(tag, "0599"))
        ws_send_record(fd, "a599", "0001");
    else if (!strcmp(tag, "0501"))
        ws_send_record(fd, "a501", "{\"soc_version\":1,\"currentVolume\":60}");
    else if (!strcmp(tag, "0105"))
        ws_send_record(fd, "a102", "0000");
    else if (!strcmp(tag, "0202"))
        ws_send_record(fd, "a202", "");
}

/* ------------------------------------------------------------ the socket */

static pthread_mutex_t owner_lock = PTHREAD_MUTEX_INITIALIZER;
static int owner_fd = -1;

static const char *header_lookup(const char *headers, const char *name)
{
    size_t name_len = strlen(name);
    const char *line = headers;
    while (*line) {
        const char *end = strchr(line, '\r');
        if (!end)
            end = line + strlen(line);
        if ((size_t)(end - line) > name_len + 1 &&
            strncasecmp(line, name, name_len) == 0 && line[name_len] == ':') {
            const char *value = line + name_len + 1;
            while (*value == ' ' || *value == '\t')
                ++value;
            return value;
        }
        line = *end ? end + 2 : end;
    }
    return NULL;
}

/* Case-insensitive match of a header value against a token, cutting the
 * value at the end of its header line and trimming trailing blanks. */
static bool value_equals(const char *value, const char *token)
{
    size_t length = strcspn(value, "\r\n");
    while (length && (value[length - 1] == ' ' || value[length - 1] == '\t'))
        --length;
    return strlen(token) == length && strncasecmp(value, token, length) == 0;
}

void ws_handle_upgrade(int fd, const char *request_headers)
{
    const char *key = header_lookup(request_headers, "Sec-WebSocket-Key");
    const char *upgrade = header_lookup(request_headers, "Upgrade");
    if (!key || !upgrade || !value_equals(upgrade, "websocket")) {
        const char *bad = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n"
                          "Connection: close\r\n\r\n";
        write_all(fd, bad, strlen(bad));
        return;
    }
    pthread_mutex_lock(&owner_lock);
    if (owner_fd != -1) {
        pthread_mutex_unlock(&owner_lock);
        const char *busy = "HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n"
                           "Connection: close\r\n\r\n";
        write_all(fd, busy, strlen(busy));
        return;
    }
    owner_fd = fd;
    pthread_mutex_unlock(&owner_lock);

    char accept_source[128];
    snprintf(accept_source, sizeof(accept_source),
             "%.*s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", (int)strcspn(key, "\r\n"), key);
    unsigned char digest[20];
    sha1_ctx ctx;
    sha1_init(&ctx);
    sha1_update(&ctx, (const unsigned char *)accept_source, strlen(accept_source));
    sha1_final(&ctx, digest);
    char accept[32];
    base64(digest, sizeof(digest), accept);

    char handshake[256];
    int written = snprintf(handshake, sizeof(handshake),
                           "HTTP/1.1 101 Switching Protocols\r\n"
                           "Upgrade: websocket\r\n"
                           "Connection: Upgrade\r\n"
                           "Sec-WebSocket-Accept: %s\r\n\r\n",
                           accept);
    if (written <= 0 || (size_t)written >= sizeof(handshake) ||
        write_all(fd, handshake, (size_t)written) != 0) {
        pthread_mutex_lock(&owner_lock);
        owner_fd = -1;
        pthread_mutex_unlock(&owner_lock);
        return;
    }

    for (;;) {
        unsigned char head[2];
        if (read_exact(fd, head, 2) != 0)
            break;
        int opcode = head[0] & 0x0f;
        bool masked = (head[1] & 0x80) != 0;
        uint64_t length = head[1] & 0x7f;
        if (opcode == 8) /* close */
            break;
        if (length == 126) {
            unsigned char ext[2];
            if (read_exact(fd, ext, 2) != 0)
                break;
            length = ((uint64_t)ext[0] << 8) | ext[1];
        } else if (length == 127) {
            unsigned char ext[8];
            if (read_exact(fd, ext, 8) != 0)
                break;
            length = 0;
            for (int i = 0; i < 8; ++i)
                length = (length << 8) | ext[i];
        }
        if (length > 65535)
            break; /* oversize: the reference gateway closes with 1009 */
        unsigned char mask[4] = {0};
        if (masked && read_exact(fd, mask, 4) != 0)
            break;
        unsigned char *payload = malloc((size_t)length + 1);
        if (!payload)
            break;
        if (length && read_exact(fd, payload, (size_t)length) != 0) {
            free(payload);
            break;
        }
        payload[length] = '\0';
        if (masked)
            for (uint64_t i = 0; i < length; ++i)
                payload[i] ^= mask[i % 4];
        if (opcode == 1 || opcode == 2) {
            ws_handle_record(fd, (const char *)payload, (size_t)length);
        } else if (opcode == 9) { /* ping -> pong */
            unsigned char pong[2 + 125];
            pong[0] = 0x8a;
            size_t copy = length < 126 ? (size_t)length : 125;
            pong[1] = (unsigned char)copy;
            memcpy(pong + 2, payload, copy);
            write_all(fd, pong, copy + 2);
        }
        free(payload);
    }
    pthread_mutex_lock(&owner_lock);
    owner_fd = -1;
    pthread_mutex_unlock(&owner_lock);
}
