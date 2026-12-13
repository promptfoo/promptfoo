param([switch]$OpenBrowser)
. (Join-Path $PSScriptRoot 'local-deploy\environment.ps1')
& $NodeExecutable (Join-Path $ProjectRoot 'local-deploy\start-server.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Could not start Promptfoo. See .local\logs.' }
$BrowserUrl = $ServerUrl
$DefaultViewFile = Join-Path $LocalDirectory 'default-view.json'
if (Test-Path -LiteralPath $DefaultViewFile) {
    $DefaultView = Get-Content -LiteralPath $DefaultViewFile -Raw | ConvertFrom-Json
    if ($DefaultView.evalId -is [string] -and $DefaultView.evalId.StartsWith('eval-')) {
        $BrowserUrl = $ServerUrl + '/eval/' + [Uri]::EscapeDataString($DefaultView.evalId)
    }
}
Write-Output "Open results: $BrowserUrl"
if ($OpenBrowser) { Start-Process $BrowserUrl }
