' OCS-AI monitor watchdog (ASCII only)
' Checks http://127.0.0.1:8790/api/snapshot; if unreachable, starts the monitor hidden.
' Called by scheduled task every minute (pass any argument to run a single check and exit),
' or run standalone for a resident loop.
Option Explicit
Const INTERVAL_MS = 60000
Const HEALTH_URL = "http://127.0.0.1:8790/api/snapshot"
Dim fso, sh, here, runCmd, logPath
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
runCmd = fso.BuildPath(here, "run-monitor.cmd")
logPath = fso.BuildPath(here, "monitor-watchdog.log")

Function Alive()
  Dim http
  Alive = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 3000, 3000, 3000, 5000
  http.Open "GET", HEALTH_URL, False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then Alive = True
  End If
  Err.Clear
  On Error GoTo 0
End Function

Sub Log(msg)
  On Error Resume Next
  Dim f
  Set f = fso.OpenTextFile(logPath, 8, True)
  f.WriteLine Now & " " & msg
  f.Close
  On Error GoTo 0
End Sub

Sub CheckOnce()
  If Alive() Then
    Log "alive"
  Else
    Log "DOWN -> restarting"
    If fso.FileExists(runCmd) Then
      sh.Run """" & runCmd & """", 0, False
    End If
  End If
End Sub

If WScript.Arguments.Count > 0 Then
  CheckOnce
  WScript.Quit 0
End If

Do
  CheckOnce
  WScript.Sleep INTERVAL_MS
Loop
