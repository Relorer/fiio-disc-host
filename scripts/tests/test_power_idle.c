/* gcc -D_GNU_SOURCE -pthread -Iapp/src scripts/tests/test_power_idle.c app/src/transfer_stats.c -o build/test_power_idle */
#include <assert.h>
#include "power_manager.c"
#include "transfer_stats.h"

static void test_input_updates_both_deadlines(void)
{
    /* Network activity moves only the network timestamp. */
    last_input_ms = 500;
    uint64_t before = monotonic_ms64();
    power_network_activity();
    uint64_t after = monotonic_ms64();
    assert(last_input_ms == 500);
    assert(last_network_ms >= before && last_network_ms <= after);

    /* Input records one timestamp in both fields. */
    before = monotonic_ms64();
    power_manager_notify_input();
    after = monotonic_ms64();
    assert(last_input_ms >= before && last_input_ms <= after);
    assert(last_network_ms == last_input_ms);

    /* Input just before each threshold postpones both deadlines, even
     * while a transfer keeps Wi-Fi active. */
    wifi_minutes = 30;
    off_minutes = 60;
    was_external = false;
    screen_enabled = true;
    active_transfers = 1;
    const uint64_t WIFI = 30ULL * 60000ULL;
    const uint64_t OFF = 60ULL * 60000ULL;
    uint64_t now = monotonic_ms64();

    last_network_ms = now - WIFI + 200;
    last_input_ms = last_network_ms;
    network_policy p = power_network_policy();
    assert(!p.wifi_due && !p.off_due);
    power_manager_notify_input();
    assert(last_input_ms == last_network_ms);
    p = power_network_policy();
    assert(!p.wifi_due && !p.off_due);

    now = monotonic_ms64();
    last_network_ms = now - OFF + 200;
    last_input_ms = last_network_ms;
    p = power_network_policy();
    assert(p.wifi_due && !p.off_due);
    power_manager_notify_input();
    assert(last_input_ms == last_network_ms);
    p = power_network_policy();
    assert(!p.wifi_due && !p.off_due);
    active_transfers = 0;

    /* Synthetic boundaries: input before Wi-Fi or power-off moves the shared
     * anchor, so both deadlines restart and keep their order. */
    p = network_deadlines(30, 60, WIFI - 1);
    assert(!p.wifi_due && !p.off_due);
    p = network_deadlines(30, 60, WIFI);
    assert(p.wifi_due && !p.off_due);
    p = network_deadlines(30, 60, 0); /* input just before the threshold */
    assert(!p.wifi_due && !p.off_due);
    p = network_deadlines(30, 60, OFF - 1);
    assert(p.wifi_due && !p.off_due);
    p = network_deadlines(30, 60, 0); /* input just before power-off */
    assert(!p.wifi_due && !p.off_due);
    p = network_deadlines(30, 60, OFF);
    assert(p.wifi_due && p.off_due);
}

/* Exercise private policy with a synthetic clock, without invoking iw. */
int main(void)
{
    last_input_ms = 100;
    assert(!desired_wifi_ps_locked(10099));
    assert(desired_wifi_ps_locked(10100));
    screen_enabled = false;
    transfer_stats_count_download(4096);
    assert(transfer_stats_download_total() == 4096);
    assert(compute_state_locked(10100) == POWER_STANDBY);
    assert(desired_wifi_ps_locked(10100));

    active_transfers = 1;
    assert(!desired_wifi_ps_locked(10100));
    assert(compute_state_locked(10100) == POWER_STREAMING);
    active_transfers = 0;
    last_transfer_ms = 11000;
    assert(!desired_wifi_ps_locked(10999));
    assert(!desired_wifi_ps_locked(15999));
    assert(desired_wifi_ps_locked(16000));
    assert(compute_state_locked(16000) == POWER_STANDBY);
    current_mode = POWER_MODE_PERFORMANCE;
    assert(!desired_wifi_ps_locked(16000));
    current_mode = POWER_MODE_ECO;
    assert(desired_wifi_ps_locked(11001));
    char json[12288];
    assert(!power_debug_json(json, 8));
    assert(power_debug_json(json, sizeof(json)));
    assert(strstr(json, "\"screenOn\":false"));
    assert(strstr(json, "\"httpTransfers\":0"));
    assert(last_transfer_ms == 11000 && last_network_ms == 0);
#ifdef __linux__
    assert(strstr(json, "\"threads\":[{"));
    assert(strstr(json, "\"name\":\"ui\""));
    assert(strstr(json, "\"idleTicks\":"));
#endif
    test_input_updates_both_deadlines();
    puts(json);
    return 0;
}
