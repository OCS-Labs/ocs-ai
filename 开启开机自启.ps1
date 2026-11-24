# 开启开机自启（写回启动项 + 计划任务）
param([switch]$DryRun)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup 'AI 答题中继（自检）.lnk'
$trayCmd = Join-Path $here '启动（托盘）.cmd'
$watchdog = Join-Path $here 'watchdog.vbs'
$task = 'OCS-AI-Relay-Watchdog'

Write-Host '=== 开启开机自启 ===' -ForegroundColor Cyan
if ($DryRun) { Write-Host '(预览模式：只看会做什么，不改动)' -ForegroundColor Yellow }

if (-not (Test-Path $trayCmd)) {
    Write-Host ('找不到启动脚本: ' + $trayCmd) -ForegroundColor Red
    Read-Host '按回车关闭' | Out-Null
    exit 1
}

if ($DryRun) { Write-Host ('会写启动项: ' + $lnkPath) }
else {
    $ws = New-Object -ComObject WScript.Shell
    $s = $ws.CreateShortcut($lnkPath)
    $s.TargetPath = 'C:\Windows\System32\cmd.exe'
    $s.Arguments = '/c ""' + $trayCmd + '"" /silent'
    $s.WorkingDirectory = $here
    $s.WindowStyle = 7
    $s.Save()
    Write-Host ('已写启动项: ' + $lnkPath) -ForegroundColor Green
}

if (Test-Path $watchdog) {
    if ($DryRun) { Write-Host ('会建计划任务: ' + $task) }
    else {
        schtasks /Create /TN $task /TR ('wscript.exe "' + $watchdog + '" once') /SC MINUTE /MO 1 /RL LIMITED /F | Out-Null
        Write-Host ('已建计划任务: ' + $task + '（每分钟检查一次，挂了自动拉起）') -ForegroundColor Green
    }
} else {
    Write-Host '没找到 watchdog.vbs，跳过计划任务' -ForegroundColor Yellow
}

if ($DryRun) { Write-Host '（预览结束，没有做任何改动）' -ForegroundColor Yellow }
Write-Host ''
if (-not $DryRun) { Read-Host '按回车关闭' | Out-Null }
