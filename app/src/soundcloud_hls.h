#ifndef FIIO_HOST_SOUNDCLOUD_HLS_H
#define FIIO_HOST_SOUNDCLOUD_HLS_H

#include "soundcloud_http.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Bounded VOD HLS (fMP4/ADTS) playlist parser for SoundCloud playback.
 * sc_hls_parse_playlist is pure: it performs no network I/O and never copies
 * or re-encodes query strings. The caller fetches the playlist (and, when the
 * result is SC_HLS_NEED_VARIANT, the selected master variant) with
 * sc_http_get(). */

#define SC_HLS_MAX_BYTES (1024u * 1024u)
#define SC_HLS_MAX_LINE 4096u
#define SC_HLS_MAX_SEGMENTS 512u
#define SC_HLS_MAX_VARIANTS 32u
#define SC_HLS_MAX_URL SC_HTTP_MAX_URL

/* EXTINF sum vs durationMs tolerance: max(SC_HLS_DURATION_TOLERANCE_MIN_MS,
 * expected_ms / 50) (i.e. 2 percent, at least 1000 ms). */
#define SC_HLS_DURATION_TOLERANCE_MIN_MS 1000

typedef enum {
    SC_HLS_OK = 0,
    /* Not an error: the input was a master playlist and the selected AAC
     * variant URL is in out_index->variant_url. Fetch it and call again with
     * allow_master = false, using variant_url as playlist_url. */
    SC_HLS_NEED_VARIANT,
    SC_HLS_ERR_ARGUMENT,
    SC_HLS_ERR_TOO_LARGE,        /* playlist_len > SC_HLS_MAX_BYTES */
    SC_HLS_ERR_LINE_TOO_LONG,    /* line longer than SC_HLS_MAX_LINE */
    SC_HLS_ERR_MISSING_HEADER,   /* first line is not #EXTM3U */
    SC_HLS_ERR_SYNTAX,           /* malformed tag/attribute/nesting */
    SC_HLS_ERR_LIVE,             /* media playlist has no #EXT-X-ENDLIST */
    SC_HLS_ERR_ENCRYPTED,        /* #EXT-X-KEY / #EXT-X-SESSION-KEY */
    SC_HLS_ERR_DISCONTINUITY,    /* #EXT-X-DISCONTINUITY[-SEQUENCE] */
    SC_HLS_ERR_UNSUPPORTED_TAG,  /* #EXT-X-ID3, #EXT-X-GAP, ... */
    SC_HLS_ERR_DUPLICATE_INIT,   /* repeated identical #EXT-X-MAP */
    SC_HLS_ERR_INIT_CHANGED,     /* different/late init segment */
    SC_HLS_ERR_MISSING_INIT,     /* fMP4 segment without EXT-X-MAP */
    SC_HLS_ERR_CODEC_CHANGED,    /* ADTS/fMP4 mix or init/segment mismatch */
    SC_HLS_ERR_INVALID_RANGE,    /* zero length, overflow or bad inheritance */
    SC_HLS_ERR_EMPTY,            /* no media segments */
    SC_HLS_ERR_TOO_MANY_SEGMENTS,/* more than SC_HLS_MAX_SEGMENTS */
    SC_HLS_ERR_TOO_MANY_VARIANTS,
    SC_HLS_ERR_INVALID_URL,      /* URL syntax/base playlist URL invalid */
    SC_HLS_ERR_FORBIDDEN_URL,    /* fails PLAYBACK allowlist/HTTPS policy */
    SC_HLS_ERR_MASTER_NESTED,    /* master->master recursion */
    SC_HLS_ERR_NO_VARIANT,       /* master has no supported AAC variant */
    SC_HLS_ERR_DURATION_SHORT,   /* EXTINF sum below durationMs - tolerance */
    SC_HLS_ERR_DURATION_LONG,    /* EXTINF sum above durationMs + tolerance */
    SC_HLS_ERR_NO_MEMORY,
} sc_hls_result;

/* Stable lowercase token for logs/tests ("ok", "need_variant", ...). */
const char *sc_hls_result_name(sc_hls_result result);

typedef struct {
    /* base URL of the playlist text (used for relative URI resolution);
     * must pass the PLAYBACK allowlist. */
    bool allow_test_hosts;
    /* One master hop is allowed when true. A second master playlist returns
     * SC_HLS_ERR_MASTER_NESTED. */
    bool allow_master;
    /* Full track duration in ms; 0 disables the EXTINF sum check. */
    int64_t expected_duration_ms;
} sc_hls_parse_options;

/* One ordered part of the playback index. When has_init is true, parts[0] is
 * the init segment (duration_s == 0). Media segments follow in playlist order.
 * range_length == 0 means the whole resource (has_byterange is false). */
typedef struct {
    char url[SC_HLS_MAX_URL];
    uint64_t range_offset;
    uint64_t range_length;
    bool has_byterange;
    bool is_init;
    double duration_s;
} sc_hls_part;

/* Bounded parsed index. Released with sc_hls_index_free(). On any error the
 * index is zeroed: callers never see a partial or silently truncated list. */
typedef struct {
    sc_hls_part *parts;
    size_t count;        /* init part (if any) + media segments */
    size_t media_count;  /* media segments only */
    bool has_init;
    double total_duration_s;
    /* Set only with SC_HLS_NEED_VARIANT; resolved, validated signed URL. */
    char variant_url[SC_HLS_MAX_URL];
} sc_hls_index;

void sc_hls_index_free(sc_hls_index *index);

/* Parses a VOD HLS media playlist (fMP4 with one EXT-X-MAP or ADTS without
 * init) or one master layer selecting the highest-bandwidth non-video AAC
 * (mp4a.40.2) variant.
 *
 * Segments and init URLs may be absolute or relative (resolved against
 * playlist_url); signed query strings are preserved byte-for-byte. Every URL
 * is validated with sc_http_validate_url(SC_HTTP_PURPOSE_PLAYBACK,
 * options->allow_test_hosts). Supported: EXT-X-MEDIA-SEQUENCE,
 * EXT-X-TARGETDURATION, EXT-X-PLAYLIST-TYPE, EXTINF, EXT-X-BYTERANGE (with
 * RFC 8216 offset inheritance from the immediately previous segment),
 * EXT-X-MAP (optional BYTERANGE), EXT-X-ENDLIST. Rejected: missing ENDLIST,
 * encryption, discontinuity, duplicate/changed init, fMP4 without init,
 * mixed ADTS/fMP4, bad/overflowing ranges, empty/oversized playlists,
 * disallowed URLs and EXTINF sums outside the documented tolerance of
 * expected_duration_ms. */
sc_hls_result sc_hls_parse_playlist(const char *playlist_url,
                                    const char *playlist, size_t playlist_len,
                                    const sc_hls_parse_options *options,
                                    sc_hls_index *out_index);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_HOST_SOUNDCLOUD_HLS_H */
