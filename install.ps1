# OCS AI 答题中继 —— 交互安装
# 注意：本文件必须保存为「UTF-8 带 BOM」，否则 Windows PowerShell 5.1 会按 ANSI 解码中文导致乱码。

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$silent = Join-Path $here 'install-silent.ps1'
# ---- 运行位置守卫（防止在压缩包里直接双击）----
if ($here -match 'WinRAR\$|Rar\$|7zO|\\Temp\\') {
    Write-Host ''
    Write-Host '[错误] 你现在是在压缩包里面双击的，文件还没真正解压出来。' -ForegroundColor Red
    Write-Host '       请先右键压缩包 → 解压到当前文件夹，' -ForegroundColor Yellow
    Write-Host '       再到解压出来的文件夹里双击「一键安装.cmd」。' -ForegroundColor Yellow
    Write-Host ''
    Read-Host '按回车退出'
    exit 1
}
foreach ($need in @('install-silent.ps1', 'server.mjs', '题库配置.txt')) {
    if (-not (Test-Path (Join-Path $here $need))) {
        Write-Host ''
        Write-Host ('[错误] 缺少文件：' + $need) -ForegroundColor Red
        Write-Host '       请把整个压缩包解压成文件夹（不要只解一个文件），再运行。' -ForegroundColor Yellow
        Write-Host '       若目录里别的文件都在、只缺这一个，说明包本身不完整，请重新下载完整包。' -ForegroundColor Yellow
        Write-Host ''
        Read-Host '按回车退出'
        exit 1
    }
}

# ---- Node 运行时：包内 node\node.exe 优先，没有就退到系统 node（与 start.cmd、install-silent.ps1 一致）----
# 为什么不再把 node\node.exe 列进上面的必需项：git archive 出的包按 .gitignore 不带 node\，
# 列成必需项会把「包缺运行时」误判成「用户没解压完整」（v2.2.0 及更早就是这样翻车的）。
if (-not (Test-Path (Join-Path $here 'node\node.exe'))) {
    $sysNode = Get-Command node -ErrorAction SilentlyContinue | Where-Object { $_.CommandType -eq 'Application' } | Select-Object -First 1
    if ($sysNode) {
        Write-Host ''
        Write-Host ('[提示] 这个包没带 node\node.exe，改用系统已装的 Node：' + $sysNode.Source) -ForegroundColor Yellow
        Write-Host '       本机能装能用；换一台没装 Node 的电脑会缺运行时，建议改用带运行时的完整包。' -ForegroundColor Gray
    } else {
        Write-Host ''
        Write-Host '[错误] 找不到 Node 运行时（包内 node\node.exe 和系统 node 都没有）。' -ForegroundColor Red
        Write-Host '       1. 目录里没有 node 文件夹：你下的是「源码包」，它不带运行时，请改用带运行时的完整包；' -ForegroundColor Yellow
        Write-Host '       2. 目录里有 node 文件夹但不全：重新完整解压一次；' -ForegroundColor Yellow
        Write-Host '       3. 临时救急：装 https://nodejs.org 的 LTS 版，或把别的机器上的 node\node.exe 拷进本目录 node\ 下。' -ForegroundColor Yellow
        Write-Host ''
        Read-Host '按回车退出'
        exit 1
    }
}


Write-Host ''
Write-Host '==============================================' -ForegroundColor Cyan
Write-Host '        OCS / 网课 AI 答题中继 · 安装' -ForegroundColor Cyan
Write-Host '==============================================' -ForegroundColor Cyan
Write-Host ''
Write-Host '这个程序在你电脑本地跑一个小服务（127.0.0.1:8787），' -ForegroundColor Gray
Write-Host '网课脚本把题目发过来，它转给 DeepSeek 拿答案，再把答案回给脚本。' -ForegroundColor Gray
Write-Host ''
Write-Host '需要一个 DeepSeek API Key（sk- 开头）：' -ForegroundColor Yellow
Write-Host '  1. 打开 https://platform.deepseek.com' -ForegroundColor Gray
Write-Host '  2. 左侧「API keys」→ 创建 API key → 复制' -ForegroundColor Gray
Write-Host '  （扣的是账户余额，不需要另外充值/订阅）' -ForegroundColor Gray
Write-Host ''

$key = Read-Host '把 API Key 粘到这里（直接回车 = 跳过，稍后再填）'
if ($key) {
    $key = $key.Trim()
    if ($key -notlike 'sk-*') { Write-Host '这个 Key 不是 sk- 开头的，请检查后重新运行安装。' -ForegroundColor Red; exit 1 }
}

Write-Host ''
Write-Host '选择安装模式：' -ForegroundColor Yellow
Write-Host '  1. 标准（推荐）：后台静默运行，开机自启，每 10 分钟自检' -ForegroundColor Gray
Write-Host '  2. 保守：可见窗口，不写启动项，杀软误报率更低（每次开机要手动点一下）' -ForegroundColor Gray
$pick = Read-Host '输入 1 或 2（直接回车 = 1）'
$mode = if ($pick -eq '2') { 'conservative' } else { 'standard' }

Write-Host ''
Write-Host '正在安装…' -ForegroundColor Cyan
$psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $silent, '-Mode', $mode)
if ($key) { $psArgs += @('-Key', $key) }
$out = & powershell @psArgs
Write-Host $out -ForegroundColor DarkGray

$skipVisible = $false
$installed = $false
if ("$out" -match '"ok":true') {
    $installed = $true
    Write-Host ''
    Write-Host ('安装成功，模式：' + $mode) -ForegroundColor Green
    Write-Host '浏览器打开 http://127.0.0.1:8787/health 可随时检查服务是否在跑。' -ForegroundColor Gray
    if ($mode -eq 'conservative') {
        Write-Host '注意：保守模式下，桌面「AI 答题中继」→ 双击后要留着那个黑窗口，关掉就停服务。' -ForegroundColor Yellow
    }
} else {
    Write-Host ''
    # 静默安装脚本最后输出的那行 JSON 里的 reason 就是病因。翻成人话：
    # 能自己修的（写不进去、Key 不对）不该让人去群里问「我截图发你」。
    $jsonLine = ''
    foreach ($ln in @($out)) { if ("$ln" -match '"ok"\s*:') { $jsonLine = "$ln" } }
    $reason = ''
    if ($jsonLine) { try { $reason = [string](($jsonLine | ConvertFrom-Json).reason) } catch { } }
    if (-not $reason) { $reason = ([string]$out).Trim() }
    $reasonCode = ($reason -split ':')[0].Trim()

    if ($reasonCode -eq 'access_denied') {
        $deniedFile = ''
        $parts = $reason -split ': ', 2
        if ($parts.Count -gt 1) { $deniedFile = $parts[1].Trim() }
        $deniedDir = $here
        if ($deniedFile) { try { $deniedDir = [IO.Path]::GetDirectoryName($deniedFile) } catch { } }
        Write-Host '[装不上] 当前账户没有写入安装文件夹的权限。' -ForegroundColor Red
        Write-Host ('  路径：' + $deniedDir) -ForegroundColor White
        Write-Host ''
        Write-Host '这不是包坏了，是文件权限。按顺序试，多数人第 1 步就好了：' -ForegroundColor Yellow
        Write-Host ('  1. 右键「' + $deniedDir + '」→ 属性 → 取消勾选「只读」→ 确定，再重跑「一键安装.cmd」。') -ForegroundColor Gray
        Write-Host '  2. 还不行：把整个文件夹剪切到 D:\OCS-AI 或「文档」下面，再双击「一键安装.cmd」。' -ForegroundColor Gray
        Write-Host '     （D:\ 根目录、Program Files、别人建的目录，本机账户常常只有读权限）' -ForegroundColor DarkGray
        Write-Host '  3. 装了 360 / 火绒 / 电脑管家：把这个文件夹加入信任区（或暂时退出）再装。' -ForegroundColor Gray
        Write-Host ''
        Write-Host '想自己确认权限，在这个窗口执行：' -ForegroundColor Gray
        Write-Host ('  icacls "' + $deniedDir + '"') -ForegroundColor DarkGray
        Write-Host '  （要是这条命令回的也是「拒绝访问」，就别折腾权限了，直接做第 2 步换目录）' -ForegroundColor DarkGray
        Write-Host '改完不用关本窗口，直接重跑一次安装即可。' -ForegroundColor Cyan
        $skipVisible = $true
    } elseif ($reasonCode -eq 'bad_key') {
        Write-Host '[装不上] 这个 Key 不是 sk- 开头的。' -ForegroundColor Red
        Write-Host '         到 https://platform.deepseek.com 左侧「API keys」重新复制一个，再跑一次安装。' -ForegroundColor Gray
        $skipVisible = $true
    } elseif ($reasonCode -eq 'no_key') {
        Write-Host '[装不上] 还没填 API Key。' -ForegroundColor Red
        Write-Host '         重跑「一键安装.cmd」，把 sk- 开头的 Key 粘进去就行。' -ForegroundColor Gray
        $skipVisible = $true
    } elseif ($reasonCode -eq 'relay_not_running') {
        Write-Host '[装不上] Key 已经写进去了，但中继进程没起来（端口被占或被杀软拦了）。' -ForegroundColor Red
        Write-Host '         下面会打开一个黑窗口写出具体原因。' -ForegroundColor Gray
    } else {
        Write-Host '安装没成功，请把本窗口截图发给打包者。' -ForegroundColor Red
        if ($reason) { Write-Host ('  原因：' + $reason) -ForegroundColor DarkGray }
    }
}

Write-Host ''
Write-Host '----------------------------------------------' -ForegroundColor Cyan
Write-Host '下一步（重要）：在网课脚本里填「题库配置」' -ForegroundColor Yellow
Write-Host '  课程页 → 左侧悬浮图标 → 通用 → 全局设置 → 题库配置 → 点击进入配置，' -ForegroundColor Gray
Write-Host '  把「题库配置.txt」里的那一整行粘进去，保存后应显示「1 个可用题库」。' -ForegroundColor Gray
Write-Host ''

# ---- 安装后：确认服务真的起来了，再打开脚本安装页和教程 ----
$port = 8787
try {
    $cfgNow = Get-Content (Join-Path $here 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfgNow.port) { $port = [int]$cfgNow.port }
} catch {}

$alive = $false
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 800
    try {
        $h = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 3
        if ($h.ok) { $alive = $true; break }
    } catch {}
}

Write-Host ''
if ($alive -and -not $skipVisible) {
    $url = 'http://127.0.0.1:' + $port + '/ocs.user.js'
    Write-Host '服务已启动。' -ForegroundColor Green
    Write-Host ''
    Write-Host '安装页地址：' -ForegroundColor Cyan
    Write-Host ('  ' + $url) -ForegroundColor White
    Write-Host '（浏览器里打开这个地址，点「安装」就行）' -ForegroundColor Gray
    Write-Host ''
    Write-Host '浏览器那边还得你自己点两步（脚本没法代劳：Chrome/Edge 不允许程序静默装扩展、' -ForegroundColor Yellow
    Write-Host '也不允许程序代开「开发者模式」，这是浏览器的安全边界）：' -ForegroundColor Yellow
    Write-Host '  ① 装「篡改猴」：Edge 打开 edge://extensions → 左下「获取扩展」→ 搜 Tampermonkey → 添加；' -ForegroundColor Gray
    Write-Host '                   Chrome 打开 chrome://extensions → 打开应用商店 → 搜 Tampermonkey → 添加。' -ForegroundColor Gray
    Write-Host '  ② 扩展页右上角打开「开发者模式」，再点篡改猴「详细信息」→ 打开「允许用户脚本」。' -ForegroundColor Gray
    Write-Host '  ③ ①② 做完再回上面的安装页点「安装」；要是打开后变成下载了一个 .js 文件，就是这两步还没做。' -ForegroundColor Gray
    Write-Host ''
    $ans = Read-Host '要我现在帮你打开安装页吗？（回车=打开，输入 n=不打开）'
    if ($ans -ne 'n' -and $ans -ne 'N') {
        $chrome = @(
            (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
            (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
            (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
        ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
        $edge = @(
            (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
            (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
        ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
        if ($chrome) { Start-Process -FilePath $chrome -ArgumentList $url }
        elseif ($edge) { Start-Process -FilePath $edge -ArgumentList $url }
        else { Start-Process $url }
        Write-Host '已打开，去点「安装」。' -ForegroundColor Green
    } else {
        Write-Host '好，不打开。你自己在浏览器里打开上面的地址即可。' -ForegroundColor Yellow
    }
    $pdf = Join-Path $here '使用教程.pdf'
    if (Test-Path $pdf) {
        $ansPdf = Read-Host '要顺便打开教程 PDF 吗？（回车=打开，n=不打开）'
        if ($ansPdf -ne 'n' -and $ansPdf -ne 'N') { Start-Process $pdf }
    }
} elseif (-not $skipVisible) {
    Write-Host ''
    Write-Host '[没起来] 中继没能启动（127.0.0.1:' + $port + ' 连不上）。' -ForegroundColor Red
    Write-Host ''
    Write-Host '我现在帮你打开一个窗口，里面会显示具体原因：' -ForegroundColor Yellow
    $visible = Join-Path $here '启动（可见窗口）.cmd'
    if (Test-Path $visible) {
        Start-Process -FilePath 'C:\Windows\System32\cmd.exe' -ArgumentList '/c', ('"' + $visible + '"')
        Write-Host '   → 等那个黑窗口停下来后，把它最后 10 行截图发群里。' -ForegroundColor Gray
    } else {
        Write-Host '   → 找不到「启动（可见窗口）.cmd」，请确认解压完整。' -ForegroundColor Gray
    }
    Write-Host ''
    Write-Host '也可以自己检查：浏览器打开 http://127.0.0.1:' + $port + '/health' -ForegroundColor Gray
}

Write-Host ''
Write-Host '----------------------------------------------' -ForegroundColor Cyan
if (-not $installed) {
    # 没装上就别讲托盘在哪 —— 那会让用户以为已经装好了
    Write-Host '安装没有完成，照着上面的提示处理完再重跑一次「一键安装.cmd」。' -ForegroundColor Yellow
} elseif ($mode -eq 'conservative') {
    Write-Host '保守模式没有托盘图标：桌面「AI 答题中继」双击就是那个可见的黑窗口，关掉即停服务。' -ForegroundColor Gray
    Write-Host '想要右下角托盘：双击安装目录里的「启动（托盘）.cmd」（它会接管中继，黑窗口就可以关掉）。' -ForegroundColor Gray
} else {
    Write-Host '托盘图标在右下角 ^ 里：双击开状态页，右键可重启/停止/退出。' -ForegroundColor Gray
}
Read-Host '按回车退出'
