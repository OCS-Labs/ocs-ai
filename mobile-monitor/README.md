# mobile-monitor

手机端运维监测网页的产出目录。

## 状态

**计划 + 执行手册阶段（2026-11-23）**：已写完整执行手册；**尚未写运行代码，未修改 monitor，未启动/重启服务。**

- **执行手册（以此为准）：[EXECUTION.md](EXECUTION.md)**
- 背景方案（v1，部分假设已被取代）：[PLAN.md](PLAN.md)
- 任务历史与待办报告：[TASK-REPORT.md](TASK-REPORT.md)

## 已定决策

| 项目 | 决策 |
| --- | --- |
| 远程接入 | 先做 **Tailscale + MeshArc** 真机试点；不稳定再走 **Cloudflare Tunnel + Access** |
| 手机 | HarmonyOS 7.0.0.111 SP12；浏览器优先，不假定 Android APK 可装 |
| 权限 | P0 只读；P1 报错检索；P2 白名单动作 + 审批 + 审计；P3 DSH 任务（A），**不做任意 shell（D）** |
| PWA/离线 | P2，不作为当前前提；Tailscale 默认 HTTP over WireGuard，PWA 需另加 HTTPS |
| 手机服务 | 独立 listener，默认 **127.0.0.1:8791**；不复用 8790 的控制接口 |
| 常驻进程 | 不新增；仍由现有 monitor 进程承载，看护只拉一个进程 |
| 桌面端 | 8790 桌面页零改动，继续只绑回环 |

## 当前已知事实

- DSH Web：http://127.0.0.1:57100 直接 GET 返回 **401**：  
  “dsh web authentication required; reopen the URL printed by dsh web.”  
  未绕过认证；DSH API/CLI 是否能非交互提交任务，仍待只读盘点。
- 8791 目前尚未创建；手机页尚未实现。
- `.gitignore` 尚未加入 monitor/mobile.json；实施 P0 时必须先加。
- 当前工作区干净，尚未产生代码改动。

## 这个目录以后会放什么

    mobile-monitor/
    ├─ PLAN.md          v1 背景方案
    ├─ EXECUTION.md     执行手册（P0–P5、安全、测试、回滚）
    ├─ public/          手机页静态资源（index.html / style.css / app.js）
    ├─ server/          mobile-server.mjs（8791 listener + 认证 + lite 投影）
    ├─ tools/           enable-mobile.mjs（生成/轮换 token）
    └─ tests/           契约测试、真机记录

## 下一步

1. 你确认“开始 P0/P1”后，先备份 monitor.mjs 与 .gitignore，并把 mobile.json 加进 .gitignore。
2. 再实现 8791 只读服务与 /m/ 页面；桌面 8790 保持不动。
3. 本机 curl 与契约测试全过后，再做 Tailscale + MeshArc 真机试点。

## 安全提醒

- 配置文件 **monitor/mobile.json** 含访问令牌，必须加入 .gitignore，不要提交/截图外发。
- 8791 只绑 127.0.0.1 或 Tailscale IP；绝不直接映射公网，绝不把 57100 挂 Tunnel。
- 手机端不提供任意命令/任意路径；高危动作必须二次确认并审计。
- 手机丢失：Tailscale 吊销设备 + 应用 token 吊销 + worker 停用。
