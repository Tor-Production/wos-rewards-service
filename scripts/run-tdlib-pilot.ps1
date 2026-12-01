param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$')]
    [string] $StartedAt
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$python = Join-Path $root '.wrangler\tdlib-venv\Scripts\python.exe'
$listener = Join-Path $root 'tdlib\listener.py'
$log = Join-Path $root '.wrangler\tdlib-pilot-listener.log'
if (!(Test-Path -LiteralPath $python -PathType Leaf)) {
    throw 'Set up the pinned TDLib virtual environment in this checkout first.'
}

# The pilot command only writes status messages. Telegram login remains interactive and separate.
& $python -E -s -B -u $listener pilot --started-at $StartedAt --parent-pid $PID >> $log 2>&1
exit $LASTEXITCODE
