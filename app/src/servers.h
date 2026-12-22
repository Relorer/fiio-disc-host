#ifndef FIO_DISC_TRANSMITTER_SERVERS_H
#define FIO_DISC_TRANSMITTER_SERVERS_H

#include <stdbool.h>

/* The HTTP + FTP server bundle the app starts together with the UI.
 * servers_start() binds the configured ports (falling back to the alternate
 * port when the preferred one is busy) and reports what it managed to open
 * through servers_get_status(); the UI polls that state every second. */

typedef struct {
    bool http_running;
    int http_port;
    bool ftp_running;
    int ftp_port;
    bool http_enabled; /* switched off by the user in the settings drawer */
    bool ftp_enabled;
    char error[192]; /* empty when nothing went wrong */
} servers_status;

/* servers_start() binds the enabled servers and remembers the configuration;
 * servers_set_http_enabled()/servers_set_ftp_enabled() take a single server
 * down or back up at runtime (ports re-run the fallback logic). */
void servers_configure(bool http_enabled, bool ftp_enabled);
void servers_start(const char *root, int http_port, int ftp_port);
void servers_stop(void);
void servers_set_http_enabled(bool enabled);
void servers_set_ftp_enabled(bool enabled);
void servers_get_status(servers_status *out);
int servers_http_port(void); /* live HTTP port, DEFAULT_HTTP_PORT when down */

#endif