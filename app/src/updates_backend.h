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
 * The app binary includes its own icon artwork. Releases can also carry
 * the BitTorrent worker ("transfer"). */

typedef struct {
    char tag[24], notes[1024], digest[72];
    unsigned size;
    /* The release's web bundle: web_size 0 when the release predates the
     * split and only the binary has to be replaced. */
    char web_digest[72];
    unsigned web_size;
    /* The release's BitTorrent worker: transfer_size 0 when absent. */
    char transfer_digest[72];
    unsigned transfer_size;
    /* The release's Wave classifier package: models_size 0 when absent or
     * unusable. The package is large (~1.12 GiB), so it has its own limit and
     * never affects the ordinary firmware update's availability. */
    char models_digest[72];
    unsigned models_size;
    bool available;
} release_t;

typedef struct {
    release_t items[20];
    int count, percent;
    bool busy, installed;
    bool models_installed;
    const char *status; /* canonical key; translate with localization_status() */
} updates_t;

const updates_t *updates_backend(void);

/* Writes a "launch" line to data/update.log; proves on the device whether
 * the log write path works at all. Call once at startup. */
void updates_backend_boot(void);
void updates_backend_check(void);
void updates_backend_install(int index);

/* Separate Updates job for the release's Wave classifier package: downloads,
 * unpacks into a private staging folder, verifies and publishes
 * MODELS_ROOT/wave-classifiers/v1 with a backup and an on-disk journal. It
 * shares the Updates busy lock with firmware checks/installs, so only one
 * update job runs at a time. */
void updates_backend_models_install(int index);

/* Restores the last verified models tree (or removes an uncommitted first
 * install) if a previous publish stopped at any rename/journal boundary, and
 * removes stale staging/backup folders. Call once at startup before the HTTP
 * server starts. Returns true when no unfinished journal is left behind. */
bool updates_backend_models_recover(void);

/* Optional HTTP gate used around the non-atomic two-rename fallback swap on
 * cards without directory exchange: acquire blocks new /models requests and
 * release reopens them. The HTTP server registers its own lock here. */
void updates_backend_models_set_swap_gate(void (*acquire)(void), void (*release)(void));

/* Internal: downloads the release's Wave classifier package into a private
 * .part file on the card, outside the HTTP roots. The verified .part stays
 * for the unpack/publish step; any refusal removes it. Not a UI entry point
 * and does not touch the installed models tree. */
#if defined(UPDATES_HAVE_CURL) && !defined(_WIN32)
bool updates_backend_models_download_part(const release_t *release, volatile int *percent);
#endif

#endif