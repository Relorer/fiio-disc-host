/* Runtime color palettes (see theme.h). The active palette lives in
 * g_palette; the settings drawer calls theme_set(), which persists the
 * choice and re-generates the app icon PNG in the chosen shade. */
#include "theme.h"

#include "app.h"
#include "app_icon.h"

#include <stdio.h>
#include <sys/stat.h>
#include <sys/types.h>

#define THEME_FILE APP_DATA_ROOT "/theme"

static const app_palette palettes[THEME_COUNT] = {
    /* Green: the fixed original emerald look. */
    {0xF2F6F4, 0xFFFFFF, 0xD9EEE6, 0xD4E1DC, 0x93C9B8,
     0x006B58, 0x005143, 0x006B58,
     0x142522, 0x526962, 0x526962,
     0x006B58, 0x995512, 0xAC402F, 0xFFFFFF, 170},
    /* Blue: taken from the blue app icon (#0890FA family). */
    {0xF2F6FA, 0xFFFFFF, 0xD8E9F7, 0xD3E0EA, 0x9FC8EA,
     0x0773C4, 0x055A9E, 0x0773C4,
     0x12222E, 0x51677A, 0x51677A,
     0x0773C4, 0x995512, 0xAC402F, 0xFFFFFF, 205},
    /* Yellow: taken from the yellow app icon (#FFD233 family). */
    {0xF8F6F0, 0xFFFFFF, 0xF5ECD2, 0xE8E0CC, 0xE5D5A0,
     0x8F6B00, 0x6E5200, 0x8F6B00,
     0x262013, 0x6B6350, 0x6B6350,
     0x8F6B00, 0x995512, 0xAC402F, 0xFFFFFF, 45},
    /* Purple. */
    {0xF5F4FA, 0xFFFFFF, 0xE4DDF5, 0xDDD6EC, 0xC9BCE8,
     0x6B4FC0, 0x54399C, 0x6B4FC0,
     0x1E1A2E, 0x5F5A78, 0x5F5A78,
     0x6B4FC0, 0x995512, 0xAC402F, 0xFFFFFF, 258},
    /* Coral. */
    {0xFAF4F2, 0xFFFFFF, 0xF6DED9, 0xEBD8D3, 0xE7BDB4,
     0xC2493A, 0x9C362A, 0xC2493A,
     0x2E1A17, 0x7A5A54, 0x7A5A54,
     0xC2493A, 0x995512, 0xAC402F, 0xFFFFFF, 10},
};

app_palette g_palette;
static int theme_id;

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
    theme_id = id;
    g_palette = palettes[id];
    /* An OTA update may have replaced the icon with the green default; keep
     * the picture in the card's browser in the chosen shade. */
    app_icon_recolor_to(g_palette.icon_hue);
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
    app_icon_recolor_to(g_palette.icon_hue);
}

uint32_t theme_swatch(int id)
{
    if (id < 0 || id >= THEME_COUNT)
        return 0;
    return palettes[id].accent;
}