@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not "%~1"=="" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" -Zip "%~1"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"
)
