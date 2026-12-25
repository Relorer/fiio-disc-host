#ifndef FIO_DISC_HOST_MANIFEST_CACHE_H
#define FIO_DISC_HOST_MANIFEST_CACHE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Thread-safe, reference-counted cache for /api/manifest and lightweight
 * /api/library/status responses. Avoids re-walking the TF card on every HTTP
 * request while automatically invalidating on uploads, deletes, MKCOL or
 * card swaps (statvfs fsid + root inode). */

typedef struct manifest_snapshot {
    char *data;
    size_t length;
    uint64_t revision;
    uint64_t updated_at_ms;
    uint64_t build_ms;
    size_t entry_count;
    size_t track_count;
    bool truncated;
    char device_id[32];
    char card_id[32];
    char etag[64];
    /* Internal reference count; release via manifest_snapshot_release(). */
    int refcount;
} manifest_snapshot_t;

typedef struct {
    char device_id[32];
    char card_id[32];
    char etag[64];
    uint64_t revision;
    uint64_t updated_at_ms;
    uint64_t last_build_ms;
    size_t entry_count;
    size_t track_count;
    bool truncated;
    bool cached;
    bool dirty;
    bool building;
    uint64_t cache_hits;
    uint64_t cache_misses;
} manifest_status_t;

void manifest_cache_init(void);
void manifest_cache_invalidate(void);

/* Returns a refcounted snapshot (builds on first access or when dirty/forced).
 * Returns NULL only on OOM or missing root. Caller must release the snapshot. */
manifest_snapshot_t *manifest_cache_get(const char *root, bool force_rebuild);
void manifest_snapshot_release(manifest_snapshot_t *snapshot);

/* Lightweight status without walking the TF card. */
void manifest_cache_status(const char *root, manifest_status_t *out);

/* Stable device identifier persisted under APP_DATA_ROOT (or generated once). */
const char *manifest_cache_device_id(void);

#endif
