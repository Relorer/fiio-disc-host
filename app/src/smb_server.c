#include "smb_server.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>

#include "app.h"
#include "link_settings.h"
#include "pathutil.h"
#include "transfer_stats.h"
#include "power_manager.h"

#define SMB_HANDLES 64
#define SMB_MAX_MESSAGE (4u * 1024 * 1024)

static void smb_dbg(const char *fmt, ...);

/* NT statuses (MS-ERREF). */
#define NT_OK 0x00000000u
#define NT_NOT_SUPPORTED 0xC0000002u
#define NT_INVALID_PARAMETER 0xC000000Du
#define NT_NO_SUCH_FILE 0xC000000Fu
#define NT_END_OF_FILE 0xC0000011u
#define NT_MORE_PROCESSING 0xC0000016u
#define NT_NO_MORE_FILES 0x80000006u
#define NT_BUFFER_OVERFLOW 0x80000005u
#define NT_ACCESS_DENIED 0xC0000022u
#define NT_OBJECT_NAME_NOT_FOUND 0xC0000034u
#define NT_OBJECT_NAME_COLLISION 0xC0000035u
#define NT_OBJECT_PATH_NOT_FOUND 0xC000003Au
#define NT_LOGON_FAILURE 0xC000006Du

/* SMB2 command codes. */
#define CMD_NEGOTIATE 0x0000u
#define CMD_SESSION_SETUP 0x0001u
#define CMD_LOGOFF 0x0002u
#define CMD_TREE_CONNECT 0x0003u
#define CMD_TREE_DISCONNECT 0x0004u
#define CMD_CREATE 0x0005u
#define CMD_CLOSE 0x0006u
#define CMD_FLUSH 0x0007u
#define CMD_READ 0x0008u
#define CMD_WRITE 0x0009u
#define CMD_IOCTL 0x000Bu
#define CMD_ECHO 0x000Du
#define CMD_QUERY_DIRECTORY 0x000Eu
#define CMD_QUERY_INFO 0x0010u
#define CMD_SET_INFO 0x0011u

/* File information classes. */
#define FII_DIRECTORY 1
#define FII_FULL_DIRECTORY 2
#define FII_BOTH_DIRECTORY 3
#define FII_BASIC 4
#define FII_STANDARD 5
#define FII_INTERNAL 6
#define FII_NAME 9
#define FII_RENAME 10
#define FII_NAMES 12
#define FII_DISPOSITION 13
#define FII_ALLOCATION 19
#define FII_EOF 20
#define FII_NETWORK_OPEN 34
#define FII_ATTRIBUTE_TAG 35
#define FII_ID_BOTH_DIRECTORY 37
#define FII_ID_FULL_DIRECTORY 38

/* CreateDisposition values. */
#define DISP_SUPERSEDE 0
#define DISP_OPEN 1
#define DISP_CREATE 2
#define DISP_OPEN_IF 3
#define DISP_OVERWRITE 4
#define DISP_OVERWRITE_IF 5

/* NTLM flag bits we care about. */
#define NTLM_UNICODE 0x00000001u

/* ------------------------------------------------------------------ */
/* Little-endian accessors                                             */
/* ------------------------------------------------------------------ */

static uint32_t rd32(const unsigned char *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static uint16_t rd16(const unsigned char *p)
{
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint64_t rd64(const unsigned char *p)
{
    return (uint64_t)rd32(p) | ((uint64_t)rd32(p + 4) << 32);
}

static void wr16(unsigned char *p, uint16_t v)
{
    p[0] = (unsigned char)(v & 0xFF);
    p[1] = (unsigned char)(v >> 8);
}

static void wr32(unsigned char *p, uint32_t v)
{
    p[0] = (unsigned char)(v & 0xFF);
    p[1] = (unsigned char)((v >> 8) & 0xFF);
    p[2] = (unsigned char)((v >> 16) & 0xFF);
    p[3] = (unsigned char)(v >> 24);
}

static void wr64(unsigned char *p, uint64_t v)
{
    wr32(p, (uint32_t)v);
    wr32(p + 4, (uint32_t)(v >> 32));
}

static uint32_t rotl32(uint32_t x, int n)
{
    return (x << n) | (x >> (32 - n));
}

/* ------------------------------------------------------------------ */
/* MD4 (RFC 1318) and MD5 (RFC 1321) + HMAC-MD5                       */
/* ------------------------------------------------------------------ */

typedef struct {
    uint32_t state[4];
    uint64_t count;
    unsigned char block[64];
} md_ctx;

/* Register argument order of every MD4/MD5 round step: the RFC lists the
 * calls as FF(a,b,c,d), FF(d,a,b,c), FF(c,d,a,b), FF(b,c,d,a), ... */
static const int step_idx[4][4] = {{0, 1, 2, 3}, {3, 0, 1, 2}, {2, 3, 0, 1}, {1, 2, 3, 0}};

static void md4_block(uint32_t st[4], const unsigned char *b)
{
    uint32_t x[16];
    for (int i = 0; i < 16; ++i)
        x[i] = rd32(b + i * 4);
    uint32_t r[4] = {st[0], st[1], st[2], st[3]};
    static const int sh[3][16] = {
        {3, 7, 11, 19, 3, 7, 11, 19, 3, 7, 11, 19, 3, 7, 11, 19},
        {3, 5, 9, 13, 3, 5, 9, 13, 3, 5, 9, 13, 3, 5, 9, 13},
        {3, 9, 11, 15, 3, 9, 11, 15, 3, 9, 11, 15, 3, 9, 11, 15},
    };
    static const int ord[3][16] = {
        {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15},
        {0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15},
        {0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15},
    };
    for (int round = 0; round < 3; ++round)
        for (int i = 0; i < 16; ++i) {
            const int *s = step_idx[i & 3];
            uint32_t u = r[s[1]], v = r[s[2]], w = r[s[3]];
            uint32_t f;
            if (round == 0)
                f = (u & v) | (~u & w);
            else if (round == 1)
                f = (u & v) | (u & w) | (v & w);
            else
                f = u ^ v ^ w;
            uint32_t k = round == 1 ? 0x5A827999u : (round == 2 ? 0x6ED9EBA1u : 0u);
            r[s[0]] = rotl32(r[s[0]] + f + k + x[ord[round][i]], sh[round][i]);
        }
    st[0] += r[0]; st[1] += r[1]; st[2] += r[2]; st[3] += r[3];
}

static void md5_block(uint32_t st[4], const unsigned char *b)
{
    static const uint32_t k[64] = {
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
        0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
        0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
        0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
        0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
        0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
        0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
        0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391};
    static const int s[64] = {
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21};
    uint32_t x[16];
    for (int i = 0; i < 16; ++i)
        x[i] = rd32(b + i * 4);
    uint32_t r[4] = {st[0], st[1], st[2], st[3]};
    for (int i = 0; i < 64; ++i) {
        const int *sidx = step_idx[i & 3];
        uint32_t u = r[sidx[1]], v = r[sidx[2]], w = r[sidx[3]];
        uint32_t f;
        int g;
        if (i < 16) {
            f = (u & v) | (~u & w);
            g = i;
        } else if (i < 32) {
            f = (u & w) | (v & (~w & 0xFFFFFFFFu));
            g = (5 * i + 1) & 15;
        } else if (i < 48) {
            f = u ^ v ^ w;
            g = (3 * i + 5) & 15;
        } else {
            f = v ^ (u | (~w & 0xFFFFFFFFu));
            g = (7 * i) & 15;
        }
        r[sidx[0]] = rotl32(r[sidx[0]] + f + k[i] + x[g], s[i]) + u;
    }
    st[0] += r[0]; st[1] += r[1]; st[2] += r[2]; st[3] += r[3];
}

static void md_common_init(md_ctx *ctx, void (*block)(uint32_t [4], const unsigned char *))
{
    (void)block;
    ctx->state[0] = 0x67452301u;
    ctx->state[1] = 0xefcdab89u;
    ctx->state[2] = 0x98badcfEu;
    ctx->state[3] = 0x10325476u;
    ctx->count = 0;
}

static void md_common_update(md_ctx *ctx, const unsigned char *data, size_t len,
                             void (*block)(uint32_t [4], const unsigned char *))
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
        block(ctx->state, ctx->block);
        data += fill;
        len -= fill;
    }
    while (len >= 64) {
        block(ctx->state, data);
        data += 64;
        len -= 64;
    }
    if (len)
        memcpy(ctx->block, data, len);
}

static void md_common_final(md_ctx *ctx, unsigned char out[16],
                            void (*block)(uint32_t [4], const unsigned char *))
{
    /* The length field records the message size in bits BEFORE padding. */
    uint64_t bits = ctx->count * 8;
    unsigned char pad = 0x80;
    md_common_update(ctx, &pad, 1, block);
    pad = 0x00;
    while ((ctx->count & 63) != 56)
        md_common_update(ctx, &pad, 1, block);
    unsigned char len_le[8];
    for (int i = 0; i < 8; ++i)
        len_le[i] = (unsigned char)(bits >> (8 * i));
    md_common_update(ctx, len_le, 8, block);
    for (int i = 0; i < 4; ++i)
        wr32(out + i * 4, ctx->state[i]);
}

static void md4_hash(const void *data, size_t len, unsigned char out[16])
{
    md_ctx ctx;
    md_common_init(&ctx, md4_block);
    md_common_update(&ctx, (const unsigned char *)data, len, md4_block);
    md_common_final(&ctx, out, md4_block);
}

static void md5_hash(const void *data, size_t len, unsigned char out[16])
{
    md_ctx ctx;
    md_common_init(&ctx, md5_block);
    md_common_update(&ctx, (const unsigned char *)data, len, md5_block);
    md_common_final(&ctx, out, md5_block);
}

static void hmac_md5(const unsigned char *key, size_t keylen,
                     const unsigned char *data, size_t datalen, unsigned char out[16])
{
    unsigned char k[64] = {0};
    unsigned char thash[16];
    if (keylen > 64) {
        md5_hash(key, keylen, thash);
        memcpy(k, thash, 16);
    } else {
        memcpy(k, key, keylen);
    }
    unsigned char ik[64], ok[64];
    for (int i = 0; i < 64; ++i) {
        ik[i] = (unsigned char)(k[i] ^ 0x36);
        ok[i] = (unsigned char)(k[i] ^ 0x5c);
    }
    md_ctx ctx;
    md_common_init(&ctx, md5_block);
    md_common_update(&ctx, ik, 64, md5_block);
    md_common_update(&ctx, data, datalen, md5_block);
    md_common_final(&ctx, thash, md5_block);
    md_common_init(&ctx, md5_block);
    md_common_update(&ctx, ok, 64, md5_block);
    md_common_update(&ctx, thash, 16, md5_block);
    md_common_final(&ctx, out, md5_block);
}

/* SHA-256 and HMAC-SHA-256 for SMB2 message signing (SMB 2.0.2/2.1). */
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

static void hmac_sha256(const unsigned char *key, size_t keylen,
                        const unsigned char *data, size_t datalen, unsigned char out[32])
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
    sha256_update(&ctx, data, datalen);
    sha256_final(&ctx, inner);
    sha256_init(&ctx);
    sha256_update(&ctx, opad, 64);
    sha256_update(&ctx, inner, 32);
    sha256_final(&ctx, out);
}

/* ------------------------------------------------------------------ */
/* Encoding helpers                                                    */
/* ------------------------------------------------------------------ */

/* BMP-only UTF-16LE -> UTF-8; surrogate pairs are joined, lone surrogates
 * are replaced by U+FFFD. */
static size_t utf16le_to_utf8(const unsigned char *src, size_t byte_len,
                              char *dst, size_t dst_size)
{
    size_t out = 0;
    size_t i = 0;
    while (i + 1 < byte_len) {
        uint32_t cp = (uint32_t)src[i] | ((uint32_t)src[i + 1] << 8);
        i += 2;
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < byte_len) {
            uint32_t lo = (uint32_t)src[i] | ((uint32_t)src[i + 1] << 8);
            if (lo >= 0xDC00 && lo <= 0xDFFF) {
                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                i += 2;
            } else {
                cp = 0xFFFD;
            }
        } else if (cp >= 0xD800 && cp <= 0xDFFF) {
            cp = 0xFFFD;
        }
        char enc[4];
        size_t n;
        if (cp < 0x80) {
            enc[0] = (char)cp;
            n = 1;
        } else if (cp < 0x800) {
            enc[0] = (char)(0xC0 | (cp >> 6));
            enc[1] = (char)(0x80 | (cp & 0x3F));
            n = 2;
        } else if (cp < 0x10000) {
            enc[0] = (char)(0xE0 | (cp >> 12));
            enc[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
            enc[2] = (char)(0x80 | (cp & 0x3F));
            n = 3;
        } else {
            enc[0] = (char)(0xF0 | (cp >> 18));
            enc[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
            enc[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
            enc[3] = (char)(0x80 | (cp & 0x3F));
            n = 4;
        }
        if (out + n >= dst_size)
            break;
        memcpy(dst + out, enc, n);
        out += n;
    }
    dst[out] = '\0';
    return out;
}

/* UTF-8 -> UTF-16LE (invalid bytes become '?'). Returns bytes written. */
static size_t utf8_to_utf16le(const char *src, unsigned char *dst, size_t dst_size)
{
    size_t out = 0;
    size_t i = 0;
    while (src[i] && out + 2 <= dst_size) {
        unsigned char ch = (unsigned char)src[i];
        uint32_t cp;
        size_t n;
        if (ch < 0x80) {
            cp = ch;
            n = 1;
        } else if ((ch & 0xE0) == 0xC0) {
            cp = (uint32_t)(ch & 0x1F);
            n = 2;
        } else if ((ch & 0xF0) == 0xE0) {
            cp = (uint32_t)(ch & 0x0F);
            n = 3;
        } else if ((ch & 0xF8) == 0xF0) {
            cp = (uint32_t)(ch & 0x07);
            n = 4;
        } else {
            cp = '?';
            n = 1;
        }
        if (n > 1) {
            for (size_t j = 1; j < n && src[i + j]; ++j)
                cp = (cp << 6) | ((unsigned char)src[i + j] & 0x3F);
        }
        i += n;
        dst[out++] = (unsigned char)(cp & 0xFF);
        dst[out++] = (unsigned char)((cp >> 8) & 0xFF);
    }
    return out;
}

#define SMB_DIALECT_202 0x0202u
#define SMB_DIALECT_210 0x0210u
#define SMB2_GLOBAL_CAP_LARGE_MTU 0x00000004u
#define SMB2_FLAGS_SERVER_TO_REDIR 0x00000001u
#define SMB2_FLAGS_RELATED_OPERATIONS 0x00000004u
#define SMB2_FLAGS_SIGNED 0x00000008u
#define SMB2_SHARE_TYPE_DISK 0x01u
#define SMB2_SHARE_TYPE_PIPE 0x02u

static uint64_t now_filetime(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)(ts.tv_sec + 11644473600LL) * 10000000ULL +
           (uint64_t)(ts.tv_nsec / 100);
}

static uint64_t filetime_of(const struct stat *st, int which)
{
    struct timespec ts;
    switch (which) {
    case 0: ts = st->st_atim; break;
    case 1: ts = st->st_mtim; break;
    default: ts = st->st_ctim; break;
    }
    return (uint64_t)(ts.tv_sec + 11644473600LL) * 10000000ULL +
           (uint64_t)(ts.tv_nsec / 100);
}

/* ------------------------------------------------------------------ */
/* Server and connection state                                         */
/* ------------------------------------------------------------------ */

struct smb_server {
    int listen_fd;
    _Atomic bool stopping;
    pthread_t accept_thread;
    pthread_mutex_t lock;
    pthread_cond_t empty;
    struct smb_conn *clients;
    char root[PATH_MAX];
};

typedef struct {
    int fd;
    bool is_dir;
    bool used;
    DIR *dir;
    bool dir_started;
    char dir_pattern[1024];
    char *path;
    bool delete_on_close;
} smb_handle;

typedef struct smb_conn {
    smb_server *server;
    struct smb_conn *next;
    int fd;
    char root[PATH_MAX];
    uint64_t message_id;
    uint64_t session_id;
    uint32_t tree_id;
    uint16_t dialect;
    uint32_t capabilities;
    uint16_t req_credits;
    uint16_t req_credit_charge;
    uint64_t last_volatile_id;
    bool related_op;
    bool session_ok;
    bool session_guest; /* established without credentials (password off) */
    bool spnego; /* client wraps NTLMSSP in SPNEGO ASN.1 */
    uint8_t challenge[8];
    unsigned char session_key[16];
    bool has_session_key;
    uint64_t server_start_time;
    smb_handle handles[SMB_HANDLES];
} smb_conn;

/* ------------------------------------------------------------------ */
/* Socket helpers                                                      */
/* ------------------------------------------------------------------ */

static ssize_t read_full(int fd, void *buf, size_t len)
{
    size_t done = 0;
    while (done < len) {
        ssize_t n = recv(fd, (char *)buf + done, len - done, 0);
        if (n <= 0)
            return n;
        done += (size_t)n;
    }
    return (ssize_t)done;
}

static bool send_all(int fd, const void *data, size_t len)
{
    const char *p = (const char *)data;
    while (len) {
        ssize_t n = send(fd, p, len, 0);
        if (n <= 0)
            return false;
        p += n;
        len -= (size_t)n;
    }
    return true;
}

/* One SMB2 PDU with its 4-byte NetBIOS session-service header. */
static bool send_message(int fd, const unsigned char *payload, size_t payload_len)
{
    unsigned char hdr[4];
    hdr[0] = 0x00;
    hdr[1] = (unsigned char)((payload_len >> 16) & 0xFF);
    hdr[2] = (unsigned char)((payload_len >> 8) & 0xFF);
    hdr[3] = (unsigned char)(payload_len & 0xFF);
    if (!send_all(fd, hdr, sizeof(hdr)))
        return false;
    return send_all(fd, payload, payload_len);
}

/* ------------------------------------------------------------------ */
/* Output buffer                                                       */
/* ------------------------------------------------------------------ */

typedef struct {
    unsigned char *buf;
    size_t len;
    size_t cap;
    bool oom;
} out_buf;

static void ob_init(out_buf *ob)
{
    ob->buf = NULL;
    ob->len = 0;
    ob->cap = 0;
    ob->oom = false;
}

static void ob_free(out_buf *ob)
{
    free(ob->buf);
    ob->buf = NULL;
    ob->cap = 0;
}

static void ob_reserve(out_buf *ob, size_t extra)
{
    if (ob->oom || ob->len + extra <= ob->cap)
        return;
    size_t need = ob->len + extra;
    size_t cap = ob->cap ? ob->cap : 4096;
    while (cap < need) {
        if (cap > SIZE_MAX / 2) {
            ob->oom = true;
            return;
        }
        cap *= 2;
    }
    unsigned char *grown = realloc(ob->buf, cap);
    if (!grown) {
        ob->oom = true;
        return;
    }
    ob->buf = grown;
    ob->cap = cap;
}

static void ob_header(out_buf *ob, uint16_t command, uint32_t status,
                      uint64_t message_id, uint64_t session_id, uint32_t tree_id)
{
    ob_reserve(ob, 64);
    if (ob->oom)
        return;
    unsigned char *p = ob->buf;
    memset(p, 0, 64);
    p[0] = 0xFE;
    p[1] = 'S';
    p[2] = 'M';
    p[3] = 'B';
    wr16(p + 4, 64);
    wr16(p + 6, 0); /* credit charge (patched by caller for SMB 2.1+) */
    wr32(p + 8, status);
    wr16(p + 12, command);
    wr16(p + 14, 1); /* credits granted (patched by caller) */
    wr32(p + 16, SMB2_FLAGS_SERVER_TO_REDIR);
    wr64(p + 24, message_id);
    wr64(p + 32, 0); /* process id */
    wr32(p + 36, tree_id);
    wr64(p + 40, session_id);
    ob->len = 64;
}

static void ob_append(out_buf *ob, const void *data, size_t len)
{
    ob_reserve(ob, len);
    if (ob->oom)
        return;
    memcpy(ob->buf + ob->len, data, len);
    ob->len += len;
}

/* ------------------------------------------------------------------ */
/* NTLM session setup                                                  */
/* ------------------------------------------------------------------ */

static void fill_challenge(smb_conn *conn, const unsigned char *neg, size_t neg_len)
{
    (void)neg;
    (void)neg_len;
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    srand((unsigned)(ts.tv_nsec ^ (unsigned)ts.tv_sec ^ (unsigned)conn->fd));
    for (int i = 0; i < 8; ++i)
        conn->challenge[i] = (uint8_t)(rand() & 0xFF);
}

/* Builds the CHALLENGE (type 2) NTLM message into `out` and returns its
 * length. When the client's NEGOTIATE flags carry VERSION the challenge
 * carries the 8-byte version blob at offset 48 before the target info. */
static size_t build_challenge(smb_conn *conn, unsigned char *out, uint32_t client_flags)
{
    bool version = (client_flags & 0x02000000u) != 0;
    uint32_t flags = NTLM_UNICODE | 0x00000200u /* NTLM */ | 0x00000004u /* REQUEST_TARGET */ |
                     0x00080000u /* EXTENDED_SESSIONSECURITY */ |
                     0x00800000u /* TARGET_INFO */ | 0x00020000u /* TARGET_TYPE_SERVER */ |
                     0x20000000u /* NEGOTIATE_128 */;
    if (version)
        flags |= 0x02000000u /* NEGOTIATE_VERSION */;
    size_t fixed = version ? 56 : 48;
    unsigned char target_info[16];
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    uint64_t now = (uint64_t)(ts.tv_sec + 11644473600LL) * 10000000ULL +
                   (uint64_t)(ts.tv_nsec / 100);
    /* MS-NLMP AV_PAIR: MsvAvTimestamp = 7, then MsvAvEOL = 0. */
    wr16(target_info + 0, 7);
    wr16(target_info + 2, 8);
    wr64(target_info + 4, now);
    wr16(target_info + 12, 0);
    wr16(target_info + 14, 0);
    size_t len = fixed + sizeof(target_info);
    memset(out, 0, len);
    memcpy(out, "NTLMSSP\0", 8);
    wr32(out + 8, 2);
    wr16(out + 12, 0); /* target name len */
    wr16(out + 14, 0);
    wr32(out + 16, (uint32_t)fixed); /* target name offset (empty) */
    wr32(out + 20, flags);
    memcpy(out + 24, conn->challenge, 8);
    wr16(out + 40, (uint16_t)sizeof(target_info));
    wr16(out + 42, (uint16_t)sizeof(target_info));
    wr32(out + 44, (uint32_t)fixed);
    if (version) {
        out[48] = 10; /* ProductMajorVersion */
        out[49] = 0;  /* ProductMinorVersion */
        wr16(out + 50, 19041); /* ProductBuild */
        out[55] = 15; /* NTLM revision 15 */
    }
    memcpy(out + fixed, target_info, sizeof(target_info));
    return len;
}

/* DER length encoder for the SPNEGO negTokenResp wrapper. */
static unsigned char *der_len(unsigned char *p, size_t len)
{
    if (len < 128) {
        *p++ = (unsigned char)len;
    } else if (len < 256) {
        *p++ = 0x81;
        *p++ = (unsigned char)len;
    } else {
        *p++ = 0x82;
        *p++ = (unsigned char)(len >> 8);
        *p++ = (unsigned char)(len & 0xFF);
    }
    return p;
}

/* Wraps the NTLM CHALLENGE into a SPNEGO negTokenTarg exactly as emitted by
 * Samba's gensec spnego module (and parsed by smbclient's spnego_read_data):
 *   A1 <n>                      [1] constructed  <- Samba keys the parse on this
 *     30 <n>                    SEQUENCE
 *       A0 03 0A 01 01          [0] { ENUMERATED accept-incomplete }
 *       A1 0C 06 0A <oid>       [1] { OID MS NTLM 1.3.6.1.4.1.311.2.2.10 }
 *       A2 <m> 04 <len> <data>  [2] { OCTET STRING responseToken }
 * The old code wrapped it in an outer [APPLICATION 0] with a primitive [0]
 * result, which Samba's parser rejects. */
static size_t wrap_neg_token_resp(unsigned char *out, const unsigned char *token, size_t len)
{
    unsigned char seq[192];
    unsigned char *p = seq;
    /* result: [0] { ENUMERATED accept-incomplete (1) } */
    *p++ = 0xA0;
    *p++ = 0x03;
    *p++ = 0x0A;
    *p++ = 0x01;
    *p++ = 0x01;
    /* supportedMech: [1] { OID 1.3.6.1.4.1.311.2.2.10 } */
    *p++ = 0xA1;
    *p++ = 0x0C;
    *p++ = 0x06;
    *p++ = 0x0A;
    memcpy(p, "\x2B\x06\x01\x04\x01\x82\x37\x02\x02\x0A", 10);
    p += 10;
    /* responseToken: [2] { OCTET STRING <token> } */
    *p++ = 0xA2;
    p = der_len(p, len + 2); /* size of the inner OCTET STRING TLV */
    *p++ = 0x04;
    p = der_len(p, len);
    memcpy(p, token, len);
    p += len;
    size_t seq_len = (size_t)(p - seq);
    size_t seq_len_field = seq_len < 128 ? 1 : (seq_len < 256 ? 2 : 3);
    size_t seq_tlv = 1 + seq_len_field + seq_len; /* SEQUENCE tag+len+content */

    unsigned char *q = out;
    *q++ = 0xA1; /* [1] constructed: spnego_read_data dispatches on this byte */
    q = der_len(q, seq_tlv);
    *q++ = 0x30;
    q = der_len(q, seq_len);
    memcpy(q, seq, seq_len);
    return (size_t)(q - out) + seq_len;
}

/* Checks a candidate UTF-8 password against an NTLMv2 response and, on
 * match, writes the exported session base key to `out_key`. */
static bool ntlmv2_match_password(const smb_conn *conn, const char *password,
                                  const unsigned char *user16, size_t user16_len,
                                  const unsigned char *dom16, size_t dom16_len,
                                  const unsigned char *nt, size_t ntlm_len,
                                  unsigned char out_key[16])
{
    if (ntlm_len < 32)
        return false;
    const unsigned char *blob = nt + 16;
    size_t blob_len = ntlm_len - 16;
    unsigned char pass16[512];
    size_t pass16_len = utf8_to_utf16le(password, pass16, sizeof(pass16));
    unsigned char nt_hash[16];
    md4_hash(pass16, pass16_len, nt_hash);
    unsigned char identity[512];
    size_t id_len = 0;
    if (id_len + user16_len < sizeof(identity)) {
        memcpy(identity + id_len, user16, user16_len);
        id_len += user16_len;
    }
    if (id_len + dom16_len < sizeof(identity)) {
        memcpy(identity + id_len, dom16, dom16_len);
        id_len += dom16_len;
    }
    unsigned char v2_hash[16];
    hmac_md5(nt_hash, sizeof(nt_hash), identity, id_len, v2_hash);

    unsigned char material[8 + 4096];
    memcpy(material, conn->challenge, 8);
    if (blob_len > sizeof(material) - 8)
        return false;
    memcpy(material + 8, blob, blob_len);
    unsigned char expected[16];
    hmac_md5(v2_hash, sizeof(v2_hash), material, 8 + blob_len, expected);
    if (memcmp(expected, nt, 16) != 0)
        return false;
    /* Exported session base key: HMAC-MD5(v2_hash, NTProofStr). We do not
     * negotiate NTLMSSP_NEGOTIATE_KEY_EXCH, so this is the SMB2 signing key. */
    hmac_md5(v2_hash, sizeof(v2_hash), nt, 16, out_key);
    return true;
}

/* Verifies the AUTHENTICATE (type 3) message; returns NT status. */
static uint32_t verify_auth(smb_conn *conn, const unsigned char *msg, size_t msg_len)
{
    if (msg_len < 64)
        return NT_LOGON_FAILURE;
    /* NTLMSSP AUTHENTICATE (type 3) field offsets, MS-NLSP 2.2.2.6:
     * lanman @12, ntlm @20, domain @28, user @36, workstation @44,
     * session key @52 (each: len u16, max u16, offset u32), flags @60. */
    uint32_t flags = rd32(msg + 60);
    uint16_t ntlm_len = rd16(msg + 20);
    uint32_t ntlm_off = rd32(msg + 24);
    uint16_t user_len = rd16(msg + 36);
    uint32_t user_off = rd32(msg + 40);
    uint16_t dom_len = rd16(msg + 28);
    uint32_t dom_off = rd32(msg + 32);
    bool unicode = (flags & NTLM_UNICODE) != 0;

    conn->has_session_key = false;
    if (ntlm_len == 0) {
        if (!access_required()) {
            conn->session_guest = true;
            return NT_OK;
        }
        return NT_LOGON_FAILURE;
    }
    if (ntlm_off + ntlm_len > msg_len || ntlm_len < 32) {
        if (!access_required()) {
            conn->session_guest = true;
            return NT_OK;
        }
        return NT_LOGON_FAILURE;
    }
    const unsigned char *nt = msg + ntlm_off;

    unsigned char user16[256], dom16[128];
    size_t user16_len = 0, dom16_len = 0;
    if (user_off + user_len <= msg_len && user_len <= sizeof(user16)) {
        if (unicode) {
            memcpy(user16, msg + user_off, user_len);
            user16_len = user_len;
            /* The v2 hash uses the uppercased user name; the client may
             * send it in any case. */
            for (size_t i = 0; i + 1 < user16_len; i += 2)
                if (user16[i] >= 'a' && user16[i] <= 'z')
                    user16[i] = (unsigned char)(user16[i] - 32);
        } else {
            for (uint16_t i = 0; i < user_len && (size_t)i * 2 + 2 <= sizeof(user16); ++i) {
                char c = (char)msg[user_off + i];
                if (c >= 'a' && c <= 'z')
                    c = (char)(c - 32);
                user16[i * 2] = (unsigned char)c;
                user16[i * 2 + 1] = 0;
            }
            user16_len = user_len * 2;
        }
    }
    if (dom_off + dom_len <= msg_len && dom_len <= sizeof(dom16)) {
        if (unicode) {
            memcpy(dom16, msg + dom_off, dom_len);
            dom16_len = dom_len;
            for (size_t i = 0; i + 1 < dom16_len; i += 2)
                if (dom16[i] >= 'a' && dom16[i] <= 'z')
                    dom16[i] = (unsigned char)(dom16[i] - 32);
        } else {
            for (uint16_t i = 0; i < dom_len && (size_t)i * 2 + 2 <= sizeof(dom16); ++i) {
                char c = (char)msg[dom_off + i];
                if (c >= 'a' && c <= 'z')
                    c = (char)(c - 32);
                dom16[i * 2] = (unsigned char)c;
                dom16[i * 2 + 1] = 0;
            }
            dom16_len = dom_len * 2;
        }
    }

    if (!access_required()) {
        /* With the PIN off, try deriving the real NTLMv2 session key for an
         * empty password (so Windows SMB2 signing works seamlessly). If the
         * client sent a non-empty unknown password we cannot sign, so we MUST
         * flag the session as guest instead of claiming a signable session. */
        if (ntlmv2_match_password(conn, "", user16, user16_len, dom16, dom16_len,
                                  nt, (size_t)ntlm_len, conn->session_key)) {
            conn->has_session_key = true;
            conn->session_guest = false;
        } else {
            conn->session_guest = true;
        }
        return NT_OK;
    }

    if (!ntlmv2_match_password(conn, access_secret(), user16, user16_len, dom16, dom16_len,
                               nt, (size_t)ntlm_len, conn->session_key))
        return NT_LOGON_FAILURE;
    conn->has_session_key = true;
    conn->session_guest = false;
    return NT_OK;
}

/* ------------------------------------------------------------------ */
/* Command handlers                                                    */
/* ------------------------------------------------------------------ */

static const unsigned char server_guid[16] = {
    0x46, 0x49, 0x49, 0x4f, 0x2d, 0x54, 0x52, 0x41,
    0x4e, 0x53, 0x4d, 0x49, 0x54, 0x54, 0x45, 0x52,
};

/* Negotiate response: prefer SMB 2.1 when the client offers it, otherwise
 * fall back to SMB 2.0.2. */
static void build_negotiate(smb_conn *conn, out_buf *ob, uint64_t message_id,
                            uint16_t dialect)
{
    conn->dialect = dialect;
    conn->capabilities = (dialect >= SMB_DIALECT_210) ? SMB2_GLOBAL_CAP_LARGE_MTU : 0u;
    if (!conn->server_start_time)
        conn->server_start_time = now_filetime();
    ob_header(ob, CMD_NEGOTIATE, NT_OK, message_id, 0, 0);
    ob_reserve(ob, 64);
    if (ob->oom)
        return;
    unsigned char *p = ob->buf + 64;
    memset(p, 0, 64);
    wr16(p + 0, 65);  /* structure size */
    wr16(p + 2, 1);   /* SMB2_NEGOTIATE_SIGNING_ENABLED */
    wr16(p + 4, conn->dialect);
    wr16(p + 6, 0);   /* negotiate context count */
    memcpy(p + 8, server_guid, 16);
    wr32(p + 24, conn->capabilities);
    wr32(p + 28, 1048576); /* max transact */
    wr32(p + 32, 1048576); /* max read */
    wr32(p + 36, 1048576); /* max write */
    wr64(p + 40, now_filetime());        /* system time */
    wr64(p + 48, conn->server_start_time); /* server start time */
    /* SPNEGO NegTokenInit advertising NTLMSSP. */
    static const unsigned char mechanisms[] = {
        0x60, 0x1c, 0x06, 0x06, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x02,
        0xa0, 0x12, 0x30, 0x10, 0xa0, 0x0e, 0x30, 0x0c, 0x06, 0x0a,
        0x2b, 0x06, 0x01, 0x04, 0x01, 0x82, 0x37, 0x02, 0x02, 0x0a
    };
    wr16(p + 56, 128);
    wr16(p + 58, sizeof(mechanisms));
    ob->len = 128;
    ob_append(ob, mechanisms, sizeof(mechanisms));
}

static uint16_t pick_smb2_dialect(const unsigned char *msg, size_t msg_len)
{
    if (msg_len < 100)
        return SMB_DIALECT_202;
    uint16_t count = rd16(msg + 66);
    bool has_202 = false;
    bool has_210 = false;
    for (uint16_t i = 0; i < count && (size_t)100 + (size_t)(i + 1) * 2 <= msg_len; ++i) {
        uint16_t d = rd16(msg + 100 + i * 2);
        if (d == SMB_DIALECT_210)
            has_210 = true;
        else if (d == SMB_DIALECT_202)
            has_202 = true;
    }
    if (has_210)
        return SMB_DIALECT_210;
    if (has_202)
        return SMB_DIALECT_202;
    return SMB_DIALECT_202;
}

/* Looks a handle up by its volatile file id; returns NULL when invalid. */
static smb_handle *find_handle(smb_conn *conn, uint64_t volatile_id)
{
    if (conn->related_op && volatile_id == UINT64_MAX)
        volatile_id = conn->last_volatile_id;
    if (volatile_id == 0 || volatile_id > SMB_HANDLES)
        return NULL;
    smb_handle *h = &conn->handles[volatile_id - 1];
    return h->used ? h : NULL;
}

static uint64_t alloc_handle(smb_conn *conn, int fd, bool is_dir, const char *path)
{
    for (int i = 0; i < SMB_HANDLES; ++i) {
        if (!conn->handles[i].used) {
            smb_handle *h = &conn->handles[i];
            memset(h, 0, sizeof(*h));
            h->fd = fd;
            h->is_dir = is_dir;
            h->path = path ? strdup(path) : NULL;
            h->used = true;
            return (uint64_t)i + 1;
        }
    }
    return 0;
}

static void release_handle(smb_conn *conn, uint64_t volatile_id)
{
    smb_handle *h = find_handle(conn, volatile_id);
    if (!h)
        return;
    if (h->dir)
        closedir(h->dir);
    if (h->delete_on_close && h->path)
        unlink(h->path);
    free(h->path);
    if (h->fd >= 0)
        close(h->fd);
    memset(h, 0, sizeof(*h));
    h->fd = -1;
}

static void release_all_handles(smb_conn *conn)
{
    for (int i = 0; i < SMB_HANDLES; ++i)
        if (conn->handles[i].used)
            release_handle(conn, (uint64_t)i + 1);
}

static uint32_t handle_create(smb_conn *conn, const unsigned char *msg, size_t msg_len,
                              out_buf *ob)
{
    if (msg_len < 120)
        return NT_INVALID_PARAMETER;
    uint32_t desired = rd32(msg + 88);
    uint32_t disposition = rd32(msg + 100);
    uint32_t options = rd32(msg + 104);
    uint16_t name_off = rd16(msg + 108);
    uint16_t name_len = rd16(msg + 110);
    if (name_off + name_len > msg_len)
        return NT_INVALID_PARAMETER;

    char name[1024];
    utf16le_to_utf8(msg + name_off, name_len, name, sizeof(name));
    /* SMB clients send backslash-separated UNC-style paths; pathutil
     * works with "/" and clamps ".." to the share root. */
    for (char *c = name; *c; ++c)
        if (*c == '\\')
            *c = '/';

    bool want_dir = (options & 0x00000001u) != 0;
    bool forbid_dir = (options & 0x00000040u) != 0; /* FILE_NON_DIRECTORY_FILE */
    bool can_write = (desired & (0x00000002u | 0x00000004u | 0x00000010u | 0x00000100u |
                                 0x40000000u | 0x10000000u | 0x02000000u)) != 0;

    char full[PATH_MAX + 2];
    if (!pathutil_resolve(conn->root, name, full, sizeof(full))) {
        smb_dbg("create resolve failed root=%s name='%s' off=%u len=%u", conn->root,
                name, name_off, name_len);
        return NT_OBJECT_PATH_NOT_FOUND;
    }
    smb_dbg("create name='%s' full='%s' disp=%u opts=0x%x", name, full, disposition, options);

    if (disposition > DISP_OVERWRITE_IF)
        return NT_INVALID_PARAMETER;

    int fd = -1;
    uint32_t action = 0;
    struct stat st;
    bool existed = stat(full, &st) == 0;
    /* Windows Explorer frequently opens the share root ("") with
     * CreateOptions=0; treat an existing directory as a directory open
     * unless the client explicitly asked for a non-directory file. */
    if (!want_dir && !forbid_dir && existed && S_ISDIR(st.st_mode))
        want_dir = true;
    int access = can_write ? O_RDWR : O_RDONLY;
    if (want_dir) {
        if (existed) {
            if (!S_ISDIR(st.st_mode))
                return NT_OBJECT_NAME_NOT_FOUND;
            if (disposition == DISP_CREATE)
                return NT_OBJECT_NAME_COLLISION;
            fd = open(full, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
            action = 1; /* opened */
        } else {
            if (disposition == DISP_OPEN || disposition == DISP_OVERWRITE)
                return NT_OBJECT_NAME_NOT_FOUND;
            if (mkdir(full, 0755) != 0)
                return errno == EEXIST ? NT_OBJECT_NAME_COLLISION :
                       errno == EACCES ? NT_ACCESS_DENIED : NT_NO_SUCH_FILE;
            fd = open(full, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
            action = 2; /* created */
        }
    } else if (existed) {
        if (S_ISDIR(st.st_mode))
            return NT_OBJECT_NAME_NOT_FOUND;
        if (disposition == DISP_CREATE)
            return NT_OBJECT_NAME_COLLISION;
        int flags = access | O_CLOEXEC;
        if (disposition == DISP_SUPERSEDE || disposition == DISP_OVERWRITE ||
            disposition == DISP_OVERWRITE_IF)
            flags |= O_TRUNC;
        if ((flags & O_TRUNC) && access == O_RDONLY)
            flags = (flags & ~O_RDONLY) | O_RDWR;
        fd = open(full, flags, 0644);
        action = (flags & O_TRUNC) ? 3 : 1;
    } else {
        if (disposition == DISP_OPEN || disposition == DISP_OVERWRITE)
            return NT_OBJECT_NAME_NOT_FOUND;
        fd = open(full, O_CREAT | O_EXCL | access | O_CLOEXEC, 0644);
        action = 2;
    }
    if (fd < 0) {
        if (errno == ENOENT)
            return NT_OBJECT_PATH_NOT_FOUND;
        if (errno == EACCES)
            return NT_ACCESS_DENIED;
        if (errno == EEXIST)
            return NT_OBJECT_NAME_COLLISION;
        return NT_NO_SUCH_FILE;
    }

    uint64_t volatile_id = alloc_handle(conn, fd, want_dir, full);
    if (volatile_id == 0) {
        close(fd);
        return NT_NO_SUCH_FILE;
    }
    conn->last_volatile_id = volatile_id;
    if (options & 0x00001000u) /* FILE_DELETE_ON_CLOSE */
        conn->handles[volatile_id - 1].delete_on_close = true;
    if (fstat(fd, &st) != 0)
        memset(&st, 0, sizeof(st));

    /* CREATE response (fixed part is 88 bytes). */
    ob_header(ob, CMD_CREATE, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
    ob_reserve(ob, 88);
    if (ob->oom)
        return NT_NO_SUCH_FILE;
    unsigned char *p = ob->buf + 64;
    memset(p, 0, 88);
    wr16(p + 0, 89);
    p[2] = 0;  /* oplock level: none */
    p[3] = 0;  /* flags */
    wr32(p + 4, action);
    wr64(p + 8, filetime_of(&st, 2));   /* creation (ctimes stand in) */
    wr64(p + 16, filetime_of(&st, 0));  /* last access */
    wr64(p + 24, filetime_of(&st, 1));  /* last write */
    wr64(p + 32, filetime_of(&st, 2));  /* change */
    wr64(p + 40, ((uint64_t)st.st_size + 4095) & ~((uint64_t)4095)); /* allocation */
    wr64(p + 48, (uint64_t)st.st_size); /* end of file */
    wr32(p + 56, S_ISDIR(st.st_mode) ? 0x10u : 0x20u); /* attrs: dir|archive */
    wr64(p + 64, volatile_id); /* persistent file id */
    wr64(p + 72, volatile_id); /* volatile file id */
    ob->len = 64 + 88;
    return NT_OK;
}

static uint32_t handle_read(smb_conn *conn, const unsigned char *msg, size_t msg_len,
                            out_buf *ob)
{
    if (msg_len < 112)
        return NT_INVALID_PARAMETER;
    uint32_t length = rd32(msg + 68);
    uint64_t offset = rd64(msg + 72);
    uint64_t volatile_id = rd64(msg + 88);
    smb_handle *h = find_handle(conn, volatile_id);
    if (!h)
        return NT_NO_SUCH_FILE;
    if (length == 0 || length > 1048576)
        length = 65536;
    unsigned char *data = malloc(length);
    if (!data)
        return NT_NO_SUCH_FILE;
    ssize_t n = pread(h->fd, data, length, (off_t)offset);
    if (n < 0) {
        free(data);
        return NT_NO_SUCH_FILE;
    }
    if (n == 0) {
        free(data);
        return NT_END_OF_FILE;
    }
    ob_header(ob, CMD_READ, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
    ob_reserve(ob, 16 + (size_t)n);
    if (ob->oom) {
        free(data);
        return NT_NO_SUCH_FILE;
    }
    unsigned char *p = ob->buf + 64;
    memset(p, 0, 16);
    wr16(p + 0, 17);
    p[2] = 80; /* data offset */
    p[3] = 0;
    wr32(p + 4, (uint32_t)n);
    wr32(p + 8, 0); /* data remaining */
    wr32(p + 12, 0);
    ob->len = 80; /* data starts right after the 16-byte header */
    ob_append(ob, data, (size_t)n);
    free(data);
    if (n > 0)
        transfer_stats_add_download((uint64_t)n);
    return NT_OK;
}

static uint32_t handle_write(smb_conn *conn, const unsigned char *msg, size_t msg_len,
                             out_buf *ob)
{
    if (msg_len < 112)
        return NT_INVALID_PARAMETER;
    uint16_t data_off = rd16(msg + 66);
    uint32_t length = rd32(msg + 68);
    uint64_t offset = rd64(msg + 72);
    uint64_t volatile_id = rd64(msg + 88);
    smb_handle *h = find_handle(conn, volatile_id);
    if (!h)
        return NT_NO_SUCH_FILE;
    if (data_off + length > msg_len)
        return NT_INVALID_PARAMETER;
    ssize_t n = pwrite(h->fd, msg + data_off, length, (off_t)offset);
    if (n < 0)
        return NT_NO_SUCH_FILE;
    ob_header(ob, CMD_WRITE, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
    ob_reserve(ob, 16);
    if (ob->oom)
        return NT_NO_SUCH_FILE;
    unsigned char *p = ob->buf + 64;
    memset(p, 0, 16);
    wr16(p + 0, 17);
    p[2] = 0;
    wr32(p + 4, (uint32_t)n);
    wr32(p + 8, 0);
    ob->len = 64 + 16;
    if (n > 0)
        transfer_stats_add_upload((uint64_t)n);
    return NT_OK;
}

static int ascii_fold(unsigned char c)
{
    return (c >= 'A' && c <= 'Z') ? c + 32 : c;
}

static bool wildcard_match(const char *pat, const char *name)
{
    if (!pat || !*pat || !strcmp(pat, "*") || !strcmp(pat, "*.*"))
        return true;
    const char *p = pat, *n = name, *star = NULL, *backtrack = NULL;
    while (*n) {
        if (*p == '?' || (*p && ascii_fold((unsigned char)*p) == ascii_fold((unsigned char)*n))) {
            ++p;
            ++n;
        } else if (*p == '*') {
            star = p++;
            backtrack = n;
        } else if (star) {
            p = star + 1;
            n = ++backtrack;
        } else {
            return false;
        }
    }
    while (*p == '*')
        ++p;
    return *p == '\0';
}

static size_t dir_entry_header_size(uint8_t class)
{
    switch (class) {
    case FII_DIRECTORY: return 64;
    case FII_FULL_DIRECTORY: return 68;
    case FII_BOTH_DIRECTORY: return 94;
    case FII_NAMES: return 12;
    case FII_ID_BOTH_DIRECTORY: return 104;
    case FII_ID_FULL_DIRECTORY: return 80;
    default: return 0;
    }
}

static size_t build_dir_entry(unsigned char *e, uint8_t class, const char *name,
                              const struct stat *st, uint64_t entry_index)
{
    unsigned char name16[1024];
    size_t name16_len = utf8_to_utf16le(name, name16, sizeof(name16));
    size_t name_pad = name16_len ? ((name16_len + 1) & ~1u) : 2;
    if (class == FII_NAMES) {
        wr32(e + 0, 0);
        wr32(e + 4, (uint32_t)entry_index);
        wr32(e + 8, (uint32_t)name16_len);
        memcpy(e + 12, name16, name16_len);
        return 12 + name_pad;
    }
    uint32_t attrs = S_ISDIR(st->st_mode) ? 0x10u : 0x20u;
    uint64_t alloc = ((uint64_t)st->st_size + 4095) & ~((uint64_t)4095);
    wr32(e + 0, 0); /* NextEntryOffset, patched by caller */
    wr32(e + 4, (uint32_t)entry_index);
    wr64(e + 8, filetime_of(st, 2));   /* creation */
    wr64(e + 16, filetime_of(st, 0));  /* last access */
    wr64(e + 24, filetime_of(st, 1));  /* last write */
    wr64(e + 32, filetime_of(st, 2));  /* change */
    wr64(e + 40, (uint64_t)st->st_size);
    wr64(e + 48, alloc);
    wr32(e + 56, attrs);
    wr32(e + 60, (uint32_t)name16_len);
    switch (class) {
    case FII_DIRECTORY:
        memcpy(e + 64, name16, name16_len);
        return 64 + name_pad;
    case FII_FULL_DIRECTORY:
        wr32(e + 64, 0); /* EaSize */
        memcpy(e + 68, name16, name16_len);
        return 68 + name_pad;
    case FII_BOTH_DIRECTORY:
        wr32(e + 64, 0); /* EaSize */
        e[68] = 0;       /* ShortNameLength */
        e[69] = 0;       /* Reserved */
        memcpy(e + 94, name16, name16_len);
        return 94 + name_pad;
    case FII_ID_FULL_DIRECTORY:
        wr32(e + 64, 0); /* EaSize */
        wr32(e + 68, 0); /* Reserved */
        wr64(e + 72, (uint64_t)st->st_ino);
        memcpy(e + 80, name16, name16_len);
        return 80 + name_pad;
    case FII_ID_BOTH_DIRECTORY:
        wr32(e + 64, 0); /* EaSize */
        e[68] = 0;       /* ShortNameLength */
        e[69] = 0;       /* Reserved */
        wr16(e + 94, 0); /* Reserved2 */
        wr64(e + 96, (uint64_t)st->st_ino); /* FileId */
        memcpy(e + 104, name16, name16_len);
        return 104 + name_pad;
    default:
        return 0;
    }
}

static uint32_t handle_query_directory(smb_conn *conn, const unsigned char *msg,
                                       size_t msg_len, out_buf *ob)
{
    if (msg_len < 96)
        return NT_INVALID_PARAMETER;
    uint8_t class = msg[66];
    uint8_t flags = msg[67];
    uint16_t name_off = rd16(msg + 88);
    uint16_t name_len = rd16(msg + 90);
    uint32_t out_len = rd32(msg + 92);
    uint64_t volatile_id = rd64(msg + 80);
    smb_handle *h = find_handle(conn, volatile_id);
    if (!h || !h->is_dir)
        return NT_NO_SUCH_FILE;
    if (!dir_entry_header_size(class))
        return NT_INVALID_PARAMETER;
    if (name_off + name_len > msg_len)
        return NT_INVALID_PARAMETER;
    if (out_len > 1048576)
        out_len = 1048576;
    char pattern[1024];
    utf16le_to_utf8(msg + name_off, name_len, pattern, sizeof(pattern));
    if (!pattern[0])
        strcpy(pattern, "*");

    if (!h->dir) {
        int dupfd = dup(h->fd);
        if (dupfd < 0)
            return NT_NO_SUCH_FILE;
        h->dir = fdopendir(dupfd);
        if (!h->dir) {
            close(dupfd);
            return NT_NO_SUCH_FILE;
        }
        h->dir_started = false;
    }
    if (!h->dir_started || (flags & 0x01u) || strcmp(pattern, h->dir_pattern) != 0) {
        rewinddir(h->dir);
        snprintf(h->dir_pattern, sizeof(h->dir_pattern), "%s", pattern);
        h->dir_started = true;
    }

    ob_header(ob, CMD_QUERY_DIRECTORY, NT_OK, conn->message_id, conn->session_id,
              conn->tree_id);
    ob_reserve(ob, 8);
    if (ob->oom)
        return NT_NO_SUCH_FILE;
    unsigned char *hdr = ob->buf + 64;
    memset(hdr, 0, 8);
    wr16(hdr + 0, 9);
    wr16(hdr + 2, 72); /* output buffer offset */
    wr32(hdr + 4, 0);
    ob->len = 72;

    size_t used = 0;
    size_t prev = 0;
    bool have_prev = false;
    uint64_t entry_index = 0;
    uint32_t status = NT_OK;
    for (;;) {
        long before = telldir(h->dir);
        struct dirent *ent = readdir(h->dir);
        if (!ent) {
            if (!have_prev)
                status = NT_NO_MORE_FILES;
            break;
        }
        if (!strcmp(ent->d_name, ".") || !strcmp(ent->d_name, ".."))
            continue;
        if (!wildcard_match(pattern, ent->d_name))
            continue;
        struct stat st;
        if (fstatat(h->fd, ent->d_name, &st, 0) != 0)
            continue;
        unsigned char probe[1024];
        size_t entry_len = build_dir_entry(probe, class, ent->d_name, &st, entry_index);
        if (!entry_len)
            continue;
        size_t aligned = (entry_len + 7u) & ~7u;
        if (used + aligned > out_len) {
            seekdir(h->dir, before);
            if (!have_prev)
                status = NT_BUFFER_OVERFLOW;
            break;
        }
        ob_reserve(ob, aligned);
        if (ob->oom) {
            seekdir(h->dir, before);
            break;
        }
        if (have_prev)
            wr32(ob->buf + 72 + prev, (uint32_t)(used - prev));
        unsigned char *e = ob->buf + 72 + used;
        memset(e, 0, aligned);
        build_dir_entry(e, class, ent->d_name, &st, entry_index++);
        prev = used;
        used += aligned;
        ob->len = 72 + used;
        have_prev = true;
    }
    hdr = ob->buf + 64;
    wr16(hdr + 2, 72);
    wr32(hdr + 4, (uint32_t)used);
    if (status != NT_OK)
        wr32(ob->buf + 8, status);
    return NT_OK;
}

static uint32_t handle_query_info(smb_conn *conn, const unsigned char *msg, size_t msg_len,
                                  out_buf *ob)
{
    if (msg_len < 104)
        return NT_INVALID_PARAMETER;
    uint8_t info_type = msg[66];
    uint8_t class = msg[67];
    uint32_t max_out = rd32(msg + 68);
    uint64_t volatile_id = rd64(msg + 96);
    smb_dbg("query_info type=%u class=%u max_out=%u", info_type, class, max_out);
    smb_handle *h = find_handle(conn, volatile_id);
    if (!h)
        return NT_NO_SUCH_FILE;
    struct stat st;
    if (fstat(h->fd, &st) != 0)
        return NT_NO_SUCH_FILE;
    unsigned char payload_buf[PATH_MAX * 2 + 32];
    unsigned char *p = payload_buf;
    size_t payload = 0;
    memset(payload_buf, 0, sizeof(payload_buf));
    uint32_t attrs = S_ISDIR(st.st_mode) ? 0x10u : 0x20u;
    uint64_t alloc = ((uint64_t)st.st_size + 4095) & ~((uint64_t)4095);
    unsigned char name16[PATH_MAX * 2];
    if (info_type == 1) { /* SMB2_0_INFO_FILE */
        switch (class) {
        case FII_BASIC:
            payload = 40;
            wr64(p + 0, filetime_of(&st, 2));
            wr64(p + 8, filetime_of(&st, 0));
            wr64(p + 16, filetime_of(&st, 1));
            wr64(p + 24, filetime_of(&st, 2));
            wr32(p + 32, attrs);
            break;
        case FII_STANDARD:
            payload = 24;
            wr64(p + 0, alloc);
            wr64(p + 8, (uint64_t)st.st_size);
            wr32(p + 16, (uint32_t)st.st_nlink);
            p[20] = 0;
            p[21] = S_ISDIR(st.st_mode) ? 1 : 0;
            break;
        case FII_INTERNAL:
            payload = 8;
            wr64(p + 0, (uint64_t)st.st_ino);
            break;
        case FII_ATTRIBUTE_TAG:
            payload = 8;
            wr32(p + 0, attrs);
            wr32(p + 4, 0);
            break;
        case FII_NETWORK_OPEN:
            payload = 56;
            wr64(p + 0, filetime_of(&st, 2));
            wr64(p + 8, filetime_of(&st, 0));
            wr64(p + 16, filetime_of(&st, 1));
            wr64(p + 24, filetime_of(&st, 2));
            wr64(p + 32, alloc);
            wr64(p + 40, (uint64_t)st.st_size);
            wr32(p + 48, attrs);
            break;
        case FII_NAME:
        case 18: { /* FileAllInformation */
            char root_real[PATH_MAX];
            const char *rel = "";
            char relbuf[PATH_MAX];
            if (h->path && realpath(conn->root, root_real)) {
                size_t rlen = strlen(root_real);
                if (!strncmp(h->path, root_real, rlen) && h->path[rlen] == '/')
                    rel = h->path + rlen;
                else if (!strcmp(h->path, root_real))
                    rel = "";
            }
            size_t out = 0;
            if (!*rel) {
                relbuf[out++] = '\\';
            } else {
                for (const char *c = rel; *c && out + 1 < sizeof(relbuf); ++c)
                    relbuf[out++] = (*c == '/') ? '\\' : *c;
            }
            relbuf[out] = '\0';
            size_t n16 = utf8_to_utf16le(relbuf, name16, sizeof(name16));
            size_t base = class == 18 ? 100 : 4;
            payload = base + n16;
            if (payload > sizeof(payload_buf))
                payload = sizeof(payload_buf);
            if (class == 18) {
                /* FileAllInformation: basic, standard, internal, ea, access,
                 * position, mode, alignment, then name information. */
                wr64(p + 0, filetime_of(&st, 2));
                wr64(p + 8, filetime_of(&st, 0));
                wr64(p + 16, filetime_of(&st, 1));
                wr64(p + 24, filetime_of(&st, 2));
                wr32(p + 32, attrs);
                wr64(p + 40, alloc);
                wr64(p + 48, (uint64_t)st.st_size);
                wr32(p + 56, (uint32_t)st.st_nlink);
                p[60] = 0;
                p[61] = S_ISDIR(st.st_mode) ? 1 : 0;
                wr64(p + 64, (uint64_t)st.st_ino);
                wr32(p + 72, 0);  /* EaSize */
                wr32(p + 76, 0x001f01ffu); /* AccessFlags */
                wr64(p + 80, 0);  /* CurrentByteOffset */
                wr32(p + 88, 0);  /* Mode */
                wr32(p + 92, 0);  /* AlignmentRequirement */
                wr32(p + 96, (uint32_t)n16);
                size_t copy = n16;
                if (100 + copy > payload)
                    copy = payload > 100 ? payload - 100 : 0;
                memcpy(p + 100, name16, copy);
            } else {
                wr32(p + 0, (uint32_t)n16);
                if (4 + n16 > payload)
                    n16 = payload > 4 ? payload - 4 : 0;
                memcpy(p + 4, name16, n16);
            }
            break;
        }
        default:
            return NT_INVALID_PARAMETER;
        }
    } else if (info_type == 2) { /* SMB2_0_INFO_FILESYSTEM */
        struct statvfs vfs;
        memset(&vfs, 0, sizeof(vfs));
        bool have_vfs = statvfs(conn->root, &vfs) == 0;
        switch (class) {
        case 1: { /* FileFsVolumeInformation */
            const char *label = "FIIO";
            size_t nlen = strlen(label) * 2;
            payload = 18 + nlen;
            wr32(p + 8, 0x12345678u);
            wr32(p + 12, (uint32_t)nlen);
            p[16] = 1;
            for (size_t i = 0; i < strlen(label); ++i) {
                p[18 + i * 2] = (unsigned char)label[i];
                p[18 + i * 2 + 1] = 0;
            }
            break;
        }
        case 3: /* FileFsSizeInformation */
        case 7: { /* FileFsFullSizeInformation */
            uint64_t bsize = have_vfs && vfs.f_frsize ? vfs.f_frsize : 4096;
            uint64_t total = have_vfs ? (uint64_t)vfs.f_blocks : 0;
            uint64_t avail = have_vfs ? (uint64_t)vfs.f_bavail : 0;
            uint64_t units = bsize ? 4096 : 1;
            uint64_t total_units = bsize ? (total * bsize) / (units * 512) : 0;
            uint64_t avail_units = bsize ? (avail * bsize) / (units * 512) : 0;
            if (class == 3) {
                payload = 24;
                wr64(p + 0, total_units);
                wr64(p + 8, avail_units);
                wr32(p + 16, (uint32_t)units);
                wr32(p + 20, 512);
            } else {
                payload = 32;
                wr64(p + 0, total_units);
                wr64(p + 8, avail_units);
                wr64(p + 16, avail_units);
                wr32(p + 24, (uint32_t)units);
                wr32(p + 28, 512);
            }
            break;
        }
        case 4: /* FileFsDeviceInformation */
            payload = 8;
            wr32(p + 0, 7); /* FILE_DEVICE_DISK */
            wr32(p + 4, 0x20); /* FILE_DEVICE_IS_MOUNTED */
            break;
        case 5: { /* FileFsAttributeInformation */
            const char *fsname = "FAT32";
            size_t n16 = utf8_to_utf16le(fsname, name16, sizeof(name16));
            payload = 12 + n16;
            wr32(p + 0, 0x0000000fu); /* case sensitive + preserved + unicode + persistent acls? */
            wr32(p + 4, 255);
            wr32(p + 8, (uint32_t)n16);
            memcpy(p + 12, name16, n16);
            break;
        }
        default:
            return NT_INVALID_PARAMETER;
        }
    } else {
        return NT_INVALID_PARAMETER;
    }
    if (max_out && payload > max_out)
        payload = max_out;
    ob_header(ob, CMD_QUERY_INFO, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
    ob_reserve(ob, 8 + payload);
    if (ob->oom)
        return NT_NO_SUCH_FILE;
    unsigned char *hbuf = ob->buf + 64;
    memset(hbuf, 0, 8);
    wr16(hbuf + 0, 9);
    wr16(hbuf + 2, 72);
    wr32(hbuf + 4, (uint32_t)payload);
    if (payload)
        memcpy(ob->buf + 72, p, payload);
    ob->len = 72 + payload;
    return NT_OK;
}

static void filetime_to_timespec(uint64_t ft, struct timespec *ts)
{
    if (ft == 0 || ft == UINT64_MAX) {
        ts->tv_sec = 0;
        ts->tv_nsec = UTIME_OMIT;
        return;
    }
    int64_t hns = (int64_t)(ft - 116444736000000000ULL);
    ts->tv_sec = (time_t)(hns / 10000000LL);
    int64_t rem = hns % 10000000LL;
    if (rem < 0) {
        rem += 10000000LL;
        ts->tv_sec -= 1;
    }
    ts->tv_nsec = (long)(rem * 100);
}

static uint32_t handle_set_info(smb_conn *conn, const unsigned char *msg, size_t msg_len)
{
    if (msg_len < 96)
        return NT_INVALID_PARAMETER;
    uint8_t class = msg[67];
    uint32_t buf_len = rd32(msg + 68);
    uint16_t buf_off = rd16(msg + 72);
    uint64_t volatile_id = rd64(msg + 88);
    smb_handle *h = find_handle(conn, volatile_id);
    if (!h)
        return NT_NO_SUCH_FILE;
    if (buf_off + buf_len > msg_len)
        return NT_INVALID_PARAMETER;
    const unsigned char *buf = msg + buf_off;
    switch (class) {
    case FII_ALLOCATION:
    case FII_EOF: {
        if (buf_len < 8)
            return NT_INVALID_PARAMETER;
        uint64_t size = rd64(buf);
        if (ftruncate(h->fd, (off_t)size) != 0)
            return NT_NO_SUCH_FILE;
        return NT_OK;
    }
    case FII_BASIC: {
        if (buf_len < 36)
            return NT_INVALID_PARAMETER;
        struct timespec times[2];
        filetime_to_timespec(rd64(buf + 8), &times[0]);  /* LastAccessTime */
        filetime_to_timespec(rd64(buf + 16), &times[1]); /* LastWriteTime */
        if (futimens(h->fd, times) != 0)
            return errno == EACCES ? NT_ACCESS_DENIED : NT_NO_SUCH_FILE;
        return NT_OK;
    }
    case FII_DISPOSITION: {
        if (buf_len < 1)
            return NT_INVALID_PARAMETER;
        h->delete_on_close = buf[0] != 0;
        return NT_OK;
    }
    case FII_RENAME: {
        if (buf_len < 20)
            return NT_INVALID_PARAMETER;
        bool replace = buf[0] != 0;
        uint32_t nlen = rd32(buf + 16);
        if (nlen > buf_len - 20 || nlen >= 1024)
            return NT_INVALID_PARAMETER;
        char newname[1024];
        utf16le_to_utf8(buf + 20, nlen, newname, sizeof(newname));
        for (char *c = newname; *c; ++c)
            if (*c == '\\')
                *c = '/';
        const char *relative = newname;
        while (*relative == '/')
            ++relative;
        char full[PATH_MAX + 2];
        if (!pathutil_resolve(conn->root, relative, full, sizeof(full)))
            return NT_OBJECT_PATH_NOT_FOUND;
        if (!replace && access(full, F_OK) == 0)
            return NT_OBJECT_NAME_COLLISION;
        if (!h->path || rename(h->path, full) != 0) {
            if (errno == EACCES)
                return NT_ACCESS_DENIED;
            if (errno == ENOENT)
                return NT_OBJECT_PATH_NOT_FOUND;
            return NT_NO_SUCH_FILE;
        }
        free(h->path);
        h->path = strdup(full);
        return NT_OK;
    }
    default:
        return NT_INVALID_PARAMETER;
    }
}

static uint32_t handle_close(smb_conn *conn, const unsigned char *msg, size_t msg_len)
{
    if (msg_len < 88)
        return NT_INVALID_PARAMETER;
    uint64_t volatile_id = rd64(msg + 80);
    release_handle(conn, volatile_id);
    return NT_OK;
}

/* SMB2 IOCTL: Samba/Windows send FSCTL_VALIDATE_NEGOTIATE_INFO after the
 * session is established when signing is active. Echo our negotiate
 * parameters back so the client can confirm the dialect was not tampered
 * with. */
static uint32_t handle_ioctl(smb_conn *conn, const unsigned char *msg, size_t msg_len,
                             out_buf *ob)
{
    if (msg_len < 120)
        return NT_INVALID_PARAMETER;
    uint32_t ctl = rd32(msg + 68);
    if (ctl != 0x00140204u) { /* FSCTL_VALIDATE_NEGOTIATE_INFO */
        return NT_NOT_SUPPORTED;
    }
    ob_header(ob, CMD_IOCTL, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
    ob_reserve(ob, 48 + 24);
    if (ob->oom)
        return NT_NO_SUCH_FILE;
    unsigned char *p = ob->buf + 64;
    memset(p, 0, 48);
    wr16(p + 0, 49);
    wr32(p + 4, ctl);
    memcpy(p + 8, msg + 72, 16); /* echo FileId */
    wr32(p + 24, 0);   /* InputOffset */
    wr32(p + 28, 0);   /* InputCount */
    wr32(p + 32, 112); /* OutputOffset (64 + 48) */
    wr32(p + 36, 24);  /* OutputCount */
    wr32(p + 40, 0);   /* Flags */
    unsigned char *q = ob->buf + 112;
    wr32(q + 0, conn->capabilities);
    memcpy(q + 4, server_guid, 16);
    wr16(q + 20, 1);   /* SecurityMode */
    wr16(q + 22, conn->dialect ? conn->dialect : SMB_DIALECT_202);
    ob->len = 64 + 48 + 24;
    return NT_OK;
}

/* ------------------------------------------------------------------ */
/* Connection loop                                                     */
/* ------------------------------------------------------------------ */

/* Temporary diagnostics for the real-client acceptance test; set
 * SMB_DEBUG=1 in the environment to trace the wire exchange. */
static void smb_dbg(const char *fmt, ...)
{
    if (!getenv("SMB_DEBUG"))
        return;
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "[smb] ");
    vfprintf(stderr, fmt, ap);
    fprintf(stderr, "\n");
    va_end(ap);
    fflush(stderr);
}

static void handle_message(smb_conn *conn, const unsigned char *msg, size_t msg_len,
                           out_buf *ob)
{
    /* Multi-protocol clients can start with an SMB1 envelope listing SMB2. */
    if (msg_len >= 35 && !memcmp(msg, "\xffSMB\x72", 5)) {
        if (memmem(msg + 35, msg_len - 35, "SMB 2.???", 9))
            build_negotiate(conn, ob, 0, SMB_DIALECT_210);
        else if (memmem(msg + 35, msg_len - 35, "SMB 2.002", 9))
            build_negotiate(conn, ob, 0, SMB_DIALECT_202);
        return;
    }
    if (msg_len < 64 || memcmp(msg, "\xfeSMB", 4))
        return;
    uint16_t command = rd16(msg + 12);
    conn->req_credit_charge = rd16(msg + 6);
    conn->req_credits = rd16(msg + 14);
    conn->related_op = (rd32(msg + 16) & SMB2_FLAGS_RELATED_OPERATIONS) != 0;
    conn->message_id = rd64(msg + 24);
    uint32_t status = NT_OK;
    if (command != CMD_NEGOTIATE && command != CMD_SESSION_SETUP && command != CMD_ECHO &&
        (!conn->session_ok || conn->session_id != rd64(msg + 40))) {
        status = NT_ACCESS_DENIED;
        goto error_response;
    }
    smb_dbg("recv cmd=0x%04x msg_len=%zu session_id=0x%llx tree_id=0x%x",
            command, msg_len, (unsigned long long)conn->session_id, rd32(msg + 36));
    if (command != CMD_ECHO) power_network_activity();
    switch (command) {
    case CMD_NEGOTIATE:
        build_negotiate(conn, ob, conn->message_id, pick_smb2_dialect(msg, msg_len));
        return;
    case CMD_SESSION_SETUP: {
        conn->session_ok = false;
        if (msg_len < 88) {
            status = NT_INVALID_PARAMETER;
            break;
        }
        uint16_t sec_off = rd16(msg + 76);
        uint16_t sec_len = rd16(msg + 78);
        if (sec_off + sec_len > msg_len) {
            status = NT_INVALID_PARAMETER;
            break;
        }
        const unsigned char *sec = msg + sec_off;
        /* SPNEGO clients wrap the NTLMSSP token in ASN.1; locate the raw
         * signature so both wrapped and raw clients are handled. */
        size_t sigpos = (size_t)-1;
        for (size_t i = 0; i + 8 <= sec_len && i < 256; ++i)
            if (memcmp(sec + i, "NTLMSSP\0", 8) == 0) {
                sigpos = i;
                break;
            }
        bool spnego = sigpos != (size_t)-1 && sigpos > 0;
        conn->spnego = spnego;
        if (spnego) {
            sec += sigpos;
            sec_len -= sigpos;
        }
        if (sec_len >= 16 && rd32(sec + 8) == 1) {
            fill_challenge(conn, sec, (size_t)sec_len);
            unsigned char challenge[80];
            size_t clen = build_challenge(conn, challenge, rd32(sec + 12));
            unsigned char token[192];
            size_t token_len = clen;
            memcpy(token, challenge, clen);
            if (spnego)
                token_len = wrap_neg_token_resp(token, challenge, clen);
            /* CHALLENGE message as the security buffer. SMB2 SESSION_SETUP is
             * multi-step, so the intermediate reply carries
             * STATUS_MORE_PROCESSING_REQUIRED (what Samba's smbd returns and
             * smbclient waits for before sending the AUTHENTICATE token). */
            conn->session_id = 0x1234abcd;
            ob_header(ob, CMD_SESSION_SETUP, NT_MORE_PROCESSING, conn->message_id, conn->session_id, 0);
            ob_reserve(ob, 8 + token_len);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                wr16(p + 0, 9);
                wr16(p + 2, 0); /* session flags */
                wr16(p + 4, 72);
                wr16(p + 6, (uint16_t)token_len);
                memcpy(ob->buf + 72, token, token_len);
                ob->len = 64 + 8 + token_len;
            }
            return;
        } else if (sec_len >= 64 && rd32(sec + 8) == 3) {
            status = verify_auth(conn, sec, (size_t)sec_len);
            if (status == NT_OK) {
                conn->session_ok = true;
                conn->session_id = 0x1234abcd;
            }
            /* Final SPNEGO token on a successful logon: a negTokenTarg
             * { accept-completed }, the same shape Samba's gensec emits when
             * the mechanism finishes. A failed logon carries no blob. */
            const unsigned char done[] = {
                0xA1, 0x07,                     /* [1] { SEQUENCE (5) } */
                0x30, 0x05,
                0xA0, 0x03, 0x0A, 0x01, 0x00,   /* [0] { ENUMERATED accept-completed } */
            };
            size_t done_len = (spnego && status == NT_OK) ? sizeof(done) : 0;
            ob_header(ob, CMD_SESSION_SETUP, status, conn->message_id,
                      status == NT_OK ? conn->session_id : 0, 0);
            ob_reserve(ob, 8 + sizeof(done));
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                wr16(p + 0, 9);
                /* SMB2_SESSION_FLAG_IS_GUEST only for a session established
                 * without credentials: tells the client not to sign
                 * requests. A client that answered with NTLM gets a normal
                 * session even while the password is off. */
                wr16(p + 2, (status == NT_OK && conn->session_guest) ? 1 : 0);
                wr16(p + 4, done_len ? 72 : 0);
                wr16(p + 6, (uint16_t)done_len);
                if (done_len)
                    memcpy(ob->buf + 72, done, done_len);
                ob->len = 64 + 8 + done_len;
            }
            return;
        }
        if (!access_required()) {
            /* No NTLM token in the security buffer at all (an anonymous
             * probe, e.g. a client trying guest logon first): with the
             * password off the session completes as guest instead of
             * failing, so the client is not bounced to a credential
             * prompt for a share that needs none. */
            status = NT_OK;
            conn->session_ok = true;
            conn->session_guest = true;
            conn->session_id = 0x1234abcd;
            ob_header(ob, CMD_SESSION_SETUP, NT_OK, conn->message_id,
                      conn->session_id, 0);
            ob_reserve(ob, 8);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                wr16(p + 0, 9);
                wr16(p + 2, 1); /* SMB2_SESSION_FLAG_IS_GUEST */
                wr16(p + 4, 0);
                wr16(p + 6, 0);
                ob->len = 64 + 8;
            }
            return;
        }
        status = NT_LOGON_FAILURE;
        break;
    }
    case CMD_TREE_CONNECT: {
        uint8_t share_type = SMB2_SHARE_TYPE_DISK;
        if (msg_len >= 72) {
            uint16_t path_off = rd16(msg + 68);
            uint16_t path_len = rd16(msg + 70);
            if (path_off + path_len <= msg_len && path_len > 0) {
                char spath[512];
                utf16le_to_utf8(msg + path_off, path_len, spath, sizeof(spath));
                size_t slen = strlen(spath);
                if (slen >= 5 &&
                    (spath[slen - 5] == '\\' || spath[slen - 5] == '/') &&
                    ascii_fold((unsigned char)spath[slen - 4]) == 'i' &&
                    ascii_fold((unsigned char)spath[slen - 3]) == 'p' &&
                    ascii_fold((unsigned char)spath[slen - 2]) == 'c' &&
                    spath[slen - 1] == '$')
                    share_type = SMB2_SHARE_TYPE_PIPE;
            }
        }
        conn->tree_id = 0x11223344;
        ob_header(ob, CMD_TREE_CONNECT, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
        ob_reserve(ob, 16);
        if (!ob->oom) {
            unsigned char *p = ob->buf + 64;
            memset(p, 0, 16);
            wr16(p + 0, 16);
            p[2] = share_type;
            wr32(p + 4, share_type == SMB2_SHARE_TYPE_DISK ? 0x10 : 0); /* auto cache */
            wr32(p + 8, 0);
            wr32(p + 12, 0x011F01FF); /* maximal access */
            ob->len = 64 + 16;
        }
        return;
    }
    case CMD_CREATE:
        status = handle_create(conn, msg, msg_len, ob);
        if (status != NT_OK) {
            ob_header(ob, CMD_CREATE, status, conn->message_id, conn->session_id, conn->tree_id);
            ob_reserve(ob, 9);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                memset(p, 0, 9);
                wr16(p + 0, 9);
                ob->len = 64 + 9;
            }
        }
        return;
    case CMD_READ:
        status = handle_read(conn, msg, msg_len, ob);
        if (status != NT_OK) {
            ob_header(ob, CMD_READ, status, conn->message_id, conn->session_id, conn->tree_id);
            ob_reserve(ob, 9);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                memset(p, 0, 9);
                wr16(p + 0, 9);
                ob->len = 64 + 9;
            }
        }
        return;
    case CMD_WRITE:
        status = handle_write(conn, msg, msg_len, ob);
        if (status != NT_OK) {
            ob_header(ob, CMD_WRITE, status, conn->message_id, conn->session_id, conn->tree_id);
            ob_reserve(ob, 9);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                memset(p, 0, 9);
                wr16(p + 0, 9);
                ob->len = 64 + 9;
            }
        }
        return;
    case CMD_QUERY_DIRECTORY:
        status = handle_query_directory(conn, msg, msg_len, ob);
        if (status != NT_OK) {
            ob_header(ob, CMD_QUERY_DIRECTORY, status, conn->message_id, conn->session_id,
                      conn->tree_id);
            ob_reserve(ob, 9);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                memset(p, 0, 9);
                wr16(p + 0, 9);
                ob->len = 64 + 9;
            }
        }
        return;
    case CMD_QUERY_INFO:
        status = handle_query_info(conn, msg, msg_len, ob);
        if (status != NT_OK) {
            ob_header(ob, CMD_QUERY_INFO, status, conn->message_id, conn->session_id,
                      conn->tree_id);
            ob_reserve(ob, 9);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                memset(p, 0, 9);
                wr16(p + 0, 9);
                ob->len = 64 + 9;
            }
        }
        return;
    case CMD_SET_INFO:
        status = handle_set_info(conn, msg, msg_len);
        ob_header(ob, CMD_SET_INFO, status, conn->message_id, conn->session_id, conn->tree_id);
        ob_reserve(ob, 2);
        if (!ob->oom) {
            wr16(ob->buf + 64, 2);
            ob->len = 64 + 2;
        }
        return;
    case CMD_CLOSE:
        status = handle_close(conn, msg, msg_len);
        ob_header(ob, CMD_CLOSE, status, conn->message_id, conn->session_id, conn->tree_id);
        /* CLOSE response carries the post-query attributes (60 bytes). */
        ob_reserve(ob, 60);
        if (!ob->oom) {
            unsigned char *p = ob->buf + 64;
            memset(p, 0, 60);
            wr16(p + 0, 60);
            ob->len = 64 + 60;
        }
        return;
    case CMD_IOCTL:
        status = handle_ioctl(conn, msg, msg_len, ob);
        if (status != NT_OK) {
            ob_header(ob, CMD_IOCTL, status, conn->message_id, conn->session_id,
                      conn->tree_id);
            ob_reserve(ob, 48);
            if (!ob->oom) {
                unsigned char *p = ob->buf + 64;
                memset(p, 0, 48);
                wr16(p + 0, 49);
                wr32(p + 4, msg_len >= 72 ? rd32(msg + 68) : 0);
                ob->len = 64 + 48;
            }
        }
        return;
    case CMD_ECHO:
        ob_header(ob, CMD_ECHO, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
        ob_reserve(ob, 4);
        if (!ob->oom) {
            unsigned char *p = ob->buf + 64;
            memset(p, 0, 4);
            wr16(p + 0, 4);
            ob->len = 64 + 4;
        }
        return;
    case CMD_FLUSH:
    case CMD_LOGOFF:
    case CMD_TREE_DISCONNECT:
        if (command == CMD_LOGOFF) conn->session_ok = false;
        ob_header(ob, command, NT_OK, conn->message_id, conn->session_id, conn->tree_id);
        ob_reserve(ob, 4);
        if (!ob->oom) {
            unsigned char *p = ob->buf + 64;
            memset(p, 0, 4);
            wr16(p + 0, 4);
            ob->len = 64 + 4;
        }
        return;
    default:
        status = NT_NOT_SUPPORTED;
        ob_header(ob, command, status, conn->message_id, conn->session_id, conn->tree_id);
        ob_reserve(ob, 9);
        if (!ob->oom) {
            unsigned char *p = ob->buf + 64;
            memset(p, 0, 9);
            wr16(p + 0, 9);
            ob->len = 64 + 9;
        }
        return;
    }
error_response:
    /* Generic error response for the cases that fell through. */
    ob_header(ob, command, status, conn->message_id, conn->session_id, conn->tree_id);
    ob_reserve(ob, 9);
    if (!ob->oom) {
        unsigned char *p = ob->buf + 64;
        memset(p, 0, 9);
        wr16(p + 0, 9);
        ob->len = 64 + 9;
    }
}

static void apply_credits(smb_conn *conn, out_buf *ob)
{
    if (ob->len < 64)
        return;
    uint16_t grant = conn->req_credits;
    if (grant == 0)
        grant = 1;
    if (grant > 64)
        grant = 64;
    if (conn->dialect >= SMB_DIALECT_210)
        wr16(ob->buf + 6, conn->req_credit_charge ? conn->req_credit_charge : 1);
    else
        wr16(ob->buf + 6, 0);
    wr16(ob->buf + 14, grant);
}

static void sign_response(smb_conn *conn, out_buf *ob)
{
    if (!conn->has_session_key || ob->len < 64)
        return;
    wr32(ob->buf + 16, rd32(ob->buf + 16) | SMB2_FLAGS_SIGNED);
    memset(ob->buf + 48, 0, 16);
    unsigned char digest[32];
    hmac_sha256(conn->session_key, sizeof(conn->session_key), ob->buf, ob->len, digest);
    memcpy(ob->buf + 48, digest, 16);
}

static void release_client(smb_conn *conn)
{
    smb_server *srv = conn->server;
    pthread_mutex_lock(&srv->lock);
    smb_conn **link = &srv->clients;
    while (*link != conn)
        link = &(*link)->next;
    *link = conn->next;
    close(conn->fd);
    if (!srv->clients)
        pthread_cond_signal(&srv->empty);
    pthread_mutex_unlock(&srv->lock);
    free(conn);
}

static void *connection_thread(void *arg)
{
    smb_conn *conn = (smb_conn *)arg;
    unsigned char *hdr = malloc(4);
    unsigned char *msg = malloc(SMB_MAX_MESSAGE);
    if (!hdr || !msg) {
        free(hdr);
        free(msg);
        release_client(conn);
        return NULL;
    }
    out_buf ob;
    ob_init(&ob);
    for (;;) {
        ssize_t n = read_full(conn->fd, hdr, 4);
        if (n != 4 || hdr[0] != 0x00)
            break;
        size_t len = ((size_t)hdr[1] << 16) | ((size_t)hdr[2] << 8) | (size_t)hdr[3];
        if (len == 0 || len > SMB_MAX_MESSAGE)
            break;
        n = read_full(conn->fd, msg, len);
        if (n != (ssize_t)len)
            break;
        out_buf compound;
        ob_init(&compound);
        size_t pos = 0;
        bool have_prev_resp = false;
        bool send_ok = true;
        conn->last_volatile_id = 0;
        while (pos < len) {
            size_t sub_len = len - pos;
            uint32_t next_cmd = 0;
            bool is_smb2 = sub_len >= 64 && memcmp(msg + pos, "\xfeSMB", 4) == 0;
            if (is_smb2) {
                next_cmd = rd32(msg + pos + 20);
                if (next_cmd != 0) {
                    if (next_cmd < 64 || next_cmd > sub_len)
                        break;
                    sub_len = next_cmd;
                }
            }
            bool request_signed = is_smb2 && (rd32(msg + pos + 16) & SMB2_FLAGS_SIGNED);
            ob.len = 0;
            handle_message(conn, msg + pos, sub_len, &ob);
            if (ob.oom || !ob.len) {
                send_ok = false;
                break;
            }
            if (ob.len >= 64 && memcmp(ob.buf, "\xfeSMB", 4) == 0)
                apply_credits(conn, &ob);
            if (next_cmd != 0) {
                size_t pad = (8 - (ob.len & 7)) & 7;
                if (pad) {
                    unsigned char zeros[8] = {0};
                    ob_append(&ob, zeros, pad);
                    if (ob.oom) {
                        send_ok = false;
                        break;
                    }
                }
                if (ob.len >= 64)
                    wr32(ob.buf + 20, (uint32_t)ob.len);
            }
            if (request_signed && conn->has_session_key)
                sign_response(conn, &ob);
            if (ob.len >= 64) {
                smb_dbg("send cmd=0x%04x status=0x%08x len=%zu", rd16(ob.buf + 12),
                        rd32(ob.buf + 8), ob.len);
                if (getenv("SMB_DEBUG_HEX")) {
                    for (size_t i = 0; i < ob.len; ++i)
                        fprintf(stderr, "%02x%s", ob.buf[i], (i % 16 == 15) ? "\n" : " ");
                    fprintf(stderr, "\n");
                }
            }
            if (next_cmd == 0 && !have_prev_resp) {
                if (!send_message(conn->fd, ob.buf, ob.len))
                    send_ok = false;
                break;
            }
            ob_append(&compound, ob.buf, ob.len);
            if (compound.oom) {
                send_ok = false;
                break;
            }
            have_prev_resp = true;
            if (next_cmd == 0) {
                if (!send_message(conn->fd, compound.buf, compound.len))
                    send_ok = false;
                break;
            }
            pos += next_cmd;
        }
        ob_free(&compound);
        if (!send_ok)
            break;
    }
    release_all_handles(conn);
    free(hdr);
    free(msg);
    ob_free(&ob);
    release_client(conn);
    return NULL;
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

static void *accept_thread(void *arg)
{
    smb_server *srv = (smb_server *)arg;
    while (!srv->stopping) {
        struct pollfd pfd;
        pfd.fd = srv->listen_fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int ready = poll(&pfd, 1, -1); /* shutdown wakes the listener */
        if (ready <= 0 || srv->stopping)
            continue;
        int fd = accept(srv->listen_fd, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR)
                continue;
            if (srv->stopping)
                break;
            continue;
        }
        smb_conn *conn = calloc(1, sizeof(*conn));
        if (!conn) {
            close(fd);
            continue;
        }
        conn->fd = fd;
        conn->server = srv;
        pthread_mutex_lock(&srv->lock);
        conn->next = srv->clients;
        srv->clients = conn;
        pthread_mutex_unlock(&srv->lock);
        snprintf(conn->root, sizeof(conn->root), "%s", srv->root);
        pthread_t tid;
        if (pthread_create(&tid, NULL, connection_thread, conn) != 0) {
            release_client(conn);
            continue;
        }
        pthread_detach(tid);
    }
    return NULL;
}

smb_server *smb_server_start(const char *root, int port)
{
    smb_server *srv = calloc(1, sizeof(*srv));
    if (!srv)
        return NULL;
    snprintf(srv->root, sizeof(srv->root), "%s", root);
    srv->listen_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (srv->listen_fd < 0) {
        free(srv);
        return NULL;
    }
    int one = 1;
    setsockopt(srv->listen_fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)port);
    if (bind(srv->listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0 ||
        listen(srv->listen_fd, 16) != 0) {
        close(srv->listen_fd);
        free(srv);
        return NULL;
    }
    pthread_mutex_init(&srv->lock, NULL);
    pthread_cond_init(&srv->empty, NULL);
    if (pthread_create(&srv->accept_thread, NULL, accept_thread, srv) != 0) {
        pthread_mutex_destroy(&srv->lock);
        pthread_cond_destroy(&srv->empty);
        shutdown(srv->listen_fd, SHUT_RDWR);
        close(srv->listen_fd);
        free(srv);
        return NULL;
    }
    return srv;
}

void smb_server_stop(smb_server *srv)
{
    if (!srv)
        return;
    srv->stopping = true;
    /* Stop accepting before shutting down and draining every client. */
    shutdown(srv->listen_fd, SHUT_RDWR);
    pthread_join(srv->accept_thread, NULL);
    close(srv->listen_fd);
    pthread_mutex_lock(&srv->lock);
    for (smb_conn *c = srv->clients; c; c = c->next)
        shutdown(c->fd, SHUT_RDWR);
    while (srv->clients)
        pthread_cond_wait(&srv->empty, &srv->lock);
    pthread_mutex_unlock(&srv->lock);
    pthread_mutex_destroy(&srv->lock);
    pthread_cond_destroy(&srv->empty);
    free(srv);
}