# OCS AI 答题中继 —— 卸载
# 用法：双击 卸载.cmd；或 powershell -File uninstall.ps1 -DryRun 只看会做什么
param([switch]$DryRun)

$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot
$done = 0

Write-Host ''
Write-Host '==============================================' -ForegroundColor Cyan
Write-Host '   OCS / 网课 AI 答题中继 · 卸载' -ForegroundColor Cyan
Write-Host '==============================================' -ForegroundColor Cyan
Write-Host ''
if ($DryRun) { Write-Host '（DryRun：只显示会做什么，不实际执行）' -ForegroundColor Yellow }

# 1) 停服务
Write-Host '1. 停止本地服务' -ForegroundColor Cyan
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match [regex]::Escape($here) -and $_.CommandLine -match 'server\.mjs' }
if ($procs) {
    foreach ($p in $procs) {
        if ($DryRun) { Write-Host ("   会结束进程 PID " + $p.ProcessId) -ForegroundColor Gray }
        else { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $done++; Write-Host ("   已结束 pid " + $p.ProcessId) -ForegroundColor Green }
    }
} else {
    Write-Host '   没有在跑的中继进程' -ForegroundColor Gray
}

# 2) 删快捷方式与启动项
Write-Host ''
Write-Host '2. 删除快捷方式与开机自启' -ForegroundColor Cyan
$desktop = [Environment]::GetFolderPath('Desktop')
$startup = [Environment]::GetFolderPath('Startup')
$lnks = @(
    (Join-Path $desktop 'AI 答题中继.lnk'),
    (Join-Path $startup 'AI 答题中继（自检）.lnk')
)
$ws = New-Object -ComObject WScript.Shell
foreach ($l in $lnks) {
    if (-not (Test-Path $l)) { continue }
    # 只处理"指向本文件夹"的快捷方式，避免误删别的副本
    $sc = $ws.CreateShortcut($l)
    $mine = (($sc.TargetPath + ' ' + $sc.Arguments) -like ('*' + $here + '*'))
    if (-not $mine) {
        Write-Host ("   跳过（不属于本文件夹）：" + (Split-Path $l -Leaf)) -ForegroundColor Gray
        continue
    }
    if ($DryRun) { Write-Host ("   会删除 " + $l) -ForegroundColor Gray }
    else { Remove-Item $l -Force -ErrorAction SilentlyContinue; $done++; Write-Host ("   已删除 " + (Split-Path $l -Leaf)) -ForegroundColor Green }
}
if (-not ($lnks | Where-Object { Test-Path $_ })) { Write-Host '   没有需要删的快捷方式' -ForegroundColor Gray }

# 3) 程序文件夹
Write-Host ''
Write-Host '3. 程序文件夹' -ForegroundColor Cyan
Write-Host ("   位置：" + $here) -ForegroundColor Gray
if ($DryRun) {
    Write-Host '   （实际卸载时会问你要不要删掉整个文件夹）' -ForegroundColor Gray
} else {
    $ans = Read-Host '   要连程序文件夹一起删掉吗？输入 y 删除，直接回车保留'
    if ($ans -eq 'y') {
        Write-Host '   关闭窗口后删除…' -ForegroundColor Yellow
        Start-Process 'cmd.exe' -ArgumentList '/c','timeout /t 2 >nul & rmdir /s /q "' + $here + '"' -WindowStyle Hidden
        Write-Host ''
        Write-Host '完成：窗口关闭后文件夹会被删除。' -ForegroundColor Green
        Read-Host '按回车关闭'
        exit 0
    }
}

Write-Host ''
Write-Host ("完成：共处理 " + $done + " 项。") -ForegroundColor Green
Write-Host '浏览器里的 OCS 脚本需要你自己在篡改猴管理面板里停用/删除。' -ForegroundColor Gray
Write-Host ''
Read-Host '按回车关闭'
