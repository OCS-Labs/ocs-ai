@echo off
chcp 65001 >nul
cd /d "%~dp0"
setlocal
set "EXTRA="
if not "%OCS_ROLLBACK_NO_RESTART%"=="1" goto :go
set "EXTRA=-SkipRestart"
:go
echo.
echo  即将把「答题模型浮窗」改动全部撤掉，回到加功能之前的版本。
echo  涉及文件：server.mjs、ocs-autostart-companion.user.js
echo  备份目录：D:\OCS-Labs\backup\2026-11-28-model-switch
echo.
choice /C YN /M "确认执行吗"
if errorlevel 2 goto :cancel
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0切换版本（回滚与恢复）.ps1" -Mode orig %EXTRA%
echo.
pause
exit /b 0
:cancel
echo 已取消，什么都没改。
exit /b 0