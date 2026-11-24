' OCS-AI-relay watchdog -- ASCII ONLY (WScript reads this file as ANSI)
' Checks http://127.0.0.1:8787/health every 600 seconds and restarts the relay when it is down.

Const INTERVAL_MS = 600000
Const HEALTH_URL = "http://127.0.0.1:8787/health"

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
startCmd = base & "\start.cmd"
logFile = sh.ExpandEnvironmentStrings("%TEMP%") & "\ocs-ai-relay-watchdog.log"

Function RelayAlive()
  Dim http
  RelayAlive = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 3000, 3000, 3000, 5000
  http.open "GET", HEALTH_URL, False
  http.send
  If Err.Number = 0 Then
    If http.status = 200 Then RelayAlive = True
  End If
  On Error GoTo 0
End Function

Sub Note(msg)
  Dim f
  On Error Resume Next
  Set f = fso.OpenTextFile(logFile, 8, True)
  f.WriteLine Now & "  " & msg
  f.Close
  On Error GoTo 0
End Sub

Sub CheckOnce()
  If RelayAlive() Then
    Note "alive"
  Else
    Note "DOWN -> restarting"
    sh.Run """" & startCmd & """", 0, False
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
