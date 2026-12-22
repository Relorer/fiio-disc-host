#ifndef FIO_DISC_TRANSMITTER_HTTP_SERVER_H
#define FIO_DISC_TRANSMITTER_HTTP_SERVER_H

#include <stddef.h>

/* Minimal HTTP/1.1 file server for the TF card share.
 *
 * GET/HEAD download files and render directory listings, PUT uploads a
 * file (browser drag & drop or `curl -T`), DELETE removes files and empty
 * directories, MKCOL creates directories. Every transfer feeds the shared
 * transfer_stats counters so the UI can show the live speed.
 *
 * http_server_start() binds 0.0.0.0:port and returns NULL with a message
 * in error when the port cannot be used. The server runs on background
 * threads; http_server_stop() only joins the accept loop (in-flight
 * transfers finish or time out on their own). */

typedef struct http_server http_server;

http_server *http_server_start(const char *root, int port, char *error, size_t error_size);
void http_server_stop(http_server *server);

#endif