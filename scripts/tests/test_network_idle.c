#include "power_manager.h"

static bool policy_matches(network_policy p, unsigned wifi, unsigned off,
                           bool wifi_due, bool off_due)
{
    return p.wifi_minutes == wifi && p.off_minutes == off &&
           p.wifi_due == wifi_due && p.off_due == off_due;
}

static int raise_calls;
static int raise_remaining_failures;

static bool stub_raise(void)
{
    ++raise_calls;
    if (raise_remaining_failures > 0) {
        --raise_remaining_failures;
        return false;
    }
    return true;
}

static int test_wifi_restore(void)
{
    bool suspended = false;
    raise_calls = 0;
    raise_remaining_failures = 0;

    /* Only an interface suspended by idle is ever raised. */
    if (network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 60;
    if (raise_calls != 0) return 61;

    /* A failed raise keeps the idle flag so the next tick retries. */
    suspended = true;
    raise_remaining_failures = 1;
    if (network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 62;
    if (!suspended || raise_calls != 1) return 63;
    if (!network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 64;
    if (suspended || raise_calls != 2) return 65;

    /* Already restored: repeated automatic calls do not touch the interface. */
    if (network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 66;
    if (raise_calls != 2) return 67;

    /* USB suspension blocks restoration even while the idle flag is set. */
    suspended = true;
    raise_calls = 0;
    if (network_idle_wifi_restore(&suspended, true, false, false, stub_raise)) return 68;
    if (!suspended || raise_calls != 0) return 69;

    /* Paired USB with the auto-off setting blocks restoration. */
    if (network_idle_wifi_restore(&suspended, false, true, true, stub_raise)) return 70;
    if (!suspended || raise_calls != 0) return 71;

    /* Paired USB without auto-off keeps idle restoration working. */
    if (!network_idle_wifi_restore(&suspended, false, true, false, stub_raise)) return 72;
    if (suspended || raise_calls != 1) return 73;

    /* The auto-off setting without a paired receiver does not block. */
    suspended = true;
    raise_calls = 0;
    if (!network_idle_wifi_restore(&suspended, false, false, true, stub_raise)) return 74;
    if (suspended || raise_calls != 1) return 75;

    if (network_idle_wifi_restore(NULL, false, false, false, stub_raise)) return 76;
    if (raise_calls != 1) return 77;
    return 0;
}

static int test_activity_restores_idle_wifi(void)
{
    const unsigned W = 30, O = 60;
    const uint64_t WIFI = (uint64_t)W * 60000ULL;
    const uint64_t OFF = (uint64_t)O * 60000ULL;
    uint64_t last = 1000000;
    bool was_external = false;

    /* Battery idle: Wi-Fi deadline has passed, so the idle interface is down. */
    uint64_t now = last + WIFI + 5000;
    network_policy p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, true, false)) return 80;
    bool suspended = true;
    raise_calls = 0;
    raise_remaining_failures = 0;

    /* Touch or button: physical input also updates the shared anchor. */
    last = now;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, false, false)) return 81;
    if (!network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 82;
    if (suspended) return 83;

    /* Received network activity moves the shared anchor on its own. */
    last = 1000000;
    suspended = true;
    now = last + WIFI + 5000;
    last = now;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, false, false)) return 84;
    if (!network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 85;

    /* Unplug anchors a fresh full interval for both timers. */
    last = 1000000;
    was_external = true;
    now = last + 10 * OFF;
    uint64_t anchor = network_anchor_ms(now, last, was_external, false);
    was_external = false;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 86;
    if (now - anchor != 0) return 87;
    suspended = true;
    if (!network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 88;
    now = anchor + WIFI - 1;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, false, false)) return 89;
    now = anchor + WIFI;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, true, false)) return 90;
    now = anchor + OFF - 1;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, true, false)) return 91;
    now = anchor + OFF;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, was_external, false));
    if (!policy_matches(p, W, O, true, true)) return 92;

    /* On charger both deadlines stay open; after unplug both are full; zero
     * always stays disabled. */
    last = 1000000;
    was_external = false;
    now = last + OFF + 5000;
    anchor = network_anchor_ms(now, last, was_external, true);
    was_external = true;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 93;
    now += OFF * 3;
    anchor = network_anchor_ms(now, last, was_external, true);
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 94;
    anchor = network_anchor_ms(now, last, was_external, false);
    was_external = false;
    last = anchor;
    p = network_deadlines(W, O, now - anchor);
    if (!policy_matches(p, W, O, false, false)) return 95;
    if (now - anchor != 0) return 96;
    p = network_deadlines(0, 0, (uint64_t)O * 10 * 60000ULL);
    if (!policy_matches(p, 0, 0, false, false)) return 97;

    /* Failed restoration attempts do not create activity: without a new
     * anchor the deadline stays due and the retry does not wake Wi-Fi. */
    last = 1000000;
    now = last + WIFI + 1000;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, false, false));
    if (!p.wifi_due) return 98;
    suspended = true;
    raise_remaining_failures = 1;
    if (network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 99;
    if (!suspended) return 100;
    now += 1000;
    p = network_deadlines(W, O, now - network_anchor_ms(now, last, false, false));
    if (!p.wifi_due) return 101;
    raise_remaining_failures = 0;
    if (!network_idle_wifi_restore(&suspended, false, false, false, stub_raise)) return 102;
    if (suspended) return 103;
    if (!policy_matches(p, W, O, true, false)) return 104;
    return 0;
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

    int restore = test_wifi_restore();
    if (restore) return restore;
    int activity = test_activity_restores_idle_wifi();
    if (activity) return activity;
    return 0;
}
