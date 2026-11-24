@echo off
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0node\node.exe" (
  set "NODE=%~dp0node\node.exe"
) else (
  set "NODE=node"
)
echo ============================================
echo   题库清洗：只留下能正常用的题
echo ============================================
echo.
echo 支持：Excel 另存的 .csv / .txt / 共享题库.json
echo 样式：两列「题目」「答案」；第一行可以是表头
echo.
if "%~1"=="" (
  set /p BANK=把你的题库文件拖到这里，回车: 
) else (
  set "BANK=%~1"
)
echo.
echo [1/3] 清洗中……
"%NODE%" "%~dp0share-bank.mjs" fix "%BANK%"
if errorlevel 1 (
  echo 清洗失败，检查文件格式后再试。
  pause
  exit /b 1
)
set "CLEAN=清理后的题库.json"
echo.
echo [2/3] 把清洗结果导入本机题库……
"%NODE%" "%~dp0share-bank.mjs" import "%CLEAN%"
echo.
echo [3/3] 完成。文件都在这里：
echo   清理后的题库.json      ^<- 可以发给别人 / 留作备份
echo   需要人工看的行.csv     ^<- 被丢掉的题和原因（可以不管）
echo.
echo 如果「需要人工看的行」里有你想救回来的题，把答案改成字母再导入一次即可。
pause
