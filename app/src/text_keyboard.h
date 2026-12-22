#ifndef FIO_DISC_PODCASTS_TEXT_KEYBOARD_H
#define FIO_DISC_PODCASTS_TEXT_KEYBOARD_H

#include "lvgl.h"
#include "localization.h"

typedef struct {
    lv_obj_t *matrix;
    lv_obj_t *field;
    bool allow_layouts;
    bool uppercase;
    unsigned symbols;
    const char *map[48];
} text_keyboard;

void text_keyboard_settings_init(void);
bool text_keyboard_layout_selected(language_t layout);
bool text_keyboard_toggle_layout(language_t layout);
bool text_keyboard_set_language(language_t language);
int text_keyboard_selected_layout_count(void);
language_t text_keyboard_active_layout(void);
bool text_keyboard_cycle_layout(void);

void text_keyboard_create(text_keyboard *keyboard, lv_obj_t *parent,
                          lv_obj_t *field, const lv_font_t *font, bool allow_layouts);
void text_keyboard_reset(text_keyboard *keyboard);
void text_keyboard_refresh(text_keyboard *keyboard);

#endif
