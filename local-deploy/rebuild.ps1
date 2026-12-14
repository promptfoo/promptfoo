$ErrorActionPreference = 'Stop'
$buildRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $buildRoot
$buildNodeVersion = (Get-Content .nvmrc -Raw).Trim()
$env:PATH = (Join-Path $buildRoot ".local\node-v$buildNodeVersion-win-x64") + ';' + $env:PATH
$env:NODE_OPTIONS = '--max-old-space-size=8192'
$env:PROMPTFOO_DISABLE_TELEMETRY = 'true'

# The upstream build script uses POSIX environment-variable syntax.
# Execute the same three build stages with native PowerShell syntax.
npm run tsc
if ($LASTEXITCODE -ne 0) { throw 'Backend type check failed.' }
npm exec -- tsdown
if ($LASTEXITCODE -ne 0) { throw 'Backend build failed.' }
npm run build:app
if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed.' }
npm run postbuild
if ($LASTEXITCODE -ne 0) { throw 'Copying runtime assets failed.' }
Write-Output 'Promptfoo build completed.'
