#include "text_keyboard.h"
#include "localization.h"
#include "theme.h"
#include "app.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef _WIN32
#include <sys/stat.h>
#include <unistd.h>
#endif

#define LAYOUT_SETTING_FILE APP_DATA_ROOT "/keyboard_layouts"

enum { LAYOUT_KEYS = 33 };
enum { LANGUAGE = 33, MODE, SHIFT, SPACE, ERASE };

typedef struct {
    const char *lower[LAYOUT_KEYS];
    const char *upper[LAYOUT_KEYS];
} keyboard_layout;

#define ROW11(a,b,c,d,e,f,g,h,i,j,k) a,b,c,d,e,f,g,h,i,j,k
#define LOWER_ROWS(r1, r2, r3) { ROW11 r1, ROW11 r2, ROW11 r3 }
#define ROWS(r1, r2, r3) { LOWER_ROWS r1, LOWER_ROWS r2, LOWER_ROWS r3 }

static const keyboard_layout layouts[LANG_COUNT] = {
    [LANG_ZH_CN] = { .lower = { ROW11("的","一","是","不","了","在","人","有","我","他","这"),
                                  ROW11("个","中","大","来","上","国","到","说","们","为","子"),
                                  ROW11("和","你","地","出","道","也","时","年","得","就","那") },
                     .upper = { ROW11("要","下","以","生","会","自","着","去","之","过","家"),
                                  ROW11("学","对","可","她","里","后","小","么","心","多","天"),
                                  ROW11("而","能","好","都","然","没","日","于","起","还","发") } },
    [LANG_ZH_TW] = { .lower = { ROW11("的","一","是","不","了","在","人","有","我","他","這"),
                                  ROW11("個","中","大","來","上","國","到","說","們","為","子"),
                                  ROW11("和","你","地","出","道","也","時","年","得","就","那") },
                     .upper = { ROW11("要","下","以","生","會","自","著","去","之","過","家"),
                                  ROW11("學","對","可","她","裡","後","小","麼","心","多","天"),
                                  ROW11("而","能","好","都","然","沒","日","於","起","還","發") } },
    [LANG_EN] = { .lower = { ROW11("q","w","e","r","t","y","u","i","o","p","-"),
                              ROW11("a","s","d","f","g","h","j","k","l","@","_"),
                              ROW11("z","x","c","v","b","n","m",",",".",":","/") },
                  .upper = { ROW11("Q","W","E","R","T","Y","U","I","O","P","-"),
                              ROW11("A","S","D","F","G","H","J","K","L","@","_"),
                              ROW11("Z","X","C","V","B","N","M",",",".",":","/") } },
    [LANG_JA] = { .lower = { ROW11("あ","い","う","え","お","か","き","く","け","こ","さ"),
                              ROW11("し","す","せ","そ","た","ち","つ","て","と","な","に"),
                              ROW11("ぬ","ね","の","は","ひ","ふ","へ","ほ","ま","み","む") },
                  .upper = { ROW11("め","も","や","ゆ","よ","ら","り","る","れ","ろ","わ"),
                              ROW11("を","ん","が","ぎ","ぐ","げ","ご","ざ","じ","ず","ぜ"),
                              ROW11("ぞ","だ","ぢ","づ","で","ど","ば","び","ぶ","べ","ぼ") } },
    [LANG_KO] = { .lower = { ROW11("ㅂ","ㅈ","ㄷ","ㄱ","ㅅ","ㅛ","ㅕ","ㅑ","ㅐ","ㅔ","-"),
                              ROW11("ㅁ","ㄴ","ㅇ","ㄹ","ㅎ","ㅗ","ㅓ","ㅏ","ㅣ","ㅋ","@"),
                              ROW11("ㅌ","ㅊ","ㅍ","ㅠ","ㅜ","ㅡ","ㅃ","ㅉ","ㄸ","ㄲ","ㅆ") },
                  .upper = { ROW11("ㅂ","ㅈ","ㄷ","ㄱ","ㅅ","ㅛ","ㅕ","ㅑ","ㅐ","ㅔ","-"),
                              ROW11("ㅁ","ㄴ","ㅇ","ㄹ","ㅎ","ㅗ","ㅓ","ㅏ","ㅣ","ㅋ","@"),
                              ROW11("ㅌ","ㅊ","ㅍ","ㅠ","ㅜ","ㅡ","ㅃ","ㅉ","ㄸ","ㄲ","ㅆ") } },
    [LANG_ES] = { .lower = { ROW11("q","w","e","r","t","y","u","i","o","p","-"),
                              ROW11("a","s","d","f","g","h","j","k","l","ñ","ú"),
                              ROW11("z","x","c","v","b","n","m","á","é","í","ó") },
                  .upper = { ROW11("Q","W","E","R","T","Y","U","I","O","P","-"),
                              ROW11("A","S","D","F","G","H","J","K","L","Ñ","Ú"),
                              ROW11("Z","X","C","V","B","N","M","Á","É","Í","Ó") } },
    [LANG_IT] = { .lower = { ROW11("q","w","e","r","t","y","u","i","o","p","-"),
                              ROW11("a","s","d","f","g","h","j","k","l","à","ò"),
                              ROW11("z","x","c","v","b","n","m","ì","ù","é","è") },
                  .upper = { ROW11("Q","W","E","R","T","Y","U","I","O","P","-"),
                              ROW11("A","S","D","F","G","H","J","K","L","À","Ò"),
                              ROW11("Z","X","C","V","B","N","M","Ì","Ù","É","È") } },
    [LANG_DE] = { .lower = { ROW11("q","w","e","r","t","z","u","i","o","p","ü"),
                              ROW11("a","s","d","f","g","h","j","k","l","ö","ä"),
                              ROW11("y","x","c","v","b","n","m","ß",",",".","-") },
                  .upper = { ROW11("Q","W","E","R","T","Z","U","I","O","P","Ü"),
                              ROW11("A","S","D","F","G","H","J","K","L","Ö","Ä"),
                              ROW11("Y","X","C","V","B","N","M","SS",",",".","-") } },
    [LANG_FR] = { .lower = { ROW11("a","z","e","r","t","y","u","i","o","p","-"),
                              ROW11("q","s","d","f","g","h","j","k","l","m","é"),
                              ROW11("w","x","c","v","b","n","ç","à","è","ù","'") },
                  .upper = { ROW11("A","Z","E","R","T","Y","U","I","O","P","-"),
                              ROW11("Q","S","D","F","G","H","J","K","L","M","É"),
                              ROW11("W","X","C","V","B","N","Ç","À","È","Ù","'") } },
    [LANG_RU] = { .lower = { ROW11("й","ц","у","к","е","н","г","ш","щ","з","х"),
                              ROW11("ф","ы","в","а","п","р","о","л","д","ж","э"),
                              ROW11("я","ч","с","м","и","т","ь","б","ю","ъ","ё") },
                  .upper = { ROW11("Й","Ц","У","К","Е","Н","Г","Ш","Щ","З","Х"),
                              ROW11("Ф","Ы","В","А","П","Р","О","Л","Д","Ж","Э"),
                              ROW11("Я","Ч","С","М","И","Т","Ь","Б","Ю","Ъ","Ё") } },
};

static const char *const symbols[LAYOUT_KEYS] = {
    ROW11("1","2","3","4","5","6","7","8","9","0","-"),
    ROW11("!","@","#","$","%","^","&","*","(",")","_"),
    ROW11("+","=","[","]","{","}","/",":",";",",",".")
};
static const char *const more_symbols[LAYOUT_KEYS] = {
    ROW11("1","2","3","4","5","6","7","8","9","0","-"),
    ROW11("<",">","?","\\","|","\x60","~","'","\"","!","_"),
    ROW11("+","=","[","]","{","}","/",":",";",",",".")
};

static const char *const layout_short_names[LANG_COUNT] = {
    "简", "繁", "EN", "あ", "한", "ES", "IT", "DE", "FR", "RU"
};

static unsigned selected_layouts = 1u << LANG_EN;
static language_t active_layout = LANG_EN;
static bool layout_settings_ready;

static bool load_layout_settings(void)
{
#ifdef _WIN32
    return false;
#else
    FILE *file = fopen(LAYOUT_SETTING_FILE, "r");
    if (!file)
        return false;
    char line[96];
    unsigned mask = 0;
    language_t saved_active = LANG_EN;
    bool has_active = false;
    while (fgets(line, sizeof(line), file)) {
        char *cursor = line;
        while (*cursor && isspace((unsigned char)*cursor))
            ++cursor;
        bool active = false;
        if (*cursor == '*') {
            active = true;
            ++cursor;
            while (*cursor && isspace((unsigned char)*cursor))
                ++cursor;
        }
        language_t layout;
        if (!localization_parse_language(cursor, &layout))
            continue;
        mask |= 1u << layout;
        if (active) {
            saved_active = layout;
            has_active = true;
        }
    }
    fclose(file);
    if (!mask)
        return false;
    selected_layouts = mask;
    if (has_active && (mask & (1u << saved_active)))
        active_layout = saved_active;
    else if (mask & (1u << LANG_EN))
        active_layout = LANG_EN;
    else {
        for (int i = 0; i < LANG_COUNT; ++i) {
            if (mask & (1u << i)) {
                active_layout = (language_t)i;
                break;
            }
        }
    }
    return true;
#endif
}

static bool save_layout_settings(void)
{
#ifdef _WIN32
    return true;
#else
    mkdir(APP_DATA_ROOT, 0755);
    char temporary[sizeof(LAYOUT_SETTING_FILE) + 8];
    snprintf(temporary, sizeof(temporary), "%s.tmp", LAYOUT_SETTING_FILE);
    FILE *file = fopen(temporary, "w");
    if (!file)
        return false;
    bool ok = true;
    for (int i = 0; i < LANG_COUNT; ++i) {
        if (!(selected_layouts & (1u << i)))
            continue;
        if (fprintf(file, "%s%s\n", i == (int)active_layout ? "*" : "",
                    localization_locale_code((language_t)i)) < 0)
            ok = false;
    }
    if (fclose(file) != 0)
        ok = false;
    if (ok)
        ok = rename(temporary, LAYOUT_SETTING_FILE) == 0;
    if (!ok)
        remove(temporary);
    return ok;
#endif
}

void text_keyboard_settings_init(void)
{
    if (layout_settings_ready)
        return;
    layout_settings_ready = true;
    localization_init();
    if (load_layout_settings())
        return;
    language_t current = localization_language();
    selected_layouts = 1u << current;
    if (current != LANG_EN)
        selected_layouts |= 1u << LANG_EN;
    active_layout = current;
}

bool text_keyboard_set_language(language_t language)
{
    text_keyboard_settings_init();
    if (language < 0 || language >= LANG_COUNT)
        return false;
    selected_layouts |= 1u << language;
    active_layout = language;
    return save_layout_settings();
}

bool text_keyboard_layout_selected(language_t layout)
{
    text_keyboard_settings_init();
    if (layout < 0 || layout >= LANG_COUNT)
        return false;
    return (selected_layouts & (1u << layout)) != 0;
}

int text_keyboard_selected_layout_count(void)
{
    text_keyboard_settings_init();
    int count = 0;
    for (int i = 0; i < LANG_COUNT; ++i)
        if (selected_layouts & (1u << i))
            ++count;
    return count;
}

bool text_keyboard_toggle_layout(language_t layout)
{
    text_keyboard_settings_init();
    if (layout < 0 || layout >= LANG_COUNT)
        return false;
    unsigned bit = 1u << layout;
    if (selected_layouts & bit) {
        if (text_keyboard_selected_layout_count() <= 1)
            return false;
        selected_layouts &= ~bit;
    } else {
        selected_layouts |= bit;
    }
    if (!(selected_layouts & (1u << active_layout))) {
        if (selected_layouts & (1u << LANG_EN))
            active_layout = LANG_EN;
        else {
            for (int i = 0; i < LANG_COUNT; ++i) {
                if (selected_layouts & (1u << i)) {
                    active_layout = (language_t)i;
                    break;
                }
            }
        }
    }
    save_layout_settings();
    return true;
}

language_t text_keyboard_active_layout(void)
{
    text_keyboard_settings_init();
    return active_layout;
}

bool text_keyboard_cycle_layout(void)
{
    text_keyboard_settings_init();
    if (text_keyboard_selected_layout_count() <= 1)
        return false;
    int current = (int)active_layout;
    for (int step = 1; step <= LANG_COUNT; ++step) {
        int next = (current + step) % LANG_COUNT;
        if (selected_layouts & (1u << next)) {
            active_layout = (language_t)next;
            save_layout_settings();
            return true;
        }
    }
    return false;
}

static void append_keys(text_keyboard *keyboard, const char *const *chars, int *count)
{
    for (int row = 0; row < 3; ++row) {
        for (int column = 0; column < 11; ++column)
            keyboard->map[(*count)++] = chars[row * 11 + column];
        keyboard->map[(*count)++] = "\n";
    }
}

static void update_map(text_keyboard *keyboard)
{
    text_keyboard_settings_init();
    language_t layout = keyboard->allow_layouts ? active_layout : LANG_EN;
    int count = 0;
    if (keyboard->symbols == 1)
        append_keys(keyboard, symbols, &count);
    else if (keyboard->symbols)
        append_keys(keyboard, more_symbols, &count);
    else
        append_keys(keyboard, keyboard->uppercase ? layouts[layout].upper : layouts[layout].lower,
                    &count);

    const char *language_label = layout_short_names[layout];
    const char *mode_label = keyboard->symbols ? "ABC" : "123";
    const char *shift_label = keyboard->symbols == 1 ? T(KEY_MORE) :
                              keyboard->symbols == 2 ? "123" : "Shift";
    keyboard->map[count++] = keyboard->allow_layouts ? language_label : "";
    keyboard->map[count++] = mode_label;
    keyboard->map[count++] = shift_label;
    keyboard->map[count++] = "Space";
    keyboard->map[count++] = "Del";
    keyboard->map[count++] = "";
    lv_btnmatrix_set_map(keyboard->matrix, keyboard->map);
    lv_btnmatrix_set_btn_ctrl_all(keyboard->matrix, LV_BTNMATRIX_CTRL_CLICK_TRIG | LV_BTNMATRIX_CTRL_NO_REPEAT);
    lv_btnmatrix_set_btn_width(keyboard->matrix, LANGUAGE, 2);
    lv_btnmatrix_set_btn_width(keyboard->matrix, MODE, 2);
    lv_btnmatrix_set_btn_width(keyboard->matrix, SHIFT, 3);
    lv_btnmatrix_set_btn_width(keyboard->matrix, SPACE, 5);
    lv_btnmatrix_set_btn_width(keyboard->matrix, ERASE, 2);
    lv_btnmatrix_clear_btn_ctrl(keyboard->matrix, SHIFT, LV_BTNMATRIX_CTRL_CHECKED);
    if (!keyboard->allow_layouts)
        lv_btnmatrix_set_btn_ctrl(keyboard->matrix, LANGUAGE, LV_BTNMATRIX_CTRL_HIDDEN);
    if (keyboard->uppercase && !keyboard->symbols)
        lv_btnmatrix_set_btn_ctrl(keyboard->matrix, SHIFT, LV_BTNMATRIX_CTRL_CHECKED);
}

static void key_pressed(lv_event_t *event)
{
    text_keyboard *keyboard = lv_event_get_user_data(event);
    uint16_t key = lv_btnmatrix_get_selected_btn(keyboard->matrix);
    switch (key) {
    case LANGUAGE:
        if (keyboard->allow_layouts) {
            if (text_keyboard_cycle_layout()) {
                keyboard->symbols = 0;
                keyboard->uppercase = false;
            }
            update_map(keyboard);
        }
        break;
    case MODE:
        keyboard->symbols = keyboard->symbols ? 0 : 1;
        update_map(keyboard);
        break;
    case SHIFT:
        if (keyboard->symbols)
            keyboard->symbols = keyboard->symbols == 1 ? 2 : 1;
        else
            keyboard->uppercase = !keyboard->uppercase;
        update_map(keyboard);
        break;
    case SPACE:
        lv_textarea_add_char(keyboard->field, ' ');
        break;
    case ERASE:
        lv_textarea_del_char(keyboard->field);
        break;
    default: {
        const char *text = lv_btnmatrix_get_btn_text(keyboard->matrix, key);
        if (text)
            lv_textarea_add_text(keyboard->field, text);
        break;
    }
    }
}

void text_keyboard_create(text_keyboard *keyboard, lv_obj_t *parent,
                          lv_obj_t *field, const lv_font_t *font, bool allow_layouts)
{
    text_keyboard_settings_init();
    keyboard->field = field;
    keyboard->allow_layouts = allow_layouts;
    keyboard->matrix = lv_btnmatrix_create(parent);
    lv_obj_t *matrix = keyboard->matrix;
    lv_obj_remove_style_all(matrix);
    lv_obj_set_size(matrix, 310, 161);
    lv_obj_align(matrix, LV_ALIGN_TOP_MID, 0, 117);
    lv_obj_set_style_pad_column(matrix, 3, LV_PART_MAIN);
    lv_obj_set_style_pad_row(matrix, 4, LV_PART_MAIN);
    lv_obj_set_style_pad_bottom(matrix, 7, LV_PART_MAIN);
    lv_obj_set_style_text_font(matrix, font, LV_PART_ITEMS);
    lv_obj_set_style_text_color(matrix, lv_color_hex(COL_TEXT), LV_PART_ITEMS);
    lv_obj_set_style_radius(matrix, 7, LV_PART_ITEMS);
    lv_obj_set_style_bg_opa(matrix, LV_OPA_COVER, LV_PART_ITEMS);
    lv_obj_set_style_bg_color(matrix, lv_color_hex(COL_CARD_HI), LV_PART_ITEMS);
    lv_obj_set_style_bg_color(matrix, lv_color_hex(COL_STROKE), LV_PART_ITEMS | LV_STATE_PRESSED);
    lv_obj_set_style_bg_color(matrix, lv_color_hex(COL_STROKE), LV_PART_ITEMS | LV_STATE_CHECKED);
    lv_obj_add_event_cb(matrix, key_pressed, LV_EVENT_VALUE_CHANGED, keyboard);
    text_keyboard_reset(keyboard);
}

void text_keyboard_reset(text_keyboard *keyboard)
{
    keyboard->symbols = 0;
    keyboard->uppercase = false;
    update_map(keyboard);
}

void text_keyboard_refresh(text_keyboard *keyboard)
{
    if (keyboard && keyboard->matrix)
        update_map(keyboard);
}
