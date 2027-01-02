#ifndef FIO_DISC_HOST_APP_H
#define FIO_DISC_HOST_APP_H

#include <stdbool.h>
#include <stdint.h>

#define APP_VERSION "0.6.0"
#define APP_NAME "Host"
#define APP_TF_ROOT "/tmp/sdcard"
#define APP_DATA_ROOT APP_TF_ROOT "/apps/fiio-disc-host/data"

/* The share exposed over HTTP is the whole TF card. */
#define APP_SHARE_ROOT APP_TF_ROOT

/* The Disc Player web UI packaged from webapp/dist; served at the HTTP
 * root (the classic file browser lives under /files). */
#define WEB_ROOT APP_TF_ROOT "/apps/fiio-disc-host/web"

/* Same-origin Wave classifier model package served at /models/ from beside
 * the web UI, so an in-app web update never wipes the weights. */
#define MODELS_ROOT APP_TF_ROOT "/apps/fiio-disc-host/models"

/* Port 80 so the web UI opens without typing a port; when something else
 * already owns 80 the server falls back to 8080. */
#define DEFAULT_HTTP_PORT 80

/* Ports tried in order when the preferred one is busy. */
#define HTTP_PORT_FALLBACK 8080

void app_request_exit(void);
bool app_exiting(void);

#endif