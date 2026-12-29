#include "podcast_cover.h"

#include "app.h"
#include "jpeg_stb.h"
#include "podcast_dl.h"
#include "theme.h"
#include "thread_label.h"

#include "lvgl/src/extra/libs/png/lodepng.h"
#include "lvgl/src/extra/libs/sjpg/tjpgd.h"
#include "stb_image.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef _WIN32
#include <pthread.h>
#include <stdatomic.h>
#include <sys/stat.h>
#endif

#if LV_COLOR_DEPTH != 32 || !LV_MEM_CUSTOM
#error Podcast covers require the device SDK 32-bit pixels and system allocator
#endif

enum {
    COVER_CACHE_SIZE = 32,
    COVER_URL_SIZE = 1024,
    COVER_BASE_SIZE = 768,
    COVER_PATH_SIZE = COVER_BASE_SIZE + 32,
    COVER_PIXELS = PODCAST_COVER_SIZE * PODCAST_COVER_SIZE,
};

typedef struct {
    char url[COVER_URL_SIZE];
    char base[COVER_BASE_SIZE];
    lv_color_t pixels[COVER_PIXELS];
    lv_img_dsc_t descriptor;
    unsigned refs, used;
    int revision;
    bool valid, failed;
} cover_slot_t;

static cover_slot_t cache[COVER_CACHE_SIZE];
static unsigned sequence;
static char cover_root[512] = APP_SHARE_ROOT;
#ifndef _WIN32
static cover_slot_t *loading;
static pthread_t worker;
static atomic_int cover_complete;
static atomic_int cover_abort;
#endif

typedef struct {
    FILE *file;
    cover_slot_t *target;
    int x[PODCAST_COVER_SIZE], y[PODCAST_COVER_SIZE];
} sampler_t;

static uint64_t path_hash(const char *text)
{
    uint64_t hash = 1469598103934665603ULL;
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        hash ^= *p;
        hash *= 1099511628211ULL;
    }
    return hash;
}

static bool cover_aborted(void)
{
#ifndef _WIN32
    return atomic_load(&cover_abort) != 0;
#else
    return false;
#endif
}

#ifdef UPDATES_HAVE_CURL
static int fetch_cancel(void)
{
#ifndef _WIN32
    return atomic_load(&cover_abort) != 0;
#else
    return 0;
#endif
}
#endif

static void cover_finish(void)
{
#ifndef _WIN32
    atomic_store(&cover_complete, 1);
#endif
}

static bool write_atomic(const char *path, const void *data, size_t size)
{
    char tmp[COVER_PATH_SIZE + 8];
    if (snprintf(tmp, sizeof tmp, "%s.tmp", path) >= (int)sizeof tmp)
        return false;
    FILE *file = fopen(tmp, "wb");
    if (!file)
        return false;
    bool ok = fwrite(data, 1, size, file) == size;
    if (fclose(file) != 0)
        ok = false;
    if (!ok || rename(tmp, path) != 0) {
        remove(tmp);
        return false;
    }
    return true;
}

static void crop_sampler(sampler_t *s, int w, int h)
{
    int side = LV_MIN(w, h);
    for (int i = 0; i < PODCAST_COVER_SIZE; ++i) {
        int offset = (2 * i + 1) * side / (2 * PODCAST_COVER_SIZE);
        s->x[i] = (w - side) / 2 + offset;
        s->y[i] = (h - side) / 2 + offset;
    }
}

static size_t read_jpeg(JDEC *decoder, uint8_t *buffer, size_t count)
{
    FILE *file = ((sampler_t *)decoder->device)->file;
    if (buffer)
        return fread(buffer, 1, count, file);
    return fseek(file, (long)count, SEEK_CUR) == 0 ? count : 0;
}

static int sample_block(JDEC *decoder, void *data, JRECT *rect)
{
    sampler_t *s = decoder->device;
    for (int y = 0; y < PODCAST_COVER_SIZE && s->y[y] <= rect->bottom; ++y) {
        if (s->y[y] < rect->top)
            continue;
        for (int x = 0; x < PODCAST_COVER_SIZE && s->x[x] <= rect->right; ++x) {
            if (s->x[x] < rect->left)
                continue;
            int index = (s->y[y] - rect->top) * (rect->right - rect->left + 1) + s->x[x] -
                        rect->left;
            uint8_t *rgb = (uint8_t *)data + index * 3;
            s->target->pixels[y * PODCAST_COVER_SIZE + x] = lv_color_make(rgb[0], rgb[1], rgb[2]);
        }
    }
    return 1;
}

/* A progressive 4:4:4 JPEG needs about 12 bytes per pixel in stb_image
 * (coefficients, component planes and RGB). Keep full-frame thumbnail
 * decodes near 12 MiB and use block averages for larger progressive covers. */
enum { COVER_FULL_MAX_PIXELS = 1024 * 1024 };

static bool decode_jpeg_fallback(sampler_t *s)
{
    if (fseek(s->file, 0, SEEK_END))
        return false;
    long length = ftell(s->file);
    if (length <= 0 || length > 8388608)
        return false;
    rewind(s->file);
    unsigned char *data = malloc((size_t)length);
    if (!data)
        return false;
    bool read_ok = fread(data, (size_t)length, 1, s->file) == 1;
    int w = 0, h = 0, components = 0;
    bool valid = read_ok && stbi_info_from_memory(data, (int)length, &w, &h, &components) && w > 0 &&
                 h > 0 && w <= 9000000 / h;
    unsigned char *rgb = NULL;
    if (valid && w > COVER_FULL_MAX_PIXELS / h)
        rgb = jpeg_dc_preview(data, (int)length, &w, &h);
    else if (valid)
        rgb = stbi_load_from_memory(data, (int)length, &w, &h, &components, 3);
    free(data);
    if (!rgb)
        return false;
    int side = LV_MIN(w, h);
    int left = (w - side) / 2, top = (h - side) / 2;
    for (int y = 0; y < PODCAST_COVER_SIZE; ++y) {
        int y0 = top + y * side / PODCAST_COVER_SIZE;
        int y1 = top + (y + 1) * side / PODCAST_COVER_SIZE;
        for (int x = 0; x < PODCAST_COVER_SIZE; ++x) {
            int x0 = left + x * side / PODCAST_COVER_SIZE;
            int x1 = left + (x + 1) * side / PODCAST_COVER_SIZE;
            unsigned sum[3] = {0}, count = 0;
            for (int iy = y0; iy < LV_MAX(y0 + 1, y1); ++iy) {
                for (int ix = x0; ix < LV_MAX(x0 + 1, x1); ++ix) {
                    const unsigned char *pixel = rgb + 3 * (iy * w + ix);
                    for (int c = 0; c < 3; ++c)
                        sum[c] += pixel[c];
                    ++count;
                }
            }
            s->target->pixels[y * PODCAST_COVER_SIZE + x] =
                lv_color_make((uint8_t)(sum[0] / count), (uint8_t)(sum[1] / count),
                              (uint8_t)(sum[2] / count));
        }
    }
    stbi_image_free(rgb);
    return true;
}

static bool decode_jpeg(sampler_t *s)
{
    uint32_t work[1024];
    JDEC jd;
    if (jd_prepare(&jd, read_jpeg, work, sizeof(work), s) == JDR_OK && jd.width && jd.height &&
        jd.width <= 9000000 / jd.height) {
        int shift = 0;
        while (shift < 3 &&
               (LV_MIN(jd.width, jd.height) >> (shift + 1)) >= PODCAST_COVER_SIZE)
            ++shift;
        crop_sampler(s, jd.width >> shift, jd.height >> shift);
        if (jd_decomp(&jd, sample_block, shift) == JDR_OK)
            return true;
    }
    return decode_jpeg_fallback(s);
}

static bool decode_png(sampler_t *s)
{
    if (fseek(s->file, 0, SEEK_END))
        return false;
    long length = ftell(s->file);
    if (length <= 0 || length > 8388608)
        return false;
    rewind(s->file);
    unsigned char *data = malloc((size_t)length), *rgba = NULL;
    if (!data)
        return false;
    unsigned w = 0, h = 0;
    LodePNGState state;
    lodepng_state_init(&state);
    bool ok = fread(data, (size_t)length, 1, s->file) == 1 &&
              !lodepng_inspect(&w, &h, &state, data, (size_t)length) && w && h &&
              w <= 9000000 / h && !lodepng_decode32(&rgba, &w, &h, data, (size_t)length);
    lodepng_state_cleanup(&state);
    free(data);
    if (ok) {
        crop_sampler(s, (int)w, (int)h);
        for (int y = 0; y < PODCAST_COVER_SIZE; ++y) {
            for (int x = 0; x < PODCAST_COVER_SIZE; ++x) {
                unsigned char *p = rgba + 4 * ((size_t)s->y[y] * w + (size_t)s->x[x]);
                lv_color_t color = lv_color_make(p[0], p[1], p[2]);
                color.ch.alpha = p[3];
                s->target->pixels[y * PODCAST_COVER_SIZE + x] = color;
            }
        }
    }
    free(rgba);
    return ok;
}

#ifdef PREVIEW
typedef struct {
    uint8_t bg[3], primary[3], accent[3];
} demo_palette_t;

static const demo_palette_t demo_palettes[] = {
    {{0x16, 0x24, 0x3D}, {0x3D, 0x7C, 0xA8}, {0xF2, 0xC9, 0x4C}},
    {{0x18, 0x3B, 0x30}, {0x4F, 0xA3, 0x6D}, {0xF2, 0xD0, 0x72}},
    {{0x2A, 0x1F, 0x4D}, {0xD4, 0x4F, 0x8A}, {0x55, 0xD6, 0xE8}},
    {{0x5A, 0x2A, 0x1F}, {0xE6, 0x94, 0x3C}, {0xF7, 0xE3, 0xC4}},
    {{0x10, 0x3A, 0x45}, {0x0F, 0x8B, 0x8D}, {0xEC, 0x9A, 0x29}},
    {{0x3D, 0x1F, 0x5C}, {0x9B, 0x5D, 0xE5}, {0xF4, 0xB9, 0x42}},
    {{0x2B, 0x2B, 0x3A}, {0xE0, 0x5A, 0x5A}, {0xF5, 0xE6, 0xE6}},
    {{0x0E, 0x2F, 0x2E}, {0x2E, 0x9E, 0x8F}, {0xE8, 0xD8, 0x73}},
};

static uint32_t demo_hash(const char *text)
{
    uint32_t hash = 2166136261u;
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        hash ^= *p;
        hash *= 16777619u;
    }
    return hash;
}

static uint8_t blend_channel(uint8_t from, uint8_t to, int amount, int total)
{
    return (uint8_t)(from + ((int)to - (int)from) * amount / total);
}

static void demo_cover(cover_slot_t *slot, const char *url)
{
    uint32_t hash = demo_hash(url);
    unsigned palette_index =
        (hash >> 9) % (unsigned)(sizeof demo_palettes / sizeof demo_palettes[0]);
    if (strstr(url, "night"))
        palette_index = 0;
    else if (strstr(url, "forest"))
        palette_index = 1;
    else if (strstr(url, "city"))
        palette_index = 2;
    else if (strstr(url, "time"))
        palette_index = 3;
    const demo_palette_t *palette = demo_palettes + palette_index;
    int pattern = (int)((hash >> 16) % 4);
    int cx = 10 + (int)((hash >> 4) % 18);
    int cy = 10 + (int)((hash >> 8) % 18);
    for (int y = 0; y < PODCAST_COVER_SIZE; ++y) {
        for (int x = 0; x < PODCAST_COVER_SIZE; ++x) {
            uint8_t r = blend_channel(palette->bg[0], palette->primary[0], y,
                                      PODCAST_COVER_SIZE - 1);
            uint8_t g = blend_channel(palette->bg[1], palette->primary[1], y,
                                      PODCAST_COVER_SIZE - 1);
            uint8_t b = blend_channel(palette->bg[2], palette->primary[2], y,
                                      PODCAST_COVER_SIZE - 1);
            if (pattern == 0) {
                int dx = x - 19, dy = y - 19, dist = dx * dx + dy * dy;
                if (dist <= 64) {
                    r = palette->accent[0];
                    g = palette->accent[1];
                    b = palette->accent[2];
                } else if (dist <= 100) {
                    r = blend_channel(r, palette->accent[0], 90, 255);
                    g = blend_channel(g, palette->accent[1], 90, 255);
                    b = blend_channel(b, palette->accent[2], 90, 255);
                }
            } else if (pattern == 1) {
                int band = (y + x / 6) / 7;
                if (band & 1) {
                    r = blend_channel(r, palette->accent[0], 150, 255);
                    g = blend_channel(g, palette->accent[1], 150, 255);
                    b = blend_channel(b, palette->accent[2], 150, 255);
                }
            } else if (pattern == 2) {
                int dx = x - cx, dy = y - cy;
                if ((x + y) % 14 < 5) {
                    r = palette->accent[0];
                    g = palette->accent[1];
                    b = palette->accent[2];
                } else if (dx * dx + dy * dy <= 42) {
                    r = palette->bg[0];
                    g = palette->bg[1];
                    b = palette->bg[2];
                }
            } else {
                int dx = x - 19, dy = y - 19, dist = dx * dx + dy * dy;
                if (dist < 45) {
                    r = palette->accent[0];
                    g = palette->accent[1];
                    b = palette->accent[2];
                } else if (dist < 115) {
                    r = palette->primary[0];
                    g = palette->primary[1];
                    b = palette->primary[2];
                } else if (dist < 196) {
                    r = blend_channel(palette->bg[0], palette->primary[0], 55, 100);
                    g = blend_channel(palette->bg[1], palette->primary[1], 55, 100);
                    b = blend_channel(palette->bg[2], palette->primary[2], 55, 100);
                }
            }
            slot->pixels[y * PODCAST_COVER_SIZE + x] = lv_color_make(r, g, b);
        }
    }
    slot->valid = true;
}
#endif

/* Only plain memory, codec functions and stdio here. LVGL objects stay on the UI thread. */
static bool decode_cover_file(cover_slot_t *slot, const char *path, bool png)
{
    sampler_t sampler = {.target = slot, .file = fopen(path, "rb")};
    if (!sampler.file)
        return false;
    bool ok = png ? decode_png(&sampler) : decode_jpeg(&sampler);
    fclose(sampler.file);
    return ok;
}

static void *load(void *arg)
{
    thread_label("podcast-art");
    cover_slot_t *slot = arg;
#ifdef PREVIEW
    if (!strncmp(slot->url, "demo://", 7)) {
        demo_cover(slot, slot->url);
        slot->failed = false;
        cover_finish();
        return NULL;
    }
#endif
    char path[COVER_PATH_SIZE], tmp[COVER_PATH_SIZE];
    if (!cover_aborted()) {
        if (snprintf(path, sizeof path, "%s.38bgra", slot->base) < (int)sizeof path) {
            FILE *file = fopen(path, "rb");
            if (file) {
                slot->valid = fread(slot->pixels, sizeof(slot->pixels), 1, file) == 1 &&
                              fgetc(file) == EOF;
                fclose(file);
            }
        }
        if (slot->valid) {
            cover_finish();
            return NULL;
        }
        /* Older versions kept the full artwork. Reuse it even offline. */
        for (int png = 0; png < 2 && !slot->valid && !cover_aborted(); ++png) {
            if (snprintf(tmp, sizeof tmp, "%s.%s", slot->base, png ? "png" : "jpg") <
                (int)sizeof tmp)
                slot->valid = decode_cover_file(slot, tmp, png);
        }
#ifdef UPDATES_HAVE_CURL
        if (!slot->valid && !cover_aborted()) {
            char *body = NULL;
            size_t length = 0;
            if (podcast_fetch(cover_root, slot->url, &body, &length, fetch_cancel) == 200 &&
                body && !cover_aborted()) {
                bool png = length >= 8 && !memcmp(body, "\x89PNG\r\n\x1a\n", 8);
                bool jpg = length >= 3 && !memcmp(body, "\xff\xd8\xff", 3);
                if ((png || jpg) && snprintf(tmp, sizeof tmp, "%s.download", slot->base) <
                                       (int)sizeof tmp && write_atomic(tmp, body, length)) {
                    free(body);
                    body = NULL;
                    slot->valid = decode_cover_file(slot, tmp, png);
                    remove(tmp);
                }
            }
            free(body);
        }
#endif
        if (slot->valid && !cover_aborted())
            write_atomic(path, slot->pixels, sizeof slot->pixels);
    }
    if (cover_aborted())
        slot->valid = false;
    cover_finish();
    return NULL;
}

static void release(lv_event_t *event)
{
    cover_slot_t *slot = lv_event_get_user_data(event);
    if (slot && slot->refs)
        --slot->refs;
}

static bool attach_image(lv_obj_t *cover, cover_slot_t *slot)
{
    lv_obj_t *existing = lv_obj_get_child(cover, 1);
    if (existing && lv_obj_check_type(existing, &lv_img_class) &&
        lv_img_get_src(existing) == &slot->descriptor)
        return true;
    lv_obj_t *fallback = lv_obj_get_child(cover, 0);
    if (!fallback)
        return false;
    while (lv_obj_get_child_cnt(cover) > 1)
        lv_obj_del(lv_obj_get_child(cover, (int32_t)lv_obj_get_child_cnt(cover) - 1));
    lv_obj_add_flag(fallback, LV_OBJ_FLAG_HIDDEN);
    ++slot->refs;
    lv_obj_t *image = lv_img_create(cover);
    lv_img_set_src(image, &slot->descriptor);
    lv_obj_center(image);
    lv_obj_add_event_cb(image, release, LV_EVENT_DELETE, slot);
    return true;
}

static bool slot_loading(const cover_slot_t *slot)
{
#ifndef _WIN32
    return slot == loading;
#else
    (void)slot;
    return false;
#endif
}

static bool cover_busy(void)
{
#ifndef _WIN32
    return loading != NULL;
#else
    return false;
#endif
}

void podcast_cover_init(const char *root)
{
    if (root && *root && !cover_busy())
        snprintf(cover_root, sizeof cover_root, "%s", root);
    for (size_t i = 0; i < COVER_CACHE_SIZE; ++i) {
        cover_slot_t *slot = cache + i;
        if (!slot->valid && !slot->refs && !slot_loading(slot)) {
            slot->url[0] = 0;
            slot->base[0] = 0;
            slot->failed = false;
            slot->revision = 0;
        }
    }
#ifndef _WIN32
    if (*cover_root) {
        char dir[COVER_PATH_SIZE];
        if (snprintf(dir, sizeof dir, "%s/.fiio-disc-host", cover_root) < (int)sizeof dir)
            (void)mkdir(dir, 0755);
    }
#endif
}

void podcast_cover_poll(void)
{
#ifndef _WIN32
    if (loading && atomic_load(&cover_complete)) {
        pthread_join(worker, NULL);
        if (loading->valid) {
            loading->failed = false;
        } else if (cover_aborted()) {
            loading->valid = false;
            loading->failed = false;
            loading->url[0] = 0;
            loading->base[0] = 0;
        } else {
            loading->failed = true;
        }
        loading = NULL;
        atomic_store(&cover_abort, 0);
    }
#endif
}

void podcast_cover_cancel(void)
{
#ifndef _WIN32
    if (loading)
        atomic_store(&cover_abort, 1);
#endif
}

void podcast_cover_shutdown(void)
{
#ifndef _WIN32
    if (!loading)
        return;
    if (!atomic_load(&cover_complete))
        atomic_store(&cover_abort, 1);
    pthread_join(worker, NULL);
    if (cover_aborted()) {
        loading->valid = false;
        loading->failed = false;
        loading->url[0] = 0;
        loading->base[0] = 0;
    } else if (!loading->valid) {
        loading->failed = true;
    }
    loading = NULL;
    atomic_store(&cover_abort, 0);
#endif
}

lv_obj_t *podcast_cover_create(lv_obj_t *parent)
{
    lv_obj_t *cover = lv_obj_create(parent);
    lv_obj_remove_style_all(cover);
    lv_obj_clear_flag(cover, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(cover, PODCAST_COVER_SIZE, PODCAST_COVER_SIZE);
    lv_obj_set_style_radius(cover, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(cover, lv_color_hex(COL_CARD_HI), 0);
    lv_obj_set_style_bg_opa(cover, LV_OPA_COVER, 0);
    lv_obj_set_style_clip_corner(cover, true, 0);
    lv_obj_set_style_pad_all(cover, 0, 0);
    lv_obj_set_style_border_width(cover, 0, 0);
    lv_obj_t *fallback = lv_label_create(cover);
    lv_obj_set_style_text_font(fallback, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(fallback, lv_color_hex(COL_ACCENT), 0);
    lv_label_set_text(fallback, LV_SYMBOL_AUDIO);
    lv_obj_center(fallback);
    return cover;
}

bool podcast_cover_show(lv_obj_t *cover, const char *url, int revision)
{
    if (!cover)
        return true;
#ifndef _WIN32
    if (loading && atomic_load(&cover_complete))
        podcast_cover_poll();
#endif
    if (!url || !*url)
        return true;
    cover_slot_t *slot = NULL;
    for (size_t i = 0; i < COVER_CACHE_SIZE; ++i) {
        cover_slot_t *t = cache + i;
        if (slot_loading(t))
            continue;
        if (t->base[0] && !strcmp(url, t->url)) {
            t->used = ++sequence;
            if (t->valid)
                return attach_image(cover, t);
            if (t->failed && t->revision == revision)
                return true;
            slot = t;
            break;
        }
        if (!t->refs && (!slot || t->used < slot->used))
            slot = t;
    }
    if (cover_busy() || !slot)
        return false;
    if (slot->valid)
        lv_img_cache_invalidate_src(&slot->descriptor);
    slot->valid = false;
    slot->failed = false;
    slot->revision = revision;
    slot->used = ++sequence;
    snprintf(slot->url, sizeof slot->url, "%s", url);
    uint64_t hash = path_hash(url);
    int written = snprintf(slot->base, sizeof slot->base, "%s/.fiio-disc-host/art-%016llx",
                           cover_root, (unsigned long long)hash);
    if (written <= 0 || written >= (int)sizeof slot->base) {
        slot->url[0] = 0;
        slot->base[0] = 0;
        slot->failed = true;
        return true;
    }
    slot->descriptor = (lv_img_dsc_t){
        .header = {.cf = LV_IMG_CF_TRUE_COLOR_ALPHA,
                   .w = PODCAST_COVER_SIZE,
                   .h = PODCAST_COVER_SIZE},
        .data_size = sizeof(slot->pixels),
        .data = (const uint8_t *)slot->pixels,
    };
#ifdef _WIN32
    load(slot);
    if (!slot->valid)
        slot->failed = true;
    return slot->valid ? attach_image(cover, slot) : true;
#else
    atomic_store(&cover_complete, 0);
    atomic_store(&cover_abort, 0);
    if (pthread_create(&worker, NULL, load, slot) != 0) {
        slot->url[0] = 0;
        slot->base[0] = 0;
        slot->failed = true;
        return true;
    }
    loading = slot;
    return false;
#endif
}
