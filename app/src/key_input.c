#include "key_input.h"

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "disc_hw.h"
#include "power_manager.h"
#include "screen_control.h"
#include "ui.h"

#define POWER_KEY_DEBOUNCE_MS 200u

static int key_fd = -1;
static uint64_t last_power_press_ms;

static uint64_t key_monotonic_ms(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)(now.tv_nsec / 1000000L);
}

bool key_input_open(void)
{
    key_fd = disc_hw_keys_open();
    return key_fd >= 0;
}

void key_input_close(void)
{
    if (key_fd < 0)
        return;
    close(key_fd);
    key_fd = -1;
}

int key_input_fd(void)
{
    return key_fd;
}

void key_input_poll(void)
{
    if (key_fd < 0)
        return;
    for (unsigned int count = 0; count < 32; ++count) {
        unsigned int code;
        int value;
        int result = disc_hw_keys_read(key_fd, &code, &value);
        if (result != 1) {
            if (result != -EAGAIN && result != -EINTR) {
                key_input_close();
                break;
            }
            break;
        }
        disc_hw_key key = disc_hw_key_from_code(code);
        if (value != 1)
            continue;
#ifdef DISC_USB
        ui_wake_idle_wifi();
#endif
        if (key == DISC_HW_KEY_POWER) {
            uint64_t now = key_monotonic_ms();
            if (last_power_press_ms != 0 && now - last_power_press_ms < POWER_KEY_DEBOUNCE_MS)
                continue;
            last_power_press_ms = now;
            power_manager_notify_input();
            screen_control_toggle();
            continue;
        }
        if (code == 251 || key == DISC_HW_KEY_VOLUME_UP)
            ui_key(-1);
        else if (code == 252 || key == DISC_HW_KEY_VOLUME_DOWN)
            ui_key(1);
        else if (code == 250 || key == DISC_HW_KEY_PLAY)
            ui_key(0);
        else
            power_manager_notify_input();
    }
}
