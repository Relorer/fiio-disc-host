#!/usr/bin/env bash
# Host harness: step-by-step probe of the update install path (single
# translation unit so the static helpers are reachable).
set -u
cd "$(dirname "$0")/../.."
ROOT_DIR="$PWD"

BIN=/tmp/fiio-updates-probe
gcc -O1 -g -Wall -Wextra -I "$ROOT_DIR/app/src" -DUPDATES_HAVE_CURL \
    -x c - "app/src/json_util.c" "app/src/web_bundle.c" "app/src/models_bundle.c" -lcurl -o "$BIN" <<'CEOF'
#include "updates_backend.c"
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void)
{
    if (!list_releases()) {
        printf("list failed\n");
        return 1;
    }
    const release_t *r = &pending.items[0];
    char path[192], part[224], url[352];
    snprintf(path, sizeof(path),
             "%s/apps/fiio-disc-host/fiio-disc-host", APP_TF_ROOT);
    snprintf(part, sizeof(part), "%s.part", path);
    snprintf(url, sizeof(url),
             "https://github.com/%s/releases/download/%s/%s", repo_name(), r->tag,
             APP_UPDATE_ASSET);
    printf("target=%s url=%s size=%u\n", path, url, r->size);
    FILE *file = fopen(part, "w+b");
    if (!file) {
        printf("fopen part failed: %s\n", strerror(errno));
        return 2;
    }
    int percent = 0;
    bool dl = curl_fetch(url, NULL, file, r->size, &percent);
    printf("download=%d\n", dl);
    bool ok = verify_binary(file, r);
    printf("verify=%d\n", ok);
    int acc = access(part, X_OK);
    printf("access X_OK=%d\n", acc);
    errno = 0;
    int fc = fchmod(fileno(file), 0755);
    printf("fchmod=%d errno=%d %s\n", fc, errno, strerror(errno));
    if (fclose(file))
        printf("fclose failed\n");
    errno = 0;
    bool pub = publish_binary(path, part);
    printf("publish=%d errno=%d %s\n", pub, errno, strerror(errno));
    struct stat info;
    if (stat(path, &info) == 0)
        printf("after: size=%lld\n", (long long)info.st_size);
    return pub ? 0 : 3;
}
CEOF
[ -x "$BIN" ] || { echo "compile failed"; exit 1; }
"$BIN"
echo "EXIT=$?"
