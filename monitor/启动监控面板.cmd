@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 OCS-AI 运维监控面板...
start "" /min wscript.exe "%~dp0monitor-hidden.vbs"
timeout /t 2 >nul
echo.
echo 面板地址: http://127.0.0.1:8790/
echo 日志文件: %~dp0monitor.log
echo.
echo 正在用默认浏览器打开...
start "" http://127.0.0.1:8790/
