@echo off
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0node\node.exe" (
  set "NODE=%~dp0node\node.exe"
) else (
  set "NODE=node"
)
if "%~1"=="" (
  echo 导入题库：合并别人分享的题库 / 你自己的题库
  echo.
  echo 支持的文件：
  echo   1. 共享题库-xxxx.json   别人用「导出题库.cmd」生成的
  echo   2. Excel 另存的 .csv     两列：题目 / 答案（第一行可以是表头）
  echo   3. 文本 .txt             每行一题，用 TAB 或 ^|^| 分隔
  echo.
  echo Excel 怎么做：只留「题目」「答案」两列 - 文件 - 另存为 -
  echo   格式选「CSV UTF-8（逗号分隔）」 - 保存 - 把这个 csv 拖进来
  echo.
  set /p BANK=题库文件路径（可直接把文件拖进来）: 
) else (
  set "BANK=%~1"
)
"%NODE%" "%~dp0share-bank.mjs" import "%BANK%"
echo.
echo 提示：导入只做合并，不会删掉你已有的题。
pause
