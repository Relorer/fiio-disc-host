#ifndef FIO_DISC_HOST_MDNS_H
#define FIO_DISC_HOST_MDNS_H

#include <stdbool.h>
#include <stddef.h>

/*
 * Minimal mDNS responder (RFC 6762 subset) so the player shows up on the
 * LAN as "FiiO Host": it answers _http._tcp.local queries with its
 * HTTP port and publishes the hostname fiio-host.local. No external
 * dependencies; one thread, one UDP socket on 224.0.0.251:5353.
 *
 * get_addr fills the current IPv4 address and the interface name it lives
 * on (false when the address is unknown); get_port returns the live HTTP
 * port. Both are polled periodically, so a Wi-Fi reconnect re-announces.
 */

typedef bool (*mdns_get_addr_fn)(char *ip, size_t ip_size, char *iface, size_t iface_size);
typedef int (*mdns_get_port_fn)(void);

void mdns_start(mdns_get_addr_fn get_addr, mdns_get_port_fn get_port);
void mdns_stop(void);

/* Runtime toggle (the settings drawer): starts/stops the responder using
 * the callbacks passed to the first mdns_start(). */
void mdns_set_enabled(bool enabled);

/* Request an immediate multicast announcement (no-op if disabled/stopped). */
void mdns_announce(void);

#endif