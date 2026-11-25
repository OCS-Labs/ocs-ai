# 手机端运维监测 · 任务历史与待办报告

> 生成时间：2026-11-25 10:31（GMT+8）  
> 当前状态：计划与执行手册已完成；**运行代码零改动，服务未重启**。  
> 产出目录：**mobile-monitor/**

---

## 0. 结论

- 已完成：现状盘点、方案选型、P0–P5 执行手册、文档口径同步。
- 未开始：任何运行代码、8791 服务、手机页、Tailscale/MeshArc 安装、token 生成。
- 下一步：等你确认后，从 **P0** 开始；P0 只做备份、.gitignore、8799 连通性预检和 DSH 只读盘点，不碰 monitor.mjs。

---

## 1. 总体目标

为 OCS-AI 答题包做一套适配手机端的监测网页，满足三件事：

1. **外出可看**：中继、浏览器账号、脚本、看护、人脸、费用、趋势、告警。
2. **报错可查**：按时间/来源/账号聚合错误，看到失败链路，生成脱敏诊断包。
3. **受控修复**：手机可执行白名单动作，并向 DSH 提交结构化修复任务；不做任意 shell。

---

## 2. 任务历史

| 时间 | 阶段 | 事件 | 结果 |
| --- | --- | --- | --- |
| 2026-11-23 00:45 | 需求 | 提出手机端监测网页；要求产出集中到新文件夹，只做计划 | 建立 mobile-monitor/ |
| 2026-11-23 00:47 | 盘点 | 实测 8790/8787、monitor.mjs 937 行、index.html 825 行 | 完成现状与差距分析 |
| 2026-11-23 上午 | 计划 | 写 PLAN.md / README.md | v1 计划落盘 |
| 2026-11-23 18:42 | 方案 | 明确外出、报错检索、远程 DSH、鸿蒙 7.0.0.111 | 改为 Tailscale 试点 + Cloudflare fallback |
| 2026-11-23 18:43 | 执行手册 | 写 EXECUTION.md，更新 README/PLAN 口径 | P0–P5 手册完成 |
| 2026-11-25 10:31 | 报告 | 生成本任务历史与待办报告 | 当前报告 |

---

## 3. 当前状态

### 3.1 已完成产出

| 文件 | 状态 | 说明 |
| --- | --- | --- |
| **mobile-monitor/PLAN.md** | v1 背景 | 顶部已标注“执行以 EXECUTION.md 为准”；部分 v1 假设已被取代 |
| **mobile-monitor/EXECUTION.md** | 新增 | 执行手册，含 P0–P5、安全、测试、回滚 |
| **mobile-monitor/README.md** | 已更新 | 当前决策、已知事实、下一步 |
| **mobile-monitor/TASK-REPORT.md** | 新增 | 本报告 |

### 3.2 尚未执行

- [ ] 未修改 .gitignore；monitor/mobile.json 尚未加入忽略规则。
- [ ] 未生成访问 token；未创建 monitor/mobile.json。
- [ ] 未新增 8791 服务代码；未创建手机页 /m/。
- [ ] 未安装 Tailscale；未安装/测试 MeshArc。
- [ ] 未修改 monitor.mjs；未启动或重启任何服务。
- [ ] 未对 DSH 做任何写操作或认证绕过。

### 3.3 已知阻塞与事实

- **DSH Web**：http://127.0.0.1:57100 直接 GET 返回 **401**：  
  “dsh web authentication required; reopen the URL printed by dsh web.”  
  未绕过认证。
- **DSH CLI/API**：PATH 中没有 dsh；是否支持非交互提交任务、取会话输出、取 diff，尚未确认。P4 必须先过此门。
- **MeshArc**：社区鸿蒙客户端，非 Tailscale 官方；MagicDNS 未启用，只能用 100.x IP；设备重启需手动重连；熄屏/网络切换稳定性仍在测试。
- **手机系统**：HarmonyOS 7.0.0.111 SP12 是否能安装 MeshArc，需以 AppGallery 与真机为准。
- **PWA**：HTTP over Tailscale 下 Service Worker/PWA 不可用；要 PWA 必须另加 HTTPS。
- **安全边界**：8791 只绑 127.0.0.1 或 Tailscale IP；不直接映射公网；不把 57100 挂 Tunnel。

---

## 4. 待办清单

| 优先级 | 任务 | 验收标准 | 状态 |
| --- | --- | --- | --- |
| P0 | 备份 monitor.mjs/.gitignore；把 monitor/mobile.json 加入 .gitignore；8799 连通性预检；DSH 只读盘点 | 备份可恢复；手机能访问测试端口；DSH 接口有结论 | 待执行 |
| P1 | 实现 8791 只读服务、/m/ 页面、Bearer + ticket、lite 快照与契约测试 | 401/405 正确；快照 ≤6KB；桌面 8790 无回归 | 待执行 |
| P2 | Tailscale + MeshArc 鸿蒙真机试点 | Wi-Fi/5G/切换/熄屏可用；公网无法直连 8791 | 待执行 |
| P3 | 报错流程检索：错误聚合、时间线、脱敏诊断包 | 能定位一条真实/合成错误；诊断包无敏感字段 | 待执行 |
| P4 | 白名单动作 C；DSH 任务队列 A；审批与审计 | 无任意命令；diff/测试可审；commit/push 需二次确认 | 待执行 |
| P5 | Cloudflare Tunnel / PWA fallback | 仅在 P2 失败或明确要 PWA 时启动 | 待执行 |

---

## 5. 立即下一步（P0）

1. 你确认“开始 P0”后，先备份 **monitor/monitor.mjs** 与 **.gitignore**。
2. 在 .gitignore 加入：
   - monitor/mobile.json
   - mobile-monitor/queue/
   - mobile-monitor/runtime/
3. 起一个 **8799** 临时服务，用手机做连通性预检；P0 不碰 monitor.mjs。
4. 只读盘点 DSH：是否有 CLI/API、能否非交互提交任务、能否取 diff。

---

## 6. 待你确认

1. 是否现在开始 P0/P1 实施？
2. 是否接受“commit/push 必须在 PC 端二次确认”？
3. 是否有 Cloudflare 账号与域名？（仅 P5 需要）
4. 是否允许在手机上安装 MeshArc（AppGallery）？

---

## 7. 关键风险提醒

- 不要把 8791 直接映射公网；不要把 DSH 57100 挂到 Tunnel。
- 手机端绝不提供任意命令/任意路径；DSH 只接受结构化任务与白名单动作。
- token 不进日志、不进长期 URL；题目/答案不进入 lite 快照。
- 答题/刷课进行中，不重启中继或监控。
- MeshArc 是社区客户端，需真机验证兼容性与稳定性；不能直接承诺可用。
- 所有“已完成”必须可验证；未执行的只能写“待执行”。

---

## 8. 参考文件

- **mobile-monitor/EXECUTION.md**：执行手册（当前执行口径）。
- **mobile-monitor/PLAN.md**：v1 背景方案；冲突时以 EXECUTION.md 为准。
- **mobile-monitor/README.md**：目录状态与下一步。
- **monitor/monitor.mjs**：937 行；关键行 16-18、496、697、741、843、933。
- **monitor/public/index.html**：825 行；关键行 5、109、123、799。
