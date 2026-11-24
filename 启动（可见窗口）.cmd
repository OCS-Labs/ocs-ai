@echo off
chcp 65001 >nul
rem Visible-window starter (conservative mode) -- ASCII ONLY
rem Runs the relay in a normal console window so nothing is hidden.
title OCS AI relay - keep this window open while studying
cd /d "%~dp0"
if exist "%~dp0node\node.exe" (
  set "NODE=%~dp0node\node.exe"
) else (
  set "NODE=node"
)
echo.
echo  ============================================
echo   OCS AI relay (visible mode)
echo   http://127.0.0.1:8787/health
echo   Close this window to stop the service.
echo  ============================================
echo.
"%NODE%" "%~dp0server.mjs"
echo.
echo  Service stopped. Press any key to close.
pause >nul
