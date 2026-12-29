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
static const uint32_t theme_accents[THEME_COUNT] = {
#define THEME_COLOR(name, accent) [THEME_##name] = accent,
#include "theme_colors.inc"
#undef THEME_COLOR
};

/* The green theme keeps its hand-tuned original palette; the others derive
 * their roles from the bright accent above. */
static const app_palette green_original = {
    0xF2F6F4, 0xFFFFFF, 0xD9EEE6, 0xD4E1DC, 0x93C9B8,
    0x006B58, 0x005143, 0x006B58,
    0x142522, 0x526962, 0x526962,
    0x006B58, 0x995512, 0xAC402F, 0xFFFFFF,
};

app_palette g_palette;
static app_palette palettes[THEME_COUNT];
static int theme_id;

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

static void build_palettes(void)
{
    for (int i = 0; i < THEME_COUNT; i++) {
        uint32_t a = theme_accents[i];
        app_palette p;
        p.accent = a;
        p.accent_hi = shade(a, 0.72);
        p.link = a;
        p.ok = a;
        p.tint = mix_white(a, 0.55);
        p.bg = mix_white(a, 0.94);
        p.card = 0xFFFFFF;
        p.card_hi = mix_white(a, 0.88);
        p.stroke = mix_white(a, 0.82);
        p.text = shade(a, 0.28);
        p.edge = p.muted = shade(a, 0.55);
        p.warn = 0x995512;
        p.err = 0xAC402F;
        p.ink = 0xFFFFFF;
        palettes[i] = p;
    }
    palettes[THEME_GREEN] = green_original;
}

static void save_theme(void)
{
#ifdef _WIN32
    /* The Windows preview does not persist settings (mirrors link_settings.c). */
    (void)0;
#else
    mkdir(APP_DATA_ROOT, 0755);
    FILE *file = fopen(THEME_FILE, "w");
    if (file) {
        fprintf(file, "%d\n", theme_id);
        fclose(file);
    }
#endif
}

void theme_init(void)
{
    int id = 0;
    FILE *file = fopen(THEME_FILE, "r");
    if (file) {
        int value;
        if (fscanf(file, "%d", &value) == 1 && value >= 0 && value < THEME_COUNT)
            id = value;
        fclose(file);
    }
    build_palettes();
    theme_id = id;
    g_palette = palettes[id];
    /* Restore the selected theme and apply artwork from the running release. */
    app_icon_apply(theme_id);
}

int theme_current(void)
{
    return theme_id;
}

void theme_set(int id)
{
    if (id < 0 || id >= THEME_COUNT || id == theme_id)
        return;
    theme_id = id;
    g_palette = palettes[id];
    save_theme();
    app_icon_apply(theme_id);
}

uint32_t theme_swatch(int id)
{
    if (id < 0 || id >= THEME_COUNT)
        return 0;
    return palettes[id].accent;
}
