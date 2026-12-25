#!/bin/sh
# Prepare a build environment from the verified build-deps-v1 snapshots.
#
#   restore_env.sh <workspace> <env-root>
#
# Extracts ci/deps.tar.gz -> <env-root>/deps and ci/sdk.tar.gz -> <env-root>/sdk,
# then regenerates the n8 compiler wrappers so they point at the extracted
# paths on this machine. Build afterwards with:
#
#   FIO_DISC_HOST_DEPS=<env-root>/deps \
#   FIO_DISC_HOST_SDK=<env-root>/sdk \
#   FIO_DISC_HOST_BUILD_DIR=<some-dir> \
#   sh scripts/build_v273.sh
set -eu

WS=${1:?usage: restore_env.sh <workspace> <env-root>}
ROOT=${2:?usage: restore_env.sh <workspace> <env-root>}

DEPS="$ROOT/deps"
SDK="$ROOT/sdk"

(
    cd "$WS/ci"
    # The verified snapshots are hosted as the build-deps-v1 release of this
    # repository (byte-identical to the upstream fiio-disc-transmitter ones,
    # checked against ci/SHA256SUMS).
    base=https://github.com/Relorer/fiio-disc-host/releases/download/build-deps-v1
    for file in deps.tar.gz sdk.tar.gz; do
        digest=$(awk -v name="$file" '$2 == name {print $1}' SHA256SUMS)
        verify() {
            printf '%s  %s\n' "$digest" "$1" | sha256sum -c - >/dev/null
        }
        if [ -f "$file" ] && verify "$file"; then
            continue
        fi
        tmp=$(mktemp "$file.part.XXXXXX")
        trap 'rm -f "$tmp"' EXIT
        curl -fsSL --retry 3 "$base/$file" -o "$tmp"
        verify "$tmp"
        mv "$tmp" "$file"
        trap - EXIT
    done
)

rm -rf "$DEPS" "$SDK"
mkdir -p "$DEPS" "$SDK"

tar xzf "$WS/ci/deps.tar.gz" -C "$DEPS"
tar xzf "$WS/ci/sdk.tar.gz"  -C "$SDK"

# The committed n8 wrappers carry absolute paths from the original build host;
# rewrite them for this machine.
N8="$DEPS/n8/bin"
cat > "$N8/cc" <<EOF
#!/bin/sh
exec "$SDK/toolchain/bin/mips-linux-gnu-gcc" -mnan=2008 -I"$DEPS/n8/include" "\$@"
EOF
cat > "$N8/cxx" <<EOF
#!/bin/sh
exec "$SDK/toolchain/bin/mips-linux-gnu-g++" -mnan=2008 -I"$DEPS/n8/include" "\$@"
EOF
chmod +x "$N8/cc" "$N8/cxx"

echo "build environment ready:"
echo "  deps: $DEPS"
echo "  sdk : $SDK"