#ifndef FIO_DISC_HOST_SERVERS_H
#define FIO_DISC_HOST_SERVERS_H

#include <stdbool.h>
#include <stddef.h>

typedef enum {
    SERVER_MODE_HTTP = 0,
    SERVER_MODE_DLNA = 1,
    SERVER_MODE_SMB  = 2,
    SERVER_MODE_SFTP = 3,
    SERVER_MODE_COUNT = 4
} servers_mode_t;

typedef struct {
    servers_mode_t mode;
    bool http_running;
    int http_port;
    bool http_enabled;
    bool dlna_running;
    int dlna_port;
    bool smb_running;
    int smb_port;
    bool sftp_running;
    int sftp_port;
    char sftp_fp[96];
    char error[192];
} servers_status;

void servers_configure(bool http_enabled);
void servers_sync_usb(void);
void servers_start(const char *root, int http_port);
void servers_stop(void);
void servers_set_http_enabled(bool enabled);
void servers_set_mode(servers_mode_t mode);
void servers_cycle_mode(int delta);
servers_mode_t servers_get_mode(void);
const char *servers_mode_name(servers_mode_t mode);
void servers_get_status(servers_status *out);
int servers_http_port(void);

#endif
