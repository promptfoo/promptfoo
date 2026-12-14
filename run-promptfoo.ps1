. (Join-Path $PSScriptRoot 'local-deploy\environment.ps1')
& $NodeExecutable $CliEntrypoint @args
exit $LASTEXITCODE
