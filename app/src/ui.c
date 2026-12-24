#include "ui.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "app.h"
#include "link_settings.h"
#include "localization.h"
#include "mdns.h"
#include "net_info.h"
#include "qr.h"
#include "radio_ui.h"
#include "servers.h"
#include "status_bar.h"
#include "text_keyboard.h"
#include "theme.h"
#include "transfer_stats.h"
#include "updates_backend.h"

/* ------------------------------------------------------------------ */
/* Fonts                                                               */
/* ------------------------------------------------------------------ */

static lv_font_t *owned_fonts[4];
static const lv_font_t *font_tiny;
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
    const char *path = getenv("TRANSMITTER_PREVIEW_FONT");
    if (!path || !*path || access(path, R_OK) != 0)
        path = "C:/Windows/Fonts/msyh.ttc";
#else
    const char *path = "/usr/project/config/fonts/SourceHanSans-Regular.ttc";
#endif
    if (path && access(path, R_OK) == 0) {
        owned_fonts[0] = load_ft(path, 12);
        owned_fonts[1] = load_ft(path, 14);
        owned_fonts[2] = load_ft(path, 20);
        /* 10 px face for the SFTP fingerprint badge: small on purpose, the
         * built-in montserrat_10 is disabled in lv_conf and the firmware
         * ships prebuilt LVGL libs, so FreeType renders it from the file. */
        owned_fonts[3] = load_ft(path, 10);
        /* The preview font may lack some scripts (msyh has no Hangul);
         * chain a secondary face as the LVGL fallback. The firmware font
         * covers every script on its own. */
        lv_font_t *extra[4] = {0};
#ifdef _WIN32
        const char *extra_path = "C:/Windows/Fonts/malgun.ttf";
        if (access(extra_path, R_OK) == 0) {
            extra[0] = load_ft(extra_path, 12);
            extra[1] = load_ft(extra_path, 14);
            extra[2] = load_ft(extra_path, 20);
            extra[3] = load_ft(extra_path, 10);
        }
#endif
        for (int i = 0; i < 4; ++i)
            if (owned_fonts[i])
                owned_fonts[i]->fallback =
                    extra[i] ? extra[i] : &lv_font_montserrat_20;
    }
    font_tiny = owned_fonts[3] ? owned_fonts[3] : &lv_font_montserrat_12;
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
static lv_obj_t *pin_label;
static lv_obj_t *carousel_btn, *carousel_btn_label, *carousel_hit;
static int carousel_which = LINK_HTTP;
static lv_obj_t *speed_label;
static lv_obj_t *version_label;
static lv_obj_t *fingerprint_label, *fingerprint_label2;
static char shown_fingerprint[64];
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

/* The QR sits straight on the white backdrop, so the backdrop itself acts
 * as the quiet zone; only a thin module-wide margin is drawn. */
enum { QR_QUIET = 2, QR_BOX = 224, QR_TOP = 68 };

static lv_img_dsc_t qr_descriptor;
static lv_color_t *qr_buffer;
static int qr_buffer_px;

static lv_obj_t *sad_canvas;
static lv_color_t *sad_buffer;

static char current_ip[48];
static char http_url[96];
static char ftp_url[96];
static char smb_url[96];
static char sftp_url[96];
/* 192, not 160: gcc's -Wformat-truncation assumes the worst case for every
   %s (creds 95 + host 47 + suffix 11 + prefix), which overflows 160 even
   though the real inputs (PIN <= 64) never come close. */
static char qr_http_url[192];
static char qr_ftp_url[192];
static char qr_smb_url[192];
static char qr_sftp_url[192];
/* Tapped on the Wi-Fi row: show the raw IP instead of the mDNS name. */
static bool show_ip_preferred;
static int shown_http_port;
static int shown_ftp_port;
static bool shown_has_ip;
static bool shown_http_running = true;
static bool shown_ftp_running = true;
static bool servers_failed;

/* Updates screen state (rendered in the updates section below). */
static lv_obj_t *updates_screen, *updates_list, *updates_title;
static int updates_release_index = -1;
static bool updates_redraw;
static int updates_last_percent = -1;
static const char *updates_last_status;
static bool on_updates_screen;

static void navigate_back(lv_event_t *event);
static void update_connection(void);
static void update_cred_label(void);
static void carousel_clicked(lv_event_t *event);
static void update_carousel(void);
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
    /* The Wi-Fi settings page is gone on purpose: while nothing is linked
     * the row retries the helper; once linked it switches the shown address
     * between the mDNS name and the raw IP. */
    if (!radio_ui_linked()) {
        radio_ui_retry();
        return;
    }
    if (!link_settings_enabled(LINK_MDNS))
        return;
    show_ip_preferred = !show_ip_preferred;
    update_connection();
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

/* Host key fingerprint badge on the left edge, mirroring the version badge
 * on the right: the SSH clients (WinSCP, FileZilla, ssh) show the very same
 * SHA256 string when a connection is first accepted, so the pair can be
 * compared on the spot. The screen is round, so the left margin is a curved
 * band: the glyphs of the outer column (x 27..41) only keep ~180 px of
 * height and the inner one (x 49..63) ~246 px. The string is split 4/11 :
 * 7/11 between the two columns, read left to right, top to bottom, exactly
 * like the client prints it — the outer column starts with the "SHA256:"
 * prefix so the badge and the client prompt match at a glance. The outer,
 * edge-side column stays shorter, so the block narrows towards the edge
 * like a trapezoid and follows the circle instead of poking out of it. The
 * columns sit 2 px apart and each is checked against its band at runtime,
 * so no face can overflow. The 10 px face keeps the badge unobtrusive;
 * 12 px is the fallback. */
static void draw_fingerprint(void)
{
    enum { strip = 20, band_outer = 180, band_inner = 235 };
    static lv_color_t rotated[band_inner * strip];
    if (!fingerprint_label || !fingerprint_label2)
        return;
    servers_status servers;
    servers_get_status(&servers);
    const char *fp = servers.sftp_fingerprint;
    /* The fingerprint belongs to the SFTP handshake only: it shows while
     * the carousel selects the SFTP tab and stays away from every other
     * screen state. */
    if (carousel_which != LINK_SFTP || !current_ip[0] || !fp[0]) {
        shown_fingerprint[0] = '\0';
        lv_obj_add_flag(fingerprint_label, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(fingerprint_label2, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    if (!strcmp(shown_fingerprint, fp) &&
        !lv_obj_has_flag(fingerprint_label, LV_OBJ_FLAG_HIDDEN))
        return;
    snprintf(shown_fingerprint, sizeof(shown_fingerprint), "%s", fp);
    const char *colon = strchr(fp, ':');
    size_t prefix_len = colon ? (size_t)(colon - fp) + 1 : 0;
    const char *bare = colon ? colon + 1 : fp;
    size_t length = strlen(bare);
    size_t outer_base = length * 4 / 11; /* shorter half towards the edge */
    char first[40], second[40];
    memcpy(first, fp, prefix_len);
    memcpy(first + prefix_len, bare, outer_base);
    first[prefix_len + outer_base] = '\0';
    memcpy(second, bare + outer_base, length - outer_base);
    second[length - outer_base] = '\0';
    const lv_font_t *faces[2] = {font_tiny, &lv_font_montserrat_12};
    lv_obj_t *columns[2] = {fingerprint_label, fingerprint_label2};
    int offsets[2] = {-146, -124}; /* canvas centres at x 34 and x 56 */
    int bands[2] = {band_outer, band_inner};
    for (int col = 0; col < 2; ++col) {
        const char *text = col == 0 ? first : second;
        bool drawn = false;
        for (int i = 0; i < 2 && !drawn; ++i) {
            int width = lv_txt_get_width(text, (int)strlen(text), faces[i], 0,
                                         LV_TEXT_FLAG_NONE) + 4;
            if (width > bands[col])
                continue;
            draw_vertical(columns[col], rotated, width, strip, text, COL_EDGE,
                          COL_BG, faces[i]);
            lv_obj_align(columns[col], LV_ALIGN_CENTER, offsets[col], 0);
            drawn = true;
        }
        if (!drawn) {
            lv_obj_add_flag(fingerprint_label, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(fingerprint_label2, LV_OBJ_FLAG_HIDDEN);
            return;
        }
        lv_obj_clear_flag(columns[col], LV_OBJ_FLAG_HIDDEN);
    }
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
    lv_obj_align(wifi_row, LV_ALIGN_TOP_MID, 0, 38);
    lv_obj_set_style_bg_opa(wifi_row, LV_OPA_TRANSP, 0);
    lv_obj_add_flag(wifi_row, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_clear_flag(wifi_row, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_event_cb(wifi_row, wifi_row_clicked, LV_EVENT_CLICKED, NULL);
    /* Oversized invisible hit zone around the link row. */
    lv_obj_set_ext_click_area(wifi_row, 12);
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

    /* Version badge on the right edge, like the podcasts home screen; it
     * opens the updates page (same trick as the repo's version label). */
    version_label = lv_canvas_create(main_screen);
    draw_version();
    lv_obj_align(version_label, LV_ALIGN_CENTER, 170, 0);
    lv_obj_add_flag(version_label, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(version_label, updates_open_event, LV_EVENT_CLICKED, NULL);

    /* SFTP host key fingerprint on the left edge, mirroring the version
     * badge; two bottom-to-top columns, painted by draw_fingerprint() once
     * the server reports it. */
    fingerprint_label = lv_canvas_create(main_screen);
    fingerprint_label2 = lv_canvas_create(main_screen);
    lv_obj_add_flag(fingerprint_label, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(fingerprint_label2, LV_OBJ_FLAG_HIDDEN);

    /* QR code, drawn straight on the backdrop (no card, no border). */
    qr_image = lv_img_create(main_screen);
    lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);

    /* Credential hint under the QR (see update_cred_label). */
    pin_label = lv_label_create(main_screen);
    lv_label_set_text(pin_label, "");
    lv_obj_set_style_text_font(pin_label, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(pin_label, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_width(pin_label, 280);
    lv_label_set_long_mode(pin_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(pin_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(pin_label, LV_ALIGN_TOP_MID, 0, 290);
    lv_obj_add_flag(pin_label, LV_OBJ_FLAG_HIDDEN);

    /* Sad grey creature: shown in the QR spot while a server is down. */
    sad_canvas = lv_canvas_create(main_screen);
    lv_obj_add_flag(sad_canvas, LV_OBJ_FLAG_HIDDEN);

    /* Carousel caption: one pill below the QR naming the transport the
     * address row and QR currently show; a tap steps through the enabled
     * transports forever, without animation. The invisible hit zone around
     * the pill is oversized so the cycle is easy to hit. */
    carousel_hit = lv_obj_create(main_screen);
    lv_obj_remove_style_all(carousel_hit);
    lv_obj_set_size(carousel_hit, 164, 52);
    lv_obj_set_pos(carousel_hit, 98, 310);
    lv_obj_clear_flag(carousel_hit, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_event_cb(carousel_hit, carousel_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_add_flag(carousel_hit, LV_OBJ_FLAG_HIDDEN);
    carousel_btn = lv_btn_create(main_screen);
    lv_obj_set_size(carousel_btn, 92, 26);
    /* Low on the round screen: the speed row lives between the credential
     * hint and the pill, and the pill's bottom corners stay inside the
     * circle (at y 352 the edge reaches x 127..233, the pill 134..226). */
    lv_obj_set_pos(carousel_btn, 134, 326);
    lv_obj_set_style_radius(carousel_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(carousel_btn, 0, 0);
    lv_obj_set_style_pad_all(carousel_btn, 0, 0);
    lv_obj_set_style_bg_color(carousel_btn, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_border_width(carousel_btn, 1, 0);
    lv_obj_set_style_border_color(carousel_btn, lv_color_hex(COL_STROKE), 0);
    lv_obj_add_event_cb(carousel_btn, carousel_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_add_flag(carousel_btn, LV_OBJ_FLAG_HIDDEN);
    carousel_btn_label = lv_label_create(carousel_btn);
    lv_label_set_text(carousel_btn_label, "HTTP");
    lv_obj_set_style_text_font(carousel_btn_label, font_small, 0);
    lv_obj_set_style_text_color(carousel_btn_label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(carousel_btn_label);
    update_carousel();

    /* Live transfer speed (hidden while nothing flows): one step below the
     * credential hint and one step above the carousel pill, in the 12 px
     * face so all three rows fit between the QR and the round edge. */
    speed_label = lv_label_create(main_screen);
    lv_label_set_text(speed_label, "");
    lv_obj_set_style_text_font(speed_label, &lv_font_montserrat_12, 0);
    lv_obj_set_style_text_color(speed_label, lv_color_hex(COL_OK), 0);
    lv_obj_set_size(speed_label, 320, LV_SIZE_CONTENT);
    lv_label_set_long_mode(speed_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(speed_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(speed_label, LV_ALIGN_TOP_MID, 0, 309);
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
    lv_obj_align(no_ip_hint, LV_ALIGN_TOP_MID, 0, 92);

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

/* Paints the HTTP/FTP pills: the selected one gets the yellow fill; a pill
 * for a server the user switched off reads dimmed. */
/* ------------------------------------------------------------------ */
/* Main-screen carousel                                                */
/* ------------------------------------------------------------------ */

/* The address row and the QR follow the transport selected here. Only the
 * transports the user left on are part of the cycle; a tap steps to the
 * next one (wrapping forever) with no animation. */

static const int carousel_order[4] = {LINK_HTTP, LINK_FTP, LINK_SMB, LINK_SFTP};

static const char *carousel_text(int which)
{
    switch (which) {
    case LINK_HTTP: return "HTTP";
    case LINK_FTP:  return "FTP";
    case LINK_SMB:  return "SMB";
    case LINK_SFTP: return "SFTP";
    default:        return "";
    }
}

static const char *carousel_url(int which)
{
    switch (which) {
    case LINK_HTTP: return http_url;
    case LINK_FTP:  return ftp_url;
    case LINK_SMB:  return smb_url;
    case LINK_SFTP: return sftp_url;
    default:        return "";
    }
}

static const char *carousel_qr_url(int which)
{
    switch (which) {
    case LINK_HTTP: return qr_http_url;
    case LINK_FTP:  return qr_ftp_url;
    case LINK_SMB:  return qr_smb_url;
    case LINK_SFTP: return qr_sftp_url;
    default:        return "";
    }
}

static const char *carousel_fail_text(int which)
{
    switch (which) {
    case LINK_HTTP: return T(HTTP_START_FAILED);
    case LINK_FTP:  return T(FTP_START_FAILED);
    case LINK_SMB:  return T(SMB_START_FAILED);
    case LINK_SFTP: return T(SFTP_START_FAILED);
    default:        return T(SERVERS_STOPPED);
    }
}

static bool carousel_is_running(const servers_status *servers)
{
    switch (carousel_which) {
    case LINK_HTTP: return servers->http_running;
    case LINK_FTP:  return servers->ftp_running;
    case LINK_SMB:  return servers->smb_running;
    case LINK_SFTP: return servers->sftp_running;
    default:        return false;
    }
}

/* Keeps the selection on a transport that is still enabled; -1 when every
 * transport is off. Runs on every tick, so a toggle in the drawer takes
 * effect immediately. */
static void carousel_clamp(void)
{
    if (carousel_which >= 0 && link_settings_enabled(carousel_which))
        return;
    carousel_which = -1;
    for (int i = 0; i < 4; ++i) {
        if (link_settings_enabled(carousel_order[i])) {
            carousel_which = carousel_order[i];
            return;
        }
    }
}

static int carousel_next(int which)
{
    int from = -1;
    for (int i = 0; i < 4; ++i)
        if (carousel_order[i] == which)
            from = i;
    for (int step = 1; step <= 4; ++step) {
        int cand = carousel_order[(from + step) % 4];
        if (link_settings_enabled(cand))
            return cand;
    }
    return which;
}

/* A standard port is implicit in every client, so it stays out of the URL. */
static void url_port(char *out, size_t out_size, int port, int standard)
{
    snprintf(out, out_size, port == standard ? "" : ":%d", port);
}

static void update_carousel(void)
{
    bool visible = current_ip[0] != '\0' && carousel_which >= 0;
    if (carousel_hit) {
        if (visible)
            lv_obj_clear_flag(carousel_hit, LV_OBJ_FLAG_HIDDEN);
        else
            lv_obj_add_flag(carousel_hit, LV_OBJ_FLAG_HIDDEN);
    }
    if (!carousel_btn)
        return;
    if (!visible) {
        lv_obj_add_flag(carousel_btn, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    lv_obj_clear_flag(carousel_btn, LV_OBJ_FLAG_HIDDEN);
    servers_status servers;
    servers_get_status(&servers);
    const char *text = carousel_text(carousel_which);
    if (strcmp(lv_label_get_text(carousel_btn_label), text) != 0)
        lv_label_set_text(carousel_btn_label, text);
    lv_obj_set_style_text_color(carousel_btn_label,
                                lv_color_hex(carousel_is_running(&servers)
                                                 ? COL_TEXT : COL_EDGE), 0);
}

/* ------------------------------------------------------------------ */
/* Sad creature: a plain monochrome pixel dinosaur in the QR spot      */
/* while a server failed to start (pale grey silhouette, one eye).     */
/* ------------------------------------------------------------------ */

#define SAD_GRAY COL_EDGE /* same grey as the vertical version badge */
#define SAD_COLS 22
#define SAD_SCALE 7

/* 22x22 pixel grid copied cell-for-cell from the reference image; '.' is
 * background (the eye reads as the white cell inside the head). */
static const char *const SAD_SPRITE[] = {
    "............########..",
    "...........##.#######.",
    "...........##########.",
    "...........##########.",
    "...........##########.",
    "...........#####......",
    "...........########...",
    ".#........#####.......",
    ".#......#######.......",
    ".##....##########.....",
    ".###..#########.#.....",
    ".##############.......",
    ".##############.......",
    "..############........",
    "...###########........",
    "....#########.........",
    ".....#######..........",
    "####..###.##..########",
    "......##...#..........",
    "...##.#....#..........",
    "......##...##.......#.",
    "......................",
};

static void sad_hide(void)
{
    if (sad_canvas)
        lv_obj_add_flag(sad_canvas, LV_OBJ_FLAG_HIDDEN);
}

static void sad_refresh(void)
{
    if (!sad_buffer) {
        sad_buffer = malloc((size_t)QR_BOX * QR_BOX * sizeof(*sad_buffer));
        if (!sad_buffer)
            return;
        lv_canvas_set_buffer(sad_canvas, sad_buffer, QR_BOX, QR_BOX, LV_IMG_CF_TRUE_COLOR);
        lv_obj_set_pos(sad_canvas, (360 - QR_BOX) / 2, QR_TOP);
    }
    lv_color_t white = lv_color_hex(0xFFFFFF);
    lv_color_t grey = lv_color_hex(SAD_GRAY);
    for (size_t i = 0; i < (size_t)QR_BOX * QR_BOX; ++i)
        sad_buffer[i] = white;
    int rows = (int)(sizeof(SAD_SPRITE) / sizeof(SAD_SPRITE[0]));
    /* 30% smaller than the QR box, centred in it. */
    int ox = (QR_BOX - SAD_COLS * SAD_SCALE) / 2;
    int oy = (QR_BOX - rows * SAD_SCALE) / 2;
    for (int r = 0; r < rows; ++r)
        for (int c = 0; c < SAD_COLS; ++c) {
            if (SAD_SPRITE[r][c] != '#')
                continue;
            for (int dy = 0; dy < SAD_SCALE; ++dy)
                for (int dx = 0; dx < SAD_SCALE; ++dx)
                    sad_buffer[(size_t)(oy + r * SAD_SCALE + dy) * QR_BOX +
                               ox + c * SAD_SCALE + dx] = grey;
        }
    lv_obj_clear_flag(sad_canvas, LV_OBJ_FLAG_HIDDEN);
    lv_obj_invalidate(sad_canvas);
}

/* Shows the QR of whichever transport the carousel selects. Re-encodes only
 * when the address actually changed: update_connection() runs every second
 * and a full QR encode + blit each tick janks the drawer animation and taps. */
static char shown_qr_url[192];

static void refresh_qr(void)
{
    if (!current_ip[0] || carousel_which < 0) {
        qr_hide();
        sad_hide();
        shown_qr_url[0] = '\0';
        return;
    }
    servers_status servers;
    servers_get_status(&servers);
    if (carousel_is_running(&servers)) {
        sad_hide();
        const char *url = carousel_qr_url(carousel_which);
        if (shown_qr_url[0] && !strcmp(shown_qr_url, url) &&
            !lv_obj_has_flag(qr_image, LV_OBJ_FLAG_HIDDEN))
            return;
        snprintf(shown_qr_url, sizeof(shown_qr_url), "%s", url);
        qr_refresh(url);
    } else {
        qr_hide();
        shown_qr_url[0] = '\0';
        sad_refresh();
    }
}

/* Repaints the top link row for the carousel's transport: its address in
 * black while the server runs, or the failure notice. */
static void update_link_label(void)
{
    servers_status servers;
    servers_get_status(&servers);
    if (carousel_which < 0) {
        lv_label_set_text(wifi_text, T(SERVERS_STOPPED));
        lv_obj_set_style_text_color(wifi_text, lv_color_hex(COL_MUTED), 0);
        return;
    }
    if (carousel_is_running(&servers)) {
        lv_label_set_text(wifi_text, carousel_url(carousel_which));
        lv_obj_set_style_text_color(wifi_text, lv_color_hex(COL_TEXT), 0);
    } else {
        lv_label_set_text(wifi_text, carousel_fail_text(carousel_which));
        lv_obj_set_style_text_color(wifi_text, lv_color_hex(COL_WARN), 0);
    }
}

static void carousel_clicked(lv_event_t *event)
{
    (void)event;
    int next = carousel_next(carousel_which);
    if (next == carousel_which)
        return;
    carousel_which = next;
    update_carousel();
    update_link_label();
    update_cred_label();
    draw_fingerprint();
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

/* One-line credential hint under the QR, following the selected transport:
 * SFTP always shows its login and password (the server demands them even
 * with the require-password switch off); HTTP, FTP and SMB show the pair
 * only while the password is required — a guest share needs nothing typed,
 * so there is no hint for it. Hidden whenever there is nothing to
 * type or no address yet. */
static void update_cred_label(void)
{
    char text[160];
    const char *secret = access_secret();
    text[0] = '\0';
    bool show = current_ip[0] != '\0' && carousel_which >= 0;
    switch (carousel_which) {
    case LINK_SFTP:
        if (*secret)
            snprintf(text, sizeof(text), "fiio / %s", secret);
        break;
    case LINK_SMB:
        if (access_required() && *secret)
            snprintf(text, sizeof(text), "fiio / %s", secret);
        break;
    default: /* HTTP, FTP */
        if (access_required() && *secret)
            snprintf(text, sizeof(text), "%s", secret);
        break;
    }
    if (!show || !text[0]) {
        lv_obj_add_flag(pin_label, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    lv_label_set_text(pin_label, text);
    lv_obj_clear_flag(pin_label, LV_OBJ_FLAG_HIDDEN);
}

static void update_connection(void)
{
    char ip[48] = {0};
    char iface[16] = {0};
    bool has_ip = net_info_ipv4(ip, sizeof(ip), iface, sizeof(iface));

    servers_status servers;
    servers_get_status(&servers);

    shown_has_ip = has_ip;
    shown_http_running = servers.http_running;
    shown_ftp_running = servers.ftp_running;
    /* A transport the user switched off is not a failure. */
    servers_failed = (servers.http_enabled && !servers.http_running) ||
                     (servers.ftp_enabled && !servers.ftp_running) ||
                     (servers.smb_enabled && !servers.smb_running) ||
                     (servers.sftp_enabled && !servers.sftp_running);

    snprintf(current_ip, sizeof(current_ip), "%s", has_ip ? ip : "");
    carousel_clamp();
    if (has_ip) {
        /* The mDNS name is the default address; tapping the Wi-Fi row shows
         * the raw IP instead (and back). */
        const char *host = link_settings_enabled(LINK_MDNS) && !show_ip_preferred
                               ? "fiio-transmitter.local"
                               : ip;
        int http_port = servers.http_running ? servers.http_port : DEFAULT_HTTP_PORT;
        int ftp_port = servers.ftp_running ? servers.ftp_port : DEFAULT_FTP_PORT;
        int sftp_port = servers.sftp_running ? servers.sftp_port : DEFAULT_SFTP_PORT;
        /* The QR embeds the access credentials as pin:SECRET@ (Basic-auth
         * userinfo) so a scan signs in without a password prompt; the server
         * checks the password half of the header. SFTP is the exception: its
         * clients always ask for a login and a password, so the fiio:SECRET@
         * pair goes into its QR (and under it) unconditionally. A standard
         * port (80, 21, 22) is implicit for every client, so it stays out
         * of the URLs. */
        const char *secret = access_secret();
        char creds[96] = "";
        if (access_required() && *secret)
            snprintf(creds, sizeof(creds), "pin:%s@", secret);
        char sftp_creds[96] = "";
        if (*secret)
            snprintf(sftp_creds, sizeof(sftp_creds), "fiio:%s@", secret);
        char http_suffix[12], ftp_suffix[12], sftp_suffix[12];
        url_port(http_suffix, sizeof(http_suffix), http_port, 80);
        url_port(ftp_suffix, sizeof(ftp_suffix), ftp_port, 21);
        url_port(sftp_suffix, sizeof(sftp_suffix), sftp_port, 22);
        snprintf(http_url, sizeof(http_url), "http://%s%s", host, http_suffix);
        snprintf(ftp_url, sizeof(ftp_url), "ftp://%s%s", host, ftp_suffix);
        snprintf(sftp_url, sizeof(sftp_url), "sftp://%s%s", host, sftp_suffix);
        snprintf(smb_url, sizeof(smb_url), "smb://%s/fiio", host);
        snprintf(qr_http_url, sizeof(qr_http_url), "http://%s%s%s", creds, host,
                 http_suffix);
        snprintf(qr_ftp_url, sizeof(qr_ftp_url), "ftp://%s%s%s", creds, host,
                 ftp_suffix);
        snprintf(qr_sftp_url, sizeof(qr_sftp_url), "sftp://%s%s%s", sftp_creds,
                 host, sftp_suffix);
        snprintf(qr_smb_url, sizeof(qr_smb_url), "smb://%s%s/fiio", creds, host);
    }
    update_cred_label();
    draw_fingerprint();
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
                          radio_ui_connecting() ? T(CONNECTING) : T(WIFI_NOT_CONNECTED));
    }

    /* Body layout switches between the QR view and the "connect first"
     * view; refresh_qr() below paints the QR the carousel selects. */
    if (has_ip) {
        lv_obj_add_flag(no_ip_group, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
        update_carousel();
        /* The host can change without the IP (mDNS toggle), so repaint the
         * address row on every tick. */
        update_link_label();
        refresh_qr();
    } else {
        lv_obj_clear_flag(no_ip_group, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(servers_note, LV_OBJ_FLAG_HIDDEN);
        update_carousel();
        lv_obj_add_flag(qr_image, LV_OBJ_FLAG_HIDDEN);
        sad_hide();
        char note[224];
        bool none_enabled = !servers.http_enabled && !servers.ftp_enabled &&
                            !servers.smb_enabled && !servers.sftp_enabled;
        if (none_enabled)
            snprintf(note, sizeof(note), "%s", T(SERVERS_STOPPED));
        else if (servers.error[0])
            snprintf(note, sizeof(note), "%s", servers.error);
        else if (servers.http_running && servers.ftp_running)
            snprintf(note, sizeof(note), T(SERVERS_READY), servers.http_port,
                     servers.ftp_port);
        else if (servers.http_running)
            snprintf(note, sizeof(note), T(SERVERS_READY_HTTP), servers.http_port);
        else
            snprintf(note, sizeof(note), "%s", T(SERVERS_STARTING));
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

enum { DRAWER_HEIGHT = 360, DRAWER_COLUMNS = 2 };
enum { DRAWER_VIEW_MAIN = 0, DRAWER_VIEW_LANGUAGE, DRAWER_VIEW_LAYOUTS, DRAWER_VIEW_LINKS,
       DRAWER_VIEW_ACCESS, DRAWER_VIEW_PIN };

static lv_obj_t *drawer_shade, *drawer_panel, *drawer_title, *drawer_back_btn;
static lv_obj_t *drawer_main, *drawer_language_view, *drawer_layouts_view;
static lv_obj_t *drawer_links_view, *drawer_access_view, *drawer_pin_view;
static lv_obj_t *drawer_language_label, *drawer_layouts_label, *drawer_links_label,
              *drawer_access_label;
static lv_obj_t *drawer_require_card, *drawer_require_label;
static lv_obj_t *drawer_sftp_hint;
static lv_obj_t *drawer_pin_card, *drawer_pin_value, *drawer_pin_title_label,
              *drawer_pin_save_label;
static lv_obj_t *drawer_pin_field, *drawer_pin_status;
static text_keyboard drawer_pin_keys;
static lv_obj_t *drawer_language_btn[LANG_COUNT];
static lv_obj_t *drawer_layout_btn[LANG_COUNT];
static lv_obj_t *drawer_link_card_obj[LINK_COUNT];
static lv_obj_t *drawer_link_label[LINK_COUNT];
static lv_obj_t *drawer_link_desc[LINK_COUNT];
static lv_obj_t *drawer_mdns_btn, *drawer_mdns_canvas;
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
    /* The status bar stays where it is: the drawer lives on the same top
     * layer and is created later, so it simply covers the bar instead of
     * hiding it (hiding made the battery blink away). */
}

/* Repaints every label whose text depends on the active language. */
static void apply_text_language(void)
{
    lv_label_set_text(no_ip_title, T(WIFI_NOT_CONNECTED));
    lv_label_set_text(no_ip_hint, T(SAME_NETWORK_HINT));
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
    lv_obj_set_size(button, 126, 33);
    lv_obj_set_pos(button, col ? 186 : 48, 86 + row * 37);
    lv_obj_set_style_radius(button, 14, 0);
    lv_obj_set_style_shadow_width(button, 0, 0);
    lv_obj_set_style_pad_all(button, 0, 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(COL_BG), 0);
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
    lv_obj_set_style_bg_color(button, lv_color_hex(selected ? COL_ACCENT : COL_BG), 0);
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

/* Labels for the connection toggles, in the active language. */
static const char *link_setting_text(int which)
{
    switch (which) {
    case LINK_HTTP:
        return T(HTTP_SERVER);
    case LINK_FTP:
        return T(FTP_SERVER);
    case LINK_SMB:
        return T(SMB_SERVER);
    case LINK_SFTP:
        return T(SFTP_SERVER);
    default:
        return T(LAN_DISCOVERY);
    }
}

/* LAN discovery is not a card: it is a thin vertical pill beside the card
 * column, styled after the podcasts app subscribe button. It keeps the quiet
 * palette of the drawer — the lit pill is the same white plate with dark text
 * as an enabled server card, the dark one the dimmed plate with a border of a
 * disabled card. The canvas background always matches the plate so the
 * rotated text sits straight on it. */
static void update_drawer_mdns(void)
{
    enum { max_text = 200 };
    static lv_color_t rotated[max_text * 18];
    if (!drawer_mdns_canvas)
        return;
    bool on = link_settings_enabled(LINK_MDNS);
    const char *text = T(LAN_DISCOVERY);
    int textw = lv_txt_get_width(text, (int)strlen(text), font_small, 0,
                                 LV_TEXT_FLAG_NONE) + 6;
    if (textw > max_text)
        textw = max_text;
    lv_obj_set_size(drawer_mdns_btn, 24, textw + 16);
    lv_obj_set_style_bg_color(drawer_mdns_btn,
                              lv_color_hex(on ? COL_BG : 0xEDEAC9), 0);
    lv_obj_set_style_border_width(drawer_mdns_btn, on ? 0 : 1, 0);
    lv_obj_set_style_border_color(drawer_mdns_btn, lv_color_hex(COL_STROKE), 0);
    draw_vertical(drawer_mdns_canvas, rotated, textw, 18, text,
                  on ? COL_TEXT : COL_EDGE, on ? COL_BG : 0xEDEAC9, font_small);
    lv_obj_center(drawer_mdns_canvas);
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
            if (i == LINK_FTP)
                snprintf(desc, sizeof(desc), T(FTP_SERVER_DESC),
                         servers.ftp_running ? servers.ftp_port : DEFAULT_FTP_PORT);
            else if (i == LINK_HTTP)
                snprintf(desc, sizeof(desc), T(HTTP_SERVER_DESC),
                         servers.http_running ? servers.http_port : DEFAULT_HTTP_PORT);
            else if (i == LINK_SMB)
                snprintf(desc, sizeof(desc), T(SMB_SERVER_DESC),
                         servers.smb_running ? servers.smb_port : DEFAULT_SMB_PORT);
            else if (i == LINK_SFTP)
                snprintf(desc, sizeof(desc), T(SFTP_SERVER_DESC),
                         servers.sftp_running ? servers.sftp_port : DEFAULT_SFTP_PORT);
            else
                snprintf(desc, sizeof(desc), "%s", T(LAN_DISCOVERY_DESC));
            lv_label_set_text(drawer_link_desc[i], desc);
            lv_obj_set_style_text_color(drawer_link_desc[i],
                                        lv_color_hex(on ? COL_MUTED : COL_EDGE), 0);
        }
        if (!drawer_link_card_obj[i])
            continue;
        /* Enabled: bright white plate. Disabled: dimmed back, recessed. */
        lv_obj_t *card = drawer_link_card_obj[i];
        lv_obj_set_style_bg_color(card, lv_color_hex(on ? COL_BG : 0xEDEAC9), 0);
        lv_obj_set_style_bg_color(card, lv_color_hex(on ? COL_CARD_HI : 0xE6E3C2),
                                  LV_STATE_PRESSED);
        lv_obj_set_style_border_width(card, on ? 0 : 1, 0);
        lv_obj_set_style_border_color(card, lv_color_hex(COL_STROKE), 0);
    }
    update_drawer_mdns();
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
        fit_label_font(drawer_language_label, language_text, font_body, font_small, 244);
    }
    if (drawer_layouts_label)
        fit_label_font(drawer_layouts_label, T(KEYBOARD_LAYOUTS), font_body, font_small, 244);
    if (drawer_links_label)
        fit_label_font(drawer_links_label, T(CONNECTIONS), font_body, font_small, 244);
    if (drawer_access_label)
        fit_label_font(drawer_access_label, T(ACCESS), font_body, font_small, 244);
    if (drawer_require_label)
        lv_label_set_text(drawer_require_label, T(REQUIRE_PASSWORD));
    if (drawer_sftp_hint)
        lv_label_set_text(drawer_sftp_hint, T(SFTP_ALWAYS_HINT));
    if (drawer_pin_title_label)
        lv_label_set_text(drawer_pin_title_label, T(PIN_CODE));
    if (drawer_pin_save_label)
        lv_label_set_text(drawer_pin_save_label, T(PIN_SAVE));
    update_drawer_language_buttons();
    update_drawer_layout_buttons();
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
        lv_obj_set_style_bg_color(drawer_require_card,
                                  lv_color_hex(on ? COL_BG : 0xEDEAC9), 0);
        lv_obj_set_style_bg_color(drawer_require_card,
                                  lv_color_hex(on ? COL_CARD_HI : 0xE6E3C2),
                                  LV_STATE_PRESSED);
        lv_obj_set_style_border_width(drawer_require_card, on ? 0 : 1, 0);
        lv_obj_set_style_border_color(drawer_require_card, lv_color_hex(COL_STROKE), 0);
    }
    if (drawer_require_label)
        lv_obj_set_style_text_color(drawer_require_label,
                                    lv_color_hex(on ? COL_TEXT : COL_EDGE), 0);
    if (drawer_pin_value) {
        char text[96];
        snprintf(text, sizeof(text), "%s", access_secret());
        lv_label_set_text(drawer_pin_value, text);
    }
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
    fit_label_font(drawer_title, text, font_title, font_body, 236);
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
    lv_obj_add_flag(drawer_language_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_layouts_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_links_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_access_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_pin_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(drawer_main, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_back_btn, LV_OBJ_FLAG_HIDDEN);
    drawer_refresh_language();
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
        break;
    case LINK_FTP:
        servers_set_ftp_enabled(on);
        break;
    case LINK_SMB:
        servers_set_smb_enabled(on);
        break;
    case LINK_SFTP:
        servers_set_sftp_enabled(on);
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
    lv_textarea_set_text(drawer_pin_field, access_secret());
    lv_label_set_text(drawer_pin_status, "");
    text_keyboard_reset(&drawer_pin_keys);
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
    /* The four server transports share the drawer (LAN discovery is the
     * vertical badge beside them), so the cards stay tighter than the
     * two-card access view above. */
    lv_obj_set_size(card, 264, 48);
    lv_obj_set_pos(card, 48, y);
    lv_obj_set_style_radius(card, 18, 0);
    lv_obj_set_style_shadow_width(card, 0, 0);
    lv_obj_set_style_pad_all(card, 0, 0);
    lv_obj_add_event_cb(card, drawer_link_clicked, LV_EVENT_CLICKED,
                        (void *)(intptr_t)which);

    lv_obj_t *label = lv_label_create(card);
    lv_label_set_text(label, "");
    drawer_link_label[which] = label;
    lv_obj_set_width(label, 240);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(label, font_body, 0);
    lv_obj_align(label, LV_ALIGN_TOP_MID, 0, 5);

    lv_obj_t *desc = lv_label_create(card);
    drawer_link_desc[which] = desc;
    lv_obj_set_width(desc, 240);
    lv_label_set_long_mode(desc, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(desc, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(desc, font_small, 0);
    lv_obj_align(desc, LV_ALIGN_BOTTOM_MID, 0, -5);
    return card;
}

static lv_obj_t *drawer_row(lv_obj_t *parent, lv_coord_t y, lv_event_cb_t cb, const char *text)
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
    return row;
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
    lv_obj_t *language_row = drawer_row(drawer_main, 88, drawer_language_row_clicked, "");
    drawer_language_label = lv_label_create(language_row);
    lv_label_set_text(drawer_language_label, "");
    lv_obj_set_width(drawer_language_label, 244);
    lv_label_set_long_mode(drawer_language_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_language_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(drawer_language_label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(drawer_language_label);
    lv_obj_t *layouts_row = drawer_row(drawer_main, 142, drawer_layouts_row_clicked, "");
    drawer_layouts_label = lv_label_create(layouts_row);
    lv_label_set_text(drawer_layouts_label, "");
    lv_obj_set_width(drawer_layouts_label, 244);
    lv_label_set_long_mode(drawer_layouts_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_layouts_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(drawer_layouts_label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(drawer_layouts_label);
    lv_obj_t *links_row = drawer_row(drawer_main, 196, drawer_links_row_clicked, "");
    drawer_links_label = lv_label_create(links_row);
    lv_label_set_text(drawer_links_label, "");
    lv_obj_set_width(drawer_links_label, 244);
    lv_label_set_long_mode(drawer_links_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_links_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(drawer_links_label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(drawer_links_label);
    lv_obj_t *access_row = drawer_row(drawer_main, 250, drawer_access_row_clicked, "");
    drawer_access_label = lv_label_create(access_row);
    lv_label_set_text(drawer_access_label, "");
    lv_obj_set_width(drawer_access_label, 244);
    lv_label_set_long_mode(drawer_access_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_access_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(drawer_access_label, lv_color_hex(COL_TEXT), 0);
    lv_obj_center(drawer_access_label);

    drawer_language_view = drawer_view_container(drawer_panel);
    drawer_layouts_view = drawer_view_container(drawer_panel);
    for (int i = 0; i < LANG_COUNT; ++i) {
        int col = i % DRAWER_COLUMNS;
        int row = i / DRAWER_COLUMNS;
        drawer_language_btn[i] = drawer_choice_button(
            drawer_language_view, col, row, localization_native_name((language_t)i),
            drawer_language_clicked, i);
        drawer_layout_btn[i] = drawer_choice_button(
            drawer_layouts_view, col, row, localization_native_name((language_t)i),
            drawer_layout_clicked, i);
    }
    lv_obj_add_flag(drawer_language_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(drawer_layouts_view, LV_OBJ_FLAG_HIDDEN);

    drawer_links_view = drawer_view_container(drawer_panel);
    /* Four server cards; LAN discovery moved out to the vertical badge on
     * the right edge so the whole list fits one screen with room to spare. */
    int card_y = 64;
    for (int i = 0; i < LINK_COUNT; ++i) {
        if (i == LINK_MDNS)
            continue;
        drawer_link_card_obj[i] = drawer_link_card(drawer_links_view, card_y, i);
        card_y += 54;
    }
    drawer_mdns_btn = lv_btn_create(drawer_links_view);
    lv_obj_set_style_radius(drawer_mdns_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(drawer_mdns_btn, 0, 0);
    lv_obj_set_style_pad_all(drawer_mdns_btn, 0, 0);
    lv_obj_set_size(drawer_mdns_btn, 24, 120);
    /* Centred in the gutter between the card column (ends at x=312) and the
     * panel edge, so the pill touches neither. */
    lv_obj_align(drawer_mdns_btn, LV_ALIGN_RIGHT_MID, -12, 6);
    lv_obj_set_ext_click_area(drawer_mdns_btn, 16);
    lv_obj_add_event_cb(drawer_mdns_btn, drawer_link_clicked, LV_EVENT_CLICKED,
                        (void *)(intptr_t)LINK_MDNS);
    drawer_mdns_canvas = lv_canvas_create(drawer_mdns_btn);
    lv_obj_clear_flag(drawer_mdns_canvas, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_center(drawer_mdns_canvas);
    lv_obj_add_flag(drawer_links_view, LV_OBJ_FLAG_HIDDEN);

    drawer_access_view = drawer_view_container(drawer_panel);
    drawer_require_card = lv_btn_create(drawer_access_view);
    lv_obj_clear_flag(drawer_require_card, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(drawer_require_card, 264, 62);
    lv_obj_set_pos(drawer_require_card, 48, 76);
    lv_obj_set_style_radius(drawer_require_card, 18, 0);
    lv_obj_set_style_shadow_width(drawer_require_card, 0, 0);
    lv_obj_set_style_pad_all(drawer_require_card, 0, 0);
    lv_obj_add_event_cb(drawer_require_card, drawer_require_clicked, LV_EVENT_CLICKED, NULL);
    drawer_require_label = lv_label_create(drawer_require_card);
    lv_label_set_text(drawer_require_label, "");
    lv_obj_set_width(drawer_require_label, 240);
    lv_label_set_long_mode(drawer_require_label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_require_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(drawer_require_label, font_body, 0);
    lv_obj_center(drawer_require_label);
    drawer_pin_card = lv_btn_create(drawer_access_view);
    lv_obj_clear_flag(drawer_pin_card, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(drawer_pin_card, 264, 62);
    lv_obj_set_pos(drawer_pin_card, 48, 146);
    lv_obj_set_style_radius(drawer_pin_card, 18, 0);
    lv_obj_set_style_shadow_width(drawer_pin_card, 0, 0);
    lv_obj_set_style_pad_all(drawer_pin_card, 0, 0);
    lv_obj_set_style_bg_color(drawer_pin_card, lv_color_hex(COL_BG), 0);
    lv_obj_add_event_cb(drawer_pin_card, drawer_pin_card_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *pin_title = lv_label_create(drawer_pin_card);
    drawer_pin_title_label = pin_title;
    lv_label_set_text(pin_title, T(PIN_CODE));
    lv_obj_set_width(pin_title, 240);
    lv_label_set_long_mode(pin_title, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(pin_title, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(pin_title, font_body, 0);
    lv_obj_set_style_text_color(pin_title, lv_color_hex(COL_TEXT), 0);
    lv_obj_align(pin_title, LV_ALIGN_TOP_MID, 0, 12);
    drawer_pin_value = lv_label_create(drawer_pin_card);
    lv_label_set_text(drawer_pin_value, "");
    lv_obj_set_width(drawer_pin_value, 240);
    lv_label_set_long_mode(drawer_pin_value, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(drawer_pin_value, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(drawer_pin_value, font_small, 0);
    lv_obj_set_style_text_color(drawer_pin_value, lv_color_hex(COL_MUTED), 0);
    lv_obj_align(drawer_pin_value, LV_ALIGN_BOTTOM_MID, 0, -10);
    /* The switch above only guards HTTP, FTP and SMB: SFTP clients always
     * ask for a login and a password, so the section says so. */
    drawer_sftp_hint = lv_label_create(drawer_access_view);
    lv_label_set_text(drawer_sftp_hint, "");
    lv_obj_set_width(drawer_sftp_hint, 244);
    lv_label_set_long_mode(drawer_sftp_hint, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(drawer_sftp_hint, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(drawer_sftp_hint, font_small, 0);
    lv_obj_set_style_text_color(drawer_sftp_hint, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_pos(drawer_sftp_hint, 58, 224);
    lv_obj_add_flag(drawer_access_view, LV_OBJ_FLAG_HIDDEN);

    drawer_pin_view = drawer_view_container(drawer_panel);
    drawer_pin_field = lv_textarea_create(drawer_pin_view);
    lv_obj_set_size(drawer_pin_field, 236, 40);
    lv_obj_align(drawer_pin_field, LV_ALIGN_TOP_MID, 0, 62);
    lv_textarea_set_one_line(drawer_pin_field, true);
    lv_obj_set_style_text_font(drawer_pin_field, font_body, LV_PART_MAIN);
    drawer_pin_status = lv_label_create(drawer_pin_view);
    lv_label_set_text(drawer_pin_status, "");
    lv_obj_set_width(drawer_pin_status, 280);
    lv_obj_set_style_text_align(drawer_pin_status, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(drawer_pin_status, font_small, 0);
    lv_obj_set_style_text_color(drawer_pin_status, lv_color_hex(COL_ERR), 0);
    lv_obj_align(drawer_pin_status, LV_ALIGN_TOP_MID, 0, 106);
    /* Same keyboard as the podcasts app: layout cycle key included. */
    text_keyboard_create(&drawer_pin_keys, drawer_pin_view, drawer_pin_field,
                         font_body, true);
    lv_obj_set_height(drawer_pin_keys.matrix, 146);
    lv_obj_align(drawer_pin_keys.matrix, LV_ALIGN_TOP_MID, 0, 128);
    /* Same shape as the podcasts app's search button: pill, no shadow. */
    lv_obj_t *pin_save = lv_btn_create(drawer_pin_view);
    lv_obj_clear_flag(pin_save, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(pin_save, 154, 42);
    lv_obj_align(pin_save, LV_ALIGN_TOP_MID, 0, 282);
    lv_obj_set_style_radius(pin_save, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_shadow_width(pin_save, 0, 0);
    lv_obj_set_style_pad_all(pin_save, 0, 0);
    lv_obj_set_style_bg_color(pin_save, lv_color_hex(COL_ACCENT), 0);
    lv_obj_set_style_bg_color(pin_save, lv_color_hex(COL_ACCENT_HI), LV_STATE_PRESSED);
    lv_obj_add_event_cb(pin_save, drawer_pin_save_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *pin_save_label = lv_label_create(pin_save);
    lv_label_set_text(pin_save_label, "");
    drawer_pin_save_label = pin_save_label;
    lv_obj_set_style_text_color(pin_save_label, lv_color_hex(COL_INK), 0);
    lv_obj_set_style_text_font(pin_save_label, font_body, 0);
    lv_obj_center(pin_save_label);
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
    lv_obj_set_style_pad_top(label, 18, 0);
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
    lv_obj_set_style_radius(row, 16, 0);
    lv_obj_set_style_shadow_width(row, 0, 0);
    lv_obj_set_style_pad_all(row, 0, 0);
    lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLLABLE);
    if (cb)
        lv_obj_add_event_cb(row, cb, LV_EVENT_CLICKED, data);
    return row;
}

static void updates_back(void);

static void release_clicked(lv_event_t *event)
{
    updates_release_index = (int)(intptr_t)lv_event_get_user_data(event);
    updates_redraw = true;
}

static void install_clicked(lv_event_t *event)
{
    (void)event;
    updates_backend_install(updates_release_index);
    updates_release_index = -1;
    updates_redraw = true;
}

static void updates_open_action(void)
{
    if (!updates_screen) {
        updates_screen = new_screen();
        updates_title = lv_label_create(updates_screen);
        lv_obj_set_size(updates_title, 240, font_title->line_height);
        lv_label_set_long_mode(updates_title, LV_LABEL_LONG_DOT);
        lv_obj_set_style_text_align(updates_title, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_style_text_font(updates_title, font_title, 0);
        lv_obj_set_style_text_color(updates_title, lv_color_hex(COL_TEXT), 0);
        lv_obj_align(updates_title, LV_ALIGN_TOP_MID, 0, 38);
        lv_label_set_text(updates_title, T(UPDATES));
        updates_list = lv_obj_create(updates_screen);
        lv_obj_remove_style_all(updates_list);
        lv_obj_set_pos(updates_list, 51, 80);
        lv_obj_set_size(updates_list, 258, 360 - 80);
        lv_obj_set_flex_flow(updates_list, LV_FLEX_FLOW_COLUMN);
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
    updates_redraw = true;
    updates_backend_check();
    on_updates_screen = true;
    lv_scr_load(updates_screen);
}

static void updates_open_event(lv_event_t *event)
{
    (void)event;
    updates_open_action();
}

static void updates_back(void)
{
    if (updates_release_index >= 0) {
        updates_release_index = -1;
        updates_redraw = true;
    } else {
        on_updates_screen = false;
        lv_scr_load(main_screen);
    }
}

static void render_updates(void)
{
    const updates_t *u = updates_backend();
    const char *status = u->status ? localization_status(u->status) : NULL;
    if (!updates_redraw && updates_last_percent == u->percent &&
        updates_last_status == u->status)
        return;
    updates_redraw = false;
    static lv_obj_t *progress_label;
    if (u->busy && status && updates_last_status == u->status && progress_label &&
        u->percent > 0) {
        lv_label_set_text_fmt(progress_label, "%s %d%%", status, u->percent);
        updates_last_percent = u->percent;
        return;
    }
    progress_label = NULL;
    updates_last_percent = u->percent;
    updates_last_status = u->status;
    lv_obj_clean(updates_list);
    lv_obj_scroll_to_y(updates_list, 0, LV_ANIM_OFF);
    char version_text[64];
    snprintf(version_text, sizeof(version_text), T(CURRENT_VERSION), APP_VERSION);
    updates_hint(updates_list, version_text);
    if (status) {
        char status_text[160];
        if (u->busy && u->percent > 0)
            snprintf(status_text, sizeof(status_text), "%s %d%%", status, u->percent);
        else
            snprintf(status_text, sizeof(status_text), "%s", status);
        progress_label = updates_hint(updates_list, status_text);
        if (u->busy || u->installed)
            return;
    }
    if (updates_release_index >= 0 && updates_release_index < u->count) {
        const release_t *r = &u->items[updates_release_index];
        char title[96];
        if (r->available)
            snprintf(title, sizeof(title), T(INSTALL_VERSION), r->tag);
        else
            snprintf(title, sizeof(title), "%s", r->tag);
        lv_obj_t *row = updates_row(updates_list, 48,
                                    r->available ? install_clicked : NULL, NULL);
        lv_obj_t *label = lv_label_create(row);
        lv_label_set_text(label, title);
        lv_obj_set_style_text_font(label, font_body, 0);
        lv_obj_set_style_text_color(label,
                                    lv_color_hex(r->available ? COL_LINK : COL_TEXT), 0);
        lv_obj_center(label);
        updates_hint(updates_list, r->notes[0] ? r->notes : T(NO_RELEASE_NOTES));
        return;
    }
    for (int i = 0; i < u->count; ++i) {
        const release_t *r = &u->items[i];
        lv_obj_t *row = updates_row(updates_list, 50, release_clicked, (void *)(intptr_t)i);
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
            lv_obj_set_style_text_color(mark,
                                        lv_color_hex(r->available ? COL_LINK : COL_EDGE), 0);
            lv_obj_align(mark, LV_ALIGN_RIGHT_MID, -16, 0);
        }
    }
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
    if (!drawer_shown && lv_scr_act() == main_screen)
        return false;
    navigate_back(NULL);
    return true;
}

/* The battery pill must not float over the dark exit confirmation. */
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
    exit_question = question;
    lv_label_set_text(question, "");
    lv_obj_set_style_text_font(question, font_title, 0);
    lv_obj_set_style_text_color(question, lv_color_hex(COL_EXIT_TEXT), 0);
    lv_obj_set_size(question, 220, LV_SIZE_CONTENT);
    lv_label_set_long_mode(question, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(question, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_pos(question, 8, 30);
    exit_yes_label = lv_obj_get_child(
        exit_button(panel, T(EXIT), 96, COL_EXIT_PINK, COL_EXIT_SLAB, COL_EXIT_SLAB_HI,
                    confirm_exit),
        0);
    exit_no_label = lv_obj_get_child(
        exit_button(panel, T(CANCEL), 154, 0xFFFFFF, COL_EXIT_PINK, COL_EXIT_PINK_HI,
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
    static const lv_point_t arrow[] = {
        {3, 0}, {0, 17}, {3, 34}
    };
    lv_obj_t *hit = lv_obj_create(parent);
    lv_obj_remove_style_all(hit);
    lv_obj_set_size(hit, 25, 82);
    lv_obj_align(hit, LV_ALIGN_LEFT_MID, 0, 0);
    lv_obj_clear_flag(hit, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_event_cb(hit, cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *line = lv_line_create(hit);
    lv_line_set_points(line, arrow, sizeof(arrow) / sizeof(arrow[0]));
    lv_obj_set_pos(line, 7, 24);
    lv_obj_set_style_line_width(line, 2, 0);
    lv_obj_set_style_line_rounded(line, true, 0);
    lv_obj_set_style_line_color(line, lv_color_hex(COL_EDGE), 0);
    lv_obj_clear_flag(line, LV_OBJ_FLAG_CLICKABLE);
    return hit;
}

void ui_add_back_arrow(lv_obj_t *screen)
{
    create_back_arrow(screen, navigate_back);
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

static lv_obj_t *active_scroll_list(void)
{
    return on_updates_screen ? updates_list : NULL;
}

static bool starts_on_list(lv_point_t point)
{
    if (drawer_shown || !lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN))
        return false;
    lv_obj_t *list = active_scroll_list();
    for (lv_obj_t *obj = lv_indev_search_obj(lv_scr_act(), &point); obj;
         obj = lv_obj_get_parent(obj))
        if (obj == list)
            return true;
    return false;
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
            from_top = !drawer_shown && lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN) &&
                       point.y <= TOP_ZONE && abs(point.x - screen_size / 2) <= 125;
        } else if (abs(point.y - start.y) > MAX_VERTICAL_DRIFT) {
            from_edge = false;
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
        drawer_drag = DRAWER_DRAG_NONE;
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
    text_keyboard_settings_init();
    init_fonts();
    build_main_screen();
    build_exit_dialog();
    status_bar_create();
    build_drawer();
    lv_scr_load(main_screen);
    apply_text_language();
    update_connection();
    radio_ui_restore_wifi();
}

void ui_destroy(void)
{
    free(qr_buffer);
    qr_buffer = NULL;
    qr_buffer_px = 0;
    free(sad_buffer);
    sad_buffer = NULL;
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
    if (on_updates_screen)
        render_updates();
}