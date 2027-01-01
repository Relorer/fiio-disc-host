#!/usr/bin/env bash
# Print the release tag for the current commit.
#
# Releases follow the repository's existing convention: every release is a
# v<major>.<minor>.<patch> tag, and the tag name becomes APP_VERSION during
# the build (see GUIDE.md, scripts/build_v273.sh and build.yml). There is no
# version file to bump, so a merge to main advances the patch component.
# Re-running a workflow for a commit that already carries a release tag reuses
# that tag instead of creating another one.
set -euo pipefail

version_re='^v[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$'
head=$(git rev-parse HEAD)

existing=$(git tag --points-at "$head" --list 'v*' | grep -E "$version_re" | sort -V | tail -n 1 || true)
if [ -n "$existing" ]; then
    printf '%s\n' "$existing"
    exit 0
fi

latest=$(git tag --list 'v*' --sort=-v:refname | grep -E "$version_re" | head -n 1 || true)
if [ -z "$latest" ]; then
    echo 'v0.1.0'
    exit 0
fi

IFS=. read -r major minor patch <<< "${latest#v}"
next_patch=$((10#$patch + 1))
if [ "$next_patch" -gt 999 ]; then
    echo "ERROR: patch version would exceed 999 after $latest" >&2
    exit 1
fi

printf 'v%s.%s.%d\n' "$major" "$minor" "$next_patch"
