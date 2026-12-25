#ifndef STATUS_BAR_H
#define STATUS_BAR_H

#include <stdbool.h>

void status_bar_create(void);
void status_bar_update(void);
void status_bar_force_update(void);
void status_bar_set_visible(bool visible);

#endif
