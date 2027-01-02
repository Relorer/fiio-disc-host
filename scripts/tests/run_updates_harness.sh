#!/usr/bin/env bash
# Host harness: run the real (libcurl) update backend against GitHub under
# ASan to reproduce the device crash when opening the versions page.
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

which apt-get >/dev/null && dpkg -s libcurl4-openssl-dev >/dev/null 2>&1 || \
    apt-get install -y -qq libcurl4-openssl-dev >/dev/null 2>&1

BIN=/tmp/fiio-updates-harness
gcc -O1 -g -fsanitize=address -fno-omit-frame-pointer -Wall -Wextra \
    -I "$ROOT_DIR/app/src" -DUPDATES_HAVE_CURL \
    -x c - "app/src/json_util.c" "$ROOT_DIR/app/src/updates_backend.c" "$ROOT_DIR/app/src/web_bundle.c" "$ROOT_DIR/app/src/models_bundle.c" -o "$BIN" -lcurl <<'CEOF'
#include "app.h"
#include "updates_backend.h"
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int failures;

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok)
        ++failures;
}

static void fill_current_release(release_t *item, bool with_package)
{
    memset(item, 0, sizeof(*item));
    snprintf(item->tag, sizeof(item->tag), "v%s", APP_VERSION);
    if (with_package) {
        item->models_size = 1173037127u;
        snprintf(item->models_digest, sizeof(item->models_digest),
                 "sha256:%064d", 7);
    }
}

static void logic_tests(void)
{
    printf("models offer and action flow:\n");
    expect(updates_backend_models_space_needed(1173037127u) ==
               2ull * 1173037127ull + 128ull * 1024ull * 1024ull,
           "required space is archive + unpacked tree + reserve");
    expect(updates_backend_models_space_needed(UINT64_MAX) == UINT64_MAX,
           "required space saturates instead of wrapping");

    /* Latest version installed: only the current release is listed, no
     * newer release is available, yet its model package can be installed. */
    updates_t u;
    memset(&u, 0, sizeof(u));
    fill_current_release(&u.items[0], true);
    u.items[0].available = false;
    u.count = 1;
    models_offer_t offer = updates_backend_models_offer(&u);
    expect(offer.found && offer.has_package && offer.index == 0 &&
               offer.size == 1173037127u &&
               offer.space == updates_backend_models_space_needed(1173037127u),
           "current version without newer firmware offers its model package");
    expect(updates_backend_models_offer(NULL).index == -1 &&
               !updates_backend_models_offer(NULL).found,
           "null release list has no model offer");

    /* A newer OTA release in front must not shadow the current release. */
    memset(&u, 0, sizeof(u));
    memset(&u.items[0], 0, sizeof(u.items[0]));
    snprintf(u.items[0].tag, sizeof(u.items[0].tag), "v9.9.9");
    u.items[0].available = true;
    fill_current_release(&u.items[1], true);
    u.count = 2;
    offer = updates_backend_models_offer(&u);
    expect(offer.found && offer.has_package && offer.index == 1 &&
               offer.size == 1173037127u,
           "models offer finds the current release behind a newer one");

    /* Old current release without fiio-disc-host-models.tar: manual path. */
    memset(&u, 0, sizeof(u));
    fill_current_release(&u.items[0], false);
    u.count = 1;
    offer = updates_backend_models_offer(&u);
    expect(offer.found && !offer.has_package && offer.index == -1 &&
               offer.size == 0 && offer.space == 0,
           "current release without model asset reports no package");
    bool start = true;
    models_flow_t flow = updates_models_flow_step(MODELS_FLOW_NONE, MODELS_EVENT_OPEN,
                                                  &offer, &u, &start);
    expect(flow == MODELS_FLOW_MANUAL && !start,
           "opening a release without asset shows the manual path");
    flow = updates_models_flow_step(flow, MODELS_EVENT_CONFIRM, &offer, &u, &start);
    expect(flow == MODELS_FLOW_MANUAL && !start,
           "manual path cannot start a model download");
    flow = updates_models_flow_step(MODELS_FLOW_ERROR, MODELS_EVENT_RETRY, &offer, &u, &start);
    expect(flow == MODELS_FLOW_ERROR && !start,
           "retry without a model package does not start a download");

    /* Invalid digest is not an installable package either. */
    fill_current_release(&u.items[0], true);
    snprintf(u.items[0].models_digest, sizeof(u.items[0].models_digest), "sha256:bad");
    offer = updates_backend_models_offer(&u);
    expect(offer.found && !offer.has_package,
           "unusable model digest hides the package and keeps the manual path");

    /* No current release in the list at all: manual path, no install. */
    memset(&u, 0, sizeof(u));
    snprintf(u.items[0].tag, sizeof(u.items[0].tag), "v9.9.9");
    u.count = 1;
    offer = updates_backend_models_offer(&u);
    expect(!offer.found && !offer.has_package,
           "missing current release has no model offer");
    flow = updates_models_flow_step(MODELS_FLOW_NONE, MODELS_EVENT_OPEN, &offer, &u, &start);
    expect(flow == MODELS_FLOW_MANUAL && !start,
           "missing current release opens the manual path");

    /* Action flow with a usable package. */
    memset(&u, 0, sizeof(u));
    fill_current_release(&u.items[0], true);
    u.count = 1;
    offer = updates_backend_models_offer(&u);

    flow = updates_models_flow_step(MODELS_FLOW_NONE, MODELS_EVENT_OPEN, &offer, &u, &start);
    expect(flow == MODELS_FLOW_CONFIRM && !start,
           "open shows confirmation before any download");
    flow = updates_models_flow_step(flow, MODELS_EVENT_CANCEL, &offer, &u, &start);
    expect(flow == MODELS_FLOW_NONE && !start,
           "cancel confirmation never starts a network download");

    updates_t busy = u;
    busy.busy = true;
    flow = updates_models_flow_step(MODELS_FLOW_CONFIRM, MODELS_EVENT_CONFIRM, &offer, &busy,
                                    &start);
    expect(flow == MODELS_FLOW_CONFIRM && !start,
           "confirmation waits while another update job is busy");

    flow = updates_models_flow_step(MODELS_FLOW_CONFIRM, MODELS_EVENT_CONFIRM, &offer, &u,
                                    &start);
    expect(flow == MODELS_FLOW_RUNNING && start,
           "confirm starts the models install");
    flow = updates_models_flow_step(flow, MODELS_EVENT_TICK, &offer, &busy, &start);
    expect(flow == MODELS_FLOW_RUNNING && !start,
           "progress stays running while the backend is busy");
    flow = updates_models_flow_step(flow, MODELS_EVENT_CANCEL, &offer, &busy, &start);
    expect(flow == MODELS_FLOW_RUNNING && !start,
           "cancel during a running job does not start another download");

    updates_t done = u;
    done.models_installed = true;
    flow = updates_models_flow_step(flow, MODELS_EVENT_TICK, &offer, &done, &start);
    expect(flow == MODELS_FLOW_SUCCESS && !start,
           "successful models job lands on the result screen");
    flow = updates_models_flow_step(flow, MODELS_EVENT_CLOSE, &offer, &done, &start);
    expect(flow == MODELS_FLOW_NONE && !start,
           "closing the success result returns to Updates");

    updates_t failed = u;
    failed.models_installed = false;
    flow = updates_models_flow_step(MODELS_FLOW_RUNNING, MODELS_EVENT_TICK, &offer, &failed,
                                    &start);
    expect(flow == MODELS_FLOW_ERROR && !start,
           "failed models job lands on the error screen");
    flow = updates_models_flow_step(flow, MODELS_EVENT_RETRY, &offer, &failed, &start);
    expect(flow == MODELS_FLOW_RUNNING && start,
           "retry after an error is available and starts again");
}

int main(void)
{
    updates_backend_check();
    for (int i = 0; i < 60 && updates_backend()->busy; ++i)
        usleep(250 * 1000);
    const updates_t *u = updates_backend();
    printf("busy=%d status=%s count=%d\n", u->busy,
           u->status ? u->status : "(null)", u->count);
    for (int i = 0; i < u->count; ++i)
        printf("  [%d] %-10s avail=%d size=%u digest=%.16s notes=%.30s\n", i,
               u->items[i].tag, u->items[i].available, u->items[i].size,
               u->items[i].digest, u->items[i].notes);
    models_offer_t live = updates_backend_models_offer(u);
    printf("offer: found=%d package=%d index=%d size=%u space=%llu\n",
           live.found, live.has_package, live.index, live.size,
           (unsigned long long)live.space);
    if (live.found && live.has_package)
        expect(live.index >= 0 && live.index < u->count &&
                   u->items[live.index].models_size == live.size &&
                   live.space == updates_backend_models_space_needed(live.size),
               "live current-release offer matches the release listing");
    else if (live.found)
        expect(!live.has_package && live.index == -1,
               "live release without model asset reports the manual path");
    logic_tests();
    /* Simulate tapping a release row: install is a no-op path on this build
     * only for demo; skip actual download. Instead re-check twice. */
    updates_backend_check();
    for (int i = 0; i < 60 && updates_backend()->busy; ++i)
        usleep(250 * 1000);
    printf("re-check status=%s count=%d\n",
           updates_backend()->status ? updates_backend()->status : "(null)",
           updates_backend()->count);
    printf("updates harness: %d failures\n", failures);
    return failures ? 1 : 0;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }
"$BIN"
rc=$?
echo "EXIT=$rc"

# Preview/demo backend (no libcurl): the current demo release carries the
# model package, the PREVIEW switches exercise the manual path and the
# failure/retry result without any network access.
PBIN=/tmp/fiio-updates-preview-tests
gcc -O1 -g -fsanitize=address -fno-omit-frame-pointer -Wall -Wextra \
    -I "$ROOT_DIR/app/src" -DPREVIEW \
    -x c - "app/src/json_util.c" "$ROOT_DIR/app/src/updates_backend.c" "$ROOT_DIR/app/src/web_bundle.c" "$ROOT_DIR/app/src/models_bundle.c" -o "$PBIN" -pthread <<'CEOF'
#include "updates_backend.h"
#include <stdio.h>
#include <string.h>

static int failures;

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok)
        ++failures;
}

int main(void)
{
    updates_backend_check();
    const updates_t *u = updates_backend();
    models_offer_t offer = updates_backend_models_offer(u);
    expect(u->count == 3 && offer.found && offer.has_package && offer.index == 1 &&
               offer.size == 1173037127u &&
               offer.space == updates_backend_models_space_needed(offer.size),
           "preview demo current release offers its model package");

    bool start = true;
    models_flow_t flow = updates_models_flow_step(MODELS_FLOW_NONE, MODELS_EVENT_OPEN,
                                                  &offer, u, &start);
    expect(flow == MODELS_FLOW_CONFIRM && !start,
           "preview confirmation opens without starting a download");
    flow = updates_models_flow_step(flow, MODELS_EVENT_CANCEL, &offer, u, &start);
    expect(flow == MODELS_FLOW_NONE && !start && !u->busy,
           "preview cancel leaves the backend idle (no network job)");

    expect(updates_backend_models_install(offer.index), "preview models job starts");
    u = updates_backend();
    expect(u->models_installed && !u->installed && u->status == NULL,
           "preview models job succeeds without the OTA restart flag");
    flow = updates_models_flow_step(MODELS_FLOW_RUNNING, MODELS_EVENT_TICK, &offer, u, &start);
    expect(flow == MODELS_FLOW_SUCCESS, "preview success result is shown");

    updates_backend_preview_models_fail(true);
    expect(updates_backend_models_install(offer.index), "preview failing models job starts");
    u = updates_backend();
    expect(!u->models_installed && !u->installed && u->status != NULL,
           "preview models job failure keeps the OTA flag clear");
    flow = updates_models_flow_step(MODELS_FLOW_RUNNING, MODELS_EVENT_TICK, &offer, u, &start);
    expect(flow == MODELS_FLOW_ERROR, "preview failure result is shown");
    flow = updates_models_flow_step(flow, MODELS_EVENT_RETRY, &offer, u, &start);
    expect(flow == MODELS_FLOW_RUNNING && start, "preview retry after error starts again");
    updates_backend_preview_models_fail(false);
    expect(updates_backend_models_install(offer.index), "preview retried models job starts");
    u = updates_backend();
    flow = updates_models_flow_step(flow, MODELS_EVENT_TICK, &offer, u, &start);
    expect(flow == MODELS_FLOW_SUCCESS, "preview retried job succeeds");

    updates_backend_preview_models_asset(false);
    u = updates_backend();
    offer = updates_backend_models_offer(u);
    expect(offer.found && !offer.has_package && offer.index == -1,
           "preview old release without asset has no package");
    flow = updates_models_flow_step(MODELS_FLOW_NONE, MODELS_EVENT_OPEN, &offer, u, &start);
    expect(flow == MODELS_FLOW_MANUAL && !start,
           "preview old release shows the manual ZIP path");
    updates_backend_preview_models_asset(true);
    u = updates_backend();
    offer = updates_backend_models_offer(u);
    expect(offer.has_package, "preview asset switch restores the package");

    printf("preview updates harness: %d failures\n", failures);
    return failures ? 1 : 0;
}
CEOF
[ -x "$PBIN" ] || { echo "preview compile failed"; exit 1; }
"$PBIN" || rc=$?
echo "PREVIEW_EXIT=$rc"
exit "$rc"
