#include "net_info.h"

#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netdb.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>

/* rfkill may succeed even when no switch controls the DISC's wlan0. */
int wlan0_up(void)
{
    FILE *f = fopen("/sys/class/net/wlan0/flags", "r");
    if (!f) return -1;
    unsigned flags;
    int ok = fscanf(f, "%x", &flags);
    fclose(f);
    return ok == 1 ? !!(flags & IFF_UP) : -1;
}

static bool pick(const struct ifaddrs *addresses, char *out, size_t out_size,
                 char *iface_out, size_t iface_size, const char *wanted)
{
    for (const struct ifaddrs *entry = addresses; entry; entry = entry->ifa_next) {
        if (!entry->ifa_addr || entry->ifa_addr->sa_family != AF_INET)
            continue;
        if (!(entry->ifa_flags & IFF_UP) || (entry->ifa_flags & IFF_LOOPBACK))
            continue;
        if (wanted && (!entry->ifa_name || strcmp(entry->ifa_name, wanted) != 0))
            continue;
        const struct sockaddr_in *address = (const struct sockaddr_in *)entry->ifa_addr;
        if (address->sin_addr.s_addr == 0)
            continue;
        if (!inet_ntop(AF_INET, &address->sin_addr, out, (socklen_t)out_size))
            continue;
        if (iface_out && iface_size) {
            snprintf(iface_out, iface_size, "%s", entry->ifa_name ? entry->ifa_name : "");
        }
        return true;
    }
    return false;
}

bool net_info_ipv4(char *out, size_t out_size, char *iface_out, size_t iface_size)
{
    if (!out || out_size < INET_ADDRSTRLEN)
        return false;
    out[0] = '\0';

    struct ifaddrs *addresses = NULL;
    if (getifaddrs(&addresses) != 0)
        return false;

    bool found = pick(addresses, out, out_size, iface_out, iface_size, "wlan0");
    if (!found)
        found = pick(addresses, out, out_size, iface_out, iface_size, NULL);
    freeifaddrs(addresses);
    return found;
}
