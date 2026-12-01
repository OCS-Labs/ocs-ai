# OCS AI 答题中继 —— 静默安装（供自动化/其他 AI 助手调用，无任何交互）
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-silent.ps1 -Key "sk-xxxx"
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-silent.ps1 -Key "sk-xxxx" -Mode conservative
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-silent.ps1          # 复用 config.json 里已有的 Key
#
# -Mode standard       默认：隐藏窗口 + 开机自启 + 每 10 分钟自检
# -Mode conservative   可见窗口、不写启动项、不隐藏：杀软误报率低，但每次开机要手动点一下
#
# 退出码：0 成功 / 2 没有 Key / 3 服务没起来（reason 写明原因）/ 4 安装目录写不进去（reason=access_denied: <路径>）
# 标准输出：一行 JSON 结果

param(
    [string]$Key = '',
    [ValidateSet('standard', 'conservative')]
    [string]$Mode = 'standard'
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$node = Join-Path $here 'node\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
$cfg = Join-Path $here 'config.json'
$selfPath = [IO.Path]::GetFullPath($cfg)
$result = [ordered]@{ ok = $false; keyConfigured = $false; mode = $Mode; port = 8787; health = $null; reason = '' }

try {
    # config.json 可能不存在（分发版 zip 不预置它）——用默认值建一份
    $json = $null
    if (Test-Path $cfg) {
        try { $json = Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $json = $null }
    }
    if (-not $json) {
        $json = [pscustomobject]@{
            port         = 8787
            host         = '127.0.0.1'
            apiKey       = ''
            upstream     = 'https://api.deepseek.com'
            defaultModel = 'deepseek-flash'
            answerModel  = 'deepseek-flash'
            precision    = $true
            hardModel    = ''
            hardTypes    = @('completion', 'multiple')
            reasoningEffort = [pscustomobject]@{ 'deepseek-flash' = 'high' }
            reasoningEffortDefault = 'high'
            price        = [pscustomobject]@{ inputMiss = 2; inputHit = 0.04; output = 8 }
            maxTokens    = 2048
            timeoutMs    = 25000
            doubleCheck  = $false
            debugLog     = $true
            guessWhenEmpty = $true
            useCache     = $false
            webSearch    = [pscustomobject]@{ enabled = $false; engine = 'bing'; topN = 3 }
            fillBlanks   = 0
        }
        $result.reason = 'config_created'
    }
    if ($Key) {
        $k = $Key.Trim()
        if ($k -notlike 'sk-*') {
            $result.reason = 'bad_key'
            ($result | ConvertTo-Json -Compress -Depth 5)
            exit 2
        }
        $json | Add-Member -NotePropertyName apiKey -NotePropertyValue $k -Force
    }
    if (-not $json.apiKey) {
        $result.reason = 'no_key'
        ($result | ConvertTo-Json -Compress)
        exit 2
    }
    # 写之前先清只读属性：从别处拷来的 config.json 可能带只读，
    # 那时 WriteAllText 只抛一句 "Access to the path ... is denied."，看不出是只读还是权限。
    if (Test-Path -LiteralPath $cfg) {
        $fi = Get-Item -LiteralPath $cfg -Force
        if ($fi.Attributes -band [IO.FileAttributes]::ReadOnly) {
            $fi.Attributes = ($fi.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly))
        }
    }
    $text = ($json | ConvertTo-Json -Depth 6) + "`n"
    [IO.File]::WriteAllText($cfg, $text, (New-Object Text.UTF8Encoding($false)))
    $result.keyConfigured = $true

    # 端口以 config.json 为准（用户可能改过端口）
    $port = 8787
    if ($json.port) { $port = [int]$json.port }
    $result.port = $port
    $healthUrl = 'http://127.0.0.1:' + $port + '/health'

    $skipLinks = ($env:OCS_RELAY_NO_SHORTCUTS -eq '1')
    $nodeExe = Join-Path $here 'node\node.exe'
    if (-not (Test-Path $nodeExe)) { $nodeExe = 'node' }
    $ws = New-Object -ComObject WScript.Shell
    $desktop = [Environment]::GetFolderPath('Desktop')
    $startup = [Environment]::GetFolderPath('Startup')
    $startupLnk = Join-Path $startup 'AI 答题中继（自检）.lnk'
    $desktopLnk = Join-Path $desktop 'AI 答题中继.lnk'

    if ($skipLinks) {
        # QA/测试模式：不碰任何快捷方式，直接后台起服务
        Start-Process -FilePath $nodeExe -ArgumentList ('"' + (Join-Path $here 'server.mjs') + '"') -WorkingDirectory $here -WindowStyle Hidden
    } elseif ($Mode -eq 'conservative') {
        if (Test-Path $desktopLnk) { Remove-Item $desktopLnk -Force -ErrorAction SilentlyContinue }
        $s = $ws.CreateShortcut($desktopLnk)
        $s.TargetPath = Join-Path $here '启动（可见窗口）.cmd'
        $s.Arguments = ''
        $s.WorkingDirectory = $here
        $s.WindowStyle = 1
        $s.Description = '启动 OCS AI 答题中继（可见窗口，关闭窗口即停止）'
        $s.Save()
        if (Test-Path $startupLnk) { Remove-Item $startupLnk -Force }
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object { $_.CommandLine -match [regex]::Escape($PSScriptRoot) -and $_.CommandLine -match 'server\.mjs' } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 800
        # 用 cmd start 分离窗口，避免自动化调用时继承管道把调用方挂住
        $cmdPath = Join-Path $here '启动（可见窗口）.cmd'
        Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'start', '""', ('"' + $cmdPath + '"') -WorkingDirectory $here -WindowStyle Hidden
    } else {
        # 桌面：托盘版
        if (Test-Path $desktopLnk) { Remove-Item $desktopLnk -Force -ErrorAction SilentlyContinue }
        $s = $ws.CreateShortcut($desktopLnk)
        $s.TargetPath = 'C:\Windows\System32\cmd.exe'
        $s.Arguments = '/c ""' + (Join-Path $here '启动（托盘）.cmd') + '""'
        $s.WorkingDirectory = $here
        $s.WindowStyle = 7
        $s.Description = '启动 OCS AI 答题中继（右下角托盘）'
        $s.Save()

        # 开机自启：静默进托盘
        if (Test-Path $startupLnk) { Remove-Item $startupLnk -Force -ErrorAction SilentlyContinue }
        $s2 = $ws.CreateShortcut($startupLnk)
        $s2.TargetPath = 'C:\Windows\System32\cmd.exe'
        $s2.Arguments = '/c ""' + (Join-Path $here '启动（托盘）.cmd') + '"" /silent'
        $s2.WorkingDirectory = $here
        $s2.WindowStyle = 7
        $s2.Description = '开机把 AI 答题中继放进托盘'
        $s2.Save()

        # 先停掉旧的，再起托盘
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object { $_.CommandLine -match 'server\.mjs' -and $_.CommandLine -match [regex]::Escape($here) } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 600
        Start-Process -FilePath 'C:\Windows\System32\cmd.exe' -ArgumentList '/c', ('""' + (Join-Path $here '启动（托盘）.cmd') + '"" /silent') -WindowStyle Hidden
    }

    $health = $null
    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 1000
        try {
            $health = Invoke-RestMethod $healthUrl -TimeoutSec 3
            if ($health.ok) { break }
        } catch { }
    }
    if ($health -and $health.ok) {
        $result.ok = $true
        $result.health = $health
    } else {
        $result.reason = 'relay_not_running'
        ($result | ConvertTo-Json -Compress -Depth 5)
        exit 3
    }
} catch {
    # 写不进去（只读拔不掉 / 目录 ACL 不给当前账户 / 杀软受控文件夹拦截）单独一个退出码，
    # 否则上层只能把 .NET 的原始异常甩给用户，装不上的真正原因就丢了。
    $ex = $_.Exception
    $isDenied = $false
    if ($ex -is [UnauthorizedAccessException]) { $isDenied = $true }
    if ($ex.InnerException -is [UnauthorizedAccessException]) { $isDenied = $true }
    if ($ex.Message -match 'denied|拒绝访问|0x80070005') { $isDenied = $true }
    if ($isDenied) {
        # 优先报出异常里真正提到的那条路径（可能是快捷方式、usage.log 而不是 config.json），
        # 抓不到再退回 config.json 的绝对路径。
        $deniedPath = $selfPath
        $m = [regex]::Match($ex.Message, "'([^']+)'")
        if ($m.Success -and $m.Groups[1].Value) { $deniedPath = $m.Groups[1].Value }
        $result.reason = 'access_denied: ' + $deniedPath
        ($result | ConvertTo-Json -Compress -Depth 5)
        exit 4
    }
    $result.reason = $_.Exception.Message
    ($result | ConvertTo-Json -Compress -Depth 5)
    exit 3
}

($result | ConvertTo-Json -Compress -Depth 5)
exit 0
