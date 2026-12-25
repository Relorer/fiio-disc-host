#ifndef FIO_DISC_HOST_WS_SERVER_H
#define FIO_DISC_HOST_WS_SERVER_H

/* Minimal RFC6455 server for the Disc Player's gateway socket.
 *
 * The web UI considers itself "connected" only after the WebSocket handshake
 * (0599 -> a599 identity, 0501 -> a501 device facts, 0105 -> a102 play mode,
 * 0202 -> a202 now-playing); see docs/gateway-contract.md. The player has no
 * daemon to push observations from, so this socket answers the handshake and
 * nothing else: the library and the audio live in the browser (page-local
 * card transport + <audio>), and every HTTP route stays Basic-auth gated.
 *
 * Any number of pages may connect at once: the Host is a media server with
 * no control state to arbitrate, so there is no owner slot, no pairing and
 * no second-connection rejection.
 *
 * ws_handle_upgrade() is called from the HTTP worker when the request carries
 * "Upgrade: websocket" for /api/websocket. On success it owns the socket
 * until the peer closes; on a malformed upgrade it answers HTTP 400. */
void ws_handle_upgrade(int fd, const char *request_headers);

#endif
