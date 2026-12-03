# OCS AI 答题中继 —— 自检
# 双击「自检.cmd」运行，或：powershell -NoProfile -ExecutionPolicy Bypass -File check.ps1
# 参数 -Test 会真的问一道题（约 0.001 元）
#
# v2.3.3：第 3 步增加「上游连通性」，按 DNS → TCP 443 → TLS/HTTP 逐层探测。
# 老版本只查「中继在不在、Key 加载没」，中继自己连不上模型服务时照样报「能用」，
# 而浏览器拿到的是空答案（OCS 面板显示「答案：无」）。
# 第 4 步改为优先读服务端 /debug/last（不受 usage.log 滚出影响），并统计失败次数。

param([switch]$Test)

$ErrorActionPreference = 'Continue'
# Windows PowerShell 5.1 默认可能还是 TLS 1.0，探测 HTTPS 前先拉到 1.2
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
$here = $PSScriptRoot
$ok = 0
$warn = 0
$fail = 0

function Line($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Pass($t) { $script:ok++; Line ("  [OK]   " + $t) "Green" }
function Warn($t) { $script:warn++; Line ("  [注意] " + $t) "Yellow" }
function Fail($t) { $script:fail++; Line ("  [失败] " + $t) "Red" }
function Hint($t) { Line ("         " + $t) "Gray" }

# 用服务器返回的 Date 头比对本机时间：差太多会让证书校验失败，表现就是 fetch failed
function Check-ClockDrift($dateStr) {
    if ("$dateStr" -eq '') { return }
    try {
        $srvUtc = [datetimeoffset]::Parse("$dateStr").UtcDateTime
        $drift = [math]::Round(((Get-Date).ToUniversalTime() - $srvUtc).TotalMinutes, 1)
        if ([math]::Abs($drift) -gt 5) {
            Warn ("本机时间比服务器差 " + [math]::Abs($drift) + " 分钟 —— 证书校验会失败，表现就是 fetch failed")
            Hint '设置 → 时间和语言 → 日期和时间 → 打开「自动设置时间」→ 点「立即同步」'
        }
    } catch { }
}

# 只测 TCP 握手，不碰 TLS：用来区分「端口连不上」和「TLS 握手失败」
function Test-Tcp443($targetHost, $timeoutMs = 5000) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($targetHost, 443, $null, $null)
        $done = $iar.AsyncWaitHandle.WaitOne($timeoutMs, $false)
        if (-not $done) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch {
        return $false
    } finally {
        try { $client.Close() } catch { }
    }
}

Line ''
Line '==============================================' 'Cyan'
Line '   OCS / 网课 AI 答题中继 · 自检' 'Cyan'
Line '==============================================' 'Cyan'
Line ''

# 1) 文件与 Node
Line '1. 程序文件' 'Cyan'
$node = Join-Path $here 'node\node.exe'
$server = Join-Path $here 'server.mjs'
if (Test-Path $server) { Pass 'server.mjs 存在' } else { Fail ("server.mjs 缺失（当前目录：" + $here + "）") }
$nodeExe = ''
if (Test-Path $node) {
    $ver = & $node --version 2>$null
    $nodeExe = $node
    Pass ("自带 Node 可用（" + "$ver" + "）")
} else {
    $sys = Get-Command node -ErrorAction SilentlyContinue
    if ($sys) { $nodeExe = $sys.Source; Warn ("没有自带 node，将用系统的：" + $sys.Source) } else { Fail '找不到 Node（自带 node 也没了）' }
}

# 2) 配置
Line ''
Line '2. 配置' 'Cyan'
$cfgPath = Join-Path $here 'config.json'
$port = 8787
$keyOk = $false
$cfg = $null
if (Test-Path $cfgPath) {
    try {
        $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.port) { $port = [int]$cfg.port }
        if ($cfg.apiKey -and ("$($cfg.apiKey)").StartsWith('sk-')) { $keyOk = $true }
        Pass ("config.json 存在，端口 " + $port)
        if ($keyOk) { Pass 'Key 已配置（sk- 开头）' } else { Warn 'Key 是空的 —— 重新运行 安装.cmd 填一次' }
    } catch {
        Fail ("config.json 读取失败：" + $_.Exception.Message)
    }
} else {
    Warn '没有 config.json —— 还没安装过；双击 安装.cmd 走一遍'
}

# 3) 本地服务 + 上游连通性
Line ''
Line '3. 本地服务与上游连通性' 'Cyan'
$healthUrl = "http://127.0.0.1:$port/health"
$health = $null
$upstream = ''
$modelName = ''
try {
    $health = Invoke-RestMethod $healthUrl -TimeoutSec 5
    if ($health.ok) { Pass ("服务在跑：" + $healthUrl) } else { Warn ("服务有响应但 ok=false：" + $healthUrl) }
    if ($health.keyConfigured) { Pass '服务侧确认 Key 已加载' } else { Warn '服务侧 Key 未加载' }
    if ($health.upstream) { $upstream = "$($health.upstream)" }
    if ($health.model) { $modelName = "$($health.model)" }
} catch {
    Fail ("服务没响应：" + $healthUrl)
    Hint '双击桌面「AI 答题中继」，或运行 启动（可见窗口）.cmd 看报错'
}

if ($upstream -eq '') {
    if ($health) { Warn '服务没报出上游地址（/health 里没有 upstream）—— 跳过上游探测' }
} else {
    $base = $upstream.TrimEnd('/')
    $targetHost = ''
    try { $targetHost = ([Uri]$base).Host } catch { }
    if ($targetHost -eq '') { $targetHost = $base -replace '^[a-zA-Z]+://', '' -replace '/.*$', '' }

    # 3.1 DNS
    $dnsOk = $false
    $ips = @()
    try {
        $ips = @([System.Net.Dns]::GetHostAddresses($targetHost) | ForEach-Object { $_.IPAddressToString })
        if ($ips.Count -gt 0) { $dnsOk = $true }
    } catch { }
    if ($dnsOk) {
        Pass ("域名解析正常：" + $targetHost + " -> " + ($ips -join ' / '))
    } else {
        Fail ("域名解析失败：" + $targetHost)
        Hint 'DNS 不通，或 hosts 里把这个域名写成了错地址'
        Hint '改 DNS 为 223.5.5.5 / 119.29.29.29，并检查 C:\Windows\System32\drivers\etc\hosts'
    }

    # 3.2 TCP 443
    $tcpOk = $false
    if ($dnsOk) {
        $swTcp = [System.Diagnostics.Stopwatch]::StartNew()
        $tcpOk = Test-Tcp443 $targetHost 5000
        $swTcp.Stop()
        if ($tcpOk) {
            Pass ("443 端口可连：" + $targetHost + "（" + [int]$swTcp.Elapsed.TotalMilliseconds + "ms）")
        } else {
            Fail ("443 端口连不上：" + $targetHost + "（5 秒超时或被拒绝）")
            Hint '网络层就断了：代理没开 / 防火墙 / 校园网或公司网拦截 / 需要连 VPN'
        }
    }

    # 3.3 HTTPS 请求（用中继自己的 Node 去问，和它实际跑的是同一套网络栈）
    if ($tcpOk) {
        $modelsUrl = $base + '/v1/models'
        $apiKey = ''
        if ($cfg -and ("$($cfg.apiKey)" -ne '')) { $apiKey = "$($cfg.apiKey)" }
        $status = 0
        $errText = ''
        $causeText = ''
        $dateHdr = ''
        $ms = 0

        $probeJs = @'
const url = process.argv[2];
const key = process.argv[3] || "";
const t = Date.now();
const headers = {};
if (key) headers["Authorization"] = "Bearer " + key;
fetch(url, { headers: headers, signal: AbortSignal.timeout(10000) })
  .then(r => {
    const out = { status: r.status, ms: Date.now() - t, date: r.headers.get("date") || "", err: "", cause: "" };
    console.log(JSON.stringify(out));
  })
  .catch(e => {
    let cause = "";
    if (e && e.cause) cause = String(e.cause.code || e.cause.message || e.cause);
    const out = { status: 0, ms: Date.now() - t, date: "", err: String((e && e.message) || e), cause: cause };
    console.log(JSON.stringify(out));
  });
'@
        $probePath = Join-Path $env:TEMP 'ocs-upstream-probe.js'
        $probeOk = $false
        try { Set-Content -Path $probePath -Value $probeJs -Encoding UTF8; $probeOk = $true } catch { }
        if ($probeOk -and $nodeExe -ne '') {
            $raw = & $nodeExe $probePath $modelsUrl $apiKey 2>$null
            $rawText = (@($raw) -join '').Trim()
            if ($rawText -ne '') {
                try {
                    $pr = $rawText | ConvertFrom-Json
                    $status = [int]$pr.status
                    $ms = [int]$pr.ms
                    $dateHdr = "$($pr.date)"
                    $errText = "$($pr.err)"
                    $causeText = "$($pr.cause)"
                } catch {
                    $errText = '探针输出解析失败：' + $rawText
                }
            }
        } elseif ($probeOk) {
            $errText = '找不到自带 node，跳过 HTTPS 探测'
        }

        # 兜底：没跑成 Node 探针时用 PowerShell 自己发一次（PS 5.1 走 Schannel，可能报"安全包中没有可用的凭证"）
        if ($status -eq 0 -and $errText -eq '') {
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            try {
                $resp = Invoke-WebRequest -Uri $modelsUrl -Method Get -TimeoutSec 10 -UseBasicParsing
                $status = [int]$resp.StatusCode
                try { $dateHdr = [string]$resp.Headers['Date'] } catch { }
            } catch {
                $ex = $_.Exception
                $errText = "$($ex.Message)"
                $inner = $ex.InnerException
                $depth = 0
                while ($inner -and $depth -lt 3) {
                    if ("$($inner.Message)" -ne '') { $errText = $errText + ' <- ' + "$($inner.Message)" }
                    $inner = $inner.InnerException
                    $depth++
                }
                if ($ex.Response) { try { $status = [int]$ex.Response.StatusCode } catch { } }
            }
            $sw.Stop()
            $ms = [int]$sw.Elapsed.TotalMilliseconds
        }

        if ($status -ge 200 -and $status -lt 300) {
            Pass ("上游可用：" + $base + "（HTTP " + $status + "，" + $ms + "ms）")
        } elseif ($status -eq 401 -or $status -eq 403) {
            Warn ("上游可达，但拒绝了这个 Key（HTTP " + $status + "）")
            Hint '域名、网络、TLS 都是通的，问题在 Key 或余额：去后台确认 Key 是否被删、余额是否为 0'
        } elseif ($status -eq 404) {
            Warn ("上游可达，但 /v1/models 返回 404 —— baseUrl 可能多写了 /v1")
            Hint ("模型的 baseUrl 只写到域名：" + $base)
        } elseif ($status -gt 0) {
            Warn ("上游可达，但返回 HTTP " + $status + "（限流或服务端故障）")
            Hint ("过几分钟再试；一直这样就打开 http://127.0.0.1:" + $port + "/debug 看错误列")
        } else {
            Fail ("HTTPS 请求失败：" + $base + "（" + $ms + "ms）")
            if ($errText -ne '') { Hint ("错误：" + $errText) }
            if ($causeText -ne '') { Hint ("底层原因：" + $causeText) }
            if ($causeText -match 'NODE_USE_ENV_PROXY|ECONNREFUSED|ETIMEDOUT') {
                Hint '代理没生效：Node 的 fetch 默认不读系统代理'
            }
            Hint '这一层失败时，中继拿不到任何响应，浏览器就会看到「答案：无」'
            Hint '浏览器能打开网页不代表 Node 能出去：浏览器走系统代理，Node 直连'
        }
        Check-ClockDrift $dateHdr

        # 3.4 只有上游不通时才做「是不是整机没网」的对照
        if ($status -eq 0) {
            $baiduOk = Test-Tcp443 'www.baidu.com' 5000
            if ($baiduOk) {
                Hint '对照：百度能连 —— 整机有网，只是这家模型服务连不上（DNS / hosts / 该域名被墙或拦截）'
            } else {
                Hint '对照：百度也连不上 —— 整机没网，先解决断网 / 必须开代理的网络环境'
            }
            $proxyFound = $false
            try {
                $ie = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
                if ([int]$ie.ProxyEnable -eq 1 -and ("$($ie.ProxyServer)" -ne '')) {
                    $proxyFound = $true
                    Hint ("系统代理开着：" + "$($ie.ProxyServer)" + "（Node 的 fetch 默认不读系统代理）")
                }
            } catch { }
            foreach ($pn in @('HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY')) {
                $pv = [Environment]::GetEnvironmentVariable($pn)
                if ("$pv" -ne '') {
                    $proxyFound = $true
                    Hint ("环境变量 " + $pn + " = " + "$pv")
                }
            }
            if ($proxyFound) {
                Hint '要让它走代理：在 启动（可见窗口）.cmd 开头加两行，再重启中继'
                Hint '    set NODE_USE_ENV_PROXY=1'
                Hint '    set HTTPS_PROXY=http://127.0.0.1:7890'
            }
            Hint ("手工复核：curl -v " + $base + "/v1/models")
        }
        if ($modelName -ne '') { Line ("       当前答题模型：" + $modelName) 'DarkGray' }
    }
}

# 4) 浏览器侧是否在跑（看最近 30 分钟的请求）
Line ''
Line '4. 浏览器侧是否在跑（看最近 30 分钟的请求）' 'Cyan'
$cutUtc = (Get-Date).ToUniversalTime().AddMinutes(-30)
$recentCount = 0
$recentErr = 0
$lastOne = ''
$srcUsed = ''
try {
    $dbg = Invoke-RestMethod ("http://127.0.0.1:" + $port + "/debug/last?all=1") -TimeoutSec 5
    $items = @($dbg.items)
    foreach ($it in $items) {
        if (-not $it) { continue }
        $title = "$($it.title)"
        if ($title -like '*字节等于多少位*') { continue }
        $t = $null
        try { $t = [datetimeoffset]::Parse("$($it.at)").UtcDateTime } catch { }
        if (-not $t) { continue }
        if ($t -le $cutUtc) { continue }
        $recentCount++
        $tail = '-> (空)'
        if ("$($it.answer)" -ne '') { $tail = "-> " + "$($it.answer)" }
        if ("$($it.error)" -ne '') {
            $recentErr++
            $tail = $tail + '  [错误: ' + "$($it.error)" + ']'
        }
        $lastOne = "$($it.at)" + '  ' + $title + '  ' + $tail
    }
    $srcUsed = '服务内存记录 /debug/last'
} catch {
    $logPath = Join-Path $here 'usage.log'
    if (Test-Path $logPath) {
        $srcUsed = 'usage.log（末尾 2000 行）'
        foreach ($l in (Get-Content $logPath -Tail 2000 -Encoding UTF8)) {
            if ($l -notmatch '^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)') { continue }
            $t = $null
            try { $t = [datetimeoffset]::Parse($matches[1] + 'Z').UtcDateTime } catch { }
            if (-not $t) { continue }
            if ($t -le $cutUtc) { continue }
            if ($l -notmatch 'answer | chat ') { continue }
            if ($l -match '字节等于多少位') { continue }
            $recentCount++
            if ($l -match 'error') { $recentErr++ }
            $lastOne = $l.Trim()
        }
    }
}

if ($recentCount -gt 0) {
    if ($recentErr -eq 0) {
        Pass ("最近 30 分钟有 " + $recentCount + " 次答题请求（脚本在工作）")
    } elseif ($recentErr -eq $recentCount) {
        Warn ("最近 30 分钟有 " + $recentCount + " 次请求，但全部失败")
        Hint '浏览器 → 中继是通的，断在中继 → 模型服务（看第 3 步的上游连通性）'
    } else {
        Warn ("最近 30 分钟有 " + $recentCount + " 次请求，其中 " + $recentErr + " 次失败")
    }
    if ($lastOne -ne '') { Line ("       最后一条：" + $lastOne) 'DarkGray' }
    if ($srcUsed -ne '') { Line ("       来源：" + $srcUsed) 'DarkGray' }
} else {
    Warn '最近 30 分钟没有答题请求'
    Hint '说明浏览器那边没发请求：脚本没启 / 开发者模式没开 / 题库配置没粘对'
    Hint '也可能是浏览器连的不是这台机器（脚本里填的地址要和这台机器的 IP 对上）'
    if ($srcUsed -ne '') { Line ("       来源：" + $srcUsed) 'DarkGray' }
}

# 5) 可选：真问一道题
if ($Test) {
    Line ''
    Line '5. 实测一道题（会花约 0.001 元）' 'Cyan'
    $opts = @('A. 4', 'B. 8', 'C. 16', 'D. 32') -join ([char]10)
    try {
        $body = @{ title = '1 字节等于多少位？'; options = $opts; type = 'single' } | ConvertTo-Json -Depth 4
        $r = Invoke-RestMethod ("http://127.0.0.1:" + $port + "/answer") -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json; charset=utf-8' -TimeoutSec 80
        if ($r.answer) {
            Pass ("模型返回答案：" + "$($r.answer)" + "（期望 B）")
        } else {
            Fail '模型没给出答案'
            if ("$($r.error)" -ne '') { Hint ("服务侧错误：" + "$($r.error)") }
            Hint '余额为 0 / Key 无效 / 模型名不存在 / 上游连不上都会走到这里；先看第 3 步'
        }
    } catch {
        Fail ("请求失败：" + $_.Exception.Message)
    }
}

Line ''
Line '==============================================' 'Cyan'
if ($fail -eq 0 -and $warn -eq 0) {
    Line '  结论：一切正常' 'Green'
} elseif ($fail -eq 0) {
    Line ("  结论：能用，但有 " + $warn + " 处要注意（见上面的 [注意]）") 'Yellow'
} else {
    Line ("  结论：有 " + $fail + " 项失败，按上面的 [失败] 逐条处理") 'Red'
}
Line '==============================================' 'Cyan'
Line ''
Line '提示：这个窗口可以截图发群里，别人一看就知道卡在哪一步。' 'DarkGray'
Line ''
Read-Host '按回车关闭'