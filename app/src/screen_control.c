#include "screen_control.h"

#include <stdio.h>
#include <string.h>

#include "disc_hw.h"
#include "power_manager.h"

#define SCREEN_DEFAULT_BRIGHTNESS 60

static bool screen_off;
static unsigned int wake_brightness = SCREEN_DEFAULT_BRIGHTNESS;

void screen_control_init(void)
{
    // 背光是 0 说明接管硬件时屏幕就是灭的，第一次按键先用来亮屏。
    unsigned int percent;
    if (disc_hw_backlight_get(&percent) != 0)
        return;
    if (percent > 0)
        wake_brightness = percent;
    else
        screen_off = true;
    power_manager_set_screen(!screen_off);
}

bool screen_control_is_off(void)
{
    return screen_off;
}

// 熄屏先休眠触摸再关背光和 LCD，触摸没停就不要把屏幕关掉。
static void screen_sleep(void)
{
    unsigned int percent;
    if (disc_hw_backlight_get(&percent) == 0 && percent > 0)
        wake_brightness = percent;

    int touch_result = disc_hw_touch_set_awake(0);
    if (touch_result != 0) {
        fprintf(stderr, "Cannot sleep touch: %s\n", strerror(-touch_result));
        return;
    }

    int result = disc_hw_screen_set(0);
    if (result != 0) {
        fprintf(stderr, "Cannot turn screen off: %s\n", strerror(-result));
        disc_hw_touch_set_awake(1);
        return;
    }
    screen_off = true;
    power_manager_set_screen(false);
}

void screen_control_wake(void)
{
    if (!screen_off)
        return;

    // 唤醒顺序与熄屏相反，屏幕亮起来就恢复刷新，触摸失败只影响操作。
    int result = disc_hw_screen_set(wake_brightness);
    if (result != 0) {
        fprintf(stderr, "Cannot turn screen on: %s\n", strerror(-result));
        return;
    }
    screen_off = false;
    power_manager_set_screen(true);

    int touch_result = disc_hw_touch_set_awake(1);
    if (touch_result != 0)
        fprintf(stderr, "Cannot wake touch: %s\n", strerror(-touch_result));
}

void screen_control_toggle(void)
{
    if (screen_off)
        screen_control_wake();
    else
        screen_sleep();
}
