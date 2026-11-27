#Requires -Version 5.1
<#
  rename-userscript.ps1 - rename the OCS userscript file and update every
  code reference that hardcodes its name.

  Why this exists: the relay (server.mjs) rescans OCS-*.user.js on every
  request, so a bare rename keeps /ocs.user.js working. But a handful of
  constants, the manifest, the checksum sheet, README and the test defaults
  still carry the literal filename. This script moves the file and rewrites
  those literals in one pass, then syntax-checks the result.

  Usage:
    pwsh -File scripts\rename-userscript.ps1                      # name from @version
    pwsh -File scripts\rename-userscript.ps1 -NewName 'OCS-5.6.3-<tag>.user.js'
    pwsh -File scripts\rename-userscript.ps1 -DryRun               # show plan only

  Notes:
  - New name must not have a lower version than the current one, otherwise the
    relay would keep picking the old file (it sorts by the version in the name).
  - Renaming does NOT make Tampermonkey re-fetch anything; bump @version and
    update from http://127.0.0.1:8787/ocs.user.js if you want that.
  - Historical docs (CHANGELOG, maintenance logs, release notes) are left
    alone on purpose: they describe what was true at the time.
#>
[CmdletBinding()]
param(
  [string]$NewName = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$utf8 = New-Object System.Text.UTF8Encoding($false)

function ReadT([string]$p) { [System.IO.File]::ReadAllText($p) }
function WriteT([string]$p, [string]$t) { [System.IO.File]::WriteAllText($p, $t, $utf8) }
function Rel([string]$p) { $p.Substring($root.Length).TrimStart('\', '/') }

# ---------- 1. locate the current userscript ----------
$cands = @(Get-ChildItem -LiteralPath $root -Filter 'OCS-*.user.js' -File |
  Where-Object { $_.Name -cmatch '^OCS-\d+(\.\d+)*-.+\.user\.js$' } | ForEach-Object {
  $m = [regex]::Match($_.Name, '(\d+)\.(\d+)\.(\d+)')
  $ver = if ($m.Success) { [int]$m.Groups[1].Value * 1000000 + [int]$m.Groups[2].Value * 1000 + [int]$m.Groups[3].Value } else { 0 }
  [pscustomobject]@{ File = $_; Ver = $ver; VerStr = $(if ($m.Success) { $m.Value } else { '' }) }
} | Sort-Object -Property Ver, @{ Expression = { $_.File.LastWriteTimeUtc } } -Descending)

if ($cands.Count -eq 0) { throw "No versioned OCS-<ver>-<tag>.user.js found in $root" }
$old = $cands[0]
if ($cands.Count -gt 1) {
  Write-Host ("note: {0} userscripts present, using the highest-versioned one" -f $cands.Count) -ForegroundColor Yellow
  $cands | Select-Object -Skip 1 | ForEach-Object { Write-Host ("      ignoring: " + $_.File.Name) -ForegroundColor DarkGray }
}

$OldName = $old.File.Name
$OldPath = $old.File.FullName

# ---------- 2. read @version, decide the new name ----------
$head = ReadT $OldPath
if ($head.Length -gt 2000) { $head = $head.Substring(0, 2000) }
$mv = [regex]::Match($head, '@version\s+(\S+)')
$AtVersion = if ($mv.Success) { $mv.Groups[1].Value } else { $old.VerStr }
$suffix = [regex]::Match($OldName, '^OCS-[\d.]+-(.+)\.user\.js$').Groups[1].Value
if (-not $suffix) { $suffix = 'yuyu' }

if (-not $NewName) { $NewName = "OCS-$AtVersion-$suffix.user.js" }
if ($NewName -notmatch '^OCS-.*\.user\.js$') { throw "NewName must look like OCS-<version>-<tag>.user.js (got '$NewName')" }

$nm = [regex]::Match($NewName, '(\d+)\.(\d+)\.(\d+)')
$NewVer = if ($nm.Success) { [int]$nm.Groups[1].Value * 1000000 + [int]$nm.Groups[2].Value * 1000 + [int]$nm.Groups[3].Value } else { 0 }
$NewVerStr = if ($nm.Success) { $nm.Value } else { $AtVersion }

if ($NewName -eq $OldName) { Write-Host "Already named $OldName - nothing to rename." -ForegroundColor Green; return }
if ($NewVer -lt $old.Ver) {
  throw "New name's version ($NewVerStr) is lower than the current one ($($old.VerStr)). The relay sorts by the version in the filename and would keep serving the old file."
}
$NewPath = Join-Path $root $NewName
if (Test-Path -LiteralPath $NewPath) { throw "Target already exists: $NewPath" }

$oldEsc = [regex]::Escape($OldName)

# Locate the checksum sheet by content (a line like "64-hex<TAB/space>OCS-*.user.js")
# instead of by its non-ASCII filename, so this script stays pure ASCII and is read
# correctly by Windows PowerShell 5.1 as well as pwsh.
$sheet = Get-ChildItem -LiteralPath $root -Filter '*.md' -File |
  Where-Object { (ReadT $_.FullName) -match '(?m)^[0-9A-Fa-f]{64}\s+OCS-.*\.user\.js' } |
  Select-Object -First 1
$sheetRel = if ($sheet) { Rel $sheet.FullName } else { '' }
Write-Host ""
Write-Host "rename : $OldName" -ForegroundColor Cyan
Write-Host "     -> : $NewName  (@version $AtVersion)" -ForegroundColor Cyan
if ($DryRun) { Write-Host "mode   : DRY RUN (no changes written)" -ForegroundColor Yellow }
Write-Host ""

# ---------- 3. literal replacements ----------
# each entry: label, file, regex, replacement, required?
$edits = @(
  @{ Label = 'server.mjs fallback name'; File = 'server.mjs'
     Pattern = "(const\s+USERSCRIPT_FALLBACK\s*=\s*')$oldEsc(')"; Eval = { param($m) $m.Groups[1].Value + $NewName + $m.Groups[2].Value } }
  @{ Label = 'server.mjs fallback version'; File = 'server.mjs'
     Pattern = "version:\s*'[^']+',\s*ver:\s*\d+"; Repl = "version: '$NewVerStr', ver: $NewVer" }
  @{ Label = 'monitor.mjs fallback name'; File = 'monitor/monitor.mjs'
     Pattern = "(const\s+SCRIPT_FALLBACK\s*=\s*path\.join\(PKG,\s*')$oldEsc(')"; Eval = { param($m) $m.Groups[1].Value + $NewName + $m.Groups[2].Value } }
  @{ Label = 'monitor.mjs fallback version'; File = 'monitor/monitor.mjs'
     Pattern = "version: '[^']+'(?= \})"; Eval = { param($m) "version: '" + $NewVerStr + "'" } }
  @{ Label = 'manifest.json references'; File = 'manifest.json'
     Pattern = $oldEsc; Repl = $NewName }
  @{ Label = 'README.md references'; File = 'README.md'
     Pattern = $oldEsc; Repl = $NewName }
  @{ Label = 'checksum sheet name'; File = $sheetRel
     Pattern = $oldEsc; Repl = $NewName }
  @{ Label = 'tests default path (completion-hybrid)'; File = 'tests/completion-hybrid.test.mjs'
     Pattern = $oldEsc; Repl = $NewName }
  @{ Label = 'tests default path (video-heal)'; File = 'tests/video-heal.test.mjs'
     Pattern = $oldEsc; Repl = $NewName }
)

$changed = @()
foreach ($e in $edits) {
  if ([string]::IsNullOrWhiteSpace($e.File)) { continue }
  $p = Join-Path $root $e.File
  if (-not (Test-Path -LiteralPath $p)) { Write-Host ("skip   {0}  (missing: {1})" -f $e.Label, $e.File) -ForegroundColor DarkYellow; continue }
  $text = ReadT $p
  $count = ([regex]::Matches($text, $e.Pattern)).Count
  if ($count -eq 0) { Write-Host ("skip   {0}  (pattern not found in {1})" -f $e.Label, $e.File) -ForegroundColor DarkYellow; continue }
  if ($e.ContainsKey('Eval')) { $new = [regex]::Replace($text, $e.Pattern, $e.Eval) }
  else { $new = [regex]::Replace($text, $e.Pattern, $e.Repl) }
  if ($new -eq $text) { Write-Host ("skip   {0}  (no change)" -f $e.Label) -ForegroundColor DarkGray; continue }
  if (-not $DryRun) { WriteT $p $new }
  $changed += $e.File
  Write-Host ("edit   {0}  x{1}  {2}" -f $e.File, $count, $e.Label) -ForegroundColor Green
}

# ---------- 4. rename the file ----------
if ($DryRun) {
  Write-Host ("would rename: {0} -> {1}" -f $OldName, $NewName) -ForegroundColor Yellow
} else {
  Rename-Item -LiteralPath $OldPath -NewName $NewName
  Write-Host ("moved  {0} -> {1}" -f $OldName, $NewName) -ForegroundColor Green
}

# ---------- 5. verify ----------
if (-not $DryRun) {
  Write-Host ""
  Write-Host "verify:" -ForegroundColor Cyan
  foreach ($mjs in @('server.mjs', 'monitor/monitor.mjs', '.watch/accd-watch.mjs')) {
    $p = Join-Path $root $mjs
    if (-not (Test-Path -LiteralPath $p)) { continue }
    & node --check $p
    if ($LASTEXITCODE -eq 0) { Write-Host ("  ok   node --check {0}" -f $mjs) -ForegroundColor Green }
    else { Write-Host ("  FAIL node --check {0}" -f $mjs) -ForegroundColor Red }
  }
  try { $null = (ReadT (Join-Path $root 'manifest.json') | ConvertFrom-Json); Write-Host "  ok   manifest.json parses" -ForegroundColor Green }
  catch { Write-Host ("  FAIL manifest.json: " + $_.Exception.Message) -ForegroundColor Red }

  $sha = (Get-FileHash -LiteralPath $NewPath -Algorithm SHA256).Hash
  Write-Host ("  sha256 {0}  {1}" -f $sha, $NewName) -ForegroundColor Green
  Write-Host ""
  Write-Host "next:" -ForegroundColor Cyan
  Write-Host "  1) relay check : curl http://127.0.0.1:8787/ocs.user.js -UseBasicParsing | Select-Object -First 1"
  Write-Host "  2) watcher     : node .watch\accd-watch.mjs --dry-run   (script.file should be the new name)"
  Write-Host "  3) Tampermonkey only re-fetches when @version changes; bump it and update from /ocs.user.js"
}

# ---------- 6. docs left untouched on purpose ----------
Write-Host ""
Write-Host "not touched (review by hand if you care):" -ForegroundColor DarkGray
$review = @(Get-ChildItem -LiteralPath $root -File | Where-Object { $_.Name -eq 'LICENSE' })
$review += @(Get-ChildItem -LiteralPath (Join-Path $root 'docs') -Filter '*.md' -File -ErrorAction SilentlyContinue)
foreach ($f in $review) {
  $n = ([regex]::Matches((ReadT $f.FullName), $oldEsc)).Count
  if ($n -gt 0) { Write-Host ("  {0}  ({1} hit{2})" -f (Rel $f.FullName), $n, $(if ($n -eq 1) { '' } else { 's' })) -ForegroundColor DarkGray }
}
Write-Host ""
Write-Host ("done. {0} file(s) edited." -f $changed.Count) -ForegroundColor Cyan
