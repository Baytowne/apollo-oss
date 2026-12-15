# Builds the Apollo Canary installer from this checkout and installs it for the current Windows user, beside stable Apollo.
# Canary keeps its own install folder, Start Menu entry, settings profile (%APPDATA%\@apollo\canary) and core home
# (%USERPROFILE%\.apollo-canary on port 7346), so both apps run at once and neither sees the other's chats or keys.
# Run from a normal (not elevated) PowerShell session; close Apollo Canary first. Stable Apollo may stay open.
#   -CoreUrl wss://host/rpc   point this profile at a remote core instead of the bundled one
#   -SkipBuild                reuse the existing builds and only package and install
[CmdletBinding()]
param([string]$CoreUrl, [switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$settings = Join-Path $env:APPDATA '@apollo\canary\settings.json'
if ($CoreUrl -and ([Uri]$CoreUrl).Scheme -notin @('ws', 'wss')) { throw 'CoreUrl must be ws:// or wss://' }
if (Get-Process -Name Apollo -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*Apollo Canary*' }) { throw 'Close Apollo Canary first; no windows were closed automatically.' }
Push-Location $repo
try {
    if (-not $SkipBuild) {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
    }
    $out = & node scripts/package-desktop.mjs --platform win32 --product canary
    if ($LASTEXITCODE -ne 0) { throw 'Packaging failed.' }
    $out | Write-Output
} finally { Pop-Location }
$setup = ($out | Where-Object { $_ -like 'APOLLO_SETUP:*' }) -replace '^APOLLO_SETUP:(.*?) \(.*$', '$1'
if (-not $setup -or -not (Test-Path -LiteralPath $setup)) { throw 'The packager did not report an installer.' }
$process = Start-Process -FilePath $setup -ArgumentList '/S' -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "The installer failed ($($process.ExitCode))." }
if ($CoreUrl) {
    New-Item -ItemType Directory -Force (Split-Path $settings) | Out-Null
    $preferences = if (Test-Path -LiteralPath $settings) { Get-Content -Raw -LiteralPath $settings | ConvertFrom-Json } else { [pscustomobject]@{} }
    $preferences | Add-Member -NotePropertyName coreUrl -NotePropertyValue $CoreUrl -Force
    $temp = "$settings.install-$PID"
    [IO.File]::WriteAllText($temp, ($preferences | ConvertTo-Json -Depth 16), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temp -Destination $settings -Force
}
Write-Output "APOLLO_CANARY_INSTALLED:$(Join-Path $env:LOCALAPPDATA 'Programs\Apollo Canary')"
