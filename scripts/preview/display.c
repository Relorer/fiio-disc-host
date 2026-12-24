#include "app.h"
#include "ui.h"
#include "status_bar.h"
#include "link_settings.h"
#include "radio_ui.h"
#include "servers.h"
#include "net_info.h"
#include "transfer_stats.h"
#include <stdio.h>
#include <string.h>

#define EXPORT __declspec(dllexport)
enum { SIDE = 360 };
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
    .ftp_running = true, .ftp_port = 21,
    .smb_running = true, .smb_port = 445,
    .sftp_running = true, .sftp_port = 22,
    .http_enabled = true, .ftp_enabled = true, .smb_enabled = true,
    .sftp_enabled = true,
    /* Fixed fake host key fingerprint so the left-edge badge and the
     * credential hints are visible in the preview screenshots. */
    .sftp_fingerprint =
        "SHA256:qR8vL2mNpR4tYwE6uJ1cB5dF7gH0iK2lM9nO9pQ7xY=",
    .error = ""};

void servers_configure(bool http_enabled, bool ftp_enabled, bool smb_enabled,
                       bool sftp_enabled)
{
    stub_servers.http_enabled = http_enabled;
    stub_servers.ftp_enabled = ftp_enabled;
    stub_servers.smb_enabled = smb_enabled;
    stub_servers.sftp_enabled = sftp_enabled;
    stub_servers.http_running = http_enabled;
    stub_servers.ftp_running = ftp_enabled;
    stub_servers.smb_running = smb_enabled;
    stub_servers.sftp_running = sftp_enabled;
}
void servers_start(const char *root, int http_port, int ftp_port)
{
    (void)root;
    stub_servers.http_port = http_port;
    stub_servers.ftp_port = ftp_port;
}
void servers_stop(void) {}
void servers_set_http_enabled(bool enabled)
{
    stub_servers.http_enabled = enabled;
    stub_servers.http_running = enabled;
}
void servers_set_ftp_enabled(bool enabled)
{
    stub_servers.ftp_enabled = enabled;
    stub_servers.ftp_running = enabled;
}
void servers_set_smb_enabled(bool enabled)
{
    stub_servers.smb_enabled = enabled;
    stub_servers.smb_running = enabled;
}
void servers_set_sftp_enabled(bool enabled)
{
    stub_servers.sftp_enabled = enabled;
    stub_servers.sftp_running = enabled;
}
void servers_get_status(servers_status *out) { *out = stub_servers; }
int servers_http_port(void) { return stub_servers.http_port; }

EXPORT void preview_set_servers(bool http, int http_port, bool ftp, int ftp_port,
                                const char *error)
{
    stub_servers.http_running = http;
    stub_servers.http_port = http_port;
    stub_servers.ftp_running = ftp;
    stub_servers.ftp_port = ftp_port;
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

void ui_preview_exit(int open);
EXPORT void preview_exit(int open)
{
    ui_preview_exit(open);
}
#endif