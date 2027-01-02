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
#define SC_CLIENT_ID_MAX_SCRIPTS 32
#define SC_CLIENT_ID_PAGE_MAX_BYTES (1024u * 1024u)
#define SC_CLIENT_ID_SCRIPT_MAX_BYTES (4u * 1024u * 1024u)
#define SC_CLIENT_ID_TOTAL_BUDGET_MS 45000L
#define SC_API_DEFAULT_MAX_BYTES (2u * 1024u * 1024u)

#define SC_SEARCH_LIMIT 20u
#define SC_SEARCH_QUERY_MAX_CHARS 200u
#define SC_SEARCH_MAX_OFFSET 100000u
#define SC_TRACK_ID_MAX 20u
#define SC_RESOLVE_URL_MAX 512u
#define SC_TRACK_AUTH_MAX 1024u
#define SC_COVER_MAX_BYTES (4u * 1024u * 1024u)
#define SC_TRANSCODING_PRESET_MAX 32u
#define SC_TRANSCODING_QUALITY_MAX 16u
#define SC_TRANSCODING_PROTOCOL_MAX 32u
#define SC_TRANSCODING_MIME_MAX 128u

typedef enum {
    SC_API_OK = 0,
    SC_API_ERR_ARGUMENT,
    SC_API_ERR_UNSUPPORTED_URL,  /* resolve URL/kind not a canonical public track */
    SC_API_ERR_NOT_FOUND,        /* upstream 404 */
    SC_API_ERR_RATE_LIMITED,     /* upstream 429, retry_after when present */
    SC_API_ERR_SERVICE_UNAVAILABLE, /* transport/5xx or second 401/403 */
    SC_API_ERR_UPSTREAM_ERROR,   /* unexpected status, oversized/malformed body */
    SC_API_ERR_CLIENT_ID,        /* client_id template not found in web assets */
    SC_API_ERR_UNAVAILABLE,      /* prepare: blocked/drm/preview_only/no_audio (422) */
    SC_API_ERR_NO_COVER,         /* cover: track artwork_url absent/insecure (404) */
    SC_API_ERR_NO_MEMORY,
} sc_api_result;

/* Stable lowercase result token (for logs/tests). */
const char *sc_api_result_name(sc_api_result result);

/* Host contract error `code` from docs/soundcloud.md for this result:
 * bad_request, unsupported_url, not_found, no_cover, unavailable,
 * rate_limited, upstream_unavailable, upstream_error; "ok" for SC_API_OK. */
const char *sc_api_error_code(sc_api_result result);

typedef struct {
    sc_api_result result;
    int status;       /* upstream HTTP status, 0 when no response was received */
    long retry_after; /* Retry-After seconds when the upstream header was present, else 0 */
} sc_api_status;

/* Discards the in-RAM client_id cache. Intended for startup/tests; must not be
 * called concurrently with sc_get_client_id(). */
void sc_client_id_cache_reset(void);

/* Offline test hook: overrides the monotonic millisecond clock used by the
 * client_id bootstrap deadline. Passing NULL restores CLOCK_MONOTONIC. Set it
 * before starting requests. */
void sc_client_id_set_clock_for_tests(uint64_t (*clock_ms)(void));

/* Offline test hook: overrides the allocator used for the client_id script
 * list so tests can simulate allocation failure and observe page cleanup.
 * Passing NULL for both callbacks restores calloc()/free(). Set it before
 * starting requests and restore it afterwards. */
void sc_client_id_set_allocator_for_tests(void *(*calloc_fn)(size_t, size_t),
                                          void (*free_fn)(void *));

/* Returns the public anonymous web client_id. The value is cached in Host RAM
 * only (never written to disk and never included in status/errors). The first
 * call fetches https://soundcloud.com/ and at most SC_CLIENT_ID_MAX_SCRIPTS
 * player scripts within SC_CLIENT_ID_TOTAL_BUDGET_MS, stopping as soon as the
 * id is found; concurrent callers wait for that single fetch. On success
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

/* Selected full AAC HLS transcoding (S5). Fixed-size fields are owned by the
 * struct (no heap); cleared with sc_transcoding_reset(). `url` is the upstream
 * metadata endpoint from track details; `playlist_url` is the short-lived
 * signed playback URL resolved by sc_prepare_track (RAM only, never logged or
 * persisted). `has_init_known`/`has_init` are left false by S5 selection and
 * sc_prepare_track; S7 fills them from the S6 sc_hls_index parser result. */
typedef struct {
    char url[SC_HTTP_MAX_URL];
    char playlist_url[SC_HTTP_MAX_URL];
    char preset[SC_TRANSCODING_PRESET_MAX];
    char quality[SC_TRANSCODING_QUALITY_MAX];
    char protocol[SC_TRANSCODING_PROTOCOL_MAX];
    char mime_type[SC_TRANSCODING_MIME_MAX];
    uint32_t bitrate_kbps;
    int64_t duration_ms;
    bool has_init_known;
    bool has_init;
} sc_transcoding;

/* Result of sc_prepare_track: fresh normalized track details, the selected
 * transcoding and, only for SC_API_ERR_UNAVAILABLE, the stable contract
 * unavailableReason token ("blocked", "drm", "no_audio", "preview_only").
 * Release with sc_prepared_track_free(). S5/S6 prepare performs no HLS
 * playlist fetch/parse; S7 fetches the playlist, uses sc_hls_parse_playlist
 * and creates the Host session. */
typedef struct {
    sc_track track;
    sc_transcoding transcoding;
    const char *unavailable_reason;
} sc_prepared_track;

/* Cover image bytes returned by sc_cover. `data` is owned by the caller and
 * released with sc_cover_free(). `mime_type` is detected from magic bytes:
 * "image/jpeg" or "image/png". */
typedef struct {
    unsigned char *data;
    size_t len;
    char mime_type[16];
} sc_cover_image;

void sc_transcoding_reset(sc_transcoding *transcoding);
void sc_prepared_track_free(sc_prepared_track *prepared);
void sc_cover_free(sc_cover_image *cover);

/* Selects the full AAC HLS transcoding from a `/tracks/{id}` JSON body
 * (details_json/details_len). No network I/O.
 * Validates policy/streamable, then picks a non-snipped, non-DRM transcoding
 * with format.protocol == "hls" and format.mime_type containing mp4a.40.2 and
 * an aac_<n>k preset: prefer aac_160k, then aac_96k, then the highest bitrate
 * aac_<n>k (abr_* ignored). Returns SC_API_OK and fills *out_transcoding, or
 * SC_API_ERR_UNAVAILABLE with *out_unavailable_reason set to "blocked",
 * "drm", "no_audio" or "preview_only" (the output transcoding is zeroed).
 * Malformed details/schema errors return SC_API_ERR_UPSTREAM_ERROR. */
sc_api_result sc_select_transcoding(const char *details_json, size_t details_len,
                                    sc_transcoding *out_transcoding,
                                    const char **out_unavailable_reason);

/* Prepares a track for `/api/soundcloud/prepare?id=<id>`:
 * validates id (1-20 decimal digits, no leading zeros) before any request,
 * reads fresh details via GET /tracks/{id}, selects the full AAC HLS
 * transcoding, then resolves its signed playlist URL via GET <transcoding.url>
 * with client_id and, when present in details, the track_authorization query
 * parameter (never logged). The returned playlist URL is validated against the
 * PLAYBACK allowlist. The HLS playlist itself is not fetched or parsed (S6)
 * and no session is created (S7). Returns SC_API_ERR_UNAVAILABLE with
 * out_prepared->unavailable_reason set for blocked/drm/no_audio/preview_only
 * tracks; unavailable tracks make no transcoding media request. */
sc_api_result sc_prepare_track(const sc_http_transport *transport, const char *root,
                               const char *id, sc_prepared_track *out_prepared,
                               sc_api_status *status);

/* Fetches the track cover for `/api/soundcloud/cover?id=<id>`:
 * GET /tracks/{id} for fresh artwork_url, then GET artwork_url through the
 * COVER allowlist with a 4 MiB limit. Returns the bytes only when the image
 * signature is JPEG (FF D8 FF) or PNG (89 50 4E 47 0D 0A 1A 0A); mime_type is
 * derived from the signature. Track without an HTTPS artwork_url returns
 * SC_API_ERR_NO_COVER; unknown track returns SC_API_ERR_NOT_FOUND. Cover errors
 * are independent from sc_prepare_track. */
sc_api_result sc_cover(const sc_http_transport *transport, const char *root,
                       const char *id, sc_cover_image *out_cover,
                       sc_api_status *status);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_HOST_SOUNDCLOUD_API_H */
