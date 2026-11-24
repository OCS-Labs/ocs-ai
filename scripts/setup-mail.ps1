#requires -Version 5.1
<#
  一次性配置 QQ 邮箱通知凭证（本机加密保存，不进仓库）。

  用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-mail.ps1

  授权码获取：QQ 邮箱网页版 -> 设置 -> 账户与安全 -> 安全设置 -> 开启「IMAP/SMTP 服务」->
              生成授权码（16 位，不是 QQ 登录密码）。

  保存位置：%LOCALAPPDATA%\ocs-ai-release\mail.dpapi（DPAPI CurrentUser）
            目录 ACL 收紧为仅当前用户；文件无法被其它账户或拷到别的机器解密。
#>
[CmdletBinding()]
param([switch]$Force)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$dir = Join-Path $env:LOCALAPPDATA "ocs-ai-release"
$blob = Join-Path $dir "mail.dpapi"
New-Item -ItemType Directory -Force -Path $dir | Out-Null

if ((Test-Path $blob) -and -not $Force) {
    Write-Host "已有凭证：$blob（要覆盖请加 -Force）" -ForegroundColor Yellow
    exit 1
}

Write-Host "QQ 邮箱通知配置" -ForegroundColor Cyan
Write-Host "授权码在：QQ 邮箱 -> 设置 -> 账户与安全 -> 安全设置 -> 开启 IMAP/SMTP -> 生成授权码" -ForegroundColor DarkGray
Write-Host ""

$account = (Read-Host "QQ 邮箱地址（完整地址，形如 你的QQ号@qq.com）").Trim()
if ($account -notmatch "^[^@\s]+@qq\.com$") {
    Write-Host "看起来不是 QQ 邮箱地址：$account" -ForegroundColor Red
    exit 1
}
$sec = Read-Host -AsSecureString "授权码（16 位，输入不回显）"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
$code = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
$sec = $null
$code = $code.Trim()
if ($code.Length -lt 8) { Write-Host "授权码长度可疑（$($code.Length) 位），已中止。" -ForegroundColor Red; exit 1 }

Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue
$json = @{ account = $account; authCode = $code } | ConvertTo-Json -Compress
$enc = [System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($json), $null, "CurrentUser")
[IO.File]::WriteAllBytes($blob, $enc)
$code = $null
$json = $null
icacls $dir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null

Write-Host ""
Write-Host "已加密保存：$blob" -ForegroundColor Green
Write-Host ""
Write-Host "发送测试邮件到 $account ..." -ForegroundColor Cyan
. (Join-Path $PSScriptRoot "notify.ps1")
$ok = Send-RelayMail -Subject "[ocs-ai] 通知通道测试" -Body ("这是一封测试邮件。收到它说明发布通知已经通了。" + [string][char]13 + [string][char]10 + "时间：" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss"))
if ($ok) { Write-Host "配置完成。" -ForegroundColor Green; exit 0 }
Write-Host "凭证已保存，但测试发送失败 —— 检查授权码是否最新（重开 IMAP/SMTP 会作废旧码）、或 QQ 邮箱是否限制了 SMTP。" -ForegroundColor Yellow
exit 2
