#ifndef FIO_DISC_PODCASTS_TEXT_KEYBOARD_H
#define FIO_DISC_PODCASTS_TEXT_KEYBOARD_H

#include "lvgl.h"

typedef struct {
    lv_obj_t *matrix;
    lv_obj_t *field;
    bool russian;
    bool allow_russian;
    bool uppercase;
    unsigned symbols;
} text_keyboard;

void text_keyboard_create(text_keyboard *keyboard, lv_obj_t *parent,
                          lv_obj_t *field, const lv_font_t *font, bool allow_russian);
void text_keyboard_reset(text_keyboard *keyboard);

#endif
