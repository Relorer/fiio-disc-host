#define _GNU_SOURCE
/* SC-C: SoundCloud contract and fixture checks (offline).
 *
 * Every upstream request in this test goes through sc_mock_transport, which
 * serves files from scripts/tests/fixtures/soundcloud/routes.json. No libcurl
 * or network socket is linked or opened. */
#include "soundcloud_mock_transport.h"
#include "json_util.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int passed;
static int failed;
static const char *fixture_dir;

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (ok)
        passed++;
    else
        failed++;
}

static void *xmalloc(size_t size)
{
    void *ptr = malloc(size ? size : 1);
    if (!ptr) {
        fprintf(stderr, "out of memory\n");
        exit(2);
    }
    return ptr;
}

static char *read_file(const char *path, size_t *out_len)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return NULL;
    if (fseek(file, 0, SEEK_END) != 0) {
        fclose(file);
        return NULL;
    }
    long size = ftell(file);
    if (size < 0 || fseek(file, 0, SEEK_SET) != 0) {
        fclose(file);
        return NULL;
    }
    char *data = xmalloc((size_t)size + 1);
    size_t got = size ? fread(data, 1, (size_t)size, file) : 0;
    fclose(file);
    if (got != (size_t)size) {
        free(data);
        return NULL;
    }
    data[got] = '\0';
    if (out_len)
        *out_len = got;
    return data;
}

static bool parse_json(json_val *doc, const char *text)
{
    const char *end = json_value(doc, text);
    if (!end)
        return false;
    while (*end == ' ' || *end == '\t' || *end == '\r' || *end == '\n')
        ++end;
    if (*end) {
        json_free(doc);
        return false;
    }
    return true;
}

/* Returns the file text (caller frees it after json_free(doc)). */
static char *load_fixture(const char *name, json_val *doc)
{
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", fixture_dir, name);
    char *raw = read_file(path, NULL);
    if (!raw) {
        fprintf(stderr, "missing fixture: %s\n", path);
        exit(2);
    }
    memset(doc, 0, sizeof(*doc));
    if (!parse_json(doc, raw)) {
        fprintf(stderr, "invalid JSON fixture: %s\n", path);
        exit(2);
    }
    return raw;
}

static void release_fixture(char *raw, json_val *doc)
{
    json_free(doc);
    free(raw);
}

static const json_val *field(const json_val *object, const char *key)
{
    return json_get(object, key);
}

static const char *str_field(const json_val *object, const char *key)
{
    const json_val *value = json_get(object, key);
    return value && value->type == JV_STR ? value->str : NULL;
}

static bool is_number(const json_val *value, double expected)
{
    return value && value->type == JV_NUM && fabs(value->num - expected) < 0.000001;
}

static bool is_nonempty_str(const json_val *value)
{
    return value && value->type == JV_STR && value->str && value->str[0];
}

static bool starts_with(const char *text, const char *prefix)
{
    return text && strncmp(text, prefix, strlen(prefix)) == 0;
}

/* ------------------------------------------------------------------ */
/* HLS playlist parser used only by the fixture checks                  */
/* ------------------------------------------------------------------ */

typedef struct {
    bool header;
    bool endlist;
    bool playlist_type_vod;
    bool media_sequence_zero;
    int version;
    int target_duration;
    int map_count;
    int segment_count;
    int forbidden_count;
    double extinf_sum;
    bool all_https;
    char map_uri[512];
    char segments[8][512];
} hls_info;

static void parse_hls(const char *text, hls_info *info)
{
    memset(info, 0, sizeof(*info));
    info->all_https = true;
    const char *cursor = text;
    while (*cursor) {
        const char *newline = strchr(cursor, '\n');
        size_t len = newline ? (size_t)(newline - cursor) : strlen(cursor);
        if (len && cursor[len - 1] == '\r')
            --len;
        char line[1024];
        if (len >= sizeof(line))
            len = sizeof(line) - 1;
        memcpy(line, cursor, len);
        line[len] = '\0';
        if (!strcmp(line, "#EXTM3U")) {
            info->header = true;
        } else if (!strcmp(line, "#EXT-X-ENDLIST")) {
            info->endlist = true;
        } else if (!strcmp(line, "#EXT-X-PLAYLIST-TYPE:VOD")) {
            info->playlist_type_vod = true;
        } else if (!strcmp(line, "#EXT-X-MEDIA-SEQUENCE:0")) {
            info->media_sequence_zero = true;
        } else if (starts_with(line, "#EXT-X-VERSION:")) {
            info->version = atoi(line + strlen("#EXT-X-VERSION:"));
        } else if (starts_with(line, "#EXT-X-TARGETDURATION:")) {
            info->target_duration = atoi(line + strlen("#EXT-X-TARGETDURATION:"));
        } else if (starts_with(line, "#EXT-X-MAP:URI=\"")) {
            info->map_count++;
            const char *start = line + strlen("#EXT-X-MAP:URI=\"");
            const char *end = strchr(start, '"');
            if (end && (size_t)(end - start) < sizeof(info->map_uri)) {
                memcpy(info->map_uri, start, (size_t)(end - start));
                info->map_uri[end - start] = '\0';
                if (!starts_with(info->map_uri, "https://"))
                    info->all_https = false;
            } else {
                info->all_https = false;
            }
        } else if (starts_with(line, "#EXTINF:")) {
            char *comma = strchr(line, ',');
            if (comma) {
                *comma = '\0';
                info->extinf_sum += strtod(line + strlen("#EXTINF:"), NULL);
            }
        } else if (starts_with(line, "#EXT-X-BYTERANGE") || starts_with(line, "#EXT-X-KEY") ||
                   starts_with(line, "#EXT-X-DISCONTINUITY") || starts_with(line, "#EXT-X-ID3") ||
                   starts_with(line, "#EXT-X-PROGRAM-DATE-TIME")) {
            info->forbidden_count++;
        } else if (line[0] && line[0] != '#') {
            if (!starts_with(line, "https://"))
                info->all_https = false;
            if (info->segment_count < 8) {
                snprintf(info->segments[info->segment_count], sizeof(info->segments[0]), "%s", line);
            }
            info->segment_count++;
        }
        if (!newline)
            break;
        cursor = newline + 1;
    }
}

/* ------------------------------------------------------------------ */
/* Host contract shape checks                                           */
/* ------------------------------------------------------------------ */

static bool is_track_shape(const json_val *track)
{
    if (!track || track->type != JV_OBJ || track->count != 7)
        return false;
    const json_val *id = field(track, "id");
    const json_val *title = field(track, "title");
    const json_val *artist = field(track, "artist");
    const json_val *permalink = field(track, "permalink");
    const json_val *duration = field(track, "durationMs");
    const json_val *has_cover = field(track, "hasCover");
    const json_val *reason = field(track, "unavailableReason");
    return is_nonempty_str(id) && is_nonempty_str(title) && artist && artist->type == JV_STR &&
           starts_with(str_field(track, "permalink"), "https://") && is_nonempty_str(permalink) &&
           duration && duration->type == JV_NUM && duration->num >= 0 &&
           has_cover && has_cover->type == JV_BOOL && reason &&
           (reason->type == JV_NULL || reason->type == JV_STR);
}

static void check_track_against_upstream(const json_val *out, const json_val *up, const char *reason,
                                         const char *label)
{
    char what[256];
    snprintf(what, sizeof(what), "%s: contract Track shape", label);
    bool shape = is_track_shape(out);
    expect(shape, what);
    if (!out || out->type != JV_OBJ)
        return;
    if (!up || up->type != JV_OBJ) {
        expect(false, "upstream track object");
        return;
    }

    const json_val *id = field(up, "id");
    char id_text[32] = "";
    if (id && id->type == JV_NUM)
        snprintf(id_text, sizeof(id_text), "%.0f", id->num);
    snprintf(what, sizeof(what), "%s: id", label);
    expect(id_text[0] && str_field(out, "id") && !strcmp(str_field(out, "id"), id_text), what);

    snprintf(what, sizeof(what), "%s: title", label);
    expect(str_field(up, "title") && str_field(out, "title") &&
               !strcmp(str_field(up, "title"), str_field(out, "title")),
           what);

    const json_val *user = field(up, "user");
    const char *username = user && user->type == JV_OBJ ? str_field(user, "username") : NULL;
    snprintf(what, sizeof(what), "%s: artist", label);
    expect(username && str_field(out, "artist") && !strcmp(username, str_field(out, "artist")), what);

    snprintf(what, sizeof(what), "%s: permalink", label);
    expect(str_field(up, "permalink_url") && str_field(out, "permalink") &&
               !strcmp(str_field(up, "permalink_url"), str_field(out, "permalink")),
           what);

    const json_val *duration = field(up, "duration");
    const json_val *out_duration = field(out, "durationMs");
    snprintf(what, sizeof(what), "%s: durationMs", label);
    expect(duration && duration->type == JV_NUM && out_duration &&
               out_duration->type == JV_NUM && fabs(out_duration->num - duration->num) < 0.5,
           what);

    const json_val *artwork = field(up, "artwork_url");
    bool expected_cover = is_nonempty_str(artwork);
    const json_val *out_cover = field(out, "hasCover");
    snprintf(what, sizeof(what), "%s: hasCover", label);
    expect(out_cover && out_cover->type == JV_BOOL && out_cover->boolean == expected_cover, what);

    const json_val *out_reason = field(out, "unavailableReason");
    snprintf(what, sizeof(what), "%s: unavailableReason", label);
    if (!reason) {
        expect(out_reason && out_reason->type == JV_NULL, what);
    } else {
        expect(out_reason && out_reason->type == JV_STR && !strcmp(out_reason->str, reason), what);
    }
}

static bool is_error_shape(const json_val *error)
{
    if (!error || error->type != JV_OBJ)
        return false;
    const json_val *code = field(error, "code");
    if (!is_nonempty_str(code))
        return false;
    for (int i = 0; i < error->count; ++i) {
        if (!strcmp(error->keys[i], "retryAfterSec")) {
            const json_val *retry = &error->children[i];
            return retry->type == JV_NUM && retry->num >= 1 && error->count == 2;
        }
    }
    return error->count == 1;
}

static void check_contract_error(const char *name, const char *code, double retry_after)
{
    json_val doc;
    char *raw = load_fixture(name, &doc);
    char what[256];
    snprintf(what, sizeof(what), "%s: error shape", name);
    expect(is_error_shape(&doc), what);
    snprintf(what, sizeof(what), "%s: code=%s", name, code);
    expect(str_field(&doc, "code") && !strcmp(str_field(&doc, "code"), code), what);
    const json_val *retry = field(&doc, "retryAfterSec");
    snprintf(what, sizeof(what), "%s: retryAfterSec", name);
    if (retry_after > 0)
        expect(is_number(retry, retry_after), what);
    else
        expect(!retry, what);
    release_fixture(raw, &doc);
}

/* ------------------------------------------------------------------ */
/* Fixture consistency and contract examples                            */
/* ------------------------------------------------------------------ */

static void test_fixture_files(void)
{
    json_val p1, p2, resolve, details, blocked, tx160, tx96;
    char *p1_raw = load_fixture("search_page1.json", &p1);
    char *p2_raw = load_fixture("search_page2.json", &p2);
    char *resolve_raw = load_fixture("resolve_track.json", &resolve);
    char *details_raw = load_fixture("track_details.json", &details);
    char *blocked_raw = load_fixture("track_details_blocked.json", &blocked);
    char *tx160_raw = load_fixture("transcoding_aac_160k.json", &tx160);
    char *tx96_raw = load_fixture("transcoding_aac_96k.json", &tx96);

    expect(!strcmp(resolve_raw, details_raw), "resolve and track details fixtures match");
    const json_val *p1_items = field(&p1, "collection");
    const json_val *p2_items = field(&p2, "collection");
    expect(p1_items && p1_items->type == JV_ARR && p1_items->count == 2 &&
               is_number(field(&p1, "total_results"), 3) && is_nonempty_str(field(&p1, "query_urn")),
           "search page 1: collection, total_results, query_urn");
    expect(p2_items && p2_items->type == JV_ARR && p2_items->count == 1 &&
               is_number(field(&p2, "total_results"), 3) && field(&p2, "next_href") &&
               field(&p2, "next_href")->type == JV_NULL,
           "search page 2: last page has null next_href");
    const char *next_href = str_field(&p1, "next_href");
    expect(next_href && strstr(next_href, "offset=2") && strstr(next_href, "q=daylight") &&
               strstr(next_href, "linked_partitioning=1"),
           "search page 1 next_href carries offset=2");

    const json_val *t1 = p1_items && p1_items->count > 0 ? &p1_items->children[0] : NULL;
    const json_val *t2 = p1_items && p1_items->count > 1 ? &p1_items->children[1] : NULL;
    const json_val *t3 = p2_items && p2_items->count > 0 ? &p2_items->children[0] : NULL;
    expect(t1 && is_number(field(t1, "id"), 1000001) && is_number(field(t1, "duration"), 25000) &&
               !strcmp(str_field(t1, "kind"), "track") && !strcmp(str_field(t1, "policy"), "ALLOW") &&
               field(t1, "streamable") && field(t1, "streamable")->boolean,
           "search track 1000001 metadata");
    expect(t2 && is_number(field(t2, "id"), 1000002) && is_number(field(t2, "duration"), 180000) &&
               field(t2, "artwork_url") && field(t2, "artwork_url")->type == JV_NULL,
           "search track 1000002 has no artwork");
    expect(t3 && is_number(field(t3, "id"), 1000003) && !strcmp(str_field(t3, "policy"), "BLOCK") &&
               field(t3, "streamable") && !field(t3, "streamable")->boolean,
           "search track 1000003 is blocked");
    expect(is_number(field(&resolve, "id"), 1000001) &&
               is_number(field(&details, "id"), 1000001) &&
               !strcmp(str_field(&resolve, "permalink_url"),
                       "https://soundcloud.com/synthetic-artist/daylight-test-tone"),
           "resolve/details fixture identifies track 1000001");
    expect(is_number(field(&blocked, "id"), 1000003) &&
               !strcmp(str_field(&blocked, "policy"), "BLOCK") &&
               field(&blocked, "media") && field(field(&blocked, "media"), "transcodings") &&
               field(field(&blocked, "media"), "transcodings")->count == 0,
           "blocked details fixture has no transcodings");

    const json_val *media = field(&details, "media");
    const json_val *transcodings = media && media->type == JV_OBJ ? field(media, "transcodings") : NULL;
    expect(transcodings && transcodings->type == JV_ARR && transcodings->count == 3,
           "details carry three transcodings");
    if (transcodings && transcodings->count == 3) {
        const json_val *a = &transcodings->children[0];
        const json_val *b = &transcodings->children[1];
        const json_val *c = &transcodings->children[2];
        const json_val *fmt_a = field(a, "format");
        const json_val *fmt_b = field(b, "format");
        const json_val *fmt_c = field(c, "format");
        expect(!strcmp(str_field(a, "preset"), "aac_160k") &&
                   !strcmp(str_field(b, "preset"), "aac_96k") &&
                   !strcmp(str_field(c, "preset"), "abr_sq") &&
                   field(a, "snipped") && !field(a, "snipped")->boolean,
               "transcoding presets and snipped flag");
        expect(fmt_a && !strcmp(str_field(fmt_a, "protocol"), "hls") &&
                   strstr(str_field(fmt_a, "mime_type"), "mp4a.40.2") && fmt_b &&
                   !strcmp(str_field(fmt_b, "protocol"), "hls") &&
                   strstr(str_field(fmt_b, "mime_type"), "mp4a.40.2") && fmt_c &&
                   !strcmp(str_field(fmt_c, "protocol"), "hls") &&
                   !strcmp(str_field(fmt_c, "mime_type"), "audio/mpegurl"),
               "AAC HLS transcodings vs adaptive abr playlist");
    }

    const char *tx160_url = str_field(&tx160, "url");
    const char *tx96_url = str_field(&tx96, "url");
    expect(starts_with(tx160_url, "https://playback.media-streaming.soundcloud.test/") &&
               strstr(tx160_url, "/aac_160k/") && strstr(tx160_url, "fixture=unsigned") &&
               tx96_url && strstr(tx96_url, "/aac_96k/") && strstr(tx96_url, "fixture=unsigned"),
           "transcoding endpoint returns unsigned playback URLs");

    size_t hls_len = 0;
    char path[1200];
    snprintf(path, sizeof(path), "%s/hls_aac_160k.m3u8", fixture_dir);
    char *hls_raw = read_file(path, &hls_len);
    expect(hls_raw && hls_len > 0, "read hls_aac_160k.m3u8");
    if (hls_raw) {
        hls_info info;
        parse_hls(hls_raw, &info);
        expect(info.header && info.endlist && info.version == 7 && info.target_duration == 10 &&
                   info.playlist_type_vod && info.media_sequence_zero,
               "HLS 160k header matches observed VOD layout");
        expect(info.map_count == 1 && strstr(info.map_uri, "/aac_160k/") &&
                   strstr(info.map_uri, "/init.mp4") && info.all_https,
               "HLS 160k has one HTTPS EXT-X-MAP init segment");
        expect(info.segment_count == 3 && fabs(info.extinf_sum - 25.0) < 0.000001,
               "HLS 160k has three segments totalling 25.0 s");
        expect(info.forbidden_count == 0, "HLS 160k has no BYTERANGE/KEY/ID3/DISCONTINUITY");
        expect(!strcmp(info.segments[0],
                       "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
                       "11111111-1111-4111-8111-111111111111/data000.m4s?fixture=unsigned") &&
                   !strcmp(info.segments[2],
                           "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
                           "11111111-1111-4111-8111-111111111111/data002.m4s?fixture=unsigned"),
               "HLS 160k segment URLs match the fixture path");
        free(hls_raw);
    }

    snprintf(path, sizeof(path), "%s/hls_aac_96k.m3u8", fixture_dir);
    hls_raw = read_file(path, &hls_len);
    expect(hls_raw && hls_len > 0, "read hls_aac_96k.m3u8");
    if (hls_raw) {
        hls_info info;
        parse_hls(hls_raw, &info);
        expect(info.header && info.endlist && info.map_count == 1 && info.segment_count == 3 &&
                   fabs(info.extinf_sum - 25.0) < 0.000001 && info.forbidden_count == 0 &&
                   strstr(info.map_uri, "/aac_96k/"),
               "HLS 96k mirrors the 160k layout with 25.0 s total");
        free(hls_raw);
    }

    snprintf(path, sizeof(path), "%s/hls_adts_synthetic.m3u8", fixture_dir);
    hls_raw = read_file(path, &hls_len);
    expect(hls_raw && hls_len > 0, "read hls_adts_synthetic.m3u8");
    if (hls_raw) {
        hls_info info;
        parse_hls(hls_raw, &info);
        expect(info.header && info.endlist && info.map_count == 0 && info.segment_count == 3 &&
                   fabs(info.extinf_sum - 5.0) < 0.000001 && info.forbidden_count == 0 &&
                   info.all_https,
               "synthetic ADTS playlist has no MAP and three segments (5.0 s)");
        free(hls_raw);
    }

    json_val exp_page1, exp_page2, exp_resolve, exp_blocked, exp_prepare;
    char *ep1_raw = load_fixture("expected/search_page1.json", &exp_page1);
    char *ep2_raw = load_fixture("expected/search_page2.json", &exp_page2);
    char *er_raw = load_fixture("expected/resolve_track.json", &exp_resolve);
    char *eb_raw = load_fixture("expected/track_blocked.json", &exp_blocked);
    char *eprep_raw = load_fixture("expected/prepare_aac_160k.json", &exp_prepare);

    expect(exp_page1.count == 2 && is_number(field(&exp_page1, "nextOffset"), 2),
           "expected search page 1 has nextOffset=2");
    const json_val *ep1_items = field(&exp_page1, "items");
    const json_val *ep2_items = field(&exp_page2, "items");
    expect(ep1_items && ep1_items->type == JV_ARR && ep1_items->count == 2 &&
               ep2_items && ep2_items->type == JV_ARR && ep2_items->count == 1,
           "expected search pages carry two and one items");
    const json_val *ep2_next = field(&exp_page2, "nextOffset");
    expect(!ep2_next || ep2_next->type == JV_NULL, "expected search page 2 nextOffset is null");
    if (ep1_items && ep1_items->count == 2) {
        check_track_against_upstream(&ep1_items->children[0], t1, NULL, "page1 item0");
        check_track_against_upstream(&ep1_items->children[1], t2, NULL, "page1 item1");
    }
    if (ep2_items && ep2_items->count == 1)
        check_track_against_upstream(&ep2_items->children[0], t3, "blocked", "page2 item0");
    check_track_against_upstream(&exp_resolve, &resolve, NULL, "resolve");
    check_track_against_upstream(&exp_blocked, &blocked, "blocked", "blocked details");

    expect(is_track_shape(&exp_resolve) && str_field(&exp_resolve, "id") &&
               !strcmp(str_field(&exp_resolve, "id"), "1000001"),
           "expected resolve returns track 1000001");
    expect(exp_prepare.count == 5 && is_nonempty_str(field(&exp_prepare, "session")) &&
               is_number(field(&exp_prepare, "partCount"), 4) &&
               is_number(field(&exp_prepare, "durationMs"), 25000) &&
               field(&exp_prepare, "hasInit") && field(&exp_prepare, "hasInit")->type == JV_BOOL &&
               field(&exp_prepare, "hasInit")->boolean &&
               !strcmp(str_field(&exp_prepare, "quality"), "aac_160k"),
           "expected prepare matches 3 media segments + init at 25 s");

    check_contract_error("expected/error_not_found.json", "not_found", 0);
    check_contract_error("expected/error_rate_limited.json", "rate_limited", 7);
    check_contract_error("expected/error_unavailable.json", "unavailable", 0);
    check_contract_error("expected/error_session_not_found.json", "session_not_found", 0);

    json_val e404, e429, e503, playlist;
    char *e404_raw = load_fixture("error_404.json", &e404);
    char *e429_raw = load_fixture("error_429.json", &e429);
    char *e503_raw = load_fixture("error_503.json", &e503);
    char *playlist_raw = load_fixture("resolve_playlist.json", &playlist);
    expect(e404.type == JV_OBJ && e404.count == 0, "404 upstream fixture is an empty object");
    expect(e429.type == JV_OBJ && field(&e429, "errors") && field(&e429, "errors")->type == JV_ARR,
           "429 upstream fixture carries errors array");
    expect(e503.type == JV_OBJ && field(&e503, "errors") && field(&e503, "errors")->type == JV_ARR,
           "503 upstream fixture carries errors array");
    expect(!strcmp(str_field(&playlist, "kind"), "playlist") &&
               !strcmp(str_field(&playlist, "permalink_url"),
                       "https://soundcloud.com/synthetic-artist/sets/synthetic-set"),
           "resolve playlist fixture is a non-track object");
    size_t body_len = 0;
    snprintf(path, sizeof(path), "%s/error_401.body", fixture_dir);
    char *body = read_file(path, &body_len);
    expect(body && body_len == 0, "401 upstream fixture is an empty body");
    free(body);
    snprintf(path, sizeof(path), "%s/cover.jpg", fixture_dir);
    body = read_file(path, &body_len);
    expect(body && body_len > 4 && (unsigned char)body[0] == 0xFF &&
               (unsigned char)body[1] == 0xD8 && (unsigned char)body[2] == 0xFF,
           "cover fixture is a JPEG");
    free(body);

    release_fixture(e404_raw, &e404);
    release_fixture(e429_raw, &e429);
    release_fixture(e503_raw, &e503);
    release_fixture(playlist_raw, &playlist);
    release_fixture(ep1_raw, &exp_page1);
    release_fixture(ep2_raw, &exp_page2);
    release_fixture(er_raw, &exp_resolve);
    release_fixture(eb_raw, &exp_blocked);
    release_fixture(eprep_raw, &exp_prepare);
    release_fixture(tx96_raw, &tx96);
    release_fixture(tx160_raw, &tx160);
    release_fixture(blocked_raw, &blocked);
    release_fixture(details_raw, &details);
    release_fixture(resolve_raw, &resolve);
    release_fixture(p2_raw, &p2);
    release_fixture(p1_raw, &p1);
}

static bool contains_bytes(const char *haystack, size_t len, const char *needle)
{
    size_t nlen = strlen(needle);
    if (nlen == 0 || nlen > len)
        return false;
    for (size_t i = 0; i + nlen <= len; ++i)
        if (!memcmp(haystack + i, needle, nlen))
            return true;
    return false;
}

static bool has_long_alnum_token(const char *text, size_t len)
{
    size_t run = 0;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)text[i];
        if ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
            if (++run >= 32)
                return true;
        } else {
            run = 0;
        }
    }
    return false;
}

static void scan_fixture_text(const char *name)
{
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", fixture_dir, name);
    size_t len = 0;
    char *data = read_file(path, &len);
    char what[256];
    snprintf(what, sizeof(what), "%s: readable", name);
    expect(data != NULL, what);
    if (!data)
        return;
    const char *forbidden[] = {"Signature=", "Key-Pair-Id=", "Policy=", "X-Amz-Signature",
                               "client_secret", "eyJ"};
    bool clean = true;
    for (size_t i = 0; i < sizeof(forbidden) / sizeof(forbidden[0]); ++i)
        if (contains_bytes(data, len, forbidden[i]))
            clean = false;
    if (has_long_alnum_token(data, len))
        clean = false;
    snprintf(what, sizeof(what), "%s: no live-looking keys or signatures", name);
    expect(clean, what);
    free(data);
}

static void test_no_live_secrets(void)
{
    const char *texts[] = {
        "routes.json",
        "search_page1.json",
        "search_page2.json",
        "resolve_track.json",
        "resolve_playlist.json",
        "track_details.json",
        "track_details_blocked.json",
        "transcoding_aac_160k.json",
        "transcoding_aac_96k.json",
        "hls_aac_160k.m3u8",
        "hls_aac_96k.m3u8",
        "hls_adts_synthetic.m3u8",
        "error_401.body",
        "error_404.json",
        "error_429.json",
        "error_503.json",
        "expected/search_page1.json",
        "expected/search_page2.json",
        "expected/resolve_track.json",
        "expected/track_blocked.json",
        "expected/prepare_aac_160k.json",
        "expected/error_not_found.json",
        "expected/error_rate_limited.json",
        "expected/error_unavailable.json",
        "expected/error_session_not_found.json",
    };
    for (size_t i = 0; i < sizeof(texts) / sizeof(texts[0]); ++i)
        scan_fixture_text(texts[i]);
}

/* ------------------------------------------------------------------ */
/* Offline transport substitution                                       */
/* ------------------------------------------------------------------ */

static bool response_matches_file(const sc_mock_response *resp, const char *name)
{
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", fixture_dir, name);
    size_t len = 0;
    char *raw = read_file(path, &len);
    if (!raw)
        return false;
    bool same = resp->body && resp->body_len == len && (len == 0 || memcmp(resp->body, raw, len) == 0);
    free(raw);
    return same;
}

static void expect_fetch(sc_mock_transport *mock, const char *url, int status, const char *file,
                         const char *label)
{
    sc_mock_response resp;
    int got = sc_mock_transport_get(mock, url, &resp);
    char what[320];
    snprintf(what, sizeof(what), "%s: status %d", label, status);
    expect(got == status && resp.status == status, what);
    if (file) {
        snprintf(what, sizeof(what), "%s: body matches %s", label, file);
        expect(response_matches_file(&resp, file), what);
    }
    sc_mock_response_free(&resp);
}

static void test_mock_transport(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads routes.json");
    if (!mock)
        return;

    const char *search1 =
        "https://api-v2.soundcloud.com/search/tracks?q=daylight&offset=0&limit=20"
        "&linked_partitioning=1&client_id=fixture-placeholder";
    expect_fetch(mock, search1, 200, "search_page1.json", "mock search page 1");
    const char *search2 =
        "https://api-v2.soundcloud.com/search/tracks?q=daylight&offset=2&limit=20"
        "&linked_partitioning=1&client_id=fixture-placeholder";
    expect_fetch(mock, search2, 200, "search_page2.json", "mock search page 2");
    const char *limited =
        "https://api-v2.soundcloud.com/search/tracks?q=ratelimit&offset=0&limit=20"
        "&linked_partitioning=1&client_id=fixture-placeholder";
    {
        sc_mock_response resp;
        int got = sc_mock_transport_get(mock, limited, &resp);
        expect(got == 429 && resp.status == 429 && resp.retry_after == 7 &&
                   response_matches_file(&resp, "error_429.json") &&
                   !strcmp(resp.route, "search_rate_limited"),
               "mock search rate limit returns 429 with retryAfter=7 and error body");
        sc_mock_response_free(&resp);
    }

    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/resolve?url=https%3A%2F%2Fsoundcloud.com%2F"
                 "synthetic-artist%2Fdaylight-test-tone&client_id=fixture-placeholder",
                 200, "resolve_track.json", "mock resolve encoded URL");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/resolve?url=https%3A%2F%2Fsoundcloud.com%2F"
                 "synthetic-artist%2Fblocked-region-track&client_id=fixture-placeholder",
                 200, "track_details_blocked.json", "mock resolve blocked track");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/resolve?url=https%3A%2F%2Fsoundcloud.com%2F"
                 "synthetic-artist%2Fsets%2Fsynthetic-set&client_id=fixture-placeholder",
                 200, "resolve_playlist.json", "mock resolve playlist object");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/resolve?url=https%3A%2F%2Fsoundcloud.com%2F"
                 "synthetic-artist%2Fmissing-track&client_id=fixture-placeholder",
                 404, "error_404.json", "mock resolve missing URL");

    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000001?client_id=fixture-placeholder",
                 200, "track_details.json", "mock track details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000003?client_id=fixture-placeholder",
                 200, "track_details_blocked.json", "mock blocked track details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/9999999?client_id=fixture-placeholder",
                 404, "error_404.json", "mock missing track details");
    {
        sc_mock_response resp;
        int got = sc_mock_transport_get(
            mock, "https://api-v2.soundcloud.com/tracks/1000004?client_id=fixture-placeholder", &resp);
        expect(got == 401 && resp.status == 401 && resp.body_len == 0 && resp.content_type[0] == '\0',
               "mock unauthorized returns 401 with an empty body");
        sc_mock_response_free(&resp);
    }
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000005?client_id=fixture-placeholder",
                 503, "error_503.json", "mock upstream unavailable");

    const json_val *details_transcodings = NULL;
    json_val details_doc;
    char *details_raw = load_fixture("track_details.json", &details_doc);
    const json_val *media = field(&details_doc, "media");
    details_transcodings = media && media->type == JV_OBJ ? field(media, "transcodings") : NULL;
    char playlist_url_160[512] = "";
    char playlist_url_96[512] = "";
    if (details_transcodings && details_transcodings->count == 3) {
        const char *tx160_url = str_field(&details_transcodings->children[0], "url");
        const char *tx96_url = str_field(&details_transcodings->children[1], "url");
        char url_buf[1200];
        sc_mock_response resp;
        snprintf(url_buf, sizeof(url_buf), "%s?client_id=fixture-placeholder", tx160_url);
        int got = sc_mock_transport_get(mock, url_buf, &resp);
        expect(got == 200 && response_matches_file(&resp, "transcoding_aac_160k.json"),
               "mock 160k transcoding");
        if (got == 200) {
            json_val tx_doc;
            if (parse_json(&tx_doc, resp.body)) {
                const char *url = str_field(&tx_doc, "url");
                if (url)
                    snprintf(playlist_url_160, sizeof(playlist_url_160), "%s", url);
                json_free(&tx_doc);
            }
        }
        sc_mock_response_free(&resp);
        snprintf(url_buf, sizeof(url_buf), "%s?client_id=fixture-placeholder", tx96_url);
        got = sc_mock_transport_get(mock, url_buf, &resp);
        expect(got == 200 && response_matches_file(&resp, "transcoding_aac_96k.json"),
               "mock 96k transcoding");
        if (got == 200) {
            json_val tx_doc;
            if (parse_json(&tx_doc, resp.body)) {
                const char *url = str_field(&tx_doc, "url");
                if (url)
                    snprintf(playlist_url_96, sizeof(playlist_url_96), "%s", url);
                json_free(&tx_doc);
            }
        }
        sc_mock_response_free(&resp);
    }
    release_fixture(details_raw, &details_doc);
    expect(playlist_url_160[0] && playlist_url_96[0], "transcoding responses carry playlist URLs");
    if (playlist_url_160[0]) {
        sc_mock_response resp;
        int got = sc_mock_transport_get(mock, playlist_url_160, &resp);
        expect(got == 200 && !strcmp(resp.route, "hls_aac_160k") &&
                   !strcmp(resp.content_type, "application/vnd.apple.mpegurl") &&
                   response_matches_file(&resp, "hls_aac_160k.m3u8"),
               "mock 160k playlist fetch");
        sc_mock_response_free(&resp);
    }
    if (playlist_url_96[0]) {
        sc_mock_response resp;
        int got = sc_mock_transport_get(mock, playlist_url_96, &resp);
        expect(got == 200 && !strcmp(resp.route, "hls_aac_96k") &&
                   response_matches_file(&resp, "hls_aac_96k.m3u8"),
               "mock 96k playlist fetch");
        sc_mock_response_free(&resp);
    }

    {
        sc_mock_response resp;
        int got = sc_mock_transport_get(
            mock, "https://i1.sndcdn.com/artworks-synthetic-daylight-large.jpg", &resp);
        expect(got == 200 && !strcmp(resp.content_type, "image/jpeg") &&
                   response_matches_file(&resp, "cover.jpg") && resp.body_len > 3 &&
                   (unsigned char)resp.body[0] == 0xFF && (unsigned char)resp.body[1] == 0xD8,
               "mock cover fetch returns JPEG bytes");
        sc_mock_response_free(&resp);
    }

    {
        sc_mock_response resp;
        int got = sc_mock_transport_get(
            mock, "https://api-v2.soundcloud.com/tracks/123?client_id=fixture-placeholder", &resp);
        expect(got == SC_MOCK_UNMATCHED && resp.status == SC_MOCK_UNMATCHED && resp.body == NULL &&
                   strstr(sc_mock_transport_last_error(mock), "unmatched URL"),
               "unmatched URL fails without network");
        sc_mock_response_free(&resp);
    }

    /* The calls above cover every route in routes.json exactly once; the
     * unmatched request must not be counted as a served fixture. */
    expect(sc_mock_transport_requests(mock) == 17, "mock served all 17 routes exactly once");
    sc_mock_transport_free(mock);
}

int main(int argc, char **argv)
{
    if (argc != 2) {
        fprintf(stderr, "usage: %s <soundcloud-fixture-dir>\n", argv[0]);
        return 2;
    }
    fixture_dir = argv[1];
    printf("== fixtures and contract ==\n");
    test_fixture_files();
    printf("== fixture hygiene ==\n");
    test_no_live_secrets();
    printf("== offline mock transport ==\n");
    test_mock_transport();
    printf("PASS=%d FAIL=%d\n", passed, failed);
    return failed ? 1 : 0;
}
