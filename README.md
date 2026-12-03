# OCS-AI答题包

在本地跑一个轻量服务（`127.0.0.1:8787`），把网课脚本里的「自定义题库」请求转成 DeepSeek 的调用，实现自动答题。

- **不保证答案正确率**：准确率取决于你接入的模型；需要更高正确率请自行接 GPT / Claude / qwen-max，或导入题库；
- 不内置题库，不破解任何平台；
- 使用你自己的 DeepSeek API Key，费用从你自己的账户余额扣；
- 全部代码是纯文本，可逐行审阅：`server.mjs`、`install.ps1`、`install-silent.ps1`、`start.cmd`、`start-hidden.vbs`、`watchdog.vbs`。

> **⚠️ 安全警告：不要把真实课程链接与凭据提交进仓库**
>
> 本仓库当前是 **private**（私有）。但只要有人 fork 或改成 public，以下内容一旦提交，就会**永久留在 git 历史里**——改文件删掉不算数，必须重写历史才能真正抹掉。
>
> | 危险内容 | 藏在哪 |
> |---|---|
> | 真实课程页 URL（含 `cpi` / `courseId` / `clazzid` / `chapterId` / `enc` 等参数） | `boot-url*.local.txt`（**真实值只准放这里**，已被 gitignore）；仓库里的 `boot-url.txt`、`boot-url-accB.txt` 只放 `REPLACE_ME_*` 占位 |
> | DeepSeek API Key、钉钉/企微/飞书机器人 webhook token | `config.json`（本仓库用 `config.example.json` 代替） |
> | 浏览器登录态（Cookie / 密码 / 浏览记录） | `browser-profile*/`、任何 `*.db`、`Login Data`、`Cookies`、`Web Data` |
> | 运行时产物与日志 | `monitor/history.jsonl`、`monitor/alerts/`、`*.log`、`检查结果.txt` |
>
> 这些值目前**已全部在仓库内被打码成 `REPLACE_ME_*` 占位符，请保持占位符状态**。
>
> - 要填自己的值：**只写本地安装目录里的 `.local.txt` / `config.json`**（`D:\OCS-AI答题包` 下的 `boot-url.local.txt`、`boot-url-accB.local.txt`、`config.json`），不要 `git add` 回去；入库的 `boot-url.txt` / `boot-url-accB.txt` 保持占位即可（启动器优先读 `.local.txt`）。
> - `.gitignore` 已经挡住了 `config.json`、`browser-profile*/`、`*.log`、`monitor/history.jsonl`、`_probe_tmp/` 等，另有 `*.db` / `Login Data` / `Cookies` / `Web Data` / `Preferences` / `boot-url*.local.txt` / `config.local.json` 等兜底规则；**但它挡不住你手动 `git add -f`**，所以每次提交前请看一眼 `git status`。
> - 万一误提交了：`git filter-repo` 或 BFG 重写历史 + 强推；或者最省事——删库重建。

## 结构

| 文件 | 说明 |
| --- | --- |
| `server.mjs` | 中继主程序（Node，零依赖）：`GET /health`、`POST /answer` |
| `mailer.mjs` | 零依赖 SMTP 发信（Node 原生 `net`/`tls`）：给「QQ 邮箱」渠道发内嵌二维码的邮件；凭证只从 DPAPI 或环境变量读，代码里没有任何账号 |
| `config.json` | 配置：`apiKey` / `port` / `answerModel` / 计价 |
| `node/node.exe` | 官方 Node.js v24 运行时（OpenJS Foundation 数字签名） |
| `OCS-5.6.3-鱼鱼版.user.js` | 网课脚本（鱼鱼补丁版 5.6.3，MIT，作者 enncy） |
| `ocs-autostart-companion.user.js` | 答题模型浮窗（篡改猴伴生脚本，可选增强）：右下角切省/自动/准三档与供应商，需中继 2.2.0+ |
| `题库配置.txt` | 粘到脚本「题库配置」里的 JSON |
| `watchdog.vbs` | 每 10 分钟健康检查，挂了自动拉起 |
| `report-watch.mjs` | 观看进度上报看门狗：CDP 旁听 `/mooc-ans/multimedia/log/`，连续 2 次异常即告警（只读，不碰播放） |
| `refresh-boot-url.mjs` | 从已登录账号的浏览器抓当前任务点地址，回写 `boot-url-<账号>.local.txt`（解决「扫码成功却被踢回登录页」的启动地址串号） |
| `auto-inspect.mjs` + `inspect-plan.json` | 自动监察与本机计划（账号、时间窗、修复开关）；报告写到 `报告/自动监察/`（**不进仓库**），`start-inspect-hidden.vbs` 隐藏窗口启动 |
| `monitor/` | 运维监控面板（127.0.0.1:8790，SSE 实时）：`monitor.mjs` 服务、`rules.json` 告警阈值、`public/index.html` 前端 |
| `assets/icons/` | 中继 / 托盘 / 面板图标（512 px PNG 与 ICO 两版）与文档配图 |
| `install.ps1` / `安装.cmd` | 交互安装 |
| `install-silent.ps1` / `静默安装.cmd` | 静默安装（供自动化调用） |
| `使用教程.pdf` / `.md` | 教程 |
| `切换版本（回滚与恢复）.ps1` + `回滚（撤销答题模型功能）.cmd` / `恢复答题模型功能.cmd` | 一键回滚/恢复「答题模型」功能，备份在 `..\backup\2026-11-28-model-switch` |
| `manifest.json` | 机器可读元数据 |
| `校验与说明.md` | SHA256 校验值、为什么杀软会误报 |
| `tests/*.test.mjs` | 单元测试（零框架，`node tests/xxx.test.mjs`）：`face-repush`（重推判定，10 例）、`face-retry`（重试与退避，10 例）、`completion-hybrid`（混合完成判定，11 例）、`video-heal`（视频死链自愈，22 例）、`auto-inspect`（自动监察，6 例） |
| `docs/文件索引.md` | 全部受控文件的用途索引、改名风险、移动前的检查清单 |
| `docs/CHANGELOG.md` | 更新记录（v1.3.0 起，最新在前），从本文件拆出 |
| `docs/教程-定时发布自动化.md` | 定时发布流水线的搭建教程与踩坑复盘（14 章，面向接手的人） |
| `docs/故障速查-启动URL串号.md` | 故障速查：扫码登录成功却被踢回登录页（脱敏版，含 `refresh-boot-url.mjs` 用法） |
| `docs/维护记录-2026-11-26.md` | 当日维护记录：accD 12.2 测验取证（本次不修）、四浏览器脚本同步、fallback 发件槽结论 |
| `mobile-monitor/` | 手机监控方案（**纯文档，未实现**）：`README.md` 已定决策与已知事实、`PLAN.md` 背景、`EXECUTION.md` 执行手册（P0–P5、安全约束、测试与回滚） |
| `scripts/` | 发布自动化：`nightly.ps1`（夜间包装器，忙则顺延）/ `publish.ps1`（生成 `release-pending/` 待批准包）/ `approve-publish.ps1`（人工批准后 commit + SSH push + 轮询 tag）/ `register-task.ps1`（注册 23:00 计划任务）；`gate-rules.json` 门禁规则（**唯一来源**）、`privacy-gate.mjs` 匹配器（CI 与本机共用）、`check-version.mjs` 版本一致性；`notify.ps1` / `setup-mail.ps1` / `mail-cred.ps1` 通知通道（凭证在 DPAPI，不入库）；`setup-deploy-key.ps1` 生成 deploy key；`verify-hashes.mjs` 哈希表自检（`--all` 查漏收、`--update` 就地改写、`--json` 给 CI 与 PowerShell） |
| `.github/workflows/release-gate.yml` | 云端发布闸门：隐私门禁 → 版本一致性 → 单测 → 打 tag / 建 Release |

> 说明：本机调试用的临时探针/看护脚本（CDP 采样、二维码寿命统计等）放在 `.watch/`，已被 `.gitignore` 忽略、**不入库**；`docs/` 里提到 `.watch/*.mjs` 指的就是这些本地脚本，按文中描述可重写。

## 安装

> 源码托管在 GitHub：<https://github.com/OCS-Labs/ocs-ai>（**private 私有仓库**）。仓库内的 `boot-url.txt` / `boot-url-accB.txt` 是**打码后的示例地址**；你自己的课程页 URL 请写进同目录的 `boot-url.local.txt`（主账号）/ `boot-url-accB.local.txt`（第二账号），启动器会优先读它，这两个文件已被 `.gitignore` 忽略——**不需要、也不要改入库的 `.txt`**。

见 `使用教程.pdf`，或让 AI 按本文件「安装」一节的命令执行。

最短路径：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-silent.ps1 -Key "sk-xxxx"
```

**填值时的规矩**：真实值（课程 URL、`config.json` 里的 key 与 webhook）**只写在本地**——课程 URL 写 `boot-url.local.txt` / `boot-url-accB.local.txt`（自动被忽略），配置写 `config.json`（已被忽略）；仓库里的 `boot-url.txt` / `boot-url-accB.txt` 保持 `REPLACE_ME_*` 占位（原因见上面的安全警告）。

## 更新记录

完整更新记录已拆到 [`docs/CHANGELOG.md`](docs/CHANGELOG.md)（v1.3.0 起，最新在前）；最新一版的改动就在该文件开头（标着「（当前）」的那一段，版本号与 `manifest.json` 一致）。

## 许可

- 本仓库自有代码（`server.mjs`、安装脚本、文档）：MIT，见 `LICENSE`；
- 打包的 `OCS-5.6.3-鱼鱼版.user.js`（鱼鱼补丁版 5.6.3）：MIT，Copyright © 2022 enncy（https://github.com/ocsjs/ocsjs）；
- 打包的 `node.exe`：MIT，OpenJS Foundation。

## 声明

自动化操作网课可能违反平台或学校的使用条款，**账号风险与成绩后果由使用者自负**；请勿用于考试、认证等场景。
