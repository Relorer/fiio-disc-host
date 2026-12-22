#include "text_keyboard.h"
#include "theme.h"

/* Equal row lengths keep the footer controls in the same position in every mode. */
#define FOOTER(lang, mode, shift) "\n", lang, mode, shift, "Space", "Del", ""

static const char *english[] = {
    "q","w","e","r","t","y","u","i","o","p","-", "\n",
    "a","s","d","f","g","h","j","k","l","@","_", "\n",
    "z","x","c","v","b","n","m",",",".",":","/",
    FOOTER("RU", "123", "Shift")
};
static const char *english_upper[] = {
    "Q","W","E","R","T","Y","U","I","O","P","-", "\n",
    "A","S","D","F","G","H","J","K","L","@","_", "\n",
    "Z","X","C","V","B","N","M",",",".",":","/",
    FOOTER("RU", "123", "Shift")
};
static const char *russian[] = {
    "й","ц","у","к","е","н","г","ш","щ","з","х", "\n",
    "ф","ы","в","а","п","р","о","л","д","ж","э", "\n",
    "я","ч","с","м","и","т","ь","б","ю","ъ","ё",
    FOOTER("EN", "123", "Shift")
};
static const char *russian_upper[] = {
    "Й","Ц","У","К","Е","Н","Г","Ш","Щ","З","Х", "\n",
    "Ф","Ы","В","А","П","Р","О","Л","Д","Ж","Э", "\n",
    "Я","Ч","С","М","И","Т","Ь","Б","Ю","Ъ","Ё",
    FOOTER("EN", "123", "Shift")
};
static const char *symbols[] = {
    "1","2","3","4","5","6","7","8","9","0","-", "\n",
    "!","@","#","$","%","^","&","*","(",")","_", "\n",
    "+","=","[","]","{","}","/",":",";",",",".",
    FOOTER("RU", "ABC", "More")
};
static const char *more_symbols[] = {
    "1","2","3","4","5","6","7","8","9","0","-", "\n",
    "<",">","?","\\","|","\x60","~","'","\"","!","_", "\n",
    "+","=","[","]","{","}","/",":",";",",",".",
    FOOTER("RU", "ABC", "123")
};

enum { LANGUAGE = 33, MODE, SHIFT, SPACE, ERASE };

static void update_map(text_keyboard *keyboard)
{
    const char **map;
    if (keyboard->symbols)
        map = keyboard->symbols == 1 ? symbols : more_symbols;
    else if (keyboard->russian)
        map = keyboard->uppercase ? russian_upper : russian;
    else
        map = keyboard->uppercase ? english_upper : english;

    lv_btnmatrix_set_map(keyboard->matrix, map);
    lv_btnmatrix_set_btn_ctrl_all(keyboard->matrix, LV_BTNMATRIX_CTRL_CLICK_TRIG | LV_BTNMATRIX_CTRL_NO_REPEAT);
    lv_btnmatrix_set_btn_width(keyboard->matrix, LANGUAGE, 2);
    lv_btnmatrix_set_btn_width(keyboard->matrix, MODE, 2);
    lv_btnmatrix_set_btn_width(keyboard->matrix, SHIFT, 3);
    lv_btnmatrix_set_btn_width(keyboard->matrix, SPACE, 5);
    lv_btnmatrix_set_btn_width(keyboard->matrix, ERASE, 2);
    lv_btnmatrix_clear_btn_ctrl(keyboard->matrix, SHIFT, LV_BTNMATRIX_CTRL_CHECKED);
    if (!keyboard->allow_russian)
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
        if (keyboard->allow_russian) {
            keyboard->russian = !keyboard->russian;
            keyboard->symbols = 0;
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
                          lv_obj_t *field, const lv_font_t *font, bool allow_russian)
{
    keyboard->field = field;
    keyboard->allow_russian = allow_russian;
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
