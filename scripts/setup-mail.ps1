#requires -Version 5.1
<#
  一次性配置 QQ 邮箱发件凭证（本机加密保存，不进仓库）。

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-mail.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-mail.ps1 -Slot fallback
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-mail.ps1 -Slot fallback -SmtpHost smtp.qq.com -Force

  参数：
    -Slot   main（默认，主发件箱）或 fallback（兜底发件箱）；也可自定义其它槽位名
    -SmtpHost SMTP 服务器地址，默认 smtp.qq.com（换服务商时一起改这里）
    -To     自检邮件收件人，默认发给自己（发件账号）
    -Force  覆盖已存在的同槽位凭证
    -NoTest 只存凭证，不发自检信

  授权码获取：QQ 邮箱网页版 -> 设置 -> 账户与安全 -> 安全设置 -> 开启「IMAP/SMTP 服务」->
               生成授权码（16 位，不是 QQ 登录密码）。

  保存位置：%LOCALAPPDATA%\ocs-ai-release\mail.dpapi          （main 槽）
            %LOCALAPPDATA%\ocs-ai-release\mail-<slot>.dpapi    （其它槽位）
            DPAPI CurrentUser，目录 ACL 收紧为仅当前用户。
  注意：改完凭证必须重启中继（mailer.mjs 有内存缓存）。
#>
[CmdletBinding()]
param(
    [switch]$Force,
    [string]$Slot = 'main',
    [string]$SmtpHost = 'smtp.qq.com',
    [string]$To = '',
    [switch]$NoTest
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

if ($Slot -notmatch '^[A-Za-z0-9_-]+$') { Write-Host "槽位名只能是字母数字下划线横线：$Slot" -ForegroundColor Red; exit 1 }
if ([string]::IsNullOrWhiteSpace($SmtpHost)) { $SmtpHost = 'smtp.qq.com' }
$Slot = $Slot.ToLower()

$dir = Join-Path $env:LOCALAPPDATA "ocs-ai-release"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$blob = if ($Slot -eq 'main') { Join-Path $dir "mail.dpapi" } else { Join-Path $dir ("mail-" + $Slot + ".dpapi") }

if ((Test-Path $blob) -and -not $Force) {
    Write-Host "已有凭证：$blob（要覆盖请加 -Force）" -ForegroundColor Yellow
    exit 1
}

$label = if ($Slot -eq 'main') { "主发件箱（main）" } else { "槽位 " + $Slot }
Write-Host ("QQ 邮箱发件凭证配置 - " + $label) -ForegroundColor Cyan
Write-Host ("SMTP 服务器：" + $SmtpHost) -ForegroundColor DarkGray
Write-Host "授权码在：QQ 邮箱 -> 设置 -> 账户与安全 -> 安全设置 -> 开启 IMAP/SMTP -> 生成授权码" -ForegroundColor DarkGray
Write-Host ""

$account = ([string](Read-Host "QQ 邮箱地址（完整地址，形如 你的QQ号@qq.com）")).Trim()
if ($account -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') {
    Write-Host "看起来不是邮箱地址：$account" -ForegroundColor Red
    exit 1
}
$mailDomain = $account.Split('@')[-1].ToLower()
if ($SmtpHost -eq 'smtp.qq.com' -and $mailDomain -ne 'qq.com') {
    Write-Host ("注意：发件地址是 " + $mailDomain + "，但 SMTP 服务器还是 smtp.qq.com；换服务商请用 -SmtpHost 指定。") -ForegroundColor Yellow
}

$sec = Read-Host -AsSecureString "授权码（16 位，输入不回显）"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
$code = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
$sec = $null
$code = $code.Trim()
if ($code.Length -lt 8) { Write-Host ("授权码长度可疑（" + $code.Length + " 位），已中止。") -ForegroundColor Red; exit 1 }

Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue
$json = @{ account = $account; authCode = $code; host = $SmtpHost } | ConvertTo-Json -Compress
$enc = [System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($json), $null, "CurrentUser")
[IO.File]::WriteAllBytes($blob, $enc)
$code = $null
$json = $null
icacls $dir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null

Write-Host ""
Write-Host "已加密保存：$blob" -ForegroundColor Green
Write-Host ""

if ($NoTest) { Write-Host "已跳过自检（-NoTest）。" -ForegroundColor Yellow; exit 0 }

# 自检走 node mailer.mjs：本机 .NET/curl 走 Schannel 会 SEC_E_NO_CREDENTIALS，PowerShell 发信不可靠
$node = (Get-Command node.exe -ErrorAction SilentlyContinue)
if (-not $node) { Write-Host "未找到 node.exe，跳过自检；请手动跑：node mailer.mjs --test --slot $Slot" -ForegroundColor Yellow; exit 0 }

$here = Split-Path -Parent $PSScriptRoot
$target = if ([string]::IsNullOrWhiteSpace($To)) { $account } else { $To }
Write-Host ("发送自检邮件到 " + $target + " ...") -ForegroundColor Cyan
$nodeArgs = @((Join-Path $here 'mailer.mjs'), '--test', '--slot', $Slot, '--to', $target)
$out = & $node.Source @nodeArgs 2>&1
$last = ($out | Select-Object -Last 1)
Write-Host ("自检结果：" + $last) -ForegroundColor Gray
$ok = $false
try { $ok = [bool](($last | ConvertFrom-Json).ok) } catch { $ok = $false }

if ($ok) {
    Write-Host ""
    Write-Host "配置完成。别忘了重启中继，新凭证才会生效。" -ForegroundColor Green
    exit 0
}
Write-Host ""
Write-Host "凭证已保存，但自检发送失败 —— 检查：授权码是否最新（重开 IMAP/SMTP 会作废旧码）、邮箱是否限制了 SMTP、SMTP 服务器地址是否正确。" -ForegroundColor Yellow
exit 2
