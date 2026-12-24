# One-command build for the fiio-disc-host MIPS package from Windows.
#
# Copies sdk/ + app/ + scripts/ (plus the prebuilt webapp/dist) into the
# WSL2 Ubuntu home directory
# (Linux-native filesystem: the MIPS toolchain is slow over /mnt/c) and runs
# scripts/build_wsl.sh there. Run after `wsl --install` has completed
# (possibly after a reboot).
#
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\wsl_build.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$dists = wsl -l -q 2>$null | ForEach-Object { $_ -replace "`0", "" } | Where-Object { $_ }
if (-not $dists) {
    throw "No WSL distributions found. Run: wsl --install -d Ubuntu-24.04"
}
Write-Host "WSL distributions: $($dists -join ', ')"

$cmd = @'
set -eu
cd /mnt/c/soft/custom/fiio-disc-host 2>/dev/null || { echo "workspace not found at /mnt/c/soft/custom/fiio-disc-host"; exit 1; }
rm -rf ~/fiio-disc-host
mkdir -p ~/fiio-disc-host
cp -a sdk app scripts ~/fiio-disc-host/
if [ -d webapp/dist ]; then
    mkdir -p ~/fiio-disc-host/webapp
    cp -a webapp/dist ~/fiio-disc-host/webapp/
fi
bash ~/fiio-disc-host/scripts/build_wsl.sh
'@

# Multi-line arguments get mangled when passed straight through PowerShell,
# so stage the script as a file inside the workspace and run that.
$stage = Join-Path $root 'scripts\.wsl-build-staged.sh'
$cmd = $cmd -replace "`r", ""
Set-Content -Path $stage -Value $cmd -Encoding ASCII -NoNewline
try {
    wsl bash /mnt/c/soft/custom/fiio-disc-host/scripts/.wsl-build-staged.sh 2>&1
    if ($LASTEXITCODE -ne 0) { throw "build failed with exit code $LASTEXITCODE" }
} finally {
    Remove-Item $stage -ErrorAction SilentlyContinue
}

$pkg = Join-Path $root 'app\build\tfcard\apps\fiio-disc-host'
if (Test-Path $pkg) {
    Write-Host ""
    Write-Host "Package on the Windows side: $pkg"
    Write-Host "Copy it to the TF card so the card shows /apps/fiio-disc-host/app.json,"
    Write-Host "then tap app.json in the stock File browser on the player."
} else {
    Write-Host "WARNING: package folder not found at $pkg (check the build log above)."
}