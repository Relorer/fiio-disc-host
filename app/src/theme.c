/* Runtime color palettes (see theme.h). The active palette lives in
 * g_palette; theme_set() persists the choice and updates the app icon. */
#include "theme.h"

#include "app.h"
#include "app_icon.h"

#include <stdio.h>
#include <sys/stat.h>
#include <sys/types.h>

#define THEME_FILE APP_DATA_ROOT "/theme"

/* Fixed theme accents, brightened for a vivid look on the round screen.
 * Every other palette role is derived from the accent so the whole UI stays
 * consistent; semantic colors (warn/err) and ink stay fixed. */
static const uint32_t theme_accents[THEME_TOTAL] = {
#define THEME_COLOR(name, accent) [THEME_##name] = accent,
#define THEME_HUE(hue, accent) [THEME_COUNT + (hue) / THEME_HUE_STEP] = accent,
#include "theme_colors.inc"
#undef THEME_HUE
#undef THEME_COLOR
};

/* Original player colors from v0.8.41, including the transfer graph tint. */
static const app_palette green_original = {
    .bg = 0xF2F6F4,
    .card = 0xFFFFFF,
    .card_hi = 0xD9EEE6,
    .stroke = 0xD4E1DC,
    .tint = 0x93C9B8,
    .accent_hi = 0x005143,
    .text = 0x142522,
    .edge = 0x526962,
    .muted = 0x526962,
    .warn = 0x995512,
    .err = 0xAC402F,
    .ink = 0xFFFFFF,
};

app_palette g_palette;
static int theme_id;
static int custom_id = THEME_COUNT + 165 / THEME_HUE_STEP;

/* Blend a color toward white; w=0 keeps it, w=1 is pure white. */
static uint32_t mix_white(uint32_t color, double w)
{
    unsigned r = (unsigned)(color >> 16) & 0xFF, g = (unsigned)(color >> 8) & 0xFF,
             b = (unsigned)color & 0xFF;
    r += (unsigned)((255.0 - r) * w);
    g += (unsigned)((255.0 - g) * w);
    b += (unsigned)((255.0 - b) * w);
    return (r << 16) | (g << 8) | b;
}

static uint32_t shade(uint32_t color, double f)
{
    unsigned r = (unsigned)(((color >> 16) & 0xFF) * f);
    unsigned g = (unsigned)(((color >> 8) & 0xFF) * f);
    unsigned b = (unsigned)((color & 0xFF) * f);
    return (r << 16) | (g << 8) | b;
}

static app_palette palette_for(int id)
{
    uint32_t a = theme_accents[id];
    if (id == THEME_GREEN) {
        app_palette original = green_original;
        original.accent = original.link = original.ok = a;
        return original;
    }
    return (app_palette){
        .accent = a, .accent_hi = shade(a, 0.72), .link = a, .ok = a,
        .tint = mix_white(a, 0.55), .bg = mix_white(a, 0.94), .card = 0xFFFFFF,
        .card_hi = mix_white(a, 0.88), .stroke = mix_white(a, 0.82),
        .text = shade(a, 0.28), .edge = shade(a, 0.55), .muted = shade(a, 0.55),
        .warn = 0x995512, .err = 0xAC402F, .ink = 0xFFFFFF,
    };
}

static void save_theme(void)
{
#ifdef _WIN32
    /* The Windows preview does not persist settings (mirrors link_settings.c). */
    (void)0;
#else
    mkdir(APP_DATA_ROOT, 0755);
    FILE *file = fopen(THEME_FILE ".new", "w");
    if (file) {
        bool written = fprintf(file, "%d %d\n", theme_id, custom_id) > 0;
        if (fclose(file) != 0 || !written || rename(THEME_FILE ".new", THEME_FILE) != 0)
            remove(THEME_FILE ".new");
    }
#endif
}

void theme_init(void)
{
    int id = 0;
    FILE *file = fopen(THEME_FILE, "r");
    if (file) {
        int value, custom;
        int fields = fscanf(file, "%d %d", &value, &custom);
        if (fields >= 1 && value >= 0 && value < THEME_TOTAL)
            id = value;
        if (fields == 2 && custom >= THEME_COUNT && custom < THEME_TOTAL)
            custom_id = custom;
        fclose(file);
    }
    theme_id = id;
    if (id >= THEME_COUNT)
        custom_id = id;
    g_palette = palette_for(id);
    /* Restore the selected theme and apply artwork from the running release. */
    app_icon_apply(theme_id);
}

int theme_current(void)
{
    return theme_id;
}

int theme_custom_last(void)
{
    return custom_id;
}

void theme_set(int id)
{
    if (id < 0 || id >= THEME_TOTAL || id == theme_id)
        return;
    theme_id = id;
    if (id >= THEME_COUNT)
        custom_id = id;
    g_palette = palette_for(id);
    save_theme();
    app_icon_apply(theme_id);
}

uint32_t theme_swatch(int id)
{
    if (id < 0 || id >= THEME_TOTAL)
        return 0;
    return theme_accents[id];
}
