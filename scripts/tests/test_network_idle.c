#include "power_manager.h"

static bool policy_matches(network_policy p, unsigned wifi, unsigned off,
                           bool wifi_due, bool off_due)
{
    return p.wifi_minutes == wifi && p.off_minutes == off &&
           p.wifi_due == wifi_due && p.off_due == off_due;
}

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

    /* Anchor selection: external now or on the previous sample restarts the
     * countdown from now; otherwise it stays at the last activity mark. */
    if (network_anchor_ms(1234, 100, false, false) != 100) return 10;
    if (network_anchor_ms(1234, 100, true, false) != 1234) return 11;
    if (network_anchor_ms(1234, 100, false, true) != 1234) return 12;
    if (network_anchor_ms(1234, 100, true, true) != 1234) return 13;

    const unsigned W = 30, O = 60;
    const uint64_t WIFI = (uint64_t)W * 60000ULL;
    const uint64_t OFF = (uint64_t)O * 60000ULL;
    uint64_t last = 0;
    bool was_external = false;
    uint64_t now, anchor;

    /* On battery, both deadlines have already expired. */
    now = 90000000;
    anchor = network_anchor_ms(now, last, was_external, false);
    was_external = false;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, true, true)) return 20;

    /* Plug in: countdown restarts and stays at zero while charging. */
    now += 1000000;
    anchor = network_anchor_ms(now, last, was_external, true);
    was_external = true;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 21;

    /* On external power for longer than the off deadline: still idle-free. */
    now += OFF + 123456;
    anchor = network_anchor_ms(now, last, was_external, true);
    was_external = true;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 22;

    /* Unplug after a long charging period: countdown starts once, from now. */
    now += 10 * OFF;
    anchor = network_anchor_ms(now, last, was_external, false);
    was_external = false;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 23;

    /* Boundaries after unplug, keeping the anchor between steps. */
    uint64_t unplug = last;
    now = unplug + WIFI - 1;
    anchor = network_anchor_ms(now, last, was_external, false);
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 24;
    last = anchor;

    now = unplug + WIFI;
    anchor = network_anchor_ms(now, last, was_external, false);
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, true, false)) return 25;
    last = anchor;

    now = unplug + OFF - 1;
    anchor = network_anchor_ms(now, last, was_external, false);
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, true, false)) return 26;
    last = anchor;

    now = unplug + OFF;
    anchor = network_anchor_ms(now, last, was_external, false);
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, true, true)) return 27;

    /* Fresh start while already on external power. */
    last = 500;
    was_external = false;
    now = 1000;
    anchor = network_anchor_ms(now, last, was_external, true);
    was_external = true;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 30;
    now += OFF + 60000;
    anchor = network_anchor_ms(now, last, was_external, true);
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 31;

    /* Reconnect while the battery countdown is running. */
    now += 5000000; /* unplug */
    anchor = network_anchor_ms(now, last, was_external, false);
    was_external = false;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 32;
    now = last + OFF - 1000;
    anchor = network_anchor_ms(now, last, was_external, false);
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, true, false)) return 33;
    now += 5000; /* plug in again */
    anchor = network_anchor_ms(now, last, was_external, true);
    was_external = true;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 34;
    now += OFF + 1; /* still charging */
    anchor = network_anchor_ms(now, last, was_external, true);
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 35;

    /* Activity after unplug moves the anchor and resets both deadlines. */
    now += 7777; /* unplug */
    anchor = network_anchor_ms(now, last, was_external, false);
    was_external = false;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 36;
    now = last + WIFI + 1000;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, true, false)) return 37;
    last = now; /* network activity records a new timestamp */
    now = last + WIFI - 1;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, false, false)) return 38;
    now = last + WIFI;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, true, false)) return 39;
    now = last + OFF;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, true, true)) return 40;

    /* Individually disabled timers keep their minutes and stay off. */
    last = 0;
    was_external = false;
    now = 12000000;
    anchor = network_anchor_ms(now, last, was_external, false);
    last = anchor;
    p = network_deadlines(0, 15, now - anchor);
    if (!policy_matches(p, 0, 15, false, true)) return 50;
    p = network_deadlines(0, 15, 899999);
    if (!policy_matches(p, 0, 15, false, false)) return 51;
    p = network_deadlines(0, 15, 900000);
    if (!policy_matches(p, 0, 15, false, true)) return 52;
    p = network_deadlines(30, 0, 1799999);
    if (!policy_matches(p, 30, 0, false, false)) return 53;
    p = network_deadlines(30, 0, 1800000);
    if (!policy_matches(p, 30, 0, true, false)) return 54;
    p = network_deadlines(30, 0, 86400000);
    if (!policy_matches(p, 30, 0, true, false)) return 55;
    return 0;
}
