#ifndef FIO_DISC_TRANSMITTER_APP_H
#define FIO_DISC_TRANSMITTER_APP_H

#include <stdbool.h>
#include <stdint.h>

#define APP_VERSION "0.0.3"
#define APP_NAME "Transmitter"
#define APP_TF_ROOT "/tmp/sdcard"
#define APP_DATA_ROOT APP_TF_ROOT "/apps/fiio-disc-transmitter/data"

/* The share exposed over HTTP and FTP is the whole TF card. */
#define APP_SHARE_ROOT APP_TF_ROOT

#define DEFAULT_HTTP_PORT 8080
#define DEFAULT_FTP_PORT 21

/* Ports tried in order when the preferred one is busy. */
#define HTTP_PORT_FALLBACK 8081
#define FTP_PORT_FALLBACK 2121

void app_request_exit(void);
bool app_exiting(void);

#endif