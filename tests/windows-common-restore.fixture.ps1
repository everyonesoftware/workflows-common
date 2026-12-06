param([string]$Script)
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
Push-Location $root
try {
    $env:RUNNER_TEMP = $root
    $env:GITHUB_ENV = Join-Path $root 'env'
    $env:GITHUB_EVENT_NAME = 'push'
    $env:GITHUB_ACTOR = 'fixture'
    $env:COMMON_TOKEN = 'fixture-value'
    $env:COMMON_PROJECTS = 'Example.csproj'
    $null = New-Item -ItemType File -Path $env:COMMON_PROJECTS
    function dotnet {
        $configPath = $args[3]
        $text = Get-Content -LiteralPath $configPath -Raw
        [xml]$config = $text
        $mapping = $config.configuration.packageSourceMapping.packageSource | Where-Object key -eq 'windowscommon'
        if ($mapping.package.pattern -cne 'EveryoneSoftware.WindowsCommon' -or $text.Contains('fixture-value') -or
            $args[2] -ne '--configfile' -or $args[4] -ne '--packages' -or $args[6] -ne '--no-http-cache' -or
            $env:NuGetPackageSourceCredentials_windowscommon -cne 'Username=fixture;Password=fixture-value;ValidAuthenticationTypes=Basic') {
            throw 'Unexpected restore inputs'
        }
    }
    & $Script
    if ($env:NuGetPackageSourceCredentials_windowscommon -or (Get-ChildItem -LiteralPath $root -Recurse -Filter NuGet.Config) -or
        (Get-Content -LiteralPath $env:GITHUB_ENV -Raw) -notmatch '^NUGET_PACKAGES=' ) { throw 'Restore cleanup or cache export failed' }
    $env:GITHUB_EVENT_NAME = 'pull_request'
    $env:COMMON_TOKEN = 'fixture-value'
    $refused = $false
    try { & $Script } catch { $refused = $_.Exception.Message -match 'trusted build' }
    if (-not $refused) { throw 'Untrusted restore was not refused' }
} finally {
    Pop-Location
    Remove-Item -LiteralPath $root -Recurse -Force
}
