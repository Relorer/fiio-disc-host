#include "power_manager.h"
#include "app.h"
#ifdef DISC_USB
#include "secure_usb.h"
#endif
#include <sys/stat.h>
#include <fcntl.h>
#include <errno.h>

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <string.h>
#include <stdarg.h>
#ifdef __linux__
#include <sys/resource.h>
#include <dirent.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <linux/wireless.h>
#endif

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
static bool wifi_stopping;
static pthread_cond_t wifi_done = PTHREAD_COND_INITIALIZER;
static int wifi_error;
static bool wifi_wext;
static uint64_t wifi_verify_ms;
static int wifi_original = -1;
static bool wifi_changed;
static bool wifi_ps_applied;
static bool wifi_ps_enabled;
static bool wifi_ps_desired;
static bool wifi_ps_applying;
static uint64_t wifi_retry_ms;

static uint64_t monotonic_ms64(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)(now.tv_nsec / 1000000L);
}

/* Callers may sample the clock just before a worker updates the timestamp. */
static bool recent_transfer_locked(uint64_t now)
{
    return last_transfer_ms && (now < last_transfer_ms ||
                                now - last_transfer_ms < POWER_STREAM_TAIL_MS);
}

#ifdef DISC_WIFI_TRIAL
#include "wifi_trial.inc"
#endif

static bool desired_wifi_ps_locked(uint64_t now)
{
    if (current_mode == POWER_MODE_PERFORMANCE)
        return false;
    if (current_mode == POWER_MODE_ECO)
        return true;
    /* Let the radio sleep on a static screen too. Keep it responsive
     * during interaction and across short gaps in a transfer. */
    if (screen_enabled && (now < last_input_ms || now - last_input_ms < POWER_IDLE_AFTER_MS))
        return false;
    if (active_transfers > 0)
        return false;
    if (recent_transfer_locked(now))
        return false;
#ifdef DISC_WIFI_TRIAL
    if (!screen_enabled && trial_active()) return trial_save[trial.phase];
#endif
    return true;
}

#ifndef _WIN32
static const char *iw_path(void)
{
    static const char *paths[] = {"/usr/sbin/iw", "/sbin/iw", "/usr/bin/iw", "/bin/iw"};
    for (size_t i = 0; i < sizeof(paths) / sizeof(paths[0]); ++i)
        if (!access(paths[i], X_OK)) return paths[i];
    return NULL;
}
#endif

#ifdef __linux__
/* Use a fresh request for SET: GET can return driver-specific timeout flags
 * which must not be sent back when toggling only the power-save switch. */
static int wext_read(int fd, bool *enabled)
{
    struct iwreq req = {0};
    strcpy(req.ifr_name, "wlan0");
    if (ioctl(fd, SIOCGIWPOWER, &req) < 0) return errno;
    *enabled = !req.u.power.disabled;
    return 0;
}

#ifdef DISC_WIFI_TRIAL
static bool trial_read(int *current, bool *enabled, unsigned long long *rx, unsigned long long *tx)
{
    FILE *f = fopen("/sys/class/power_supply/cw221X-bat/current_now", "r");
    if (!f) return false;
    bool ok = fscanf(f, "%d", current) == 1;
    fclose(f);
    if (!ok) return false;
    f = fopen("/sys/class/net/wlan0/operstate", "r");
    if (!f) return false;
    char state[16];
    ok = fscanf(f, "%15s", state) == 1 && !strcmp(state, "up");
    fclose(f);
    if (!ok) return false;
    f = fopen("/sys/class/net/wlan0/statistics/rx_bytes", "r");
    if (!f) return false;
    ok = fscanf(f, "%llu", rx) == 1;
    fclose(f);
    if (!ok) return false;
    f = fopen("/sys/class/net/wlan0/statistics/tx_bytes", "r");
    if (!f) return false;
    ok = fscanf(f, "%llu", tx) == 1;
    fclose(f);
    if (!ok) return false;
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return false;
    ok = wext_read(fd, enabled) == 0;
    close(fd);
    return ok;
}

#endif

static int wext_apply(bool target, int *original, bool *changed)
{
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return errno;
    bool current;
    int err = wext_read(fd, &current);
    if (!err && *original < 0) *original = current;
    if (!err && current != target) {
        struct iwreq req = {0};
        strcpy(req.ifr_name, "wlan0");
        req.u.power.flags = IW_POWER_ON;
        req.u.power.disabled = !target;
        if (ioctl(fd, SIOCSIWPOWER, &req) < 0) {
            err = errno;
        } else {
            *changed = true;
            err = wext_read(fd, &current);
            if (!err && current != target) err = EIO;
        }
    }
    close(fd);
    return err;
}
#endif

/* Only the executor touches the driver. Other callers can publish a new
 * target while an ioctl or iw is running without blocking the UI lock. */
static void sync_wifi_power_save(uint64_t now)
{
#ifdef _WIN32
    (void)now;
#else
    pthread_mutex_lock(&lock);
    bool desired = desired_wifi_ps_locked(now);
    if (desired != wifi_ps_desired) wifi_retry_ms = 0;
    wifi_ps_desired = desired;
    if (wifi_stopping || wifi_ps_applying || now < wifi_retry_ms) {
        pthread_mutex_unlock(&lock);
        return;
    }
    wifi_ps_applying = true;
    while (!wifi_stopping) {
        bool target = wifi_ps_desired;
        if (wifi_ps_applied && wifi_ps_enabled == target &&
            (!wifi_wext || now < wifi_verify_ms)) break;
        int original = wifi_original;
        bool changed = wifi_changed;
        pthread_mutex_unlock(&lock);

        const char *iw = iw_path();
        int err = ENOSYS;
        if (iw) {
            char cmd[96];
            snprintf(cmd, sizeof(cmd), "%s dev wlan0 set power_save %s >/dev/null 2>&1",
                     iw, target ? "on" : "off");
            err = system(cmd) == 0 ? 0 : EIO;
        }
#ifdef __linux__
        else {
            err = wext_apply(target, &original, &changed);
        }
#endif
        pthread_mutex_lock(&lock);
        wifi_original = original;
        wifi_changed = changed;
        wifi_wext = !iw;
        wifi_error = err;
        wifi_ps_applied = !err;
        wifi_retry_ms = 0;
        now = monotonic_ms64();
        if (!err) {
            wifi_ps_enabled = target;
            /* Association changes can reset the driver's power setting. */
            wifi_verify_ms = now + 60000u;
        } else if (wifi_ps_desired == target) {
            wifi_retry_ms = now + 30000u;
        }
        if (wifi_ps_desired == target) break;
    }
    wifi_ps_applying = false;
    if (wifi_stopping) pthread_cond_broadcast(&wifi_done);
    pthread_mutex_unlock(&lock);
#endif
}

void power_manager_shutdown(void)
{
    pthread_mutex_lock(&lock);
    wifi_stopping = true;
    while (wifi_ps_applying) pthread_cond_wait(&wifi_done, &lock);
#ifdef __linux__
    int original = wifi_original;
    bool changed = wifi_changed;
#endif
    pthread_mutex_unlock(&lock);
#ifdef __linux__
    if (changed && original >= 0) {
        int err = wext_apply(original != 0, &original, &changed);
        if (err) fprintf(stderr, "Cannot restore WLAN power save: %s\n", strerror(err));
    }
#endif
}

static power_state_t compute_state_locked(uint64_t now)
{
    if (!screen_enabled) {
        if (active_transfers > 0 || recent_transfer_locked(now))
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
    wifi_stopping = false;
    wifi_original = -1;
    wifi_changed = wifi_wext = false;
    wifi_error = 0;
    wifi_verify_ms = 0;
    wifi_retry_ms = 0;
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
    bool wake = current_mode == POWER_MODE_BALANCED && wifi_ps_desired;
    pthread_mutex_unlock(&lock);
    if (wake) sync_wifi_power_save(now);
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
    if (current_mode == POWER_MODE_BALANCED && active_transfers == 1)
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
#ifdef DISC_WIFI_TRIAL
    trial_tick(now, trial_read);
#endif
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

/* Read only the fixed sensor list, only on request. Do not hold the power
 * lock across driver calls or disturb the network inactivity deadlines. */
static bool debug_append(char **out, size_t *left, const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(*out, *left, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= *left) return false;
    *left -= n;
    *out += n;
    return true;
}

static bool debug_sensor(char **out, size_t *left, const char *name,
                         const char *path, bool numeric)
{
    char value[192] = {0};
    FILE *f = fopen(path, "r");
    if (f) {
        if (!fgets(value, sizeof(value), f)) value[0] = 0;
        fclose(f);
    }
    value[strcspn(value, "\r\n")] = 0;
    if (numeric && value[0]) {
        char *end;
        long long v = strtoll(value, &end, 10);
        if (end != value && !*end)
            return debug_append(out, left, ",\"%s\":%lld", name, v);
    } else if (value[0] && !numeric) {
        for (char *p = value; *p; ++p)
            if (*p < 32 || *p > 126 || *p == '"' || *p == '\\') *p = '_';
        return debug_append(out, left, ",\"%s\":\"%s\"", name, value);
    }
    return debug_append(out, left, ",\"%s\":null", name);
}

#ifdef __linux__
/* Fields 14 and 15 of procfs stat. The comm in parentheses may itself
 * contain spaces or parentheses. Skip workers which exited during sampling. */
static bool debug_tasks(char **out, size_t *left)
{
    DIR *dir = opendir("/proc/self/task");
    if (!dir) return debug_append(out, left, ",\"threads\":null");
    bool ok = debug_append(out, left, ",\"ticksHz\":%ld,\"threads\":[", sysconf(_SC_CLK_TCK));
    int count = 0;
    struct dirent *entry;
    while (ok && count < 48 && (entry = readdir(dir))) {
        char *end;
        long tid = strtol(entry->d_name, &end, 10);
        if (tid <= 0 || *end) continue;
        char path[80], line[768];
        snprintf(path, sizeof(path), "/proc/self/task/%ld/stat", tid);
        FILE *f = fopen(path, "r");
        if (!f) continue;
        bool got = fgets(line, sizeof(line), f) != NULL;
        fclose(f);
        if (!got) continue;
        char *name = strchr(line, '(');
        char *tail = strrchr(line, ')');
        if (!name || !tail || tail <= name) continue;
        *tail = 0;
        ++name;
        for (char *p = name; *p; ++p)
            if (*p < 32 || *p > 126 || *p == '"' || *p == '\\') *p = '_';
        unsigned long long user, system;
        char state;
        if (sscanf(tail + 1, " %c %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %llu %llu",
                   &state, &user, &system) != 3) continue;
        ok = debug_append(out, left,
            "%s{\"tid\":%ld,\"name\":\"%.15s\",\"state\":\"%c\",\"user\":%llu,\"sys\":%llu",
            count++ ? "," : "", tid, tid == getpid() ? "ui" : name, state, user, system);
        snprintf(path, sizeof(path), "/proc/self/task/%ld/schedstat", tid);
        f = fopen(path, "r");
        if (f) {
            unsigned long long runtime;
            if (ok && fscanf(f, "%llu", &runtime) == 1)
                ok = debug_append(out, left, ",\"runNs\":%llu", runtime);
            fclose(f);
        }
        ok = ok && debug_append(out, left, "}");
    }
    closedir(dir);
    return ok && debug_append(out, left, "]");
}

static bool debug_kernel(char **out, size_t *left)
{
    /* WEXT is optional. Unknown is distinct from a driver reporting off. */
    const char *save = "null";
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd >= 0) {
        bool enabled;
        if (!wext_read(fd, &enabled)) save = enabled ? "true" : "false";
        close(fd);
    }
    if (!debug_append(out, left, ",\"wifiSaveWext\":%s,\"iwFound\":%s", save,
                      iw_path() ? "true" : "false")) return false;
    FILE *f = fopen("/proc/stat", "r");
    if (f) {
        unsigned long long u, n, s, idle, wait, irq, soft, steal;
        int got = fscanf(f, "cpu %llu %llu %llu %llu %llu %llu %llu %llu",
                         &u, &n, &s, &idle, &wait, &irq, &soft, &steal);
        fclose(f);
        if (got == 8 && !debug_append(out, left,
                ",\"systemTicks\":%llu,\"idleTicks\":%llu,\"ioWaitTicks\":%llu",
                u+n+s+idle+wait+irq+soft+steal, idle, wait)) return false;
    }
    return debug_tasks(out, left);
}
#endif

#ifdef DISC_WIFI_TRIAL
static bool trial_json(char **out, size_t *left)
{
    const char *status = trial.failure ? trial.failure : trial.phase == TRIAL_PHASES ?
                         "complete" : trial.started ? "running" : "waiting";
    if (!debug_append(out, left, ",\"wifiTrial\":{\"status\":\"%s\",\"windows\":[", status))
        return false;
    for (unsigned i = 0; i < TRIAL_PHASES; ++i) {
        const trial_window *w = &trial.windows[i];
        if (!debug_append(out, left, "%s{\"save\":%s,\"rx\":%llu,\"tx\":%llu,\"currentRaw\":[",
                          i ? "," : "", trial_save[i] ? "true" : "false", w->rx, w->tx))
            return false;
        for (unsigned j = 0; j < w->n; ++j)
            if (!debug_append(out, left, "%s%d", j ? "," : "", w->current[j])) return false;
        if (!debug_append(out, left, "]}")) return false;
    }
    return debug_append(out, left, "]}");
}
#endif

bool power_debug_json(char *out, size_t capacity)
{
    pthread_mutex_lock(&lock);
    uint64_t now = monotonic_ms64();
    bool ok = debug_append(&out, &capacity,
        "{\"monotonicMs\":%llu,\"state\":\"%s\",\"screenOn\":%s,"
        "\"loopIterations\":%llu,\"wakeups\":%llu,\"httpTransfers\":%d,"
        "\"wifiSaveRequested\":%s,\"wifiSaveLastApplied\":%s,\"iwRetryPending\":%s,"
        "\"wifiBackend\":\"%s\",\"wifiErrno\":%d,\"wifiOriginal\":%s",
        (unsigned long long)now, power_manager_state_name(compute_state_locked(now)),
        screen_enabled ? "true" : "false", (unsigned long long)loop_iterations,
        (unsigned long long)wakeups, active_transfers,
        wifi_ps_desired ? "true" : "false",
        !wifi_ps_applied ? "null" : wifi_ps_enabled ? "true" : "false",
        wifi_retry_ms > now ? "true" : "false",
        wifi_wext ? "wext" : wifi_ps_applied || wifi_error ? "iw" : "none", wifi_error,
        wifi_original < 0 ? "null" : wifi_original ? "true" : "false");
#ifdef DISC_WIFI_TRIAL
    if (ok) ok = trial_json(&out, &capacity);
#endif
    pthread_mutex_unlock(&lock);
    if (!ok) return false;
#ifdef __linux__
    if (!debug_kernel(&out, &capacity)) return false;
    char driver[256];
    ssize_t len = readlink("/sys/class/net/wlan0/device/driver", driver, sizeof(driver)-1);
    if (len > 0) {
        driver[len] = 0;
        const char *base = strrchr(driver, '/');
        base = base ? base + 1 : driver;
        if (strspn(base, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.:") == strlen(base)
            && !debug_append(&out, &capacity, ",\"wifiDriver\":\"%.64s\"", base)) return false;
    }
    for (int i = 0; i < 4; ++i) {
        char path[128], key[32];
        snprintf(path, sizeof(path), "/sys/devices/system/cpu/cpu0/cpuidle/state%d/name", i);
        if (access(path, R_OK)) continue;
        snprintf(key, sizeof(key), "idle%dName", i);
        if (!debug_sensor(&out, &capacity, key, path, false)) return false;
        snprintf(path, sizeof(path), "/sys/devices/system/cpu/cpu0/cpuidle/state%d/time", i);
        snprintf(key, sizeof(key), "idle%dTimeUs", i);
        if (!debug_sensor(&out, &capacity, key, path, true)) return false;
    }
    struct rusage r;
    if (!getrusage(RUSAGE_SELF, &r)) {
        long long us = (long long)r.ru_utime.tv_sec * 1000000 + r.ru_utime.tv_usec
                     + (long long)r.ru_stime.tv_sec * 1000000 + r.ru_stime.tv_usec;
        if (!debug_append(&out, &capacity, ",\"hostCpuUs\":%lld,\"voluntarySwitches\":%ld",
                          us, r.ru_nvcsw)) return false;
    }
#endif
#define BAT "/sys/class/power_supply/cw221X-bat/"
#define CPU "/sys/devices/system/cpu/cpu0/cpufreq/"
#define WLAN "/sys/class/net/wlan0/"
    static const struct { const char *key, *path; bool numeric; } fields[] = {
        {"batteryPercent", BAT "capacity", true},
        {"currentNowRaw", BAT "current_now", true},
        {"voltageNowRaw", BAT "voltage_now", true},
        {"batteryTempRaw", BAT "temp", true},
        {"cpuKHz", CPU "scaling_cur_freq", true},
        {"minKHz", CPU "scaling_min_freq", true},
        {"maxKHz", CPU "scaling_max_freq", true},
        {"governor", CPU "scaling_governor", false},
        {"governors", CPU "scaling_available_governors", false},
        {"frequenciesKHz", CPU "scaling_available_frequencies", false},
        {"wifiState", WLAN "operstate", false},
        {"rxBytes", WLAN "statistics/rx_bytes", true},
        {"txBytes", WLAN "statistics/tx_bytes", true},
        {"rxPackets", WLAN "statistics/rx_packets", true},
        {"txPackets", WLAN "statistics/tx_packets", true},
    };
#undef BAT
#undef CPU
#undef WLAN
    for (size_t i = 0; i < sizeof(fields)/sizeof(fields[0]); ++i)
        if (!debug_sensor(&out, &capacity, fields[i].key, fields[i].path, fields[i].numeric))
            return false;
    /* Cumulative counters include time between requests, unlike the
     * instantaneous frequency sampled while serving this response. */
    FILE *stats = fopen("/sys/devices/system/cpu/cpu0/cpufreq/stats/time_in_state", "r");
    if (stats) {
        unsigned khz;
        unsigned long long ticks;
        ok = debug_append(&out, &capacity, ",\"cpuTimeInState\":[");
        for (int i = 0; ok && i < 32 && fscanf(stats, "%u %llu", &khz, &ticks) == 2; ++i)
            ok = debug_append(&out, &capacity, "%s[%u,%llu]", i ? "," : "", khz, ticks);
        fclose(stats);
        if (!ok || !debug_append(&out, &capacity, "]")) return false;
    }
    for (int i = 0; i < 4; ++i) {
        char key[32], path[96];
        snprintf(key, sizeof(key), "thermal%dType", i);
        snprintf(path, sizeof(path), "/sys/class/thermal/thermal_zone%d/type", i);
        if (!debug_sensor(&out, &capacity, key, path, false)) return false;
        snprintf(key, sizeof(key), "thermal%dRaw", i);
        snprintf(path, sizeof(path), "/sys/class/thermal/thermal_zone%d/temp", i);
        if (!debug_sensor(&out, &capacity, key, path, true)) return false;
    }
    return debug_append(&out, &capacity, "}");
}
