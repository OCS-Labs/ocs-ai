# PR 描述（可直接粘贴到 ocsjs/ocsjs 的 PR 正文）

**标题建议**：`fix(cx): 人脸采集弹窗收起后不再误判为"检测到人脸识别"`

---

## 问题

超星课程视频在开启人脸识别后，脚本会卡在等待人脸识别，视频不再继续播放；此时页面上**并没有可见的人脸采集弹窗**。

## 复现

1. 打开一门开启了人脸识别的超星课程视频（章节视频），让脚本正常播放；
2. 正常完成一次人脸采集（或等弹窗自己收起）；
3. 弹窗收起后，脚本仍认为"检测到人脸识别"，停在等待，不再继续播放视频。

## 根因

`packages/scripts/src/projects/cx.ts` 的两个判定都**只看 DOM 属性，不看元素是否真的显示**：

```ts
function hasFaceRecognition() {
	const faces = $$el<HTMLImageElement>('#fcqrimg', top?.document);
	let active = false;
	for (const face of faces) {
		const src = face.getAttribute('src');
		if (src) { active = true; break; }   // ← src 不清空就永远为 true
	}
	return active;
}

function hasNewFaceRecognition() {
	const faces = $$el<HTMLImageElement>('.chapterVideoFaceMaskDiv', top?.document);
	let active = false;
	for (const face of faces) {
		if (face.style.display !== 'none') {  // ← 只看内联 style，且不看祖先
			active = true; break;
		}
	}
	return active;
}
```

超星在弹窗收起后**不会清空** `#fcqrimg` 的 `src`，实测该元素的祖先 `.chapterVideoFaceQrMaskDiv` 为 `display:none`、元素盒子 `0x0`，但 `src` 仍在；同理 `.chapterVideoFaceMaskDiv` 的隐藏经常由祖先或 class 完成，内联 `style.display` 仍是空字符串。于是"弹窗已收起"被判定为"检测到人脸识别"。

## 修改

```
 packages/core/src/core/utils/dom.ts    | 35 +++++++++++++++++++++++++++++++++++
 packages/scripts/src/projects/cx.ts    | 33 +++++++++++++++++++++------------
 2 files changed, 56 insertions(+), 12 deletions(-)
```

1. **`core/utils/dom.ts` 新增通用工具 `isElementShown(el)`**：沿祖先链检查 `display:none` / `visibility:hidden` / `opacity:0`，并要求元素自身 `getBoundingClientRect()` 有尺寸；文档不可用时退回内联样式判断。
2. **`cx.ts` 两处判定改为「属性 + 可见」**：`hasFaceRecognition` 要求 `src` 有值**且**元素可见；`hasNewFaceRecognition` 改为 `isFaceMaskShown(mask)`——容器可见即返回 true，容器自身不可见但内部 `#fcqrimg` / `.faceCollectQrPopVideo` 可见时也算（兼容容器 0x0 但内部绝对定位视频可见的结构）。
3. 位置：`cx.ts:2743-2767`（`hasFaceRecognition` / `hasNewFaceRecognition`）、`core/utils/dom.ts` 末尾。

```ts
export function isElementShown(el: Element | null | undefined): boolean {
	if (!el) return false;
	let node: Element | null = el;
	while (node) {
		const view = node.ownerDocument?.defaultView;
		if (view) {
			const style = view.getComputedStyle(node);
			if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
				return false;
			}
		} else if ((node as HTMLElement).style?.display === 'none') {
			return false;
		}
		node = node.parentElement;
	}
	const rect = (el as HTMLElement).getBoundingClientRect?.();
	if (rect && rect.width === 0 && rect.height === 0) return false;
	return true;
}
```

## 风险与兼容性

- **只收窄、不放宽**：新逻辑比旧逻辑更严格，原先判定为 true 的"真弹窗"仍然为 true（可见的弹窗必然 `display != none` 且盒子非 0），因此不会漏报真实人脸识别；可能改变行为的只有"其实已经收起但他仍被判为显示"的假阳性，这正是要修的。
- **后代兜底**：容器 `display:none` 时浏览器中后代必然不可见，工具函数会正确返回 false，不会把收起状态救回来；只有当容器为 `0x0` 但 `display` 仍为 `block`（内部绝对定位）时才依赖内部元素判定。
- **性能**：`getComputedStyle` 会触发布局计算，但该判定每轮检查调用一次（原实现同样每轮遍历匹配元素），祖先链通常 3~5 层，实测无可感知影响；如维护者担心，可只在 `src` 有值时才做可见性判定（当前实现已是该顺序）。
- 未改动任何选择器与业务逻辑，不影响其他项目。

## 测试

- [x] `git apply --check` 同时通过：`5.6.1` tag 的干净树，以及默认分支 `5.0` 当前 head（`5e39679042deb9798cb42e3ff6cb23fc37d37480`）；应用后内容与补丁源文件一致（归一化换行后 sha256 相同）。
- [x] `tsc 4.5.5 --strict --noEmit`（`--noResolve`，隔离模块解析）检查 `core/utils/dom.ts`：**新增代码无任何错误**（仅剩该文件原有的 5 条 `--noResolve` 相关告警）；`cx.ts` 无语法错误。上述检查在 `5.0` head 打补丁后的树上复跑结果相同。
- [x] 逻辑用例 13/13 通过（5.6.1 树、5.0 head 树各跑一遍）（`node a4-logic-test.mjs`，与本文件同目录；它会从补丁后的源码里抽出函数体来跑，不是另抄一份）（fake DOM：祖先 `display:none`、自身 `0x0`、`visibility:hidden`、`opacity:0`、无 `src`、容器 `0x0` 但内部可见、容器 `display:none` 等）。
- [x] 该逻辑已在本人下游产物（5.4.2 基线 + 同名改动）上跑过超星真机回归：弹窗收起后不再卡住，视频继续播放。
- [ ] 本仓库构建产物上的真机回归（需要有人用开启人脸识别的超星账号跑一次）。

## 补充

- 相关位置：`hasFaceRecognition` 的调用点在 `cx.ts:2270-2271`，与 `waitForFaceRecognition` 配套；本次只改判定函数，调用点未动。
- 附件：`a4-face-visibility.patch`（对 5.6.1 执行 `git apply` 即可）、`a4-logic-test.mjs`（逻辑用例）。
- 我这边还有两个同源的小问题（选择器不含裸 `<input>` 导致的填空/简答题跳过，位于 `zhs.ts`），如需要可以另开 PR，不在本次范围内。
