/* stb_image implementation limited to JPEG decoding (baseline and progressive).
 * tjpgd (LV_USE_SJPG) rejects progressive JPEG, which common podcast artwork
 * uses. Upstream: https://github.com/nothings/stb — MIT or public domain,
 * see stb_image.h. */
#define STBI_ONLY_JPEG
#define STBI_NO_STDIO
#define STB_IMAGE_IMPLEMENTATION
#include "stb_image.h"

#include "jpeg_stb.h"

/* Reuse stb's marker and Huffman readers in this translation unit. SCAN_header
 * stops before allocation of the full planes and coefficient arrays. */
static unsigned char *read_dc_scan(stbi__jpeg *j, int width, int height)
{
    if (!stbi__decode_jpeg_header(j, STBI__SCAN_header) || !j->progressive ||
        j->s->img_n != 3 || j->s->img_x != (unsigned)width || j->s->img_y != (unsigned)height)
        return NULL;
    int marker;
    while (!stbi__SOS((marker = stbi__get_marker(j)))) {
        if (marker == STBI__MARKER_none || !stbi__process_marker(j, marker))
            return NULL;
    }
    if (!stbi__process_scan_header(j) || j->scan_n != 3 || j->spec_start ||
        j->spec_end || j->succ_high)
        return NULL;

    int mw = 1, mh = 1;
    for (int c = 0; c < 3; ++c) {
        if (j->order[c] != c || !j->dequant[j->img_comp[c].tq][0] ||
            !j->huff_dc[j->img_comp[c].hd].size[0])
            return NULL;
        if (mw < j->img_comp[c].h) mw = j->img_comp[c].h;
        if (mh < j->img_comp[c].v) mh = j->img_comp[c].v;
    }
    for (int c = 0; c < 3; ++c)
        if (mw % j->img_comp[c].h || mh % j->img_comp[c].v)
            return NULL;

    int w = (width + 7) / 8, h = (height + 7) / 8;
    unsigned char *rgb = malloc((size_t)w * h * 3);
    if (!rgb)
        return NULL;
    int direct = j->rgb == 3 || (j->app14_color_transform == 0 && !j->jfif);
    stbi__jpeg_reset(j);
    for (int y = 0; y < h; y += mh) {
        for (int x = 0; x < w; x += mw) {
            if (!j->todo) {
                if (j->code_bits < 24) stbi__grow_buffer_unsafe(j);
                if (!STBI__RESTART(j->marker)) goto fail;
                stbi__jpeg_reset(j);
            }
            --j->todo;
            unsigned char samples[3][16];
            for (int c = 0; c < 3; ++c) {
                int blocks = j->img_comp[c].h * j->img_comp[c].v;
                int q = j->dequant[j->img_comp[c].tq][0];
                for (int k = 0; k < blocks; ++k) {
                    short block[64];
                    if (!stbi__jpeg_decode_block_prog_dc(j, block, &j->huff_dc[j->img_comp[c].hd], c))
                        goto fail;
                    // The dequantized DC coefficient is eight times the centered mean.
                    samples[c][k] = stbi__clamp(128 + ((block[0] * q + 4) >> 3));
                }
            }
            for (int v = 0; v < mh && y + v < h; ++v) {
                for (int u = 0; u < mw && x + u < w; ++u) {
                    unsigned char p[3], color[4];
                    for (int c = 0; c < 3; ++c) {
                        int nx = j->img_comp[c].h, ny = j->img_comp[c].v;
                        p[c] = samples[c][(v * ny / mh) * nx + u * nx / mw];
                    }
                    if (!direct)
                        stbi__YCbCr_to_RGB_row(color, p, p + 1, p + 2, 1, 4);
                    memcpy(rgb + 3 * ((y + v) * w + x + u), direct ? p : color, 3);
                }
            }
        }
    }
    // The following scan marker must still be present after the DC data.
    if (stbi__at_eof(j->s) && j->marker == STBI__MARKER_none)
        goto fail;
    return rgb;
fail:
    free(rgb);
    return NULL;
}

unsigned char *jpeg_dc_preview(const unsigned char *data, int length, int *width, int *height)
{
    if (*width <= 0 || *height <= 0 || *width > 9000000 / *height)
        return NULL;
    stbi__jpeg *j = calloc(1, sizeof(*j));
    if (!j)
        return NULL;
    stbi__context input;
    stbi__start_mem(&input, data, length);
    j->s = &input;
    unsigned char *rgb = read_dc_scan(j, *width, *height);
    free(j);
    if (rgb) {
        *width = (*width + 7) / 8;
        *height = (*height + 7) / 8;
    }
    return rgb;
}
