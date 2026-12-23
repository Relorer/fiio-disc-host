#include "app.h"
#include "key_input.h"
#include "link_settings.h"
#include "mdns.h"
#include "net_info.h"
#include "radio_ui.h"
#include "screen_control.h"
#include "servers.h"
#include "status_bar.h"
#include "ui.h"
#include "updates_backend.h"
#include "disc_hw.h"
#include "lvgl/lvgl.h"
#include "fbdev.h"
#include "evdev.h"

#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <glob.h>
#include <limits.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#define SCREEN_SIZE 360
#define TOUCH_NAME "cst816t"

static lv_color_t pixels[SCREEN_SIZE * SCREEN_SIZE];

static void request_exit(int signal_number)
{
    (void)signal_number;
    app_request_exit();
}

static bool open_touch(const char *path)
{
    if (path)
        return evdev_set_file(path);

    glob_t devices = {0};
    bool opened = false;
    if (glob("/dev/input/event*", 0, NULL, &devices) == 0) {
        for (size_t i = 0; i < devices.gl_pathc; ++i) {
            char name[64] = {0};
            int fd = open(devices.gl_pathv[i], O_RDONLY | O_CLOEXEC);
            if (fd < 0)
                continue;
            int result = ioctl(fd, EVIOCGNAME(sizeof(name) - 1), name);
            close(fd);
            if (result > 0 && strcmp(name, TOUCH_NAME) == 0) {
                opened = evdev_set_file(devices.gl_pathv[i]);
                break;
            }
        }
    }
    globfree(&devices);
    return opened;
}

static uint32_t monotonic_ms(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint32_t)((uint64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000);
}

static void read_touch(lv_indev_drv_t *driver, lv_indev_data_t *data)
{
    data->continue_reading = evdev_read(driver, data);
    ui_handle_touch(driver, data);
}

/* mDNS callbacks: the current address/interface and the live HTTP port. */
static bool mdns_get_address(char *ip, size_t ip_size, char *iface, size_t iface_size)
{
    return net_info_ipv4(ip, ip_size, iface, iface_size);
}

static int mdns_get_http_port(void)
{
    return servers_http_port();
}

static int run_ui(const char *touch_path, const char *root, int http_port, int ftp_port)
{
    int result = -1;
    struct fb_var_screeninfo original;
    int framebuffer = open("/dev/fb0", O_RDWR | O_CLOEXEC);
    if (framebuffer < 0) {
        perror("open /dev/fb0");
        return -1;
    }
    if (ioctl(framebuffer, FBIOGET_VSCREENINFO, &original) < 0) {
        perror("FBIOGET_VSCREENINFO");
        close(framebuffer);
        return -1;
    }
    if (original.xres != SCREEN_SIZE || original.yres != SCREEN_SIZE ||
        original.bits_per_pixel != 32 || original.yres_virtual < 2 * SCREEN_SIZE) {
        fprintf(stderr, "Expected a 360x360 32-bit framebuffer with two pages\n");
        close(framebuffer);
        return -1;
    }
    if (!open_touch(touch_path)) {
        fprintf(stderr, "Cannot open touch device: %s\n", touch_path ? touch_path : TOUCH_NAME);
        close(framebuffer);
        return -1;
    }

    /* The file servers come up with the app, before the UI is interactive.
     * The settings drawer can keep any transport switched off between
     * launches; each transport has its own default (see link_settings.c). */
    link_settings_init();
    updates_backend_boot();
    servers_configure(link_settings_enabled(LINK_HTTP), link_settings_enabled(LINK_FTP),
                      link_settings_enabled(LINK_SMB), link_settings_enabled(LINK_SFTP));
    servers_start(root, http_port, ftp_port);
    /* Announce the HTTP service on the LAN (Bonjour/mDNS). The responder
     * always registers its callbacks so the settings drawer can switch it
     * back on; when the user keeps it off it is stopped again right away. */
    mdns_start(mdns_get_address, mdns_get_http_port);
    mdns_set_enabled(link_settings_enabled(LINK_MDNS));

    lv_init();
    fbdev_init();
    if (!fbdev_is_ready()) {
        fprintf(stderr, "Framebuffer page flipping is unavailable\n");
        goto cleanup;
    }

    lv_disp_draw_buf_t buffer;
    lv_disp_draw_buf_init(&buffer, pixels, NULL, SCREEN_SIZE * SCREEN_SIZE);
    lv_disp_drv_t display;
    lv_disp_drv_init(&display);
    display.draw_buf = &buffer;
    display.flush_cb = fbdev_flush;
    display.hor_res = SCREEN_SIZE;
    display.ver_res = SCREEN_SIZE;
    display.rotated = LV_DISP_ROT_180;
    display.sw_rotate = 1;
    lv_disp_t *lcd = lv_disp_drv_register(&display);
    if (!lcd)
        goto cleanup;

    lv_indev_drv_t touch;
    lv_indev_drv_init(&touch);
    touch.type = LV_INDEV_TYPE_POINTER;
    touch.read_cb = read_touch;
    if (!lv_indev_drv_register(&touch))
        goto cleanup;

    ui_configure_pointer(lcd, &touch);
    ui_create();
    lv_refr_now(NULL);
    key_input_open();
    screen_control_init();

    uint32_t previous = monotonic_ms();
    while (!app_exiting() && fbdev_is_ready()) {
        uint32_t now = monotonic_ms();
        uint32_t elapsed = now - previous;
        previous = now;
        lv_tick_inc(elapsed);
        key_input_poll();
        status_bar_update();
        radio_ui_poll();
        ui_poll(elapsed);
        /* Keep LVGL idle while the panel is off; transfers continue. */
        uint32_t delay = 5;
        if (!screen_control_is_off()) {
            uint32_t next = lv_timer_handler();
            delay = LV_MIN(delay, next);
        }
        // fbdev_flush already waits for vsync. Include that time in the budget.
        uint32_t spent = monotonic_ms() - now;
        if (spent < delay)
            usleep((delay - spent) * 1000);
    }
    result = fbdev_is_ready() ? 0 : -1;

cleanup:
    screen_control_wake();
    radio_ui_close();
    key_input_close();
    ui_destroy();
    mdns_stop();
    servers_stop();
    evdev_close();
    fbdev_exit();
    if (ioctl(framebuffer, FBIOPAN_DISPLAY, &original) < 0) {
        perror("restore framebuffer page");
        result = -1;
    }
    close(framebuffer);
    return result;
}

int main(int argc, char **argv)
{
    static const struct option options[] = {
        {"touch", required_argument, NULL, 't'},
        {"root", required_argument, NULL, 'r'},
        {"http-port", required_argument, NULL, 'p'},
        {"ftp-port", required_argument, NULL, 'f'},
        {"help", no_argument, NULL, 'h'},
        {0}
    };
    const char *touch_path = NULL;
    const char *root = APP_SHARE_ROOT;
    int http_port = DEFAULT_HTTP_PORT;
    int ftp_port = DEFAULT_FTP_PORT;
    const char *env;

    /* Environment defaults first; explicit options win. */
    if ((env = getenv("TRANSMITTER_ROOT")) && *env)
        root = env;
    if ((env = getenv("TRANSMITTER_HTTP_PORT")) && *env) {
        int value = atoi(env);
        if (value > 0 && value <= 65535)
            http_port = value;
    }
    if ((env = getenv("TRANSMITTER_FTP_PORT")) && *env) {
        int value = atoi(env);
        if (value > 0 && value <= 65535)
            ftp_port = value;
    }

    int option;
    while ((option = getopt_long(argc, argv, "", options, NULL)) != -1) {
        switch (option) {
        case 't':
            touch_path = optarg;
            break;
        case 'r':
            root = optarg;
            break;
        case 'p':
            http_port = atoi(optarg);
            break;
        case 'f':
            ftp_port = atoi(optarg);
            break;
        case 'h':
            puts("Usage: fiio-disc-transmitter [--touch /dev/input/eventN] [--root PATH]\n"
                 "                          [--http-port N] [--ftp-port N]");
            return EXIT_SUCCESS;
        default:
            goto invalid;
        }
    }
    if (optind != argc)
        goto invalid;

    if (http_port <= 0 || http_port > 65535)
        http_port = DEFAULT_HTTP_PORT;
    if (ftp_port <= 0 || ftp_port > 65535)
        ftp_port = DEFAULT_FTP_PORT;

    struct sigaction action = {.sa_handler = request_exit};
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGINT, &action, NULL) < 0 || sigaction(SIGTERM, &action, NULL) < 0) {
        perror("sigaction");
        return EXIT_FAILURE;
    }
    /* Client disconnects must not kill the server threads. */
    signal(SIGPIPE, SIG_IGN);

    return run_ui(touch_path, root, http_port, ftp_port) == 0 ? EXIT_SUCCESS : EXIT_FAILURE;

invalid:
    fputs("Usage: fiio-disc-transmitter [--touch /dev/input/eventN] [--root PATH]\n"
          "                          [--http-port N] [--ftp-port N]\n", stderr);
    return 2;
}