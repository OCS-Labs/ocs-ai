#requires -Version 5.1
<#
  邮件通知库（best-effort）。由 publish.ps1 / approve-publish.ps1 点源引用，不单独执行。

  凭证：%LOCALAPPDATA%\ocs-ai-release\mail.dpapi（DPAPI CurrentUser，JSON {account, authCode}）
        由 scripts\setup-mail.ps1 生成；授权码是 QQ 邮箱「IMAP/SMTP 服务」的授权码，不是 QQ 密码。
  Actions 查询：读同一个目录下的 pat.dpapi（最小权限 PAT），缺则跳过状态轮询。

  设计原则：通知失败绝不改变发布流程的退出码。
#>

$script:MailDir = Join-Path $env:LOCALAPPDATA "ocs-ai-release"
$script:MailBlob = Join-Path $script:MailDir "mail.dpapi"
# 多槽位：main = mail.dpapi（主发件箱）；其余槽位 = mail-<slot>.dpapi（如 fallback）
function Get-MailBlob([string]$slot = "main") {
    if ([string]::IsNullOrWhiteSpace($slot) -or $slot -eq "main") { return $script:MailBlob }
    $safe = ($slot -replace '[^A-Za-z0-9_-]', '')
    if ([string]::IsNullOrEmpty($safe)) { throw "非法槽位名：$slot" }
    return (Join-Path $script:MailDir ("mail-" + $safe + ".dpapi"))
}
$script:PatBlob = Join-Path $script:MailDir "pat.dpapi"
$script:RepoSlug = "OCS-Labs/ocs-ai"

function Test-MailConfigured([string]$slot = "main") { return (Test-Path (Get-MailBlob $slot)) }

function Unprotect-Blob([string]$path) {
    Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue
    $b = [IO.File]::ReadAllBytes($path)
    $p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, "CurrentUser")
    [Text.Encoding]::UTF8.GetString($p)
}

function Get-MailCredential([string]$slot = "main") {
    $blob = Get-MailBlob $slot
    if (-not (Test-Path $blob)) { return $null }
    try { return ((Unprotect-Blob $blob) | ConvertFrom-Json) } catch { return $null }
}

function Send-RelayMail {
    param([string]$Subject, [string]$Body, [string]$To)
    if (-not (Test-Path $script:MailBlob)) {
        Write-Host "（未配置邮件凭证，跳过通知；先跑 scripts\setup-mail.ps1）" -ForegroundColor DarkGray
        return $false
    }
    try {
        $cred = Get-MailCredential
        if (-not $cred -or -not $cred.account -or -not $cred.authCode) { throw "mail.dpapi 内容不完整，请重跑 scripts\setup-mail.ps1" }
        $to = if ([string]::IsNullOrWhiteSpace($To)) { $cred.account } else { $To }
        $msg = New-Object System.Net.Mail.MailMessage
        $msg.From = New-Object System.Net.Mail.MailAddress($cred.account, "ocs-ai release bot")
        $msg.To.Add($to)
        $msg.Subject = $Subject
        $msg.SubjectEncoding = [Text.Encoding]::UTF8
        $msg.Body = $Body
        $msg.BodyEncoding = [Text.Encoding]::UTF8
        $msg.IsBodyHtml = $false
        # QQ 邮箱：587 走 STARTTLS（SmtpClient 唯一可靠支持的方式），465 隐式 SSL 兜底
        $sent = $false
        foreach ($port in @(587, 465)) {
            try {
                $smtp = New-Object System.Net.Mail.SmtpClient("smtp.qq.com", $port)
                $smtp.EnableSsl = $true
                $smtp.Timeout = 30000
                $smtp.Credentials = New-Object System.Net.NetworkCredential($cred.account, $cred.authCode)
                $smtp.Send($msg)
                $smtp.Dispose()
                $sent = $true
                break
            } catch {
                if ($smtp) { $smtp.Dispose() }
                $lastErr = $_.Exception.Message
            }
        }
        $msg.Dispose()
        if (-not $sent) { throw $lastErr }
        Write-Host ("已发送通知邮件：" + $Subject) -ForegroundColor Green
        return $true
    } catch {
        Write-Host ("通知邮件发送失败（不影响发布）：" + $_.Exception.Message) -ForegroundColor Yellow
        return $false
    }
}

function Get-ReleaseTagState {
    # 判断「云端闸门是否已经放行」最稳的办法：看 tag 有没有出现。
    # tag 只在 gate 全通过后由 release job 创建，所以 tag 存在 = 通过且已发布。
    # 这条路只用 SSH deploy key（只读远端），不需要额外 API 权限。
    param([string]$Tag)
    try {
        $out = & git ls-remote --tags origin ("refs/tags/" + $Tag)
        if ($LASTEXITCODE -ne 0) { return $null }
        if ([string]::IsNullOrWhiteSpace(($out | Out-String))) { return $false }
        return $true
    } catch { return $null }
}
function Get-ReleaseRunStatus {
    param([string]$Sha)
    if (-not (Test-Path $script:PatBlob)) { return $null }
    $tok = $null
    try { $tok = Unprotect-Blob $script:PatBlob } catch { return $null }
    if ([string]::IsNullOrWhiteSpace($tok)) { return $null }
    $path = "repos/" + $script:RepoSlug + "/actions/runs?head_sha=" + $Sha + "&per_page=1"

    # 路径 1：.NET（Invoke-RestMethod）。本机开了 Watt Toolkit 之类加速器时，
    # TLS 握手可能失败（"基础连接已经关闭 / 安全包中没有可用的凭证"），此时降到路径 2。
    try {
        $h = @{ Authorization = "Bearer $tok"; Accept = "application/vnd.github+json"; "User-Agent" = "ocs-ai-release" }
        $resp = Invoke-RestMethod -Uri ("https://api.github.com/" + $path) -Headers $h -TimeoutSec 20
        if ($resp.total_count -ge 1) { $tok = $null; return $resp.workflow_runs[0] }
        return $null
    } catch { }

    # 路径 2：gh CLI（Go 自己的 TLS 栈，含系统证书库，不受 .NET 握手问题影响）。
    # PAT 通过 GH_TOKEN 临时注入，仍然只用最小权限令牌，不借用 gh 的登录 token。
    try {
        $oldErr = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        $ghExe = "D:\Programs\gh\bin\gh.exe"
        if (-not (Test-Path $ghExe)) { $ghExe = "gh" }
        $oldTok = $env:GH_TOKEN
        $env:GH_TOKEN = $tok
        $raw = & $ghExe api $path
        $env:GH_TOKEN = $oldTok
        $tok = $null
        $ErrorActionPreference = $oldErr
        if (-not $raw) { return $null }
        $resp2 = (($raw | Out-String).Trim() | ConvertFrom-Json)
        if ($resp2.total_count -ge 1) { return $resp2.workflow_runs[0] }
        return $null
    } catch { $tok = $null; return $null }
}
