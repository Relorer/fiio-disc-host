#define _GNU_SOURCE
/* SC-C: SoundCloud contract and fixture checks (offline).
 *
 * Every upstream request in this test goes through sc_mock_transport, which
 * serves files from scripts/tests/fixtures/soundcloud/routes.json. No libcurl
 * or network socket is linked or opened. */
#include "soundcloud_http.h"
#include "soundcloud_api.h"
#include "soundcloud_hls.h"
#include "soundcloud_session.h"
#include "soundcloud_mock_transport.h"
#include "json_util.h"

#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

/* Explicitly reserved 32-character placeholder used by web_player.js. */
#define FIXTURE_CLIENT_ID "fixtureclientid00000000000000000"
#define TEST_CLIENT_ID_A "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
#define TEST_CLIENT_ID_B "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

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
    check_contract_error("expected/error_session_expired.json", "session_expired", 0);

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
    const size_t allow_len = strlen(FIXTURE_CLIENT_ID);
    size_t run = 0;
    for (size_t i = 0; i < len;) {
        if (len - i >= allow_len && !memcmp(text + i, FIXTURE_CLIENT_ID, allow_len)) {
            run = 0;
            i += allow_len;
            continue;
        }
        unsigned char c = (unsigned char)text[i++];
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
        "web_home.html",
        "web_player.js",
        "web_player_empty.js",
        "search_page1.json",
        "search_page2.json",
        "resolve_track.json",
        "resolve_playlist.json",
        "track_details.json",
        "track_details_blocked.json",
        "track_details_96_only.json",
        "track_details_no_format.json",
        "track_details_snipped.json",
        "track_details_geo_blocked.json",
        "track_details_go_plus.json",
        "track_details_drm_ctr.json",
        "track_details_drm_cbc.json",
        "track_details_mixed_drm.json",
        "track_details_snipped_mixed.json",
        "track_details_cover_png.json",
        "track_details_bad_cover.json",
        "transcoding_aac_160k.json",
        "transcoding_aac_96k.json",
        "hls_aac_160k.m3u8",
        "hls_aac_96k.m3u8",
        "hls_adts_synthetic.m3u8",
        "hls_master_aac.m3u8",
        "hls_relative_synthetic.m3u8",
        "hls_byterange_synthetic.m3u8",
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
        "expected/error_session_expired.json",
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

    expect_fetch(mock, "https://soundcloud.com/", 200, "web_home.html", "mock web page");
    for (int i = 0; i < 8; ++i) {
        char asset_url[128];
        snprintf(asset_url, sizeof(asset_url),
                 "https://a-v2.sndcdn.com/assets/%d-player-fixture.js", i);
        expect_fetch(mock, asset_url, 200, "web_player_empty.js",
                     "mock early web player asset without client_id");
    }
    expect_fetch(mock, "https://a-v2.sndcdn.com/assets/8-player-fixture.js", 200,
                 "web_player.js", "mock ninth web player asset with client_id");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/search/tracks?q=%D1%82%D0%B5%D1%81%D1%82%20"
                 "%D0%BC%D0%B8%D1%80&offset=0&limit=20&linked_partitioning=1"
                 "&client_id=fixture-placeholder",
                 200, "search_page1.json", "mock UTF-8 search");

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

    /* S5 availability matrix routes. */
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000010?client_id=fixture-placeholder",
                 200, "track_details_96_only.json", "mock 96k-only details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000011?client_id=fixture-placeholder",
                 200, "track_details_no_format.json", "mock no-format details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000012?client_id=fixture-placeholder",
                 200, "track_details_snipped.json", "mock snipped details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000013?client_id=fixture-placeholder",
                 200, "track_details_geo_blocked.json", "mock geo-blocked details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000014?client_id=fixture-placeholder",
                 200, "track_details_go_plus.json", "mock Go+ details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000015?client_id=fixture-placeholder",
                 200, "track_details_drm_ctr.json", "mock DRM ctr details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000016?client_id=fixture-placeholder",
                 200, "track_details_drm_cbc.json", "mock DRM cbc details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000017?client_id=fixture-placeholder",
                 200, "track_details_mixed_drm.json", "mock mixed DRM details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000018?client_id=fixture-placeholder",
                 200, "track_details_snipped_mixed.json", "mock mixed snipped details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000021?client_id=fixture-placeholder",
                 200, "track_details_cover_png.json", "mock PNG-cover details");
    expect_fetch(mock, "https://api-v2.soundcloud.com/tracks/1000022?client_id=fixture-placeholder",
                 200, "track_details_bad_cover.json", "mock bad-cover details");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/media/soundcloud:tracks:1000010/"
                 "10101010-1010-4010-8010-101010101010/stream/hls"
                 "?client_id=fixture-placeholder&track_authorization=fixture-placeholder",
                 200, "transcoding_aac_96k.json", "mock 96k transcoding for 1000010");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/media/soundcloud:tracks:1000017/"
                 "17171717-1717-4717-8717-171717171717/stream/hls?client_id=fixture-placeholder",
                 200, "transcoding_aac_96k.json", "mock 96k transcoding for 1000017");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/media/soundcloud:tracks:1000018/"
                 "18181818-1818-4818-8818-181818181818/stream/hls?client_id=fixture-placeholder",
                 200, "transcoding_aac_96k.json", "mock 96k transcoding for 1000018");
    expect_fetch(mock,
                 "https://api-v2.soundcloud.com/media/soundcloud:tracks:1000022/"
                 "22222222-0000-4222-8222-222222222222/stream/hls?client_id=fixture-placeholder",
                 200, "transcoding_aac_160k.json", "mock 160k transcoding for 1000022");
    expect_fetch(mock, "https://i1.sndcdn.com/artworks-synthetic-png-t500x500.png",
                 200, "cover.png", "mock PNG cover");
    {
        sc_mock_response resp;
        int got = sc_mock_transport_get(
            mock, "https://i1.sndcdn.com/artworks-synthetic-not-image-large.jpg", &resp);
        expect(got == 200 && resp.status == 200 && !strcmp(resp.content_type, "image/jpeg") &&
                   response_matches_file(&resp, "cover_bad.bin"),
               "mock bad cover returns non-image bytes with image/jpeg header");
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

    {
        const char *part_urls[4] = {
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
            "11111111-1111-4111-8111-111111111111/init.mp4?fixture=unsigned",
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
            "11111111-1111-4111-8111-111111111111/data000.m4s?fixture=unsigned",
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
            "11111111-1111-4111-8111-111111111111/data001.m4s?fixture=unsigned",
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
            "11111111-1111-4111-8111-111111111111/data002.m4s?fixture=unsigned",
        };
        const char *part_files[4] = {"part_init_160k.mp4", "part_data000_160k.m4s",
                                     "part_data001_160k.m4s", "part_data002_160k.m4s"};
        for (int i = 0; i < 4; ++i)
            expect_fetch(mock, part_urls[i], 200, part_files[i], "mock 160k part");
    }

    /* The calls above cover every unique route in routes.json exactly once;
     * the unmatched request must not be counted as a served fixture. */
    expect(sc_mock_transport_requests(mock) == 49,
           "mock served all 49 unique routes exactly once");
    sc_mock_transport_free(mock);
}

/* ------------------------------------------------------------------ */
/* Bounded HTTPS transport (offline via injected transports)            */
/* ------------------------------------------------------------------ */

typedef struct {
    sc_mock_transport *mock;
    int calls;
    char last_url[SC_HTTP_MAX_URL];
    char resolved_ip[64];
    long long resolver_result;
    bool hide_content_length;
    size_t chunk_size;
} mock_http_ctx;

static sc_http_result mock_http_perform(void *ctx, const sc_http_request *request,
                                        const char *url, const sc_http_sink *sink,
                                        sc_http_transport_response *out)
{
    (void)request;
    mock_http_ctx *m = ctx;
    memset(out, 0, sizeof(*out));
    out->content_length = -1;
    m->calls++;
    snprintf(m->last_url, sizeof(m->last_url), "%s", url);
    sc_mock_response resp;
    int got = sc_mock_transport_get(m->mock, url, &resp);
    if (got == SC_MOCK_UNMATCHED) {
        sc_mock_response_free(&resp);
        return SC_HTTP_ERR_TRANSPORT;
    }
    out->status = resp.status;
    out->retry_after = resp.retry_after;
    snprintf(out->content_type, sizeof(out->content_type), "%s", resp.content_type);
    if (!m->hide_content_length)
        out->content_length = (long long)resp.body_len;
    if (resp.status >= 200 && resp.status < 300 && sink && sink->write) {
        size_t chunk = m->chunk_size ? m->chunk_size : (resp.body_len ? resp.body_len : 1);
        size_t offset = 0;
        while (offset < resp.body_len) {
            size_t take = resp.body_len - offset;
            if (take > chunk)
                take = chunk;
            if (sink->write(sink->userdata, (const unsigned char *)resp.body + offset, take) != 0) {
                sc_mock_response_free(&resp);
                return SC_HTTP_ERR_ABORTED;
            }
            out->bytes += take;
            offset += take;
        }
    }
    sc_mock_response_free(&resp);
    return SC_HTTP_OK;
}

static sc_http_result mock_http_resolve(void *ctx, const char *host, char *ip, size_t ip_size)
{
    mock_http_ctx *m = ctx;
    (void)host;
    if (m->resolver_result != SC_HTTP_OK)
        return (sc_http_result)m->resolver_result;
    snprintf(ip, ip_size, "%s", m->resolved_ip);
    return SC_HTTP_OK;
}

typedef struct {
    char data[4096];
    size_t len;
    int calls;
    int fail_on_call;
} collect_sink;

static int collect_write(void *userdata, const unsigned char *data, size_t len)
{
    collect_sink *collect = userdata;
    collect->calls++;
    if (collect->fail_on_call > 0 && collect->calls >= collect->fail_on_call)
        return 1;
    if (collect->len + len >= sizeof(collect->data))
        return 1;
    memcpy(collect->data + collect->len, data, len);
    collect->len += len;
    collect->data[collect->len] = '\0';
    return 0;
}

typedef struct {
    sc_http_result result;
    int status;
    const char *location;
    const char *body;
    size_t body_len;
    long long content_length; /* -2 means body_len, -1 means absent */
    const char *content_type;
    const char *content_range;
    long retry_after;
} script_step;

#define SCRIPT_CTX_MAX_STEPS (SC_CLIENT_ID_MAX_SCRIPTS + 4)

typedef struct {
    script_step steps[SCRIPT_CTX_MAX_STEPS];
    int count;
    int calls;
    char urls[SCRIPT_CTX_MAX_STEPS][SC_HTTP_MAX_URL];
    bool last_has_range;
    uint64_t last_range_offset;
    uint64_t last_range_length;
    long last_connect_timeout_ms;
    long last_transfer_timeout_ms;
    long connect_timeouts_ms[SCRIPT_CTX_MAX_STEPS];
    long transfer_timeouts_ms[SCRIPT_CTX_MAX_STEPS];
    uint64_t *fake_clock;
    bool step_sets_clock[SCRIPT_CTX_MAX_STEPS];
    uint64_t step_clock_after[SCRIPT_CTX_MAX_STEPS];
} script_ctx;

static sc_http_result script_perform(void *ctx, const sc_http_request *request, const char *url,
                                     const sc_http_sink *sink, sc_http_transport_response *out)
{
    script_ctx *script = ctx;
    memset(out, 0, sizeof(*out));
    out->content_length = -1;
    script->last_has_range = request ? request->has_range : false;
    script->last_range_offset = request ? request->range_offset : 0;
    script->last_range_length = request ? request->range_length : 0;
    script->last_connect_timeout_ms = request ? request->connect_timeout_ms : 0;
    script->last_transfer_timeout_ms = request ? request->transfer_timeout_ms : 0;
    if (script->calls < SCRIPT_CTX_MAX_STEPS) {
        script->connect_timeouts_ms[script->calls] =
            request ? request->connect_timeout_ms : 0;
        script->transfer_timeouts_ms[script->calls] =
            request ? request->transfer_timeout_ms : 0;
        snprintf(script->urls[script->calls], sizeof(script->urls[0]), "%s", url);
    }
    if (script->calls >= script->count) {
        script->calls++;
        return SC_HTTP_ERR_TRANSPORT;
    }
    int index = script->calls++;
    if (script->fake_clock && index < SCRIPT_CTX_MAX_STEPS &&
        script->step_sets_clock[index])
        *script->fake_clock = script->step_clock_after[index];
    const script_step *step = &script->steps[index];
    if (step->result != SC_HTTP_OK)
        return step->result;
    out->status = step->status;
    out->content_length =
        step->content_length == -2 ? (long long)step->body_len : step->content_length;
    out->retry_after = step->retry_after;
    if (step->content_type)
        snprintf(out->content_type, sizeof(out->content_type), "%s", step->content_type);
    if (step->location)
        snprintf(out->location, sizeof(out->location), "%s", step->location);
    if (step->content_range)
        snprintf(out->content_range, sizeof(out->content_range), "%s", step->content_range);
    if (step->status >= 200 && step->status < 300 && step->body_len && sink && sink->write) {
        if (sink->write(sink->userdata, (const unsigned char *)step->body, step->body_len) != 0)
            return SC_HTTP_ERR_ABORTED;
        out->bytes = step->body_len;
    }
    return SC_HTTP_OK;
}

static uint64_t g_bootstrap_fake_now_ms;

static uint64_t bootstrap_fake_clock_ms(void)
{
    return g_bootstrap_fake_now_ms;
}

static int g_alloc_free_calls;
static void *g_alloc_last_freed;

static void *failing_calloc(size_t count, size_t size)
{
    (void)count;
    (void)size;
    return NULL;
}

static void tracking_free(void *ptr)
{
    if (ptr) {
        g_alloc_free_calls++;
        g_alloc_last_freed = ptr;
    }
    free(ptr);
}

static void script_step_clock_after(script_ctx *script, int index, uint64_t *clock,
                                    uint64_t value)
{
    script->fake_clock = clock;
    script->step_sets_clock[index] = true;
    script->step_clock_after[index] = value;
}

static sc_http_request make_request(const char *url, sc_http_purpose purpose, size_t max_bytes)
{
    sc_http_request request;
    memset(&request, 0, sizeof(request));
    request.url = url;
    request.purpose = purpose;
    request.max_bytes = max_bytes;
    return request;
}

static bool file_matches(const char *name, const char *data, size_t len)
{
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", fixture_dir, name);
    size_t expected_len = 0;
    char *expected = read_file(path, &expected_len);
    if (!expected)
        return false;
    bool same = data && len == expected_len && (len == 0 || memcmp(data, expected, len) == 0);
    free(expected);
    return same;
}

static void test_http_transport(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "transport mock loads routes.json");
    if (!mock)
        return;

    mock_http_ctx mctx;
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    sc_http_transport mock_transport = {
        .perform = mock_http_perform,
        .ctx = &mctx,
        .allow_test_hosts = true,
        .resolve = NULL,
    };

    /* Success: bounded text buffer. */
    const char *search_url =
        "https://api-v2.soundcloud.com/search/tracks?q=daylight&offset=0&limit=20"
        "&linked_partitioning=1&client_id=fixture-placeholder";
    sc_http_request request = make_request(search_url, SC_HTTP_PURPOSE_API, 1024 * 1024);
    char *body = NULL;
    size_t body_len = 0;
    sc_http_response response;
    sc_http_result res =
        sc_http_get_text(&mock_transport, &request, &body, &body_len, &response);
    expect(res == SC_HTTP_OK, "http text fetch succeeds");
    expect(response.status == 200 && response.bytes == body_len &&
               file_matches("search_page1.json", body, body_len),
           "http text fetch returns fixture body and status");
    expect(strstr(response.content_type, "application/json") != NULL,
           "http text fetch reports content type");
    expect(mctx.calls == 1 && !strcmp(mctx.last_url, search_url),
           "http transport receives validated URL");
    free(body);
    body = NULL;

    /* Success: streaming callback on the cover fixture. */
    collect_sink collect;
    memset(&collect, 0, sizeof(collect));
    sc_http_sink sink = {.userdata = &collect, .write = collect_write};
    request = make_request("https://i1.sndcdn.com/artworks-synthetic-daylight-large.jpg",
                           SC_HTTP_PURPOSE_COVER, 4096);
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_OK && response.status == 200 &&
               file_matches("cover.jpg", collect.data, collect.len),
           "http streaming callback receives cover bytes");
    expect(strstr(response.content_type, "image/jpeg") != NULL && response.bytes == collect.len,
           "http streaming reports content type and byte count");

    /* Streaming in chunks exercises callback boundaries. */
    memset(&collect, 0, sizeof(collect));
    mctx.chunk_size = 32;
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_OK && file_matches("cover.jpg", collect.data, collect.len),
           "http streaming callback handles chunked delivery");
    mctx.chunk_size = 0;

    /* Test fixture playback host is only allowed in test mode. */
    const char *test_playback =
        "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
        "11111111-1111-4111-8111-111111111111/playlist.m3u8?fixture=unsigned";
    request = make_request(test_playback, SC_HTTP_PURPOSE_PLAYBACK, 4096);
    memset(&collect, 0, sizeof(collect));
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_OK && response.status == 200 &&
               file_matches("hls_aac_160k.m3u8", collect.data, collect.len),
           "fixture playback host allowed with test host flag");
    int calls_before = mctx.calls;
    sc_http_transport production_policy = mock_transport;
    production_policy.allow_test_hosts = false;
    res = sc_http_get(&production_policy, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_URL && mctx.calls == calls_before,
           "fixture playback host rejected without test host flag");

    /* Non-2xx responses expose status but never deliver a body. */
    request = make_request(
        "https://api-v2.soundcloud.com/tracks/9999999?client_id=fixture-placeholder",
        SC_HTTP_PURPOSE_API, 4096);
    body = (char *)0x1;
    body_len = 99;
    res = sc_http_get_text(&mock_transport, &request, &body, &body_len, &response);
    expect(res == SC_HTTP_ERR_STATUS && response.status == 404 && body == NULL && body_len == 0,
           "http 404 returns status error without body");
    request = make_request(
        "https://api-v2.soundcloud.com/search/tracks?q=ratelimit&offset=0&limit=20"
        "&linked_partitioning=1&client_id=fixture-placeholder",
        SC_HTTP_PURPOSE_API, 4096);
    memset(&collect, 0, sizeof(collect));
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_STATUS && response.status == 429 && response.retry_after == 7 &&
               collect.calls == 0 && response.bytes == 0,
           "http 429 returns retryAfter without delivering body");
    request = make_request(
        "https://api-v2.soundcloud.com/tracks/1000005?client_id=fixture-placeholder",
        SC_HTTP_PURPOSE_API, 4096);
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_STATUS && response.status == 503 && response.bytes == 0,
           "http 503 maps to status error");

    /* Allowlist, scheme, port, userinfo and path checks. */
    struct {
        const char *url;
        sc_http_purpose purpose;
        sc_http_result expected;
    } url_cases[] = {
        {"https://evil.example/search/tracks", SC_HTTP_PURPOSE_API, SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://api-v2.soundcloud.com.evil.example/tracks/1000001", SC_HTTP_PURPOSE_API,
         SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://soundcloud.com/search/tracks", SC_HTTP_PURPOSE_API, SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://api-v2.soundcloud.com/search/tracks", SC_HTTP_PURPOSE_WEB,
         SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://user:pass@api-v2.soundcloud.com/tracks/1000001", SC_HTTP_PURPOSE_API,
         SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://api-v2.soundcloud.com:8443/tracks/1000001", SC_HTTP_PURPOSE_API,
         SC_HTTP_ERR_FORBIDDEN_URL},
        {"http://api-v2.soundcloud.com/tracks/1000001", SC_HTTP_PURPOSE_API,
         SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://api-v2.soundcloud.com/tracks/abc", SC_HTTP_PURPOSE_API,
         SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://api-v2.soundcloud.com/tracks/1/../2", SC_HTTP_PURPOSE_API,
         SC_HTTP_ERR_INVALID_URL},
        {"https://api-v2.soundcloud.com/", SC_HTTP_PURPOSE_API, SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://soundcloud.com/foo", SC_HTTP_PURPOSE_WEB, SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://i1.sndcdn.com/favicon.ico", SC_HTTP_PURPOSE_COVER, SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://a-v2.sndcdn.com/evil.js", SC_HTTP_PURPOSE_ASSET, SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://playback.media-streaming.soundcloud.cloud/x/file.txt",
         SC_HTTP_PURPOSE_PLAYBACK, SC_HTTP_ERR_FORBIDDEN_URL},
        {"https://soundcloud.com/", SC_HTTP_PURPOSE_WEB, SC_HTTP_OK},
        {"https://www.soundcloud.com/", SC_HTTP_PURPOSE_WEB, SC_HTTP_OK},
        {"https://a-v2.sndcdn.com/assets/app.js", SC_HTTP_PURPOSE_ASSET, SC_HTTP_OK},
    };
    int forbidden_ok = 1;
    for (size_t i = 0; i < sizeof(url_cases) / sizeof(url_cases[0]); ++i) {
        request = make_request(url_cases[i].url, url_cases[i].purpose, 4096);
        memset(&collect, 0, sizeof(collect));
        res = sc_http_get(&mock_transport, &request, &sink, &response);
        if (url_cases[i].expected == SC_HTTP_OK) {
            /* Valid allowed URLs reach the (offline) mock only if routed. */
            if (res == SC_HTTP_ERR_FORBIDDEN_URL || res == SC_HTTP_ERR_INVALID_URL)
                forbidden_ok = 0;
        } else if (res != url_cases[i].expected) {
            printf("    url case failed: %s got %s\n", url_cases[i].url,
                   sc_http_result_name(res));
            forbidden_ok = 0;
        }
    }
    expect(forbidden_ok, "http URL allowlist and syntax checks");
    /* Allowed-but-unrouted cases may hit the mock; rejected cases must not. */
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    request = make_request("https://evil.example/search/tracks", SC_HTTP_PURPOSE_API, 4096);
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_URL && mctx.calls == 0,
           "wrong domain rejected before transport");

    /* Address policy and pre-connect resolve hook. */
    expect(sc_http_ip_is_public("8.8.8.8") && sc_http_ip_is_public("93.184.216.34") &&
               sc_http_ip_is_public("2606:2800:220:1:248:1893:25c8:1946"),
           "public IPv4/IPv6 addresses accepted");
    const char *private_ips[] = {
        "127.0.0.1",        "127.1.2.3",       "10.0.0.1",         "172.16.0.1",
        "172.31.255.255",   "192.168.1.1",     "169.254.1.1",      "100.64.0.1",
        "0.0.0.0",          "224.0.0.1",       "255.255.255.255",  "198.18.0.1",
        "192.0.2.1",        "::1",             "::",               "fe80::1",
        "fc00::1",          "fd12::1",         "ff02::1",          "::ffff:127.0.0.1",
        "2001:db8::1",      "",                "not-an-ip",
    };
    bool private_rejected = true;
    for (size_t i = 0; i < sizeof(private_ips) / sizeof(private_ips[0]); ++i)
        if (sc_http_ip_is_public(private_ips[i]))
            private_rejected = false;
    expect(private_rejected, "private/local/non-global IP addresses rejected");

    request = make_request("https://127.0.0.1/tracks/1000001", SC_HTTP_PURPOSE_API, 4096);
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_ADDR && mctx.calls == 0,
           "private IP literal rejected before transport");
    request = make_request("https://[::1]/tracks/1000001", SC_HTTP_PURPOSE_API, 4096);
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_ADDR && mctx.calls == 0,
           "IPv6 loopback literal rejected before transport");
    request = make_request("https://8.8.8.8/tracks/1000001", SC_HTTP_PURPOSE_API, 4096);
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_URL && mctx.calls == 0,
           "public IP literal rejected as non-allowlisted host");

    sc_http_transport resolved_transport = mock_transport;
    resolved_transport.resolve = mock_http_resolve;
    snprintf(mctx.resolved_ip, sizeof(mctx.resolved_ip), "127.0.0.1");
    request = make_request(
        "https://api-v2.soundcloud.com/tracks/1000001?client_id=fixture-placeholder",
        SC_HTTP_PURPOSE_API, 4096);
    res = sc_http_get(&resolved_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_ADDR && mctx.calls == 0,
           "private resolved peer address rejected before request");
    snprintf(mctx.resolved_ip, sizeof(mctx.resolved_ip), "10.0.0.5");
    res = sc_http_get(&resolved_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_ADDR && mctx.calls == 0,
           "RFC1918 resolved peer address rejected before request");
    snprintf(mctx.resolved_ip, sizeof(mctx.resolved_ip), "93.184.216.34");
    res = sc_http_get(&resolved_transport, &request, &sink, &response);
    expect(res == SC_HTTP_OK && response.status == 200 && mctx.calls == 1,
           "public resolved peer address reaches transport");

    /* Redirects: every hop is revalidated, capped at three. */
    script_ctx script;
    memset(&script, 0, sizeof(script));
    sc_http_transport script_transport = {
        .perform = script_perform,
        .ctx = &script,
        .allow_test_hosts = false,
        .resolve = NULL,
    };
    request = make_request("https://api-v2.soundcloud.com/tracks/1000001",
                           SC_HTTP_PURPOSE_API, 4096);
    script.count = 1;
    script.steps[0].result = SC_HTTP_OK;
    script.steps[0].status = 302;
    script.steps[0].location = "https://evil.example/tracks/1000001";
    script.steps[0].content_length = -1;
    memset(&collect, 0, sizeof(collect));
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_URL && script.calls == 1 && collect.calls == 0,
           "redirect outside allowlist rejected");

    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 1;
    script.steps[0].result = SC_HTTP_OK;
    script.steps[0].status = 301;
    script.steps[0].location = "https://192.168.1.5/tracks/1000001";
    script.steps[0].content_length = -1;
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_FORBIDDEN_ADDR && script.calls == 1 && collect.calls == 0,
           "redirect to private IP rejected");

    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 2;
    script.steps[0].result = SC_HTTP_OK;
    script.steps[0].status = 302;
    script.steps[0].location = "/resolve";
    script.steps[0].content_length = -1;
    script.steps[1].result = SC_HTTP_OK;
    script.steps[1].status = 200;
    script.steps[1].body = "{\"ok\":true}";
    script.steps[1].body_len = strlen("{\"ok\":true}");
    script.steps[1].content_length = -2;
    script.steps[1].content_type = "application/json";
    body = NULL;
    body_len = 0;
    res = sc_http_get_text(&script_transport, &request, &body, &body_len, &response);
    expect(res == SC_HTTP_OK && body && !strcmp(body, "{\"ok\":true}") && script.calls == 2 &&
               !strcmp(script.urls[1], "https://api-v2.soundcloud.com/resolve"),
           "redirect within allowlist followed and revalidated");
    free(body);
    body = NULL;

    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 8;
    for (int i = 0; i < 8; ++i) {
        script.steps[i].result = SC_HTTP_OK;
        script.steps[i].status = 302;
        script.steps[i].location = "https://api-v2.soundcloud.com/tracks/1000001";
        script.steps[i].content_length = -1;
    }
    memset(&collect, 0, sizeof(collect));
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_TOO_MANY_REDIRECTS && script.calls == 4 && collect.calls == 0,
           "redirect limit rejects the fourth redirect");

    /* Redirect hops share one transfer-timeout deadline. Each hop receives
     * only the time remaining before that deadline. */
    g_bootstrap_fake_now_ms = 1000;
    sc_http_set_clock_for_tests(bootstrap_fake_clock_ms);
    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 2;
    script.steps[0].result = SC_HTTP_OK;
    script.steps[0].status = 302;
    script.steps[0].location = "/resolve";
    script.steps[0].content_length = -1;
    script.steps[1].result = SC_HTTP_OK;
    script.steps[1].status = 302;
    script.steps[1].location = "/resolve";
    script.steps[1].content_length = -1;
    script_step_clock_after(&script, 0, &g_bootstrap_fake_now_ms, 6000);
    script_step_clock_after(&script, 1, &g_bootstrap_fake_now_ms, 11000);
    request = make_request("https://api-v2.soundcloud.com/tracks/1000001",
                           SC_HTTP_PURPOSE_API, 4096);
    request.connect_timeout_ms = 4000;
    request.transfer_timeout_ms = 10000;
    memset(&collect, 0, sizeof(collect));
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_TIMEOUT && script.calls == 2 && collect.calls == 0 &&
               script.connect_timeouts_ms[0] == 4000 &&
               script.transfer_timeouts_ms[0] == 10000 &&
               script.connect_timeouts_ms[1] == 4000 &&
               script.transfer_timeouts_ms[1] == 5000,
           "redirect hops share the request transfer deadline");

    /* Once the deadline is reached no further hop is attempted, even if the
     * previous hop returned another redirect. */
    g_bootstrap_fake_now_ms = 1000;
    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 4;
    for (int i = 0; i < 4; ++i) {
        script.steps[i].result = SC_HTTP_OK;
        script.steps[i].status = 302;
        script.steps[i].location = "/resolve";
        script.steps[i].content_length = -1;
    }
    script_step_clock_after(&script, 0, &g_bootstrap_fake_now_ms, 3000);
    script_step_clock_after(&script, 1, &g_bootstrap_fake_now_ms, 9000);
    script_step_clock_after(&script, 2, &g_bootstrap_fake_now_ms, 12000);
    request = make_request("https://api-v2.soundcloud.com/tracks/1000001",
                           SC_HTTP_PURPOSE_API, 4096);
    request.connect_timeout_ms = 4000;
    request.transfer_timeout_ms = 10000;
    memset(&collect, 0, sizeof(collect));
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_TIMEOUT && script.calls == 3 && collect.calls == 0 &&
               script.connect_timeouts_ms[0] == 4000 &&
               script.transfer_timeouts_ms[0] == 10000 &&
               script.connect_timeouts_ms[1] == 4000 &&
               script.transfer_timeouts_ms[1] == 8000 &&
               script.connect_timeouts_ms[2] == 2000 &&
               script.transfer_timeouts_ms[2] == 2000,
           "redirect chain stops when the shared deadline expires");

    /* The redirect hop clamps the connect timeout to the remaining budget. */
    g_bootstrap_fake_now_ms = 1000;
    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 2;
    script.steps[0].result = SC_HTTP_OK;
    script.steps[0].status = 302;
    script.steps[0].location = "/resolve";
    script.steps[0].content_length = -1;
    script.steps[1].result = SC_HTTP_OK;
    script.steps[1].status = 200;
    script.steps[1].body = "{\"ok\":true}";
    script.steps[1].body_len = strlen("{\"ok\":true}");
    script.steps[1].content_length = -2;
    script_step_clock_after(&script, 0, &g_bootstrap_fake_now_ms, 9000);
    request = make_request("https://api-v2.soundcloud.com/tracks/1000001",
                           SC_HTTP_PURPOSE_API, 4096);
    request.connect_timeout_ms = 4000;
    request.transfer_timeout_ms = 10000;
    body = NULL;
    body_len = 0;
    res = sc_http_get_text(&script_transport, &request, &body, &body_len, &response);
    expect(res == SC_HTTP_OK && body && !strcmp(body, "{\"ok\":true}") &&
               script.calls == 2 && script.connect_timeouts_ms[1] == 2000 &&
               script.transfer_timeouts_ms[1] == 2000,
           "redirect hop clamps connect and transfer timeout to remaining budget");
    free(body);
    body = NULL;
    sc_http_set_clock_for_tests(NULL);

    /* Timeout and TLS errors propagate; body is not delivered. */
    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 1;
    script.steps[0].result = SC_HTTP_ERR_TIMEOUT;
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_TIMEOUT && script.calls == 1 && collect.calls == 0,
           "transfer timeout propagates");

    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 1;
    script.steps[0].result = SC_HTTP_ERR_TLS;
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_TLS && script.calls == 1 && collect.calls == 0,
           "TLS verification failure propagates");

    /* Byte count mismatch is rejected. */
    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 1;
    script.steps[0].result = SC_HTTP_OK;
    script.steps[0].status = 200;
    script.steps[0].body = "abc";
    script.steps[0].body_len = 3;
    script.steps[0].content_length = 10;
    body = (char *)0x1;
    body_len = 99;
    res = sc_http_get_text(&script_transport, &request, &body, &body_len, &response);
    expect(res == SC_HTTP_ERR_TRANSPORT && body == NULL && body_len == 0,
           "Content-Length mismatch rejected");

    /* Limit overflow without Content-Length. */
    memset(&script, 0, sizeof(script));
    script_transport.ctx = &script;
    script.count = 1;
    script.steps[0].result = SC_HTTP_OK;
    script.steps[0].status = 200;
    script.steps[0].body = "0123456789";
    script.steps[0].body_len = 10;
    script.steps[0].content_length = -1;
    request = make_request("https://api-v2.soundcloud.com/tracks/1000001",
                           SC_HTTP_PURPOSE_API, 5);
    memset(&collect, 0, sizeof(collect));
    res = sc_http_get(&script_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_TOO_LARGE && collect.calls == 0,
           "limit overflow without Content-Length rejected before callback");

    /* Chunked overflow without Content-Length via the mock transport. */
    size_t cover_len = 0;
    char cover_path[1200];
    snprintf(cover_path, sizeof(cover_path), "%s/cover.jpg", fixture_dir);
    char *cover_raw = read_file(cover_path, &cover_len);
    expect(cover_raw != NULL && cover_len > 32, "cover fixture readable for limit tests");
    if (cover_raw && cover_len > 32) {
        memset(&mctx, 0, sizeof(mctx));
        mctx.mock = mock;
        mctx.resolver_result = SC_HTTP_OK;
        mctx.hide_content_length = true;
        mctx.chunk_size = 16;
        request = make_request("https://i1.sndcdn.com/artworks-synthetic-daylight-large.jpg",
                               SC_HTTP_PURPOSE_COVER, cover_len - 1);
        body = (char *)0x1;
        body_len = 99;
        res = sc_http_get_text(&mock_transport, &request, &body, &body_len, &response);
        expect(res == SC_HTTP_ERR_TOO_LARGE && body == NULL && body_len == 0,
               "chunked body over limit without Content-Length rejected");
        request.max_bytes = cover_len;
        res = sc_http_get_text(&mock_transport, &request, &body, &body_len, &response);
        expect(res == SC_HTTP_OK && body && body_len == cover_len,
               "body at exact limit accepted");
        free(body);
        body = NULL;
    }
    free(cover_raw);

    /* Callback abort stops the transfer and frees the text buffer. */
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    mctx.chunk_size = 16;
    request = make_request("https://i1.sndcdn.com/artworks-synthetic-daylight-large.jpg",
                           SC_HTTP_PURPOSE_COVER, 4096);
    memset(&collect, 0, sizeof(collect));
    collect.fail_on_call = 2;
    res = sc_http_get(&mock_transport, &request, &sink, &response);
    expect(res == SC_HTTP_ERR_ABORTED && collect.calls == 2 && collect.len == 16,
           "streaming callback abort stops transfer");
    request = make_request("https://api-v2.soundcloud.com/search/tracks?q=daylight&offset=0"
                           "&limit=20&linked_partitioning=1&client_id=fixture-placeholder",
                           SC_HTTP_PURPOSE_API, 1024 * 1024);
    body = (char *)0x1;
    body_len = 99;
    res = sc_http_get_text(&mock_transport, &request, &body, &body_len, &response);
    expect(res == SC_HTTP_OK && body != NULL, "buffer recovers after aborted transfer");
    free(body);

    sc_mock_transport_free(mock);
}

/* ------------------------------------------------------------------ */
/* SoundCloud API client (offline via injected transports)              */
/* ------------------------------------------------------------------ */

static const char *const CLIENT_PAGE_HTML =
    "<!doctype html><html><head>"
    "<script crossorigin src=\"https://a-v2.sndcdn.com/assets/0-test.js\"></script>"
    "</head></html>";

static void script_step_set(script_ctx *script, int index, int status,
                            const char *body, const char *content_type,
                            long retry_after)
{
    script_step *step = &script->steps[index];
    memset(step, 0, sizeof(*step));
    step->result = SC_HTTP_OK;
    step->status = status;
    step->body = body;
    step->body_len = body ? strlen(body) : 0;
    step->content_length = -1;
    step->content_type = content_type;
    step->retry_after = retry_after;
}

static void script_step_fail(script_ctx *script, int index, sc_http_result result)
{
    script_step *step = &script->steps[index];
    memset(step, 0, sizeof(*step));
    step->result = result;
    step->content_length = -1;
}

static sc_http_transport script_transport(script_ctx *script)
{
    sc_http_transport transport;
    memset(&transport, 0, sizeof(transport));
    transport.perform = script_perform;
    transport.ctx = script;
    return transport;
}

static void expect_client_id_extract(const char *js, const char *expected, const char *label)
{
    sc_client_id_cache_reset();
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 1, 200, js, "application/javascript", 0);
    sc_http_transport transport = script_transport(&script);
    char id[SC_CLIENT_ID_LEN + 1];
    memset(id, 0, sizeof(id));
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    if (expected)
        expect(res == SC_API_OK && !strcmp(id, expected) && script.calls == 2, label);
    else
        expect(res == SC_API_ERR_CLIENT_ID && id[0] == '\0' && script.calls == 2, label);
}

static void sleep_ms(long ms)
{
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (ms % 1000) * 1000000L;
    (void)nanosleep(&ts, NULL);
}

typedef struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    bool go;
    int perform_calls;
} parallel_shared;

static sc_http_result parallel_perform(void *ctx, const sc_http_request *request,
                                       const char *url, const sc_http_sink *sink,
                                       sc_http_transport_response *out)
{
    (void)request;
    parallel_shared *shared = ctx;
    memset(out, 0, sizeof(*out));
    out->content_length = -1;
    pthread_mutex_lock(&shared->mu);
    shared->perform_calls++;
    pthread_mutex_unlock(&shared->mu);
    sleep_ms(120);
    const char *body = NULL;
    const char *content_type = NULL;
    if (!strcmp(url, "https://soundcloud.com/")) {
        body = CLIENT_PAGE_HTML;
        content_type = "text/html";
    } else if (!strcmp(url, "https://a-v2.sndcdn.com/assets/0-test.js")) {
        body = "window.__x = {client_id:\"" FIXTURE_CLIENT_ID "\"};";
        content_type = "application/javascript";
    } else {
        return SC_HTTP_ERR_TRANSPORT;
    }
    out->status = 200;
    snprintf(out->content_type, sizeof(out->content_type), "%s", content_type);
    size_t len = strlen(body);
    if (sink && sink->write && len) {
        if (sink->write(sink->userdata, (const unsigned char *)body, len) != 0)
            return SC_HTTP_ERR_ABORTED;
        out->bytes = len;
    }
    return SC_HTTP_OK;
}

typedef struct {
    parallel_shared *shared;
    sc_http_transport transport;
    sc_api_result result;
    char id[SC_CLIENT_ID_LEN + 1];
} parallel_worker;

static void *parallel_worker_main(void *arg)
{
    parallel_worker *worker = arg;
    pthread_mutex_lock(&worker->shared->mu);
    while (!worker->shared->go)
        pthread_cond_wait(&worker->shared->cv, &worker->shared->mu);
    pthread_mutex_unlock(&worker->shared->mu);
    worker->result = sc_get_client_id(&worker->transport, NULL, worker->id);
    return NULL;
}

static void test_client_id_bootstrap(void)
{
    expect(strlen(FIXTURE_CLIENT_ID) == SC_CLIENT_ID_LEN,
           "fixture client_id placeholder is 32 characters");
    expect(strlen(TEST_CLIENT_ID_A) == SC_CLIENT_ID_LEN &&
               strlen(TEST_CLIENT_ID_B) == SC_CLIENT_ID_LEN,
           "test client_id literals are 32 characters");

    expect_client_id_extract("var a = {client_id:\"" TEST_CLIENT_ID_A "\"};",
                             TEST_CLIENT_ID_A,
                             "extract client_id from double-quoted JS literal");
    expect_client_id_extract("var a = {client_id: '" TEST_CLIENT_ID_A "'};",
                             TEST_CLIENT_ID_A,
                             "extract client_id from single-quoted JS literal");
    expect_client_id_extract("var a = { client_id = \"" TEST_CLIENT_ID_A "\" };",
                             TEST_CLIENT_ID_A,
                             "extract client_id from whitespace-separated assignment");
    expect_client_id_extract("var u = \"?client_id=" TEST_CLIENT_ID_A "&limit=20\";",
                             TEST_CLIENT_ID_A,
                             "extract client_id from unquoted query assignment");
    expect_client_id_extract("var a = {\"client_id\":\"" TEST_CLIENT_ID_A "\"};",
                             TEST_CLIENT_ID_A,
                             "extract client_id from quoted object key");
    expect_client_id_extract("var x = {foo_client_id:\"" TEST_CLIENT_ID_B "\"};"
                             "var a = {client_id:\"" TEST_CLIENT_ID_A "\"};",
                             TEST_CLIENT_ID_A,
                             "skip prefixed client_id-like identifiers");
    expect_client_id_extract("var a = {client_id:\"" TEST_CLIENT_ID_A "x\"};", NULL,
                             "reject longer-than-32 client_id tokens");
    expect_client_id_extract("var a = {client_id:\"short\"};"
                             "var b = {client_id:\"" TEST_CLIENT_ID_B "\"};",
                             TEST_CLIENT_ID_B,
                             "skip malformed literal and keep scanning");

    sc_client_id_cache_reset();
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200,
                    "<SCRIPT SRC=\"//a-v2.sndcdn.com/assets/0-test.js\"></SCRIPT>",
                    "text/html", 0);
    script_step_set(&script, 1, 200, "var a={client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    sc_http_transport transport = script_transport(&script);
    char id[SC_CLIENT_ID_LEN + 1];
    memset(id, 0, sizeof(id));
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, TEST_CLIENT_ID_A) && script.calls == 2 &&
               !strcmp(script.urls[1], "https://a-v2.sndcdn.com/assets/0-test.js"),
           "protocol-relative player script URL is normalized to https");

    /* Missing template: fetched script but no 32-char client_id. */
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 1, 200, "var a = {client_id:\"short\"};",
                    "application/javascript", 0);
    transport = script_transport(&script);
    res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_ERR_CLIENT_ID && script.calls == 2 &&
               !strcmp(sc_api_result_name(res), "client_id_unavailable"),
           "missing client_id template yields clear error without crash");

    /* No candidate scripts on the page. */
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, "<html><body>no player scripts</body></html>",
                    "text/html", 0);
    transport = script_transport(&script);
    res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_ERR_CLIENT_ID && script.calls == 1,
           "page without player scripts yields client_id error");

    /* Script count is bounded: extra tags beyond SC_CLIENT_ID_MAX_SCRIPTS are
     * not fetched and no client_id still yields the clear error. */
    char page[16384];
    size_t used = 0;
    page[0] = '\0';
    const int extra_scripts = 3;
    for (int i = 0; i < SC_CLIENT_ID_MAX_SCRIPTS + extra_scripts &&
                    used + 128 < sizeof(page);
         ++i)
        used += (size_t)snprintf(page + used, sizeof(page) - used,
                                 "<script src=\"https://a-v2.sndcdn.com/assets/%d.js\"></script>",
                                 i);
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 1 + SC_CLIENT_ID_MAX_SCRIPTS + extra_scripts;
    script_step_set(&script, 0, 200, page, "text/html", 0);
    for (int i = 1; i < script.count; ++i)
        script_step_set(&script, i, 200, "var a = 1;", "application/javascript", 0);
    transport = script_transport(&script);
    res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_ERR_CLIENT_ID && script.calls == 1 + SC_CLIENT_ID_MAX_SCRIPTS,
           "client_id script fetch count is bounded");

    /* Early exit: when an early script contains the id, later scripts are not
     * downloaded. */
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 1 + 3;
    script_step_set(&script, 0, 200,
                    "<script src=\"https://a-v2.sndcdn.com/assets/0-early.js\"></script>"
                    "<script src=\"https://a-v2.sndcdn.com/assets/1-later.js\"></script>"
                    "<script src=\"https://a-v2.sndcdn.com/assets/2-more.js\"></script>",
                    "text/html", 0);
    script_step_set(&script, 1, 200, "var a = {client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    script_step_set(&script, 2, 200, "var b = {client_id:\"" TEST_CLIENT_ID_B "\"};",
                    "application/javascript", 0);
    script_step_set(&script, 3, 200, "var c = {client_id:\"" TEST_CLIENT_ID_B "\"};",
                    "application/javascript", 0);
    transport = script_transport(&script);
    memset(id, 0, sizeof(id));
    res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, TEST_CLIENT_ID_A) && script.calls == 2 &&
               !strcmp(script.urls[1], "https://a-v2.sndcdn.com/assets/0-early.js"),
           "client_id search stops downloading after early find");

    /* A failed asset download does not stop the scan of later scripts. */
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 1 + 2;
    script_step_set(&script, 0, 200,
                    "<script src=\"https://a-v2.sndcdn.com/assets/0-broken.js\"></script>"
                    "<script src=\"https://a-v2.sndcdn.com/assets/1-good.js\"></script>",
                    "text/html", 0);
    script_step_fail(&script, 1, SC_HTTP_ERR_TIMEOUT);
    script_step_set(&script, 2, 200, "var a = {client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    transport = script_transport(&script);
    memset(id, 0, sizeof(id));
    res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, TEST_CLIENT_ID_A) && script.calls == 3 &&
               !strcmp(script.urls[2], "https://a-v2.sndcdn.com/assets/1-good.js"),
           "failed script download continues to later scripts");

    /* Allocation failure for the script list returns no_memory and frees the
     * already downloaded page body. */
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 1, 200, "var a = {client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    transport = script_transport(&script);
    g_alloc_free_calls = 0;
    g_alloc_last_freed = NULL;
    sc_client_id_set_allocator_for_tests(failing_calloc, tracking_free);
    memset(id, 0, sizeof(id));
    res = sc_get_client_id(&transport, NULL, id);
    sc_client_id_set_allocator_for_tests(NULL, NULL);
    expect(res == SC_API_ERR_NO_MEMORY && !strcmp(sc_api_result_name(res), "no_memory") &&
               !strcmp(sc_api_error_code(res), "upstream_error") &&
               script.calls == 1 && g_alloc_free_calls == 1 && g_alloc_last_freed != NULL,
           "client_id script list allocation failure returns no_memory and frees page");
    sc_client_id_cache_reset();

    /* Total bootstrap deadline: request timeouts are clamped to the remaining
     * budget and remaining scripts are skipped after it expires. */
    g_bootstrap_fake_now_ms = 1000;
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 1 + 3;
    script_step_set(&script, 0, 200,
                    "<script src=\"https://a-v2.sndcdn.com/assets/0-a.js\"></script>"
                    "<script src=\"https://a-v2.sndcdn.com/assets/1-b.js\"></script>"
                    "<script src=\"https://a-v2.sndcdn.com/assets/2-c.js\"></script>",
                    "text/html", 0);
    for (int i = 1; i <= 3; ++i)
        script_step_set(&script, i, 200, "var a = 1;", "application/javascript", 0);
    /* The page uses its full 30 s transfer timeout (leaving 15 s of the 45 s
     * budget); the first script uses 10 s, so the second script is clamped to
     * 5 s and consumes the rest before the third script would start. */
    script_step_clock_after(&script, 0, &g_bootstrap_fake_now_ms, 1000 + 30000);
    script_step_clock_after(&script, 1, &g_bootstrap_fake_now_ms, 1000 + 40000);
    script_step_clock_after(&script, 2, &g_bootstrap_fake_now_ms,
                            1000 + SC_CLIENT_ID_TOTAL_BUDGET_MS);
    sc_client_id_set_clock_for_tests(bootstrap_fake_clock_ms);
    sc_http_set_clock_for_tests(bootstrap_fake_clock_ms);
    transport = script_transport(&script);
    res = sc_get_client_id(&transport, NULL, id);
    sc_client_id_set_clock_for_tests(NULL);
    sc_http_set_clock_for_tests(NULL);
    expect(res == SC_API_ERR_CLIENT_ID && script.calls == 3 &&
               script.connect_timeouts_ms[0] == 10000 &&
               script.transfer_timeouts_ms[0] == 30000 &&
               script.connect_timeouts_ms[1] == 10000 &&
               script.transfer_timeouts_ms[1] == 15000 &&
               script.connect_timeouts_ms[2] == 5000 &&
               script.transfer_timeouts_ms[2] == 5000,
           "client_id bootstrap clamps request timeouts and stops at total deadline");

    /* Redirect hops within one bootstrap request also share the remaining
     * 45 s budget: each hop gets only what is left at that point. */
    g_bootstrap_fake_now_ms = 1000;
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 3;
    script_step_set(&script, 0, 200,
                    "<script src=\"https://a-v2.sndcdn.com/assets/0-redirect.js\"></script>",
                    "text/html", 0);
    script_step_set(&script, 1, 0, NULL, NULL, 0);
    script.steps[1].status = 302;
    script.steps[1].location = "/assets/0-final.js";
    script_step_set(&script, 2, 200, "var a = {client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    script_step_clock_after(&script, 0, &g_bootstrap_fake_now_ms, 1000 + 30000);
    script_step_clock_after(&script, 1, &g_bootstrap_fake_now_ms, 1000 + 40000);
    sc_client_id_set_clock_for_tests(bootstrap_fake_clock_ms);
    sc_http_set_clock_for_tests(bootstrap_fake_clock_ms);
    transport = script_transport(&script);
    memset(id, 0, sizeof(id));
    res = sc_get_client_id(&transport, NULL, id);
    sc_client_id_set_clock_for_tests(NULL);
    sc_http_set_clock_for_tests(NULL);
    expect(res == SC_API_OK && !strcmp(id, TEST_CLIENT_ID_A) && script.calls == 3 &&
               !strcmp(script.urls[1], "https://a-v2.sndcdn.com/assets/0-redirect.js") &&
               !strcmp(script.urls[2], "https://a-v2.sndcdn.com/assets/0-final.js") &&
               script.connect_timeouts_ms[1] == 10000 &&
               script.transfer_timeouts_ms[1] == 15000 &&
               script.connect_timeouts_ms[2] == 5000 &&
               script.transfer_timeouts_ms[2] == 5000,
           "client_id bootstrap redirect hops use the remaining 45 s budget");

    /* A redirect chain that uses up the remaining bootstrap budget stops
     * without performing another hop. */
    g_bootstrap_fake_now_ms = 1000;
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 5;
    script_step_set(&script, 0, 200,
                    "<script src=\"https://a-v2.sndcdn.com/assets/0-loop.js\"></script>",
                    "text/html", 0);
    for (int i = 1; i < script.count; ++i) {
        script_step_set(&script, i, 0, NULL, NULL, 0);
        script.steps[i].status = 302;
        script.steps[i].location = "/assets/0-loop.js";
    }
    script_step_clock_after(&script, 0, &g_bootstrap_fake_now_ms, 1000 + 30000);
    script_step_clock_after(&script, 1, &g_bootstrap_fake_now_ms, 1000 + 40000);
    script_step_clock_after(&script, 2, &g_bootstrap_fake_now_ms,
                            1000 + SC_CLIENT_ID_TOTAL_BUDGET_MS);
    sc_client_id_set_clock_for_tests(bootstrap_fake_clock_ms);
    sc_http_set_clock_for_tests(bootstrap_fake_clock_ms);
    transport = script_transport(&script);
    memset(id, 0, sizeof(id));
    res = sc_get_client_id(&transport, NULL, id);
    sc_client_id_set_clock_for_tests(NULL);
    sc_http_set_clock_for_tests(NULL);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && script.calls == 3 &&
               script.transfer_timeouts_ms[1] == 15000 &&
               script.transfer_timeouts_ms[2] == 5000 && id[0] == '\0',
           "client_id bootstrap redirect chain stops at the 45 s deadline");

    /* Defensive: if a transport reports time past the deadline after the page,
     * no script is requested. */
    g_bootstrap_fake_now_ms = 1000;
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 1 + 1;
    script_step_set(&script, 0, 200,
                    "<script src=\"https://a-v2.sndcdn.com/assets/0-a.js\"></script>",
                    "text/html", 0);
    script_step_set(&script, 1, 200, "var a = {client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    script_step_clock_after(&script, 0, &g_bootstrap_fake_now_ms,
                            1000 + SC_CLIENT_ID_TOTAL_BUDGET_MS);
    sc_client_id_set_clock_for_tests(bootstrap_fake_clock_ms);
    sc_http_set_clock_for_tests(bootstrap_fake_clock_ms);
    transport = script_transport(&script);
    res = sc_get_client_id(&transport, NULL, id);
    sc_client_id_set_clock_for_tests(NULL);
    sc_http_set_clock_for_tests(NULL);
    expect(res == SC_API_ERR_CLIENT_ID && script.calls == 1,
           "client_id bootstrap stops before scripts when total budget is spent");

    /* Page transport failure propagates as service unavailable. */
    sc_client_id_cache_reset();
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_fail(&script, 0, SC_HTTP_ERR_TIMEOUT);
    transport = script_transport(&script);
    res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && script.calls == 1,
           "client_id page timeout maps to service unavailable");

    /* Page and asset fetched via mock fixture transport, then cached. */
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads for client_id cache test");
    if (mock) {
        mock_http_ctx mctx;
        memset(&mctx, 0, sizeof(mctx));
        mctx.mock = mock;
        mctx.resolver_result = SC_HTTP_OK;
        sc_http_transport mock_transport = {
            .perform = mock_http_perform,
            .ctx = &mctx,
            .allow_test_hosts = true,
            .resolve = NULL,
        };
        sc_client_id_cache_reset();
        char cached[SC_CLIENT_ID_LEN + 1];
        memset(cached, 0, sizeof(cached));
        res = sc_get_client_id(&mock_transport, NULL, cached);
        expect(res == SC_API_OK && !strcmp(cached, FIXTURE_CLIENT_ID) &&
                   mctx.calls == 10 &&
                   !strcmp(mctx.last_url,
                           "https://a-v2.sndcdn.com/assets/8-player-fixture.js"),
               "cold client_id fetch scans page assets through the ninth script fixture");
        int calls_after_cold = mctx.calls;
        char again[SC_CLIENT_ID_LEN + 1];
        memset(again, 0, sizeof(again));
        res = sc_get_client_id(&mock_transport, NULL, again);
        expect(res == SC_API_OK && !strcmp(again, FIXTURE_CLIENT_ID) &&
                   mctx.calls == calls_after_cold,
               "second client_id request is served from RAM without network");
        sc_mock_transport_free(mock);
    }

    /* Concurrent callers: one fetch, all wait and receive the same id. */
    sc_client_id_cache_reset();
    parallel_shared shared;
    memset(&shared, 0, sizeof(shared));
    pthread_mutex_init(&shared.mu, NULL);
    pthread_cond_init(&shared.cv, NULL);
    parallel_worker workers[8];
    pthread_t threads[8];
    for (int i = 0; i < 8; ++i) {
        memset(&workers[i], 0, sizeof(workers[i]));
        workers[i].shared = &shared;
        workers[i].transport.perform = parallel_perform;
        workers[i].transport.ctx = &shared;
        workers[i].transport.allow_test_hosts = false;
        pthread_create(&threads[i], NULL, parallel_worker_main, &workers[i]);
    }
    pthread_mutex_lock(&shared.mu);
    shared.go = true;
    pthread_cond_broadcast(&shared.cv);
    pthread_mutex_unlock(&shared.mu);
    bool all_ok = true;
    for (int i = 0; i < 8; ++i) {
        pthread_join(threads[i], NULL);
        if (workers[i].result != SC_API_OK ||
            strcmp(workers[i].id, FIXTURE_CLIENT_ID) != 0)
            all_ok = false;
    }
    pthread_mutex_lock(&shared.mu);
    int parallel_calls = shared.perform_calls;
    pthread_mutex_unlock(&shared.mu);
    expect(all_ok, "parallel client_id callers all receive the cached id");
    expect(parallel_calls == 2, "parallel client_id callers cause one page+asset fetch");
    pthread_cond_destroy(&shared.cv);
    pthread_mutex_destroy(&shared.mu);
    sc_client_id_cache_reset();
}

static void test_api_requests(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads for API tests");
    if (!mock)
        return;
    mock_http_ctx mctx;
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    sc_http_transport transport = {
        .perform = mock_http_perform,
        .ctx = &mctx,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    sc_client_id_cache_reset();
    char id[SC_CLIENT_ID_LEN + 1];
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, FIXTURE_CLIENT_ID),
           "client_id cached before API request tests");
    int calls_before = mctx.calls;

    sc_api_status st;
    char *body = NULL;
    size_t body_len = 0;
    sc_api_param search_params[] = {
        {"q", "daylight"},
        {"offset", "0"},
        {"limit", "20"},
        {"linked_partitioning", "1"},
    };
    res = sc_api_get(&transport, NULL, "/search/tracks", search_params, 4, 0, &body,
                     &body_len, &st);
    expect(res == SC_API_OK && st.result == SC_API_OK && st.status == 200 && body &&
               file_matches("search_page1.json", body, body_len),
           "api get returns upstream search body");
    expect(mctx.calls == calls_before + 1 &&
               strstr(mctx.last_url, "/search/tracks?q=daylight&offset=0&limit=20"
                                     "&linked_partitioning=1&client_id=" FIXTURE_CLIENT_ID) != NULL,
           "api get builds query with client_id appended");
    expect(body && !strstr(body, FIXTURE_CLIENT_ID),
           "api response does not include acquired client_id");
    free(body);
    body = NULL;
    body_len = 0;

    /* UTF-8 query values are percent-encoded. */
    sc_api_param utf8_params[] = {
        {"q", "\xD1\x82\xD0\xB5\xD1\x81\xD1\x82 \xD0\xBC\xD0\xB8\xD1\x80"},
        {"offset", "0"},
        {"limit", "20"},
        {"linked_partitioning", "1"},
    };
    res = sc_api_get(&transport, NULL, "/search/tracks", utf8_params, 4, 0, &body,
                     &body_len, &st);
    expect(res == SC_API_OK && st.status == 200 && body &&
               file_matches("search_page1.json", body, body_len),
           "api UTF-8 search succeeds via mock route");
    expect(strstr(mctx.last_url,
                  "q=%D1%82%D0%B5%D1%81%D1%82%20%D0%BC%D0%B8%D1%80&offset=0&limit=20"
                  "&linked_partitioning=1&client_id=" FIXTURE_CLIENT_ID) != NULL,
           "api get percent-encodes UTF-8 query values");
    bool ascii_url = true;
    for (const unsigned char *p = (const unsigned char *)mctx.last_url; *p; ++p)
        if (*p >= 0x7f)
            ascii_url = false;
    expect(ascii_url, "api request URL stays ASCII after percent-encoding");
    free(body);
    body = NULL;
    body_len = 0;

    /* Reserved characters in a URL parameter are encoded. */
    sc_api_param resolve_params[] = {
        {"url", "https://soundcloud.com/synthetic-artist/daylight-test-tone"},
    };
    res = sc_api_get(&transport, NULL, "/resolve", resolve_params, 1, 0, &body, &body_len,
                     &st);
    expect(res == SC_API_OK && st.status == 200 && body &&
               file_matches("resolve_track.json", body, body_len),
           "api resolve returns fixture body");
    expect(strstr(mctx.last_url,
                  "url=https%3A%2F%2Fsoundcloud.com%2Fsynthetic-artist%2Fdaylight-test-tone"
                  "&client_id=" FIXTURE_CLIENT_ID) != NULL,
           "api get percent-encodes reserved parameter bytes");
    free(body);
    body = NULL;
    body_len = 0;

    body = (char *)0x1;
    body_len = 99;
    res = sc_api_get(&transport, NULL, "/tracks/9999999", NULL, 0, 0, &body, &body_len, &st);
    expect(res == SC_API_ERR_NOT_FOUND && st.result == SC_API_ERR_NOT_FOUND &&
               st.status == 404 && body == NULL && body_len == 0 &&
               !strcmp(sc_api_error_code(res), "not_found"),
           "api 404 returns not_found without body");

    sc_api_param rate_params[] = {
        {"q", "ratelimit"},
        {"offset", "0"},
        {"limit", "20"},
        {"linked_partitioning", "1"},
    };
    body = (char *)0x1;
    body_len = 99;
    res = sc_api_get(&transport, NULL, "/search/tracks", rate_params, 4, 0, &body,
                     &body_len, &st);
    expect(res == SC_API_ERR_RATE_LIMITED && st.result == SC_API_ERR_RATE_LIMITED &&
               st.status == 429 && st.retry_after == 7 && body == NULL && body_len == 0 &&
               !strcmp(sc_api_error_code(res), "rate_limited"),
           "api 429 returns rate_limited with Retry-After seconds");

    body = (char *)0x1;
    body_len = 99;
    res = sc_api_get(&transport, NULL, "/tracks/1000005", NULL, 0, 0, &body, &body_len, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE &&
               st.result == SC_API_ERR_SERVICE_UNAVAILABLE && st.status == 503 &&
               body == NULL && body_len == 0 &&
               !strcmp(sc_api_error_code(res), "upstream_unavailable"),
           "api 503 maps to service unavailable");

    /* Argument validation and no file/state writes. */
    calls_before = mctx.calls;
    body = (char *)0x1;
    body_len = 99;
    res = sc_api_get(&transport, NULL, "/tracks/1000001?client_id=x", NULL, 0, 0, &body,
                     &body_len, &st);
    expect(res == SC_API_ERR_ARGUMENT && body == NULL && body_len == 0 &&
               mctx.calls == calls_before,
           "api rejects path with embedded query before transport");
    res = sc_api_get(&transport, NULL, "tracks/1000001", NULL, 0, 0, &body, &body_len, &st);
    expect(res == SC_API_ERR_ARGUMENT && body == NULL && mctx.calls == calls_before,
           "api rejects path without leading slash");
    FILE *state = fopen(".fiio-disc-host/state.json", "rb");
    expect(state == NULL, "api does not write .fiio-disc-host/state.json");
    if (state)
        fclose(state);
    state = fopen("state.json", "rb");
    expect(state == NULL, "api does not write state.json");
    if (state)
        fclose(state);

    sc_mock_transport_free(mock);
    sc_client_id_cache_reset();
}

static void test_api_auth_refresh(void)
{
    const char *ok_body = "{\"id\":1000001,\"kind\":\"track\"}";
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 6;
    script_step_set(&script, 0, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 1, 200, "var a={client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    script_step_set(&script, 2, 401, NULL, "", 0);
    script_step_set(&script, 3, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 4, 200, "var a={client_id:\"" TEST_CLIENT_ID_B "\"};",
                    "application/javascript", 0);
    script_step_set(&script, 5, 200, ok_body, "application/json; charset=utf-8", 0);
    sc_http_transport transport = script_transport(&script);
    sc_client_id_cache_reset();
    char *body = NULL;
    size_t body_len = 0;
    sc_api_status st;
    sc_api_result res = sc_api_get(&transport, NULL, "/tracks/1000001", NULL, 0, 0, &body,
                                   &body_len, &st);
    expect(res == SC_API_OK && st.result == SC_API_OK && st.status == 200 && body &&
               !strcmp(body, ok_body) && body_len == strlen(ok_body),
           "401 invalidates client_id, refreshes once and retries successfully");
    expect(script.calls == 6 &&
               strstr(script.urls[2], "client_id=" TEST_CLIENT_ID_A) != NULL &&
               strstr(script.urls[5], "client_id=" TEST_CLIENT_ID_B) != NULL &&
               strstr(script.urls[2], TEST_CLIENT_ID_B) == NULL &&
               strstr(script.urls[5], TEST_CLIENT_ID_A) == NULL,
           "refresh retries with new client_id and no extra requests");
    expect(body && !strstr(body, TEST_CLIENT_ID_A) && !strstr(body, TEST_CLIENT_ID_B),
           "api success response carries no client_id values");
    free(body);
    body = NULL;
    char cached[SC_CLIENT_ID_LEN + 1];
    memset(cached, 0, sizeof(cached));
    res = sc_get_client_id(&transport, NULL, cached);
    expect(res == SC_API_OK && !strcmp(cached, TEST_CLIENT_ID_B) && script.calls == 6,
           "refreshed client_id is cached in RAM");

    /* Second consecutive 401 returns service_unavailable after bounded attempts. */
    memset(&script, 0, sizeof(script));
    script.count = 6;
    script_step_set(&script, 0, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 1, 200, "var a={client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    script_step_set(&script, 2, 401, NULL, "", 0);
    script_step_set(&script, 3, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 4, 200, "var a={client_id:\"" TEST_CLIENT_ID_B "\"};",
                    "application/javascript", 0);
    script_step_set(&script, 5, 401, NULL, "", 0);
    transport = script_transport(&script);
    sc_client_id_cache_reset();
    body = (char *)0x1;
    body_len = 99;
    res = sc_api_get(&transport, NULL, "/tracks/1000001", NULL, 0, 0, &body, &body_len,
                     &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE &&
               st.result == SC_API_ERR_SERVICE_UNAVAILABLE && st.status == 401 &&
               body == NULL && body_len == 0 && script.calls == 6,
           "two 401 responses return service_unavailable without loops");
    expect(!strcmp(sc_api_result_name(res), "service_unavailable") &&
               !strcmp(sc_api_error_code(res), "upstream_unavailable"),
           "second 401 maps to service_unavailable contract code");
    sc_client_id_cache_reset();
}

static void test_api_transport_errors(void)
{
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 3;
    script_step_set(&script, 0, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 1, 200, "var a={client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    script_step_fail(&script, 2, SC_HTTP_ERR_TIMEOUT);
    sc_http_transport transport = script_transport(&script);
    sc_client_id_cache_reset();
    char *body = (char *)0x1;
    size_t body_len = 99;
    sc_api_status st;
    sc_api_result res = sc_api_get(&transport, NULL, "/tracks/1000001", NULL, 0, 0, &body,
                                   &body_len, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && st.status == 0 && body == NULL &&
               body_len == 0 && script.calls == 3,
           "api timeout maps to service unavailable without retry");
    sc_client_id_cache_reset();
}


/* ------------------------------------------------------------------ */
/* Search and direct-link resolution (S4)                               */
/* ------------------------------------------------------------------ */

static void warm_fixture_client_id(void)
{
    sc_client_id_cache_reset();
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, CLIENT_PAGE_HTML, "text/html", 0);
    script_step_set(&script, 1, 200,
                    "var a={client_id:\"" TEST_CLIENT_ID_A "\"};",
                    "application/javascript", 0);
    sc_http_transport transport = script_transport(&script);
    char id[SC_CLIENT_ID_LEN + 1];
    memset(id, 0, sizeof(id));
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, TEST_CLIENT_ID_A) && script.calls == 2,
           "warm client_id cache for S4 custom tests");
}

static sc_api_result search_custom(const char *query, const char *offset,
                                   const char *body, sc_page *page,
                                   sc_api_status *status, script_ctx *script)
{
    memset(script, 0, sizeof(*script));
    script->count = 1;
    script_step_set(script, 0, 200, body, "application/json; charset=utf-8", 0);
    sc_http_transport transport = script_transport(script);
    return sc_search_tracks(&transport, NULL, query, offset, page, status);
}

static sc_api_result resolve_custom(const char *url, const char *body,
                                    sc_track *track, sc_api_status *status,
                                    script_ctx *script)
{
    memset(script, 0, sizeof(*script));
    script->count = 1;
    script_step_set(script, 0, 200, body, "application/json; charset=utf-8", 0);
    sc_http_transport transport = script_transport(script);
    return sc_resolve_track(&transport, NULL, url, track, status);
}

static bool text_leaks_client_id(const char *text)
{
    if (!text)
        return false;
    return strstr(text, FIXTURE_CLIENT_ID) || strstr(text, TEST_CLIENT_ID_A) ||
           strstr(text, TEST_CLIENT_ID_B) || strstr(text, "client_id");
}

static bool track_matches_expected(const sc_track *got, const json_val *exp,
                                   const char *label)
{
    char what[256];
    if (!exp || exp->type != JV_OBJ) {
        snprintf(what, sizeof(what), "%s: expected Track object", label);
        expect(false, what);
        return false;
    }
    const char *id = str_field(exp, "id");
    const char *title = str_field(exp, "title");
    const char *artist = str_field(exp, "artist");
    const char *permalink = str_field(exp, "permalink");
    const json_val *duration = field(exp, "durationMs");
    const json_val *cover = field(exp, "hasCover");
    const json_val *reason = field(exp, "unavailableReason");
    bool ok = id && title && artist && permalink && duration && duration->type == JV_NUM &&
              cover && cover->type == JV_BOOL && reason &&
              !strcmp(got->id, id) && got->title && !strcmp(got->title, title) &&
              got->artist && !strcmp(got->artist, artist) && got->permalink &&
              !strcmp(got->permalink, permalink) &&
              fabs((double)got->duration_ms - duration->num) < 0.5 &&
              got->has_cover == cover->boolean;
    if (reason->type == JV_NULL)
        ok = ok && got->unavailable_reason == NULL;
    else if (reason->type == JV_STR)
        ok = ok && got->unavailable_reason &&
             !strcmp(got->unavailable_reason, reason->str);
    else
        ok = false;
    ok = ok && !text_leaks_client_id(got->id) && !text_leaks_client_id(got->title) &&
         !text_leaks_client_id(got->artist) && !text_leaks_client_id(got->permalink) &&
         !text_leaks_client_id(got->unavailable_reason);
    snprintf(what, sizeof(what), "%s: matches expected Track contract", label);
    expect(ok, what);
    return ok;
}

static bool page_matches_expected(const sc_page *page, const char *name)
{
    json_val doc;
    char *raw = load_fixture(name, &doc);
    const json_val *items = field(&doc, "items");
    const json_val *next = field(&doc, "nextOffset");
    bool ok = doc.type == JV_OBJ && items && items->type == JV_ARR &&
              next && (next->type == JV_NULL || next->type == JV_NUM) &&
              page->count == (size_t)items->count;
    if (ok) {
        if (next->type == JV_NULL)
            ok = !page->has_next_offset;
        else
            ok = page->has_next_offset &&
                 page->next_offset == (uint64_t)next->num;
    }
    char what[256];
    snprintf(what, sizeof(what), "%s: count and nextOffset", name);
    expect(ok, what);
    if (ok) {
        for (size_t i = 0; i < page->count; ++i) {
            char label[256];
            snprintf(label, sizeof(label), "%s item %zu", name, i);
            ok = track_matches_expected(&page->items[i], &items->children[i], label) && ok;
        }
    }
    release_fixture(raw, &doc);
    return ok;
}

static void test_search_tracks(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads for search tests");
    if (!mock)
        return;
    mock_http_ctx mctx;
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    sc_http_transport transport = {
        .perform = mock_http_perform,
        .ctx = &mctx,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    sc_client_id_cache_reset();
    char id[SC_CLIENT_ID_LEN + 1];
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, FIXTURE_CLIENT_ID),
           "client_id cached for search fixture tests");

    sc_page page;
    sc_api_status st;
    int calls_before = mctx.calls;
    res = sc_search_tracks(&transport, NULL, "daylight", NULL, &page, &st);
    expect(res == SC_API_OK && st.result == SC_API_OK && st.status == 200,
           "search page 1 succeeds");
    expect(mctx.calls == calls_before + 1 &&
               strstr(mctx.last_url,
                      "/search/tracks?q=daylight&offset=0&limit=20"
                      "&linked_partitioning=1&client_id=" FIXTURE_CLIENT_ID) != NULL,
           "search requests limit=20, default offset=0 and linked_partitioning=1");
    expect(page.count == 2 && page.has_next_offset && page.next_offset == 2,
           "search page 1 exposes only nextOffset=2");
    page_matches_expected(&page, "expected/search_page1.json");
    sc_page_free(&page);
    expect(page.items == NULL && page.count == 0 && !page.has_next_offset &&
               page.next_offset == 0,
           "sc_page_free resets the Page");

    calls_before = mctx.calls;
    res = sc_search_tracks(&transport, NULL, "daylight", "2", &page, &st);
    expect(res == SC_API_OK && st.status == 200 && mctx.calls == calls_before + 1 &&
               strstr(mctx.last_url, "q=daylight&offset=2&limit=20") != NULL,
           "search page 2 requests offset=2");
    expect(page.count == 1 && !page.has_next_offset && page.items &&
               page.items[0].unavailable_reason &&
               !strcmp(page.items[0].unavailable_reason, "blocked"),
           "last search page has null nextOffset and blocked track");
    page_matches_expected(&page, "expected/search_page2.json");
    sc_page_free(&page);

    calls_before = mctx.calls;
    res = sc_search_tracks(&transport, NULL,
                           "\xD1\x82\xD0\xB5\xD1\x81\xD1\x82 \xD0\xBC\xD0\xB8\xD1\x80",
                           "0", &page, &st);
    expect(res == SC_API_OK && mctx.calls == calls_before + 1 &&
               strstr(mctx.last_url,
                      "q=%D1%82%D0%B5%D1%81%D1%82%20%D0%BC%D0%B8%D1%80"
                      "&offset=0&limit=20&linked_partitioning=1") != NULL,
           "Cyrillic search query is percent-encoded and routed");
    page_matches_expected(&page, "expected/search_page1.json");
    sc_page_free(&page);

    calls_before = mctx.calls;
    res = sc_search_tracks(&transport, NULL, "  daylight \t", NULL, &page, &st);
    expect(res == SC_API_OK && mctx.calls == calls_before + 1 &&
               strstr(mctx.last_url, "q=daylight&offset=0") != NULL,
           "search trims surrounding whitespace before the request");
    sc_page_free(&page);

    res = sc_search_tracks(&transport, NULL, "ratelimit", NULL, &page, &st);
    expect(res == SC_API_ERR_RATE_LIMITED && st.result == SC_API_ERR_RATE_LIMITED &&
               st.status == 429 && st.retry_after == 7 && page.count == 0 &&
               page.items == NULL &&
               !strcmp(sc_api_error_code(res), "rate_limited"),
           "search propagates rate limit with retry_after");

    sc_mock_transport_free(mock);
    sc_client_id_cache_reset();
}

static void test_search_validation(void)
{
    sc_client_id_cache_reset();
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 0;
    sc_http_transport transport = script_transport(&script);
    sc_page page;
    sc_api_status st;

    char query_201[202];
    memset(query_201, 'a', 201);
    query_201[201] = '\0';
    char query_200[201];
    memset(query_200, 'a', 200);
    query_200[200] = '\0';

    const char *bad_queries[] = {
        NULL,
        "",
        "   \t\n",
        "\xD0",
        "\xFF",
        "\xC0\xAF",
        "\xED\xA0\x80",
        query_201,
    };
    for (size_t i = 0; i < sizeof(bad_queries) / sizeof(bad_queries[0]); ++i) {
        memset(&page, 0xAA, sizeof(page));
        script.calls = 0;
        sc_api_result res = sc_search_tracks(&transport, NULL, bad_queries[i], "0",
                                             &page, &st);
        char what[160];
        snprintf(what, sizeof(what),
                 "reject invalid search query case %zu before network", i);
        expect(res == SC_API_ERR_ARGUMENT && st.result == SC_API_ERR_ARGUMENT &&
                   page.items == NULL && page.count == 0 && script.calls == 0 &&
                   !strcmp(sc_api_error_code(res), "bad_request"),
               what);
    }

    const char *bad_offsets[] = {
        "-1", "abc", "1x", " 1", "1 ", "+1", "", "100001",
        "99999999999999999999", "1.0",
    };
    for (size_t i = 0; i < sizeof(bad_offsets) / sizeof(bad_offsets[0]); ++i) {
        memset(&page, 0xAA, sizeof(page));
        script.calls = 0;
        sc_api_result res = sc_search_tracks(&transport, NULL, "daylight",
                                             bad_offsets[i], &page, &st);
        char what[160];
        snprintf(what, sizeof(what),
                 "reject invalid search offset case %zu before network", i);
        expect(res == SC_API_ERR_ARGUMENT && st.result == SC_API_ERR_ARGUMENT &&
                   page.items == NULL && page.count == 0 && script.calls == 0,
               what);
    }

    script.calls = 0;
    expect(sc_search_tracks(&transport, NULL, "daylight", "0", NULL, &st) ==
               SC_API_ERR_ARGUMENT &&
               script.calls == 0,
           "reject NULL search output before network");

    script.calls = 0;
    sc_api_result res = sc_search_tracks(&transport, NULL, query_200, "100000",
                                         &page, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && script.calls == 1 &&
               page.items == NULL,
           "accept 200-character query and max offset 100000");
    script.calls = 0;
    res = sc_search_tracks(&transport, NULL, "daylight", NULL, &page, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && script.calls == 1,
           "accept NULL offset as default 0");

    sc_page_free(&page);
    sc_client_id_cache_reset();
}

static void expect_search_next(const char *offset, const char *next_href_json,
                               bool expected_has_next, uint64_t expected_next,
                               const char *label)
{
    char body[512];
    snprintf(body, sizeof(body), "{\"collection\":[],\"next_href\":%s}",
             next_href_json);
    script_ctx script;
    sc_page page;
    sc_api_status st;
    sc_api_result res = search_custom("x", offset, body, &page, &st, &script);
    char what[256];
    snprintf(what, sizeof(what), "%s", label);
    expect(res == SC_API_OK && st.result == SC_API_OK && script.calls == 1 &&
               page.count == 0 &&
               page.has_next_offset == expected_has_next &&
               (!expected_has_next || page.next_offset == expected_next),
           what);
    sc_page_free(&page);
}

static void expect_search_body_error(const char *body, const char *label)
{
    script_ctx script;
    sc_page page;
    sc_api_status st;
    sc_api_result res = search_custom("x", "0", body, &page, &st, &script);
    char what[256];
    snprintf(what, sizeof(what), "%s", label);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && st.result == SC_API_ERR_UPSTREAM_ERROR &&
               script.calls == 1 && page.items == NULL && page.count == 0 &&
               !page.has_next_offset && !strcmp(sc_api_error_code(res), "upstream_error"),
           what);
}

static void test_search_normalization(void)
{
    warm_fixture_client_id();

    expect_search_next("0",
        "\"https://api-v2.soundcloud.com/search/tracks?q=x&offset=4&limit=20"
        "&client_id=" TEST_CLIENT_ID_A "\"",
        true, 4, "next_href yields nextOffset and drops client_id");
    expect_search_next("0",
        "\"https://api-v2.soundcloud.com/search/tracks?limit=20&offset=7&client_id="
        TEST_CLIENT_ID_A "\"",
        true, 7, "next_href offset is read among other query parameters");
    expect_search_next("5",
        "\"https://api-v2.soundcloud.com/search/tracks?offset=5\"",
        false, 0, "next_href offset equal to current does not progress");
    expect_search_next("5",
        "\"https://api-v2.soundcloud.com/search/tracks?offset=3\"",
        false, 0, "next_href offset below current does not progress");
    expect_search_next("0",
        "\"https://api-v2.soundcloud.com/search/tracks?q=x\"",
        false, 0, "next_href without offset has no next page");
    expect_search_next("0", "null", false, 0, "null next_href has no next page");
    expect_search_next("0", "12", false, 0, "non-string next_href is ignored");
    expect_search_next("0",
        "\"https://api-v2.soundcloud.com/search/tracks?offset=abc\"",
        false, 0, "malformed next_href offset has no next page");
    expect_search_next("0",
        "\"https://api-v2.soundcloud.com/search/tracks?offset=100001\"",
        false, 0, "next_href offset above range has no next page");
    expect_search_next("0",
        "\"https://api-v2.soundcloud.com/search/tracks?offset=100000\"",
        true, 100000, "next_href offset at max range is accepted");

    const char *empty_body = "{\"collection\":[],\"next_href\":null}";
    script_ctx script;
    sc_page page;
    sc_api_status st;
    sc_api_result res = search_custom("rock & roll = 100% / #1?", "0", empty_body,
                                      &page, &st, &script);
    expect(res == SC_API_OK && page.count == 0 && !page.has_next_offset &&
               script.calls == 1 &&
               strstr(script.urls[0],
                      "q=rock%20%26%20roll%20%3D%20100%25%20%2F%20%231%3F"
                      "&offset=0&limit=20&linked_partitioning=1&client_id="
                      TEST_CLIENT_ID_A) != NULL,
           "search percent-encodes spaces and reserved query characters");
    bool ascii_url = true;
    for (const unsigned char *p = (const unsigned char *)script.urls[0]; *p; ++p)
        if (*p >= 0x7f)
            ascii_url = false;
    expect(ascii_url, "search request URL stays ASCII after encoding");
    sc_page_free(&page);

    const char *mixed_body =
        "{\"collection\":["
        "{\"id\":\"not-a-track\",\"kind\":\"playlist\"},"
        "{\"id\":9},123,"
        "{\"id\":12345678901234567890,\"kind\":\"track\",\"title\":\"Big & Loud\","
        "\"permalink_url\":\"https://soundcloud.com/big-artist/big-loud\","
        "\"duration\":1234,\"artwork_url\":\"http://insecure.test/x.jpg\","
        "\"user\":{\"username\":\"Big Artist\"},\"streamable\":true,"
        "\"policy\":\"ALLOW\",\"media\":{\"transcodings\":[{\"snipped\":false,"
        "\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}},"
        "{\"id\":42,\"kind\":\"track\",\"title\":\"Snipped\","
        "\"permalink_url\":\"https://soundcloud.com/a/snipped\",\"duration\":10,"
        "\"artwork_url\":\"https://i1.sndcdn.com/art.jpg\","
        "\"user\":{\"username\":\"Artist B\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":[{\"snipped\":true,"
        "\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}},"
        "{\"id\":43,\"kind\":\"track\",\"title\":\"Encrypted\","
        "\"permalink_url\":\"https://soundcloud.com/a/encrypted\",\"duration\":11,"
        "\"artwork_url\":null,\"user\":{\"username\":\"Artist C\"},"
        "\"streamable\":true,\"policy\":\"ALLOW\",\"media\":{\"transcodings\":["
        "{\"snipped\":false,\"encrypted\":true,\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}},"
        "{\"id\":44,\"kind\":\"track\",\"title\":\"No Audio\","
        "\"permalink_url\":\"https://soundcloud.com/a/no-audio\",\"duration\":12,"
        "\"user\":{\"username\":\"Artist D\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":[]}},"
        "{\"id\":45,\"kind\":\"track\",\"title\":\"Blocked\","
        "\"permalink_url\":\"https://soundcloud.com/a/blocked\",\"duration\":13,"
        "\"user\":{\"username\":\"Artist E\"},\"streamable\":false,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":[{\"snipped\":false,"
        "\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}}"
        "],\"next_href\":null}";
    res = search_custom("x", "0", mixed_body, &page, &st, &script);
    expect(res == SC_API_OK && page.count == 5 && !page.has_next_offset,
           "search skips non-track entries and normalizes tracks");
    if (res == SC_API_OK && page.count == 5) {
        expect(!strcmp(page.items[0].id, "12345678901234567890") &&
                   !strcmp(page.items[0].title, "Big & Loud") &&
                   !strcmp(page.items[0].artist, "Big Artist") &&
                   !strcmp(page.items[0].permalink,
                           "https://soundcloud.com/big-artist/big-loud") &&
                   page.items[0].duration_ms == 1234 && !page.items[0].has_cover &&
                   page.items[0].unavailable_reason == NULL,
               "large numeric id keeps all digits and HTTP artwork is not a cover");
        expect(!strcmp(page.items[1].id, "42") && page.items[1].has_cover &&
                   page.items[1].unavailable_reason &&
                   !strcmp(page.items[1].unavailable_reason, "preview_only"),
               "snipped-only track is preview_only and HTTPS artwork is a cover");
        expect(page.items[2].unavailable_reason &&
                   !strcmp(page.items[2].unavailable_reason, "drm") &&
                   !page.items[2].has_cover,
               "encrypted-only track is drm and null artwork is not a cover");
        expect(page.items[3].unavailable_reason &&
                   !strcmp(page.items[3].unavailable_reason, "no_audio"),
               "empty transcodings track is no_audio");
        expect(page.items[4].unavailable_reason &&
                   !strcmp(page.items[4].unavailable_reason, "blocked"),
               "non-streamable track is blocked");
        bool clean = true;
        for (size_t i = 0; i < page.count; ++i) {
            if (text_leaks_client_id(page.items[i].id) ||
                text_leaks_client_id(page.items[i].title) ||
                text_leaks_client_id(page.items[i].artist) ||
                text_leaks_client_id(page.items[i].permalink))
                clean = false;
        }
        expect(clean, "normalized search page exposes no client_id or raw upstream URL");
    }
    sc_page_free(&page);

    expect_search_body_error("not json", "search rejects malformed JSON body");
    expect_search_body_error("{\"collection\":[", "search rejects truncated JSON body");
    expect_search_body_error("{}", "search rejects body without collection");
    expect_search_body_error("{\"collection\":{}}",
                             "search rejects non-array collection");
    expect_search_body_error(
        "{\"collection\":[{\"id\":1,\"kind\":\"track\"}]}",
        "search rejects track entry with missing fields");
    expect_search_body_error(
        "{\"collection\":[{\"id\":-5,\"kind\":\"track\",\"title\":\"X\","
        "\"permalink_url\":\"https://soundcloud.com/a/x\",\"duration\":1,"
        "\"user\":{\"username\":\"A\"}}]}",
        "search rejects negative track id");
    expect_search_body_error(
        "{\"collection\":[{\"id\":123456789012345678901,\"kind\":\"track\","
        "\"title\":\"X\",\"permalink_url\":\"https://soundcloud.com/a/x\","
        "\"duration\":1,\"user\":{\"username\":\"A\"}}]}",
        "search rejects track id longer than 20 digits");
    expect_search_body_error(
        "{\"collection\":[{\"id\":1,\"kind\":\"track\",\"title\":\"X\","
        "\"permalink_url\":\"https://soundcloud.com/a/x\",\"duration\":-1,"
        "\"user\":{\"username\":\"A\"}}]}",
        "search rejects negative duration");

    sc_client_id_cache_reset();
}

static void test_resolve_track(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads for resolve tests");
    if (!mock)
        return;
    mock_http_ctx mctx;
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    sc_http_transport transport = {
        .perform = mock_http_perform,
        .ctx = &mctx,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    sc_client_id_cache_reset();
    char id[SC_CLIENT_ID_LEN + 1];
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, FIXTURE_CLIENT_ID),
           "client_id cached for resolve fixture tests");

    sc_track track;
    sc_api_status st;
    int calls_before = mctx.calls;
    res = sc_resolve_track(&transport, NULL,
                           "https://soundcloud.com/synthetic-artist/daylight-test-tone",
                           &track, &st);
    expect(res == SC_API_OK && st.result == SC_API_OK && st.status == 200 &&
               mctx.calls == calls_before + 1 &&
               strstr(mctx.last_url,
                      "/resolve?url=https%3A%2F%2Fsoundcloud.com%2Fsynthetic-artist%2F"
                      "daylight-test-tone&client_id=" FIXTURE_CLIENT_ID) != NULL,
           "resolve sends the canonical URL percent-encoded");
    {
        json_val exp;
        char *raw = load_fixture("expected/resolve_track.json", &exp);
        track_matches_expected(&track, &exp, "resolve track");
        release_fixture(raw, &exp);
    }
    sc_track_free(&track);
    expect(track.title == NULL && track.artist == NULL && track.permalink == NULL &&
               track.id[0] == '\0',
           "sc_track_free resets the Track");

    calls_before = mctx.calls;
    res = sc_resolve_track(&transport, NULL,
                           "https://WWW.SoundCloud.com/synthetic-artist/"
                           "daylight-test-tone/?si=tracking&utm_source=x#frag",
                           &track, &st);
    expect(res == SC_API_OK && mctx.calls == calls_before + 1 &&
               strstr(mctx.last_url, "url=https%3A%2F%2Fsoundcloud.com%2F"
                                     "synthetic-artist%2Fdaylight-test-tone&") != NULL,
           "resolve normalizes www host and strips query/tracking/fragment");
    sc_track_free(&track);

    calls_before = mctx.calls;
    res = sc_resolve_track(&transport, NULL,
                           "https://soundcloud.com/synthetic-artist/blocked-region-track",
                           &track, &st);
    expect(res == SC_API_OK && mctx.calls == calls_before + 1,
           "resolve blocked track succeeds");
    {
        json_val exp;
        char *raw = load_fixture("expected/track_blocked.json", &exp);
        track_matches_expected(&track, &exp, "resolve blocked track");
        release_fixture(raw, &exp);
    }
    sc_track_free(&track);

    res = sc_resolve_track(&transport, NULL,
                           "https://soundcloud.com/synthetic-artist/missing-track",
                           &track, &st);
    expect(res == SC_API_ERR_NOT_FOUND && st.result == SC_API_ERR_NOT_FOUND &&
               st.status == 404 && track.title == NULL && track.id[0] == '\0' &&
               !strcmp(sc_api_error_code(res), "not_found"),
           "resolve missing track maps to not_found");

    sc_mock_transport_free(mock);
    sc_client_id_cache_reset();
}

static void test_resolve_validation(void)
{
    sc_client_id_cache_reset();
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 0;
    sc_http_transport transport = script_transport(&script);
    sc_api_status st;

    char long_url[800];
    size_t used = (size_t)snprintf(long_url, sizeof(long_url),
                                   "https://soundcloud.com/");
    for (int i = 0; i < 250 && used + 2 < sizeof(long_url); ++i)
        long_url[used++] = 'a';
    long_url[used++] = '/';
    for (int i = 0; i < 250 && used + 1 < sizeof(long_url); ++i)
        long_url[used++] = 'b';
    long_url[used] = '\0';

    const char *bad_urls[] = {
        NULL,
        "",
        "soundcloud.com/user/slug",
        "http://soundcloud.com/user/slug",
        "ftp://soundcloud.com/user/slug",
        "https://on.soundcloud.com/abc",
        "https://evil.example/user/slug",
        "https://soundcloud.com.evil.example/user/slug",
        "https://m.soundcloud.com/user/slug",
        "https://user:pass@soundcloud.com/user/slug",
        "https://soundcloud.com:443/user/slug",
        "https://soundcloud.com/",
        "https://soundcloud.com/user",
        "https://soundcloud.com/user/",
        "https://soundcloud.com/user/sets/synthetic-set",
        "https://soundcloud.com/user/sets",
        "https://soundcloud.com/user/slug/s-secret",
        "https://soundcloud.com/user/slug/extra",
        "https://soundcloud.com//slug",
        "https://soundcloud.com/user//slug",
        "https://soundcloud.com/./slug",
        "https://soundcloud.com/user/..",
        "https://soundcloud.com/user/slug?secret_token=s-abc",
        "https://soundcloud.com/user/slug?si=1&secret_token=s-abc",
        "https://soundcloud.com/user/slug?%73ecret_token=s-abc",
        "https://soundcloud.com/user/sl%75g",
        "https://soundcloud.com/user\\slug",
        "https://soundcloud.com/user/slug\xD0",
        "not a url",
        long_url,
    };
    for (size_t i = 0; i < sizeof(bad_urls) / sizeof(bad_urls[0]); ++i) {
        sc_track track;
        memset(&track, 0xAA, sizeof(track));
        sc_api_status st;
        script.calls = 0;
        sc_api_result res = sc_resolve_track(&transport, NULL, bad_urls[i], &track, &st);
        char what[160];
        snprintf(what, sizeof(what),
                 "reject non-canonical resolve URL case %zu before network", i);
        expect(res == SC_API_ERR_UNSUPPORTED_URL &&
                   st.result == SC_API_ERR_UNSUPPORTED_URL && script.calls == 0 &&
                   track.title == NULL && track.artist == NULL &&
                   track.permalink == NULL && track.id[0] == '\0' &&
                   !strcmp(sc_api_error_code(res), "unsupported_url") &&
                   !strcmp(sc_api_result_name(res), "unsupported_url"),
               what);
    }

    script.calls = 0;
    expect(sc_resolve_track(&transport, NULL,
                            "https://soundcloud.com/user/slug", NULL, &st) ==
               SC_API_ERR_ARGUMENT &&
               script.calls == 0,
           "reject NULL resolve output before network");

    warm_fixture_client_id();
    json_val playlist;
    char *playlist_raw = load_fixture("resolve_playlist.json", &playlist);
    sc_track track;
    sc_api_result res = resolve_custom("https://soundcloud.com/user/slug", playlist_raw,
                                       &track, &st, &script);
    expect(res == SC_API_ERR_UNSUPPORTED_URL &&
               st.result == SC_API_ERR_UNSUPPORTED_URL && script.calls == 1 &&
               track.title == NULL && !strcmp(sc_api_error_code(res), "unsupported_url"),
           "resolve rejects a playlist response kind");
    release_fixture(playlist_raw, &playlist);

    res = resolve_custom("https://soundcloud.com/user/slug",
                         "{\"kind\":\"user\",\"id\":1}", &track, &st, &script);
    expect(res == SC_API_ERR_UNSUPPORTED_URL && script.calls == 1 &&
               track.title == NULL,
           "resolve rejects a user response kind");

    res = resolve_custom("https://soundcloud.com/user/slug", "{\"id\":1}",
                         &track, &st, &script);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && st.result == SC_API_ERR_UPSTREAM_ERROR &&
               script.calls == 1 && track.title == NULL,
           "resolve rejects response without kind as upstream error");

    res = resolve_custom("https://soundcloud.com/user/slug", "not json",
                         &track, &st, &script);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && st.result == SC_API_ERR_UPSTREAM_ERROR &&
               script.calls == 1 && track.title == NULL,
           "resolve rejects malformed JSON body");

    res = resolve_custom("https://soundcloud.com/user/slug",
                         "{\"id\":1,\"kind\":\"track\",\"title\":\"X\","
                         "\"permalink_url\":\"https://soundcloud.com/user/slug\","
                         "\"duration\":1000}",
                         &track, &st, &script);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && st.result == SC_API_ERR_UPSTREAM_ERROR &&
               script.calls == 1 && track.title == NULL,
           "resolve rejects track response without user");

    sc_client_id_cache_reset();
}


/* ------------------------------------------------------------------ */
/* Transcoding selection, prepare and cover (S5)                       */
/* ------------------------------------------------------------------ */

static sc_api_result select_fixture(const char *name, sc_transcoding *tx,
                                    const char **reason)
{
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", fixture_dir, name);
    size_t len = 0;
    char *raw = read_file(path, &len);
    if (!raw) {
        char what[256];
        snprintf(what, sizeof(what), "%s: fixture readable for selection", name);
        expect(false, what);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    memset(tx, 0, sizeof(*tx));
    if (reason)
        *reason = NULL;
    sc_api_result res = sc_select_transcoding(raw, len, tx, reason);
    free(raw);
    return res;
}

static void expect_selected_fixture(const char *name, const char *preset,
                                    const char *quality, uint32_t bitrate,
                                    const char *url_suffix)
{
    sc_transcoding tx;
    const char *reason = "unset";
    sc_api_result res = select_fixture(name, &tx, &reason);
    char what[320];
    snprintf(what, sizeof(what), "%s: selects %s", name, preset);
    bool ok = res == SC_API_OK && reason == NULL &&
              !strcmp(tx.preset, preset) && !strcmp(tx.quality, quality) &&
              !strcmp(tx.protocol, "hls") && strstr(tx.mime_type, "mp4a.40.2") &&
              tx.bitrate_kbps == bitrate && tx.duration_ms == 25000 &&
              tx.has_init_known == false && tx.has_init == false &&
              tx.playlist_url[0] == '\0' &&
              strstr(tx.url, url_suffix) != NULL &&
              starts_with(tx.url, "https://api-v2.soundcloud.com/media/");
    expect(ok, what);
}

static void expect_unavailable_fixture(const char *name, const char *expected_reason)
{
    sc_transcoding tx;
    const char *reason = NULL;
    sc_api_result res = select_fixture(name, &tx, &reason);
    char what[320];
    snprintf(what, sizeof(what), "%s: unavailable as %s", name, expected_reason);
    bool ok = res == SC_API_ERR_UNAVAILABLE && reason &&
              !strcmp(reason, expected_reason) && tx.url[0] == '\0' &&
              tx.preset[0] == '\0' && tx.playlist_url[0] == '\0' &&
              !strcmp(sc_api_error_code(res), "unavailable") &&
              !strcmp(sc_api_result_name(res), "unavailable");
    expect(ok, what);
}

static void test_select_transcoding(void)
{
    expect_selected_fixture("track_details.json", "aac_160k", "sq", 160,
                            "/11111111-1111-4111-8111-111111111111/stream/hls");
    expect_selected_fixture("track_details_96_only.json", "aac_96k", "lq", 96,
                            "/10101010-1010-4010-8010-101010101010/stream/hls");
    expect_selected_fixture("track_details_mixed_drm.json", "aac_96k", "lq", 96,
                            "/17171717-1717-4717-8717-171717171717/stream/hls");
    expect_selected_fixture("track_details_snipped_mixed.json", "aac_96k", "lq", 96,
                            "/18181818-1818-4818-8818-181818181818/stream/hls");
    expect_selected_fixture("track_details_cover_png.json", "aac_160k", "sq", 160,
                            "/21212121-2121-4212-8212-212121212121/stream/hls");
    expect_selected_fixture("track_details_bad_cover.json", "aac_160k", "sq", 160,
                            "/22222222-0000-4222-8222-222222222222/stream/hls");

    expect_unavailable_fixture("track_details_no_format.json", "no_audio");
    expect_unavailable_fixture("track_details_snipped.json", "preview_only");
    expect_unavailable_fixture("track_details_geo_blocked.json", "blocked");
    expect_unavailable_fixture("track_details_go_plus.json", "blocked");
    expect_unavailable_fixture("track_details_drm_ctr.json", "drm");
    expect_unavailable_fixture("track_details_drm_cbc.json", "drm");
    expect_unavailable_fixture("track_details_blocked.json", "blocked");

    /* Inline selection edges: preset preference order and defensive DRM. */
    const char *two_tx =
        "{\"id\":55,\"kind\":\"track\",\"title\":\"T\","
        "\"permalink_url\":\"https://soundcloud.com/a/t\",\"duration\":1000,"
        "\"user\":{\"username\":\"A\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":["
        "{\"url\":\"https://api-v2.soundcloud.com/media/x/a/stream/hls\","
        "\"preset\":\"aac_256k\",\"duration\":1000,\"snipped\":false,"
        "\"quality\":\"hq\",\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}},"
        "{\"url\":\"https://api-v2.soundcloud.com/media/x/b/stream/hls\","
        "\"preset\":\"aac_192k\",\"duration\":1000,\"snipped\":false,"
        "\"quality\":\"sq\",\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}}";
    sc_transcoding tx;
    const char *reason = NULL;
    sc_api_result res = sc_select_transcoding(two_tx, strlen(two_tx), &tx, &reason);
    expect(res == SC_API_OK && reason == NULL && !strcmp(tx.preset, "aac_256k") &&
               tx.bitrate_kbps == 256 && !strcmp(tx.quality, "hq"),
           "selection takes highest bitrate aac_<n>k after 160k/96k");

    const char *rank_tx =
        "{\"id\":56,\"kind\":\"track\",\"title\":\"T\","
        "\"permalink_url\":\"https://soundcloud.com/a/t\",\"duration\":1000,"
        "\"user\":{\"username\":\"A\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":["
        "{\"url\":\"https://api-v2.soundcloud.com/media/x/a/stream/hls\","
        "\"preset\":\"aac_256k\",\"duration\":1000,\"snipped\":false,"
        "\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}},"
        "{\"url\":\"https://api-v2.soundcloud.com/media/x/b/stream/hls\","
        "\"preset\":\"aac_96k\",\"duration\":1000,\"snipped\":false,"
        "\"quality\":\"lq\",\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}}";
    res = sc_select_transcoding(rank_tx, strlen(rank_tx), &tx, &reason);
    expect(res == SC_API_OK && reason == NULL && !strcmp(tx.preset, "aac_96k"),
           "selection prefers aac_96k over other aac bitrates");

    const char *drm_str_tx =
        "{\"id\":57,\"kind\":\"track\",\"title\":\"T\","
        "\"permalink_url\":\"https://soundcloud.com/a/t\",\"duration\":1000,"
        "\"user\":{\"username\":\"A\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":["
        "{\"url\":\"https://api-v2.soundcloud.com/media/x/a/stream/hls\","
        "\"preset\":\"aac_160k\",\"duration\":1000,\"snipped\":false,"
        "\"encryption\":{\"mode\":\"ctr\"},\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}}";
    res = sc_select_transcoding(drm_str_tx, strlen(drm_str_tx), &tx, &reason);
    expect(res == SC_API_ERR_UNAVAILABLE && reason && !strcmp(reason, "drm"),
           "selection treats encryption.mode ctr as drm");

    const char *encrypted_snipped_only =
        "{\"id\":58,\"kind\":\"track\",\"title\":\"T\","
        "\"permalink_url\":\"https://soundcloud.com/a/t\",\"duration\":1000,"
        "\"user\":{\"username\":\"A\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":["
        "{\"url\":\"https://api-v2.soundcloud.com/media/x/a/stream/encrypted-hls\","
        "\"preset\":\"aac_160k\",\"duration\":1000,\"snipped\":false,"
        "\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}}";
    res = sc_select_transcoding(encrypted_snipped_only,
                                strlen(encrypted_snipped_only), &tx, &reason);
    expect(res == SC_API_ERR_UNAVAILABLE && reason && !strcmp(reason, "drm"),
           "selection treats /encrypted-hls URL as drm");

    const char *bad_url_tx =
        "{\"id\":59,\"kind\":\"track\",\"title\":\"T\","
        "\"permalink_url\":\"https://soundcloud.com/a/t\",\"duration\":1000,"
        "\"user\":{\"username\":\"A\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":["
        "{\"url\":\"https://api-v2.soundcloud.com:443/media/x/a/stream/hls\","
        "\"preset\":\"aac_160k\",\"duration\":1000,\"snipped\":false,"
        "\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}}";
    res = sc_select_transcoding(bad_url_tx, strlen(bad_url_tx), &tx, &reason);
    expect(res == SC_API_ERR_UNAVAILABLE && reason && !strcmp(reason, "no_audio"),
           "selection skips transcoding URL with explicit port");

    const char *progressive_tx =
        "{\"id\":60,\"kind\":\"track\",\"title\":\"T\","
        "\"permalink_url\":\"https://soundcloud.com/a/t\",\"duration\":1000,"
        "\"user\":{\"username\":\"A\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":["
        "{\"url\":\"https://api-v2.soundcloud.com/media/x/a/stream\","
        "\"preset\":\"aac_160k\",\"duration\":1000,\"snipped\":false,"
        "\"format\":{\"protocol\":\"progressive\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]}}";
    res = sc_select_transcoding(progressive_tx, strlen(progressive_tx), &tx, &reason);
    expect(res == SC_API_ERR_UNAVAILABLE && reason && !strcmp(reason, "no_audio"),
           "selection ignores non-HLS protocol");

    const char *non_object_tx =
        "{\"id\":61,\"kind\":\"track\",\"title\":\"T\","
        "\"permalink_url\":\"https://soundcloud.com/a/t\",\"duration\":1000,"
        "\"user\":{\"username\":\"A\"},\"streamable\":true,\"policy\":\"ALLOW\","
        "\"media\":{\"transcodings\":[123,null]}}";
    res = sc_select_transcoding(non_object_tx, strlen(non_object_tx), &tx, &reason);
    expect(res == SC_API_ERR_UNAVAILABLE && reason && !strcmp(reason, "no_audio"),
           "selection treats non-object transcodings as no_audio, not drm");

    res = sc_select_transcoding("not json", 8, &tx, &reason);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && reason == NULL && tx.url[0] == '\0',
           "selection rejects malformed JSON");
    res = sc_select_transcoding("[]", 2, &tx, &reason);
    expect(res == SC_API_ERR_UPSTREAM_ERROR, "selection rejects non-object JSON");
    res = sc_select_transcoding(NULL, 0, &tx, &reason);
    expect(res == SC_API_ERR_ARGUMENT, "selection rejects NULL input");
    res = sc_select_transcoding("{}", 2, NULL, &reason);
    expect(res == SC_API_ERR_ARGUMENT, "selection rejects NULL output");
}

static void make_track_json(char *buf, size_t size, const char *id_text,
                            const char *artwork_url, const char *auth,
                            const char *tx_json)
{
    char artwork[512];
    if (artwork_url)
        snprintf(artwork, sizeof(artwork), "\"%s\"", artwork_url);
    else
        snprintf(artwork, sizeof(artwork), "null");
    char auth_part[256] = "";
    if (auth)
        snprintf(auth_part, sizeof(auth_part), ",\"track_authorization\":\"%s\"", auth);
    snprintf(buf, size,
             "{\"id\":%s,\"kind\":\"track\",\"title\":\"Test Track\","
             "\"permalink\":\"test-track\","
             "\"permalink_url\":\"https://soundcloud.com/synthetic-artist/test-track\","
             "\"duration\":25000,\"full_duration\":25000,\"artwork_url\":%s,"
             "\"user\":{\"username\":\"Synthetic Artist\"},"
             "\"streamable\":true,\"policy\":\"ALLOW\"%s,"
             "\"media\":{\"transcodings\":%s}}",
             id_text, artwork, auth_part, tx_json);
}

static void test_prepare_track(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads for prepare tests");
    if (!mock)
        return;
    mock_http_ctx mctx;
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    sc_http_transport transport = {
        .perform = mock_http_perform,
        .ctx = &mctx,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    sc_client_id_cache_reset();
    char id[SC_CLIENT_ID_LEN + 1];
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, FIXTURE_CLIENT_ID),
           "client_id cached for prepare tests");

    sc_prepared_track prep;
    sc_api_status st;
    int before = mctx.calls;
    memset(&prep, 0, sizeof(prep));
    res = sc_prepare_track(&transport, NULL, "1000001", &prep, &st);
    expect(res == SC_API_OK && st.result == SC_API_OK && st.status == 200 &&
               mctx.calls == before + 2 && prep.unavailable_reason == NULL,
           "prepare 1000001 reads details and resolves transcoding (2 requests)");
    expect(!strcmp(prep.track.id, "1000001") &&
               !strcmp(prep.track.title, "Daylight Test Tone") &&
               !strcmp(prep.track.artist, "Synthetic Artist") &&
               !strcmp(prep.track.permalink,
                       "https://soundcloud.com/synthetic-artist/daylight-test-tone") &&
               prep.track.duration_ms == 25000 && prep.track.has_cover &&
               prep.track.unavailable_reason == NULL,
           "prepare exposes fresh normalized Track metadata");
    expect(!strcmp(prep.transcoding.preset, "aac_160k") &&
               !strcmp(prep.transcoding.quality, "sq") &&
               !strcmp(prep.transcoding.protocol, "hls") &&
               strstr(prep.transcoding.mime_type, "mp4a.40.2") &&
               prep.transcoding.bitrate_kbps == 160 &&
               prep.transcoding.duration_ms == 25000 &&
               !prep.transcoding.has_init_known && !prep.transcoding.has_init &&
               strstr(prep.transcoding.url, "/11111111-1111-4111-8111-111111111111/stream/hls"),
           "prepare selects full aac_160k HLS transcoding metadata");
    expect(!strcmp(prep.transcoding.playlist_url,
                   "https://playback.media-streaming.soundcloud.test/synthetic-fixture/"
                   "aac_160k/11111111-1111-4111-8111-111111111111/playlist.m3u8"
                   "?fixture=unsigned"),
           "prepare resolves and validates the signed playlist URL");
    expect(strstr(mctx.last_url,
                  "track_authorization=fixture-not-a-live-token") != NULL &&
               strstr(mctx.last_url, "client_id=" FIXTURE_CLIENT_ID) != NULL,
           "prepare passes track_authorization and client_id to the transcoding request");
    expect(!text_leaks_client_id(prep.transcoding.url) &&
               !text_leaks_client_id(prep.transcoding.playlist_url) &&
               !strstr(prep.transcoding.url, "track_authorization") &&
               !strstr(prep.transcoding.playlist_url, "track_authorization") &&
               !strstr(prep.transcoding.playlist_url, "fixture-not-a-live-token"),
           "prepared output does not leak client_id or track_authorization");
    sc_prepared_track_free(&prep);
    expect(prep.track.title == NULL && prep.track.id[0] == '\0' &&
               prep.transcoding.preset[0] == '\0' && prep.unavailable_reason == NULL,
           "sc_prepared_track_free resets the result");

    struct {
        const char *id;
        const char *preset;
        const char *playlist_part;
        bool expect_auth;
    } ok_cases[] = {
        {"1000010", "aac_96k", "/aac_96k/22222222-2222-4222-8222-222222222222/", false},
        {"1000017", "aac_96k", "/aac_96k/22222222-2222-4222-8222-222222222222/", false},
        {"1000018", "aac_96k", "/aac_96k/22222222-2222-4222-8222-222222222222/", false},
        {"1000022", "aac_160k", "/aac_160k/11111111-1111-4111-8111-111111111111/", false},
    };
    for (size_t i = 0; i < sizeof(ok_cases) / sizeof(ok_cases[0]); ++i) {
        memset(&prep, 0, sizeof(prep));
        before = mctx.calls;
        res = sc_prepare_track(&transport, NULL, ok_cases[i].id, &prep, &st);
        char what[320];
        snprintf(what, sizeof(what), "prepare %s selects %s without track_authorization",
                 ok_cases[i].id, ok_cases[i].preset);
        bool ok = res == SC_API_OK && st.result == SC_API_OK &&
                  mctx.calls == before + 2 &&
                  !strcmp(prep.transcoding.preset, ok_cases[i].preset) &&
                  strstr(prep.transcoding.playlist_url, ok_cases[i].playlist_part) &&
                  (strstr(mctx.last_url, "track_authorization") != NULL) ==
                      ok_cases[i].expect_auth &&
                  !strcmp(prep.track.id, ok_cases[i].id);
        expect(ok, what);
        sc_prepared_track_free(&prep);
    }

    struct {
        const char *id;
        const char *reason;
    } unavailable_cases[] = {
        {"1000011", "no_audio"},
        {"1000012", "preview_only"},
        {"1000013", "blocked"},
        {"1000014", "blocked"},
        {"1000015", "drm"},
        {"1000016", "drm"},
        {"1000003", "blocked"},
    };
    for (size_t i = 0; i < sizeof(unavailable_cases) / sizeof(unavailable_cases[0]); ++i) {
        memset(&prep, 0xAA, sizeof(prep));
        before = mctx.calls;
        res = sc_prepare_track(&transport, NULL, unavailable_cases[i].id, &prep, &st);
        char what[320];
        snprintf(what, sizeof(what),
                 "prepare %s returns unavailable/%s without a media request",
                 unavailable_cases[i].id, unavailable_cases[i].reason);
        bool ok = res == SC_API_ERR_UNAVAILABLE &&
                  st.result == SC_API_ERR_UNAVAILABLE &&
                  mctx.calls == before + 1 && prep.unavailable_reason &&
                  !strcmp(prep.unavailable_reason, unavailable_cases[i].reason) &&
                  prep.track.title == NULL && prep.track.id[0] == '\0' &&
                  prep.transcoding.url[0] == '\0' &&
                  prep.transcoding.playlist_url[0] == '\0' &&
                  !strcmp(sc_api_error_code(res), "unavailable");
        expect(ok, what);
        sc_prepared_track_free(&prep);
    }

    memset(&prep, 0xAA, sizeof(prep));
    before = mctx.calls;
    res = sc_prepare_track(&transport, NULL, "9999999", &prep, &st);
    expect(res == SC_API_ERR_NOT_FOUND && st.result == SC_API_ERR_NOT_FOUND &&
               st.status == 404 && mctx.calls == before + 1 &&
               prep.unavailable_reason == NULL && prep.track.title == NULL &&
               !strcmp(sc_api_error_code(res), "not_found"),
           "prepare unknown track maps to not_found with one request");
    sc_prepared_track_free(&prep);

    before = mctx.calls;
    res = sc_prepare_track(&transport, NULL, "1000005", &prep, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE &&
               st.result == SC_API_ERR_SERVICE_UNAVAILABLE && mctx.calls == before + 1 &&
               !strcmp(sc_api_error_code(res), "upstream_unavailable"),
           "prepare upstream 503 maps to upstream_unavailable");

    const char *bad_ids[] = {
        NULL, "", "abc", "12a", " 1", "1 ", "-1", "+1", "00012", "1/2",
        "123456789012345678901", "12.3",
    };
    for (size_t i = 0; i < sizeof(bad_ids) / sizeof(bad_ids[0]); ++i) {
        memset(&prep, 0xAA, sizeof(prep));
        before = mctx.calls;
        res = sc_prepare_track(&transport, NULL, bad_ids[i], &prep, &st);
        char what[200];
        snprintf(what, sizeof(what), "prepare rejects invalid id case %zu before network", i);
        expect(res == SC_API_ERR_ARGUMENT && st.result == SC_API_ERR_ARGUMENT &&
                   mctx.calls == before && prep.track.title == NULL &&
                   prep.unavailable_reason == NULL &&
                   !strcmp(sc_api_error_code(res), "bad_request"),
               what);
    }
    expect(sc_prepare_track(&transport, NULL, "1000001", NULL, &st) == SC_API_ERR_ARGUMENT,
           "prepare rejects NULL output before network");

    sc_mock_transport_free(mock);
    sc_client_id_cache_reset();
}

static void test_prepare_custom(void)
{
    warm_fixture_client_id();
    script_ctx script;
    sc_prepared_track prep;
    sc_api_status st;

    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, "not json", "application/json", 0);
    sc_http_transport transport = script_transport(&script);
    sc_api_result res = sc_prepare_track(&transport, NULL, "1", &prep, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && st.result == SC_API_ERR_UPSTREAM_ERROR &&
               script.calls == 1 && prep.unavailable_reason == NULL &&
               prep.track.title == NULL,
           "prepare rejects malformed details JSON");

    char details[2048];
    make_track_json(details, sizeof(details), "42", NULL, NULL, "[]");
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    transport = script_transport(&script);
    res = sc_prepare_track(&transport, NULL, "43", &prep, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && script.calls == 1 &&
               prep.track.title == NULL,
           "prepare rejects details whose id differs from the requested id");

    const char *single_tx =
        "[{\"url\":\"https://api-v2.soundcloud.com/media/soundcloud:tracks:7/"
        "77777777-7777-4777-8777-777777777777/stream/hls\","
        "\"preset\":\"aac_160k\",\"duration\":25000,\"snipped\":false,"
        "\"quality\":\"sq\",\"format\":{\"protocol\":\"hls\","
        "\"mime_type\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\"}}]";
    make_track_json(details, sizeof(details), "7", NULL, "auth-placeholder", single_tx);
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    script_step_set(&script, 1, 200,
                    "{\"url\":\"https://playback.media-streaming.soundcloud.cloud/"
                    "synthetic-fixture/aac_160k/x/playlist.m3u8?fixture=unsigned\"}",
                    "application/json", 0);
    transport = script_transport(&script);
    res = sc_prepare_track(&transport, NULL, "7", &prep, &st);
    expect(res == SC_API_OK && script.calls == 2 && prep.unavailable_reason == NULL &&
               !strstr(prep.transcoding.url, "track_authorization") &&
               strstr(prep.transcoding.playlist_url,
                      "https://playback.media-streaming.soundcloud.cloud/") != NULL &&
               strstr(script.urls[1], "track_authorization=auth-placeholder") != NULL &&
               strstr(script.urls[1], "client_id=" TEST_CLIENT_ID_A) != NULL,
           "prepare passes track_authorization from custom details");
    sc_prepared_track_free(&prep);

    const char *bad_playback_urls[] = {
        "{\"url\":\"http://playback.media-streaming.soundcloud.cloud/a/playlist.m3u8\"}",
        "{\"url\":\"https://user@playback.media-streaming.soundcloud.cloud/a/playlist.m3u8\"}",
        "{\"url\":\"https://playback.media-streaming.soundcloud.cloud:8443/a/playlist.m3u8\"}",
        "{\"url\":\"https://evil.test/a/playlist.m3u8\"}",
        "{\"url\":\"https://playback.media-streaming.soundcloud.cloud/a/file.txt\"}",
        "{\"url\":\"https://playback.media-streaming.soundcloud.cloud/a/../b.m3u8\"}",
        "{\"url\":null}",
        "{}",
        "not json",
    };
    for (size_t i = 0; i < sizeof(bad_playback_urls) / sizeof(bad_playback_urls[0]); ++i) {
        memset(&script, 0, sizeof(script));
        script.count = 2;
        script_step_set(&script, 0, 200, details, "application/json", 0);
        script_step_set(&script, 1, 200, bad_playback_urls[i], "application/json", 0);
        transport = script_transport(&script);
        res = sc_prepare_track(&transport, NULL, "7", &prep, &st);
        char what[200];
        snprintf(what, sizeof(what),
                 "prepare rejects invalid playback URL response case %zu", i);
        expect(res == SC_API_ERR_UPSTREAM_ERROR && st.result == SC_API_ERR_UPSTREAM_ERROR &&
                   script.calls == 2 && prep.track.title == NULL &&
                   prep.transcoding.playlist_url[0] == '\0' &&
                   prep.unavailable_reason == NULL,
               what);
    }

    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    script_step_set(&script, 1, 404, "{}", "application/json", 0);
    transport = script_transport(&script);
    res = sc_prepare_track(&transport, NULL, "7", &prep, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && script.calls == 2 &&
               prep.track.title == NULL,
           "prepare maps transcoding endpoint 404 to upstream_error");

    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    transport = script_transport(&script);
    res = sc_prepare_track(&transport, NULL, "7", &prep, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && script.calls == 2,
           "prepare second transport failure maps to upstream_unavailable");

    /* A 20-digit track id is accepted and must match details. */
    char big_details[2048];
    make_track_json(big_details, sizeof(big_details), "12345678901234567890", NULL, NULL,
                    single_tx);
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, big_details, "application/json", 0);
    script_step_set(&script, 1, 200,
                    "{\"url\":\"https://playback.media-streaming.soundcloud.cloud/"
                    "a/playlist.m3u8\"}",
                    "application/json", 0);
    transport = script_transport(&script);
    res = sc_prepare_track(&transport, NULL, "12345678901234567890", &prep, &st);
    expect(res == SC_API_OK && !strcmp(prep.track.id, "12345678901234567890") &&
               script.calls == 2,
           "prepare accepts a 20-digit track id");
    sc_prepared_track_free(&prep);

    sc_client_id_cache_reset();
}

static void test_cover(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads for cover tests");
    if (!mock)
        return;
    mock_http_ctx mctx;
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    sc_http_transport transport = {
        .perform = mock_http_perform,
        .ctx = &mctx,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    sc_client_id_cache_reset();
    char id[SC_CLIENT_ID_LEN + 1];
    sc_api_result res = sc_get_client_id(&transport, NULL, id);
    expect(res == SC_API_OK && !strcmp(id, FIXTURE_CLIENT_ID),
           "client_id cached for cover tests");

    sc_cover_image cover;
    sc_api_status st;
    int before = mctx.calls;
    memset(&cover, 0, sizeof(cover));
    res = sc_cover(&transport, NULL, "1000001", &cover, &st);
    expect(res == SC_API_OK && st.result == SC_API_OK && st.status == 200 &&
               mctx.calls == before + 2 && !strcmp(cover.mime_type, "image/jpeg") &&
               cover.data && cover.len > 3 &&
               file_matches("cover.jpg", (const char *)cover.data, cover.len),
           "cover 1000001 returns JPEG bytes from artwork_url (2 requests)");
    expect(!text_leaks_client_id(cover.mime_type) &&
               !text_leaks_client_id((const char *)cover.data),
           "cover response exposes no client_id");
    sc_cover_free(&cover);
    expect(cover.data == NULL && cover.len == 0 && cover.mime_type[0] == '\0',
           "sc_cover_free resets the image");

    before = mctx.calls;
    res = sc_cover(&transport, NULL, "1000021", &cover, &st);
    expect(res == SC_API_OK && mctx.calls == before + 2 &&
               !strcmp(cover.mime_type, "image/png") && cover.data &&
               file_matches("cover.png", (const char *)cover.data, cover.len) &&
               (unsigned char)cover.data[0] == 0x89 && cover.data[1] == 'P',
           "cover 1000021 returns PNG bytes by magic signature");
    sc_cover_free(&cover);

    before = mctx.calls;
    res = sc_cover(&transport, NULL, "1000010", &cover, &st);
    expect(res == SC_API_ERR_NO_COVER && st.result == SC_API_ERR_NO_COVER &&
               mctx.calls == before + 1 && cover.data == NULL && cover.len == 0 &&
               cover.mime_type[0] == '\0' && !strcmp(sc_api_error_code(res), "no_cover") &&
               !strcmp(sc_api_result_name(res), "no_cover"),
           "cover on track without artwork_url returns no_cover without image request");
    sc_cover_free(&cover);

    before = mctx.calls;
    res = sc_cover(&transport, NULL, "1000003", &cover, &st);
    expect(res == SC_API_ERR_NO_COVER && mctx.calls == before + 1 && cover.data == NULL,
           "cover on blocked track with null artwork returns no_cover");
    sc_cover_free(&cover);

    before = mctx.calls;
    res = sc_cover(&transport, NULL, "9999999", &cover, &st);
    expect(res == SC_API_ERR_NOT_FOUND && st.status == 404 && mctx.calls == before + 1 &&
               cover.data == NULL && !strcmp(sc_api_error_code(res), "not_found"),
           "cover unknown track returns not_found");
    sc_cover_free(&cover);

    before = mctx.calls;
    res = sc_cover(&transport, NULL, "1000022", &cover, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && st.result == SC_API_ERR_UPSTREAM_ERROR &&
               mctx.calls == before + 2 && cover.data == NULL && cover.len == 0 &&
               cover.mime_type[0] == '\0' &&
               !strcmp(sc_api_error_code(res), "upstream_error"),
           "cover rejects non-JPEG/PNG bytes by magic check");
    sc_cover_free(&cover);

    const char *bad_ids[] = {NULL, "", "abc", "001", "1/2", "123456789012345678901"};
    for (size_t i = 0; i < sizeof(bad_ids) / sizeof(bad_ids[0]); ++i) {
        before = mctx.calls;
        res = sc_cover(&transport, NULL, bad_ids[i], &cover, &st);
        char what[200];
        snprintf(what, sizeof(what), "cover rejects invalid id case %zu before network", i);
        expect(res == SC_API_ERR_ARGUMENT && st.result == SC_API_ERR_ARGUMENT &&
                   mctx.calls == before && cover.data == NULL,
               what);
    }
    expect(sc_cover(&transport, NULL, "1000001", NULL, &st) == SC_API_ERR_ARGUMENT,
           "cover rejects NULL output before network");

    sc_mock_transport_free(mock);
    sc_client_id_cache_reset();
}

static void test_cover_custom(void)
{
    warm_fixture_client_id();
    script_ctx script;
    sc_cover_image cover;
    sc_api_status st;
    char details[2048];

    make_track_json(details, sizeof(details), "71",
                    "http://i1.sndcdn.com/artworks-insecure-large.jpg", NULL, "[]");
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    sc_http_transport transport = script_transport(&script);
    sc_api_result res = sc_cover(&transport, NULL, "71", &cover, &st);
    expect(res == SC_API_ERR_NO_COVER && script.calls == 1 && cover.data == NULL,
           "cover treats non-HTTPS artwork_url as no_cover");
    sc_cover_free(&cover);

    make_track_json(details, sizeof(details), "72",
                    "https://i1.sndcdn.com/avatars-synthetic-artist-large.jpg", NULL, "[]");
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    transport = script_transport(&script);
    res = sc_cover(&transport, NULL, "72", &cover, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && script.calls == 1 && cover.data == NULL,
           "cover rejects artwork_url outside the COVER allowlist");
    sc_cover_free(&cover);

    const char *art_url = "https://i1.sndcdn.com/artworks-custom-large.jpg";
    make_track_json(details, sizeof(details), "73", art_url, NULL, "[]");
    const char *statuses[] = {"404", "503"};
    for (size_t i = 0; i < 2; ++i) {
        memset(&script, 0, sizeof(script));
        script.count = 2;
        script_step_set(&script, 0, 200, details, "application/json", 0);
        script_step_set(&script, 1, atoi(statuses[i]), "{}", "application/json", 0);
        transport = script_transport(&script);
        res = sc_cover(&transport, NULL, "73", &cover, &st);
        if (!strcmp(statuses[i], "404")) {
            expect(res == SC_API_ERR_UPSTREAM_ERROR && st.status == 404 &&
                       script.calls == 2 && cover.data == NULL &&
                       !strcmp(sc_api_error_code(res), "upstream_error"),
                   "cover upstream 404 maps to upstream_error");
        } else {
            expect(res == SC_API_ERR_SERVICE_UNAVAILABLE &&
                       st.result == SC_API_ERR_SERVICE_UNAVAILABLE && script.calls == 2 &&
                       !strcmp(sc_api_error_code(res), "upstream_unavailable"),
                   "cover upstream 503 maps to upstream_unavailable");
        }
        sc_cover_free(&cover);
    }

    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    script_step_fail(&script, 1, SC_HTTP_ERR_TIMEOUT);
    transport = script_transport(&script);
    res = sc_cover(&transport, NULL, "73", &cover, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && script.calls == 2 &&
               st.status == 0 && cover.data == NULL,
           "cover transport timeout maps to upstream_unavailable");
    sc_cover_free(&cover);

    /* Content-Length above 4 MiB is rejected before accepting bytes. */
    static const char tiny_jpeg[] = "\xFF\xD8\xFF";
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    script_step_set(&script, 1, 200, tiny_jpeg, "image/jpeg", 0);
    script.steps[1].body_len = 3;
    script.steps[1].content_length = (long long)SC_COVER_MAX_BYTES + 1;
    transport = script_transport(&script);
    res = sc_cover(&transport, NULL, "73", &cover, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && script.calls == 2 && cover.data == NULL,
           "cover rejects image above the 4 MiB Content-Length limit");
    sc_cover_free(&cover);

    /* Body larger than the limit while streaming is also rejected. */
    size_t big_len = SC_COVER_MAX_BYTES + 16;
    char *big = xmalloc(big_len + 1);
    memset(big, 0xAB, big_len);
    big[big_len] = '\0';
    memcpy(big, "\xFF\xD8\xFF", 3);
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    memset(&script.steps[1], 0, sizeof(script.steps[1]));
    script.steps[1].result = SC_HTTP_OK;
    script.steps[1].status = 200;
    script.steps[1].body = big;
    script.steps[1].body_len = big_len;
    script.steps[1].content_length = -1;
    script.steps[1].content_type = "image/jpeg";
    transport = script_transport(&script);
    res = sc_cover(&transport, NULL, "73", &cover, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && script.calls == 2 && cover.data == NULL,
           "cover rejects streamed body above the 4 MiB limit");
    sc_cover_free(&cover);
    free(big);

    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    script_step_set(&script, 1, 200, "not an image", "image/jpeg", 0);
    transport = script_transport(&script);
    res = sc_cover(&transport, NULL, "73", &cover, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && script.calls == 2 && cover.data == NULL,
           "cover rejects bytes without JPEG/PNG magic even with image/jpeg header");
    sc_cover_free(&cover);

    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_set(&script, 0, 200, details, "application/json", 0);
    script_step_set(&script, 1, 200, "{\"url\":\"x\"}", "application/json", 0);
    transport = script_transport(&script);
    res = sc_cover(&transport, NULL, "73", &cover, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && script.calls == 2 && cover.data == NULL,
           "cover rejects JSON body pretending to be an image");
    sc_cover_free(&cover);

    /* Missing artwork route transport failure maps to 503. */
    {
        char missing_details[2048];
        make_track_json(missing_details, sizeof(missing_details), "74",
                        "https://i1.sndcdn.com/artworks-missing-large.jpg", NULL, "[]");
        memset(&script, 0, sizeof(script));
        script.count = 2;
        script_step_set(&script, 0, 200, missing_details, "application/json", 0);
        script_step_fail(&script, 1, SC_HTTP_ERR_TRANSPORT);
        transport = script_transport(&script);
        res = sc_cover(&transport, NULL, "74", &cover, &st);
        expect(res == SC_API_ERR_SERVICE_UNAVAILABLE && cover.data == NULL,
               "cover missing artwork transport failure maps to upstream_unavailable");
        sc_cover_free(&cover);
    }
    sc_client_id_cache_reset();
}

#define HLS_TEST_BASE \
    "https://playback.media-streaming.soundcloud.test/synthetic-fixture/test/playlist.m3u8?fixture=unsigned"

static sc_hls_result parse_hls_str(const char *base, const char *text, size_t len,
                                   bool allow_test, bool allow_master, int64_t expected_ms,
                                   sc_hls_index *index)
{
    sc_hls_parse_options options;
    memset(&options, 0, sizeof(options));
    options.allow_test_hosts = allow_test;
    options.allow_master = allow_master;
    options.expected_duration_ms = expected_ms;
    return sc_hls_parse_playlist(base, text, len, &options, index);
}

static void expect_hls_error(const char *label, const char *base, const char *text,
                             size_t len, bool allow_test, bool allow_master, int64_t expected_ms,
                             sc_hls_result want)
{
    sc_hls_index index;
    memset(&index, 0, sizeof(index));
    sc_hls_result got =
        parse_hls_str(base, text, len, allow_test, allow_master, expected_ms, &index);
    char what[320];
    snprintf(what, sizeof(what), "%s (want %s, got %s)", label, sc_hls_result_name(want),
             sc_hls_result_name(got));
    expect(got == want && index.parts == NULL && index.count == 0 &&
               index.media_count == 0 && !index.has_init && index.variant_url[0] == '\0' &&
               index.total_duration_s == 0.0,
           what);
    sc_hls_index_free(&index);
}

static char *load_fixture_bytes(const char *name, size_t *out_len)
{
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", fixture_dir, name);
    return read_file(path, out_len);
}

static void test_hls_parser(void)
{
    sc_hls_parse_options opts;
    sc_hls_index idx;
    sc_hls_result res;
    const char *base160 =
        "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
        "11111111-1111-4111-8111-111111111111/playlist.m3u8?fixture=unsigned";
    const char *base96 =
        "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_96k/"
        "22222222-2222-4222-8222-222222222222/playlist.m3u8?fixture=unsigned";

    /* Real-shaped fixture playlists. */
    size_t len = 0;
    char *raw160 = load_fixture_bytes("hls_aac_160k.m3u8", &len);
    expect(raw160 && len > 0, "S6 reads hls_aac_160k.m3u8");
    if (raw160) {
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(base160, raw160, len, true, true, 25000, &idx);
        expect(res == SC_HLS_OK && idx.has_init && idx.count == 4 && idx.media_count == 3 &&
                   fabs(idx.total_duration_s - 25.0) < 0.000001 && idx.parts != NULL,
               "160k fixture parses to init + 3 segments totalling 25 s");
        if (res == SC_HLS_OK && idx.count == 4) {
            expect(idx.parts[0].is_init && idx.parts[0].duration_s == 0.0 &&
                       !idx.parts[0].has_byterange &&
                       !strcmp(idx.parts[0].url,
                               "https://playback.media-streaming.soundcloud.test/synthetic-"
                               "fixture/aac_160k/11111111-1111-4111-8111-111111111111/"
                               "init.mp4?fixture=unsigned") &&
                       !strcmp(idx.parts[1].url,
                               "https://playback.media-streaming.soundcloud.test/synthetic-"
                               "fixture/aac_160k/11111111-1111-4111-8111-111111111111/"
                               "data000.m4s?fixture=unsigned") &&
                       !strcmp(idx.parts[3].url,
                               "https://playback.media-streaming.soundcloud.test/synthetic-"
                               "fixture/aac_160k/11111111-1111-4111-8111-111111111111/"
                               "data002.m4s?fixture=unsigned"),
                   "160k index keeps ordered init/data URLs and signed query verbatim");
            expect(fabs(idx.parts[1].duration_s - 10.0) < 0.000001 &&
                       fabs(idx.parts[2].duration_s - 10.0) < 0.000001 &&
                       fabs(idx.parts[3].duration_s - 5.0) < 0.000001 &&
                       !idx.parts[1].is_init && !idx.parts[1].has_byterange,
                   "160k segment durations and flags");
        }
        sc_hls_index_free(&idx);
        expect(idx.parts == NULL && idx.count == 0 && idx.media_count == 0 && !idx.has_init,
               "sc_hls_index_free resets the index");

        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(base160, raw160, len, true, true, 0, &idx);
        expect(res == SC_HLS_OK && idx.count == 4,
               "expected_duration_ms=0 disables the duration check");
        sc_hls_index_free(&idx);

        /* Tolerance boundary: tolerance = max(1000 ms, expected / 50). */
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(base160, raw160, len, true, true, 26000, &idx);
        expect(res == SC_HLS_OK, "EXTINF sum at +1000 ms tolerance boundary is accepted");
        sc_hls_index_free(&idx);
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(base160, raw160, len, true, true, 26001, &idx);
        expect(res == SC_HLS_ERR_DURATION_SHORT && idx.parts == NULL,
               "EXTINF sum 1 ms below tolerance is rejected as duration_short");
        sc_hls_index_free(&idx);
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(base160, raw160, len, true, true, 24000, &idx);
        expect(res == SC_HLS_OK, "EXTINF sum -1000 ms tolerance boundary is accepted");
        sc_hls_index_free(&idx);
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(base160, raw160, len, true, true, 23999, &idx);
        expect(res == SC_HLS_ERR_DURATION_LONG && idx.parts == NULL,
               "EXTINF sum 1 ms above tolerance is rejected as duration_long");
        sc_hls_index_free(&idx);
        expect_hls_error("short preview fixture against full durationMs", base160, raw160, len,
                         true, true, 240527, SC_HLS_ERR_DURATION_SHORT);
        expect_hls_error("small track tolerance uses 1000 ms minimum", base160, raw160, len,
                         true, true, 28000, SC_HLS_ERR_DURATION_SHORT);
        free(raw160);
    }

    char *raw96 = load_fixture_bytes("hls_aac_96k.m3u8", &len);
    expect(raw96 && len > 0, "S6 reads hls_aac_96k.m3u8");
    if (raw96) {
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(base96, raw96, len, true, true, 25000, &idx);
        expect(res == SC_HLS_OK && idx.has_init && idx.count == 4 &&
                   fabs(idx.total_duration_s - 25.0) < 0.000001 &&
                   strstr(idx.parts[0].url, "/aac_96k/") != NULL,
               "96k fixture parses to init + 3 segments with its own paths");
        sc_hls_index_free(&idx);
        free(raw96);
    }

    char *raw_adts = load_fixture_bytes("hls_adts_synthetic.m3u8", &len);
    expect(raw_adts && len > 0, "S6 reads hls_adts_synthetic.m3u8");
    if (raw_adts) {
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/adts/"
            "44444444-4444-4444-8444-444444444444/playlist.m3u8?fixture=unsigned",
            raw_adts, len, true, true, 5000, &idx);
        expect(res == SC_HLS_OK && !idx.has_init && idx.count == 3 && idx.media_count == 3 &&
                   fabs(idx.total_duration_s - 5.0) < 0.000001 &&
                   !idx.parts[0].is_init && strstr(idx.parts[0].url, "segment000.aac") != NULL,
               "ADTS fixture parses without init (hasInit=false, 3 parts)");
        sc_hls_index_free(&idx);
        expect_hls_error("ADTS fixture against larger full duration", HLS_TEST_BASE, raw_adts, len,
                         true, true, 25000, SC_HLS_ERR_DURATION_SHORT);
        free(raw_adts);
    }

    /* Master playlist: selects highest-bandwidth non-video AAC variant. */
    char *raw_master = load_fixture_bytes("hls_master_aac.m3u8", &len);
    expect(raw_master && len > 0, "S6 reads hls_master_aac.m3u8");
    if (raw_master) {
        const char *master_base =
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/aac_160k/"
            "11111111-1111-4111-8111-111111111111/master.m3u8?fixture=unsigned";
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(master_base, raw_master, len, true, true, 25000, &idx);
        expect(res == SC_HLS_NEED_VARIANT && idx.parts == NULL && idx.count == 0 &&
                   !strcmp(idx.variant_url,
                           "https://playback.media-streaming.soundcloud.test/synthetic-"
                           "fixture/aac_160k/11111111-1111-4111-8111-111111111111/"
                           "playlist.m3u8?fixture=unsigned&token=fixture%2Btoken%3D"),
               "master selects the highest-bandwidth non-video AAC variant with exact query");
        sc_hls_index_free(&idx);
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(master_base, raw_master, len, true, false, 25000, &idx);
        expect(res == SC_HLS_ERR_MASTER_NESTED && idx.parts == NULL,
               "master with allow_master=false is rejected as nested master");
        sc_hls_index_free(&idx);
        expect_hls_error("master with test host rejected for production", master_base, raw_master,
                         len, false, true, 25000, SC_HLS_ERR_FORBIDDEN_URL);
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(master_base, raw_master, len, true, true,
                            (int64_t)1, &idx);
        expect(res == SC_HLS_NEED_VARIANT, "master selection does not apply media duration check");
        sc_hls_index_free(&idx);
        free(raw_master);
    }

    /* Relative segment/init URLs and query preservation. */
    char *raw_rel = load_fixture_bytes("hls_relative_synthetic.m3u8", &len);
    expect(raw_rel && len > 0, "S6 reads hls_relative_synthetic.m3u8");
    if (raw_rel) {
        const char *rel_base =
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/relative/sub/"
            "playlist.m3u8?fixture=unsigned";
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(rel_base, raw_rel, len, true, true, 25000, &idx);
        expect(res == SC_HLS_OK && idx.has_init && idx.count == 4 &&
                   fabs(idx.total_duration_s - 25.0) < 0.000001,
               "relative-URL fixture parses to 4 parts");
        if (res == SC_HLS_OK && idx.count == 4) {
            expect(!strcmp(idx.parts[0].url,
                           "https://playback.media-streaming.soundcloud.test/synthetic-fixture/"
                           "relative/sub/init.mp4?fixture=unsigned") &&
                       !strcmp(idx.parts[1].url,
                               "https://playback.media-streaming.soundcloud.test/synthetic-"
                               "fixture/relative/sub/segments/data000.m4s?fixture=unsigned&"
                               "sig=fixture%2Funsigned%3D") &&
                       !strcmp(idx.parts[2].url,
                               "https://playback.media-streaming.soundcloud.test/"
                               "root-relative/data001.m4s?fixture=unsigned") &&
                       !strcmp(idx.parts[3].url,
                               "https://playback.media-streaming.soundcloud.test/"
                               "protocol-relative/data002.m4s?fixture=unsigned"),
                   "relative/root-relative/protocol-relative URLs resolve without re-encoding");
        }
        sc_hls_index_free(&idx);
        free(raw_rel);
    }

    /* BYTERANGE on init and segments including offset inheritance. */
    char *raw_br = load_fixture_bytes("hls_byterange_synthetic.m3u8", &len);
    expect(raw_br && len > 0, "S6 reads hls_byterange_synthetic.m3u8");
    if (raw_br) {
        const char *br_base =
            "https://playback.media-streaming.soundcloud.test/synthetic-fixture/byterange/"
            "playlist.m3u8?fixture=unsigned";
        memset(&idx, 0, sizeof(idx));
        res = parse_hls_str(br_base, raw_br, len, true, true, 25000, &idx);
        expect(res == SC_HLS_OK && idx.has_init && idx.count == 4 &&
                   fabs(idx.total_duration_s - 25.0) < 0.000001,
               "byterange fixture parses");
        if (res == SC_HLS_OK && idx.count == 4) {
            expect(idx.parts[0].has_byterange && idx.parts[0].range_offset == 0 &&
                       idx.parts[0].range_length == 720 &&
                       !strcmp(idx.parts[0].url,
                               "https://playback.media-streaming.soundcloud.test/synthetic-"
                               "fixture/byterange/media/init.mp4?fixture=unsigned"),
                   "EXT-X-MAP BYTERANGE captured on init part");
            expect(idx.parts[1].has_byterange && idx.parts[1].range_offset == 720 &&
                       idx.parts[1].range_length == 1000 && idx.parts[2].range_offset == 1720 &&
                       idx.parts[2].range_length == 500 && idx.parts[3].range_offset == 5000 &&
                       idx.parts[3].range_length == 250,
                   "segment BYTERANGE offsets inherit previous range end");
        }
        sc_hls_index_free(&idx);
        free(raw_br);
    }

    /* Inline baseline + CRLF handling. */
    const char *valid_fmp4 =
        "#EXTM3U\n"
        "#EXT-X-VERSION:7\n"
        "#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXT-X-PLAYLIST-TYPE:VOD\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.000000,\n"
        "data000.m4s?fixture=unsigned\n"
        "#EXT-X-ENDLIST\n";
    memset(&idx, 0, sizeof(idx));
    res = parse_hls_str(HLS_TEST_BASE, valid_fmp4, strlen(valid_fmp4), true, true, 10000,
                        &idx);
    expect(res == SC_HLS_OK && idx.has_init && idx.count == 2 &&
               !strcmp(idx.parts[1].url,
                       "https://playback.media-streaming.soundcloud.test/synthetic-fixture/"
                       "test/data000.m4s?fixture=unsigned"),
           "inline relative fMP4 playlist resolves against the playlist directory");
    sc_hls_index_free(&idx);

    const char *crlf =
        "#EXTM3U\r\n#EXT-X-TARGETDURATION:10\r\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\r\n"
        "#EXTINF:10.000000,\r\ndata000.m4s?fixture=unsigned\r\n"
        "#EXT-X-ENDLIST\r\n";
    memset(&idx, 0, sizeof(idx));
    res = parse_hls_str(HLS_TEST_BASE, crlf, strlen(crlf), true, true, 10000, &idx);
    expect(res == SC_HLS_OK && idx.count == 2, "CRLF line endings are accepted");
    sc_hls_index_free(&idx);

    const char *adts_inline =
        "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\nseg.aac?fixture=unsigned\n"
        "#EXT-X-ENDLIST\n";
    memset(&idx, 0, sizeof(idx));
    res = parse_hls_str(HLS_TEST_BASE, adts_inline, strlen(adts_inline), true, true, 5000,
                        &idx);
    expect(res == SC_HLS_OK && !idx.has_init && idx.count == 1 && idx.media_count == 1 &&
               !idx.parts[0].is_init,
           "inline ADTS playlist has no init part");
    sc_hls_index_free(&idx);

    /* Structural / policy rejections. */
    expect_hls_error("missing #EXTM3U header", HLS_TEST_BASE, "#EXT-X-ENDLIST\n",
                     strlen("#EXT-X-ENDLIST\n"), true, true, 0, SC_HLS_ERR_MISSING_HEADER);
    expect_hls_error("empty playlist body", HLS_TEST_BASE, "", 0, true, true, 0,
                     SC_HLS_ERR_MISSING_HEADER);
    expect_hls_error("embedded NUL", HLS_TEST_BASE, "#EXTM3U\n\0#EXT-X-ENDLIST\n", 21, true,
                     true, 0, SC_HLS_ERR_SYNTAX);

    const char *no_endlist =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n";
    expect_hls_error("truncated list without ENDLIST is live", HLS_TEST_BASE, no_endlist,
                     strlen(no_endlist), true, true, 10000, SC_HLS_ERR_LIVE);

    const char *key_list =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-KEY:METHOD=AES-128,URI=\"https://playback.media-streaming.soundcloud.test/k\"\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("EXT-X-KEY encryption rejected", HLS_TEST_BASE, key_list,
                     strlen(key_list), true, true, 10000, SC_HLS_ERR_ENCRYPTED);
    const char *session_key =
        "#EXTM3U\n"
        "#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"https://playback.media-streaming."
        "soundcloud.test/k\"\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS=\"mp4a.40.2\"\nplaylist.m3u8\n";
    expect_hls_error("EXT-X-SESSION-KEY encryption rejected", HLS_TEST_BASE, session_key,
                     strlen(session_key), true, true, 0, SC_HLS_ERR_ENCRYPTED);

    const char *discontinuity =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n"
        "#EXT-X-DISCONTINUITY\n"
        "#EXTINF:10.0,\ndata001.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("EXT-X-DISCONTINUITY rejected", HLS_TEST_BASE, discontinuity,
                     strlen(discontinuity), true, true, 0, SC_HLS_ERR_DISCONTINUITY);
    const char *id3 =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-ID3:PRIV\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("EXT-X-ID3 unsupported tag rejected", HLS_TEST_BASE, id3, strlen(id3),
                     true, true, 0, SC_HLS_ERR_UNSUPPORTED_TAG);

    const char *dup_init =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("duplicate identical EXT-X-MAP rejected", HLS_TEST_BASE, dup_init,
                     strlen(dup_init), true, true, 0, SC_HLS_ERR_DUPLICATE_INIT);
    const char *changed_init =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXT-X-MAP:URI=\"other-init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("changed EXT-X-MAP rejected", HLS_TEST_BASE, changed_init,
                     strlen(changed_init), true, true, 0, SC_HLS_ERR_INIT_CHANGED);
    const char *late_init =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata001.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("late EXT-X-MAP after segment rejected", HLS_TEST_BASE, late_init,
                     strlen(late_init), true, true, 0, SC_HLS_ERR_INIT_CHANGED);
    const char *missing_init =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXTINF:10.0,\ndata000.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("fMP4 segment without EXT-X-MAP rejected", HLS_TEST_BASE, missing_init,
                     strlen(missing_init), true, true, 10000, SC_HLS_ERR_MISSING_INIT);
    const char *codec_mix =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\nseg.aac?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("ADTS segment under fMP4 init rejected", HLS_TEST_BASE, codec_mix,
                     strlen(codec_mix), true, true, 10000, SC_HLS_ERR_CODEC_CHANGED);
    const char *codec_mix2 =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXTINF:10.0,\nseg.aac?fixture=unsigned\n"
        "#EXTINF:10.0,\nseg.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    expect_hls_error("mixed ADTS/fMP4 segment types rejected", HLS_TEST_BASE, codec_mix2,
                     strlen(codec_mix2), true, true, 0, SC_HLS_ERR_CODEC_CHANGED);

    const char *bad_range_zero =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\n#EXT-X-BYTERANGE:0@0\ndata.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("zero-length BYTERANGE rejected", HLS_TEST_BASE, bad_range_zero,
                     strlen(bad_range_zero), true, true, 0, SC_HLS_ERR_INVALID_RANGE);
    const char *bad_range_overflow =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\n#EXT-X-BYTERANGE:10@18446744073709551615\ndata.m4s\n"
        "#EXT-X-ENDLIST\n";
    expect_hls_error("BYTERANGE offset overflow rejected", HLS_TEST_BASE, bad_range_overflow,
                     strlen(bad_range_overflow), true, true, 0, SC_HLS_ERR_INVALID_RANGE);
    const char *bad_range_no_prev =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\n#EXT-X-BYTERANGE:100\ndata.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("BYTERANGE inherited offset without previous range rejected",
                     HLS_TEST_BASE, bad_range_no_prev, strlen(bad_range_no_prev), true, true,
                     0, SC_HLS_ERR_INVALID_RANGE);
    const char *bad_range_syntax =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\n#EXT-X-BYTERANGE:100@x\ndata.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("non-numeric BYTERANGE rejected", HLS_TEST_BASE, bad_range_syntax,
                     strlen(bad_range_syntax), true, true, 0, SC_HLS_ERR_INVALID_RANGE);
    const char *bad_map_range =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\",BYTERANGE=\"10@18446744073709551610\"\n"
        "#EXTINF:10.0,\ndata000.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("EXT-X-MAP BYTERANGE overflow rejected", HLS_TEST_BASE, bad_map_range,
                     strlen(bad_map_range), true, true, 0, SC_HLS_ERR_INVALID_RANGE);

    const char *empty_list =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-ENDLIST\n";
    expect_hls_error("playlist without segments rejected", HLS_TEST_BASE, empty_list,
                     strlen(empty_list), true, true, 0, SC_HLS_ERR_EMPTY);
    const char *dangling_extinf =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\n#EXT-X-ENDLIST\n";
    expect_hls_error("dangling EXTINF rejected", HLS_TEST_BASE, dangling_extinf,
                     strlen(dangling_extinf), true, true, 0, SC_HLS_ERR_SYNTAX);
    const char *segment_after_end =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata000.m4s\n#EXT-X-ENDLIST\n"
        "#EXTINF:10.0,\ndata001.m4s\n";
    expect_hls_error("segment after ENDLIST rejected", HLS_TEST_BASE, segment_after_end,
                     strlen(segment_after_end), true, true, 0, SC_HLS_ERR_SYNTAX);
    const char *bad_extinf =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0\ndata000.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("EXTINF without comma rejected", HLS_TEST_BASE, bad_extinf,
                     strlen(bad_extinf), true, true, 0, SC_HLS_ERR_SYNTAX);
    const char *neg_extinf =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:-1.0,\ndata000.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("negative EXTINF rejected", HLS_TEST_BASE, neg_extinf,
                     strlen(neg_extinf), true, true, 0, SC_HLS_ERR_SYNTAX);
    const char *dup_extinf =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:5.0,\n#EXTINF:5.0,\ndata000.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("duplicate EXTINF rejected", HLS_TEST_BASE, dup_extinf,
                     strlen(dup_extinf), true, true, 0, SC_HLS_ERR_SYNTAX);
    const char *bad_target =
        "#EXTM3U\n#EXT-X-TARGETDURATION:0\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:5.0,\ndata000.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("zero TARGETDURATION rejected", HLS_TEST_BASE, bad_target,
                     strlen(bad_target), true, true, 0, SC_HLS_ERR_SYNTAX);
    const char *bad_seq =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:x\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:5.0,\ndata000.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("malformed MEDIA-SEQUENCE rejected", HLS_TEST_BASE, bad_seq,
                     strlen(bad_seq), true, true, 0, SC_HLS_ERR_SYNTAX);

    /* URL policy. */
    const char *evil_seg =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\nhttps://evil.test/data.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("segment URL outside PLAYBACK allowlist rejected", HLS_TEST_BASE,
                     evil_seg, strlen(evil_seg), true, true, 0, SC_HLS_ERR_FORBIDDEN_URL);
    const char *http_seg =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\nhttp://playback.media-streaming.soundcloud.test/a.m4s\n"
        "#EXT-X-ENDLIST\n";
    expect_hls_error("HTTP segment URL rejected", HLS_TEST_BASE, http_seg, strlen(http_seg),
                     true, true, 0, SC_HLS_ERR_FORBIDDEN_URL);
    const char *userinfo_seg =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\nhttps://user@playback.media-streaming.soundcloud.test/a.m4s\n"
        "#EXT-X-ENDLIST\n";
    expect_hls_error("segment URL with userinfo rejected", HLS_TEST_BASE, userinfo_seg,
                     strlen(userinfo_seg), true, true, 0, SC_HLS_ERR_FORBIDDEN_URL);
    const char *port_seg =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\nhttps://playback.media-streaming.soundcloud.test:8443/a.m4s\n"
        "#EXT-X-ENDLIST\n";
    expect_hls_error("segment URL with non-default port rejected", HLS_TEST_BASE, port_seg,
                     strlen(port_seg), true, true, 0, SC_HLS_ERR_FORBIDDEN_URL);
    const char *dotdot_seg =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\n../data.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("dot-segment segment URL rejected", HLS_TEST_BASE, dotdot_seg,
                     strlen(dotdot_seg), true, true, 0, SC_HLS_ERR_INVALID_URL);
    const char *txt_seg =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata.txt\n#EXT-X-ENDLIST\n";
    expect_hls_error("non-media extension segment rejected", HLS_TEST_BASE, txt_seg,
                     strlen(txt_seg), true, true, 0, SC_HLS_ERR_FORBIDDEN_URL);
    const char *evil_init =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"https://evil.test/init.mp4\"\n"
        "#EXTINF:10.0,\ndata000.m4s\n#EXT-X-ENDLIST\n";
    expect_hls_error("init URL outside PLAYBACK allowlist rejected", HLS_TEST_BASE,
                     evil_init, strlen(evil_init), true, true, 0, SC_HLS_ERR_FORBIDDEN_URL);
    expect_hls_error("base playlist URL outside allowlist rejected",
                     "https://evil.test/playlist.m3u8", valid_fmp4, strlen(valid_fmp4), true,
                     true, 10000, SC_HLS_ERR_FORBIDDEN_URL);
    expect_hls_error("base playlist URL test host rejected without allow_test_hosts",
                     HLS_TEST_BASE, valid_fmp4, strlen(valid_fmp4), false, true, 10000,
                     SC_HLS_ERR_FORBIDDEN_URL);
    expect_hls_error("base playlist URL must end with .m3u8",
                     "https://playback.media-streaming.soundcloud.test/a/playlist.mp4",
                     valid_fmp4, strlen(valid_fmp4), true, true, 10000,
                     SC_HLS_ERR_INVALID_URL);
    const char *production_base =
        "https://playback.media-streaming.soundcloud.cloud/synthetic-fixture/test/playlist.m3u8";
    const char *prod_seg =
        "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n"
        "#EXTINF:10.0,\ndata.m4s?fixture=unsigned\n#EXT-X-ENDLIST\n";
    memset(&idx, 0, sizeof(idx));
    res = parse_hls_str(production_base, prod_seg, strlen(prod_seg), false, true, 10000,
                        &idx);
    expect(res == SC_HLS_OK && idx.count == 2, "production playback host accepted without test flag");
    sc_hls_index_free(&idx);

    /* Master-specific rejections. */
    const char *master_no_aac =
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS=\"mp3\"\na.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=320000,CODECS=\"avc1.4d401f,mp4a.40.2\","
        "RESOLUTION=640x360\nvideo.m3u8\n";
    expect_hls_error("master without audio-only AAC variant rejected", HLS_TEST_BASE,
                     master_no_aac, strlen(master_no_aac), true, true, 0,
                     SC_HLS_ERR_NO_VARIANT);
    const char *master_evil =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS=\"mp4a.40.2\"\n"
        "https://evil.test/playlist.m3u8\n";
    expect_hls_error("master variant outside allowlist rejected", HLS_TEST_BASE, master_evil,
                     strlen(master_evil), true, true, 0, SC_HLS_ERR_FORBIDDEN_URL);
    const char *master_dangling =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS=\"mp4a.40.2\"\n";
    expect_hls_error("master STREAM-INF without URI rejected", HLS_TEST_BASE, master_dangling,
                     strlen(master_dangling), true, true, 0, SC_HLS_ERR_SYNTAX);
    const char *master_mixed =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS=\"mp4a.40.2\"\nplaylist.m3u8\n"
        "#EXTINF:5.0,\ndata.m4s\n";
    expect_hls_error("mixed master and media playlist rejected", HLS_TEST_BASE, master_mixed,
                     strlen(master_mixed), true, true, 0, SC_HLS_ERR_SYNTAX);

    /* Limits: oversized body, too-long line, too many segments/variants. */
    size_t big_len = SC_HLS_MAX_BYTES + 1;
    char *big = xmalloc(big_len);
    memset(big, '#', big_len);
    expect_hls_error("playlist above 1 MiB rejected", HLS_TEST_BASE, big, big_len, true,
                     true, 0, SC_HLS_ERR_TOO_LARGE);
    free(big);

    char *long_line = xmalloc(SC_HLS_MAX_LINE + 64);
    memcpy(long_line, "#EXTM3U\n", 8);
    memset(long_line + 8, 'a', SC_HLS_MAX_LINE + 20);
    expect_hls_error("line above 4096 bytes rejected", HLS_TEST_BASE, long_line,
                     8 + SC_HLS_MAX_LINE + 20, true, true, 0, SC_HLS_ERR_LINE_TOO_LONG);
    free(long_line);

    char *many = xmalloc(200000);
    size_t off = 0;
    off += (size_t)snprintf(many + off, 200000 - off,
                            "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
                            "#EXT-X-MAP:URI=\"init.mp4?fixture=unsigned\"\n");
    for (size_t i = 0; i < 513 && off < 190000; ++i)
        off += (size_t)snprintf(many + off, 200000 - off,
                                "#EXTINF:1.000000,\ndata%03zu.m4s?fixture=unsigned\n", i);
    off += (size_t)snprintf(many + off, 200000 - off, "#EXT-X-ENDLIST\n");
    expect_hls_error("playlist with 513 segments rejected", HLS_TEST_BASE, many, off, true,
                     true, 0, SC_HLS_ERR_TOO_MANY_SEGMENTS);
    free(many);

    char *many_variants = xmalloc(100000);
    off = (size_t)snprintf(many_variants, 100000, "#EXTM3U\n");
    for (size_t i = 0; i < 33 && off < 90000; ++i)
        off += (size_t)snprintf(many_variants + off, 100000 - off,
                                "#EXT-X-STREAM-INF:BANDWIDTH=%zu,CODECS=\"mp4a.40.2\"\n"
                                "v%03zu.m3u8\n",
                                100000 + i, i);
    expect_hls_error("master with 33 variants rejected", HLS_TEST_BASE, many_variants, off,
                     true, true, 0, SC_HLS_ERR_TOO_MANY_VARIANTS);
    free(many_variants);

    /* Argument validation and result tokens. */
    memset(&opts, 0, sizeof(opts));
    opts.expected_duration_ms = 10000;
    memset(&idx, 0, sizeof(idx));
    expect(sc_hls_parse_playlist(NULL, valid_fmp4, strlen(valid_fmp4), &opts, &idx) ==
               SC_HLS_ERR_ARGUMENT &&
               idx.parts == NULL,
           "parser rejects NULL playlist URL");
    expect(sc_hls_parse_playlist(HLS_TEST_BASE, NULL, 0, &opts, &idx) ==
               SC_HLS_ERR_ARGUMENT,
           "parser rejects NULL playlist body");
    expect(sc_hls_parse_playlist(HLS_TEST_BASE, valid_fmp4, strlen(valid_fmp4), NULL,
                                 &idx) == SC_HLS_ERR_ARGUMENT,
           "parser rejects NULL options");
    expect(sc_hls_parse_playlist(HLS_TEST_BASE, valid_fmp4, strlen(valid_fmp4), &opts,
                                 NULL) == SC_HLS_ERR_ARGUMENT,
           "parser rejects NULL index");
    opts.expected_duration_ms = -1;
    expect(sc_hls_parse_playlist(HLS_TEST_BASE, valid_fmp4, strlen(valid_fmp4), &opts,
                                 &idx) == SC_HLS_ERR_ARGUMENT,
           "parser rejects negative expected duration");
    expect(!strcmp(sc_hls_result_name(SC_HLS_OK), "ok") &&
               !strcmp(sc_hls_result_name(SC_HLS_NEED_VARIANT), "need_variant") &&
               !strcmp(sc_hls_result_name(SC_HLS_ERR_LIVE), "live_without_endlist") &&
               !strcmp(sc_hls_result_name(SC_HLS_ERR_DURATION_SHORT), "duration_short") &&
               !strcmp(sc_hls_result_name(SC_HLS_ERR_ENCRYPTED), "encrypted"),
           "HLS result tokens are stable");
}


/* ------------------------------------------------------------------ */
/* Sessions and streaming (S7)                                          */
/* ------------------------------------------------------------------ */

typedef struct {
    int64_t now;
} fake_clock;

static int64_t fake_clock_now(void *ctx)
{
    return ((fake_clock *)ctx)->now;
}

static void make_manual_prepared(sc_prepared_track *prep, const char *playlist_url,
                                 int64_t duration_ms, const char *preset)
{
    memset(prep, 0, sizeof(*prep));
    snprintf(prep->track.id, sizeof(prep->track.id), "%s", "1000001");
    prep->track.duration_ms = duration_ms;
    snprintf(prep->transcoding.playlist_url, sizeof(prep->transcoding.playlist_url), "%s",
             playlist_url);
    snprintf(prep->transcoding.preset, sizeof(prep->transcoding.preset), "%s", preset);
}

static void script_step_binary(script_ctx *script, int index, int status, const void *body,
                               size_t body_len, long long content_length,
                               const char *content_range)
{
    script_step *step = &script->steps[index];
    memset(step, 0, sizeof(*step));
    step->result = SC_HTTP_OK;
    step->status = status;
    step->body = (const char *)body;
    step->body_len = body_len;
    step->content_length = content_length;
    step->content_type = "application/octet-stream";
    step->content_range = content_range;
}

static sc_api_result open_playlist_session(sc_sessions *sessions, const char *fixture_name,
                                           int64_t duration_ms, const char *preset,
                                           bool allow_test, sc_prepared_session *out)
{
    if (out)
        memset(out, 0, sizeof(*out));
    size_t text_len = 0;
    char *text = load_fixture_bytes(fixture_name, &text_len);
    if (!text)
        return SC_API_ERR_UPSTREAM_ERROR;
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_binary(&script, 0, 200, text, text_len, -1, NULL);
    sc_http_transport transport = script_transport(&script);
    transport.allow_test_hosts = allow_test;
    sc_prepared_track prep;
    make_manual_prepared(&prep, HLS_TEST_BASE, duration_ms, preset);
    sc_api_status status;
    sc_api_result res = sc_session_open(sessions, &transport, NULL, &prep, out, &status);
    sc_prepared_track_free(&prep);
    free(text);
    return res;
}

typedef struct {
    int calls;
    size_t len;
    size_t max_block;
    int fail_on_call;
} count_sink;

static int count_sink_write(void *userdata, const unsigned char *data, size_t len)
{
    (void)data;
    count_sink *sink = userdata;
    sink->calls++;
    if (len > sink->max_block)
        sink->max_block = len;
    if (sink->fail_on_call > 0 && sink->calls >= sink->fail_on_call)
        return 1;
    sink->len += len;
    return 0;
}

static sc_session_result send_small_script(sc_sessions *sessions, const char *session_id,
                                           const char *index, size_t *out_len)
{
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, "part-payload", "application/octet-stream", 0);
    sc_http_transport transport = script_transport(&script);
    transport.allow_test_hosts = true;
    count_sink sink;
    memset(&sink, 0, sizeof(sink));
    sc_http_sink http_sink = {.userdata = &sink, .write = count_sink_write};
    sc_session_status status;
    sc_session_result res =
        sc_session_send_part(sessions, &transport, NULL, session_id, index, &http_sink, &status);
    if (out_len)
        *out_len = sink.len;
    return res;
}

static bool is_lower_hex(const char *text, size_t len)
{
    for (size_t i = 0; i < len; ++i) {
        char c = text[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
            return false;
    }
    return true;
}

static void test_session_prepare_mock(void)
{
    sc_mock_transport *mock = sc_mock_transport_load(fixture_dir);
    expect(mock != NULL, "mock transport loads for session prepare tests");
    if (!mock)
        return;
    mock_http_ctx mctx;
    memset(&mctx, 0, sizeof(mctx));
    mctx.mock = mock;
    mctx.resolver_result = SC_HTTP_OK;
    sc_http_transport transport = {
        .perform = mock_http_perform,
        .ctx = &mctx,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    sc_client_id_cache_reset();
    char client_id[SC_CLIENT_ID_LEN + 1];
    expect(sc_get_client_id(&transport, NULL, client_id) == SC_API_OK &&
               !strcmp(client_id, FIXTURE_CLIENT_ID),
           "client_id warmed for session prepare tests");

    fake_clock clock = {.now = 1000};
    sc_session_config config;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    sc_sessions *sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for mock prepare");
    if (!sessions) {
        sc_mock_transport_free(mock);
        return;
    }

    sc_prepared_session info;
    sc_api_status st;
    int before = mctx.calls;
    sc_api_result res = sc_session_prepare(sessions, &transport, NULL, "1000001", &info, &st);
    expect(res == SC_API_OK && st.result == SC_API_OK && st.status == 200 &&
               mctx.calls == before + 3,
           "prepare+session fetches details, transcoding and playlist (3 requests)");
    expect(strlen(info.session) == SC_SESSION_ID_LEN && is_lower_hex(info.session, SC_SESSION_ID_LEN) &&
               !strcmp(info.quality, "aac_160k") && info.part_count == 4 &&
               info.duration_ms == 25000 && info.has_init,
           "prepare response fields match Prepared contract");
    sc_session_stats stats;
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 1 && stats.index_bytes == 4 * sizeof(sc_hls_part),
           "session stored in RAM with bounded index accounting");

    const char *part_files[4] = {"part_init_160k.mp4", "part_data000_160k.m4s",
                                 "part_data001_160k.m4s", "part_data002_160k.m4s"};
    const char *part_names[4] = {"0", "1", "2", "3"};
    for (int i = 0; i < 4; ++i) {
        collect_sink collect;
        memset(&collect, 0, sizeof(collect));
        sc_http_sink sink = {.userdata = &collect, .write = collect_write};
        sc_session_status sst;
        before = mctx.calls;
        sc_session_result sr = sc_session_send_part(sessions, &transport, NULL, info.session,
                                                    part_names[i], &sink, &sst);
        char what[220];
        snprintf(what, sizeof(what), "part %d streams fixture bytes through mock transport", i);
        expect(sr == SC_SESSION_OK && sst.upstream_status == 200 && mctx.calls == before + 1 &&
                   file_matches(part_files[i], collect.data, collect.len),
               what);
    }

    before = mctx.calls;
    sc_session_result sr;
    count_sink sink;
    memset(&sink, 0, sizeof(sink));
    sc_http_sink http_sink = {.userdata = &sink, .write = count_sink_write};
    sc_session_status sst;
    const char *bad_indexes[] = {NULL, "", "abc", "-1", "+1", " 0", "1a", "4", "999",
                                 "18446744073709551616"};
    for (size_t i = 0; i < sizeof(bad_indexes) / sizeof(bad_indexes[0]); ++i) {
        sr = sc_session_send_part(sessions, &transport, NULL, info.session, bad_indexes[i],
                                  &http_sink, &sst);
        char what[180];
        snprintf(what, sizeof(what), "invalid/out-of-range index case %zu is bad_request", i);
        expect(sr == SC_SESSION_ERR_BAD_REQUEST &&
                   !strcmp(sc_session_error_code(sr), "bad_request") &&
                   sc_session_error_http_status(sr) == 400 && mctx.calls == before &&
                   sink.calls == 0,
               what);
    }
    sr = sc_session_send_part(sessions, &transport, NULL, "0123456789abcdef0123456789abcdef",
                              "0", &http_sink, &sst);
    expect(sr == SC_SESSION_ERR_NOT_FOUND &&
               !strcmp(sc_session_error_code(sr), "session_not_found") &&
               sc_session_error_http_status(sr) == 404 && mctx.calls == before,
           "unknown session returns session_not_found without network");
    sr = sc_session_send_part(sessions, &transport, NULL, "", "0", &http_sink, &sst);
    expect(sr == SC_SESSION_ERR_BAD_REQUEST, "empty session id is bad_request");

    sc_session_close(sessions, info.session);
    sc_session_close(sessions, info.session);
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 0 && stats.index_bytes == 0, "close removes session idempotently");
    sr = sc_session_send_part(sessions, &transport, NULL, info.session, "0", &http_sink, &sst);
    expect(sr == SC_SESSION_ERR_NOT_FOUND && mctx.calls == before,
           "closed session returns session_not_found without network");

    sc_prepared_session blocked;
    memset(&blocked, 0xAA, sizeof(blocked));
    before = mctx.calls;
    res = sc_session_prepare(sessions, &transport, NULL, "1000003", &blocked, &st);
    expect(res == SC_API_ERR_UNAVAILABLE && st.result == SC_API_ERR_UNAVAILABLE &&
               !strcmp(sc_api_error_code(res), "unavailable") && mctx.calls == before + 1 &&
               blocked.session[0] == '\0' && blocked.part_count == 0,
           "session prepare maps blocked track to unavailable without playlist fetch");
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 0, "failed prepare stores no session");

    before = mctx.calls;
    res = sc_session_prepare(sessions, &transport, NULL, "bad id", &blocked, &st);
    expect(res == SC_API_ERR_ARGUMENT && !strcmp(sc_api_error_code(res), "bad_request") &&
               mctx.calls == before,
           "session prepare rejects malformed id before network");

    sc_sessions_destroy(sessions);
    sc_mock_transport_free(mock);
    sc_client_id_cache_reset();
}

static void test_session_prepare_errors_and_master(void)
{
    fake_clock clock = {.now = 1000};
    sc_session_config config;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    sc_sessions *sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for prepare error tests");
    if (!sessions)
        return;

    size_t master_len = 0, media_len = 0, adts_len = 0;
    char *master = load_fixture_bytes("hls_master_aac.m3u8", &master_len);
    char *media = load_fixture_bytes("hls_aac_160k.m3u8", &media_len);
    char *adts = load_fixture_bytes("hls_adts_synthetic.m3u8", &adts_len);
    expect(master && media && adts, "S7 playlist fixtures readable");
    if (!master || !media || !adts) {
        free(master);
        free(media);
        free(adts);
        sc_sessions_destroy(sessions);
        return;
    }

    /* Master playlist selects a variant and then parses the media playlist. */
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 2;
    script_step_binary(&script, 0, 200, master, master_len, -1, NULL);
    script_step_binary(&script, 1, 200, media, media_len, -1, NULL);
    sc_http_transport transport = script_transport(&script);
    transport.allow_test_hosts = true;
    sc_prepared_track prep;
    make_manual_prepared(&prep, HLS_TEST_BASE, 25000, "aac_160k");
    sc_prepared_session info;
    sc_api_status st;
    sc_api_result res = sc_session_open(sessions, &transport, NULL, &prep, &info, &st);
    expect(res == SC_API_OK && script.calls == 2 &&
               !strcmp(info.quality, "aac_160k") && info.part_count == 4 &&
               info.duration_ms == 25000 && info.has_init &&
               prep.transcoding.has_init_known && prep.transcoding.has_init &&
               strstr(script.urls[1], "playlist.m3u8?fixture=unsigned&token=fixture%2Btoken%3D") !=
                   NULL,
           "master playlist one-hop variant is fetched and indexed");
    sc_prepared_track_free(&prep);
    sc_session_stats stats;
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 1, "master-flow session stored");

    /* Stored index from the master flow serves the init part. */
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_binary(&script, 0, 200, "INITBYTES", 9, -2, NULL);
    collect_sink collect;
    memset(&collect, 0, sizeof(collect));
    sc_http_sink sink = {.userdata = &collect, .write = collect_write};
    sc_session_status sst;
    sc_session_result sr = sc_session_send_part(sessions, &transport, NULL, info.session, "0",
                                                &sink, &sst);
    expect(sr == SC_SESSION_OK && collect.len == 9 && !memcmp(collect.data, "INITBYTES", 9) &&
               !strcmp(script.urls[0],
                       "https://playback.media-streaming.soundcloud.test/synthetic-fixture/"
                       "aac_160k/11111111-1111-4111-8111-111111111111/init.mp4?fixture=unsigned"),
           "master-flow session serves absolute init URL from parsed media playlist");
    sc_session_close(sessions, info.session);

    /* Playlist fetch errors map to contract codes. */
    struct {
        int http_status;
        long retry_after;
        sc_api_result want;
        const char *code;
    } status_cases[] = {
        {503, 5, SC_API_ERR_SERVICE_UNAVAILABLE, "upstream_unavailable"},
        {429, 7, SC_API_ERR_RATE_LIMITED, "rate_limited"},
        {404, 0, SC_API_ERR_NOT_FOUND, "not_found"},
        {403, 0, SC_API_ERR_UPSTREAM_ERROR, "upstream_error"},
    };
    for (size_t i = 0; i < sizeof(status_cases) / sizeof(status_cases[0]); ++i) {
        memset(&script, 0, sizeof(script));
        script.count = 1;
        script_step_set(&script, 0, status_cases[i].http_status, "{}", "application/json",
                        status_cases[i].retry_after);
        transport = script_transport(&script);
        transport.allow_test_hosts = true;
        make_manual_prepared(&prep, HLS_TEST_BASE, 25000, "aac_160k");
        memset(&info, 0xAA, sizeof(info));
        memset(&st, 0, sizeof(st));
        res = sc_session_open(sessions, &transport, NULL, &prep, &info, &st);
        char what[220];
        snprintf(what, sizeof(what), "playlist HTTP %d maps to %s",
                 status_cases[i].http_status, status_cases[i].code);
        expect(res == status_cases[i].want && st.result == status_cases[i].want &&
                   st.status == status_cases[i].http_status &&
                   st.retry_after == status_cases[i].retry_after &&
                   !strcmp(sc_api_error_code(res), status_cases[i].code) &&
                   info.session[0] == '\0' && !prep.transcoding.has_init_known,
               what);
        sc_prepared_track_free(&prep);
    }

    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_fail(&script, 0, SC_HTTP_ERR_TIMEOUT);
    transport = script_transport(&script);
    transport.allow_test_hosts = true;
    make_manual_prepared(&prep, HLS_TEST_BASE, 25000, "aac_160k");
    res = sc_session_open(sessions, &transport, NULL, &prep, &info, &st);
    expect(res == SC_API_ERR_SERVICE_UNAVAILABLE &&
               !strcmp(sc_api_error_code(res), "upstream_unavailable"),
           "playlist transport timeout maps to upstream_unavailable");
    sc_prepared_track_free(&prep);

    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, "#EXTM3U\nnot a media playlist", "application/vnd.apple.mpegurl",
                    0);
    transport = script_transport(&script);
    transport.allow_test_hosts = true;
    make_manual_prepared(&prep, HLS_TEST_BASE, 25000, "aac_160k");
    res = sc_session_open(sessions, &transport, NULL, &prep, &info, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && !strcmp(sc_api_error_code(res), "upstream_error") &&
               info.session[0] == '\0',
           "malformed HLS playlist maps to upstream_error");
    sc_prepared_track_free(&prep);

    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_binary(&script, 0, 200, media, media_len, -1, NULL);
    transport = script_transport(&script);
    transport.allow_test_hosts = true;
    make_manual_prepared(&prep, HLS_TEST_BASE, 30000, "aac_160k");
    res = sc_session_open(sessions, &transport, NULL, &prep, &info, &st);
    expect(res == SC_API_ERR_UPSTREAM_ERROR && !prep.transcoding.has_init_known &&
               info.session[0] == '\0',
           "playlist duration mismatch against durationMs maps to upstream_error");
    sc_prepared_track_free(&prep);
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 0, "failed playlist/parse opens store no session");

    /* ADTS fixture has hasInit=false and part 0 is the first media segment. */
    res = open_playlist_session(sessions, "hls_adts_synthetic.m3u8", 5000, "aac_96k", true, &info);
    expect(res == SC_API_OK && !info.has_init && info.part_count == 3 &&
               info.duration_ms == 5000 && !strcmp(info.quality, "aac_96k"),
           "ADTS playlist stores hasInit=false with three parts");
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_binary(&script, 0, 200, "ADTS-PART", 9, -2, NULL);
    transport = script_transport(&script);
    transport.allow_test_hosts = true;
    memset(&collect, 0, sizeof(collect));
    sr = sc_session_send_part(sessions, &transport, NULL, info.session, "0", &sink, &sst);
    expect(sr == SC_SESSION_OK && collect.len == 9 && !memcmp(collect.data, "ADTS-PART", 9),
           "ADTS session part 0 serves the first media segment");
    sc_session_close(sessions, info.session);

    free(master);
    free(media);
    free(adts);
    sc_sessions_destroy(sessions);
}

static void fill_pattern(unsigned char *buf, size_t len, unsigned seed)
{
    for (size_t i = 0; i < len; ++i)
        buf[i] = (unsigned char)((i * 31u + seed * 17u + 7u) & 0xffu);
}

typedef struct {
    int mode; /* 0: transport error after partial write, 1: short OK body */
} drop_ctx;

static sc_http_result drop_perform(void *ctx, const sc_http_request *request,
                                   const char *url, const sc_http_sink *sink,
                                   sc_http_transport_response *out)
{
    (void)request;
    (void)url;
    drop_ctx *drop = ctx;
    memset(out, 0, sizeof(*out));
    out->status = 206;
    out->content_length = 720;
    snprintf(out->content_type, sizeof(out->content_type), "%s", "application/octet-stream");
    snprintf(out->content_range, sizeof(out->content_range), "%s", "bytes 0-719/10000");
    if (sink && sink->write) {
        unsigned char bytes[10];
        memset(bytes, 0x5A, sizeof(bytes));
        if (sink->write(sink->userdata, bytes, sizeof(bytes)) != 0)
            return SC_HTTP_ERR_ABORTED;
        out->bytes = sizeof(bytes);
    }
    return drop->mode == 0 ? SC_HTTP_ERR_TRANSPORT : SC_HTTP_OK;
}

static void test_session_range_and_stream_errors(void)
{
    fake_clock clock = {.now = 1000};
    sc_session_config config;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    sc_sessions *sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for range tests");
    if (!sessions)
        return;

    sc_prepared_session info;
    sc_api_result res = open_playlist_session(sessions, "hls_byterange_synthetic.m3u8", 25000,
                                              "aac_160k", true, &info);
    expect(res == SC_API_OK && info.part_count == 4 && info.has_init,
           "BYTERANGE playlist creates a four-part session");

    script_ctx script;
    sc_http_transport transport;
    collect_sink collect;
    sc_http_sink sink = {.userdata = &collect, .write = collect_write};
    sc_session_status sst;

    struct {
        const char *index;
        uint64_t offset;
        uint64_t length;
        const char *content_range;
    } ok_cases[] = {
        {"0", 0, 720, "bytes 0-719/10000"},
        {"1", 720, 1000, "bytes 720-1719/10000"},
        {"2", 1720, 500, "bytes 1720-2219/*"},
        {"3", 5000, 250, "bytes 5000-5249/10000"},
    };
    for (size_t i = 0; i < sizeof(ok_cases) / sizeof(ok_cases[0]); ++i) {
        unsigned char payload[1000];
        unsigned char expected[1000];
        size_t len = (size_t)ok_cases[i].length;
        fill_pattern(payload, len, (unsigned)i + 1);
        fill_pattern(expected, len, (unsigned)i + 1);
        memset(&script, 0, sizeof(script));
        script.count = 1;
        script_step_binary(&script, 0, 206, payload, len, -2, ok_cases[i].content_range);
        transport = script_transport(&script);
        transport.allow_test_hosts = true;
        memset(&collect, 0, sizeof(collect));
        sc_session_result sr = sc_session_send_part(sessions, &transport, NULL, info.session,
                                                    ok_cases[i].index, &sink, &sst);
        char what[220];
        snprintf(what, sizeof(what),
                 "BYTERANGE part %s sends Range and validates 206 Content-Range", ok_cases[i].index);
        expect(sr == SC_SESSION_OK && script.last_has_range &&
                   script.last_range_offset == ok_cases[i].offset &&
                   script.last_range_length == ok_cases[i].length && collect.len == len &&
                   !memcmp(collect.data, expected, len),
               what);
    }

    /* Failure cases on non-init part 1: offset 720, length 1000. */
    unsigned char payload[1000];
    fill_pattern(payload, 1000, 9);
    struct {
        int status;
        const char *body;
        size_t body_len;
        long long content_length;
        const char *content_range;
        long retry_after;
        sc_session_result want;
        const char *code;
        const char *label;
    } fail_cases[] = {
        {200, (const char *)payload, 1000, -2, NULL, 0, SC_SESSION_ERR_UPSTREAM_ERROR,
         "upstream_error", "upstream ignores Range with 200"},
        {206, (const char *)payload, 1000, -2, NULL, 0, SC_SESSION_ERR_UPSTREAM_ERROR,
         "upstream_error", "206 without Content-Range"},
        {206, (const char *)payload, 1000, -2, "bytes 0-999/10000", 0,
         SC_SESSION_ERR_UPSTREAM_ERROR, "upstream_error", "Content-Range start mismatch"},
        {206, (const char *)payload, 1000, -2, "bytes 720-1719/1000", 0,
         SC_SESSION_ERR_UPSTREAM_ERROR, "upstream_error", "Content-Range total too small"},
        {206, (const char *)payload, 500, -2, "bytes 720-1719/10000", 0,
         SC_SESSION_ERR_UPSTREAM_ERROR, "upstream_error", "206 body shorter than range"},
        {206, (const char *)payload, 500, 1000, "bytes 720-1719/10000", 0,
         SC_SESSION_ERR_UNAVAILABLE, "upstream_unavailable", "206 Content-Length truncation"},
        {416, "{}", 2, -2, NULL, 0, SC_SESSION_ERR_UPSTREAM_ERROR, "upstream_error",
         "range not satisfiable maps to upstream_error"},
        {429, "{}", 2, -2, NULL, 3, SC_SESSION_ERR_RATE_LIMITED, "rate_limited",
         "part upstream 429 maps to rate_limited"},
        {503, "{}", 2, -2, NULL, 2, SC_SESSION_ERR_UNAVAILABLE, "upstream_unavailable",
         "part upstream 503 maps to upstream_unavailable"},
        {404, "{}", 2, -2, NULL, 0, SC_SESSION_ERR_UPSTREAM_ERROR, "upstream_error",
         "part upstream 404 maps to upstream_error"},
    };
    for (size_t i = 0; i < sizeof(fail_cases) / sizeof(fail_cases[0]); ++i) {
        memset(&script, 0, sizeof(script));
        script.count = 1;
        script_step_binary(&script, 0, fail_cases[i].status, fail_cases[i].body,
                           fail_cases[i].body_len, fail_cases[i].content_length,
                           fail_cases[i].content_range);
        script.steps[0].retry_after = fail_cases[i].retry_after;
        transport = script_transport(&script);
        transport.allow_test_hosts = true;
        memset(&collect, 0, sizeof(collect));
        memset(&sst, 0xAA, sizeof(sst));
        sc_session_result sr = sc_session_send_part(sessions, &transport, NULL, info.session,
                                                    "1", &sink, &sst);
        char what[260];
        snprintf(what, sizeof(what), "%s", fail_cases[i].label);
        expect(sr == fail_cases[i].want && !strcmp(sc_session_error_code(sr), fail_cases[i].code) &&
                   sst.retry_after == fail_cases[i].retry_after && script.last_has_range &&
                   script.last_range_offset == 720 && script.last_range_length == 1000,
               what);
    }

    /* Upstream transport error before headers. */
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_fail(&script, 0, SC_HTTP_ERR_TIMEOUT);
    transport = script_transport(&script);
    transport.allow_test_hosts = true;
    memset(&collect, 0, sizeof(collect));
    sc_session_result sr = sc_session_send_part(sessions, &transport, NULL, info.session, "1",
                                                &sink, &sst);
    expect(sr == SC_SESSION_ERR_UNAVAILABLE && !strcmp(sc_session_error_code(sr),
                                                        "upstream_unavailable") &&
               collect.calls == 0,
           "upstream timeout before headers fails without client bytes");

    /* Truncation after headers: transport error after partial write and short OK body. */
    for (int mode = 0; mode < 2; ++mode) {
        drop_ctx drop = {.mode = mode};
        sc_http_transport drop_transport = {
            .perform = drop_perform,
            .ctx = &drop,
            .allow_test_hosts = true,
            .resolve = NULL,
        };
        memset(&collect, 0, sizeof(collect));
        sr = sc_session_send_part(sessions, &drop_transport, NULL, info.session, "0", &sink, &sst);
        expect(sr == SC_SESSION_ERR_UNAVAILABLE && collect.len == 10,
               mode == 0 ? "upstream abort after partial bytes is not success"
                         : "short upstream body after headers is not success");
    }

    /* Client abort stops the transfer (curl abort path) and is reported distinctly. */
    sc_prepared_session normal;
    res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &normal);
    expect(res == SC_API_OK, "normal 160k session created for client abort test");
    size_t big_len = 160 * 1024;
    unsigned char *big = xmalloc(big_len);
    fill_pattern(big, big_len, 4);
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_binary(&script, 0, 200, big, big_len, -2, NULL);
    transport = script_transport(&script);
    transport.allow_test_hosts = true;
    count_sink abort_sink;
    memset(&abort_sink, 0, sizeof(abort_sink));
    abort_sink.fail_on_call = 2;
    sc_http_sink abort_http_sink = {.userdata = &abort_sink, .write = count_sink_write};
    sr = sc_session_send_part(sessions, &transport, NULL, normal.session, "0", &abort_http_sink,
                              &sst);
    expect(sr == SC_SESSION_ERR_ABORTED && !strcmp(sc_session_error_code(sr), "aborted") &&
               sc_session_error_http_status(sr) == 0 && abort_sink.calls == 2 &&
               abort_sink.len == SC_SESSION_CHUNK_BYTES &&
               abort_sink.max_block <= SC_SESSION_CHUNK_BYTES,
           "client sink abort stops upstream transfer and returns aborted");
    free(big);

    sc_session_close(sessions, info.session);
    sc_session_close(sessions, normal.session);

    /* Expired signed URL on part fetch drops the session and returns session_expired. */
    const int expired_statuses[] = {401, 403, 410};
    for (size_t i = 0; i < sizeof(expired_statuses) / sizeof(expired_statuses[0]); ++i) {
        sc_prepared_session exp_info;
        res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true,
                                    &exp_info);
        memset(&script, 0, sizeof(script));
        script.count = 1;
        script_step_set(&script, 0, expired_statuses[i], "{}", "application/json", 0);
        transport = script_transport(&script);
        transport.allow_test_hosts = true;
        memset(&collect, 0, sizeof(collect));
        sr = sc_session_send_part(sessions, &transport, NULL, exp_info.session, "0", &sink, &sst);
        char what[200];
        snprintf(what, sizeof(what), "upstream %d on part maps to session_expired",
                 expired_statuses[i]);
        sc_session_stats stats;
        sc_sessions_stats(sessions, &stats);
        expect(res == SC_API_OK && sr == SC_SESSION_ERR_EXPIRED &&
                   !strcmp(sc_session_error_code(sr), "session_expired") &&
                   sc_session_error_http_status(sr) == 410 &&
                   sst.upstream_status == expired_statuses[i] && stats.count == 0 &&
                   send_small_script(sessions, exp_info.session, "0", NULL) ==
                       SC_SESSION_ERR_NOT_FOUND,
               what);
        sc_session_close(sessions, exp_info.session);
    }

    sc_sessions_destroy(sessions);
}

typedef struct {
    size_t length;
    bool include_content_length;
    bool completed;
    size_t chunk;
} gen_ctx;

static unsigned char gen_pattern_at(size_t index)
{
    return (unsigned char)((index * 31u + 7u) & 0xffu);
}

static sc_http_result gen_perform(void *ctx, const sc_http_request *request, const char *url,
                                  const sc_http_sink *sink, sc_http_transport_response *out)
{
    (void)request;
    (void)url;
    gen_ctx *gen = ctx;
    memset(out, 0, sizeof(*out));
    out->status = 200;
    out->content_length = gen->include_content_length ? (long long)gen->length : -1;
    snprintf(out->content_type, sizeof(out->content_type), "%s", "application/octet-stream");
    gen->completed = false;
    unsigned char buffer[16384];
    if (gen->chunk > sizeof(buffer))
        gen->chunk = sizeof(buffer);
    size_t offset = 0;
    while (offset < gen->length) {
        size_t take = gen->length - offset;
        if (take > gen->chunk)
            take = gen->chunk;
        for (size_t i = 0; i < take; ++i)
            buffer[i] = gen_pattern_at(offset + i);
        if (sink && sink->write &&
            sink->write(sink->userdata, buffer, take) != 0)
            return SC_HTTP_ERR_ABORTED;
        out->bytes += take;
        offset += take;
    }
    gen->completed = true;
    return SC_HTTP_OK;
}

typedef struct {
    size_t total;
    int calls;
    size_t max_block;
    uint64_t checksum;
    gen_ctx *gen;
    bool saw_before_complete;
} stream_sink;

static int stream_sink_write(void *userdata, const unsigned char *data, size_t len)
{
    stream_sink *sink = userdata;
    sink->total += len;
    sink->calls++;
    if (len > sink->max_block)
        sink->max_block = len;
    if (sink->gen && !sink->gen->completed)
        sink->saw_before_complete = true;
    for (size_t i = 0; i < len; ++i)
        sink->checksum = sink->checksum * 131u + data[i];
    return 0;
}

static void test_session_streaming_large(void)
{
    fake_clock clock = {.now = 1000};
    sc_session_config config;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    sc_sessions *sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for large streaming test");
    if (!sessions)
        return;
    sc_prepared_session info;
    sc_api_result res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k",
                                              true, &info);
    expect(res == SC_API_OK, "session created for >8 MiB sequential streaming test");

    const size_t part_len = 5000000;
    for (int index = 0; index < 2; ++index) {
        gen_ctx gen;
        memset(&gen, 0, sizeof(gen));
        gen.length = part_len;
        gen.include_content_length = true;
        gen.chunk = 16384;
        sc_http_transport transport = {
            .perform = gen_perform,
            .ctx = &gen,
            .allow_test_hosts = true,
            .resolve = NULL,
        };
        stream_sink sink;
        memset(&sink, 0, sizeof(sink));
        sink.gen = &gen;
        sc_http_sink http_sink = {.userdata = &sink, .write = stream_sink_write};
        sc_session_status sst;
        char index_text[8];
        snprintf(index_text, sizeof(index_text), "%d", index);
        sc_session_result sr = sc_session_send_part(sessions, &transport, NULL, info.session,
                                                    index_text, &http_sink, &sst);
        uint64_t expected = 0;
        for (size_t i = 0; i < part_len; ++i)
            expected = expected * 131u + gen_pattern_at(i);
        char what[240];
        snprintf(what, sizeof(what),
                 "5 MB part %d streams in bounded chunks without whole-part buffering", index);
        expect(sr == SC_SESSION_OK && sink.total == part_len && gen.completed &&
                   sink.saw_before_complete &&
                   sink.calls >= (int)((part_len + SC_SESSION_CHUNK_BYTES - 1) /
                                       SC_SESSION_CHUNK_BYTES) &&
                   sink.max_block <= SC_SESSION_CHUNK_BYTES && sink.checksum == expected,
               what);
    }

    /* Oversized part: Content-Length over 8 MiB and a streamed body over 8 MiB. */
    script_ctx script;
    memset(&script, 0, sizeof(script));
    script.count = 1;
    script_step_set(&script, 0, 200, "x", "application/octet-stream", 0);
    script.steps[0].content_length = (long long)SC_SESSION_PART_MAX_BYTES + 1;
    sc_http_transport transport = script_transport(&script);
    transport.allow_test_hosts = true;
    count_sink sink;
    memset(&sink, 0, sizeof(sink));
    sc_http_sink http_sink = {.userdata = &sink, .write = count_sink_write};
    sc_session_status sst;
    sc_session_result sr = sc_session_send_part(sessions, &transport, NULL, info.session, "0",
                                                &http_sink, &sst);
    expect(sr == SC_SESSION_ERR_UPSTREAM_ERROR &&
               !strcmp(sc_session_error_code(sr), "upstream_error") &&
               sc_session_error_http_status(sr) == 502,
           "part Content-Length over 8 MiB maps to 502 upstream_error");

    gen_ctx gen;
    memset(&gen, 0, sizeof(gen));
    gen.length = (size_t)SC_SESSION_PART_MAX_BYTES + 1;
    gen.include_content_length = false;
    gen.chunk = 16384;
    sc_http_transport gen_transport = {
        .perform = gen_perform,
        .ctx = &gen,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    stream_sink stream_sink_state;
    memset(&stream_sink_state, 0, sizeof(stream_sink_state));
    sc_http_sink stream_http_sink = {.userdata = &stream_sink_state, .write = stream_sink_write};
    sr = sc_session_send_part(sessions, &gen_transport, NULL, info.session, "0", &stream_http_sink,
                              &sst);
    expect(sr == SC_SESSION_ERR_UPSTREAM_ERROR && stream_sink_state.max_block <=
               SC_SESSION_CHUNK_BYTES,
           "streamed part over 8 MiB fails with bounded chunks");

    sc_session_close(sessions, info.session);
    sc_sessions_destroy(sessions);
}

static void test_session_limits_and_ttl(void)
{
    fake_clock clock = {.now = 1000};
    sc_session_config config;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    config.ttl_ms = 1000;

    /* TTL without and with touch. */
    sc_sessions *sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for TTL tests");
    if (!sessions)
        return;
    sc_prepared_session info;
    sc_api_result res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k",
                                              true, &info);
    sc_session_stats stats;
    clock.now = 1000;
    sc_sessions_stats(sessions, &stats);
    expect(res == SC_API_OK && stats.count == 1, "session alive at creation time");
    clock.now = 1999;
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 1, "session alive 999 ms after last use");
    clock.now = 2000;
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 0 && stats.index_bytes == 0, "session expires after 1000 ms idle");

    clock.now = 3000;
    res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &info);
    expect(res == SC_API_OK, "session reopened for touch test");
    clock.now = 3500;
    sc_session_result sr = send_small_script(sessions, info.session, "0", NULL);
    expect(sr == SC_SESSION_OK, "part send touches the session");
    clock.now = 4499;
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 1, "touched session survives past original expiry");
    clock.now = 4500;
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 0, "touched session expires 1000 ms after touch");

    clock.now = 5000;
    res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &info);
    clock.now = 6000;
    size_t swept = sc_sessions_sweep(sessions);
    sc_sessions_stats(sessions, &stats);
    expect(res == SC_API_OK && swept == 1 && stats.count == 0,
           "explicit sweep removes expired sessions");

    /* Unique unpredictable-length hex identifiers. */
    clock.now = 7000;
    sc_prepared_session ids[3];
    for (int i = 0; i < 3; ++i) {
        config.max_sessions = 4;
        res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &ids[i]);
        expect(res == SC_API_OK && strlen(ids[i].session) == SC_SESSION_ID_LEN &&
                   is_lower_hex(ids[i].session, SC_SESSION_ID_LEN),
               "session id is 32 random hex characters");
    }
    expect(strcmp(ids[0].session, ids[1].session) != 0 &&
               strcmp(ids[1].session, ids[2].session) != 0 &&
               strcmp(ids[0].session, ids[2].session) != 0,
           "three sessions have distinct ids");
    sc_sessions_destroy(sessions);

    /* LRU cap on session count. */
    clock.now = 10000;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    config.max_sessions = 2;
    sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for LRU tests");
    if (!sessions)
        return;
    sc_prepared_session s1, s2, s3;
    expect(open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &s1) ==
               SC_API_OK &&
               open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true,
                                     &s2) == SC_API_OK,
           "two sessions fill max_sessions=2");
    expect(send_small_script(sessions, s1.session, "0", NULL) == SC_SESSION_OK,
           "send touches s1 to make it most recently used");
    expect(open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &s3) ==
               SC_API_OK,
           "third session evicts least recently used");
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 2, "session count capped at max_sessions");
    expect(send_small_script(sessions, s2.session, "0", NULL) == SC_SESSION_ERR_NOT_FOUND,
           "LRU session was evicted");
    expect(send_small_script(sessions, s1.session, "0", NULL) == SC_SESSION_OK &&
               send_small_script(sessions, s3.session, "0", NULL) == SC_SESSION_OK,
           "recent and new sessions remain usable");
    sc_sessions_destroy(sessions);

    /* Cap on total index memory. */
    clock.now = 20000;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    config.max_sessions = 8;
    config.max_index_bytes = 6 * sizeof(sc_hls_part);
    sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for index memory cap tests");
    if (!sessions)
        return;
    sc_prepared_session m1, m2;
    expect(open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &m1) ==
               SC_API_OK,
           "first 4-part session fits 6-part index budget");
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 1 && stats.index_bytes == 4 * sizeof(sc_hls_part),
           "index memory accounting matches part count");
    expect(open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true, &m2) ==
               SC_API_OK,
           "second session evicts first to stay under index memory cap");
    sc_sessions_stats(sessions, &stats);
    expect(stats.count == 1 && stats.index_bytes <= config.max_index_bytes,
           "index memory stays within configured cap");
    expect(send_small_script(sessions, m1.session, "0", NULL) == SC_SESSION_ERR_NOT_FOUND &&
               send_small_script(sessions, m2.session, "0", NULL) == SC_SESSION_OK,
           "memory eviction removes oldest session only");
    sc_sessions_destroy(sessions);

    clock.now = 30000;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    config.max_index_bytes = 3 * sizeof(sc_hls_part);
    sessions = sc_sessions_create(&config);
    expect(sessions != NULL, "session manager created for single-index too-large test");
    if (!sessions)
        return;
    sc_prepared_session too_big;
    res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k", true,
                                &too_big);
    sc_sessions_stats(sessions, &stats);
    expect(res == SC_API_ERR_NO_MEMORY && !strcmp(sc_api_error_code(res), "upstream_error") &&
               too_big.session[0] == '\0' && stats.count == 0,
           "single index larger than memory cap is rejected without storing");
    sc_sessions_destroy(sessions);
}

typedef struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    bool started;
    bool release;
    bool released_in_time;
    size_t total_len;
    const unsigned char *data;
} hold_ctx;

static sc_http_result hold_perform(void *ctx, const sc_http_request *request, const char *url,
                                   const sc_http_sink *sink, sc_http_transport_response *out)
{
    (void)request;
    (void)url;
    hold_ctx *hold = ctx;
    memset(out, 0, sizeof(*out));
    out->status = 200;
    out->content_length = (long long)hold->total_len;
    snprintf(out->content_type, sizeof(out->content_type), "%s", "application/octet-stream");
    size_t first = hold->total_len / 2;
    if (sink && sink->write) {
        if (sink->write(sink->userdata, hold->data, first) != 0)
            return SC_HTTP_ERR_ABORTED;
        out->bytes += first;
    }
    pthread_mutex_lock(&hold->mu);
    hold->started = true;
    pthread_cond_broadcast(&hold->cv);
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_sec += 2;
    while (!hold->release) {
        int rc = pthread_cond_timedwait(&hold->cv, &hold->mu, &ts);
        if (rc == ETIMEDOUT)
            break;
    }
    bool released = hold->release;
    if (!released)
        hold->released_in_time = false;
    pthread_mutex_unlock(&hold->mu);
    if (!released)
        return SC_HTTP_ERR_TIMEOUT;
    if (sink && sink->write) {
        if (sink->write(sink->userdata, hold->data + first, hold->total_len - first) != 0)
            return SC_HTTP_ERR_ABORTED;
        out->bytes += hold->total_len - first;
    }
    return SC_HTTP_OK;
}

typedef struct {
    sc_sessions *sessions;
    const sc_http_transport *transport;
    char session_id[SC_SESSION_ID_LEN + 1];
    count_sink sink;
    sc_session_result result;
} send_worker;

static void *send_worker_main(void *arg)
{
    send_worker *worker = arg;
    sc_http_sink sink = {.userdata = &worker->sink, .write = count_sink_write};
    worker->result = sc_session_send_part(worker->sessions, worker->transport, NULL,
                                          worker->session_id, "0", &sink, NULL);
    return NULL;
}

static void run_delete_during_send(bool via_expiry)
{
    fake_clock clock = {.now = 1000};
    sc_session_config config;
    memset(&config, 0, sizeof(config));
    config.now_ms = fake_clock_now;
    config.now_ctx = &clock;
    config.ttl_ms = 1000;
    sc_sessions *sessions = sc_sessions_create(&config);
    if (!sessions) {
        expect(false, "session manager created for concurrent delete test");
        return;
    }
    sc_prepared_session info;
    sc_api_result res = open_playlist_session(sessions, "hls_aac_160k.m3u8", 25000, "aac_160k",
                                              true, &info);
    if (res != SC_API_OK) {
        expect(false, "session created for concurrent delete test");
        sc_sessions_destroy(sessions);
        return;
    }
    unsigned char data[200];
    fill_pattern(data, sizeof(data), 3);
    hold_ctx hold;
    memset(&hold, 0, sizeof(hold));
    pthread_mutex_init(&hold.mu, NULL);
    pthread_cond_init(&hold.cv, NULL);
    hold.total_len = sizeof(data);
    hold.data = data;
    hold.released_in_time = true;
    sc_http_transport transport = {
        .perform = hold_perform,
        .ctx = &hold,
        .allow_test_hosts = true,
        .resolve = NULL,
    };
    send_worker worker;
    memset(&worker, 0, sizeof(worker));
    worker.sessions = sessions;
    worker.transport = &transport;
    snprintf(worker.session_id, sizeof(worker.session_id), "%s", info.session);
    pthread_t thread;
    int thread_ok = pthread_create(&thread, NULL, send_worker_main, &worker) == 0;
    expect(thread_ok, "sender thread started");
    if (thread_ok) {
        pthread_mutex_lock(&hold.mu);
        while (!hold.started)
            pthread_cond_wait(&hold.cv, &hold.mu);
        pthread_mutex_unlock(&hold.mu);
        size_t swept = 0;
        if (via_expiry) {
            clock.now = 2000;
            swept = sc_sessions_sweep(sessions);
        } else {
            sc_session_close(sessions, info.session);
        }
        sc_session_stats stats;
        sc_sessions_stats(sessions, &stats);
        char what[220];
        snprintf(what, sizeof(what),
                 via_expiry ? "TTL sweep during active transfer removes table entry"
                            : "close during active transfer returns and removes table entry");
        expect(stats.count == 0 && (!via_expiry || swept == 1), what);
        pthread_mutex_lock(&hold.mu);
        hold.release = true;
        pthread_cond_broadcast(&hold.cv);
        pthread_mutex_unlock(&hold.mu);
        pthread_join(thread, NULL);
        snprintf(what, sizeof(what),
                 via_expiry ? "active transfer completes after TTL eviction"
                            : "active transfer completes safely after close");
        expect(worker.result == SC_SESSION_OK && hold.released_in_time &&
                   worker.sink.len == sizeof(data) && worker.sink.calls >= 2 &&
                   worker.sink.max_block <= SC_SESSION_CHUNK_BYTES,
               what);
    }
    pthread_cond_destroy(&hold.cv);
    pthread_mutex_destroy(&hold.mu);
    sc_sessions_destroy(sessions);
}

static void test_session_parallel_close(void)
{
    run_delete_during_send(false);
    run_delete_during_send(true);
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
    printf("== bounded HTTPS transport ==\n");
    test_http_transport();
    printf("== client_id bootstrap and cache ==\n");
    test_client_id_bootstrap();
    printf("== SoundCloud API requests ==\n");
    test_api_requests();
    printf("== API auth refresh ==\n");
    test_api_auth_refresh();
    printf("== API transport errors ==\n");
    test_api_transport_errors();
    printf("== search tracks ==\n");
    test_search_tracks();
    printf("== search validation ==\n");
    test_search_validation();
    printf("== search normalization ==\n");
    test_search_normalization();
    printf("== resolve track ==\n");
    test_resolve_track();
    printf("== resolve validation ==\n");
    test_resolve_validation();
    printf("== transcoding selection (S5) ==\n");
    test_select_transcoding();
    printf("== prepare track (S5) ==\n");
    test_prepare_track();
    printf("== prepare custom errors and auth (S5) ==\n");
    test_prepare_custom();
    printf("== cover (S5) ==\n");
    test_cover();
    printf("== cover custom errors (S5) ==\n");
    test_cover_custom();
    printf("== HLS playlist parser (S6) ==\n");
    test_hls_parser();
    printf("== prepare -> session via mock transport (S7) ==\n");
    test_session_prepare_mock();
    printf("== session prepare errors and master playlist (S7) ==\n");
    test_session_prepare_errors_and_master();
    printf("== session range validation and stream errors (S7) ==\n");
    test_session_range_and_stream_errors();
    printf("== session large streaming (S7) ==\n");
    test_session_streaming_large();
    printf("== session limits and TTL (S7) ==\n");
    test_session_limits_and_ttl();
    printf("== session concurrent close/expiry (S7) ==\n");
    test_session_parallel_close();
    printf("PASS=%d FAIL=%d\n", passed, failed);
    return failed ? 1 : 0;
}
