#requires -Version 5.1
<#
  夜间段：只做到「待批准包」为止，不 commit、不 push。
  流程：活跃度双判据 -> 采集变更集 -> 隐私门禁（强制）-> 版本一致性 -> 生成 release-pending/

  退出码：
    0 = 已生成待批准包（或没有变更）
    2 = 隐私门禁未通过（必须人工看 log 处理）
    3 = 中继/浏览器正忙，本时段跳过（调度器应当延后重试）
    4 = 版本不一致或其它脚本错误
#>
[CmdletBinding()]
param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8

$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$pendingDir = Join-Path $root "release-pending"
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Utf8Lines([string]$path, $lines) {
    [IO.File]::WriteAllLines($path, [string[]]$lines, $utf8)
}
function Step([string]$msg) { Write-Host "== $msg" -ForegroundColor Cyan }
$fence = [string]([char]96 + [char]96 + [char]96)

$nodeExe = Join-Path $root "node\node.exe"
if (-not (Test-Path $nodeExe)) { $nodeExe = "node" }

# ---------- 1. 活跃度双判据 ----------
Step "1/6 活跃度检查"
if (-not $Force) {
    $busy = $false
    $why = @()

    # 判据 A：Edge 带着本项目的 profile 在跑（浏览器开着，可能在播放或答题）
    $edge = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue
    foreach ($proc in $edge) {
        if ($proc.CommandLine -and $proc.CommandLine -match 'browser-profile') {
            $busy = $true
            $why += "msedge 带 browser-profile 参数 (PID $($proc.ProcessId))"
        }
    }

    # 判据 B：读监控服务自己算好的活跃度（monitor\history.jsonl 每约 60 秒一条样本）
    #   browserRunning = Edge profile 被锁的账号数；scriptActive = 10 分钟内有过脚本动作
    #   注意：这个文件每分钟都会被写一次，所以绝不能拿「文件被写过」当活跃信号，只看样本内容。
    $hist = Join-Path $root "monitor\history.jsonl"
    if (Test-Path $hist) {
        $lastLine = Get-Content $hist -Tail 1 -ErrorAction SilentlyContinue
        if ($lastLine) {
            try {
                $sample = $lastLine | ConvertFrom-Json
                $ageSec = ([DateTimeOffset]::Now.ToUnixTimeMilliseconds() - [int64]$sample.t) / 1000
                if ($ageSec -ge 0 -and $ageSec -le 300) {
                    if ([int]$sample.browserRunning -gt 0) {
                        $busy = $true
                        $why += ("monitor 报告有账号浏览器在跑（" + [int]$sample.browserRunning + " 个，" + [math]::Round($ageSec, 0) + " 秒前采样）")
                    }
                    if ([int]$sample.scriptActive -gt 0) {
                        $busy = $true
                        $why += ("monitor 报告 10 分钟内有脚本动作（" + [math]::Round($ageSec, 0) + " 秒前采样）")
                    }
                } else {
                    Write-Host ("- monitor 样本已过期（" + [math]::Round($ageSec, 0) + " 秒前），忽略这条判据")
                }
            } catch {
                Write-Host "- monitor 样本解析失败，忽略这条判据"
            }
        } else {
            Write-Host "- monitor\history.jsonl 为空，忽略这条判据"
        }
    } else {
        Write-Host "- 没有 monitor\history.jsonl（监控服务没跑起来），忽略这条判据"
    }

    if ($busy) {
        Write-Host "正在使用中，本次跳过：" -ForegroundColor Yellow
        $why | ForEach-Object { Write-Host "  - $_" }
        exit 3
    }
    Write-Host "空闲，继续"
} else {
    Write-Host "-Force：跳过活跃度检查"
}

# ---------- 2. 采集变更集 ----------
Step "2/6 采集变更集"
# 注意：git status --porcelain 对全新目录只给 "?? scripts/"，是目录不是文件，
# 必须用 ls-files -o 展开成逐个文件，否则读内容时会 DirectoryNotFound。
$tracked = New-Object System.Collections.Generic.List[string]
$untracked = New-Object System.Collections.Generic.List[string]
foreach ($p in (& git -c core.quotePath=false diff --name-only HEAD)) {
    if (-not [string]::IsNullOrWhiteSpace($p)) { $tracked.Add($p.Trim('"')) }
}
foreach ($p in (& git -c core.quotePath=false ls-files -o --exclude-standard)) {
    if (-not [string]::IsNullOrWhiteSpace($p)) { $untracked.Add($p.Trim('"')) }
}
$changed = @($tracked) + @($untracked)
if ($changed.Count -eq 0) {
    Write-Host "没有变更，今晚不发版。" -ForegroundColor Green
    # 无变更也要通知：否则夜里到底跑没跑、有没有东西被 .gitignore 挡掉，事后无从判断
    $notifyScript0 = Join-Path $PSScriptRoot "notify.ps1"
    if (Test-Path $notifyScript0) {
        . $notifyScript0
        $nl0 = [string][char]13 + [string][char]10
        $b0 = @()
        $b0 += "ocs-ai 自动发布 · 本次没有变更"
        $b0 += ""
        $b0 += "检查时间：" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
        $b0 += "当前 HEAD：" + ((& git rev-parse --short HEAD) -join "").Trim()
        $b0 += "工作区与 HEAD 一致，没有待发布内容，未生成待批准包。"
        $b0 += ""
        $b0 += "如果你预计应该有改动，说明改动没落盘，或被 .gitignore 排除了。"
        Send-RelayMail -Subject "[ocs-ai] 今晚没有变更（未生成待批准包）" -Body ($b0 -join $nl0) | Out-Null
    }
    exit 0
}
Write-Host ("变更 " + $changed.Count + " 个文件，其中新文件 " + $untracked.Count + " 个")
$changed | ForEach-Object { Write-Host "  - $_" }

$tmp = Join-Path $env:TEMP ("ocs-ai-gate-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$changedFile = Join-Path $tmp "changed.txt"
$addedFile = Join-Path $tmp "added.txt"

Write-Utf8Lines $changedFile $changed

$added = New-Object System.Collections.Generic.List[string]
if ($tracked.Count -gt 0) {
    $diff = & git -c core.quotePath=false diff -U0 HEAD -- $tracked
    foreach ($l in $diff) {
        if ($l.StartsWith("+") -and -not $l.StartsWith("+++")) { $added.Add($l.Substring(1)) }
    }
}
foreach ($f in $untracked) {
    $full = Join-Path $root $f
    if (Test-Path -LiteralPath $full -PathType Leaf) {
        foreach ($l in [IO.File]::ReadAllLines($full)) { $added.Add($l) }
    }
}
Write-Utf8Lines $addedFile $added
Write-Host ("新增行 " + $added.Count)

# ---------- 3. 隐私门禁（强制） ----------
Step "3/6 隐私门禁（强制，未通过不生成待批准包）"
$gateLog = Join-Path $tmp "gate.log"
& $nodeExe (Join-Path $root "scripts\privacy-gate.mjs") --changed $changedFile --added $addedFile | Tee-Object -FilePath $gateLog
$gateExit = $LASTEXITCODE
if ($gateExit -ne 0) {
    Write-Host "隐私门禁未通过（退出码 $gateExit），拒绝进入推送环节。" -ForegroundColor Red
    Write-Host "命中明细：$gateLog"
    exit 2
}

# ---------- 4. 版本一致性 ----------
Step "4/6 版本一致性"
$verLog = Join-Path $tmp "version.log"
$verOut = @(& $nodeExe (Join-Path $root "scripts\check-version.mjs") --json)
$verExit = $LASTEXITCODE
[IO.File]::WriteAllText($verLog, ($verOut | Out-String), $utf8)
$verOut | ForEach-Object { Write-Host $_ }
if ($verExit -ne 0) {
    Write-Host "版本一致性检查失败：manifest.json / docs/CHANGELOG.md / README.md 对不上。" -ForegroundColor Red
    Write-Host "明细：$verLog"
    exit 4
}
$verObj = $null
$jsonLine = $verOut | Where-Object { $_ -match '^\s*\{' } | Select-Object -First 1
if ($jsonLine) { try { $verObj = $jsonLine | ConvertFrom-Json } catch { $verObj = $null } }
if (-not $verObj) { Write-Host "读不到版本信息（check-version.mjs --json 输出异常）" -ForegroundColor Red; exit 4 }
$version = $verObj.version
$tag = $verObj.tag
Write-Host "版本 $version / tag $tag"

# ---------- 5. 生成待批准包 ----------
Step "5/6 生成待批准包 release-pending/"
if (Test-Path $pendingDir) { Remove-Item $pendingDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $pendingDir | Out-Null

$patch = New-Object System.Collections.Generic.List[string]
$patch.Add("# 待推送 diff（HEAD -> 工作区）")
$patch.Add("# 生成时间：" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
$patch.Add("")
if ($tracked.Count -gt 0) {
    foreach ($l in (& git -c core.quotePath=false diff HEAD -- $tracked)) { $patch.Add($l) }
}
foreach ($f in $untracked) {
    $out = & git -c core.quotePath=false diff --no-index -- /dev/null $f
    foreach ($l in $out) { $patch.Add($l) }
}
Write-Utf8Lines (Join-Path $pendingDir "diff.patch") $patch

$stat = & git -c core.quotePath=false diff --stat HEAD -- $tracked
$untrackedStat = @()
foreach ($f in $untracked) {
    $full = Join-Path $root $f
    $n = if (Test-Path $full) { ([IO.File]::ReadAllLines($full)).Count } else { 0 }
    $untrackedStat += " $f | $n +（新文件，全量）"
}

$summary = New-Object System.Collections.Generic.List[string]
$summary.Add("# v$version 待批准发布包")
$summary.Add("")
$summary.Add("生成时间：" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
$summary.Add("目标分支：master     tag：$tag     release 分支：release/$tag")
$summary.Add("")
$summary.Add("## 一、这次改了什么（人话版，请维护者补一句）")
$summary.Add("")
$summary.Add("- （例：这版修好了人脸验证一直收不到码的问题，改完不用重启）")
$summary.Add("")
$summary.Add("## 二、门禁结果")
$summary.Add("")
$summary.Add("- 隐私门禁：通过（0 命中），明细见 gate.log")
$summary.Add("- 版本一致性：通过（manifest.json = docs/CHANGELOG.md 首段 = $version）")
$summary.Add("- 单测：本次是否有 .mjs 改动由 approve 阶段复核；有则云端会跑 tests/*.test.mjs（tests 下所有 .test.mjs 逐个跑）")
$summary.Add("")
$summary.Add("## 三、改动清单")
$summary.Add("")
$summary.Add($fence)
foreach ($l in $stat) { $summary.Add($l) }
foreach ($l in $untrackedStat) { $summary.Add($l) }
$summary.Add($fence)
$summary.Add("")
$summary.Add("## 四、怎么批准")
$summary.Add("")
$summary.Add("先看 diff.patch，确认没问题后运行：")
$summary.Add("")
$summary.Add($fence + "powershell")
$summary.Add("powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\approve-publish.ps1")
$summary.Add($fence)
Write-Utf8Lines (Join-Path $pendingDir "summary.md") $summary

Copy-Item $gateLog (Join-Path $pendingDir "gate.log") -Force
Copy-Item $verLog (Join-Path $pendingDir "version.log") -Force

# 记录每个文件的内容指纹，approve 阶段用它判断「人看的包」和「现在要推的内容」是否同一份
$hashes = @{}
foreach ($f in $changed) {
    $full = Join-Path $root $f
    if (Test-Path -LiteralPath $full -PathType Leaf) {
        $hashes[$f] = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
    }
}

$meta = [ordered]@{
    version      = $version
    tag          = $tag
    branch       = "release/$tag"
    createdAt    = (Get-Date).ToString("o")
    targetBranch = "master"
    files        = $changed
    newFiles     = @($untracked)
    addedLines   = $added.Count
    gateExit     = $gateExit
    hashes       = $hashes
}
Write-Utf8Lines (Join-Path $pendingDir "meta.json") @(($meta | ConvertTo-Json -Depth 5))

Step "6/6 完成"
Write-Host "待批准包：$pendingDir" -ForegroundColor Green
Write-Host "  summary.md（先看这个）  diff.patch（逐行看这个）  gate.log  version.log  meta.json"
Write-Host "本次没有 commit、没有 push。批准请运行 scripts\approve-publish.ps1"

# 通知：待批准包已生成（best-effort，失败不影响退出码）
$notifyScript = Join-Path $PSScriptRoot "notify.ps1"
if (Test-Path $notifyScript) {
    . $notifyScript
    $nl = [string][char]13 + [string][char]10
    $body = @()
    $body += "ocs-ai 自动发布 · 待批准包已生成"
    $body += ""
    $body += "版本：" + $version + "（tag " + $tag + "）"
    $body += "生成时间：" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
    $body += "变更文件：" + $changed.Count + " 个（其中新文件 " + $untracked.Count + " 个）"
    $body += "新增行：" + $added.Count
    $body += "隐私门禁：通过（0 命中）    版本一致性：通过"
    $body += ""
    $body += "批准推送（commit + push 到 master，随后云端闸门跑隐私门禁/版本/单测并建 tag 与 Release）："
    $body += "  cd /d " + $root
    $body += "  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\approve-publish.ps1"
    $body += ""
    $body += "包目录：" + $pendingDir
    $body += "先看 summary.md 与 diff.patch，确认无误再批准。"
    Send-RelayMail -Subject ("[ocs-ai] v" + $version + " 待批准包已生成（" + $changed.Count + " 个文件）") -Body ($body -join $nl) | Out-Null
}
exit 0
