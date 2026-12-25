#include "status_bar.h"
#include "theme.h"

#include <stdbool.h>
#include <stdio.h>

#include "lvgl/lvgl.h"

#define STATUS_BAR_HEIGHT 22
#define STATUS_BAR_WIDTH 96
#define STATUS_BAR_TOP 7
#define STATUS_BAR_INTERVAL_MS 3000
#define BATTERY_LOW_PERCENT 15
#define BATTERY_SYSFS "/sys/class/power_supply/cw221X-bat"

static lv_obj_t *battery_icon;
static lv_obj_t *battery_bolt;
static lv_obj_t *battery_label;
static lv_obj_t *bar_obj;
static uint32_t battery_updated_at;

/* 电量计只有 capacity，没有 status 节点。原厂界面把 current_now 大于 0 当作正在充电。 */
static int read_battery_percent(bool *charging)
{
#ifdef _WIN32
    *charging = false;
    return 82;
#else
    int percent = -1;
    long current = 0;
    FILE *file = fopen(BATTERY_SYSFS "/capacity", "r");
    if (file) {
        if (fscanf(file, "%d", &percent) != 1)
            percent = -1;
        fclose(file);
    }
    file = fopen(BATTERY_SYSFS "/current_now", "r");
    if (file) {
        if (fscanf(file, "%ld", &current) != 1)
            current = 0;
        fclose(file);
    }
    *charging = current > 0;
    return percent;
#endif
}

static const char *battery_glyph(int percent)
{
    if (percent >= 95)
        return LV_SYMBOL_BATTERY_FULL;
    if (percent >= 70)
        return LV_SYMBOL_BATTERY_3;
    if (percent >= 45)
        return LV_SYMBOL_BATTERY_2;
    if (percent >= 20)
        return LV_SYMBOL_BATTERY_1;
    return LV_SYMBOL_BATTERY_EMPTY;
}

void status_bar_create(void)
{
    // 圆屏只有半径 180 的可见区域，状态条收成顶部居中的小胶囊，不贴两侧边角。
    lv_obj_t *bar = lv_obj_create(lv_layer_top());
    bar_obj = bar;
    lv_obj_clear_flag(bar, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(bar, STATUS_BAR_WIDTH, STATUS_BAR_HEIGHT);
    lv_obj_align(bar, LV_ALIGN_TOP_MID, 0, STATUS_BAR_TOP);
    lv_obj_set_flex_flow(bar, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(bar, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_hor(bar, 10, 0);
    lv_obj_set_style_pad_ver(bar, 2, 0);
    lv_obj_set_style_pad_column(bar, 3, 0);
    lv_obj_set_style_radius(bar, STATUS_BAR_HEIGHT / 2, 0);
    lv_obj_set_style_bg_color(bar, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_opa(bar, LV_OPA_70, 0);
    lv_obj_set_style_border_width(bar, 1, 0);
    lv_obj_set_style_border_color(bar, lv_color_hex(COL_ACCENT), 0);
    lv_obj_set_style_border_opa(bar, LV_OPA_30, 0);
    lv_obj_set_style_text_color(bar, lv_color_hex(COL_TEXT), 0);

    battery_bolt = lv_label_create(bar);
    lv_label_set_text(battery_bolt, LV_SYMBOL_CHARGE);
    lv_obj_set_style_text_font(battery_bolt, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(battery_bolt, lv_color_hex(COL_OK), 0);
    lv_obj_add_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);

    battery_icon = lv_label_create(bar);
    lv_obj_set_style_text_font(battery_icon, &lv_font_montserrat_14, 0);
    lv_label_set_text(battery_icon, LV_SYMBOL_BATTERY_EMPTY);

    battery_label = lv_label_create(bar);
    lv_obj_set_style_text_font(battery_label, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(battery_label, lv_color_hex(COL_TEXT), 0);
    lv_label_set_text(battery_label, "--");
}

/* Hides the battery pill while the settings drawer covers the top edge. */
void status_bar_set_visible(bool visible)
{
    if (!bar_obj)
        return;
    if (visible)
        lv_obj_clear_flag(bar_obj, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(bar_obj, LV_OBJ_FLAG_HIDDEN);
}

void status_bar_force_update(void)
{
    battery_updated_at = 0;
    status_bar_update();
}

void status_bar_update(void)
{
    if (battery_updated_at && lv_tick_elaps(battery_updated_at) < STATUS_BAR_INTERVAL_MS)
        return;
    battery_updated_at = lv_tick_get();

    bool charging = false;
    int percent = read_battery_percent(&charging);
    if (percent < 0) {
        lv_label_set_text(battery_icon, LV_SYMBOL_WARNING);
        lv_obj_set_style_text_color(battery_icon, lv_color_hex(COL_MUTED), 0);
        lv_label_set_text(battery_label, "--");
        lv_obj_add_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);
        return;
    }

    lv_label_set_text(battery_icon, battery_glyph(percent));
    lv_obj_set_style_text_color(battery_icon,
                                charging ? lv_color_hex(COL_OK)
                                         : percent <= BATTERY_LOW_PERCENT ? lv_color_hex(COL_ERR)
                                                                          : lv_color_hex(COL_TEXT), 0);
    lv_label_set_text_fmt(battery_label, "%d%%", percent);
    if (charging)
        lv_obj_clear_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);
}
