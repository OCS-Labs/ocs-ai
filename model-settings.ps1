Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfgPath = Join-Path $here 'config.json'
$port = 8787
try {
    $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.port) { $port = [int]$cfg.port }
} catch {
    [System.Windows.Forms.MessageBox]::Show('读不到 config.json，先双击「启动（托盘）.cmd」再试。', '模型设置') | Out-Null
    exit 1
}

$script:list = New-Object System.Collections.ArrayList
foreach ($p in @($cfg.providers)) {
    if ($p) {
        [void]$script:list.Add([pscustomobject]@{
            name = [string]$p.name; baseUrl = [string]$p.baseUrl
            model = [string]$p.model; apiKey = [string]$p.apiKey; enabled = [bool]$p.enabled
        })
    }
}

$f = New-Object System.Windows.Forms.Form
$f.Text = '模型设置 · 鱼鱼中继'
$f.ClientSize = New-Object System.Drawing.Size(780, 570)
$f.FormBorderStyle = 'FixedDialog'
$f.MaximizeBox = $false
$f.MinimizeBox = $false
$f.TopMost = $true
$f.Font = New-Object System.Drawing.Font('Microsoft YaHei', 9)
$f.AutoScaleMode = 'None'
$f.StartPosition = 'Manual'
$f.Location = New-Object System.Drawing.Point(80, 60)

$hintTop = New-Object System.Windows.Forms.Label
$hintTop.Text = '任何 OpenAI 兼容接口都能接：自己填 baseUrl + 模型名 + 密钥，点「测试连接」确认通了再保存。'
$hintTop.Location = New-Object System.Drawing.Point(16, 12)
$hintTop.Size = New-Object System.Drawing.Size(744, 20)
$hintTop.ForeColor = [System.Drawing.Color]::DimGray

$lb = New-Object System.Windows.Forms.ListBox
$lb.Location = New-Object System.Drawing.Point(16, 40)
$lb.Size = New-Object System.Drawing.Size(210, 330)

function L($text, $y) {
    $l = New-Object System.Windows.Forms.Label
    $l.Text = $text
    $l.Location = New-Object System.Drawing.Point(240, $y)
    $l.Size = New-Object System.Drawing.Size(520, 18)
    $l
}
$tbName  = New-Object System.Windows.Forms.TextBox; $tbName.Location  = New-Object System.Drawing.Point(240, 60);  $tbName.Size  = New-Object System.Drawing.Size(520, 24)
$tbModel = New-Object System.Windows.Forms.TextBox; $tbModel.Location = New-Object System.Drawing.Point(240, 110); $tbModel.Size = New-Object System.Drawing.Size(520, 24)
$tbUrl   = New-Object System.Windows.Forms.TextBox; $tbUrl.Location   = New-Object System.Drawing.Point(240, 160); $tbUrl.Size   = New-Object System.Drawing.Size(520, 24)
$tbKey   = New-Object System.Windows.Forms.TextBox; $tbKey.Location   = New-Object System.Drawing.Point(240, 210); $tbKey.Size   = New-Object System.Drawing.Size(520, 24)
$tbKey.UseSystemPasswordChar = $true

$rb = New-Object System.Windows.Forms.RadioButton
$rb.Text = '用它答题'; $rb.Location = New-Object System.Drawing.Point(240, 240); $rb.Size = New-Object System.Drawing.Size(140, 22)

$btnAdd = New-Object System.Windows.Forms.Button; $btnAdd.Text = '＋ 空白添加'; $btnAdd.Location = New-Object System.Drawing.Point(16, 390); $btnAdd.Size = New-Object System.Drawing.Size(104, 30)
$btnDel = New-Object System.Windows.Forms.Button; $btnDel.Text = '删除这栏'; $btnDel.Location = New-Object System.Drawing.Point(126, 390); $btnDel.Size = New-Object System.Drawing.Size(100, 30)

$btnQ   = New-Object System.Windows.Forms.Button; $btnQ.Text = '示例：千问'; $btnQ.Location = New-Object System.Drawing.Point(240, 272); $btnQ.Size = New-Object System.Drawing.Size(100, 28)
$btnS   = New-Object System.Windows.Forms.Button; $btnS.Text = '示例：硅基'; $btnS.Location = New-Object System.Drawing.Point(346, 272); $btnS.Size = New-Object System.Drawing.Size(100, 28)
$btnO   = New-Object System.Windows.Forms.Button; $btnO.Text = '示例：本机 Ollama'; $btnO.Location = New-Object System.Drawing.Point(452, 272); $btnO.Size = New-Object System.Drawing.Size(130, 28)
$btnD   = New-Object System.Windows.Forms.Button; $btnD.Text = '示例：DeepSeek'; $btnD.Location = New-Object System.Drawing.Point(588, 272); $btnD.Size = New-Object System.Drawing.Size(120, 28)

$btnBig  = New-Object System.Windows.Forms.Button; $btnBig.Text = '示例：DeepSeek 大'; $btnBig.Location = New-Object System.Drawing.Point(240, 306); $btnBig.Size = New-Object System.Drawing.Size(140, 28)
$btnMax  = New-Object System.Windows.Forms.Button; $btnMax.Text = '示例：通义 Max'; $btnMax.Location = New-Object System.Drawing.Point(386, 306); $btnMax.Size = New-Object System.Drawing.Size(120, 28)
$btnGpt  = New-Object System.Windows.Forms.Button; $btnGpt.Text = '示例：GPT'; $btnGpt.Location = New-Object System.Drawing.Point(512, 306); $btnGpt.Size = New-Object System.Drawing.Size(150, 28)
$btnT   = New-Object System.Windows.Forms.Button; $btnT.Text = '测试连接'; $btnT.Location = New-Object System.Drawing.Point(240, 346); $btnT.Size = New-Object System.Drawing.Size(120, 34)
$btnOk  = New-Object System.Windows.Forms.Button; $btnOk.Text = '保存并生效'; $btnOk.Location = New-Object System.Drawing.Point(372, 346); $btnOk.Size = New-Object System.Drawing.Size(140, 34)

$tip = New-Object System.Windows.Forms.Label
$tip.Text = 'baseUrl 只写到域名或前缀，不要带 /v1（程序自己拼 /v1/chat/completions）；密钥只写在本机 config.json。'
$tip.Location = New-Object System.Drawing.Point(16, 470); $tip.Size = New-Object System.Drawing.Size(744, 18); $tip.ForeColor = [System.Drawing.Color]::Gray

$status = New-Object System.Windows.Forms.Label
$status.Text = ''; $status.Location = New-Object System.Drawing.Point(16, 492); $status.Size = New-Object System.Drawing.Size(744, 62)

$script:busy = $false

$tips = New-Object System.Windows.Forms.ToolTip
$tips.SetToolTip($btnAdd, '加一条空白配置，自己填任意 OpenAI 兼容接口')
$tips.SetToolTip($btnDel, '删掉当前选中的这一栏')
$tips.SetToolTip($btnQ, '只是帮你填好千问的地址和模型名（示例），密钥自己贴')
$tips.SetToolTip($btnS, '只是帮你填好硅基流动的地址（示例）')
$tips.SetToolTip($btnO, '本机跑 Ollama 时用：baseUrl 填 http://127.0.0.1:11434')
$tips.SetToolTip($btnD, 'DeepSeek flash：快、便宜，适合简单题')
$tips.SetToolTip($btnBig, 'DeepSeek 大模型 deepseek-chat：和 App 同一代，慢一点但准很多')
$tips.SetToolTip($btnMax, '通义 qwen-max：更强，贵；难题多时用')
$tips.SetToolTip($btnGpt, 'OpenAI GPT：正确率通常更高，但要自备 key 且国内需代理；连不上属于网络问题')
$tips.SetToolTip($btnT, '真发一句话过去；会显示调用地址、HTTP 状态、耗时、失败原因')
$tips.SetToolTip($btnOk, '写入 config.json 并让中继立刻改用，不用重启')
$tips.SetToolTip($rb, '勾上表示以后所有题都发给这一栏（只能勾一个）')
$tips.SetToolTip($tbUrl, '只填到域名/前缀，不要带 /v1')
$tips.SetToolTip($tbName, '只是给你自己看的备注')
$tips.SetToolTip($tbKey, '那家的 API Key；本机 Ollama 可以留空')
$tips.SetToolTip($tbModel, '接口里的 model 参数，例如 deepseek-flash、qwen-plus')

function Sync-List {
    $script:busy = $true
    $lb.Items.Clear()
    foreach ($p in $script:list) { [void]$lb.Items.Add($p.name + $(if ($p.enabled) { '  ✔' } else { '' })) }
    if ($script:list.Count -gt 0) {
        if ($lb.SelectedIndex -lt 0) { $lb.SelectedIndex = 0 }
        $p = $script:list[$lb.SelectedIndex]
        $tbName.Text = $p.name; $tbModel.Text = $p.model; $tbUrl.Text = $p.baseUrl; $tbKey.Text = $p.apiKey; $rb.Checked = [bool]$p.enabled
    } else {
        $tbName.Text = ''; $tbModel.Text = ''; $tbUrl.Text = ''; $tbKey.Text = ''; $rb.Checked = $false
    }
    $script:busy = $false
}

function Push-Fields {
    if ($script:busy) { return }
    $i = $lb.SelectedIndex
    if ($i -lt 0 -or $i -ge $script:list.Count) { return }
    $p = $script:list[$i]
    $p.name = $tbName.Text.Trim(); $p.model = $tbModel.Text.Trim(); $p.baseUrl = $tbUrl.Text.Trim(); $p.apiKey = $tbKey.Text.Trim()
    if ($rb.Checked) { foreach ($q in $script:list) { $q.enabled = $false }; $p.enabled = $true }
    $script:busy = $true
    $lb.Items[$i] = $p.name + $(if ($p.enabled) { '  ✔' } else { '' })
    $script:busy = $false
}

$lb.add_SelectedIndexChanged({ if (-not $script:busy) { Sync-List } })
$tbName.add_Leave({ Push-Fields }); $tbModel.add_Leave({ Push-Fields }); $tbUrl.add_Leave({ Push-Fields }); $tbKey.add_Leave({ Push-Fields })

$btnAdd.add_Click({
    [void]$script:list.Add([pscustomobject]@{ name = '新接口'; baseUrl = ''; model = ''; apiKey = ''; enabled = $false })
    Sync-List; $lb.SelectedIndex = $script:list.Count - 1
})
$btnDel.add_Click({
    $i = $lb.SelectedIndex
    if ($i -ge 0 -and $i -lt $script:list.Count) { $script:list.RemoveAt($i); Sync-List }
})
$btnD.add_Click({ $tbName.Text = 'DeepSeek'; $tbModel.Text = 'deepseek-flash'; $tbUrl.Text = 'https://api.deepseek.com'; Push-Fields })
$btnQ.add_Click({ $tbName.Text = '千问 Qwen'; $tbModel.Text = 'qwen-plus'; $tbUrl.Text = 'https://dashscope.aliyuncs.com/compatible-mode'; Push-Fields })
$btnS.add_Click({ $tbName.Text = '硅基流动'; $tbModel.Text = 'Qwen/Qwen2.5-72B-Instruct'; $tbUrl.Text = 'https://api.siliconflow.cn'; Push-Fields })
$btnGpt.add_Click({ $tbName.Text = 'OpenAI GPT'; $tbModel.Text = 'gpt-4o-mini'; $tbUrl.Text = 'https://api.openai.com'; Push-Fields })
$btnBig.add_Click({ $tbName.Text = 'DeepSeek 大模型'; $tbModel.Text = 'deepseek-chat'; $tbUrl.Text = 'https://api.deepseek.com'; Push-Fields })
$btnMax.add_Click({ $tbName.Text = '通义 Max'; $tbModel.Text = 'qwen-max'; $tbUrl.Text = 'https://dashscope.aliyuncs.com/compatible-mode'; Push-Fields })
$btnO.add_Click({ $tbName.Text = '本机 Ollama'; $tbModel.Text = 'qwen2.5:7b'; $tbUrl.Text = 'http://127.0.0.1:11434'; Push-Fields })

$btnT.add_Click({
    Push-Fields
    $i = $lb.SelectedIndex
    if ($i -lt 0) { $status.Text = '先在左边选一条（或点「＋ 空白添加」）'; return }
    $p = $script:list[$i]
    $status.ForeColor = [System.Drawing.Color]::DimGray
    $status.Text = '测试中…'
    $status.Refresh()
    try {
        $body = @{ baseUrl = $p.baseUrl; apiKey = $p.apiKey; model = $p.model } | ConvertTo-Json -Depth 4
        $r = Invoke-RestMethod ("http://127.0.0.1:$port/settings/test") -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json; charset=utf-8' -TimeoutSec 30
        if ($r.ok) {
            $status.ForeColor = [System.Drawing.Color]::ForestGreen
            $nl = [Environment]::NewLine
            $status.Text = ('✅ 连上了   HTTP ' + $r.status + '   ' + $r.ms + 'ms' + $nl + '地址：' + $r.url + $nl + '回复：' + $r.reply + $(if ($r.note) { $nl + '提示：' + $r.note } else { '' }))
        } else {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $nl = [Environment]::NewLine
            $status.Text = ('❌ 没通   ' + $(if ($r.status) { 'HTTP ' + $r.status + '   ' } else { '' }) + $r.ms + 'ms' + $nl + '地址：' + $r.url + $nl + '原因：' + $r.error + $(if ($r.hint) { $nl + '怎么改：' + $r.hint } else { '' }))
        }
    } catch { $status.ForeColor = [System.Drawing.Color]::Firebrick; $status.Text = ('请求中继失败：' + $_.Exception.Message + '（中继在跑吗？）') }
})
$btnOk.add_Click({
    Push-Fields
    try {
        $active = ($script:list | Where-Object { $_.enabled } | Select-Object -First 1)
        $provArr = @($script:list | ForEach-Object {
            [pscustomobject]@{ name = $_.name; baseUrl = $_.baseUrl; model = $_.model; apiKey = $_.apiKey; enabled = [bool]$_.enabled }
        })
        $cfg | Add-Member -NotePropertyName providers -NotePropertyValue $provArr -Force
        $cfg | Add-Member -NotePropertyName activeProvider -NotePropertyValue ($(if ($active) { $active.name } else { '' })) -Force
        $json = $cfg | ConvertTo-Json -Depth 12
        [IO.File]::WriteAllText($cfgPath, $json, (New-Object Text.UTF8Encoding($false)))
        try { Invoke-RestMethod ("http://127.0.0.1:$port/reload") -Method Post -TimeoutSec 10 | Out-Null } catch {}
        $status.ForeColor = [System.Drawing.Color]::ForestGreen
        $status.Text = '已保存并生效' + $(if ($active) { '（当前用：' + $active.name + '）' } else { '（回到默认 DeepSeek）' })
    } catch {
        $status.ForeColor = [System.Drawing.Color]::Firebrick
        $status.Text = ('保存失败：' + $_.Exception.Message)
    }
})

foreach ($c in @($hintTop, $lb, (L '名称（随便写）' 40), $tbName, (L '模型名' 90), $tbModel, (L 'baseUrl 接口地址（不带 /v1）' 140), $tbUrl, (L '密钥' 190), $tbKey, $rb, $btnAdd, $btnDel, $btnQ, $btnS, $btnO, $btnD, $btnBig, $btnMax, $btnGpt, $btnT, $btnOk, $tip, $status)) {
    $f.Controls.Add($c)
}

Sync-List
[void]$f.ShowDialog()
