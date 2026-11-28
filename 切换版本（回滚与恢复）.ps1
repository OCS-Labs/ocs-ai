# 回滚 / 恢复：中继服务与浮窗脚本两档互切
#   回滚（撤销答题模型功能）.cmd  -> -Mode orig  （回到加功能之前的版本）
#   恢复答题模型功能.cmd         -> -Mode new   （把功能再装回来）
# 自测用：-Here <目录> -Port <端口> -SkipRestart
param(
  [ValidateSet('orig','new')][string]$Mode = 'orig',
  [string]$Here = '',
  [int]$Port = 8787,
  [switch]$SkipRestart
)

$ErrorActionPreference = 'Stop'
if (-not $Here) { $Here = Split-Path -Parent $MyInvocation.MyCommand.Path }
$bak = Join-Path (Split-Path -Parent $Here) 'backup\2026-11-28-model-switch'
if (-not (Test-Path $bak)) { $bak = Join-Path $Here 'backup\2026-11-28-model-switch' }

function Say($m) { Write-Host $m }

Say ''
Say '=================================================='
if ($Mode -eq 'orig') { Say ' 回滚：撤销「答题模型浮窗」相关改动' } else { Say ' 恢复：把「答题模型浮窗」改动装回来' }
Say '=================================================='
Say ''

if (-not (Test-Path $bak)) { Say '[错误] 找不到备份目录：'; Say $bak; exit 1 }

$pairs = @(
    @{ name = 'server.mjs';                     src = (Join-Path $bak ('server.mjs.' + $Mode));                     dst = (Join-Path $Here 'server.mjs') },
    @{ name = 'ocs-autostart-companion.user.js'; src = (Join-Path $bak ('ocs-autostart-companion.user.js.' + $Mode)); dst = (Join-Path $Here 'ocs-autostart-companion.user.js') }
)
foreach ($p in $pairs) {
    if (-not (Test-Path $p.src)) { Say '[错误] 备份文件缺失：'; Say $p.src; exit 1 }
}

# 切换前先把「刚才还在用的」留一份，手滑也能找回来
$asIs = Join-Path $bak 'last-before-switch'
New-Item -ItemType Directory -Force -Path $asIs | Out-Null
foreach ($p in $pairs) {
    if (Test-Path $p.dst) { Copy-Item $p.dst (Join-Path $asIs $p.name) -Force -ErrorAction SilentlyContinue }
}

foreach ($p in $pairs) {
    Copy-Item $p.src $p.dst -Force
    $hash = (Get-FileHash $p.dst -Algorithm SHA256).Hash.ToLower()
    Say ('[OK] 已写入 ' + $p.name + '  sha256=' + $hash.Substring(0,16) + '...')
}
Say ''

if ($SkipRestart) { Say '[跳过] 按 -SkipRestart 要求，不重启服务。'; exit 0 }

# ---- 重启：杀掉端口占用者；先等托盘看门狗（15 秒一轮）拉起，等不到就自己起 ----
$node = Join-Path $Here 'node\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }

function Get-Owner {
    try {
        $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Select-Object -First 1
        return [int]$c.OwningProcess
    } catch { }
    try {
        $line = netstat -ano | Select-String ('127.0.0.1:' + $Port) | Select-String 'LISTENING' | Select-Object -First 1
        if ($line) {
            $txt = $line.ToString().Trim()
            $parts = $txt -split ' +'
            $last = $parts[$parts.Length - 1]
            $num = 0
            if ([int]::TryParse($last, [ref]$num)) { return $num }
        }
    } catch { }
    return 0
}

function Test-Up {
    try {
        $resp = Invoke-RestMethod ('http://127.0.0.1:' + $Port + '/health') -TimeoutSec 2
        return [bool]$resp.ok
    } catch { return $false }
}

$owner = Get-Owner
if ($owner -and $owner -ne 0) {
    Say ('[..] 停止旧服务 pid=' + $owner)
    try { Stop-Process -Id $owner -Force } catch { Say ('    停不掉（可能没权限）：' + $_.Exception.Message) }
    Start-Sleep -Milliseconds 800
}

Say '[..] 等新服务起来（托盘看门狗最多 15 秒会拉起）...'
$up = $false
for ($i = 0; $i -lt 22; $i++) {
    if (Test-Up) { $up = $true; break }
    if ($i -eq 17) {
        Say '    托盘没拉起来，自己启动一个后台服务'
        try {
            Start-Process -FilePath $node -ArgumentList ('"' + (Join-Path $Here 'server.mjs') + '"') -WorkingDirectory $Here -WindowStyle Hidden | Out-Null
        } catch { Say ('    自启动失败：' + $_.Exception.Message) }
    }
    Start-Sleep -Seconds 1
}

Say ''
if ($up) {
    $health = Invoke-RestMethod ('http://127.0.0.1:' + $Port + '/health') -TimeoutSec 3
    Say ('[OK] 服务已启动：version=' + $health.version + '  model=' + $health.model)
    $mInfo = $null
    try { $mInfo = Invoke-RestMethod ('http://127.0.0.1:' + $Port + '/mode') -TimeoutSec 3 } catch { $mInfo = $null }
    if ($mInfo -and $mInfo.ok) {
        Say ('[状态] 支持浮窗切档，当前档位：' + $mInfo.label)
    } else {
        Say '[状态] 旧版服务：没有 /mode 接口，浮窗会显示「中继版本过旧」，属正常现象'
    }
    Say ''
    Say '浏览器侧还要做一件事（中继换文件不影响浏览器）：'
    if ($Mode -eq 'orig') {
        Say '  * 篡改猴里把 ocs-autostart-companion 关掉（或删除）即可——它是可选增强，关掉不影响答题；'
        Say '    想留着可以重新导入这个文件：backup\2026-11-28-model-switch\ocs-autostart-companion.user.js.orig'
    } else {
        Say '  * 篡改猴里重新导入新版：ocs-ai\ocs-autostart-companion.user.js（版本号 1.4.0）'
    }
    Say '  * 然后按 F5 刷新学习通页面，右下角应出现/消失「答题模型」浮标。'
} else {
    Say '[警告] 22 秒内没等到服务起来。请双击：启动（托盘）.cmd 或 启动（手动）.cmd'
    Say ('       日志：' + (Join-Path $env:TEMP 'ocs-ai-relay.out'))
}
Say ''