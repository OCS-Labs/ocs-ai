# 独立浏览器：单独 profile + 关闭遮挡/节流，窗口被盖住也能继续跑
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$profileDir = Join-Path $here 'browser-profile'
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

$url = 'https://mooc1.chaoxing.com/'
if ($args.Count -gt 0 -and $args[0]) { $url = $args[0] }

function Find-Browser {
    $cands = @(
        @{ name = 'Chrome'; path = (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe') },
        @{ name = 'Chrome'; path = (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe') },
        @{ name = 'Chrome'; path = (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe') },
        @{ name = 'Edge';   path = (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') },
        @{ name = 'Edge';   path = (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
    )
    foreach ($c in $cands) { if ($c.path -and (Test-Path $c.path)) { return $c } }
    return $null
}

$b = Find-Browser
if (-not $b) {
    Write-Host '没找到 Chrome 或 Edge。装了其中一个再试。' -ForegroundColor Red
    Read-Host '按回车关闭'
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
    '--new-window',
    $url
)

Write-Host ('用 ' + $b.name + ' 打开独立窗口（单独 profile，第一次要在这窗口里登录学习通）') -ForegroundColor Green
Write-Host '这个窗口被别的窗口盖住也会继续跑；但别最小化、别关掉。' -ForegroundColor Gray
Start-Process -FilePath $b.path -ArgumentList $flags
