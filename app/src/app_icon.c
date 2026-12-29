/* Re-colors the app icon PNG on the card so it follows the UI theme.
 *
 * The icon is a two-tone tile: a lighter and a darker chromatic shade plus
 * a white glyph, a black shadow and grey dots. Every chromatic pixel is
 * remapped onto the active accent color scaled by the pixel's own
 * brightness, so the two-tone structure and the rim lights survive while
 * the hue is exactly the theme's — no muddy hue-rotation leftovers. The
 * mapping is idempotent: an already-themed copy maps onto the same result,
 * so repeated theme switches never accumulate damage. No SVG rasterizer is
 * needed on the device; the release icon.png stays the green default and
 * each device re-tints its own copy. */
#include "app_icon.h"

#include "app.h"
#include "lvgl/src/extra/libs/png/lodepng.h"

#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#define ICON_PATH APP_TF_ROOT "/apps/fiio-disc-host/icon.png"

/* True for pixels of the colored tile; white glyph, black shadow and grey
 * dots are low-chroma or dark and keep their original color. */
static bool chromatic(const unsigned char *p, unsigned *max_out, unsigned *chroma_out)
{
    unsigned r = p[0], g = p[1], b = p[2];
    unsigned max = r > g ? (r > b ? r : b) : (g > b ? g : b);
    unsigned min = r < g ? (r < b ? r : b) : (g < b ? g : b);
    *max_out = max;
    *chroma_out = max - min;
    return max - min >= 30 && max >= 50;
}

void app_icon_recolor_to(uint32_t accent)
{
    FILE *file = fopen(ICON_PATH, "rb");
    if (!file)
        return;
    static unsigned char buf[64 * 1024];
    size_t len = fread(buf, 1, sizeof buf, file);
    fclose(file);
    unsigned char *img = NULL;
    unsigned w = 0, h = 0;
    if (lodepng_decode32(&img, &w, &h, buf, len))
        return;
    /* Anchor = 90th percentile of the chromatic brightness: the lighter tile
     * shade maps to the full accent, the darker shade to ~2/3 of it, and the
     * sparse rim lights clip at 1.0 instead of dragging the tiles dark. */
    unsigned hist[256] = {0};
    size_t total = 0;
    for (size_t i = 0; i < (size_t)w * h; i++) {
        unsigned max, chroma;
        if (chromatic(img + i * 4, &max, &chroma)) {
            hist[max]++;
            total++;
        }
    }
    unsigned v_hi = 0;
    size_t acc = 0, need = total * 9 / 10;
    for (unsigned v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= need) {
            v_hi = v;
            break;
        }
    }
    if (!v_hi) {
        free(img);
        return;
    }
    unsigned ar = (unsigned)(accent >> 16) & 0xFF, ag = (unsigned)(accent >> 8) & 0xFF,
             ab = (unsigned)accent & 0xFF;
    for (size_t i = 0; i < (size_t)w * h; i++) {
        unsigned char *p = img + i * 4;
        unsigned max, chroma;
        if (!chromatic(p, &max, &chroma))
            continue;
        double f = (double)max / (double)v_hi;
        /* Lift the tile slightly toward white so the themed icon reads
         * bright instead of inheriting a darker shade of the accent. */
        p[0] = (unsigned char)(ab * f + (255 - ab * f) * 0.12 + 0.5);
        p[1] = (unsigned char)(ag * f + (255 - ag * f) * 0.12 + 0.5);
        p[2] = (unsigned char)(ar * f + (255 - ar * f) * 0.12 + 0.5);
    }
    unsigned char *out = NULL;
    size_t olen = 0;
    if (!lodepng_encode32(&out, &olen, img, w, h)) {
        char part[512];
        snprintf(part, sizeof part, ICON_PATH ".new");
        FILE *new_file = fopen(part, "wb");
        if (new_file) {
            size_t written = fwrite(out, 1, olen, new_file);
            int closed = fclose(new_file);
            if (written == olen && closed == 0)
                rename(part, ICON_PATH);
            else
                remove(part);
        }
    }
    free(out);
    free(img);
}