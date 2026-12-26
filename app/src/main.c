#include "app.h"
#include "key_input.h"
#include "link_settings.h"
#include "secure_usb.h"
#include "mdns.h"
#include "net_info.h"
#include "power_manager.h"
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
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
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
    if (data->state == LV_INDEV_STATE_PRESSED)
        power_manager_notify_input();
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

static int run_ui(const char *touch_path, const char *root, int http_port)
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

    /* The HTTP server comes up with the app, before the UI is interactive.
     * The settings drawer can keep it switched off between launches; the
     * default is on (see link_settings.c). */
    link_settings_init();
    updates_backend_boot();
    servers_configure(link_settings_enabled(LINK_HTTP));
    servers_start(root, http_port);
#ifdef DISC_USB
    secure_usb_enable(link_settings_enabled(LINK_USB) && link_settings_enabled(LINK_HTTP));
#endif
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
    power_manager_init();
    key_input_open();
    screen_control_init();

    bool was_screen_off = screen_control_is_off();
    uint32_t previous = monotonic_ms();
    while (!app_exiting() && fbdev_is_ready()) {
        uint32_t now = monotonic_ms();
        uint32_t elapsed = now - previous;
        previous = now;
        power_manager_note_loop_iteration();

        key_input_poll();
        radio_ui_poll();

        bool off = screen_control_is_off();
        if (!off && power_manager_idle_ms() >= 60000U) {
            /* Auto-sleep the screen after 1 minute without input (same as lock key). */
            screen_control_toggle();
            off = screen_control_is_off();
        }
        if (was_screen_off && !off) {
            /* Just woke up: refresh all visible widgets once immediately. */
            lv_tick_inc(elapsed);
            power_manager_notify_input();
            status_bar_force_update();
            ui_on_wake();
            lv_refr_now(NULL);
        }
        was_screen_off = off;

        uint32_t delay;
        if (off) {
            /* Panel is off: skip LVGL timers, status bar, speed and QR redraws. */
            delay = power_manager_next_timeout(false);
        } else {
            lv_tick_inc(elapsed);
            status_bar_update();
            ui_poll(elapsed);
            uint32_t lv_next = lv_timer_handler();
            bool active_anim = ui_has_active_work();
            uint32_t pm_next = power_manager_next_timeout(active_anim);
            delay = active_anim ? LV_MIN(pm_next, lv_next) : pm_next;
            if (delay < 5)
                delay = 5;
        }

        /* Never sleep past an active Wi-Fi helper timeout. */
        uint32_t radio_timeout = radio_ui_next_timeout_ms();
        if (radio_timeout < delay)
            delay = radio_timeout;

        // fbdev_flush already waits for vsync. Include that time in the budget.
        uint32_t spent = monotonic_ms() - now;
        if (spent < delay) {
            int wait_ms = (int)(delay - spent);
            struct pollfd fds[2];
            nfds_t nfds = 0;
            int kfd = key_input_fd();
            if (kfd >= 0) {
                fds[nfds].fd = kfd;
                fds[nfds].events = POLLIN;
                fds[nfds].revents = 0;
                ++nfds;
            }
            int rfd = radio_ui_fd();
            if (rfd >= 0) {
                fds[nfds].fd = rfd;
                fds[nfds].events = POLLIN;
                fds[nfds].revents = 0;
                ++nfds;
            }
            if (nfds > 0) {
                int ready = poll(fds, nfds, wait_ms);
                if (ready > 0)
                    power_manager_note_wakeup();
            } else {
                usleep((useconds_t)wait_ms * 1000u);
            }
        }
    }
    result = fbdev_is_ready() ? 0 : -1;

cleanup:
    screen_control_wake();
    radio_ui_close();
    key_input_close();
    ui_destroy();
    mdns_stop();
#ifdef DISC_USB
    secure_usb_enable(false);
#endif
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

#ifdef DISC_USB
#ifndef _WIN32
static bool copy_file_simple(const char *src, const char *dst, mode_t mode)
{
    int in = open(src, O_RDONLY);
    if (in < 0)
        return false;
    int out = open(dst, O_CREAT | O_TRUNC | O_WRONLY, mode);
    if (out < 0) {
        close(in);
        return false;
    }
    char buf[16384];
    ssize_t n;
    bool ok = true;
    while ((n = read(in, buf, sizeof(buf))) > 0) {
        ssize_t off = 0;
        while (off < n) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w <= 0) {
                ok = false;
                break;
            }
            off += w;
        }
        if (!ok)
            break;
    }
    if (n < 0)
        ok = false;
    close(in);
    if (close(out) != 0)
        ok = false;
    return ok;
}

static void maybe_reexec_from_tmp(char **argv)
{
    if (getenv("DISC_HOST_IN_TMP"))
        return;
    char exe[PATH_MAX];
    ssize_t len = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
    if (len <= 0)
        return;
    exe[len] = '\0';
    if (strncmp(exe, "/tmp/sdcard/", 12) != 0)
        return;

    char *slash = strrchr(exe, '/');
    if (!slash)
        return;
    *slash = '\0';

    const char *run_dir = "/tmp/fiio-disc-host-run";
    (void)mkdir(run_dir, 0755);

    const char *files[] = {
        "fiio-disc-host",
        "disc-demo.sh",
        "libdisc_hw.so.1",
        "libtinyalsa.so.1",
    };
    for (size_t i = 0; i < sizeof(files) / sizeof(files[0]); ++i) {
        char src[PATH_MAX + 64], dst[128];
        snprintf(src, sizeof(src), "%s/%s", exe, files[i]);
        snprintf(dst, sizeof(dst), "%s/%s", run_dir, files[i]);
        mode_t mode = (i < 2) ? 0755 : 0644;
        if (access(src, R_OK) == 0) {
            if (!copy_file_simple(src, dst, mode) && i == 0)
                return;
        }
    }

    char new_exe[128];
    snprintf(new_exe, sizeof(new_exe), "%s/fiio-disc-host", run_dir);
    setenv("DISC_HOST_IN_TMP", "1", 1);
    if (chdir("/tmp") != 0) {
        unsetenv("DISC_HOST_IN_TMP");
        return;
    }
    execv(new_exe, argv);
    unsetenv("DISC_HOST_IN_TMP");
}
#endif
#endif

int main(int argc, char **argv)
{
#ifdef DISC_USB
    if (argc == 2 && !strcmp(argv[1], "--usb-receiver")) {
        char token[65] = {0};
        if (read(STDIN_FILENO, token, 64) != 64) return 1;
        return usb_receiver(token);
    }
    if (argc == 3 && !strcmp(argv[1], "--usb-mtp")) {
        return usb_mtp_receiver(argv[2]);
    }
#ifndef _WIN32
    maybe_reexec_from_tmp(argv);
#endif
#endif
    static const struct option options[] = {
        {"touch", required_argument, NULL, 't'},
        {"root", required_argument, NULL, 'r'},
        {"http-port", required_argument, NULL, 'p'},
        {"help", no_argument, NULL, 'h'},
        {0}
    };
    const char *touch_path = NULL;
    const char *root = APP_SHARE_ROOT;
    int http_port = DEFAULT_HTTP_PORT;
    const char *env;

    /* Environment defaults first; explicit options win. */
    if ((env = getenv("HOST_ROOT")) && *env)
        root = env;
    if ((env = getenv("HOST_HTTP_PORT")) && *env) {
        int value = atoi(env);
        if (value > 0 && value <= 65535)
            http_port = value;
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
        case 'h':
            puts("Usage: fiio-disc-host [--touch /dev/input/eventN] [--root PATH]\n"
                 "                          [--http-port N]");
            return EXIT_SUCCESS;
        default:
            goto invalid;
        }
    }
    if (optind != argc)
        goto invalid;

    if (http_port <= 0 || http_port > 65535)
        http_port = DEFAULT_HTTP_PORT;

    struct sigaction action = {.sa_handler = request_exit};
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGINT, &action, NULL) < 0 || sigaction(SIGTERM, &action, NULL) < 0) {
        perror("sigaction");
        return EXIT_FAILURE;
    }
    /* Client disconnects must not kill the server threads. */
    signal(SIGPIPE, SIG_IGN);

    return run_ui(touch_path, root, http_port) == 0 ? EXIT_SUCCESS : EXIT_FAILURE;

invalid:
    fputs("Usage: fiio-disc-host [--touch /dev/input/eventN] [--root PATH]\n"
          "                          [--http-port N]\n", stderr);
    return 2;
}