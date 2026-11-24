#requires -Version 5.1
<#
  人工批准段：复核 -> commit -> SSH push。
  这是唯一会改动远端的一步，必须由人在看到 summary.md / diff.patch 之后手动运行。

  流程：待批准包校验 -> 重新跑隐私门禁（不信任昨晚的结果）-> 版本一致性复核
        -> 人工确认 -> commit -> push -> 打印 Actions 地址

  退出码：
    0 = 推送成功
    2 = 隐私门禁未通过（未 commit）
    4 = 版本/包不一致
    5 = 用户取消
    6 = push 失败（本地 commit 已生成，可重试或回退）
#>
[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$Yes
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8

$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$pendingDir = Join-Path $root "release-pending"
$metaPath = Join-Path $pendingDir "meta.json"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$repoSlug = "OCS-Labs/ocs-ai"

function Step([string]$msg) { Write-Host "== $msg" -ForegroundColor Cyan }

Step "1/6 校验待批准包"
if (-not (Test-Path $metaPath)) {
    Write-Host "找不到 $metaPath，先运行 scripts\publish.ps1 生成待批准包。" -ForegroundColor Red
    exit 4
}
# PS 5.1 用 Get-Content 读无 BOM 的 UTF-8 会按 ANSI 解码，中文路径会变乱码 → 显式指定编码
$meta = [IO.File]::ReadAllText($metaPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
Write-Host "包版本：$($meta.version)  tag：$($meta.tag)  生成于：$($meta.createdAt)"

$nodeExe = Join-Path $root "node\node.exe"
if (-not (Test-Path $nodeExe)) { $nodeExe = "node" }

Step "2/6 重新采集变更集"
# 与 publish.ps1 保持一致：status 对全新目录只给目录名，必须用 ls-files -o 展开成文件
$tracked = New-Object System.Collections.Generic.List[string]
$untracked = New-Object System.Collections.Generic.List[string]
foreach ($p in (& git -c core.quotePath=false diff --name-only HEAD)) {
    if (-not [string]::IsNullOrWhiteSpace($p)) { $tracked.Add($p.Trim('"')) }
}
foreach ($p in (& git -c core.quotePath=false ls-files -o --exclude-standard)) {
    if (-not [string]::IsNullOrWhiteSpace($p)) { $untracked.Add($p.Trim('"')) }
}
# 推送失败后重跑：工作区已干净，但 HEAD 恰恰就是本 tag 的发布 commit -> 跳过 commit，直接重试 push
$skipCommit = $false
if (($tracked.Count + $untracked.Count) -eq 0) {
    $headSubject = (& git log -1 --pretty=%s)
    if ($headSubject -eq ("release: " + $meta.tag)) {
        Write-Host "工作区已干净，当前 HEAD 就是 $($meta.tag) 的发布提交 —— 上次 push 应该没成功，本次跳过 commit 直接重试推送。" -ForegroundColor Yellow
        $skipCommit = $true
    } else {
        Write-Host "没有可提交的改动，且 HEAD 不是 $($meta.tag) 的发布提交。" -ForegroundColor Yellow
        Write-Host "若上次推送已成功，请先跑 scripts\publish.ps1 生成新的待批准包。" -ForegroundColor Yellow
        exit 4
    }
}

if (-not $skipCommit) {
    # 工作区是否自昨晚以来又变了：既比路径集合，也比内容指纹
    $nowFiles = @($tracked) + @($untracked)
    $drift = @(Compare-Object -ReferenceObject @($meta.files) -DifferenceObject @($nowFiles))
    $hashDrift = @()
    if ($meta.hashes) {
        foreach ($f in $nowFiles) {
            $full = Join-Path $root $f
            $nowHash = if (Test-Path -LiteralPath $full -PathType Leaf) { (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash } else { "" }
            $oldHash = $meta.hashes.$f
            if ($oldHash -and $nowHash -and $oldHash -ne $nowHash) { $hashDrift += $f }
        }
    }
    if ($hashDrift.Count -gt 0) {
        Write-Host "这些文件的内容在生成待批准包之后又改过了（人看的那份 diff 已过期）：" -ForegroundColor Yellow
        $hashDrift | ForEach-Object { Write-Host "  ~ $_" }
        if (-not $Force) {
            Write-Host "请重新跑 scripts\publish.ps1 生成新的待批准包后再批准。" -ForegroundColor Yellow
            exit 4
        }
        Write-Host "-Force：继续（以当前内容为准，门禁会重新扫当前内容）" -ForegroundColor Yellow
    }
    if ($drift.Count -gt 0) {
        Write-Host "工作区与待批准包不一致（昨晚之后又改过）：" -ForegroundColor Yellow
        $drift | ForEach-Object { Write-Host ("  " + $_.SideIndicator + " " + $_.InputObject) }
        if (-not $Force) {
            Write-Host "建议重新跑 scripts\publish.ps1。确实要带 -Force 强推现有改动。" -ForegroundColor Yellow
            exit 4
        }
        Write-Host "-Force：继续" -ForegroundColor Yellow
    }
}

$tmp = Join-Path $env:TEMP ("ocs-ai-approve-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$changedFile = Join-Path $tmp "changed.txt"
$addedFile = Join-Path $tmp "added.txt"
[IO.File]::WriteAllLines($changedFile, [string[]](@($tracked) + @($untracked)), $utf8)

$added = New-Object System.Collections.Generic.List[string]
if ($tracked.Count -gt 0) {
    foreach ($l in (& git -c core.quotePath=false diff -U0 HEAD -- $tracked)) {
        if ($l.StartsWith("+") -and -not $l.StartsWith("+++")) { $added.Add($l.Substring(1)) }
    }
}
foreach ($f in $untracked) {
    $full = Join-Path $root $f
    if (Test-Path -LiteralPath $full -PathType Leaf) { foreach ($l in [IO.File]::ReadAllLines($full)) { $added.Add($l) } }
}
[IO.File]::WriteAllLines($addedFile, [string[]]$added, $utf8)

Step "3/6 隐私门禁（重新跑一遍，不信任昨晚结果）"
& $nodeExe (Join-Path $root "scripts\privacy-gate.mjs") --changed $changedFile --added $addedFile
if ($LASTEXITCODE -ne 0) {
    Write-Host "隐私门禁未通过，已在 commit 之前停下。没有任何本地或远端改动。" -ForegroundColor Red
    exit 2
}

Step "4/6 版本一致性复核"
& $nodeExe (Join-Path $root "scripts\check-version.mjs")
if ($LASTEXITCODE -ne 0) {
    Write-Host "版本一致性失败，停下。" -ForegroundColor Red
    exit 4
}

Step "5/6 人工确认"
$hasMjs = @($tracked | Where-Object { $_ -like "*.mjs" }).Count -gt 0
if ($hasMjs) {
    Write-Host "注意：本次包含 .mjs 改动，云端 test job 会跑 tests/face-repush.test.mjs，失败则不会有 tag/Release。" -ForegroundColor Yellow
    Write-Host "并且推上去之后需要重启中继，/health 才会显示新版本。" -ForegroundColor Yellow
}
Write-Host "即将提交：$($meta.files.Count) 个文件，版本 $($meta.version)，tag $($meta.tag)"
if (-not $Yes) {
    $ans = Read-Host "确认推送请输入 push（其它任意输入取消）"
    if ($ans -ne "push") {
        Write-Host "已取消，未做任何改动。" -ForegroundColor Yellow
        exit 5
    }
}

Step "6/6 commit + push"
if (-not $skipCommit) {
& git -c core.quotePath=false add -A
$msgFile = Join-Path $tmp "commitmsg.txt"
$msgLines = @("release: $($meta.tag)", "", "变更文件：")
foreach ($f in $meta.files) { $msgLines += "  - $f" }
$msgLines += ""
$msgLines += "门禁：隐私门禁 0 命中；版本一致性通过（$($meta.version)）。"
[IO.File]::WriteAllLines($msgFile, [string[]]$msgLines, $utf8)
& git -c core.quotePath=false commit -F $msgFile --quiet
if ($LASTEXITCODE -ne 0) { Write-Host "commit 失败。" -ForegroundColor Red; exit 6 }
} else {
    Write-Host "跳过 commit：复用已有发布提交 $(& git log -1 --pretty=%h)。" -ForegroundColor Yellow
}

$remoteUrl = (& git config --get remote.origin.url)
if (-not ($remoteUrl -match '^(git@|ssh://)')) {
    Write-Host "origin 仍是 HTTP(S) 形式：$remoteUrl" -ForegroundColor Red
    Write-Host "HTTPS 推送会借用 gh 的全权 token（scopes 含 repo / delete_repo / workflow），违背最小权限。" -ForegroundColor Red
    Write-Host "改为 SSH 后重跑：git remote set-url origin git@github.com:$repoSlug.git" -ForegroundColor Yellow
    Write-Host "本地 commit 已生成，未推送。" -ForegroundColor Yellow
    exit 6
}

$keyPath = Join-Path (Join-Path $env:LOCALAPPDATA "ocs-ai-release") "deploy_key_ed25519"
$sshExe = Join-Path $env:WINDIR "System32\OpenSSH\ssh.exe"
if (-not (Test-Path $keyPath)) {
    Write-Host "找不到 deploy key：$keyPath，先跑 scripts\setup-deploy-key.ps1。" -ForegroundColor Red
    Write-Host "本地 commit 已生成，但未推送。" -ForegroundColor Yellow
    exit 6
}
$env:GIT_SSH_COMMAND = ('"' + $sshExe + '" -i "' + $keyPath + '" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new')

Write-Host "推送到 git@github.com:$repoSlug (master) ..."
& git -c credential.helper= -c core.quotePath=false push origin HEAD:master
if ($LASTEXITCODE -ne 0) {
    Write-Host "push 失败（远端未变）。常见原因：deploy key 没勾 Allow write access / 没网络 / 代理劫持。" -ForegroundColor Red
    Write-Host "本地 commit 仍在，修好后可直接重跑本脚本（-Yes 跳过确认），或 git reset --soft HEAD~1 撤销该 commit。" -ForegroundColor Yellow
    exit 6
}

Write-Host ""
Write-Host "推送成功。" -ForegroundColor Green
Write-Host "云端闸门：https://github.com/$repoSlug/actions/workflows/release-gate.yml"
Write-Host "Release 页：https://github.com/$repoSlug/releases"
Write-Host ""
Write-Host "接下来会发生什么："
Write-Host "  1. release-gate 在云端再跑一次隐私门禁 + 版本一致性（+ 有 .mjs 时跑单测）"
Write-Host "  2. 全部通过才打 tag $($meta.tag)、建 release/$($meta.tag) 分支和 Release"
Write-Host "  3. 如果 gate 失败：tag 与 Release 都不会生成，仓库里只多一个 commit；修好后再发一个补丁版本"
Write-Host ""
Write-Host "回退方式（不要 force push）："
Write-Host "  git revert HEAD 后再发一个新版本；或 GitHub 上删 tag 与 Release 页"

# 回执：等云端闸门出结果再发一封（best-effort，失败不影响已完成的推送）
$notifyScript = Join-Path $PSScriptRoot "notify.ps1"
if (Test-Path $notifyScript) {
    . $notifyScript
    $nl = [string][char]13 + [string][char]10
    $headSha = (& git rev-parse HEAD).Trim()
    Write-Host ""
    Write-Host "等待云端闸门结果（最多约 8 分钟；Ctrl+C 可跳过，推送已完成不受影响）..." -ForegroundColor Cyan
    # 判据 1（权威）：tag 出现 = gate 全通过且已发布。只用 deploy key 只读远端，不依赖 PAT 的 Actions 权限。
    $tagFound = $null
    for ($i = 0; $i -lt 24; $i++) {
        $tagFound = Get-ReleaseTagState -Tag $meta.tag
        if ($tagFound -eq $true) { break }
        Start-Sleep -Seconds 20
    }
    # 判据 2（可选补充）：PAT 若带 Actions:Read 才能读到 run 详情，读不到不影响结论
    $run = Get-ReleaseRunStatus -Sha $headSha
    $body = @()
    $body += "ocs-ai 自动发布 · 云端结果"
    $body += ""
    $body += "版本：" + $meta.version + "（tag " + $meta.tag + "）"
    $body += "commit：" + $headSha
    if ($tagFound -eq $true) {
        $body += "闸门结果：通过（tag " + $meta.tag + " 已生成，说明隐私门禁与版本一致性都过了）"
        $body += "Release：https://github.com/" + $repoSlug + "/releases/tag/" + $meta.tag
        if ($run) { $body += "运行详情：" + $run.html_url + "（" + $run.status + " / " + $run.conclusion + "）" }
        $subject = "[ocs-ai] v" + $meta.version + " 云端闸门：success"
    } elseif ($tagFound -eq $false) {
        $body += "闸门结果：8 分钟内没有看到 tag " + $meta.tag
        $body += "两种可能：① 闸门失败（不会生成 tag 与 Release，仓库里只多一个 commit）；"
        $body += "         ② 还在排队/运行。先看 Actions：https://github.com/" + $repoSlug + "/actions/workflows/release-gate.yml"
        $body += "若确认失败：修好后发一个新版本，不要 force push。"
        $subject = "[ocs-ai] v" + $meta.version + " 云端闸门：未见 tag（需人工确认）"
    } else {
        $body += "闸门结果：读不到远端 tag（SSH 不通或本地不在仓库里）"
        $body += "手动查看：https://github.com/" + $repoSlug + "/actions/workflows/release-gate.yml"
        $subject = "[ocs-ai] v" + $meta.version + " 云端闸门：状态未知"
    }
    Send-RelayMail -Subject $subject -Body ($body -join $nl) | Out-Null
}
exit 0
