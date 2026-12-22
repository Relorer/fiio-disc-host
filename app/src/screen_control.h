#ifndef SCREEN_CONTROL_H
#define SCREEN_CONTROL_H

#include <stdbool.h>

void screen_control_init(void);
bool screen_control_is_off(void);
void screen_control_toggle(void);
void screen_control_wake(void);

#endif
