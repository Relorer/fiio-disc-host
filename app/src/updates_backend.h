#ifndef FIO_DISC_HOST_UPDATES_BACKEND_H
#define FIO_DISC_HOST_UPDATES_BACKEND_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Update backend: checks GitHub releases for a newer firmware package and
 * installs it over the running binary (backup + rename). The interface and
 * the state machine mirror the podcasts app backend; on the device the
 * network part uses libcurl (linked by the firmware-sysroot build), in the
 * Windows preview it runs in demo mode with fake releases.
 *
 * A release carries the binary and, from v0.1.0 on, the web UI as a separate
 * asset (see web_bundle.h), so one update replaces both halves of the app.
 * From v0.1.2 on it can also carry the app icon, which the card's file browser
 * reads next to app.json; a release without that asset keeps the icon already
 * on the card. Releases can also carry the BitTorrent worker ("transfer"). */

typedef struct {
    char tag[24], notes[1024], digest[72];
    unsigned size;
    /* The release's web bundle: web_size 0 when the release predates the
     * split and only the binary has to be replaced. */
    char web_digest[72];
    unsigned web_size;
    /* The release's app icon: icon_size 0 when it ships none, in which case
     * the icon on the card is left alone. */
    char icon_digest[72];
    unsigned icon_size;
    /* The release's BitTorrent worker: transfer_size 0 when absent. */
    char transfer_digest[72];
    unsigned transfer_size;
    bool available;
} release_t;

typedef struct {
    release_t items[20];
    int count, percent;
    bool busy, installed;
    const char *status; /* canonical key; translate with localization_status() */
} updates_t;

const updates_t *updates_backend(void);

/* Writes a "launch" line to data/update.log; proves on the device whether
 * the log write path works at all. Call once at startup. */
void updates_backend_boot(void);
void updates_backend_check(void);
void updates_backend_install(int index);

#endif