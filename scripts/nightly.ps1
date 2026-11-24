#requires -Version 5.1
<#
  夜间段调度包装：给 Windows 计划任务用（23:00 触发）。

  行为：
    - 调 scripts\publish.ps1（只生成待批准包，不 commit、不 push）
    - publish 返回 3（本机正在使用）时，等 30 分钟再试，最多 4 次
    - 过了次日 01:00 不再尝试（避免把包生成在没人看的时段）
    - 日志追加到 release-pending\nightly.log

  退出码：0 = 包已生成（或本次无变更）；1 = 全部尝试后仍失败；2 = 超过时间窗放弃
#>
[CmdletBinding()]
param([int]$MaxAttempts = 4, [int]$IntervalMinutes = 30)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
$pendingDir = Join-Path $root "release-pending"
New-Item -ItemType Directory -Force -Path $pendingDir | Out-Null
$logPath = Join-Path $pendingDir "nightly.log"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$nl = [string][char]13 + [string][char]10

function Log([string]$m) {
    $line = (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "  " + $m
    [IO.File]::AppendAllText($logPath, $line + $nl, $utf8)
    Write-Host $line
}

$deadline = (Get-Date).Date.AddDays(1).AddHours(1)
Log ("夜间段开始（最多 " + $MaxAttempts + " 次，间隔 " + $IntervalMinutes + " 分钟，截止 " + $deadline.ToString("MM-dd HH:mm") + "）")

$attempt = 0
$finalCode = 1
while ($attempt -lt $MaxAttempts) {
    if ((Get-Date) -ge $deadline) { Log "已过截止时间，放弃本次发布"; $finalCode = 2; break }
    $attempt++
    Log ("第 " + $attempt + " 次尝试：调用 publish.ps1")
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root "scripts\publish.ps1")
    $code = $LASTEXITCODE
    Log ("publish.ps1 退出码 " + $code)
    if ($code -eq 0) { Log "待批准包已生成，夜间段结束"; $finalCode = 0; break }
    if ($code -eq 2) { Log "隐私门禁未通过，停止（不改任何东西）"; $finalCode = 1; break }
    if ($code -eq 4) { Log "版本不一致，停止（需人工修 manifest/CHANGELOG）"; $finalCode = 1; break }
    if ($code -eq 3) {
        if ($attempt -ge $MaxAttempts) { Log "已达最大尝试次数，放弃"; $finalCode = 2; break }
        $next = (Get-Date).AddMinutes($IntervalMinutes)
        if ($next -ge $deadline) { Log "下次重试会超过截止时间，放弃"; $finalCode = 2; break }
        Log ("本机正在使用，等 " + $IntervalMinutes + " 分钟（约 " + $next.ToString("HH:mm") + "）再试")
        Start-Sleep -Seconds ($IntervalMinutes * 60)
        continue
    }
    Log "非预期退出码，停止"; $finalCode = 1; break
}

Log ("夜间段结束，退出码 " + $finalCode)

# 失败/放弃也要通知：夜里没人盯着，静默失败等于没做
if ($finalCode -ne 0) {
    $notifyScript = Join-Path $PSScriptRoot "notify.ps1"
    if (Test-Path $notifyScript) {
        . $notifyScript
        $nl2 = [string][char]13 + [string][char]10
        $b = @()
        if ($finalCode -eq 2) { $b += "ocs-ai 自动发布 · 夜间段放弃（时间窗内一直没等到空闲）" }
        else { $b += "ocs-ai 自动发布 · 夜间段未完成" }
        $b += ""
        $b += "退出码：" + $finalCode
        $b += "尝试次数：" + $attempt + " / " + $MaxAttempts
        $b += "时间：" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
        $b += "日志：" + $logPath
        $b += ""
        $b += "1 = 隐私门禁命中或其它错误（看 nightly.log 最后几行与 release-pending\gate.log）"
        $b += "2 = 时间窗内一直忙，没生成包（不影响任何数据）"
        $b += ""
        $b += "本次没有 commit、没有 push。"
        Send-RelayMail -Subject ("[ocs-ai] 夜间段未完成（退出码 " + $finalCode + "）") -Body ($b -join $nl2) | Out-Null
    }
}
exit $finalCode
