#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/.fiio-disc-host"
printf '%s\n' '{ "unknown" : [ 5e1, "keep" ], "settings":{"podcastImportFolder":"/Custom/"}, "updatedAt":1 }' \
    > "$work/.fiio-disc-host/state.json"
gcc -Wall -Wextra -Werror -Iapp/src -DUPDATES_HAVE_CURL -DPODCASTS_HAVE_EXPAT \
    scripts/tests/test_podcasts.c app/src/{podcast_store,podcast_feed,json_util}.c \
    -o "$work/test-podcasts" -lcurl -lexpat
"$work/test-podcasts" "$work"
