# 就地升级：只覆盖程序文件，config.json / usage.log / 快捷方式都不动
# 用法：把新版 zip 拖到 更新.cmd 上；或 powershell -File update.ps1 -Zip <包路径>
param([string]$Zip)

$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot

Write-Host ''
Write-Host '==============================================' -ForegroundColor Cyan
Write-Host '   OCS / 网课 AI 答题中继 · 就地升级' -ForegroundColor Cyan
Write-Host '==============================================' -ForegroundColor Cyan
Write-Host ''

if (-not $Zip) {
    $Zip = Read-Host '把新版 zip 的完整路径粘进来（可以直接把文件拖进这个窗口）'
    $Zip = $Zip.Trim('"').Trim()
}
if (-not (Test-Path $Zip)) {
    Write-Host ('找不到文件：' + $Zip) -ForegroundColor Red
    Read-Host '按回车关闭'
    exit 1
}

$tmp = Join-Path $env:TEMP ('ocs-update-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip, $tmp)
    $src = Get-ChildItem $tmp -Directory | Select-Object -First 1
    if (-not $src -or -not (Test-Path (Join-Path $src.FullName 'server.mjs'))) {
        Write-Host '这个 zip 里没找到 server.mjs，可能不是答题包' -ForegroundColor Red
        throw 'bad package'
    }
    Write-Host ('来源：' + $src.FullName) -ForegroundColor Gray

    $version = 'unknown'
    try { $version = (Get-Content (Join-Path $src.FullName 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch {}
    Write-Host ('新版本：' + $version) -ForegroundColor Yellow

    # 1) 停服务（只停本目录的）
    Write-Host ''
    Write-Host '1. 停止当前服务' -ForegroundColor Cyan
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -match [regex]::Escape($here) -and $_.CommandLine -match 'server\.mjs' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('   已停止 pid ' + $_.ProcessId) -ForegroundColor Green }
    Start-Sleep -Milliseconds 800

    # 2) 覆盖程序文件（白名单，绝不碰 config.json / usage.log）
    Write-Host ''
    Write-Host '2. 覆盖程序文件' -ForegroundColor Cyan
    # 白名单（v2.4.0 起与账号体系/功能变化同步维护）：程序文件全量覆盖；
    # config.json / usage.log / accounts.json / answer-mode.json 等运行期数据绝不覆盖。
    $files = @('server.mjs', 'manifest.json', 'check.ps1', 'settings.ps1', 'uninstall.ps1',
               'install.ps1', 'install-silent.ps1', 'README.md', '校验与说明.md',
               'mailer.mjs', 'face.html', 'face.mjs', 'tray.ps1', 'open-browser-edge.ps1',
               'ocs-autostart-companion.user.js', 'report-watch.mjs', 'auto-inspect.mjs', 'inspect-plan.json',
               'jcdkz.ps1', 'model-settings.ps1', 'share-bank.mjs', 'refresh-boot-url.mjs', 'tray-fish.ico', 'config.example.json', 'update.ps1', 'monitor/monitor.mjs',
               '使用教程.md', '使用教程.pdf', '题库配置.txt', 'LICENSE', 'docs/CHANGELOG.md', 'docs/文件索引.md', 'docs/故障速查-浏览器窗口起来后又消失.md', '多账号使用说明.md',
               'start.cmd', 'start-hidden.vbs', 'watchdog.vbs', 'boot-browser.vbs', 'start-inspect-hidden.vbs',
               '安装.cmd', '静默安装.cmd', '自检.cmd', '调整设置.cmd', '卸载.cmd',
               '启动（可见窗口）.cmd', '启动（手动）.cmd', '启动（托盘）.cmd',
               '开启开机自启.cmd', '开启开机自启.ps1', '关闭开机自启.cmd', '关闭开机自启.ps1',
               '切换版本（回滚与恢复）.ps1', '回滚（撤销答题模型功能）.cmd', '恢复答题模型功能.cmd')
    $n = 0
      $skipped = @()
      $fatal = $false
      foreach ($f in $files) {
        $s = Join-Path $src.FullName $f
        if (-not (Test-Path $s)) { continue }
        $dst = Join-Path $here $f; $dstDir = Split-Path -Parent $dst; if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Force -Path $dstDir | Out-Null }
        $copied = $false
        for ($try = 1; $try -le 3; $try++) {
            try { Copy-Item $s $dst -Force -ErrorAction Stop; $copied = $true; break }
            catch { Start-Sleep -Milliseconds 400 }
        }
        if ($copied) { $n++ }
        else {
            $ext = [IO.Path]::GetExtension($f).ToLower()
            if ($ext -in '.pdf', '.md', '.txt', '.docx') {
                $skipped += $f
            } else {
                Write-Host ('   [失败] 覆盖不了 ' + $f + '：' + $_.Exception.Message) -ForegroundColor Red
                $fatal = $true
            }
        }
      }
    Get-ChildItem $src.FullName -Filter 'OCS-*.user.js' | ForEach-Object { Copy-Item $_.FullName (Join-Path $here $_.Name) -Force; $n++ }
    Write-Host ('   已更新 ' + $n + ' 个文件（config.json / usage.log 未动）') -ForegroundColor Green
    if ($skipped.Count -gt 0) {
        Write-Host ('   跳过（文件被占用）：' + ($skipped -join '、')) -ForegroundColor Yellow
        Write-Host '   最常见的是你正开着「使用教程.pdf」——关掉后重新解压覆盖即可，不影响答题。' -ForegroundColor DarkGray
    }
    if ($fatal) {
        Write-Host ''
        Write-Host '   有程序文件没覆盖成功，升级不完整；请关掉相关程序后再跑一次 更新.cmd。' -ForegroundColor Red
        Read-Host '按回车退出'
        exit 1
    }

    # 3) 重启（先试隐藏启动脚本，不行就直接拉 node）
    Write-Host ''
    Write-Host '3. 重启服务' -ForegroundColor Cyan
    $port0 = 8787
    try { $port0 = (Get-Content (Join-Path $here 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json).port } catch {}
    function Test-Up($p) {
        try { $r = Invoke-RestMethod ("http://127.0.0.1:$p/health") -TimeoutSec 3; return $r } catch { return $null }
    }
    $trayCmd = Join-Path $here '启动（托盘）.cmd'
    $vbs = Join-Path $here 'start-hidden.vbs'
    if (Test-Path $trayCmd) {
        Start-Process -FilePath 'C:\Windows\System32\cmd.exe' -ArgumentList '/c', ('""' + $trayCmd + '"" /silent') -WindowStyle Hidden
    } elseif (Test-Path $vbs) {
        Start-Process 'C:\Windows\System32\wscript.exe' -ArgumentList ('"' + $vbs + '"')
    }
    Start-Sleep -Seconds 3
    $h = Test-Up $port0
    if (-not $h) {
        Write-Host '   隐藏启动没起来，改用直接拉起' -ForegroundColor Yellow
        # 包内 node 优先，缺了退到系统 node（源码包按 .gitignore 不带 node\）
        $nodeRun = Join-Path $here 'node\node.exe'
        if (-not (Test-Path $nodeRun)) {
            $sysNode = Get-Command node -ErrorAction SilentlyContinue | Where-Object { $_.CommandType -eq 'Application' } | Select-Object -First 1
            if ($sysNode) { $nodeRun = $sysNode.Source }
        }
        if ($nodeRun -and (Test-Path $nodeRun)) {
            Start-Process -FilePath $nodeRun -ArgumentList 'server.mjs' -WorkingDirectory $here -WindowStyle Hidden
        } else {
            Write-Host '   找不到 Node 运行时（node\node.exe 与系统 node 都没有），请重新解压带运行时的完整包' -ForegroundColor Red
        }
        Start-Sleep -Seconds 3
    }

    # 4) 验证
    Write-Host ''
    Write-Host '4. 验证' -ForegroundColor Cyan
    $port = $port0
    $ok = $false
    for ($i = 0; $i -lt 10; $i++) {
        try {
            $h = Invoke-RestMethod ("http://127.0.0.1:$port/health") -TimeoutSec 3
            Write-Host ('   /health -> version=' + $h.version + '  ok=' + $h.ok) -ForegroundColor Green
            if ($h.warnings -and $h.warnings.Count -gt 0) {
                foreach ($w in $h.warnings) { Write-Host ('   ! ' + $w) -ForegroundColor Yellow }
            }
            $ok = $true
            break
        } catch { Start-Sleep -Seconds 1 }
    }
    if (-not $ok) { Write-Host '   服务没起来：双击桌面「AI 答题中继」再试' -ForegroundColor Red }

    Write-Host ''
    Write-Host '完成。题库配置和 API Key 都保留，浏览器那边不用动。' -ForegroundColor Green
} catch {
    Write-Host ('升级失败：' + $_.Exception.Message) -ForegroundColor Red
} finally {
    Start-Sleep -Milliseconds 500
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host ''
    Read-Host '按回车关闭'
}
