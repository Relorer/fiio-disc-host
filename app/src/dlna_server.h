#ifndef FIO_DISC_HOST_DLNA_SERVER_H
#define FIO_DISC_HOST_DLNA_SERVER_H

#include <stddef.h>

typedef struct dlna_server dlna_server;

dlna_server *dlna_server_start(const char *root, int http_port, const char *folders_csv, char *error, size_t error_size);
void dlna_server_stop(dlna_server *server);
void dlna_server_set_folders(dlna_server *server, const char *folders_csv);

#endif
