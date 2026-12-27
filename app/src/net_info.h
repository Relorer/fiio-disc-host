#ifndef FIO_DISC_HOST_NET_INFO_H
#define FIO_DISC_HOST_NET_INFO_H

#include <stdbool.h>
#include <stddef.h>

/* Finds the IPv4 address of the interface that should serve the LAN.
 * wlan0 wins when it is up; otherwise the first up, non-loopback
 * interface with an IPv4 address is used. Returns false when the
 * player has no usable address yet. iface_out, when not NULL, receives
 * the interface name ("wlan0", "eth0", ...). */
bool net_info_ipv4(char *out, size_t out_size, char *iface_out, size_t iface_size);
/* Administrative state, or -1 if unavailable. */
int wlan0_up(void);

#endif
