@echo off
chcp 65001 >nul
rem 关闭第二账号（accB）的浏览器 -> 清空它的登录态（Cookies / 保存的密码 / 表单记录）-> 重新打开。
rem 用来换账号登录：上一个账号的登录态和"自动填充"都会被清掉，扩展（篡改猴）和题库配置保留。
rem 可选：把 accB 换成别的账号 id，例如「切换第二浏览器账号.cmd accC」。
setlocal
set "ACC=%~1"
if "%ACC%"=="" set "ACC=accB"
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0open-browser-edge.ps1" -Account %ACC% -ClearLogin
echo.
pause
endlocal
