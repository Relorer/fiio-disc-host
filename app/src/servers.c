#include "servers.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>

#include "app.h"
#include "link_settings.h"
#include "secure_usb.h"

static char active_root[4096];
static pthread_mutex_t transition = PTHREAD_MUTEX_INITIALIZER;
#include "dlna_server.h"
#include "http_server.h"
#include "sftp_server.h"
#include "smb_server.h"

static http_server *http;
static dlna_server *dlna;
static smb_server *smb;
static sftp_server *sftp;
static servers_status status;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static char root_path[4096];
static int http_pref;
static bool http_desired = true;
static servers_mode_t current_mode = SERVER_MODE_HTTP;

const char *servers_mode_name(servers_mode_t mode)
{
    switch (mode) {
    case SERVER_MODE_DLNA: return "DLNA";
    case SERVER_MODE_SMB:  return "SMB";
    case SERVER_MODE_SFTP: return "SFTP";
    default:               return "HTTP";
    }
}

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
        char error[160] = {0};
        http = http_server_start(active_root, candidates[i], error, sizeof(error));
        if (http) {
            status.error[0] = '\0';
            status.http_running = true;
            status.http_port = candidates[i];
            return;
        }
        note_error(error);
    }
}

static void start_mode_locked(servers_mode_t mode)
{
    status.error[0] = '\0';
    status.mode = mode;
    share_settings cfg;
    share_load(&cfg);
    if (!share_root(root_path, cfg.folder[mode], active_root, sizeof(active_root))) {
        note_error("Shared folder unavailable");
        return;
    }
    if (mode == SERVER_MODE_HTTP) {
        if (http_desired)
            start_http_locked();
    } else if (mode == SERVER_MODE_DLNA) {
        char error[160] = {0};
        dlna = dlna_server_start(active_root, cfg.dlna_port, error, sizeof(error));
        if (dlna) {
            status.dlna_running = true;
            status.dlna_port = cfg.dlna_port;
        } else {
            note_error(error[0] ? error : "DLNA start failed");
        }
    } else if (mode == SERVER_MODE_SMB) {
        smb = smb_server_start(active_root, 445);
        if (smb) {
            status.smb_running = true;
            status.smb_port = 445;
        } else {
            note_error("SMB :445 failed");
        }
    } else if (mode == SERVER_MODE_SFTP) {
        char error[160] = {0};
        int port = cfg.sftp_port;
        sftp = sftp_server_start(active_root, port, error, sizeof(error));
        if (!sftp && port == 22) {
            port = 2222;
            error[0] = '\0';
            sftp = sftp_server_start(active_root, port, error, sizeof(error));
        }
        if (sftp) {
            status.sftp_running = true;
            status.sftp_port = port;
            sftp_server_fingerprint(sftp, status.sftp_fp, sizeof(status.sftp_fp));
        } else {
            note_error(error[0] ? error : "SFTP start failed");
        }
    }
}

static void detach_all_locked(http_server **out_http, dlna_server **out_dlna,
                              smb_server **out_smb, sftp_server **out_sftp)
{
    *out_http = http; http = NULL; status.http_running = false; status.http_port = 0;
    *out_dlna = dlna; dlna = NULL; status.dlna_running = false; status.dlna_port = 0;
    *out_smb  = smb;  smb  = NULL; status.smb_running  = false; status.smb_port  = 0;
    *out_sftp = sftp; sftp = NULL; status.sftp_running = false; status.sftp_port = 0;
    status.sftp_fp[0] = '\0';
}

static void stop_detached(http_server *h, dlna_server *d, smb_server *m, sftp_server *s)
{
    if (h) http_server_stop(h);
    if (d) dlna_server_stop(d);
    if (m) smb_server_stop(m);
    if (s) sftp_server_stop(s);
}

void servers_configure(bool http_enabled)
{
    http_desired = http_enabled;
}

void servers_sync_usb(void)
{
#ifdef DISC_USB
    servers_status s;
    servers_get_status(&s);
    secure_usb_enable(s.http_running && link_settings_enabled(LINK_USB), active_root, s.http_port);
#endif
}

void servers_start(const char *root, int http_port)
{
    pthread_mutex_lock(&transition);
    pthread_mutex_lock(&lock);
    if (http || dlna || smb || sftp) {
        pthread_mutex_unlock(&lock);
        pthread_mutex_unlock(&transition);
        return;
    }
    share_set_base(root);
    memset(&status, 0, sizeof(status));
    snprintf(root_path, sizeof(root_path), "%s", root);
    http_pref = http_port;
    status.http_enabled = http_desired;
    start_mode_locked(current_mode);
    pthread_mutex_unlock(&lock);
    servers_sync_usb();
    pthread_mutex_unlock(&transition);
}

void servers_stop(void)
{
    pthread_mutex_lock(&transition);
    http_server *h; dlna_server *d; smb_server *m; sftp_server *s;
    pthread_mutex_lock(&lock);
    detach_all_locked(&h, &d, &m, &s);
    status.http_enabled = false;
    pthread_mutex_unlock(&lock);
    servers_sync_usb();
    stop_detached(h, d, m, s);
    pthread_mutex_unlock(&transition);
}

void servers_set_http_enabled(bool enabled)
{
    pthread_mutex_lock(&transition);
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
        } else if (current_mode == SERVER_MODE_HTTP) {
            start_mode_locked(current_mode);
        }
    }
    pthread_mutex_unlock(&lock);
    http_server_stop(stopping);
    servers_sync_usb();
    pthread_mutex_unlock(&transition);
}

void servers_set_mode(servers_mode_t mode)
{
    if ((int)mode < 0 || mode >= SERVER_MODE_COUNT)
        mode = SERVER_MODE_HTTP;
    http_server *h = NULL; dlna_server *d = NULL; smb_server *m = NULL; sftp_server *s = NULL;
    pthread_mutex_lock(&transition);
    pthread_mutex_lock(&lock);
    if (mode == current_mode && (http || dlna || smb || sftp)) {
        pthread_mutex_unlock(&lock);
        pthread_mutex_unlock(&transition);
        return;
    }
    if (mode != current_mode) {
        detach_all_locked(&h, &d, &m, &s);
        current_mode = mode;
    }
    pthread_mutex_unlock(&lock);
    servers_sync_usb();
    stop_detached(h, d, m, s);

    pthread_mutex_lock(&lock);
    if (current_mode == mode)
        start_mode_locked(mode);
    pthread_mutex_unlock(&lock);
    servers_sync_usb();
    pthread_mutex_unlock(&transition);
}

void servers_cycle_mode(int delta)
{
    pthread_mutex_lock(&lock);
    int next = ((int)current_mode + delta) % SERVER_MODE_COUNT;
    if (next < 0) next += SERVER_MODE_COUNT;
    pthread_mutex_unlock(&lock);
    servers_set_mode((servers_mode_t)next);
}

servers_mode_t servers_get_mode(void)
{
    pthread_mutex_lock(&lock);
    servers_mode_t m = current_mode;
    pthread_mutex_unlock(&lock);
    return m;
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
