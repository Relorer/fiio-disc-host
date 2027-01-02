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
 * update job runs at a time. Returns true when the job was accepted. */
bool updates_backend_models_install(int index);

/* The current version's model package as offered by the Updates screen's
 * separate install/restore action. Independent of whether a newer firmware
 * release is available; an old current release without the asset reports
 * found=true, has_package=false so the UI can show the manual ZIP path. */
typedef struct {
    bool found, has_package;
    int index;
    unsigned size;
    uint64_t space;
} models_offer_t;

models_offer_t updates_backend_models_offer(const updates_t *u);

/* Free card space required for a model package of archive_bytes: the archive
 * plus its unpacked tree plus the reserve. Saturates at UINT64_MAX. */
uint64_t updates_backend_models_space_needed(uint64_t archive_bytes);

/* Pure state machine of the models action on the Updates screen. Events:
 * OPEN enters CONFIRM when the package exists, otherwise the manual path;
 * CONFIRM/RETRY set *start_install and enter RUNNING only when the backend
 * accepts the start; CANCEL never starts an install and leaves a running job
 * alone; TICK observes the backend busy/models_installed result. */
typedef enum {
    MODELS_FLOW_NONE = 0,
    MODELS_FLOW_CONFIRM,
    MODELS_FLOW_MANUAL,
    MODELS_FLOW_RUNNING,
    MODELS_FLOW_SUCCESS,
    MODELS_FLOW_ERROR
} models_flow_t;

typedef enum {
    MODELS_EVENT_OPEN = 0,
    MODELS_EVENT_CONFIRM,
    MODELS_EVENT_CANCEL,
    MODELS_EVENT_RETRY,
    MODELS_EVENT_CLOSE,
    MODELS_EVENT_TICK
} models_event_t;

models_flow_t updates_models_flow_step(models_flow_t flow, models_event_t event,
                                       const models_offer_t *offer,
                                       const updates_t *u, bool *start_install);

/* Restores the last verified models tree (or removes an uncommitted first
 * install) if a previous publish stopped at any rename/journal boundary, and
 * removes stale staging/backup folders. Call once at startup before the HTTP
 * server starts. Returns true when no unfinished journal is left behind. */
bool updates_backend_models_recover(void);

/* Optional HTTP gate used around the non-atomic two-rename fallback swap on
 * cards without directory exchange: acquire blocks new /models requests and
 * release reopens them. The HTTP server registers its own lock here. */
void updates_backend_models_set_swap_gate(void (*acquire)(void), void (*release)(void));

#ifdef PREVIEW
/* Preview-only demo switches: hide the current demo release's model package
 * to inspect the manual ZIP path, and make the synchronous demo job fail to
 * inspect the error/retry screens. Not compiled into the firmware build. */
void updates_backend_preview_models_asset(bool present);
void updates_backend_preview_models_fail(bool fail);
#endif

/* Internal: downloads the release's Wave classifier package into a private
 * .part file on the card, outside the HTTP roots. The verified .part stays
 * for the unpack/publish step; any refusal removes it. Not a UI entry point
 * and does not touch the installed models tree. */
#if defined(UPDATES_HAVE_CURL) && !defined(_WIN32)
bool updates_backend_models_download_part(const release_t *release, volatile int *percent);
#endif

#endif