# 【Bug】超星人脸识别假阳性：弹窗已收起仍提示「检测到人脸识别」，视频永久卡住

> 提交对象：OCS（online-course-script）脚本维护者
> 版本：OCS 5.7.0 鱼鱼版 / `@version` 5.5.0
> 日期：2026-11-23

## 1. 环境

| 项 | 值 |
|---|---|
| 脚本 | OCS 5.7.0 鱼鱼版（本地包），`@version` 5.5.0 |
| 浏览器 | Microsoft Edge 158.0.4370.33 |
| 脚本管理器 | Tampermonkey |
| 站点 | `mooc1.chaoxing.com/mycourse/studentstudy?chapterId=...&courseId=...&clazzid=...` |
| 触发条件 | 该视频**曾经**弹出过一次人脸核验，扫码完成、弹窗关闭之后 |

## 2. 现象

页面上**没有任何可扫的人脸二维码**（弹窗是收起的），脚本却提示：

```
检测到人脸识别，请手动进行识别后脚本才会继续运行。
```

并且**永久等待**：视频停在某个时间点不再前进，人工刷新页面才恢复。实测卡在 `208s / 883s`。

## 3. 复现步骤

1. 打开超星学习页，正常播放一个需要人脸核验的视频；
2. 等到弹出人脸核验，扫码/采集完成，弹窗自行关闭；
3. 让视频再次进入暂停状态（换节、切后台、脚本自身暂停等），或刷新页面后重新进入该章节；
4. 观察：页面无可见二维码，但脚本报上面那句提示，视频不再继续。

## 4. 期望 / 实际

| | 内容 |
|---|---|
| 期望 | 只有当人脸核验弹窗**真的显示在屏幕上**时才判定「需要人脸识别」 |
| 实际 | 只要二维码元素的 `src` 属性有值就判定，无论弹窗是否可见 |

## 5. 根因（DOM 层）

超星把人脸弹窗**常驻在 DOM 里**，收起时只是把外层遮罩设成 `display:none`，**`src` 不会被清空**：

```text
img#fcqrimg            src = /mooc-ans/phone/course/qrc?content=...   ← 一直有值
  └ div.ewmDiv
      └ div.popMain
          └ div.div.popDiv1.wid640.faceCollectQrPopVideo.faceRecognition_0
              └ div.maskDiv1.chapterVideoFaceQrMaskDiv   ← display:none，盒子 0×0
```

弹窗收起后的实测值：

```js
document.querySelector('#fcqrimg').getAttribute('src')            // "/mooc-ans/phone/course/qrc?content=..."
document.querySelector('#fcqrimg').getBoundingClientRect()        // { width: 0, height: 0 }
getComputedStyle(document.querySelector('.chapterVideoFaceQrMaskDiv')).display  // "none"
```

同一条链路里，中继侧（`face.mjs` 的 `DETECT_EXPR`）早就按「可见性 + 祖先隐藏 + 失效遮罩」判定，所以它的状态接口同步显示「没有人脸弹窗」；**只有脚本侧误报**，两边结论互相矛盾。

## 6. 根因（代码层，节选）

`OCS-5.7.0-鱼鱼版.user.js`：

```js
// 5.5.0 原实现（示意，节选）
function hasFaceRecognition() {
  const faces = lib.$$el("#fcqrimg", top$1?.document);
  let active = false;
  for (const face of faces) {
    const src = face.getAttribute("src");
    if (src) { active = true; break; }        // ← 只看 src 有没有值
  }
  return active;
}

function hasNewFaceRecognition() {
  const faces = lib.$$el(".chapterVideoFaceMaskDiv", top$1?.document);
  let active = false;
  for (const face of faces) {
    if (face.style.display !== "none") { active = true; break; }   // ← 只认内联 style，父级类的 display:none 看不到
  }
  return active;
}
```

调用点在视频暂停处（约 19612 行）：

```js
if (hasFaceRecognition()) await waitForFaceRecognition();
if (hasNewFaceRecognition()) await waitForNewFaceRecognition();
```

而 `waitForFaceRecognition()` 是「每 3 秒轮询一次，返回 true 就永远不 resolve」，所以一旦假阳性，就是**永久阻塞**，视频再也起不来。

## 7. 建议修法

判定从「属性是否存在」改成「是否真的画在屏幕上」：

```js
function isFacePopupShown(el) {
  if (!el || el.nodeType !== 1) return false;
  const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    const cs = win.getComputedStyle(n);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
  }
  const r = el.getBoundingClientRect();
  return r.width > 10 && r.height > 10;
}

function isFaceMaskShown(el) {
  if (isFacePopupShown(el)) return true;
  // 遮罩自身可能是 0 尺寸的外壳，退一步看里面的二维码
  const inner = el && typeof el.querySelector === "function"
    ? el.querySelector("#fcqrimg, .faceCollectQrPopVideo")
    : null;
  return !!(inner && isFacePopupShown(inner));
}

// 改两行判定即可，函数名与调用点都不用动
// hasFaceRecognition():    if (src2)            -> if (src2 && isFacePopupShown(face))
// hasNewFaceRecognition(): if (style 判定)      -> if (isFaceMaskShown(face))
```

要点：必须沿 `parentElement` 逐级读 `getComputedStyle`（父级的 class 也能把元素藏起来），最后再用盒子尺寸兜底。

## 8. 修复后的对照验证

同一时刻两个窗口，一个真弹窗、一个已收起：

| 账号 | 弹窗祖先样式 | 二维码盒子 | 旧逻辑 | 修复后 |
|---|---|---|---|---|
| A（弹窗已收起） | `.chapterVideoFaceQrMaskDiv` `display:none` | 0×0 | `true`（**误报**） | `false` ✅ |
| B（真在等人扫） | 祖先全部可见 | 186×186 | `true` | `true` ✅（不误杀） |

修复后 A 的视频恢复正常推进，B 仍然会停下来等人扫。

## 9. 附带一条（同一控件、不影响本条结论）

如果维护者要做「二维码远程扫码」，注意同一站点可能有多个窗口同时挂着有效二维码：遍历所有窗口/端口后不要「第一个命中就 return」，否则第二个窗口的码永远轮不到推送，表现同样是「另一个窗口卡住」。

## 10. 现场证据

```text
# 弹窗已收起时的判定（修复前脚本仍判定为 true）
qr.src      : "/mooc-ans/phone/course/qrc?content=...&realCollectTime=-1"
qr.box      : 0 x 0
mask.display: none
video       : top>iframe>iframe, currentTime 208 / duration 883, paused=true
```

截图与 DOM 转储可另行提供。

## 11. 补充

本问题与网络、题库、账号无关，纯判定逻辑；仅需改 `hasFaceRecognition()` / `hasNewFaceRecognition()` 两处判定即可，风险面很小。
