# OCS AI 答题中继 —— 自检
# 双击「自检.cmd」运行，或：powershell -NoProfile -ExecutionPolicy Bypass -File check.ps1
# 参数 -Test 会真的问一道题（约 0.001 元）

param([switch]$Test)

$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot
$ok = 0
$warn = 0
$fail = 0

function Line($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Pass($t) { $script:ok++; Line ("  [OK]   " + $t) 'Green' }
function Warn($t) { $script:warn++; Line ("  [注意] " + $t) 'Yellow' }
function Fail($t) { $script:fail++; Line ("  [失败] " + $t) 'Red' }

Line ''
Line '==============================================' 'Cyan'
Line '   OCS / 网课 AI 答题中继 · 自检' 'Cyan'
Line '==============================================' 'Cyan'
Line ''

# 1) 文件与 Node
Line '1. 程序文件' 'Cyan'
$node = Join-Path $here 'node\node.exe'
$server = Join-Path $here 'server.mjs'
if (Test-Path $server) { Pass 'server.mjs 存在' } else { Fail "server.mjs 缺失（当前目录：$here）" }
if (Test-Path $node) {
    $ver = & $node --version 2>$null
    Pass "自带 Node 可用（$ver）"
} else {
    $sys = Get-Command node -ErrorAction SilentlyContinue
    if ($sys) { Warn "没有自带 node，将用系统的：$($sys.Source)" } else { Fail '找不到 Node（自带 node 也没了）' }
}

# 2) 配置
Line ''
Line '2. 配置' 'Cyan'
$cfgPath = Join-Path $here 'config.json'
$port = 8787
$keyOk = $false
if (Test-Path $cfgPath) {
    try {
        $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.port) { $port = [int]$cfg.port }
        if ($cfg.apiKey -and "$($cfg.apiKey)".StartsWith('sk-')) { $keyOk = $true }
        Pass "config.json 存在，端口 $port"
        if ($keyOk) { Pass 'Key 已配置（sk- 开头）' } else { Warn 'Key 是空的 —— 重新运行 安装.cmd 填一次' }
    } catch {
        Fail "config.json 读取失败：$($_.Exception.Message)"
    }
} else {
    Warn '没有 config.json —— 还没安装过；双击 安装.cmd 走一遍'
}

# 3) 服务
Line ''
Line '3. 本地服务' 'Cyan'
$healthUrl = "http://127.0.0.1:$port/health"
$health = $null
try {
    $health = Invoke-RestMethod $healthUrl -TimeoutSec 5
    if ($health.ok) { Pass "服务在跑：$healthUrl" } else { Warn "服务有响应但 ok=false：$healthUrl" }
    if ($health.keyConfigured) { Pass '服务侧确认 Key 已加载' } else { Warn '服务侧 Key 未加载' }
} catch {
    Fail "服务没响应：$healthUrl"
    Line '        → 双击桌面「AI 答题中继」，或运行 启动（可见窗口）.cmd 看报错' 'Gray'
}

# 4) 最近有没有浏览器来问过题
Line ''
Line '4. 浏览器侧是否在跑（看最近 30 分钟的请求）' 'Cyan'
$logPath = Join-Path $here 'usage.log'
$recent = 0
$lastOne = $null
if (Test-Path $logPath) {
    $cut = (Get-Date).ToUniversalTime().AddMinutes(-30)
    foreach ($l in (Get-Content $logPath -Tail 400 -Encoding UTF8)) {
        if ($l -match '^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)') {
            $ts = $null
            try {
                $style = [System.Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal'
                $ts = [datetime]::ParseExact($matches[1] + 'Z', 'yyyy-MM-ddTHH:mm:ssZ', $null, $style)
            } catch { }
            if ($ts -and $ts -gt $cut -and $l -match 'answer ') { $recent++; $lastOne = $l }
        }
    }
    if ($recent -gt 0) {
        Pass "最近 30 分钟有 $recent 次答题请求（脚本在工作）"
        Line ("       最后一条：" + $lastOne.Trim()) 'DarkGray'
    } else {
        Warn '最近 30 分钟没有答题请求'
        Line '        → 说明浏览器那边没发请求：脚本没启 / 开发者模式没开 / 题库配置没粘对' 'Gray'
    }
} else {
    Warn '还没有 usage.log（从没成功答过题）'
}

# 5) 可选：真问一道题
if ($Test) {
    Line ''
    Line '5. 实测一道题（会花约 0.001 元）' 'Cyan'
    try {
        $body = @{ title = '1 字节等于多少位？'; options = "A. 4`nB. 8`nC. 16`nD. 32"; type = 'single' } | ConvertTo-Json -Depth 4
        $r = Invoke-RestMethod "http://127.0.0.1:$port/answer" -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json; charset=utf-8' -TimeoutSec 60
        if ($r.answer) { Pass "模型返回答案：$($r.answer)（期望 B）" } else { Fail '模型没给出答案（检查余额 / 模型名）' }
    } catch {
        Fail "请求失败：$($_.Exception.Message)"
    }
}

Line ''
Line '==============================================' 'Cyan'
if ($fail -eq 0 -and $warn -eq 0) {
    Line '  结论：一切正常' 'Green'
} elseif ($fail -eq 0) {
    Line "  结论：能用，但有 $warn 处要注意（见上面的 [注意]）" 'Yellow'
} else {
    Line "  结论：有 $fail 项失败，按上面的 [失败] 逐条处理" 'Red'
}
Line '==============================================' 'Cyan'
Line ''
Line '提示：这个窗口可以截图发群里，别人一看就知道卡在哪一步。' 'DarkGray'
Line ''
Read-Host '按回车关闭'
