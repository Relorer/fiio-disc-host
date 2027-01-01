#ifndef FIIO_HOST_SOUNDCLOUD_API_H
#define FIIO_HOST_SOUNDCLOUD_API_H

#include "soundcloud_http.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SC_API_BASE_URL "https://api-v2.soundcloud.com"
#define SC_CLIENT_ID_LEN 32
#define SC_CLIENT_ID_PAGE_URL "https://soundcloud.com/"
#define SC_CLIENT_ID_MAX_SCRIPTS 6
#define SC_CLIENT_ID_PAGE_MAX_BYTES (1024u * 1024u)
#define SC_CLIENT_ID_SCRIPT_MAX_BYTES (4u * 1024u * 1024u)
#define SC_API_DEFAULT_MAX_BYTES (2u * 1024u * 1024u)

#define SC_SEARCH_LIMIT 20u
#define SC_SEARCH_QUERY_MAX_CHARS 200u
#define SC_SEARCH_MAX_OFFSET 100000u
#define SC_TRACK_ID_MAX 20u
#define SC_RESOLVE_URL_MAX 512u

typedef enum {
    SC_API_OK = 0,
    SC_API_ERR_ARGUMENT,
    SC_API_ERR_UNSUPPORTED_URL,  /* resolve URL/kind not a canonical public track */
    SC_API_ERR_NOT_FOUND,        /* upstream 404 */
    SC_API_ERR_RATE_LIMITED,     /* upstream 429, retry_after when present */
    SC_API_ERR_SERVICE_UNAVAILABLE, /* transport/5xx or second 401/403 */
    SC_API_ERR_UPSTREAM_ERROR,   /* unexpected status, oversized/malformed body */
    SC_API_ERR_CLIENT_ID,        /* client_id template not found in web assets */
    SC_API_ERR_NO_MEMORY,
} sc_api_result;

/* Stable lowercase result token (for logs/tests). */
const char *sc_api_result_name(sc_api_result result);

/* Host contract error `code` from docs/soundcloud.md for this result:
 * bad_request, unsupported_url, not_found, rate_limited, upstream_unavailable,
 * upstream_error; "ok" for SC_API_OK. */
const char *sc_api_error_code(sc_api_result result);

typedef struct {
    sc_api_result result;
    int status;       /* upstream HTTP status, 0 when no response was received */
    long retry_after; /* Retry-After seconds when the upstream header was present, else 0 */
} sc_api_status;

/* Discards the in-RAM client_id cache. Intended for startup/tests; must not be
 * called concurrently with sc_get_client_id(). */
void sc_client_id_cache_reset(void);

/* Returns the public anonymous web client_id. The value is cached in Host RAM
 * only (never written to disk and never included in status/errors). The first
 * call fetches https://soundcloud.com/ and at most SC_CLIENT_ID_MAX_SCRIPTS
 * player scripts; concurrent callers wait for that single fetch. On success
 * `out` receives 32 alphanumeric characters plus NUL. */
sc_api_result sc_get_client_id(const sc_http_transport *transport, const char *root,
                               char out[SC_CLIENT_ID_LEN + 1]);

typedef struct {
    const char *name;
    const char *value;
} sc_api_param;

/* GETs <SC_API_BASE_URL><path>?<percent-encoded params>&client_id=<id>.
 * `path` starts with '/', has no query/fragment, and must match the API URL
 * allowlist in soundcloud_http.c. Query names and values are UTF-8 and
 * percent-encoded (RFC 3986 unreserved bytes kept). A 401/403 invalidates only
 * the client_id cache version used by that request, refreshes it once and
 * retries once; a second 401/403 returns SC_API_ERR_SERVICE_UNAVAILABLE.
 * HTTP 429 returns SC_API_ERR_RATE_LIMITED with status->retry_after filled from
 * Retry-After (0 when absent). No request is retried more than once.
 * On success *out_body is NUL-terminated and owned by the caller; on failure
 * *out_body is NULL and *out_len is 0. `max_bytes == 0` uses
 * SC_API_DEFAULT_MAX_BYTES. `status` is optional. */
sc_api_result sc_api_get(const sc_http_transport *transport, const char *root,
                         const char *path,
                         const sc_api_param *params, size_t param_count,
                         size_t max_bytes,
                         char **out_body, size_t *out_len,
                         sc_api_status *status);

/* Normalized Host contract Track (docs/soundcloud.md). Owned strings are
 * released with sc_track_free(). `unavailable_reason` is NULL or a static
 * contract token: "blocked", "drm", "no_audio", "preview_only". */
typedef struct {
    char id[SC_TRACK_ID_MAX + 1]; /* decimal digits, no leading zeros */
    char *title;
    char *artist;
    char *permalink;
    int64_t duration_ms;
    bool has_cover;
    const char *unavailable_reason;
} sc_track;

/* Normalized Host contract Page. `next_offset` is meaningful only when
 * has_next_offset is true; upstream next_href URLs are never exposed. */
typedef struct {
    sc_track *items;
    size_t count;
    bool has_next_offset;
    uint64_t next_offset;
} sc_page;

void sc_track_free(sc_track *track);
void sc_page_free(sc_page *page);

/* GETs /search/tracks with limit=SC_SEARCH_LIMIT, linked_partitioning=1 and
 * validated query/offset. `query` is trimmed, must be 1..200 valid UTF-8
 * characters and is percent-encoded. `offset` is NULL for default 0 or a
 * decimal 0..SC_SEARCH_MAX_OFFSET; malformed input returns SC_API_ERR_ARGUMENT
 * before any transport/client_id request. On success *out_page is filled with
 * normalized tracks (non-track collection entries skipped) and nextOffset
 * derived only from next_href's offset query parameter, dropping next_href
 * itself (and any client_id in it). On failure *out_page is zeroed. */
sc_api_result sc_search_tracks(const sc_http_transport *transport, const char *root,
                               const char *query, const char *offset,
                               sc_page *out_page, sc_api_status *status);

/* GETs /resolve for a canonical public track URL
 * https://soundcloud.com/<user>/<slug> (www host accepted and normalized,
 * query/tracking/fragment discarded, trailing slash optional). Non-canonical
 * URLs (profiles, sets/playlists, extra/secret path segments, secret_token,
 * on.soundcloud.com and other hosts, http/non-default ports/userinfo) return
 * SC_API_ERR_UNSUPPORTED_URL before any request. A successful response whose
 * kind is not "track" also returns SC_API_ERR_UNSUPPORTED_URL; upstream 404
 * maps to SC_API_ERR_NOT_FOUND. On failure *out_track is zeroed. */
sc_api_result sc_resolve_track(const sc_http_transport *transport, const char *root,
                               const char *url, sc_track *out_track,
                               sc_api_status *status);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_HOST_SOUNDCLOUD_API_H */
