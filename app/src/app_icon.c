#include "app_icon.h"

#ifndef PREVIEW
#include "app.h"
#include "theme.h"

#include <stdio.h>
#include <string.h>

#define ICON_SVG APP_TF_ROOT "/apps/fiio-disc-host/icon.svg"
#define ICON_PNG APP_TF_ROOT "/apps/fiio-disc-host/icon.png"

static bool matches(const char *path, const unsigned char *data, size_t size)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return false;

    unsigned char buffer[1024];
    while (size) {
        size_t chunk = size < sizeof buffer ? size : sizeof buffer;
        if (fread(buffer, 1, chunk, file) != chunk || memcmp(buffer, data, chunk))
            break;
        data += chunk;
        size -= chunk;
    }
    bool same = size == 0 && fgetc(file) == EOF && !ferror(file);
    fclose(file);
    return same;
}

static bool stage(const char *path, const unsigned char *data, size_t size)
{
    FILE *file = fopen(path, "wb");
    if (!file)
        return false;
    bool written = fwrite(data, 1, size, file) == size;
    return fclose(file) == 0 && written;
}
#endif

void app_icon_apply(int theme_id)
{
#ifdef PREVIEW
    (void)theme_id;
#else
    if (theme_id < 0 || theme_id >= THEME_TOTAL)
        return;
    const struct app_icon_asset *icon = &app_icon_assets[theme_id];
    if (matches(ICON_SVG, icon->svg, icon->svg_size) &&
        matches(ICON_PNG, icon->png, icon->png_size))
        return;

    /* Stage both files before replacing either. The launcher always sees
     * a complete PNG, and the next launch retries any interrupted change. */
    if (stage(ICON_SVG ".new", icon->svg, icon->svg_size) &&
        stage(ICON_PNG ".new", icon->png, icon->png_size) &&
        rename(ICON_SVG ".new", ICON_SVG) == 0)
        rename(ICON_PNG ".new", ICON_PNG);

    remove(ICON_SVG ".new");
    remove(ICON_PNG ".new");
#endif
}
