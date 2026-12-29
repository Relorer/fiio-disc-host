#ifndef PODCASTS_THEME_H
#define PODCASTS_THEME_H

#include <stdint.h>

/* Runtime color palette. Every COL_* macro resolves to the active palette
 * (theme.c), so theme_set() plus the ui.c recolor walk re-tints the whole
 * interface and selects the matching SVG and PNG for the app icon.
 * Each role is derived from the theme's accent. */
typedef struct {
    uint32_t bg, card, card_hi, stroke;
    uint32_t tint; /* lighter accent for transfer history bars */
    uint32_t accent, accent_hi, link;
    uint32_t text, edge, muted;
    uint32_t ok, warn, err, ink;
} app_palette;

extern app_palette g_palette;

enum {
#define THEME_COLOR(name, accent) THEME_##name,
#define THEME_HUE(hue, accent)
#include "theme_colors.inc"
#undef THEME_HUE
#undef THEME_COLOR
    THEME_COUNT,
    THEME_HUE_STEP = 15,
    THEME_TOTAL = THEME_COUNT + 360 / THEME_HUE_STEP
};

void theme_init(void);
int theme_current(void);
int theme_custom_last(void);
void theme_set(int id);
uint32_t theme_swatch(int id);

#define COL_BG        g_palette.bg
#define COL_CARD      g_palette.card
#define COL_CARD_HI   g_palette.card_hi
#define COL_STROKE    g_palette.stroke
#define COL_TINT      g_palette.tint
#define COL_ACCENT    g_palette.accent
#define COL_ACCENT_HI g_palette.accent_hi
#define COL_LINK      g_palette.link
#define COL_TEXT      g_palette.text
#define COL_EDGE      g_palette.edge
#define COL_MUTED     g_palette.muted
#define COL_OK        g_palette.ok
#define COL_WARN      g_palette.warn
#define COL_ERR       g_palette.err
#define COL_INK       g_palette.ink

#endif
