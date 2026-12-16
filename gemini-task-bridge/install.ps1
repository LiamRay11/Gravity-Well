<#
.SYNOPSIS
  Installs gemini-task-bridge to C:\Users\LiamRay10\.t3\tools\gemini-task-bridge
  and hooks it into T3 Code (Local ACP), Gemini Desktop (Worker MCP),
  Claude Code (Client MCP), and Codex (Client MCP).
#>
param(
    [string]$InstallDir = "$env:USERPROFILE\.t3\tools\gemini-task-bridge",
    [string]$PythonExe = "C:\Python314\python.exe",
    [switch]$SkipT3Code,
    [switch]$SkipGeminiMcp,
    [switch]$SkipClaudeMcp,
    [switch]$SkipCodexMcp
)

$ErrorActionPreference = "Stop"
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Test-Path $PythonExe)) {
    $found = (Get-Command python -ErrorAction SilentlyContinue).Source
    if (-not $found) { throw "Python executable not found at $PythonExe and not on PATH." }
    $PythonExe = $found
}

Write-Host "=== Installing gemini-task-bridge ===" -ForegroundColor Cyan
Write-Host "Source:  $SourceDir"
Write-Host "Target:  $InstallDir"
Write-Host "Python:  $PythonExe"

New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $InstallDir "gemini-worker-skill") -Force | Out-Null

$filesToCopy = @(
    "bridge_store.py",
    "jsonrpc_stdio.py",
    "acp_server.py",
    "mcp_worker.py",
    "mcp_client.py",
    "cli.py",
    "register_configs.py",
    "test_bridge.py",
    "README.md",
    "install.ps1",
    "uninstall.ps1"
)
foreach ($f in $filesToCopy) {
    $src = Join-Path $SourceDir $f
    if (Test-Path $src) {
        Copy-Item -Path $src -Destination (Join-Path $InstallDir $f) -Force
    }
}
Copy-Item -Path (Join-Path $SourceDir "gemini-worker-skill\SKILL.md") -Destination (Join-Path $InstallDir "gemini-worker-skill\SKILL.md") -Force

# Write installed config.json pointing to the stable state.db path
$dbPath = Join-Path $InstallDir "state.db"
$cfgObj = [ordered]@{
    db_path = $dbPath
    task_timeout_seconds = 1800
    poll_interval_seconds = 0.15
    offline_notice_after_seconds = 4.0
}
$cfgJson = $cfgObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $InstallDir "config.json"), $cfgJson + "`n", (New-Object System.Text.UTF8Encoding($false)))

# Create convenient .cmd wrapper for manual ACP CLI launches
$cliPy = Join-Path $InstallDir "cli.py"
$acpCmd = Join-Path $InstallDir "gemini-task-acp.cmd"
$acpCmdContent = "@echo off`r`nset PYTHONUTF8=1`r`nset PYTHONIOENCODING=utf-8`r`n`"$PythonExe`" -u `"$cliPy`" acp %*`r`n"
[System.IO.File]::WriteAllText($acpCmd, $acpCmdContent, (New-Object System.Text.UTF8Encoding($false)))

$regArgs = @(
    (Join-Path $InstallDir "register_configs.py"),
    "register",
    "--install-dir", $InstallDir,
    "--source-dir", $SourceDir,
    "--python-exe", $PythonExe,
    "--home", $env:USERPROFILE,
    "--build-zip"
)
if ($SkipT3Code)   { $regArgs += "--skip-t3" }
if ($SkipGeminiMcp){ $regArgs += "--skip-gemini" }
if ($SkipClaudeMcp){ $regArgs += "--skip-claude" }
if ($SkipCodexMcp) { $regArgs += "--skip-codex" }

& $PythonExe @regArgs
if ($LASTEXITCODE -ne 0) { throw "register_configs.py failed with exit code $LASTEXITCODE" }

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "Skill zip ready for Gemini Task Mode: $(Join-Path $InstallDir 'gemini-t3-worker-skill.zip')" -ForegroundColor Cyan
Write-Host "Check status anytime: `"$PythonExe`" `"$cliPy`" status"
