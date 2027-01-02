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
    -I "$ROOT_DIR/app/src" -x c - "app/src/json_util.c" "$ROOT_DIR/app/src/web_bundle.c" "$ROOT_DIR/app/src/models_bundle.c" -o "$BIN" -lcurl <<'CEOF'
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
     * device will install (binary, web bundle, transfer worker). The legacy
     * standalone icon asset can still appear in GitHub's response. */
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
                 "{\"name\":\"fiio-disc-host-icon.png\",\"size\":16000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_TRANSFER_ASSET "\",\"size\":15500000,\"digest\":\"%s\"},"
                 "{\"name\":\"fiio-disc-host.zip\",\"size\":1300000,\"digest\":\"%s\"}]}",
                 dig[0], dig[1], dig[2], dig[0], dig[3]);
        snprintf(rel_old, sizeof(rel_old),
                 "{\"tag_name\":\"v0.0.1\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"\"},"
                 "{\"name\":\"" APP_UPDATE_WEB_ASSET "\",\"size\":1050000,\"digest\":\"%s\"}]}",
                 bad);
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
        expect(full->transfer_size == 15500000u && full->transfer_digest[7] == 'a', "transfer asset kept");

        const release_t *old = &pending.items[1];
        expect(!old->available, "older release not offered");
        expect(old->web_size == 0, "digest with the wrong prefix refused");

        const release_t *split = &pending.items[2];
        expect(split->available && split->web_size == 0 && split->transfer_size == 0,
               "binary-only release carries the binary alone");
        json_free(&releases);
    }

    /* Wave model package metadata: current tag, old/foreign tags, duplicate
     * asset, missing/unusable digest and the separate 1536 MiB limit. */
    {
        char good[72], other[72], nonhex[72];
        memcpy(good, "sha256:", 7);
        memset(good + 7, 'a', 64);
        good[71] = '\0';
        memcpy(other, "sha256:", 7);
        memset(other + 7, 'b', 64);
        other[71] = '\0';
        memcpy(nonhex, "sha256:", 7);
        memset(nonhex + 7, 'z', 64);
        nonhex[71] = '\0';
        const unsigned full_size = 1173037127u; /* ~1.12 GiB full package */
        const unsigned max_size = 1536u * 1024u * 1024u;
        char payload[8192], obj[2048];

        /* The exact current tag is accepted from a /releases/tags object and
         * carries its model asset without becoming an OTA update itself. */
        snprintf(obj, sizeof(obj),
                 "{\"tag_name\":\"v" APP_VERSION "\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}",
                 good, full_size, good);
        json_val single = parse(obj, true);
        memset(&pending, 0, sizeof(pending));
        expect(append_tag_release(&single),
               "current tag release fetched by tag accepted");
        expect(pending.count == 1 && !strcmp(pending.items[0].tag, "v" APP_VERSION),
               "current tag release kept verbatim");
        expect(pending.items[0].models_size == full_size &&
                   !strcmp(pending.items[0].models_digest, good),
               "current tag model package asset kept");
        expect(!pending.items[0].available,
               "model asset does not make current release OTA-available");
        json_free(&single);

        /* Old and foreign tags are not accepted as the current tag. */
        snprintf(obj, sizeof(obj),
                 "{\"tag_name\":\"v0.0.1\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}",
                 full_size, good);
        single = parse(obj, true);
        memset(&pending, 0, sizeof(pending));
        expect(!append_tag_release(&single), "old tag rejected by current-tag lookup");
        expect(pending.count == 0, "old tag not appended");
        json_free(&single);

        snprintf(obj, sizeof(obj),
                 "{\"tag_name\":\"nightly\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}",
                 full_size, good);
        single = parse(obj, true);
        memset(&pending, 0, sizeof(pending));
        expect(!append_tag_release(&single), "foreign tag rejected");
        expect(pending.count == 0, "foreign tag not appended");
        json_free(&single);

        /* A releases list that only retains newer releases misses the running
         * tag; the tag lookup appends it after the list. */
        char newer[768], current[768], old[768];
        snprintf(newer, sizeof(newer),
                 "{\"tag_name\":\"v9.9.9\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"%s\"}]}",
                 good);
        snprintf(current, sizeof(current),
                 "{\"tag_name\":\"v" APP_VERSION "\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}",
                 full_size, good);
        snprintf(old, sizeof(old),
                 "{\"tag_name\":\"v0.5.0\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}",
                 full_size, other);
        snprintf(payload, sizeof(payload), "[%s,%s]", newer, old);
        json_val listed = parse(payload, true);
        fill_releases(&listed);
        json_free(&listed);
        expect(pending.count == 2 && pending.items[0].available,
               "newer-only list without current tag");
        expect(find_release("v" APP_VERSION) < 0, "current tag absent from limited list");
        expect(!strcmp(pending.items[1].models_digest, other),
               "old release keeps only its own model metadata");

        snprintf(obj, sizeof(obj), "%s", current);
        single = parse(obj, true);
        expect(append_tag_release(&single), "missing current tag appended from tag lookup");
        expect(pending.count == 3 &&
                   find_release("v" APP_VERSION) == 2 &&
                   pending.items[2].models_size == full_size,
               "current tag lookup adds its model metadata");
        expect(!append_tag_release(&single), "duplicate current tag is not appended twice");
        expect(pending.count == 3, "duplicate current release count unchanged");
        json_free(&single);

        /* The current tag in a normal list is found without a second lookup. */
        snprintf(payload, sizeof(payload), "[%s,%s]", newer, current);
        listed = parse(payload, true);
        fill_releases(&listed);
        json_free(&listed);
        expect(find_release("v" APP_VERSION) == 1 &&
                   pending.items[1].models_size == full_size,
               "current tag found in releases list");

        /* Duplicate model asset names fail closed for models only. */
        snprintf(payload, sizeof(payload),
                 "[{\"tag_name\":\"v9.9.9\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}]",
                 good, full_size, good, full_size, other);
        listed = parse(payload, true);
        fill_releases(&listed);
        json_free(&listed);
        expect(pending.items[0].available && pending.items[0].size == 1700000u,
               "duplicate model asset leaves OTA asset available");
        expect(pending.items[0].models_size == 0 &&
                   pending.items[0].models_digest[0] == '\0',
               "duplicate model asset disables model install only");

        /* Missing digest (empty or absent) and non-hex digests are refused. */
        snprintf(payload, sizeof(payload),
                 "[{\"tag_name\":\"v9.9.9\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"\"}]},"
                 "{\"tag_name\":\"v9.9.8\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u}]},"
                 "{\"tag_name\":\"v9.9.7\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}]",
                 good, full_size, full_size, full_size, nonhex);
        listed = parse(payload, true);
        fill_releases(&listed);
        json_free(&listed);
        expect(pending.items[0].available && pending.items[0].models_size == 0,
               "empty model digest refused without disabling OTA");
        expect(pending.items[1].models_size == 0, "missing model digest refused");
        expect(pending.items[2].models_size == 0, "non-hex model digest refused");

        /* The model cap is separate from the other assets' 32 MiB cap; the
         * range is checked before casting to unsigned. */
        snprintf(payload, sizeof(payload),
                 "[{\"tag_name\":\"v9.9.9\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":1700000,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]},"
                 "{\"tag_name\":\"v9.9.8\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":5468004423,\"digest\":\"%s\"}]},"
                 "{\"tag_name\":\"v9.9.7\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_ASSET "\",\"size\":%u,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_WEB_ASSET "\",\"size\":%u,\"digest\":\"%s\"},"
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}]",
                 good, max_size + 1u, good, good, 33u * 1024u * 1024u, good,
                 33u * 1024u * 1024u, good, full_size, good);
        listed = parse(payload, true);
        fill_releases(&listed);
        json_free(&listed);
        expect(pending.items[0].available && pending.items[0].models_size == 0,
               "model over 1536 MiB refused without disabling OTA");
        expect(pending.items[1].models_size == 0, "huge model size refused before cast");
        expect(!pending.items[2].available && pending.items[2].size == 0 &&
                   pending.items[2].web_size == 0,
               "32 MiB cap for binary and web kept");
        expect(pending.items[2].models_size == full_size,
               "model package still accepted beside capped assets");

        /* Exactly 1536 MiB is the accepted upper boundary. */
        snprintf(payload, sizeof(payload),
                 "[{\"tag_name\":\"v" APP_VERSION "\",\"assets\":["
                 "{\"name\":\"" APP_UPDATE_MODELS_ASSET "\",\"size\":%u,\"digest\":\"%s\"}]}]",
                 max_size, good);
        listed = parse(payload, true);
        fill_releases(&listed);
        json_free(&listed);
        expect(pending.items[0].models_size == max_size,
               "model package at 1536 MiB boundary accepted");
    }

    printf("PASS=%d FAIL=%d\n", failures ? 0 : 1, failures);
    return failures ? 1 : 0;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }
"$BIN"
