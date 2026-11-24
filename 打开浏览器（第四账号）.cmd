@echo off
chcp 65001 >nul
rem 打开第四账号（accD）的独立 Edge 窗口。
rem 首次使用需在该窗口里：登录学习通 -> 装篡改猴 -> 导入 OCS 用户脚本 -> 粘题库配置
cd /d "%~dp0"
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0open-browser-edge.ps1" -Account accD -WaitRelay
