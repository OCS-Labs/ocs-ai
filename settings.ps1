# 调整中继（我们自己的服务）的全部可调项 —— 不改 OCS 脚本
$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot
$cfgPath = Join-Path $here 'config.json'
$node = Join-Path $here 'node\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
if (-not (Test-Path $cfgPath)) {
    Write-Host '还没安装（没有 config.json）。先双击 安装.cmd。' -ForegroundColor Red
    Read-Host '按回车关闭'
    exit 1
}
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json

function Set-Prop($obj, $name, $value) { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value -Force }
function Get-Prop($obj, $name, $default) {
    if ($null -ne $obj -and $obj.PSObject.Properties[$name]) { return $obj.$name }
    return $default
}
function EffortOf($key) {
    if (-not $cfg.reasoningEffort) { Set-Prop $cfg 'reasoningEffort' ([pscustomobject]@{}) }
    return Get-Prop $cfg.reasoningEffort $key 'high'
}
function Set-Effort($key, $val) {
    if (-not $cfg.reasoningEffort) { Set-Prop $cfg 'reasoningEffort' ([pscustomobject]@{}) }
    Set-Prop $cfg.reasoningEffort $key $val
}
function Show-Current {
    $port = Get-Prop $cfg 'port' 8787
    Write-Host ''
    Write-Host '当前设置（只影响本地中继，不动 OCS 脚本）：' -ForegroundColor Cyan
    Write-Host ("  端口            : " + $port + "   http://127.0.0.1:$port/answer")
    Write-Host ("  单选/判断模型   : " + (Get-Prop $cfg 'answerModel' 'deepseek-flash'))
    Write-Host ("  难题模型        : " + (Get-Prop $cfg 'hardModel' '（不用）'))
    Write-Host ("  难题题型        : " + ((Get-Prop $cfg 'hardTypes' @()) -join ','))
    Write-Host ("  思考力度        : " + (EffortOf 'deepseek-flash'))
    Write-Host ("  单题 token 上限 : " + (Get-Prop $cfg 'maxTokens' 2048))
    Write-Host ("  单题超时(毫秒)  : " + (Get-Prop $cfg 'timeoutMs' 45000))
    Write-Host ("  空答案重试      : " + $(if ((Get-Prop $cfg 'retryOnEmpty' $true) -ne $false) { '开' } else { '关' }))
    Write-Host ("  填空/多选复核   : " + $(if ((Get-Prop $cfg 'doubleCheck' $false) -eq $true) { '开（更准，每题多一次调用）' } else { '关' }))
    Write-Host ("  请求调试日志    : " + $(if ((Get-Prop $cfg 'debugLog' $true) -ne $false) { '开（usage.log 里会有 req-dbg 行）' } else { '关' }))
    Write-Host ''
}
function Save-Cfg {
    $text = ($cfg | ConvertTo-Json -Depth 6) + "`n"
    [IO.File]::WriteAllText($cfgPath, $text, (New-Object Text.UTF8Encoding($false)))
}
function Restart-Relay {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -match [regex]::Escape($here) -and $_.CommandLine -match 'server\.mjs' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 800
    $trayCmd = Join-Path $here '启动（托盘）.cmd'
    $vbs = Join-Path $here 'start-hidden.vbs'
    $noVbs = ($env:OCS_RELAY_NO_VBS -eq '1')
    if ((-not $noVbs) -and (Test-Path $trayCmd)) {
        Start-Process -FilePath 'C:\Windows\System32\cmd.exe' -ArgumentList '/c', ('""' + $trayCmd + '"" /silent') -WindowStyle Hidden
    } elseif ((-not $noVbs) -and (Test-Path $vbs)) {
        Start-Process 'C:\Windows\System32\wscript.exe' -ArgumentList ('"' + $vbs + '"')
    } else {
        Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $here -WindowStyle Hidden
    }
    Start-Sleep -Seconds 2
    $port = Get-Prop $cfg 'port' 8787
    try {
        $h = Invoke-RestMethod ("http://127.0.0.1:$port/health") -TimeoutSec 5
        Write-Host ('服务状态：' + $(if ($h.ok) { '正常' } else { '异常' })) -ForegroundColor Green
        if ($h.warnings -and $h.warnings.Count -gt 0) {
            Write-Host '配置提醒：' -ForegroundColor Yellow
            foreach ($w in $h.warnings) { Write-Host ('  ! ' + $w) -ForegroundColor Yellow }
        }
    } catch {
        Write-Host '服务没起来，双击桌面「AI 答题中继」再试' -ForegroundColor Red
    }
}

Show-Current
Write-Host '选一个模式（回车 = 不改）：' -ForegroundColor Yellow
Write-Host '  1. 快速   全部 flash + low，超时 20 秒      最省钱最快（0.5~1 秒/题）'
Write-Host '  2. 均衡   全部 flash + high，超时 25 秒（默认，推荐：1~3 秒/题）'
Write-Host '  3. 精准   全部 flash 但思考更久 + 填空多选复核，超时 60 秒   更准，3~12 秒/题'
Write-Host '  4. 自定义 逐项改：模型 / 力度 / token / 超时 / 端口 / 重试 / 日志'
Write-Host '  5. 缓存开关  是否记住答过的题（默认 关：每次都重新问，不会记错）'
Write-Host '  6. 联网搜索  答题前先搜一下（bing，免 Key，慢 1~2 秒，默认关）'
$pick = Read-Host '输入 1/2/3/4/5/6'

switch ($pick) {
    '1' {
        Set-Prop $cfg 'precision' $false
        Set-Prop $cfg 'answerModel' 'deepseek-flash'
        Set-Prop $cfg 'hardModel' ''
        Set-Effort 'deepseek-flash' 'low'
        Set-Prop $cfg 'maxTokens' 2048; Set-Prop $cfg 'timeoutMs' 20000; Set-Prop $cfg 'retryOnEmpty' $true; Set-Prop $cfg 'doubleCheck' $false; Set-Prop $cfg 'debugLog' $true; Set-Prop $cfg 'voteTimes' 1
        Save-Cfg; Write-Host '已切换到「快速」' -ForegroundColor Green; Restart-Relay
    }
    '2' {
        Set-Prop $cfg 'precision' $true
        Set-Prop $cfg 'answerModel' 'deepseek-flash'
        Set-Prop $cfg 'hardModel' ''
        Set-Prop $cfg 'hardTypes' @('completion', 'multiple')
        Set-Effort 'deepseek-flash' 'high'
        Set-Prop $cfg 'maxTokens' 2048; Set-Prop $cfg 'timeoutMs' 25000; Set-Prop $cfg 'retryOnEmpty' $true; Set-Prop $cfg 'doubleCheck' $false; Set-Prop $cfg 'debugLog' $true; Set-Prop $cfg 'voteTimes' 1
        Save-Cfg; Write-Host '已切换到「均衡」' -ForegroundColor Green; Restart-Relay
    }
    '3' {
        Set-Prop $cfg 'precision' $false
        Set-Prop $cfg 'answerModel' 'deepseek-flash'
        Set-Prop $cfg 'hardModel' ''
        Set-Prop $cfg 'hardTypes' @('completion', 'multiple')
        Set-Effort 'deepseek-flash' 'max'
        Set-Prop $cfg 'maxTokens' 4096; Set-Prop $cfg 'timeoutMs' 60000; Set-Prop $cfg 'retryOnEmpty' $true; Set-Prop $cfg 'doubleCheck' $true; Set-Prop $cfg 'debugLog' $true; Set-Prop $cfg 'voteTimes' 2
        Save-Cfg; Write-Host '已切换到「精准」' -ForegroundColor Green; Restart-Relay
    }
    '5' {
        $cur = (Get-Prop $cfg 'useCache' $false) -eq $true
        $newVal = -not $cur
        Set-Prop $cfg 'useCache' $newVal
        Save-Cfg
        if ($newVal) {
            Write-Host '已开启缓存：同一道题第二次 0 秒、不花钱（但答错也会被记住）' -ForegroundColor Green
            Write-Host '想改错题：浏览器打开 http://127.0.0.1:8787/fix' -ForegroundColor Gray
        } else {
            Write-Host '已关闭缓存：每次都重新问 AI，不会记住任何答案' -ForegroundColor Green
        }
        Restart-Relay
    }
    '6' {
        if (-not $cfg.webSearch) { Set-Prop $cfg 'webSearch' ([pscustomobject]@{}) }
        $cur = (Get-Prop $cfg.webSearch 'enabled' $false) -eq $true
        $newVal = -not $cur
        Set-Prop $cfg.webSearch 'enabled' $newVal
        if (-not (Get-Prop $cfg.webSearch 'engine' '')) { Set-Prop $cfg.webSearch 'engine' 'bing' }
        if (-not (Get-Prop $cfg.webSearch 'topN' 0)) { Set-Prop $cfg.webSearch 'topN' 3 }
        Save-Cfg
        if ($newVal) {
            Write-Host '已开启联网搜索：每题先搜 bing（免费抓取，不用 Key），再多花 1~2 秒' -ForegroundColor Green
        } else {
            Write-Host '已关闭联网搜索：只用模型自己的知识回答' -ForegroundColor Green
        }
        Restart-Relay
    }
    '4' {
        Write-Host ''
        $m1 = Read-Host ('单选/判断模型（回车=' + (Get-Prop $cfg 'answerModel' 'deepseek-flash') + '）')
        if ($m1) { Set-Prop $cfg 'answerModel' $m1.Trim() }
        $m2 = Read-Host ('难题模型（回车=' + (Get-Prop $cfg 'hardModel' '（不用）') + '，none = 不用）')
        if ($m2) { Set-Prop $cfg 'hardModel' $(if ($m2.Trim() -eq 'none') { '' } else { $m2.Trim() }) }
        $e1 = Read-Host ('flash 力度 low/high/max（回车=' + (EffortOf 'deepseek-flash') + '）')
        if ($e1) { Set-Effort 'deepseek-flash' $e1.Trim() }
        $tk = Read-Host ('单题 token 上限（回车=' + (Get-Prop $cfg 'maxTokens' 2048) + '）')
        if ($tk) { Set-Prop $cfg 'maxTokens' ([int]$tk) }
        $to = Read-Host ('单题超时毫秒（回车=' + (Get-Prop $cfg 'timeoutMs' 45000) + '）')
        if ($to) { Set-Prop $cfg 'timeoutMs' ([int]$to) }
        $pt = Read-Host ('端口（回车=' + (Get-Prop $cfg 'port' 8787) + '，改了要同步改题库 URL）')
        if ($pt) { Set-Prop $cfg 'port' ([int]$pt) }
        $rt = Read-Host ('空答案时自动重试一次？y/n（回车=' + $(if ((Get-Prop $cfg 'retryOnEmpty' $true) -ne $false) { 'y' } else { 'n' }) + '）')
        if ($rt) { Set-Prop $cfg 'retryOnEmpty' ($rt.Trim().ToLower() -eq 'y') }
        $dbg = Read-Host ('记录请求调试日志？y/n（回车=' + $(if ((Get-Prop $cfg 'debugLog' $true) -ne $false) { 'y' } else { 'n' }) + '）')
        if ($dbg) { Set-Prop $cfg 'debugLog' ($dbg.Trim().ToLower() -eq 'y') }
        $dc = Read-Host ('填空/多选做二次复核？更准但每题多花一次调用（回车=' + $(if ((Get-Prop $cfg 'doubleCheck' $false) -eq $true) { 'y' } else { 'n' }) + '）')
        if ($dc) { Set-Prop $cfg 'doubleCheck' ($dc.Trim().ToLower() -eq 'y') }
$vt = Read-Host ('选择题投票次数（1=不问第二遍，2/3=更准但更慢；回车=' + (Get-Prop $cfg 'voteTimes' 1) + '）')
if ($vt) { Set-Prop $cfg 'voteTimes' ([int]$vt) }
        Set-Prop $cfg 'precision' ([bool](Get-Prop $cfg 'hardModel' ''))
        Save-Cfg; Write-Host '已保存自定义设置' -ForegroundColor Green; Restart-Relay
    }
    default { Write-Host '没改任何东西' -ForegroundColor Gray }
}

Write-Host ''
Show-Current
Read-Host '按回车关闭'
