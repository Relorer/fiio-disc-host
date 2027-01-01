#ifndef FIO_DISC_HOST_POWER_MANAGER_H
#define FIO_DISC_HOST_POWER_MANAGER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Power state machine for fiio-disc-host.
 *
 * ACTIVE:    user interacted recently while the screen is on.
 * IDLE:      screen is on, no input for POWER_IDLE_AFTER_MS.
 * STREAMING: screen is off, HTTP requests/transfers are active or recent.
 * STANDBY:   screen is off, no active transfers; main loop blocks until event. */
typedef enum {
    POWER_ACTIVE = 0,
    POWER_IDLE,
    POWER_STREAMING,
    POWER_STANDBY,
} power_state_t;

/* User-selectable Wi-Fi/power profile (default: POWER_MODE_BALANCED). */
typedef enum {
    POWER_MODE_PERFORMANCE = 0,
    POWER_MODE_BALANCED,
    POWER_MODE_ECO,
} power_mode_t;

typedef struct {
    unsigned wifi_minutes, off_minutes;
    bool wifi_due, off_due;
} network_policy;

/* Start timestamp for the network idle countdown. While running on external
 * power (or on the first sample after it is removed) the countdown starts
 * fresh from now; otherwise it counts from the last network activity. */
static inline uint64_t network_anchor_ms(uint64_t now, uint64_t last_network_ms,
                                         bool was_external, bool external)
{
    return (external || was_external) ? now : last_network_ms;
}

/* Both deadlines are measured from the same last activity timestamp. */
static inline network_policy network_deadlines(unsigned wifi, unsigned off, uint64_t elapsed_ms)
{
    network_policy policy = {wifi, off, wifi && elapsed_ms >= wifi * 60000ULL,
                              off && elapsed_ms >= off * 60000ULL};
    return policy;
}

typedef bool (*network_idle_wifi_raise_fn)(void);

/* Raises only an interface suspended by idle. USB suspension and the paired
 * USB auto-off setting block restoration; the idle flag is cleared only
 * after a successful raise so a failed attempt is retried on the next tick. */
static inline bool network_idle_wifi_restore(bool *idle_suspended, bool usb_suspended,
                                             bool usb_paired, bool usb_wifi_off,
                                             network_idle_wifi_raise_fn raise)
{
    if (!idle_suspended || !*idle_suspended || usb_suspended ||
        (usb_paired && usb_wifi_off))
        return false;
    if (!raise || !raise())
        return false;
    *idle_suspended = false;
    return true;
}

network_policy power_network_policy(void);
bool power_network_save(unsigned wifi, unsigned off);
void power_network_activity(void);
int power_activity_writer(void);
void power_manager_init(void);
void power_manager_shutdown(void);
bool power_debug_json(char *out, size_t capacity);
void power_manager_set_mode(power_mode_t mode);
power_mode_t power_manager_mode(void);

void power_manager_notify_input(void);
void power_manager_notify_transfer(void);
void power_manager_set_screen(bool enabled);
void power_manager_transfer_begin(void);
void power_manager_transfer_end(void);
int power_manager_active_transfers(void);

power_state_t power_manager_state(void);
const char *power_manager_state_name(power_state_t state);

/* Recommended wait timeout (ms) for the main loop poll(). */
uint32_t power_manager_next_timeout(bool has_animation);

/* Milliseconds elapsed since the last touch/key input. */
uint32_t power_manager_idle_ms(void);

/* Diagnostics counters (in-memory only, no disk writes). */
void power_manager_note_loop_iteration(void);
void power_manager_note_wakeup(void);
uint64_t power_manager_loop_iterations(void);
uint64_t power_manager_wakeups(void);

#endif
