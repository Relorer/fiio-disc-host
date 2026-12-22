param(
    [ValidateRange(1,3)][int]$Scale = 2,
    [switch]$NoWatch
)
$ErrorActionPreference = 'Stop'
$options = @('--scale', $Scale)
if ($NoWatch) { $options += '--no-watch' }
python -B "$PSScriptRoot/scripts/preview/run.py" @options
if ($LASTEXITCODE -ne 0) { throw "Preview failed ($LASTEXITCODE)" }