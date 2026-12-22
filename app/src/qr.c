#include "qr.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#define QR_MAX_VERSION 10
#define QR_MAX_SIZE (17 + 4 * QR_MAX_VERSION)

/* ------------------------------------------------------------------ */
/* GF(256) arithmetic, primitive polynomial 0x11D                      */
/* ------------------------------------------------------------------ */

static unsigned char gf_exp[512];
static unsigned char gf_log[256];
static bool gf_ready;

static void gf_init(void)
{
    if (gf_ready)
        return;
    int value = 1;
    for (int i = 0; i < 255; ++i) {
        gf_exp[i] = (unsigned char)value;
        gf_log[value] = (unsigned char)i;
        value <<= 1;
        if (value & 0x100)
            value ^= 0x11D;
    }
    for (int i = 255; i < 512; ++i)
        gf_exp[i] = gf_exp[i - 255];
    gf_ready = true;
}

static unsigned char gf_mul(unsigned char a, unsigned char b)
{
    if (a == 0 || b == 0)
        return 0;
    return gf_exp[gf_log[a] + gf_log[b]];
}

/* Reed-Solomon generator polynomial of the given degree, highest degree
 * first, monic. out needs deg + 1 bytes. */
static void rs_generator(unsigned char *out, int deg)
{
    unsigned char poly[32];
    memset(poly, 0, sizeof(poly));
    poly[0] = 1; /* polynomial "1", ascending powers in poly[0..degree] */
    for (int i = 0; i < deg; ++i) {
        unsigned char alpha = gf_exp[i];
        for (int k = deg + 1; k >= 1; --k) {
            unsigned char high = poly[k - 1];
            unsigned char low = gf_mul(poly[k], alpha);
            poly[k] = (unsigned char)(high ^ low);
        }
        poly[0] = gf_mul(poly[0], alpha);
    }
    for (int k = 0; k <= deg; ++k)
        out[k] = poly[deg - k];
}

/* Remainder of data(x) * x^deg divided by the generator polynomial.
 * gen is highest-degree-first with gen[0] == 1. */
static void rs_remainder(const unsigned char *data, int data_len,
                         const unsigned char *gen, int deg, unsigned char *ec)
{
    unsigned char rem[32];
    memset(rem, 0, sizeof(rem));
    for (int i = 0; i < data_len; ++i) {
        unsigned char feedback = (unsigned char)(data[i] ^ rem[0]);
        memmove(rem, rem + 1, (size_t)deg - 1);
        rem[deg - 1] = 0;
        if (feedback != 0) {
            for (int j = 0; j < deg; ++j)
                rem[j] = (unsigned char)(rem[j] ^ gf_mul(gen[j + 1], feedback));
        }
    }
    memcpy(ec, rem, (size_t)deg);
}

/* ------------------------------------------------------------------ */
/* Version tables, error correction level M                            */
/* ------------------------------------------------------------------ */

typedef struct {
    unsigned char ec_per_block;
    unsigned char blocks1, data1;   /* blocks1 blocks of data1 codewords   */
    unsigned char blocks2, data2;   /* blocks2 blocks of data2 codewords   */
    unsigned char align_count;
} qr_version;

static const qr_version VERSIONS[QR_MAX_VERSION + 1] = {
    {0},
    {10, 1, 16, 0, 0, 0},   /* v1  */
    {16, 1, 28, 0, 0, 0},   /* v2  */
    {26, 1, 44, 0, 0, 0},   /* v3  */
    {18, 2, 32, 0, 0, 0},   /* v4  */
    {24, 2, 43, 0, 0, 0},   /* v5  */
    {16, 4, 27, 0, 0, 0},   /* v6  */
    {18, 4, 31, 0, 0, 0},   /* v7  */
    {22, 2, 38, 2, 39, 0},  /* v8  */
    {22, 3, 36, 2, 37, 0},  /* v9  */
    {26, 4, 43, 1, 44, 0},  /* v10 */
};

/* Alignment pattern centres, ISO/IEC 18004 Table E.1, indexed by version
 * (1..10); version 1 has none. */
static const unsigned char ALIGN_POSITIONS[QR_MAX_VERSION + 1][3] = {
    {0, 0, 0},     /* v1: none */
    {0, 0, 0},     /* v1: none */
    {6, 18, 0},    /* v2  */
    {6, 22, 0},    /* v3  */
    {6, 26, 0},    /* v4  */
    {6, 30, 0},    /* v5  */
    {6, 34, 0},    /* v6  */
    {6, 22, 38},   /* v7  */
    {6, 24, 42},   /* v8  */
    {6, 26, 46},   /* v9  */
    {6, 28, 50},   /* v10 */
};

static int version_data_codewords(int version)
{
    const qr_version *v = &VERSIONS[version];
    return v->blocks1 * v->data1 + v->blocks2 * v->data2;
}

static int version_capacity(int version)
{
    /* Byte mode: 4-bit mode indicator + 8-bit (v1-9) or 16-bit (v10) count. */
    int overhead = version <= 9 ? 2 : 3;
    return version_data_codewords(version) - overhead;
}

/* ------------------------------------------------------------------ */
/* Bit buffer                                                          */
/* ------------------------------------------------------------------ */

typedef struct {
    unsigned char *bytes;
    int capacity;
    int bit_count;
} bit_writer;

static void bw_append(bit_writer *w, unsigned int value, int bits)
{
    for (int i = bits - 1; i >= 0; --i) {
        int index = w->bit_count >> 3;
        unsigned char byte = w->bytes[index];
        if ((value >> i) & 1u)
            byte |= (unsigned char)(0x80u >> (w->bit_count & 7));
        else
            byte &= (unsigned char)~(0x80u >> (w->bit_count & 7));
        w->bytes[index] = byte;
        ++w->bit_count;
    }
}

/* ------------------------------------------------------------------ */
/* Matrix                                                              */
/* ------------------------------------------------------------------ */

typedef struct {
    int size;
    unsigned char mod[QR_MAX_SIZE][QR_MAX_SIZE];
    bool function[QR_MAX_SIZE][QR_MAX_SIZE];
} qr_matrix;

static void m_set(qr_matrix *m, int x, int y, bool dark)
{
    m->mod[y][x] = dark ? 1 : 0;
    m->function[y][x] = true;
}

static void draw_finder(qr_matrix *m, int cx, int cy)
{
    for (int dy = -4; dy <= 4; ++dy) {
        for (int dx = -4; dx <= 4; ++dx) {
            int x = cx + dx;
            int y = cy + dy;
            if (x < 0 || x >= m->size || y < 0 || y >= m->size)
                continue;
            int dist = abs(dx) > abs(dy) ? abs(dx) : abs(dy);
            m_set(m, x, y, dist != 2 && dist != 4);
        }
    }
}

static void draw_alignment(qr_matrix *m, int cx, int cy)
{
    for (int dy = -2; dy <= 2; ++dy) {
        for (int dx = -2; dx <= 2; ++dx) {
            int dist = abs(dx) > abs(dy) ? abs(dx) : abs(dy);
            m_set(m, cx + dx, cy + dy, dist != 1);
        }
    }
}

static void draw_function_patterns(qr_matrix *m, int version)
{
    m->size = 17 + 4 * version;
    memset(m->mod, 0, sizeof(m->mod));
    memset(m->function, 0, sizeof(m->function));

    for (int i = 0; i < m->size; ++i) {
        m_set(m, 6, i, i % 2 == 0);
        m_set(m, i, 6, i % 2 == 0);
    }
    draw_finder(m, 3, 3);
    draw_finder(m, m->size - 4, 3);
    draw_finder(m, 3, m->size - 4);

    const unsigned char *align = ALIGN_POSITIONS[version];
    int count = align[0] ? (version < 7 ? 2 : 3) : 0;
    for (int i = 0; i < count; ++i) {
        for (int j = 0; j < count; ++j) {
            /* Skip the three finder corners. */
            if ((i == 0 && j == 0) || (i == 0 && j == count - 1) || (i == count - 1 && j == 0))
                continue;
            draw_alignment(m, align[i], align[j]);
        }
    }
}

/* Format information bits for ECC level M (format value 0) and mask. */
static void draw_format(qr_matrix *m, int mask)
{
    int data = mask; /* ECC M contributes 00 */
    int rem = data;
    for (int i = 0; i < 10; ++i)
        rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    int bits = ((data << 10) | (rem & 0x3FF)) ^ 0x5412;
    int size = m->size;
    bool dark;

    dark = ((bits >> 0) & 1) != 0; m_set(m, 8, 0, dark);
    dark = ((bits >> 1) & 1) != 0; m_set(m, 8, 1, dark);
    dark = ((bits >> 2) & 1) != 0; m_set(m, 8, 2, dark);
    dark = ((bits >> 3) & 1) != 0; m_set(m, 8, 3, dark);
    dark = ((bits >> 4) & 1) != 0; m_set(m, 8, 4, dark);
    dark = ((bits >> 5) & 1) != 0; m_set(m, 8, 5, dark);
    m_set(m, 8, 7, ((bits >> 6) & 1) != 0);
    m_set(m, 8, 8, ((bits >> 7) & 1) != 0);
    m_set(m, 7, 8, ((bits >> 8) & 1) != 0);
    for (int i = 9; i < 15; ++i)
        m_set(m, 14 - i, 8, ((bits >> i) & 1) != 0);

    for (int i = 0; i < 8; ++i)
        m_set(m, size - 1 - i, 8, ((bits >> i) & 1) != 0);
    for (int i = 8; i < 15; ++i)
        m_set(m, 8, size - 15 + i, ((bits >> i) & 1) != 0);
    m_set(m, 8, size - 8, true); /* always-dark module */
}

static void draw_version(qr_matrix *m, int version)
{
    if (version < 7)
        return;
    int rem = version;
    for (int i = 0; i < 12; ++i)
        rem = (rem << 1) ^ ((rem >> 11) * 0x1F25);
    int bits = (version << 12) | (rem & 0xFFF);
    int size = m->size;
    for (int i = 0; i < 18; ++i) {
        bool dark = ((bits >> i) & 1) != 0;
        int a = size - 11 + i % 3;
        int b = i / 3;
        m_set(m, a, b, dark);
        m_set(m, b, a, dark);
    }
}

static void place_data(qr_matrix *m, const unsigned char *codewords, int count)
{
    int i = 0;
    int total_bits = count * 8;
    for (int right = m->size - 1; right >= 1; right -= 2) {
        if (right == 6)
            right = 5;
        for (int vert = 0; vert < m->size; ++vert) {
            for (int j = 0; j < 2; ++j) {
                int x = right - j;
                bool upward = ((right + 1) & 2) == 0;
                int y = upward ? m->size - 1 - vert : vert;
                if (m->function[y][x])
                    continue;
                if (i < total_bits) {
                    unsigned char byte = codewords[i >> 3];
                    m->mod[y][x] = (byte >> (7 - (i & 7))) & 1u;
                }
                ++i;
            }
        }
    }
}

static bool mask_bit(int mask, int x, int y)
{
    switch (mask) {
    case 0: return (y + x) % 2 == 0;
    case 1: return y % 2 == 0;
    case 2: return x % 3 == 0;
    case 3: return (y + x) % 3 == 0;
    case 4: return (y / 2 + x / 3) % 2 == 0;
    case 5: return y * x % 2 + y * x % 3 == 0;
    case 6: return (y * x % 2 + y * x % 3) % 2 == 0;
    default: return ((y + x) % 2 + y * x % 3) % 2 == 0;
    }
}

static void apply_mask(qr_matrix *m, int mask)
{
    for (int y = 0; y < m->size; ++y) {
        for (int x = 0; x < m->size; ++x) {
            if (m->function[y][x])
                continue;
            if (mask_bit(mask, x, y))
                m->mod[y][x] ^= 1;
        }
    }
}

/* Penalty score per ISO/IEC 18004 section 8.8.2. */
static long penalty_score(const qr_matrix *m)
{
    int size = m->size;
    long result = 0;

    /* Rule 1: runs of five or more same-coloured modules, rows and columns. */
    for (int y = 0; y < size; ++y) {
        int run = 1;
        for (int x = 1; x < size; ++x) {
            if (m->mod[y][x] == m->mod[y][x - 1]) {
                ++run;
            } else {
                if (run >= 5)
                    result += 3 + (run - 5);
                run = 1;
            }
        }
        if (run >= 5)
            result += 3 + (run - 5);
    }
    for (int x = 0; x < size; ++x) {
        int run = 1;
        for (int y = 1; y < size; ++y) {
            if (m->mod[y][x] == m->mod[y - 1][x]) {
                ++run;
            } else {
                if (run >= 5)
                    result += 3 + (run - 5);
                run = 1;
            }
        }
        if (run >= 5)
            result += 3 + (run - 5);
    }

    /* Rule 2: 2x2 blocks of same-coloured modules. */
    for (int y = 0; y + 1 < size; ++y) {
        for (int x = 0; x + 1 < size; ++x) {
            unsigned char v = m->mod[y][x];
            if (v == m->mod[y][x + 1] && v == m->mod[y + 1][x] && v == m->mod[y + 1][x + 1])
                result += 3;
        }
    }

    /* Rule 3: finder-like 1:1:3:1:1 patterns with a four-module light
     * border on either side, rows and columns. */
    static const unsigned char pattern_a[11] = {1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0};
    static const unsigned char pattern_b[11] = {0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1};
    for (int y = 0; y < size; ++y) {
        for (int x = 0; x + 11 <= size; ++x) {
            bool match_a = true, match_b = true;
            for (int k = 0; k < 11; ++k) {
                if (m->mod[y][x + k] != pattern_a[k])
                    match_a = false;
                if (m->mod[y][x + k] != pattern_b[k])
                    match_b = false;
            }
            if (match_a || match_b)
                result += 40;
        }
    }
    for (int x = 0; x < size; ++x) {
        for (int y = 0; y + 11 <= size; ++y) {
            bool match_a = true, match_b = true;
            for (int k = 0; k < 11; ++k) {
                if (m->mod[y + k][x] != pattern_a[k])
                    match_a = false;
                if (m->mod[y + k][x] != pattern_b[k])
                    match_b = false;
            }
            if (match_a || match_b)
                result += 40;
        }
    }

    /* Rule 4: deviation of the dark proportion from 50 percent. The rating
     * counts whole 5% steps (truncated), matching the reference
     * implementations used by the QR test suite. */
    long dark = 0;
    for (int y = 0; y < size; ++y) {
        for (int x = 0; x < size; ++x)
            dark += m->mod[y][x];
    }
    double percent = (double)dark / ((double)size * (double)size);
    int rating = (int)(fabs(percent * 100.0 - 50.0) / 5.0);
    result += rating * 10;
    return result;
}

/* ------------------------------------------------------------------ */
/* Payload and matrix assembly                                         */
/* ------------------------------------------------------------------ */

/* Smallest version (1..QR_MAX_VERSION) whose byte-mode ECC-M capacity
 * fits the text, or 0 when the text does not fit at all. */
static int select_version(size_t length)
{
    for (int v = 1; v <= QR_MAX_VERSION; ++v) {
        if ((size_t)version_capacity(v) >= length)
            return v;
    }
    return 0;
}

/* Byte-mode payload for one version: header, data, terminator, padding,
 * block split, Reed-Solomon EC and interleaving. Returns a malloc'd
 * codeword stream. */
static bool encode_codewords(const char *text, int version,
                             unsigned char **final_out, int *final_len_out)
{
    gf_init();

    size_t length = strlen(text);
    const qr_version *info = &VERSIONS[version];
    int data_codewords = version_data_codewords(version);
    int block_count = info->blocks1 + info->blocks2;
    int max_data = info->data1 > info->data2 ? info->data1 : info->data2;

    unsigned char data[216];
    bit_writer writer = {.bytes = data, .capacity = data_codewords, .bit_count = 0};
    bw_append(&writer, 0x4, 4); /* byte mode */
    bw_append(&writer, (unsigned int)length, version <= 9 ? 8 : 16);
    for (size_t i = 0; i < length; ++i)
        bw_append(&writer, (unsigned char)text[i], 8);
    int remaining = data_codewords * 8 - writer.bit_count;
    bw_append(&writer, 0, remaining < 4 ? remaining : 4);
    while (writer.bit_count % 8 != 0)
        bw_append(&writer, 0, 1);
    for (int pad = 0; writer.bit_count < data_codewords * 8; ++pad)
        bw_append(&writer, pad % 2 == 0 ? 0xEC : 0x11, 8);

    /* Split into blocks and compute the error correction codewords. */
    unsigned char block_data[10][64];
    unsigned char block_ec[10][32];
    unsigned char generator[32];
    rs_generator(generator, info->ec_per_block);

    int offset = 0;
    int blocks = 0;
    int block_lengths[10];
    for (int g = 0; g < 2 && blocks < block_count; ++g) {
        int count = g == 0 ? info->blocks1 : info->blocks2;
        int size = g == 0 ? info->data1 : info->data2;
        for (int b = 0; b < count && blocks < block_count; ++b, ++blocks) {
            memcpy(block_data[blocks], data + offset, (size_t)size);
            offset += size;
            block_lengths[blocks] = size;
            rs_remainder(block_data[blocks], size, generator, info->ec_per_block,
                         block_ec[blocks]);
        }
    }

    /* Interleave data then error correction codewords. */
    int total = 0;
    for (int i = 0; i < max_data; ++i) {
        for (int b = 0; b < blocks; ++b) {
            if (i < block_lengths[b])
                ++total;
        }
    }
    total += blocks * info->ec_per_block;

    unsigned char *final = malloc((size_t)total);
    if (!final)
        return false;
    int final_length = 0;
    for (int i = 0; i < max_data; ++i) {
        for (int b = 0; b < blocks; ++b) {
            if (i < block_lengths[b])
                final[final_length++] = block_data[b][i];
        }
    }
    for (int i = 0; i < info->ec_per_block; ++i) {
        for (int b = 0; b < blocks; ++b)
            final[final_length++] = block_ec[b][i];
    }
    *final_out = final;
    *final_len_out = final_length;
    return true;
}

/* Full symbol for one version and mask: patterns, data, mask, format bits.
 * draw_format(0) runs first to reserve the format-information area as
 * function modules so place_data() and apply_mask() skip it; the real bits
 * are written afterwards. */
static void build_matrix(int version, const unsigned char *final, int final_length,
                         int mask, qr_matrix *out)
{
    draw_function_patterns(out, version);
    draw_version(out, version);
    draw_format(out, 0);
    place_data(out, final, final_length);
    apply_mask(out, mask);
    draw_format(out, mask);
}

static void copy_modules(const qr_matrix *matrix, int *size_out, unsigned char **modules_out)
{
    unsigned char *modules = malloc((size_t)matrix->size * matrix->size);
    if (!modules) {
        *size_out = 0;
        *modules_out = NULL;
        return;
    }
    for (int y = 0; y < matrix->size; ++y) {
        for (int x = 0; x < matrix->size; ++x)
            modules[(size_t)y * matrix->size + x] = matrix->mod[y][x];
    }
    *size_out = matrix->size;
    *modules_out = modules;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

bool qr_encode(const char *text, int *size_out, unsigned char **modules_out)
{
    if (!text || !size_out || !modules_out)
        return false;
    *size_out = 0;
    *modules_out = NULL;

    size_t length = strlen(text);
    if (length == 0 || length > QR_MAX_TEXT)
        return false;
    int version = select_version(length);
    if (version == 0)
        return false;

    unsigned char *final = NULL;
    int final_length = 0;
    if (!encode_codewords(text, version, &final, &final_length))
        return false;

    /* Try every mask, keep the one with the lowest penalty. */
    qr_matrix best;
    qr_matrix candidate;
    memset(&best, 0, sizeof(best));
    long best_score = 0;
    for (int mask = 0; mask < 8; ++mask) {
        build_matrix(version, final, final_length, mask, &candidate);
        long score = penalty_score(&candidate);
        if (mask == 0 || score < best_score) {
            best_score = score;
            best = candidate;
        }
    }
    free(final);
    copy_modules(&best, size_out, modules_out);
    return *modules_out != NULL;
}

#ifdef QR_TEST_HOOKS
/* Test-only entry point (compiled with -DQR_TEST_HOOKS by scripts/tests):
 * forced_mask < 0 picks the mask by penalty like qr_encode() does; the
 * interleaved codeword stream and the chosen mask/version are reported so
 * the Python reference comparison can tell encoding bugs from mask-choice
 * differences. */
bool qr_encode_debug(const char *text, int forced_mask, int *version_out, int *size_out,
                     unsigned char **modules_out, unsigned char **codewords_out,
                     int *codeword_count_out, int *mask_out)
{
    if (!text || !version_out || !size_out || !modules_out)
        return false;
    *version_out = 0;
    *size_out = 0;
    *modules_out = NULL;
    if (codewords_out)
        *codewords_out = NULL;
    if (codeword_count_out)
        *codeword_count_out = 0;
    if (mask_out)
        *mask_out = -1;

    size_t length = strlen(text);
    if (length == 0 || length > QR_MAX_TEXT)
        return false;
    int version = select_version(length);
    if (version == 0)
        return false;

    unsigned char *final = NULL;
    int final_length = 0;
    if (!encode_codewords(text, version, &final, &final_length))
        return false;

    int mask = forced_mask;
    if (mask < 0 || mask > 7) {
        mask = 0;
        qr_matrix best;
        qr_matrix candidate;
        memset(&best, 0, sizeof(best));
        long best_score = 0;
        for (int m = 0; m < 8; ++m) {
            build_matrix(version, final, final_length, m, &candidate);
            long score = penalty_score(&candidate);
            if (m == 0 || score < best_score) {
                best_score = score;
                best = candidate;
                mask = m;
            }
        }
    }

    qr_matrix matrix;
    build_matrix(version, final, final_length, mask, &matrix);
    copy_modules(&matrix, size_out, modules_out);

    if (codewords_out) {
        unsigned char *copy = malloc((size_t)final_length);
        if (!copy) {
            free(final);
            return false;
        }
        memcpy(copy, final, (size_t)final_length);
        *codewords_out = copy;
        *codeword_count_out = final_length;
    }
    free(final);
    *version_out = version;
    if (mask_out)
        *mask_out = mask;
    return *modules_out != NULL;
}
#endif