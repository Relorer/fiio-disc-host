/* gcc -D_GNU_SOURCE -pthread -Iapp/src scripts/tests/test_power_idle.c app/src/transfer_stats.c -o build/test_power_idle */
#include <assert.h>
#include "power_manager.c"
#include "transfer_stats.h"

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
    puts(json);
    return 0;
}
