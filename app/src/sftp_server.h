#ifndef FIO_DISC_TRANSMITTER_SFTP_SERVER_H
#define FIO_DISC_TRANSMITTER_SFTP_SERVER_H

#include <stddef.h>

/* Minimal SFTP server for the TF card share, chrooted to the card root.
 *
 * Speaks SSH-2 over TCP (curve25519-sha256 key exchange, ssh-ed25519 host
 * key, aes128-ctr + hmac-sha2-256, password user authentication) and serves
 * the SFTP v3 subsystem: list, download, upload, mkdir/rmdir, remove,
 * rename, stat and chmod/truncate. Every transferred byte feeds the shared
 * transfer_stats counters so the UI shows the live speed.
 *
 * Password authentication is always on (SFTP clients prompt for a login and
 * a password anyway): the password is the access secret from link_settings,
 * whatever the require-password switch says, and any non-empty username is
 * accepted. sftp_server_start() refuses to run with an empty secret. The
 * host key seed is persisted in APP_DATA_ROOT so clients see a stable
 * identity between app restarts; sftp_server_fingerprint() reports its
 * SHA256 fingerprint for the badge on the main screen.
 *
 * sftp_server_start() binds 0.0.0.0:port and returns NULL with a message in
 * error when the port cannot be used. */

typedef struct sftp_server sftp_server;

sftp_server *sftp_server_start(const char *root, int port, char *error, size_t error_size);
void sftp_server_stop(sftp_server *server);

/* "SHA256:<base64>" of the ed25519 host key, the string the SSH clients
 * show at connect time; empty output when the server has no key. */
void sftp_server_fingerprint(const sftp_server *server, char *out, size_t out_size);

#endif
