# 手机端运维监测网页 · 实施计划（v1 背景）

> 状态：**计划 + 执行手册**（2026-11-23）。本目录之外未改任何运行代码、未启动或重启任何服务。
> **重要：本文件是 v1 背景方案；远程接入、DSH 控制、手机系统等决策已更新，执行以 [EXECUTION.md](EXECUTION.md) 为准。**
> 产出目录：**mobile-monitor/**（按目标命名；后续代码、测试、截图都放这里）
> 关联代码：**monitor/monitor.mjs**（937 行）、**monitor/public/index.html**（825 行）
> 关联记忆：**docs/项目记忆-多账号独立浏览器.md** §3 / §6 / §13

---

## 0. 结论（TL;DR）

推荐 **B 方案：在现有 monitor 进程内新增第二个 listener（8791），提供一套独立的手机页 /m/，只读、令牌访问、复用 8790 的采集结果。**

- 桌面页 8790 在 P0 阶段一行不改，继续只绑 127.0.0.1。
- 手机访问 **http://&lt;PC 局域网 IP&gt;:8791/m/**；8791 除换票接口外只开 GET，不暴露任何控制接口。
- 不改中继 8787、不改油猴脚本、不改浏览器 profile、不新增常驻进程（看护仍只拉一个 monitor）。
- 现状实测：全量快照 10,677 B、SSE 3 秒一推；手机端目标是 lite 快照 ≤6 KB、5 秒一推。
- v1 **不承诺 PWA 安装/离线**：**http://192.168.x.x** 不是安全上下文，Service Worker 会被浏览器拒绝；PWA 需要 HTTPS，列为 P2 决策。
- 本计划默认“监测对象 = 现有面板已有的数据”。若你要的是主机 CPU/内存/磁盘监控，当前没有采集源，需要另立采集层，不在本计划内。

---

## 1. 现状（实测，2026-11-23 00:47 前后）

| 项 | 实测值 |
| --- | --- |
| 工作区 | D:\OCS-AI答题包 |
| 中继 | server.mjs，127.0.0.1:8787 |
| 监控后端 | monitor/monitor.mjs，937 行 / 45,559 B |
| 监控前端 | monitor/public/index.html，825 行 / 45,486 B，纯静态、无外链、无框架 |
| 监控监听 | 127.0.0.1:8790（monitor.mjs:16-17） |
| Node | 系统 v26.13.0；随包 node/node.exe 为 v24.21.0，run-monitor.cmd 优先用随包 |
| 局域网 IP | 检查时仅 192.168.x.x（手机热点常见网段，会变） |
| 快照 | /api/snapshot 10,677 B；7 个组件；告警 0；286 条答题记录 |
| 运行状态 | /api/health ok，uptime 8540s，tick 1161，samples 1181；8790 监听 pid 12900（检查时） |
| 看护 | monitor-watchdog.vbs 每 60s 探 /api/snapshot，失败即重拉 run-monitor.cmd |

### 1.1 现有数据接口

| 方法 | 路径 | 用途 | 备注 |
| --- | --- | --- | --- |
| GET | /api/stream | SSE 全量快照 | 有客户端 3s 一推；无客户端降频 10s |
| GET | /api/snapshot | 一次性快照 | 10,677 B |
| GET | /api/answers | 答题记录检索/分页 | 行含 q/answer，敏感 |
| GET | /api/trends | 24h/7d/30d 趋势 | 24h 为 24 桶，7d/30d 按天 |
| GET | /api/alerts | 当前告警 | |
| POST | /api/alerts/ack | 确认告警 | 控制面 |
| POST | /api/browser/open | 打开账号浏览器 | 控制面，风险最高 |
| POST | /api/rules | 改告警阈值 | 控制面 |
| GET | /api/health | 自检 | |

快照顶层字段：**ts, tsLocal, components, registeredAccounts, accounts, types, cost, face, live, alerts, alertRules, sources**。

**cost** 实测：today 0.0006、total 0.44543、todayCount 1、totalCount 286、avgPerQ 约 0.001557、avgMs 约 1603.8；题型 single 119 / multiple 72 / judgement 95；模型 deepseek-flash 286。除 relay 外，其余组件 cost 为 null，附注“本身不计费”。

### 1.2 现有页面结构

header（品牌 + 实时状态）→ 告警条 → KPI → 组件状态表（5 列）→ 人脸核验 → 历史趋势（24h/7d/30d × 费用/耗时）→ 费用统计 / 采集源健康度 → 答题记录（6 列表格 + 搜索/题型/模型/排序/分页）→ footer。

### 1.3 手机端差距（为什么不能只在原页加个 @media）

- 只有一个断点：@media(max-width:1180px) 仅调整 .grid2（index.html:109）。
- 组件表 5 列、答题表 6 列（index.html:80/82），320–430px 必然横向溢出。
- 图表固定 height:210px + viewBox 0 0 800 210（index.html:123），手机缩放后字号过小、无法触摸读数。
- 交互是桌面 hover 语义；无 44px 触控目标、无 safe-area、无底部导航。
- 告警不置顶；首屏要滚过 KPI/表格才看到问题。
- SSE 3 秒推全量 10.7 KB；页面切后台/锁屏不断开，费电费流量。
- 没有 manifest/图标；没有离线兜底。
- 根本问题：HOST='127.0.0.1'（monitor.mjs:17），手机连不上。
- 控制接口与展示同源；直接放开 LAN 等于把“开浏览器/改规则”暴露给同网设备。

---

## 2. 目标 / 非目标 / 完成定义

### 2.1 目标

- **G1 十秒判断**：打开 10 秒内回答“现在正常吗、哪里不对、什么时候开始的”。
- **G2 单手可用**：320–430px 无横向滚动；主要操作在拇指区；触控目标 ≥44px。
- **G3 告警优先**：异常置顶；正常时不喧宾夺主。
- **G4 数据真实**：不可用就显示“不可用 + 最后成功时间”，不补零、不虚构。
- **G5 弱网可恢复**：断网/切后台/锁屏回来能自动续上，不重复连接、不丢筛选状态。
- **G6 安全默认**：只读、令牌、默认不开公网；控制面留在桌面。
- **G7 零依赖**：无 npm 依赖、无 CDN、无构建步骤，和现有 monitor/public 一致。
- **G8 产出集中**：所有新增文件在 mobile-monitor/，便于审阅和回滚。

### 2.2 非目标（本期不做）

- 不做答题/刷课/账号切换/改规则/开浏览器（控制面不迁移）。
- 不做主机 CPU/内存/磁盘/网络监控（当前无采集源；要做得另立采集层）。
- 不做原生 App、微信小程序、多用户/权限体系。
- 不做公网默认暴露；远程访问只给 P2 选项。
- 不承诺 HTTP 下的 Service Worker/离线启动（见 §12）。
- 不重构桌面页；P0 桌面零改动。

### 2.3 完成定义（DoD）

1. 手机在同一 Wi-Fi 下打开 **http://&lt;IP&gt;:8791/m/**，输入一次令牌后可长期访问。
2. 四个 tab（概览/告警/趋势/记录）数据与桌面 8790 同源，误差 ≤1 个推送周期。
3. 320/375/390/430px 无横向滚动；横屏可用；iOS/Android 各至少一台真机通过。
4. 无令牌 401；8791 上所有 POST（除换票/可选确认告警）405/404；控制接口不可达。
5. 断网 30s 再恢复，页面 ≤10s 自动回到实时态并标注断线时长。
6. 桌面页 8790 功能、视觉、接口无回归。
7. 看护重启 monitor 后手机页仍可用（配置来自文件，不依赖临时环境变量）。
8. 计划内的测试命令、截图、真机记录归档在 mobile-monitor/tests/。

---

## 3. 关键约束（架构由这些决定）

| 编号 | 约束 | 对设计的影响 |
| --- | --- | --- |
| C1 | 现有只绑 127.0.0.1（monitor.mjs:17） | 必须新增 LAN listener，不能只改页面 |
| C2 | 看护每分钟探活，失败冷启动 run-monitor.cmd | LAN 配置必须落 monitor/mobile.json；临时 env 重启即丢 |
| C3 | 项目记忆 §3 记录沙箱内 spawn EPERM；且看护只拉一个进程 | 不新增第二个常驻 node；同进程双 listener |
| C4 | 现有前端零依赖、无 CDN、无构建 | 手机页继续原生 HTML/CSS/JS，图表手绘 SVG |
| C5 | 控制接口与展示同源 | 8791 只读；POST /api/browser/open、POST /api/rules 绝不映射到 LAN |
| C6 | SW 只在 https:// 或 http://localhost 可用 | http://192.168.x.x 无 SW/离线；PWA 需 HTTPS，P2 |
| C7 | Windows 入站默认拦；加规则需管理员；网络可能是“公用” | 需要防火墙步骤 + 连通性预检；失败先修网络再写代码 |
| C8 | 热点/换网后 IP 变 | URL 动态生成；桌面状态接口实时算；不写死 192.168.x.x |
| C9 | 题目/答案敏感 | 令牌 + 只读 + 不写日志 + 可关闭记录 tab（P2 设置） |
| C10 | iOS/Android 后台、安全区、安装方式不同 | 两端真机验收；不依赖 hover；env(safe-area-inset-*) |

补充：monitor.mjs 已 937 行，接近单文件舒适上限；新增逻辑放独立模块 **mobile-monitor/server/mobile-server.mjs**，monitor 只做接线，避免继续膨胀。

---

## 4. 方案选型

| 方案 | 做法 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- | --- |
| A | 直接改造 index.html 响应式 | 改动集中、无新进程 | 45 KB 单页重构风险高；桌面回归难控；表格/控制按钮语义不适合手机；PWA/手势难做 | 不选为主方案 |
| B | 新增 /m/ 手机页 + 同进程 8791 | 桌面零回归；移动体验可专门优化；只读边界清晰；看护仍只拉一个进程 | 多一套前端（约 800 行）+ 服务端约 250 行 | **推荐** |
| C | 独立 mobile.mjs 进程 | 隔离最好 | 看护、自启、端口、重复采集都要再加一套；违背 C2/C3 的简单性 | 不选 |

桌面页可以加一条极小的兜底（宽表格横向滚动、图表 max-width:100%），但放 P2，且不作为主方案，避免碰生产页。

---

## 5. 总体架构

    手机浏览器（Safari / Chrome）
       │  http://192.168.x.x:8791/m/#t=<token>   （仅同一 Wi-Fi）
       ▼
    monitor 进程（同一个 node，不新增进程）
       ├─ 127.0.0.1:8790   桌面面板（原样；含全部控制 POST）
       └─ 0.0.0.0:8791     手机只读面（/m 静态 + /api/m/*）
              │  复用内存中的 latest 快照 / searchAnswers / buildTrends / activeAlerts
              ▼
       127.0.0.1:8787 中继 /health /debug/last /api/face/status
       usage.log · history.jsonl · profile lockfile · watchdog 日志

要点：

1. **同进程、双 listener**：8790 与 8791 共享 latest 快照和告警数组，不重复采集中继/日志。
2. **8791 是只读投影**：只暴露手机需要的字段，不转发控制 POST。
3. **8790 新增一个回环专用状态接口** GET /api/m/status：返回 8791 是否启用、端口、当前 LAN URL 列表、令牌。桌面页 P1 用它显示“手机端”入口；P0 也可用 curl 读。
4. **不引入第二个采集循环**：schedule() 仍负责 latest 与 history.jsonl；手机在线时计入 clients 以保持 3s 新鲜，手机端只读 latest。
5. **看护兼容**：run-monitor.cmd 不新增参数；mobile.json 在启动时读取，看护重拉后自然恢复。

---

## 6. 访问与安全设计

### 6.1 两个 listener 的职责边界

| listener | 绑定 | 用途 | 允许方法 | 认证 |
| --- | --- | --- | --- | --- |
| 8790 | 127.0.0.1 | 桌面原面板、全部控制接口、/api/m/status | 现有全部 | 无（仅本机） |
| 8791 | 0.0.0.0（可配 host） | 手机页 /m/、只读 API | GET/HEAD；仅 POST /api/m/ticket、可选 POST /api/m/alerts/ack | Bearer token；SSE 用一次性 ticket |

8791 的默认拒绝规则：除白名单外的任何方法/路径返回 404 或 405，不做重定向，不泄露 8790 路由。

### 6.2 令牌与首次配对

1. monitor/mobile.json 由启用脚本/首次启动生成，含 token（crypto.randomBytes(16).toString('hex')，32 位 hex）。该文件加入 .gitignore，不提交。
2. 桌面 GET /api/m/status 返回 { enabled, port, urls: [{ip,url}], token }，url 形如 **http://192.168.x.x:8791/m/#t=&lt;token&gt;**。该接口只监听回环，仅本机可读。
3. 手机首次打开该 URL：页面读 location.hash 的 t，存 localStorage['ocs.mobile.token']，然后 history.replaceState 清掉 hash（避免截图/录屏泄露）。
4. 之后所有 fetch 带 Authorization: Bearer &lt;token&gt;；无 token 或 401 时显示“配对”页：粘贴完整链接或 token。
5. SSE 不能设置请求头，改用 POST /api/m/ticket 换一次性 ticket（内存 Map，60s TTL，绑定 IP，单次使用），再用 /api/m/stream?ticket=... 连接。EventSource 触发 error 时主动 close()，换新 ticket 后指数退避重连（1s/2s/5s/10s/30s 封顶），避免复用已消费 ticket 导致 401 循环。
6. 令牌轮换：改 mobile.json 的 token 后重启 monitor；所有手机需重新配对。P1 可在桌面加“轮换令牌”按钮（调用回环接口）。
7. 失败限流：同 IP 认证失败 10 次/分钟返回 429 + Retry-After；成功请求不设硬上限，但限制并发 SSE 客户端数（默认 4）。
8. 比较 token 用 crypto.timingSafeEqual（长度不等先返回，不比较）。

### 6.3 只读边界

| 能力 | 8790 桌面 | 8791 手机 |
| --- | --- | --- |
| 看快照/趋势/记录/告警 | 是 | 是（lite 字段） |
| 确认告警 | 是 | 默认否；allowAck:true 时是（仅 ack） |
| 打开账号浏览器 | 是 | 否，不实现 |
| 改告警规则 | 是 | 否，不实现 |
| 搜索答案 | 是 | 是，只读 |

手机端的 allowAck 默认 false：v1 先保证“看得见”，不引入写操作。

### 6.4 防火墙与网络

1. 先做**连通性预检**（P0 第一步）：临时起一个 8799 的 hello server，用手机访问 **http://192.168.x.x:8799/**。能开再写代码；打不开先解决防火墙/AP 隔离/不同网段。
2. 加规则（管理员 PowerShell/CMD）：

        netsh advfirewall firewall add rule name="OCS-Mobile-8791" dir=in action=allow protocol=TCP localport=8791 profile=private
        netsh advfirewall firewall show rule name="OCS-Mobile-8791"

3. 检查网络类别：

        Get-NetConnectionProfile

   如果是 Public，规则 profile=private 不生效。两条路：把该网络改成 Private（Set-NetConnectionProfile -InterfaceAlias "WLAN" -NetworkCategory Private），或显式加 profile=public 规则（风险更高，需你确认）。
4. 手机与 PC 必须同一网段；手机热点场景下 PC 是热点客户端，通常手机（AP）可达；校园/公司 Wi-Fi 可能有客户端隔离，需实测。
5. 地址会变：页面顶部显示当前 location.host；桌面状态接口每次实时枚举 os.networkInterfaces()，不缓存旧 IP。

### 6.5 隐私

- 不在 monitor.log 打印 token、题目、答案；认证失败只记 IP + 次数。
- 手机页不引第三方字体/图标/统计；CSP 建议：default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'。
- 响应头：X-Content-Type-Options: nosniff、Referrer-Policy: no-referrer、API/HTML Cache-Control: no-store。
- 答题记录含题目/答案：默认展示，但可在 P2 加“隐藏答案”开关；截图提醒放在 README，不弹窗。
- URL fragment 不会发给服务器，也不会进 Referer；但截图/录屏会暴露 token，首次配对后清 hash。

---

## 7. 信息架构与页面

### 7.1 导航

底部固定 4 tab（拇指区，padding-bottom: env(safe-area-inset-bottom)）：

| tab | 作用 | 徽标 |
| --- | --- | --- |
| 概览 | 现在正常吗、哪里不对 | 异常/注意总数 |
| 告警 | 当前告警 + 时间线 | high+warn 数 |
| 趋势 | 24h/7d/30d 费用与耗时 | 无 |
| 记录 | 答题检索 | 无 |

顶部只保留：页面标题“OCS 监测”、连接状态点、当前时间、刷新按钮（可选）。“设置/配对/退出”放右上角 ⋯ 或概览底部，不占 tab。

### 7.2 概览（默认 tab）

    ┌─────────────────────────────┐
    │ OCS 监测        ● 实时 00:47 │
    ├─────────────────────────────┤
    │  ⚠ 1 项注意                 │  ← 告警置顶（有才显示）
    │  第二账号浏览器已停止 12 分钟 │
    ├─────────────────────────────┤
    │ 运行正常 / 注意 1 项 / 异常 2 项 │  ← 状态 hero
    │ 最后更新 2 秒前              │
    ├─────────────────────────────┤
    │ 中继 在线   浏览器 1/2       │  ← 2×2 KPI
    │ 今日 ¥0.0006  今日答题 1     │
    ├─────────────────────────────┤
    │ 核心                         │
    │ [中继] 在线 · 13ms      ›   │
    │ [人脸] 待命中 · 5/5 已送达 › │
    │ 账号                         │
    │ [主账号] 未运行          ›   │
    │ [第二账号] 运行中        ›   │
    │ 自动化                       │
    │ [脚本] 活跃 · 12 分钟前  ›   │
    │ [看护] 运行中            ›   │
    │ [自启] 3/3               ›   │
    └─────────────────────────────┘
    │  概览   告警   趋势   记录   │

- 状态 hero 文案：运行正常 / 注意 N 项 / 异常 N 项 / 数据滞后（快照 >20s 未更新）。
- KPI 全部来自服务端快照；cost.today 保留 4–6 位小数，避免 ¥0.00 看起来像没花钱。
- 组件分组固定：核心 relay, face；账号 browser:*；自动化 script, watchdog, autostart。组内异常优先，其余保持桌面顺序。
- 点任意组件卡 → 详情 sheet：状态、关键指标、最后成功/失败时间、原始 detail、note、操作建议（只文字，不触发控制）。
- 人脸待扫码：face.popup.found 且未过期/未隐藏时，在概览最顶部显示红色提示条“有二维码待扫码 · 账号 accB · 05:12 前有效”。

### 7.3 告警

- 列表按 sev（high 在前）+ 持续时间降序。
- 每条：严重度色条、标题、detail、开始时间/持续时长、来源组件。
- 无告警：空态“当前无告警 · 最近一次 00:46 已恢复”（从 /api/m/alerts 或最近历史拿；拿不到就只写“当前无告警”，不编造）。
- allowAck 为 true 时显示“确认”按钮：点击后禁用、请求 POST /api/m/alerts/ack、成功后就地标记“已确认”。不做弹窗确认（移动端误触成本低，按钮本身可二次点击撤销？v1 只做一次确认）。
- 告警条在概览只显示前 2 条，点“查看全部”切到告警 tab。

### 7.4 趋势

- 分段控件：24h / 7d / 30d；指标切换：费用 / 耗时。
- 图表：原生 SVG，按容器实际像素重绘（不用 viewBox 缩放文字）；高度 180px；Y 轴 3–4 个刻度；X 轴稀疏标签（24h 每 6 桶、7d 每天、30d 每 5 天）。
- 触摸：pointerdown/move 显示竖直参考线 + 气泡（时间、费用、次数、平均耗时）；手指抬起 2s 后隐藏；不依赖 hover。
- 空数据：显示“该区间无答题记录”，不画 0 线冒充数据；history 采样可用时仍显示耗时曲线，并标注“答题数据为空”。
- 图表下方给 3 行摘要：区间总费用、答题数、平均耗时（由 buckets 求和/加权，服务端也可直接给 summary，二选一，避免两套口径）。

### 7.5 记录

- 搜索框（服务端 q，300ms 防抖，AbortController 取消旧请求）。
- 筛选：题型（全部/single/multiple/judgement）、模型（全部/deepseek-flash）、排序（时间倒序/耗时/费用）。
- 列表：卡片而非表格。每张卡：时间、题型徽标、耗时、费用、模型、题目（2 行截断，点开全文）、答案（默认显示，可折叠）、flag 异常标记。
- 分页：首屏 10 条，“加载更多”每次 10 条，服务端 pageSize 上限 50；切筛选重置到第 1 页。
- 长按/点按“复制”复制题目或答案（可选，P2）。
- 无结果：没有匹配的记录 + 清除筛选按钮。

### 7.6 组件详情 sheet

- 从底部升起，最大高度 80vh，背景遮罩，点遮罩/下滑关闭；焦点 trapped；Esc 关闭（外接键盘）。
- 内容：状态、detail、note、lastOk/lastFail（若有）、关联账号/端口、最近的原始数据（折叠）。
- 不提供“重启/打开”按钮；需要操作时提示“请在桌面面板处理”。

### 7.7 四种页面状态

| 状态 | 触发 | 表现 |
| --- | --- | --- |
| 首次加载 | 无缓存 | 骨架屏（3 个灰块），≤1s 出内容 |
| 实时 | SSE 正常 | 顶部绿点 + “实时”，时间每秒走 |
| 滞后 | 快照 >20s 未更新 / SSE 断开 | 黄条“数据滞后 Ns，正在重连”，保留旧数据并标注时间 |
| 离线 | 网络失败且无新数据 | 灰条“离线 · 显示 00:47 的数据”；有 localStorage 缓存则渲染缓存，否则空态 + 重试 |

---

## 8. 视觉与交互规范

- **主题**：v1 深色，沿用桌面 tokens，保证两页观感一致；P2 再考虑 prefers-color-scheme。
- **颜色**：--bg #0f1420、--panel #171e2e、--panel2 #1d2637、--line #26324a、--txt #e6ecf7、--dim #8b9ab5、--ok #3ecf8e、--warn #f5b942、--bad #f2555a、--accent #4c8dff。
- **字号**：正文 15px/1.6；标题 20/17/15；辅助 12–13px；不出现 <11px。用 rem 为主，尊重系统字号。
- **触控**：所有可点区域 ≥44×44；相邻按钮间距 ≥8px；底部 tab 高 56 + 安全区。
- **圆角/间距**：卡片 12px；页面左右 16px；卡片间距 10px；不追求大而空。
- **动效**：只做 150–200ms 的透明度/位移；prefers-reduced-motion: reduce 时关闭。
- **状态不只靠颜色**：状态点 + 文字 + 图标；色盲友好。
- **横屏**：图表高度 140；KPI 4 列；底部 tab 保留。
- **无横向滚动**：html,body{max-width:100%;overflow-x:hidden} 只是兜底；根因是表格改卡片、长文本 overflow-wrap:anywhere。
- **可访问性**：lang="zh-CN"；按钮有 aria-label；连接状态用 aria-live="polite"；焦点可见；对比度 ≥4.5:1。

---

## 9. 接口契约（手机端）

### 9.1 路由总表

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| GET | /m/、/m/app.js、/m/style.css | 无（壳公开） | 静态；HTML 里不含 token |
| POST | /api/m/ticket | Bearer | 换 SSE 一次性 ticket（60s） |
| GET | /api/m/stream?ticket= | ticket | SSE，5s 一推 lite 快照 |
| GET | /api/m/snapshot | Bearer | lite 快照，≤6 KB |
| GET | /api/m/answers | Bearer | 分页/筛选，pageSize ≤50 |
| GET | /api/m/trends | Bearer | 查询参数 range=24h/7d/30d、metric=cost/ms；复用 buildTrends |
| GET | /api/m/alerts | Bearer | 当前告警 |
| POST | /api/m/alerts/ack | Bearer | 仅 allowAck:true 时注册 |
| GET | /api/m/health | 无 | 只返回 {ok, ts}，用于连通性探测；不含内部细节 |

8790 新增（仅回环）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /api/m/status | {enabled, port, urls, token, clients}；桌面 P1 显示入口 |

### 9.2 lite 快照（目标 ≤6 KB）

    {
      "ts": 1795366052883,
      "tsLocal": "2026-11-23 00:47:24",
      "overall": {
        "level": "warn",
        "text": "注意 1 项",
        "alertsHigh": 0,
        "alertsWarn": 1
      },
      "kpi": {
        "relayOk": true,
        "relayMs": 13,
        "browsersRunning": 1,
        "browsersTotal": 2,
        "todayCost": 0.0006,
        "todayCount": 1,
        "totalCount": 286
      },
      "components": [
        {
          "id": "relay",
          "label": "中继",
          "status": "running",
          "statusText": "在线",
          "detail": "deepseek-flash · 286 次",
          "note": "",
          "ms": 13,
          "lastOk": "2026-11-23 00:47:21",
          "lastFail": null
        }
      ],
      "alerts": [
        {
          "key": "browser_down:accB",
          "sev": "warn",
          "title": "第二账号浏览器未运行",
          "detail": "profile 已 12 分钟未检测到运行",
          "since": 1795365330000,
          "sinceLocal": "2026-11-23 00:35:30",
          "acked": false
        }
      ],
      "face": {
        "ok": true,
        "popupFound": false,
        "popupAccount": null,
        "autoRunning": true,
        "attempts": 5,
        "delivered": 5,
        "lastTs": 1795366000000,
        "lastAccount": "accB",
        "lastVia": "dingtalk"
      },
      "sources": [
        { "id": "relay", "ok": true },
        { "id": "usage", "ok": true }
      ]
    }

实现约束：

- components[].detail/note 截断到 200 字符；alerts[].detail 截断到 300；不含 q/answer。
- 不返回 alertRules、live.answers、accounts.profile 等内部字段。
- 目标体积用测试断言：/api/m/snapshot 序列化后 < 6144 B；超了先裁 detail/note，不要加字段。
- 5s 推送：原始约 4.3 MB/h，gzip 后约 1 MB/h；对比全量 10.7 KB/3s ≈ 12.8 MB/h。

### 9.3 overall 计算

服务端算，客户端只渲染，避免两端口径不一致：

    bad  = alerts.some(sev==='high') || relay source !ok
    warn = alerts.some(sev==='warn') || sources.some(!ok)
           || components.some(status==='unavailable')
           || face.ok === false
    ok   = !bad && !warn
    stale= now - ts > 20000  → 客户端覆盖为“数据滞后”

说明：browser stopped 不直接判 warn（可能是有意关闭）；由 browser_down 告警规则在 600s 后接管，避免双阈值打架。

### 9.4 错误与限流

| 场景 | 响应 |
| --- | --- |
| 无/错 token | 401 {error:'unauthorized'}，WWW-Authenticate: Bearer |
| 失败过多 | 429 {error:'too_many_attempts'} + Retry-After |
| ticket 过期/复用 | 401 {error:'ticket_invalid'} |
| 参数越界 | 400 {error:'bad_request'}；pageSize 夹到 1–50 |
| 内部异常 | 500，只记服务端日志，不回堆栈 |

### 9.5 体积/性能预算

| 项 | 预算 |
| --- | --- |
| 首屏 HTML+CSS+JS | ≤ 40 KB（未压缩）；≤ 12 KB gzip |
| lite 快照 | ≤ 6 KB；gzip ≤ 2 KB |
| 首屏可交互 | 同一 Wi-Fi 下 ≤ 1.5s（中端手机） |
| SSE 间隔 | 5s；页面隐藏时客户端暂停（visibilitychange） |
| 并发 SSE | ≤ 4 个客户端；超出拒绝新连接（503） |
| 记录页单次 | ≤ 50 行；单行 q/a 各截断 1,000 字符（显示层再 clamp） |

---

## 10. 服务端改造

### 10.1 新模块 mobile-monitor/server/mobile-server.mjs

导出：

    export function mountMobileServer(ctx) -> {
      start(), stop(), getClientCount(), enabled
    }

ctx 由 monitor 注入：

| 字段 | 说明 |
| --- | --- |
| getSnapshot() | 返回当前 latest（全量）；模块内做 lite 投影 |
| getMeta() | { relayMs, tickAt, tickInterval, lastTickError }（需在 monitor 的 tick 中补） |
| searchAnswers(query) | 复用 monitor.mjs:741 的搜索/分页 |
| buildTrends(range, metric) | 复用 monitor.mjs:697 |
| getAlerts() | 当前 activeAlerts |
| ackAlerts(keys) | 从 POST /api/alerts/ack 提取的公共函数，返回新数组 |
| root | &lt;pkg&gt;/mobile-monitor/public |
| configPath | &lt;pkg&gt;/monitor/mobile.json |

模块职责：读配置、建 HTTP server、静态文件、认证/ticket/限流、lite 投影、SSE、gzip、安全头；不直接读 usage.log/relay，不写 history.jsonl。

### 10.2 monitor/monitor.mjs 的最小改动点

1. latest 旁增加 latestMeta = { relayMs: null, tickAt: 0, tickInterval: 0, lastTickError: null }；在 tickOnce() 里更新（relay 请求耗时、tick 时间）。
2. schedule()（monitor.mjs:843）：把 clients.size 判定改为 clients.size + mobile.getClientCount() > 0；手机在线时沿用 3s 采集，保证 latest 最多旧 3s。mobile 仍每 5s 投影推送（省电/省流量），不另建采集循环。
3. 在 server.listen(PORT, HOST, ...)（monitor.mjs:933）成功后调用 mobile.start()；启动失败（EADDRINUSE/EACCES）只记日志 + 在 /api/m/status 返回 error，不拖垮 8790。
4. 新增回环路由 GET /api/m/status（在 8790 的 router 内，位于静态兜底前）。
5. 把 POST /api/alerts/ack 的内联逻辑抽成 ackAlerts(keys)，桌面路由与 mobile 共用；不改变桌面行为。
6. 关闭时（SIGINT/SIGTERM，若有）调用 mobile.stop()；看护重启场景下非必需，但避免端口占用。

不改：现有 buildSnapshot 输出、SSE 格式、静态根、控制路由。

### 10.3 配置 monitor/mobile.json

    {
      "enabled": true,
      "host": "0.0.0.0",
      "port": 8791,
      "token": "<32 位 hex，自动生成>",
      "sseIntervalMs": 5000,
      "maxClients": 4,
      "allowAck": false,
      "maxAnswersPageSize": 50
    }

- 文件缺失或 enabled:false：8791 不启动，8790 完全不受影响。
- mobile.json 加入 .gitignore；提交一个 mobile.example.json（token 为空，注明“首次启动自动生成”）。
- 配置热读不做；改完重启 monitor（与现有 rules.json 热读不同，避免监听器生命周期复杂化）。

### 10.4 静态与安全头

- 静态根固定 mobile-monitor/public；path.resolve 后必须仍在 root 内；拒绝 ..、点文件、非白名单扩展名。
- MIME：.html/.js/.css/.svg/.png/.webmanifest；其余 404。
- HTML：Cache-Control: no-store；JS/CSS 用 ?v=&lt;构建版本&gt; 或 ETag（P0 简单 no-cache 即可）。
- gzip：Accept-Encoding 含 gzip 且文本 >1 KB 时 zlib.gzipSync；Vary: Accept-Encoding；SSE 不压缩。
- CSP 见 §6.5；不加 Access-Control-Allow-Origin。

### 10.5 与看护/自启的兼容

- run-monitor.cmd 已优先用 ..\node\node.exe（v24.21.0）；新代码避免使用 Node >24 的 API。
- 看护每 60s 探 8790/api/snapshot，只关心 8790；8791 挂了不会触发重启（这是有意的：手机页故障不拖桌面）。启动日志写一行 mobile: http://&lt;ip&gt;:8791/m/ (N urls)，不含 token。
- 防火墙规则是机器级、一次性的；看护重启不会丢。IP 变化由 /api/m/status 实时计算。

---

## 11. 前端实现

### 11.1 文件

| 文件 | 作用 |
| --- | --- |
| mobile-monitor/public/index.html | 壳：meta、底部 tab、四个 section、模板 |
| mobile-monitor/public/style.css | tokens、布局、组件、safe-area、reduced-motion |
| mobile-monitor/public/app.js | 状态机、fetch/SSE、渲染、图表、localStorage |
| mobile-monitor/public/manifest.webmanifest | P2；v1 可先放，不影响 |
| mobile-monitor/public/icons/ | P2；192/512/180 PNG |

无构建：&lt;script type="module" src="/m/app.js"&gt; 或普通 defer。为兼容旧 iOS，P0 用普通 defer + IIFE，不依赖 import maps。

### 11.2 状态机

    booting → pairing（无 token/401）
            → loading（有 token，首个快照未到）
            → live（SSE 正常）
            → stale（>20s 无新数据）
            → offline（fetch/SSE 失败且重试中）
            → error（401 多次/429；显示配对或稍后重试）

- 单一 state = { token, snapshot, alerts, trends, answers, view, conn, lastRecvAt, filters }。
- 渲染函数按 view 只更新对应 section；不做全页 innerHTML 重建（避免闪烁和输入框失焦）。
- 用户输入（搜索框）不因 SSE 推送被清空；筛选状态存 sessionStorage，刷新恢复。

### 11.3 网络层

- api(path, opts)：带 Bearer、超时 8s（AbortSignal.timeout，Node/浏览器均支持；旧 Safari 用 AbortController + setTimeout 兜底）。
- 401：清 token → pairing；429：显示“操作过于频繁，N 秒后重试”；网络错误：进入 offline，指数退避 2/5/10/30s。
- SSE：connectSSE() 先换 ticket，再 new EventSource('/api/m/stream?ticket=...')；onmessage 更新快照；onerror 主动关闭并重连；visibilitychange 隐藏时关闭、可见时立即重连 + 拉一次快照。
- 页面隐藏超过 5 分钟再回来：不信任旧快照，先 /api/m/snapshot 再连 SSE。

### 11.4 渲染与 XSS

- 所有服务端字符串用 textContent，禁止 innerHTML 拼接；需要富文本时用固定模板 + 文本插槽。
- URL 只允许 http/https，禁止 javascript:。
- 数字格式化：费用 4–6 位小数；耗时 <1000ms 显示 ms，否则 s；时间显示 HH:mm，跨天加日期。
- 相对时间每秒更新，但只在文本变化时写 DOM。

### 11.5 图表

- 函数 drawTrend(svg, buckets, metric, width)：计算 min/max、留白、path、点、轴标签；ResizeObserver 重绘（节流 100ms）。
- 触摸定位：svg.getBoundingClientRect() + clientX 映射到桶索引；显示 &lt;div class="tip"&gt;。
- 无数据/单点/全 0 分别处理，避免除零和 NaN。
- 颜色只用 tokens；不画渐变堆叠，保持可读。

### 11.6 本地缓存

- localStorage['ocs.mobile.snapshot']：只存最近一次 lite 快照 + 接收时间；离线时渲染并标注时间。
- localStorage['ocs.mobile.token']：token；配对页可清除。
- 不缓存 answers 全文（敏感 + 体积）；记录页失败就空态 + 重试。

### 11.7 PWA（P2，先不做）

- manifest.webmanifest：name/short_name/start_url=/m//display=standalone/theme_color=#0f1420/background_color=#0f1420。
- 图标：用现有 图片/3-左侧圆形图标.jpg 或纯色鱼形 SVG，PowerShell System.Drawing 导出 180/192/512 PNG（本机可用）。
- iOS：apple-mobile-web-app-capable、apple-mobile-web-app-status-bar-style、apple-touch-icon。
- 注意：HTTP 下只能“添加到主屏幕”快捷方式，没有 SW、没有离线启动；不要向用户承诺离线。

---

## 12. PWA / 离线 / 远程（P2 决策）

### 12.1 为什么 HTTP 下没有 PWA

Service Worker 要求安全上下文（secure context）：https:// 或 http://localhost。http://192.168.x.x:8791 不是安全上下文，navigator.serviceWorker.register() 会抛 SecurityError。iOS Safari 同样要求 HTTPS 才能注册 SW。

因此 v1：

- 页面可以缓存最后一次快照到 localStorage，断网时显示旧数据；
- 但不能离线打开页面本身，也没有后台同步；
- 可以“添加到主屏幕”，但只是快捷方式。

### 12.2 远程访问选项（按推荐排序）

| 方案 | 安全上下文 | 依赖 | 适合 | 风险/成本 |
| --- | --- | --- | --- | --- |
| 同一 Wi-Fi + HTTP（v1） | 否 | 无 | 家里/热点，临时看 | 无 PWA；同网设备可访问（有 token） |
| Tailscale Serve | 是（有效证书） | PC + 手机装 Tailscale，登录同一 tailnet | 外出监测，私有 | 需安装/账号；tailnet 内可见 |
| Cloudflare Tunnel | 是 | cloudflared + 域名 | 临时远程演示 | 公网暴露面；第三方；需 Access 策略 |
| 自签 HTTPS | 是（需信任） | openssl + 手机装 CA | 不想装隧道 | 证书分发/信任麻烦；仅建议内网 |
| adb reverse | 是（localhost） | USB + adb | Android 调试/演示 | 需数据线；仅 Android |

推荐：**v1 只做同一 Wi-Fi**；确有远程需求再上 Tailscale Serve（不开放公网、不买域名、证书有效，PWA 也能顺带成立）。

### 12.3 若上 Tailscale 的增量

- 不改 8791 绑定；Tailscale 在本机做反代/服务暴露。
- tailscale serve --bg 8791（具体命令以本机版本为准），拿到 https://&lt;machine&gt;.&lt;tailnet&gt;.ts.net/。
- token 仍保留；CSP connect-src 'self' 不用改（同源）。
- 此时可加 SW：缓存壳 + 最后快照，离线可打开；但答题记录仍走网络。

---

## 13. 文件与变更清单

### 13.1 新增（全部在 mobile-monitor/）

    mobile-monitor/
    ├─ PLAN.md                      # 本文件
    ├─ README.md                    # 状态/入口/待确认
    ├─ public/
    │  ├─ index.html                # 手机壳
    │  ├─ style.css
    │  ├─ app.js
    │  ├─ manifest.webmanifest      # P2，可先占位
    │  └─ icons/                    # P2
    ├─ server/
    │  └─ mobile-server.mjs         # 8791 listener + 认证 + lite 投影
    ├─ tools/
    │  └─ enable-mobile.mjs         # 生成/轮换 token、打印 URL（可选）
    └─ tests/
       ├─ check.mjs                 # 体积/401/405/字段断言
       ├─ screenshots/              # 320/375/390/430、横屏
       └─ device-notes.md           # 真机结果

### 13.2 修改（最小）

| 文件 | 改动 | 风险 |
| --- | --- | --- |
| monitor/monitor.mjs | import + latestMeta + mobile.start() + /api/m/status + 抽 ackAlerts | 中；改完立即 node --check + 重启 + 桌面回归 |
| .gitignore | 加 monitor/mobile.json、mobile-monitor/tests/screenshots/ | 低 |
| monitor/public/index.html | **P1 才加**“手机端”入口卡（读 /api/m/status，复制链接/二维码） | 低；P0 不动 |

不改：server.mjs、OCS-5.5.2-鱼鱼版.user.js、browser-profile*、rules.json、accounts.json、start-*.cmd。

### 13.3 备份与回滚

- 改 monitor.mjs 前备份 monitor/monitor.mjs.bak-before-mobile-20261123（.gitignore 已忽略 *.bak*）。
- 回滚：还原备份 → 重启 monitor；或 mobile.json 设 enabled:false → 重启，8790 不受影响。
- 新增目录可整体移走；不删任何现有文件。

---

## 14. 分阶段实施

### P0 · 打通（0.5–1 人日）

目标：手机能安全地看到 lite 快照，桌面零改动。

- [ ] 连通性预检：8799 hello server + 手机访问；不过关先修网络/防火墙。
- [ ] monitor/mobile.json + mobile.example.json + .gitignore + tools/enable-mobile.mjs（生成 token、打印 URL）。
- [ ] mobile-server.mjs：配置加载、静态、Bearer、/api/m/snapshot、/api/m/health、/api/m/status（8790 回环）、gzip/安全头。
- [ ] 最小 index.html + app.js + style.css：配对、状态 hero、KPI、组件卡、告警条。
- [ ] 断言：无 token 401；POST 405；快照 <6 KB；8790 /api/snapshot 字节数不变。
- [ ] 真机打开，截图 320/390；记录在 tests/device-notes.md。

P0 结束即可日常用；趋势/记录可以后补。

### P1 · 完整体验（1.5–2 人日）

- [ ] SSE + ticket + 重连 + 可见性暂停。
- [ ] 趋势页（SVG + 触摸 tooltip + 24h/7d/30d + 费用/耗时）。
- [ ] 记录页（搜索/题型/模型/排序/加载更多）。
- [ ] 告警 tab + 组件详情 sheet + 四态（loading/live/stale/offline）。
- [ ] 离线缓存最后快照 + “数据时间”标注。
- [ ] 桌面“手机端”入口卡（URL 复制、令牌显示/隐藏、轮换按钮可选）。
- [ ] 测试脚本 tests/check.mjs：体积、401/405、字段、CORS、路径穿越。
- [ ] iOS/Android 真机回归；横屏/大字/深色。

### P2 · 可选增强（0.5–1 人日）

- [ ] manifest + 图标 + iOS meta（仅快捷方式，不承诺离线）。
- [ ] Tailscale Serve 接入文档 + SW 离线壳（若你选远程）。
- [ ] allowAck 的“确认告警”开关。
- [ ] 浅色主题/跟随系统。
- [ ] 记录页“隐藏答案”、复制、分享单条。
- [ ] 二维码（桌面显示，手机扫码免手输）。

---

## 15. 测试与验收

### 15.1 安全测试（必须全过）

    # 1) 无 token
    curl -s -o /dev/null -w '%{http_code}\n' http://192.168.x.x:8791/api/m/snapshot
    # 期望 401

    # 2) 带 token
    TOKEN=$(node -e "console.log(require('./monitor/mobile.json').token)")
    curl -s -H "Authorization: Bearer $TOKEN" http://192.168.x.x:8791/api/m/snapshot | wc -c
    # 期望 < 6144

    # 3) 控制接口不可达
    curl -s -o /dev/null -w '%{http_code}\n' -X POST http://192.168.x.x:8791/api/browser/open
    # 期望 404/405

    # 4) 无 CORS
    curl -s -I -H 'Origin: http://evil.example' http://192.168.x.x:8791/api/m/health | grep -i access-control
    # 期望无输出

    # 5) 路径穿越
    curl -s -o /dev/null -w '%{http_code}\n' 'http://192.168.x.x:8791/m/..%2f..%2fmonitor%2fmonitor.mjs'
    # 期望 404

### 15.2 数据一致性

- 同刻对比手机 lite 与桌面 /api/snapshot：components[].status、alerts[].key、cost.today、face.popup.found 一致（允许 1 个推送周期差）。
- 构造告警不要在生产上做；用只读断言现有告警，或临时副本 rules.json。
- 趋势：24h 桶数 24；7d/30d 按天；空数据不画假线。

### 15.3 桌面回归

- node --check monitor/monitor.mjs；node --check mobile-monitor/server/mobile-server.mjs。
- 重启前后 curl 127.0.0.1:8790/api/health 均 ok；/api/snapshot 字节数误差 <100 B。
- 桌面 1440×900 截图对比（P0 应无视觉变化）。
- POST /api/alerts/ack、POST /api/rules 行为不变（用无效/空参数验证状态码，不改真实配置）。

### 15.4 手机真机清单

| 项 | 通过标准 |
| --- | --- |
| 320×568 | 无横向滚动；KPI 两列；tab 不挤 |
| 375×812 / 390×844 / 430×932 | 同上；安全区不被遮挡 |
| 横屏 | 图表 140 高；tab 可用 |
| 系统字号 200% | 不截断关键状态；卡片可换行 |
| 后台 1 分钟 | 回来 ≤5s 恢复实时；不重复弹配对 |
| 锁屏 10 分钟 | 回来先拉快照再连 SSE |
| 断网 30s | 黄条/灰条；恢复 ≤10s |
| 弱网（限速） | 首屏 ≤3s；骨架屏不白屏 |
| iOS Safari | 添加到主屏幕可用；无 SW 报错 |
| Android Chrome | 同上；返回键不误退出 |
| 令牌错误 | 配对页；不泄露服务端细节 |

### 15.5 验收标准

- A1 首屏 ≤1.5s（同一 Wi-Fi，中端机）。
- A2 lite 快照 ≤6 KB；首屏资源 ≤40 KB（未压缩）。
- A3 四 tab 数据与桌面同源；误差 ≤1 周期。
- A4 断网/恢复行为符合 §7.7。
- A5 8791 只读边界符合 §6.3。
- A6 桌面零回归（P0）。
- A7 看护重启后手机页自动恢复。
- A8 真机清单全过（用户确认）。

---

## 16. 风险与应对

| 风险 | 概率/影响 | 应对 |
| --- | --- | --- |
| 防火墙/网络类别导致手机打不开 | 高/高 | P0 先做 8799 预检；profile=private 或按需 public；必要时 USB 共享/adb reverse |
| 手机与 PC 不同网段/AP 隔离 | 中/高 | 确认同一 SSID；换手机热点；校园网考虑 Tailscale |
| 看护重启丢配置 | 中/高 | 配置落 mobile.json；启动日志确认 8791 |
| IP 变化后书签失效 | 高/中 | 桌面状态接口实时 URL；P2 二维码；必要时 mDNS（不保证） |
| token 泄露（截图/同网） | 中/高 | fragment 即清；只读；轮换；失败限流；不写日志 |
| 手机页拖慢/拖垮 monitor | 低/高 | 独立 listener + 独立 try/catch；8791 失败不影响 8790；SSE 客户端上限 4；lite 投影限长 |
| 端口 8791 被占 | 中/中 | 可配 port；启动失败只在 /api/m/status 报错，不退出 |
| 数据口径两端不一致 | 中/中 | overall 服务端算；趋势复用 buildTrends；测试断言 |
| iOS 后台断 SSE/耗电 | 高/中 | 隐藏即关；可见重连；5s 间隔；显示“实时/滞后” |
| 记录页题目/答案敏感 | 中/高 | token + 只读 + 不缓存全文 + P2 隐藏答案 |
| 桌面页被误改 | 低/高 | P0 不改；P1 只加入口卡；截图对比；备份 |
| Node 版本差异 | 低/中 | 以随包 v24.21.0 为准；不用新 API；node --check |
| 证据不足/虚构状态 | 中/中 | 不可用显示“不可用 + 最后成功时间”；空态不补 0 |

---

## 17. 待确认决策

| 编号 | 决策 | 默认 | 影响 |
| --- | --- | --- | --- |
| D1 | 只在同一 Wi-Fi 看，还是外出也要看 | 同一 Wi-Fi | 远程要加 Tailscale/HTTPS，工作量 +0.5–1 人日 |
| D2 | 手机端只读，还是允许“确认告警” | 只读 | 开 ack 只需一个开关 + 一个 POST，但扩大写面 |
| D3 | 优先 Android 还是 iPhone | 两端都测 | 决定先调哪端的 safe-area/后台策略 |
| D4 | 是否现在就要 PWA/离线 | 不，v1 只做快捷方式 | 要 PWA 必须先上 HTTPS（Tailscale 或自签） |
| D5 | 深色固定还是跟随系统 | 深色固定 | 跟随系统需两套 tokens + 对比度复核 |
| D6 | 桌面是否加“手机端”入口 | P1 加 | 只读 /api/m/status，风险低 |

另：目录名默认 mobile-monitor/；配置文件默认 monitor/mobile.json；端口默认 8791。如无异议按默认执行。

---

## 18. 参考（写代码时按这些行号定位）

- monitor/monitor.mjs:16-18：PORT/HOST/RELAY
- monitor/monitor.mjs:496：buildSnapshot
- monitor/monitor.mjs:697：buildTrends
- monitor/monitor.mjs:741：searchAnswers
- monitor/monitor.mjs:843：schedule
- monitor/monitor.mjs:855-876：路由
- monitor/monitor.mjs:933：server.listen
- monitor/public/index.html:5：viewport
- monitor/public/index.html:16：基础字号
- monitor/public/index.html:80/82：表格
- monitor/public/index.html:109：唯一断点
- monitor/public/index.html:123：图表固定高度
- monitor/public/index.html:799：EventSource
- monitor/run-monitor.cmd、monitor/monitor-watchdog.vbs、monitor/rules.json
- docs/项目记忆-多账号独立浏览器.md §3（硬约束）/ §6（监控面板）/ §13（文件索引）
