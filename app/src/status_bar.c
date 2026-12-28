#include "status_bar.h"
#include "theme.h"

#include <stdbool.h>
#include <stdio.h>

#include "lvgl/lvgl.h"

#define STATUS_BAR_INTERVAL_MS 3000
#define BATTERY_LOW_PERCENT 15
#define BATTERY_SYSFS "/sys/class/power_supply/cw221X-bat"

static lv_obj_t *battery_bolt;
static lv_obj_t *battery_label;
static lv_obj_t *bar_obj;
static uint32_t battery_updated_at;
static int displayed_percent;
static bool displayed_charging;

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

void status_bar_create(void)
{
    lv_obj_t *bar = lv_obj_create(lv_scr_act());
    bar_obj = bar;
    lv_obj_remove_style_all(bar);
    lv_obj_clear_flag(bar, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(bar, 58, 24);
    lv_obj_align(bar, LV_ALIGN_TOP_MID, 85, 43);
    lv_obj_set_flex_flow(bar, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(bar, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(bar, 3, 0);
    battery_bolt = lv_label_create(bar);
    lv_label_set_text(battery_bolt, LV_SYMBOL_CHARGE);
    lv_obj_set_style_text_font(battery_bolt, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(battery_bolt, lv_color_hex(COL_OK), 0);
    lv_obj_add_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);

    displayed_percent = -2;
    battery_label = lv_label_create(bar);
    lv_obj_set_style_text_font(battery_label, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(battery_label, lv_color_hex(COL_TEXT), 0);
    lv_label_set_text(battery_label, "--");
}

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
    if (percent == displayed_percent && charging == displayed_charging)
        return;
    displayed_percent = percent;
    displayed_charging = charging;
    if (percent < 0) {
        lv_obj_set_style_text_color(battery_label, lv_color_hex(COL_MUTED), 0);
        lv_label_set_text(battery_label, "--");
        lv_obj_add_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);
        return;
    }

    lv_obj_set_style_text_color(battery_label,
        lv_color_hex(charging ? COL_OK : percent <= BATTERY_LOW_PERCENT ? COL_ERR : COL_TEXT), 0);
    lv_label_set_text_fmt(battery_label, "%d%%", percent);
    if (charging)
        lv_obj_clear_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(battery_bolt, LV_OBJ_FLAG_HIDDEN);
}
