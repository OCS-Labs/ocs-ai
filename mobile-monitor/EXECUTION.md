# 手机端运维监测 · 执行手册（Runbook）

> 版本：2026-11-23 v1  
> 状态：**执行手册已落盘；运行代码尚未修改，服务未重启。**  
> 本文件是执行口径。PLAN.md v1 中“同一 Wi-Fi / 纯只读”的假设已被“外出可看 + 受控 DSH 修复”取代；两者冲突时，以本文件为准。

---

## 0. 已定的决策

| 项目 | 决策 |
| --- | --- |
| 远程接入 | **先做 Tailscale + MeshArc 真机试点**；试点不稳定再走 Cloudflare Tunnel + Access |
| 手机 | HarmonyOS 7.0.0.111 SP12；浏览器优先，不假定 Android APK 可装 |
| DSH 控制 | **C 先做**（白名单动作 + 审批 + 审计），**A 为主路径**（手机提交任务，PC 上 DSH 排查/改码/跑测试），**不做 D**（任意 shell） |
| PWA/离线 | P2，不作为 P0 的前提；Tailscale 默认 HTTP over WireGuard，PWA 需另加 HTTPS |
| 手机服务 | 独立 listener，默认 127.0.0.1:8791；不复用 8790 的控制接口 |
| 常驻进程 | 不新增；仍由现有 monitor 进程承载，看护只拉一个进程 |
| 桌面端 | 8790 的桌面页 P0 零改动；8790 继续只绑回环 |
| 数据边界 | 手机默认只看聚合指标；题目/答案不进入 lite 快照；令牌不进日志/URL |

### 0.1 目标

1. 手机在外网可安全查看：中继、浏览器账号、脚本、看护、人脸、费用、答题趋势、告警。
2. 手机可检索“报错流程”：按时间/来源/账号聚合错误，看到失败链路，生成脱敏诊断包。
3. 手机可执行**受控动作**：重启监控、收集诊断、轮换手机令牌等；高风险动作必须二次确认并审计。
4. 手机可向 DSH 提交结构化修复任务，查看进度、diff、测试结果，并批准/拒绝；不直接暴露 DSH GUI，不开放任意命令。
5. 远程接入优先私有网络；公网 fallback 必须套 Access + 应用层认证。

### 0.2 非目标

- 不做任意 shell / 任意命令执行。
- 不把 8790、8787、57100 暴露到公网或 tailnet 的其他端口。
- 不重做桌面监控页。
- 不新增 CPU/内存/磁盘采集层（当前没有该数据源）。
- 不承诺鸿蒙上 PWA/Service Worker 一定可用；必须实测降级。
- 不自动 commit/push DSH 的改动；默认只出 diff，人工批准。

---

## 1. 执行顺序总览

| 阶段 | 内容 | 预估 |  gate（不通过不进入下一阶段） |
| --- | --- | --- | --- |
| P0 | 基线、备份、只读约束 | 0.5 小时 | 备份可恢复；8790/8787 基线正常 |
| P1 | 手机只读服务 + 页面 | 1–2 人日 | 本机 curl 全过；桌面 8790 无回归 |
| P2 | Tailscale + MeshArc 真机试点 | 0.5 人日 + 1–2 周观察 | 手机在外网可稳定打开；无公网暴露 |
| P3 | 报错流程检索 | 2–3 人日 | 能定位一条真实/合成错误并出脱敏诊断包 |
| P4 | 受控动作 C + DSH 任务 A | 3–5 人日 | 白名单/审批/审计全过；DSH 无任意命令入口 |
| P5 | Cloudflare/PWA fallback | 1–2 人日 | 仅在 P2 失败或明确要 PWA 时启动 |

**原则：每个阶段结束都停下来验收；不要边写边把多个阶段混在一起。**

---

## 2. 阶段 P0：基线与备份

### 2.1 先确认没有正在进行的答题

- 看 8787 的 /health 和 8790 的 /api/health。
- 如果有答题/刷课正在进行，**不要重启中继或监控**；只做只读备份。
- 记录当前 PID、端口、启动时间，避免误杀。

### 2.2 备份

在 D:\OCS-AI答题包 下执行（PowerShell）：

~~~powershell
$ts = Get-Date -Format yyyyMMdd-HHmmss
$dst = "_backup\mobile-monitor-$ts"
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item monitor\monitor.mjs $dst
Copy-Item .gitignore $dst
Copy-Item mobile-monitor $dst -Recurse
Get-ChildItem $dst -Recurse | Measure-Object
~~~

验收：备份目录里能看到 monitor.mjs、.gitignore、mobile-monitor/PLAN.md。

### 2.3 记录基线

~~~powershell
curl.exe -s http://127.0.0.1:8790/api/health
curl.exe -s http://127.0.0.1:8790/api/snapshot > _backup\snapshot-baseline.json
curl.exe -s http://127.0.0.1:8790/api/trends?range=24h > _backup\trends-baseline.json
git status --short
node -v
~~~

记录：快照字节数、组件数、告警数、今日费用、今日答题数。

### 2.4 DSH 只读盘点（当前已发现的事实）

- 本机 DSH Web：http://127.0.0.1:57100
- 直接 GET / 返回 **401**：  
  “dsh web authentication required; reopen the URL printed by dsh web.”
- 这说明 DSH Web 需要启动时打印的带凭据 URL；**不要绕过认证，不要把 57100 暴露出去。**
- 下一步只读确认：
  1. DSH 是否有 CLI（当前 PATH 中没有 dsh）；
  2. 是否有稳定的 HTTP/WebSocket API；
  3. 能否非交互提交任务、取会话输出、取 diff；
  4. 会话/仓库/权限模型。
- 如果拿不到稳定 API，A 方案改用“文件队列 + PC 侧 worker 调 DSH CLI/agent”，不直接驱动 GUI。

### 2.5 先加密钥忽略规则

在 .gitignore 增加：

~~~text
monitor/mobile.json
mobile-monitor/queue/
mobile-monitor/runtime/
~~~

必须在生成 token **之前**完成。

### 2.6 P0 验收

- 备份存在且可读；
- 基线 JSON 已保存；
- DSH 401 事实已记录，未尝试绕过；
- .gitignore 已覆盖 mobile.json；
- 未改任何运行代码。

---

## 3. 阶段 P1：手机只读服务 + 页面

### 3.1 文件

~~~text
mobile-monitor/
├─ server/mobile-server.mjs      # 8791 listener、认证、lite 投影
├─ public/index.html            # 手机页壳
├─ public/app.js                # 状态机、SSE、渲染
├─ public/style.css             # 手机样式
├─ tools/enable-mobile.mjs      # 生成/轮换 token 与 mobile.json
└─ tests/contract.mjs           # 契约测试（mock ctx，不启第二个 monitor）
~~~

修改：

- monitor/monitor.mjs：仅加 import、mount、schedule 的 mobile client 计数、关闭时 close；
- .gitignore：加 mobile.json / queue / runtime。

### 3.2 配置

monitor/mobile.json（生成，不入库）：

~~~json
{
  "enabled": true,
  "host": "127.0.0.1",
  "port": 8791,
  "token": "<32 hex>",
  "sseIntervalMs": 5000,
  "allowAck": false,
  "maxAnswersPageSize": 50
}
~~~

规则：

- host 默认 127.0.0.1；Tailscale 用 Serve 反代，或显式改成 100.x 的 Tailscale IP；
- 不允许默认 0.0.0.0；
- token 32 hex，权限尽量收紧；
- 配置必须落文件，不能只靠临时环境变量（看护冷启动会丢）。

### 3.3 路由契约

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /m/ | 手机页壳 |
| GET | /m/app.js | 前端脚本 |
| GET | /m/style.css | 样式 |
| GET | /api/m/health | 存活/版本/时间 |
| GET | /api/m/snapshot | lite 快照，目标 ≤6 KB |
| GET | /api/m/stream?ticket=... | SSE，5 秒推送 |
| GET | /api/m/answers | 答题记录，默认 10 条，最大 50 |
| GET | /api/m/trends | 24h/7d/30d 聚合 |
| GET | /api/m/alerts | 告警列表 |
| POST | /api/m/ticket | 一次性 SSE ticket，60 秒有效 |

P1 不提供任何控制动作；ack 默认关闭。

### 3.4 认证

- 首次：手机打开 http://.../m/#t=<token>；
- 页面读取 fragment，存 localStorage，立即 history.replaceState 清掉；
- API 用 Authorization: Bearer <token>；
- SSE 不能带 header，先 POST /api/m/ticket 换一次性 ticket，再 /api/m/stream?ticket=...；
- ticket 单次使用、60 秒过期、绑定来源；
- 401/429 不返回内部细节；失败限流；token 比较用 timingSafeEqual；
- 日志绝不打印 token、ticket、题目、答案。

### 3.5 数据投影

- snapshot 只放：ts、overall、KPI、组件状态、账号 running、费用聚合、告警计数、数据源健康、face 简要状态。
- 不放入：完整题目、完整答案、cookie、profile 路径、内部堆栈、token。
- answers 默认不返回 q/answer；如果记录页必须展示，单独开关，截断 + 脱敏，默认关。
- 所有文本渲染用 textContent，不用 innerHTML 拼用户数据。

### 3.6 服务端集成（最小改动）

参考 monitor/monitor.mjs 现有行号：

- 16–18：PORT/HOST/RELAY；
- 496：buildSnapshot；
- 697：buildTrends；
- 741：searchAnswers；
- 843：schedule；
- 855–876：路由；
- 933：server.listen。

改法：

1. 在文件顶部 import mountMobileServer；
2. 在 933 的 listen 成功后调用 mountMobileServer(ctx)；
3. schedule() 用 clients.size + mobile.getClientCount() > 0 判断是否有客户端；手机在线时保持 3 秒采集，手机推送仍 5 秒；
4. 进程退出时 close 第二个 server；
5. 其余桌面路由不动。

### 3.7 测试（不启第二个 monitor）

用 mock ctx 直接 mount 到 8798，避免两个 monitor 同时写 history：

~~~powershell
node --check mobile-monitor/server/mobile-server.mjs
node mobile-monitor/tests/contract.mjs
~~~

必须覆盖：

- 无 token → 401；
- 错 token → 401；
- 连续失败 → 429；
- snapshot ≤6 KB，且不含 q/answer/token；
- ticket 只能用一次，过期拒绝；
- SSE 断线后能重新换票；
- 路径穿越 /m/../monitor.mjs → 404；
- 方法不允许 → 405；
- 桌面 8790 的快照/页面/趋势无变化。

### 3.8 重启与验收

按现有方式重启 monitor（monitor/启动监控面板.cmd 或看护机制），不要新增常驻进程。

验收：

- 8790 正常；
- 8791 只监听 127.0.0.1（或显式 Tailscale IP）；
- 手机尚未接入也能本机 curl 通过；
- 看护重启后 mobile.json 仍生效；
- git diff 只含预期文件。

回滚：恢复 monitor.mjs 备份，删除 mobile-monitor/server|public|tools，移除 mobile.json，重启 monitor。

---

## 4. 阶段 P2：Tailscale + MeshArc 试点

### 4.1 为什么先试点

Tailscale 能解决“私网可达”，但不自动解决 HTTPS/PWA；鸿蒙客户端是社区项目，必须真机验证，不能直接承诺。

### 4.2 PC 侧

1. 安装官方 Tailscale，登录；开启 2FA。
2. 管理台开启 device approval、设置 key expiry。
3. 建 tag：tag:pc、tag:phone；ACL 只允许 tag:phone → tag:pc 的 tcp:8791，其他全拒绝。
4. 不开 exit node、不开 subnet routes、不开 Funnel。
5. 手机服务仍只绑 127.0.0.1:8791；用 tailscale serve 反代，或显式绑 100.x。

命令：

~~~powershell
tailscale status
tailscale ip -4
tailscale serve --bg 8791
tailscale serve status
tailscale ping <手机节点名>
~~~

说明：

- Serve 是对 tailnet 内开放，不是公网；
- Serve 的 HTTPS 证书是给 machine.tailnet.ts.net 的；MeshArc 当前文档说 MagicDNS 未启用、只能用 IP，所以用 IP 访问 Serve 的 HTTPS 可能证书不匹配；
- 若 Serve 的域名在手机上不可解析，P2 先用 http://100.x:8791（WireGuard 已加密，但没有 PWA/Service Worker）；
- 不要把 8791 改成 0.0.0.0 再配公网端口。

### 4.3 手机侧（MeshArc，社区客户端）

- AppGallery：https://appgallery.huawei.com/app/detail?id=io.github.tailscaleohos
- 源码：https://github.com/flypigJ/Tailscale-OHOS
- 事实（README）：
  - 原生鸿蒙客户端，目标 HarmonyOS 6.1 / API 23、arm64；
  - 社区项目，不是 Tailscale 官方，不被 Tailscale 背书；
  - Tailscale 引擎 1.86.5；
  - MagicDNS 未启用，只能用 Tailscale IP；
  - 设备重启后要手动重连；
  - 要断开其他系统 VPN；
  - 熄屏、网络切换、长连接稳定性仍在测试。
- 你的 7.0.0.111 SP12 是否能装，以 AppGallery 列表和实际安装为准；不能假定兼容。

步骤：

1. 从 AppGallery 安装（不要从不明来源下 HAP）；
2. 用同一 tailnet 账号登录；
3. 批准鸿蒙 VPN 提示；
4. 连接，确认拿到 100.x 地址；
5. 打开 http://100.x:8791/m/（或 Serve 域名，若可解析）；
6. 输入配对 token。

### 4.4 真机测试矩阵

| 场景 | 通过标准 |
| --- | --- |
| 家里 Wi-Fi | 页面打开，SSE 5 秒更新 |
| 手机 5G | 同上，延迟可接受 |
| Wi-Fi ↔ 5G 切换 | 30 秒内自动恢复或可手动重连 |
| 熄屏 10 分钟 | 亮屏后能恢复，不白屏 |
| 设备重启 | 手动重连后可用（按 MeshArc 现状） |
| 连续 1 小时 | 无内存暴涨/明显耗电 |
| 公网扫描 | 从非 tailnet 网络访问 8791 失败 |
| 其他端口 | 手机不能访问 8790/57100/RDP/SMB |

### 4.5 验收与回滚

验收：手机能看、能刷新、无公网暴露、Tailscale 管理台只有预期设备。

回滚：

~~~powershell
tailscale serve reset
~~~

手机端断开并删除设备；必要时卸载 MeshArc。手机服务退回 127.0.0.1，桌面不受影响。

---

## 5. 阶段 P3：报错流程检索

### 5.1 先盘点日志源

必须实际确认路径/格式/保留期，不要凭空写死。已知/待确认：

- monitor/history.jsonl（每分钟采样）
- monitor/alerts/active.json（活动告警）
- usage.log（答题/模型消费）
- browser-launch.log（浏览器启动）
- tray.log（托盘）
- monitor 自身日志、watchdog 日志（路径待确认）
- relay 8787 日志（待确认）
- DSH 会话日志（待确认，受 401 限制）

### 5.2 错误事件模型

~~~json
{
  "id": "err_...",
  "ts": 1730000000000,
  "source": "relay|browser|script|face|watchdog|monitor|dsh",
  "account": "default|accB|...",
  "severity": "info|warn|error|critical",
  "code": "RELAY_DOWN|BROWSER_DISCONNECT|...",
  "message": "脱敏后的短文本",
  "traceId": "可选",
  "link": "关联的告警/答题/组件"
}
~~~

### 5.3 采集

- 增量 tail，不每次重读 40 MB；
- 内存 ring + 可选 JSONL 持久化；
- 按 source/account/时间建索引；
- 去重：同 source+code+account 在窗口内合并计数；
- 解析失败保留原始行号，不丢静默。

### 5.4 API/UI

- GET /api/m/errors?range=&source=&account=&q=&limit=
- GET /api/m/errors/:id
- GET /api/m/timeline?range=
- POST /api/m/diagnostics（生成脱敏包）
- 手机页新增“诊断”入口：搜索、筛选、时间线、详情、复制诊断摘要。

### 5.5 脱敏

必须移除/替换：

- token、cookie、Authorization；
- 手机号、邮箱、真实姓名；
- 题目/答案全文；
- 带签名的 URL、webhook；
- profile 绝对路径中的用户名。

诊断包只包含：时间线、错误码、组件状态、计数、脱敏后的短消息。

### 5.6 验收

- 用一条合成错误（或真实历史错误）能从手机搜到；
- 时间线能串起“告警 → 组件 → 错误 → 重启”；
- 诊断包不含敏感字段；
- 大日志查询不会阻塞 monitor 主循环。

---

## 6. 阶段 P4：受控动作 C，再接 DSH 任务 A

### 6.1 C：白名单动作

| 动作 | 风险 | 前置条件 | 默认 |
| --- | --- | --- | --- |
| restart-monitor | 中 | 无答题进行；看护可用 | 开 |
| collect-diagnostics | 低 | 无 | 开 |
| rotate-mobile-token | 低 | 当前会话有效 | 开 |
| clear-profile-lock | 中 | 浏览器未运行；确认锁文件 | 开 |
| recheck-face | 低 | 无 | 开 |
| restart-relay | 高 | 维护窗口；明确确认 | 默认关 |

接口：

- POST /api/m/actions
- body：action、confirm（确认短语）、reason
- 服务端只接受白名单；拒绝任意命令/路径；
- 幂等键；超时；结果写审计；
- 高危动作要求 PC 端二次确认（或至少手机 2FA + 确认短语）。

### 6.2 A：DSH 任务队列

先过 gate：

- DSH Web 当前 401，需要启动时打印的凭据 URL；
- 确认是否有稳定 API/CLI；
- 若没有：用文件队列 + PC 侧 worker，不直接驱动 GUI。

任务模型：

~~~json
{
  "id": "task_...",
  "createdAt": 0,
  "repo": "D:\\OCS-AI答题包",
  "symptom": "用户描述",
  "errorIds": ["err_..."],
  "constraints": ["不改油猴脚本", "不重启中继"],
  "status": "queued|running|waiting_approval|done|failed|cancelled",
  "diff": "",
  "tests": "",
  "result": ""
}
~~~

流程：

1. 手机在“诊断”里选中错误，点“交给 DSH”；
2. 生成脱敏诊断包 + 任务 JSON；
3. PC worker 取任务，调用 DSH（API 或 CLI/agent）；
4. DSH 只读排查，产出 diff/测试结果；
5. 手机看进度和 diff，批准/拒绝；
6. **commit/push 需要 PC 端二次确认**（默认）；
7. 全程审计，支持取消/超时/一键停用。

安全：

- 仓库/路径白名单；
- 不允许手机传任意 shell；
- DSH 在受限目录、低权限账户下运行；
- 不自动 push；不自动安装依赖；
- 日志/诊断包脱敏；
- 单任务并发=1；队列可清空；
- 手机丢失可吊销 token + 停 worker。

### 6.3 验收

- 白名单动作成功/失败都有审计；
- 任意 action 被拒；
- DSH 任务能完整走完一次（先做无代码改动的诊断任务）；
- diff 可读、测试结果可读；
- 没有任意命令入口；
- 取消/超时有效。

---

## 7. 阶段 P5：Cloudflare/PWA fallback

仅在 P2 试点失败，或你明确要 PWA/浏览器-only 时启动。

### 7.1 Cloudflare

1. 注册 Cloudflare 账号，开 2FA；
2. 买域名（国内注册商需实名；海外可用卡/PayPal）；
3. Add site → Free → 改 NS → 等 Active；
4. 安装 cloudflared，创建 named tunnel；
5. Public hostname：ops.example.com → http://127.0.0.1:8791；
6. Access：只允许你的邮箱；OTP 或 SSO；会话 8 小时；
7. WAF 限流；关闭缓存；不要把 8790/57100 挂上去。

命令（按当前 cloudflared 版本为准）：

~~~powershell
cloudflared tunnel login
cloudflared tunnel create mobile-monitor
cloudflared tunnel route dns mobile-monitor ops.example.com
cloudflared tunnel run mobile-monitor
~~~

### 7.2 SSE 测试

Cloudflare 可能缓冲/超时；测试：

- 手机锁屏 5 分钟；
- Wi-Fi/5G 切换；
- 是否需要退回 5 秒轮询 /api/m/snapshot；
- 响应头加 Cache-Control: no-store、X-Accel-Buffering: no。

### 7.3 PWA

- manifest + Service Worker；
- 只缓存壳和聚合快照；
- 不缓存 token、题目、答案；
- 版本化缓存，更新提示；
- 鸿蒙上先 feature detect；不支持就降级为普通网页；
- 离线只显示“最后更新于 xx:xx”，禁用所有操作。

---

## 8. 安全清单（必须全过）

- [ ] 8791 只绑 127.0.0.1 或 Tailscale IP；没有公网端口映射。
- [ ] 8790、8787、57100 不对 tailnet/公网开放额外端口。
- [ ] mobile.json 已进 .gitignore；token 不出现在日志/URL/截图。
- [ ] 除 ticket/action 外只开 GET；方法不允许返回 405。
- [ ] CSP、no-store、nosniff；无 CORS。
- [ ] timingSafeEqual；失败限流；401/429 不泄露细节。
- [ ] 手机快照不含 q/answer/cookie/profile 路径。
- [ ] 控制动作白名单 + 确认短语 + 审计 + 幂等。
- [ ] DSH 无任意 shell；仓库/路径白名单；diff 人工批准；不自动 push。
- [ ] 手机丢失：Tailscale 吊销设备 + 应用 token 吊销 + worker 停用。
- [ ] 每个阶段有备份和回滚。
- [ ] 不使用 Tailscale Funnel；不使用 quick tunnel 做控制面。

**绝对不要：**

- 把 8791 直接映射到公网；
- 把 DSH 57100 挂到 Tunnel；
- 在手机端提供任意命令/任意路径；
- 把 token 放在 query string 长期使用；
- 缓存题目/答案；
- 自动 commit/push；
- 在答题进行中重启中继/监控。

---

## 9. 测试矩阵（汇总）

| 类别 | 用例 | 通过标准 |
| --- | --- | --- |
| 桌面回归 | 8790 页面、快照、趋势、答题检索 | 与基线一致 |
| 手机只读 | 4 tab、SSE、分页、搜索 | 无白屏、无横向溢出 |
| 安全 | 无 token/错 token/暴力尝试/路径穿越/方法 | 401/429/404/405 |
| 数据 | snapshot 大小、敏感字段 | ≤6 KB；无 q/answer/token |
| 网络 | Wi-Fi/5G/熄屏/重启/切换 | P2 矩阵全过或明确降级 |
| 诊断 | 合成错误检索/时间线/诊断包 | 可定位；无敏感字段 |
| 动作 | 白名单/非白名单/重复提交 | 成功审计；非法拒绝 |
| DSH | 诊断任务/diff/批准/取消 | 完整闭环；无任意命令 |
| 回滚 | 恢复备份/停 mobile/吊销 | 8790 不受影响 |

---

## 10. 时间与停止条件

预估：

- P0：0.5 小时
- P1：1–2 人日
- P2：0.5 人日 + 1–2 周观察
- P3：2–3 人日
- P4：3–5 人日
- P5：1–2 人日（可选）

遇到以下情况立即停：

- 有答题/刷课正在进行，不能重启；
- DSH 认证/接口拿不到，且没有安全的文件队列方案；
- MeshArc 在真机上无法稳定连接，且你不接受 Cloudflare；
- 任何阶段发现 8791 可从非 tailnet 网络访问；
- 任何 token/题目/答案进入日志或诊断包。

---

## 11. 待确认（进入 P4 前）

1. DSH 的启动凭据 URL / CLI 是否可用？（当前 401，未绕过）
2. 是否接受“commit/push 需要 PC 端二次确认”？
3. 是否有 Cloudflare 账号 + 域名？（仅 P5 需要）
4. 手机是否允许安装 MeshArc（AppGallery）？

---

## 12. 参考

- monitor/monitor.mjs:16-18、496、697、741、843、855-876、933
- monitor/public/index.html:5、109、123、799
- mobile-monitor/PLAN.md（v1 背景；冲突以本文件为准）
- MeshArc：https://github.com/flypigJ/Tailscale-OHOS
- AppGallery：https://appgallery.huawei.com/app/detail?id=io.github.tailscaleohos
