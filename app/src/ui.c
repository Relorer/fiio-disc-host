#include "ui.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <time.h>

#include "app.h"
#include "link_settings.h"
#include "secure_usb.h"
#include "localization.h"
#include "mdns.h"
#include "net_info.h"
#include "power_manager.h"
#include "podcast.h"
#include "podcast_cover.h"
#include "podcast_dl.h"
#include "qr.h"
#include "radio_ui.h"
#include "screen_control.h"
#include "servers.h"
#include "status_bar.h"
#include "text_keyboard.h"
#include "theme.h"
#include "transfer_stats.h"
#include "updates_backend.h"

/* ------------------------------------------------------------------ */
/* Fonts                                                               */
/* ------------------------------------------------------------------ */

static lv_font_t *owned_fonts[3];
static const lv_font_t *font_small;
static const lv_font_t *font_body;
static const lv_font_t *font_title;

static lv_font_t *load_ft(const char *path, uint16_t px)
{
    lv_ft_info_t info = {.name = path, .weight = px};
    if (!lv_ft_font_init(&info))
        return NULL;
    return info.font;
}

static void init_fonts(void)
{
#ifdef _WIN32
    const char *path = getenv("HOST_PREVIEW_FONT");
    if (!path || !*path || access(path, R_OK) != 0)
        path = "C:/Windows/Fonts/msyh.ttc";
#else
    const char *path = "/usr/project/config/fonts/SourceHanSans-Regular.ttc";
#endif
    if (path && access(path, R_OK) == 0) {
        owned_fonts[0] = load_ft(path, 12);
        owned_fonts[1] = load_ft(path, 14);
        owned_fonts[2] = load_ft(path, 20);
        /* The preview font may lack some scripts (msyh has no Hangul);
         * chain a secondary face as the LVGL fallback. The firmware font
         * covers every script on its own. */
        lv_font_t *extra[3] = {0};
#ifdef _WIN32
        const char *extra_path = "C:/Windows/Fonts/malgun.ttf";
        if (access(extra_path, R_OK) == 0) {
            extra[0] = load_ft(extra_path, 12);
            extra[1] = load_ft(extra_path, 14);
            extra[2] = load_ft(extra_path, 20);
        }
#endif
        for (int i = 0; i < 3; ++i)
            if (owned_fonts[i])
                owned_fonts[i]->fallback =
                    extra[i] ? extra[i] : &lv_font_montserrat_20;
    }
    font_small = owned_fonts[0] ? owned_fonts[0] : &lv_font_montserrat_12;
    font_body = owned_fonts[1] ? owned_fonts[1] : &lv_font_montserrat_14;
    font_title = owned_fonts[2] ? owned_fonts[2] : &lv_font_montserrat_20;
}

/* ------------------------------------------------------------------ */
/* Main screen                                                         */
/* ------------------------------------------------------------------ */

static lv_obj_t *main_screen;
static lv_obj_t *wifi_row;
static lv_obj_t *wifi_icon;
static lv_obj_t *wifi_text;
static lv_obj_t *qr_image;
static lv_obj_t *pin_digits_label;
static lv_obj_t *mode_pill_label, *qr_plate, *pin_chip, *shortcuts[4], *sectors[4];
static bool pin_hidden = true; /* the PIN starts hidden */
static void round_home(void);
static void round_speed(double down, double up);
static void round_close(void);
static lv_obj_t *round_panel;
#ifdef DISC_USB
static bool wifi_suspended_by_idle;
static bool wifi_suspended_by_usb;
static lv_obj_t *wifi_resume_btn, *usb_icon, *wifi_resume_label;
static lv_obj_t *usb_wifi_label;
static int usb_link_state;
static void wifi_resume_clicked(lv_event_t *e);
static int read_usb_paired_flag(void);
#endif

static lv_obj_t *no_ip_group;
static lv_obj_t *no_ip_glyph;
static lv_obj_t *no_ip_title;
static lv_obj_t *no_ip_hint;
static lv_obj_t *servers_note;

/* Exit dialog. */
static lv_obj_t *exit_shade;
static lv_obj_t *exit_question;
static lv_obj_t *exit_yes_label;
static lv_obj_t *exit_no_label;

enum { QR_QUIET = 2, QR_BOX = 178, QR_TOP = 80 };

static lv_img_dsc_t qr_descriptor;
static lv_color_t *qr_buffer;
static int qr_buffer_px;

static lv_obj_t *server_warning;

static char current_ip[48];
static char http_url[96];
/* 192, not 160: gcc's -Wformat-truncation assumes the worst case for every
   %s (creds 95 + host 47 + suffix 11 + prefix), which overflows 160 even
   though the real inputs (PIN <= 64) never come close. */
static char qr_http_url[192];
/* Tapped on the Wi-Fi row: show the raw IP instead of the mDNS name. */
static bool show_ip_preferred;
static int shown_http_port;
static bool shown_has_ip;
static bool shown_http_running = true;
static bool servers_failed;

/* Updates screen state (rendered in the updates section below). */
static lv_obj_t *updates_screen, *updates_list, *updates_title, *updates_check_btn, *updates_back_btn;
static lv_obj_t *updates_models_btn_primary, *updates_models_btn_secondary;
static lv_obj_t *updates_models_bar;
static models_flow_t updates_models_flow;
static int updates_release_index = -1;
static bool updates_redraw;
static int updates_last_percent = -1;
static const char *updates_last_status;
static bool on_updates_screen, on_podcasts_screen;
static void pod_back(void);

static void fit_label_font(lv_obj_t *, const char *, const lv_font_t *, const lv_font_t *, lv_coord_t);
static void navigate_back(lv_event_t *event);
static void update_connection(void);
static void update_cred_label(void);
static bool drawer_back_action(void);
static lv_obj_t *create_back_arrow(lv_obj_t *parent, lv_event_cb_t cb);
static void updates_open_event(lv_event_t *event);

static lv_obj_t *new_screen(void)
{
    lv_obj_t *screen = lv_obj_create(NULL);
    lv_obj_clear_flag(screen, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_style_bg_color(screen, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(screen, 0, 0);
    lv_obj_set_style_pad_all(screen, 0, 0);
    lv_obj_set_style_text_color(screen, lv_color_hex(COL_TEXT), 0);
    lv_obj_set_style_text_font(screen, font_body, 0);
    return screen;
}

static void wifi_row_clicked(lv_event_t *event)
{
    (void)event;
    power_manager_notify_input();
    /* The address toggles between mDNS and IP. The icon opens details. */
#ifdef DISC_USB
    if (wifi_suspended_by_usb || wifi_suspended_by_idle) return;
#endif
    if (!current_ip[0] && !radio_ui_linked()) {
        radio_ui_retry();
        return;
    }
    if (!link_settings_enabled(LINK_MDNS))
        return;
    show_ip_preferred = !show_ip_preferred;
    update_connection();
}

static void build_main_screen(void)
{
    main_screen = new_screen();

    round_home();
    qr_image = lv_img_create(main_screen);
    lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);

#ifdef DISC_USB
    wifi_resume_btn = lv_btn_create(main_screen);
    usb_icon = lv_label_create(main_screen);
    lv_obj_set_style_text_font(usb_icon, &lv_font_montserrat_40, 0);
    lv_obj_set_style_text_color(usb_icon, lv_color_hex(COL_ACCENT), 0);
    lv_obj_align(usb_icon, LV_ALIGN_CENTER, 0, -53);
    lv_obj_add_flag(usb_icon, LV_OBJ_FLAG_HIDDEN);
    usb_wifi_label = lv_label_create(main_screen);
    lv_obj_set_style_text_font(usb_wifi_label, font_body, 0);
    lv_obj_align(usb_wifi_label, LV_ALIGN_CENTER, 0, 3);
    lv_obj_add_flag(usb_wifi_label, LV_OBJ_FLAG_HIDDEN);
    lv_obj_set_size(wifi_resume_btn, 180, 38);
    lv_obj_align(wifi_resume_btn, LV_ALIGN_CENTER, 0, 77);
    lv_obj_set_style_radius(wifi_resume_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(wifi_resume_btn, lv_color_hex(COL_OK), 0);
    lv_obj_set_style_shadow_width(wifi_resume_btn, 0, 0);
    lv_obj_add_event_cb(wifi_resume_btn, wifi_resume_clicked, LV_EVENT_CLICKED, NULL);
    wifi_resume_label = lv_label_create(wifi_resume_btn);
    lv_label_set_text(wifi_resume_label, "");
    lv_obj_set_style_text_font(wifi_resume_label, font_body, 0);
    lv_obj_set_style_pad_all(wifi_resume_btn, 0, 0);
    lv_obj_set_style_text_color(wifi_resume_label, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(wifi_resume_label);
    lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
#endif

    no_ip_group = lv_obj_create(main_screen);
    lv_obj_remove_style_all(no_ip_group);
    lv_obj_set_size(no_ip_group, 300, 172);
    lv_obj_set_pos(no_ip_group, 30, 105);
    lv_obj_set_style_bg_opa(no_ip_group, LV_OPA_TRANSP, 0);
    lv_obj_clear_flag(no_ip_group, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);

    lv_obj_t *no_ip_badge = lv_obj_create(no_ip_group);
    lv_obj_remove_style_all(no_ip_badge);
    lv_obj_set_size(no_ip_badge, 76, 76);
    lv_obj_set_style_radius(no_ip_badge, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(no_ip_badge, lv_color_hex(COL_CARD_HI), 0);
    lv_obj_set_style_bg_opa(no_ip_badge, LV_OPA_COVER, 0);
    lv_obj_clear_flag(no_ip_badge, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(no_ip_badge, LV_ALIGN_TOP_MID, 0, 12);

    no_ip_glyph = lv_label_create(no_ip_badge);
    lv_label_set_text(no_ip_glyph, LV_SYMBOL_WIFI);
    lv_obj_set_style_text_font(no_ip_glyph, &lv_font_montserrat_40, 0);
    lv_obj_set_style_text_color(no_ip_glyph, lv_color_hex(COL_ACCENT), 0);
    lv_obj_center(no_ip_glyph);

    no_ip_title = lv_label_create(no_ip_group);
    lv_label_set_text(no_ip_title, "Not connected");
    lv_obj_set_style_text_font(no_ip_title, font_title, 0);
    lv_obj_set_style_text_color(no_ip_title, lv_color_hex(COL_TEXT), 0);
    lv_obj_align(no_ip_title, LV_ALIGN_TOP_MID, 0, 104);

    no_ip_hint = lv_label_create(no_ip_group);
    lv_label_set_text(no_ip_hint, "");
    lv_obj_add_flag(no_ip_hint, LV_OBJ_FLAG_HIDDEN);

    servers_note = lv_label_create(main_screen);
    lv_label_set_text(servers_note, "");
    lv_obj_add_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
}

/* ------------------------------------------------------------------ */
/* QR rendering                                                        */
/* ------------------------------------------------------------------ */

static void qr_hide(void)
{
    lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);
}

static void qr_refresh(const char *url)
{
    int modules = 0;
    unsigned char *matrix = NULL;
    if (!qr_encode(url, &modules, &matrix) || modules <= 0) {
        qr_hide();
        return;
    }
    int total = modules + 2 * QR_QUIET;
    int px = QR_BOX;
    if (px != qr_buffer_px) {
        lv_img_cache_invalidate_src(&qr_descriptor);
        lv_color_t *grown = realloc(qr_buffer, (size_t)px * px * sizeof(*grown));
        if (!grown) {
            free(matrix);
            qr_hide();
            return;
        }
        qr_buffer = grown;
        qr_buffer_px = px;
        qr_descriptor.header.w = px;
        qr_descriptor.header.h = px;
        qr_descriptor.data_size = (uint32_t)px * px * sizeof(*qr_buffer);
    }
    lv_color_t white = lv_color_white();
    lv_color_t black = lv_color_black();
    for (size_t i = 0; i < (size_t)px * px; ++i)
        qr_buffer[i] = white;
    /* Fractional module pitch: the edges of every module snap to whole
     * pixels, so the symbol fills the whole box for any version. */
    for (int y = 0; y < modules; ++y) {
        for (int x = 0; x < modules; ++x) {
            if (!matrix[(size_t)y * modules + x])
                continue;
            int y0 = (int)((long)(QR_QUIET + y) * px / total);
            int y1 = (int)((long)(QR_QUIET + y + 1) * px / total);
            int x0 = (int)((long)(QR_QUIET + x) * px / total);
            int x1 = (int)((long)(QR_QUIET + x + 1) * px / total);
            for (int yy = y0; yy < y1; ++yy) {
                lv_color_t *row = qr_buffer + (size_t)yy * px;
                for (int xx = x0; xx < x1; ++xx)
                    row[xx] = black;
            }
        }
    }
    free(matrix);
    qr_descriptor.header.cf = LV_IMG_CF_TRUE_COLOR;
    qr_descriptor.data = (const uint8_t *)qr_buffer;
    lv_img_cache_invalidate_src(&qr_descriptor);
    lv_img_set_src(qr_image, &qr_descriptor);
    lv_obj_clear_flag(qr_image, LV_OBJ_FLAG_HIDDEN);
    lv_obj_set_pos(qr_image, (360 - px) / 2, QR_TOP);
    lv_obj_invalidate(qr_image);
}

/* A standard port is implicit in every client, so it stays out of the URL. */
static void url_port(char *out, size_t out_size, int port, int standard)
{
    if (port == standard) {
        if (out_size) out[0] = 0;
        return;
    }
    snprintf(out, out_size, ":%d", port);
}

/* ------------------------------------------------------------------ */
/* Shows the HTTP address as a QR code. Re-encodes only when the address
 * actually changed: update_connection() runs every second and a full QR
 * encode + blit each tick janks the drawer animation and taps. */
static char shown_qr_url[192];

static void refresh_qr(void)
{
    if (!current_ip[0]) {
        qr_hide();
        lv_obj_add_flag(server_warning, LV_OBJ_FLAG_HIDDEN);
        shown_qr_url[0] = '\0';
        return;
    }
    servers_status servers;
    servers_get_status(&servers);
    if (servers.http_running || servers.smb_running || servers.dlna_running || servers.sftp_running) {
        lv_obj_add_flag(server_warning, LV_OBJ_FLAG_HIDDEN);
        const char *url = qr_http_url;
        if (shown_qr_url[0] && !strcmp(shown_qr_url, url) &&
            !lv_obj_has_flag(qr_image, LV_OBJ_FLAG_HIDDEN))
            return;
        snprintf(shown_qr_url, sizeof(shown_qr_url), "%s", url);
        qr_refresh(url);
    } else {
        qr_hide();
        shown_qr_url[0] = '\0';
        lv_obj_clear_flag(server_warning, LV_OBJ_FLAG_HIDDEN);
    }
}

/* Avoid invalidating the rotated framebuffer on each status tick. */
static void set_label_if_changed(lv_obj_t *label, const char *text)
{
    if (strcmp(lv_label_get_text(label), text))
        lv_label_set_text(label, text);
}

static void set_color_if_changed(lv_obj_t *obj, lv_color_t color)
{
    if (lv_obj_get_style_text_color(obj, LV_PART_MAIN).full != color.full)
        lv_obj_set_style_text_color(obj, color, 0);
}

/* The address below the QR follows the active protocol. */
static void update_link_label(void)
{
    servers_status servers;
    servers_get_status(&servers);
    if (servers.mode == SERVER_MODE_DLNA) {
        char line[256];
        if (servers.dlna_running)
            snprintf(line, sizeof(line), "http://%s:%d/dlna/desc.xml", current_ip, servers.dlna_port);
        else
            snprintf(line, sizeof(line), "%s", servers.error[0] ? servers.error : "DLNA failed");
        set_label_if_changed(wifi_text, line);
        set_color_if_changed(wifi_text, lv_color_hex(servers.dlna_running ? COL_TEXT : COL_WARN));
        return;
    }
    if (servers.mode == SERVER_MODE_SMB) {
        char line[256];
        if (servers.smb_running)
            snprintf(line, sizeof(line), "\\\\%s\\disc", current_ip[0] ? current_ip : "fiio-host.local");
        else
            snprintf(line, sizeof(line), "%s", servers.error[0] ? servers.error : "SMB failed");
        set_label_if_changed(wifi_text, line);
        set_color_if_changed(wifi_text, lv_color_hex(servers.smb_running ? COL_TEXT : COL_WARN));
        return;
    }
    if (servers.mode == SERVER_MODE_SFTP) {
        char line[256];
        if (servers.sftp_running)
            snprintf(line, sizeof(line), "sftp://%s:%d", current_ip[0] ? current_ip : "fiio-host.local", servers.sftp_port);
        else
            snprintf(line, sizeof(line), "%s", servers.error[0] ? servers.error : "SFTP failed");
        set_label_if_changed(wifi_text, line);
        set_color_if_changed(wifi_text, lv_color_hex(servers.sftp_running ? COL_TEXT : COL_WARN));
        return;
    }
    if (!link_settings_enabled(LINK_HTTP)) {
        set_label_if_changed(wifi_text, T(SERVERS_STOPPED));
        set_color_if_changed(wifi_text, lv_color_hex(COL_MUTED));
        return;
    }
    if (servers.http_running) {
        const char *scheme = strstr(http_url, "://");
        set_label_if_changed(wifi_text, scheme ? scheme + 3 : http_url);
        set_color_if_changed(wifi_text, lv_color_hex(COL_TEXT));
    } else {
        set_label_if_changed(wifi_text, servers.error[0] ? servers.error : T(HTTP_START_FAILED));
        set_color_if_changed(wifi_text, lv_color_hex(COL_WARN));
    }
}

/* ------------------------------------------------------------------ */
/* State refresh                                                       */
/* ------------------------------------------------------------------ */

static void format_rate(double bytes_per_second, char *out, size_t out_size)
{
    if (bytes_per_second < 1024.0)
        snprintf(out, out_size, "%d B/s", (int)(bytes_per_second + 0.5));
    else if (bytes_per_second < 1024.0 * 1024.0)
        snprintf(out, out_size, "%.0f KB/s", bytes_per_second / 1024.0);
    else if (bytes_per_second < 1024.0 * 1024.0 * 1024.0)
        snprintf(out, out_size, "%.1f MB/s", bytes_per_second / (1024.0 * 1024.0));
    else
        snprintf(out, out_size, "%.2f GB/s", bytes_per_second / (1024.0 * 1024.0 * 1024.0));
}

/* A fixed mask keeps the mosaic independent of the hidden digits. */
enum { PIN_TILE = 6, PIN_MOSAIC_COLS = 15, PIN_MOSAIC_ROWS = 5 };
static lv_obj_t *pin_mosaic;
static lv_color_t pin_pixels[PIN_MOSAIC_ROWS * PIN_MOSAIC_COLS * PIN_TILE * PIN_TILE];
static uint32_t pin_mosaic_accent;

static void show_pin_mosaic(void)
{
    if (!pin_mosaic || pin_mosaic_accent != COL_ACCENT) {
        static const uint8_t tiles[PIN_MOSAIC_ROWS][PIN_MOSAIC_COLS] = {
            {0, 0, 0, 34, 50, 40, 60, 48, 60, 40, 50, 34, 0, 0, 0},
            {0, 30, 44, 52, 88, 64, 105, 83, 105, 64, 88, 52, 44, 30, 0},
            {28, 42, 50, 87, 122, 91, 128, 107, 128, 91, 122, 87, 50, 42, 28},
            {0, 30, 44, 52, 88, 64, 105, 83, 105, 64, 88, 52, 44, 30, 0},
            {0, 0, 0, 34, 50, 40, 60, 48, 60, 40, 50, 34, 0, 0, 0},
        };
        enum { width = PIN_MOSAIC_COLS * PIN_TILE, height = PIN_MOSAIC_ROWS * PIN_TILE };
        lv_color_t pixel = lv_color_hex(COL_ACCENT);
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) {
                pixel.ch.alpha = tiles[y / PIN_TILE][x / PIN_TILE];
                pin_pixels[y * width + x] = pixel;
            }
        }
        pin_mosaic_accent = COL_ACCENT;
        if (!pin_mosaic) {
            pin_mosaic = lv_canvas_create(pin_chip);
            lv_obj_clear_flag(pin_mosaic, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
            lv_canvas_set_buffer(pin_mosaic, pin_pixels, width, height, LV_IMG_CF_TRUE_COLOR_ALPHA);
            lv_obj_center(pin_mosaic);
        } else {
            lv_img_cache_invalidate_src(lv_canvas_get_img(pin_mosaic));
            lv_obj_invalidate(pin_mosaic);
        }
    }
    lv_obj_clear_flag(pin_mosaic, LV_OBJ_FLAG_HIDDEN);
}

static void update_cred_label(void)
{
    servers_status s;
    servers_get_status(&s);
    if (!current_ip[0] || (!s.http_running && !s.sftp_running && !s.smb_running && !s.dlna_running)) {
        lv_obj_add_flag(pin_chip, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    /* SFTP always uses credentials, even when web access is open. */
    bool has_pin = access_required() || (s.sftp_running && !s.http_running);
    if (has_pin) {
        lv_obj_add_flag(pin_chip, LV_OBJ_FLAG_CLICKABLE);
    } else {
        pin_hidden = true;
        lv_obj_clear_flag(pin_chip, LV_OBJ_FLAG_CLICKABLE);
    }
    if (has_pin && pin_hidden) {
        lv_obj_add_flag(pin_digits_label, LV_OBJ_FLAG_HIDDEN);
        show_pin_mosaic();
    } else {
        if (pin_mosaic)
            lv_obj_add_flag(pin_mosaic, LV_OBJ_FLAG_HIDDEN);
        const char *text = has_pin ? access_secret() : "No PIN";
        if (strcmp(lv_label_get_text(pin_digits_label), text))
            lv_label_set_text(pin_digits_label, text);
        lv_obj_clear_flag(pin_digits_label, LV_OBJ_FLAG_HIDDEN);
        lv_obj_center(pin_digits_label);
    }
    lv_obj_clear_flag(pin_chip, LV_OBJ_FLAG_HIDDEN);
}

static bool round_is_wifi_suspended(void);
#ifdef DISC_USB
static void round_show_wifi_suspended(bool idle);
static void round_close_wifi_suspended(void);
#endif
static void read_connection(void);
static void round_sync(void);
static void update_connection(void)
{
    read_connection();
    round_sync();
    if (!shown_has_ip || round_is_wifi_suspended()) {
        lv_obj_add_flag(wifi_row, LV_OBJ_FLAG_HIDDEN);
    } else {
        lv_obj_clear_flag(wifi_row, LV_OBJ_FLAG_HIDDEN);
    }
    bool visible = !lv_obj_has_flag(qr_image, LV_OBJ_FLAG_HIDDEN) && !round_is_wifi_suspended();
    if (visible) {
        lv_obj_clear_flag(qr_plate, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(shortcuts[3], LV_OBJ_FLAG_HIDDEN);
    } else {
        lv_obj_add_flag(qr_plate, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(shortcuts[3], LV_OBJ_FLAG_HIDDEN);
    }
    round_sync();
}

static bool numeric_url(void)
{
    return current_ip[0] && (show_ip_preferred || !link_settings_enabled(LINK_MDNS));
}

static void read_connection(void)
{
    char ip[48] = {0};
    char iface[16] = {0};
    bool has_ip = net_info_ipv4(ip, sizeof(ip), iface, sizeof(iface));

    servers_status servers;
    servers_get_status(&servers);

#ifdef DISC_USB
    lv_obj_add_flag(usb_wifi_label, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(usb_icon, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(wifi_icon, LV_OBJ_FLAG_HIDDEN);
    if (wifi_suspended_by_idle || (wifi_suspended_by_usb && servers.mode == SERVER_MODE_HTTP)) {
        shown_has_ip = false;
        current_ip[0] = 0;
        lv_obj_add_flag(no_ip_group, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(pin_chip, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(server_warning, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(wifi_row, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(shortcuts[3], LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(usb_wifi_label, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(usb_icon, LV_OBJ_FLAG_HIDDEN);
        round_show_wifi_suspended(wifi_suspended_by_idle);
        return;
    }
    round_close_wifi_suspended();
#endif
    if (has_ip && !shown_has_ip && servers.mode == SERVER_MODE_DLNA && !servers.dlna_running) {
        servers_set_mode(SERVER_MODE_DLNA);
        servers_get_status(&servers);
    }
    shown_has_ip = has_ip;
    shown_http_running = servers.http_running;
    /* A server the user switched off is not a failure. */
    servers_failed = servers.error[0] != 0;

    snprintf(current_ip, sizeof(current_ip), "%s", has_ip ? ip : "");
    if (has_ip) {
        /* The mDNS name is the default address; tapping the Wi-Fi row shows
         * the raw IP instead (and back). */
        const char *host = numeric_url() ? ip : "fiio-host.local";
        int http_port = servers.http_running ? servers.http_port : DEFAULT_HTTP_PORT;
        char http_suffix[12];
        url_port(http_suffix, sizeof(http_suffix), http_port, 80);
        snprintf(http_url, sizeof(http_url), "http://%s%s", host, http_suffix);
#ifdef DISC_USB
        char usb_status[160];
        if (link_settings_enabled(LINK_USB) && secure_usb_status(usb_status, sizeof(usb_status), false))
            snprintf(http_url, sizeof(http_url), "https://%s", host);
#endif
        snprintf(qr_http_url, sizeof(qr_http_url), "%s", http_url);
    }
    if (servers.smb_running)
        snprintf(qr_http_url, sizeof(qr_http_url), "smb://%s/disc", ip);
    else if (servers.sftp_running)
        snprintf(qr_http_url, sizeof(qr_http_url), "sftp://pin@%s:%d", ip, servers.sftp_port);
    else if (servers.dlna_running)
        snprintf(qr_http_url, sizeof(qr_http_url), "http://%s:%d/dlna/desc.xml", ip, servers.dlna_port);
    update_cred_label();
    shown_http_port = servers.http_port;

    /* Wi-Fi state. */
    uint32_t icon_color = COL_MUTED;
    if (has_ip)
        icon_color = radio_ui_connecting() ? COL_WARN : COL_OK;
    else if (radio_ui_connecting())
        icon_color = COL_WARN;
    set_color_if_changed(wifi_icon, lv_color_hex(icon_color));
    if (!has_ip) {
        /* With an address present the row is owned by update_link_label(). */
        set_color_if_changed(wifi_text, lv_color_hex(COL_MUTED));
        set_label_if_changed(wifi_text,
                          radio_ui_connecting() ? T(CONNECTING) : T(WIFI_NOT_CONNECTED));
    }

    /* Body layout switches between the QR view and the "connect first"
     * view; refresh_qr() below paints the QR of the HTTP address. */
    if (has_ip) {
        lv_obj_add_flag(no_ip_group, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
        /* The host can change without the IP (mDNS toggle), so repaint the
         * address row on every tick. */
#ifdef DISC_USB
        usb_link_state = read_usb_paired_flag();
        if (servers.mode == SERVER_MODE_HTTP && usb_link_state && !servers.http_running) {
            set_label_if_changed(wifi_text, usb_link_state == 1 ? "USB Web + Wi-Fi" : "USB files + Wi-Fi");
            set_color_if_changed(wifi_text, lv_color_hex(!link_settings_enabled(LINK_HTTP) ?
                                 COL_MUTED : servers.http_running ? COL_TEXT : COL_WARN));
        } else
#endif
            update_link_label();
        refresh_qr();
    } else {
        lv_obj_clear_flag(no_ip_group, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(server_warning, LV_OBJ_FLAG_HIDDEN);
        char note[224];
        if (servers.mode == SERVER_MODE_HTTP && !servers.http_enabled)
            snprintf(note, sizeof(note), "%s", T(SERVERS_STOPPED));
        else if (servers.error[0])
            snprintf(note, sizeof(note), "%s", servers.error);
        else if (servers.mode != SERVER_MODE_HTTP)
            snprintf(note, sizeof(note), "%s", servers_mode_name(servers.mode));
        else if (servers.http_running)
            snprintf(note, sizeof(note), T(SERVERS_READY_HTTP), servers.http_port);
        else
            snprintf(note, sizeof(note), "%s", T(SERVERS_STARTING));
        set_label_if_changed(servers_note, note);
        set_color_if_changed(servers_note, lv_color_hex(servers_failed ? COL_WARN : COL_MUTED));
    }
}

#ifdef DISC_USB
#define USB_PAIRED_FLAG "/tmp/disc-usb-paired"
#define USB_WIFI_OFF_DELAY_MS 5000u
static bool wifi_manual_override;
static uint32_t usb_paired_since_ms;

static bool set_wlan0_up(bool up)
{
#ifdef _WIN32
    (void)up;
    return true;
#else
    if (up) {
        int rc = system("(rfkill unblock wifi; ip link set wlan0 up || ifconfig wlan0 up) >/dev/null 2>&1");
        int state = wlan0_up();
        if (state == 0 || (state < 0 && rc != 0)) return false;
        (void)system("wpa_cli -i wlan0 reconnect >/dev/null 2>&1 &");
        radio_ui_restore_wifi();
        return true;
    }
    radio_ui_close();
    int rc = system("(ip link set wlan0 down || ifconfig wlan0 down) >/dev/null 2>&1");
    (void)system("rfkill block wifi >/dev/null 2>&1");
    int state = wlan0_up();
    return state == 0 || (state < 0 && rc == 0);
#endif
}

static int read_usb_paired_flag(void)
{
    struct stat st;
    if (servers_get_mode() != SERVER_MODE_HTTP || !link_settings_enabled(LINK_USB) ||
        stat(USB_PAIRED_FLAG, &st))
        return 0;
    time_t age = time(NULL) - st.st_mtime;
    if (age > 90)
        return 0;
    /* An endpoint read can stay blocked after unplug on the vendor kernel.
     * Check the controller state too: only "configured" is guaranteed active,
     * and the vendor kernel may report "not attached", "disconnected",
     * "attached", "powered", or stale "suspended" after the cable is pulled. */
    FILE *udc = fopen("/sys/class/udc/13500000.otg_new/state", "r");
    if (udc) {
        char state[48] = {0};
        if (fgets(state, sizeof(state), udc))
            state[strcspn(state, "\r\n")] = 0;
        fclose(udc);
        if (strcmp(state, "configured") != 0 &&
            (strcmp(state, "suspended") != 0 || age > 25)) {
            unlink(USB_PAIRED_FLAG);
            return 0;
        }
    }
    FILE *f = fopen(USB_PAIRED_FLAG, "r");
    if (!f)
        return 0;
    int ch = fgetc(f);
    fclose(f);
    return ch == '1' ? 1 : ch == '2' ? 2 : 0;
}

static void wifi_resume_clicked(lv_event_t *e)
{
    (void)e;
    power_network_activity();
    wifi_manual_override = true;
    usb_link_state = read_usb_paired_flag();
    if (wifi_suspended_by_usb || wifi_suspended_by_idle) {
        if (!set_wlan0_up(true)) return;
        wifi_suspended_by_idle = false;
        wifi_suspended_by_usb = false;
        current_ip[0] = '\0';
        update_connection();
    }
    if (wifi_resume_btn)
        lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
}

static bool wifi_raise_idle(void)
{
    return set_wlan0_up(true);
}

static bool wifi_restore_idle(void)
{
    if (!wifi_suspended_by_idle)
        return false;
    bool paired = !wifi_suspended_by_usb && read_usb_paired_flag() == 1;
    if (!network_idle_wifi_restore(&wifi_suspended_by_idle, wifi_suspended_by_usb,
                                   paired, link_settings_enabled(LINK_USB_WIFI_OFF),
                                   wifi_raise_idle))
        return false;
    current_ip[0] = 0;
    update_connection();
    if (wifi_resume_btn)
        lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
    return true;
}

void ui_wake_idle_wifi(void)
{
    wifi_restore_idle();
}

void ui_network_idle(bool due)
{
    if (wifi_suspended_by_usb) return;
    if (due) {
        if (!wifi_suspended_by_idle || wlan0_up() == 1) {
            if (!set_wlan0_up(false)) {
                wifi_suspended_by_idle = !set_wlan0_up(true);
                return;
            }
            wifi_suspended_by_idle = true;
            current_ip[0] = 0;
            update_connection();
        }
    } else {
        wifi_restore_idle();
    }
}

static void update_usb_wifi_auto_off(uint32_t now)
{
    static uint32_t last_attempt;
    usb_link_state = read_usb_paired_flag();
    if (wifi_suspended_by_idle) return;
    bool paired = usb_link_state == 1;
    bool auto_off = link_settings_enabled(LINK_USB_WIFI_OFF);

    if (!paired || !auto_off) {
        usb_paired_since_ms = 0;
        last_attempt = 0;
        wifi_manual_override = false;
        if (wifi_suspended_by_usb) {
            if (!set_wlan0_up(true)) return;
            wifi_suspended_by_usb = false;
            current_ip[0] = 0;
            update_connection();
        }
        if (wifi_resume_btn)
            lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
        return;
    }

    /* A system network manager can bring the interface back up. */
    if (wifi_suspended_by_usb && !wifi_manual_override && wlan0_up() == 1 &&
        now - last_attempt >= USB_WIFI_OFF_DELAY_MS) {
        last_attempt = now;
        (void)set_wlan0_up(false);
    }
    if (wifi_manual_override || wifi_suspended_by_usb) {
        if (wifi_resume_btn) {
            if (wifi_suspended_by_usb && !round_is_wifi_suspended())
                lv_obj_clear_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
            else
                lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
        }
        return;
    }

    if (!usb_paired_since_ms) {
        usb_paired_since_ms = now;
        return;
    }

    if (now - usb_paired_since_ms >= USB_WIFI_OFF_DELAY_MS &&
        (!last_attempt || now - last_attempt >= USB_WIFI_OFF_DELAY_MS)) {
        last_attempt = now;
        if (!set_wlan0_up(false)) {
            /* Undo a partial shutdown so a failed attempt cannot strand Wi-Fi. */
            wifi_suspended_by_usb = !set_wlan0_up(true);
            return;
        }
        wifi_suspended_by_usb = true;
        current_ip[0] = 0;
        update_connection();
        if (wifi_resume_btn && !round_is_wifi_suspended())
            lv_obj_clear_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
    }
}

bool ui_poll_usb_wifi(uint32_t now, bool changed, bool have_events)
{
    static uint32_t last_check;
    bool watch = wifi_suspended_by_usb || usb_paired_since_ms || usb_link_state || link_settings_enabled(LINK_USB);
    bool paired = wifi_suspended_by_usb || usb_paired_since_ms || usb_link_state;
    /* The receiver signals pairing. Keep the vendor UDC unplug check while
     * connected and a slow fallback for missed events while disconnected. */
    uint32_t interval = paired || !have_events ? 450 : 5000;
    if (watch && (changed || !last_check || now - last_check >= interval)) {
        last_check = now;
        update_usb_wifi_auto_off(now);
    }
    return watch && (!have_events || wifi_suspended_by_usb || usb_paired_since_ms || usb_link_state);
}
#endif

static void update_mode_pill(void)
{
    servers_mode_t mode = servers_get_mode();
    const char *name = servers_mode_name(mode);
    if (!strcmp(lv_label_get_text(mode_pill_label), name)) return;
    lv_label_set_text(mode_pill_label, name);
    for (int i = 0; i < SERVER_MODE_COUNT; i++)
        lv_obj_set_style_arc_color(sectors[i], lv_color_hex(i == (int)mode ? COL_ACCENT : COL_STROKE), 0);
}

static void update_speed(void)
{
    update_mode_pill();
    static uint64_t previous_down;
    static uint64_t previous_up;
    static uint32_t previous_ms;
    static double ema_down;
    static double ema_up;
    static int zero_samples;

    uint32_t now = lv_tick_get();
    if (previous_ms && lv_tick_elaps(previous_ms) < 400)
        return;
    uint32_t elapsed = previous_ms ? lv_tick_elaps(previous_ms) : 500;
    if (elapsed > 4000)
        elapsed = 500;

    uint64_t down = transfer_stats_download_total();
    uint64_t up = transfer_stats_upload_total();
    double instant_down = previous_ms ? (double)(down - previous_down) * 1000.0 / elapsed : 0.0;
    double instant_up = previous_ms ? (double)(up - previous_up) * 1000.0 / elapsed : 0.0;
    previous_down = down;
    previous_up = up;
    previous_ms = now;

    ema_down = ema_down * 0.35 + instant_down * 0.65;
    ema_up = ema_up * 0.35 + instant_up * 0.65;
    if (instant_down + instant_up < 1.0) {
        if (++zero_samples >= 2) {
            ema_down = 0;
            ema_up = 0;
        }
    } else {
        zero_samples = 0;
    }

    round_speed(ema_down, ema_up);
}

/* ------------------------------------------------------------------ */
/* Settings drawer: shade pulled down from the top edge                */
/* ------------------------------------------------------------------ */

enum { DRAWER_HEIGHT = 360, DRAWER_COLUMNS = 2 };
enum { DRAWER_VIEW_MAIN = 0, DRAWER_VIEW_LANGUAGE, DRAWER_VIEW_LAYOUTS, DRAWER_VIEW_LINKS,
       DRAWER_VIEW_ACCESS, DRAWER_VIEW_PIN, DRAWER_VIEW_THEME };

static lv_obj_t *drawer_shade, *drawer_panel, *drawer_title, *drawer_back_btn;
static lv_obj_t *drawer_main, *drawer_language_view, *drawer_layouts_view;
static lv_obj_t *drawer_links_view, *drawer_access_view, *drawer_pin_view;
static lv_obj_t *drawer_language_label, *drawer_layouts_label, *drawer_links_label,
              *drawer_access_label, *drawer_theme_label;
static lv_obj_t *drawer_require_card, *drawer_require_label;
static lv_obj_t *drawer_pin_card, *drawer_pin_title_label,
              *drawer_pin_save_label;
static lv_obj_t *drawer_pin_field, *drawer_pin_status, *drawer_pin_dots[6];
static lv_obj_t *drawer_theme_view, *drawer_theme_btn[THEME_COUNT];
static lv_obj_t *drawer_custom_label, *theme_picker, *theme_wheel, *theme_sample, *theme_save_btn;
static void antenna_apply(void);

static void update_pin_dots(void)
{
    size_t len = drawer_pin_field ? strlen(lv_textarea_get_text(drawer_pin_field)) : 0;
    for (int i = 0; i < 6; ++i) {
        if (!drawer_pin_dots[i])
            continue;
        lv_obj_set_style_bg_color(drawer_pin_dots[i],
                                  lv_color_hex((size_t)i < len ? COL_ACCENT : COL_STROKE), 0);
    }
}

static void pin_pad_clicked(lv_event_t *e)
{
    int code = (int)(intptr_t)lv_event_get_user_data(e);
    if (!drawer_pin_field)
        return;
    if (code == -1) {
        lv_textarea_del_char(drawer_pin_field);
        update_pin_dots();
    } else if (code == -2) {
        lv_event_send(drawer_pin_field, LV_EVENT_READY, NULL);
    } else {
        char buf[2] = {(char)('0' + code), '\0'};
        if (strlen(lv_textarea_get_text(drawer_pin_field)) < 6)
            lv_textarea_add_text(drawer_pin_field, buf);
        update_pin_dots();
    }
    lv_label_set_text(drawer_pin_status, "");
}
static lv_obj_t *drawer_language_btn[LANG_COUNT];
static lv_obj_t *drawer_layout_btn[LANG_COUNT];
static int lang_page, layout_page;
static lv_obj_t *lang_page_label, *layout_page_label;

static void update_choice_pages(void)
{
    int pages = (LANG_COUNT + 5) / 6;
    if (lang_page >= pages) lang_page = 0;
    if (lang_page < 0) lang_page = pages - 1;
    if (layout_page >= pages) layout_page = 0;
    if (layout_page < 0) layout_page = pages - 1;
    for (int i = 0; i < LANG_COUNT; ++i) {
        if (drawer_language_btn[i]) {
            if (i / 6 == lang_page) lv_obj_clear_flag(drawer_language_btn[i], LV_OBJ_FLAG_HIDDEN);
            else lv_obj_add_flag(drawer_language_btn[i], LV_OBJ_FLAG_HIDDEN);
        }
        if (drawer_layout_btn[i]) {
            if (i / 6 == layout_page) lv_obj_clear_flag(drawer_layout_btn[i], LV_OBJ_FLAG_HIDDEN);
            else lv_obj_add_flag(drawer_layout_btn[i], LV_OBJ_FLAG_HIDDEN);
        }
    }
    if (lang_page_label)
        lv_label_set_text_fmt(lang_page_label, "%d / %d", lang_page + 1, pages);
    if (layout_page_label)
        lv_label_set_text_fmt(layout_page_label, "%d / %d", layout_page + 1, pages);
}

static void lang_page_clicked(lv_event_t *e)
{
    lang_page += (int)(intptr_t)lv_event_get_user_data(e);
    update_choice_pages();
}

static void layout_page_clicked(lv_event_t *e)
{
    layout_page += (int)(intptr_t)lv_event_get_user_data(e);
    update_choice_pages();
}
static lv_obj_t *drawer_link_card_obj[LINK_COUNT];
static lv_obj_t *drawer_link_label[LINK_COUNT];
static lv_obj_t *drawer_link_desc[LINK_COUNT];
static lv_obj_t *link_switch[LINK_COUNT], *require_switch;

static lv_obj_t *card_switch(lv_obj_t *card)
{
    lv_obj_t *toggle = lv_switch_create(card);
    lv_obj_clear_flag(toggle, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(toggle, 34, 20);
    lv_obj_align(toggle, LV_ALIGN_RIGHT_MID, -11, 0);
    lv_obj_set_style_bg_color(toggle, lv_color_hex(COL_ACCENT), LV_PART_INDICATOR | LV_STATE_CHECKED);
    return toggle;
}

static void switch_state(lv_obj_t *toggle, bool enabled)
{
    if (enabled)
        lv_obj_add_state(toggle, LV_STATE_CHECKED);
    else
        lv_obj_clear_state(toggle, LV_STATE_CHECKED);
}
static bool drawer_built;
static bool drawer_shown;
static int drawer_view = DRAWER_VIEW_MAIN;
static int drawer_offset;

/* Brightness arc on the top edge of the main drawer page. Angles use LVGL's
 * clockwise convention (0 right, 90 bottom, 270 top): the track runs from the
 * top-left end (210 deg, 1%) to the top-right end (330 deg, 100%) and the
 * indicator fills from left to right. */
enum {
    BRIGHTNESS_ARC_DIAMETER = 346,
    BRIGHTNESS_ARC_WIDTH = 5,
    BRIGHTNESS_ARC_START_ANGLE = 210,
    BRIGHTNESS_ARC_END_ANGLE = 330,
    BRIGHTNESS_ARC_SPAN = 120,
    BRIGHTNESS_ARC_MIN_ANGLE = 210,
    BRIGHTNESS_ARC_MAX_ANGLE = 330,
    BRIGHTNESS_ARC_RADIUS = 170,
    BRIGHTNESS_ARC_TOUCH_TOLERANCE = 18,
    BRIGHTNESS_ARC_ANGLE_SLOP = 8,
    BRIGHTNESS_ARC_HANDLE_LEFT = 138,
    BRIGHTNESS_ARC_HANDLE_RIGHT = 222,
    BRIGHTNESS_ARC_HANDLE_TOP = 4,
    BRIGHTNESS_ARC_HANDLE_BOTTOM = 32,
};
static lv_obj_t *drawer_brightness_arc;
static bool drawer_brightness_available;
static bool brightness_dragging;
static unsigned int drawer_brightness;
static int brightness_drag_angle, brightness_drag_theta;

static uint16_t brightness_indicator_angle(unsigned int percent)
{
    if (percent < SCREEN_BRIGHTNESS_MIN)
        percent = SCREEN_BRIGHTNESS_MIN;
    if (percent > SCREEN_BRIGHTNESS_MAX)
        percent = SCREEN_BRIGHTNESS_MAX;
    int steps = SCREEN_BRIGHTNESS_MAX - SCREEN_BRIGHTNESS_MIN;
    /* Round to nearest degree so the track matches the value smoothly. */
    int numerator = (int)(percent - SCREEN_BRIGHTNESS_MIN) * BRIGHTNESS_ARC_SPAN;
    int angle = BRIGHTNESS_ARC_MIN_ANGLE + (numerator + steps / 2) / steps;
    return (uint16_t)angle;
}

static unsigned int brightness_value_for_angle(int angle)
{
    if (angle < BRIGHTNESS_ARC_MIN_ANGLE)
        angle = BRIGHTNESS_ARC_MIN_ANGLE;
    if (angle > BRIGHTNESS_ARC_MAX_ANGLE)
        angle = BRIGHTNESS_ARC_MAX_ANGLE;
    int steps = SCREEN_BRIGHTNESS_MAX - SCREEN_BRIGHTNESS_MIN;
    int range = BRIGHTNESS_ARC_MAX_ANGLE - BRIGHTNESS_ARC_MIN_ANGLE;
    int value = (int)SCREEN_BRIGHTNESS_MIN +
                ((angle - BRIGHTNESS_ARC_MIN_ANGLE) * steps + range / 2) / range;
    if (value > (int)SCREEN_BRIGHTNESS_MAX)
        value = (int)SCREEN_BRIGHTNESS_MAX;
    return (unsigned int)value;
}

static void drawer_brightness_render(void)
{
    if (!drawer_brightness_arc)
        return;
    if (!drawer_brightness_available) {
        lv_obj_add_flag(drawer_brightness_arc, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    lv_obj_clear_flag(drawer_brightness_arc, LV_OBJ_FLAG_HIDDEN);
    lv_arc_set_angles(drawer_brightness_arc, BRIGHTNESS_ARC_START_ANGLE,
                      brightness_indicator_angle(drawer_brightness));
}

static void drawer_brightness_refresh(void)
{
    unsigned int percent = 0;
    if (screen_control_get_brightness(&percent)) {
        drawer_brightness_available = true;
        drawer_brightness = percent;
    } else {
        drawer_brightness_available = false;
        brightness_dragging = false;
    }
    drawer_brightness_render();
}

static void drawer_set_offset_value(int offset)
{
    if (offset < 0)
        offset = 0;
    if (offset > DRAWER_HEIGHT)
        offset = DRAWER_HEIGHT;
    drawer_offset = offset;
    lv_obj_set_y(drawer_panel, offset - DRAWER_HEIGHT);
    lv_obj_set_style_bg_opa(drawer_shade, (lv_opa_t)(offset * 150 / DRAWER_HEIGHT), 0);
}

static void drawer_anim_exec(void *object, int32_t value)
{
    (void)object;
    drawer_set_offset_value((int)value);
}

static void drawer_anim_ready(lv_anim_t *animation)
{
    (void)animation;
    if (!drawer_shown) {
        lv_obj_add_flag(drawer_shade, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);
    }
}

static void drawer_animate(bool open, bool instant)
{
    if (!drawer_built)
        return;
    if (open) {
        drawer_brightness_refresh();
    } else {
        brightness_dragging = false;
    }
    if (instant) {
        lv_anim_del(drawer_panel, drawer_anim_exec);
        drawer_shown = open;
        if (open) {
            lv_obj_clear_flag(drawer_shade, LV_OBJ_FLAG_HIDDEN);
            lv_obj_clear_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);
            drawer_set_offset_value(DRAWER_HEIGHT);
        } else {
            drawer_set_offset_value(0);
            lv_obj_add_flag(drawer_shade, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);
        }
        return;
    }
    int target = open ? DRAWER_HEIGHT : 0;
    lv_anim_del(drawer_panel, drawer_anim_exec);
    lv_obj_clear_flag(drawer_shade, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);
    drawer_shown = open;
    if (drawer_offset == target) {
        drawer_set_offset_value(target);
        if (!open) {
            lv_obj_add_flag(drawer_shade, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);
        }
        return;
    }
    lv_anim_t animation;
    lv_anim_init(&animation);
    lv_anim_set_var(&animation, drawer_panel);
    lv_anim_set_exec_cb(&animation, drawer_anim_exec);
    lv_anim_set_values(&animation, drawer_offset, target);
    lv_anim_set_time(&animation, 220);
    lv_anim_set_path_cb(&animation, lv_anim_path_ease_out);
    lv_anim_set_ready_cb(&animation, drawer_anim_ready);
    lv_anim_start(&animation);
    /* The status bar stays where it is: the drawer lives on the same top
     * layer and is created later, so it simply covers the bar instead of
     * hiding it (hiding made the battery blink away). */
}

/* Repaints every label whose text depends on the active language. */
static void apply_text_language(void)
{
    fit_label_font(no_ip_title, T(WIFI_NOT_CONNECTED), font_title, font_body, 206);
    lv_label_set_text(no_ip_hint, T(SAME_NETWORK_HINT));
    lv_label_set_text(lv_obj_get_child(server_warning, 1), T(ROUND_RETRY));
    static char question_text[64];
    snprintf(question_text, sizeof(question_text), T(EXIT_CONFIRM), APP_NAME);
    if (exit_question)
        lv_label_set_text(exit_question, question_text);
    if (exit_yes_label)
        lv_label_set_text(exit_yes_label, T(EXIT));
    if (exit_no_label)
        lv_label_set_text(exit_no_label, T(CANCEL));
    if (updates_title)
        lv_label_set_text(updates_title, T(UPDATES));
    updates_redraw = true;
}

static void drawer_update_title(void);

static void fit_label_font(lv_obj_t *label, const char *text, const lv_font_t *preferred,
                           const lv_font_t *fallback, lv_coord_t width)
{
    lv_label_set_text(label, text);
    const lv_font_t *font = preferred;
    if (font && fallback && lv_txt_get_width(text, (uint32_t)strlen(text), font, 0,
                                             LV_TEXT_FLAG_NONE) > width)
        font = fallback;
    if (font && font_small && font != font_small &&
        lv_txt_get_width(text, (uint32_t)strlen(text), font, 0, LV_TEXT_FLAG_NONE) > width)
        font = font_small;
    if (font)
        lv_obj_set_style_text_font(label, font, 0);
}

static lv_obj_t *drawer_choice_button(lv_obj_t *parent, int col, int row, const char *text,
                                      lv_event_cb_t cb, int data)
{
    lv_obj_t *button = lv_btn_create(parent);
    lv_obj_clear_flag(button, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(button, 126, 44);
    lv_obj_set_pos(button, col ? 186 : 48, 108 + row * 52);
    lv_obj_set_style_radius(button, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(button, 0, 0);
    lv_obj_set_style_pad_all(button, 0, 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(COL_CARD_HI), LV_STATE_PRESSED);
    lv_obj_t *label = lv_label_create(button);
    lv_obj_set_width(label, 116);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(COL_TEXT), 0);
    fit_label_font(label, text, font_body, font_small, 114);
    lv_obj_center(label);
    lv_obj_add_event_cb(button, cb, LV_EVENT_CLICKED, (void *)(intptr_t)data);
    return button;
}

static void style_choice_button(lv_obj_t *button, bool selected)
{
    if (!button)
        return;
    lv_obj_set_style_bg_color(button, lv_color_hex(selected ? COL_ACCENT : COL_CARD), 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(selected ? COL_ACCENT_HI : COL_CARD_HI),
                              LV_STATE_PRESSED);
    lv_obj_t *label = lv_obj_get_child(button, 0);
    if (label)
        lv_obj_set_style_text_color(label, lv_color_hex(selected ? COL_INK : COL_TEXT), 0);
}

static void update_drawer_language_buttons(void)
{
    language_t active = localization_language();
    for (int i = 0; i < LANG_COUNT; ++i)
        style_choice_button(drawer_language_btn[i], i == (int)active);
}

static void update_drawer_layout_buttons(void)
{
    for (int i = 0; i < LANG_COUNT; ++i)
        style_choice_button(drawer_layout_btn[i], text_keyboard_layout_selected((language_t)i));
}

/* ------------------------------------------------------------------ */
/* Theme: swatches and live recolor of every existing widget           */
/* ------------------------------------------------------------------ */

/* Replaces every local style value that still holds a color of the old
 * palette with the new one, so a theme change repaints the whole UI (all
 * screens plus the top layer with drawer/keyboard) without a rebuild. */
static void recolor_walk(lv_obj_t *obj, const uint32_t from[9], const uint32_t to[9])
{
    /* Swatches keep their own color (tagged with user data 1). */
    if (lv_obj_get_user_data(obj) == (void *)(intptr_t)1)
        return;
    static const lv_style_prop_t props[] = {LV_STYLE_BG_COLOR, LV_STYLE_TEXT_COLOR,
                                            LV_STYLE_BORDER_COLOR, LV_STYLE_ARC_COLOR};
    static const lv_part_t parts[] = {LV_PART_MAIN, LV_PART_INDICATOR, LV_PART_SCROLLBAR,
                                     LV_PART_ITEMS, LV_PART_CURSOR, LV_PART_TEXTAREA_PLACEHOLDER};
    static const lv_state_t states[] = {0, LV_STATE_PRESSED, LV_STATE_CHECKED,
                                        LV_STATE_FOCUSED};
    for (size_t p = 0; p < sizeof(parts) / sizeof(parts[0]); p++)
        for (size_t s = 0; s < sizeof(states) / sizeof(states[0]); s++) {
            lv_style_selector_t sel = (lv_style_selector_t)parts[p] | states[s];
            for (size_t q = 0; q < sizeof(props) / sizeof(props[0]); q++) {
                lv_style_value_t v;
                if (lv_obj_get_local_style_prop(obj, props[q], &v, sel) != LV_STYLE_RES_FOUND)
                    continue;
                uint32_t c = lv_color_to32(v.color);
                for (int k = 0; k < 9; k++)
                    /* lv_color_hex() sets the alpha byte at 32-bit depth. */
                    if (c == (from[k] | 0xFF000000u)) {
                        lv_obj_set_local_style_prop(
                            obj, props[q],
                            (lv_style_value_t){.color = lv_color_hex(to[k])}, sel);
                        break;
                    }
            }
        }
    for (uint32_t i = 0; i < lv_obj_get_child_cnt(obj); i++)
        recolor_walk(lv_obj_get_child(obj, i), from, to);
}

static lv_obj_t *pod_screen; /* tentatively declared here; podcasts_screen.inc
                                below includes the real definition */

static void ui_recolor(const app_palette *old)
{
    uint32_t from[9], to[9];
    from[0] = old->bg;         to[0] = g_palette.bg;
    from[1] = old->card;       to[1] = g_palette.card;
    from[2] = old->card_hi;    to[2] = g_palette.card_hi;
    from[3] = old->stroke;     to[3] = g_palette.stroke;
    from[4] = old->accent;     to[4] = g_palette.accent;
    from[5] = old->accent_hi;  to[5] = g_palette.accent_hi;
    from[6] = old->text;       to[6] = g_palette.text;
    from[7] = old->edge;       to[7] = g_palette.edge;
    from[8] = old->tint;       to[8] = g_palette.tint;
    recolor_walk(lv_layer_top(), from, to);
    recolor_walk(main_screen, from, to);
    if (updates_screen)
        recolor_walk(updates_screen, from, to);
    if (pod_screen)
        recolor_walk(pod_screen, from, to);
}

static void update_drawer_theme_buttons(void)
{
    for (int i = 0; i < THEME_COUNT; ++i) {
        if (!drawer_theme_btn[i])
            continue;
        bool selected = i == theme_current();
        lv_obj_set_style_border_width(drawer_theme_btn[i], selected ? 3 : 0, 0);
        lv_obj_set_style_border_color(drawer_theme_btn[i], lv_color_hex(COL_INK), 0);
        lv_obj_set_style_border_opa(drawer_theme_btn[i],
                                    selected ? LV_OPA_COVER : LV_OPA_TRANSP, 0);
    }
    if (drawer_custom_label) {
        lv_obj_t *button = lv_obj_get_parent(drawer_custom_label);
        bool selected = theme_current() >= THEME_COUNT;
        lv_obj_set_style_border_width(button, selected ? 2 : 0, 0);
        lv_obj_set_style_border_color(button, lv_color_hex(theme_swatch(theme_custom_last())), 0);
    }
}

static void drawer_set_view(int view);
static void update_drawer_access(void);

static void ui_apply_theme(int id)
{
    if (id == theme_current())
        return;
    app_palette old = g_palette;
    theme_set(id);
    ui_recolor(&old);
    antenna_apply();
    update_drawer_theme_buttons();
    update_cred_label();
}

static void drawer_theme_clicked(lv_event_t *e)
{
    ui_apply_theme((int)(intptr_t)lv_event_get_user_data(e));
}

static void theme_picker_close(void)
{
    lv_obj_del(theme_picker);
    theme_picker = NULL;
}

static void theme_picker_back(lv_event_t *e)
{
    (void)e;
    theme_picker_close();
}

static int theme_picker_selection(void)
{
    unsigned hue = lv_colorwheel_get_hsv(theme_wheel).h;
    return THEME_COUNT + ((hue + THEME_HUE_STEP / 2) % 360) / THEME_HUE_STEP;
}

static void theme_picker_update(lv_event_t *e)
{
    (void)e;
    lv_color_t color = lv_color_hex(theme_swatch(theme_picker_selection()));
    if (lv_obj_get_style_bg_color(theme_sample, LV_PART_MAIN).full != color.full) {
        lv_obj_set_style_bg_color(theme_sample, color, 0);
        lv_obj_set_style_bg_color(theme_save_btn, color, 0);
    }
}

static void theme_picker_save(lv_event_t *e)
{
    (void)e;
    int id = theme_picker_selection();
    theme_picker_close();
    ui_apply_theme(id);
}

static void drawer_custom_clicked(lv_event_t *e)
{
    (void)e;
    theme_picker = lv_obj_create(lv_layer_top());
    lv_obj_remove_style_all(theme_picker);
    lv_obj_set_size(theme_picker, lv_pct(100), lv_pct(100));
    lv_obj_clear_flag(theme_picker, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_style_bg_color(theme_picker, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(theme_picker, LV_OPA_COVER, 0);

    lv_obj_t *title = lv_label_create(theme_picker);
    lv_obj_set_style_text_color(title, lv_color_hex(COL_TEXT), 0);
    fit_label_font(title, T(CUSTOM_COLOR), font_title, font_small, 164);
    lv_obj_align(title, LV_ALIGN_TOP_MID, 0, 49);
    create_back_arrow(theme_picker, theme_picker_back);

    theme_wheel = lv_colorwheel_create(theme_picker, false);
    lv_obj_set_size(theme_wheel, 190, 190);
    lv_obj_align(theme_wheel, LV_ALIGN_CENTER, 0, 1);
    lv_obj_set_style_arc_width(theme_wheel, 28, LV_PART_MAIN);
    lv_obj_set_style_pad_all(theme_wheel, 0, LV_PART_KNOB);
    lv_colorwheel_set_mode_fixed(theme_wheel, true);
    lv_colorwheel_set_hsv(theme_wheel, (lv_color_hsv_t){
        .h = (theme_custom_last() - THEME_COUNT) * THEME_HUE_STEP, .s = 100, .v = 100,
    });

    theme_sample = lv_obj_create(theme_picker);
    lv_obj_remove_style_all(theme_sample);
    lv_obj_clear_flag(theme_sample, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(theme_sample, 88, 88);
    lv_obj_align(theme_sample, LV_ALIGN_CENTER, 0, 1);
    lv_obj_set_style_radius(theme_sample, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_opa(theme_sample, LV_OPA_COVER, 0);

    theme_save_btn = lv_btn_create(theme_picker);
    lv_obj_set_size(theme_save_btn, 146, 42);
    lv_obj_align(theme_save_btn, LV_ALIGN_TOP_MID, 0, 284);
    lv_obj_set_style_radius(theme_save_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(theme_save_btn, 0, 0);
    lv_obj_t *label = lv_label_create(theme_save_btn);
    fit_label_font(label, T(PIN_SAVE), font_body, font_small, 126);
    lv_obj_set_style_text_color(label, lv_color_white(), 0);
    lv_obj_center(label);
    lv_obj_add_event_cb(theme_save_btn, theme_picker_save, LV_EVENT_CLICKED, NULL);
    lv_obj_add_event_cb(theme_wheel, theme_picker_update, LV_EVENT_VALUE_CHANGED, NULL);
    theme_picker_update(NULL);
}
/* Labels for the connection toggles, in the active language. */
static const char *link_setting_text(int which)
{
    switch (which) {
    case LINK_HTTP:
        return T(HTTP_SERVER);
#ifdef DISC_USB
    case LINK_USB:
        return "USB + HTTPS";
    case LINK_USB_WIFI_OFF:
        return T(USB_AUTO_OFF);
#endif
    default:
        return T(LAN_DISCOVERY);
    }
}

static lv_obj_t *cert_label;

static void update_cert_label(void)
{
    if (!cert_label)
        return;
    servers_status servers;
    servers_get_status(&servers);
    if (servers.mode == SERVER_MODE_SFTP) {
        if (servers.sftp_fp[0]) {
            char buf[160];
            snprintf(buf, sizeof(buf), "SSH-ED25519\n%s", servers.sftp_fp);
            lv_label_set_text(cert_label, buf);
        } else {
            lv_label_set_text(cert_label, "SFTP unavailable");
        }
        return;
    }
#ifdef DISC_USB
    char details[208] = {0};
    if (link_settings_enabled(LINK_USB))
        secure_usb_display(numeric_url() ? current_ip : NULL, details, sizeof(details));
    lv_label_set_text(cert_label, details);
#else
    lv_label_set_text(cert_label, "");
#endif
}

static void update_drawer_links(void)
{
    servers_status servers;
    servers_get_status(&servers);
    for (int i = 0; i < LINK_COUNT; ++i) {
        bool on = link_settings_enabled(i);
        if (drawer_link_label[i]) {
            lv_label_set_text(drawer_link_label[i], link_setting_text(i));
            lv_obj_set_style_text_color(drawer_link_label[i],
                                        lv_color_hex(on ? COL_TEXT : COL_EDGE), 0);
        }
        if (drawer_link_desc[i]) {
            char desc[128];
            if (i == LINK_HTTP)
                snprintf(desc, sizeof(desc), T(HTTP_SERVER_DESC),
                         servers.http_running ? servers.http_port : DEFAULT_HTTP_PORT);
#ifdef DISC_USB
            else if (i == LINK_USB) {
                if (on)
                    snprintf(desc, sizeof(desc), "https://%s", numeric_url() ? current_ip : "fiio-host.local");
                else
                    snprintf(desc, sizeof(desc), "OFF");
            } else if (i == LINK_USB_WIFI_OFF)
                snprintf(desc, sizeof(desc), "%s", on ? T(USB_DELAY) : T(USB_KEEP_WIFI));
#endif
            else
                snprintf(desc, sizeof(desc), "%s", T(LAN_DISCOVERY_DESC));
            lv_label_set_text(drawer_link_desc[i], desc);
            lv_obj_set_style_text_color(drawer_link_desc[i],
                                        lv_color_hex(on ? COL_MUTED : COL_EDGE), 0);
        }
        if (!drawer_link_card_obj[i])
            continue;
        lv_obj_t *card = drawer_link_card_obj[i];
        switch_state(link_switch[i], on);
        lv_obj_set_style_bg_color(card, lv_color_hex(COL_CARD), 0);
        lv_obj_set_style_bg_color(card, lv_color_hex(COL_CARD_HI),
                                  LV_STATE_PRESSED);
        lv_obj_set_style_border_width(card, on ? 0 : 1, 0);
        lv_obj_set_style_border_color(card, lv_color_hex(COL_STROKE), 0);
    }

}

static void update_drawer_access(void);

static void drawer_refresh_language(void)
{
    if (!drawer_built)
        return;
    drawer_update_title();
    if (drawer_language_label) {
        char language_text[128];
        snprintf(language_text, sizeof(language_text), T(LANGUAGE_CURRENT),
                 localization_native_name(localization_language()));
        fit_label_font(drawer_language_label, language_text, font_body, font_small, 166);
    }
    if (drawer_layouts_label)
        fit_label_font(drawer_layouts_label, T(KEYBOARD_LAYOUTS), font_body, font_small, 166);
    if (drawer_links_label)
        fit_label_font(drawer_links_label, T(CONNECTIONS), font_body, font_small, 166);
    if (drawer_access_label)
        fit_label_font(drawer_access_label, T(ACCESS), font_body, font_small, 166);
    if (drawer_theme_label)
        fit_label_font(drawer_theme_label, T(THEME), font_body, font_small, 166);
    if (drawer_custom_label)
        fit_label_font(drawer_custom_label, T(CUSTOM_COLOR), font_body, font_small, 166);
    if (drawer_require_label)
        lv_label_set_text(drawer_require_label, T(REQUIRE_PASSWORD));
    if (drawer_pin_title_label)
        lv_label_set_text(drawer_pin_title_label, T(PIN_CODE));
    if (drawer_pin_save_label)
        lv_label_set_text(drawer_pin_save_label, T(PIN_SAVE));
    update_drawer_language_buttons();
    update_drawer_layout_buttons();
    update_drawer_theme_buttons();
    update_drawer_links();
    update_drawer_access();
}

/* Repaints everything that depends on the language or keyboard layout. */
static void refresh_layout_ui(void)
{
    if (drawer_built) {
        update_drawer_layout_buttons();
        drawer_refresh_language();
    }
    apply_text_language();
    update_link_label();
    update_connection();
}

static void drawer_language_clicked(lv_event_t *e)
{
    language_t language = (language_t)(intptr_t)lv_event_get_user_data(e);
    if (language == localization_language())
        return;
    localization_set_language(language, true);
    text_keyboard_set_language(language);
    refresh_layout_ui();
    apply_text_language();
}

static void drawer_layout_clicked(lv_event_t *e)
{
    language_t layout = (language_t)(intptr_t)lv_event_get_user_data(e);
    if (text_keyboard_toggle_layout(layout))
        refresh_layout_ui();
}

/* Access view: the require-password plate is lit while the password is on,
 * dimmed while it is off; the PIN plate shows the current secret. */
static void update_drawer_access(void)
{
    bool on = access_required();
    if (drawer_require_card) {
        switch_state(require_switch, on);
        lv_obj_set_style_bg_color(drawer_require_card,
                                  lv_color_hex(COL_CARD), 0);
        lv_obj_set_style_bg_color(drawer_require_card,
                                  lv_color_hex(COL_CARD_HI),
                                  LV_STATE_PRESSED);
        lv_obj_set_style_border_width(drawer_require_card, on ? 0 : 1, 0);
        lv_obj_set_style_border_color(drawer_require_card, lv_color_hex(COL_STROKE), 0);
    }
    if (drawer_require_label)
        lv_obj_set_style_text_color(drawer_require_label,
                                    lv_color_hex(on ? COL_TEXT : COL_EDGE), 0);
}

static void drawer_update_title(void)
{
    if (!drawer_title)
        return;
    const char *text = T(SETTINGS);
    if (drawer_view == DRAWER_VIEW_LANGUAGE)
        text = T(LANGUAGE);
    else if (drawer_view == DRAWER_VIEW_LAYOUTS)
        text = T(KEYBOARD_LAYOUTS);
    else if (drawer_view == DRAWER_VIEW_LINKS)
        text = T(CONNECTIONS);
    else if (drawer_view == DRAWER_VIEW_ACCESS)
        text = T(ACCESS);
    else if (drawer_view == DRAWER_VIEW_PIN)
        text = T(PIN_CODE);
    else if (drawer_view == DRAWER_VIEW_THEME)
        text = T(THEME);
    fit_label_font(drawer_title, text, font_title, font_body, 236);
}

static void drawer_set_view(int view)
{
    bool entering_main = view == DRAWER_VIEW_MAIN && drawer_view != DRAWER_VIEW_MAIN;
    drawer_view = view;
    if (view == DRAWER_VIEW_ACCESS) update_drawer_access();
    if (view == DRAWER_VIEW_LINKS) update_drawer_links();
    if (!drawer_built)
        return;
    if (view == DRAWER_VIEW_MAIN)
        lv_obj_clear_flag(drawer_main, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_main, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_LANGUAGE)
        lv_obj_clear_flag(drawer_language_view, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_language_view, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_LAYOUTS)
        lv_obj_clear_flag(drawer_layouts_view, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_layouts_view, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_LINKS)
        lv_obj_clear_flag(drawer_links_view, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_links_view, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_ACCESS)
        lv_obj_clear_flag(drawer_access_view, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_access_view, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_PIN)
        lv_obj_clear_flag(drawer_pin_view, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_pin_view, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_THEME)
        lv_obj_clear_flag(drawer_theme_view, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_theme_view, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_MAIN)
        lv_obj_add_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_clear_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);
    drawer_update_title();
    if (entering_main && drawer_shown)
        drawer_brightness_refresh();
}

static void drawer_begin_pull(void)
{
    if (!drawer_built)
        return;
    lv_anim_del(drawer_panel, drawer_anim_exec);
    lv_obj_clear_flag(drawer_shade, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);
    drawer_set_offset_value(0);
    drawer_shown = true;
    drawer_view = DRAWER_VIEW_MAIN;
    lv_obj_add_flag(drawer_language_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_layouts_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_links_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_access_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_pin_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_theme_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(drawer_main, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);
    drawer_refresh_language();
    drawer_brightness_refresh();
}

static bool drawer_drag_should_open(bool opening, int dy, uint32_t elapsed)
{
    int moved = opening ? dy : -dy;
    if (elapsed < 1)
        elapsed = 1;
    bool flick = moved >= 32 && (long)moved * 1000 / (long)elapsed >= 600;
    if (opening)
        return drawer_offset * 2 >= DRAWER_HEIGHT || flick;
    return drawer_offset * 2 >= DRAWER_HEIGHT && !flick;
}

static void drawer_finish_drag(bool open)
{
    drawer_animate(open, false);
}

static void drawer_shade_clicked(lv_event_t *e)
{
    (void)e;
    drawer_animate(false, false);
}

static void drawer_handle_clicked(lv_event_t *e)
{
    (void)e;
    drawer_animate(false, false);
}

static void drawer_back_clicked(lv_event_t *e)
{
    (void)e;
    drawer_set_view(DRAWER_VIEW_MAIN);
}

static bool drawer_back_action(void)
{
    if (theme_picker) {
        theme_picker_close();
        return true;
    }
    if (!drawer_shown)
        return false;
    if (drawer_view == DRAWER_VIEW_PIN) {
        drawer_set_view(DRAWER_VIEW_ACCESS);
        return true;
    }
    if (drawer_view != DRAWER_VIEW_MAIN) {
        drawer_set_view(DRAWER_VIEW_MAIN);
        return true;
    }
    drawer_animate(false, false);
    return true;
}

static void drawer_language_row_clicked(lv_event_t *e)
{
    (void)e;
    drawer_refresh_language();
    drawer_set_view(DRAWER_VIEW_LANGUAGE);
}

static void drawer_layouts_row_clicked(lv_event_t *e)
{
    (void)e;
    drawer_refresh_language();
    drawer_set_view(DRAWER_VIEW_LAYOUTS);
}

static void drawer_links_row_clicked(lv_event_t *e)
{
    (void)e;
    update_drawer_links();
    drawer_set_view(DRAWER_VIEW_LINKS);
}

static void drawer_link_clicked(lv_event_t *e)
{
    int which = (int)(intptr_t)lv_event_get_user_data(e);
    bool on = !link_settings_enabled(which);
    link_settings_set(which, on);
    switch (which) {
    case LINK_HTTP:
        servers_set_http_enabled(on);
#ifdef DISC_USB
        break;
    case LINK_USB:
        servers_sync_usb();
        break;
    case LINK_USB_WIFI_OFF:
        if (!on && wifi_suspended_by_usb) {
            if (!set_wlan0_up(true)) break;
            wifi_suspended_by_usb = false;
            if (wifi_resume_btn)
                lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
        }
#endif
        break;
    default:
        mdns_set_enabled(on);
        break;
    }
    update_drawer_links();
    update_connection();
    if (current_ip[0])
        update_link_label();
}

static void drawer_access_row_clicked(lv_event_t *e)
{
    (void)e;
    update_drawer_access();
    drawer_set_view(DRAWER_VIEW_ACCESS);
}

static void drawer_theme_row_clicked(lv_event_t *e)
{
    (void)e;
    drawer_set_view(DRAWER_VIEW_THEME);
}

static void drawer_require_clicked(lv_event_t *e)
{
    (void)e;
    access_set_required(!access_required());
    update_drawer_access();
    update_connection();
}

static void drawer_pin_card_clicked(lv_event_t *e)
{
    (void)e;
    lv_textarea_set_password_mode(drawer_pin_field, pin_hidden);
    lv_textarea_set_text(drawer_pin_field, access_secret());
    lv_label_set_text(drawer_pin_status, "");
    update_pin_dots();
    drawer_set_view(DRAWER_VIEW_PIN);
}

static void drawer_pin_save_clicked(lv_event_t *e)
{
    (void)e;
    if (!access_set_secret(lv_textarea_get_text(drawer_pin_field))) {
        lv_label_set_text(drawer_pin_status, T(PIN_INVALID));
        return;
    }
    update_drawer_access();
    update_connection();
    drawer_set_view(DRAWER_VIEW_ACCESS);
}

/* Toggle card in the connections view: the whole plate is the switch. An
 * enabled transport gets a bright card, a disabled one is dimmed back. */
static lv_obj_t *drawer_link_card(lv_obj_t *parent, lv_coord_t y, int which)
{
    lv_obj_t *card = lv_btn_create(parent);
    lv_obj_clear_flag(card, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    int width = (y < 110 || y > 240) ? 236 : 278;
    lv_obj_set_size(card, width, 42);
    lv_obj_set_pos(card, (360 - width) / 2, y);
    lv_obj_set_style_radius(card, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(card, 0, 0);
    lv_obj_set_style_pad_all(card, 0, 0);
    lv_obj_add_event_cb(card, drawer_link_clicked, LV_EVENT_CLICKED,
                        (void *)(intptr_t)which);

    const char *icon_sym = which == LINK_HTTP ? LV_SYMBOL_WIFI
                         : which == LINK_MDNS ? LV_SYMBOL_REFRESH
#ifdef DISC_USB
                         : which == LINK_USB  ? LV_SYMBOL_USB
#endif
                                              : LV_SYMBOL_SETTINGS;
    lv_obj_t *icon = lv_label_create(card);
    lv_label_set_text(icon, icon_sym);
    lv_obj_set_style_text_font(icon, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(icon, lv_color_hex(COL_ACCENT), 0);
    lv_obj_align(icon, LV_ALIGN_LEFT_MID, 19, 0);

    lv_obj_t *label = lv_label_create(card);
    lv_label_set_text(label, "");
    drawer_link_label[which] = label;
    lv_obj_set_width(label, 152);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(label, font_body, 0);
    lv_obj_align(label, LV_ALIGN_CENTER, 0, 0);

    lv_obj_t *desc = lv_label_create(card);
    drawer_link_desc[which] = desc;
    lv_label_set_text(desc, "");
    lv_obj_add_flag(desc, LV_OBJ_FLAG_HIDDEN);
    link_switch[which] = card_switch(card);
    return card;
}

static lv_obj_t *drawer_row(lv_obj_t *parent, lv_coord_t y, lv_event_cb_t cb, const char *text)
{
    lv_obj_t *row = lv_btn_create(parent);
    lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    int width = y < 100 || y > 260 ? 236 : 278;
    lv_obj_set_size(row, width, 42);
    lv_obj_set_pos(row, (360-width)/2, y);
    lv_obj_set_style_radius(row, 23, 0);
    lv_obj_set_style_shadow_width(row, 0, 0);
    lv_obj_set_style_pad_all(row, 0, 0);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD_HI), LV_STATE_PRESSED);
    lv_obj_add_event_cb(row, cb, LV_EVENT_CLICKED, NULL);
    for (int i = 0; i < 2; i++) {
        lv_obj_t *icon = lv_label_create(row);
        lv_label_set_text(icon, i ? LV_SYMBOL_RIGHT : text);
        lv_obj_set_style_text_font(icon, &lv_font_montserrat_14, 0);
        lv_obj_set_style_text_color(icon, lv_color_hex(COL_ACCENT), 0);
        lv_obj_align(icon, i ? LV_ALIGN_RIGHT_MID : LV_ALIGN_LEFT_MID, i ? -19 : 19, 0);
    }
    lv_obj_t *label = lv_label_create(row);
    lv_label_set_text(label, "");
    lv_obj_set_width(label, 166);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(label);
    return label;
}

static lv_obj_t *drawer_view_container(lv_obj_t *parent)
{
    lv_obj_t *view = lv_obj_create(parent);
    lv_obj_remove_style_all(view);
    lv_obj_set_size(view, 360, DRAWER_HEIGHT);
    lv_obj_set_pos(view, 0, 0);
    lv_obj_clear_flag(view, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    return view;
}

static void cert_close_clicked(lv_event_t *e)
{
    lv_obj_del_async((lv_obj_t *)lv_event_get_current_target(e));
}

static void cert_open_clicked(lv_event_t *e)
{
    (void)e;
    update_cert_label();
    lv_obj_t *overlay = lv_obj_create(lv_layer_top());
    lv_obj_remove_style_all(overlay);
    lv_obj_set_size(overlay, 360, 360);
    lv_obj_set_style_bg_color(overlay, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(overlay, LV_OPA_COVER, 0);
    lv_obj_add_flag(overlay, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(overlay, cert_close_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *text = lv_label_create(overlay);
    lv_label_set_text(text, cert_label ? lv_label_get_text(cert_label) : "");
    lv_obj_set_width(text, 280);
    lv_label_set_long_mode(text, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(text, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(text, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(text, lv_color_hex(COL_ACCENT), 0);
    lv_obj_center(text);
    lv_obj_t *close = lv_label_create(overlay);
    lv_label_set_text(close, LV_SYMBOL_CLOSE);
    lv_obj_set_style_text_font(close, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(close, lv_color_hex(COL_ACCENT), 0);
    lv_obj_align(close, LV_ALIGN_CENTER, 0, 142);
}

static void build_drawer(void)
{
    lv_obj_t *layer = lv_layer_top();

    drawer_shade = lv_obj_create(layer);
    lv_obj_remove_style_all(drawer_shade);
    lv_obj_set_size(drawer_shade, 360, 360);
    lv_obj_set_pos(drawer_shade, 0, 0);
    lv_obj_set_style_bg_color(drawer_shade, lv_color_hex(0x000000), 0);
    lv_obj_set_style_bg_opa(drawer_shade, LV_OPA_TRANSP, 0);
    lv_obj_clear_flag(drawer_shade, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(drawer_shade, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_flag(drawer_shade, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_event_cb(drawer_shade, drawer_shade_clicked, LV_EVENT_CLICKED, NULL);

    drawer_panel = lv_obj_create(layer);
    lv_obj_remove_style_all(drawer_panel);
    lv_obj_set_size(drawer_panel, 360, DRAWER_HEIGHT);
    lv_obj_set_pos(drawer_panel, 0, -DRAWER_HEIGHT);
    lv_obj_set_style_bg_color(drawer_panel, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(drawer_panel, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(drawer_panel, 44, 0);
    lv_obj_clear_flag(drawer_panel, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);

    drawer_main = drawer_view_container(drawer_panel);
    lv_obj_t *version = lv_label_create(drawer_main);
    lv_label_set_text(version, LV_SYMBOL_DOWNLOAD "   " APP_VERSION);
    lv_obj_set_style_text_font(version, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(version, lv_color_hex(COL_ACCENT), 0);
    lv_obj_align(version, LV_ALIGN_BOTTOM_MID, 0, -22);
    lv_obj_add_flag(version, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_ext_click_area(version, 24);
    lv_obj_add_event_cb(version, updates_open_event, LV_EVENT_CLICKED, NULL);

    drawer_brightness_arc = lv_arc_create(drawer_main);
    lv_obj_remove_style_all(drawer_brightness_arc);
    lv_obj_clear_flag(drawer_brightness_arc,
                      LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(drawer_brightness_arc, BRIGHTNESS_ARC_DIAMETER,
                    BRIGHTNESS_ARC_DIAMETER);
    lv_obj_center(drawer_brightness_arc);
    lv_arc_set_bg_angles(drawer_brightness_arc, BRIGHTNESS_ARC_START_ANGLE,
                         BRIGHTNESS_ARC_END_ANGLE);
    lv_obj_set_style_arc_color(drawer_brightness_arc, lv_color_hex(COL_STROKE),
                               LV_PART_MAIN);
    lv_obj_set_style_arc_width(drawer_brightness_arc, BRIGHTNESS_ARC_WIDTH,
                               LV_PART_MAIN);
    lv_obj_set_style_arc_rounded(drawer_brightness_arc, true, LV_PART_MAIN);
    lv_obj_set_style_arc_opa(drawer_brightness_arc, LV_OPA_COVER, LV_PART_MAIN);
    lv_obj_set_style_arc_color(drawer_brightness_arc, lv_color_hex(COL_ACCENT),
                               LV_PART_INDICATOR);
    lv_obj_set_style_arc_width(drawer_brightness_arc, BRIGHTNESS_ARC_WIDTH,
                               LV_PART_INDICATOR);
    lv_obj_set_style_arc_rounded(drawer_brightness_arc, true, LV_PART_INDICATOR);
    lv_obj_set_style_arc_opa(drawer_brightness_arc, LV_OPA_COVER, LV_PART_INDICATOR);
    lv_obj_add_flag(drawer_brightness_arc, LV_OBJ_FLAG_HIDDEN);

    drawer_language_label = drawer_row(drawer_main, 88, drawer_language_row_clicked, LV_SYMBOL_LIST);
    drawer_layouts_label = drawer_row(drawer_main, 134, drawer_layouts_row_clicked, LV_SYMBOL_KEYBOARD);
    drawer_links_label = drawer_row(drawer_main, 180, drawer_links_row_clicked, LV_SYMBOL_WIFI);
    drawer_access_label = drawer_row(drawer_main, 226, drawer_access_row_clicked, LV_SYMBOL_EDIT);
    drawer_theme_label = drawer_row(drawer_main, 272, drawer_theme_row_clicked, LV_SYMBOL_IMAGE);


    drawer_language_view = drawer_view_container(drawer_panel);
    drawer_layouts_view = drawer_view_container(drawer_panel);
    for (int i = 0; i < LANG_COUNT; ++i) {
        int slot = i % 6;
        int col = slot % DRAWER_COLUMNS;
        int row = slot / DRAWER_COLUMNS;
        drawer_language_btn[i] = drawer_choice_button(
            drawer_language_view, col, row, localization_native_name((language_t)i),
            drawer_language_clicked, i);
        drawer_layout_btn[i] = drawer_choice_button(
            drawer_layouts_view, col, row, localization_native_name((language_t)i),
            drawer_layout_clicked, i);
    }
    lv_obj_t *views[2] = {drawer_language_view, drawer_layouts_view};
    lv_event_cb_t cbs[2] = {lang_page_clicked, layout_page_clicked};
    lv_obj_t **labels[2] = {&lang_page_label, &layout_page_label};
    for (int v = 0; v < 2; ++v) {
        *labels[v] = lv_label_create(views[v]);
        lv_obj_set_style_text_font(*labels[v], &lv_font_montserrat_14, 0);
        lv_obj_set_style_text_color(*labels[v], lv_color_hex(COL_TEXT), 0);
        lv_obj_align(*labels[v], LV_ALIGN_CENTER, 0, 114);
        for (int s = -1; s <= 1; s += 2) {
            lv_obj_t *arr = lv_btn_create(views[v]);
            lv_obj_remove_style_all(arr);
            lv_obj_set_size(arr, 44, 44);
            lv_obj_align(arr, LV_ALIGN_CENTER, s * 62, 114);
            lv_obj_add_flag(arr, LV_OBJ_FLAG_CLICKABLE);
            lv_obj_add_event_cb(arr, cbs[v], LV_EVENT_CLICKED, (void *)(intptr_t)s);
            lv_obj_t *ic = lv_label_create(arr);
            lv_label_set_text(ic, s < 0 ? LV_SYMBOL_LEFT : LV_SYMBOL_RIGHT);
            lv_obj_set_style_text_font(ic, &lv_font_montserrat_14, 0);
            lv_obj_set_style_text_color(ic, lv_color_hex(COL_ACCENT), 0);
            lv_obj_center(ic);
        }
    }
    update_choice_pages();
    lv_obj_add_flag(drawer_language_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_layouts_view, LV_OBJ_FLAG_HIDDEN);

    /* Theme view: one swatch per palette; the selected one gets a ring. */
    drawer_theme_view = drawer_view_container(drawer_panel);
    for (int i = 0; i < THEME_COUNT; ++i) {
        lv_obj_t *sw = lv_btn_create(drawer_theme_view);
        lv_obj_clear_flag(sw, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
        lv_obj_set_size(sw, 44, 44);
        lv_obj_set_pos(sw, 46 + i * 56, 150);
        lv_obj_set_style_radius(sw, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_shadow_width(sw, 0, 0);
        lv_obj_set_style_pad_all(sw, 0, 0);
        lv_obj_set_style_bg_color(sw, lv_color_hex(theme_swatch(i)), 0);
        /* Swatches keep their own color when the theme changes. */
        lv_obj_set_user_data(sw, (void *)(intptr_t)1);
        lv_obj_add_event_cb(sw, drawer_theme_clicked, LV_EVENT_CLICKED, (void *)(intptr_t)i);
        drawer_theme_btn[i] = sw;
    }
    drawer_custom_label = drawer_row(drawer_theme_view, 216, drawer_custom_clicked, LV_SYMBOL_PLUS);
    update_drawer_theme_buttons();
    lv_obj_add_flag(drawer_theme_view, LV_OBJ_FLAG_HIDDEN);

    drawer_links_view = drawer_view_container(drawer_panel);
    int card_y = LINK_COUNT == 2 ? 128 : 104;
    for (int i = 0; i < LINK_COUNT; ++i) {
        drawer_link_card_obj[i] = drawer_link_card(drawer_links_view, card_y, i);
        card_y += 47;
    }
    cert_label = lv_label_create(drawer_links_view);
    lv_label_set_text(cert_label, "");
    lv_obj_add_flag(cert_label, LV_OBJ_FLAG_HIDDEN);
    lv_obj_t *cert_btn = lv_btn_create(drawer_links_view);
    lv_obj_remove_style_all(cert_btn);
    lv_obj_clear_flag(cert_btn, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(cert_btn, 40, 40);
    lv_obj_align(cert_btn, LV_ALIGN_BOTTOM_MID, 0, -20);
    lv_obj_add_flag(cert_btn, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(cert_btn, cert_open_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *shackle = lv_arc_create(cert_btn);
    lv_obj_remove_style_all(shackle);
    lv_obj_clear_flag(shackle, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(shackle, 10, 10);
    lv_arc_set_bg_angles(shackle, 180, 360);
    lv_obj_set_style_arc_width(shackle, 2, 0);
    lv_obj_set_style_arc_color(shackle, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_style_arc_opa(shackle, 0, LV_PART_INDICATOR);
    lv_obj_align(shackle, LV_ALIGN_CENTER, 0, -3);
    lv_obj_t *lock_body = lv_obj_create(cert_btn);
    lv_obj_remove_style_all(lock_body);
    lv_obj_clear_flag(lock_body, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(lock_body, 14, 10);
    lv_obj_set_style_radius(lock_body, 2, 0);
    lv_obj_set_style_bg_color(lock_body, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_style_bg_opa(lock_body, LV_OPA_COVER, 0);
    lv_obj_align(lock_body, LV_ALIGN_CENTER, 0, 4);
    lv_obj_add_flag(drawer_links_view, LV_OBJ_FLAG_HIDDEN);

    drawer_access_view = drawer_view_container(drawer_panel);
    drawer_require_card = lv_btn_create(drawer_access_view);
    lv_obj_clear_flag(drawer_require_card, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(drawer_require_card, 236, 42);
    lv_obj_set_pos(drawer_require_card, 62, 104);
    lv_obj_set_style_radius(drawer_require_card, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(drawer_require_card, 0, 0);
    lv_obj_set_style_pad_all(drawer_require_card, 0, 0);
    lv_obj_add_event_cb(drawer_require_card, drawer_require_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *req_icon = lv_label_create(drawer_require_card);
    lv_label_set_text(req_icon, LV_SYMBOL_EDIT);
    lv_obj_set_style_text_font(req_icon, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(req_icon, lv_color_hex(COL_ACCENT), 0);
    lv_obj_align(req_icon, LV_ALIGN_LEFT_MID, 19, 0);
    drawer_require_label = lv_label_create(drawer_require_card);
    lv_label_set_text(drawer_require_label, "");
    lv_obj_set_width(drawer_require_label, 140);
    lv_label_set_long_mode(drawer_require_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_require_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(drawer_require_label, font_body, 0);
    lv_obj_align(drawer_require_label, LV_ALIGN_CENTER, 0, 0);
    require_switch = card_switch(drawer_require_card);
    drawer_pin_card = lv_btn_create(drawer_access_view);
    lv_obj_clear_flag(drawer_pin_card, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(drawer_pin_card, 200, 44);
    lv_obj_set_pos(drawer_pin_card, 80, 272);
    lv_obj_set_style_radius(drawer_pin_card, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(drawer_pin_card, 0, 0);
    lv_obj_set_style_pad_all(drawer_pin_card, 0, 0);
    lv_obj_set_style_bg_color(drawer_pin_card, lv_color_hex(COL_ACCENT), 0);
    lv_obj_set_style_bg_color(drawer_pin_card, lv_color_hex(COL_ACCENT_HI), LV_STATE_PRESSED);
    lv_obj_add_event_cb(drawer_pin_card, drawer_pin_card_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *pin_title = lv_label_create(drawer_pin_card);
    drawer_pin_title_label = pin_title;
    lv_label_set_text(pin_title, T(PIN_CODE));
    lv_obj_set_width(pin_title, 180);
    lv_label_set_long_mode(pin_title, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(pin_title, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(pin_title, font_title, 0);
    lv_obj_set_style_text_color(pin_title, lv_color_hex(COL_INK), 0);
    lv_obj_center(pin_title);
    lv_obj_add_flag(drawer_access_view, LV_OBJ_FLAG_HIDDEN);

    drawer_pin_view = drawer_view_container(drawer_panel);
    drawer_pin_field = lv_textarea_create(drawer_pin_view);
    lv_textarea_set_one_line(drawer_pin_field, true);
    lv_textarea_set_max_length(drawer_pin_field, 6);
    lv_obj_add_flag(drawer_pin_field, LV_OBJ_FLAG_HIDDEN);
    for (int i = 0; i < 6; ++i) {
        lv_obj_t *dot = lv_obj_create(drawer_pin_view);
        lv_obj_remove_style_all(dot);
        lv_obj_set_size(dot, 10, 10);
        lv_obj_set_pos(dot, 125 + i * 20, 88);
        lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_bg_color(dot, lv_color_hex(COL_STROKE), 0);
        lv_obj_set_style_bg_opa(dot, LV_OPA_COVER, 0);
        drawer_pin_dots[i] = dot;
    }
    drawer_pin_status = lv_label_create(drawer_pin_view);
    lv_label_set_text(drawer_pin_status, "");
    lv_obj_set_width(drawer_pin_status, 280);
    lv_obj_set_style_text_align(drawer_pin_status, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(drawer_pin_status, font_small, 0);
    lv_obj_set_style_text_color(drawer_pin_status, lv_color_hex(COL_ERR), 0);
    lv_obj_align(drawer_pin_status, LV_ALIGN_TOP_MID, 0, 104);
    for (int r = 0; r < 4; ++r) {
        for (int c = 0; c < 3; ++c) {
            int code = r < 3 ? (r * 3 + c + 1) : (c == 0 ? -1 : (c == 1 ? 0 : -2));
            lv_obj_t *key = lv_btn_create(drawer_pin_view);
            lv_obj_clear_flag(key, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
            lv_obj_set_size(key, 62, 42);
            lv_obj_set_pos(key, 180 + (c - 1) * 72 - 31, 122 + r * 48);
            lv_obj_set_style_radius(key, LV_RADIUS_CIRCLE, 0);
            lv_obj_set_style_shadow_width(key, 0, 0);
            lv_obj_set_style_pad_all(key, 0, 0);
            lv_obj_set_style_bg_color(key, lv_color_hex(code == -2 ? COL_ACCENT : COL_CARD), 0);
            lv_obj_set_style_bg_color(key, lv_color_hex(code == -2 ? COL_ACCENT_HI : COL_CARD_HI),
                                      LV_STATE_PRESSED);
            lv_obj_add_event_cb(key, pin_pad_clicked, LV_EVENT_CLICKED, (void *)(intptr_t)code);
            lv_obj_t *lbl = lv_label_create(key);
            if (code == -1) {
                lv_label_set_text(lbl, LV_SYMBOL_BACKSPACE);
                lv_obj_set_style_text_font(lbl, &lv_font_montserrat_14, 0);
                lv_obj_set_style_text_color(lbl, lv_color_hex(COL_TEXT), 0);
            } else if (code == -2) {
                lv_label_set_text(lbl, LV_SYMBOL_OK);
                lv_obj_set_style_text_font(lbl, &lv_font_montserrat_14, 0);
                lv_obj_set_style_text_color(lbl, lv_color_hex(COL_INK), 0);
            } else {
                lv_label_set_text_fmt(lbl, "%d", code);
                lv_obj_set_style_text_font(lbl, &lv_font_montserrat_20, 0);
                lv_obj_set_style_text_color(lbl, lv_color_hex(COL_TEXT), 0);
            }
            lv_obj_center(lbl);
        }
    }
    drawer_pin_save_label = NULL;
    lv_obj_add_event_cb(drawer_pin_field, drawer_pin_save_clicked, LV_EVENT_READY, NULL);
    lv_obj_add_flag(drawer_pin_view, LV_OBJ_FLAG_HIDDEN);

    lv_obj_t *handle = lv_btn_create(drawer_panel);
    lv_obj_set_size(handle, 84, 28);
    lv_obj_align(handle, LV_ALIGN_TOP_MID, 0, 4);
    lv_obj_set_style_bg_opa(handle, LV_OPA_TRANSP, 0);
    lv_obj_set_style_shadow_width(handle, 0, 0);
    lv_obj_set_style_pad_all(handle, 0, 0);
    lv_obj_add_event_cb(handle, drawer_handle_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *grip = lv_obj_create(handle);
    lv_obj_remove_style_all(grip);
    lv_obj_clear_flag(grip, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(grip, 36, 4);
    lv_obj_add_flag(grip, LV_OBJ_FLAG_HIDDEN);

    drawer_title = lv_label_create(drawer_panel);
    lv_obj_set_width(drawer_title, 162);
    lv_label_set_long_mode(drawer_title, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_title, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(drawer_title, lv_color_hex(COL_TEXT), 0);
    lv_obj_align(drawer_title, LV_ALIGN_CENTER, 0, -120);

    drawer_back_btn = create_back_arrow(drawer_panel, drawer_back_clicked);
    lv_obj_add_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);

    drawer_built = true;
    drawer_shown = false;
    drawer_view = DRAWER_VIEW_MAIN;
    drawer_set_view(DRAWER_VIEW_MAIN);
    drawer_refresh_language();
}

/* ------------------------------------------------------------------ */
/* Updates screen (ported one-to-one from the podcasts app)             */
/* ------------------------------------------------------------------ */

static lv_obj_t *updates_hint(lv_obj_t *list, const char *text)
{
    lv_obj_t *label = lv_label_create(list);
    lv_obj_set_width(label, 232);
    lv_obj_set_style_pad_top(label, 0, 0);
    lv_obj_set_style_pad_bottom(label, 18, 0);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(label, font_body, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(COL_MUTED), 0);
    lv_label_set_text(label, text);
    return label;
}

static lv_obj_t *updates_row(lv_obj_t *list, lv_coord_t height, lv_event_cb_t cb, void *data)
{
    lv_obj_t *row = lv_btn_create(list);
    /* Focus animation on a partially visible row fights the finger drag. */
    lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_width(row, lv_pct(100));
    lv_obj_set_height(row, height);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD_HI), LV_STATE_PRESSED);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD_HI), LV_STATE_DISABLED);
    lv_obj_set_style_radius(row, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(row, 0, 0);
    lv_obj_set_style_pad_all(row, 0, 0);
    lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLLABLE);
    if (cb)
        lv_obj_add_event_cb(row, cb, LV_EVENT_CLICKED, data);
    return row;
}

static void notes_close_clicked(lv_event_t *e)
{
    lv_obj_del_async((lv_obj_t *)lv_event_get_current_target(e));
}

static void notes_back_clicked(lv_event_t *e)
{
    lv_obj_del_async(lv_obj_get_parent((lv_obj_t *)lv_event_get_current_target(e)));
}

static void notes_open_clicked(lv_event_t *e)
{
    const char *full = (const char *)lv_event_get_user_data(e);
    if (!full || !*full)
        return;
    lv_obj_t *overlay = lv_obj_create(lv_layer_top());
    lv_obj_remove_style_all(overlay);
    lv_obj_set_size(overlay, 360, 360);
    lv_obj_set_style_bg_color(overlay, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(overlay, LV_OPA_COVER, 0);
    lv_obj_add_flag(overlay, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_event_cb(overlay, notes_close_clicked, LV_EVENT_CLICKED, NULL);
    create_back_arrow(overlay, notes_back_clicked);
    lv_obj_t *text = lv_label_create(overlay);
    lv_label_set_text(text, full);
    lv_obj_set_width(text, 272);
    lv_obj_align(text, LV_ALIGN_TOP_MID, 0, 108);
    lv_label_set_long_mode(text, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(text, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(text, font_body, 0);
    lv_obj_set_style_text_color(text, lv_color_hex(COL_TEXT), 0);
}

static void updates_back(void);
static void confirm_exit(lv_event_t *event);

static void release_clicked(lv_event_t *event)
{
    updates_release_index = (int)(intptr_t)lv_event_get_user_data(event);
    updates_redraw = true;
}

/* The disabled button turns light; its white label would vanish on it. */
static void updates_disable_install(lv_obj_t *btn)
{
    lv_obj_add_state(btn, LV_STATE_DISABLED);
    lv_obj_t *label = lv_obj_get_child(btn, 0);
    if (label)
        lv_obj_set_style_text_color(label, lv_color_hex(COL_MUTED), 0);
}

static void install_clicked(lv_event_t *event)
{
    lv_obj_t *btn = (lv_obj_t *)lv_event_get_current_target(event);
    updates_disable_install(btn);
    updates_backend_install(updates_release_index);
    updates_release_index = -1;
    updates_redraw = true;
}

static void updates_models_event(models_event_t event)
{
    const updates_t *u = updates_backend();
    models_offer_t offer = updates_backend_models_offer(u);
    bool start_install = false;
    models_flow_t next =
        updates_models_flow_step(updates_models_flow, event, &offer, u, &start_install);
    if (start_install && !updates_backend_models_install(offer.index))
        next = MODELS_FLOW_ERROR;
    updates_models_flow = next;
    updates_redraw = true;
}

static void updates_models_open_clicked(lv_event_t *event)
{
    (void)event;
    if (updates_models_flow == MODELS_FLOW_NONE)
        updates_models_event(MODELS_EVENT_OPEN);
}

static void updates_models_primary_clicked(lv_event_t *event)
{
    (void)event;
    if (updates_models_flow == MODELS_FLOW_CONFIRM)
        updates_models_event(MODELS_EVENT_CONFIRM);
    else if (updates_models_flow == MODELS_FLOW_ERROR)
        updates_models_event(MODELS_EVENT_RETRY);
    else if (updates_models_flow == MODELS_FLOW_SUCCESS)
        updates_models_event(MODELS_EVENT_CLOSE);
}

static void updates_models_secondary_clicked(lv_event_t *event)
{
    (void)event;
    updates_models_event(MODELS_EVENT_CANCEL);
}

static lv_obj_t *updates_models_button(lv_obj_t *screen, lv_event_cb_t cb)
{
    lv_obj_t *btn = lv_btn_create(screen);
    lv_obj_clear_flag(btn, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(btn, 152, 40);
    lv_obj_set_style_radius(btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(btn, 0, 0);
    lv_obj_set_style_pad_all(btn, 0, 0);
    lv_obj_add_event_cb(btn, cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *label = lv_label_create(btn);
    lv_label_set_text(label, "");
    lv_obj_set_style_text_font(label, font_body, 0);
    lv_obj_center(label);
    lv_obj_add_flag(btn, LV_OBJ_FLAG_HIDDEN);
    return btn;
}

static void updates_models_button_show(lv_obj_t *btn, const char *text, lv_coord_t y,
                                       bool primary)
{
    if (!btn)
        return;
    lv_obj_clear_flag(btn, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_state(btn, LV_STATE_DISABLED);
    lv_obj_set_pos(btn, 104, y);
    lv_obj_set_style_bg_color(btn, lv_color_hex(primary ? COL_ACCENT : COL_CARD), 0);
    lv_obj_set_style_bg_color(btn,
                              lv_color_hex(primary ? COL_ACCENT_HI : COL_CARD_HI),
                              LV_STATE_PRESSED);
    lv_obj_t *label = lv_obj_get_child(btn, 0);
    if (label) {
        lv_label_set_text(label, text);
        lv_obj_set_style_text_color(label, lv_color_hex(primary ? COL_INK : COL_TEXT), 0);
    }
}

static void updates_open_action(void)
{
    if (!updates_screen) {
        updates_screen = new_screen();
        updates_title = lv_label_create(updates_screen);
        lv_obj_set_size(updates_title, 162, font_title->line_height);
        lv_label_set_long_mode(updates_title, LV_LABEL_LONG_DOT);
        lv_obj_set_style_text_align(updates_title, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_style_text_font(updates_title, font_title, 0);
        lv_obj_set_style_text_color(updates_title, lv_color_hex(COL_TEXT), 0);
        lv_obj_align(updates_title, LV_ALIGN_CENTER, 0, -120);
        lv_label_set_text(updates_title, T(UPDATES));
        updates_list = lv_obj_create(updates_screen);
        lv_obj_remove_style_all(updates_list);
        lv_obj_set_pos(updates_list, 41, 86);
        lv_obj_set_size(updates_list, 278, 192);
        lv_obj_set_flex_flow(updates_list, LV_FLEX_FLOW_COLUMN);
        lv_obj_t *check_btn = lv_btn_create(updates_screen);
        updates_check_btn = check_btn;
        lv_obj_clear_flag(check_btn, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
        lv_obj_set_size(check_btn, 178, 44);
        lv_obj_align(check_btn, LV_ALIGN_CENTER, 0, 114);
        lv_obj_set_style_radius(check_btn, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_shadow_width(check_btn, 0, 0);
        lv_obj_set_style_bg_color(check_btn, lv_color_hex(COL_CARD_HI), 0);
        lv_obj_set_style_bg_color(check_btn, lv_color_hex(COL_STROKE), LV_STATE_PRESSED);
        lv_obj_add_event_cb(check_btn, updates_open_event, LV_EVENT_CLICKED, NULL);
        lv_obj_t *check_lbl = lv_label_create(check_btn);
        lv_label_set_text(check_lbl, LV_SYMBOL_REFRESH);
        lv_obj_set_style_text_font(check_lbl, &lv_font_montserrat_20, 0);
        lv_obj_set_style_text_color(check_lbl, lv_color_hex(COL_ACCENT), 0);
        lv_obj_center(check_lbl);
        updates_models_btn_secondary =
            updates_models_button(updates_screen, updates_models_secondary_clicked);
        updates_models_btn_primary =
            updates_models_button(updates_screen, updates_models_primary_clicked);
        lv_obj_set_flex_align(updates_list, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER,
                              LV_FLEX_ALIGN_CENTER);
        lv_obj_set_style_pad_row(updates_list, 6, 0);
        lv_obj_set_style_pad_all(updates_list, 0, 0);
        lv_obj_set_style_pad_left(updates_list, 4, 0);
        lv_obj_set_style_pad_right(updates_list, 4, 0);
        /* Keep the last row fully visible above the curved edge. */
        lv_obj_set_style_pad_bottom(updates_list, 75, 0);
        lv_obj_set_scroll_dir(updates_list, LV_DIR_VER);
        lv_obj_set_scrollbar_mode(updates_list, LV_SCROLLBAR_MODE_AUTO);
        ui_add_back_arrow(updates_screen);
    }
    updates_release_index = -1;
    updates_models_flow = MODELS_FLOW_NONE;
    updates_redraw = true;
    updates_backend_check();
    on_updates_screen = true;
    lv_scr_load(updates_screen);
}

static void updates_open_event(lv_event_t *event)
{
    (void)event;
    drawer_animate(false, true);
    updates_open_action();
}

static void updates_back(void)
{
    if (updates_models_flow != MODELS_FLOW_NONE) {
        updates_models_event(MODELS_EVENT_CANCEL);
        return;
    }
    if (updates_release_index >= 0) {
        updates_release_index = -1;
        updates_redraw = true;
    } else {
        on_updates_screen = false;
        updates_models_flow = MODELS_FLOW_NONE;
        lv_scr_load(main_screen);
    }
}

static void updates_format_size(uint64_t bytes, char *out, size_t out_size)
{
    if (bytes >= 1024ull * 1024ull * 1024ull)
        snprintf(out, out_size, "%.2f GB", (double)bytes / (1024.0 * 1024.0 * 1024.0));
    else if (bytes >= 1024ull * 1024ull)
        snprintf(out, out_size, "%.1f MB", (double)bytes / (1024.0 * 1024.0));
    else
        snprintf(out, out_size, "%.0f KB", (double)bytes / 1024.0);
}

static lv_obj_t *updates_models_label(lv_obj_t *list, const char *text, const lv_font_t *font,
                                      uint32_t color, lv_coord_t width, lv_coord_t pad_bottom)
{
    lv_obj_t *label = lv_label_create(list);
    lv_label_set_text(label, text);
    lv_obj_set_width(label, width);
    lv_label_set_long_mode(label, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(label, font, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_set_style_pad_top(label, 0, 0);
    lv_obj_set_style_pad_bottom(label, pad_bottom, 0);
    return label;
}

static lv_obj_t *updates_models_badge(lv_obj_t *list, bool ok)
{
    lv_obj_t *badge = lv_obj_create(list);
    lv_obj_remove_style_all(badge);
    lv_obj_set_size(badge, 76, 76);
    lv_obj_set_style_radius(badge, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(badge, lv_color_hex(COL_CARD_HI), 0);
    lv_obj_set_style_bg_opa(badge, LV_OPA_COVER, 0);
    lv_obj_clear_flag(badge, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_t *icon = lv_label_create(badge);
    lv_label_set_text(icon, ok ? LV_SYMBOL_OK : LV_SYMBOL_WARNING);
    lv_obj_set_style_text_font(icon, &lv_font_montserrat_40, 0);
    lv_obj_set_style_text_color(icon, lv_color_hex(ok ? COL_ACCENT : COL_ERR), 0);
    lv_obj_center(icon);
    return badge;
}

static void render_updates_models(const updates_t *u, const models_offer_t *offer,
                                  const char *status, lv_obj_t **progress_label)
{
    lv_obj_set_style_pad_top(updates_list, 0, 0);
    lv_obj_set_style_pad_bottom(updates_list, 0, 0);
    if (updates_models_flow == MODELS_FLOW_CONFIRM) {
        lv_obj_set_size(updates_list, 278, 150);
        lv_obj_add_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_set_scrollbar_mode(updates_list, LV_SCROLLBAR_MODE_OFF);
        char text[192], size_text[32], space_text[32];
        snprintf(text, sizeof(text), T(MODELS_VERSION), APP_VERSION);
        updates_models_label(updates_list, text, font_body, COL_TEXT, 244, 2);
        updates_format_size(offer->size, size_text, sizeof(size_text));
        snprintf(text, sizeof(text), T(MODELS_SIZE), size_text);
        updates_models_label(updates_list, text, font_body, COL_TEXT, 244, 2);
        updates_format_size(offer->space, space_text, sizeof(space_text));
        snprintf(text, sizeof(text), T(MODELS_SPACE), space_text);
        updates_models_label(updates_list, text, font_body, COL_TEXT, 244, 4);
        updates_models_label(updates_list, T(MODELS_LICENSE), font_small, COL_MUTED, 244, 0);
        updates_models_button_show(updates_models_btn_secondary, T(CANCEL), 242, false);
        updates_models_button_show(updates_models_btn_primary, T(MODELS_INSTALL), 288, true);
        if (u->busy && updates_models_btn_primary)
            lv_obj_add_state(updates_models_btn_primary, LV_STATE_DISABLED);
    } else if (updates_models_flow == MODELS_FLOW_MANUAL) {
        lv_obj_set_size(updates_list, 278, 180);
        lv_obj_set_style_pad_top(updates_list, 12, 0);
        lv_obj_add_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_set_scrollbar_mode(updates_list, LV_SCROLLBAR_MODE_OFF);
        char text[512];
        snprintf(text, sizeof(text), T(MODELS_MANUAL),
                 "fiio-disc-host/models/wave-classifiers/v1",
                 "apps/fiio-disc-host/models/wave-classifiers/v1");
        updates_models_label(updates_list, text, font_small, COL_TEXT, 244, 0);
        updates_models_button_show(updates_models_btn_secondary, T(MODELS_BACK), 288, false);
    } else if (updates_models_flow == MODELS_FLOW_RUNNING) {
        lv_obj_set_size(updates_list, 278, 190);
        lv_obj_clear_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
        updates_models_label(updates_list, T(MODELS_RUNNING), font_body, COL_TEXT, 244, 10);
        char status_text[160];
        const char *label = status ? status : T(DOWNLOADING);
        if (u->percent > 0)
            snprintf(status_text, sizeof(status_text), "%s %d%%", label, u->percent);
        else
            snprintf(status_text, sizeof(status_text), "%s", label);
        *progress_label =
            updates_models_label(updates_list, status_text, font_body, COL_ACCENT, 244, 10);
        lv_obj_t *bar = lv_bar_create(updates_list);
        lv_obj_set_size(bar, 200, 5);
        lv_obj_set_style_bg_color(bar, lv_color_hex(COL_CARD_HI), LV_PART_MAIN);
        lv_obj_set_style_bg_color(bar, lv_color_hex(COL_ACCENT), LV_PART_INDICATOR);
        lv_obj_set_style_radius(bar, LV_RADIUS_CIRCLE, LV_PART_MAIN);
        lv_obj_set_style_radius(bar, LV_RADIUS_CIRCLE, LV_PART_INDICATOR);
        lv_bar_set_value(bar, u->percent, LV_ANIM_OFF);
        updates_models_bar = bar;
    } else if (updates_models_flow == MODELS_FLOW_SUCCESS) {
        lv_obj_set_size(updates_list, 278, 180);
        lv_obj_clear_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
        updates_models_badge(updates_list, true);
        updates_models_label(updates_list, T(MODELS_INSTALLED), font_body, COL_TEXT, 244, 0);
        updates_models_button_show(updates_models_btn_primary, T(MODELS_DONE), 288, true);
    } else if (updates_models_flow == MODELS_FLOW_ERROR) {
        lv_obj_set_size(updates_list, 278, 150);
        lv_obj_add_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_set_scrollbar_mode(updates_list, LV_SCROLLBAR_MODE_OFF);
        updates_models_badge(updates_list, false);
        updates_models_label(updates_list, T(MODELS_FAILED), font_body, COL_ERR, 244, 0);
        updates_models_button_show(updates_models_btn_secondary, T(MODELS_BACK), 242, false);
        updates_models_button_show(updates_models_btn_primary, T(MODELS_RETRY), 288, true);
        if (u->busy && updates_models_btn_primary)
            lv_obj_add_state(updates_models_btn_primary, LV_STATE_DISABLED);
    }
}

static void render_updates(void)
{
    const updates_t *u = updates_backend();
    models_offer_t offer = updates_backend_models_offer(u);
    if (updates_models_flow == MODELS_FLOW_RUNNING) {
        bool ignored = false;
        models_flow_t next =
            updates_models_flow_step(updates_models_flow, MODELS_EVENT_TICK, &offer, u, &ignored);
        if (next != updates_models_flow) {
            updates_models_flow = next;
            updates_redraw = true;
        }
    }
    const char *status = u->status ? localization_status(u->status) : NULL;
    if (!updates_redraw && updates_last_percent == u->percent &&
        updates_last_status == u->status)
        return;
    updates_redraw = false;
    static lv_obj_t *progress_label;
    if (u->busy && status && updates_last_status == u->status && progress_label &&
        u->percent > 0) {
        lv_label_set_text_fmt(progress_label, "%s %d%%", status, u->percent);
        if (updates_models_bar)
            lv_bar_set_value(updates_models_bar, u->percent, LV_ANIM_OFF);
        updates_last_percent = u->percent;
        return;
    }
    progress_label = NULL;
    updates_models_bar = NULL;
    updates_last_percent = u->percent;
    updates_last_status = u->status;
    lv_obj_clean(updates_list);
    lv_obj_scroll_to_y(updates_list, 0, LV_ANIM_OFF);
    if (updates_models_btn_primary)
        lv_obj_add_flag(updates_models_btn_primary, LV_OBJ_FLAG_HIDDEN);
    if (updates_models_btn_secondary)
        lv_obj_add_flag(updates_models_btn_secondary, LV_OBJ_FLAG_HIDDEN);
    if (updates_back_btn) {
        if (updates_models_flow == MODELS_FLOW_RUNNING)
            lv_obj_add_flag(updates_back_btn, LV_OBJ_FLAG_HIDDEN);
        else
            lv_obj_clear_flag(updates_back_btn, LV_OBJ_FLAG_HIDDEN);
    }
    if (updates_check_btn) {
        if (updates_models_flow != MODELS_FLOW_NONE ||
            (updates_release_index >= 0 && updates_release_index < u->count))
            lv_obj_add_flag(updates_check_btn, LV_OBJ_FLAG_HIDDEN);
        else
            lv_obj_clear_flag(updates_check_btn, LV_OBJ_FLAG_HIDDEN);
    }
    if (updates_models_flow != MODELS_FLOW_NONE) {
        if (updates_title) {
            lv_obj_clear_flag(updates_title, LV_OBJ_FLAG_HIDDEN);
            lv_label_set_text(updates_title, T(MODELS_TITLE));
        }
        render_updates_models(u, &offer, status, &progress_label);
        return;
    }
    lv_obj_set_style_pad_top(updates_list, 0, 0);
    lv_obj_set_style_pad_bottom(updates_list, 75, 0);
    lv_obj_set_scrollbar_mode(updates_list, LV_SCROLLBAR_MODE_AUTO);
    bool in_release = updates_release_index >= 0 && updates_release_index < u->count;
    if (updates_check_btn) {
        if (in_release) lv_obj_add_flag(updates_check_btn, LV_OBJ_FLAG_HIDDEN);
        else lv_obj_clear_flag(updates_check_btn, LV_OBJ_FLAG_HIDDEN);
    }
    if (!in_release) {
        char version_text[64];
        snprintf(version_text, sizeof(version_text), T(CURRENT_VERSION), APP_VERSION);
        updates_hint(updates_list, version_text);
    }
    if (status) {
        char status_text[160];
        if (u->busy && u->percent > 0)
            snprintf(status_text, sizeof(status_text), "%s %d%%", status, u->percent);
        else
            snprintf(status_text, sizeof(status_text), "%s", status);
        progress_label = updates_hint(updates_list, status_text);
        if (u->installed) {
            lv_obj_clean(updates_list);
            lv_obj_clear_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
            lv_obj_set_size(updates_list, 278, 252);
            if (updates_check_btn)
                lv_obj_add_flag(updates_check_btn, LV_OBJ_FLAG_HIDDEN);
            if (updates_back_btn)
                lv_obj_add_flag(updates_back_btn, LV_OBJ_FLAG_HIDDEN);
            if (updates_title)
                lv_obj_add_flag(updates_title, LV_OBJ_FLAG_HIDDEN);
            lv_obj_t *badge = lv_obj_create(updates_list);
            lv_obj_remove_style_all(badge);
            lv_obj_set_size(badge, 76, 76);
            lv_obj_set_style_radius(badge, LV_RADIUS_CIRCLE, 0);
            lv_obj_set_style_bg_color(badge, lv_color_hex(COL_CARD_HI), 0);
            lv_obj_set_style_bg_opa(badge, LV_OPA_COVER, 0);
            lv_obj_clear_flag(badge, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
            lv_obj_t *icon = lv_label_create(badge);
            lv_label_set_text(icon, LV_SYMBOL_OK);
            lv_obj_set_style_text_font(icon, &lv_font_montserrat_40, 0);
            lv_obj_set_style_text_color(icon, lv_color_hex(COL_ACCENT), 0);
            lv_obj_center(icon);
            updates_hint(updates_list, status_text);
            lv_obj_t *row = lv_btn_create(updates_screen);
            lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
            lv_obj_set_size(row, 178, 44);
            lv_obj_set_pos(row, 91, 272);
            lv_obj_set_style_radius(row, LV_RADIUS_CIRCLE, 0);
            lv_obj_set_style_shadow_width(row, 0, 0);
            lv_obj_set_style_bg_color(row, lv_color_hex(COL_ACCENT), 0);
            lv_obj_set_style_bg_color(row, lv_color_hex(COL_ACCENT_HI), LV_STATE_PRESSED);
            lv_obj_add_event_cb(row, confirm_exit, LV_EVENT_CLICKED, NULL);
            lv_obj_t *label = lv_label_create(row);
            lv_label_set_text(label, T(EXIT));
            lv_obj_set_style_text_font(label, font_body, 0);
            lv_obj_set_style_text_color(label, lv_color_hex(COL_INK), 0);
            lv_obj_center(label);
            return;
        }
        if (u->busy)
            return;
    }
    if (updates_release_index >= 0 && updates_release_index < u->count) {
        const release_t *r = &u->items[updates_release_index];
        lv_label_set_text(updates_title, r->tag);
        lv_obj_t *badge = lv_obj_create(updates_list);
        lv_obj_remove_style_all(badge);
        lv_obj_set_size(badge, 76, 76);
        lv_obj_set_style_radius(badge, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_bg_color(badge, lv_color_hex(COL_CARD_HI), 0);
        lv_obj_set_style_bg_opa(badge, LV_OPA_COVER, 0);
        lv_obj_clear_flag(badge, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_t *icon = lv_label_create(badge);
        lv_label_set_text(icon, r->available ? LV_SYMBOL_DOWNLOAD : LV_SYMBOL_OK);
        lv_obj_set_style_text_font(icon, &lv_font_montserrat_40, 0);
        lv_obj_set_style_text_color(icon, lv_color_hex(COL_ACCENT), 0);
        lv_obj_center(icon);
        lv_obj_t *wn = lv_label_create(updates_list);
        lv_label_set_text(wn, localization_language() == LANG_RU ? "Что нового" : "What's new");
        lv_obj_set_width(wn, lv_pct(100));
        lv_obj_set_style_text_align(wn, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_style_text_font(wn, font_title, 0);
        lv_obj_set_style_text_color(wn, lv_color_hex(COL_TEXT), 0);
        lv_obj_set_style_pad_top(wn, 14, 0);
        lv_obj_clear_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_set_size(updates_list, 278, 252);
        const char *full_notes = r->notes[0] ? r->notes : T(NO_RELEASE_NOTES);
        lv_obj_t *notes = lv_label_create(updates_list);
        lv_label_set_text(notes, full_notes);
        lv_obj_set_size(notes, lv_pct(100), 42);
        lv_label_set_long_mode(notes, LV_LABEL_LONG_DOT);
        lv_obj_set_style_text_align(notes, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_style_text_font(notes, font_small, 0);
        lv_obj_set_style_text_color(notes, lv_color_hex(COL_MUTED), 0);
        lv_obj_add_flag(notes, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_event_cb(notes, notes_open_clicked, LV_EVENT_LONG_PRESSED, (void *)full_notes);
        lv_obj_t *row = lv_btn_create(updates_screen);
        lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
        lv_obj_set_size(row, 178, 44);
        lv_obj_set_pos(row, 91, 272);
        lv_obj_set_style_radius(row, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_shadow_width(row, 0, 0);
        lv_obj_set_style_bg_color(row, lv_color_hex(r->available ? COL_ACCENT : COL_CARD), 0);
        lv_obj_set_style_bg_color(row, lv_color_hex(r->available ? COL_ACCENT_HI : COL_CARD_HI), LV_STATE_PRESSED);
        lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD_HI), LV_STATE_DISABLED);
        if (r->available && !u->busy)
            lv_obj_add_event_cb(row, install_clicked, LV_EVENT_CLICKED, NULL);
        else if (u->busy)
            lv_obj_add_state(row, LV_STATE_DISABLED);
        lv_obj_t *label = lv_label_create(row);
        lv_label_set_text(label, r->available ? (localization_language() == LANG_RU ? "Установить" : "Install") : r->tag);
        lv_obj_set_style_text_font(label, font_body, 0);
        lv_obj_set_style_text_color(label,
                                    lv_color_hex(r->available ? (u->busy ? COL_MUTED : COL_INK) : COL_TEXT), 0);
        lv_obj_center(label);
        return;
    }
    lv_obj_add_flag(updates_list, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(updates_list, 278, 192);
    lv_label_set_text(updates_title, T(UPDATES));
    for (int i = 0; i < u->count && i < 2; ++i) {
        const release_t *r = &u->items[i];
        lv_obj_t *row = updates_row(updates_list, 42, release_clicked, (void *)(intptr_t)i);
        lv_obj_t *label = lv_label_create(row);
        lv_label_set_text(label, r->tag);
        lv_obj_set_style_text_font(label, font_body, 0);
        lv_obj_set_style_text_color(label,
                                    lv_color_hex(r->available ? COL_LINK : COL_TEXT), 0);
        lv_obj_center(label);
        if (r->available || !strcmp(r->tag, "v" APP_VERSION)) {
            lv_obj_t *mark = lv_label_create(row);
            lv_label_set_text(mark, r->available ? LV_SYMBOL_DOWNLOAD : LV_SYMBOL_OK);
            lv_obj_set_style_text_font(mark, &lv_font_montserrat_14, 0);
            lv_obj_set_style_text_color(mark, lv_color_hex(COL_ACCENT), 0);
            lv_obj_align(mark, LV_ALIGN_LEFT_MID, 16, 0);
        }
        lv_obj_t *chev = lv_label_create(row);
        lv_label_set_text(chev, LV_SYMBOL_RIGHT);
        lv_obj_set_style_text_font(chev, &lv_font_montserrat_14, 0);
        lv_obj_set_style_text_color(chev, lv_color_hex(COL_ACCENT), 0);
        lv_obj_align(chev, LV_ALIGN_RIGHT_MID, -16, 0);
    }
    lv_obj_t *models_row =
        updates_row(updates_list, 42, u->busy ? NULL : updates_models_open_clicked, NULL);
    if (u->busy)
        lv_obj_add_state(models_row, LV_STATE_DISABLED);
    lv_obj_t *models_label = lv_label_create(models_row);
    lv_label_set_text(models_label, T(MODELS_ACTION));
    lv_obj_set_style_text_font(models_label, font_small, 0);
    lv_obj_set_style_text_color(models_label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(models_label);
    if (offer.has_package) {
        lv_obj_t *mark = lv_label_create(models_row);
        lv_label_set_text(mark, LV_SYMBOL_DOWNLOAD);
        lv_obj_set_style_text_font(mark, &lv_font_montserrat_14, 0);
        lv_obj_set_style_text_color(mark, lv_color_hex(COL_ACCENT), 0);
        lv_obj_align(mark, LV_ALIGN_LEFT_MID, 16, 0);
    }
    lv_obj_t *models_chev = lv_label_create(models_row);
    lv_label_set_text(models_chev, LV_SYMBOL_RIGHT);
    lv_obj_set_style_text_font(models_chev, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(models_chev, lv_color_hex(COL_ACCENT), 0);
    lv_obj_align(models_chev, LV_ALIGN_RIGHT_MID, -16, 0);
}

/* ------------------------------------------------------------------ */
/* Exit dialog                                                         */
/* ------------------------------------------------------------------ */

/* The pull-out edge tab with the exit chevrons (ported from the podcasts
 * app): swiping right from the left edge slides a white tab in and, past
 * EXIT_SWIPE, opens the exit confirmation. */
enum { EDGE_DIAMETER = 144 };
static lv_obj_t *exit_edge;
static lv_obj_t *edge_chevrons;
static int32_t edge_pull;

static void set_edge_pull(void *object, int32_t pull)
{
    edge_pull = pull;
    lv_obj_set_x(object, pull - EDGE_DIAMETER);
    lv_obj_set_x(edge_chevrons, EDGE_DIAMETER - pull / 2 - 9);
    if (pull >= 14)
        lv_obj_clear_flag(edge_chevrons, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(edge_chevrons, LV_OBJ_FLAG_HIDDEN);
}

static void hide_edge(lv_anim_t *animation)
{
    (void)animation;
    lv_obj_add_flag(exit_edge, LV_OBJ_FLAG_HIDDEN);
}

static void ui_edge_swipe_progress(unsigned distance)
{
    /* Only the main-screen exit gesture needs the large animated overlay. */
    if (drawer_shown || lv_scr_act() != main_screen || (!distance && !edge_pull))
        return;
    lv_anim_del(exit_edge, set_edge_pull);
    if (!distance) {
        set_edge_pull(exit_edge, 0);
        lv_obj_add_flag(exit_edge, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    /* Resistance increases as the tab approaches its maximum pull. */
    set_edge_pull(exit_edge, 64 * distance / (distance + 64));
    lv_obj_clear_flag(exit_edge, LV_OBJ_FLAG_HIDDEN);
}

static void ui_edge_swipe_release(bool activate)
{
    if (activate)
        navigate_back(NULL);
    if (!edge_pull)
        return;

    lv_anim_t animation;
    lv_anim_init(&animation);
    lv_anim_set_var(&animation, exit_edge);
    lv_anim_set_exec_cb(&animation, set_edge_pull);
    lv_anim_set_values(&animation, edge_pull, 0);
    lv_anim_set_time(&animation, 300);
    lv_anim_set_path_cb(&animation, lv_anim_path_overshoot);
    lv_anim_set_ready_cb(&animation, hide_edge);
    lv_anim_start(&animation);
}

static bool ui_back_on_swipe(void)
{
    if (round_panel) { round_close(); return true; }
    if (!drawer_shown && lv_scr_act() == main_screen)
        return false;
    navigate_back(NULL);
    return true;
}

/* Keep the battery behind the confirmation. */
static void show_exit_dialog(void)
{
    status_bar_set_visible(false);
    lv_obj_clear_flag(exit_shade, LV_OBJ_FLAG_HIDDEN);
}

static void hide_exit_dialog(void)
{
    lv_obj_add_flag(exit_shade, LV_OBJ_FLAG_HIDDEN);
    status_bar_set_visible(true);
}

static void cancel_exit(lv_event_t *event)
{
    (void)event;
    hide_exit_dialog();
}

static void confirm_exit(lv_event_t *event)
{
    (void)event;
    app_request_exit();
}

static void navigate_back(lv_event_t *event)
{
    (void)event;
    if (drawer_back_action())
        return;
    if (exit_shade && !lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN)) {
        hide_exit_dialog();
        return;
    }
    if (on_updates_screen) {
        updates_back();
        return;
    }
    if (on_podcasts_screen) {
        pod_back();
        return;
    }
    show_exit_dialog();
}

static lv_obj_t *exit_button(lv_obj_t *parent, const char *text, lv_coord_t y,
                             uint32_t fg, uint32_t bg, uint32_t bg_pressed, lv_event_cb_t cb)
{
    lv_obj_t *button = lv_btn_create(parent);
    lv_obj_set_size(button, 152, 44);
    lv_obj_set_pos(button, 42, y);
    lv_obj_set_style_radius(button, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(bg), 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(bg_pressed), LV_STATE_PRESSED);
    lv_obj_set_style_shadow_width(button, 0, 0);
    lv_obj_set_style_pad_all(button, 0, 0);
    lv_obj_t *label = lv_label_create(button);
    lv_label_set_text(label, text);
    lv_obj_set_style_text_font(label, font_body, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(fg), 0);
    lv_obj_center(label);
    lv_obj_add_event_cb(button, cb, LV_EVENT_CLICKED, NULL);
    return button;
}

static void build_exit_dialog(void)
{
    lv_obj_t *layer = lv_layer_top();

    exit_shade = lv_obj_create(layer);
    lv_obj_remove_style_all(exit_shade);
    lv_obj_set_size(exit_shade, lv_pct(100), lv_pct(100));
    lv_obj_center(exit_shade);
    lv_obj_clear_flag(exit_shade, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(exit_shade, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_style_bg_color(exit_shade, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_grad_color(exit_shade, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_grad_dir(exit_shade, LV_GRAD_DIR_VER, 0);
    lv_obj_set_style_bg_opa(exit_shade, LV_OPA_COVER, 0);

    lv_obj_t *panel = lv_obj_create(exit_shade);
    lv_obj_remove_style_all(panel);
    lv_obj_clear_flag(panel, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(panel, 236, 208);
    lv_obj_center(panel);
    lv_obj_set_style_bg_opa(panel, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(panel, 0, 0);
    lv_obj_set_style_shadow_width(panel, 0, 0);

    lv_obj_t *icon = lv_label_create(exit_shade);
    lv_obj_set_style_text_font(icon, &lv_font_montserrat_40, 0);
    lv_obj_set_style_text_color(icon, lv_color_hex(COL_ERR), 0);
    lv_label_set_text(icon, LV_SYMBOL_POWER);
    lv_obj_align(icon, LV_ALIGN_TOP_MID, 0, 62);
    lv_obj_set_y(panel, 27);
    lv_obj_t *question = lv_label_create(panel);
    exit_question = question;
    lv_label_set_text(question, "");
    lv_obj_set_style_text_font(question, font_title, 0);
    lv_obj_set_style_text_color(question, lv_color_hex(COL_TEXT), 0);
    lv_obj_set_size(question, 220, LV_SIZE_CONTENT);
    lv_label_set_long_mode(question, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(question, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_pos(question, 8, 30);
    exit_yes_label = lv_obj_get_child(
        exit_button(panel, T(EXIT), 96, COL_INK, COL_ERR, COL_ERR,
                    confirm_exit),
        0);
    exit_no_label = lv_obj_get_child(
        exit_button(panel, T(CANCEL), 154, COL_ACCENT, COL_CARD_HI, COL_STROKE,
                    cancel_exit),
        0);
    lv_obj_add_flag(exit_shade, LV_OBJ_FLAG_HIDDEN);

    exit_edge = lv_obj_create(layer);
    lv_obj_remove_style_all(exit_edge);
    lv_obj_clear_flag(exit_edge, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(exit_edge, EDGE_DIAMETER, EDGE_DIAMETER);
    lv_obj_align(exit_edge, LV_ALIGN_LEFT_MID, -EDGE_DIAMETER, 0);
    lv_obj_set_style_radius(exit_edge, LV_RADIUS_CIRCLE, 0);
    /* Slightly grey so the circle reads against the white backdrop. */
    lv_obj_set_style_bg_color(exit_edge, lv_color_hex(0xE8E8E8), 0);
    lv_obj_set_style_bg_opa(exit_edge, 210, 0);

    edge_chevrons = lv_obj_create(exit_edge);
    lv_obj_remove_style_all(edge_chevrons);
    lv_obj_clear_flag(edge_chevrons, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(edge_chevrons, 20, 20);
    lv_obj_set_y(edge_chevrons, (EDGE_DIAMETER - 20) / 2);
    static const lv_point_t chevron[] = {{1, 2}, {7, 10}, {1, 18}};
    for (int i = 0; i < 2; ++i) {
        lv_obj_t *stroke = lv_line_create(edge_chevrons);
        lv_line_set_points(stroke, chevron, 3);
        lv_obj_set_style_line_width(stroke, 2, 0);
        lv_obj_set_style_line_color(stroke, lv_color_hex(0x666666), 0);
        lv_obj_set_style_line_rounded(stroke, true, 0);
        lv_obj_set_x(stroke, i * 8);
    }
    lv_obj_add_flag(exit_edge, LV_OBJ_FLAG_HIDDEN);
}

/* Podcasts-style back chevron: a thin lv_line corner bracket with a tall
 * hit area along the left edge. Used by the updates screen and by the
 * settings drawer subviews. */
static lv_obj_t *create_back_arrow(lv_obj_t *parent, lv_event_cb_t cb)
{
    lv_obj_t *btn = lv_obj_create(parent);
    lv_obj_remove_style_all(btn);
    lv_obj_set_size(btn, 34, 34);
    lv_obj_set_pos(btn, 61, 61);
    lv_obj_set_style_radius(btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(btn, lv_color_hex(COL_CARD_HI), 0);
    lv_obj_set_style_bg_opa(btn, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(btn, lv_color_hex(COL_STROKE), LV_STATE_PRESSED);
    lv_obj_set_style_bg_opa(btn, LV_OPA_70, LV_STATE_PRESSED);
    lv_obj_clear_flag(btn, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(btn, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_ext_click_area(btn, 10);
    lv_obj_add_event_cb(btn, cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *icon = lv_label_create(btn);
    lv_label_set_text(icon, LV_SYMBOL_LEFT);
    lv_obj_set_style_text_font(icon, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(icon, lv_color_hex(COL_ACCENT), 0);
    lv_obj_center(icon);
    return btn;
}

void ui_add_back_arrow(lv_obj_t *screen)
{
    updates_back_btn = create_back_arrow(screen, navigate_back);
}

/* ------------------------------------------------------------------ */
/* Touch and pointer plumbing                                          */
/* ------------------------------------------------------------------ */

enum { DRAG_THRESHOLD = 7 };

void ui_configure_pointer(lv_disp_t *display, lv_indev_drv_t *driver)
{
    // Match pointer and momentum updates to the LCD refresh interval.
    driver->scroll_limit = DRAG_THRESHOLD;
    lv_timer_set_period(driver->read_timer, 16);
    lv_timer_set_period(display->refr_timer, 16);
}

/* Set by ui_handle_touch while a finger (or the drawer drag) is active; the
 * podcasts screen defers cover attach/detach with it (see pod_refresh_covers).
 * Declared before the include because podcasts_screen.inc reads it. */
static bool touch_active;

#include "podcasts_screen.inc"

/* Keep the asset's alpha mask and retint its BGRA pixels in place. */
static uint8_t antenna_buf[sizeof antenna_px];
static const lv_img_dsc_t antenna_dsc = {
    .header = {.cf = LV_IMG_CF_TRUE_COLOR_ALPHA, .w = 23, .h = 26},
    .data_size = sizeof antenna_buf,
    .data = antenna_buf,
};
static const lv_img_dsc_t *const antenna_src = &antenna_dsc;
static lv_obj_t *pod_icon_obj;

static void antenna_apply(void)
{
    for (size_t i = 0; i < sizeof antenna_buf; i += 4) {
        antenna_buf[i] = (uint8_t)COL_ACCENT;
        antenna_buf[i + 1] = (uint8_t)(COL_ACCENT >> 8);
        antenna_buf[i + 2] = (uint8_t)(COL_ACCENT >> 16);
        antenna_buf[i + 3] = antenna_px[i + 3];
    }
    lv_img_cache_invalidate_src(antenna_src);
    if (pod_icon_obj)
        lv_obj_invalidate(pod_icon_obj);
}

static lv_obj_t *active_scroll_list(void)
{
    return on_podcasts_screen ? pod_list : on_updates_screen ? updates_list : NULL;
}

static bool starts_on_list(lv_point_t point)
{
    if (drawer_shown || pod_overlay || !lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN))
        return false;
    lv_obj_t *list = active_scroll_list();
    for (lv_obj_t *obj = lv_indev_search_obj(lv_scr_act(), &point); obj;
         obj = lv_obj_get_parent(obj))
        if (obj == list)
            return true;
    return false;
}

/* Touch interaction for the brightness arc. It is hit-tested here rather
 * than through the LVGL arc widget so only the thin top strip is grabbed and
 * the drawer's handle and close/back gestures stay untouched elsewhere. */
static bool brightness_arc_can_touch(void)
{
    return drawer_built && drawer_brightness_available && drawer_shown &&
           drawer_view == DRAWER_VIEW_MAIN && drawer_offset == DRAWER_HEIGHT &&
           !theme_picker && lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN);
}

static void brightness_arc_apply_angle(int angle)
{
    unsigned int value = brightness_value_for_angle(angle);
    if (value == drawer_brightness)
        return;
    if (screen_control_set_brightness(value) != 0)
        return; /* Keep the last confirmed value and arc on hardware errors. */
    drawer_brightness = value;
    drawer_brightness_render();
}

static bool brightness_arc_begin(const lv_point_t *point)
{
    if (!brightness_arc_can_touch())
        return false;
    if (point->x >= BRIGHTNESS_ARC_HANDLE_LEFT &&
        point->x <= BRIGHTNESS_ARC_HANDLE_RIGHT &&
        point->y >= BRIGHTNESS_ARC_HANDLE_TOP &&
        point->y <= BRIGHTNESS_ARC_HANDLE_BOTTOM)
        return false;
    int dx = point->x - 180;
    int dy = point->y - 180;
    if (!dx && !dy)
        return false;
    int inner = BRIGHTNESS_ARC_RADIUS - BRIGHTNESS_ARC_TOUCH_TOLERANCE;
    int outer = BRIGHTNESS_ARC_RADIUS + BRIGHTNESS_ARC_TOUCH_TOLERANCE;
    int r2 = dx * dx + dy * dy;
    if (r2 < inner * inner || r2 > outer * outer)
        return false;
    int theta = (int)lv_atan2(dy, dx);
    int angle = theta < 0 ? theta + 360 : theta;
    if (angle < BRIGHTNESS_ARC_MIN_ANGLE - BRIGHTNESS_ARC_ANGLE_SLOP ||
        angle > BRIGHTNESS_ARC_MAX_ANGLE + BRIGHTNESS_ARC_ANGLE_SLOP)
        return false;
    brightness_dragging = true;
    brightness_drag_theta = theta;
    brightness_drag_angle = angle;
    brightness_arc_apply_angle(angle);
    return true;
}

static void brightness_arc_move(const lv_point_t *point)
{
    if (!brightness_dragging)
        return;
    int dx = point->x - 180;
    int dy = point->y - 180;
    if (!dx && !dy)
        return;
    int theta = (int)lv_atan2(dy, dx);
    int delta = theta - brightness_drag_theta;
    if (delta > 180)
        delta -= 360;
    else if (delta < -180)
        delta += 360;
    brightness_drag_theta = theta;
    brightness_drag_angle += delta;
    brightness_arc_apply_angle(brightness_drag_angle);
}

// evdev coalesces events. Smooth the vertical coordinate in fixed point,
// preserving the drag threshold and bounding lag during fast flicks.
static int smooth_drag_y(int previous, int raw, uint32_t elapsed)
{
    int target = raw * 256;
    int dt = (int)LV_CLAMP(1, elapsed, 64);
    int delta = target - previous;
    int lag = delta * 14 / (dt + 14);
    return target - LV_CLAMP(-18 * 256, lag, 18 * 256);
}

/* One-to-one port of the podcasts app gesture handler: top-zone drawer
 * drags, list drag smoothing, the left-edge exit swipe with the pull-out
 * chevron tab and the wait_release consumption rules. */
void ui_handle_touch(lv_indev_drv_t *driver, lv_indev_data_t *data)
{
    enum {
        screen_size = 360,
        EDGE_WIDTH = 25,
        BACK_SWIPE = 48,
        EXIT_SWIPE = 76,
        TOP_ZONE = 46,
        MAX_VERTICAL_DRIFT = 32,
        DRAWER_DRAG_NONE = 0,
        DRAWER_DRAG_OPEN,
        DRAWER_DRAG_CLOSE,
    };
    static bool pressed;
    static bool from_edge, from_top, consumed, on_list, dragging;
    static int filtered_y;
    static lv_point_t start;
    static int drawer_drag, drawer_drag_origin;
    static uint32_t press_tick;
    static uint32_t last_touch;

    lv_point_t point = data->point;

    /* LVGL rotates the raw coordinates after this callback. */
    if (driver->disp->driver->rotated == LV_DISP_ROT_180) {
        point.x = screen_size - 1 - point.x;
        point.y = screen_size - 1 - point.y;
    }

    if (data->state == LV_INDEV_STATE_PRESSED) {
        uint32_t elapsed = lv_tick_elaps(last_touch);
        last_touch = lv_tick_get();
        bool arc_touch = false;
        if (!pressed) {
            start = point;
            press_tick = last_touch;
            on_list = starts_on_list(point);
            dragging = false;
            drawer_drag = DRAWER_DRAG_NONE;
            drawer_drag_origin = 0;
            filtered_y = point.y * 256;
            int x = point.x - screen_size / 2;
            int y = point.y - screen_size / 2;
            int inner_radius = screen_size / 2 - EDGE_WIDTH;
            from_edge = x < -screen_size / 3 &&
                        x * x + y * y >= inner_radius * inner_radius;
            from_top = !round_panel && !pod_overlay && !drawer_shown && lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN) &&
                       point.y <= TOP_ZONE && abs(point.x - screen_size / 2) <= 125;
            if (brightness_arc_begin(&point)) {
                lv_indev_wait_release(lv_indev_get_act());
                from_edge = false;
                from_top = false;
                on_list = false;
                dragging = false;
                drawer_drag = DRAWER_DRAG_NONE;
                arc_touch = true;
            }
        } else if (brightness_dragging) {
            brightness_arc_move(&point);
            from_edge = false;
            from_top = false;
            on_list = false;
            dragging = false;
            drawer_drag = DRAWER_DRAG_NONE;
            arc_touch = true;
        } else if (abs(point.y - start.y) > MAX_VERTICAL_DRIFT) {
            from_edge = false;
        }
        if (!arc_touch) {
            int distance = point.x - start.x;
            int dy = point.y - start.y;
            if (drawer_drag == DRAWER_DRAG_OPEN) {
                drawer_set_offset_value(dy);
            } else if (drawer_drag == DRAWER_DRAG_CLOSE) {
                drawer_set_offset_value(drawer_drag_origin + dy);
            } else if (drawer_shown && !theme_picker) {
                if (start.y < DRAWER_HEIGHT && dy <= -DRAG_THRESHOLD &&
                    abs(dy) > abs(distance)) {
                    lv_indev_wait_release(lv_indev_get_act());
                    drawer_drag = DRAWER_DRAG_CLOSE;
                    drawer_drag_origin = drawer_offset;
                    drawer_set_offset_value(drawer_drag_origin + dy);
                }
            } else if (from_top && !consumed) {
                if (dy >= DRAG_THRESHOLD && dy > abs(distance)) {
                    lv_indev_wait_release(lv_indev_get_act());
                    drawer_drag = DRAWER_DRAG_OPEN;
                    drawer_drag_origin = 0;
                    on_list = false;
                    from_edge = false;
                    drawer_begin_pull();
                    drawer_set_offset_value(dy);
                }
            }
            if (drawer_drag == DRAWER_DRAG_NONE) {
                if (on_list && !consumed &&
                    (dragging ||
                     (abs(dy) >= DRAG_THRESHOLD && abs(dy) > abs(distance)))) {
                    from_edge = false;
                    filtered_y = smooth_drag_y(filtered_y, point.y, elapsed);
                    if (!dragging && abs(filtered_y - start.y * 256) < DRAG_THRESHOLD * 256)
                        filtered_y = (start.y + (dy > 0 ? DRAG_THRESHOLD : -DRAG_THRESHOLD)) * 256;
                    dragging = true;
                    int y = (filtered_y + 128) / 256;
                    data->point.y =
                        driver->disp->driver->rotated == LV_DISP_ROT_180 ? screen_size - 1 - y : y;
                }
                if (from_edge && !consumed && distance > 8)
                    lv_indev_wait_release(lv_indev_get_act());
                if (!consumed && from_edge && distance >= BACK_SWIPE && ui_back_on_swipe()) {
                    consumed = true;
                } else if (!consumed && from_edge && distance > 0) {
                    ui_edge_swipe_progress((unsigned)distance);
                } else if (pressed && !consumed) {
                    ui_edge_swipe_progress(0);
                }
            }
        }
        pressed = true;
    } else {
        uint32_t gesture_elapsed = lv_tick_elaps(press_tick);
        if (brightness_dragging) {
            brightness_dragging = false;
        } else if (drawer_drag == DRAWER_DRAG_OPEN || drawer_drag == DRAWER_DRAG_CLOSE) {
            int dy = point.y - start.y;
            bool opening = drawer_drag == DRAWER_DRAG_OPEN;
            drawer_set_offset_value(opening ? dy : drawer_drag_origin + dy);
            drawer_finish_drag(drawer_drag_should_open(opening, dy, gesture_elapsed));
        } else if (pressed && !consumed) {
            int distance = point.x - start.x;
            int dy = point.y - start.y;
            bool vertical = abs(dy) > abs(distance);
            if (drawer_shown && !theme_picker && dy <= -DRAG_THRESHOLD * 3 && vertical) {
                lv_indev_wait_release(lv_indev_get_act());
                drawer_drag_origin = drawer_offset;
                drawer_set_offset_value(drawer_drag_origin + dy);
                drawer_finish_drag(drawer_drag_should_open(false, dy, gesture_elapsed));
            } else if (!drawer_shown && from_top && dy >= DRAG_THRESHOLD * 3 && vertical) {
                lv_indev_wait_release(lv_indev_get_act());
                from_edge = false;
                on_list = false;
                drawer_begin_pull();
                drawer_set_offset_value(dy);
                drawer_finish_drag(drawer_drag_should_open(true, dy, gesture_elapsed));
            } else {
                bool valid = from_edge && abs(point.y - start.y) <= MAX_VERTICAL_DRIFT;
                if (valid && distance >= BACK_SWIPE)
                    lv_indev_wait_release(lv_indev_get_act());
                bool went_back = valid && distance >= BACK_SWIPE && ui_back_on_swipe();
                if (!went_back)
                    ui_edge_swipe_release(valid && distance >= EXIT_SWIPE);
            }
        }
        consumed = false;
        pressed = false;
        from_edge = false;
        from_top = false;
        brightness_dragging = false;
        drawer_drag = DRAWER_DRAG_NONE;
    }
    touch_active = pressed || drawer_drag != DRAWER_DRAG_NONE || brightness_dragging;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

#include "ui_round.inc"

/* PREVIEW-only hook: deterministic drawer control for the Windows preview
 * (the synthetic pointer cannot reproduce evdev timing around
 * lv_indev_wait_release). Not compiled into the firmware build. */
#ifdef PREVIEW
#ifdef DISC_USB
void ui_preview_usb(bool connected)
{
    wifi_suspended_by_usb = connected;
    if (connected && !round_is_wifi_suspended()) lv_obj_clear_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
    update_connection();
}
#endif

void ui_preview_drawer(int open, int view)
{
    drawer_animate(open != 0, true);
    if (view >= 0)
        drawer_set_view(view);
}

void ui_preview_theme(int id)
{
    ui_apply_theme(id);
}

void ui_preview_updates(int open, int release)
{
    if (open) {
        updates_open_action();
        if (release >= 0 && release < updates_backend()->count) {
            updates_release_index = release;
            updates_redraw = true;
        }
    } else {
        updates_back();
    }
}

/* PREVIEW-only: drive the models action (0 open, 1 confirm/retry, 2 cancel,
 * 3 close) without relying on pointer timing. */
void ui_preview_updates_models(int action)
{
    if (action == 0)
        updates_models_event(MODELS_EVENT_OPEN);
    else if (action == 1)
        updates_models_event(updates_models_flow == MODELS_FLOW_ERROR ? MODELS_EVENT_RETRY
                                                                      : MODELS_EVENT_CONFIRM);
    else if (action == 2)
        updates_models_event(MODELS_EVENT_CANCEL);
    else if (action == 3)
        updates_models_event(MODELS_EVENT_CLOSE);
}

/* Scroll probe for the preview capture scripts: the list that touch drags
 * act on right now (podcasts or updates screen). */
lv_obj_t *ui_preview_scroll_list(void)
{
    return active_scroll_list();
}

void ui_preview_exit(int open)
{
    if (open)
        show_exit_dialog();
    else
        hide_exit_dialog();
}
#endif

void ui_create(void)
{
    localization_init();
    link_settings_init();
    theme_init();
    antenna_apply();
    text_keyboard_settings_init();
    init_fonts();
    build_main_screen();
    build_exit_dialog();
    lv_scr_load(main_screen);
    status_bar_create();
    build_drawer();
    update_mode_pill();
    apply_text_language();
    update_connection();
    radio_ui_restore_wifi();
}

void ui_destroy(void)
{
    if (theme_picker)
        theme_picker_close();
    pod_close();
    podcast_cover_shutdown();
#ifdef DISC_USB
    if (wifi_suspended_by_usb || wifi_suspended_by_idle) {
        set_wlan0_up(true);
        radio_ui_close();
    }
#endif
    free(qr_buffer);
    qr_buffer = NULL;
    qr_buffer_px = 0;
    for (int i = 0; i < 3; ++i) {
        if (owned_fonts[i]) {
            lv_ft_font_destroy(owned_fonts[i]);
            owned_fonts[i] = NULL;
        }
    }
}

static uint32_t ui_connection_at;
static uint32_t ui_speed_at;

void ui_on_wake(void)
{
    ui_connection_at = 0;
    ui_speed_at = 0;
    if (drawer_shown)
        drawer_brightness_refresh();
    update_connection();
    update_speed();
    if (on_updates_screen)
        render_updates();
    podcast_cover_poll();
    if (on_podcasts_screen)
        pod_poll();
}

bool ui_has_active_work(void)
{
    /* ui_poll still samples update progress on the 250 ms idle tick. */
    return lv_anim_count_running() > 0 || touch_active;
}

void ui_poll(uint32_t dt_ms)
{
    (void)dt_ms;
    if (lv_tick_elaps(ui_connection_at) >= 1000 || ui_connection_at == 0) {
        ui_connection_at = lv_tick_get();
        update_connection();
    }
    if (lv_tick_elaps(ui_speed_at) >= 250 || ui_speed_at == 0) {
        ui_speed_at = lv_tick_get();
        update_speed();
    }
    if (on_updates_screen)
        render_updates();
    podcast_cover_poll();
    if (on_podcasts_screen)
        pod_poll();
}
