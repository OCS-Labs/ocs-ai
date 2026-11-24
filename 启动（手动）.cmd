@echo off
chcp 65001 >nul
rem OCS-AI-relay manual starter -- ASCII ONLY
setlocal
cd /d "%~dp0"
wscript.exe "%~dp0start-hidden.vbs"
