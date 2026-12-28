/* Diagnostic build only. Called on existing UI ticks, never from HTTP.
 * ON/OFF/OFF/ON balances a linear temperature or charge drift. */
enum { TRIAL_PHASES = 4, TRIAL_SAMPLES = 12 };
static const bool trial_save[TRIAL_PHASES] = {true, false, false, true};
typedef struct {
    int current[TRIAL_SAMPLES];
    unsigned n;
    unsigned long long first_rx, first_tx, rx, tx;
} trial_window;
static struct {
    trial_window windows[TRIAL_PHASES];
    unsigned phase;
    uint64_t started, next;
    const char *failure;
} trial;

static bool trial_active(void)
{
    return trial.started && trial.phase < TRIAL_PHASES && !trial.failure;
}

static bool trial_idle(uint64_t now)
{
    return !screen_enabled && !active_transfers && !recent_transfer_locked(now) &&
           current_mode == POWER_MODE_BALANCED && !wifi_stopping;
}

typedef bool (*trial_reader)(int *, bool *, unsigned long long *, unsigned long long *);

static void trial_tick(uint64_t now, trial_reader read_sample)
{
    pthread_mutex_lock(&lock);
    if (trial.phase == TRIAL_PHASES || trial.failure) goto done;
    if (!trial_idle(now)) {
        if (trial.started) memset(&trial, 0, sizeof(trial));
        goto done;
    }
    if (!trial.started) {
        trial.started = now;
        trial.next = now + 19900;
    }
    if (now < trial.next) goto done;
    pthread_mutex_unlock(&lock);
    int current = 0;
    bool enabled = false;
    unsigned long long rx = 0, tx = 0;
    bool ok = read_sample(&current, &enabled, &rx, &tx);
    pthread_mutex_lock(&lock);
    if (!trial_idle(now)) {
        memset(&trial, 0, sizeof(trial));
        goto done;
    }
    if (!ok) trial.failure = "sensor or Wi-Fi unavailable";
    else if (current >= 0) trial.failure = "not discharging";
    else if (enabled != trial_save[trial.phase]) trial.failure = "driver state mismatch";
    if (trial.failure) goto done;
    trial_window *w = &trial.windows[trial.phase];
    if (!w->n) {
        w->first_rx = rx;
        w->first_tx = tx;
    }
    if (rx < w->first_rx || tx < w->first_tx) {
        trial.failure = "network counters reset";
        goto done;
    }
    w->rx = rx - w->first_rx;
    w->tx = tx - w->first_tx;
    w->current[w->n++] = current;
    if (w->n == TRIAL_SAMPLES) {
        ++trial.phase;
        trial.next = now + 19900;
    } else {
        trial.next = now + 4900;
    }
done:
    pthread_mutex_unlock(&lock);
}
