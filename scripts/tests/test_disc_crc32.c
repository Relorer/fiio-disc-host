#include "disc_crc32.h"
#include <assert.h>

static uint32_t reference(uint32_t state, const unsigned char *p, size_t n)
{
    while (n--) {
        state ^= *p++;
        for (int i = 0; i < 8; ++i)
            state = (state >> 1) ^ ((state & 1) ? 0xedb88320u : 0);
    }
    return state;
}

int main(void)
{
    static unsigned char data[262144 + 4];
    disc_crc_table t;
    disc_crc_init(&t);
    assert(~disc_crc_feed(&t, ~0u, (const unsigned char *)"123456789", 9) == 0xcbf43926u);
    for (size_t i = 0; i < sizeof(data); ++i)
        data[i] = (unsigned char)(i * 37 + i / 251);
    const size_t lengths[] = {0, 1, 2, 3, 4, 5, 7, 8, 63, 65536, 262128, 262144};
    for (size_t off = 0; off < 4; ++off) {
        const unsigned char *p = data + off;
        for (size_t j = 0; j < sizeof(lengths) / sizeof(*lengths); ++j) {
            size_t n = lengths[j], split = n / 3;
            uint32_t expected = reference(~0u, p, n);
            assert(disc_crc_feed(&t, ~0u, p, n) == expected);
            uint32_t first = disc_crc_feed(&t, ~0u, p, split);
            assert(disc_crc_feed(&t, first, p + split, n - split) == expected);
        }
    }
    return 0;
}
