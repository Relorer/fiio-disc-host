#ifndef PODCASTS_THEME_H
#define PODCASTS_THEME_H

/* White interface with yellow elements (matches the light-yellow app
 * icon): white backdrop, pale-yellow pills and cards, saturated yellow
 * buttons/highlights, near-black text. */
#define COL_BG        0xFFFFFF
#define COL_CARD      0xFFF6D8
#define COL_CARD_HI   0xFFFBE8
#define COL_STROKE    0xE4D48E
#define COL_ACCENT    0xF5C400
#define COL_ACCENT_HI 0xFFD84D
#define COL_LINK      0x8A6A00
#define COL_TEXT      0x2E2A20
#define COL_EDGE      0x9A968A
#define COL_MUTED     0x6E6A5E
#define COL_OK        0x2F7D32
#define COL_WARN      0xB26A00
#define COL_ERR       0xB3261E
/* Text on saturated-yellow buttons, needs to be dark. */
#define COL_INK       0x3A2E00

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