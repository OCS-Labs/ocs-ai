# 故障速查：扫码登录成功却被踢回登录页 = 启动 URL 串号

> 来源：旧仓归档的 `docs/项目记忆-多账号独立浏览器.md` §29（2026-11-26 14:30 实证）。**该原始记录不随本仓发布**（含姓名、UID、courseId/clazzid/cpi 等可定位到具体学生与课程的取值）；本文是它的脱敏摘录，只保留判定逻辑与操作步骤。

## 现象

任一账号（第一账号 default、第二账号 accB 都遇到过）扫码 → 手机端提示「确认在电脑上登录」→ 手机界面消失、电脑页面刷新一下**又回到** `passport2.chaoxing.com/login`，看起来像「登录没成功」。清 cookie、用 `-ClearLogin` 清登录态，全部无效。

## 结论

登录**其实已经成功**。被踢回登录页的是**启动地址**，不是登录态。

## 证据链（脱敏版）

1. 抓 `/getauthstatus/v2` 轮询：先是 `{"mes":"已扫描","status":false}`，紧接着 `{"mes":"验证通过","status":true}`。**`status:true` 即服务端确认登录成功**；再之后页面才 navigation 回 login（换了新 uuid）。
2. `Storage.getCookies` 能拿到 `.chaoxing.com` 下的完整登录态（`UID`、`_uid`、`p_auth_token`、`cx_p_token`、`uf`、`vc3`、`fid` 等）。
3. 直接打开 `https://i.chaoxing.com/`，个人空间能正常显示当前账号 ⇒ 账号确实在线。
4. 用同一批 cookie 请求 `boot-url.local.txt` 里那条课程地址 → **302 到 passport2 登录页**；把地址里的 `cpi` 参数去掉 → 200「温馨提示」；换成**该账号自己的** `cpi` → 200 正常课程页。

⇒ `cpi` / `enc` 与会话绑定。启动地址是一次旧会话（甚至别的账号）留下的，用它开机必然被 302 踢回登录页。

## 触发原因

`boot-url*.local.txt` 里存的是**某个旧会话**的课程首页地址；该账号现在的课程 `courseId` / `clazzid` / `cpi` 已经变了。旧地址属别的账号或旧会话，用作启动页必然回弹。这类串号会在两种时机发生：换账号登录、或同一账号的课程重新分配。

## 修法

用 `refresh-boot-url.mjs` 从**已登录账号自己的浏览器**里取当前任务点地址，回写 `boot-url-<账号>.local.txt`：

```bash
node refresh-boot-url.mjs default      # 写回 boot-url.local.txt
node refresh-boot-url.mjs accB         # 写回 boot-url-accB.local.txt
node refresh-boot-url.mjs accC --print # 只看不写
```

脚本走该账号的 CDP 端口（`accounts.json` 里的 `cdpPort`）打开「我的课程」，取第一门课的课程首页，再取其第一个任务点，把 `studentstudy?chapterId=…` 整条 URL 写回。**前提是该账号浏览器已经登录**，否则取到的是登录页。

## 排查口诀

扫码后回登录页 → **先看 `getauthstatus` 是否 `status:true`**。

- 是 → 问题在启动 URL（跑 `refresh-boot-url.mjs`），别去清 cookie、别重装脚本；
- 否 → 才去看 cookie / 浏览器 / 手机 APP。

## 与其他自动化的关系

`auto-inspect.mjs` 的课程 URL 解析按同一教训做成**按账号隔离**（顺序：本账号 `boot-url-<id>.local.txt` → `accounts.json` 的 `url` → 全局 `boot-url.local.txt` 兜底），避免把 A 账号带到 B 的课程页。

注意一个曾经的真实缺陷：v2.1.1 之前 `readBootUrl()` **只读文件首行**，而本仓 `boot-url*.local.txt` 的首行都是 `#` 注释行，等于读到空串、任何自动刷课都报「没有可用课程 URL」；v2.1.1 起改为跳过注释与空行、取首个 `http(s)` 行。

## 当前落地状态

- 第一账号（default）已用脚本写回自己的任务点地址，实测能加载「学生学习页面」，video 与 `knowledge/cards` iframe 正常；
- 第二账号（accB）暂指到课程列表页，等其单独扫码登录后再跑一次 `node refresh-boot-url.mjs accB` 补齐；
- 第三/第四账号按同样步骤处理。
