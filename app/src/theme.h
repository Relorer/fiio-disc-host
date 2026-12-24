#ifndef PODCASTS_THEME_H
#define PODCASTS_THEME_H

/* White interface with red elements (matches the red app icon): white
 * backdrop, pale-red pills and cards, saturated red buttons/highlights,
 * near-black text. */
#define COL_BG        0xFFFFFF
#define COL_CARD      0xFDE8E5
#define COL_CARD_HI   0xFFF2F0
#define COL_STROKE    0xE7B7B0
#define COL_ACCENT    0xE03A2E
#define COL_ACCENT_HI 0xF2685C
#define COL_LINK      0x9E2A20
#define COL_TEXT      0x2E2A20
#define COL_EDGE      0x9A968A
#define COL_MUTED     0x6E6A5E
#define COL_OK        0x2F7D32
#define COL_WARN      0xB26A00
#define COL_ERR       0xB3261E
/* Text on saturated-red buttons — white, like the play triangle on the
 * app icon. */
#define COL_INK       0xFFFFFF

/* Exit confirmation: the exact dark palette of the podcasts app's
 * stock-style exit dialog (only the app name differs). */
#define COL_EXIT_BG_TOP 0x212B3E
#define COL_EXIT_BG_B 0x141B29
#define COL_EXIT_PINK   0xE93A62
#define COL_EXIT_PINK_HI 0xF55C80
#define COL_EXIT_SLAB   0x3B465A
#define COL_EXIT_SLAB_HI 0x4C5972
#define COL_EXIT_HINT   0xC9D2DE
/* The question text sits on the dark gradient; the podcasts app uses its
 * light COL_TEXT there. */
#define COL_EXIT_TEXT   0xF1F7FF

#endif