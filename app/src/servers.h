#ifndef FIO_DISC_TRANSMITTER_SERVERS_H
#define FIO_DISC_TRANSMITTER_SERVERS_H

#include <stdbool.h>

/* The HTTP, FTP, SMB and SFTP server bundle the app starts together with the
 * UI. servers_start() binds the configured ports (falling back to alternate
 * ports when the preferred one is busy) and reports what it managed to open
 * through servers_get_status(); the UI polls that state every second. */

typedef struct {
    bool http_running;
    int http_port;
    bool ftp_running;
    int ftp_port;
    bool smb_running;
    int smb_port;
    bool sftp_running;
    int sftp_port;
    bool http_enabled; /* switched off by the user in the settings drawer */
    bool ftp_enabled;
    bool smb_enabled;
    bool sftp_enabled;
    /* SHA256 fingerprint of the SFTP host key ("SHA256:..."), shown as the
     * vertical badge on the left edge; empty while SFTP is down. */
    char sftp_fingerprint[64];
    char error[192]; /* empty when nothing went wrong */
} servers_status;

/* servers_start() binds the enabled servers and remembers the configuration;
 * servers_set_*_enabled() take a single server down or back up at runtime
 * (ports re-run the fallback logic). SMB always listens on DEFAULT_SMB_PORT,
 * SFTP on DEFAULT_SFTP_PORT with SFTP_PORT_FALLBACK when it is busy. */
void servers_configure(bool http_enabled, bool ftp_enabled, bool smb_enabled,
                       bool sftp_enabled);
void servers_start(const char *root, int http_port, int ftp_port);
void servers_stop(void);
void servers_set_http_enabled(bool enabled);
void servers_set_ftp_enabled(bool enabled);
void servers_set_smb_enabled(bool enabled);
void servers_set_sftp_enabled(bool enabled);
void servers_get_status(servers_status *out);
int servers_http_port(void); /* live HTTP port, DEFAULT_HTTP_PORT when down */

#endif