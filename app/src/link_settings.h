#ifndef FIO_DISC_HOST_LINK_SETTINGS_H
#define FIO_DISC_HOST_LINK_SETTINGS_H

#include <stdbool.h>

typedef struct {
    char folder[4][256]; /* HTTP, DLNA, SMB, SFTP */
    int dlna_port, sftp_port;
} share_settings;

void share_load(share_settings *cfg);
void share_set_base(const char *root);
bool share_save(const share_settings *cfg);
bool share_root(const char *base, const char *path, char *out, unsigned size);

/* Persisted connection and access settings. Everything lives in one plain
 * "key=value" file under APP_DATA_ROOT; when the TF card is not mounted the
 * defaults apply (HTTP and mDNS on, generated PIN required). Keys of
 * removed transports in an existing file are simply ignored.

 * Transports (settings drawer): */
enum { LINK_HTTP = 0, LINK_MDNS,
#ifdef DISC_USB
       LINK_USB,
       LINK_USB_WIFI_OFF,
#endif
       LINK_COUNT };

void link_settings_init(void);
bool link_settings_enabled(int which);
void link_settings_set(int which, bool enabled);

/* Access password ("PIN code"): required by the HTTP server while it is
 * on. The first launch generates four random digits; the drawer can
 * replace them with any 1..64 printable characters or switch it off. */
bool access_required(void);
void access_set_required(bool required);
const char *access_secret(void);
bool access_set_secret(const char *secret);

#endif
