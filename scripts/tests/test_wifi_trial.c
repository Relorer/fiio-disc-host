/* gcc -Wall -Wextra -Werror -pthread -Iapp/src scripts/tests/test_wifi_trial.c -o build/test_wifi_trial */
#include <assert.h>
#include <pthread.h>
#include <stdint.h>
#include <stdbool.h>
#include <string.h>
#include "power_manager.h"

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static bool screen_enabled, wifi_stopping, active_transfers;
static power_mode_t current_mode = POWER_MODE_BALANCED;
static bool recent_transfer_locked(uint64_t now) { (void)now; return false; }
#include "wifi_trial.inc"

static unsigned samples;
static bool mismatch;
static bool sensor(int *current, bool *save, unsigned long long *rx, unsigned long long *tx)
{
    *save = (samples < 12 || samples >= 36) != mismatch;
    *current = *save ? -110000 : -120000;
    *rx = samples * 100;
    *tx = samples * 10;
    ++samples;
    return true;
}

int main(void)
{
    trial_tick(1000, sensor);
    trial_tick(16000, sensor);
    assert(!samples && trial_active());
    screen_enabled = true;
    trial_tick(17000, sensor);
    assert(!trial_active());
    screen_enabled = false;
    for (unsigned i = 0; i <= 60; ++i) {
        trial_tick(20000 + i * 5000, sensor);
        if (i < 60) assert(trial_active() && trial.phase == i / 15);
    }
    assert(samples == 48 && !trial_active() && !trial.failure);
    for (unsigned i = 0; i < TRIAL_PHASES; ++i) {
        trial_window *w = &trial.windows[i];
        assert(w->n == 12 && w->rx == 1100 && w->tx == 110);
        assert(w->current[11] == (trial_save[i] ? -110000 : -120000));
    }
    trial_tick(360000, sensor);
    assert(samples == 48);
    memset(&trial, 0, sizeof(trial));
    mismatch = true;
    trial_tick(400000, sensor);
    trial_tick(420000, sensor);
    assert(trial.failure && !trial_active());
    return 0;
}
