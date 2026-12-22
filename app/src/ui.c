#include "ui.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "app.h"
#include "net_info.h"
#include "qr.h"
#include "radio_ui.h"
#include "servers.h"
#include "status_bar.h"
#include "theme.h"
#include "transfer_stats.h"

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
    const char *path = getenv("TRANSFER_PREVIEW_FONT");
#else
    const char *path = "/usr/project/config/fonts/SourceHanSans-Regular.ttc";
#endif
    if (path && access(path, R_OK) == 0) {
        owned_fonts[0] = load_ft(path, 12);
        owned_fonts[1] = load_ft(path, 14);
        owned_fonts[2] = load_ft(path, 20);
        for (int i = 0; i < 3; ++i)
            if (owned_fonts[i])
                owned_fonts[i]->fallback = &lv_font_montserrat_20;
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
static lv_obj_t *toggle_http;
static lv_obj_t *toggle_ftp;
static bool qr_show_http = true;
static lv_obj_t *speed_label;
static lv_obj_t *version_label;
static lv_obj_t *no_ip_group;
static lv_obj_t *no_ip_glyph;
static lv_obj_t *no_ip_title;
static lv_obj_t *no_ip_hint;
static lv_obj_t *wifi_settings_button;
static lv_obj_t *servers_note;

/* Exit dialog. */
static lv_obj_t *exit_shade;

/* The QR sits straight on the white backdrop, so the backdrop itself acts
 * as the quiet zone; only a thin module-wide margin is drawn. */
enum { QR_QUIET = 2, QR_BOX = 224, QR_TOP = 68 };

static lv_img_dsc_t qr_descriptor;
static lv_color_t *qr_buffer;
static int qr_buffer_px;

static char current_ip[48];
static char http_url[96];
static char ftp_url[96];
static int shown_http_port;
static int shown_ftp_port;
static bool shown_has_ip;
static bool shown_http_running = true;
static bool shown_ftp_running = true;
static bool servers_failed;

static void navigate_back(lv_event_t *event);
static void qr_toggle_clicked(lv_event_t *event);
static void update_qr_toggle(void);
static bool drawer_back_action(void);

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
    radio_ui_open(main_screen, font_body);
}

static void wifi_settings_clicked(lv_event_t *event)
{
    (void)event;
    radio_ui_open(main_screen, font_body);
}

/* Rotate a rendered text line in memory so it reads bottom-to-top on the
 * right edge (same trick the podcasts app uses for its version badge). */
static void draw_vertical(lv_obj_t *canvas, lv_color_t *rotated, int width, int height,
                          const char *text, uint32_t fg, uint32_t bg, const lv_font_t *font)
{
    lv_color_t *line = lv_mem_alloc(width * height * sizeof(*line));
    if (!line)
        return;
    lv_canvas_set_buffer(canvas, line, width, height, LV_IMG_CF_TRUE_COLOR);
    lv_canvas_fill_bg(canvas, lv_color_hex(bg), LV_OPA_COVER);
    lv_draw_label_dsc_t style;
    lv_draw_label_dsc_init(&style);
    style.font = font;
    style.color = lv_color_hex(fg);
    style.align = LV_TEXT_ALIGN_CENTER;
    lv_canvas_draw_text(canvas, 0, (height - font->line_height) / 2, width, &style, text);
    for (int y = 0; y < height; ++y)
        for (int x = 0; x < width; ++x)
            rotated[x * height + (height - 1 - y)] = line[y * width + x];
    lv_canvas_set_buffer(canvas, rotated, height, width, LV_IMG_CF_TRUE_COLOR);
    lv_mem_free(line);
}

/* Version badge on the right edge, like the podcasts home screen. */
static void draw_version(void)
{
    enum { height = 20, max_width = 16 * sizeof(APP_VERSION) };
    static lv_color_t rotated[max_width * height];
    int width = lv_txt_get_width(APP_VERSION, sizeof(APP_VERSION) - 1,
                                 &lv_font_montserrat_14, 0, LV_TEXT_FLAG_NONE) + 4;
    if (width <= max_width)
        draw_vertical(version_label, rotated, width, height, APP_VERSION,
                      COL_EDGE, COL_BG, &lv_font_montserrat_14);
}

static void build_main_screen(void)
{
    main_screen = new_screen();

    /* Wi-Fi / link row at the very top; tapping it opens the Wi-Fi page.
     * It shows the address of the selected tab (never the bare IP) or a
     * connection status message while there is no address yet. */
    wifi_row = lv_obj_create(main_screen);
    lv_obj_remove_style_all(wifi_row);
    lv_obj_set_size(wifi_row, 320, 26);
    lv_obj_align(wifi_row, LV_ALIGN_TOP_MID, 0, 34);
    lv_obj_set_style_bg_opa(wifi_row, LV_OPA_TRANSP, 0);
    lv_obj_add_flag(wifi_row, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_clear_flag(wifi_row, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_event_cb(wifi_row, wifi_row_clicked, LV_EVENT_CLICKED, NULL);
    wifi_icon = lv_label_create(wifi_row);
    lv_label_set_text(wifi_icon, LV_SYMBOL_WIFI);
    lv_obj_set_style_text_font(wifi_icon, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(wifi_icon, lv_color_hex(COL_MUTED), 0);
    lv_obj_align(wifi_icon, LV_ALIGN_LEFT_MID, 6, 0);
    wifi_text = lv_label_create(wifi_row);
    lv_label_set_text(wifi_text, "...");
    lv_obj_set_style_text_font(wifi_text, font_body, 0);
    lv_obj_set_style_text_color(wifi_text, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_size(wifi_text, 270, LV_SIZE_CONTENT);
    lv_label_set_long_mode(wifi_text, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(wifi_text, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_center(wifi_text);

    /* Version badge on the right edge, like the podcasts home screen. */
    version_label = lv_canvas_create(main_screen);
    draw_version();
    lv_obj_align(version_label, LV_ALIGN_CENTER, 170, 0);

    /* QR code, drawn straight on the backdrop (no card, no border). */
    qr_image = lv_img_create(main_screen);
    lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);

    /* HTTP/FTP QR toggle: two pills, the active one filled yellow. */
    lv_obj_t *pills[2] = {0};
    const char *pill_text[2] = {"HTTP", "FTP"};
    for (int i = 0; i < 2; ++i) {
        pills[i] = lv_btn_create(main_screen);
        lv_obj_set_size(pills[i], 76, 22);
        lv_obj_set_pos(pills[i], 100 + i * 84, 312);
        lv_obj_set_style_radius(pills[i], LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_shadow_width(pills[i], 0, 0);
        lv_obj_set_style_pad_all(pills[i], 0, 0);
        lv_obj_add_event_cb(pills[i], qr_toggle_clicked, LV_EVENT_CLICKED,
                            (void *)(intptr_t)i);
        lv_obj_add_flag(pills[i], LV_OBJ_FLAG_HIDDEN);
        lv_obj_t *label = lv_label_create(pills[i]);
        lv_label_set_text(label, pill_text[i]);
        lv_obj_set_style_text_font(label, font_small, 0);
        lv_obj_center(label);
    }
    toggle_http = pills[0];
    toggle_ftp = pills[1];
    update_qr_toggle();

    /* Live transfer speed (hidden while nothing flows). */
    speed_label = lv_label_create(main_screen);
    lv_label_set_text(speed_label, "");
    lv_obj_set_style_text_font(speed_label, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(speed_label, lv_color_hex(COL_OK), 0);
    lv_obj_set_size(speed_label, 320, LV_SIZE_CONTENT);
    lv_label_set_long_mode(speed_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(speed_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(speed_label, LV_ALIGN_TOP_MID, 0, 294);
    lv_obj_add_flag(speed_label, LV_OBJ_FLAG_HIDDEN);

    /* "No Wi-Fi" group. */
    no_ip_group = lv_obj_create(main_screen);
    lv_obj_remove_style_all(no_ip_group);
    lv_obj_set_size(no_ip_group, 300, 172);
    lv_obj_set_pos(no_ip_group, 30, 88);
    lv_obj_set_style_bg_opa(no_ip_group, LV_OPA_TRANSP, 0);
    lv_obj_clear_flag(no_ip_group, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);

    no_ip_glyph = lv_label_create(no_ip_group);
    lv_label_set_text(no_ip_glyph, LV_SYMBOL_WIFI);
    lv_obj_set_style_text_font(no_ip_glyph, &lv_font_montserrat_40, 0);
    lv_obj_set_style_text_color(no_ip_glyph, lv_color_hex(COL_MUTED), 0);
    lv_obj_align(no_ip_glyph, LV_ALIGN_TOP_MID, 0, 0);

    no_ip_title = lv_label_create(no_ip_group);
    lv_label_set_text(no_ip_title, "Wi-Fi not connected");
    lv_obj_set_style_text_font(no_ip_title, font_title, 0);
    lv_obj_set_style_text_color(no_ip_title, lv_color_hex(COL_TEXT), 0);
    lv_obj_align(no_ip_title, LV_ALIGN_TOP_MID, 0, 50);

    no_ip_hint = lv_label_create(no_ip_group);
    lv_label_set_text(no_ip_hint, "Connect to the same network as your computer");
    lv_obj_set_style_text_font(no_ip_hint, font_small, 0);
    lv_obj_set_style_text_color(no_ip_hint, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_width(no_ip_hint, 250);
    lv_label_set_long_mode(no_ip_hint, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(no_ip_hint, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(no_ip_hint, LV_ALIGN_TOP_MID, 0, 78);

    wifi_settings_button = lv_btn_create(no_ip_group);
    lv_obj_set_size(wifi_settings_button, 170, 42);
    lv_obj_align(wifi_settings_button, LV_ALIGN_TOP_MID, 0, 118);
    lv_obj_set_style_radius(wifi_settings_button, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(wifi_settings_button, lv_color_hex(COL_ACCENT), 0);
    lv_obj_set_style_bg_color(wifi_settings_button, lv_color_hex(COL_ACCENT_HI), LV_STATE_PRESSED);
    lv_obj_set_style_shadow_width(wifi_settings_button, 0, 0);
    lv_obj_add_event_cb(wifi_settings_button, wifi_settings_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *button_label = lv_label_create(wifi_settings_button);
    lv_label_set_text(button_label, "Wi-Fi settings");
    lv_obj_set_style_text_font(button_label, font_body, 0);
    lv_obj_set_style_text_color(button_label, lv_color_hex(COL_INK), 0);
    lv_obj_center(button_label);

    servers_note = lv_label_create(main_screen);
    lv_label_set_text(servers_note, "");
    lv_obj_set_style_text_font(servers_note, font_small, 0);
    lv_obj_set_style_text_color(servers_note, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_size(servers_note, 320, LV_SIZE_CONTENT);
    lv_label_set_long_mode(servers_note, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(servers_note, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(servers_note, LV_ALIGN_TOP_MID, 0, 296);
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

/* Paints the HTTP/FTP pills: the selected one gets the yellow fill. */
static void update_qr_toggle(void)
{
    lv_obj_t *pills[2] = {toggle_http, toggle_ftp};
    bool active[2] = {qr_show_http, !qr_show_http};
    for (int i = 0; i < 2; ++i) {
        lv_obj_set_style_bg_color(pills[i],
                                  lv_color_hex(active[i] ? COL_ACCENT : COL_BG), 0);
        lv_obj_set_style_border_color(pills[i], lv_color_hex(COL_STROKE), 0);
        lv_obj_set_style_border_width(pills[i], active[i] ? 0 : 1, 0);
        lv_obj_t *label = lv_obj_get_child(pills[i], 0);
        lv_obj_set_style_text_color(label,
                                    lv_color_hex(active[i] ? COL_INK : COL_MUTED), 0);
    }
}

/* Shows the QR of whichever server the toggle selects. */
static void refresh_qr(void)
{
    if (!current_ip[0]) {
        qr_hide();
        return;
    }
    servers_status servers;
    servers_get_status(&servers);
    bool running = qr_show_http ? servers.http_running : servers.ftp_running;
    if (running)
        qr_refresh(qr_show_http ? http_url : ftp_url);
    else
        qr_hide();
}

/* Repaints the top link row for the selected tab: the address of the
 * running server in black, or the failure notice. */
static void update_link_label(void)
{
    servers_status servers;
    servers_get_status(&servers);
    bool running = qr_show_http ? servers.http_running : servers.ftp_running;
    if (running) {
        lv_label_set_text(wifi_text, qr_show_http ? http_url : ftp_url);
        lv_obj_set_style_text_color(wifi_text, lv_color_hex(COL_TEXT), 0);
    } else {
        lv_label_set_text(wifi_text,
                          qr_show_http ? "HTTP server failed to start"
                                       : "FTP server failed to start");
        lv_obj_set_style_text_color(wifi_text, lv_color_hex(COL_WARN), 0);
    }
}

static void qr_toggle_clicked(lv_event_t *event)
{
    /* user_data is the pill index: 0 = HTTP, 1 = FTP. */
    bool http = (intptr_t)lv_event_get_user_data(event) == 0;
    if (http == qr_show_http)
        return;
    qr_show_http = http;
    update_qr_toggle();
    update_link_label();
    refresh_qr();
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

static void update_connection(void)
{
    char ip[48] = {0};
    char iface[16] = {0};
    bool has_ip = net_info_ipv4(ip, sizeof(ip), iface, sizeof(iface));

    servers_status servers;
    servers_get_status(&servers);

    bool changed = has_ip != shown_has_ip || strcmp(ip, current_ip) != 0 ||
                   servers.http_port != shown_http_port || servers.ftp_port != shown_ftp_port ||
                   servers.http_running != shown_http_running ||
                   servers.ftp_running != shown_ftp_running;
    shown_has_ip = has_ip;
    shown_http_running = servers.http_running;
    shown_ftp_running = servers.ftp_running;
    servers_failed = !servers.http_running || !servers.ftp_running;

    snprintf(current_ip, sizeof(current_ip), "%s", has_ip ? ip : "");
    if (has_ip) {
        snprintf(http_url, sizeof(http_url), "http://%s:%d", ip,
                 servers.http_running ? servers.http_port : DEFAULT_HTTP_PORT);
        snprintf(ftp_url, sizeof(ftp_url), "ftp://%s:%d", ip,
                 servers.ftp_running ? servers.ftp_port : DEFAULT_FTP_PORT);
    }
    shown_http_port = servers.http_port;
    shown_ftp_port = servers.ftp_port;

    /* Wi-Fi row. */
    uint32_t icon_color = COL_MUTED;
    if (has_ip)
        icon_color = radio_ui_connecting() ? COL_WARN : COL_OK;
    else if (radio_ui_connecting())
        icon_color = COL_WARN;
    lv_obj_set_style_text_color(wifi_icon, lv_color_hex(icon_color), 0);
    if (!has_ip) {
        /* With an address present the row is owned by update_link_label(). */
        lv_obj_set_style_text_color(wifi_text, lv_color_hex(COL_MUTED), 0);
        lv_label_set_text(wifi_text,
                          radio_ui_connecting() ? "Connecting..." : "Wi-Fi not connected");
    }

    /* Body layout switches between the QR view and the "connect first"
     * view; refresh_qr() below paints the QR the toggle selects. */
    if (has_ip) {
        lv_obj_add_flag(no_ip_group, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(toggle_http, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(toggle_ftp, LV_OBJ_FLAG_HIDDEN);
        if (changed)
            update_link_label();
        refresh_qr();
    } else {
        lv_obj_clear_flag(no_ip_group, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(toggle_http, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(toggle_ftp, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);
        char note[224];
        if (servers.http_running && servers.ftp_running)
            snprintf(note, sizeof(note), "HTTP :%d and FTP :%d ready",
                     servers.http_port, servers.ftp_port);
        else if (servers.error[0])
            snprintf(note, sizeof(note), "%s", servers.error);
        else
            snprintf(note, sizeof(note), "Servers starting...");
        lv_label_set_text(servers_note, note);
        lv_obj_set_style_text_color(servers_note,
                                    lv_color_hex(servers_failed ? COL_WARN : COL_MUTED), 0);
    }
}

static void update_speed(void)
{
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

    bool show = current_ip[0] != '\0' && ema_down + ema_up >= 1.0;
    if (!show) {
        lv_obj_add_flag(speed_label, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    char text[96];
    char rate_down[24] = {0};
    char rate_up[24] = {0};
    text[0] = '\0';
    size_t used = 0;
    if (ema_down >= 1.0) {
        format_rate(ema_down, rate_down, sizeof(rate_down));
        used += (size_t)snprintf(text + used, sizeof(text) - used, LV_SYMBOL_DOWNLOAD " %s", rate_down);
    }
    if (ema_up >= 1.0) {
        format_rate(ema_up, rate_up, sizeof(rate_up));
        used += (size_t)snprintf(text + used, sizeof(text) - used, "   " LV_SYMBOL_UPLOAD " %s", rate_up);
    }
    lv_label_set_text(speed_label, text);
    lv_obj_clear_flag(speed_label, LV_OBJ_FLAG_HIDDEN);
}

/* ------------------------------------------------------------------ */
/* Settings drawer: shade pulled down from the top edge                */
/* ------------------------------------------------------------------ */

enum { DRAWER_HEIGHT = 360 };
enum { DRAWER_VIEW_MAIN = 0, DRAWER_VIEW_ABOUT };

static lv_obj_t *drawer_shade, *drawer_panel, *drawer_title, *drawer_back_btn;
static lv_obj_t *drawer_main, *drawer_about;
static lv_obj_t *drawer_about_root, *drawer_about_http, *drawer_about_ftp;
static bool drawer_built;
static bool drawer_shown;
static int drawer_view = DRAWER_VIEW_MAIN;
static int drawer_offset;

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
}

static void drawer_refresh_about(void)
{
    if (!drawer_built)
        return;
    servers_status servers;
    servers_get_status(&servers);
    char line[96];
    snprintf(line, sizeof(line), "Share root: %s", APP_SHARE_ROOT);
    lv_label_set_text(drawer_about_root, line);
    snprintf(line, sizeof(line), "HTTP :%d  %s", servers.http_port,
             servers.http_running ? "running" : "failed");
    lv_label_set_text(drawer_about_http, line);
    snprintf(line, sizeof(line), "FTP :%d  %s", servers.ftp_port,
             servers.ftp_running ? "running" : "failed");
    lv_label_set_text(drawer_about_ftp, line);
}

static void drawer_update_title(void)
{
    if (!drawer_title)
        return;
    lv_label_set_text(drawer_title,
                      drawer_view == DRAWER_VIEW_ABOUT ? "About" : "Settings");
}

static void drawer_set_view(int view)
{
    drawer_view = view;
    if (!drawer_built)
        return;
    if (view == DRAWER_VIEW_MAIN)
        lv_obj_clear_flag(drawer_main, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(drawer_main, LV_OBJ_FLAG_HIDDEN);
    if (view == DRAWER_VIEW_ABOUT) {
        lv_obj_clear_flag(drawer_about, LV_OBJ_FLAG_HIDDEN);
        drawer_refresh_about();
    } else {
        lv_obj_add_flag(drawer_about, LV_OBJ_FLAG_HIDDEN);
    }
    if (view == DRAWER_VIEW_MAIN)
        lv_obj_add_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_clear_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);
    drawer_update_title();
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
    lv_obj_add_flag(drawer_about, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(drawer_main, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);
    drawer_update_title();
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
    if (!drawer_shown)
        return false;
    if (drawer_view != DRAWER_VIEW_MAIN) {
        drawer_set_view(DRAWER_VIEW_MAIN);
        return true;
    }
    drawer_animate(false, false);
    return true;
}

static void drawer_wifi_row_clicked(lv_event_t *e)
{
    (void)e;
    drawer_animate(false, false);
    radio_ui_open(main_screen, font_body);
}

static void drawer_about_row_clicked(lv_event_t *e)
{
    (void)e;
    drawer_set_view(DRAWER_VIEW_ABOUT);
}

static void drawer_row(lv_obj_t *parent, lv_coord_t y, lv_event_cb_t cb, const char *text)
{
    lv_obj_t *row = lv_btn_create(parent);
    lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(row, 264, 48);
    lv_obj_set_pos(row, 48, y);
    lv_obj_set_style_radius(row, 16, 0);
    lv_obj_set_style_shadow_width(row, 0, 0);
    lv_obj_set_style_pad_all(row, 0, 0);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD_HI), LV_STATE_PRESSED);
    lv_obj_add_event_cb(row, cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *label = lv_label_create(row);
    lv_label_set_text(label, text);
    lv_obj_set_width(label, 244);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(label, font_body, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(label);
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

static lv_obj_t *drawer_info_label(lv_obj_t *parent, lv_coord_t y)
{
    lv_obj_t *label = lv_label_create(parent);
    lv_label_set_text(label, "");
    lv_obj_set_width(label, 300);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(label, font_small, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(COL_MUTED), 0);
    lv_obj_align(label, LV_ALIGN_TOP_MID, 0, y);
    return label;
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
    lv_obj_set_style_bg_color(drawer_panel, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_opa(drawer_panel, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(drawer_panel, 44, 0);
    lv_obj_clear_flag(drawer_panel, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(drawer_panel, LV_OBJ_FLAG_HIDDEN);

    drawer_main = drawer_view_container(drawer_panel);
    drawer_row(drawer_main, 108, drawer_wifi_row_clicked, "Wi-Fi settings");
    drawer_row(drawer_main, 166, drawer_about_row_clicked, "About");

    drawer_about = drawer_view_container(drawer_panel);
    drawer_about_root = drawer_info_label(drawer_about, 130);
    drawer_about_http = drawer_info_label(drawer_about, 170);
    drawer_about_ftp = drawer_info_label(drawer_about, 210);
    lv_obj_add_flag(drawer_about, LV_OBJ_FLAG_HIDDEN);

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
    lv_obj_set_style_radius(grip, 2, 0);
    lv_obj_set_style_bg_color(grip, lv_color_hex(COL_EDGE), 0);
    lv_obj_set_style_bg_opa(grip, LV_OPA_COVER, 0);
    lv_obj_center(grip);

    drawer_title = lv_label_create(drawer_panel);
    lv_obj_set_width(drawer_title, 236);
    lv_label_set_long_mode(drawer_title, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_title, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(drawer_title, lv_color_hex(COL_TEXT), 0);
    lv_obj_align(drawer_title, LV_ALIGN_TOP_MID, 0, 34);

    drawer_back_btn = lv_btn_create(drawer_panel);
    lv_obj_set_size(drawer_back_btn, 40, 40);
    lv_obj_align(drawer_back_btn, LV_ALIGN_TOP_LEFT, 8, 6);
    lv_obj_set_style_bg_opa(drawer_back_btn, LV_OPA_TRANSP, 0);
    lv_obj_set_style_shadow_width(drawer_back_btn, 0, 0);
    lv_obj_set_style_pad_all(drawer_back_btn, 0, 0);
    lv_obj_add_event_cb(drawer_back_btn, drawer_back_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *back_label = lv_label_create(drawer_back_btn);
    lv_label_set_text(back_label, LV_SYMBOL_LEFT);
    lv_obj_set_style_text_color(back_label, lv_color_hex(COL_EDGE), 0);
    lv_obj_center(back_label);
    lv_obj_add_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);

    drawer_built = true;
    drawer_shown = false;
    drawer_view = DRAWER_VIEW_MAIN;
    drawer_set_view(DRAWER_VIEW_MAIN);
}

/* ------------------------------------------------------------------ */
/* Exit dialog                                                         */
/* ------------------------------------------------------------------ */

static void cancel_exit(lv_event_t *event)
{
    (void)event;
    lv_obj_add_flag(exit_shade, LV_OBJ_FLAG_HIDDEN);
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
        cancel_exit(NULL);
        return;
    }
    if (radio_ui_back())
        return;
    lv_obj_clear_flag(exit_shade, LV_OBJ_FLAG_HIDDEN);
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
    lv_obj_set_style_bg_color(exit_shade, lv_color_hex(COL_EXIT_BG_TOP), 0);
    lv_obj_set_style_bg_grad_color(exit_shade, lv_color_hex(COL_EXIT_BG_B), 0);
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

    lv_obj_t *question = lv_label_create(panel);
    lv_label_set_text(question, "Exit " APP_NAME "?");
    lv_obj_set_style_text_font(question, font_title, 0);
    lv_obj_set_style_text_color(question, lv_color_hex(COL_TEXT), 0);
    lv_obj_set_size(question, 220, LV_SIZE_CONTENT);
    lv_label_set_long_mode(question, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(question, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_pos(question, 8, 30);
    exit_button(panel, "Exit", 96, COL_EXIT_PINK, COL_EXIT_SLAB, COL_EXIT_SLAB_HI, confirm_exit);
    exit_button(panel, "Cancel", 154, 0xFFFFFF, COL_EXIT_PINK, COL_EXIT_PINK_HI, cancel_exit);
    lv_obj_add_flag(exit_shade, LV_OBJ_FLAG_HIDDEN);
}

void ui_add_back_arrow(lv_obj_t *screen)
{
    static const lv_point_t arrow[] = {
        {3, 0}, {0, 17}, {3, 34}
    };
    lv_obj_t *hit = lv_obj_create(screen);
    lv_obj_remove_style_all(hit);
    lv_obj_set_size(hit, 25, 82);
    lv_obj_align(hit, LV_ALIGN_LEFT_MID, 0, 0);
    lv_obj_clear_flag(hit, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_event_cb(hit, navigate_back, LV_EVENT_CLICKED, NULL);
    lv_obj_t *line = lv_line_create(hit);
    lv_line_set_points(line, arrow, sizeof(arrow) / sizeof(arrow[0]));
    lv_obj_set_pos(line, 7, 24);
    lv_obj_set_style_line_width(line, 2, 0);
    lv_obj_set_style_line_rounded(line, true, 0);
    lv_obj_set_style_line_color(line, lv_color_hex(COL_EDGE), 0);
    lv_obj_clear_flag(line, LV_OBJ_FLAG_CLICKABLE);
}

/* ------------------------------------------------------------------ */
/* Touch and pointer plumbing                                          */
/* ------------------------------------------------------------------ */

enum { EDGE_WIDTH = 25, BACK_SWIPE = 48, DRAG_THRESHOLD = 7 };

void ui_configure_pointer(lv_disp_t *display, lv_indev_drv_t *driver)
{
    driver->scroll_limit = DRAG_THRESHOLD;
    lv_timer_set_period(driver->read_timer, 16);
    lv_timer_set_period(display->refr_timer, 16);
}

void ui_handle_touch(lv_indev_drv_t *driver, lv_indev_data_t *data)
{
    enum {
        TOP_ZONE = 46,
        MAX_VERTICAL_DRIFT = 32,
        DRAWER_DRAG_NONE = 0,
        DRAWER_DRAG_OPEN,
        DRAWER_DRAG_CLOSE,
    };
    static bool pressed;
    static bool from_edge, from_top, consumed;
    static lv_point_t start;
    static int drawer_drag, drawer_drag_origin;
    static uint32_t press_tick;

    lv_point_t point = data->point;

    /* LVGL rotates the raw coordinates after this callback. */
    if (driver->disp->driver->rotated == LV_DISP_ROT_180) {
        point.x = 360 - 1 - point.x;
        point.y = 360 - 1 - point.y;
    }

    if (data->state == LV_INDEV_STATE_PRESSED) {
        if (!pressed) {
            start = point;
            press_tick = lv_tick_get();
            consumed = false;
            drawer_drag = DRAWER_DRAG_NONE;
            drawer_drag_origin = 0;
            int x = point.x - 180;
            int y = point.y - 180;
            int inner_radius = 180 - EDGE_WIDTH;
            from_edge = !drawer_shown && point.x < 60 &&
                        x * x + y * y >= inner_radius * inner_radius;
            from_top = !drawer_shown &&
                       lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN) &&
                       point.y <= TOP_ZONE && abs(point.x - 180) <= 125;
        }
        int distance = point.x - start.x;
        int dy = point.y - start.y;
        if (drawer_drag == DRAWER_DRAG_OPEN) {
            drawer_set_offset_value(dy);
        } else if (drawer_drag == DRAWER_DRAG_CLOSE) {
            drawer_set_offset_value(drawer_drag_origin + dy);
        } else if (drawer_shown) {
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
                from_edge = false;
                drawer_begin_pull();
                drawer_set_offset_value(dy);
            }
        }
        if (drawer_drag == DRAWER_DRAG_NONE && from_edge && !consumed) {
            if (distance > 8)
                lv_indev_wait_release(lv_indev_get_act());
            if (distance >= BACK_SWIPE) {
                navigate_back(NULL);
                consumed = true;
            }
        }
        pressed = true;
    } else {
        uint32_t gesture_elapsed = lv_tick_elaps(press_tick);
        if (drawer_drag == DRAWER_DRAG_OPEN || drawer_drag == DRAWER_DRAG_CLOSE) {
            int dy = point.y - start.y;
            bool opening = drawer_drag == DRAWER_DRAG_OPEN;
            drawer_set_offset_value(opening ? dy : drawer_drag_origin + dy);
            drawer_finish_drag(drawer_drag_should_open(opening, dy, gesture_elapsed));
        } else if (pressed && !consumed) {
            int distance = point.x - start.x;
            int dy = point.y - start.y;
            bool vertical = abs(dy) > abs(distance);
            if (drawer_shown && dy <= -DRAG_THRESHOLD * 3 && vertical) {
                lv_indev_wait_release(lv_indev_get_act());
                drawer_drag_origin = drawer_offset;
                drawer_set_offset_value(drawer_drag_origin + dy);
                drawer_finish_drag(drawer_drag_should_open(false, dy, gesture_elapsed));
            } else if (!drawer_shown && from_top && dy >= DRAG_THRESHOLD * 3 && vertical) {
                lv_indev_wait_release(lv_indev_get_act());
                from_edge = false;
                drawer_begin_pull();
                drawer_set_offset_value(dy);
                drawer_finish_drag(drawer_drag_should_open(true, dy, gesture_elapsed));
            } else if (from_edge && abs(dy) <= MAX_VERTICAL_DRIFT &&
                       distance >= BACK_SWIPE) {
                navigate_back(NULL);
            }
        }
        pressed = false;
        from_edge = false;
        from_top = false;
        consumed = false;
    }
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/* PREVIEW-only hook: deterministic drawer control for the Windows preview
 * (the synthetic pointer cannot reproduce evdev timing around
 * lv_indev_wait_release). Not compiled into the firmware build. */
#ifdef PREVIEW
void ui_preview_drawer(int open, int view)
{
    drawer_animate(open != 0, true);
    if (view >= 0)
        drawer_set_view(view);
}
#endif

void ui_create(void)
{
    init_fonts();
    build_main_screen();
    build_exit_dialog();
    status_bar_create();
    build_drawer();
    lv_scr_load(main_screen);
    update_connection();
    radio_ui_restore_wifi(main_screen, font_body);
}

void ui_destroy(void)
{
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

void ui_poll(uint32_t dt_ms)
{
    (void)dt_ms;
    static uint32_t connection_at;
    static uint32_t speed_at;
    if (lv_tick_elaps(connection_at) >= 1000 || connection_at == 0) {
        connection_at = lv_tick_get();
        update_connection();
    }
    if (lv_tick_elaps(speed_at) >= 250 || speed_at == 0) {
        speed_at = lv_tick_get();
        update_speed();
    }
}