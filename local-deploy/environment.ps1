$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$NodeVersion = (Get-Content -LiteralPath (Join-Path $ProjectRoot '.nvmrc') -Raw).Trim()
$NodeDirectory = Join-Path $ProjectRoot ".local\node-v$NodeVersion-win-x64"
$NodeExecutable = Join-Path $NodeDirectory 'node.exe'
$CliEntrypoint = Join-Path $ProjectRoot 'dist\src\entrypoint.js'
$LocalDirectory = Join-Path $ProjectRoot '.local'
$LogDirectory = Join-Path $LocalDirectory 'logs'
$DataDirectory = Join-Path $LocalDirectory 'data'
$PidFile = Join-Path $LocalDirectory 'server-process.json'
$ServerPort = 15500
$ServerUrl = "http://127.0.0.1:$ServerPort"

New-Item -ItemType Directory -Force -Path $LogDirectory,$DataDirectory | Out-Null
$env:PATH = $NodeDirectory + ';' + $env:PATH
$env:PROMPTFOO_CONFIG_DIR = $DataDirectory
$env:PROMPTFOO_LOG_DIR = $LogDirectory
$env:PROMPTFOO_DISABLE_TELEMETRY = 'true'
$env:PROMPTFOO_DISABLE_UPDATE = 'true'
$env:PROMPTFOO_DISABLE_SHARING = 'true'
$env:PROMPTFOO_DISABLE_REMOTE_GENERATION = 'true'
if (-not $env:PLAYWRIGHT_BROWSERS_PATH) {
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $ProjectRoot '.local\playwright'
}
Set-Location -LiteralPath $ProjectRoot

if (-not (Test-Path -LiteralPath $NodeExecutable)) { throw "Node runtime not found: $NodeExecutable" }
if (-not (Test-Path -LiteralPath $CliEntrypoint)) { throw 'Build Promptfoo before starting it.' }
