$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:GITHUB_EVENT_NAME -cnotin @('push', 'workflow_dispatch') -or
    -not $env:COMMON_TOKEN -or -not $env:COMMON_PROJECTS -or -not $env:RUNNER_TEMP) {
    throw 'WindowsCommon package restore requires a trusted build and a read-only package token.'
}
$projectPaths = $env:COMMON_PROJECTS.Split(';')
foreach ($project in $projectPaths) {
    if ($project -cnotmatch '\A(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.csproj\z' -or
        -not (Test-Path -LiteralPath $project -PathType Leaf)) {
        throw 'WindowsCommon projects must be existing workspace-relative project paths.'
    }
}
$root = Join-Path $env:RUNNER_TEMP ('windows-common-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$config = Join-Path $root 'NuGet.Config'
$packages = Join-Path $root 'packages'
@'
<configuration>
  <packageSources>
    <clear />
    <add key="windowscommon" value="https://nuget.pkg.github.com/everyonesoftware/index.json" />
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="windowscommon"><package pattern="EveryoneSoftware.WindowsCommon" /></packageSource>
    <packageSource key="nuget.org"><package pattern="*" /></packageSource>
  </packageSourceMapping>
</configuration>
'@ | Set-Content -LiteralPath $config
try {
    $env:NuGetPackageSourceCredentials_windowscommon = "Username=$env:GITHUB_ACTOR;Password=$env:COMMON_TOKEN;ValidAuthenticationTypes=Basic"
    Remove-Item Env:COMMON_TOKEN
    foreach ($project in $projectPaths) {
        dotnet restore $project --configfile $config --packages $packages --no-http-cache
    }
    "NUGET_PACKAGES=$packages" >> $env:GITHUB_ENV
} finally {
    Remove-Item Env:NuGetPackageSourceCredentials_windowscommon -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $config -ErrorAction SilentlyContinue
}
