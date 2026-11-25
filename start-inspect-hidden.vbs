' start-inspect-hidden.vbs —— 后台启动自动监察窗口（关闭终端也不影响），控制台输出写 tmp\auto-inspect\run-console.log
Option Explicit
Dim fso, sh, here, logDir, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
logDir = here & "\tmp\auto-inspect"
If Not fso.FolderExists(logDir) Then fso.CreateFolder logDir
cmd = "cmd /c cd /d " & Chr(34) & here & Chr(34) & " && node auto-inspect.mjs run >> " & Chr(34) & logDir & "\run-console.log" & Chr(34) & " 2>&1"
sh.Run cmd, 0, False