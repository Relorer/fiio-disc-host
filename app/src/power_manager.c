#include "power_manager.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#ifndef _WIN32
#include <unistd.h>
#endif

#define POWER_IDLE_AFTER_MS 10000u
#define POWER_STREAM_TAIL_MS 5000u

/* Adaptive loop intervals (milliseconds). */
#define DELAY_ACTIVE_ANIM_MS 16u
#define DELAY_ACTIVE_MS 20u
#define DELAY_IDLE_MS 100u
#define DELAY_STREAMING_MS 500u
#define DELAY_STANDBY_MS 5000u
#define DELAY_ECO_IDLE_MS 250u

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static power_mode_t current_mode = POWER_MODE_BALANCED;
static bool screen_enabled = true;
static int active_transfers;
static uint64_t last_input_ms;
static uint64_t last_transfer_ms;
static uint64_t loop_iterations;
static uint64_t wakeups;
static bool wifi_ps_applied;
static bool wifi_ps_enabled;

static uint64_t monotonic_ms64(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)(now.tv_nsec / 1000000L);
}

static void apply_wifi_power_save(bool enable)
{
#ifdef _WIN32
    (void)enable;
#else
    if (wifi_ps_applied && wifi_ps_enabled == enable)
        return;
    /* Best-effort toggle using iw if firmware ships it; silently ignored when
     * unsupported so nothing ever blocks or prints errors on stock firmware. */
    if (access("/usr/sbin/iw", X_OK) == 0 || access("/sbin/iw", X_OK) == 0) {
        const char *cmd = enable
            ? "iw dev wlan0 set power_save on >/dev/null 2>&1"
            : "iw dev wlan0 set power_save off >/dev/null 2>&1";
        int rc = system(cmd);
        (void)rc;
    }
    wifi_ps_applied = true;
    wifi_ps_enabled = enable;
#endif
}

static power_state_t compute_state_locked(uint64_t now)
{
    if (!screen_enabled) {
        if (active_transfers > 0 ||
            (last_transfer_ms > 0 && now - last_transfer_ms < POWER_STREAM_TAIL_MS))
            return POWER_STREAMING;
        return POWER_STANDBY;
    }
    if (last_input_ms == 0 || now - last_input_ms < POWER_IDLE_AFTER_MS)
        return POWER_ACTIVE;
    return POWER_IDLE;
}

void power_manager_init(void)
{
    uint64_t now = monotonic_ms64();
    pthread_mutex_lock(&lock);
    screen_enabled = true;
    active_transfers = 0;
    last_input_ms = now;
    last_transfer_ms = 0;
    loop_iterations = 0;
    wakeups = 0;
    wifi_ps_applied = false;
    pthread_mutex_unlock(&lock);
}

void power_manager_set_mode(power_mode_t mode)
{
    bool ps = false;
    bool change = false;
    pthread_mutex_lock(&lock);
    if (current_mode != mode) {
        current_mode = mode;
        change = true;
        if (mode == POWER_MODE_PERFORMANCE)
            ps = false;
        else if (mode == POWER_MODE_ECO)
            ps = true;
        else
            ps = !screen_enabled && active_transfers == 0;
    }
    pthread_mutex_unlock(&lock);
    if (change)
        apply_wifi_power_save(ps);
}

power_mode_t power_manager_mode(void)
{
    pthread_mutex_lock(&lock);
    power_mode_t mode = current_mode;
    pthread_mutex_unlock(&lock);
    return mode;
}

void power_manager_notify_input(void)
{
    uint64_t now = monotonic_ms64();
    pthread_mutex_lock(&lock);
    last_input_ms = now;
    pthread_mutex_unlock(&lock);
}

void power_manager_notify_transfer(void)
{
    uint64_t now = monotonic_ms64();
    pthread_mutex_lock(&lock);
    last_transfer_ms = now;
    pthread_mutex_unlock(&lock);
}

void power_manager_set_screen(bool enabled)
{
    uint64_t now = monotonic_ms64();
    bool update_ps = false;
    bool ps = false;
    pthread_mutex_lock(&lock);
    screen_enabled = enabled;
    if (enabled)
        last_input_ms = now;
    if (current_mode == POWER_MODE_BALANCED) {
        update_ps = true;
        ps = !enabled && active_transfers == 0;
    }
    pthread_mutex_unlock(&lock);
    if (update_ps)
        apply_wifi_power_save(ps);
}

void power_manager_transfer_begin(void)
{
    uint64_t now = monotonic_ms64();
    bool update_ps = false;
    pthread_mutex_lock(&lock);
    ++active_transfers;
    last_transfer_ms = now;
    if (current_mode == POWER_MODE_BALANCED && active_transfers == 1)
        update_ps = true;
    pthread_mutex_unlock(&lock);
    if (update_ps)
        apply_wifi_power_save(false);
}

void power_manager_transfer_end(void)
{
    uint64_t now = monotonic_ms64();
    bool update_ps = false;
    bool ps = false;
    pthread_mutex_lock(&lock);
    if (active_transfers > 0)
        --active_transfers;
    last_transfer_ms = now;
    if (current_mode == POWER_MODE_BALANCED && active_transfers == 0 && !screen_enabled) {
        update_ps = true;
        ps = true;
    }
    pthread_mutex_unlock(&lock);
    if (update_ps)
        apply_wifi_power_save(ps);
}

int power_manager_active_transfers(void)
{
    pthread_mutex_lock(&lock);
    int count = active_transfers;
    pthread_mutex_unlock(&lock);
    return count;
}

power_state_t power_manager_state(void)
{
    uint64_t now = monotonic_ms64();
    pthread_mutex_lock(&lock);
    power_state_t state = compute_state_locked(now);
    pthread_mutex_unlock(&lock);
    return state;
}

const char *power_manager_state_name(power_state_t state)
{
    switch (state) {
    case POWER_ACTIVE:    return "active";
    case POWER_IDLE:      return "idle";
    case POWER_STREAMING: return "streaming";
    case POWER_STANDBY:   return "standby";
    default:              return "unknown";
    }
}

uint32_t power_manager_idle_ms(void)
{
    uint64_t now = monotonic_ms64();
    if (last_input_ms == 0 || now <= last_input_ms)
        return 0;
    uint64_t diff = now - last_input_ms;
    return diff > UINT32_MAX ? UINT32_MAX : (uint32_t)diff;
}

uint32_t power_manager_next_timeout(bool has_animation)
{
    uint64_t now = monotonic_ms64();
    pthread_mutex_lock(&lock);
    power_state_t state = compute_state_locked(now);
    power_mode_t mode = current_mode;
    pthread_mutex_unlock(&lock);

    switch (state) {
    case POWER_ACTIVE:
        return has_animation ? DELAY_ACTIVE_ANIM_MS : DELAY_ACTIVE_MS;
    case POWER_IDLE:
        if (has_animation)
            return DELAY_ACTIVE_ANIM_MS;
        return mode == POWER_MODE_ECO ? DELAY_ECO_IDLE_MS : DELAY_IDLE_MS;
    case POWER_STREAMING:
        return DELAY_STREAMING_MS;
    case POWER_STANDBY:
        return mode == POWER_MODE_ECO ? DELAY_STANDBY_MS * 2u : DELAY_STANDBY_MS;
    default:
        return DELAY_IDLE_MS;
    }
}

void power_manager_note_loop_iteration(void)
{
    pthread_mutex_lock(&lock);
    ++loop_iterations;
    pthread_mutex_unlock(&lock);
}

void power_manager_note_wakeup(void)
{
    pthread_mutex_lock(&lock);
    ++wakeups;
    pthread_mutex_unlock(&lock);
}

uint64_t power_manager_loop_iterations(void)
{
    pthread_mutex_lock(&lock);
    uint64_t value = loop_iterations;
    pthread_mutex_unlock(&lock);
    return value;
}

uint64_t power_manager_wakeups(void)
{
    pthread_mutex_lock(&lock);
    uint64_t value = wakeups;
    pthread_mutex_unlock(&lock);
    return value;
}
