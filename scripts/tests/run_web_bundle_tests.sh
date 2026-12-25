#!/usr/bin/env bash
# Regression tests for the release web-bundle unpacker (ASan build): the
# network-facing half of the in-app update. Covers the happy path with real tar
# output (ustar and pax), the atomic swap and rollback, and every archive shape
# the reader must refuse - traversal, dot names, absolute paths, corrupt
# headers, truncated payloads, symlinks, oversized and endless archives.
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"
BIN=/tmp/fiio-web-bundle-tests

gcc -O1 -g -fsanitize=address -fno-omit-frame-pointer -Wall -Wextra -Werror \
    -I "$ROOT_DIR/app/src" -x c - "$ROOT_DIR/app/src/web_bundle.c" -o "$BIN" <<'CEOF'
#include "web_bundle.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int passed, failures;
static char root[256];

static void expect(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (ok)
        ++passed;
    else
        ++failures;
}

/* ------------------------------------------------------------------ */
/* filesystem helpers                                                   */
/* ------------------------------------------------------------------ */

static void mkdir_all(const char *path)
{
    char copy[700];
    snprintf(copy, sizeof(copy), "%s", path);
    for (char *p = copy + 1; *p; ++p) {
        if (*p != '/')
            continue;
        *p = '\0';
        mkdir(copy, 0755);
        *p = '/';
    }
    mkdir(copy, 0755);
}

static void write_file(const char *path, const char *content)
{
    FILE *file = fopen(path, "wb");
    if (!file) {
        fprintf(stderr, "cannot write %s\n", path);
        exit(2);
    }
    fputs(content, file);
    fclose(file);
}

static bool has_file(const char *path)
{
    struct stat info;
    return stat(path, &info) == 0 && S_ISREG(info.st_mode);
}

static bool content_is(const char *path, const char *want)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return false;
    char buffer[64] = {0};
    size_t n = fread(buffer, 1, sizeof(buffer) - 1, file);
    fclose(file);
    buffer[n] = '\0';
    return !strcmp(buffer, want);
}

/* Every case gets its own folder, and the live folder always carries a marker
 * file so "the archive was refused without touching the app" is testable. */
static void case_open(const char *name, char *live, size_t live_len)
{
    char dir[400];
    snprintf(dir, sizeof(dir), "%s/%s", root, name);
    mkdir_all(dir);
    snprintf(live, live_len, "%s/web", dir);
    mkdir_all(live);
    char marker[700];
    snprintf(marker, sizeof(marker), "%s/keep.txt", live);
    write_file(marker, "live");
}

/* ------------------------------------------------------------------ */
/* archive building                                                     */
/* ------------------------------------------------------------------ */

typedef struct {
    unsigned char *data;
    size_t used, capacity;
} buf_t;

static void put(buf_t *b, const void *bytes, size_t n)
{
    if (!n)
        return;
    if (b->capacity < b->used + n) {
        b->capacity = b->capacity ? b->capacity : 8192;
        while (b->capacity < b->used + n)
            b->capacity *= 2;
        unsigned char *grown = realloc(b->data, b->capacity);
        if (!grown) {
            fprintf(stderr, "out of memory\n");
            exit(2);
        }
        b->data = grown;
    }
    memcpy(b->data + b->used, bytes, n);
    b->used += n;
}

static void pad_to_record(buf_t *b, size_t length)
{
    static const unsigned char zeros[512];
    if (length % 512)
        put(b, zeros, 512 - length % 512);
}

/* One header record, with the checksum written the way tar writes it (six
 * octal digits, NUL, blank) so the reader's checksum test really runs. */
static void header(buf_t *b, const char *name, char type, unsigned size,
                   const char *prefix)
{
    unsigned char record[512];
    memset(record, 0, sizeof(record));
    size_t length = strlen(name);
    memcpy(record, name, length > 100 ? 100 : length);
    if (prefix) {
        size_t plen = strlen(prefix);
        memcpy(record + 345, prefix, plen > 155 ? 155 : plen);
    }
    snprintf((char *)record + 100, 8, "%07o", 493u); /* mode 0755 */
    snprintf((char *)record + 124, 12, "%011o", size);
    snprintf((char *)record + 136, 12, "%011o", 0u);
    memcpy(record + 148, "        ", 8);
    record[156] = (unsigned char)type;
    memcpy(record + 257, "ustar", 5);
    memcpy(record + 263, "00", 2);
    unsigned sum = 0;
    for (size_t i = 0; i < sizeof(record); ++i)
        sum += record[i];
    snprintf((char *)record + 148, 8, "%06o", sum);
    put(b, record, sizeof(record));
}

static void file_entry(buf_t *b, const char *name, const char *content)
{
    size_t length = strlen(content);
    header(b, name, '0', (unsigned)length, NULL);
    put(b, content, length);
    pad_to_record(b, length);
}

static void end_marker(buf_t *b)
{
    static const unsigned char zeros[1024];
    put(b, zeros, sizeof(zeros));
}

/* Handcrafted archives are written to a file: the API reads a FILE*, exactly
 * as it does over a downloaded download. */
static bool install_buf(const char *name, const buf_t *b, const char *live, char *why,
                        size_t why_len)
{
    char path[600];
    snprintf(path, sizeof(path), "%s/%s.tar", root, name);
    FILE *file = fopen(path, "wb");
    if (!file) {
        snprintf(why, why_len, "cannot write %s", path);
        return false;
    }
    if (b->used)
        fwrite(b->data, 1, b->used, file);
    if (fclose(file)) {
        snprintf(why, why_len, "cannot close %s", path);
        return false;
    }
    file = fopen(path, "rb");
    if (!file) {
        snprintf(why, why_len, "cannot read back %s", path);
        return false;
    }
    bool ok = web_bundle_install(file, live, why, why_len);
    fclose(file);
    return ok;
}

/* An archive made by tar itself (the fixture the release job produces). */
static bool install_fixture(const char *file_name, const char *live, char *why, size_t why_len)
{
    char path[600];
    snprintf(path, sizeof(path), "%s/%s", root, file_name);
    FILE *file = fopen(path, "rb");
    if (!file) {
        snprintf(why, why_len, "missing fixture %s", path);
        return false;
    }
    bool ok = web_bundle_install(file, live, why, why_len);
    fclose(file);
    return ok;
}

static void report(const char *why)
{
    printf("       why: %s\n", why);
}

/* ------------------------------------------------------------------ */
/* cases                                                                */
/* ------------------------------------------------------------------ */

int main(void)
{
    const char *arg = getenv("WEB_BUNDLE_TEST_ROOT");
    snprintf(root, sizeof(root), "%s", arg ? arg : "/tmp/fiio-web-bundle-root");
    mkdir_all(root);
    char live[512], why[200], path[700];

    /* A real ustar archive of a built web folder, made by tar itself. */
    case_open("ustar", live, sizeof(live));
    bool ok = install_fixture("fixture-ustar.tar", live, why, sizeof(why));
    expect(ok, "ustar archive installs");
    if (!ok)
        report(why);
    snprintf(path, sizeof(path), "%s/index.html", live);
    expect(has_file(path), "index.html lands in the live folder");
    snprintf(path, sizeof(path), "%s/assets/index-abc123.js", live);
    expect(has_file(path), "the hashed chunk lands in assets/");
    snprintf(path, sizeof(path), "%s/cardmode-sw.js", live);
    expect(content_is(path, "service worker\n"), "file content comes from the archive");
    snprintf(path, sizeof(path), "%s.old/keep.txt", live);
    expect(content_is(path, "live"), "the previous folder is kept as web.old");
    snprintf(path, sizeof(path), "%s.new", live);
    expect(access(path, F_OK) != 0, "no web.new staging folder left behind");
    web_bundle_prune(live);
    snprintf(path, sizeof(path), "%s.old", live);
    expect(access(path, F_OK) != 0, "prune drops the backup folder");

    /* GNU tar's pax format: the global and per-entry extended headers describe
     * the entry that follows, they are never files of their own. */
    case_open("pax", live, sizeof(live));
    ok = install_fixture("fixture-pax.tar", live, why, sizeof(why));
    expect(ok, "pax archive installs (extended headers skipped)");
    if (!ok)
        report(why);
    snprintf(path, sizeof(path), "%s/assets/index-abc123.js", live);
    expect(has_file(path), "a pax archive installs its files too");

    /* The ./ prefix tar writes when run with -C folder ., and the ustar prefix
     * field that splits a long name in two. */
    case_open("dotslash", live, sizeof(live));
    buf_t dotslash = {0};
    header(&dotslash, "./", '5', 0, NULL);
    file_entry(&dotslash, "./index.html", "<html>shell</html>");
    header(&dotslash, "deep.js", '0', 2, "assets/nested");
    put(&dotslash, "xy", 2);
    pad_to_record(&dotslash, 2);
    end_marker(&dotslash);
    ok = install_buf("dotslash", &dotslash, live, why, sizeof(why));
    expect(ok, "dot-slash names and the prefix field work");
    if (!ok)
        report(why);
    snprintf(path, sizeof(path), "%s/assets/nested/deep.js", live);
    expect(has_file(path), "the prefix field rebuilds the deep name");
    free(dotslash.data);

    /* Everything that could escape the web folder, and everything the card
     * itself would not accept. */
    struct {
        const char *what;
        const char *name;
        char type;
        const char *prefix;
    } refused[] = {
        {"'..' traversal is refused", "../evil.js", '0', NULL},
        {"hidden names are refused", ".hidden", '0', NULL},
        {"dot-dot parts are refused", "a/../b.js", '0', NULL},
        {"absolute names are refused", "/etc/evil.js", '0', NULL},
        {"deeply nested names are refused", "a/b/c/d/e/f/g.js", '0', NULL},
        {"spaces in names are refused", "bad name.js", '0', NULL},
        {"backslashes are refused", "bad\\name.js", '0', NULL},
        {"symlink entries are refused", "link.js", '2', NULL},
        {"device entries are refused", "dev.js", '3', NULL},
        {"the root folder as a traversal", "..", '5', NULL},
        {"prefix traversal is refused", "evil.js", '0', "../out"},
    };
    for (size_t i = 0; i < sizeof(refused) / sizeof(refused[0]); ++i) {
        char name[64];
        snprintf(name, sizeof(name), "refuse%zu", i);
        case_open(name, live, sizeof(live));
        buf_t bad = {0};
        header(&bad, refused[i].name, refused[i].type, 2, refused[i].prefix);
        put(&bad, "xy", 2);
        pad_to_record(&bad, 2);
        end_marker(&bad);
        ok = install_buf(name, &bad, live, why, sizeof(why));
        expect(!ok, refused[i].what);
        snprintf(path, sizeof(path), "%s/keep.txt", live);
        expect(content_is(path, "live"), "the live folder keeps its files");
        snprintf(path, sizeof(path), "%s.new", live);
        expect(access(path, F_OK) != 0, "nothing is left in the staging folder");
        free(bad.data);
    }

    /* A member bigger than one card file may be. */
    case_open("bigfile", live, sizeof(live));
    buf_t big = {0};
    file_entry(&big, "index.html", "<html/>");
    header(&big, "huge.js", '0', 5u * 1024u * 1024u, NULL);
    end_marker(&big);
    ok = install_buf("bigfile", &big, live, why, sizeof(why));
    expect(!ok, "an oversized member is refused");
    snprintf(path, sizeof(path), "%s/keep.txt", live);
    expect(content_is(path, "live"), "an oversized archive leaves the app alone");
    free(big.data);

    /* More members than a web build ever has. */
    case_open("many", live, sizeof(live));
    buf_t many = {0};
    for (int i = 0; i < 600; ++i)
        file_entry(&many, "f.js", "x");
    end_marker(&many);
    ok = install_buf("many", &many, live, why, sizeof(why));
    expect(!ok, "an archive with too many members is refused");
    free(many.data);

    /* An archive without a page to serve is not an interface. */
    case_open("noindex", live, sizeof(live));
    buf_t noindex = {0};
    file_entry(&noindex, "assets/app.js", "x");
    end_marker(&noindex);
    ok = install_buf("noindex", &noindex, live, why, sizeof(why));
    expect(!ok, "an archive without index.html is refused");
    snprintf(path, sizeof(path), "%s/keep.txt", live);
    expect(content_is(path, "live"), "a bundle without index.html leaves the app alone");
    free(noindex.data);

    /* Corrupt, truncated and endless archives, and an empty one. */
    case_open("corrupt", live, sizeof(live));
    buf_t corrupt = {0};
    file_entry(&corrupt, "index.html", "<html/>");
    end_marker(&corrupt);
    corrupt.data[300] ^= 0xff; /* a header byte flips, the checksum no longer adds up */
    ok = install_buf("corrupt", &corrupt, live, why, sizeof(why));
    expect(!ok, "a header with a bad checksum is refused");
    free(corrupt.data);

    case_open("truncated", live, sizeof(live));
    buf_t cut = {0};
    file_entry(&cut, "index.html", "<html>a very long body that gets cut off</html>");
    end_marker(&cut);
    cut.used = 512 + 30; /* the member's data stops mid-file */
    ok = install_buf("truncated", &cut, live, why, sizeof(why));
    expect(!ok, "an archive cut inside a member is refused");
    snprintf(path, sizeof(path), "%s/keep.txt", live);
    expect(content_is(path, "live"), "a truncated archive leaves the app alone");
    free(cut.data);

    case_open("noend", live, sizeof(live));
    buf_t noend = {0};
    file_entry(&noend, "index.html", "<html/>");
    ok = install_buf("noend", &noend, live, why, sizeof(why));
    expect(!ok, "an archive without an end marker is refused");
    free(noend.data);

    case_open("empty", live, sizeof(live));
    buf_t empty = {0};
    ok = install_buf("empty", &empty, live, why, sizeof(why));
    expect(!ok, "an empty archive is refused");
    free(empty.data);

    /* Two updates in a row, then a rollback to the previous interface. */
    case_open("upgrade", live, sizeof(live));
    buf_t first = {0};
    file_entry(&first, "index.html", "one");
    file_entry(&first, "old-chunk.js", "old build");
    end_marker(&first);
    expect(install_buf("upgrade1", &first, live, why, sizeof(why)), "the first update installs");
    snprintf(path, sizeof(path), "%s/index.html", live);
    expect(content_is(path, "one"), "the first interface is live");
    snprintf(path, sizeof(path), "%s/old-chunk.js", live);
    expect(content_is(path, "old build"), "the first build's chunk is live too");
    snprintf(path, sizeof(path), "%s/index.html", live);
    buf_t second = {0};
    file_entry(&second, "index.html", "two");
    end_marker(&second);
    expect(install_buf("upgrade2", &second, live, why, sizeof(why)),
           "a second update installs over the first");
    expect(content_is(path, "two"), "the second interface is live");
    snprintf(path, sizeof(path), "%s/keep.txt", live);
    expect(!has_file(path), "the replaced folder is gone, not merged into the new one");
    snprintf(path, sizeof(path), "%s/old-chunk.js", live);
    expect(!has_file(path), "the new folder holds only the new files");
    expect(web_bundle_rollback(live, why, sizeof(why)), "rollback restores the previous folder");
    snprintf(path, sizeof(path), "%s/index.html", live);
    expect(content_is(path, "one"), "the previous interface is live again");
    snprintf(path, sizeof(path), "%s.bad", live);
    expect(access(path, F_OK) != 0, "rollback removes the broken folder");
    free(first.data);
    free(second.data);

    /* Rollback with nothing to roll back to says so. */
    case_open("nobackup", live, sizeof(live));
    expect(!web_bundle_rollback(live, why, sizeof(why)), "rollback without a backup fails");

    printf("PASS=%d FAIL=%d\n", passed, failures);
    return failures ? 1 : 0;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }

# The fixtures are archives made by tar itself, exactly as the release job
# makes them: from inside the web folder, so the names have no top-level part.
tmp=$(mktemp -d /tmp/fiio-web-bundle-XXXXXX)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/cases"
fixture="$tmp/fixture"
mkdir -p "$fixture/assets"
printf '<html>shell</html>\n' >"$fixture/index.html"
printf 'service worker\n' >"$fixture/cardmode-sw.js"
printf 'console.log(1)\n' >"$fixture/assets/index-abc123.js"
tar -C "$fixture" --format=ustar -cf "$tmp/cases/fixture-ustar.tar" .
tar -C "$fixture" --format=pax -cf "$tmp/cases/fixture-pax.tar" .

export WEB_BUNDLE_TEST_ROOT="$tmp/cases"
"$BIN"
