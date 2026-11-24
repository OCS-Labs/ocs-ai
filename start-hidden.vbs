' OCS-AI-relay hidden launcher -- ASCII ONLY (WScript reads this file as ANSI)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.Run """" & fso.GetParentFolderName(WScript.ScriptFullName) & "\start.cmd""", 0, False
