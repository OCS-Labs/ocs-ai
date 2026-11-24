#requires -Version 5.1
<#
  注册 / 注销夜间发布段计划任务（只需在普通窗口跑一次）。

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-task.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-task.ps1 -Remove
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-task.ps1 -At 22:30

  设计：
    - 运行身份 = 当前用户，LogonType=Interactive（仅登录时运行，不需要存密码）
    - 只调 scripts\nightly.ps1（生成待批准包），绝不 commit / push
    - 关机错过的触发不会补跑（StartWhenAvailable=false），避免早上开机凭空生成过期包
    - 执行时限 3 小时，多实例策略 IgnoreNew（前一次还在跑就不重入）
#>
[CmdletBinding()]
param(
    [string]$Name = "ocs-ai-release-nightly",
    [string]$At = "23:00",
    [switch]$Remove
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$root = Split-Path $PSScriptRoot -Parent
$nightly = Join-Path $root "scripts\nightly.ps1"

if ($Remove) {
    $t = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    if (-not $t) { Write-Host "没有名为 $Name 的任务。" -ForegroundColor Yellow; exit 0 }
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false
    Write-Host "已注销任务：$Name" -ForegroundColor Green
    exit 0
}

if (-not (Test-Path $nightly)) { Write-Host "找不到 $nightly" -ForegroundColor Red; exit 1 }

$psExe = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
if (-not (Test-Path $psExe)) { $psExe = "powershell.exe" }

$action = New-ScheduledTaskAction -Execute $psExe -Argument ("-NoProfile -ExecutionPolicy Bypass -File """ + $nightly + """") -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew -StartWhenAvailable:$false
$principal = New-ScheduledTaskPrincipal -UserId ("$env:USERDOMAIN\$env:USERNAME") -LogonType Interactive -RunLevel Limited

if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) {
    Write-Host "已有同名任务，先移除。" -ForegroundColor Yellow
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false
}

Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description "ocs-ai 夜间发布段：$At 生成待批准包（忙则30分钟后重试，最多4次，01:00截止）。只生成包，不推送。" | Out-Null

$t = Get-ScheduledTask -TaskName $Name
$info = Get-ScheduledTaskInfo -TaskName $Name
Write-Host ""
Write-Host "已注册计划任务" -ForegroundColor Green
Write-Host ("  名称     : " + $t.TaskName)
Write-Host ("  状态     : " + $t.State)
Write-Host ("  运行身份 : " + $t.Principal.UserId + "（" + $t.Principal.LogonType + " / " + $t.Principal.RunLevel + "）")
Write-Host ("  触发     : " + $t.Triggers[0].StartBoundary)
Write-Host ("  下次运行 : " + $info.NextRunTime)
Write-Host ("  动作     : " + $t.Actions[0].Execute)
Write-Host ("  参数     : " + $t.Actions[0].Arguments)
Write-Host ("  工作目录 : " + $t.Actions[0].WorkingDirectory)
Write-Host ("  执行时限 : " + $t.Settings.ExecutionTimeLimit)
Write-Host ("  多实例   : " + $t.Settings.MultipleInstances)
Write-Host ""
Write-Host "立即试跑一次（不会推送，只生成待批准包）：" -ForegroundColor Cyan
Write-Host ("  Start-ScheduledTask -TaskName """ + $Name + """") -ForegroundColor Cyan
Write-Host "查看结果：" -ForegroundColor Cyan
Write-Host ("  Get-ScheduledTaskInfo -TaskName """ + $Name + """ | Format-List") -ForegroundColor Cyan
Write-Host "  release-pending\nightly.log" -ForegroundColor Cyan
