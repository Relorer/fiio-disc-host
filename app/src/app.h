#ifndef FIO_DISC_TRANSMITTER_APP_H
#define FIO_DISC_TRANSMITTER_APP_H

#include <stdbool.h>
#include <stdint.h>

#define APP_VERSION "0.0.10"
#define APP_NAME "Transmitter"
#define APP_TF_ROOT "/tmp/sdcard"
#define APP_DATA_ROOT APP_TF_ROOT "/apps/fiio-disc-transmitter/data"

/* The share exposed over HTTP, FTP, SMB and SFTP is the whole TF card. */
#define APP_SHARE_ROOT APP_TF_ROOT

/* Port 80 so the web UI opens without typing a port; when something else
 * already owns 80 the server falls back to 8080. */
#define DEFAULT_HTTP_PORT 80
#define DEFAULT_FTP_PORT 21
#define DEFAULT_SMB_PORT 445
#define DEFAULT_SFTP_PORT 22

/* Ports tried in order when the preferred one is busy. */
#define HTTP_PORT_FALLBACK 8080
#define FTP_PORT_FALLBACK 2121
#define SFTP_PORT_FALLBACK 2222

void app_request_exit(void);
bool app_exiting(void);

#endif