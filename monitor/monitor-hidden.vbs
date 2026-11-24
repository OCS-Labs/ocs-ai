' OCS-AI monitor launcher (ASCII only)
' Runs run-monitor.cmd hidden and detached.
Option Explicit
Dim fso, sh, here, runCmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
runCmd = fso.BuildPath(here, "run-monitor.cmd")
If Not fso.FileExists(runCmd) Then
  WScript.Quit 2
End If
sh.Run """" & runCmd & """", 0, False
WScript.Quit 0
