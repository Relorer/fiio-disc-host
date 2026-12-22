#include "servers.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>

#include "app.h"
#include "ftp_server.h"
#include "http_server.h"

static http_server *http;
static ftp_server *ftp;
static servers_status status;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

static void note_error(const char *message)
{
    if (!message || !*message)
        return;
    size_t used = strlen(status.error);
    if (used) {
        if (used + 3 < sizeof(status.error) - 1) {
            status.error[used] = ' ';
            status.error[used + 1] = '\0';
            used += 1;
        } else {
            return;
        }
    }
    snprintf(status.error + used, sizeof(status.error) - used, "%s", message);
}

void servers_start(const char *root, int http_port, int ftp_port)
{
    pthread_mutex_lock(&lock);
    memset(&status, 0, sizeof(status));

    int http_candidates[2] = {http_port, 0};
    int http_count = 1;
    if (http_port == DEFAULT_HTTP_PORT)
        http_candidates[http_count++] = HTTP_PORT_FALLBACK;
    for (int i = 0; i < http_count; ++i) {
        char error[160];
        http = http_server_start(root, http_candidates[i], error, sizeof(error));
        if (http) {
            status.http_running = true;
            status.http_port = http_candidates[i];
            break;
        }
        note_error(error);
    }

    int ftp_candidates[2] = {ftp_port, 0};
    int ftp_count = 1;
    if (ftp_port == DEFAULT_FTP_PORT)
        ftp_candidates[ftp_count++] = FTP_PORT_FALLBACK;
    for (int i = 0; i < ftp_count; ++i) {
        char error[160];
        ftp = ftp_server_start(root, ftp_candidates[i], error, sizeof(error));
        if (ftp) {
            status.ftp_running = true;
            status.ftp_port = ftp_candidates[i];
            break;
        }
        note_error(error);
    }
    pthread_mutex_unlock(&lock);
}

void servers_stop(void)
{
    pthread_mutex_lock(&lock);
    http_server *http_stop = http;
    ftp_server *ftp_stop = ftp;
    http = NULL;
    ftp = NULL;
    status.http_running = false;
    status.ftp_running = false;
    pthread_mutex_unlock(&lock);
    ftp_server_stop(ftp_stop);
    http_server_stop(http_stop);
}

void servers_get_status(servers_status *out)
{
    if (!out)
        return;
    pthread_mutex_lock(&lock);
    *out = status;
    pthread_mutex_unlock(&lock);
}