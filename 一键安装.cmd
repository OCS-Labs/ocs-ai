@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "%~dp0install.ps1" (
  echo.
  echo [错误] 同目录找不到 install.ps1。
  echo.
  echo 原因通常是下面两种情况之一：
  echo   1. 你是在压缩包窗口里直接双击的（文件还在临时目录）;
  echo   2. 只解压了这一个 cmd，其它文件没解压出来。
  echo.
  echo 正确做法：右键压缩包 -^> 解压到当前文件夹，
  echo           再到解压出来的文件夹里双击「一键安装.cmd」。
  echo.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if errorlevel 1 pause
