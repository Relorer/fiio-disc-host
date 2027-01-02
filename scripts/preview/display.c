#include "app.h"
#include "ui.h"
#include "status_bar.h"
#include "link_settings.h"
#include "radio_ui.h"
#include "servers.h"
#include "net_info.h"
#include "transfer_stats.h"
#include "pathutil.h"
#include "power_manager.h"
#include "screen_control.h"
#include "secure_usb.h"
#include "updates_backend.h"
#include "disc_hw.h"
#include <errno.h>
#include <stdio.h>
#include <string.h>

#define EXPORT __declspec(dllexport)
enum { SIDE = 360 };

/* ---- disc_hw stub: fake backlight/panel state for the preview ---- */
static unsigned int stub_brightness = 60;
static int stub_backlight_get_error;
static int stub_backlight_set_error;

int disc_hw_backlight_get(unsigned int *percent)
{
    if (stub_backlight_get_error)
        return stub_backlight_get_error;
    if (!percent)
        return -EINVAL;
    *percent = stub_brightness;
    return 0;
}

int disc_hw_backlight_set(unsigned int percent)
{
    if (percent > 100)
        return -EINVAL;
    if (stub_backlight_set_error)
        return stub_backlight_set_error;
    stub_brightness = percent;
    return 0;
}

int disc_hw_screen_set(unsigned int brightness_percent)
{
    if (brightness_percent > 100)
        return -EINVAL;
    if (stub_backlight_set_error)
        return stub_backlight_set_error;
    stub_brightness = brightness_percent;
    return 0;
}

int disc_hw_touch_set_awake(int awake)
{
    (void)awake;
    return 0;
}

EXPORT void preview_set_brightness(int percent)
{
    if (percent >= 0 && percent <= 100)
        stub_brightness = (unsigned int)percent;
}

EXPORT int preview_brightness(void)
{
    return (int)stub_brightness;
}

EXPORT void preview_brightness_error(int get_error, int set_error)
{
    stub_backlight_get_error = get_error;
    stub_backlight_set_error = set_error;
}

EXPORT int preview_screen_off(void)
{
    return screen_control_is_off() ? 1 : 0;
}

EXPORT void preview_screen_toggle(void)
{
    screen_control_toggle();
}
static lv_color_t pixels[SIDE * SIDE], buffer[SIDE * SIDE];
static lv_indev_data_t mouse;
static bool dirty;

/* ---- radio_ui stubs: the preview has no Wi-Fi helper ---- */
bool radio_ui_linked(void) { return true; }
bool radio_ui_connecting(void) { return false; }
int radio_ui_mode(void) { return 1; }
void radio_ui_poll(void) {}
void radio_ui_close(void) {}
void radio_ui_retry(void) {}
void radio_ui_restore_wifi(void) {}

/* ---- servers stub with a preview hook ---- */
static servers_status stub_servers = {
    .http_running = true, .http_port = 80,
    .http_enabled = true,
    .error = ""};

void servers_configure(bool http_enabled)
{
    stub_servers.http_enabled = http_enabled;
    stub_servers.http_running = http_enabled;
}
void servers_start(const char *root, int http_port)
{
    (void)root;
    stub_servers.http_port = http_port;
}
void servers_stop(void) {}
void servers_set_http_enabled(bool enabled)
{
    stub_servers.http_enabled = enabled;
    stub_servers.http_running = enabled;
}
void servers_get_status(servers_status *out) { *out = stub_servers; }
int servers_http_port(void) { return stub_servers.http_port; }

EXPORT void preview_set_servers(bool http, int http_port, const char *error)
{
    stub_servers.http_running = http;
    stub_servers.http_port = http_port;
    snprintf(stub_servers.error, sizeof(stub_servers.error), "%s", error ? error : "");
}

/* ---- net_info stub with a preview hook ---- */
static char stub_ip[48] = "192.168.1.34";

bool net_info_ipv4(char *out, size_t out_size, char *iface_out, size_t iface_size)
{
    if (!stub_ip[0])
        return false;
    snprintf(out, out_size, "%s", stub_ip);
    if (iface_out && iface_size)
        snprintf(iface_out, iface_size, "wlan0");
    return true;
}

EXPORT void preview_set_ip(const char *ip)
{
    snprintf(stub_ip, sizeof(stub_ip), "%s", ip ? ip : "");
}

/* Inject fake transfer activity so the speed row can be previewed. */
EXPORT void preview_push_speed(int down_bytes, int up_bytes)
{
    transfer_stats_add_download((uint64_t)down_bytes);
    transfer_stats_add_upload((uint64_t)up_bytes);
}

/* Force the access-password state so the credential hints under the QR can
 * be previewed with the switch both on and off. */
EXPORT void preview_set_access(int required, const char *secret)
{
    if (secret && *secret)
        access_set_secret(secret);
    access_set_required(required != 0);
}

static void flush(lv_disp_drv_t *driver, const lv_area_t *area, lv_color_t *colors)
{
    int width = lv_area_get_width(area);
    for (int y = area->y1; y <= area->y2; ++y) {
        memcpy(pixels + y * SIDE + area->x1, colors, width * sizeof(*colors));
        colors += width;
    }
    dirty = true;
    lv_disp_flush_ready(driver);
}

static void read_mouse(lv_indev_drv_t *driver, lv_indev_data_t *data)
{
    *data = mouse;
    ui_handle_touch(driver, data);
}

EXPORT void preview_init(void)
{
    static lv_disp_draw_buf_t draw;
    static lv_disp_drv_t display;
    static lv_indev_drv_t input;
    lv_init();
    lv_disp_draw_buf_init(&draw, buffer, NULL, SIDE * SIDE);
    lv_disp_drv_init(&display);
    display.hor_res = display.ver_res = SIDE;
    display.draw_buf = &draw;
    display.flush_cb = flush;
    lv_disp_t *lcd = lv_disp_drv_register(&display);
    lv_indev_drv_init(&input);
    input.type = LV_INDEV_TYPE_POINTER;
    input.read_cb = read_mouse;
    lv_indev_drv_register(&input);
    ui_configure_pointer(lcd, &input);
    ui_create();
    screen_control_init();
    status_bar_update();
    lv_refr_now(NULL);
}

EXPORT void preview_pointer(int x, int y, int pressed)
{
    mouse.point = (lv_point_t){x, y};
    mouse.state = pressed ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
}

EXPORT const void *preview_step(unsigned ms)
{
    lv_tick_inc(ms);
    ui_poll(ms);
    status_bar_update();
    lv_timer_handler();
    if (!dirty)
        return NULL;
    dirty = false;
    return pixels;
}

EXPORT void preview_open_usb(void) { ui_open_usb(); }
EXPORT void preview_key(int delta) { ui_key(delta); }
void ui_preview_podcast_fixture(bool enabled);
EXPORT void preview_podcast_fixture(int enabled) { ui_preview_podcast_fixture(enabled != 0); }

void ui_preview_podcast_many(bool enabled);
EXPORT void preview_podcast_many(int enabled) { ui_preview_podcast_many(enabled != 0); }

lv_obj_t *ui_preview_scroll_list(void);
EXPORT int preview_list_scroll(void)
{
    lv_obj_t *list = ui_preview_scroll_list();
    return list ? (int)lv_obj_get_scroll_y(list) : 0x7fffffff;
}
EXPORT int preview_list_bottom(void)
{
    lv_obj_t *list = ui_preview_scroll_list();
    return list ? (int)lv_obj_get_scroll_bottom(list) : 0x7fffffff;
}
EXPORT int preview_mode(void) { return servers_get_mode(); }

EXPORT void preview_scroll(int delta)
{
    lv_obj_t *obj = lv_indev_search_obj(lv_scr_act(), &mouse.point);
    while (obj && !lv_obj_has_flag(obj, LV_OBJ_FLAG_SCROLLABLE))
        obj = lv_obj_get_parent(obj);
    if (obj)
        lv_obj_scroll_to_y(obj, lv_obj_get_scroll_y(obj) + delta, LV_ANIM_OFF);
}

EXPORT int preview_done(void) { return app_exiting(); }

#ifdef PREVIEW
void ui_preview_drawer(int open, int view);
EXPORT void preview_drawer(int open, int view)
{
    ui_preview_drawer(open, view);
}

void ui_preview_updates(int open, int release);
EXPORT void preview_updates(int open, int release)
{
    ui_preview_updates(open, release);
}

void ui_preview_updates_models(int action);
EXPORT void preview_updates_models(int action)
{
    ui_preview_updates_models(action);
}

EXPORT void preview_updates_models_asset(int present)
{
    updates_backend_preview_models_asset(present != 0);
}

EXPORT void preview_updates_models_fail(int fail)
{
    updates_backend_preview_models_fail(fail != 0);
}

void ui_preview_exit(int open);
EXPORT void preview_exit(int open)
{
    ui_preview_exit(open);
}

void ui_preview_theme(int id);
EXPORT void preview_theme(int id)
{
    ui_preview_theme(id);
}
#endif
/* Match the device API without opening network listeners or changing power state. */
void power_manager_notify_input(void) {}
void power_manager_set_screen(bool enabled) { (void)enabled; }
void power_network_activity(void) {}
void servers_sync_usb(void) {}
void secure_usb_display(const char *ip, char *out, size_t size) { if (size) out[0] = 0; }
bool secure_usb_status(char *out, size_t size, bool secure) { return false; }
static bool usb_connected;
int wlan0_up(void) { return !usb_connected; }
void ui_preview_usb(bool connected);
EXPORT void preview_usb(int on)
{
    usb_connected = on != 0;
    ui_preview_usb(usb_connected);
}
void power_manager_notify_transfer(void) {}
bool pathutil_resolve(const char *root, const char *name, char *out, size_t size) { return false; }
servers_mode_t servers_get_mode(void) { return stub_servers.mode; }
const char *servers_mode_name(servers_mode_t mode)
{
    static const char *names[] = {"HTTP", "DLNA", "SMB", "SFTP"};
    return names[mode];
}
void servers_set_mode(servers_mode_t mode)
{
    stub_servers.mode = mode;
    stub_servers.http_running = mode == SERVER_MODE_HTTP && stub_servers.http_enabled;
    stub_servers.smb_running = mode == SERVER_MODE_SMB;
    stub_servers.dlna_running = mode == SERVER_MODE_DLNA;
    stub_servers.sftp_running = mode == SERVER_MODE_SFTP;
    stub_servers.dlna_port = 8200;
    stub_servers.sftp_port = 2222;
}
void servers_cycle_mode(int delta)
{
    servers_set_mode((stub_servers.mode + SERVER_MODE_COUNT + delta) % SERVER_MODE_COUNT);
}
EXPORT void preview_transfer(int percent)
{
    transfer_disconnected(10);
    transfer_disconnected(11);
    if (percent < 0) return;
    transfer_connected(10, "192.168.1.12");
    transfer_connected(11, "192.168.1.23");
    transfer_progress(10, percent * 1048576ULL, 100 * 1048576ULL);
}
