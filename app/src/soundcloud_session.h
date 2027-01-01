#ifndef FIIO_HOST_SOUNDCLOUD_SESSION_H
#define FIIO_HOST_SOUNDCLOUD_SESSION_H

#include "soundcloud_api.h"
#include "soundcloud_http.h"
#include "soundcloud_hls.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Prepared playback sessions live in Host RAM only: the signed playlist URL
 * and segment URLs are never written to disk or logged. Sessions expire after
 * 30 minutes without access and are capped by entry count (LRU eviction) and
 * total index memory. */
#define SC_SESSION_ID_LEN 32
#define SC_SESSION_DEFAULT_TTL_MS (30 * 60 * 1000)
#define SC_SESSION_DEFAULT_MAX_SESSIONS 64u
#define SC_SESSION_DEFAULT_MAX_INDEX_BYTES (4u * 1024u * 1024u)
/* Maximum accepted size of one init/media part (a larger upstream part maps
 * to 502 upstream_error). */
#define SC_SESSION_PART_MAX_BYTES (8u * 1024u * 1024u)
/* Client sink callbacks are never handed more than this many bytes at once,
 * regardless of the transport's chunk size. */
#define SC_SESSION_CHUNK_BYTES (64u * 1024u)

typedef struct sc_sessions sc_sessions;

typedef struct {
    uint32_t max_sessions;    /* 0 => SC_SESSION_DEFAULT_MAX_SESSIONS */
    size_t max_index_bytes;   /* 0 => SC_SESSION_DEFAULT_MAX_INDEX_BYTES */
    int64_t ttl_ms;           /* <= 0 => SC_SESSION_DEFAULT_TTL_MS */
    /* Injectable clock for TTL tests; NULL uses CLOCK_MONOTONIC milliseconds.
     * Must be safe to call from arbitrary threads. */
    int64_t (*now_ms)(void *ctx);
    void *now_ctx;
} sc_session_config;

sc_sessions *sc_sessions_create(const sc_session_config *config);
void sc_sessions_destroy(sc_sessions *sessions);

/* Host contract Prepared response fields (docs/soundcloud.md):
 * quality is the selected upstream preset (for example aac_160k). */
typedef struct {
    char session[SC_SESSION_ID_LEN + 1];
    char quality[SC_TRANSCODING_PRESET_MAX];
    size_t part_count;
    int64_t duration_ms;
    bool has_init;
} sc_prepared_session;

typedef struct {
    size_t count;
    size_t index_bytes; /* part_count * sizeof(sc_hls_part) across sessions */
} sc_session_stats;

typedef enum {
    SC_SESSION_OK = 0,
    SC_SESSION_ERR_BAD_REQUEST,      /* malformed index/arguments (400) */
    SC_SESSION_ERR_NOT_FOUND,        /* unknown/expired local session (404) */
    SC_SESSION_ERR_EXPIRED,          /* upstream rejected signed URL (410) */
    SC_SESSION_ERR_RATE_LIMITED,     /* upstream 429 (429 + retryAfterSec) */
    SC_SESSION_ERR_UPSTREAM_ERROR,   /* status/HLS/oversized/range mismatch (502) */
    SC_SESSION_ERR_UNAVAILABLE,      /* transport/DNS/TLS/timeout/5xx (503) */
    SC_SESSION_ERR_ABORTED,          /* client sink aborted; no response should be completed */
    SC_SESSION_ERR_NO_MEMORY,
} sc_session_result;

/* Stable contract tokens: ok, bad_request, session_not_found, session_expired,
 * rate_limited, upstream_error, upstream_unavailable, aborted. */
const char *sc_session_result_name(sc_session_result result);
const char *sc_session_error_code(sc_session_result result);
/* Contract HTTP status: 400/404/410/429/502/503, or 0 for aborted. */
int sc_session_error_http_status(sc_session_result result);

typedef struct {
    int upstream_status; /* last upstream HTTP status, 0 when none */
    long retry_after;    /* Retry-After seconds when the upstream sent one */
} sc_session_status;

/* Fetches the signed HLS playlist from prepared->transcoding.playlist_url
 * through sc_http_get (one master hop handled via SC_HLS_NEED_VARIANT),
 * parses it with sc_hls_parse_playlist using prepared->track.duration_ms as
 * the expected duration, fills prepared->transcoding.has_init_known/has_init,
 * and stores the index in RAM under a fresh unpredictable session id.
 *
 * Returns SC_API_OK and fills *out on success. Playlist fetch failures map to
 * the contract codes (404 -> not_found, 429 -> rate_limited, transport/5xx ->
 * upstream_unavailable, malformed HLS/other status -> upstream_error).
 * On failure *out is zeroed and no session is stored. */
sc_api_result sc_session_open(sc_sessions *sessions, const sc_http_transport *transport,
                              const char *root, sc_prepared_track *prepared,
                              sc_prepared_session *out, sc_api_status *status);

/* Combined /api/soundcloud/prepare path: sc_prepare_track(id) followed by
 * sc_session_open(). Returns the Prepared response fields in *out. */
sc_api_result sc_session_prepare(sc_sessions *sessions, const sc_http_transport *transport,
                                 const char *root, const char *id,
                                 sc_prepared_session *out, sc_api_status *status);

/* Streams one part to sink->write in chunks of at most SC_SESSION_CHUNK_BYTES
 * bytes without buffering the part. `index` is the decimal part index
 * (0 .. partCount-1). A malformed index returns SC_SESSION_ERR_BAD_REQUEST;
 * an unknown or expired session returns SC_SESSION_ERR_NOT_FOUND.
 *
 * BYTERANGE parts send a Range header and require 206 plus a matching
 * Content-Range and exact byte count; a 200 or mismatch is upstream_error.
 * Upstream 401/403/410 drops the session and returns SC_SESSION_ERR_EXPIRED.
 * A non-zero return from sink->write aborts the upstream transfer and returns
 * SC_SESSION_ERR_ABORTED; any upstream failure after bytes were sent still
 * returns a non-OK error, never success.
 *
 * The session entry is referenced during the network transfer, so a
 * concurrent close/eviction/expiry never frees the part being sent. */
sc_session_result sc_session_send_part(sc_sessions *sessions,
                                       const sc_http_transport *transport,
                                       const char *root,
                                       const char *session_id,
                                       const char *index,
                                       const sc_http_sink *sink,
                                       sc_session_status *status);

/* DELETE /api/soundcloud/session?session=<id>: removes the session (idempotent).
 * An active send keeps its own reference until it finishes. */
void sc_session_close(sc_sessions *sessions, const char *session_id);

/* Explicit lazy-expiry cleanup; returns the number of expired sessions removed.
 * Other operations (open/send/close/stats) also sweep expired entries. */
size_t sc_sessions_sweep(sc_sessions *sessions);

/* Reports current session count and index memory after sweeping expired
 * entries. */
void sc_sessions_stats(sc_sessions *sessions, sc_session_stats *out);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_HOST_SOUNDCLOUD_SESSION_H */
