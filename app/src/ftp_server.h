#ifndef FIO_DISC_TRANSMITTER_FTP_SERVER_H
#define FIO_DISC_TRANSMITTER_FTP_SERVER_H

#include <stddef.h>

/* Minimal FTP server for the TF card share, chrooted to the card root.
 *
 * Anonymous login (any username, any password), passive and active data
 * connections, LIST/NLST/MLSD listings, RETR downloads, STOR uploads,
 * SIZE/MDTM, MKD/RMD/DELE and RNFR/RNTO. Every byte that flows feeds the
 * shared transfer_stats counters so the UI can show the live speed.
 *
 * ftp_server_start() binds 0.0.0.0:port and returns NULL with a message in
 * error when the port cannot be used. */

typedef struct ftp_server ftp_server;

ftp_server *ftp_server_start(const char *root, int port, char *error, size_t error_size);
void ftp_server_stop(ftp_server *server);

#endif