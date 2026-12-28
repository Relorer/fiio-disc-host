#ifndef DISC_CRC32_H
#define DISC_CRC32_H

#include <stdint.h>
#include <stddef.h>
#include <string.h>

/* Reflected IEEE CRC-32, slicing by four. Keep the 4 KiB table local to
 * each consumer. The USB receiver runs in a separate process. */
typedef struct {
    uint32_t slice[4][256];
} disc_crc_table;

static inline void disc_crc_init(disc_crc_table *t)
{
    for (unsigned i = 0; i < 256; ++i) {
        uint32_t v = i;
        for (int bit = 0; bit < 8; ++bit)
            v = (v >> 1) ^ ((v & 1) ? 0xedb88320u : 0);
        t->slice[0][i] = v;
    }
    for (unsigned i = 0; i < 256; ++i) {
        uint32_t v = t->slice[0][i];
        for (int j = 1; j < 4; ++j) {
            v = t->slice[0][v & 255] ^ (v >> 8);
            t->slice[j][i] = v;
        }
    }
}

/* Raw running state: initialize to ~0u and complement once at the end. */
static inline uint32_t disc_crc_feed(const disc_crc_table *t, uint32_t crc,
                                     const unsigned char *p, size_t n)
{
    while (n >= 4) {
        uint32_t word;
        /* Avoid unaligned uint32_t loads and aliasing on MIPS o32. */
        memcpy(&word, p, sizeof(word));
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
        word = __builtin_bswap32(word);
#endif
        word ^= crc;
        crc = t->slice[3][word & 255] ^ t->slice[2][(word >> 8) & 255] ^
              t->slice[1][(word >> 16) & 255] ^ t->slice[0][word >> 24];
        p += 4;
        n -= 4;
    }
    while (n--)
        crc = t->slice[0][(crc ^ *p++) & 255] ^ (crc >> 8);
    return crc;
}

#endif
