/* Round display controls. Included by ui.c to share its screen and drawer lifetime. */
enum round_action {
    HOME,
    SETTINGS,
    PODCASTS,
    NETWORK,
    CLIENTS,
    MODES,
    MENU,
    STATS,
    ZOOM,
    CRED_ZOOM,
    ADDR_ZOOM,
    MASK_PIN,
    PREVIOUS,
    NEXT,
    CONFIRM,
    RETRY,
    RESTART,
    USB_MODE,
    WIFI_IDLE
};
static int panel_kind, selection, client_page;
static lv_obj_t *rate_value, *rate_unit, *volume_text, *progress_arc, *history_bars[31];
static double samples[31];
static char panel_ip[48];
static char zoom_url[sizeof(qr_http_url)];
static void round_dispatch(int action);

static void round_clicked(lv_event_t *event)
{
    round_dispatch((int)(intptr_t)lv_event_get_user_data(event));
}

static lv_obj_t *surface(void) { return round_panel ? round_panel : main_screen; }

static lv_obj_t *pill(int x, int y, int w, int h, int color, int action)
{
    lv_obj_t *obj = lv_obj_create(surface());
    lv_obj_remove_style_all(obj);
    lv_obj_clear_flag(obj, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(obj, w, h);
    lv_obj_set_pos(obj, x - w / 2, y - h / 2);
    lv_obj_set_style_radius(obj, LV_RADIUS_CIRCLE, 0);
    if (color) {
        lv_obj_set_style_bg_color(obj, lv_color_hex(color), 0);
        lv_obj_set_style_bg_opa(obj, LV_OPA_COVER, 0);
    }
    if (action >= 0) {
        lv_obj_add_flag(obj, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_event_cb(obj, round_clicked, LV_EVENT_CLICKED, (void *)(intptr_t)action);
        lv_obj_set_style_bg_opa(obj, LV_OPA_70, LV_STATE_PRESSED);
        lv_obj_set_style_bg_color(obj, lv_color_hex(COL_STROKE), LV_STATE_PRESSED);
    }
    return obj;
}

static lv_obj_t *caption(lv_obj_t *parent, int x, int y, const char *text, const lv_font_t *font,
                         int color)
{
    lv_obj_t *label = lv_label_create(parent);
    lv_label_set_text(label, text);
    lv_obj_set_style_text_font(label, font, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_align(label, LV_ALIGN_CENTER, x, y);
    return label;
}

static lv_obj_t *heading(int y, const char *s, const lv_font_t *font, int color)
{
    return caption(surface(), 0, y - 180, s, font, color);
}

static lv_obj_t *segment(int start, int end, int color)
{
    lv_obj_t *a = lv_arc_create(surface());
    lv_obj_remove_style_all(a);
    lv_obj_clear_flag(a, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(a, 346, 346);
    lv_obj_center(a);
    lv_arc_set_bg_angles(a, start, end);
    lv_obj_set_style_arc_color(a, lv_color_hex(color), 0);
    lv_obj_set_style_arc_width(a, 5, 0);
    lv_obj_set_style_arc_rounded(a, true, 0);
    lv_obj_set_style_arc_opa(a, 0, LV_PART_INDICATOR);
    return a;
}

static void sectors_draw(int count, int pos)
{
    for (int j = 0; j < count; ++j) {
        int a = 270 - 180 / count + 360 * j / count;
        lv_obj_t *arc =
            segment((a + 3) % 360, (a + 360 / count - 3) % 360, j == pos ? COL_ACCENT : COL_STROKE);
        if (!round_panel)
            sectors[j] = arc;
    }
}

static void round_close(void);

/* Hidden theme entry: a thin arc segment on the ring, same color as it, that
 * opens the settings drawer on the color view when tapped. */
static void theme_arc_clicked(lv_event_t *e)
{
    (void)e;
    round_close();
    drawer_set_view(DRAWER_VIEW_THEME);
    drawer_animate(true, false);
}

#define ROUND_FONT(n) (&lv_font_montserrat_##n)
static void round_home(void)
{
    sectors_draw(SERVER_MODE_COUNT, servers_get_mode());
    lv_obj_t *theme_arc = lv_arc_create(surface());
    lv_obj_remove_style_all(theme_arc);
    lv_obj_set_size(theme_arc, 346, 346);
    lv_obj_center(theme_arc);
    lv_arc_set_bg_angles(theme_arc, 120, 150);
    lv_obj_set_style_arc_color(theme_arc, lv_color_hex(COL_STROKE), 0);
    lv_obj_set_style_arc_color(theme_arc, lv_color_hex(COL_ACCENT), LV_STATE_PRESSED);
    lv_obj_set_style_arc_width(theme_arc, 5, 0);
    lv_obj_set_style_arc_rounded(theme_arc, true, 0);
    lv_obj_set_style_arc_opa(theme_arc, 0, LV_PART_INDICATOR);
    lv_obj_add_flag(theme_arc, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(theme_arc, theme_arc_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_t *wifi_btn = pill(94, 55, 36, 40, 0, NETWORK);
    lv_obj_set_style_bg_opa(wifi_btn, LV_OPA_TRANSP, LV_STATE_PRESSED);
    wifi_icon = caption(wifi_btn, 0, 0, LV_SYMBOL_WIFI, ROUND_FONT(14), COL_ACCENT);
    caption(pill(129, 55, 32, 40, 0, PREVIOUS), 0, 0, LV_SYMBOL_LEFT, ROUND_FONT(14), COL_ACCENT);
    mode_pill_label = caption(pill(180, 55, 70, 40, 0, MODES), 0, 0, "", ROUND_FONT(20), COL_TEXT);
    caption(pill(231, 55, 32, 40, 0, NEXT), 0, 0, LV_SYMBOL_RIGHT, ROUND_FONT(14), COL_ACCENT);
    qr_plate = pill(180, 169, 190, 190, COL_CARD, ZOOM);
    lv_obj_set_style_radius(qr_plate, 23, 0);
    lv_obj_set_style_bg_color(qr_plate, lv_color_hex(COL_CARD), LV_STATE_PRESSED);
    lv_obj_set_style_bg_opa(qr_plate, LV_OPA_COVER, LV_STATE_PRESSED);
    shortcuts[0] = pill(49, 132, 46, 46, COL_CARD_HI, STATS);
    int heights[] = {9, 17, 13, 22};
    for (int i = 0; i < 4; i++)
        pill(40 + i * 6, 142 - heights[i] / 2, 4, heights[i], COL_ACCENT, -1);
    shortcuts[1] = pill(311, 132, 46, 46, COL_CARD_HI, SETTINGS);
    caption(shortcuts[1], 0, 0, LV_SYMBOL_SETTINGS, ROUND_FONT(20), COL_ACCENT);
    shortcuts[2] = pill(49, 206, 46, 46, COL_CARD_HI, CLIENTS);
    caption(shortcuts[2], 0, 0, LV_SYMBOL_LIST, ROUND_FONT(20), COL_ACCENT);
    shortcuts[3] = pill(311, 206, 46, 46, COL_CARD_HI, PODCASTS);
    lv_obj_t *pod_icon = lv_img_create(shortcuts[3]);
    pod_icon_obj = pod_icon;
    lv_img_set_src(pod_icon, antenna_src);
    lv_obj_center(pod_icon);
    server_warning = pill(180, 167, 174, 156, COL_CARD, RESTART);
    lv_obj_set_style_radius(server_warning, 26, 0);
    caption(server_warning, 0, -23, LV_SYMBOL_WARNING, ROUND_FONT(40), COL_ERR);
    caption(server_warning, 0, 33, T(ROUND_RETRY), font_title, COL_ACCENT);
    lv_obj_add_flag(server_warning, LV_OBJ_FLAG_HIDDEN);
    wifi_row = pill(180, 280, 232, 32, 0, -1);
    lv_obj_add_flag(wifi_row, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_style_bg_opa(wifi_row, LV_OPA_TRANSP, LV_STATE_PRESSED);
    lv_obj_add_event_cb(wifi_row, wifi_row_clicked, LV_EVENT_CLICKED, NULL);
    lv_obj_add_event_cb(wifi_row, round_clicked, LV_EVENT_LONG_PRESSED, (void *)(intptr_t)ADDR_ZOOM);
    wifi_text = caption(wifi_row, 0, 0, "", font_title, COL_TEXT);
    lv_obj_set_width(wifi_text, 228);
    lv_label_set_long_mode(wifi_text, LV_LABEL_LONG_SCROLL_CIRCULAR);
    lv_obj_set_style_anim_speed(wifi_text, 16, 0);
    lv_obj_set_style_text_align(wifi_text, LV_TEXT_ALIGN_CENTER, 0);
    pin_chip = pill(180, 316, 136, 40, COL_CARD_HI, MASK_PIN);
    lv_obj_add_event_cb(pin_chip, round_clicked, LV_EVENT_LONG_PRESSED, (void *)(intptr_t)CRED_ZOOM);
    pin_label = caption(pin_chip, 0, 0, "", font_title, COL_ACCENT);
    pin_digits_label = caption(pin_chip, 0, 0, "", font_title, COL_ACCENT);
    lv_obj_add_flag(pin_digits_label, LV_OBJ_FLAG_HIDDEN);
}

static bool round_is_wifi_suspended(void)
{
    return panel_kind == USB_MODE || panel_kind == WIFI_IDLE;
}

static void round_close(void)
{
    if (!round_panel)
        return;
    if (round_is_wifi_suspended()) {
        lv_obj_clear_flag(shortcuts[3], LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(pin_chip, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(wifi_row, LV_OBJ_FLAG_HIDDEN);
        lv_obj_set_style_text_color(wifi_icon, lv_color_hex(COL_ACCENT), 0);
    }
    lv_obj_add_flag(round_panel, LV_OBJ_FLAG_HIDDEN);
    lv_obj_del_async(round_panel);
    round_panel = NULL;
    panel_kind = HOME;
}

static void render_speed(void);
static void round_speed(double down, double up)
{
    memmove(samples, samples + 1, 30 * sizeof(*samples));
    samples[30] = down + up;
    if (panel_kind == STATS)
        render_speed();
}

static void render_speed(void)
{
    double peak = 1;
    for (int i = 0; i < 31; i++)
        if (samples[i] > peak)
            peak = samples[i];
    for (int i = 0; i < 31; i++) {
        int h = 3 + (int)(samples[i] * 38 / peak);
        if (lv_obj_get_style_height(history_bars[i], LV_PART_MAIN) == h &&
            lv_obj_get_style_y(history_bars[i], LV_PART_MAIN) == 218 - h) continue;
        lv_obj_set_height(history_bars[i], h);
        lv_obj_set_y(history_bars[i], 218 - h);
    }
    char rate[32];
    format_rate(samples[30], rate, sizeof(rate));
    char *sp = strchr(rate, ' ');
    if (sp) {
        *sp = '\0';
        set_label_if_changed(rate_value, rate);
        set_label_if_changed(rate_unit, sp + 1);
    } else {
        set_label_if_changed(rate_value, rate);
        set_label_if_changed(rate_unit, "");
    }
    transfer_client clients[TRANSFER_CLIENTS];
    int n = transfer_snapshot(clients);
    double total = 0, done = 0;
    for (int i = 0; i < n; i++) {
        total += clients[i].size;
        done += clients[i].received;
    }
    char text[96];
    if (total > 0) {
        int percent = (int)(100.0 * done / total);
        snprintf(text, sizeof(text), LV_SYMBOL_DOWN "  %.1f / %.1f MB    %d%%", done / 1048576,
                 total / 1048576, percent);
        lv_arc_set_bg_angles(progress_arc, 135, (136 + 269 * percent / 100) % 360);
        lv_obj_clear_flag(progress_arc, LV_OBJ_FLAG_HIDDEN);
    } else {
        snprintf(text, sizeof(text), LV_SYMBOL_DOWN "  %.1f MB     " LV_SYMBOL_UP "  %.1f MB",
                 transfer_stats_upload_total() / 1048576.,
                 transfer_stats_download_total() / 1048576.);
        lv_obj_add_flag(progress_arc, LV_OBJ_FLAG_HIDDEN);
    }
    set_label_if_changed(volume_text, text);
}

static void panel_header(const char *text)
{
    caption(pill(78, 78, 34, 34, COL_CARD_HI, HOME), 0, 0, LV_SYMBOL_LEFT, ROUND_FONT(14),
            COL_ACCENT);
    lv_obj_t *label = heading(60, text, font_title, COL_TEXT);
    fit_label_font(label, text, font_title, font_body, 162);
}

static void round_open(int kind)
{
    round_close();
    round_panel = pill(180, 180, 360, 360, kind == ZOOM ? COL_CARD : COL_BG, -1);
    panel_kind = kind;
    if (round_is_wifi_suspended())
        lv_obj_set_style_bg_opa(round_panel, LV_OPA_TRANSP, 0);
    lv_obj_set_style_radius(round_panel, 0, 0);
    lv_obj_add_flag(round_panel, LV_OBJ_FLAG_CLICKABLE);
    if (kind == MENU) {
        const char *icons[] = {LV_SYMBOL_HOME, LV_SYMBOL_SETTINGS, NULL,
                               LV_SYMBOL_WIFI, LV_SYMBOL_LIST,     LV_SYMBOL_REFRESH};
        const char *names[] = {T(ROUND_HOME), T(SETTINGS),      T(APP_NAME),
                               "Wi-Fi",       T(ROUND_DEVICES), T(ROUND_MODE)};
        int x[] = {180, 283, 283, 180, 77, 77}, y[] = {60, 120, 240, 300, 240, 120};
        sectors_draw(6, selection);
        for (int i = 0; i < 6; i++) {
            lv_obj_t *item = pill(x[i], y[i], 58, 58, i == selection ? COL_ACCENT : COL_CARD, i);
            if (i == PODCASTS) {
                lv_obj_t *icon = lv_img_create(item);
                lv_img_set_src(icon, i == selection ? &antenna_selected : antenna_src);
                lv_obj_center(icon);
            } else {
                caption(item, 0, 0, icons[i], ROUND_FONT(24), i == selection ? COL_INK : COL_ACCENT);
            }
        }
        lv_obj_t *center = pill(180, 180, 150, 150, COL_CARD_HI, CONFIRM);
        lv_obj_t *name = caption(center, 0, -10, names[selection], font_title, COL_TEXT);
        fit_label_font(name, names[selection], font_title, font_body, 134);
        caption(center, 0, 19, LV_SYMBOL_OK, ROUND_FONT(14), COL_ACCENT);
    } else if (kind == MODES) {
        const char *icons[] = {LV_SYMBOL_WIFI, LV_SYMBOL_AUDIO, LV_SYMBOL_DRIVE, LV_SYMBOL_FILE};
        sectors_draw(SERVER_MODE_COUNT, selection);
        panel_header(T(ROUND_SERVER));
        caption(pill(180, 130, 76, 76, COL_CARD_HI, -1), 0, 0, icons[selection], ROUND_FONT(40),
                COL_ACCENT);
        heading(205, servers_mode_name(selection), ROUND_FONT(40), COL_TEXT);
        for (int j = -1; j <= 1; j += 2) {
            lv_obj_t *button = pill(180 + 118 * j, 176, 68, 88, 0, j < 0 ? PREVIOUS : NEXT);
            caption(button, 0, -15, j < 0 ? LV_SYMBOL_LEFT : LV_SYMBOL_RIGHT, ROUND_FONT(20),
                    COL_ACCENT);
            caption(button, 0, 17,
                    servers_mode_name((selection + j + SERVER_MODE_COUNT) % SERVER_MODE_COUNT),
                    ROUND_FONT(14), COL_MUTED);
        }
        bool active = (int)servers_get_mode() == selection;
        caption(pill(180, 294, 178, 44, COL_ACCENT, CONFIRM), 0, 0,
                active ? (T(ROUND_SELECTED)) : (T(ROUND_ENABLE)), font_title, COL_INK);
    } else if (kind == STATS) {
        segment(135, 45, COL_STROKE);
        progress_arc = segment(135, 136, COL_ACCENT);
        panel_header(T(ROUND_STATS));
        rate_value = heading(118, "", ROUND_FONT(40), COL_TEXT);
        rate_unit = heading(154, "", font_body, COL_MUTED);
        for (int i = 0; i < 31; i++)
            history_bars[i] = pill(75 + i * 7, 210, 4, 4, i < 22 ? COL_TINT : COL_ACCENT, -1);
        volume_text =
            caption(pill(180, 262, 268, 52, COL_CARD, -1), 0, 0, "", ROUND_FONT(14), COL_TEXT);
        heading(310, T(ROUND_TRAFFIC), font_body, COL_MUTED);
        render_speed();
    } else if (kind == CLIENTS) {
        panel_header(T(ROUND_DEVICES));
        transfer_client clients[TRANSFER_CLIENTS];
        int n = transfer_snapshot(clients), count = 0;
        for (int i = 0; i < n; i++) {
            int j = 0;
            while (j < count && strcmp(clients[j].ip, clients[i].ip))
                j++;
            if (j == count)
                clients[count++] = clients[i];
        }
        if (client_page * 3 >= count)
            client_page = 0;
        heading(98, "HTTP / HTTPS", ROUND_FONT(14), COL_MUTED);
        if (!count)
            heading(180, T(ROUND_EMPTY), font_title, COL_MUTED);
        for (int i = 0; i < 3 && i + client_page * 3 < count; i++)
            caption(pill(180, 142 + i * 52, 238, 44, COL_CARD, -1), 0, 0,
                    clients[i + client_page * 3].ip, ROUND_FONT(20), COL_TEXT);
        caption(pill(180, 294, 96, 44, COL_CARD_HI, CLIENTS), 0, 0, LV_SYMBOL_REFRESH,
                ROUND_FONT(20), COL_ACCENT);
        if (count > 3)
            for (int j = -1; j <= 1; j += 2)
                caption(pill(180 + j * 79, 294, 44, 44, COL_CARD_HI, j < 0 ? PREVIOUS : NEXT), 0, 0,
                        j < 0 ? LV_SYMBOL_LEFT : LV_SYMBOL_RIGHT, ROUND_FONT(14), COL_ACCENT);
    } else if (round_is_wifi_suspended()) {
        lv_obj_clear_flag(round_panel, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_flag(shortcuts[3], LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(pin_chip, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(wifi_row, LV_OBJ_FLAG_HIDDEN);
        lv_obj_set_style_text_color(wifi_icon, lv_color_hex(COL_MUTED), 0);
        lv_obj_t *card = pill(180, 169, 190, 190, COL_BG, -1);
        lv_obj_set_style_radius(card, 23, 0);
        bool usb = kind == USB_MODE;
        caption(pill(180, 134, 76, 76, COL_CARD_HI, -1), 0, 0,
                usb ? LV_SYMBOL_USB : LV_SYMBOL_WIFI, ROUND_FONT(40), COL_ACCENT);
        if (usb) {
            heading(198, localization_language() == LANG_RU ? "USB подключён" : "USB connected",
                    font_title, COL_TEXT);
            heading(228, T(WIFI_DISABLED), font_small, COL_MUTED);
        } else {
            heading(198, T(WIFI_DISABLED), font_title, COL_TEXT);
        }
        lv_obj_t *conn = pill(180, 316, 136, 40, COL_ACCENT, RETRY);
        caption(conn, 0, 0, localization_language() == LANG_RU ? "Включить" : "Turn on",
                font_title, COL_INK);
    } else if (kind == NETWORK) {
        panel_header("Wi-Fi");
        caption(pill(180, 148, 104, 104, COL_CARD_HI, -1), 0, 0, LV_SYMBOL_WIFI, ROUND_FONT(40),
                COL_ACCENT);
        snprintf(panel_ip, sizeof(panel_ip), "%s", current_ip);
        heading(240, *panel_ip ? panel_ip : T(WIFI_NOT_CONNECTED), font_title,
                *panel_ip ? COL_ACCENT : COL_TEXT);
        if (*panel_ip && link_settings_enabled(LINK_MDNS))
            heading(278, "fiio-host.local", ROUND_FONT(14), COL_MUTED);
        if (!*panel_ip)
            caption(pill(180, 294, 186, 44, COL_CARD_HI, RETRY), 0, 0,
                    T(ROUND_RETRY), font_title, COL_ACCENT);
    } else if (kind == ZOOM) {
        snprintf(zoom_url, sizeof(zoom_url), "%s", qr_http_url);
        const char *addr = lv_label_get_text(wifi_text);
        if (addr && *addr) {
            lv_obj_t *zh = heading(42, addr, ROUND_FONT(14), COL_ACCENT);
            lv_obj_set_width(zh, 190);
            lv_label_set_long_mode(zh, LV_LABEL_LONG_SCROLL_CIRCULAR);
            lv_obj_set_style_anim_speed(zh, 16, 0);
            lv_obj_set_style_text_align(zh, LV_TEXT_ALIGN_CENTER, 0);
        }
        lv_obj_t *image = lv_img_create(round_panel);
        lv_img_set_src(image, &qr_descriptor);
        lv_img_set_zoom(image, 374);
        lv_img_set_antialias(image, false);
        lv_obj_center(image);
        lv_obj_add_event_cb(round_panel, round_clicked, LV_EVENT_CLICKED, (void *)HOME);
        heading(322, LV_SYMBOL_CLOSE, ROUND_FONT(20), COL_ACCENT);
    } else if (kind == ADDR_ZOOM) {
        const char *addr = lv_label_get_text(wifi_text);
        lv_obj_t *lbl = heading(180, (addr && *addr) ? addr : "", ROUND_FONT(20), COL_ACCENT);
        lv_obj_set_width(lbl, 280);
        lv_label_set_long_mode(lbl, LV_LABEL_LONG_WRAP);
        lv_obj_set_style_text_align(lbl, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_add_event_cb(round_panel, round_clicked, LV_EVENT_CLICKED, (void *)HOME);
        heading(322, LV_SYMBOL_CLOSE, ROUND_FONT(20), COL_ACCENT);
    } else if (kind == CRED_ZOOM) {
        heading(150, "pin", ROUND_FONT(20), COL_MUTED);
        lv_obj_t *secret = heading(196, access_secret(), ROUND_FONT(24), COL_ACCENT);
        lv_obj_set_width(secret, 280);
        lv_obj_set_style_text_align(secret, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_add_event_cb(round_panel, round_clicked, LV_EVENT_CLICKED, (void *)HOME);
        heading(322, LV_SYMBOL_CLOSE, ROUND_FONT(20), COL_ACCENT);
    }
}

void ui_open_usb(void)
{
    round_open(USB_MODE);
}

void ui_key(int delta)
{
    power_manager_notify_input();
    if (!lv_obj_has_flag(exit_shade, LV_OBJ_FLAG_HIDDEN)) {
        hide_exit_dialog();
        return;
    }
    if (drawer_shown || on_updates_screen || on_podcasts_screen) {
        if (!delta)
            navigate_back(NULL);
        return;
    }
    if (round_is_wifi_suspended())
        return;
    if (!delta) {
        if (panel_kind == MENU)
            round_dispatch(selection);
        else if (panel_kind == MODES) {
            round_close();
            if ((int)servers_get_mode() != selection)
                servers_set_mode(selection);
            update_mode_pill();
            update_connection();
        } else if (round_panel)
            round_close();
        else {
            selection = 0;
            round_open(MENU);
        }
    } else if (panel_kind == MENU) {
        selection = (selection + delta + 6) % 6;
        round_open(MENU);
    } else if (panel_kind == CLIENTS) {
        if (client_page + delta >= 0)
            client_page += delta;
        round_open(CLIENTS);
    } else if (!round_panel || panel_kind == MODES) {
        if (!round_panel)
            selection = servers_get_mode();
        selection = (selection + delta + SERVER_MODE_COUNT) % SERVER_MODE_COUNT;
        round_open(MODES);
    }
}

#ifdef DISC_USB
static void round_show_wifi_suspended(bool idle)
{
    int kind = idle ? WIFI_IDLE : USB_MODE;
    if (panel_kind != kind)
        round_open(kind);
}

static void round_close_wifi_suspended(void)
{
    if (round_is_wifi_suspended())
        round_close();
}
#endif
static void round_sync(void)
{
    if (round_is_wifi_suspended()) {
        lv_obj_add_flag(shortcuts[3], LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(pin_chip, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(wifi_row, LV_OBJ_FLAG_HIDDEN);
#ifdef DISC_USB
        lv_obj_add_flag(wifi_resume_btn, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(usb_wifi_label, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(usb_icon, LV_OBJ_FLAG_HIDDEN);
#endif
        lv_obj_set_style_text_color(wifi_icon, lv_color_hex(COL_MUTED), 0);
    } else if (panel_kind == ZOOM) {
        if (lv_obj_has_flag(qr_image, LV_OBJ_FLAG_HIDDEN))
            round_close();
        else if (strcmp(zoom_url, qr_http_url))
            round_open(ZOOM);
    } else if (panel_kind == NETWORK && strcmp(panel_ip, current_ip)) {
        round_open(NETWORK);
    }
}

static void round_dispatch(int action)
{
    power_manager_notify_input();
    switch (action) {
    case HOME:
        round_close();
        break;
    case SETTINGS:
        round_close();
        drawer_set_view(DRAWER_VIEW_MAIN);
        drawer_animate(true, false);
        break;
    case PODCASTS:
        round_close();
        pod_open();
        break;
    case MASK_PIN:
        pin_hidden = !pin_hidden;
        update_cred_label();
        break;
    case PREVIOUS:
        ui_key(-1);
        break;
    case NEXT:
        ui_key(1);
        break;
    case CONFIRM:
        ui_key(0);
        break;
    case MODES:
        selection = servers_get_mode();
        round_open(MODES);
        break;
    case RESTART:
        if (servers_get_mode() == SERVER_MODE_HTTP && !link_settings_enabled(LINK_HTTP)) {
            drawer_set_view(DRAWER_VIEW_LINKS);
            drawer_animate(true, false);
        } else {
            servers_set_mode(servers_get_mode());
            update_connection();
        }
        break;
    case RETRY:
#ifdef DISC_USB
        if (wifi_suspended_by_usb || wifi_suspended_by_idle) {
            wifi_resume_clicked(NULL);
            round_close();
            break;
        }
#endif
        radio_ui_retry();
        round_close();
        break;
    case CLIENTS:
        client_page = 0;
        round_open(CLIENTS);
        break;
    default:
        round_open(action);
        break;
    }
}
#undef ROUND_FONT
