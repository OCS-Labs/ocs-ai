@echo off
chcp 65001 >nul
title CDP port check
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0jcdkz.ps1"
echo.
echo ---
pause
