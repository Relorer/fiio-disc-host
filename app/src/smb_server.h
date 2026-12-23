#ifndef FIO_DISC_TRANSMITTER_SMB_SERVER_H
#define FIO_DISC_TRANSMITTER_SMB_SERVER_H

#include <stddef.h>

/* Minimal SMB 2.0.2 file server for the TF card share (port 445).
 *
 * Speaks the SMB2 dialect over TCP with the NetBIOS session-service
 * framing Windows/macOS clients use on port 445. Authentication is NTLM
 * (NTLMv2 when the client offers it, anonymous when the access password is
 * switched off); any username is accepted, the password is the access PIN.
 *
 * Supported operations: tree connect, create/open (files and directories),
 * read, write, query-directory (levels 1/2/3), query/set info (basic,
 * standard, internal, network-open, allocation, EOF, disposition), close,
 * flush, echo and logoff. Enough for Explorer/Finder/phone clients to
 * browse, download and upload the share.
 *
 * smb_server_start() binds 0.0.0.0:port and returns NULL with a message in
 * error when the port cannot be used; the server runs on background threads
 * and smb_server_stop() only joins the accept loop. */

typedef struct smb_server smb_server;

smb_server *smb_server_start(const char *root, int port);
void smb_server_stop(smb_server *server);

#endif