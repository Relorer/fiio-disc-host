#include "screen_control.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#include "disc_hw.h"
#include "power_manager.h"

#define SCREEN_DEFAULT_BRIGHTNESS 60
#define SCREEN_LCD_DEVICE "/dev/lcd_st77916"
#define SCREEN_LCD_SLEEP_CMD _IO(0xEF, 1)
#define SCREEN_SLEEP_RETRY_DELAY_MS 30

static bool screen_off;
static unsigned int wake_brightness = SCREEN_DEFAULT_BRIGHTNESS;

static bool valid_brightness(unsigned int percent)
{
    return percent >= SCREEN_BRIGHTNESS_MIN && percent <= SCREEN_BRIGHTNESS_MAX;
}

static void sleep_ms(unsigned int ms)
{
    struct timespec req = {
        .tv_sec = (time_t)(ms / 1000u),
        .tv_nsec = (long)((ms % 1000u) * 1000000L),
    };
    while (nanosleep(&req, &req) < 0 && errno == EINTR)
        ;
}

static void lcd_sleep_retry(void)
{
    sleep_ms(SCREEN_SLEEP_RETRY_DELAY_MS);
    int fd = open(SCREEN_LCD_DEVICE, O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        fprintf(stderr, "Cannot open %s for sleep retry: %s\n",
                SCREEN_LCD_DEVICE, strerror(errno));
        return;
    }
    if (ioctl(fd, SCREEN_LCD_SLEEP_CMD, 0) < 0) {
        fprintf(stderr, "Cannot retry LCD sleep on %s: %s\n",
                SCREEN_LCD_DEVICE, strerror(errno));
    }
    close(fd);
}

void screen_control_init(void)
{
    // 背光是 0 说明接管硬件时屏幕就是灭的，第一次按键先用来亮屏。
    unsigned int percent;
    if (disc_hw_backlight_get(&percent) != 0)
        return;
    if (percent > 0) {
        if (percent > SCREEN_BRIGHTNESS_MAX)
            percent = SCREEN_BRIGHTNESS_MAX;
        wake_brightness = percent;
    } else {
        screen_off = true;
    }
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
    lcd_sleep_retry();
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

bool screen_control_get_brightness(unsigned int *percent)
{
    if (!percent || screen_off)
        return false;
    unsigned int value;
    if (disc_hw_backlight_get(&value) != 0 || !valid_brightness(value))
        return false;
    *percent = value;
    wake_brightness = value;
    return true;
}

// Brightness only changes the lit backlight. Never touch the panel while it is
// asleep: 0 is reserved for sleep and waking is owned by screen_control_wake().
int screen_control_set_brightness(unsigned int percent)
{
    if (percent < SCREEN_BRIGHTNESS_MIN)
        return -EINVAL;
    if (percent > SCREEN_BRIGHTNESS_MAX)
        percent = SCREEN_BRIGHTNESS_MAX;
    if (screen_off)
        return -EPERM;

    int result = disc_hw_backlight_set(percent);
    if (result != 0)
        return result < 0 ? result : -EIO;
    wake_brightness = percent;
    return 0;
}
