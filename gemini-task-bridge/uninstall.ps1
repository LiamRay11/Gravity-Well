<#
.SYNOPSIS
  Unregisters gemini-task-bridge from T3 Code, Gemini Desktop, Claude Code, and Codex.
  Pass -Purge to also delete C:\Users\LiamRay10\.t3\tools\gemini-task-bridge (including state.db).
#>
param(
    [string]$InstallDir = "$env:USERPROFILE\.t3\tools\gemini-task-bridge",
    [string]$PythonExe = "C:\Python314\python.exe",
    [switch]$Purge
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path $PythonExe)) {
    $PythonExe = (Get-Command python).Source
}

$regScript = Join-Path $InstallDir "register_configs.py"
if (-not (Test-Path $regScript)) {
    $regScript = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "register_configs.py"
}

& $PythonExe $regScript unregister --home $env:USERPROFILE
if ($LASTEXITCODE -ne 0) { throw "register_configs.py unregister failed with exit code $LASTEXITCODE" }

if ($Purge -and (Test-Path $InstallDir)) {
    Remove-Item -Recurse -Force $InstallDir
    Write-Host "[PURGED] $InstallDir" -ForegroundColor Yellow
}
Write-Host "Uninstall complete." -ForegroundColor Green
