#!/usr/bin/env bash
# Tag the current main commit and publish its GitHub Release.
#
# Called by build.yml after a successful push build on main. The workflow
# already built and packaged the assets with APP_VERSION set to the tag from
# next_version_tag.sh. Tags pushed with GITHUB_TOKEN do not trigger another
# workflow run, so this script publishes the release itself (the separate
# tag-triggered release step in build.yml still handles manually pushed tags).
#
# Idempotent: if the tag already points at HEAD (a re-run or a retry after a
# partial failure), it is reused and an existing release's assets are
# refreshed with --clobber.
set -euo pipefail

tag=${1:?usage: tag_and_release.sh <vX.Y.Z>}
cd "$(dirname "$0")/../.."

version_re='^v[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$'
if [[ ! "$tag" =~ $version_re ]]; then
    echo "ERROR: invalid release tag: $tag" >&2
    exit 1
fi

expected=$(bash scripts/ci/next_version_tag.sh)
if [ "$expected" != "$tag" ]; then
    echo "ERROR: tag $tag does not match the version computed for this commit ($expected)" >&2
    exit 1
fi

head=$(git rev-parse HEAD)
assets=(
    fiio-disc-host.zip
    fiio-disc-host-fw273-v1.bin
    fiio-disc-host-web.tar
    fiio-disc-host-models.tar
    fiio-disc-host-transfer-fw273-v1.bin
)
for asset in "${assets[@]}"; do
    if [ ! -f "$asset" ]; then
        echo "ERROR: release asset $asset is missing" >&2
        exit 1
    fi
done

# An annotated tag needs a committer identity; GitHub's checkout leaves none
# configured on a fresh runner.
if ! git config user.name >/dev/null 2>&1; then
    git config user.name 'github-actions[bot]'
fi
if ! git config user.email >/dev/null 2>&1; then
    git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
fi

# Check the remote tag explicitly: if a concurrent or earlier run already
# published this tag for another commit, fail rather than move a release.
remote_tags=$(git ls-remote --tags origin | awk -v ref="refs/tags/$tag" \
    '$2 == ref || $2 == ref "^{}" { print $1 }')
if [ -n "$remote_tags" ]; then
    if ! grep -qx "$head" <<< "$remote_tags"; then
        echo "ERROR: tag $tag already exists on the remote for another commit" >&2
        exit 1
    fi
    if ! git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
        git fetch --quiet origin "refs/tags/$tag:refs/tags/$tag"
    fi
else
    if ! git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
        git tag -a "$tag" -m "$tag"
    fi
    git push origin "refs/tags/$tag"
fi

previous=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$tag^" 2>/dev/null || true)
if [ -n "$previous" ] && [ "$previous" != "$tag" ]; then
    git log --no-merges --format='- %s' "$previous..$head" > "$RUNNER_TEMP/changes.md"
else
    git log --no-merges --format='- %s' -30 > "$RUNNER_TEMP/changes.md"
fi

if gh release view "$tag" >/dev/null 2>&1; then
    gh release upload "$tag" "${assets[@]}" --clobber
else
    gh release create "$tag" "${assets[@]}" \
        --title "fiio-disc-host $tag" \
        --verify-tag \
        --notes-file "$RUNNER_TEMP/changes.md"
fi
