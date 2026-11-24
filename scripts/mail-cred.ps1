# 解出指定槽位的发件凭证（main = mail.dpapi，其余 = mail-<slot>.dpapi）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mail-cred.ps1 [-Slot fallback]
# 输出：单行 JSON {ok, slot, account, authCode, host}；失败 exit 1
param([string]$Slot = 'main')

. (Join-Path $PSScriptRoot 'notify.ps1')
$c = Get-MailCredential $Slot
if (-not $c -or -not $c.account -or -not $c.authCode) { Write-Output '{"ok":false}'; exit 1 }
$hostName = if ($c.host) { [string]$c.host } else { 'smtp.qq.com' }
$o = [ordered]@{
    ok = $true
    slot = [string]$Slot
    account = [string]$c.account
    authCode = [string]$c.authCode
    host = $hostName
}
[Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
