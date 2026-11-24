@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "%~dp0tray.ps1" (
  echo [错误] 找不到 tray.ps1，请完整解压压缩包。
  if /i not "%~1"=="/silent" pause
  exit /b 1
)
start "OCS tray" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1"
if /i "%~1"=="/silent" exit /b 0
timeout /t 4 >nul
echo.
echo 完成。托盘图标在右下角 ^ 里（可能要先点开箭头 ^）。
echo   双击图标 = 打开状态页
echo   右键图标 = 重启 / 停止 / 退出
timeout /t 5 >nul
