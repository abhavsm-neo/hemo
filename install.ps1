# HeMo installer: Python env, auto-start at sign-in, and Tailscale HTTPS.
# Run from C:\HeMo in PowerShell:  powershell -ExecutionPolicy Bypass -File .\install.ps1
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$venv = Join-Path $root ".venv"
$py = Join-Path $venv "Scripts\python.exe"
$pyw = Join-Path $venv "Scripts\pythonw.exe"

foreach ($f in "config.js", "vercel.json") {
  $example = Join-Path $root ("web\" + ($f -replace "\.", ".example."))
  $target = Join-Path $root "web\$f"
  if (-not (Test-Path $target)) { Copy-Item $example $target; Write-Host "Created web\$f - fill in your values" -ForegroundColor Yellow }
}

Write-Host "1/4  Python environment" -ForegroundColor Cyan
if (-not (Test-Path $py)) { py -3 -m venv $venv }
& $py -m pip install --quiet --upgrade pip
& $py -m pip install --quiet -r (Join-Path $root "requirements.txt")

Write-Host "2/4  Auto-start when you sign in to Windows" -ForegroundColor Cyan
$action = New-ScheduledTaskAction -Execute $pyw -Argument "-m agent" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName "HeMo Agent" -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description "HeMo laptop health monitor" -Force | Out-Null

Write-Host "3/4  Starting the agent" -ForegroundColor Cyan
Start-ScheduledTask -TaskName "HeMo Agent"
Start-Sleep -Seconds 6
try {
  $h = Invoke-RestMethod http://127.0.0.1:8765/api/health -TimeoutSec 5
  Write-Host "     Agent running (v$($h.version))" -ForegroundColor Green
} catch { Write-Host "     Agent did not answer yet; check data\agent.log" -ForegroundColor Yellow }

Write-Host "4/4  Publishing to your tailnet over HTTPS" -ForegroundColor Cyan
tailscale serve --bg 8765
$dns = ((tailscale status --json | ConvertFrom-Json).Self.DNSName).TrimEnd(".")
Write-Host ""
Write-Host "Done. Open this on your phone (Tailscale on):  https://$dns" -ForegroundColor Green
