@echo off
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0..\node\node.exe" (
  "%~dp0..\node\node.exe" "%~dp0monitor.mjs" >> "%~dp0monitor.log" 2>&1
) else (
  node "%~dp0monitor.mjs" >> "%~dp0monitor.log" 2>&1
)
