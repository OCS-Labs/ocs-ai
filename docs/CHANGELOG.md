# 更新记录

> 本文件于 2026-11-23 从 `README.md` 拆出，内容未改写，仅换了位置：README 只留一段指向本文件的指针。
>
> 版本从新到旧排列；`（当前）` 标记的是仓库 `manifest.json` 里的 version。

### v2.4.2（当前）

**多选误判修复 + 缓存隔离 + 中继兜底**：本地用户脚本 5.9.0 的超星题型判定统一走 `cxQuestionTypeOf`；中继缺题型不再默认单选、缓存键纳入题型与选项、多选只回一个字母时自动逐项复核。

- **用户脚本修复（OCS-5.9.0-鱼鱼版.user.js）**
  - 超星 `workOrExam$1`（考试/作业）与 `chapterTest`（章节测试）的题型判定统一改用 `cxQuestionTypeOf(elements)`：先认 `^type\d+$` 数值码（0 单选 / 1 多选 / 3 判断），再扫 `^typeName\d+$` 中文标签（多选/单选/判断/填空），避免 `elements.type[0]` 读到混入的其它 `type*` 输入或 `typeName` 文本导致多选被判成单选/未知。
  - 兜底 `sweepChoices` 在超星考试/作业页直接退出（交给主流程），并跳过已作答（`input:checked` / `[class*="check_answer"]`）的题框，避免重复请求与误标题型。
- **中继修复（server.mjs）**
  - 缺 `type` 不再兜底 `single`，改兜底 `unknown`，避免未知题型被当单选只回一个字母；
  - 缓存键 `normKey(title, type, options)` 纳入题型 + 选项摘要，题型不同或选项不同的同题不再复用错答案；
  - 新增 `cacheableAnswer(type, answer, optionsSet)`：单选 /^[A-H]$/、多选 /^[A-H]{2,8}$/、判断 对/错/A/B、填空 ≤500、未知需 ≥2 选项且多字母才可缓存；
  - 多选题只回 1 个字母时自动追加一次逐项判断 sys，≥2 字母才采用（multi-single-retry）。
- **配置（本地，不进仓库）**：删除千问供应商，`activeProvider` 清空回落默认 DeepSeek；`answer-mode.json` 由 easy 改 auto。
- 验证：`node --check` 两文件通过；`.scratch/test-cx-type.mjs` 10 用例、`.scratch/test-cache.mjs` 7 用例全过；`verify-hashes` 重算后 rows=112 ok=112 mismatch=0 missing=0。

### v2.4.1

**公测补丁版**：本地用户脚本 5.8.0 修复 7 项已知缺陷（D-01/D-02/D-03 + S-01~S-04），供浏览者验证。仓库可见性转 public。

- **用户脚本修复（OCS-5.8.0-鱼鱼版.user.js）**
  - D-01 视频死链误判：错误弹层判定改为可见性 + `media.error` 硬判据，`clearInterval` 先清再 resolve；
  - D-02 完成率熔断：单次任务 `finish` 失败数超阈值（`MIN_RATE=60`）即抛错停机，不再整批标记完成；
  - D-03 章节测试守卫：识别「(1)(2)…」多小问组合题，命中即停机，不提交错答；
  - S-01 成功归零：`onended` 分支补 `setTab("reload-count", 0)`（6 处）；
  - S-02 观看进度校验：else 分支补 `watchedEnough` 90% 校验（3 处）；
  - S-03 reload 去重：加 `reloadScheduled` 标志防重复 reload（3 处）；
  - S-04 三平台组合题守卫：xnkWork / hikeWork / hikeHomework 三入口统一守卫（4 处）。
- **声明与可见性**：README 顶部警告区补充「本仓库仅作技术分享，使用风险由使用者自行判断」；仓库转 public。
- 验证：`node --check` 通过；`node scripts/verify-hashes.mjs --update` 重算哈希表。
- **更名（2026-12-06）**：用户脚本文件更名为 `OCS-5.9.0-鱼鱼版.user.js`（`@version` 5.9.0），整仓 9 处引用同步（server.mjs / monitor.mjs / manifest.json / README / 校验表 / 两个测试 / 教程）。仓库发布版本号保持 2.4.1 不变；更名后 7 项修复已经 harness 运行时验证通过。

### v2.4.0

**对齐官方基线版**：本地用户脚本 5.6.3 对齐官方包 5.8.0（补齐官方功能、规范化），中继补官方 /api/page-log 端点；账号体系缩减为两账号（default + accB，各对应一个独立 Edge 浏览器）；包体裁剪 21 个无引用文件（134 → 113）。

- **对齐：用户脚本 5.6.3 → 5.8.0（OCS-5.8.0-鱼鱼版.user.js）**
  - 移植官方 5.8.0 相对 5.6.3 的全部差异：isFacePopupShown 探针加 try/catch 与 getBoundingClientRect 存在性检查；新增「选择题兜底 v2」整段（choiceDone / CHOICE_BOX_SEL / looksLikeChoiceBox / choiceBoxes / choiceOptions / isChosen / clickOption / sweepChoices，定时器 8s/3.5s）；新增「鱼鱼页面事件上报」IIFE（/api/page-log，5s flush + beforeunload，GM_xmlhttpRequest 优先、fetch keepalive 兜底）。
  - 本地私有块全部保留：账号维度 RELAY（?account=）等一行未动。官方独有、本地未跟进的差异为零。
  - 验证：node --check 通过；与官方 5.8.0 归一化 diff 仅剩本地账号维度 4 行 + 空行。改名走 scripts/rename-userscript.ps1，9 处引用同步（server.mjs、monitor、manifest、README、校验表、两个测试）。

- **对齐：中继补官方 /api/page-log（server.mjs）**
  - POST 追加页面事件（{at,url,msg}，上限 300），GET 返回最近 120 条；官方脚本的页面事件上报直接落这里，与官方端点语义一致。

- **账号体系缩减为两账号（accounts.json + 文档 + 入口）**
  - accounts.json 只留 default（第一账号主，profile browser-profile-edge）与 accB（第二，profile browser-profile-edge-accB，disableSync）；accC / accD 移除。托盘菜单、监控面板、启动器全部按 accounts.json 动态生成，脚本零改动。
  - 删除 打开浏览器（第三账号）.cmd、打开浏览器（第四账号）.cmd、boot-url-accC.txt、boot-url-accD.txt；保留第二账号入口与切换入口。

- **裁剪：删 21 个无引用文件（134 → 113 受控文件）**
  - mobile-monitor/ 4（纯文档计划未实现）、docs/upstream-pr/ 3（上游 PR 草稿）、docs/ 发布说明-v1.101 / 可上游化改动清单 / 差异对比-本地vs官方5.6.1 / 维护记录-2026-11-26 / 超星弹窗卡死修复-2026-11-25 共 5、issue-人脸识别假阳性.txt 与 技术说明-人脸二维码自动获取.txt（.md 版保留）、题库配置（fetch备用）.txt、assets/icons/preview.png + shell-proof.png（文档配图）。全部无代码引用，原有功能零改动。
  - 未跟踪历史目录（_bak/、release-pending/、scratch/）移出仓库到工作区 archive/，不进包。

- **update.ps1 白名单同步**
  - 去掉失效的 AGENTS.md；补 tray.ps1、open-browser-edge.ps1、ocs-autostart-companion.user.js、report-watch.mjs、auto-inspect.mjs、inspect-plan.json、jcdkz.ps1、model-settings.ps1、share-bank.mjs、refresh-boot-url.mjs、boot-browser.vbs、start-inspect-hidden.vbs、启动（托盘）.cmd、开/关开机自启四件套、回滚三件套、多账号使用说明.md 等 21 项——账号体系与功能变化的程序文件从此随升级送达。accounts.json / config.json 等运行期数据绝不覆盖。
  - 用户脚本仍按 OCS-*.user.js 通配自动覆盖，改名不影响。

- **文档同步**：README 结构表、docs/文件索引.md（分类计数与逐行清单）、校验与说明.md 哈希表（133 → 112 行）、manifest.json files（56 → 55 条）、多账号使用说明.md 改写为两账号版。

- **教程补充（使用教程.md + PDF 重建）**：「想接别的模型」节补 hardModel / vision 两个可选字段说明与 /settings 网页入口；第七节新增「自动档怎么分级、准度怎么调」小节（difficulty 段全字段表）与「手动改 config.json」小节；顺手把脚本名引用 5.5.2 → 5.8.0（两处）。

- **教程二期补充（校对驱动）**：新增「超星要人脸核验？二维码会自己发邮箱」（前提三条件 + tmp/face-img 与 mail.dpapi 存放说明）、「两个账号同时刷？用第二浏览器」（第二浏览器入口表 + 首次配置三件事 + 限制）、监控面板 8790 与漏题清单 /missed 附录条目；修正一节「它不做什么」中「不碰人脸识别」为「不绕过人脸识别（只转发二维码）」。

- 验证：node --check（脚本 + server.mjs）通过；node scripts/verify-hashes.mjs --update 重算哈希表；node --test 跑 tests/ 6 个全绿。是否需重启：是（中继重启加载新 server.mjs；脚本由浏览器下次加载生效）。

### v2.3.3


**自查增强版**：自检不再只说「服务在跑、Key 已加载 → 能用」——它现在会亲自替中继试一次上游，DNS、TCP 443、HTTPS 三层逐段报，连不上时直接给出代理/DNS/时间的具体改法。

- **新增：自检增加「上游连通性」（`check.ps1` 第 3 步）**
  - 现象：中继在跑、Key 已加载、`/health` 正常，自检结论是「能用」；可实际点「测试连接」只回一句 `fetch failed`，OCS 面板里 AI 那一路永远是「答案：无」。上游根本连不上，自检却没有任何一项在测它。
  - 根因：老版第 3 步只 `GET /health`——那只是问中继「你自己觉得怎么样」，它不回「我能不能出去」。真正的断点在传输层（DNS 污染 / 443 被拦 / 代理没生效 / 系统时间偏差导致 TLS 失败），全在这层之外。
  - 做法：① 从 `/health` 取 `upstream`（baseUrl）与 `model`，先做 DNS 解析（列出 A 记录，失败提示换 223.5.5.5 / 119.29.29.29 并查 hosts）；② 裸 TCP 连 443 计时，区分「网络层就断了」与「网络通但应用层失败」；③ 用包内 `node\node.exe` 跑一段内置探针请求 `<baseUrl>/v1/models`——**必须用 Node 而不是 `Invoke-WebRequest`**，因为本机 PowerShell 5.1 的 Schannel 在受限令牌下会对所有 HTTPS 报 `SEC_E_NO_CREDENTIALS`，那是假阴性，而 Node 与中继是同一条网络栈、结论可直接对照；探针判 2xx=通、401/403=域名与 TLS 全通只是 Key 不认、404=baseUrl 多写了 `/v1`；④ 顺带拿响应 `Date` 头比对本地时间，偏差 >5 分钟就告警（这是 `fetch failed` 最隐蔽的一种成因）；⑤ 仅在探针彻底失败（status 0）时才做对照取证——连百度 443 看是不是整机没网、读 HKCU 的 `ProxyEnable`/`ProxyServer` 与环境变量 `HTTPS_PROXY`，若系统配了代理而 Node 没走，给出 `set NODE_USE_ENV_PROXY=1` + `set HTTPS_PROXY=…` 的修法（Node 内置 fetch 默认不读系统代理，浏览器能上网 ≠ Node 能出去）。
  - 顺带修掉两处假阴性/假阳性：**第 4 步**「最近 30 分钟没有来自浏览器的答题请求」原来只匹配日志里的 `answer `，而通用模式 `/v1/chat/completions` 落的是 ` chat ` 行，于是明明在答题也报「没请求」——现在优先读 `/debug/last?all=1`（服务内存里最多 200 条，不受 `usage.log` 滚出影响），退回日志时两类行都统计，并排除自检自己发的那道「1 字节等于多少位？」；**第 5 步** `-Test` 失败时把服务端带回的 `error` 一并打印，不再只剩一句异常消息。
  - 验证：`[Parser]::ParseFile` 无错误；本机中继在跑时第 3 步全绿（DNS 4 条 A 记录、443 47–112ms、Node 探针 200 277–859ms），把中继停掉则第 3 步 Fail「服务没响应」、第 4 步正确退回 `usage.log`；用 `sk-bad-key-for-test` 的副本实测落到「上游可达，但拒绝了这个 Key」的 401 分支而非「连不上」；`-Test` 实跑返回 `B`。
  - 是否需重启：否（只改自检脚本）。但**改了受控文件，需按 `校验与说明.md` 重算哈希并重出包**。

### v2.3.2

**修复版**：「测试连接」失败不再只显示一句 `fetch failed`——真因（`ECONNRESET` / `ENOTFOUND` / `UND_ERR_CONNECT_TIMEOUT` …）落进提示与 `usage.log`，并且瞬时抖动会自动重试一次。

- **修复：「模型设置」测试连接失败信息丢失（`server.mjs` `/settings/test`）**
  - 现象：上游网络一抖，窗口里只剩「❌ 没通 181ms … 原因: fetch failed … 连不上：地址写错、域名不通，或被公司网/校园网拦了」，既看不出是 DNS、TCP 还是 TLS 挂了，也没有任何日志可查——向官方反馈这类问题时拿不出时间戳和错误码。
  - 根因：undici 的 `TypeError` 的 `message` 恒为`fetch failed`，真实原因在 `e.cause`（`code` / `errno` / `syscall` / `host`）；原代码只取 `String(e.message)`、失败分支又不写日志，两头都把信息丢了。
  - 做法：① 新增 `causeOf(e)` 提取 `cause` 字段，失败文案带上真因（如 `fetch failed（ECONNRESET）`），`hintOf` 增加 `ECONNRESET` 分支（旧连接失效/网络抖动 → 重开中继或换网络）；② fetch 失败即写 `usage.log`（`settings/test FAIL #1: 地址 模型 耗时 真因`，重试结果 `#2` / `ok on retry` 一并落盘）；③ 网络层失败自动重试一次再下结论（瞬时抖动自愈，不用人反复点「测试连接」）。
  - 验证：`node --check` 通过；在沙箱副本上把 `baseUrl` 指向不可达地址实测——窗口显示带 `ECONNREFUSED` 真因的提示，`usage.log` 出现 `settings/test FAIL #1`，第二次失败带 `#2`；指向正常上游时行为不变（成功路径与 401/404/429 文案未动）。
  - 是否需重启：是（中继重启才加载新代码；已保存的配置不受影响）。

### v2.3.1

**修复版**：装不上时不再甩一句 .NET 原始异常——先自动清掉 `config.json` 的只读属性，真没权限就单独一个退出码 + 中文三步指引，并且不再误报「服务已启动」、不再弹那个让人误以为服务崩了的黑窗口。

- **修复：`config.json` 写不进去时只说「安装没成功，请把本窗口截图发给打包者」（`install-silent.ps1` / `install.ps1` / `manifest.json`）**
  - 现象：在一台 / 一个目录上装，黑窗口先吐一行 `{"ok":false,…,"reason":"Exception calling \"WriteAllText\" with \"3\" argument(s): \"Access to the path 'D:\\ocs-ai\\config.json' is denied.\""}`，紧接红字「安装没成功，请把本窗口截图发给打包者。」，然后弹出标题 `OCS AI relay - keep this window` 的可见黑窗口，里面服务却正常跑着、只是 `key=MISSING`——用户普遍理解成「服务崩了」，实际是安装脚本连 Key 都没写进去、服务从未被它启动过。
  - 根因：`install-silent.ps1` 的 `[IO.File]::WriteAllText($cfg, …)` 抛 `UnauthorizedAccessException`，写 Key 失败 → 后面建快捷方式、起服务、轮询健康全部跳过 → 上层 `install.ps1` 轮询 `/health` 20 次全空 → 走「[没起来]」分支并弹可见窗口。异常被原样塞进 `reason`，上层只按 `"ok":true` 判成功，不认 `reason`，于是三种完全不同的原因（只读 / 目录没权限 / 杀软拦截）共用一句无信息量的提示。最常见的一种是**从别处拷来的 `config.json` 带只读属性**——`WriteAllText` 对只读文件报的正是 `Access to the path … is denied.`，和「目录没有写权限」一字不差，用户按提示去 `icacls` 授权往往毫无作用。
  - 做法：① `install-silent.ps1` 写文件前先 `Get-Item -Force` 判 `ReadOnly` 属性并就地清除（双保险：属性清不掉仍会落到后面的异常分支）；② 新增退出码 **4 = `access_denied`**，`reason` 写成 `access_denied: <被拒绝的绝对路径>`，路径优先从异常消息里取（可能是 `usage.log` 或快捷方式而非 `config.json`），取不到才退回 `:24` 记下的 `$selfPath`；③ `install.ps1` 解析子进程输出的最后一行 JSON，按 `reason` 的冒号前段分流：`access_denied` 打印「这不是包坏了，是文件权限」+ 路径 + 三步（取消只读 → 换目录到 `D:\OCS-AI` 或「文档」→ 杀软信任区）+ 自查命令 `icacls "<目录>"`（并写明「这条命令也回『拒绝访问』就别折腾权限了，直接换目录」，因为 `icacls` 连目录都打不开时任何授权都是空谈），`bad_key` / `no_key` 各自给出该去哪重新拿 Key；④ 新增 `$skipVisible` / `$installed` 两个状态：装失败时**不再**打印「服务已启动」与托盘提示、**不再**弹可见窗口，改为一句「安装没有完成，照着上面的提示处理完再重跑一次「一键安装.cmd」。」；⑤ `manifest.json` 的 `install.exitCodes` 补 `"4": "access_denied"`，`version` 提到 2.3.1。
  - 验证：`[System.Management.Automation.Language.Parser]::ParseFile` 对两个 `.ps1` 均无错误；在沙箱副本上实测三条路径——把 `config.json` 换成同名目录（必抛 `UnauthorizedAccessException`）→ 输出 `reason":"access_denied: …\\config.json"` 且 `exit=4`，上层打印完整三步指引、不弹可见窗口、不打印托盘提示；给 `config.json` 打 `ReadOnly` 后重跑 → 属性被自动清成 `None`、新 Key 写入成功；故意不填 Key / 填非 `sk-` → 分别命中 `no_key` / `bad_key` 文案。实测期间本机真实实例 `http://127.0.0.1:8787/health` 全程 `ok:true` 未受影响。
  - 是否需重启：否（只影响安装流程本身）。但**改了受控文件，需按 `校验与说明.md` 重算哈希并重出包**，否则老包里还是旧安装器。
### v2.3.0

**功能版**：答题花费可以按账号看了——中继给每次付费调用记 `acc=`，监控面板与 `/health`、`/metrics` 按账号分桶，脚本把浏览器账号带进请求。

- **新增：按账号花费监控（`server.mjs` / `monitor.mjs` / `monitor/public/index.html`）**
  - 做法：`/answer` 按「请求体 `account` > 查询串 `?account=` > 请求头 `x-ocs-account`」取账号（缺省 `default`），付费调用按账号累计次数与花费；`usage.log` 在 tier 段后追加 `acc=<账号>`（默认账号不写，省日志体积）；`RECENT` 与 `/health`、`/metrics` 的 `byAccount` 同步暴露。
  - 面板：`monitor` 重写 `ANS_RE` 解析 `acc=` 段，`/api/snapshot` 与 `/api/answers` 增加 `account` 字段与 `cost.byAccount`（今日/累计次数与花费），面板组件表在中继行下按账号列出今日花费。
  - 脚本：`OCS-5.6.3-鱼鱼版.user.js` 的 `RELAY` 常量改为带 `?account=`（取 `localStorage['ocs-account']`，取不到就不带），GM_xmlhttpRequest 与 fetch 两路都生效。
  - 验证：`node --check` 三个文件全过；探针 `POST /answer?account=accD` 后 `usage.log` 出现 `acc=accD`，`/health` 与 `/metrics` 的 `byAccount.accD` 正确，`/api/snapshot` 的 `cost.byAccount` 聚合出 default(614 次/¥1.45) 与 accD(1 次/¥0.0012)。
  - 是否需重启：是（中继重启才加载新代码；面板刷新页面即生效）。

- **修复：出包漏掉 node\node.exe，安装被误判成「没解压完整」（`install.ps1` / `update.ps1` / 新增 `scripts/make-archive.ps1`）**
  - 现象：解压 v2.2.0 / v2.1.4 的包双击「一键安装」，黑窗口立刻红字 `[错误] 缺少文件：node\node.exe` +「请把整个压缩包解压成文件夹（不要只解一个文件），再运行」，回车即退（exit 1），装不上。
  - 根因：出包走的是 `git archive`（`docs-内部/v2.2.0-更新说明-对外.md:190` 记的命令），而 `.gitignore:11` 忽略 `node/`，所以包天然不含运行时；`install.ps1:17` 又把 `node\node.exe` 列进必需项，缺了就套「没解压完整」的文案，把包的问题说成用户的问题。实测 `release/ocs-ai-v2.2.0.zip` 147 条 entry 只缺 `node/node.exe`。同轮还发现 GitHub Release v2.2.0 的 assets 为空，收包人只能下源码 zip，同样是 git 树 → 必踩。
  - 做法：`install.ps1` 必需项去掉 `node\node.exe`，改为「包内 `node\node.exe` → 系统 `node` → 都没有才报错」（:29-47），报错文案分「下的是源码包 / 解压不全 / 临时装 Node」三种；`update.ps1:114` 直接拉起前先解析 Node，都没有时给红字提示而不是静默失败；新增 `scripts/make-archive.ps1`：`git archive` 后注入 `node\node.exe`，复核 6 个必需文件齐全、拒绝 `config.json` / `usage.log` / `*.local.txt` / `browser-profile*` 进包，最后打印大小与 SHA256（`-Out` / `-Ref` / `-NodeExe` 可覆盖）。
  - 验证：三个 `.ps1` 过 `[System.Management.Automation.Language.Parser]::ParseFile`；把 `node\` 挪走跑 `install.ps1`，走系统 node 分支并打印 `[提示] … D:\Programs\nodejs\node.exe`，喂假 key 停在 key 校验；PATH 里去掉 node 再跑，打印三条可操作指引后 exit 1；新脚本出的包 149 条 entry / 37,177,931 字节，`Expand-Archive` 解压后中文名正常、`node.exe --version` = v24.21.0。
  - 文档：`docs/文件索引.md` 受控文件 133 → 134、发布自动化 15 → 16、哈希表 132 → 133 行；`校验与说明.md` 补 1 行并重算本轮改动条目。
  - 是否需重启：否（只影响下一次出包与安装）。

- **安装收尾把「浏览器侧两步」讲清楚（`install.ps1` / `server.mjs`）**
  - 现象：安装脚本跑完只打印「打开安装页点安装」，新用户不知道还得先装篡改猴、再开「开发者模式 + 允许用户脚本」；没装篡改猴时打开 `/ocs.user.js` 只会看到一整屏源码或被下载成 `.js`，容易误判成装坏了。
  - 做法：`install.ps1` 在「服务已启动」之后打印三行清单（① 装篡改猴 ② 开开发者模式 + 允许用户脚本 ③ 再回来点安装，并写明「打开后变成下载 .js 就是这两步没做」），并点明为什么脚本代劳不了（浏览器不允许程序静默装扩展）；`server.mjs` 的 `/ocs.user.js` 响应在元数据块 `// ==/UserScript==` 之后插入同义注释，直接打开该地址时第一眼就能看到该做什么，篡改猴仍能正常识别元数据。
  - 验证：`node --check server.mjs` 与 `install.ps1` 语法解析均通过；临时实例（`config.json` 里 `port: 8799`）跑起来后 `curl /ocs.user.js`，第 69 行起为插入的提示、`content-length` 相应变大，元数据块与主体未受影响。
  - 顺带：收尾那句「托盘图标在右下角」改成按模式区分——保守模式（`-Mode conservative`）本来就没有托盘，只有桌面「AI 答题中继」快捷方式 + 可见窗口，原来那句会让人以为托盘丢了；现在保守模式下直接说明「关掉黑窗口就停服务」，并给出「想要托盘就双击安装目录里的 `启动（托盘）.cmd`」。
  - 是否需重启：是（中继重启才加载新代码；只影响安装流程与 `/ocs.user.js` 页面）。

### v2.2.0

**功能版**：把「用哪个模型答题」从托盘窗口搬到了学习通页面右下角——三档（省 / 自动 / 准）随时切，供应商也能就地切换；中继配套做难度分级、多供应商路由与成本闸门。另修掉托盘「模型设置」点供应商下拉必闪退的老 bug。不改安装流程、不改题库格式。

- **新增：页面右下角「答题模型」浮窗（`ocs-autostart-companion.user.js` 1.1.0 → 1.4.0）**
  - 现象：换模型要「托盘 → 模型设置 → 保存 → 等中继重启」，一次半分钟；临时想「这题值不值得用强模型」根本来不及，只能全按默认档跑。
  - 做法：伴生脚本加一个可拖动的浮窗。三个档位按钮（省 / 自动 / 准）对应中继的 `easy` / `auto` / `hard`；右侧下拉列出已启用供应商（选项来自 `GET /mode`，点一下 `POST /mode` 即时生效）；15 秒轮询同步状态，中继没连上或版本过旧时按钮变红并给出原因（中继未连接 / 中继版本过旧）。双击标题栏复位位置、点「–」收起、齿轮跳中继 `/settings`，篡改猴菜单里也能整体隐藏。只在外层页面绘制（`window.top === window`），iframe 里不重复画；刷新页面后按 `answer-mode.json` 恢复上次选择。脚本头部新增 `GM_xmlhttpRequest` 与 `@connect 127.0.0.1 / localhost`，避免跨域与授权弹窗。
  - 验证：`node --check` 通过；中继侧 `GET /mode` 返回三档与供应商列表、`POST /mode` 改变档位后 `/health` 的 `mode.current` 同步；浮窗在真实课程页完成拖动、收起、切档、切供应商。
  - 是否需重启：否（篡改猴里重载脚本即生效）。但中继必须是 2.2.0+，旧中继上浮窗只显示「中继版本过旧」。

- **新增：中继难度分级 + 多供应商路由（`server.mjs`）**
  - 做法：新增 `classifyDifficulty({type,title,options,images,allowImages})` 按题型、题干长度、选项数与是否带图判 `easy` / `hard`（图片题只有该供应商勾了「能看图片」才允许升级）；`DIFF` 配置块给 `easyMaxTokens` / `hardMaxTokens` / `retryMaxTokens` 与一致性投票开关，`BUDGET` / `SECURITY` 块管成本与输入上限。供应商层新增 `providerList()` / `defaultLine()` / `fromProvider()` / `activeProvider(nameOverride)`：`undefined` 跟随 `config.activeProvider`、空串走默认线路、具体名字按名字取（名字不存在时依次回落到 activeProvider → 第一个启用的供应商 → 默认线路）。运行期状态 `RUNTIME = { mode, provider }` 落 `answer-mode.json`，重启后保留。
  - 接口：新增 `GET /mode`（档位 + 供应商 + 各自模型）、`POST /mode`（接受 `mode` 和/或 `provider`，供应商不在配置里返回 400）、`GET /providers`（脱敏快照，`apiKey` 只输出 `keyConfigured`）；`/health` 与 `/metrics` 增加 `provider` / `providerSelected` / `providerSource` / `features.providers`，便于面板与浮窗判断版本。
  - 验证：`node --check server.mjs` 通过；全量单测 6/6、11/11、24/24、10/10、10/10、22/22 全绿（本轮功能未新增用例文件）；本机实测 `/health` 的 `features.providers=true`、`mode.current=auto`、`answerModel=deepseek-flash`、`hardModel=deepseek-v4-pro`，`GET /mode` 返回 `auto / easy / hard`。
  - 是否需重启：是（中继启动时才读 `manifest.json`，重启后 `/health` 才显示 2.2.0）。

- **修：托盘「模型设置」点供应商下拉即闪退（`tray.ps1`）**
  - 现象：打开模型设置、点「供应商」下拉，托盘图标直接消失，进程退出且没有报错窗口。
  - 根因：`SelectedIndexChanged` 回调里重新执行 `$load`，`$load` 又清空并重建列表，`Items.Clear()` 再次触发该事件——无限递归到栈溢出（`StackOverflowException` 在 .NET 里无法捕获，进程静默退出）。
  - 做法：加 `$script:suppress` 重入闸，重填列表期间不响应选中变化，`try/finally` 保证闸门一定复位；顺带在每家供应商的表单里补上「强模型（准档）」与「能看图片」两项，并加一行只读的「默认线路」提示。
  - 验证：本机反复点下拉、切换供应商、保存后重启中继，托盘存活且配置落盘正确。
  - 是否需重启：是（`启动（托盘）.cmd` 重开托盘）。

- **新增：回滚三件套（一键退回功能之前）**
  - `回滚（撤销答题模型功能）.cmd` / `恢复答题模型功能.cmd` 两个双击入口，转调 `切换版本（回滚与恢复）.ps1`，在 `..\backup\2026-11-28-model-switch` 下的 `*.orig`（加功能之前）与 `*.new`（本版）之间互切，切换前把当前文件另存到 `last-before-switch\`，切完自动重启中继并回读 `/health`、`/mode` 报状态；`-Here` / `-Port` / `-SkipRestart` 供自测（可在 8821 端口演练，不打扰正式实例）。
  - 验证：切换逻辑按备份目录 `说明.md` 的演练步骤在 8821 端口做过双向切换（`*.orig` 档下 `/mode` 404 并提示「旧版服务」，`*.new` 档下返回三档）；本次推送前把 `*.new` 刷新为当前工作区版本并重算 `SHA256.txt`，`*.orig`（加功能之前的版本）保持不动。
  - 是否需重启：否（脚本自己会重启）。

- **仓库卫生与文档**
  - `.gitignore` 增加 `/answer-mode.json`（浮标档位/线路）与 `/cache.json`（题目→答案缓存，含课程题干），两者都是运行期数据，不随仓库分发；`manifest.json` 的 `files` 补 5 条（浮窗脚本、回滚总控、两个双击入口、运行期 `answer-mode.json`）。
  - `使用教程.md` 新增两节：「想在页面上随时切答题模型？用右下角浮标」（三档含义、红点原因、拖动/收起/菜单、约 0.002 与 0.01 元/题的成本差）与「万一想退回去（回滚，三重保险）」（关脚本 / 双击回滚 / 双击恢复，并给出 `git checkout` 兜底）；文中脚本版本号同步为 1.4.0。
  - `docs/文件索引.md` 受控文件 130 → 133、哈希表 129 → 132 行；`校验与说明.md` 补 3 行并重算本轮改动条目。
  - `使用教程.pdf` 按新的 `使用教程.md` 重出（pandoc 3.14 + 无头 Chrome，17 页 / 1.26 MB）：表格改用固定布局并按首末列给宽度，避免长 URL 把「填什么／例子」两列挤成单字或横向溢出；`docs/文件索引.md` 的页数与体积同步更新。
  - 是否需重启：否。

### v2.1.4（历史）

**工具版**：把审查时临时写的哈希校验脚本固化成仓库工具，让「哈希表与磁盘是否一致」随时可自证。发布链路、用户脚本、中继行为零改动。

- **新增 `scripts/verify-hashes.mjs`（零依赖，145 行）**
  - 现象：每轮改文档 / 测试 / 脚本之后都要临时写一段 11 行的 node 脚本核对哈希表。上一轮（v2.1.3）正是靠它查出 7 行哈希失效，并发现 `scripts/rename-userscript.ps1` 漏收；临时脚本用完就扔在 `testdir/`，下次再从零写。
  - 做法：解析 `校验与说明.md` 里的 64 位哈希行 → 逐行 `sha256` 比对 → 分 `ok` / `MISMATCH`（表里与磁盘不符）/ `MISSING`（表里有、磁盘上没有）三类；`--all` 再用 `git ls-files` 找「仓库里有、表里没有」的漏收文件（取不到 git 时降级为只查表，不把整次自检判成故障）；`--update` 把 MISMATCH 行在表里就地改写（配 `--dry-run` 只打印）；`--json` 输出单行机器可读结果（CI / PowerShell 用）；`--quiet` 只在失败时出声。
  - 退出码：0 一致 / 1 有不一致或缺失 / 2 自身故障（找不到表格、表格格式变了）。
  - 验证：新脚本先在既有仓库上跑出 `rows=128 ok=128 mismatch=0 missing=0`（与 v2.1.3 提交前的人工核对结果一致，说明逻辑等价）；再把自身哈希写进表后复跑 `rows=129 ok=129`；`--all` 在受限环境里因 `spawnSync git EPERM` 正确降级为一条警告 + exit 0，没有误判为故障。
  - 未做（有意）：没有把自检接进 `.github/workflows/release-gate.yml`——CI 里多一步会因为「改文件忘同步哈希」直接把发布卡住，先把工具养稳、观察几轮再决定是否上闸。
  - 同批修掉的仓库卫生问题：`git archive` / 全新克隆出来的字节与哈希表对不上两份文件——`face.html` / `monitor/public/index.html` 没有显式行尾规则（`text=auto` + `core.autocrlf=true` 导出成 CRLF，工作区是 LF），`scripts/rename-userscript.ps1` 受 `*.ps1 eol=crlf` 约束、工作区却是 LF。处理：`.gitattributes` 增加 `*.html text eol=lf`，工作区的 `rename-userscript.ps1` 改回 CRLF，哈希表据此重算。现在「解压发布包 → 跑 `verify-hashes`」能直接自证与仓库一致。
  - 是否需重启：否。

### v2.1.3

**功能版**：人脸二维码送达邮件时，把弹窗那一刻的视频进度一起发出去——章节、已看/总时长、播放状态、采集时间。只改送达链路，不改配置格式、不改启动入口。

- **打包：用户脚本改名对齐 `@version`（5.6.1 → 5.6.3）**
  - 现象：文件内 `@version 5.6.3`，文件名还叫 `OCS-5.6.1-鱼鱼版.user.js`，邮件与监控里两个号并存，容易误判「装的是旧脚本」。
  - 做法：新增 `scripts/rename-userscript.ps1`，按 `@version` 推导新名 → 改 9 处引用（`server.mjs` 兜底名与版本常量、`monitor/monitor.mjs` 兜底名与版本、`manifest.json` files/安装项、`README.md`×2、`校验与说明.md` 哈希表、两个测试默认路径）→ `Rename-Item` → `node --check` ×3 + manifest 解析 + 打印新 sha256。支持 `-DryRun`、`-NewName`，拒绝版本号倒退。
  - 验证：脚本在仓库拷贝上端到端跑通后，正式执行 moved + 9 edits；中继 `resolveUserscript()` 每次请求重扫目录，**无需重启**即生效（实测 `GET /ocs.user.js` 200 / 1063986 B / `@version 5.6.3`，sha256 与哈希表一致）；文件名与版本号两处从此对齐。
  - 是否需重启：否。

- **新增：二维码邮件正文带「弹人脸识别时的视频进度」**
  - 现象：二维码邮件只有账号和弹窗时间，收到后不知道对应哪节课、看到哪里，回查要开浏览器对时间。
  - 采集：`face.mjs` 新增 `collectVideoProgress(port)`，通过 CDP 在顶层页递归 iframe（≤3 层，逐层 `try/catch` 跳过跨域）找 `duration>0.5` 的 `<video>`，同时读 `.posCatalog_select.posCatalog_active` 的章节号与章节名（`innerText` 会夹带尾部待完成数，改为取 `.posCatalog_name` 去掉 `.posCatalog_sbar` 后的文本）；整段 4 秒超时，失败不影响取码与送达。
  - 渲染：`server.mjs` 新增 `fmtFaceClock` / `formatFaceProgress` / `faceProgressHtml`，在二维码图片下方渲染「章节：11.4 《孙子兵法》内容 / 进度：15:31 / 23:51（65%）/ 状态：播放中 / 采集时间：…」；没有可读视频时明确写「未采集到视频进度（页面上没有可读的 video 元素）」。百分比夹到 0–100，时长未知时不伪造 `00:00`。
  - 自动链路：同一弹窗会话只在第一次被看到时采集，重推沿用同一份进度；断档超过 5 分钟按新一次弹窗重新采集（新一次没采到就记空，不沿用上一段进度）；缓存随补推记录一起按 2 小时清理。手动 `/api/face/capture` 直接使用本次采集结果，并在响应里返回 `progress`。
  - 范围：只改邮件正文；钉钉/企微/飞书等渠道文案未动。
  - 验证：新增 `tests/face-progress.test.mjs` 24 用例（时钟格式、进度拼接、暂停/播完、时长未知、百分比越界、无视频、章节名 XSS 转义）；`node --check` 通过；全量测试 6/6、11/11、24/24、10/10、10/10、22/22 全绿；CDP 只读实测两个账号（9224：11.4《孙子兵法》内容 15:31/23:51 播放中；9225：12.13 毛泽东军事思想的历史地位与现实意义 7:00/11:03 播放中）。未实发邮件，邮件 HTML 由单测与真实采集数据核对。
  - 是否需重启：是（中继在启动时读 manifest 与代码；本次已由托盘看护自动拉起，重启后 `/health` 正常）。

### v2.1.2（历史）

**文档版**：把「浏览器窗口起来后又自己消失」这一次性踩过的坑写成速查文档，并修正两处文档口径。不改代码、不改配置、不改启动入口。

- **新增 `docs/故障速查-浏览器窗口起来后又消失.md`**
  - 现象：启动器报「调试端口 922x 已就绪（2 秒后复验仍在线）」，窗口也确实弹出来，但过一两分钟整批消失，`9222–9225` 全连不上，`browser-profile-*` 的 `msedge.exe` 一个不剩；**事件日志里没有 Application Error / WER**。
  - 根因：Windows 作业对象（Job Object）的 kill-on-close 语义——启动浏览器的进程处在某个很快结束的进程树里（一次性脚本、自动化工具的临时执行环境、被关掉的终端），父进程退出时 Edge 被一起结束。没有崩溃日志正是「被结束」而非「崩溃」的判据。
  - 文档内容：现象、根因、三种正确启动方式（双击 `.cmd` 启动器 / 常驻 cmd 窗口 / 计划任务批量拉起）、五步排查顺序、两条附带经验（用 `/json/version` 而不是「有没有窗口」当判据；批量清理按 `user-data-dir` 精确筛，不要 `taskkill /IM msedge.exe /F` 一刀切）。
  - 验证：本次按文档第 3 种方式（计划任务）拉起四个账号，启动器退出 1 分钟后四个端口仍在线、`user-data-dir=*browser-profile` 进程 43 个。
  - 是否需重启：否。
- **文档口径修正**
  - `docs/文件索引.md`：受控文件 126 → 127，文档类 22 → 23，补新增速查文档一行与本次变更记录。
  - `校验与说明.md`：SHA256 表补新增文档一行并重算本轮改动过的条目。
  - `README.md`：版本指针同步为 v2.1.2。
  - 是否需重启：否（仅版本号变化，重启中继后 `/health` 才显示 2.1.2）。

### v2.1.1（历史）

**补丁版**：修两处会让团队协作出错的地方（解压扩展目录会被夜间发布打包、扩展路径写死本机绝对路径），补入启动 URL 串号的排查文档，并把旧目录遗留的改动与两个新文件并入。不改配置格式、不改启动入口。

- **修：`ext/` 解压扩展目录会被夜间发布打包**
  - 现象：`ext/tampermonkey-5.5.1/`（85 文件 / 5.4 MB）是未跟踪文件，`git check-ignore` 不命中，`scripts/publish.ps1` 用 `git ls-files -o --exclude-standard` 采集未跟踪文件时会把它整包打进待批准包。
  - 根因：`.gitignore` 覆盖了 profile、日志、备份目录，但没有覆盖 `ext/`；而且该目录里的第三方文件（`vendor/eslint/eslint.js`、`vendor/jsdiff/diff.js`）含作者邮箱，首次打包会被 L2 规则 `…@(qq|163|126|sina|gmail|outlook|foxmail).com` 命中，`publish.ps1` 直接以退出码 2 拒绝出包。
  - 修法：`.gitignore` 锚定根目录新增 `/ext/`（只忽略仓库根的 ext，不影响将来 `docs/ext/` 之类路径），并在注释里写明原因。
  - 验证：`git check-ignore -v ext/tampermonkey-5.5.1/manifest.json` 命中 `.gitignore` 新增行；`git status` 不再出现 `ext/`；本次门禁在 0 命中下放行（日志见待批准包 `gate.log`）。
  - 是否需重启：否。
- **修：`accounts.json` 的 `loadExtension` 写死本机绝对路径**
  - 现象：accB 的配置写成某个本机绝对路径（`<仓库根>\\ext\\tampermonkey-5.5.1`），`accounts.json` 是受控文件，会随仓库同步给其他成员；换成别人的机器或换目录后，Edge 收到一个不存在的 `--load-extension` 路径，**静默不加载扩展**，现象与「没装篡改猴」完全一样。
  - 根因：`open-browser-edge.ps1` 原样读取并传给 Edge，没有做相对路径解析，也没有检查目录是否存在。
  - 修法：配置改存仓库相对路径 `ext/tampermonkey-5.5.1`；启动器用 `$here`（脚本所在目录）拼接相对路径，目录不存在时打黄字警告并**跳过该参数**，绝不把坏路径交给 Edge。
  - 验证：`accounts.json` 回读为相对路径；`open-browser-edge.ps1` 过 PowerShell 5.1 语法解析；`-DryRun` 下 accB 命令行为 `--load-extension=<仓库根>\ext\tampermonkey-5.5.1`；把目录临时改名后命令行里不再出现该参数并打印警告。
  - 是否需重启：否（下次启动该账号浏览器时生效）。
- **并入旧目录（v1.101 线）遗留的未提交改动**
  - `auto-inspect.mjs`：课程 URL 改为**按账号隔离**（新增 `readBootUrl()`，顺序「本账号 `boot-url-<id>.local.txt` → `accounts.json` 的 `url` → 全局 `boot-url.local.txt` 兜底」）；`brush` 预案的 precheck 加 `brush.accounts` 白名单；`navigate` 预案新增「该账号视频正在播放则不导航」判断。
  - `docs/超星弹窗卡死修复-2026-11-25.md`：补「六、v2 修订」——把触发条件收紧为「真实可见门禁」、刷新二维码改走 `getQRCodeURLShow1()`、关闭改为静默 20 分钟、删掉 `GM_notification` 与门禁消失后自动 reload（reload 会把播放进度清零）。
  - `inspect-plan.json`：**保留仓库里的模板值**，不搬旧目录那次实跑参数（时间窗、`tickSec 30`、`allowMedium true` 都是一次性现场状态，入库会把「本机跑过什么」写成默认计划）。
- **新增文件（3 个）**
  - `refresh-boot-url.mjs`（78 行）：`node refresh-boot-url.mjs <账号id> [--print]`，走该账号 CDP 端口取当前任务点地址，回写 `boot-url-<id>.local.txt`。
  - `docs/故障速查-启动URL串号.md`：把「扫码登录成功却被踢回登录页」的判定链、修法与排查口诀写成可复用速查（姓名、UID、课程 id 等可定位取值全部移除）。
  - `docs/维护记录-2026-11-26.md`：当日维护记录（accD 12.2 测验取证、四浏览器脚本同步、fallback 发件槽结论），入库前把真实 QQ 邮箱替换为占位符、课程与答卷 ID 也改为占位符。
- **索引与哈希**：受控文件 123 → 126；`docs/文件索引.md` 分类计数与新增行同步（后台脚本 20 → 21、文档 20 → 22）；`校验与说明.md` 的 SHA256 表 122 → 125 行。
- **审核后修复（提交前独立审核发现，均在本版内修）**
  - `auto-inspect.mjs` 的 `readBootUrl()` 曾只读文件首行：`boot-url*.local.txt` 首行都是 `#` 注释，导致任何自动刷课都报「没有可用课程 URL」；改为跳过注释与空行、取首个 `http(s)` 行。
  - `browser-launch` 预案的 `brush.accounts` 判断与「留空=全部账号」的既有约定相反（空数组会变成全部跳过）；改为「留空即全部、非空才是白名单」。
  - `brushAccount()` 的「已在播放则观察 20 秒」在无法确认进度推进时仍会落回导航、把正在播的视频打断；改为跳过导航、记录原因交人工。
  - 监察报告的刷课章节曾写死一条 accD 的现场描述（任何账号都会印出来）；改为按实际刷课记录生成，不带账号与时间。
  - `docs/维护记录-2026-11-26.md` 里的课程/答卷/作业 ID 与本机绝对路径全部替换为占位符；`docs/故障速查-启动URL串号.md` 修正「auto-inspect 已按账号隔离」的过度声明，并注明原始记录留在旧仓归档、不随本仓发布。
- **已知缺口**：跨大章节跳转（7.11 → 8.1）仍未修，等第八章末现场取证；`open-browser-edge.ps1` 的 R1–R4（`Find-Browser` 回退 chrome 时枚举恒空、WMI 被拒静默、边界类含反斜杠、路径拼写敏感）单开一版；`mobile-monitor/` 仍只有计划；本机 `ext/tampermonkey-5.5.1` 需各机器自备。

### v2.1.0（历史）

**次版本**：把旧目录的 v1.101 线合并进组织仓——补齐用户脚本的弹窗守卫与人脸兜底、视频死链自愈、自动监察与监控面板源码，并重算索引与哈希表。不改配置格式、不改启动入口，老 `config.json` 直接可用。

- **两仓合并（旧目录 v1.101 → `OCS-Labs/ocs-ai`）**
  - 背景：11-24 迁到新目录后，旧目录仍在继续开发（弹窗卡死修复、死链自愈、自动监察、面板图标等 30 余个文件），两边分叉；新仓停在 v2.0.1。
  - 做法：旧仓先冻结成快照提交（`wip: v1.101 线冻结快照`），只把 122 个受控文件作为**独立提交** `upstream/v1.101` 拉进新仓，**不继承旧仓历史**（旧历史里有早期个人邮箱记录）；再在 `merge/v2.1.0` 上逐文件合并。
  - 取旧仓：用户脚本（+541/−2 行）、`server.mjs`（+381/−33）、`face.mjs`、`monitor/monitor.mjs`、`open-browser-edge.ps1`、`jcdkz.ps1`、`update.ps1`、`monitor/public/index.html`，另加 17 个新增文件（`auto-inspect.mjs`、`report-watch.mjs`、两个新单测、`assets/icons/` 8 个、`inspect-plan.json`、`start-inspect-hidden.vbs`、两篇复盘文档、`mobile-monitor/TASK-REPORT.md`）。
  - 保留新仓：隐私门禁规则与 CI、`LICENSE`、`README.md`、`approve-publish.ps1`、`setup-deploy-key.ps1`、`scripts/notify.ps1`（`$script:RepoSlug` 指向 OCS-Labs）、`face.html`、`mobile-monitor/PLAN.md`。
  - 排除：3 篇内部记录（项目记忆、接续说明、发布自动化计划）与 `报告/` 7 份，不进组织仓。
  - 验证：33 个文件、+3378/−91，受控 105 → 123；8 个 `.mjs` 过 `node --check`；5 组单测全过（`face-repush` 10/10、`face-retry` 10/10、`completion-hybrid` 11/11、`video-heal` 22/22、`auto-inspect` 6/6）；21 个 `.ps1` 全部通过 PowerShell 5.1 语法解析；`git ls-files` 里 `报告/`、`docs/项目记忆*`、`docs/接续说明*` 命中 0。
- **弹窗守卫 + 人脸识别兜底（用户脚本 +541 行）**
  - 现象：超星把「人脸采集」弹窗结构常驻在 DOM 里（弹窗收起后 `src` 属性不清空），旧逻辑只看 `src` 有值，于是「没弹窗」被报成「检测到人脸」，脚本永远卡在等待里；另有遮挡弹窗挡住任务点导致点不动。
  - 修法：新增 `isFacePopupShown()`（沿祖先链查 `display:none`/`visibility:hidden`/`opacity:0`，并要求 `getBoundingClientRect()` 宽高 > 10）与 `isFaceMaskShown()`；`hasFaceRecognition()` 改为「`src` 有值 **且** 弹窗可见」；跳转/点击前先清可见遮挡层。
  - 验证：脚本内埋版本探针 `document.documentElement.dataset.ocsFacePatch`，课程页控制台可读到当前生效版本；文件 sha256 与旧仓一致（逐字节相同），单测不受影响。
- **视频死链自愈**：签名 `at_` 约 40 分钟过期后视频 403、OCS 原地死循环。加三类死链判定 + 四档兜底（`getTeacherAjax` → 注入 page world → 点 `#cur<chapterId>` → 跨域 `postMessage`），90 秒冷却、单页最多 4 次、人脸弹窗可见时跳过；`tests/video-heal.test.mjs` 22 例覆盖现场判定/冷却/避让/注入代跑。
- **观看进度看门狗与自动监察**：`report-watch.mjs` 旁听 `/mooc-ans/multimedia/log/` 响应，连续 2 次非 200 或缺 `isPassed` 即告警（只读，不碰播放）；`auto-inspect.mjs` 按 `inspect-plan.json` 用 CDP 巡检各账号（默认 `enabled:false`，只巡检不改动）。
- **监察产物不进仓库（纵深防御）**：`.gitignore` 加锚定根目录的 `/报告/`、`/report-watch.json*`；门禁规则 `scripts/gate-rules.json` 的 L1 同步加这两条——即使 `.gitignore` 哪天失效，隐私门禁也会在推送前拦下。
- **隐私门禁误报修正（结构豁免）**
  - 现象：本版打包时门禁把 `校验与说明.md` 里新增的一行哈希判成手机号（64 位十六进制里恰好有一段符合手机号形状的连续数字），退出码 1 直接把发布拦下。
  - 根因：手机号规则要求「非数字 + `1[3-9]` + 9 位数字 + 非数字」，而 64 位十六进制哈希里几乎必然出现这种 11 位连续数字片段；校验表却是本机重算的可信产物。
  - 修法：`scripts/gate-rules.json` 新增 `structuralExemptions`（整行匹配 `^[0-9A-F]{64}  \S+$`），`scripts/privacy-gate.mjs` 在 L2 扫描前跳过这类行并打印跳过条数；其余规则一字未动。
  - 验证：同一批改动重跑门禁通过；正样本仍全部命中（`ghp_` 令牌、`sk-` 密钥、真实格式手机号、QQ 邮箱、`_uid=`），哈希行不再误报。
- **`scripts/publish.ps1` 活跃度判据修正**
  - 现象：23:00 夜间任务在**没人用电脑**时也判「本机正在使用」，连续 4 次顺延到 01:00 后放弃。
  - 根因：判据把 `monitor/history.jsonl` 的**文件修改时间**当活跃信号，而该文件每 60 秒就被监控面板写一条巡检样本——「最近被写过」永远成立；另三条被检查的日志在新目录根本不存在。
  - 修法：改读最后一条样本的**内容**——`browserRunning > 0` 或 `scriptActive > 0` 且样本不超过 300 秒才算忙；文件缺失、为空、样本过期一律忽略该判据。
  - 验证：实跑一次夜间段，输出「1/6 空闲，继续」，13 个文件 / 等待扫 1322 行 / 门禁 0 命中并生成待批准包。
- **`scripts/approve-publish.ps1` 加固**：①`origin` 必须是 `git@`/`ssh://`，否则直接退出——防退回 HTTPS 借用 gh 的全权 token；②推送失败可重跑（工作区干净且最新提交是 `release: <tag>` 时跳过 commit 直接重推）；③通知改「探 tag 判结果」（PAT 没有 Actions 权限，读 run 恒 403）。
- **文档**：`docs/文件索引.md` 整体重算（受控文件 92 → 123、哈希表 91 → 122 行、`manifest.json` files 48 → 51 条，新增「发布自动化」类目，删掉 9 行已排除项）；`docs/教程-定时发布自动化.md` 补第 14 章（仓库搬到组织后又踩的 8 个坑）；`docs/校验与说明.md` 的 SHA256 表按合并后的文件重算；README「结构」表补监察/面板/图标/发布脚本行，版本指针改 v2.1.0。

**是否需重启**：是（`server.mjs`、`face.mjs`、`monitor/monitor.mjs` 都有改动；重启后 `/health` 才报 2.1.0）。

**已知缺口**：

- 跨大章节跳转（7.11 播完停在「已完成当前所有任务点」，不自动进 8.1）**未修**：需要第八章末现场用 CDP 取证真实类名后再改，不猜选择器。章内跳转（8.1→8.2）正常。
- 启动器与监察的 4 项遗留单开一版修：R1 进程枚举硬编码 `msedge.exe`（只装 Chrome 的机器枚举恒为空）、R2 WMI 被拒时静默返回空、R3 边界正则含反斜杠的理论误判、R4 路径拼写敏感（正斜杠 / 8.3 短名 / 另一份仓库副本）。
- `mobile-monitor` 只有计划与执行手册，运行代码未实现：P1 需要以本版本为基线（它要改 `monitor/monitor.mjs`）。
- 旧目录 `D:\OCS-AI答题包` 仅保留作回滚，尚未归档改名。
### v2.0.1（历史）

**小版本（补丁）**：只把旧目录里尚未提交的功能改动追平进新仓，不改既有接口、配置格式和启动方式，老 `config.json` 不用动。

- **追平邮件通道与局域网直连图（`server.mjs` / `face.html` / `mailer.mjs` / `scripts/setup-mail.ps1` / `scripts/notify.ps1` / `scripts/mail-cred.ps1`）**
  - 现象：v2.0.0 只搬了已提交的内容，旧目录里 16:13 之后还在工作树里的一批改动没跟过来。用新目录启动会缺三样：人脸二维码的「QQ 邮箱」渠道、主/兜底两个发件箱自动切换、局域网直连图（手机在同一 WiFi 直接看图，不用图床）。
  - 根因：迁移只搬 `HEAD` 能看到的文件；这批改动分散在 6 个文件里，其中 2 个是全新文件，靠一次 `git add` 带不过来。
  - 修法：按字节拷入（保留 BOM/CRLF），只做两处必要改动——`scripts/notify.ps1` 里 `$script:RepoSlug` 在旧目录被写回过迁移前的个人仓库地址，改回 `OCS-Labs/ocs-ai`；`face.html` 有一句注释指向未纳入新仓的 `docs/项目记忆`（§26），换成等价的可执行命令 `scripts\setup-mail.ps1 -Slot fallback`。
  - 验证：`node scripts/check-version.mjs --json` 得 `2.0.1 / v2.0.1`；三个单测全过（`face-repush` 10/10、`face-retry` 10/10、`completion-hybrid` 11/11）；隐私门禁扫 15 个改动文件、28037 行待扫，L1/L2 均 0 命中。
- **网课脚本 5.5.2 → 5.6.1**：`OCS-5.6.1-鱼鱼版.user.js` 覆盖 `OCS-5.5.2-鱼鱼版.user.js`（后者删除）；`server.mjs` 的兜底文件名同步指向 5.6.1；`LICENSE` 第三方声明同步改名。脚本本体 MIT、作者 enncy，隐私门禁 0 命中。
- **补测试** `tests/completion-hybrid.test.mjs`：v2.0.0 漏搬的第三个单测。顺带把云端 `test` 步骤从只跑 `face-repush` 改成跑 `tests/*.test.mjs`（三个都跑），否则新增的两个测试永远不会在 CI 里被执行。
- **`.gitignore` 补两条**：`tmp/`（`tmp/face-img/` 里是**确实可用的二维码图片**，入库等于把核验通道泄出去）、`undefined/`（缺参数时误建的字面量目录，里面是上游请求报文）。
- **文档**：README「结构」表补 `mailer.mjs`、更新脚本版本与测试行、`scripts/` 行补三个通知脚本，版本指针改 v2.0.1；`docs/文件索引.md` 头部说明本表未收录 v2.0.0 起的新文件，并加「补记」段。

**是否需重启**：是（`server.mjs` 有改动，新增人脸图服务与邮件通道，重启后 `/health` 才报 2.0.1）。

**已知缺口**：`docs/文件索引.md` 与 `docs/校验与说明.md` 的 SHA256 表未重新生成（含新增 4 个文件、改名 1 个），计划与目录重组一起在 v2.1.0 处理。

### v2.0.0（历史）

- **迁移到组织仓库 OCS-Labs/ocs-ai（全新历史，不继承旧仓提交记录）**
  - 为什么：旧仓挂在个人账户下，早期文档在历史里留下过个人邮箱痕迹，即使当前已删，`git log` 仍可翻到；团队协作需要的是组织级成员与权限管理，而个人仓做不到。
  - 做法：以 v1.99.1 的工作树为基线重建仓库，只放行脱敏后的文件，**不迁移任何历史提交**；版本号因此直接跳到 2.0.0（与旧仓版本线不相连，旧号不再可比）。未纳入新仓的：内部报告目录、项目记忆与接续说明类文档（含个人环境细节）。
  - 验证：102 个文件逐项比对后入库；`scripts/privacy-gate.mjs` 全量模式（102 文件 / 3 万余行）L1、L2 均 0 命中；`scripts/check-version.mjs` 输出 `{"version":"2.0.0","tag":"v2.0.0"}`；4 个改过的 `.ps1` 过 PowerShell 语法解析。
- **仓库标识统一指向 OCS-Labs/ocs-ai**：`README.md` 源码地址、`scripts/approve-publish.ps1` 的 `$repoSlug`、`scripts/notify.ps1` 的 `$script:RepoSlug`、`scripts/setup-deploy-key.ps1` 的引导文案。
- **发布脚本去掉硬编码路径**：`scripts/publish.ps1` 通知正文里的 `cd /d ...` 改为按脚本位置动态生成，仓库搬家不用再改脚本。
- **首推方式与行尾统一**：新仓的 102 个文件首次入库走 GitHub Git Data API（当时沙箱内 git 的 HTTPS/SSH 均不可用），写入的是工作树的原始字节，因此带 CRLF 的 56 个文件与 `.gitattributes` 规定不一致；随后本提交把这些文件统一为仓库规定的行尾，并在此后全部改回 `git push` + SSH deploy key 的正常通道。
- **已知缺口**：仓库目录布局重组（启动器按目录分层）会牵动 26 个文件对 `%~dp0` 的假设，本轮不动，计划在 v2.1.0 单独做。
- **是否需重启**：否（本版无 `server.mjs` 改动；`/health` 仍报旧版本号属预期，重启后才会读新的 `manifest.json`）。
### v1.99.1（历史）

- **修复：第二封通知永远发「状态未知」（`scripts/approve-publish.ps1`、`scripts/notify.ps1`）**
  - 现象：推送成功后等云端闸门的那封信，内容总是「未读到 Actions 状态」，v1.99.0 那次干脆没收到。
  - 根因：判据靠 `Invoke-RestMethod` 读 `/actions/runs`，而发布用的 fine-grained PAT 只有 Contents / Workflows / Metadata，**没有 Actions 权限** → 每小时都被 403 `Resource not accessible by personal access token`；`Get-ReleaseRunStatus` 的 `catch { return $null }` 把 403 吞成「读不到」，于是轮询满 8 分钟后发一封「状态未知」。
  - 修法：判据换成「远端 tag 存不存在」——tag 只在 gate 全通过后由 release job 创建，`git ls-remote --tags origin refs/tags/<tag>` 只需要 SSH deploy key（只读远端），不依赖任何 API 权限；结论分三档（探到 / 8 分钟未探到 / SSH 不通），标题与正文分开写。API 调用降级为「有就附带 run 链接」，`notify.ps1` 另加 gh CLI 兜底（`GH_TOKEN` 临时注入，仍用最小权限令牌）。
  - 验证：沙箱实测 `v1.99.0 -> True (5341ms)`、`v9.9.9 -> False`；本次发布本身由 tag 出现与否决定，不再受 PAT 权限影响。
  - 是否需重启：否（纯发布脚本，不涉及 `server.mjs`）。

- **版本号规则放宽：允许三段补丁号**（`scripts/check-version.mjs`）：`1.99` 之后没有可用的小版本号（两位号规则下只能是 2.0），而本次只是一个通知修复，不该冒充大版本。现在 `version` 接受 `a.b` 或 `a.b.c`；tag 随之推导——两位补成三段（`1.98 → v1.98.0`），三段直接用（`1.99.1 → v1.99.1`）。
  - 为什么：两位号在 1.99 处撞墙，做一次纯修复就要跳 2.0，会让「大版本 = 大改动」的语义失效。

### v1.99（历史）

- **夜间段定时任务（`scripts/nightly.ps1` + `scripts/register-task.ps1`）**：Windows 计划任务每天 23:00 触发，调 `publish.ps1` 生成待批准包；若本机正在使用（msedge 带 `browser-profile`，或 monitor 日志 15 分钟内写入）则等 30 分钟再试，最多 4 次，次日 01:00 截止；关机错过的触发不补跑（`StartWhenAvailable=false`），避免早上开机凭空生成过期包。
  - 为什么：GitHub Actions 看不到本地未提交的改动，推送必须由本机发起；但机器夜里关机、且 23:00 之后还要人工复盘，所以定时段只做「生成包 + 通知」，推送留给人工批准。
  - 注册方式：普通窗口跑 `scripts\register-task.ps1`（运行身份=当前用户，`LogonType=Interactive`，不存密码）。

- **QQ 邮箱通知（`scripts/notify.ps1` + `scripts/setup-mail.ps1`）**：授权码用 DPAPI 加密存 `%LOCALAPPDATA%\ocs-ai-release\mail.dpapi`（不进仓库、不进环境变量），发两封——「待批准包已生成」（含版本/文件数/新增行/批准命令）与「云端闸门结果」（含 conclusion 与 Release 链接）。通知失败只打警告，不改变发布流程退出码。
  - 为什么：原来发布完要人工盯 Actions；通知接上后，夜里生成包、白天推送、结果自动到邮箱。

- **通知覆盖「没发生的事」**：`publish.ps1` 检测到没有变更时也发一封「今晚没有变更」，`nightly.ps1` 在门禁命中/时间窗内一直忙/其它失败时发「夜间段未完成（退出码 N）」。
  - 为什么：原来只在「生成了包」时发信，于是「夜里压根没跑」「跑了但被门禁拦住」「跑了发现没改动」三种情况全都静默——事后没法区分任务到底跑没跑。
- **批准段加固（`scripts/approve-publish.ps1`）**：① 推送前断言 `origin` 必须是 `git@`/`ssh://` 形式，若退回 HTTPS 直接拒绝（HTTPS 会借用 `gh` 的全权 token，违背最小权限）；② 推送失败后再跑本脚本时，检测到「工作区干净 + HEAD 就是 `release: <tag>`」即跳过 commit 直接重推，不再卡在「没有可提交的改动」。
  - 为什么：这两条都是 v1.98 首发时暴露的真实缺口——前者是隐性提权风险，后者会让一次网络抖动导致该版本永远推不上去。

- **`docs/发布自动化-计划.md` 增补**：新增 §11 首发实况（Actions run 三 job 全绿、云端 gate 16 文件/1707 新增行 0 命中、tag/Release/release 分支产出），TODO-3/7/8 标为完成。

- **已知缺口（仍未修）**：`docs/文件索引.md` 的条目统计仍未同步新增文件；`monitor/mobile.json` 仍未进 `.gitignore`。

- ✅ 本版**没有改动任何 `.mjs` 代码**，不需要重启中继。`/health` 仍报 1.97 属预期：`manifest.json` 的 version 只在进程启动时被 `server.mjs` 读入。

### v1.98（历史）

- **新增 `mobile-monitor/` 手机监控方案（3 个文件，纯文档）**：`README.md` 重写为「计划 + 执行手册」入口页——已定决策（远程接入选 Tailscale + MeshArc 试点、Cloudflare Tunnel 兜底；手机 HarmonyOS 7.0.0.111 SP12；权限分四级 P0 只读 / P1 报错检索 / P2 白名单动作 + 审批 + 审计 / P3 DSH 任务，不做任意 shell；独立 listener `127.0.0.1:8791`，桌面端 8790 零改动）、已知事实（DSH Web 401 未绕过、8791 未创建、`monitor/mobile.json` 尚未进 `.gitignore`）与下一步；`PLAN.md` 标题改为「（v1 背景）」并在开头指认 `EXECUTION.md` 为准；新增 `EXECUTION.md`（608 行）作为 P0–P5 执行手册。
  - 为什么：方案已从「想法」推进到「可执行」，但此前 PLAN 与 README 各写一套结论、互相抢权威，先把权威源固定下来，避免日后实现时照着过期段落写代码。

- **发布自动化入门（`.github/workflows/release-gate.yml` + `scripts/` + `.github/privacy-allowlist.txt`）**：云端闸门把「隐私门禁 → 版本一致性 → 单测」串成一条链；门禁规则只有一份 `scripts/gate-rules.json`，CI 用 bash 采集变更集、本机用 PowerShell 采集，但**匹配器是同一个** `scripts/privacy-gate.mjs`。
  - 为什么：规则写死在 yml 的 bash 里、本机再抄一份 PowerShell，两边必然漂移；抽成单一来源后，本机预检与云端复检跑同一段逻辑。例外清单 `.github/privacy-allowlist.txt` 只登记已确认无害的占位/示例（钉钉 webhook 的 `REPLACE` 占位、文档省略号示例、`server.mjs` 输入框 placeholder 示例号码），真实密钥与真实手机号一律不准写进去。

- **已知缺口（本轮不修，如实登记）**：`docs/文件索引.md` 的条目数原写作「92 个受控文件」，本版新增了 `mobile-monitor/EXECUTION.md`、`scripts/` 下 3 个文件、`.github/` 下 2 个文件、`docs/发布自动化-计划.md`，该索引**尚未同步**；README 里那句硬编码的「92」已改为「全部受控文件」，索引本身待下次补齐。`monitor/mobile.json` 也仍未加进 `.gitignore`。

- ✅ 本版**没有改动任何 `.mjs` 代码**，不需要重启中继。`/health` 仍报 1.97 属预期：`manifest.json` 的 version 只在进程启动时被 `server.mjs` 读入，下次重启才会显示 1.98。

### v1.97（历史）

- **重推上限之后加"兜底放行"（新配置 `repushEveryMs` / `repushHardCap`）**：`redeliverMax` 只是"同一个弹窗连推多少条就停"，但二维码只有 5 分钟寿命，人隔半小时才看手机时，到上限后这一段视频的人脸验证就**永远收不到码**（码其实一直在页面上自动换新）。现在达到 `redeliverMax` 后，只要**距上次成功送达 ≥ `repushEveryMs`（默认 600000ms = 10 分钟）**，就再放行一张新码；总数不超过 `repushHardCap`（默认 50）。设 `repushEveryMs=0` 即回到老行为（到上限就彻底不推）。
- 放行与否抽成纯函数 `faceRepushDecision(rd, ac, now)`（`server.mjs`），返回值带 `reason`：`under-cap` / `fallback` / `too-soon` / `hard-cap` / `fallback-off`，日志与 `lastError` 都直接说清是哪一种，不再只写"已达上限"。计数器 `FACE_AUTO.repushAfterCap` 记录兜底放行次数（`/api/face/status` 的 `auto.refresh` 里可见）。
- `/face.html` 新增两个输入项（「推满后每隔多久仍放行一张新码」「同一弹窗总推送硬上限」），保存走 `POST /api/face/notify`，与其它人脸配置一样**热改、不用重启**。
- 单测：`tests/face-repush.test.mjs` 从 `server.mjs` 里抽出该函数源码执行，覆盖 10 条用例（未到上限 / 兜底关闭 / 差 1 分钟 / 超间隔 / 等于间隔边界 / 硬上限 / 硬上限前一张 / 退化配置 `redeliverMax=1` / 刚过 1ms / 配置缺省）——`ALL PASS 10/10`。
- ⚠️ 改了 `.mjs`，需要**重启中继**（本版已重启，`/health` 报 1.97）。

### v1.96（历史）

- **二维码有效期从「10 分钟」改成实测值「5 分钟」**：文案原写"二维码 10 分钟后失效"，实测并不是 10 分钟。2026-11-23 05:12–05:22 对 accB（CDP 9223）以 2 秒粒度连续采样 `#fcqrimg` 的 `src` 与失效遮罩：换码后 **301s / 303s** 出现 `.qrCover`+`.qrCoverbar`（页面上的"二维码已失效"遮罩），中继在同一秒内点刷新换新码并重推。历史 usage.log 的送达间隔也集中在 300–306s（另有 90/120s 的短间隔，来自手动推或页面刷新）。结论：**超星人脸二维码有效期约 5 分钟**，过期不会自己变回可用，靠页面刷新按钮换新码。
- 三处文案统一改为"请尽快用学习通「扫一扫」扫描，二维码 5 分钟后失效（失效后自动换新码并重新推送）。"：`FACE_TIP`（`server.mjs:779`，钉钉/企业微信/飞书共用）、Server酱 `desp`（`server.mjs:859`）、pushplus `content`（`server.mjs:891`）；相关注释（图床 1h 保留期、指纹记录、重推上限）里的"10 分钟"一并订正。
- `/face.html` 的说明文字从"超星的二维码只活 1~2 分钟"改成"实测有效期约 5 分钟"，并标注采样证据。
- ⚠️ 改了 `.mjs`，需要**重启中继**才生效（本版已重启，`/health` 报 1.96）。

### v1.95（历史）

- **多账号同时人脸核验，各推各的群**（2026-11-23 实测 accB/accD 同时挂码）：以前自动送达每轮只处理「第一个探测到弹窗的账号」（`findFacePopupAny` 首个命中即 return）——accB 的码没人扫就一直占位，accD 同样挂着 186×186 的活码却**永远轮不到推送**，看着就像「accD 又卡住了」。现在每轮把各 CDP 端口（9222/9223/9225…）的弹窗全部收上来，逐个送达。
- 去重指纹（`FACE_AUTO.lastKeys`）与重推计数（`redeliver`，key 加端口前缀）都按端口分桶：一个账号送过的码不再影响另一个账号；重推上限按「该端口这个弹窗会话」计。
- 失效码自动刷新同样按端口各自节流，一个账号的失败退避不会拖住另一个账号。
- `/api/face/status` 的 `auto.lastByPort` 能看到每个端口最近一次送达结果（时间 / 账号 / 是否成功）。
- 取码失败也留痕：日志与 `lastError` 都带账号名，该端口的 `lastByPort` 记 `delivered:false` + 原因。accD 实测就踩过这个坑——tick 探测到弹窗、取码那一瞬间弹窗已被收起（`无 dataUrl`），旧代码只在控制台留一行无账号的错误，看不出是哪个账号失败了。
- **人脸相关配置是热改的，不用重启中继**：`POST /api/face/notify` 写盘后会把新值同步进内存里的 `cfg.faceNotify`（`server.mjs` 里 `cfg.faceNotify = fn`）并重启轮询，所以 `redeliverMax / refreshGapMs / autoRefresh / auto / autoIntervalMs` 改完立即生效。实测把 `redeliverMax` 从 5 改成 12：`GET /api/face/notify` 立刻回显 12，`/api/face/status` 的 `attempts/delivered` 继续正常累加，全程未重启进程。下面那条「重启中继」只针对**改 `.mjs` 代码**。
- 改 `.mjs` 代码需要**重启中继**才生效（托盘右键 →「重启服务」）。

### v1.94

- **发二维码时 @ 群成员（钉钉）**：`/face.html` 每个钉钉渠道多了「**@ 手机号**（逗号分隔）」「**@ 钉钉 userId**（可选）」和「**@ 所有人**」三个输入项，保存后写进 `config.json` 的 `faceNotify.channels[].atMobiles / atUserIds / atAll`。发送时按钉钉要求把 `at` 对象放在请求体顶层，并保证 markdown 正文里出现「@手机号 / @userId」——只给 `atMobiles`、正文不写 @，钉钉**不会真的提醒**。手机号必须是该群成员，非群成员会被脱敏且不生效；单条最多 @ 50 人。
- **每条二维码消息带发送时间**：钉钉 markdown 正文新增「发送时间：YYYY-MM-DD HH:mm:ss」（在真正发送那一刻取本机时间）；Server酱 / pushplus / 企业微信（markdown 兜底时）/ 飞书 的文本消息也一并带上。企业微信发图片消息时没有文字位，保持纯图片。
- `POST /api/face/notify` 现在会持久化 `atMobiles` / `atUserIds` / `atAll` 并回显；用旧页面保存（不带这些字段）会沿用原值，不会把已填的手机号清空。渠道的「测试」按钮也会按页面上当前填的 @ 发一条，方便先验证手机号是否在群里。
- 改完需要**重启中继**才生效（托盘图标右键 →「重启服务」）。

### v1.93
- **修 accD「人脸识别假阳性」**（脚本 5.5.1）：超星把 `#fcqrimg` 二维码弹窗常驻在 DOM 里，弹窗收起后 **`src` 属性不清空**。accD 实测：`src` 有值，但祖先 `.chapterVideoFaceQrMaskDiv` 是 `display:none`、元素盒子 0×0。旧逻辑只看 `src` 有值就报「检测到人脸识别，请手动进行识别后脚本才会继续运行」，于是视频永远不继续（当时停在 208s / 883s）。
- 现在 `hasFaceRecognition()` / `hasNewFaceRecognition()` 都要求**真的显示出来**：祖先链无 `display:none` / `visibility:hidden` / `opacity:0`，且元素盒子大于 10×10。
- 同一时刻实测：accD（弹窗已收起）旧逻辑 `true`、新逻辑 `false`；accB（弹窗真的在，186×186）新旧都是 `true` → 只掐假阳性，不误杀真弹窗。
- ⚠️ 补丁改在 `OCS-5.7.0-鱼鱼版.user.js`（`@version` 5.5.1）。中继已实时提供新文件（`/ocs.user.js`），但油猴里装的是副本，**要重新打开 http://127.0.0.1:8787/ocs.user.js 安装/更新（应显示 5.5.1）再刷新课程页**才生效。
- 版本探针（5.5.2）：脚本启动时把 `data-ocs-face-patch="5.5.2"` 写在 `<html>` 上。以后要确认「页面上跑着的是不是这一版」，在控制台敲 `document.documentElement.dataset.ocsFacePatch` 即可——`@grant GM_info` 让脚本跑在沙箱里，`GM_info` 在页面侧读不到，靠版本号自查走不通。
- 生效判定不要只看「篡改猴里显示 5.5.2」：篡改猴只在**页面加载那一刻**读存储。老页面即使脚本已更新，内存里仍是旧逻辑，必须刷新课程页。

### v1.92

- **人脸二维码送达链路（faceNotify）**：新增 `face.mjs`（CDP 检测 `#fcqrimg` 弹窗，三级取图：data URL / 带 cookie 取原图 / 截图裁切放大）+ `face.html` 管理页（`/face.html`，3 秒轮询状态、展示二维码、一键「重新截取并送达」）+ `/api/face/status` 与 `/api/face/capture` 两个接口
- **二维码失效自动刷新**：超星的码只有 1~2 分钟寿命，过期后会盖一层「二维码已失效」遮罩 + 一个「刷新」按钮，人不在电脑前就没人点。现在中继自己点：检测到弹窗在但码已失效 → 点页面上那个「刷新」（点不动再兜底调 `getQRCodeURLShow1()`）→ 换到新码后照原路送达。节流 5 秒一次（`refreshGapMs`）、失败指数退避最长 5 分钟、同一个弹窗最多重推 5 次（`redeliverMax`）防止刷屏，`/face.html` 里可改
- 送达链路：二维码先传 imgbb（`expiration=600`，10 分钟自动删除）→ Server酱 推送到微信 → 失败自动降级 pushplus → 双通道全挂写 `monitor/alerts/face-notify.txt` 告警；凭证在 `config.json` 的 `faceNotify` 键里配（`imgbbKey` + `channels`，留空则只展示不推送）
- **vision 降级修复**：上游是 DeepSeek 官方接口时，`visionModel=qwen3-vl-plus` 必然静默失败——现在启动时直接禁用并打告警日志，`/health` 显示 `visionEnabled:false` 与原因，`/vision` 请求直接返回说明而不是干等上游报错
- accB 开机自启：启动器按 `boot-url-accB.local.txt` → `boot-url-accB.txt` 的顺序取课程页；真实 URL 写在 `.local.txt` 里（已忽略），仓库内的 `.txt` 保持打码示例

### v1.91

- 模型窗口新增「示例：DeepSeek 大（deepseek-chat）」「示例：通义 Max（qwen-max）」
- 视觉模型改走 `visionProvider`：答题模型切成 DeepSeek 后，图片题仍然能用千问视觉
- `/fix` 错题纠正改为独立 `fix.json`，**与缓存开关无关**，改完立刻生效
- 联网搜索默认引擎换 360（Bing 长中文问句常跑偏），搜到明确答案时直接采用
- 教程补充：模型怎么选（flash / chat / reasoner / qwen-plus / max 的速度与价格）、App 大模型能接什么不能接什么

### v1.7.7

- **OCS 5.4.7 新增「兜底扫尾」**：不依赖 OCS 自己的选择器——脚本每 20 秒扫一遍页面，凡是【填空题】块里**还空着的输入框 / UEditor**，就地整块问中继要答案再填进去。最后一个空会兜住所有剩余内容，**保证不留空白**。
- 填空识别同时补齐 `input:not([type])`（超星有些填空框没有 type 属性）。

### v1.7.6

- **OCS 5.4.6 补丁**：填空选择器再加 `input:not([type])`。超星有些填空框没有 `type` 属性，之前只加了 `input[type=text]`，这类框仍被漏掉（22 题那种：中继返回了 4 段、页面上就是没写进去）。
- 至此填空控制识别覆盖：`.questiontextarea`、`.ShortAnswer-textarea`、`input[type=text]`、`input:not([type])`。

### v1.7.5

- **OCS 5.4.5 补丁（再补一层）**：填空答案只有 **1 段**（空格分隔的整句）时，也先填进第 1 空，其余留空——不再整题空白。配合 5.4.4 的「多则取前 N、少则先填」，`resolveCompletion` 现在**任何段数都会写点东西**。
- 重要：若 OCS 里开着「题库缓存功能」，它会用自己存的旧答案（空格分隔那版），补丁改不了那份缓存 → **关掉它或「管理缓存」清空**。

### v1.7.4

- **OCS 5.4.4 补丁**：填空「段数 ≠ 空数」时不再整题放弃——**多于空数就取前 N 段，少就先填、余下留空**。原来 OCS 的 `resolveCompletion` 一旦不匹配就 `finish:false`，整题空白（22 题「价值网络所具有的特质包括：」就是这样）。
- 安装地址仍是 `/ocs.user.js`；`@name` 不变，更新不丢题库配置。

### v1.7.3

- **题库可以分享了**：
  - 导出题库.cmd → 生成 共享题库-日期.json（含题目+答案+空数记忆）；
  - 导入题库.cmd → 合并别人的共享包（或 题目<TAB>答案 文本），**只合并不覆盖**；
  - 导入后自动调 /reload **热加载**，正在跑的中继立刻用上新题，不用重启。
- 实测：导出 310 题 → 合并别人文件新增 1 题 → 立刻问答命中缓存。

### v1.7.2

- **externalBank 支持 GET 三参数**（适配晨曦/ZE 这类本地题库的查询接口）：GET /api/query?title=&options=&type=，答案路径用 nswerPath 指定（如 data.data）。实测：题库命中返回 model=bank，未命中自动回落 AI。
- **守护改成计划任务**：OCS-AI-Relay-Watchdog 每 5 分钟检查一次，进程挂了自动拉起（已实测：杀掉后 8 秒内恢复）。

### v1.7.1

- **接免费题库（`externalBank`）**：缓存没命中时**先问外部题库**，命中就用它的答案（`model=bank`），没命中再问 AI。配置示例见下，等你把题库接口给我，我填进去。
- **不会就蒙一个（`guessWhenEmpty`）**：AI 也没给出答案时，单选随机 A–D、判断随机 对/错、多选随机两个，避免整题空着被跳。

`json
"externalBank": {
  "enabled": true,
  "url": "https://xxx/api/query",
  "method": "POST",
  "bodyTemplate": "{\"title\":\"\",\"options\":\"\"}",
  "answerPath": "data.answer",
  "timeoutMs": 8000
}
`

### v1.7.0

- **记住「这题几个空」**：题干里没有 （） 标记的多空题（比如「价值网络所具有的特质包括：」4 个空），程序无从判断空数。现在打开 /ask，填一个「空数」再出答案，就会把 题目 → 空数 记进 lank-map.json；**之后同一道题自动按这个数拆**（实测：6 项 → 按 4 空合并成 4 段）。
- 拆分优先级：调用方 lanks > lank-map 记住的 > 题面 （） 数量 > 配置 illBlanks。

### v1.6.10

- 包里**只保留补丁版 OCS（5.4.3）**，删掉原版 5.4.0，避免两条脚本同时装在浏览器里互相抢页面。

### v1.6.9

- **补丁版修两个问题**：
  1. 版本号 `5.4.2.1` 不符合 semver，OCS 会弹「当前版本号不符合semver版本书写规范」→ 改成 **5.4.3**；
  2. `@name`/`@namespace` 改回**与原版一致**，这样篡改猴会把它当成“原脚本的更新”，**题库配置不会丢**（之前改名导致被当成新脚本，配置是空的）。

### v1.6.8

- **补丁版升级到 OCS 5.4.2**（官方最新）：下载官方 5.4.2 对比确认——那两处（选择器 / handler）**和 5.4.0 一模一样**，说明「升级就能填」不成立。5.4.2 里另一种页面分支（.ivu-input-wrapper input）确实支持 INPUT，但超星章节测验这条没加。
- 所以补丁仍按同样的两行打：选择器加 input[type=text]、handler 支持 INPUT；版本号 5.4.2.1，安装地址仍是 /ocs.user.js。

### v1.6.7

- **新增 `OCS-5.4.0-鱼鱼版.user.js`（安装地址 `/ocs.user.js`）**：给 OCS 打了两行补丁——
  1. 章节测验的选项选择器加上 `input[type=text]`；
  2. 填空写入逻辑里，选项本身是 `INPUT` 时直接写它（原来只认 `TEXTAREA`）。
  
  原因：OCS 5.4.0 的这套 workflow 只认 `.questiontextarea`/`.ShortAnswer-textarea`，**普通 input 填空既不在选择器里、handler 也只写 textarea**，所以那些空永远填不上。
- 注意：这是**改别人脚本**，OCS 官方升级后需要重新打补丁（补丁脚本在 `dist/patch-ocs-fill.py`）。

### v1.6.6

- **删掉「鱼鱼补空」**：脚本、`/fill.user.js` 路由一起移除。它读不准页面结构，反复修也没稳定，不再维护。
- **把「数空」这件事挪到中继（AI）这一侧**：由中继读题面里的 `（）`/`____` 个数，要求返回的答案恰好这么多段——**不需要任何额外脚本**，OCS 自己就能填上。

### v1.6.5

- **按题面数空、自动对齐段数（关键修复）**：OCS 的 `resolveCompletion` 只有「段数 == 空数」或「空数 == 1」才填，否则整题放弃。现在中继会数题面里的 `（）` / `( )` / `____` 个数，**要求答案恰好这么多段**（多的合并到最后一段、少的补空位）。
  - 实测：题面 3 个（）→ 返回 3 段 `○|△|●`；4 个（）→ 4 段 `输入|处理|输出|存储`。
  - 纯中继侧改动：油猴脚本不用动，OCS 也不用改。

### v1.6.4

- **鱼鱼补空 1.0.3：判断题/选择题也能点了**。诊断显示「识别到 20 题、tags 为空」说明这些题的 A/B 选项不是 input，而是可点击的文字块；现在改成找“文字以 A/B 开头的最深元素”并点击，判断题的对/错也认。

### v1.6.3

- **修 manifest.json 被写坏**：之前用字符串替换往里塞文件条目，把 questionBankJsonFile 那一行也改坏了 → /health 的 version 变成 unknown、校验与说明 也可能被影响。现在整份 manifest 重写并校验通过（11 个文件条目）。

### v1.6.2

- **鱼鱼补空 1.0.2：支持 iframe**。你给的诊断里「题号标记数 0、iframe 7 个」说明题目其实在**同源 iframe** 里，之前只在最外层文档找，所以永远是 0。现在递归进同源 iframe 找题/填空，UI 仍只建在最外层（不会出现多个小窗）。

### v1.6.1

- **移除「鱼鱼答题」**：OCS 面板在 **closed shadow DOM** 里，外部脚本读不到也插不进菜单，这条路技术上走不通。相应脚本与 `/ask.user.js` 路由已删。
- **保留「鱼鱼补空」**（`/fill.user.js`）：读页面真实空数（含 UEditor iframe）→ 带 `blanks` 问中继 → 逐空填。中继的 `/ask` 网页也还在，可手动查题。

### v1.6.0

- **中继支持 lanks 参数**：调用方告诉这题有几个空，就拆成几段（缓存命中也生效）。
- **新增 鱼鱼补空.user.js**：读页面真实结构——题块里的 input / 富文本 / **UEditor iframe（ueditor_0 那种）** 都算“空”，数出数量后带着 lanks 问中继，再逐空填；只补空着的，不动已有内容。
  - 安装：http://127.0.0.1:8787/fill.user.js
  - 为什么之前填不进：超星部分填空用的是 **UEditor 富文本 iframe**，普通 input 选择器找不到它。

### v1.5.19

- **新增 `fillBlanks` 开关**（默认 0 = 自动）：当某门课的填空题空数固定（比如全是 4 空），可以在 `config.json` 里写 `"fillBlanks": 4`，把多出来的项合并到最后一段、不足的补空位，让 OCS 能对上数量。
  - **默认别开**：像「CMM 五个成熟等级」这种 5 空题会被压成 4 段，反而错。
- 缓存命中也同样应用这个规则（改配置立即生效，不用清缓存）。

### v1.5.18

- **修「多空填空被粘成一句话」**：提示词要求多项用 | 分开；答案粘成一坨且题目像“主要内容/要素/步骤/等级/分别…”时，会**再问一次让模型拆成 | 形式**；缓存里粘在一起的旧答案视为未命中、重新问。
- **/ask 页面把多空答案逐项列出**（第1空/第2空…，每项单独「复制」）——OCS 对空数与答案段数要求严格，数量对不上时它会跳过，这时手动按项粘贴最稳。

### v1.5.17

- **新增 `/missed` 漏题清单**：列出最近 200 次里 **答案为空/出错** 的题，每条有「去补」按钮，点了直接跳到答题页并**自动填好题干**（`/ask?q=...`）。
- `/debug/last?all=1` 可看全部 200 条（原来只保留 20 条）。
- 配合 OCS 的「答案提交方式 = 全部题目都搜到答案才提交」，就是一套完整的防漏题流程。

### v1.5.16

- **鱼鱼答题 1.0.1**：菜单项注入更可靠——OCS 的下拉菜单是**点开才渲染**的，之前只轮询两分钟就放弃；现在改成持续轮询 + MutationObserver，并支持 shadow DOM，菜单每次重开都会补上。

### v1.5.15

- **新增 `鱼鱼答题.user.js`**：往 OCS 自己的下拉菜单里加一项「鱼鱼答题」，点开是「粘题干 → 出答案 → 复制」。**不做页面识别**（上次失败的就是这一步），所以不会干扰 OCS。
  - 安装：浏览器打开 `http://127.0.0.1:8787/ask.user.js`；
  - 想卸载：篡改猴里删掉这条即可，OCS 不受影响。

### v1.5.14

- **复核不再拖慢答题**：第一遍答案如果已经花了超过 6 秒（`doubleCheckBudgetMs`），就跳过复核直接返回，避免“一题十几秒、页面一直等待搜索中”。
- 默认推荐档位仍是「均衡」（flash + high，无复核）：冷启动实测 **1.3~1.6 秒/题**。

### v1.5.13

- **移除鱼鱼助手**：页面识别在超星测验页上不稳定（选择器猜不准），按用户要求整块去掉——不再打包 `.user.js`、不再提供 `/yuyu.user.js` 路由，教程里的「五点五」一节也删了。
- 需要手动查题仍用 `http://127.0.0.1:8787/ask`（粘题干出答案，可复制）。

### v1.5.12

- **鱼鱼助手 v1.1.6**：加「诊断」按钮——识别不到题时点一下，会把页面结构（URL/iframe 数/输入框数/候选容器 class 与示例文本）复制到剪贴板，不用开 F12 就能把现场发过来。同时加了一条更宽的识别路径（从每个输入框向上找 3 层，看有没有【题型】/第N空/____）。

### v1.5.11

- **鱼鱼助手 v1.1.5**：
  - 图标重画成简洁「蓝底白鱼」（原来那张表情包小图在 16px 下看不清）；
  - 把「查一题」并进小窗：粘题干 + 选项 → 出答案 → 复制，不用再单开 /ask 页面。

### v1.5.10

- **鱼鱼助手 v1.1.3**：加 @noframes + 顶层窗口守卫，修“同一页出现好几个鱼鱼助手小窗”（超星页面里嵌套了多个 iframe，每个 iframe 都注入了一次）。

### v1.5.9

- **鱼鱼助手 v1.1.2**：修「本页没检测到题目」——超星填空题常把空做成**富文本编辑器**（段落格式工具栏），之前只认 input/textarea，所以识别不到。现在把 [contenteditable]/.vditor-reset/.ql-editor 也算输入框，并追加按超星题目容器（.TiMu 等）的兜底扫描。

### v1.5.8

- **鱼鱼助手 v1.1.1**：换成自己的图标（从表情包里挑的粉色小头像），小窗标题栏和篡改猴列表里都会显示，不再是 OCS 那个图标。

### v1.5.7

- **鱼鱼助手 v1.1.0**：改成**常驻悬浮小窗**（可拖动/折叠），默认**自动答题**——识别到题就逐题问中继并填进页面；小窗里显示「题目 N · 已答 X · 失败 Y」和每题结果；保留「题目列表 / 答题页 / 扫描」按钮。

### v1.5.6

- **按钮脚本改名为「鱼鱼助手」**（`鱼鱼助手.user.js`）：右下角蓝色「鱼」按钮，面板标题也是鱼鱼助手。安装地址 `http://127.0.0.1:8787/yuyu.user.js`（旧的 `/ocs-ai.user.js` 仍可用）。

### v1.5.5

- **新增 ``OCS-AI-助手.user.js``**：我们自己的油猴脚本，在页面右下角加一个蓝色「AI」按钮。点开列出本页识别到的所有题，**逐题「答这道」或「全部作答」**，直接问本地中继并自动填进页面——绕开 OCS「等待搜索中」和“视频内题目只有随机/忽略”的限制。
- 教程新增「五点五、我们自己的按钮」。
- 强调：OCS 里 **视频内题目只有「随机答题 / 忽略」两个选项，没有“题库”**（上一版文档写错了，已纠正）。

### v1.5.4

- **修「填空题跳题」**：模型有时用空格分隔多个空（`分析 决策`），我们只把 `、，；/` 换成了 `|`，导致一段答案对不上两个空 → OCS 直接跳过。现在按题面空数（`____`/`（）`）判断：空数≥2 而答案只有一段时，也按空格拆开。
- 命中缓存的老答案同样会被修正（`分析 决策` → `分析|决策`）。
### v1.5.3

- **新增 `http://127.0.0.1:8787/ask` 答题页**：粘题干 + 选项 → 直接出答案（可复制、可回填最近答过的题）。不依赖 OCS 面板，不会再遇到"等待搜索中"卡住的情况。
- 适合：OCS 面板卡住时手动补题；或者想知道某道题我们到底会答什么。
### v1.5.2

  - 快速 = flash + 想得少；均衡 = flash + 默认；精准 = flash + 想得久 + 填空多选复核。

### v1.5.1

- **教程重写成大白话**：删掉 `maxTokens`/`preflight`/`CORS` 这类术语，改成“最多让 AI 说多少字”“一题最多等多久”这种说法；专业名词统一挪到最后附录，看不懂也不影响用。
- 结构更直白：出问题怎么办 → 这是什么 → 准备 → 安装 → 浏览器设置 → 开始答题 → 花多少钱 → 三档怎么选 → 常见问题 → 升级卸载。
### v1.5.0

- **真·二次复核（``doubleCheck``）**：填空/多选答完后，把「题目 + 选项 + 第一次答案」再发一次请模型核对；回 ``OK`` 保留、回别的就采纳新答案。单选/判断不复核。
  - 开关：``调整设置.cmd`` → 精准档默认开；自定义里也能单独开；
  - 记录：``/debug`` 页有 ``checked`` / ``changed``，日志带 ``[check:过]`` / ``[check:改]``；
  - 实测开销：每题 +1~3 秒、+0.001~0.003 元。
- 教程同步更新（上一版写的“没有复核”已改成真实用法）。

### v1.4.21

- **改正文档里的“幽灵功能”**：旧版教程写了「复核可疑答案」，但服务端从未实现——已删除，替换成实际可用的做法（切「精准」档 / 逐题看 `/debug`）。
- 教训记录：文档里不写“计划中”的功能，只写已经能用的。

### v1.4.20

- **修教程笔误**：第 0 章自查清单里的 `selftest` 是笔误，正确是 **`自检.cmd`**。全文已无 `selftest`。
### v1.4.19

- **修「快速」档空答案**：`maxTokens` 上次说改成 2048 但替换没生效，实际仍是 1024（思考 token 吃光 → 空答案）。这次确认改到位。
- **修桌面快捷方式被 QA 流程弄丢**：`qa.ps1` 的备份还原在备份本身无效时会跳过还原，导致快捷方式消失/指向已删除的测试目录（点开报 `系统找不到指定的文件 80070002`）。现在跑完会**兜底重建**指向真实安装目录的快捷方式。
### v1.4.18

- **教程第 0 章精简**：不再要求发页面网址，只要 **自检截图 + `/debug` 页截图 + 报错原文** 三样；网址只在“整个页面不工作”时才需要。

### v1.4.17

- **教程顶部新增「零、遇到问题怎么办」**：明确要求带 4 样东西——出问题的**页面网址**、`自检.cmd` 截图、`/debug` 页截图、报错原文，并给了提问模板。避免只发一句“不行了”导致反复猜。

### v1.4.16

- **新增 ``导入题库.cmd`` / ``import-bank.mjs``**：把自己整理的题目-答案（每行「题目 TAB 答案」或「题目||答案」）导入 ``cache.json``，命中直接秒回。多空答案的 ``||``/``、``/``，`` 会自动归一成 ``|``。
- **缓存立即落盘**（原来 1.5 秒防抖，偶发“刚答完重启就丢”）。
- 教程新增「导入自己的题库」小节。

### v1.4.15

- **新增本地答案缓存 `cache.json`**：同一道题第二次直接返回（实测 `0.01s`，`model=cache`），不花钱。`useCache` 可关，`cacheOnly: true` 可切成"只查缓存不调模型"。
- **`/health` 增加 `cache: {enabled, size, hits, only}`**，`/debug` 页面同步显示。
- **修「快速」档搜不到题**：`maxTokens` 1024 → 2048（太小会被思考 token 吃光 → 空答案）。

### v1.4.14

- **新增 `http://127.0.0.1:8787/debug` 网页**：不用开 F12 就能看运行状态、版本、配置警告、最近 20 次答题（含题目/答案/空数/段数/耗时），还能一键发测试题。**避免超星反调试**（页面里 `enc.js` 有 `debugger`，开着 DevTools 会被反复暂停，表现为面板消失/不答题）。
- `/debug/last` 的记录里新增 `blanks`（题目里几个空）与 `parts`（答案拆成几段），用于判断填空为什么填不上。
### v1.4.13

- 填空答案分隔符归一：`、，；/` → `|`（OCS 按 `|` 分多个空），修「给出的答案无法填入」。
- 多选题思考 token 吃光额度（`finish_reason=length`）时自动提高 `max_tokens` 重试一次，修「答案：无」。

### v1.4.12

- **预检回显请求头**：带 credentials 时 Access-Control-Allow-Headers: * 是非法的，浏览器会拒掉整个预检 → POST 搜题报 Failed to fetch（GET/HEAD 探活却正常）。现在回显 Access-Control-Request-Headers。
- **支持 Private Network Access**：新版 Chrome/Edge 从公网 HTTPS 页面访问 127.0.0.1 时会要求 Access-Control-Allow-Private-Network: true，缺了同样直接 Failed to fetch。现在预检和普通响应都带上了。
### v1.4.11

- **新增 `GET /debug/last`**：返回最近 20 次答题的 **请求体 + 实际返回的答案**，用来判断"题库收的答案不对"到底是模型答错，还是 OCS 解析错。
  - 用法：复现一次问题后，浏览器打开 `http://127.0.0.1:8787/debug/last`。
### v1.4.10

- **修 TypeError: Failed to fetch 的真因（CORS 头非法组合）**：没有 Origin 头时，响应同时发 Access-Control-Allow-Origin: * 和 Access-Control-Allow-Credentials: true——这是浏览器明令禁止的组合，会导致整个响应被拒（表现就是 Failed to fetch）。现在：有 Origin 时反射来源 + credentials；没有 Origin 时只发 *、不发 credentials。
- **HEAD /answer 回 200**：OCS 会用 HEAD 探活题库（日志里能看到 HEAD /answer），以前落到 404，现在与 GET 一样返回探活信息。
### v1.4.9

- **安装器不再误杀别的目录的中继**：以前 install-silent.ps1 会结束所有 server.mjs 进程——在临时目录做测试安装时会把用户正在用的服务停掉。现在只结束"本目录"的进程。
### v1.4.8

- **回退 1.4.7 的「全 200」**：把未知路径统一回 200 会让 OCS 误判题库可用性，出现"直接搜不了题"。现在恢复：GET /answer 回 200（题库探活够用），其它未知路径回 404（响应里带 ersion + hint）。
- **修一个会导致进程退出的 bug**：404 分支引用未定义的 method 变量 → ReferenceError 让中继直接挂掉。现已把 method 规范化到请求入口，所有比较统一用它。
### v1.4.7

- **任何未知路径/方法都回 200**（原来回 404）：题库的「测试连接」用哪种探活方式都能通过，不会再显示"连接失败 (404)"。响应里带 ersion 和一句 hint，不影响正常答题。
- 排查提示：404 + 延迟 100 多毫秒 = 端口上有服务但版本旧；Failed to fetch = 端口上根本没服务。
### v1.4.6

- **新增 ``更新.cmd`` / ``update.ps1``**：就地升级，只覆盖程序文件（白名单），`config.json` / `usage.log` / 快捷方式全保留；重启失败会自动改用 node 直接拉起。
- 教程新增「六点四、怎么升级（不用重装）」，含手动替换的 PowerShell 片段。

### v1.4.5

- **修「判断题选不上」**：以前判断题返回 `A` / `B`，而平台选项文字是「对 / 错」，OCS 按文字匹配就会报 `⚠ 无法选择，可能是题库答案错误`。现在判断题直接返回 **对 / 错**。
  - 想改回字母：`config.json` 里加 `"judgementStyle": "letter"`。
- 判断题不再走"抠字母"解析分支，避免模型输出「对」被当成非法答案清空。

### v1.4.4

- **教程补三块**：怎么用 `/health` 看版本、配置写错时警告长什么样、题库「测试连接」显示 404 的原因与处理。
- 文档版本与包版本对齐到 1.4.4。
### v1.4.3

- **参数防错**：启动时校验配置，问题写进 `/health` 的 `warnings`：
  - `reasoningEffort` 写了 low/high/max 以外的值 → 回落 high 并提示（上游是**静默忽略**的，以前你根本看不出没生效）；
  - `maxTokens` 低于当前力度的下限（low 512 / high 1024 / max 2048）→ 临时抬高并提示，避免"思考 token 吃光额度 → 空答案"；
  - `timeoutMs < 15000` 又配 `max` → 提示很可能超时。
- `调整设置.cmd` 重启后会把 `warnings` 直接打出来，不用自己去看 `/health`。
### v1.4.2

- **`/health` 带 `version` 字段**：支持时一眼能看出对方装的是哪版（旧版没有这个字段）。
- **`GET /answer` 返回 200**：题库的「测试连接」常用 GET 探活，以前会 404 显示"连接失败"；现在回 200 + 提示"这个地址只接受 POST"。
- `/health` 的 `features` 里标出 `cors` / `getAnswer` / `errorField`，便于判断是否需要升级。
### v1.4.1

- **`/answer` 会带 `error` 字段**：Key 无效/余额不足等上游错误，以前只返回 `answer:""`（客户端看不出问题），现在返回 `error: "upstream 401: Authentication Fails..."`。
- **401 / 402 / 400 不再重试**：这类错误重试也没用，以前会白花第二次调用。
- **静默安装校验 Key 格式**：`-Key abc` 这种不是 `sk-` 开头的会直接返回 `{"ok":false,"reason":"bad_key"}`（交互式安装本来就有校验，静默模式漏了）。
- **保守模式启动改为分离窗口**：以前用 `Start-Process` 拉起可见窗口，在自动化/管道捕获场景会把调用方挂住（实测 90 秒无返回）；改成 `cmd /c start` 后立即返回。

### v1.4.0

- **`调整设置.cmd` 覆盖我们自己的全部可调项**：模型、难度、思考力度、单题 token、单题超时、端口、`retryOnEmpty`（空答案重试）、`debugLog`（req-dbg 日志开关）。预设切回时会把重试/日志复位为开。
- `server.mjs` 的两个开关真正生效：`debugLog=false` 后不再写 `req-dbg` 行；`retryOnEmpty=false` 后空答案直接返回、不再二次调用（省一次费用）。
- 刻意**不碰 OCS 脚本**：题库请求等待、提交间隔等在 OCS 自己面板里，改脚本源码会被版本升级覆盖。

### v1.3.9

- **QA 全流程跑了一遍，修掉 3 个真 bug**：
  2. 重复安装时旧快捷方式的 `Arguments` 会残留（出现"目标指向 A、参数指向 B"的怪 lnk）→ 建 lnk 前先删旧的，并显式清空/设置参数；
  3. `卸载.cmd` 以前会**误删别的副本/线上安装的快捷方式，并误杀别的中继进程** → 现在只处理"指向本文件夹"的 lnk 与本文件夹启动的 node 进程。
- `校验与说明.md` 的 SHA256 全量重算（之前是旧包的哈希）。
### v1.3.8

- **新增 `调整设置.cmd`**：一键切换「快速 / 均衡 / 精准 / 自定义」，可调模型、思考力度（low/high/max）、单题 token 上限、单题超时；保存后自动重启中继。
- **新增 `卸载.cmd`**：停服务 + 删桌面快捷方式与开机自启项，可选把程序文件夹一起删掉（支持 `-DryRun` 预览）。
- `server.mjs` 支持 `maxTokens` / `timeoutMs`（超时用 `AbortSignal` 打断，不会无限等）。

### v1.3.7

- **新增 `调整设置.cmd`**：一键切换「快速 / 均衡 / 精准 / 自定义」，可调模型、思考力度（low/high/max）、单题 token 上限、单题超时；改完自动重启中继。
- **`server.mjs` 支持 `maxTokens` 与 `timeoutMs`**：超时用 `AbortSignal` 打断，不再无限等；`maxTokens` 太小会被思考 token 吃光导致空答案（默认 2048，最低 256）。
- 教程新增「六点五、调整思考力度/超时」一节。
### v1.3.6

- **多选不再"贪心"**：系统提示改为逐项独立判断、只勾选确定项；并加了"四个看起来都对时再检查一遍"的护栏（实测把 ABCD 纠正回 ACD 类错误）。
### v1.3.5

- **修安装器两个 bug**：① `precision = \True` 里的 `\$` 被转义成字面量，导致 `无法将"\True"项识别为 cmdlet` 直接安装失败；② 默认配置里的中文字面量在 PowerShell 5.1 下被按 ANSI 解码，写进 `config.json` 变成乱码——现在默认值只用 ASCII（`hardTypes = @('completion','multiple')`）。
- 已在临时目录做过端到端验证：缺 `config.json` → 自动创建 → `{"ok":true,"keyConfigured":true,...}`。
### v1.3.4

### v1.3.3

- **新增 `自检.cmd` / `check.ps1`**：双击逐项检查「程序文件 / 配置 / 服务 / 最近 30 分钟有没有浏览器请求 / 实测一题」，最后给一句结论，窗口可直接截图求助。第 4 项能区分"中继问题"还是"浏览器侧没发请求"。
- **教程补充「允许用户脚本」开关**：Edge / Chrome 137+ 里篡改猴的「允许用户脚本」默认关闭，关着时脚本装了也不运行、课程页没有悬浮窗——这是最隐蔽的一个坑。
- **教程补充 Q10「OCS 是什么」、Q11「怎么停用/删除脚本」**，Q9 增加"管理面板有脚本但没悬浮窗"的对照行。

### v1.3.2

- **修复安装器「找不到 config.json」**：分发版 zip 不预置 `config.json`（避免带出打包者的 Key），旧版 `install-silent.ps1` 会直接抛「找不到路径 …config.json」并以 `ok:false` 退出。现在文件不存在时用默认值（端口 8787 / deepseek-flash / 计价表）新建一份，再写入 Key。
- **修复浏览器 `TypeError: Failed to fetch`**：`/answer` 的响应以前**没有 CORS 头**，服务端明明返回 200，浏览器仍把响应当网络失败丢弃。现在所有 JSON 响应都带 `Access-Control-Allow-Origin`（反射来源）、`Access-Control-Allow-Credentials`、`Vary: Origin`、`Cache-Control: no-store`。
- **修复填空题被当成选择题**：当脚本把题型报成 `unknown`（无选项）时，以前会走"抠字母"分支导致空答案/错答；现在只有 `single/multiple/judgement`，或 `unknown` 但确实带 A–D 选项时才输出字母，其余返回原文（如 `比特`、`组织|管理|技术`）。
- **新增请求日志**：每个入站请求记一行 `req-dbg`（方法、路径、Origin、UA），排查"浏览器到底有没有发出来"时一眼可辨。

### v1.3.1

- **修复「空答案」**：否定式提问（"下列哪个**不是**…"）模型回了选项原文或整句时，以前会抽出空答案；
  现在改为：字母白名单（只认 A–H）→ "选项 C" 这类标记 → 选项原文反查字母 → 仍为空则**用更硬约束重试一次**（temperature 0）。
- 系统提示补充"否定问法仍只输出字母"。

### v1.3.0

- 标准 / 保守两种安装模式；静默安装；开机自检；教程 PDF。
