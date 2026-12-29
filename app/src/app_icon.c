/* Re-colors the app icon PNG on the card so it follows the UI theme.
 *
 * The icon is a monochrome tile: one chromatic hue (plus a white glyph, a
 * black shadow and grey dots). We decode the PNG with lodepng, rotate the
 * hue of every chromatic pixel from the hue currently stored in the file to
 * the hue of the active theme and encode it back. No SVG rasterizer is
 * needed on the device; the release icon.png stays the green default and
 * each device re-tints its own copy. */
#include "app_icon.h"

#include "app.h"
#include "lvgl/src/extra/libs/png/lodepng.h"

#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#define ICON_PATH APP_TF_ROOT "/apps/fiio-disc-host/icon.png"
#define POD_PI 3.14159265358979323846

/* Hue in degrees of an RGB triple. */
static double hue_of(unsigned r, unsigned g, unsigned b)
{
    unsigned max = r > g ? (r > b ? r : b) : (g > b ? g : b);
    unsigned min = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (max == min)
        return 0;
    double h;
    if (max == r)
        h = fmod((double)(g - b) / (max - min), 6.0);
    else if (max == g)
        h = (double)(b - r) / (max - min) + 2.0;
    else
        h = (double)(r - g) / (max - min) + 4.0;
    h *= 60.0;
    return h < 0 ? h + 360.0 : h;
}

/* Dominant chromatic hue of the image, 0 when the icon has no color at all. */
static double measure_hue(const unsigned char *px, size_t pixels)
{
    double cos_sum = 0, sin_sum = 0;
    for (size_t i = 0; i < pixels; i++) {
        const unsigned char *p = px + i * 4;
        unsigned max = p[0] > p[1] ? (p[0] > p[2] ? p[0] : p[2])
                                   : (p[1] > p[2] ? p[1] : p[2]);
        unsigned min = p[0] < p[1] ? (p[0] < p[2] ? p[0] : p[2])
                                   : (p[1] < p[2] ? p[1] : p[2]);
        unsigned chroma = max - min;
        if (chroma < 30 || max < 50)
            continue; /* white glyph, black shadow, grey dots */
        double w = (double)chroma * max;
        double a = hue_of(p[0], p[1], p[2]) * POD_PI / 180.0;
        cos_sum += w * cos(a);
        sin_sum += w * sin(a);
    }
    if (cos_sum * cos_sum + sin_sum * sin_sum < 1e6)
        return -1;
    double h = atan2(sin_sum, cos_sum) * 180.0 / POD_PI;
    return h < 0 ? h + 360.0 : h;
}

static void rotate_pixel(unsigned char *p, double delta)
{
    unsigned r = p[0], g = p[1], b = p[2];
    unsigned max = r > g ? (r > b ? r : b) : (g > b ? g : b);
    unsigned min = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (max - min < 30 || max < 50)
        return;
    double h = hue_of(r, g, b) + delta;
    h = fmod(h, 360.0);
    if (h < 0)
        h += 360.0;
    /* HSV -> RGB, keeping S and V of the source pixel. */
    double s = (double)(max - min) / max;
    double v = max / 255.0;
    double c = v * s, x = c * (1 - fabs(fmod(h / 60.0, 2.0) - 1.0)), m = v - c;
    double rr, gg, bb;
    int seg = (int)(h / 60.0) % 6;
    switch (seg) {
    case 0: rr = c; gg = x; bb = 0; break;
    case 1: rr = x; gg = c; bb = 0; break;
    case 2: rr = 0; gg = c; bb = x; break;
    case 3: rr = 0; gg = x; bb = c; break;
    case 4: rr = x; gg = 0; bb = c; break;
    default: rr = c; gg = 0; bb = x; break;
    }
    p[0] = (unsigned char)((rr + m) * 255.0);
    p[1] = (unsigned char)((gg + m) * 255.0);
    p[2] = (unsigned char)((bb + m) * 255.0);
}

void app_icon_recolor_to(uint16_t hue)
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
    double from = measure_hue(img, (size_t)w * h);
    if (from < 0) {
        free(img);
        return;
    }
    double delta = hue - from;
    while (delta > 180)
        delta -= 360;
    while (delta < -180)
        delta += 360;
    if (fabs(delta) < 8) {
        free(img);
        return;
    }
    for (size_t i = 0; i < (size_t)w * h; i++)
        rotate_pixel(img + i * 4, delta);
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