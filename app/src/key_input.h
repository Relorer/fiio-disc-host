#ifndef FIO_DISC_PODCASTS_KEY_INPUT_H
#define FIO_DISC_PODCASTS_KEY_INPUT_H

#include <stdbool.h>

bool key_input_open(void);
void key_input_close(void);
int key_input_fd(void);
void key_input_poll(void);

#endif
