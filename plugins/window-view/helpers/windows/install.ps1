<#
.SYNOPSIS
Installs the Apollo window-view helper for the signed-in Windows user.

.DESCRIPTION
Publishes the helper and creates a private bearer token. It adds a firewall rule that admits only the Apollo core
host, only on this PC's tailnet address, and only for the helper program. It then registers a logon task that runs
the helper unelevated in the interactive session. It is not a service: Windows Graphics Capture and input need the
user's desktop. Run it from an elevated PowerShell signed in as that same user (the firewall rule needs elevation).
Preview every change with -WhatIf. Windows PowerShell 5.1 compatible.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$BindIp,    # this PC's tailnet address (tailscale ip -4)
    [Parameter(Mandatory)][string]$ClientIp,  # tailnet address of the Apollo core host
    [ValidateRange(1, 65535)][int]$Port = 47801,
    [string]$Root = (Join-Path $env:LOCALAPPDATA 'Apollo\window-view'),
    [string]$Dotnet = 'dotnet'                # any .NET 10 SDK, e.g. "$HOME\.dotnet\dotnet.exe"
)
$ErrorActionPreference = 'Stop'
$name = 'Apollo window view'
$bin = Join-Path $Root 'bin'
$exe = Join-Path $bin 'ApolloWindowView.exe'
$tokenFile = Join-Path $Root 'token'
$user = [Security.Principal.WindowsIdentity]::GetCurrent()

foreach ($ip in $BindIp, $ClientIp) {
    $parsed = $null
    if (-not [Net.IPAddress]::TryParse($ip, [ref]$parsed) -or $parsed.ToString() -ne $ip -or
        $parsed.Equals([Net.IPAddress]::Any) -or $parsed.Equals([Net.IPAddress]::IPv6Any)) { throw "Not one exact IP address: $ip" }
}

if ($PSCmdlet.ShouldProcess($bin, 'Stop the running helper and publish a Release build')) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $name }
    & $Dotnet publish (Join-Path $PSScriptRoot 'src') -c Release -o $bin --nologo
    if ($LASTEXITCODE) { throw "dotnet publish failed ($LASTEXITCODE)" }
}

if ($PSCmdlet.ShouldProcess($tokenFile, 'Create the bearer token if missing and allow only the current user')) {
    New-Item -ItemType Directory -Force $Root | Out-Null
    $new = -not (Test-Path -LiteralPath $tokenFile)
    if ($new) { New-Item -ItemType File $tokenFile | Out-Null } # still empty while the ACL below is applied
    # Inherited profile ACLs can include other accounts or sandbox groups, and the helper refuses such a file.
    icacls $tokenFile /inheritance:r /grant:r "*$($user.User.Value):F" | Out-Null
    if ($LASTEXITCODE) { throw 'icacls failed on the token file' }
    if ($new) {
        $bytes = New-Object byte[] 32
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        Set-Content -LiteralPath $tokenFile -NoNewline -Encoding ascii -Value (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
    }
}

if ($PSCmdlet.ShouldProcess($name, "Firewall: allow TCP $Port to $BindIp only from $ClientIp, only for $exe")) {
    Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Protocol TCP -LocalAddress $BindIp -LocalPort $Port `
        -RemoteAddress $ClientIp -Program $exe -Profile Any | Out-Null
}

$action = New-ScheduledTaskAction -Execute $exe -Argument "--bind $BindIp --port $Port --token-file `"$tokenFile`"" -WorkingDirectory $bin
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
$principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
if ($PSCmdlet.ShouldProcess($name, "Register and start the logon task for $($user.Name): interactive session, not elevated")) {
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $name
}

"Helper: http://${BindIp}:$Port, token file: $tokenFile"
"Copy the token into the Apollo core host's private window-view configuration. Never paste it into chat or logs."
