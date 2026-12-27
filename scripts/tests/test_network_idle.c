#include "power_manager.h"

int main(void)
{
    network_policy p = network_deadlines(30, 60, 1799999);
    if (p.wifi_due || p.off_due) return 1;
    p = network_deadlines(30, 60, 1800000);
    if (!p.wifi_due || p.off_due) return 2;
    p = network_deadlines(30, 60, 3599999);
    if (!p.wifi_due || p.off_due) return 3;
    p = network_deadlines(30, 60, 3600000);
    if (!p.wifi_due || !p.off_due) return 4;
    p = network_deadlines(0, 0, 86400000);
    if (p.wifi_due || p.off_due) return 5;
    p = network_deadlines(0, 15, 900000);
    if (p.wifi_due || !p.off_due) return 6;
    return 0;
}
