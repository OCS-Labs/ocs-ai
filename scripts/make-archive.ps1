# 出包：git archive → 注入 node\node.exe → 校验必需文件与敏感文件 → 打印路径与 SHA256
#
# 为什么要有这个脚本：
#   .gitignore 忽略 node/，所以 git archive 出的包天然不含运行时；v2.2.0 及更早就是这样出包的，
#   收包人双击「一键安装」看到「缺少文件：node\node.exe」，还被旧版 install.ps1 说成「没解压完整」。
#   以后出包一律走这里，别再用裸 git archive。
#
# 用法（任意目录都行）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-archive.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-archive.ps1 -Out D:\x\ocs-ai.zip -Ref v2.3.0
#   -Ref 默认 HEAD（只打已提交内容；工作区有未提交改动会先告警）
#   -NodeExe 默认仓库根的 node\node.exe（官方 Node v24 解压即得）
param(
    [string]$Ref = 'HEAD',
    [string]$Out,
    [string]$NodeExe
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null

$root = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $root 'manifest.json'
if (-not (Test-Path $manifest)) { throw ('找不到 manifest.json：' + $manifest) }
$version = (Get-Content $manifest -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $Out) { $Out = Join-Path (Join-Path (Split-Path -Parent $root) 'release') ('ocs-ai-v' + $version + '-full.zip') }
if (-not $NodeExe) { $NodeExe = Join-Path $root 'node\node.exe' }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'PATH 里找不到 git，出包要用 git archive' }
if (-not (Test-Path $NodeExe)) {
    Write-Host ('[错误] 找不到运行时：' + $NodeExe) -ForegroundColor Red
    Write-Host '       把官方 Node v24 免安装包里的 node.exe 放到 仓库根\node\node.exe 再出包。' -ForegroundColor Yellow
    exit 1
}

# 包内必需文件（相对 zip 内的 ocs-ai/ 前缀）
$required = @(
    'ocs-ai/install.ps1',
    'ocs-ai/install-silent.ps1',
    'ocs-ai/server.mjs',
    'ocs-ai/题库配置.txt',
    'ocs-ai/一键安装.cmd',
    'ocs-ai/node/node.exe'
)
# 绝不能进包：本机密钥 / 账号 / 运行期日志（.gitignore 会挡掉大多数，这里是双保险）
$forbiddenRe = '(?i)(^|/)(config\.json|config\.local\.json|ds-api-ocs\.txt|usage\.log|cache\.json|answer-mode\.json|blank-map\.json|mail\.dpapi|mail-[a-z]+\.dpapi|boot-url[^/]*\.local\.txt|report-watch\.json(\.tmp)?|[^/]*\.log)$|(?i)(^|/)browser-profile[^/]*/'

$dirty = & git -C $root status --porcelain
if ($dirty) {
    Write-Host '注意：工作区有未提交改动，本次只打 -Ref 里的已提交内容（改动不会进包）：' -ForegroundColor Yellow
    $dirty | Select-Object -First 10 | ForEach-Object { Write-Host ('  ' + $_) -ForegroundColor DarkGray }
}
$outDir = Split-Path -Parent $Out
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

$tmp = [System.IO.Path]::GetTempFileName() + '.zip'
try {
    & git -C $root archive --format=zip --prefix=ocs-ai/ -o $tmp $Ref
    if ($LASTEXITCODE -ne 0) { throw ('git archive 失败（退出码 ' + $LASTEXITCODE + '）：' + $Ref) }

    $zip = [System.IO.Compression.ZipFile]::Open($tmp, 'Update')
    try {
        $zip.CreateEntry('ocs-ai/node/') | Out-Null
        $entry = $zip.CreateEntry('ocs-ai/node/node.exe', [System.IO.Compression.CompressionLevel]::Optimal)
        $dst = $entry.Open()
        $src = [System.IO.File]::OpenRead($NodeExe)
        try { $src.CopyTo($dst) } finally { $src.Dispose(); $dst.Dispose() }
    } finally { $zip.Dispose() }

    # 复核：必需文件齐全、敏感文件不在包里
    $zip = [System.IO.Compression.ZipFile]::OpenRead($tmp)
    try {
        $names = @($zip.Entries | ForEach-Object { $_.FullName })
        $count = $names.Count
        $bad = @($names | Where-Object { $_ -match $forbiddenRe })
        $lack = @($required | Where-Object { $names -notcontains $_ })
    } finally { $zip.Dispose() }
    if ($bad.Count -gt 0) { throw ('包里有不该带的东西：' + ($bad -join ', ')) }
    if ($lack.Count -gt 0) { throw ('包缺必需文件：' + ($lack -join ', ')) }

    if (Test-Path $Out) { Remove-Item $Out -Force }
    Move-Item -LiteralPath $tmp -Destination $Out
} finally {
    if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
}

$bytes = (Get-Item -LiteralPath $Out).Length
$sha = (Get-FileHash -LiteralPath $Out -Algorithm SHA256).Hash
$nodeVer = (& $NodeExe --version)
Write-Host ''
Write-Host '出包完成' -ForegroundColor Green
Write-Host ('  文件      ：' + $Out)
Write-Host ('  大小      ：' + ('{0:N0}' -f $bytes) + ' 字节')
Write-Host ('  条目      ：' + $count + '（含 node/node.exe）')
Write-Host ('  运行时    ：' + $nodeVer)
Write-Host ('  SHA256    ：' + $sha)
Write-Host ''
Write-Host '提示：发包前确认 install.ps1 已含「缺 node 退到系统 node」的兜底；' -ForegroundColor Gray
Write-Host '      改过受控文件的话，先在仓库根跑 node scripts/verify-hashes.mjs --update 再 --all 复核。' -ForegroundColor Gray
