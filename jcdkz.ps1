# 检查两个账号的浏览器调试端口（CDP）是否真的开着
# 结果会同时写到屏幕和 检查结果.txt
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $here '检查结果.txt'
$sb = New-Object System.Text.StringBuilder

function Add-Line($t) { $null = $sb.AppendLine($t) }

function Test-Cdp([int]$port) {
    try {
        return Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/json/version') -TimeoutSec 2 -ErrorAction Stop
    } catch { return $null }
}

Add-Line ('==== 检查时间 ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ====')

$accFile = Join-Path $here 'accounts.json'
if (-not (Test-Path $accFile)) {
    Add-Line '找不到 accounts.json，检查中止。'
} else {
    $accs = (Get-Content $accFile -Raw -Encoding UTF8 | ConvertFrom-Json).accounts
    Add-Line ''
    Add-Line '各账号调试端口：'
    $anyDown = $false
    $anyCfg  = $false
    foreach ($a in @($accs)) {
        $p     = if ($a.cdpPort) { [int]$a.cdpPort } else { 0 }
        $label = if ($a.label)   { $a.label }          else { $a.id }
        if ($p -le 0) {
            Add-Line ('  {0,-10} 未配置 cdpPort（不需要人脸取图就不用配）' -f $label)
            continue
        }
        $anyCfg = $true
        $v = Test-Cdp $p
        if ($v) {
            Add-Line ('  {0,-10} 端口 {1}  正常   {2}' -f $label, $p, $v.Browser)
        } else {
            Add-Line ('  {0,-10} 端口 {1}  未监听' -f $label, $p)
            $anyDown = $true
        }
    }
    Add-Line ''
    if (-not $anyCfg) {
        Add-Line '没有账号配置 cdpPort，无需检查。'
    } elseif ($anyDown) {
        Add-Line '有端口没开。最常见原因：这个账号的浏览器窗口此前已经在运行，'
        Add-Line '后来才用新参数启动，新进程只是把网址转交给了旧进程，调试端口不会开。'
        Add-Line ''
        Add-Line '解决：把这个账号的浏览器窗口【全部关掉】（任务栏上也别剩），'
        Add-Line '      再从右下角托盘点一次对应账号。'
    } else {
        Add-Line '全部正常，两个账号都能被中继识别到。'
    }
}

Add-Line ('结果同时保存到：' + $log)
Add-Line ''
$text = $sb.ToString()
$text
try {
    [System.IO.File]::WriteAllText($log, $text, (New-Object System.Text.UTF8Encoding($true)))
} catch {
    Write-Host ('（结果没能写入 ' + $log + '：' + $_.Exception.Message + '）')
}
