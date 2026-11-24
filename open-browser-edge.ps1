# 独立浏览器（Edge 优先）：单独 profile + 关闭遮挡/节流，窗口被盖住也能继续跑
# 多账号：-Account 指定账号。default 用 browser-profile-edge，其它账号用 browser-profile-edge-<账号>
param(
    [switch]$DryRun,
    [string]$Url,
    [switch]$WaitRelay,
    [string]$Account = 'default',
    [string]$WindowSize = '',
    [string]$WindowPos = '',
    [switch]$ClearLogin,
    [switch]$Yes
)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

# 启动日志：早期分支（比如 -ClearLogin 失败）也要能写，所以函数定义放在最前面
function Write-LaunchLog($msg) {
    try { Add-Content -LiteralPath (Join-Path $here 'browser-launch.log') -Value ((Get-Date -Format 'HH:mm:ss') + ' [' + $Account + '] ' + $msg) -Encoding UTF8 } catch {}
}

# ---------- 账号表（accounts.json 是配置，磁盘目录是事实；这里只读配置） ----------
$accountsFile = Join-Path $here 'accounts.json'
function Get-Accounts {
    if (-not (Test-Path -LiteralPath $accountsFile)) { return @() }
    try {
        $raw = Get-Content -LiteralPath $accountsFile -Raw -Encoding UTF8
        $j = $raw | ConvertFrom-Json
        if ($j -and $j.accounts) { return @($j.accounts) }
    } catch {
        Write-Host ('accounts.json 解析失败，按单账号处理：' + $_.Exception.Message) -ForegroundColor Yellow
    }
    return @()
}
$allAccounts = @(Get-Accounts)
$acc = $null
foreach ($a in $allAccounts) { if ("$($a.id)" -eq $Account) { $acc = $a; break } }
if (-not $acc -and $Account -ne 'default') {
    Write-Host ('账号 ' + $Account + ' 未在 accounts.json 中登记，仍按该账号名创建 profile。') -ForegroundColor Yellow
}

# ---------- profile 目录 ----------
$profileName = if ($Account -and $Account -ne 'default') { 'browser-profile-edge-' + $Account } else { 'browser-profile-edge' }
$profileDir = Join-Path $here $profileName
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

# ---------- URL 优先级：-Url > 位置参数 > accounts.json.url > boot-url-<账号>.local.txt > boot-url.local.txt > boot-url-<账号>.txt > boot-url.txt > 默认首页 ----------
# .local.txt 是给「真实课程 URL（含 enc/cpi）」用的：已被 .gitignore 忽略，不会把课程参数提交进 git。
$targetUrl = ''
if ($acc -and $acc.url) { $targetUrl = "$($acc.url)".Trim() }
if (-not $targetUrl) {
    $bootCandidates = @()
    if ($Account) { $bootCandidates += (Join-Path $here ('boot-url-' + $Account + '.local.txt')) }
    $bootCandidates += (Join-Path $here 'boot-url.local.txt')
    if ($Account) { $bootCandidates += (Join-Path $here ('boot-url-' + $Account + '.txt')) }
    $bootCandidates += (Join-Path $here 'boot-url.txt')
    foreach ($bootUrlFile in $bootCandidates) {
        if (-not (Test-Path -LiteralPath $bootUrlFile)) { continue }
        foreach ($line in (Get-Content -LiteralPath $bootUrlFile -Encoding UTF8)) {
            $t = "$line".Trim()
            if ($t -and -not $t.StartsWith('#')) { $targetUrl = $t; break }
        }
        if ($targetUrl) { break }
    }
}
if ($args.Count -gt 0 -and $args[0]) { $targetUrl = $args[0] }
if ($Url) { $targetUrl = $Url }
if (-not $targetUrl) { $targetUrl = 'https://mooc1.chaoxing.com/' }

# ---------- 窗口尺寸/位置：-WindowSize/-WindowPos > accounts.json > 按账号序号错开 ----------
if (-not $WindowSize -and $acc -and $acc.windowSize) { $WindowSize = "$($acc.windowSize)" }
if (-not $WindowPos -and $acc -and $acc.windowPos) { $WindowPos = "$($acc.windowPos)" }
if (-not $WindowSize) { $WindowSize = '1600,900' }
if (-not $WindowPos) {
    $idx = 0
    for ($i = 0; $i -lt $allAccounts.Count; $i++) { if ("$($allAccounts[$i].id)" -eq $Account) { $idx = $i; break } }
    $WindowPos = ((60 + $idx * 80) -as [string]) + ',' + ((40 + $idx * 60) -as [string])
}

function Find-Browser {
    $cands = @(
        @{ name = 'Edge';   path = (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') },
        @{ name = 'Edge';   path = (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') },
        @{ name = 'Chrome'; path = (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe') },
        @{ name = 'Chrome'; path = (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe') },
        @{ name = 'Chrome'; path = (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe') }
    )
    foreach ($c in $cands) { if ($c.path -and (Test-Path $c.path)) { return $c } }
    return $null
}

$b = Find-Browser
if (-not $b) {
    Write-Host '没找到 Chrome 或 Edge。装了其中一个再试。' -ForegroundColor Red
    if (-not $DryRun) { Read-Host '按回车关闭' }
    exit 1
}

$flags = @(
    ('--user-data-dir=' + $profileDir),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    ('--window-size=' + $WindowSize),
    ('--window-position=' + $WindowPos),
    '--new-window'
)

# ---------- 账号隔离：disableSync ----------
# 为什么需要它：这台机器的 Windows 登录账号是微软账号，Edge 新 profile 一启动就会自动签名，
# 一签名云同步就把「别的 profile 存过的密码」拉回 Login Data，学习通登录页于是预填上一个账号。
# 所以对「必须各登各的学习通」的账号，在 accounts.json 里写 "disableSync": true，
# 启动时加 --disable-sync，从进程层面把同步断掉（不改 profile 里的登录态，只影响本次运行）。
$disableSync = $false
if ($acc -and $acc.disableSync) { $disableSync = [bool]$acc.disableSync }
if ($disableSync) { $flags += '--disable-sync' }

# ---------- CDP 调试端口：只有 accounts.json 里该账号填了 cdpPort 才开；留空＝不开（默认全关） ----------
$cdpPort = 0
if ($acc -and $acc.cdpPort) { $cdpPort = [int]$acc.cdpPort }
if ($cdpPort -gt 0) { $flags += ('--remote-debugging-port=' + $cdpPort) }
$flags += $targetUrl

if ($DryRun) {
    Write-Host ('DRY-RUN 账号: ' + $Account)
    Write-Host ('DRY-RUN 选中浏览器: ' + $b.name)
    Write-Host ('DRY-RUN 可执行文件: ' + $b.path)
    Write-Host ('DRY-RUN profile 目录: ' + $profileDir)
    Write-Host ('DRY-RUN 窗口: ' + $WindowSize + ' @ ' + $WindowPos)
    Write-Host ('DRY-RUN 目标网址: ' + $targetUrl)
    Write-Host ('DRY-RUN 调试端口: ' + $(if ($cdpPort -gt 0) { $cdpPort } else { '不开' }))
    Write-Host ('DRY-RUN 禁用云同步: ' + $(if ($disableSync) { '是（--disable-sync）' } else { '否' }))
    if ($ClearLogin) { Write-Host 'DRY-RUN 清空登录态: 是（关闭该账号浏览器 → 备份并移走 Cookies/登录数据 → 关掉密码同步）' }
    Write-Host ('DRY-RUN 参数: ' + ($flags -join ' '))
    exit 0
}

# ---------- -ClearLogin：切换账号前把该 profile 的登录态清干净 ----------
# 要点：① 必须先关掉这个 profile 的浏览器，否则 Edge 退出时会把内存里的 cookie 写回来；
#       ② 只删 Cookies / Login Data / Web Data，扩展（篡改猴）和题库配置不动；
#       ③ 这个 profile 如果还连着微软账号，云端同步会在几分钟内把保存的密码拉回来，
#          所以顺手把「密码同步 / 保存密码」关掉，否则清了也白清。
if ($ClearLogin) {
    if (-not $Yes) {
        Write-Host ('即将关闭账号「' + $Account + '」的浏览器，并清空它的登录态（扩展与题库配置保留）。') -ForegroundColor Yellow
        $ans = Read-Host '确认继续？输入 y 回车确认，其它键取消'
        if ("$ans".Trim().ToLower() -ne 'y') { Write-Host '已取消。' -ForegroundColor Gray; exit 0 }
    }

    function Get-ProfileEdgeProcess {
        $list = @()
        try {
            $list = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction Stop |
                Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($profileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
        } catch { $list = @() }
        return $list
    }

    # ① 关掉这个账号的浏览器（同一个 profile 只允许一个实例；旧进程没退净，新窗口会被静默丢掉）
    $procs = @(Get-ProfileEdgeProcess)
    if ($procs.Count -gt 0) {
        Write-Host ('正在关闭账号「' + $Account + '」的浏览器（' + $procs.Count + ' 个进程）…') -ForegroundColor Yellow
        foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }
        for ($i = 0; $i -lt 20; $i++) {
            Start-Sleep -Milliseconds 500
            $left = @(Get-ProfileEdgeProcess)
            if ($left.Count -eq 0) { break }
            foreach ($p in $left) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }
        }
    } else {
        Write-Host '没有枚举到该账号的 Edge 进程（可能已关掉，也可能系统不允许枚举进程），改用调试端口确认…' -ForegroundColor Gray
    }

    # ①-b 兜底：这个账号的调试端口只属于它，通过它关窗口最稳
    function Test-CdpPortAlive([int]$p) {
        if ($p -le 0) { return $false }
        try {
            $r = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $p + '/json/version') -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
            return ($r.StatusCode -eq 200)
        } catch { return $false }
    }
    if (Test-CdpPortAlive $cdpPort) {
        Write-Host ('浏览器还在（调试端口 ' + $cdpPort + ' 有响应），通过它关闭窗口…') -ForegroundColor Yellow

        # ①-b-1 用 CDP 的 Browser.close（装了 node 时最干净）
        $nodeExe0 = $null
        try { $nodeExe0 = (Get-Command node -ErrorAction Stop).Source } catch { $nodeExe0 = $null }
        if ($nodeExe0) {
            $tmpJs = Join-Path $env:TEMP ('ocs_cdp_close_' + $PID + '.js')
            $js = @'
const port = process.argv[2];
const base = 'http://127.0.0.1:' + port + '/json/version';
fetch(base).then(r => r.json()).then(j => {
  const ws = new WebSocket(j.webSocketDebuggerUrl);
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  ws.onmessage = () => process.exit(0);
  setTimeout(() => process.exit(0), 2500);
}).catch(() => process.exit(2));
'@
            try {
                [System.IO.File]::WriteAllText($tmpJs, $js, (New-Object System.Text.UTF8Encoding($false)))
                & $nodeExe0 $tmpJs $cdpPort | Out-Null
            } catch {}
            try { Remove-Item -LiteralPath $tmpJs -Force -ErrorAction SilentlyContinue } catch {}
        }

        # ①-b-2 没有 node 就退一步：用调试端口自带的 /json/list + /json/close 逐个关页面
        if (Test-CdpPortAlive $cdpPort) {
            try {
                $targets = @(Invoke-RestMethod -Uri ('http://127.0.0.1:' + $cdpPort + '/json/list') -TimeoutSec 3 -ErrorAction Stop)
                foreach ($t in $targets) {
                    if ($t.id) {
                        try { Invoke-WebRequest -Uri ('http://127.0.0.1:' + $cdpPort + '/json/close/' + $t.id) -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop | Out-Null } catch {}
                    }
                }
            } catch {}
        }

        # ①-b-3 还不行就照端口找进程，直接结束它
        if (Test-CdpPortAlive $cdpPort) {
            try {
                $conn = @(Get-NetTCPConnection -LocalPort $cdpPort -State Listen -ErrorAction Stop)[0]
                if ($conn -and $conn.OwningProcess) {
                    Write-Host ('直接结束占用调试端口的进程（PID ' + $conn.OwningProcess + '）…') -ForegroundColor Yellow
                    Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
                }
            } catch {}
        }

        for ($k = 0; $k -lt 25; $k++) {
            Start-Sleep -Milliseconds 400
            if (-not (Test-CdpPortAlive $cdpPort)) { break }
        }
    }
    # ② 备份 + 移走登录态文件
    $defDir = Join-Path $profileDir 'Default'
    $backupDir = Join-Path (Join-Path $here '_backup') ('login_reset_' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    $cleared = 0
    $failed = @()
    foreach ($rel in @('Network\Cookies', 'Network\Cookies-journal', 'Login Data', 'Login Data-journal', 'Login Data For Account', 'Web Data', 'Web Data-journal')) {
        $src = Join-Path $defDir $rel
        if (Test-Path -LiteralPath $src) {
            if (-not (Test-Path -LiteralPath $backupDir)) { New-Item -ItemType Directory -Force -Path $backupDir | Out-Null }
            try {
                Move-Item -LiteralPath $src -Destination (Join-Path $backupDir ($rel -replace '\\', '_')) -Force
                $cleared++
            } catch { $failed += ($rel + '（' + $_.Exception.Message + '）') }
        }
    }

    # ③ 关掉密码同步/保存密码，否则云端会在几分钟内把密码同步回 Login Data
    $prefPath = Join-Path $defDir 'Preferences'
    if (Test-Path -LiteralPath $prefPath) {
        if (-not (Test-Path -LiteralPath $backupDir)) { New-Item -ItemType Directory -Force -Path $backupDir | Out-Null }
        try { Copy-Item -LiteralPath $prefPath -Destination (Join-Path $backupDir 'Preferences.bak.json') -Force } catch {}
        $nodeExe = $null
        try { $nodeExe = (Get-Command node -ErrorAction Stop).Source } catch { $nodeExe = $null }
        $patched = $false
        if ($nodeExe) {
            $tmpJs = Join-Path $env:TEMP ('ocs_prefs_' + $PID + '.js')
            $js = @()
            $js += 'const fs=require("fs");const p=process.argv[2];const j=JSON.parse(fs.readFileSync(p,"utf8"));'
            $js += 'j.sync=j.sync||{};j.sync.passwords=false;j.sync.keep_everything_synced=false;j.sync.autofill=false;'
            $js += 'j.credentials_enable_service=false;j.credentials_enable_autosignin=false;'
            $js += 'fs.writeFileSync(p,JSON.stringify(j));'
            try {
                [System.IO.File]::WriteAllText($tmpJs, ($js -join [Environment]::NewLine), (New-Object System.Text.UTF8Encoding($false)))
                & $nodeExe $tmpJs $prefPath | Out-Null
                if ($LASTEXITCODE -eq 0) { $patched = $true }
            } catch { $patched = $false }
            try { Remove-Item -LiteralPath $tmpJs -Force -ErrorAction SilentlyContinue } catch {}
        }
        if (-not $patched) {
            try {
                $j = Get-Content -LiteralPath $prefPath -Raw -Encoding UTF8 | ConvertFrom-Json
                if (-not $j.sync) { $j | Add-Member -NotePropertyName sync -NotePropertyValue (New-Object psobject) -Force }
                $j.sync | Add-Member -NotePropertyName passwords -NotePropertyValue $false -Force
                $j.sync | Add-Member -NotePropertyName keep_everything_synced -NotePropertyValue $false -Force
                $j.sync | Add-Member -NotePropertyName autofill -NotePropertyValue $false -Force
                $j | Add-Member -NotePropertyName credentials_enable_service -NotePropertyValue $false -Force
                $j | Add-Member -NotePropertyName credentials_enable_autosignin -NotePropertyValue $false -Force
                [System.IO.File]::WriteAllText($prefPath, ($j | ConvertTo-Json -Depth 100 -Compress), (New-Object System.Text.UTF8Encoding($false)))
            } catch { Write-Host ('改 Preferences 失败：' + $_.Exception.Message) -ForegroundColor Yellow }
        }
    }

    if ($cleared -gt 0 -or $failed.Count -gt 0) {
        Write-Host ('已清空账号「' + $Account + '」的登录态：移走 ' + $cleared + ' 个文件。') -ForegroundColor Green
        if ($cleared -gt 0) { Write-Host ('备份在 ' + $backupDir + '（确认没问题后可删）') -ForegroundColor Gray }
        if ($failed.Count -gt 0) { Write-Host ('有文件没清掉：' + ($failed -join '；') + ' —— 请确认浏览器已完全退出后重试。') -ForegroundColor Yellow }
    } else {
        Write-Host ('账号「' + $Account + '」本来就没有登录态文件，直接重开。') -ForegroundColor Gray
    }
    Write-LaunchLog ('login state cleared (' + $cleared + ' files)')
}

# -WaitRelay：开机自启时先等中继（127.0.0.1:8787）就绪，最多 120 秒，再开浏览器
if ($WaitRelay) {
    $healthUrl = 'http://127.0.0.1:8787/health'
    $deadline = (Get-Date).AddSeconds(120)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        try {
            $r = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3 -ErrorAction Stop
            if ($r.ok) { $ready = $true; break }
        } catch { }
        Start-Sleep -Seconds 3
    }
    if ($ready) { Write-Host '中继已就绪（127.0.0.1:8787）' -ForegroundColor Green }
    else { Write-Host '等了 120 秒中继仍未就绪，仍然先打开浏览器；请确认托盘图标在跑。' -ForegroundColor Yellow }
}

if ($Account -ne 'default') {
    Write-Host ('用 ' + $b.name + ' 打开账号「' + $Account + '」的独立窗口（profile：' + $profileName + '）') -ForegroundColor Green
    Write-Host '第一次要在这个窗口里登录该账号的学习通，并装篡改猴 + 导入 OCS 脚本。' -ForegroundColor Gray
} else {
    Write-Host ('用 ' + $b.name + ' 打开独立窗口（单独 profile，第一次要在这窗口里登录学习通）') -ForegroundColor Green
    Write-Host '第一次还要在 edge://extensions/ 里装篡改猴并打开「允许用户脚本」。' -ForegroundColor Gray
}
Write-Host '这个窗口被别的窗口盖住也会继续跑；但别最小化、别关掉、别锁屏。' -ForegroundColor Gray

# ---------- 调试端口校验 ----------
# --remote-debugging-port 只对「全新的浏览器进程」生效：如果该 profile 的浏览器已经在跑，
# 这次启动只会把网址转交给已有进程，端口不会开。所以启动后要探一下，没开就明确告诉用户。

function Test-CdpUp([int]$p) {
    if ($p -le 0) { return $false }
    try {
        $r = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $p + '/json/version') -TimeoutSec 2 -ErrorAction Stop
        return [bool]$r
    } catch { return $false }
}

$cdpWasUp = $false
if ($cdpPort -gt 0) { $cdpWasUp = Test-CdpUp $cdpPort }
if ($cdpPort -gt 0 -and $cdpWasUp) {
    Write-Host ('调试端口 ' + $cdpPort + ' 已经在监听，直接复用现有浏览器窗口。') -ForegroundColor Green
    Write-LaunchLog ('reuse existing browser, cdp ' + $cdpPort + ' already up')
}

Start-Process -FilePath $b.path -ArgumentList $flags

if ($cdpPort -gt 0 -and -not $cdpWasUp) {
    # 最多等 10 秒，让新进程把调试端口起起来
    $ok = $false
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 1000
        if (Test-CdpUp $cdpPort) { $ok = $true; break }
    }
    if ($ok) {
        Write-Host ('调试端口 ' + $cdpPort + ' 已就绪。') -ForegroundColor Green
        Write-LaunchLog ('cdp up on ' + $cdpPort)
    } else {
        $msg = '调试端口 ' + $cdpPort + ' 没起来：该账号的浏览器此前已经在运行，新进程只是把网址转交给了旧进程，' +
               '--remote-debugging-port 不会作用到旧进程上。要让它生效，请把这个账号的浏览器窗口全部关掉，' +
               '再从托盘点一次「独立浏览器' + $(if ($Account -eq 'default') { '' } else { ' · ' + $Account }) + '」。'
        Write-Host $msg -ForegroundColor Yellow
        Write-LaunchLog ('cdp ' + $cdpPort + ' NOT up — profile already in use, close the browser first')
    }
}