#requires -Version 5.1
<#
  一次性：生成 SSH deploy key（ed25519、无口令）并配好 %USERPROFILE%\.ssh\config。
  为什么不用 PAT：PAT 2027-02-21 到期，到期那天的夜间发布会静默失败；deploy key 不过期，
  权限只有 git 读写（拿不到 API），也不受本机加速器 MITM 影响（SSH 走 ssh.github.com:443）。

  必须在【普通 PowerShell 窗口】手动运行，不能在 DSH 沙箱里跑：
  沙箱只允许写工作区，写 C:\Users\<你>\.ssh 会被拒绝。

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\OCS-AI答题包\scripts\setup-deploy-key.ps1
#>
[CmdletBinding()]
param(
    [string]$Comment = "ocs-ai-release@laptop"
)

$ErrorActionPreference = "Stop"
$sshExe   = Join-Path $env:WINDIR "System32\OpenSSH\ssh.exe"
$sshKeyGen = Join-Path $env:WINDIR "System32\OpenSSH\ssh-keygen.exe"
$storeDir = Join-Path $env:LOCALAPPDATA "ocs-ai-release"
$keyPath  = Join-Path $storeDir "deploy_key_ed25519"
$sshDir   = Join-Path $env:USERPROFILE ".ssh"
$cfgPath  = Join-Path $sshDir "config"
$nl = [string][char]13 + [string][char]10

if (-not (Test-Path $sshExe)) { throw "找不到 $sshExe（Windows OpenSSH 客户端未装？）" }
if (-not (Test-Path $sshKeyGen)) { throw "找不到 $sshKeyGen" }
if (Test-Path $keyPath) {
    Write-Host "私钥已存在：$keyPath" -ForegroundColor Yellow
    throw "本脚本不会覆盖已有私钥。如需重新生成，请先备份并手动删除它。"
}

# 1) 目录 + ACL（沿用 pat.dpapi 的做法：只有本人可读写）
New-Item -ItemType Directory -Force -Path $storeDir | Out-Null
& icacls $storeDir /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "设置目录 ACL 失败" }

# 2) 生成无口令 ed25519
& $sshKeyGen -t ed25519 -a 100 -N '""' -C $Comment -f $keyPath
if ($LASTEXITCODE -ne 0) { throw "ssh-keygen 失败，退出码 $LASTEXITCODE" }
& icacls $keyPath /inheritance:r /grant:r "$($env:USERNAME):(R)" | Out-Null

# 3) ~/.ssh/config：只追加，不覆盖已有内容
New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
$identity = ($keyPath -replace '\\', '/')
$block = @(
    "",
    "# --- ocs-ai release automation (added $(Get-Date -Format 'yyyy-MM-dd')) ---",
    "Host github.com",
    "    HostName ssh.github.com",
    "    Port 443",
    "    User git",
    "    IdentityFile $identity",
    "    IdentitiesOnly yes",
    "    ServerAliveInterval 30",
    "# --- end ocs-ai ---",
    ""
) -join $nl

$existing = if (Test-Path $cfgPath) { [IO.File]::ReadAllText($cfgPath) } else { "" }
if ($existing -match '(?m)^\s*Host\s+github\.com\s*$') {
    Write-Warning "~/.ssh/config 里已有 Host github.com 段，未改动它。请手动确认 IdentityFile 指向：$identity"
} else {
    Add-Content -Path $cfgPath -Value $block -Encoding UTF8
    Write-Host "已追加 ~/.ssh/config（Host github.com -> ssh.github.com:443）" -ForegroundColor Green
}

# 4) 打印公钥，交给用户粘到 GitHub
Write-Host ""
Write-Host "==== 复制下面这一整行公钥 ====" -ForegroundColor Cyan
Get-Content "$keyPath.pub" -Raw | Write-Host
Write-Host "==============================" -ForegroundColor Cyan
Write-Host ""
Write-Host "下一步（在浏览器里做）："
Write-Host "  1. 打开 https://github.com/OCS-Labs/ocs-ai/settings/keys"
Write-Host "  2. Add deploy key -> Title 填 ocs-ai-release -> Key 粘贴上面的公钥"
Write-Host "  3. 勾选 Allow write access（不勾就只能读，推不上去）"
Write-Host "  4. 不要勾 Use with a GitHub App"
Write-Host ""
Write-Host "然后验证握手（应回 Hi OCS-Labs/ocs-ai! You've successfully authenticated，且不提示输入密码）："
Write-Host "  & '$sshExe' -T -p 443 git@ssh.github.com"
