#ifndef SCREEN_CONTROL_H
#define SCREEN_CONTROL_H

#include <stdbool.h>

#define SCREEN_BRIGHTNESS_MIN 1u
#define SCREEN_BRIGHTNESS_MAX 100u

void screen_control_init(void);
bool screen_control_is_off(void);
void screen_control_toggle(void);
void screen_control_wake(void);
bool screen_control_get_brightness(unsigned int *percent);
int screen_control_set_brightness(unsigned int percent);

#endif
