#ifndef FIO_DISC_HOST_APP_ICON_H
#define FIO_DISC_HOST_APP_ICON_H

#include <stddef.h>

struct app_icon_asset {
    const unsigned char *svg;
    size_t svg_size;
    const unsigned char *png;
    size_t png_size;
};

/* Generated from icon.svg at build time, indexed by theme ID. */
extern const struct app_icon_asset app_icon_assets[];

/* Installs the current release's matching SVG and PNG next to app.json. */
void app_icon_apply(int theme_id);

#endif
