#include "radio_ui.h"
#include "localization.h"
#include "ui.h"
#include "theme.h"
#include "text_keyboard.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define RADIO_MAX_ROWS 32
#define RADIO_TIMEOUT_MS 65000
#define RADIO_STOP_MS 5000

typedef struct {
    char address[18];
    char ssid_hex[65];
    char name[192];
    const char *security;
    lv_obj_t *subtitle;
} radio_entry;

static lv_obj_t *radio_screen;
static lv_obj_t *parent_screen;
static lv_obj_t *title;
static lv_obj_t *toggle;
static lv_obj_t *refresh;
static lv_obj_t *list;
static lv_obj_t *spinner;
static lv_obj_t *status;
static lv_obj_t *password_screen;
static lv_obj_t *password_title;
static lv_obj_t *password_field;
static lv_obj_t *password_status;
static lv_obj_t *connect_button;
static text_keyboard password_keys;
static const lv_font_t *name_font;
static radio_entry entries[RADIO_MAX_ROWS];
static size_t entry_count;
static radio_entry *password_entry;
static char connected[18];
static bool busy;
static bool stopping;
static bool timed_out;
static bool reopen_pending;
static pid_t child_pid;
static int channel = -1;
static uint32_t operation_at;
static char line[768];
static size_t line_length;
static bool oversized_line;

static void scan(void);
static void enable_radio(void);

static uint32_t now_ms(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint32_t)((uint64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000);
}

static void set_busy(bool active)
{
    busy = active;
    operation_at = now_ms();
    if (active) {
        lv_obj_add_state(refresh, LV_STATE_DISABLED);
        lv_obj_clear_flag(spinner, LV_OBJ_FLAG_HIDDEN);
    } else {
        if (child_pid && !stopping)
            lv_obj_clear_state(refresh, LV_STATE_DISABLED);
        lv_obj_add_flag(spinner, LV_OBJ_FLAG_HIDDEN);
    }
}

static void clear_rows(void)
{
    lv_obj_clean(list);
    entry_count = 0;
}

static void stop_radio(const char *message)
{
    if (!child_pid || stopping)
        return;
    kill(child_pid, SIGTERM);
    stopping = true;
    set_busy(true);
    lv_obj_add_state(toggle, LV_STATE_DISABLED);
    lv_label_set_text(status, message);
}

static bool send_command(const char *command, const radio_entry *entry, const char *password)
{
    char request[180];
    int size = snprintf(request, sizeof(request), "%s\t%s\t%s\t%s\n", command,
                        entry ? entry->address : "", entry ? entry->ssid_hex : "",
                        password ? password : "");
    if (size < 0 || (size_t)size >= sizeof(request)) {
        explicit_bzero(request, sizeof(request));
        lv_label_set_text(status, T(WIRELESS_REQUEST_TOO_LONG));
        return false;
    }
    ssize_t sent = send(channel, request, (size_t)size, MSG_NOSIGNAL);
    explicit_bzero(request, sizeof(request));
    if (sent != size) {
        stop_radio("Wireless service unavailable");
        return false;
    }
    set_busy(true);
    return true;
}

static void scan(void)
{
    if (!send_command("scan", NULL, NULL))
        return;
    clear_rows();
    lv_label_set_text(status, T(SEARCHING));
}

static void show_entry_state(radio_entry *entry)
{
    if (strcmp(connected, entry->address) == 0)
        lv_label_set_text(entry->subtitle, T(CONNECTED));
    else
        lv_label_set_text(entry->subtitle, entry->security ? entry->security : entry->address);
}

static void password_event(lv_event_t *event)
{
    if (event && lv_event_get_code(event) == LV_EVENT_READY) {
        const char *password = lv_textarea_get_text(password_field);
        size_t length = strlen(password);
        size_t printable = 0;
        while (password[printable] >= ' ' && password[printable] <= '~')
            ++printable;
        if (length < 8 || length > 64 || printable != length ||
            (length == 64 && strspn(password, "0123456789abcdefABCDEF") != length)) {
            lv_label_set_text(password_status, T(PASSWORD_RULE));
            return;
        }
        if (child_pid && !busy && send_command("connect", password_entry, password))
            lv_label_set_text(status, T(CONNECTING));
    }
    lv_textarea_set_text(password_field, "");
    lv_scr_load(radio_screen);
}

static void password_connect(lv_event_t *event)
{
    (void)event;
    lv_event_send(password_field, LV_EVENT_READY, NULL);
}

static void password_changed(lv_event_t *event)
{
    (void)event;
    lv_label_set_text(password_status, "");
}

static void entry_clicked(lv_event_t *event)
{
    radio_entry *entry = lv_event_get_user_data(event);
    if (busy || !child_pid)
        return;
    if (strcmp(connected, entry->address) == 0) {
        if (send_command("disconnect", entry, NULL))
            lv_label_set_text(status, T(DISCONNECTING));
    } else if (strcmp(entry->security, "Open") == 0) {
        if (send_command("connect", entry, NULL))
            lv_label_set_text(status, T(CONNECTING));
    } else if (strcmp(entry->security, "WPA/WPA2 Personal") == 0) {
        password_entry = entry;
        lv_label_set_text(password_title, entry->name);
        lv_label_set_text(password_status, "");
        lv_textarea_set_text(password_field, "");
        text_keyboard_reset(&password_keys);
        lv_scr_load(password_screen);
    } else {
        lv_label_set_text(status, T(UNSUPPORTED_SECURITY_TYPE));
    }
}

static bool valid_address(const char *address)
{
    if (strlen(address) != 17)
        return false;
    for (size_t index = 0; index < 17; ++index) {
        if (index % 3 == 2 ? address[index] != ':' : !isxdigit((unsigned char)address[index]))
            return false;
    }
    return true;
}

static unsigned char decode_ssid_byte(const char **name)
{
    const char *cursor = *name;
    unsigned char value = *cursor++;
    if (value == '\\' && *cursor) {
        value = *cursor++;
        if (value == 'x' && isxdigit((unsigned char)cursor[0]) && isxdigit((unsigned char)cursor[1])) {
            char hex[] = {cursor[0], cursor[1], '\0'};
            value = (unsigned char)strtoul(hex, NULL, 16);
            cursor += 2;
        } else if (value == 'n') {
            value = '\n';
        } else if (value == 'r') {
            value = '\r';
        } else if (value == 't') {
            value = '\t';
        } else if (value == 'e') {
            value = 27;
        }
    }
    *name = cursor;
    return value;
}

static void add_row(char *record)
{
    char *flags = strchr(record, '\t');
    if (!flags || entry_count >= RADIO_MAX_ROWS)
        return;
    *flags++ = '\0';
    char *name = strchr(flags, '\t');
    if (!name || !valid_address(record) || !name[1])
        return;
    *name++ = '\0';
    for (size_t index = 0; index < entry_count; ++index) {
        if (strcmp(entries[index].address, record) == 0)
            return;
    }

    radio_entry *entry = &entries[entry_count++];
    strcpy(entry->address, record);
    entry->ssid_hex[0] = '\0';
    size_t length = 0;
    const char *encoded = name;
    while (*encoded && length < 32) {
        unsigned char value = decode_ssid_byte(&encoded);
        snprintf(entry->ssid_hex + length * 2, 3, "%02x", (unsigned int)value);
        entry->name[length++] = value < 32 || value == 127 ? '?' : (char)value;
    }
    entry->name[length] = '\0';
    if (strstr(flags, "PSK"))
        entry->security = "WPA/WPA2 Personal";
    else if (strstr(flags, "[ESS]") && !strstr(flags, "WPA") && !strstr(flags, "RSN") &&
             !strstr(flags, "WEP") && !strstr(flags, "OWE"))
        entry->security = "Open";
    else
        entry->security = "Unsupported security";

    lv_obj_t *row = lv_btn_create(list);
    // Focus animation on a partially visible row fights the finger drag.
    lv_obj_clear_flag(row, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
    lv_obj_set_size(row, lv_pct(100), 52);
    lv_obj_set_style_bg_color(row, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_shadow_width(row, 0, 0);
    lv_obj_set_style_pad_all(row, 0, 0);
    lv_obj_add_event_cb(row, entry_clicked, LV_EVENT_CLICKED, entry);
    lv_obj_t *icon = lv_label_create(row);
    lv_label_set_text(icon, LV_SYMBOL_WIFI);
    lv_obj_align(icon, LV_ALIGN_LEFT_MID, 12, 0);
    lv_obj_t *label = lv_label_create(row);
    lv_obj_set_width(label, 210);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    if (name_font)
        lv_obj_set_style_text_font(label, name_font, 0);
    lv_label_set_text(label, entry->name);
    lv_obj_set_pos(label, 39, 4);
    entry->subtitle = lv_label_create(row);
    lv_obj_set_style_text_color(entry->subtitle, lv_color_hex(COL_MUTED), 0);
    lv_obj_set_pos(entry->subtitle, 39, 29);
    show_entry_state(entry);
}

static void handle_line(void)
{
    char *payload = strchr(line, '\t');
    if (!payload || stopping)
        return;
    *payload++ = '\0';
    if (strcmp(line, "READY") == 0) {
        if (lv_scr_act() == radio_screen)
            scan();
        else
            set_busy(false);
    } else if (strcmp(line, "ROW") == 0) {
        add_row(payload);
    } else if (strcmp(line, "LINK") == 0) {
        snprintf(connected, sizeof(connected), "%s", payload);
        for (size_t index = 0; index < entry_count; ++index)
            show_entry_state(&entries[index]);
    } else if (strcmp(line, "STATUS") == 0) {
        if (entry_count == 0 && strcmp(payload, "Select a network") == 0)
            payload = "No Wi-Fi networks found";
        lv_label_set_text(status, payload);
    } else if (strcmp(line, "DONE") == 0) {
        set_busy(false);
    }
}

static void read_channel(void)
{
    char buffer[1024];
    ssize_t length;
    while ((length = recv(channel, buffer, sizeof(buffer), 0)) > 0) {
        for (ssize_t index = 0; index < length; ++index) {
            if (buffer[index] == '\n') {
                line[line_length] = '\0';
                if (!oversized_line)
                    handle_line();
                line_length = 0;
                oversized_line = false;
            } else if (line_length < sizeof(line) - 1) {
                line[line_length++] = buffer[index];
            } else {
                oversized_line = true;
            }
        }
    }
}

void radio_ui_poll(void)
{
    if (!child_pid)
        return;
    read_channel();
    uint32_t elapsed = now_ms() - operation_at;
    if (stopping && elapsed >= RADIO_STOP_MS) {
        kill(-child_pid, SIGKILL);
    } else if (!stopping && busy && elapsed >= RADIO_TIMEOUT_MS) {
        timed_out = true;
        stop_radio("Wireless operation timed out");
    }

    pid_t finished = waitpid(child_pid, NULL, WNOHANG);
    if (!finished || (finished < 0 && errno == EINTR))
        return;
    read_channel();
    close(channel);
    channel = -1;
    child_pid = 0;
    connected[0] = '\0';
    clear_rows();
    set_busy(false);
    lv_obj_clear_state(toggle, LV_STATE_CHECKED | LV_STATE_DISABLED);
    lv_obj_add_state(refresh, LV_STATE_DISABLED);
    if (stopping && !timed_out)
        lv_label_set_text(status, T(OFF));
    else if (!stopping && strcmp(lv_label_get_text(status), T(STARTING)) == 0)
        lv_label_set_text(status, T(WIRELESS_START_FAILED));
    if (reopen_pending) {
        reopen_pending = false;
        enable_radio();
    }
}

static bool launch_radio(void)
{
    char script[PATH_MAX];
    const char filename[] = "disc-demo.sh";
    ssize_t length = readlink("/proc/self/exe", script, sizeof(script) - 1);
    if (length < 0 || (size_t)length == sizeof(script) - 1)
        return false;
    script[length] = '\0';
    char *basename = strrchr(script, '/');
    if (!basename || (size_t)(basename + 1 - script) + sizeof(filename) > sizeof(script))
        return false;
    memcpy(basename + 1, filename, sizeof(filename));
    if (access(script, R_OK) < 0)
        return false;

    int sockets[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets) < 0)
        return false;
    if (fcntl(sockets[0], F_SETFL, O_NONBLOCK) < 0) {
        close(sockets[0]);
        close(sockets[1]);
        return false;
    }
    pid_t pid = fork();
    if (pid == 0) {
        if (setpgid(0, 0) < 0 || dup2(sockets[1], STDIN_FILENO) < 0 ||
            dup2(sockets[1], STDOUT_FILENO) < 0)
            _exit(127);
        execl("/bin/sh", "sh", script, "wifi", (char *)NULL);
        _exit(127);
    }
    close(sockets[1]);
    if (pid < 0) {
        close(sockets[0]);
        return false;
    }
    setpgid(pid, pid);
    child_pid = pid;
    channel = sockets[0];
    stopping = false;
    timed_out = false;
    line_length = 0;
    oversized_line = false;
    return true;
}

static void enable_radio(void)
{
    if (launch_radio()) {
        lv_obj_add_state(toggle, LV_STATE_CHECKED);
        lv_label_set_text(status, T(STARTING));
        set_busy(true);
    } else {
        lv_obj_clear_state(toggle, LV_STATE_CHECKED);
        lv_label_set_text(status, T(CANNOT_START_WIRELESS_HELPER));
    }
}

static void toggle_clicked(lv_event_t *event)
{
    (void)event;
    if (lv_obj_has_state(toggle, LV_STATE_CHECKED)) {
        if (!child_pid)
            enable_radio();
    } else {
        stop_radio("Turning off...");
    }
}

static void refresh_clicked(lv_event_t *event)
{
    (void)event;
    if (child_pid && !busy)
        scan();
}

bool radio_ui_back(void)
{
    if (password_screen && lv_scr_act() == password_screen) {
        password_event(NULL);
        return true;
    }
    if (!radio_screen || lv_scr_act() != radio_screen)
        return false;
    reopen_pending = false;
    /* The Wi-Fi helper must keep running after leaving the page, otherwise
     * the file servers would lose the network. It is only stopped by the
     * toggle on the page or by radio_ui_close() at app exit. */
    lv_scr_load(parent_screen);
    return true;
}

static lv_obj_t *button(lv_obj_t *parent, const char *text, lv_coord_t x, lv_coord_t y,
                        lv_event_cb_t callback, lv_event_code_t code)
{
    lv_obj_t *object = lv_btn_create(parent);
    lv_obj_set_size(object, 40, 38);
    lv_obj_set_pos(object, x, y);
    lv_obj_set_style_radius(object, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(object, lv_color_hex(COL_CARD_HI), 0);
    lv_obj_set_style_shadow_width(object, 0, 0);
    lv_obj_t *label = lv_label_create(object);
    lv_label_set_text(label, text);
    lv_obj_center(label);
    lv_obj_add_event_cb(object, callback, code, NULL);
    return object;
}

static lv_obj_t *screen(void)
{
    lv_obj_t *object = lv_obj_create(NULL);
    lv_obj_clear_flag(object, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_style_bg_color(object, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_text_color(object, lv_color_white(), 0);
    return object;
}

static void make_screens(void)
{
    radio_screen = screen();
    title = lv_label_create(radio_screen);
    lv_obj_set_style_text_font(title, name_font, 0);
    lv_obj_align(title, LV_ALIGN_TOP_MID, 0, 38);

    toggle = lv_switch_create(radio_screen);
    lv_obj_set_size(toggle, 56, 32);
    lv_obj_set_pos(toggle, 251, 76);
    lv_obj_set_style_bg_color(toggle, lv_color_hex(COL_ACCENT), LV_PART_INDICATOR | LV_STATE_CHECKED);
    lv_obj_add_event_cb(toggle, toggle_clicked, LV_EVENT_VALUE_CHANGED, NULL);
    refresh = button(radio_screen, LV_SYMBOL_REFRESH, 215, 75, refresh_clicked, LV_EVENT_CLICKED);
    lv_obj_add_state(refresh, LV_STATE_DISABLED);
    status = lv_label_create(radio_screen);
    lv_obj_set_width(status, 158);
    lv_label_set_long_mode(status, LV_LABEL_LONG_WRAP);
    lv_obj_set_pos(status, 49, 80);
    lv_obj_set_style_text_font(status, name_font, 0);
    spinner = lv_spinner_create(radio_screen, 900, 80);
    lv_obj_set_size(spinner, 24, 24);
    lv_obj_set_pos(spinner, 220, 82);
    lv_obj_set_style_arc_width(spinner, 3, LV_PART_MAIN);
    lv_obj_set_style_arc_width(spinner, 3, LV_PART_INDICATOR);
    lv_obj_add_flag(spinner, LV_OBJ_FLAG_HIDDEN);

    list = lv_obj_create(radio_screen);
    lv_obj_remove_style_all(list);
    lv_obj_set_size(list, 280, 226);
    lv_obj_set_style_pad_bottom(list, 75, 0);
    lv_obj_set_pos(list, 40, 134);
    lv_obj_set_flex_flow(list, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_row(list, 4, 0);
    lv_obj_set_scroll_dir(list, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(list, LV_SCROLLBAR_MODE_AUTO);

    password_screen = screen();
    password_title = lv_label_create(password_screen);
    lv_obj_set_width(password_title, 132);
    lv_label_set_long_mode(password_title, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(password_title, LV_TEXT_ALIGN_CENTER, 0);
    if (name_font)
        lv_obj_set_style_text_font(password_title, name_font, 0);
    lv_obj_align(password_title, LV_ALIGN_TOP_MID, 3, 33);
    password_field = lv_textarea_create(password_screen);
    lv_obj_set_size(password_field, 236, 41);
    lv_obj_align(password_field, LV_ALIGN_TOP_MID, 0, 64);
    lv_textarea_set_one_line(password_field, true);
    lv_textarea_set_password_mode(password_field, false);
    lv_textarea_set_max_length(password_field, 64);
    lv_textarea_set_placeholder_text(password_field, T(WIFI_PASSWORD));
    password_status = lv_label_create(password_screen);
    lv_label_set_text(password_status, "");
    lv_obj_set_width(password_status, 280);
    lv_obj_set_style_text_align(password_status, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(password_status, name_font, 0);
    lv_obj_set_style_text_color(password_status, lv_color_hex(COL_ACCENT_HI), 0);
    lv_obj_align(password_status, LV_ALIGN_TOP_MID, 0, 108);

    text_keyboard_create(&password_keys, password_screen, password_field, name_font, true);
    lv_obj_set_height(password_keys.matrix, 146);
    lv_obj_align(password_keys.matrix, LV_ALIGN_TOP_MID, 0, 132);
    lv_obj_set_style_text_font(password_field, name_font, LV_PART_MAIN);

    lv_obj_t *connect = button(password_screen, T(CONNECT), 0, 0, password_connect, LV_EVENT_CLICKED);
    connect_button = connect;
    lv_obj_set_size(connect, 154, 42);
    lv_obj_align(connect, LV_ALIGN_TOP_MID, 0, 289);
    lv_obj_set_style_bg_color(connect, lv_color_hex(COL_ACCENT), 0);
    lv_obj_set_style_bg_color(connect, lv_color_hex(COL_ACCENT_HI), LV_STATE_PRESSED);
    lv_obj_t *connect_label = lv_obj_get_child(connect, 0);
    lv_obj_set_style_text_color(connect_label, lv_color_hex(COL_INK), 0);
    lv_obj_set_style_text_font(connect_label, name_font, 0);
    lv_obj_add_event_cb(password_field, password_event, LV_EVENT_READY, NULL);
    ui_add_back_arrow(radio_screen);
    ui_add_back_arrow(password_screen);
    lv_obj_add_event_cb(password_field, password_changed, LV_EVENT_VALUE_CHANGED, NULL);
}

void radio_ui_open(lv_obj_t *parent, const lv_font_t *font)
{
    if (!radio_screen) {
        name_font = font;
        make_screens();
    }
    parent_screen = parent;
    lv_label_set_text(title, T(WIFI));
    lv_scr_load(radio_screen);
    if (!child_pid) {
        clear_rows();
        enable_radio();
    } else if (stopping) {
        reopen_pending = true;
    } else if (!busy && entry_count == 0) {
        scan();
    }
    // While the helper runs, the list, toggle and status stay as they are;
    // refreshing is up to the button at the top.
}

/* Repaints the Wi-Fi page labels and password keyboard after a language or
 * keyboard-layout change (same role as in the podcasts app). */
void radio_ui_refresh_language(void)
{
    if (!radio_screen)
        return;
    lv_label_set_text(title, T(WIFI));
    if (password_field)
        lv_textarea_set_placeholder_text(password_field, T(WIFI_PASSWORD));
    if (connect_button)
        lv_label_set_text(lv_obj_get_child(connect_button, 0), T(CONNECT));
    text_keyboard_refresh(&password_keys);
}

void radio_ui_restore_wifi(lv_obj_t *parent, const lv_font_t *font)
{
    if (child_pid || access("/usr/data/wpa_supplicant.conf", R_OK) != 0)
        return;
    if (!radio_screen) {
        name_font = font;
        make_screens();
    }
    parent_screen = parent;
    enable_radio();
}

bool radio_ui_connecting(void)
{
    return child_pid && !stopping && busy && !connected[0];
}

/* 0 = helper not running, 1 = Wi-Fi helper alive */
int radio_ui_mode(void)
{
    if (!child_pid || stopping)
        return 0;
    return 1;
}

bool radio_ui_linked(void)
{
    return child_pid != 0 && !stopping && connected[0] != '\0';
}

void radio_ui_close(void)
{
    reopen_pending = false;
    stop_radio("Turning off...");
    while (child_pid) {
        radio_ui_poll();
        usleep(10000);
    }
}