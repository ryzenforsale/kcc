# Push the local project to the Pi and restart it.
#
#   .\push.ps1              sync + restart  (use after changing app.py)
#   .\push.ps1 -NoRestart   sync only      (templates/CSS/JS reload by themselves)
#
# Requires the "pi3" alias in %USERPROFILE%\.ssh\config.

[CmdletBinding()]
param([switch]$NoRestart)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = "/opt/disasternet"
$hostAlias = "pi3"

function Invoke-Scp([string[]]$argsList) {
    & scp @argsList
    if ($LASTEXITCODE -ne 0) { throw "scp failed: $($argsList -join ' ')" }
}

Write-Host "-> syncing to ${hostAlias}:${target}" -ForegroundColor Cyan

Invoke-Scp @("-q", "-o", "BatchMode=yes", "$root\app.py", "$root\schema.sql", "${hostAlias}:${target}/")

# Replace asset folders instead of merging, so scp cannot nest them.
& ssh -o BatchMode=yes $hostAlias "rm -rf $target/templates $target/static"
if ($LASTEXITCODE -ne 0) { throw "remote cleanup failed" }
Invoke-Scp @("-q", "-o", "BatchMode=yes", "-r", "$root\templates", "$root\static", "${hostAlias}:${target}/")

if (-not $NoRestart) {
    Write-Host "-> restarting service" -ForegroundColor Cyan
    & ssh -o BatchMode=yes $hostAlias "sudo systemctl restart disasternet"
    if ($LASTEXITCODE -ne 0) { throw "restart failed" }
}

$status = (& ssh -o BatchMode=yes $hostAlias "systemctl is-active disasternet").Trim()
Write-Host "-> service: $status" -ForegroundColor Green
Write-Host "   admin    : http://10.191.62.226/" -ForegroundColor Green
Write-Host "   hotspot  : http://10.42.0.1/   (phones on DisasterNet)" -ForegroundColor Green
