#include "app.h"
#include "key_input.h"
#include "link_settings.h"
#include "http_server.h"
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

/* Exported by the Disc SDK's evdev.c, shared with the LVGL reader. */
extern int evdev_fd;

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
    static bool was_pressed;
    data->continue_reading = evdev_read(driver, data);
    bool pressed = data->state == LV_INDEV_STATE_PRESSED;
    if (pressed || was_pressed)
        power_manager_notify_input();
    was_pressed = pressed;
    ui_handle_touch(driver, data);
}

/* mDNS callbacks: the current address/interface and the live HTTP port. */
static bool mdns_get_address(char *ip, size_t ip_size, char *iface, size_t iface_size)
{
    servers_status s;
    servers_get_status(&s);
    return s.http_running && net_info_ipv4(ip, ip_size, iface, iface_size);
}

static int mdns_get_http_port(void)
{
    return servers_http_port();
}

static int run_ui(const char *touch_path, const char *root, int http_port)
{
    bool shutdown_due = false;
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
#ifdef DISC_USB
    int usb_fd = secure_usb_events_init();
    bool usb_changed = false;
#endif
    power_manager_init();
    link_settings_init();
    updates_backend_boot();
    updates_backend_models_set_swap_gate(http_server_models_swap_lock,
                                         http_server_models_swap_unlock);
    /* Finish or roll back a model package swap interrupted by a crash before
     * any HTTP request can observe the half-published tree. */
    updates_backend_models_recover();
    servers_configure(link_settings_enabled(LINK_HTTP));
    servers_start(root, http_port);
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

    bool poll_touch = evdev_fd >= 0;
    bool was_screen_off = screen_control_is_off();
#ifdef DISC_USB
    uint32_t policy_check = 0;
    bool off_due_pending = false;
    bool can_poweroff = geteuid() == 0 && access("/sbin/poweroff", X_OK) == 0;
#endif
    uint32_t previous = monotonic_ms();
    while (!app_exiting() && fbdev_is_ready()) {
        uint32_t now = monotonic_ms();
        uint32_t elapsed = now - previous;
        previous = now;
        power_manager_note_loop_iteration();

        key_input_poll();
        radio_ui_poll();
#ifdef DISC_USB
        /* Cable removal must restore networking even while the panel sleeps. */
        bool watch_usb = ui_poll_usb_wifi(now, usb_changed, usb_fd >= 0);
        usb_changed = false;
        if (!policy_check || now - policy_check >= 1000) {
            policy_check = now;
            network_policy policy = power_network_policy();
            ui_network_idle(policy.wifi_due);
            /* Rechecked after touch handling below before an irreversible exit. */
            off_due_pending = policy.off_due && can_poweroff;
        }
#endif

        bool off = screen_control_is_off();
        if (!off && power_manager_idle_ms() >= 60000U) {
            /* Auto-sleep the screen after 1 minute without input (same as lock key). */
            screen_control_toggle();
            off = screen_control_is_off();
        }
        if (was_screen_off && !off) {
            /* Just woke up: refresh all visible widgets once immediately. */
            power_manager_notify_input();
            status_bar_force_update();
            ui_on_wake();
            lv_refr_now(NULL);
        }
        was_screen_off = off;

        bool wait_touch = false;
        uint32_t delay;
        if (off) {
            /* Panel is off: skip LVGL timers, status bar, speed and QR redraws. */
            delay = power_manager_next_timeout(false);
        } else {
            lv_tick_inc(elapsed);
            status_bar_update();
            ui_poll(elapsed);
            uint32_t lv_next = lv_timer_handler();
#ifdef DISC_USB
            if (off_due_pending && poll_touch) {
                /* Process an already pending touch before deciding to power off. */
                struct pollfd pending = {.fd = evdev_fd, .events = POLLIN};
                int ready = poll(&pending, 1, 0);
                if (ready > 0 && (pending.revents & (POLLERR | POLLHUP | POLLNVAL))) {
                    poll_touch = false;
                } else if (ready > 0 && (pending.revents & POLLIN)) {
                    lv_timer_ready(touch.read_timer);
                    lv_timer_handler();
                }
            }
#endif
            bool active_anim = ui_has_active_work();
            uint32_t pm_next = power_manager_next_timeout(active_anim);
            delay = active_anim ? LV_MIN(pm_next, lv_next) : pm_next;
            /* Keep normal frame timing during gestures and redraws. */
            wait_touch = poll_touch && !active_anim && power_manager_idle_ms() >= 1000;
            if (wait_touch)
                delay = 250;
            if (delay < 5)
                delay = 5;
        }
#ifdef DISC_USB
        if (off_due_pending) {
            network_policy latest = power_network_policy();
            if (latest.off_due && can_poweroff) {
                shutdown_due = true;
                break;
            }
            off_due_pending = false;
            ui_network_idle(latest.wifi_due);
        }
        if (watch_usb && delay > 500) delay = 500;
        /* Network activity and unplug wake the radio from any screen state. */
        uint32_t policy_elapsed = now - policy_check;
        uint32_t policy_wait = policy_elapsed >= 1000 ? 0 : 1000 - policy_elapsed;
        if (delay > policy_wait) delay = policy_wait;
#endif
        /* Never sleep past an active Wi-Fi helper timeout. */
        uint32_t radio_timeout = radio_ui_next_timeout_ms();
        if (radio_timeout < delay)
            delay = radio_timeout;

        // fbdev_flush already waits for vsync. Include that time in the budget.
        uint32_t spent = monotonic_ms() - now;
        if (spent < delay) {
            int wait_ms = (int)(delay - spent);
            struct pollfd fds[4];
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
#ifdef DISC_USB
            nfds_t usb_index = nfds;
            if (usb_fd >= 0)
                fds[nfds++] = (struct pollfd){.fd = usb_fd, .events = POLLIN};
#endif
            nfds_t touch_index = nfds;
            if (wait_touch)
                fds[nfds++] = (struct pollfd){.fd = evdev_fd, .events = POLLIN};
            if (nfds > 0) {
                int ready = poll(fds, nfds, wait_ms);
                if (ready > 0) {
                    power_manager_note_wakeup();
#ifdef DISC_USB
                    if (usb_fd >= 0 && fds[usb_index].revents) {
                        char events[64];
                        if (read(usb_fd, events, sizeof(events)) > 0) usb_changed = true;
                        else if (fds[usb_index].revents & (POLLERR | POLLHUP | POLLNVAL))
                            usb_fd = -1;
                    }
#endif
                    if (touch_index < nfds && fds[touch_index].revents) {
                        if (fds[touch_index].revents & (POLLERR | POLLHUP | POLLNVAL))
                            poll_touch = false;
                        else
                            lv_timer_ready(touch.read_timer);
                    }
                }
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
    servers_stop();
    power_manager_shutdown();
    evdev_close();
    fbdev_exit();
    if (ioctl(framebuffer, FBIOPAN_DISPLAY, &original) < 0) {
        perror("restore framebuffer page");
        result = -1;
    }
    close(framebuffer);
    if (shutdown_due) {
        sync();
        execl("/sbin/poweroff", "poweroff", (char *)NULL);
        perror("poweroff");
        return -1;
    }
    return result;
}

int main(int argc, char **argv)
{
#ifdef DISC_USB
    if ((argc == 2 || (argc == 3 && !strcmp(argv[2], "--notify"))) &&
        !strcmp(argv[1], "--usb-receiver")) {
        char token[65] = {0};
        if (read(STDIN_FILENO, token, 64) != 64) return 1;
        return usb_receiver(token, argc == 3 ? 4 : -1);
    }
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