#!/usr/bin/env bash
# Host regression test for screen brightness control (screen_control.c) with a
# fake disc_hw backlight/panel. Covers the real hardware contract used by the
# drawer brightness arc: read current brightness, reject 0, clamp 100, never
# touch the panel while asleep, keep the last confirmed value on errors and
# restore the chosen brightness after sleep/wake.
set -u
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/fiio-screen-test.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/disc_hw.h" <<'HEADER'
#ifndef DISC_HW_H
#define DISC_HW_H
int disc_hw_backlight_get(unsigned int *percent);
int disc_hw_backlight_set(unsigned int percent);
int disc_hw_screen_set(unsigned int brightness_percent);
int disc_hw_touch_set_awake(int awake);
#endif
HEADER

cat > "$TMP/test_screen_control.c" <<'SOURCE'
#include "screen_control.h"

#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

static unsigned int hw_brightness;
static int get_error, set_error, screen_error, touch_error;
static int set_calls, screen_calls, touch_calls;
static bool power_screen = true;

int disc_hw_backlight_get(unsigned int *percent)
{
    if (get_error)
        return get_error;
    *percent = hw_brightness;
    return 0;
}

int disc_hw_backlight_set(unsigned int percent)
{
    ++set_calls;
    if (percent > 100)
        return -EINVAL;
    if (set_error)
        return set_error;
    hw_brightness = percent;
    return 0;
}

int disc_hw_screen_set(unsigned int brightness_percent)
{
    ++screen_calls;
    if (brightness_percent > 100)
        return -EINVAL;
    if (screen_error)
        return screen_error;
    hw_brightness = brightness_percent;
    return 0;
}

int disc_hw_touch_set_awake(int awake)
{
    (void)awake;
    ++touch_calls;
    return touch_error;
}

void power_manager_set_screen(bool enabled)
{
    power_screen = enabled;
}

static int passed, failed;

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (ok)
        ++passed;
    else
        ++failed;
}

static int run_zero_init(void)
{
    hw_brightness = 0;
    power_screen = true;
    screen_control_init();
    expect(screen_control_is_off(), "init with hardware 0 starts asleep");
    expect(!power_screen, "power manager sees the panel off");
    unsigned int percent = 55;
    expect(!screen_control_get_brightness(&percent), "brightness read refuses sleeping panel");
    expect(percent == 55, "failed read leaves caller value untouched");
    int calls = set_calls;
    expect(screen_control_set_brightness(40) == -EPERM, "brightness set refuses sleeping panel");
    expect(set_calls == calls && hw_brightness == 0, "sleeping panel is not woken by brightness set");
    return failed ? 1 : 0;
}

static int run_lifecycle(void)
{
    hw_brightness = 60;
    power_screen = false;
    screen_control_init();
    expect(!screen_control_is_off(), "init with lit panel stays awake");
    expect(power_screen, "power manager sees the panel on");

    unsigned int percent = 0;
    expect(screen_control_get_brightness(&percent) && percent == 60,
           "reads real hardware brightness on open");

    get_error = -EIO;
    percent = 77;
    expect(!screen_control_get_brightness(&percent), "read error is reported");
    expect(percent == 77, "read error does not modify the output");
    get_error = 0;

    int calls = set_calls;
    expect(screen_control_set_brightness(0) == -EINVAL, "zero is reserved for sleep");
    expect(set_calls == calls && hw_brightness == 60, "zero never reaches the backlight");
    expect(screen_control_set_brightness(150) == 0 && hw_brightness == 100,
           "values above 100 clamp to 100%");
    expect(screen_control_get_brightness(&percent) && percent == 100,
           "readback reports clamped maximum");
    expect(screen_control_set_brightness(37) == 0 && hw_brightness == 37,
           "selected brightness applies immediately");
    expect(screen_control_get_brightness(&percent) && percent == 37,
           "selected brightness reads back");

    set_error = -EIO;
    calls = set_calls;
    expect(screen_control_set_brightness(80) == -EIO, "backlight write error is propagated");
    expect(set_calls == calls + 1 && hw_brightness == 37,
           "failed write leaves hardware and confirmed value intact");
    expect(screen_control_get_brightness(&percent) && percent == 37,
           "readback after failed write still reports old value");
    set_error = 0;

    screen_control_toggle();
    expect(screen_control_is_off() && hw_brightness == 0,
           "sleep turns backlight off and marks panel asleep");
    expect(!screen_control_get_brightness(&percent), "sleeping panel cannot be read");
    calls = set_calls;
    expect(screen_control_set_brightness(55) == -EPERM, "set during sleep returns error");
    expect(set_calls == calls && hw_brightness == 0,
           "set during sleep does not call backlight setter or wake panel");

    screen_control_toggle();
    expect(!screen_control_is_off() && hw_brightness == 37,
           "wake restores the chosen brightness, not the default");
    expect(power_screen, "power manager sees the panel on after wake");

    touch_error = -EIO;
    calls = screen_calls;
    screen_control_toggle();
    expect(!screen_control_is_off() && hw_brightness == 37 && screen_calls == calls,
           "touch sleep failure keeps the panel awake");
    touch_error = 0;

    screen_error = -EIO;
    screen_control_toggle();
    expect(!screen_control_is_off() && hw_brightness == 37,
           "panel sleep failure restores touch and stays awake");
    screen_error = 0;

    expect(screen_control_set_brightness(1) == 0 && hw_brightness == 1,
           "minimum nonzero brightness is accepted");
    screen_control_toggle();
    screen_control_toggle();
    expect(!screen_control_is_off() && hw_brightness == 1,
           "minimum brightness survives sleep/wake");
    return failed ? 1 : 0;
}

int main(int argc, char **argv)
{
    if (argc > 1 && !strcmp(argv[1], "zero"))
        return run_zero_init();
    return run_lifecycle();
}
SOURCE

"${CC:-gcc}" -std=gnu11 -Wall -Wextra -Werror -I"$TMP" -I"$ROOT/app/src" \
    "$ROOT/app/src/screen_control.c" "$TMP/test_screen_control.c" -o "$TMP/test_screen_control" || exit 1
echo "screen_control lifecycle:"
"$TMP/test_screen_control" || exit 1
echo "screen_control zero-init:"
"$TMP/test_screen_control" zero || exit 1
echo "screen_control tests passed"
