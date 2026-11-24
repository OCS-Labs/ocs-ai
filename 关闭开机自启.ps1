# 关闭开机自启（保留程序，只是不再自动跑）
param([switch]$DryRun)
$ErrorActionPreference = 'Continue'
$startup = [Environment]::GetFolderPath('Startup')
$lnks = @('AI 答题中继（自检）.lnk', 'AI 答题中继.lnk')
$task = 'OCS-AI-Relay-Watchdog'

Write-Host '=== 关闭开机自启 ===' -ForegroundColor Cyan
if ($DryRun) { Write-Host '(预览模式：只看会做什么，不改动)' -ForegroundColor Yellow }

foreach ($n in $lnks) {
    $p = Join-Path $startup $n
    if (Test-Path $p) {
        if ($DryRun) { Write-Host ('会删除启动项: ' + $p) }
        else { Remove-Item $p -Force -ErrorAction SilentlyContinue; Write-Host ('已删除启动项: ' + $p) -ForegroundColor Green }
    }
}

$q = schtasks /Query /TN $task 2>$null
if ($LASTEXITCODE -eq 0) {
    if ($DryRun) { Write-Host ('会删除计划任务: ' + $task) }
    else {
        schtasks /Delete /TN $task /F | Out-Null
        Write-Host ('已删除计划任务: ' + $task) -ForegroundColor Green
    }
} else {
    Write-Host '计划任务不存在（可能已经关过）' -ForegroundColor Gray
}

if (-not $DryRun) {
    Write-Host ''
    Write-Host '以后想用就双击「启动（托盘）.cmd」，用完右键托盘「退出」。' -ForegroundColor Cyan
    Write-Host '想恢复自启：双击「开启开机自启.cmd」。' -ForegroundColor Gray
}
if ($DryRun) { Write-Host '（预览结束，没有做任何改动）' -ForegroundColor Yellow }
Write-Host ''
if (-not $DryRun) { Read-Host '按回车关闭' | Out-Null }
