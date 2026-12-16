@echo off
rem Spawned by T3 Code. Runs the ACP provider inside the packaged app (no Node needed).
set ELECTRON_RUN_AS_NODE=1
if exist "%~dp0Gravity Well.exe" (
  "%~dp0Gravity Well.exe" "%~dp0resources\app.asar.unpacked\acp-main.js" %*
) else (
  "%~dp0Gemini Local MCP.exe" "%~dp0resources\app.asar.unpacked\acp-main.js" %*
)
