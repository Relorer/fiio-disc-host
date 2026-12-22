# Fast syntax check for every app/src/*.c using the host gcc inside WSL.
#
# The real firmware build happens in WSL (scripts/wsl_build.ps1 -> the MIPS
# cross toolchain). This check is a pre-flight pass: `gcc -fsyntax-only` with
# the same -Wall -Wextra -Werror flags catches typos and type errors in
# seconds against the real glibc headers (no stubs needed).
#
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\check_sources.ps1

$ErrorActionPreference = 'Stop'
wsl bash -lc "sh /mnt/c/soft/custom/fiio-disc-transmitter/scripts/check_sources.sh"
if ($LASTEXITCODE -ne 0) { throw "syntax check failed ($LASTEXITCODE)" }
Write-Host "All sources pass the syntax check."