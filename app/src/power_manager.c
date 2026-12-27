#include "power_manager.h"
#include "app.h"
#ifdef DISC_USB
#include "secure_usb.h"
#endif
#include <sys/stat.h>
#include <fcntl.h>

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
static bool wifi_ps_supported = true;
static bool wifi_ps_applied;
static bool wifi_ps_enabled;
static bool wifi_ps_desired;
static bool wifi_ps_applying;

static uint64_t monotonic_ms64(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)(now.tv_nsec / 1000000L);
}

static bool desired_wifi_ps_locked(uint64_t now)
{
    if (current_mode == POWER_MODE_PERFORMANCE)
        return false;
    if (current_mode == POWER_MODE_ECO)
        return true;
    /* Balanced: keep Wi-Fi awake while screen is on, during active transfers,
     * and during the short idle grace window after the last transfer so short
     * polling/metadata requests never thrash `iw` off/on twice per request. */
    if (screen_enabled)
        return false;
    if (active_transfers > 0)
        return false;
    if (last_transfer_ms > 0 && now - last_transfer_ms < POWER_STREAM_TAIL_MS)
        return false;
    return true;
}

/* Single-executor sync: callers update state under `lock`, then call this.
 * Only one thread invokes `iw` at a time and loops if `wifi_ps_desired`
 * changed while the command was running. */
static void sync_wifi_power_save(uint64_t now)
{
#ifdef _WIN32
    (void)now;
#else
    pthread_mutex_lock(&lock);
    wifi_ps_desired = desired_wifi_ps_locked(now);
    if (!wifi_ps_supported || wifi_ps_applying) {
        pthread_mutex_unlock(&lock);
        return;
    }
    wifi_ps_applying = true;
    for (;;) {
        bool target = wifi_ps_desired;
        if (!wifi_ps_supported || (wifi_ps_applied && wifi_ps_enabled == target))
            break;
        pthread_mutex_unlock(&lock);

        if (access("/usr/sbin/iw", X_OK) != 0 && access("/sbin/iw", X_OK) != 0) {
            pthread_mutex_lock(&lock);
            wifi_ps_supported = false;
            break;
        }
        const char *cmd = target
            ? "iw dev wlan0 set power_save on >/dev/null 2>&1"
            : "iw dev wlan0 set power_save off >/dev/null 2>&1";
        int rc = system(cmd);

        pthread_mutex_lock(&lock);
        if (rc == 0) {
            wifi_ps_applied = true;
            wifi_ps_enabled = target;
        } else {
            /* Command failed: stop retrying until next explicit state change. */
            wifi_ps_applied = false;
            break;
        }
        /* Loop only if another caller flipped desired state during `system()`. */
        if (wifi_ps_desired == target)
            break;
    }
    wifi_ps_applying = false;
    pthread_mutex_unlock(&lock);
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

/* Independent from screen idle and from the HTTP worker counter. System
 * polls keep a worker busy briefly but must not hold the radio awake. */
#define IDLE_FILE APP_DATA_ROOT "/network_idle"
static uint64_t last_network_ms;
static unsigned wifi_minutes = 30, off_minutes = 60;
#ifdef __linux__
static int activity_pipe[2] = {-1, -1};
#endif

int power_activity_writer(void)
{
#ifdef __linux__
    pthread_mutex_lock(&lock);
    if (activity_pipe[0] < 0 && pipe2(activity_pipe, O_NONBLOCK | O_CLOEXEC))
        activity_pipe[0] = activity_pipe[1] = -1;
    int fd = activity_pipe[1];
    pthread_mutex_unlock(&lock);
    return fd;
#else
    return -1;
#endif
}

void power_network_activity(void)
{
    pthread_mutex_lock(&lock);
    last_network_ms = monotonic_ms64();
    pthread_mutex_unlock(&lock);
}

static bool valid_intervals(unsigned wifi, unsigned off)
{
    return wifi <= 1440 && off <= 1440 && (!wifi || !off || wifi < off);
}

bool power_network_save(unsigned wifi, unsigned off)
{
    if (!valid_intervals(wifi, off)) return false;
    pthread_mutex_lock(&lock);
#ifndef _WIN32
    mkdir(APP_DATA_ROOT, 0755);
    FILE *f = fopen(IDLE_FILE ".new", "w");
    bool ok = f && fprintf(f, "%u %u\n", wifi, off) > 0;
    if (f && fclose(f)) ok = false;
    if (!ok || rename(IDLE_FILE ".new", IDLE_FILE)) {
        pthread_mutex_unlock(&lock);
        return false;
    }
#endif
    wifi_minutes = wifi;
    off_minutes = off;
    last_network_ms = monotonic_ms64();
    pthread_mutex_unlock(&lock);
    return true;
}

network_policy power_network_policy(void)
{
    pthread_mutex_lock(&lock);
    uint64_t now = monotonic_ms64();
#ifdef __linux__
    char data[256];
    if (activity_pipe[0] >= 0 && read(activity_pipe[0], data, sizeof(data)) > 0)
        last_network_ms = now;
#endif
#ifdef DISC_USB
    static time_t last_usb;
    struct stat usb;
    if (stat(USB_TRANSFER_FLAG, &usb) == 0 && usb.st_mtime != last_usb) {
        last_usb = usb.st_mtime;
        last_network_ms = now;
    }
#endif
    network_policy policy = network_deadlines(wifi_minutes, off_minutes, now - last_network_ms);
    pthread_mutex_unlock(&lock);
    return policy;
}

void power_manager_init(void)
{
    uint64_t now = monotonic_ms64();
    pthread_mutex_lock(&lock);
    last_network_ms = now;
    FILE *settings = fopen(IDLE_FILE, "r");
    if (settings) {
        unsigned wifi, off;
        if (fscanf(settings, "%u %u", &wifi, &off) == 2 && valid_intervals(wifi, off)) {
            wifi_minutes = wifi;
            off_minutes = off;
        }
        fclose(settings);
    }
    screen_enabled = true;
    active_transfers = 0;
    last_input_ms = now;
    last_transfer_ms = 0;
    loop_iterations = 0;
    wakeups = 0;
    wifi_ps_supported = true;
    wifi_ps_applied = false;
    wifi_ps_enabled = false;
    wifi_ps_desired = false;
    wifi_ps_applying = false;
    pthread_mutex_unlock(&lock);
}

void power_manager_set_mode(power_mode_t mode)
{
    uint64_t now = monotonic_ms64();
    bool changed = false;
    pthread_mutex_lock(&lock);
    if (current_mode != mode) {
        current_mode = mode;
        changed = true;
    }
    pthread_mutex_unlock(&lock);
    if (changed)
        sync_wifi_power_save(now);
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
    pthread_mutex_lock(&lock);
    screen_enabled = enabled;
    if (enabled)
        last_input_ms = now;
    pthread_mutex_unlock(&lock);
    sync_wifi_power_save(now);
}

void power_manager_transfer_begin(void)
{
    uint64_t now = monotonic_ms64();
    bool need_wake = false;
    pthread_mutex_lock(&lock);
    ++active_transfers;
    last_transfer_ms = now;
    if (current_mode == POWER_MODE_BALANCED && active_transfers == 1 && !screen_enabled)
        need_wake = true;
    pthread_mutex_unlock(&lock);
    if (need_wake)
        sync_wifi_power_save(now);
}

void power_manager_transfer_end(void)
{
    uint64_t now = monotonic_ms64();
    pthread_mutex_lock(&lock);
    if (active_transfers > 0)
        --active_transfers;
    last_transfer_ms = now;
    pthread_mutex_unlock(&lock);
    /* Re-enabling power save is deferred until POWER_STREAM_TAIL_MS elapses
     * (checked by power_manager_next_timeout) to avoid thrashing `iw`. */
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
    pthread_mutex_lock(&lock);
    uint64_t last = last_input_ms;
    pthread_mutex_unlock(&lock);
    if (last == 0 || now <= last)
        return 0;
    uint64_t diff = now - last;
    return diff > UINT32_MAX ? UINT32_MAX : (uint32_t)diff;
}

uint32_t power_manager_next_timeout(bool has_animation)
{
    uint64_t now = monotonic_ms64();
    sync_wifi_power_save(now);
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
