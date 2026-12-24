#include "servers.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>

#include "app.h"
#include "http_server.h"

static http_server *http;
static servers_status status;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static char root_path[512];
static int http_pref;
static bool http_desired = true;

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

static void start_http_locked(void)
{
    if (http)
        return;
    int candidates[2] = {http_pref, 0};
    int count = 1;
    if (http_pref == DEFAULT_HTTP_PORT)
        candidates[count++] = HTTP_PORT_FALLBACK;
    for (int i = 0; i < count; ++i) {
        char error[160];
        http = http_server_start(root_path, candidates[i], error, sizeof(error));
        if (http) {
            status.http_running = true;
            status.http_port = candidates[i];
            return;
        }
        note_error(error);
    }
}

void servers_configure(bool http_enabled)
{
    http_desired = http_enabled;
}

void servers_start(const char *root, int http_port)
{
    pthread_mutex_lock(&lock);
    memset(&status, 0, sizeof(status));
    snprintf(root_path, sizeof(root_path), "%s", root);
    http_pref = http_port;
    status.http_enabled = http_desired;
    if (http_desired)
        start_http_locked();
    pthread_mutex_unlock(&lock);
}

void servers_stop(void)
{
    pthread_mutex_lock(&lock);
    http_server *http_stop = http;
    http = NULL;
    status.http_running = false;
    status.http_enabled = false;
    pthread_mutex_unlock(&lock);
    http_server_stop(http_stop);
}

void servers_set_http_enabled(bool enabled)
{
    http_server *stopping = NULL;
    pthread_mutex_lock(&lock);
    if (http_desired != enabled) {
        http_desired = enabled;
        status.http_enabled = enabled;
        if (!enabled) {
            stopping = http;
            http = NULL;
            status.http_running = false;
            status.http_port = 0;
        } else {
            start_http_locked();
        }
    }
    pthread_mutex_unlock(&lock);
    http_server_stop(stopping);
}

void servers_get_status(servers_status *out)
{
    if (!out)
        return;
    pthread_mutex_lock(&lock);
    *out = status;
    pthread_mutex_unlock(&lock);
}

int servers_http_port(void)
{
    servers_status snapshot;
    servers_get_status(&snapshot);
    return snapshot.http_running ? snapshot.http_port : DEFAULT_HTTP_PORT;
}