#!/usr/bin/env bash
# Regression tests for the update backend's JSON parser (ASan build).
# Covers the firmware crash class: non-empty arrays (unallocated children)
# and escape sequences at end of string (closing-quote double advance).
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"
BIN=/tmp/fiio-json-tests

gcc -O1 -g -fsanitize=address -fno-omit-frame-pointer -Wall -Wextra \
    -DUPDATES_HAVE_CURL \
    -I "$ROOT_DIR/app/src" -x c - "app/src/json_util.c" "$ROOT_DIR/app/src/web_bundle.c" -o "$BIN" -lcurl <<'CEOF'
/* Expose the static parser internals for testing. */
#include "updates_backend.c"
#include <stdio.h>

static int failures;

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok)
        ++failures;
}

static json_val parse(const char *json, bool want_ok)
{
    json_val root;
    memset(&root, 0, sizeof(root));
    const char *end = json_value(&root, json);
    bool ok = end != NULL;
    char label[128];
    snprintf(label, sizeof(label), "parse %s %s", want_ok ? "succeeds" : "fails",
             json[0] == '[' ? "(array)" : "(object)");
    expect(ok == want_ok, label);
    if (!ok)
        json_free(&root); /* the production path always frees a partial root */
    return root;
}

static const char *get(const json_val *object, const char *key)
{
    const json_val *v = json_get(object, key);
    return v && v->type == JV_STR ? v->str : NULL;
}

int main(void)
{
    /* Regression: non-empty arrays used to write into NULL children. */
    json_val root = parse("[{\"url\":\"a\"}]", true);
    expect(root.type == JV_ARR && root.count == 1, "array element parsed");
    json_free(&root);

    /* Regression: escape right before the closing quote consumed the quote. */
    root = parse("[{\"url\":\"a\",\"body\":\"tail\\n\"}]", true);
    expect(root.type == JV_ARR && root.count == 1, "trailing escape array");
    const char *body = get(&root.children[0], "body");
    expect(body && !strcmp(body, "tail\n"), "trailing escape content");
    json_free(&root);

    /* Middle escapes must not swallow the following character. */
    root = parse("{\"s\":\"a\\nb\"}", true);
    expect(!strcmp(get(&root, "s"), "a\nb"), "middle escape content");
    json_free(&root);

    /* Quote and solidus escapes. */
    root = parse("{\"s\":\"q\\\"z\\/r\"}", true);
    expect(!strcmp(get(&root, "s"), "q\"z/r"), "quote/solidus escapes");
    json_free(&root);

    /* Surrogate pair -> astral UTF-8. */
    root = parse("{\"s\":\"\\ud83d\\ude00\"}", true);
    expect(!strcmp(get(&root, "s"), "\xf0\x9f\x98\x80"), "surrogate pair");
    json_free(&root);

    root = parse("{\"s\":\"\xd0\x94\xd0\xb0\"}", true);
    expect(!strcmp(get(&root, "s"), "\xd0\x94\xd0\xb0"), "literal UTF-8");
    json_free(&root);
    parse("[\"end\\", false);

    /* Pretty-printed JSON with whitespace everywhere. */
    root = parse("{ \"a\" : 1, \"b\" : [ 2, 3 ] }", true);
    expect(root.type == JV_OBJ && root.count == 2, "whitespace tolerant");
    const json_val *b = json_get(&root, "b");
    expect(b && b->type == JV_ARR && b->count == 2, "array with spaces");
    json_free(&root);

    /* Empty containers. */
    root = parse("[]", true);
    expect(root.type == JV_ARR && root.count == 0, "empty array");
    json_free(&root);
    root = parse("{}", true);
    expect(root.type == JV_OBJ && root.count == 0, "empty object");
    json_free(&root);

    /* Malformed input fails without crashing. */
    parse("[{\"a\":1,}]", false);
    parse("{\"a\" ", false);
    parse("[\"unterminated", false);
    parse("[{\"a\":\"b\"}", false);

    /* Release listing: which release is offered, and which halves of it the
     * device will install (binary, web bundle, icon). */
    {
        char dig[4][72], bad[72];
        for (int i = 0; i < 4; ++i) {
            memcpy(dig[i], "sha256:", 7);
            memset(dig[i] + 7, 'a' + i, 64);
            dig[i][71] = '\0';
        }
        memcpy(bad, "md5:", 4);
        memset(bad + 4, '9', 67); /* right length, wrong prefix: refused */
        bad[71] = '\0';

        char rel_full[1024], rel_old[768], rel_split[768], payload[3072];
        snprintf(rel_full, sizeof(rel_full),
                 "{\"tag_name\":\"v9.9.9\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_WEB_ASSET "\",\"size\":1050000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_ICON_ASSET "\",\"size\":16000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_TRANSFER_ASSET "\",\"size\":15500000,\"digest\":\"%s\"},"
                 "{\"name\":\"fiio-disc-host.zip\",\"size\":1300000,\"digest\":\"%s\"}]}",
                 dig[0], dig[1], dig[2], dig[0], dig[3]);
        snprintf(rel_old, sizeof(rel_old),
                 "{\"tag_name\":\"v0.0.1\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"\"},"
                 "{\"name\":\"" APP_UPDATE_WEB_ASSET "\",\"size\":1050000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_ICON_ASSET "\",\"size\":900000,\"digest\":\"%s\"}]}",
                 bad, dig[1]);
        snprintf(rel_split, sizeof(rel_split),
                 "{\"tag_name\":\"v9.9.8\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"%s\"}]}",
                 dig[0]);
        snprintf(payload, sizeof(payload), "[%s,%s,%s]", rel_full, rel_old, rel_split);

        json_val releases = parse(payload, true);
        fill_releases(&releases);
        expect(pending.count == 3, "three releases listed");

        const release_t *full = &pending.items[0];
        expect(!strcmp(full->tag, "v9.9.9") && full->available, "newer release offered");
        expect(full->size == 1700000u && full->digest[7] == 'a', "binary asset kept");
        expect(full->web_size == 1050000u && full->web_digest[7] == 'b', "web asset kept");
        expect(full->icon_size == 16000u && full->icon_digest[7] == 'c', "icon asset kept");
        expect(full->transfer_size == 15500000u && full->transfer_digest[7] == 'a', "transfer asset kept");

        const release_t *old = &pending.items[1];
        expect(!old->available, "older release not offered");
        expect(old->web_size == 0, "digest with the wrong prefix refused");
        expect(old->icon_size == 0, "icon above the size cap refused");

        const release_t *split = &pending.items[2];
        expect(split->available && split->web_size == 0 && split->icon_size == 0 &&
               split->transfer_size == 0,
               "binary-only release carries the binary alone");
        json_free(&releases);
    }

    printf("PASS=%d FAIL=%d\n", failures ? 0 : 1, failures);
    return failures ? 1 : 0;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }
"$BIN"
