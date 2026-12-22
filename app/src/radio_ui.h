#ifndef FIO_DISC_TRANSMITTER_RADIO_UI_H
#define FIO_DISC_TRANSMITTER_RADIO_UI_H

#include <stdbool.h>

#include "lvgl/lvgl.h"

/* Wi-Fi settings page, driven by the disc-demo.sh helper process.
 *
 * The firmware kills wpa_supplicant/udhcpc when a third-party app takes
 * over, so the helper brings the Wi-Fi stack back up itself, reusing the
 * saved networks from /usr/data/wpa_supplicant.conf. radio_ui_restore_wifi()
 * starts the helper silently at app launch; the page itself lets the user
 * scan, connect and disconnect. The helper keeps running after the page is
 * closed so the file servers stay reachable; it is stopped only by the
 * toggle on the page or by radio_ui_close() at app exit. */

void radio_ui_open(lv_obj_t *parent, const lv_font_t *font);
void radio_ui_restore_wifi(lv_obj_t *parent, const lv_font_t *font);
void radio_ui_refresh_language(void);
bool radio_ui_connecting(void);
bool radio_ui_back(void);
void radio_ui_poll(void);
void radio_ui_close(void);

/* 0 = helper stopped, 1 = Wi-Fi helper running */
int radio_ui_mode(void);
/* True while the helper reports a connected station. */
bool radio_ui_linked(void);

#endif