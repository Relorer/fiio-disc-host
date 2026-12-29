#ifndef FIO_DISC_HOST_APP_ICON_H
#define FIO_DISC_HOST_APP_ICON_H

#include <stdint.h>

/* Re-generates the app icon PNG (/apps/fiio-disc-host/icon.png) in the
 * given hue so the picture in the card's app browser follows the theme. */
void app_icon_recolor_to(uint16_t hue);

#endif