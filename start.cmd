@echo off
chcp 65001 >nul
rem OCS-AI-relay launcher -- ASCII ONLY (cmd.exe reads this file as ANSI)
setlocal
cd /d "%~dp0"
set "LOG=%TEMP%\ocs-ai-relay.out"
if exist "%~dp0node\node.exe" (
  set "NODE=%~dp0node\node.exe"
) else (
  set "NODE=node"
)
"%NODE%" "%~dp0server.mjs" >> "%LOG%" 2>&1
