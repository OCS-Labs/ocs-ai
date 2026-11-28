# OCS AI 中继 - 托盘版
# 图标在任务栏右下角 ^ 里；双击 = 打开状态页；右键 = 重启 / 停止 / 退出。
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $here 'tray.log'
function Write-Log($m) { try { Add-Content -Path $log -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch {} }

# 单实例：已经有一个托盘在跑就直接退出
try {
    $script:mutexId = [Math]::Abs(($here -replace '[^A-Za-z0-9]', '').GetHashCode()).ToString()
$script:mutex = New-Object System.Threading.Mutex($false, ('Global\OCS-AI-Tray-' + $script:mutexId))
    if (-not $script:mutex.WaitOne(0)) { exit }
} catch {}

Write-Log 'tray start'
$node   = Join-Path $here 'node\node.exe'
$server = Join-Path $here 'server.mjs'
$tut    = Join-Path $here '使用教程.pdf'
$port   = 8787
try {
    $cfg = Get-Content (Join-Path $here 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.port) { $port = [int]$cfg.port }
} catch { Write-Log ('config read failed: ' + $_.Exception.Message) }

$script:child = $null

# 读取多账号配置，为托盘生成「独立浏览器 / 独立浏览器2 …」菜单项。
# 每次读取都返回一个「快照对象」：托盘定时比对它的签名，accounts.json 变了就重建菜单，
# 不用再重启托盘。
$script:accountsFile = Join-Path $here 'accounts.json'

function Read-TrayAccounts {
    $list = @()
    try {
        if (Test-Path -LiteralPath $script:accountsFile) {
            $accJson = Get-Content -LiteralPath $script:accountsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $accIdx = 0
            foreach ($a in @($accJson.accounts)) {
                if ($a -and $a.id -and ($a.enabled -ne $false)) {
                    $list += [pscustomobject]@{ id = [string]$a.id; label = [string]($(if ($a.label) { $a.label } else { $a.id })); idx = $accIdx }
                    $accIdx++
                }
            }
        }
    } catch { Write-Log ('accounts read failed: ' + $_.Exception.Message) }
    if (-not $list.Count) { $list = @([pscustomobject]@{ id = 'default'; label = '主账号'; idx = 0 }) }
    return ,$list
}

function Get-AccountsSignature($list) {
    return (($list | ForEach-Object { '' + $_.id + '|' + $_.label + '|' + $_.idx }) -join ';')
}

# 共享状态：事件处理器（不同作用域）里要看到同一个对象，必须经由可变对象，不能靠 $script: 赋值
$script:accState = [pscustomobject]@{ list = @(); sig = '' }
$script:accState.list = Read-TrayAccounts
$script:accState.sig  = Get-AccountsSignature $script:accState.list

function Get-PortOwner {
    try {
        $c = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($c) { return [int]$c.OwningProcess }
    } catch {}
    return 0
}

function New-TrayIcon {
    try {
        $bmp = New-Object System.Drawing.Bitmap 32, 32
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = 'AntiAlias'
        $g.Clear([System.Drawing.Color]::Transparent)
        $blue = [System.Drawing.Color]::FromArgb(255, 37, 99, 235)
        $white = [System.Drawing.Color]::White
        $brush = New-Object System.Drawing.SolidBrush $blue
        $g.FillEllipse($brush, 0, 0, 32, 32)
        $wb = New-Object System.Drawing.SolidBrush $white
        # 鱼身
        $g.FillEllipse($wb, 6, 11, 15, 10)
        # 鱼尾
        $pts = @(
            (New-Object System.Drawing.Point 20, 16),
            (New-Object System.Drawing.Point 28, 10),
            (New-Object System.Drawing.Point 28, 22)
        )
        $g.FillPolygon($wb, $pts)
        # 眼睛
        $eb = New-Object System.Drawing.SolidBrush $blue
        $g.FillEllipse($eb, 9, 14, 3, 3)
        $g.Dispose()
        return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    } catch { return [System.Drawing.SystemIcons]::Application }
}

function Start-Relay {
    # 端口上已经有人在服务，就别重复起（可能是守护任务拉起的）
    if (Test-Health) { Write-Log ('relay already up, pid=' + (Get-PortOwner)); return }
    if ($script:child -and -not $script:child.HasExited) { return }
    $script:child = Start-Process -FilePath $node -ArgumentList ('"' + $server + '"') -WorkingDirectory $here -WindowStyle Hidden -PassThru
    Write-Log ('relay pid=' + $script:child.Id)
}

function Stop-Relay {
    if ($script:child -and -not $script:child.HasExited) {
        try { Stop-Process -Id $script:child.Id -Force; Write-Log 'child stopped' } catch {}
    }
    # 关键：把真正在监听端口的进程也停掉（不管是托盘起的还是守护任务起的）
    $owner = Get-PortOwner
    if ($owner -and $owner -ne $PID) {
        try { Stop-Process -Id $owner -Force; Write-Log ('port owner stopped: ' + $owner) } catch { Write-Log ('stop owner failed: ' + $_.Exception.Message) }
    }
}

function Test-Health {
    try { $r = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 3; return [bool]$r.ok } catch { return $false }
}

try { Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; Write-Log 'winforms ok' }
catch { Write-Log ('winforms failed: ' + $_.Exception.Message); exit 1 }

Start-Relay
Start-Sleep -Milliseconds 800

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = New-TrayIcon
$icon.Text = 'OCS AI 中继'
$icon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemStatus  = $menu.Items.Add('打开状态页')
$itemHealth  = $menu.Items.Add('检查服务')
$itemTut     = $menu.Items.Add('打开使用教程')
[void]$menu.Items.Add('-')
$itemModel   = $menu.Items.Add('模型设置…')
[void]$menu.Items.Add('-')

# 账号项动态生成：先占位一个分隔「锚点」，账号项全部插在它前面；
# accounts.json 一变就把旧账号项删掉、按新配置重建，服务类菜单项位置不动。
$script:accAnchor = New-Object System.Windows.Forms.ToolStripSeparator
[void]$menu.Items.Add($script:accAnchor)
$script:accItems = @()

# 「账号重登」子菜单：点某个账号 = 关掉它的窗口 → 清空登录态 → 用同一 profile 重开，用来换号登录。
# 放在账号锚点分隔线之后，账号项插在锚点前面，所以顺序是：账号列表 → 分隔线 → 账号重登。
$script:reloginMenu = New-Object System.Windows.Forms.ToolStripMenuItem
$script:reloginMenu.Text = '账号重登（清空登录态）'
[void]$menu.Items.Add($script:reloginMenu)

function Rebuild-AccountMenu {
    try {
        foreach ($old in $script:accItems) { try { $menu.Items.Remove($old) } catch {} }
        $script:accItems = @()
        $anchorIdx = $menu.Items.IndexOf($script:accAnchor)
        if ($anchorIdx -lt 0) { $anchorIdx = $menu.Items.Count }
        $i = 0
        foreach ($accEntry in $script:accState.list) {
            # 第一个叫「独立浏览器」，之后依次「独立浏览器2」「独立浏览器3」…
            $n = if ($accEntry.idx -eq 0) { '' } else { [string]($accEntry.idx + 1) }
            $item = New-Object System.Windows.Forms.ToolStripMenuItem
            $item.Text = ('独立浏览器' + $n + ' · ' + $accEntry.label)
            $item.Tag = $accEntry.id
            $item.add_Click({ Start-IndependentBrowser $this.Tag })
            $menu.Items.Insert($anchorIdx + $i, $item)
            $script:accItems += $item
            $i++
        }
        # 重登子菜单：一个账号一项
        $script:reloginMenu.DropDownItems.Clear()
        foreach ($accEntry in $script:accState.list) {
            $sub = New-Object System.Windows.Forms.ToolStripMenuItem
            $sub.Text = $accEntry.label
            $sub.Tag = $accEntry.id
            $sub.add_Click({ Start-IndependentBrowser $this.Tag $true })
            [void]$script:reloginMenu.DropDownItems.Add($sub)
        }
        Write-Log ('account menu rebuilt: ' + $script:accState.sig)
    } catch { Write-Log ('account menu rebuild error: ' + $_.Exception.Message) }
}

Rebuild-AccountMenu

$itemRestart = $menu.Items.Add('重启服务')
$itemStop    = $menu.Items.Add('停止服务')
[void]$menu.Items.Add('-')
$itemExit    = $menu.Items.Add('退出')

$itemStatus.add_Click({ Start-Process ('http://127.0.0.1:' + $port + '/debug') })
$itemHealth.add_Click({
    if (Test-Health) { $icon.ShowBalloonTip(3000, '中继正常', ('http://127.0.0.1:' + $port + '/health'), 'Info') }
    else { $icon.ShowBalloonTip(3000, '中继没响应', '右键「重启服务」试试', 'Warning') }
})
$itemTut.add_Click({ if (Test-Path $tut) { Start-Process $tut } })
$itemRestart.add_Click({ Stop-Relay; Start-Sleep -Milliseconds 500; Start-Relay; Start-Sleep -Milliseconds 900; Write-Log 'restart done' })
$itemStop.add_Click({ Stop-Relay })
$itemExit.add_Click({ Stop-Relay; $icon.Visible = $false; $icon.Dispose(); Write-Log 'exit'; [System.Windows.Forms.Application]::Exit() })

$itemModel.add_Click({ try { Show-ModelSettings } catch { Write-Log ('model settings error: ' + $_.Exception.Message) } })

function Start-IndependentBrowser([string]$accountId, [bool]$clearLogin) {
    try {
        $ps1 = Join-Path $here 'open-browser-edge.ps1'
        if (Test-Path $ps1) {
            $argStr = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $ps1 + '" -WaitRelay -Account "' + $accountId + '"'
            if ($clearLogin) { $argStr = $argStr + ' -ClearLogin -Yes' }
            Start-Process -FilePath 'powershell.exe' -ArgumentList $argStr -WindowStyle Hidden
            Write-Log ('browser launch requested: ' + $accountId)
        } else { Write-Log ('browser launcher missing: ' + $ps1) }
    } catch { Write-Log ('browser launch error: ' + $_.Exception.Message) }
}
$icon.ContextMenuStrip = $menu
$icon.add_DoubleClick({ Start-Process ('http://127.0.0.1:' + $port + '/debug') })
$icon.ShowBalloonTip(3000, 'OCS AI 中继已启动', '图标在右下角 ^ 里；双击打开状态页', 'Info')


# 看护：中继被外部杀掉或崩了，自动拉起（每 15 秒）
$script:watchTimer = New-Object System.Windows.Forms.Timer
$script:watchTimer.Interval = 15000
$script:watchTimer.add_Tick({
    try {
        if (-not (Test-Health)) {
            Write-Log 'watchdog: relay down, restarting'
            Start-Relay
        }
    } catch { Write-Log ('watchdog error: ' + $_.Exception.Message) }
})
$script:watchTimer.Start()


# 账号菜单热刷新：每 5 秒比一次 accounts.json 签名，变了就重建账号菜单项。
# 加锁是为了防重入：读文件偶尔慢，别让两次 tick 交叉重建菜单。
$script:accLock = New-Object System.Threading.Mutex($false, ('Global\OCS-AI-Tray-Acc-' + $script:mutexId))
$script:accTimer = New-Object System.Windows.Forms.Timer
$script:accTimer.Interval = 5000
$script:accTimer.add_Tick({
    $held = $false
    try {
        $held = $script:accLock.WaitOne(500)
        if (-not $held) { return }
        $fresh = Read-TrayAccounts
        $sig = Get-AccountsSignature $fresh
        if ($sig -ne $script:accState.sig) {
            $script:accState.list = $fresh
            $script:accState.sig  = $sig
            Rebuild-AccountMenu
        }
    } catch { Write-Log ('accounts refresh error: ' + $_.Exception.Message) }
    finally { if ($held) { try { $script:accLock.ReleaseMutex() } catch {} } }
})
$script:accTimer.Start()


function Show-ModelSettings {
    $cfgPath = Join-Path $here 'config.json'
    $cfgObj = $null
    try { $cfgObj = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $cfgObj = [pscustomobject]@{} }
    if (-not $cfgObj.providers) { $cfgObj | Add-Member -NotePropertyName providers -NotePropertyValue @() -Force }
    $script:provList = New-Object System.Collections.ArrayList
    foreach ($p in @($cfgObj.providers)) {
        if ($p) { [void]$script:provList.Add([pscustomobject]@{ name = [string]$p.name; baseUrl = [string]$p.baseUrl; model = [string]$p.model; apiKey = [string]$p.apiKey; enabled = [bool]$p.enabled; hardModel = [string]$p.hardModel; vision = ([bool]$p.vision) }) }
    }
    $activeName = [string]$cfgObj.activeProvider

    $f = New-Object System.Windows.Forms.Form
    $f.Text = '模型设置 · 鱼鱼中继'
    $f.Size = New-Object System.Drawing.Size(560, 470)
    $f.StartPosition = 'CenterScreen'
    $f.FormBorderStyle = 'FixedDialog'
    $f.MaximizeBox = $false
    $f.MinimizeBox = $false
    $f.TopMost = $true

    $lb = New-Object System.Windows.Forms.ListBox
    $lb.Location = New-Object System.Drawing.Point(16, 16)
    $lb.Size = New-Object System.Drawing.Size(170, 300)

    $lblName = New-Object System.Windows.Forms.Label; $lblName.Text = '名称'; $lblName.Location = New-Object System.Drawing.Point(200, 14); $lblName.Size = New-Object System.Drawing.Size(320, 18)
    $tbName = New-Object System.Windows.Forms.TextBox; $tbName.Location = New-Object System.Drawing.Point(200, 34); $tbName.Size = New-Object System.Drawing.Size(330, 24)
    $lblModel = New-Object System.Windows.Forms.Label; $lblModel.Text = '模型名（如 deepseek-flash / qwen-plus）'; $lblModel.Location = New-Object System.Drawing.Point(200, 64); $lblModel.Size = New-Object System.Drawing.Size(330, 18)
    $tbModel = New-Object System.Windows.Forms.TextBox; $tbModel.Location = New-Object System.Drawing.Point(200, 84); $tbModel.Size = New-Object System.Drawing.Size(330, 24)
    $lblUrl = New-Object System.Windows.Forms.Label; $lblUrl.Text = 'baseUrl（不带 /v1）'; $lblUrl.Location = New-Object System.Drawing.Point(200, 114); $lblUrl.Size = New-Object System.Drawing.Size(330, 18)
    $tbUrl = New-Object System.Windows.Forms.TextBox; $tbUrl.Location = New-Object System.Drawing.Point(200, 134); $tbUrl.Size = New-Object System.Drawing.Size(330, 24)
    $lblKey = New-Object System.Windows.Forms.Label; $lblKey.Text = '密钥'; $lblKey.Location = New-Object System.Drawing.Point(200, 164); $lblKey.Size = New-Object System.Drawing.Size(330, 18)
    $tbKey = New-Object System.Windows.Forms.TextBox; $tbKey.Location = New-Object System.Drawing.Point(200, 184); $tbKey.Size = New-Object System.Drawing.Size(330, 24); $tbKey.UseSystemPasswordChar = $true

    $rbUse = New-Object System.Windows.Forms.RadioButton
    $rbUse.Text = '用它答题'
    $rbUse.Location = New-Object System.Drawing.Point(200, 216)
    $rbUse.Size = New-Object System.Drawing.Size(120, 22)

    # 默认线路（config.json 顶层 apiKey/upstream）：只读展示，不在 providers 列表里
    $dlBase = [string]$cfgObj.upstream
    if (-not $dlBase) { $dlBase = 'https://api.deepseek.com' }
    $dlEasy = [string]$cfgObj.model
    if (-not $dlEasy) { $dlEasy = 'deepseek-flash' }
    $dlHard = [string]$cfgObj.hardModel
    $dlKey = [string]$cfgObj.apiKey
    $lblDefault = New-Object System.Windows.Forms.Label
    $lblDefault.Text = ('默认线路（只读）：' + $dlEasy + $(if ($dlHard) { ' / 准 ' + $dlHard } else { '' }) + ' · ' + $(if ($dlKey) { '密钥已配' } else { '密钥未配' }))
    $lblDefault.Location = New-Object System.Drawing.Point(200, 320)
    $lblDefault.Size = New-Object System.Drawing.Size(330, 46)
    $lblDefault.ForeColor = [System.Drawing.Color]::Black
    $lblDefault.Font = New-Object System.Drawing.Font('Microsoft YaHei', 10, [System.Drawing.FontStyle]::Bold)

    $btnAdd = New-Object System.Windows.Forms.Button; $btnAdd.Text = '添加'; $btnAdd.Location = New-Object System.Drawing.Point(16, 326); $btnAdd.Size = New-Object System.Drawing.Size(80, 28)
    $btnDel = New-Object System.Windows.Forms.Button; $btnDel.Text = '删除'; $btnDel.Location = New-Object System.Drawing.Point(104, 326); $btnDel.Size = New-Object System.Drawing.Size(80, 28)
    $btnPreset = New-Object System.Windows.Forms.Button; $btnPreset.Text = '千问预设'; $btnPreset.Location = New-Object System.Drawing.Point(200, 250); $btnPreset.Size = New-Object System.Drawing.Size(100, 26)
    $btnPreset2 = New-Object System.Windows.Forms.Button; $btnPreset2.Text = '硅基预设'; $btnPreset2.Location = New-Object System.Drawing.Point(306, 250); $btnPreset2.Size = New-Object System.Drawing.Size(100, 26)
    $btnTest = New-Object System.Windows.Forms.Button; $btnTest.Text = '测试'; $btnTest.Location = New-Object System.Drawing.Point(200, 286); $btnTest.Size = New-Object System.Drawing.Size(90, 28)
    $btnSave = New-Object System.Windows.Forms.Button; $btnSave.Text = '保存并生效'; $btnSave.Location = New-Object System.Drawing.Point(300, 286); $btnSave.Size = New-Object System.Drawing.Size(120, 28)

    $tip = New-Object System.Windows.Forms.Label
    $tip.Text = '提示：改动后点「测试」确认能通，再保存。密钥只存本机 config.json。'
    $tip.Location = New-Object System.Drawing.Point(16, 366)
    $tip.Size = New-Object System.Drawing.Size(520, 18)
    $tip.ForeColor = [System.Drawing.Color]::Gray

    $status = New-Object System.Windows.Forms.Label
    $status.Text = ''
    $status.Location = New-Object System.Drawing.Point(16, 390)
    $status.Size = New-Object System.Drawing.Size(520, 40)

    $load = {
        $prevSuppress = $script:suppress
        $script:suppress = $true
        try {
            $lb.Items.Clear()
            foreach ($p in $script:provList) { [void]$lb.Items.Add($p.name + $(if ($p.enabled) { '  ✔' } else { '' })) }
            if ($script:provList.Count -gt 0 -and $lb.Items.Count -gt 0) {
                if ($lb.SelectedIndex -lt 0) { $lb.SelectedIndex = 0 }
                $p = $script:provList[$lb.SelectedIndex]
                $tbName.Text = $p.name; $tbModel.Text = $p.model; $tbUrl.Text = $p.baseUrl; $tbKey.Text = $p.apiKey
                $rbUse.Checked = [bool]$p.enabled
            } else {
                $tbName.Text = ''; $tbModel.Text = ''; $tbUrl.Text = ''; $tbKey.Text = ''; $rbUse.Checked = $false
            }
        } finally { $script:suppress = $prevSuppress }
    }
    $commit = {
        if ($script:suppress) { return }
        $i = $lb.SelectedIndex
        if ($i -lt 0 -or $i -ge $script:provList.Count) { return }
        $p = $script:provList[$i]
        $p.name = $tbName.Text.Trim(); $p.model = $tbModel.Text.Trim(); $p.baseUrl = $tbUrl.Text.Trim(); $p.apiKey = $tbKey.Text.Trim()
        if ($rbUse.Checked) { foreach ($q in $script:provList) { $q.enabled = $false }; $p.enabled = $true }
        $lb.Items[$i] = $p.name + $(if ($p.enabled) { '  ✔' } else { '' })
    }

    # 守卫：$load 自己会 Items.Clear() 并改 SelectedIndex，会反过来触发本事件；
    # 不挡就是无限递归 → StackOverflow 直接杀掉托盘进程（2026-11-28 实测复现）。
    $lb.Add_SelectedIndexChanged({ if (-not $script:suppress) { $load.Invoke() } })
    $tbName.Add_Leave($commit); $tbModel.Add_Leave($commit); $tbUrl.Add_Leave($commit); $tbKey.Add_Leave($commit)
    $rbUse.Add_CheckedChanged($commit)

    $btnAdd.Add_Click({
        [void]$script:provList.Add([pscustomobject]@{ name = '新模型'; baseUrl = 'https://api.deepseek.com'; model = 'deepseek-flash'; apiKey = ''; enabled = $false; hardModel = ''; vision = $false })
        $load.Invoke()
        $lb.SelectedIndex = $script:provList.Count - 1
    })
    $btnDel.Add_Click({
        $i = $lb.SelectedIndex
        if ($i -ge 0 -and $i -lt $script:provList.Count) { $script:provList.RemoveAt($i); $load.Invoke() }
    })
    $btnPreset.Add_Click({
        $tbName.Text = '千问 Qwen'; $tbModel.Text = 'qwen-plus'; $tbUrl.Text = 'https://dashscope.aliyuncs.com/compatible-mode'
        $commit.Invoke()
    })
    $btnPreset2.Add_Click({
        $tbName.Text = '硅基流动'; $tbModel.Text = 'Qwen/Qwen2.5-72B-Instruct'; $tbUrl.Text = 'https://api.siliconflow.cn'
        $commit.Invoke()
    })
    $btnTest.Add_Click({
        $commit.Invoke()
        $i = $lb.SelectedIndex
        if ($i -lt 0) { $status.Text = '先在左边选一个模型'; return }
        $p = $script:provList[$i]
        $status.Text = '测试中…'
        $f.Refresh()
        try {
            $body = @{ baseUrl = $p.baseUrl; apiKey = $p.apiKey; model = $p.model } | ConvertTo-Json -Depth 4
            $r = Invoke-RestMethod 'http://127.0.0.1:8787/settings/test' -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json; charset=utf-8' -TimeoutSec 30
            if ($r.ok) { $status.ForeColor = [System.Drawing.Color]::Green; $status.Text = ('通，' + $r.ms + 'ms，回答：' + $r.reply) }
            else { $status.ForeColor = [System.Drawing.Color]::Firebrick; $status.Text = ('不通：' + $r.error) }
        } catch { $status.ForeColor = [System.Drawing.Color]::Firebrick; $status.Text = ('请求失败：' + $_.Exception.Message) }
    })
    $btnSave.Add_Click({
        $commit.Invoke()
        try {
            $body = @{ providers = @($script:provList); activeProvider = (($script:provList | Where-Object { $_.enabled } | Select-Object -First 1).name) } | ConvertTo-Json -Depth 6
            Invoke-RestMethod 'http://127.0.0.1:8787/settings' -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json; charset=utf-8' -TimeoutSec 20 | Out-Null
            $status.ForeColor = [System.Drawing.Color]::Green
            $status.Text = '已保存，立即生效'
        } catch { $status.ForeColor = [System.Drawing.Color]::Firebrick; $status.Text = ('保存失败：' + $_.Exception.Message) }
    })

    foreach ($c in @($lb, $lblName, $tbName, $lblModel, $tbModel, $lblUrl, $tbUrl, $lblKey, $tbKey, $rbUse, $lblDefault, $btnAdd, $btnDel, $btnPreset, $btnPreset2, $btnTest, $btnSave, $tip, $status)) {
        $f.Controls.Add($c)
    }
    $script:suppress = $false
    $load.Invoke()
    [void]$f.ShowDialog()
}

Write-Log 'tray ready'
[System.Windows.Forms.Application]::Run()
