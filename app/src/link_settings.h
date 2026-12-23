#ifndef FIO_DISC_TRANSMITTER_LINK_SETTINGS_H
#define FIO_DISC_TRANSMITTER_LINK_SETTINGS_H

#include <stdbool.h>

/* Persisted connection and access settings. Everything lives in one plain
 * "key=value" file under APP_DATA_ROOT; when the TF card is not mounted the
 * defaults apply (HTTP, mDNS and SFTP on, FTP and SMB off, generated PIN
 * required).

 * Transports (settings drawer): */
enum { LINK_HTTP = 0, LINK_FTP, LINK_MDNS, LINK_SMB, LINK_SFTP, LINK_COUNT };

void link_settings_init(void);
bool link_settings_enabled(int which);
void link_settings_set(int which, bool enabled);

/* Access password ("PIN code"): required by the file servers while it is
 * on. The first launch generates four random digits; the drawer can
 * replace them with any 1..64 printable characters or switch it off. */
bool access_required(void);
void access_set_required(bool required);
const char *access_secret(void);
bool access_set_secret(const char *secret);

#endif
