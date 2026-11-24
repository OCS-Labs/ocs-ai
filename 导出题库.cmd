@echo off
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0node\node.exe" (
  set "NODE=%~dp0node\node.exe"
) else (
  set "NODE=node"
)
echo 导出题库：把本机答过的题打包成可分享的文件
echo.
"%NODE%" "%~dp0share-bank.mjs" export
echo.
echo 打开所在文件夹：%~dp0
start "" "%~dp0"
pause
