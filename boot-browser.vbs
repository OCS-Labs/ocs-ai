Option Explicit
' Launch the study browser for ONE account after an optional delay.
' Usage: wscript.exe boot-browser.vbs [delayMs] [account]
'        boot-browser.vbs 20000 accB
' Backward compatible: a single numeric argument is treated as delayMs.
Dim fso, sh, here, ps1, delayMs, account, cmd, n
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = fso.BuildPath(here, "open-browser-edge.ps1")
If Not fso.FileExists(ps1) Then
  WScript.Quit 2
End If

delayMs = 20000
account = "default"
n = WScript.Arguments.Count
If n >= 1 Then
  If IsNumeric(WScript.Arguments(0)) Then
    delayMs = CLng(WScript.Arguments(0))
  Else
    account = WScript.Arguments(0)
  End If
End If
If n >= 2 Then account = WScript.Arguments(1)
If delayMs > 0 Then WScript.Sleep delayMs

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """ -Account """ & account & """ -WaitRelay"
sh.Run cmd, 0, False
WScript.Quit 0