#include "sftp_server.h"

#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "app.h"
#include "link_settings.h"
#include "pathutil.h"
#include "transfer_stats.h"
#include "power_manager.h"

#define SFTP_MAX_WORKERS 4
#define SFTP_MAX_SSH_PACKET (1024u * 1024u)
#define SFTP_MAX_SFTP_PACKET (512u * 1024u)
#define SFTP_CHANNEL_WINDOW (1024u * 1024u)
#define SFTP_CHANNEL_MAX_PACKET 32768u
#define SFTP_MAX_HANDLES 32
#define SFTP_IO_CHUNK 32768u
#define SSH_DISCONNECT_IDLE 0

/* ------------------------------------------------------------------ */
/* OpenSSL libcrypto loaded at runtime (dlopen)                        */
/* ------------------------------------------------------------------ */

typedef struct evp_pkey_st EVP_PKEY;
typedef struct evp_pkey_ctx_st EVP_PKEY_CTX;
typedef struct evp_md_ctx_st EVP_MD_CTX;
typedef struct evp_cipher_ctx_st EVP_CIPHER_CTX;
typedef struct evp_cipher_st EVP_CIPHER;

typedef struct {
    void *handle;
    EVP_PKEY_CTX *(*ctx_new_id)(int id, void *engine);
    EVP_PKEY_CTX *(*ctx_new)(EVP_PKEY *pkey, void *engine);
    void (*ctx_free)(EVP_PKEY_CTX *ctx);
    int (*keygen_init)(EVP_PKEY_CTX *ctx);
    int (*keygen)(EVP_PKEY_CTX *ctx, EVP_PKEY **ppkey);
    int (*derive_init)(EVP_PKEY_CTX *ctx);
    int (*derive_set_peer)(EVP_PKEY_CTX *ctx, EVP_PKEY *peer);
    int (*derive)(EVP_PKEY_CTX *ctx, unsigned char *key, size_t *keylen);
    void (*pkey_free)(EVP_PKEY *pkey);
    EVP_PKEY *(*new_raw_private_key)(int type, void *engine,
                                     const unsigned char *priv, size_t len);
    EVP_PKEY *(*new_raw_public_key)(int type, void *engine,
                                    const unsigned char *pub, size_t len);
    int (*get_raw_public_key)(const EVP_PKEY *pkey, unsigned char *pub, size_t *len);
    EVP_MD_CTX *(*md_ctx_new)(void);
    void (*md_ctx_free)(EVP_MD_CTX *ctx);
    int (*digest_sign_init)(EVP_MD_CTX *ctx, EVP_PKEY_CTX **pctx,
                            const EVP_CIPHER *type, void *engine, EVP_PKEY *pkey);
    int (*digest_sign)(EVP_MD_CTX *ctx, unsigned char *sigret, size_t *siglen,
                       const unsigned char *tbs, size_t tbslen);
    EVP_CIPHER_CTX *(*cipher_ctx_new)(void);
    void (*cipher_ctx_free)(EVP_CIPHER_CTX *ctx);
    const EVP_CIPHER *(*aes_128_ctr)(void);
    int (*cipher_init_ex)(EVP_CIPHER_CTX *ctx, const EVP_CIPHER *type, void *impl,
                          const unsigned char *key, const unsigned char *iv, int enc);
    int (*cipher_update)(EVP_CIPHER_CTX *ctx, unsigned char *out, int *outl,
                         const unsigned char *in, int inl);
} crypto_api;

static crypto_api crypto;
static pthread_once_t crypto_once = PTHREAD_ONCE_INIT;
static bool crypto_ready;

#define CRYPTO_LOAD(field, symbol)                                            \
    do {                                                                      \
        void *sym = dlsym(crypto.handle, symbol);                             \
        if (!sym)                                                             \
            return;                                                           \
        memcpy(&crypto.field, &sym, sizeof(sym));                             \
    } while (0)

static void crypto_load_once(void)
{
    static const char *names[] = {
        "libcrypto.so.1.1", "libcrypto.so.3", "libcrypto.so.2",
        "libcrypto.so.1.0.0", "libcrypto.so",
    };
    for (size_t i = 0; i < sizeof(names) / sizeof(names[0]) && !crypto.handle; ++i)
        crypto.handle = dlopen(names[i], RTLD_NOW | RTLD_LOCAL);
    if (!crypto.handle)
        return;
    CRYPTO_LOAD(ctx_new_id, "EVP_PKEY_CTX_new_id");
    CRYPTO_LOAD(ctx_new, "EVP_PKEY_CTX_new");
    CRYPTO_LOAD(ctx_free, "EVP_PKEY_CTX_free");
    CRYPTO_LOAD(keygen_init, "EVP_PKEY_keygen_init");
    CRYPTO_LOAD(keygen, "EVP_PKEY_keygen");
    CRYPTO_LOAD(derive_init, "EVP_PKEY_derive_init");
    CRYPTO_LOAD(derive_set_peer, "EVP_PKEY_derive_set_peer");
    CRYPTO_LOAD(derive, "EVP_PKEY_derive");
    CRYPTO_LOAD(pkey_free, "EVP_PKEY_free");
    CRYPTO_LOAD(new_raw_private_key, "EVP_PKEY_new_raw_private_key");
    CRYPTO_LOAD(new_raw_public_key, "EVP_PKEY_new_raw_public_key");
    CRYPTO_LOAD(get_raw_public_key, "EVP_PKEY_get_raw_public_key");
    CRYPTO_LOAD(md_ctx_new, "EVP_MD_CTX_new");
    CRYPTO_LOAD(md_ctx_free, "EVP_MD_CTX_free");
    CRYPTO_LOAD(digest_sign_init, "EVP_DigestSignInit");
    CRYPTO_LOAD(digest_sign, "EVP_DigestSign");
    CRYPTO_LOAD(cipher_ctx_new, "EVP_CIPHER_CTX_new");
    CRYPTO_LOAD(cipher_ctx_free, "EVP_CIPHER_CTX_free");
    CRYPTO_LOAD(aes_128_ctr, "EVP_aes_128_ctr");
    CRYPTO_LOAD(cipher_init_ex, "EVP_CipherInit_ex");
    CRYPTO_LOAD(cipher_update, "EVP_CipherUpdate");
    crypto_ready = true;
}

static const crypto_api *crypto_get(void)
{
    pthread_once(&crypto_once, crypto_load_once);
    return crypto_ready ? &crypto : NULL;
}

#define NID_X25519 1034
#define NID_ED25519 1087

/* ------------------------------------------------------------------ */
/* Byte order helpers                                                  */
/* ------------------------------------------------------------------ */

static uint32_t rd32(const unsigned char *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint64_t rd64(const unsigned char *p)
{
    return ((uint64_t)rd32(p) << 32) | (uint64_t)rd32(p + 4);
}

static void wr32(unsigned char *p, uint32_t value)
{
    p[0] = (unsigned char)(value >> 24);
    p[1] = (unsigned char)(value >> 16);
    p[2] = (unsigned char)(value >> 8);
    p[3] = (unsigned char)value;
}

static void wr64(unsigned char *p, uint64_t value)
{
    wr32(p, (uint32_t)(value >> 32));
    wr32(p + 4, (uint32_t)value);
}

/* ------------------------------------------------------------------ */
/* SHA-256 and HMAC-SHA-256                                            */
/* ------------------------------------------------------------------ */

typedef struct {
    uint32_t state[8];
    uint64_t count;
    unsigned char block[64];
} sha256_ctx;

static const uint32_t sha256_k[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u,
    0x923f82a4u, 0xab1c5ed5u, 0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
    0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u, 0xe49b69c1u, 0xefbe4786u,
    0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u,
    0x06ca6351u, 0x14292967u, 0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
    0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u, 0xa2bfe8a1u, 0xa81a664bu,
    0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au,
    0x5b9cca4fu, 0x682e6ff3u, 0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
    0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

static uint32_t rotr32(uint32_t x, int n)
{
    return (x >> n) | (x << (32 - n));
}

static void sha256_block(sha256_ctx *ctx, const unsigned char *b)
{
    uint32_t w[64];
    for (int i = 0; i < 16; ++i)
        w[i] = ((uint32_t)b[i * 4] << 24) | ((uint32_t)b[i * 4 + 1] << 16) |
               ((uint32_t)b[i * 4 + 2] << 8) | (uint32_t)b[i * 4 + 3];
    for (int i = 16; i < 64; ++i) {
        uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = ctx->state[0], b0 = ctx->state[1], c = ctx->state[2], d = ctx->state[3];
    uint32_t e = ctx->state[4], f = ctx->state[5], g = ctx->state[6], h = ctx->state[7];
    for (int i = 0; i < 64; ++i) {
        uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        uint32_t ch = (e & f) ^ (~e & g);
        uint32_t t1 = h + S1 + ch + sha256_k[i] + w[i];
        uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        uint32_t maj = (a & b0) ^ (a & c) ^ (b0 & c);
        uint32_t t2 = S0 + maj;
        h = g; g = f; f = e; e = d + t1;
        d = c; c = b0; b0 = a; a = t1 + t2;
    }
    ctx->state[0] += a; ctx->state[1] += b0; ctx->state[2] += c; ctx->state[3] += d;
    ctx->state[4] += e; ctx->state[5] += f; ctx->state[6] += g; ctx->state[7] += h;
}

static void sha256_init(sha256_ctx *ctx)
{
    ctx->state[0] = 0x6a09e667u; ctx->state[1] = 0xbb67ae85u;
    ctx->state[2] = 0x3c6ef372u; ctx->state[3] = 0xa54ff53au;
    ctx->state[4] = 0x510e527fu; ctx->state[5] = 0x9b05688cu;
    ctx->state[6] = 0x1f83d9abu; ctx->state[7] = 0x5be0cd19u;
    ctx->count = 0;
}

static void sha256_update(sha256_ctx *ctx, const unsigned char *data, size_t len)
{
    size_t used = (size_t)(ctx->count & 63);
    ctx->count += len;
    if (used) {
        size_t fill = 64 - used;
        if (len < fill) {
            memcpy(ctx->block + used, data, len);
            return;
        }
        memcpy(ctx->block + used, data, fill);
        sha256_block(ctx, ctx->block);
        data += fill;
        len -= fill;
    }
    while (len >= 64) {
        sha256_block(ctx, data);
        data += 64;
        len -= 64;
    }
    if (len)
        memcpy(ctx->block, data, len);
}

static void sha256_final(sha256_ctx *ctx, unsigned char out[32])
{
    uint64_t bits = ctx->count * 8;
    unsigned char pad = 0x80;
    sha256_update(ctx, &pad, 1);
    pad = 0x00;
    while ((ctx->count & 63) != 56)
        sha256_update(ctx, &pad, 1);
    unsigned char len_be[8];
    for (int i = 0; i < 8; ++i)
        len_be[i] = (unsigned char)(bits >> (56 - 8 * i));
    sha256_update(ctx, len_be, 8);
    for (int i = 0; i < 8; ++i) {
        out[i * 4] = (unsigned char)(ctx->state[i] >> 24);
        out[i * 4 + 1] = (unsigned char)(ctx->state[i] >> 16);
        out[i * 4 + 2] = (unsigned char)(ctx->state[i] >> 8);
        out[i * 4 + 3] = (unsigned char)ctx->state[i];
    }
}

/* Standard base64 (RFC 4648) with padding; only the host key fingerprint
 * needs it (the same encoding ssh-keygen and the SFTP clients print). */
static size_t base64_encode(const unsigned char *in, size_t len, char *out,
                            size_t out_size)
{
    static const char alphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t used = 0;
    for (size_t i = 0; i < len; i += 3) {
        if (used + 4 >= out_size)
            return 0;
        uint32_t value = (uint32_t)in[i] << 16;
        if (i + 1 < len)
            value |= (uint32_t)in[i + 1] << 8;
        if (i + 2 < len)
            value |= (uint32_t)in[i + 2];
        out[used++] = alphabet[(value >> 18) & 63];
        out[used++] = alphabet[(value >> 12) & 63];
        out[used++] = i + 1 < len ? alphabet[(value >> 6) & 63] : '=';
        out[used++] = i + 2 < len ? alphabet[value & 63] : '=';
    }
    out[used] = '\0';
    return used;
}

static void hmac_sha256_parts(const unsigned char *key, size_t keylen,
                              const unsigned char *a, size_t alen,
                              const unsigned char *b, size_t blen,
                              const unsigned char *c, size_t clen,
                              unsigned char out[32])
{
    unsigned char k[64] = {0};
    if (keylen > 64) {
        sha256_ctx ctx;
        sha256_init(&ctx);
        sha256_update(&ctx, key, keylen);
        sha256_final(&ctx, k);
    } else {
        memcpy(k, key, keylen);
    }
    unsigned char ipad[64], opad[64];
    for (int i = 0; i < 64; ++i) {
        ipad[i] = (unsigned char)(k[i] ^ 0x36);
        opad[i] = (unsigned char)(k[i] ^ 0x5c);
    }
    unsigned char inner[32];
    sha256_ctx ctx;
    sha256_init(&ctx);
    sha256_update(&ctx, ipad, 64);
    if (a && alen)
        sha256_update(&ctx, a, alen);
    if (b && blen)
        sha256_update(&ctx, b, blen);
    if (c && clen)
        sha256_update(&ctx, c, clen);
    sha256_final(&ctx, inner);
    sha256_init(&ctx);
    sha256_update(&ctx, opad, 64);
    sha256_update(&ctx, inner, 32);
    sha256_final(&ctx, out);
}

/* ------------------------------------------------------------------ */
/* Random bytes                                                        */
/* ------------------------------------------------------------------ */

static bool os_random(void *buffer, size_t length)
{
    FILE *file = fopen("/dev/urandom", "rb");
    bool ok = false;
    if (file) {
        ok = fread(buffer, 1, length, file) == length;
        fclose(file);
    }
    if (!ok) {
        static uint64_t fallback = 0;
        if (!fallback)
            fallback = (uint64_t)time(NULL) ^ ((uint64_t)getpid() << 32) ^ 0x9e3779b97f4a7c15ull;
        unsigned char *out = buffer;
        for (size_t i = 0; i < length; ++i) {
            fallback ^= fallback >> 12;
            fallback ^= fallback << 25;
            fallback ^= fallback >> 27;
            out[i] = (unsigned char)((fallback * 0x2545F4914F6CDD1Dull) >> 56);
        }
    }
    return ok;
}

typedef struct ssh_conn ssh_conn;

/* ------------------------------------------------------------------ */
/* Growable byte buffer and reader                                     */
/* ------------------------------------------------------------------ */

typedef struct {
    unsigned char *data;
    size_t len;
    size_t cap;
    bool failed;
} bytebuf;

static bool bb_reserve(bytebuf *b, size_t extra)
{
    if (b->failed)
        return false;
    if (b->len + extra <= b->cap)
        return true;
    if (b->len + extra > (64u * 1024u * 1024u)) {
        b->failed = true;
        return false;
    }
    size_t cap = b->cap ? b->cap : 256;
    while (cap < b->len + extra)
        cap *= 2;
    unsigned char *grown = realloc(b->data, cap);
    if (!grown) {
        b->failed = true;
        return false;
    }
    b->data = grown;
    b->cap = cap;
    return true;
}

static void bb_put_data(bytebuf *b, const void *data, size_t len)
{
    if (!bb_reserve(b, len))
        return;
    if (len)
        memcpy(b->data + b->len, data, len);
    b->len += len;
}

static void bb_put_u8(bytebuf *b, uint8_t v)
{
    bb_put_data(b, &v, 1);
}

static void bb_put_u32(bytebuf *b, uint32_t v)
{
    unsigned char tmp[4];
    wr32(tmp, v);
    bb_put_data(b, tmp, 4);
}

static void bb_put_u64(bytebuf *b, uint64_t v)
{
    unsigned char tmp[8];
    wr64(tmp, v);
    bb_put_data(b, tmp, 8);
}

static void bb_put_string(bytebuf *b, const void *data, size_t len)
{
    bb_put_u32(b, (uint32_t)len);
    bb_put_data(b, data, len);
}

static void bb_put_cstr(bytebuf *b, const char *s)
{
    bb_put_string(b, s, strlen(s));
}

/* SSH mpint from a big-endian unsigned byte string. */
static void bb_put_mpint(bytebuf *b, const unsigned char *value, size_t len)
{
    while (len && value[0] == 0) {
        ++value;
        --len;
    }
    if (!len) {
        bb_put_u32(b, 0);
        return;
    }
    bool pad = (value[0] & 0x80) != 0;
    bb_put_u32(b, (uint32_t)(len + (pad ? 1 : 0)));
    if (pad)
        bb_put_u8(b, 0);
    bb_put_data(b, value, len);
}

static void bb_free(bytebuf *b)
{
    free(b->data);
    b->data = NULL;
    b->len = b->cap = 0;
    b->failed = false;
}

typedef struct {
    const unsigned char *data;
    size_t len;
    size_t pos;
    bool failed;
} reader;

static void reader_init(reader *r, const unsigned char *data, size_t len)
{
    r->data = data;
    r->len = len;
    r->pos = 0;
    r->failed = false;
}

static uint8_t rd_u8(reader *r)
{
    if (r->pos + 1 > r->len) {
        r->failed = true;
        return 0;
    }
    return r->data[r->pos++];
}

static uint32_t rd_u32v(reader *r)
{
    if (r->pos + 4 > r->len) {
        r->failed = true;
        return 0;
    }
    uint32_t v = rd32(r->data + r->pos);
    r->pos += 4;
    return v;
}

static uint64_t rd_u64v(reader *r)
{
    if (r->pos + 8 > r->len) {
        r->failed = true;
        return 0;
    }
    uint64_t v = rd64(r->data + r->pos);
    r->pos += 8;
    return v;
}

static const unsigned char *rd_string(reader *r, size_t *out_len)
{
    uint32_t len = rd_u32v(r);
    if (r->failed || (size_t)len > r->len - r->pos) {
        r->failed = true;
        if (out_len)
            *out_len = 0;
        return NULL;
    }
    const unsigned char *start = r->data + r->pos;
    r->pos += len;
    if (out_len)
        *out_len = len;
    return start;
}

static bool rd_cstr(reader *r, char *out, size_t out_size)
{
    size_t len = 0;
    const unsigned char *s = rd_string(r, &len);
    if (!s || r->failed || len + 1 > out_size)
        return false;
    if (memchr(s, 0, len))
        return false;
    memcpy(out, s, len);
    out[len] = '\0';
    return true;
}

/* ------------------------------------------------------------------ */
/* Server and connection state                                         */
/* ------------------------------------------------------------------ */

typedef struct sftp_server {
    int listen_fd;
    _Atomic bool stopping;
    int stop_pipe[2];
    pthread_t accept_thread;
    pthread_mutex_t lock;
    pthread_cond_t cond;
    int workers;
    char root[PATH_MAX];
    unsigned char host_seed[32];
    unsigned char host_pub[32];
} sftp_server;

typedef struct {
    bool used;
    bool is_dir;
    int fd;
    DIR *dir;
    uint32_t id;
} sftp_handle;

struct ssh_conn {
    int fd;
    sftp_server *server;
    const crypto_api *api;

    bool rx_enc;
    bool tx_enc;
    EVP_CIPHER_CTX *rx_cipher;
    EVP_CIPHER_CTX *tx_cipher;
    unsigned char rx_mac[32];
    unsigned char tx_mac[32];
    uint32_t rx_seq;
    uint32_t tx_seq;

    unsigned char *rx_raw;
    size_t rx_raw_cap;
    unsigned char *rx_plain;
    size_t rx_plain_cap;
    unsigned char *tx_plain;
    size_t tx_plain_cap;
    unsigned char *tx_out;
    size_t tx_out_cap;

    uint64_t rng;

    /* SSH channel state */
    bool channel_open;
    bool sftp_active;
    bool channel_eof;
    bool channel_closed;
    bool peer_eof;
    bool graceful_wait;
    uint32_t client_chan;
    uint32_t server_chan;
    uint32_t remote_window;
    uint32_t remote_max_packet;

    /* Buffered SFTP bytes from CHANNEL_DATA */
    unsigned char *in;
    size_t in_len;
    size_t in_cap;

    /* Key exchange transcript */
    bytebuf client_kexinit;
    bytebuf server_kexinit;
    unsigned char session_id[32];
    bool have_session_id;
    unsigned char kex_mpint[68];
    size_t kex_mpint_len;
    char client_banner[256];

    /* SFTP open handles */
    sftp_handle handles[SFTP_MAX_HANDLES];
    uint32_t next_handle;
};

static bool ensure_buffer(unsigned char **buf, size_t *cap, size_t need)
{
    if (*cap >= need)
        return true;
    size_t grown = *cap ? *cap : 1024;
    while (grown < need) {
        if (grown > 8u * 1024u * 1024u)
            return false;
        grown *= 2;
    }
    unsigned char *p = realloc(*buf, grown);
    if (!p)
        return false;
    *buf = p;
    *cap = grown;
    return true;
}

/* ------------------------------------------------------------------ */
/* Transport                                                           */
/* ------------------------------------------------------------------ */

static void rng_seed(ssh_conn *conn)
{
    uint64_t value = 0;
    if (!os_random(&value, sizeof(value)))
        value = (uint64_t)time(NULL) ^ ((uint64_t)getpid() << 16);
    if (!value)
        value = 0x9e3779b97f4a7c15ull;
    conn->rng = value;
}

static uint64_t rng_next(ssh_conn *conn)
{
    uint64_t x = conn->rng;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    conn->rng = x;
    return x * 0x2545F4914F6CDD1Dull;
}

static void rng_fill(ssh_conn *conn, unsigned char *out, size_t len)
{
    size_t i = 0;
    while (i < len) {
        uint64_t value = rng_next(conn);
        for (int k = 7; k >= 0 && i < len; --k)
            out[i++] = (unsigned char)(value >> (k * 8));
    }
}

static bool fd_wait(ssh_conn *conn, short events)
{
    for (;;) {
        if (conn->server->stopping)
            return false;
        struct pollfd fds[] = {
            {.fd = conn->fd, .events = events},
            {.fd = conn->server->stop_pipe[0], .events = POLLIN}
        };
        int ready = poll(fds, 2, conn->graceful_wait ? 300 : -1);
        if (ready > 0 && fds[1].revents)
            return false;
        if (ready > 0)
            return true;
        if (ready == 0 && conn->graceful_wait)
            return false;
        if (ready < 0 && errno != EINTR)
            return false;
    }
}

static bool read_full(ssh_conn *conn, unsigned char *buffer, size_t len)
{
    size_t done = 0;
    while (done < len) {
        if (!fd_wait(conn, POLLIN))
            return false;
        ssize_t got = recv(conn->fd, buffer + done, len - done, 0);
        if (got > 0) {
            done += (size_t)got;
            continue;
        }
        if (got < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK))
            continue;
        return false;
    }
    return true;
}

static bool send_full(ssh_conn *conn, const unsigned char *buffer, size_t len)
{
    size_t done = 0;
    while (done < len) {
        if (!fd_wait(conn, POLLOUT))
            return false;
        ssize_t sent = send(conn->fd, buffer + done, len - done, MSG_NOSIGNAL);
        if (sent > 0) {
            done += (size_t)sent;
            continue;
        }
        if (sent < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK))
            continue;
        return false;
    }
    return true;
}

static bool cipher_apply(EVP_CIPHER_CTX *ctx, const unsigned char *in,
                         unsigned char *out, size_t len)
{
    if (len > (size_t)INT_MAX)
        return false;
    int written = 0;
    if (crypto.cipher_update(ctx, out, &written, in, (int)len) != 1)
        return false;
    return (size_t)written == len;
}

static bool read_packet(ssh_conn *conn, const unsigned char **payload, size_t *payload_len)
{
    unsigned char len_raw[4];
    if (!read_full(conn, len_raw, 4))
        return false;
    unsigned char len_plain[4];
    if (conn->rx_enc) {
        if (!cipher_apply(conn->rx_cipher, len_raw, len_plain, 4))
            return false;
    } else {
        memcpy(len_plain, len_raw, 4);
    }
    uint32_t packet_length = rd32(len_plain);
    if (packet_length < 5 || packet_length > SFTP_MAX_SSH_PACKET)
        return false;

    if (!ensure_buffer(&conn->rx_raw, &conn->rx_raw_cap, packet_length) ||
        !ensure_buffer(&conn->rx_plain, &conn->rx_plain_cap, packet_length))
        return false;
    if (!read_full(conn, conn->rx_raw, packet_length))
        return false;
    if (conn->rx_enc) {
        if (!cipher_apply(conn->rx_cipher, conn->rx_raw, conn->rx_plain, packet_length))
            return false;
    } else {
        memcpy(conn->rx_plain, conn->rx_raw, packet_length);
    }
    if (conn->rx_enc) {
        unsigned char mac[32];
        if (!read_full(conn, mac, sizeof(mac)))
            return false;
        unsigned char seq_be[4];
        wr32(seq_be, conn->rx_seq);
        unsigned char expect[32];
        hmac_sha256_parts(conn->rx_mac, 32, seq_be, 4, len_plain, 4,
                          conn->rx_plain, packet_length, expect);
        unsigned char diff = 0;
        for (int i = 0; i < 32; ++i)
            diff |= (unsigned char)(mac[i] ^ expect[i]);
        if (diff)
            return false;
    }
    conn->rx_seq++;

    unsigned char padding_length = conn->rx_plain[0];
    if (padding_length < 4 || (size_t)padding_length + 1 >= packet_length)
        return false;
    *payload = conn->rx_plain + 1;
    *payload_len = packet_length - 1 - padding_length;
    return *payload_len > 0;
}

static bool send_packet(ssh_conn *conn, const unsigned char *payload, size_t payload_len)
{
    size_t block = conn->tx_enc ? 16 : 8;
    size_t base = 4 + 1 + payload_len;
    size_t padding = block - (base % block);
    if (padding < 4)
        padding += block;
    size_t total = base + padding;
    if (!ensure_buffer(&conn->tx_plain, &conn->tx_plain_cap, total) ||
        !ensure_buffer(&conn->tx_out, &conn->tx_out_cap, total + 32))
        return false;

    wr32(conn->tx_plain, (uint32_t)(total - 4));
    conn->tx_plain[4] = (unsigned char)padding;
    if (payload_len)
        memcpy(conn->tx_plain + 5, payload, payload_len);
    rng_fill(conn, conn->tx_plain + 5 + payload_len, padding);

    if (conn->tx_enc) {
        unsigned char seq_be[4];
        wr32(seq_be, conn->tx_seq);
        unsigned char mac[32];
        hmac_sha256_parts(conn->tx_mac, 32, seq_be, 4, conn->tx_plain, total,
                          NULL, 0, mac);
        if (!cipher_apply(conn->tx_cipher, conn->tx_plain, conn->tx_out, total))
            return false;
        memcpy(conn->tx_out + total, mac, 32);
        conn->tx_seq++;
        return send_full(conn, conn->tx_out, total + 32);
    }
    conn->tx_seq++;
    return send_full(conn, conn->tx_plain, total);
}

/* ------------------------------------------------------------------ */
/* Key exchange                                                        */
/* ------------------------------------------------------------------ */

static bool namelist_has(const unsigned char *list, size_t len, const char *name)
{
    size_t nlen = strlen(name);
    size_t pos = 0;
    while (pos <= len) {
        size_t end = pos;
        while (end < len && list[end] != ',')
            ++end;
        if (end - pos == nlen && memcmp(list + pos, name, nlen) == 0)
            return true;
        if (end >= len)
            break;
        pos = end + 1;
    }
    return false;
}

static bool ssh_send_banner(ssh_conn *conn)
{
    static const char banner[] = "SSH-2.0-FiioDiscTransmitter\r\n";
    return send_full(conn, (const unsigned char *)banner, sizeof(banner) - 1);
}

static bool ssh_recv_banner(ssh_conn *conn)
{
    for (int line = 0; line < 4; ++line) {
        char buffer[256];
        size_t used = 0;
        for (;;) {
            unsigned char ch;
            if (!read_full(conn, &ch, 1))
                return false;
            if (ch == '\n')
                break;
            if (used + 1 >= sizeof(buffer))
                return false;
            buffer[used++] = (char)ch;
        }
        while (used && (buffer[used - 1] == '\r'))
            --used;
        buffer[used] = '\0';
        if (used >= 8 && (!strncmp(buffer, "SSH-2.0-", 8) || !strncmp(buffer, "SSH-1.99-", 9))) {
            memcpy(conn->client_banner, buffer, used + 1);
            return true;
        }
    }
    return false;
}

static bool ssh_send_kexinit(ssh_conn *conn)
{
    bytebuf payload = {0};
    bb_put_u8(&payload, 20);
    unsigned char cookie[16];
    rng_fill(conn, cookie, sizeof(cookie));
    bb_put_data(&payload, cookie, sizeof(cookie));
    bb_put_cstr(&payload, "curve25519-sha256,curve25519-sha256@libssh.org");
    bb_put_cstr(&payload, "ssh-ed25519");
    bb_put_cstr(&payload, "aes128-ctr");
    bb_put_cstr(&payload, "aes128-ctr");
    bb_put_cstr(&payload, "hmac-sha2-256");
    bb_put_cstr(&payload, "hmac-sha2-256");
    bb_put_cstr(&payload, "none");
    bb_put_cstr(&payload, "none");
    bb_put_cstr(&payload, "");
    bb_put_cstr(&payload, "");
    bb_put_u8(&payload, 0); /* first_kex_packet_follows */
    bb_put_u32(&payload, 0);
    if (payload.failed) {
        bb_free(&payload);
        return false;
    }
    bb_put_data(&conn->server_kexinit, payload.data, payload.len);
    bool ok = !conn->server_kexinit.failed &&
              send_packet(conn, payload.data, payload.len);
    bb_free(&payload);
    return ok;
}

static bool ssh_recv_kexinit(ssh_conn *conn)
{
    for (;;) {
        const unsigned char *payload = NULL;
        size_t len = 0;
        if (!read_packet(conn, &payload, &len))
            return false;
        if (payload[0] == 2 || payload[0] == 4)
            continue;
        if (payload[0] != 20)
            return false;
        bb_put_data(&conn->client_kexinit, payload, len);
        if (conn->client_kexinit.failed)
            return false;
        break;
    }
    reader r;
    reader_init(&r, conn->client_kexinit.data, conn->client_kexinit.len);
    if (rd_u8(&r) != 20 || r.len < 17)
        return false;
    r.pos = 17; /* cookie */
    size_t lists_len[10] = {0};
    const unsigned char *lists[10] = {0};
    for (int i = 0; i < 10; ++i) {
        lists[i] = rd_string(&r, &lists_len[i]);
        if (!lists[i])
            return false;
    }
    if (!(namelist_has(lists[0], lists_len[0], "curve25519-sha256") ||
          namelist_has(lists[0], lists_len[0], "curve25519-sha256@libssh.org")))
        return false;
    if (!namelist_has(lists[1], lists_len[1], "ssh-ed25519"))
        return false;
    if (!namelist_has(lists[2], lists_len[2], "aes128-ctr") ||
        !namelist_has(lists[3], lists_len[3], "aes128-ctr"))
        return false;
    if (!namelist_has(lists[4], lists_len[4], "hmac-sha2-256") ||
        !namelist_has(lists[5], lists_len[5], "hmac-sha2-256"))
        return false;
    if (!namelist_has(lists[6], lists_len[6], "none") ||
        !namelist_has(lists[7], lists_len[7], "none"))
        return false;
    (void)rd_u8(&r); /* first_kex_packet_follows */
    (void)rd_u32v(&r);
    return true;
}

static bool derive_key(ssh_conn *conn, const unsigned char h[32], unsigned char letter,
                       size_t need, unsigned char *out)
{
    if (need > 32)
        return false;
    sha256_ctx ctx;
    sha256_init(&ctx);
    sha256_update(&ctx, conn->kex_mpint, conn->kex_mpint_len);
    sha256_update(&ctx, h, 32);
    sha256_update(&ctx, &letter, 1);
    sha256_update(&ctx, conn->session_id, 32);
    unsigned char digest[32];
    sha256_final(&ctx, digest);
    memcpy(out, digest, need);
    return true;
}

static bool init_cipher_dir(ssh_conn *conn, EVP_CIPHER_CTX **slot,
                            const unsigned char *key, const unsigned char *iv, int enc)
{
    *slot = conn->api->cipher_ctx_new();
    if (!*slot)
        return false;
    return conn->api->cipher_init_ex(*slot, conn->api->aes_128_ctr(), NULL,
                                     key, iv, enc) == 1;
}

static bool ssh_kex(ssh_conn *conn)
{
    const crypto_api *api = conn->api;
    const unsigned char *payload = NULL;
    size_t plen = 0;
    for (;;) {
        if (!read_packet(conn, &payload, &plen))
            return false;
        if (payload[0] == 2 || payload[0] == 4)
            continue;
        if (payload[0] != 30)
            return false;
        break;
    }
    reader r;
    reader_init(&r, payload, plen);
    if (rd_u8(&r) != 30)
        return false;
    size_t qc_len = 0;
    const unsigned char *qc = rd_string(&r, &qc_len);
    if (!qc || qc_len != 32)
        return false;
    unsigned char qc_copy[32];
    memcpy(qc_copy, qc, 32);

    bool ok = false;
    EVP_PKEY *server_pkey = NULL;
    EVP_PKEY *peer_pkey = NULL;
    EVP_PKEY_CTX *pctx = NULL;
    EVP_PKEY_CTX *dctx = NULL;
    EVP_PKEY *ed_pkey = NULL;
    EVP_MD_CTX *mdctx = NULL;
    bytebuf ks = {0}, sigblob = {0}, transcript = {0}, mp = {0}, reply = {0};
    unsigned char qs[32];
    size_t qs_len = sizeof(qs);
    unsigned char shared[32];
    size_t shared_len = sizeof(shared);
    unsigned char h[32];
    unsigned char signature[64];
    size_t siglen = sizeof(signature);

    pctx = api->ctx_new_id(NID_X25519, NULL);
    if (!pctx || api->keygen_init(pctx) != 1 || api->keygen(pctx, &server_pkey) != 1 || !server_pkey)
        goto done;
    if (api->get_raw_public_key(server_pkey, qs, &qs_len) != 1 || qs_len != 32)
        goto done;
    peer_pkey = api->new_raw_public_key(NID_X25519, NULL, qc_copy, 32);
    if (!peer_pkey)
        goto done;
    dctx = api->ctx_new(server_pkey, NULL);
    if (!dctx || api->derive_init(dctx) != 1 ||
        api->derive_set_peer(dctx, peer_pkey) != 1 ||
        api->derive(dctx, shared, &shared_len) != 1 || shared_len != 32)
        goto done;

    /* host key blob */
    bb_put_cstr(&ks, "ssh-ed25519");
    bb_put_string(&ks, conn->server->host_pub, 32);

    /* mpint encoding of shared secret K */
    bb_put_mpint(&mp, shared, 32);
    if (mp.failed || mp.len > sizeof(conn->kex_mpint))
        goto done;
    memcpy(conn->kex_mpint, mp.data, mp.len);
    conn->kex_mpint_len = mp.len;

    /* exchange hash H */
    static const char server_banner[] = "SSH-2.0-FiioDiscTransmitter";
    bb_put_string(&transcript, conn->client_banner, strlen(conn->client_banner));
    bb_put_string(&transcript, server_banner, strlen(server_banner));
    bb_put_string(&transcript, conn->client_kexinit.data, conn->client_kexinit.len);
    bb_put_string(&transcript, conn->server_kexinit.data, conn->server_kexinit.len);
    bb_put_string(&transcript, ks.data, ks.len);
    bb_put_string(&transcript, qc_copy, 32);
    bb_put_string(&transcript, qs, 32);
    bb_put_data(&transcript, mp.data, mp.len);
    if (transcript.failed)
        goto done;
    sha256_ctx hctx;
    sha256_init(&hctx);
    sha256_update(&hctx, transcript.data, transcript.len);
    sha256_final(&hctx, h);
    if (!conn->have_session_id) {
        memcpy(conn->session_id, h, 32);
        conn->have_session_id = true;
    }

    /* sign H with the persistent Ed25519 host key */
    ed_pkey = api->new_raw_private_key(NID_ED25519, NULL, conn->server->host_seed, 32);
    if (!ed_pkey)
        goto done;
    mdctx = api->md_ctx_new();
    if (!mdctx || api->digest_sign_init(mdctx, NULL, NULL, NULL, ed_pkey) != 1)
        goto done;
    if (api->digest_sign(mdctx, signature, &siglen, h, 32) != 1 || siglen != 64)
        goto done;
    bb_put_cstr(&sigblob, "ssh-ed25519");
    bb_put_string(&sigblob, signature, siglen);
    if (sigblob.failed)
        goto done;

    bb_put_u8(&reply, 31);
    bb_put_string(&reply, ks.data, ks.len);
    bb_put_string(&reply, qs, 32);
    bb_put_string(&reply, sigblob.data, sigblob.len);
    if (reply.failed || !send_packet(conn, reply.data, reply.len))
        goto done;

    /* NEWKEYS: our direction becomes encrypted after this packet */
    {
        unsigned char newkeys = 21;
        if (!send_packet(conn, &newkeys, 1))
            goto done;
        unsigned char iv[16], key[16], mac[32];
        if (!derive_key(conn, h, 'B', sizeof(iv), iv) ||
            !derive_key(conn, h, 'D', sizeof(key), key) ||
            !derive_key(conn, h, 'F', sizeof(mac), mac))
            goto done;
        memcpy(conn->tx_mac, mac, 32);
        if (!init_cipher_dir(conn, &conn->tx_cipher, key, iv, 1))
            goto done;
        conn->tx_enc = true;

        for (;;) {
            if (!read_packet(conn, &payload, &plen))
                goto done;
            if (payload[0] == 2 || payload[0] == 4)
                continue;
            if (payload[0] != 21)
                goto done;
            break;
        }
        if (!derive_key(conn, h, 'A', sizeof(iv), iv) ||
            !derive_key(conn, h, 'C', sizeof(key), key) ||
            !derive_key(conn, h, 'E', sizeof(mac), mac))
            goto done;
        memcpy(conn->rx_mac, mac, 32);
        if (!init_cipher_dir(conn, &conn->rx_cipher, key, iv, 0))
            goto done;
        conn->rx_enc = true;
    }
    ok = true;

done:
    if (dctx)
        api->ctx_free(dctx);
    if (pctx)
        api->ctx_free(pctx);
    if (server_pkey)
        api->pkey_free(server_pkey);
    if (peer_pkey)
        api->pkey_free(peer_pkey);
    if (ed_pkey)
        api->pkey_free(ed_pkey);
    if (mdctx)
        api->md_ctx_free(mdctx);
    bb_free(&ks);
    bb_free(&sigblob);
    bb_free(&transcript);
    bb_free(&mp);
    bb_free(&reply);
    return ok;
}

static bool ssh_authenticate(ssh_conn *conn)
{
    for (;;) {
        const unsigned char *payload = NULL;
        size_t len = 0;
        if (!read_packet(conn, &payload, &len))
            return false;
        if (payload[0] == 2 || payload[0] == 4)
            continue;
        if (payload[0] == 1)
            return false;
        if (payload[0] == 5) {
            reader r;
            reader_init(&r, payload, len);
            (void)rd_u8(&r);
            size_t slen = 0;
            const unsigned char *service = rd_string(&r, &slen);
            if (!service || r.failed || slen != 12 || memcmp(service, "ssh-userauth", 12))
                return false;
            bytebuf response = {0};
            bb_put_u8(&response, 6);
            bb_put_cstr(&response, "ssh-userauth");
            bool ok = !response.failed && send_packet(conn, response.data, response.len);
            bb_free(&response);
            if (!ok)
                return false;
            continue;
        }
        if (payload[0] != 50)
            continue;
        reader r;
        reader_init(&r, payload, len);
        (void)rd_u8(&r);
        size_t ulen = 0, slen = 0, mlen = 0;
        const unsigned char *user = rd_string(&r, &ulen);
        const unsigned char *service = rd_string(&r, &slen);
        const unsigned char *method = rd_string(&r, &mlen);
        (void)user;
        (void)service;
        if (!method || r.failed)
            return false;

        bool accepted = false;
        bool is_password = mlen == 8 && !memcmp(method, "password", 8);
        bool is_none = mlen == 4 && !memcmp(method, "none", 4);
        if (is_none) {
            /* Password authentication is always on for SFTP: the clients
             * prompt for a password anyway, and an anonymous login would
             * expose the whole card on the LAN. */
            accepted = false;
        } else if (is_password) {
            (void)rd_u8(&r); /* FALSE: not a password change request */
            size_t pwlen = 0;
            const unsigned char *password = rd_string(&r, &pwlen);
            const char *secret = access_secret();
            if (password && !r.failed && secret && *secret &&
                pwlen == strlen(secret) && memcmp(password, secret, pwlen) == 0)
                accepted = true;
        }
        if (accepted) {
            unsigned char success = 52;
            return send_packet(conn, &success, 1);
        }
        bytebuf failure = {0};
        bb_put_u8(&failure, 51);
        bb_put_cstr(&failure, "password");
        bb_put_u8(&failure, 0);
        bool ok = !failure.failed && send_packet(conn, failure.data, failure.len);
        bb_free(&failure);
        if (!ok)
            return false;
    }
}

/* ------------------------------------------------------------------ */
/* SSH connection protocol                                             */
/* ------------------------------------------------------------------ */

static bool send_window_adjust(ssh_conn *conn, uint32_t amount)
{
    if (!conn->channel_open || !amount)
        return true;
    bytebuf payload = {0};
    bb_put_u8(&payload, 93);
    bb_put_u32(&payload, conn->client_chan);
    bb_put_u32(&payload, amount);
    bool ok = !payload.failed && send_packet(conn, payload.data, payload.len);
    bb_free(&payload);
    return ok;
}

static bool append_input(ssh_conn *conn, const unsigned char *data, size_t len)
{
    if (!len)
        return true;
    if (len > 2u * 1024u * 1024u || conn->in_len + len > 4u * 1024u * 1024u)
        return false;
    if (!ensure_buffer(&conn->in, &conn->in_cap, conn->in_len + len))
        return false;
    memcpy(conn->in + conn->in_len, data, len);
    conn->in_len += len;
    return true;
}

static bool send_channel_data(ssh_conn *conn, const unsigned char *data, size_t len);
static bool handle_channel_message(ssh_conn *conn, const unsigned char *payload, size_t len);

static bool pump_incoming(ssh_conn *conn)
{
    const unsigned char *payload = NULL;
    size_t len = 0;
    if (!read_packet(conn, &payload, &len))
        return false;
    if (!handle_channel_message(conn, payload, len))
        return false;
    return !conn->channel_closed;
}

static bool send_channel_data(ssh_conn *conn, const unsigned char *data, size_t len)
{
    while (len) {
        if (!conn->channel_open || conn->channel_closed)
            return false;
        uint32_t maxp = conn->remote_max_packet;
        if (!maxp || maxp > SFTP_CHANNEL_MAX_PACKET)
            maxp = SFTP_CHANNEL_MAX_PACKET;
        size_t chunk = len < maxp ? len : maxp;
        while (conn->remote_window < chunk) {
            if (!pump_incoming(conn))
                return false;
        }
        bytebuf payload = {0};
        bb_put_u8(&payload, 94);
        bb_put_u32(&payload, conn->client_chan);
        bb_put_string(&payload, data, chunk);
        bool ok = !payload.failed && send_packet(conn, payload.data, payload.len);
        bb_free(&payload);
        if (!ok)
            return false;
        conn->remote_window -= (uint32_t)chunk;
        data += chunk;
        len -= chunk;
    }
    return true;
}

static bool handle_channel_request(ssh_conn *conn, const unsigned char *payload, size_t len)
{
    reader r;
    reader_init(&r, payload, len);
    if (rd_u8(&r) != 98)
        return false;
    uint32_t recipient = rd_u32v(&r);
    size_t rlen = 0;
    const unsigned char *request = rd_string(&r, &rlen);
    uint8_t want_reply = rd_u8(&r);
    if (r.failed || !request)
        return false;
    bool success = false;
    if (conn->channel_open && recipient == conn->server_chan) {
        if (rlen == 9 && !memcmp(request, "subsystem", 9)) {
            size_t nlen = 0;
            const unsigned char *name = rd_string(&r, &nlen);
            if (name && !r.failed && nlen == 4 && !memcmp(name, "sftp", 4)) {
                conn->sftp_active = true;
                success = true;
            }
        } else if (rlen == 4 && !memcmp(request, "exec", 4)) {
            size_t clen = 0;
            const unsigned char *command = rd_string(&r, &clen);
            if (command && !r.failed) {
                char cmd[160];
                size_t copy = clen < sizeof(cmd) - 1 ? clen : sizeof(cmd) - 1;
                memcpy(cmd, command, copy);
                cmd[copy] = '\0';
                if (strstr(cmd, "sftp-server") || !strcmp(cmd, "internal-sftp")) {
                    conn->sftp_active = true;
                    success = true;
                }
            }
        }
    }
    if (want_reply) {
        unsigned char reply[5];
        reply[0] = success ? 99 : 100;
        wr32(reply + 1, conn->client_chan);
        if (!send_packet(conn, reply, sizeof(reply)))
            return false;
    }
    return true;
}

static bool handle_channel_message(ssh_conn *conn, const unsigned char *payload, size_t len)
{
    uint8_t msg = payload[0];
    reader r;
    reader_init(&r, payload, len);
    switch (msg) {
    case 1: /* DISCONNECT */
        conn->channel_closed = true;
        return true;
    case 2: /* IGNORE */
    case 4: /* DEBUG */
    case 7: /* EXT_INFO */
    case 81:
    case 82:
        return true;
    case 80: { /* GLOBAL_REQUEST */
        (void)rd_u8(&r);
        size_t nlen = 0;
        (void)rd_string(&r, &nlen);
        uint8_t want_reply = rd_u8(&r);
        if (r.failed)
            return false;
        if (want_reply) {
            unsigned char failure = 82;
            if (!send_packet(conn, &failure, 1))
                return false;
        }
        return true;
    }
    case 90: { /* CHANNEL_OPEN */
        (void)rd_u8(&r);
        size_t tlen = 0;
        const unsigned char *type = rd_string(&r, &tlen);
        uint32_t sender = rd_u32v(&r);
        uint32_t window = rd_u32v(&r);
        uint32_t max_packet = rd_u32v(&r);
        if (r.failed || !type)
            return false;
        bool is_session = tlen == 7 && !memcmp(type, "session", 7);
        if (!is_session || conn->channel_open) {
            bytebuf failure = {0};
            bb_put_u8(&failure, 92);
            bb_put_u32(&failure, sender);
            bb_put_u32(&failure, is_session ? 1 : 3);
            bb_put_cstr(&failure, is_session ? "channel already open" : "unknown channel type");
            bb_put_cstr(&failure, "");
            bool ok = !failure.failed && send_packet(conn, failure.data, failure.len);
            bb_free(&failure);
            return ok;
        }
        conn->channel_open = true;
        conn->client_chan = sender;
        conn->server_chan = 0;
        conn->remote_window = window;
        conn->remote_max_packet = max_packet;
        bytebuf confirm = {0};
        bb_put_u8(&confirm, 91);
        bb_put_u32(&confirm, sender);
        bb_put_u32(&confirm, conn->server_chan);
        bb_put_u32(&confirm, SFTP_CHANNEL_WINDOW);
        bb_put_u32(&confirm, SFTP_CHANNEL_MAX_PACKET);
        bool ok = !confirm.failed && send_packet(conn, confirm.data, confirm.len);
        bb_free(&confirm);
        return ok;
    }
    case 93: { /* WINDOW_ADJUST */
        (void)rd_u8(&r);
        uint32_t recipient = rd_u32v(&r);
        uint32_t add = rd_u32v(&r);
        if (r.failed)
            return false;
        if (conn->channel_open && recipient == conn->server_chan) {
            uint64_t total = (uint64_t)conn->remote_window + add;
            conn->remote_window = total > 0xFFFFFFFFull ? 0xFFFFFFFFu : (uint32_t)total;
        }
        return true;
    }
    case 94: { /* CHANNEL_DATA */
        (void)rd_u8(&r);
        uint32_t recipient = rd_u32v(&r);
        size_t dlen = 0;
        const unsigned char *data = rd_string(&r, &dlen);
        if (r.failed || !data)
            return false;
        if (!conn->channel_open || recipient != conn->server_chan)
            return false;
        return append_input(conn, data, dlen);
    }
    case 96: { /* EOF */
        (void)rd_u8(&r);
        uint32_t recipient = rd_u32v(&r);
        if (r.failed)
            return false;
        if (conn->channel_open && recipient == conn->server_chan)
            conn->peer_eof = true;
        return true;
    }
    case 97: { /* CLOSE */
        (void)rd_u8(&r);
        uint32_t recipient = rd_u32v(&r);
        if (r.failed)
            return false;
        if (conn->channel_open && recipient == conn->server_chan)
            conn->channel_closed = true;
        return true;
    }
    case 98:
        return handle_channel_request(conn, payload, len);
    default:
        return true;
    }
}

static bool sftp_process(ssh_conn *conn, const unsigned char *packet, size_t total);

static bool drain_sftp(ssh_conn *conn)
{
    for (;;) {
        if (conn->in_len < 4)
            return true;
        uint32_t plen = rd32(conn->in);
        if (plen < 1 || plen > SFTP_MAX_SFTP_PACKET)
            return false;
        size_t total = 4 + (size_t)plen;
        if (conn->in_len < total)
            return true;
        unsigned char *packet = malloc(total);
        if (!packet)
            return false;
        memcpy(packet, conn->in, total);
        memmove(conn->in, conn->in + total, conn->in_len - total);
        conn->in_len -= total;
        if (conn->channel_open && !send_window_adjust(conn, (uint32_t)total)) {
            free(packet);
            return false;
        }
        bool ok = sftp_process(conn, packet, total);
        free(packet);
        if (!ok)
            return false;
    }
}

/* ------------------------------------------------------------------ */
/* SFTP helpers                                                        */
/* ------------------------------------------------------------------ */

/* SSH_FXP_* opcodes (SFTP v3) */
enum {
    SFXP_INIT = 1,
    SFXP_VERSION = 2,
    SFXP_OPEN = 3,
    SFXP_CLOSE = 4,
    SFXP_READ = 5,
    SFXP_WRITE = 6,
    SFXP_LSTAT = 7,
    SFXP_FSTAT = 8,
    SFXP_SETSTAT = 9,
    SFXP_FSETSTAT = 10,
    SFXP_OPENDIR = 11,
    SFXP_READDIR = 12,
    SFXP_REMOVE = 13,
    SFXP_MKDIR = 14,
    SFXP_RMDIR = 15,
    SFXP_REALPATH = 16,
    SFXP_STAT = 17,
    SFXP_RENAME = 18,
    SFXP_READLINK = 19,
    SFXP_SYMLINK = 20,
    SFXP_STATUS = 101,
    SFXP_HANDLE = 102,
    SFXP_DATA = 103,
    SFXP_NAME = 104,
    SFXP_ATTRS = 105,
    SFXP_EXTENDED = 200,
    SFXP_EXTENDED_REPLY = 201,
};

/* SSH_FX_* status codes (v3) */
enum {
    SFX_OK = 0,
    SFX_EOF = 1,
    SFX_NO_SUCH_FILE = 2,
    SFX_PERMISSION_DENIED = 3,
    SFX_FAILURE = 4,
    SFX_OP_UNSUPPORTED = 8,
};

enum {
    SFXF_READ = 0x1,
    SFXF_WRITE = 0x2,
    SFXF_APPEND = 0x4,
    SFXF_CREAT = 0x8,
    SFXF_TRUNC = 0x10,
    SFXF_EXCL = 0x20,
};

enum {
    ATTR_SIZE = 0x1,
    ATTR_UIDGID = 0x2,
    ATTR_PERMISSIONS = 0x4,
    ATTR_ACMODTIME = 0x8,
    ATTR_EXTENDED = 0x80000000u,
};

typedef struct {
    bool has_size;
    bool has_uidgid;
    bool has_perm;
    bool has_time;
    uint64_t size;
    uint32_t uid;
    uint32_t gid;
    uint32_t perm;
    uint32_t atime;
    uint32_t mtime;
} sftp_attrs;

static bool vpath_normalize(const char *input, char *out, size_t out_size)
{
    if (!out || out_size < 2)
        return false;
    size_t used = 0;
    out[0] = '\0';
    const char *p = input ? input : "";
    while (*p) {
        while (*p == '/')
            ++p;
        if (!*p)
            break;
        const char *slash = strchr(p, '/');
        size_t part = slash ? (size_t)(slash - p) : strlen(p);
        if (part == 1 && p[0] == '.') {
            p += part;
            continue;
        }
        if (part == 2 && p[0] == '.' && p[1] == '.') {
            if (used) {
                char *last = strrchr(out, '/');
                used = last ? (size_t)(last - out) : 0;
                out[used] = '\0';
            }
            p += part;
            continue;
        }
        if (used + 1 + part + 1 > out_size)
            return false;
        out[used++] = '/';
        memcpy(out + used, p, part);
        used += part;
        out[used] = '\0';
        p += part;
    }
    if (!used) {
        out[0] = '/';
        out[1] = '\0';
    }
    return true;
}

static bool sftp_read_path(reader *r, const char *root, char *norm, size_t norm_size,
                           char *disk, size_t disk_size)
{
    char raw[PATH_MAX];
    if (!rd_cstr(r, raw, sizeof(raw)))
        return false;
    if (!vpath_normalize(raw, norm, norm_size))
        return false;
    return pathutil_resolve(root, norm, disk, disk_size);
}

static uint32_t status_from_errno(int err)
{
    switch (err) {
    case ENOENT:
    case ENOTDIR:
    case ELOOP:
        return SFX_NO_SUCH_FILE;
    case EACCES:
    case EPERM:
    case EROFS:
        return SFX_PERMISSION_DENIED;
    default:
        return SFX_FAILURE;
    }
}

static bool sftp_send(ssh_conn *conn, bytebuf *out)
{
    if (out->failed || out->len < 4)
        return false;
    wr32(out->data, (uint32_t)(out->len - 4));
    return send_channel_data(conn, out->data, out->len);
}

static bool sftp_reply_status(ssh_conn *conn, uint32_t id, uint32_t code)
{
    bytebuf out = {0};
    bb_put_u32(&out, 0);
    bb_put_u8(&out, SFXP_STATUS);
    bb_put_u32(&out, id);
    bb_put_u32(&out, code);
    bb_put_cstr(&out, "");
    bb_put_cstr(&out, "");
    bool ok = sftp_send(conn, &out);
    bb_free(&out);
    return ok;
}

static bool sftp_reply_handle(ssh_conn *conn, uint32_t id, uint32_t handle_id)
{
    unsigned char raw[4];
    wr32(raw, handle_id);
    bytebuf out = {0};
    bb_put_u32(&out, 0);
    bb_put_u8(&out, SFXP_HANDLE);
    bb_put_u32(&out, id);
    bb_put_string(&out, raw, 4);
    bool ok = sftp_send(conn, &out);
    bb_free(&out);
    return ok;
}

static void put_attrs(bytebuf *out, const struct stat *st)
{
    bb_put_u32(out, ATTR_SIZE | ATTR_UIDGID | ATTR_PERMISSIONS | ATTR_ACMODTIME);
    bb_put_u64(out, (uint64_t)st->st_size);
    bb_put_u32(out, (uint32_t)st->st_uid);
    bb_put_u32(out, (uint32_t)st->st_gid);
    bb_put_u32(out, (uint32_t)st->st_mode);
    bb_put_u32(out, (uint32_t)st->st_atime);
    bb_put_u32(out, (uint32_t)st->st_mtime);
}

static bool sftp_reply_attrs(ssh_conn *conn, uint32_t id, const struct stat *st)
{
    bytebuf out = {0};
    bb_put_u32(&out, 0);
    bb_put_u8(&out, SFXP_ATTRS);
    bb_put_u32(&out, id);
    put_attrs(&out, st);
    bool ok = sftp_send(conn, &out);
    bb_free(&out);
    return ok;
}

static bool sftp_reply_data(ssh_conn *conn, uint32_t id, const unsigned char *data, size_t len)
{
    bytebuf out = {0};
    bb_put_u32(&out, 0);
    bb_put_u8(&out, SFXP_DATA);
    bb_put_u32(&out, id);
    bb_put_string(&out, data, len);
    bool ok = sftp_send(conn, &out);
    bb_free(&out);
    return ok;
}

static bool parse_attrs(reader *r, sftp_attrs *a)
{
    memset(a, 0, sizeof(*a));
    uint32_t flags = rd_u32v(r);
    if (r->failed)
        return false;
    if (flags & ATTR_SIZE) {
        a->size = rd_u64v(r);
        a->has_size = true;
    }
    if (flags & ATTR_UIDGID) {
        a->uid = rd_u32v(r);
        a->gid = rd_u32v(r);
        a->has_uidgid = true;
    }
    if (flags & ATTR_PERMISSIONS) {
        a->perm = rd_u32v(r);
        a->has_perm = true;
    }
    if (flags & ATTR_ACMODTIME) {
        a->atime = rd_u32v(r);
        a->mtime = rd_u32v(r);
        a->has_time = true;
    }
    if (flags & ATTR_EXTENDED) {
        uint32_t count = rd_u32v(r);
        if (r->failed || count > 64)
            return false;
        for (uint32_t i = 0; i < count; ++i) {
            size_t l = 0;
            if (!rd_string(r, &l) || !rd_string(r, &l) || r->failed)
                return false;
        }
    }
    return !r->failed;
}

static void format_perms(uint32_t mode, char out[11])
{
    char type = '-';
    if (S_ISDIR(mode))
        type = 'd';
    else if (S_ISLNK(mode))
        type = 'l';
    else if (S_ISCHR(mode))
        type = 'c';
    else if (S_ISBLK(mode))
        type = 'b';
    else if (S_ISFIFO(mode))
        type = 'p';
    else if (S_ISSOCK(mode))
        type = 's';
    out[0] = type;
    out[1] = (mode & S_IRUSR) ? 'r' : '-';
    out[2] = (mode & S_IWUSR) ? 'w' : '-';
    out[3] = (mode & S_IXUSR) ? ((mode & S_ISUID) ? 's' : 'x') : ((mode & S_ISUID) ? 'S' : '-');
    out[4] = (mode & S_IRGRP) ? 'r' : '-';
    out[5] = (mode & S_IWGRP) ? 'w' : '-';
    out[6] = (mode & S_IXGRP) ? ((mode & S_ISGID) ? 's' : 'x') : ((mode & S_ISGID) ? 'S' : '-');
    out[7] = (mode & S_IROTH) ? 'r' : '-';
    out[8] = (mode & S_IWOTH) ? 'w' : '-';
    out[9] = (mode & S_IXOTH) ? ((mode & S_ISVTX) ? 't' : 'x') : ((mode & S_ISVTX) ? 'T' : '-');
    out[10] = '\0';
}

static void format_longname(const char *name, const struct stat *st, char *out, size_t out_size)
{
    static const char *months[] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun",
                                   "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
    char perms[11];
    format_perms((uint32_t)st->st_mode, perms);
    time_t now = time(NULL);
    time_t when = st->st_mtime;
    struct tm tm;
    if (!localtime_r(&when, &tm))
        memset(&tm, 0, sizeof(tm));
    int month = tm.tm_mon >= 0 && tm.tm_mon < 12 ? tm.tm_mon : 0;
    char timebuf[32];
    if (when > now - 15552000 && when < now + 3600)
        snprintf(timebuf, sizeof(timebuf), "%s %2d %02d:%02d", months[month],
                 tm.tm_mday, tm.tm_hour, tm.tm_min);
    else
        snprintf(timebuf, sizeof(timebuf), "%s %2d  %d", months[month],
                 tm.tm_mday, tm.tm_year + 1900);
    snprintf(out, out_size, "%s %3u %-8u %-8u %8llu %s %s", perms,
             (unsigned)st->st_nlink, (unsigned)st->st_uid, (unsigned)st->st_gid,
             (unsigned long long)st->st_size, timebuf, name);
}

static bool sftp_reply_name(ssh_conn *conn, uint32_t id, const char *name,
                            const struct stat *st, bool with_attrs)
{
    bytebuf out = {0};
    bb_put_u32(&out, 0);
    bb_put_u8(&out, SFXP_NAME);
    bb_put_u32(&out, id);
    bb_put_u32(&out, 1);
    bb_put_cstr(&out, name);
    if (with_attrs && st) {
        char longname[512];
        format_longname(name, st, longname, sizeof(longname));
        bb_put_cstr(&out, longname);
        put_attrs(&out, st);
    } else {
        bb_put_cstr(&out, name);
        bb_put_u32(&out, 0);
    }
    bool ok = sftp_send(conn, &out);
    bb_free(&out);
    return ok;
}

static sftp_handle *handle_lookup(ssh_conn *conn, const unsigned char *raw, size_t len)
{
    if (!raw || len != 4)
        return NULL;
    uint32_t id = rd32(raw);
    for (int i = 0; i < SFTP_MAX_HANDLES; ++i) {
        if (conn->handles[i].used && conn->handles[i].id == id)
            return &conn->handles[i];
    }
    return NULL;
}

static sftp_handle *handle_alloc(ssh_conn *conn, bool is_dir, int fd, DIR *dir)
{
    for (int i = 0; i < SFTP_MAX_HANDLES; ++i) {
        if (conn->handles[i].used)
            continue;
        uint32_t id = ++conn->next_handle;
        if (!id)
            id = ++conn->next_handle;
        sftp_handle *h = &conn->handles[i];
        h->used = true;
        h->is_dir = is_dir;
        h->fd = fd;
        h->dir = dir;
        h->id = id;
        return h;
    }
    return NULL;
}

static void handle_release(ssh_conn *conn, sftp_handle *h)
{
    if (!h || !h->used)
        return;
    if (h->is_dir) {
        if (h->dir)
            closedir(h->dir);
    } else if (h->fd >= 0) {
        close(h->fd);
    }
    memset(h, 0, sizeof(*h));
    h->fd = -1;
    (void)conn;
}

static int apply_attrs(const sftp_attrs *attrs, const char *disk, int fd)
{
    if (attrs->has_size) {
        int rc = fd >= 0 ? ftruncate(fd, (off_t)attrs->size)
                         : truncate(disk, (off_t)attrs->size);
        if (rc != 0)
            return errno;
    }
    if (attrs->has_perm) {
        int rc = fd >= 0 ? fchmod(fd, (mode_t)(attrs->perm & 07777))
                         : chmod(disk, (mode_t)(attrs->perm & 07777));
        if (rc != 0)
            return errno;
    }
    if (attrs->has_time) {
        struct timespec ts[2] = {
            {.tv_sec = (time_t)attrs->atime, .tv_nsec = 0},
            {.tv_sec = (time_t)attrs->mtime, .tv_nsec = 0},
        };
        int rc = fd >= 0 ? futimens(fd, ts)
                         : utimensat(AT_FDCWD, disk, ts, 0);
        if (rc != 0)
            return errno;
    }
    return 0;
}

static bool sftp_reply_version(ssh_conn *conn)
{
    bytebuf out = {0};
    bb_put_u32(&out, 0);
    bb_put_u8(&out, SFXP_VERSION);
    bb_put_u32(&out, 3);
    bb_put_cstr(&out, "posix-rename@openssh.com");
    bb_put_cstr(&out, "1");
    bb_put_cstr(&out, "fsync@openssh.com");
    bb_put_cstr(&out, "1");
    bool ok = sftp_send(conn, &out);
    bb_free(&out);
    return ok;
}

static bool sftp_do_rename(ssh_conn *conn, uint32_t id, reader *r)
{
    char norm_old[PATH_MAX], disk_old[PATH_MAX];
    char norm_new[PATH_MAX], disk_new[PATH_MAX];
    bool got_old = sftp_read_path(r, conn->server->root, norm_old, sizeof(norm_old),
                                  disk_old, sizeof(disk_old));
    if (!got_old) {
        if (r->failed)
            return false;
        return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
    }
    bool got_new = sftp_read_path(r, conn->server->root, norm_new, sizeof(norm_new),
                                  disk_new, sizeof(disk_new));
    if (!got_new) {
        if (r->failed)
            return false;
        return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
    }
    if (rename(disk_old, disk_new) != 0)
        return sftp_reply_status(conn, id, status_from_errno(errno));
    return sftp_reply_status(conn, id, SFX_OK);
}

static bool sftp_process(ssh_conn *conn, const unsigned char *packet, size_t total)
{
    reader r;
    reader_init(&r, packet + 4, total - 4);
    uint8_t type = rd_u8(&r);
    if (r.failed)
        return false;
    if (type == SFXP_INIT) {
        uint32_t version = rd_u32v(&r);
        (void)version;
        if (r.failed)
            return false;
        return sftp_reply_version(conn);
    }
    uint32_t id = rd_u32v(&r);
    if (r.failed)
        return false;

    power_network_activity();
    switch (type) {
    case SFXP_OPEN: {
        char norm[PATH_MAX], disk[PATH_MAX];
        if (!sftp_read_path(&r, conn->server->root, norm, sizeof(norm), disk, sizeof(disk))) {
            if (r.failed)
                return false;
            return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
        }
        uint32_t pflags = rd_u32v(&r);
        sftp_attrs attrs;
        if (!parse_attrs(&r, &attrs) || r.failed)
            return false;
        int flags;
        if ((pflags & SFXF_READ) && (pflags & SFXF_WRITE))
            flags = O_RDWR;
        else if (pflags & SFXF_WRITE)
            flags = O_WRONLY;
        else
            flags = O_RDONLY;
        if (pflags & SFXF_APPEND)
            flags |= O_APPEND;
        if (pflags & SFXF_CREAT)
            flags |= O_CREAT;
        if (pflags & SFXF_TRUNC)
            flags |= O_TRUNC;
        if (pflags & SFXF_EXCL)
            flags |= O_EXCL;
        flags |= O_CLOEXEC;
        mode_t mode = (attrs.has_perm && (attrs.perm & 0777)) ? (mode_t)(attrs.perm & 0777) : 0644;
        int fd = open(disk, flags, mode);
        if (fd < 0)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        sftp_handle *h = handle_alloc(conn, false, fd, NULL);
        if (!h) {
            close(fd);
            return sftp_reply_status(conn, id, SFX_FAILURE);
        }
        return sftp_reply_handle(conn, id, h->id);
    }
    case SFXP_CLOSE: {
        size_t hlen = 0;
        const unsigned char *raw = rd_string(&r, &hlen);
        if (r.failed)
            return false;
        sftp_handle *h = handle_lookup(conn, raw, hlen);
        if (!h)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        handle_release(conn, h);
        return sftp_reply_status(conn, id, SFX_OK);
    }
    case SFXP_READ: {
        size_t hlen = 0;
        const unsigned char *raw = rd_string(&r, &hlen);
        uint64_t offset = rd_u64v(&r);
        uint32_t want = rd_u32v(&r);
        if (r.failed)
            return false;
        sftp_handle *h = handle_lookup(conn, raw, hlen);
        if (!h || h->is_dir)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        if (want > SFTP_IO_CHUNK)
            want = SFTP_IO_CHUNK;
        if (!want)
            return sftp_reply_data(conn, id, NULL, 0);
        unsigned char *buffer = malloc(want);
        if (!buffer)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        ssize_t got = pread(h->fd, buffer, want, (off_t)offset);
        if (got < 0) {
            int err = errno;
            free(buffer);
            return sftp_reply_status(conn, id, status_from_errno(err));
        }
        if (got == 0) {
            free(buffer);
            return sftp_reply_status(conn, id, SFX_EOF);
        }
        transfer_stats_add_download((uint64_t)got);
        bool ok = sftp_reply_data(conn, id, buffer, (size_t)got);
        free(buffer);
        return ok;
    }
    case SFXP_WRITE: {
        size_t hlen = 0;
        const unsigned char *raw = rd_string(&r, &hlen);
        uint64_t offset = rd_u64v(&r);
        size_t dlen = 0;
        const unsigned char *data = rd_string(&r, &dlen);
        if (r.failed || !data)
            return false;
        sftp_handle *h = handle_lookup(conn, raw, hlen);
        if (!h || h->is_dir)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        ssize_t wrote = pwrite(h->fd, data, dlen, (off_t)offset);
        if (wrote < 0)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        if ((size_t)wrote != dlen)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        transfer_stats_add_upload((uint64_t)dlen);
        return sftp_reply_status(conn, id, SFX_OK);
    }
    case SFXP_LSTAT:
    case SFXP_STAT: {
        char norm[PATH_MAX], disk[PATH_MAX];
        if (!sftp_read_path(&r, conn->server->root, norm, sizeof(norm), disk, sizeof(disk))) {
            if (r.failed)
                return false;
            return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
        }
        struct stat st;
        int rc = type == SFXP_STAT ? stat(disk, &st) : lstat(disk, &st);
        if (rc != 0)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        return sftp_reply_attrs(conn, id, &st);
    }
    case SFXP_FSTAT: {
        size_t hlen = 0;
        const unsigned char *raw = rd_string(&r, &hlen);
        if (r.failed)
            return false;
        sftp_handle *h = handle_lookup(conn, raw, hlen);
        if (!h || h->is_dir)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        struct stat st;
        if (fstat(h->fd, &st) != 0)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        return sftp_reply_attrs(conn, id, &st);
    }
    case SFXP_SETSTAT: {
        char norm[PATH_MAX], disk[PATH_MAX];
        if (!sftp_read_path(&r, conn->server->root, norm, sizeof(norm), disk, sizeof(disk))) {
            if (r.failed)
                return false;
            return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
        }
        sftp_attrs attrs;
        if (!parse_attrs(&r, &attrs) || r.failed)
            return false;
        int err = apply_attrs(&attrs, disk, -1);
        return sftp_reply_status(conn, id, err ? status_from_errno(err) : SFX_OK);
    }
    case SFXP_FSETSTAT: {
        size_t hlen = 0;
        const unsigned char *raw = rd_string(&r, &hlen);
        sftp_attrs attrs;
        if (!parse_attrs(&r, &attrs) || r.failed)
            return false;
        sftp_handle *h = handle_lookup(conn, raw, hlen);
        if (!h || h->is_dir)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        int err = apply_attrs(&attrs, NULL, h->fd);
        return sftp_reply_status(conn, id, err ? status_from_errno(err) : SFX_OK);
    }
    case SFXP_OPENDIR: {
        char norm[PATH_MAX], disk[PATH_MAX];
        if (!sftp_read_path(&r, conn->server->root, norm, sizeof(norm), disk, sizeof(disk))) {
            if (r.failed)
                return false;
            return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
        }
        DIR *dir = opendir(disk);
        if (!dir)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        sftp_handle *h = handle_alloc(conn, true, -1, dir);
        if (!h) {
            closedir(dir);
            return sftp_reply_status(conn, id, SFX_FAILURE);
        }
        return sftp_reply_handle(conn, id, h->id);
    }
    case SFXP_READDIR: {
        size_t hlen = 0;
        const unsigned char *raw = rd_string(&r, &hlen);
        if (r.failed)
            return false;
        sftp_handle *h = handle_lookup(conn, raw, hlen);
        if (!h || !h->is_dir || !h->dir)
            return sftp_reply_status(conn, id, SFX_FAILURE);
        struct dirent *entry = NULL;
        do {
            entry = readdir(h->dir);
        } while (entry && (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")));
        if (!entry)
            return sftp_reply_status(conn, id, SFX_EOF);
        struct stat st;
        memset(&st, 0, sizeof(st));
        if (fstatat(dirfd(h->dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0)
            st.st_mode = S_IFREG | 0644;
        return sftp_reply_name(conn, id, entry->d_name, &st, true);
    }
    case SFXP_REMOVE: {
        char norm[PATH_MAX], disk[PATH_MAX];
        if (!sftp_read_path(&r, conn->server->root, norm, sizeof(norm), disk, sizeof(disk))) {
            if (r.failed)
                return false;
            return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
        }
        if (unlink(disk) != 0)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        return sftp_reply_status(conn, id, SFX_OK);
    }
    case SFXP_MKDIR: {
        char norm[PATH_MAX], disk[PATH_MAX];
        if (!sftp_read_path(&r, conn->server->root, norm, sizeof(norm), disk, sizeof(disk))) {
            if (r.failed)
                return false;
            return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
        }
        sftp_attrs attrs;
        if (!parse_attrs(&r, &attrs) || r.failed)
            return false;
        mode_t mode = (attrs.has_perm && (attrs.perm & 0777)) ? (mode_t)(attrs.perm & 0777) : 0755;
        if (mkdir(disk, mode) != 0)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        return sftp_reply_status(conn, id, SFX_OK);
    }
    case SFXP_RMDIR: {
        char norm[PATH_MAX], disk[PATH_MAX];
        if (!sftp_read_path(&r, conn->server->root, norm, sizeof(norm), disk, sizeof(disk))) {
            if (r.failed)
                return false;
            return sftp_reply_status(conn, id, SFX_PERMISSION_DENIED);
        }
        if (rmdir(disk) != 0)
            return sftp_reply_status(conn, id, status_from_errno(errno));
        return sftp_reply_status(conn, id, SFX_OK);
    }
    case SFXP_REALPATH: {
        char raw[PATH_MAX], norm[PATH_MAX], disk[PATH_MAX];
        if (!rd_cstr(&r, raw, sizeof(raw)))
            return false;
        /* Like OpenSSH's sftp-server: a canonicalised answer even for paths
         * that do not exist yet — scp -r and the GUI clients use REALPATH to
         * work out the parent directory before creating the target. */
        if (!vpath_normalize(raw, norm, sizeof(norm)) ||
            !pathutil_resolve(conn->server->root, norm, disk, sizeof(disk)))
            return sftp_reply_status(conn, id, SFX_NO_SUCH_FILE);
        return sftp_reply_name(conn, id, norm, NULL, false);
    }
    case SFXP_RENAME:
        return sftp_do_rename(conn, id, &r);
    case SFXP_READLINK:
    case SFXP_SYMLINK:
        return sftp_reply_status(conn, id, SFX_OP_UNSUPPORTED);
    case SFXP_EXTENDED: {
        size_t elen = 0;
        const unsigned char *ext = rd_string(&r, &elen);
        if (r.failed || !ext)
            return false;
        if (elen == 24 && !memcmp(ext, "posix-rename@openssh.com", 24))
            return sftp_do_rename(conn, id, &r);
        if (elen == 17 && !memcmp(ext, "fsync@openssh.com", 17)) {
            size_t hlen = 0;
            const unsigned char *raw = rd_string(&r, &hlen);
            if (r.failed)
                return false;
            sftp_handle *h = handle_lookup(conn, raw, hlen);
            if (!h || h->is_dir)
                return sftp_reply_status(conn, id, SFX_FAILURE);
            if (fsync(h->fd) != 0)
                return sftp_reply_status(conn, id, status_from_errno(errno));
            return sftp_reply_status(conn, id, SFX_OK);
        }
        return sftp_reply_status(conn, id, SFX_OP_UNSUPPORTED);
    }
    default:
        return sftp_reply_status(conn, id, SFX_OP_UNSUPPORTED);
    }
}

/* ------------------------------------------------------------------ */
/* Session and server lifecycle                                        */
/* ------------------------------------------------------------------ */

static void ssh_session(ssh_conn *conn)
{
    if (!ssh_send_banner(conn))
        return;
    if (!ssh_recv_banner(conn))
        return;
    if (!ssh_send_kexinit(conn))
        return;
    if (!ssh_recv_kexinit(conn))
        return;
    if (!ssh_kex(conn))
        return;
    if (!ssh_authenticate(conn))
        return;

    while (!conn->server->stopping) {
        const unsigned char *payload = NULL;
        size_t len = 0;
        if (!read_packet(conn, &payload, &len))
            break;
        if (!handle_channel_message(conn, payload, len))
            break;
        if (conn->channel_closed)
            break;
        if (conn->sftp_active && conn->in_len) {
            if (!drain_sftp(conn))
                break;
        }
        if (conn->peer_eof)
            break;
    }
    if (conn->channel_open && !conn->channel_closed) {
        /* exit-status first: OpenSSH decides the session status from it, and
         * without one ssh exits 255 (so scp reports a failed copy even when
         * every byte arrived). Only the SFTP subsystem/exec runs here, and it
         * ends successfully. */
        bytebuf exit_status = {0};
        bb_put_u8(&exit_status, 98);
        bb_put_u32(&exit_status, conn->client_chan);
        bb_put_cstr(&exit_status, "exit-status");
        bb_put_u8(&exit_status, 0);
        bb_put_u32(&exit_status, 0);
        if (!exit_status.failed)
            (void)send_packet(conn, exit_status.data, exit_status.len);
        bb_free(&exit_status);

        /* Say "no more data" first, then keep serving whatever the client
         * still has in flight and let *it* close the channel. Closing the
         * channel straight away makes OpenSSH free it under the client, which
         * shows up as a broken pipe and "Exit status -1" (scp exits 1 after a
         * perfectly complete transfer). */
        unsigned char eof[5];
        eof[0] = 96;
        wr32(eof + 1, conn->client_chan);
        if (send_packet(conn, eof, sizeof(eof))) {
            conn->graceful_wait = true;
            while (!conn->channel_closed && !conn->server->stopping) {
                const unsigned char *payload = NULL;
                size_t len = 0;
                if (!read_packet(conn, &payload, &len))
                    break;
                if (!handle_channel_message(conn, payload, len))
                    break;
                if (conn->sftp_active && conn->in_len && !drain_sftp(conn))
                    break;
                if (conn->peer_eof && !conn->in_len)
                    break;
            }
            unsigned char close_msg[5];
            close_msg[0] = 97;
            wr32(close_msg + 1, conn->client_chan);
            (void)send_packet(conn, close_msg, sizeof(close_msg));
            conn->channel_closed = true;
            /* Let the client answer with its own CLOSE/DISCONNECT instead of
             * having the TCP connection torn down under it. */
            for (int i = 0; i < 4; ++i) {
                const unsigned char *tail = NULL;
                size_t tail_len = 0;
                if (!read_packet(conn, &tail, &tail_len))
                    break;
                if (tail[0] == 1)
                    break;
            }
        }
    }
}

typedef struct {
    sftp_server *server;
    int fd;
} sftp_worker_arg;

static void *sftp_worker(void *argument)
{
    sftp_worker_arg *arg = argument;
    sftp_server *server = arg->server;
    ssh_conn *conn = calloc(1, sizeof(*conn));
    if (conn) {
        conn->fd = arg->fd;
        conn->server = server;
        conn->api = crypto_get();
        for (int i = 0; i < SFTP_MAX_HANDLES; ++i)
            conn->handles[i].fd = -1;
        rng_seed(conn);
        ssh_session(conn);
        for (int i = 0; i < SFTP_MAX_HANDLES; ++i) {
            if (conn->handles[i].used)
                handle_release(conn, &conn->handles[i]);
        }
        if (conn->rx_cipher && conn->api)
            conn->api->cipher_ctx_free(conn->rx_cipher);
        if (conn->tx_cipher && conn->api)
            conn->api->cipher_ctx_free(conn->tx_cipher);
        free(conn->rx_raw);
        free(conn->rx_plain);
        free(conn->tx_plain);
        free(conn->tx_out);
        free(conn->in);
        bb_free(&conn->client_kexinit);
        bb_free(&conn->server_kexinit);
        free(conn);
    }
    close(arg->fd);
    free(arg);
    pthread_mutex_lock(&server->lock);
    if (server->workers > 0)
        --server->workers;
    pthread_cond_broadcast(&server->cond);
    pthread_mutex_unlock(&server->lock);
    return NULL;
}

static void *sftp_accept_thread(void *argument)
{
    sftp_server *server = argument;
    while (!server->stopping) {
        struct pollfd pfd = {.fd = server->listen_fd, .events = POLLIN, .revents = 0};
        int ready = poll(&pfd, 1, -1);
        if (ready <= 0 || server->stopping)
            continue;
        int fd = accept(server->listen_fd, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)
                continue;
            break;
        }
        pthread_mutex_lock(&server->lock);
        bool overloaded = server->workers >= SFTP_MAX_WORKERS;
        if (!overloaded)
            ++server->workers;
        pthread_mutex_unlock(&server->lock);
        if (overloaded) {
            close(fd);
            continue;
        }
        sftp_worker_arg *arg = malloc(sizeof(*arg));
        if (!arg) {
            pthread_mutex_lock(&server->lock);
            --server->workers;
            pthread_cond_broadcast(&server->cond);
            pthread_mutex_unlock(&server->lock);
            close(fd);
            continue;
        }
        arg->server = server;
        arg->fd = fd;
        pthread_attr_t attributes;
        pthread_attr_init(&attributes);
        pthread_attr_setstacksize(&attributes, 512 * 1024);
        pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
        pthread_t thread;
        if (pthread_create(&thread, &attributes, sftp_worker, arg) != 0) {
            pthread_attr_destroy(&attributes);
            pthread_mutex_lock(&server->lock);
            --server->workers;
            pthread_cond_broadcast(&server->cond);
            pthread_mutex_unlock(&server->lock);
            free(arg);
            close(fd);
            continue;
        }
        pthread_attr_destroy(&attributes);
    }
    return NULL;
}

static bool load_host_key(sftp_server *server, char *error, size_t error_size)
{
    const char *path = APP_DATA_ROOT "/host_key_ed25519";
    bool have_key = false;
    FILE *file = fopen(path, "rb");
    if (file) {
        have_key = fread(server->host_seed, 1, sizeof(server->host_seed), file) ==
                   sizeof(server->host_seed);
        fclose(file);
    }
    if (!have_key) {
        os_random(server->host_seed, sizeof(server->host_seed));
        mkdir(APP_DATA_ROOT, 0755);
        file = fopen(path, "wb");
        if (file) {
            (void)fwrite(server->host_seed, 1, sizeof(server->host_seed), file);
            fclose(file);
        }
    }
    const crypto_api *api = crypto_get();
    EVP_PKEY *pkey = api->new_raw_private_key(NID_ED25519, NULL, server->host_seed, 32);
    if (!pkey) {
        if (error && error_size)
            snprintf(error, error_size, "Ed25519 host key unavailable");
        return false;
    }
    size_t len = sizeof(server->host_pub);
    bool ok = api->get_raw_public_key(pkey, server->host_pub, &len) == 1 && len == 32;
    api->pkey_free(pkey);
    if (!ok && error && error_size)
        snprintf(error, error_size, "Ed25519 host key invalid");
    return ok;
}

/* The fingerprint SSH clients show when a connection is first accepted:
 * SHA-256 over the wire-format public key blob (string "ssh-ed25519" +
 * string key), base64, "SHA256:"-prefixed — byte-identical to what
 * `ssh-keygen -l`, WinSCP, FileZilla and OpenSSH print, so the badge on the
 * player's screen can be compared against the client's prompt. */
void sftp_server_fingerprint(const sftp_server *server, char *out, size_t out_size)
{
    if (!out || out_size == 0)
        return;
    out[0] = '\0';
    if (!server)
        return;
    unsigned char blob[4 + 11 + 4 + 32];
    unsigned char *p = blob;
    *p++ = 0;
    *p++ = 0;
    *p++ = 0;
    *p++ = 11;
    memcpy(p, "ssh-ed25519", 11);
    p += 11;
    *p++ = 0;
    *p++ = 0;
    *p++ = 0;
    *p++ = 32;
    memcpy(p, server->host_pub, 32);
    unsigned char digest[32];
    sha256_ctx ctx;
    sha256_init(&ctx);
    sha256_update(&ctx, blob, sizeof(blob));
    sha256_final(&ctx, digest);
    char encoded[64];
    if (!base64_encode(digest, sizeof(digest), encoded, sizeof(encoded)))
        return;
    snprintf(out, out_size, "SHA256:%s", encoded);
}

sftp_server *sftp_server_start(const char *root, int port, char *error, size_t error_size)
{
    if (error && error_size)
        error[0] = '\0';
    /* SFTP clients always ask for a login and a password, so the server
     * never runs without one: with an empty access password the login would
     * be open on the LAN and there would be no credentials to show under
     * the QR either. Refuse to start instead. */
    const char *secret = access_secret();
    if (!secret || !*secret) {
        if (error && error_size)
            snprintf(error, error_size, "SFTP needs a non-empty access password");
        return NULL;
    }
    if (!crypto_get()) {
        if (error && error_size)
            snprintf(error, error_size, "libcrypto unavailable");
        return NULL;
    }

    char root_real[PATH_MAX];
    if (!realpath(root, root_real)) {
        if (error && error_size)
            snprintf(error, error_size, "Share root %s is missing", root);
        return NULL;
    }

    sftp_server *server = calloc(1, sizeof(*server));
    if (!server) {
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        return NULL;
    }
    snprintf(server->root, sizeof(server->root), "%s", root_real);
    pthread_mutex_init(&server->lock, NULL);
    pthread_cond_init(&server->cond, NULL);
    if (!load_host_key(server, error, error_size)) {
        pthread_cond_destroy(&server->cond);
        pthread_mutex_destroy(&server->lock);
        free(server);
        return NULL;
    }

    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        if (error && error_size)
            snprintf(error, error_size, "socket: %s", strerror(errno));
        pthread_cond_destroy(&server->cond);
        pthread_mutex_destroy(&server->lock);
        free(server);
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
        pthread_cond_destroy(&server->cond);
        pthread_mutex_destroy(&server->lock);
        free(server);
        return NULL;
    }
    if (listen(fd, 4) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "listen: %s", strerror(errno));
        close(fd);
        pthread_cond_destroy(&server->cond);
        pthread_mutex_destroy(&server->lock);
        free(server);
        return NULL;
    }
    server->listen_fd = fd;
    int start_error = pipe2(server->stop_pipe, O_CLOEXEC);
    if (!start_error) {
        start_error = pthread_create(&server->accept_thread, NULL, sftp_accept_thread, server);
        if (start_error) {
            close(server->stop_pipe[0]);
            close(server->stop_pipe[1]);
            errno = start_error;
        }
    }
    if (start_error) {
        if (error && error_size)
            snprintf(error, error_size, "thread: %s", strerror(errno));
        close(fd);
        pthread_cond_destroy(&server->cond);
        pthread_mutex_destroy(&server->lock);
        free(server);
        return NULL;
    }
    return server;
}

void sftp_server_stop(sftp_server *server)
{
    if (!server)
        return;
    server->stopping = true;
    /* Persistent POLLHUP wakes all workers, including late arrivals. */
    close(server->stop_pipe[1]);
    shutdown(server->listen_fd, SHUT_RDWR);
    pthread_join(server->accept_thread, NULL);
    pthread_mutex_lock(&server->lock);
    while (server->workers > 0)
        pthread_cond_wait(&server->cond, &server->lock);
    pthread_mutex_unlock(&server->lock);
    close(server->stop_pipe[0]);
    close(server->listen_fd);
    pthread_cond_destroy(&server->cond);
    pthread_mutex_destroy(&server->lock);
    free(server);
}





