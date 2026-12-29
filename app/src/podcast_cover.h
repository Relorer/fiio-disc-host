#ifndef FIIO_DISC_HOST_PODCAST_COVER_H
#define FIIO_DISC_HOST_PODCAST_COVER_H

#include <stdbool.h>
#include <stdint.h>

#include "lvgl/lvgl.h"

enum { PODCAST_COVER_SIZE = 35 };

/* UI thread only. Prepares the cover cache under root/.fiio-disc-host. */
void podcast_cover_init(const char *root);
/* Leaving a screen must not block on a network operation. */
void podcast_cover_cancel(void);
/* Join any remaining worker before destroying the UI. */
void podcast_cover_shutdown(void);

/* Creates a circular 35x35 cover badge with a centered fallback icon. The
 * caller positions the returned object inside a row. */
lv_obj_t *podcast_cover_create(lv_obj_t *parent);

/* Shows the cover for url in a badge returned by podcast_cover_create().
 * Returns true when the badge is settled (cover, empty URL, or failed decode)
 * and false while the image is still loading; retry from the UI poll. */
bool podcast_cover_show(lv_obj_t *cover, const char *url, int revision);

/* Advances the background cover loader. Call from the UI poll before retrying
 * podcast_cover_show(). */
void podcast_cover_poll(void);

#endif
