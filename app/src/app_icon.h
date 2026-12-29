#ifndef FIO_DISC_HOST_APP_ICON_H
#define FIO_DISC_HOST_APP_ICON_H

#include <stdint.h>

/* Re-generates the app icon PNG (/apps/fiio-disc-host/icon.png) in the
 * given accent color so the picture in the card's app browser follows the
 * theme. Idempotent: safe to call on an already-themed copy. */
void app_icon_recolor_to(uint32_t accent);

#endif