#ifndef FIO_DISC_HOST_RADIO_UI_H
#define FIO_DISC_HOST_RADIO_UI_H

#include <stdbool.h>
#include <stdint.h>

/* Wi-Fi helper process management.
 *
 * The firmware kills wpa_supplicant/udhcpc when a third-party app takes
 * over, so disc-demo.sh restarts the Wi-Fi stack from the saved networks in
 * /usr/data/wpa_supplicant.conf. The old settings page was removed on
 * purpose: radio_ui_restore_wifi() starts the helper silently at launch and
 * radio_ui_retry() (the Wi-Fi row on the home screen) tries again while the
 * helper is not linked. The helper keeps running after it connected so the
 * file servers stay reachable; it is stopped only by radio_ui_close() at app
 * exit. */

void radio_ui_restore_wifi(void);
void radio_ui_retry(void);
void radio_ui_poll(void);
int radio_ui_fd(void);
uint32_t radio_ui_next_timeout_ms(void);
void radio_ui_close(void);

/* 0 = helper stopped, 1 = Wi-Fi helper running */
int radio_ui_mode(void);
/* True while the helper reports a connected station. */
bool radio_ui_linked(void);
/* True while the helper is up but has not linked yet. */
bool radio_ui_connecting(void);

#endif
