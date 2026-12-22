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
    char error[192]; /* empty when nothing went wrong */
} servers_status;

void servers_start(const char *root, int http_port, int ftp_port);
void servers_stop(void);
void servers_get_status(servers_status *out);

#endif