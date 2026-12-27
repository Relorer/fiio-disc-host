#ifndef FIO_DISC_HOST_UI_H
#define FIO_DISC_HOST_UI_H

#include <stdbool.h>
#include <stdint.h>

#include "lvgl/lvgl.h"

/*
 * LVGL round-screen UI of fiio-disc-host (360x360).
 *
 * The main screen shows the HTTP link as a QR code, the address row and the
 * live transfer speed whenever bytes are flowing. Tapping the Wi-Fi row
 * opens the radio_ui page. ui_poll() is called from the main loop every
 * iteration: it refreshes the IP, the server state and the speed estimate.
 */

void ui_add_back_arrow(lv_obj_t *screen);

void ui_create(void);
void ui_destroy(void);
void ui_poll(uint32_t dt_ms);
#ifdef DISC_USB
bool ui_poll_usb_wifi(uint32_t now);
#endif
void ui_on_wake(void);
bool ui_has_active_work(void);

void ui_configure_pointer(lv_disp_t *display, lv_indev_drv_t *driver);
void ui_handle_touch(lv_indev_drv_t *driver, lv_indev_data_t *data);

#endif