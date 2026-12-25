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
    -I "$ROOT_DIR/app/src" -x c - "$ROOT_DIR/app/src/web_bundle.c" -o "$BIN" -lcurl <<'CEOF'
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

    printf("PASS=%d FAIL=%d\n", failures ? 0 : 1, failures);
    return failures ? 1 : 0;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }
"$BIN"
