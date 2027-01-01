#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "soundcloud_hls.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

typedef enum {
    HLS_MEDIA_KIND_NONE = 0,
    HLS_MEDIA_KIND_FMP4,
    HLS_MEDIA_KIND_ADTS,
    HLS_MEDIA_KIND_PLAYLIST,
} hls_media_kind;

const char *sc_hls_result_name(sc_hls_result result)
{
    switch (result) {
    case SC_HLS_OK:
        return "ok";
    case SC_HLS_NEED_VARIANT:
        return "need_variant";
    case SC_HLS_ERR_ARGUMENT:
        return "argument";
    case SC_HLS_ERR_TOO_LARGE:
        return "playlist_too_large";
    case SC_HLS_ERR_LINE_TOO_LONG:
        return "line_too_long";
    case SC_HLS_ERR_MISSING_HEADER:
        return "missing_header";
    case SC_HLS_ERR_SYNTAX:
        return "syntax";
    case SC_HLS_ERR_LIVE:
        return "live_without_endlist";
    case SC_HLS_ERR_ENCRYPTED:
        return "encrypted";
    case SC_HLS_ERR_DISCONTINUITY:
        return "discontinuity";
    case SC_HLS_ERR_UNSUPPORTED_TAG:
        return "unsupported_tag";
    case SC_HLS_ERR_DUPLICATE_INIT:
        return "duplicate_init";
    case SC_HLS_ERR_INIT_CHANGED:
        return "init_changed";
    case SC_HLS_ERR_MISSING_INIT:
        return "missing_init";
    case SC_HLS_ERR_CODEC_CHANGED:
        return "codec_changed";
    case SC_HLS_ERR_INVALID_RANGE:
        return "invalid_range";
    case SC_HLS_ERR_EMPTY:
        return "empty_playlist";
    case SC_HLS_ERR_TOO_MANY_SEGMENTS:
        return "too_many_segments";
    case SC_HLS_ERR_TOO_MANY_VARIANTS:
        return "too_many_variants";
    case SC_HLS_ERR_INVALID_URL:
        return "invalid_url";
    case SC_HLS_ERR_FORBIDDEN_URL:
        return "forbidden_url";
    case SC_HLS_ERR_MASTER_NESTED:
        return "master_nested";
    case SC_HLS_ERR_NO_VARIANT:
        return "no_aac_variant";
    case SC_HLS_ERR_DURATION_SHORT:
        return "duration_short";
    case SC_HLS_ERR_DURATION_LONG:
        return "duration_long";
    case SC_HLS_ERR_NO_MEMORY:
        return "no_memory";
    }
    return "unknown";
}

void sc_hls_index_free(sc_hls_index *index)
{
    if (!index)
        return;
    free(index->parts);
    memset(index, 0, sizeof(*index));
}

static bool has_prefix(const char *text, const char *prefix)
{
    return strncmp(text, prefix, strlen(prefix)) == 0;
}

static bool has_suffix(const char *text, const char *suffix)
{
    size_t text_len = strlen(text);
    size_t suffix_len = strlen(suffix);
    return text_len >= suffix_len && !strcmp(text + text_len - suffix_len, suffix);
}

static bool tag_is(const char *line, size_t len, const char *tag)
{
    size_t tag_len = strlen(tag);
    if (len < tag_len || memcmp(line, tag, tag_len) != 0)
        return false;
    return len == tag_len || line[tag_len] == ':';
}

static bool tag_is_exact(const char *line, size_t len, const char *tag)
{
    size_t tag_len = strlen(tag);
    return len == tag_len && memcmp(line, tag, tag_len) == 0;
}

static bool contains_ci(const char *text, const char *needle)
{
    size_t needle_len = strlen(needle);
    size_t text_len = strlen(text);
    if (needle_len == 0 || needle_len > text_len)
        return false;
    for (size_t i = 0; i + needle_len <= text_len; ++i) {
        size_t j = 0;
        while (j < needle_len &&
               tolower((unsigned char)text[i + j]) ==
                   tolower((unsigned char)needle[j]))
            j++;
        if (j == needle_len)
            return true;
    }
    return false;
}

/* ------------------------------------------------------------------ */
/* Line iteration and basic field parsers                               */
/* ------------------------------------------------------------------ */

/* Copies the next line (CR stripped) and advances *cursor. Returns false at
 * end of input. A line longer than SC_HLS_MAX_LINE sets *too_long. */
static bool next_line(const char *text, size_t len, size_t *cursor,
                      char out[SC_HLS_MAX_LINE + 1], size_t *out_len,
                      bool *too_long)
{
    if (*cursor >= len)
        return false;
    size_t start = *cursor;
    size_t end = start;
    while (end < len && text[end] != '\n')
        end++;
    size_t line_len = end - start;
    if (line_len && text[start + line_len - 1] == '\r')
        line_len--;
    if (line_len > SC_HLS_MAX_LINE) {
        *too_long = true;
        *out_len = 0;
        out[0] = '\0';
    } else {
        *too_long = false;
        memcpy(out, text + start, line_len);
        out[line_len] = '\0';
        *out_len = line_len;
    }
    *cursor = end < len ? end + 1 : end;
    return true;
}

static bool parse_u64(const char *text, size_t len, uint64_t *out)
{
    if (len == 0)
        return false;
    uint64_t value = 0;
    for (size_t i = 0; i < len; ++i) {
        if (text[i] < '0' || text[i] > '9')
            return false;
        unsigned digit = (unsigned)(text[i] - '0');
        if (value > (UINT64_MAX - digit) / 10)
            return false;
        value = value * 10 + digit;
    }
    *out = value;
    return true;
}

/* Parses a non-negative EXTINF duration (digits with optional fraction). */
static bool parse_extinf_duration(const char *text, size_t len, double *out)
{
    if (len == 0)
        return false;
    size_t i = 0;
    bool any_digit = false;
    double value = 0.0;
    while (i < len && text[i] >= '0' && text[i] <= '9') {
        any_digit = true;
        value = value * 10.0 + (double)(text[i] - '0');
        i++;
    }
    if (i < len && text[i] == '.') {
        i++;
        double scale = 0.1;
        while (i < len && text[i] >= '0' && text[i] <= '9') {
            any_digit = true;
            value += (double)(text[i] - '0') * scale;
            scale *= 0.1;
            i++;
        }
    }
    if (!any_digit || i != len || !(value > 0.0) || value > 1e9)
        return false;
    *out = value;
    return true;
}

/* Parses n[@o]. When allow_zero_offset is true (EXT-X-MAP BYTERANGE) an
 * omitted offset means 0; otherwise the offset is inherited from the previous
 * segment range when absent. */
static bool parse_range_spec(const char *text, size_t len, bool allow_zero_offset,
                             bool have_prev, uint64_t prev_off, uint64_t prev_len,
                             uint64_t *out_len, uint64_t *out_off)
{
    const char *at = NULL;
    for (size_t i = 0; i < len; ++i) {
        if (text[i] == '@') {
            if (at)
                return false;
            at = text + i;
        }
    }
    size_t len_digits = at ? (size_t)(at - text) : len;
    uint64_t range_len = 0;
    if (!parse_u64(text, len_digits, &range_len) || range_len == 0)
        return false;
    uint64_t offset = 0;
    if (at) {
        if (!parse_u64(at + 1, len - len_digits - 1, &offset))
            return false;
    } else if (allow_zero_offset) {
        offset = 0;
    } else {
        if (!have_prev)
            return false;
        if (prev_len > UINT64_MAX - prev_off)
            return false;
        offset = prev_off + prev_len;
    }
    if (range_len > UINT64_MAX - offset)
        return false;
    *out_len = range_len;
    *out_off = offset;
    return true;
}

/* Next attribute of a quoted HLS attribute list.
 * Returns 1 for an attribute, 0 at end, -1 for malformed input. */
static int next_attr(const char **cursor, char *name, size_t name_size,
                     char *value, size_t value_size)
{
    const char *p = *cursor;
    while (*p == ' ' || *p == '\t')
        p++;
    if (!*p)
        return 0;
    const char *name_start = p;
    while ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
           (*p >= '0' && *p <= '9') || *p == '-' || *p == '_')
        p++;
    size_t name_len = (size_t)(p - name_start);
    if (name_len == 0 || name_len >= name_size)
        return -1;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != '=')
        return -1;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    const char *val_start = NULL;
    size_t val_len = 0;
    if (*p == '"') {
        p++;
        val_start = p;
        while (*p && *p != '"')
            p++;
        if (*p != '"')
            return -1;
        val_len = (size_t)(p - val_start);
        p++;
        while (*p == ' ' || *p == '\t')
            p++;
        if (*p && *p != ',')
            return -1;
    } else {
        val_start = p;
        while (*p && *p != ',')
            p++;
        val_len = (size_t)(p - val_start);
        while (val_len > 0 &&
               (val_start[val_len - 1] == ' ' || val_start[val_len - 1] == '\t'))
            val_len--;
    }
    if (val_len >= value_size)
        return -1;
    memcpy(name, name_start, name_len);
    name[name_len] = '\0';
    memcpy(value, val_start, val_len);
    value[val_len] = '\0';
    if (*p == ',')
        p++;
    *cursor = p;
    return 1;
}

/* ------------------------------------------------------------------ */
/* URL resolution and validation                                        */
/* ------------------------------------------------------------------ */

static sc_hls_result map_http_url_error(sc_http_result res)
{
    if (res == SC_HTTP_OK)
        return SC_HLS_OK;
    if (res == SC_HTTP_ERR_INVALID_URL || res == SC_HTTP_ERR_ARGUMENT)
        return SC_HLS_ERR_INVALID_URL;
    return SC_HLS_ERR_FORBIDDEN_URL;
}

static hls_media_kind classify_url_path(const char *url)
{
    const char *authority = url + strlen("https://");
    const char *path = strchr(authority, '/');
    if (!path)
        return HLS_MEDIA_KIND_NONE;
    const char *query = strchr(path, '?');
    size_t path_len = query ? (size_t)(query - path) : strlen(path);
    char buf[SC_HLS_MAX_URL];
    if (path_len >= sizeof(buf))
        return HLS_MEDIA_KIND_NONE;
    memcpy(buf, path, path_len);
    buf[path_len] = '\0';
    if (has_suffix(buf, ".m3u8"))
        return HLS_MEDIA_KIND_PLAYLIST;
    if (has_suffix(buf, ".mp4") || has_suffix(buf, ".m4s"))
        return HLS_MEDIA_KIND_FMP4;
    if (has_suffix(buf, ".aac"))
        return HLS_MEDIA_KIND_ADTS;
    return HLS_MEDIA_KIND_NONE;
}

/* Resolves ref against base without normalizing dot-segments or re-encoding
 * any query byte, then validates the result against the PLAYBACK allowlist. */
static sc_hls_result resolve_and_validate_url(const char *base, const char *ref,
                                              size_t ref_len, bool allow_test_hosts,
                                              char out[SC_HLS_MAX_URL],
                                              hls_media_kind *out_kind)
{
    if (ref_len == 0 || ref_len >= SC_HLS_MAX_URL)
        return SC_HLS_ERR_INVALID_URL;
    char ref_buf[SC_HLS_MAX_URL];
    memcpy(ref_buf, ref, ref_len);
    ref_buf[ref_len] = '\0';
    for (size_t i = 0; i < ref_len; ++i) {
        unsigned char c = (unsigned char)ref_buf[i];
        if (c <= 0x20 || c >= 0x7f)
            return SC_HLS_ERR_INVALID_URL;
    }

    int written = -1;
    const char *scheme = strstr(ref_buf, "://");
    if (scheme) {
        written = snprintf(out, SC_HLS_MAX_URL, "%s", ref_buf);
    } else if (ref_buf[0] == '/' && ref_buf[1] == '/') {
        written = snprintf(out, SC_HLS_MAX_URL, "https:%s", ref_buf);
    } else {
        const char *after_scheme = base + strlen("https://");
        const char *authority_end = after_scheme;
        while (*authority_end && *authority_end != '/' && *authority_end != '?')
            authority_end++;
        size_t origin_len = (size_t)(authority_end - base);
        if (ref_buf[0] == '/') {
            written = snprintf(out, SC_HLS_MAX_URL, "%.*s%s", (int)origin_len, base,
                               ref_buf);
        } else if (ref_buf[0] == '?') {
            const char *query = strchr(base, '?');
            size_t base_len = query ? (size_t)(query - base) : strlen(base);
            if (base_len + ref_len >= SC_HLS_MAX_URL)
                return SC_HLS_ERR_INVALID_URL;
            memcpy(out, base, base_len);
            memcpy(out + base_len, ref_buf, ref_len + 1);
            written = (int)(base_len + ref_len);
        } else {
            const char *base_query = strchr(base, '?');
            size_t base_len = base_query ? (size_t)(base_query - base) : strlen(base);
            size_t dir_len = base_len;
            while (dir_len > origin_len && base[dir_len - 1] != '/')
                dir_len--;
            if (base_len == origin_len || base[origin_len] != '/') {
                if (origin_len + 1 + ref_len >= SC_HLS_MAX_URL)
                    return SC_HLS_ERR_INVALID_URL;
                memcpy(out, base, origin_len);
                out[origin_len] = '/';
                memcpy(out + origin_len + 1, ref_buf, ref_len + 1);
            } else {
                if (dir_len + ref_len >= SC_HLS_MAX_URL)
                    return SC_HLS_ERR_INVALID_URL;
                memcpy(out, base, dir_len);
                memcpy(out + dir_len, ref_buf, ref_len + 1);
            }
            written = (int)strlen(out);
        }
    }
    if (written < 0 || written >= (int)SC_HLS_MAX_URL)
        return SC_HLS_ERR_INVALID_URL;

    sc_http_result hr =
        sc_http_validate_url(out, SC_HTTP_PURPOSE_PLAYBACK, allow_test_hosts);
    sc_hls_result mapped = map_http_url_error(hr);
    if (mapped != SC_HLS_OK) {
        out[0] = '\0';
        return mapped;
    }
    *out_kind = classify_url_path(out);
    return SC_HLS_OK;
}

/* ------------------------------------------------------------------ */
/* Part index growth                                                    */
/* ------------------------------------------------------------------ */

static sc_hls_result append_part(sc_hls_index *index, size_t *capacity,
                                 const sc_hls_part *part)
{
    if (index->count >= SC_HLS_MAX_SEGMENTS + 1)
        return SC_HLS_ERR_TOO_MANY_SEGMENTS;
    if (index->count == *capacity) {
        size_t new_capacity = *capacity ? *capacity * 2 : 16;
        if (new_capacity > SC_HLS_MAX_SEGMENTS + 1)
            new_capacity = SC_HLS_MAX_SEGMENTS + 1;
        sc_hls_part *grown = realloc(index->parts, new_capacity * sizeof(*grown));
        if (!grown)
            return SC_HLS_ERR_NO_MEMORY;
        index->parts = grown;
        *capacity = new_capacity;
    }
    index->parts[index->count++] = *part;
    return SC_HLS_OK;
}

/* ------------------------------------------------------------------ */
/* Tag-level rejection shared by master and media playlists             */
/* ------------------------------------------------------------------ */

static sc_hls_result forbidden_tag_result(const char *line, size_t len)
{
    if (tag_is(line, len, "#EXT-X-KEY") || tag_is(line, len, "#EXT-X-SESSION-KEY"))
        return SC_HLS_ERR_ENCRYPTED;
    if (tag_is(line, len, "#EXT-X-DISCONTINUITY") ||
        tag_is(line, len, "#EXT-X-DISCONTINUITY-SEQUENCE"))
        return SC_HLS_ERR_DISCONTINUITY;
    if (tag_is(line, len, "#EXT-X-ID3") || tag_is(line, len, "#EXT-X-GAP"))
        return SC_HLS_ERR_UNSUPPORTED_TAG;
    return SC_HLS_OK;
}

static sc_hls_result check_header(const char *line, size_t line_len)
{
    return tag_is_exact(line, line_len, "#EXTM3U") ? SC_HLS_OK
                                                    : SC_HLS_ERR_MISSING_HEADER;
}

/* ------------------------------------------------------------------ */
/* Master playlist                                                      */
/* ------------------------------------------------------------------ */

static sc_hls_result parse_master_playlist(const char *playlist_url,
                                           const char *text, size_t len,
                                           const sc_hls_parse_options *options,
                                           sc_hls_index *out)
{
    size_t cursor = 0;
    char line[SC_HLS_MAX_LINE + 1];
    size_t line_len = 0;
    bool too_long = false;
    bool have_best = false;
    uint64_t best_bandwidth = 0;
    char best_url[SC_HLS_MAX_URL];
    best_url[0] = '\0';
    size_t variant_count = 0;
    bool pending = false;
    bool pending_codec_ok = false;
    bool pending_video = false;
    uint64_t pending_bandwidth = 0;

    next_line(text, len, &cursor, line, &line_len, &too_long); /* #EXTM3U */
    {
        sc_hls_result res = check_header(line, line_len);
        if (res != SC_HLS_OK)
            return res;
    }
    while (next_line(text, len, &cursor, line, &line_len, &too_long)) {
        if (too_long)
            return SC_HLS_ERR_LINE_TOO_LONG;
        if (line_len == 0)
            continue;
        if (line[0] == '#') {
            sc_hls_result tag_res = forbidden_tag_result(line, line_len);
            if (tag_res != SC_HLS_OK)
                return tag_res;
            if (has_prefix(line, "#EXT-X-STREAM-INF:")) {
                if (pending)
                    return SC_HLS_ERR_SYNTAX;
                const char *attrs = line + strlen("#EXT-X-STREAM-INF:");
                bool have_bw = false;
                bool codec_ok = true;
                bool video = false;

                for (;;) {
                    char name[64];
                    char value[SC_HLS_MAX_URL];
                    int got = next_attr(&attrs, name, sizeof(name), value,
                                        sizeof(value));
                    if (got < 0)
                        return SC_HLS_ERR_SYNTAX;
                    if (got == 0)
                        break;
                    if (!strcmp(name, "BANDWIDTH")) {
                        uint64_t bw = 0;
                        if (!parse_u64(value, strlen(value), &bw) || bw == 0)
                            return SC_HLS_ERR_SYNTAX;
                        pending_bandwidth = bw;
                        have_bw = true;
                    } else if (!strcmp(name, "CODECS")) {
                        codec_ok = contains_ci(value, "mp4a.40.2");
                    } else if (!strcmp(name, "RESOLUTION") ||
                               !strcmp(name, "VIDEO") ||
                               !strcmp(name, "FRAME-RATE")) {
                        video = true;
                    }
                }
                if (!have_bw)
                    return SC_HLS_ERR_SYNTAX;
                pending = true;
                pending_codec_ok = codec_ok;
                pending_video = video;
                continue;
            }
            if (pending && has_prefix(line, "#EXT"))
                return SC_HLS_ERR_SYNTAX;
            if (tag_is_exact(line, line_len, "#EXT-X-ENDLIST"))
                return SC_HLS_ERR_SYNTAX;
            continue;
        }
        if (!pending)
            return SC_HLS_ERR_SYNTAX;
        char resolved[SC_HLS_MAX_URL];
        hls_media_kind kind = HLS_MEDIA_KIND_NONE;
        sc_hls_result res =
            resolve_and_validate_url(playlist_url, line, line_len,
                                     options->allow_test_hosts, resolved, &kind);
        if (res != SC_HLS_OK)
            return res;
        if (kind != HLS_MEDIA_KIND_PLAYLIST)
            return SC_HLS_ERR_INVALID_URL;
        variant_count++;
        if (variant_count > SC_HLS_MAX_VARIANTS)
            return SC_HLS_ERR_TOO_MANY_VARIANTS;
        if (pending_codec_ok && !pending_video &&
            (!have_best || pending_bandwidth > best_bandwidth)) {
            memcpy(best_url, resolved, strlen(resolved) + 1);
            best_bandwidth = pending_bandwidth;
            have_best = true;
        }
        pending = false;
    }
    if (too_long)
        return SC_HLS_ERR_LINE_TOO_LONG;
    if (pending)
        return SC_HLS_ERR_SYNTAX;
    if (!have_best)
        return SC_HLS_ERR_NO_VARIANT;
    memcpy(out->variant_url, best_url, strlen(best_url) + 1);
    return SC_HLS_NEED_VARIANT;
}

/* ------------------------------------------------------------------ */
/* Media playlist                                                       */
/* ------------------------------------------------------------------ */

static sc_hls_result parse_media_playlist(const char *playlist_url,
                                          const char *text, size_t len,
                                          const sc_hls_parse_options *options,
                                          sc_hls_index *out)
{
    size_t cursor = 0;
    char line[SC_HLS_MAX_LINE + 1];
    size_t line_len = 0;
    bool too_long = false;
    size_t capacity = 0;

    bool have_endlist = false;
    bool have_extinf = false;
    double pending_duration = 0.0;
    bool have_pending_range = false;
    uint64_t pending_range_len = 0;
    uint64_t pending_range_off = 0;
    bool have_prev_range = false;
    uint64_t prev_range_len = 0;
    uint64_t prev_range_off = 0;
    bool have_map = false;
    char map_url[SC_HLS_MAX_URL];
    bool map_has_range = false;
    uint64_t map_range_len = 0;
    uint64_t map_range_off = 0;
    bool have_segment_kind = false;
    bool segment_is_fmp4 = false;

    next_line(text, len, &cursor, line, &line_len, &too_long); /* #EXTM3U */
    {
        sc_hls_result res = check_header(line, line_len);
        if (res != SC_HLS_OK)
            return res;
    }
    while (next_line(text, len, &cursor, line, &line_len, &too_long)) {
        if (too_long)
            return SC_HLS_ERR_LINE_TOO_LONG;
        if (line_len == 0)
            continue;
        if (line[0] != '#') {
            if (have_endlist)
                return SC_HLS_ERR_SYNTAX;
            if (!have_extinf)
                return SC_HLS_ERR_SYNTAX;
            char resolved[SC_HLS_MAX_URL];
            hls_media_kind kind = HLS_MEDIA_KIND_NONE;
            sc_hls_result res =
                resolve_and_validate_url(playlist_url, line, line_len,
                                         options->allow_test_hosts, resolved, &kind);
            if (res != SC_HLS_OK)
                return res;
            if (kind == HLS_MEDIA_KIND_PLAYLIST || kind == HLS_MEDIA_KIND_NONE)
                return SC_HLS_ERR_INVALID_URL;
            bool is_fmp4 = kind == HLS_MEDIA_KIND_FMP4;
            if (have_segment_kind && segment_is_fmp4 != is_fmp4)
                return SC_HLS_ERR_CODEC_CHANGED;
            if (have_map && !is_fmp4)
                return SC_HLS_ERR_CODEC_CHANGED;
            if (!have_map && is_fmp4)
                return SC_HLS_ERR_MISSING_INIT;
            if (out->media_count >= SC_HLS_MAX_SEGMENTS)
                return SC_HLS_ERR_TOO_MANY_SEGMENTS;
            sc_hls_part part;
            memset(&part, 0, sizeof(part));
            memcpy(part.url, resolved, strlen(resolved) + 1);
            part.duration_s = pending_duration;
            part.has_byterange = have_pending_range;
            part.range_offset = pending_range_off;
            part.range_length = pending_range_len;
            part.is_init = false;
            res = append_part(out, &capacity, &part);
            if (res != SC_HLS_OK)
                return res;
            out->media_count++;
            out->total_duration_s += pending_duration;
            if (have_pending_range) {
                have_prev_range = true;
                prev_range_len = pending_range_len;
                prev_range_off = pending_range_off;
            } else {
                have_prev_range = false;
            }
            have_segment_kind = true;
            segment_is_fmp4 = is_fmp4;
            have_extinf = false;
            have_pending_range = false;
            continue;
        }
        if (!has_prefix(line, "#EXT"))
            continue; /* ordinary M3U comment */
        sc_hls_result tag_res = forbidden_tag_result(line, line_len);
        if (tag_res != SC_HLS_OK)
            return tag_res;
        if (tag_is_exact(line, line_len, "#EXT-X-ENDLIST")) {
            if (have_endlist)
                return SC_HLS_ERR_SYNTAX;
            have_endlist = true;
            continue;
        }
        if (has_prefix(line, "#EXTINF:")) {
            if (have_extinf || have_endlist)
                return SC_HLS_ERR_SYNTAX;
            const char *rest = line + strlen("#EXTINF:");
            const char *comma = strchr(rest, ',');
            if (!comma)
                return SC_HLS_ERR_SYNTAX;
            if (!parse_extinf_duration(rest, (size_t)(comma - rest),
                                       &pending_duration))
                return SC_HLS_ERR_SYNTAX;
            have_extinf = true;
            continue;
        }
        if (has_prefix(line, "#EXT-X-BYTERANGE:")) {
            if (have_endlist || have_pending_range)
                return SC_HLS_ERR_SYNTAX;
            const char *rest = line + strlen("#EXT-X-BYTERANGE:");
            if (!parse_range_spec(rest, strlen(rest), false, have_prev_range,
                                  prev_range_off, prev_range_len,
                                  &pending_range_len, &pending_range_off))
                return SC_HLS_ERR_INVALID_RANGE;
            have_pending_range = true;
            continue;
        }
        if (has_prefix(line, "#EXT-X-MAP:")) {
            if (have_endlist)
                return SC_HLS_ERR_SYNTAX;
            const char *attrs = line + strlen("#EXT-X-MAP:");
            char uri[SC_HLS_MAX_URL];
            char range_text[128];
            bool have_uri = false;
            bool have_range = false;
            uri[0] = '\0';
            range_text[0] = '\0';
            for (;;) {
                char name[64];
                char value[SC_HLS_MAX_URL];
                int got = next_attr(&attrs, name, sizeof(name), value, sizeof(value));
                if (got < 0)
                    return SC_HLS_ERR_SYNTAX;
                if (got == 0)
                    break;
                if (!strcmp(name, "URI")) {
                    if (have_uri || !value[0])
                        return SC_HLS_ERR_SYNTAX;
                    if (strlen(value) >= sizeof(uri))
                        return SC_HLS_ERR_INVALID_URL;
                    memcpy(uri, value, strlen(value) + 1);
                    have_uri = true;
                } else if (!strcmp(name, "BYTERANGE")) {
                    if (have_range || !value[0] ||
                        strlen(value) >= sizeof(range_text))
                        return SC_HLS_ERR_SYNTAX;
                    memcpy(range_text, value, strlen(value) + 1);
                    have_range = true;
                }
            }
            if (!have_uri)
                return SC_HLS_ERR_SYNTAX;
            char resolved[SC_HLS_MAX_URL];
            hls_media_kind kind = HLS_MEDIA_KIND_NONE;
            sc_hls_result res =
                resolve_and_validate_url(playlist_url, uri, strlen(uri),
                                         options->allow_test_hosts, resolved, &kind);
            if (res != SC_HLS_OK)
                return res;
            if (kind == HLS_MEDIA_KIND_PLAYLIST || kind == HLS_MEDIA_KIND_NONE)
                return SC_HLS_ERR_INVALID_URL;
            if (kind != HLS_MEDIA_KIND_FMP4)
                return SC_HLS_ERR_CODEC_CHANGED;
            bool has_range = false;
            uint64_t range_len = 0;
            uint64_t range_off = 0;
            if (have_range) {
                if (!parse_range_spec(range_text, strlen(range_text), true, false, 0,
                                      0, &range_len, &range_off))
                    return SC_HLS_ERR_INVALID_RANGE;
                has_range = true;
            }
            if (out->media_count > 0 || have_segment_kind)
                return SC_HLS_ERR_INIT_CHANGED;
            if (have_map) {
                if (!strcmp(map_url, resolved) && map_has_range == has_range &&
                    map_range_len == range_len && map_range_off == range_off)
                    return SC_HLS_ERR_DUPLICATE_INIT;
                return SC_HLS_ERR_INIT_CHANGED;
            }
            have_map = true;
            memcpy(map_url, resolved, strlen(resolved) + 1);
            map_has_range = has_range;
            map_range_len = range_len;
            map_range_off = range_off;
            sc_hls_part part;
            memset(&part, 0, sizeof(part));
            memcpy(part.url, resolved, strlen(resolved) + 1);
            part.has_byterange = has_range;
            part.range_offset = range_off;
            part.range_length = range_len;
            part.duration_s = 0.0;
            part.is_init = true;
            res = append_part(out, &capacity, &part);
            if (res != SC_HLS_OK)
                return res;
            out->has_init = true;
            continue;
        }
        if (has_prefix(line, "#EXT-X-MEDIA-SEQUENCE:")) {
            uint64_t value = 0;
            if (!parse_u64(line + strlen("#EXT-X-MEDIA-SEQUENCE:"),
                           line_len - strlen("#EXT-X-MEDIA-SEQUENCE:"), &value))
                return SC_HLS_ERR_SYNTAX;
            continue;
        }
        if (has_prefix(line, "#EXT-X-TARGETDURATION:")) {
            uint64_t value = 0;
            if (!parse_u64(line + strlen("#EXT-X-TARGETDURATION:"),
                           line_len - strlen("#EXT-X-TARGETDURATION:"), &value) ||
                value == 0)
                return SC_HLS_ERR_SYNTAX;
            continue;
        }
        if (has_prefix(line, "#EXT-X-VERSION:")) {
            uint64_t value = 0;
            if (!parse_u64(line + strlen("#EXT-X-VERSION:"),
                           line_len - strlen("#EXT-X-VERSION:"), &value) ||
                value == 0)
                return SC_HLS_ERR_SYNTAX;
            continue;
        }
        if (has_prefix(line, "#EXT-X-PLAYLIST-TYPE:")) {
            const char *value = line + strlen("#EXT-X-PLAYLIST-TYPE:");
            if (strcmp(value, "VOD") != 0 && strcmp(value, "EVENT") != 0)
                return SC_HLS_ERR_SYNTAX;
            continue;
        }
        if (has_prefix(line, "#EXT-X-STREAM-INF"))
            return SC_HLS_ERR_SYNTAX;
        /* Other unknown EXT tags are ignored per HLS forward compatibility. */
    }
    if (too_long)
        return SC_HLS_ERR_LINE_TOO_LONG;
    if (!have_endlist)
        return SC_HLS_ERR_LIVE;
    if (have_extinf || have_pending_range)
        return SC_HLS_ERR_SYNTAX;
    if (out->media_count == 0)
        return SC_HLS_ERR_EMPTY;

    if (options->expected_duration_ms > 0) {
        double expected_ms = (double)options->expected_duration_ms;
        double tolerance_ms = expected_ms / 50.0;
        if (tolerance_ms < SC_HLS_DURATION_TOLERANCE_MIN_MS)
            tolerance_ms = SC_HLS_DURATION_TOLERANCE_MIN_MS;
        double sum_ms = out->total_duration_s * 1000.0;
        if (sum_ms + tolerance_ms < expected_ms)
            return SC_HLS_ERR_DURATION_SHORT;
        if (sum_ms > expected_ms + tolerance_ms)
            return SC_HLS_ERR_DURATION_LONG;
    }
    return SC_HLS_OK;
}

/* ------------------------------------------------------------------ */
/* Public entry point                                                   */
/* ------------------------------------------------------------------ */

sc_hls_result sc_hls_parse_playlist(const char *playlist_url,
                                    const char *playlist, size_t playlist_len,
                                    const sc_hls_parse_options *options,
                                    sc_hls_index *out_index)
{
    if (!out_index)
        return SC_HLS_ERR_ARGUMENT;
    memset(out_index, 0, sizeof(*out_index));
    if (!playlist_url || !playlist || !options || options->expected_duration_ms < 0)
        return SC_HLS_ERR_ARGUMENT;
    if (playlist_len > SC_HLS_MAX_BYTES)
        return SC_HLS_ERR_TOO_LARGE;
    if (memchr(playlist, '\0', playlist_len))
        return SC_HLS_ERR_SYNTAX;
    if (strlen(playlist_url) >= SC_HLS_MAX_URL)
        return SC_HLS_ERR_INVALID_URL;
    sc_hls_result url_res =
        map_http_url_error(sc_http_validate_url(playlist_url,
                                                SC_HTTP_PURPOSE_PLAYBACK,
                                                options->allow_test_hosts));
    if (url_res != SC_HLS_OK)
        return url_res;
    if (classify_url_path(playlist_url) != HLS_MEDIA_KIND_PLAYLIST)
        return SC_HLS_ERR_INVALID_URL;

    /* Classify the document and enforce line length limits first. */
    size_t cursor = 0;
    size_t first_line = 0;
    char line[SC_HLS_MAX_LINE + 1];
    size_t line_len = 0;
    bool too_long = false;
    bool is_first = true;
    bool has_master = false;
    bool has_media = false;
    do {
        if (!next_line(playlist, playlist_len, &cursor, line, &line_len,
                       &too_long))
            break;
        if (too_long)
            return SC_HLS_ERR_LINE_TOO_LONG;
        first_line++;
        if (is_first) {
            is_first = false;
            if (check_header(line, line_len) != SC_HLS_OK)
                return SC_HLS_ERR_MISSING_HEADER;
            continue;
        }
        if (line_len == 0 || line[0] != '#')
            continue;
        if (has_prefix(line, "#EXT-X-STREAM-INF"))
            has_master = true;
        else if (has_prefix(line, "#EXTINF:") ||
                 has_prefix(line, "#EXT-X-MAP:") ||
                 has_prefix(line, "#EXT-X-BYTERANGE:") ||
                 tag_is_exact(line, line_len, "#EXT-X-ENDLIST"))
            has_media = true;
    } while (true);
    if (first_line == 0)
        return SC_HLS_ERR_MISSING_HEADER;
    if (has_master && has_media)
        return SC_HLS_ERR_SYNTAX;

    sc_hls_result result;
    if (has_master) {
        if (!options->allow_master) {
            out_index->variant_url[0] = '\0';
            return SC_HLS_ERR_MASTER_NESTED;
        }
        result = parse_master_playlist(playlist_url, playlist, playlist_len,
                                       options, out_index);
    } else {
        result = parse_media_playlist(playlist_url, playlist, playlist_len,
                                      options, out_index);
    }
    if (result != SC_HLS_OK && result != SC_HLS_NEED_VARIANT) {
        sc_hls_index_free(out_index);
        memset(out_index, 0, sizeof(*out_index));
    }
    return result;
}

