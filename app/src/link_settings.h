#ifndef FIO_DISC_TRANSMITTER_LINK_SETTINGS_H
#define FIO_DISC_TRANSMITTER_LINK_SETTINGS_H

#include <stdbool.h>

/* User switches for the three announcement transports (HTTP server, FTP
 * server, mDNS LAN discovery). All three default to on; toggles live in the
 * settings drawer and persist to APP_DATA_ROOT "/link_settings" so the next
 * launch honours them. */

enum { LINK_HTTP = 0, LINK_FTP, LINK_MDNS, LINK_COUNT };

void link_settings_init(void);
bool link_settings_enabled(int which);
void link_settings_set(int which, bool enabled);

#endif
