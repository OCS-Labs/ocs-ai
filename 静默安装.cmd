@echo off
chcp 65001 >nul
rem Silent installer wrapper -- ASCII ONLY.
rem Usage: 静默安装.cmd sk-xxxxxxxx
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-silent.ps1" -Key "%~1"
