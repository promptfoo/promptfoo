. (Join-Path $PSScriptRoot 'local-deploy\environment.ps1')
if (-not (Test-Path -LiteralPath $PidFile)) { Write-Output 'No recorded Promptfoo process.'; return }
$record = Get-Content -LiteralPath $PidFile -Raw | ConvertFrom-Json
$running = Get-CimInstance Win32_Process -Filter "ProcessId = $($record.pid)" -ErrorAction SilentlyContinue
if ($running) {
    $processObject = Get-Process -Id $record.pid -ErrorAction Stop
    # PowerShell 7.5 may already deserialize ISO dates as DateTime. Preserve the
    # UTC kind instead of converting through a culture-specific string.
    $recordedStart = if ($record.started -is [DateTime]) { $record.started.ToUniversalTime() } else { [DateTimeOffset]::Parse($record.started).UtcDateTime }
    if ($running.ExecutablePath -ne $NodeExecutable -or -not $running.CommandLine.Contains($CliEntrypoint) -or [Math]::Abs(($processObject.StartTime.ToUniversalTime() - $recordedStart).TotalSeconds) -gt 2) {
        throw 'The recorded PID belongs to a different process. Nothing was stopped.'
    }
    Stop-Process -Id $record.pid -ErrorAction Stop
    Wait-Process -Id $record.pid -Timeout 10 -ErrorAction SilentlyContinue
}
Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
Write-Output 'Promptfoo stopped. Evaluation data has been preserved.'
