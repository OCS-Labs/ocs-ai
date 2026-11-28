// ==UserScript==
// @name         OCS 自动开始学习（companion）
// @namespace    https://github.com/ocs-ai-helper/ocs-autostart-companion
// @version      1.4.0
// @description  ① 无人值守时自动点掉 OCS 官方脚本的「是否开始自动学习当前章节？」确认框（只点官方确认按钮，等价于手点）；② 防失焦保活：覆盖 document 可见性/焦点判定并每 15s 派发一次合成鼠标活动，避免鼠标移出窗口后超星暂停视频；③ 右下角「答题模型」浮标（省 / 自动 / 准，可拖动、双击复位、只在外层页面显示），点一下切中继的答题模型，简单题用 flash 省钱、难题用 pro 保准。不改官方脚本本体。
// @author       OCS-AI答题包
// @match        *://*.chaoxing.com/*
// @match        *://chaoxing.com/*
// @match        *://*.edu.cn/*
// @match        *://*.org.cn/*
// @match        *://*.xueyinonline.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

/*
 * 设计说明（为什么这么做）：
 *
 * 1) 为什么不用 document 级 MutationObserver 就完事？
 *    官方脚本的 lib.$modal.confirm 最终把节点塞进 custom_window 的
 *    wrapper.attachShadow({ mode: "closed" })，也就是一个 **closed** shadow root。
 *    closed 意味着 document.querySelectorAll 永远看不到弹窗，宿主元素的
 *    .shadowRoot 也恒为 null。所以必须拿到官方脚本自己持有那个 root 的引用：
 *    官方把 root 存在 lib.$elements.root 上，并通过 UMD 导出到 window.OCS.$elements。
 *    第一条路径就是 unsafeWindow.OCS.$elements.root。
 *
 * 2) 第二条路径：在 document-start 抢先包一层 Element.prototype.attachShadow，
 *    把之后创建的 shadow root 全部记下来。这样即使 window.OCS 取不到（不同油猴
 *    管理器的沙箱差异、加载顺序差异），只要我们的 tap 先装上就能拿到 root。
 *    两条路径互为兜底，任一可用即可工作。
 *
 * 3) 为什么用 setTimeout(0) 而不是 requestAnimationFrame 来合并扫描？
 *    本项目是**无人值守**场景，浏览器标签页很可能在后台。后台标签页的 rAF 会被
 *    完全暂停，弹窗就永远点不到；setTimeout 在后台最多被节流到 ~1s，仍然会执行。
 *    「晚 1 秒点」远好于「永远不点」。
 *
 * 4) 误点风险怎么防？三道闸：
 *    a. 必须先找到包含精确文案「是否开始自动学习当前章节」的元素（唯一 marker）；
 *    b. 从 marker 向上找容器，只在容器内找 textContent 归一化后**严格等于**
 *       「开始学习」的 <button>；官方把取消按钮文案定为「我想手动选择章节」，
 *       与「开始学习」字符串互不包含，所以严格相等即可杜绝点到取消；
 *    c. 额外拒绝：命中元素或其祖先带 modal-cancel-button 类名、或文本里出现
 *       「我想手动选择章节」、或 disabled，一律跳过。
 *    绝不点击 .modal-wrapper 本体（那是遮罩，点它等于取消）。
 *
 * 5) 幂等怎么做？WeakSet 记录已处理过的「容器」，点之前先登记再点。这样同一个
 *    弹窗被 observer 连续触发 N 次也只点一次；即使官方有点击动画延迟、弹窗还没
 *    消失，也不会重复点。WeakSet 不阻止 GC，弹窗销毁后自动释放。
 *
 * 6) 总开关关闭时为什么仍然挂 observer？
 *    因为开关是运行时可翻转的（菜单命令）。先把 observer 挂好、扫描函数开头
 *    early-return，比「关闭时拆掉 observer、开启时再装一遍」要健壮得多：
 *    不用维护拆卸状态，翻转后立刻生效，且关闭期间绝不查询 DOM、绝不点击。
 *    代价只是一次 if 判断，可以忽略。
 */
(function () {
  'use strict';

  const LOG_PREFIX = '[OCS-companion]';

  /* ---------------- 可调常量 ---------------- */

  const SWITCH_KEY = 'ocsAutoStart';                 // GM 存储里总开关的键名
  const MARKER_TEXT = '是否开始自动学习当前章节';      // 官方弹窗正文首行，唯一标识
  const CONFIRM_TEXT = '开始学习';                    // 官方确认按钮文案
  const CANCEL_TEXT = '我想手动选择章节';              // 官方取消按钮文案（只用于排除）
  const MAX_UP_LEVELS = 12;                          // 从 marker 向上找容器的最大层数
  const RETRY_TIMES = 20;                            // 有界重试次数
  const RETRY_INTERVAL = 500;                        // 有界重试间隔（毫秒）
  // 官方会注册这些自定义元素（见 OCS-5.7.0-鱼鱼版.user.js:2905 definedCustomElements）。
  // 它们的 connectedCallback 能把「closed shadow root」暴露出来 —— 因为 getRootNode()
  // 对 closed 影子树照样返回那个 ShadowRoot（closed 只隐藏 element.shadowRoot 属性）。
  const TRACKED_ELEMENTS = ['modal-element', 'container-element', 'message-element'];

  /* ---------------- 运行时状态 ---------------- */

  let enabled = readSwitch();
  const capturedRoots = [];      // attachShadow tap 捕获到的 shadow root
  const observedTargets = new WeakSet();  // 已挂 observer 的根，避免重复挂
  const handledContainers = new WeakSet(); // 已处理过的弹窗容器（幂等核心）
  const clickedButtons = new WeakSet();    // 已点过的按钮，双保险
  let scanScheduled = false;
  let warnedMissingRoot = false;
  let ocsAnnounced = false;

  /* ---------------- 开关读写 ---------------- */

  function readSwitch() {
    // 环境探测：非油猴环境（比如直接用浏览器打开）没有 GM_getValue，默认开启
    try {
      if (typeof GM_getValue === 'function') {
        const v = GM_getValue(SWITCH_KEY, true);
        return v === undefined || v === null ? true : Boolean(v);
      }
    } catch (e) {
      // 读取失败按「开」处理：这是降低人工干预的脚本，读不到配置时宁可工作
    }
    return true;
  }

  function writeSwitch(value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(SWITCH_KEY, value);
        return true;
      }
    } catch (e) {
      console.log(LOG_PREFIX + ' 写入开关失败：' + e.message);
    }
    return false;
  }

  function toggleSwitch() {
    enabled = !enabled;
    writeSwitch(enabled);
    console.log(
      LOG_PREFIX + ' 总开关已切换为「' + (enabled ? '开' : '关') + '」' +
      '（' + SWITCH_KEY + '=' + enabled + '）'
    );
    // 由关变开时立刻扫一次，不必等下一次 DOM 变化
    if (enabled) scheduleScan();
  }

  function registerMenu() {
    try {
      if (typeof GM_registerMenuCommand === 'function') {
        // 注意：Tampermonkey 在注册后就固定了菜单文案，之后无法原地刷新，
        // 所以这里把「注册时的状态」写进文案，后续状态变化靠 console.log 告知。
        GM_registerMenuCommand(
          '切换：自动开始学习（当前：' + (enabled ? '开' : '关') + '）',
          toggleSwitch
        );
      }
    } catch (e) {
      // 菜单注册失败不影响主流程
    }
  }

  /* ---------------- 页面窗口与 shadow root 发现 ---------------- */

  function pageWindows() {
    const wins = [];
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow) wins.push(unsafeWindow);
    } catch (e) { /* 某些管理器下 unsafeWindow 访问会抛错 */ }
    try {
      if (typeof window !== 'undefined' && window) wins.push(window);
    } catch (e) { /* ignore */ }
    return wins;
  }

  // 在 document-start 抢占 attachShadow，把 closed shadow root 也记下来。
  // 这是「window.OCS 拿不到」时的兜底路径。
  function installShadowTap() {
    const wins = pageWindows();
    for (let i = 0; i < wins.length; i++) {
      try {
        const win = wins[i];
        const EP = win && win.Element && win.Element.prototype;
        if (!EP || typeof EP.attachShadow !== 'function') continue;
        if (EP.__ocsCompanionTapped) continue;  // 同一原型只包一次
        const original = EP.attachShadow;
        EP.attachShadow = function (init) {
          const root = original.call(this, init);
          try {
            // 只记引用，不做任何 DOM 改动；root 由官方脚本自己管理生命周期
            if (capturedRoots.indexOf(root) === -1) capturedRoots.push(root);
          } catch (e) { /* 记录失败不能影响官方脚本拿 root */ }
          return root;
        };
        EP.__ocsCompanionTapped = true;
      } catch (e) { /* 某些环境禁止改原型，静默降级到 unsafeWindow.OCS 路径 */ }
    }
  }

  // 兜底路径 D：包 customElements.define。
  //   解决 probe-v2 场景 K ——「官方脚本先初始化、companion 后加载」时 tap 装晚、
  //   抓不到已经存在的 closed shadow root。
  //   原理：官方注册 modal-element 等自定义元素时，我们顺手给它的 connectedCallback
  //   套一层，等弹窗挂载那一刻用 getRootNode() 取回 shadow root 并登记。
  //   getRootNode() 对 closed 影子树仍然返回那个 ShadowRoot 对象，所以这条路绕开了
  //   「closed 拿不到 root」的限制；只读不写 DOM，和 attachShadow tap 一样安全。
  // 从一个节点身上取回它所在的 shadow root 并登记。
  //   nodeType 11 = ShadowRoot；nodeType 9 = document（不是影子树，跳过）。
  function captureRootFrom(node) {
    try {
      const root = (node && typeof node.getRootNode === 'function') ? node.getRootNode() : null;
      if (root && root.nodeType === 11 && capturedRoots.indexOf(root) === -1) {
        capturedRoots.push(root);
        // 关键：新拿到一个影子树，必须主动扫一次。
        //   MutationObserver 观察 document 时不会跨 shadow 边界，
        //   影子树内部的 DOM 变化根本不会唤醒扫描；不主动扫就等于没拿到。
        scheduleScan();
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  // 给官方自定义元素的原型套一层 connectedCallback，
  // 在元素进入 shadow 树的那一刻把 shadow root 登记下来。
  function patchElementClass(ctor) {
    try {
      if (!ctor || !ctor.prototype) return;
      const proto = ctor.prototype;
      if (proto.__ocsCompanionConnectedTapped) return;
      const origConnected = proto.connectedCallback;
      proto.connectedCallback = function () {
        captureRootFrom(this);
        if (typeof origConnected === 'function') return origConnected.apply(this, arguments);
      };
      proto.__ocsCompanionConnectedTapped = true;
    } catch (e) { /* ignore */ }
  }

  function installCustomElementTap() {
    const wins = pageWindows();
    for (let i = 0; i < wins.length; i++) {
      try {
        const win = wins[i];
        const CE = win && win.customElements;
        if (!CE || typeof CE.define !== 'function') continue;
        // 情况一：官方已经注册过（companion 装得晚）—— 直接给已注册的类打补丁。
        //   这样下一个弹窗被创建时就能拿到 shadow root。
        for (let k = 0; k < TRACKED_ELEMENTS.length; k++) {
          const name = TRACKED_ELEMENTS[k];
          try {
            const existing = (typeof CE.get === 'function') ? CE.get(name) : null;
            if (existing) patchElementClass(existing);
          } catch (e) { /* ignore */ }
        }
        // 情况二：官方之后才注册 —— 包住 define，将来注册时打补丁。
        if (CE.__ocsCompanionDefineTapped) continue;
        const originalDefine = CE.define.bind(CE);
        CE.define = function (name, ctor, opts) {
          try {
            if (TRACKED_ELEMENTS.indexOf(String(name)) !== -1) patchElementClass(ctor);
          } catch (e) { /* ignore */ }
          return originalDefine(name, ctor, opts);
        };
        CE.__ocsCompanionDefineTapped = true;
      } catch (e) { /* 某些环境禁止改宿主对象，静默降级 */ }
    }
  }

  // 收集所有可能含弹窗的根（shadow root 优先）
  function collectRoots() {
    const roots = [];
    const push = (candidate) => {
      if (!candidate) return;
      if (typeof candidate.querySelectorAll !== 'function') return;
      if (roots.indexOf(candidate) === -1) roots.push(candidate);
    };

    // 路径 A/B：官方脚本导出的 $elements.root（lib 内部同一对象引用）
    const wins = pageWindows();
    for (let i = 0; i < wins.length; i++) {
      try {
        const ocs = wins[i].OCS;
        const el = ocs && ocs.$elements;
        if (el && el.root) {
          push(el.root);
          if (!ocsAnnounced) {
            ocsAnnounced = true;
            console.log(LOG_PREFIX + ' 已定位 OCS 弹窗挂载点（OCS.$elements.root），开始监听');
          }
        }
      } catch (e) { /* ignore */ }
    }

    // 路径 B2：官方面板「点击注入全局变量」会挂 unsafeWindow.OCS_CONTEXT = self
    //   （见 OCS-5.7.0-鱼鱼版.user.js:10791），self 上同样有 $elements。
    //   这是第三条可选路径：只有当用户在官方设置面板里点过那个调试按钮才存在，
    //   但成本极低，加上不影响任何现有行为。
    for (let i = 0; i < wins.length; i++) {
      try {
        const ctx = wins[i].OCS_CONTEXT;
        const el = ctx && ctx.$elements;
        if (el && el.root) push(el.root);
      } catch (e) { /* ignore */ }
    }

    // 路径 C：attachShadow tap 捕获的 root
    for (let i = 0; i < capturedRoots.length; i++) push(capturedRoots[i]);

    return roots;
  }

  /* ---------------- observer 与扫描调度 ---------------- */

  function attachObserver(target) {
    if (!target || observedTargets.has(target)) return;
    if (typeof MutationObserver !== 'function') return;
    try {
      const mo = new MutationObserver(scheduleScan);
      // 弹窗插入、按钮文案渲染、custom element connectedCallback 都可能改 DOM，
      // 用 childList + subtree + characterData 全量覆盖，任何变化都触发一次合并扫描
      mo.observe(target, { childList: true, subtree: true, characterData: true });
      observedTargets.add(target);
    } catch (e) { /* 某些节点不允许 observe，跳过即可 */ }
  }

  // 合并触发：一次 DOM 变更风暴只扫描一次，避免 observer 重入风暴
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    const run = () => {
      scanScheduled = false;
      try {
        scan();
      } catch (e) {
        // 扫描异常绝不能打断 observer 循环，否则脚本就永久哑了
        console.log(LOG_PREFIX + ' 扫描异常（已忽略）：' + (e && e.message));
      }
    };
    // 见文件头说明 3)：刻意不用 requestAnimationFrame
    setTimeout(run, 0);
  }

  /* ---------------- DOM 匹配 ---------------- */

  function elementsOf(root) {
    try {
      return Array.prototype.slice.call(root.querySelectorAll('*'));
    } catch (e) {
      return [];
    }
  }

  function textOf(node) {
    if (!node) return '';
    const t = node.textContent;
    return typeof t === 'string' ? t : '';
  }

  // 归一化：去掉所有空白，这样「开始 学习」「 开始学习 」都算严格等于同一个词。
  // 注意绝不做「包含」判断 —— 包含判断才会把两个按钮混淆。
  function normalize(text) {
    return String(text == null ? '' : text).replace(/\s+/g, '');
  }

  // 找「最深」的命中元素，而不是最先遇到的。
  //   ⚠ 必须先序遍历 + 取最深：elementsOf 是 querySelectorAll('*')，返回顺序是
  //   先序（外层在前）。如果直接返回第一个命中，拿到的会是整棵影子树的最外层
  //   <container-element>（它 textContent 里含弹窗全部文字），接着
  //   findModalContainer 向上 0 层就命中，container 变成整棵树，
  //   findConfirmButton 再 querySelectorAll('button') 扫全树 —— 页面上任何一个
  //   同名「开始学习」按钮都会先被点到。取最深命中可以让 container 收敛到
  //   弹窗自身的 body/footer 范围。
  //   这是审核员用 T1/T4a 诱饵场景实测出来的问题（confirmClicks=0 / decoyClicks=1）。
  function findMarker(root) {
    const all = elementsOf(root);
    let best = null;
    let bestDepth = -1;
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (textOf(el).indexOf(MARKER_TEXT) === -1) continue;
      let depth = 0;
      let cur = el;
      while (cur && cur !== root) {
        depth++;
        cur = cur.parentNode;
      }
      if (depth > bestDepth) {
        bestDepth = depth;
        best = el;
      }
    }
    return best;
  }

  function isCancelLike(el) {
    // ⚠ 只看元素自身，绝不沿祖先链看文本。
    //   官方把「我想手动选择章节」和「开始学习」两个按钮放在同一个 footer 里，
    //   如果判断「某个祖先的 textContent 含取消文案」，确认按钮会被自己的兄弟按钮
    //   连坐，导致永远点不上（这是写测试时实测踩到的坑，不是理论风险）。
    //   关闭按钮的文案与确认文案互不包含且严格相等比较，所以只看自身足够。
    try {
      const cls = el.className;
      if (typeof cls === 'string' && cls.indexOf('modal-cancel-button') !== -1) return true;
    } catch (e) { /* ignore */ }
    return normalize(textOf(el)) === CANCEL_TEXT;
  }

  function findConfirmButton(container) {
    let list = [];
    try {
      list = Array.prototype.slice.call(container.querySelectorAll('button'));
    } catch (e) {
      return null;
    }
    for (let i = 0; i < list.length; i++) {
      const btn = list[i];
      if (!btn) continue;
      if (btn.disabled) continue;
      if (normalize(textOf(btn)) !== CONFIRM_TEXT) continue;  // 严格等于，绝不模糊匹配
      if (isCancelLike(btn)) continue;
      return btn;
    }
    return null;
  }

  // 从 marker 向上找「同时含有确认按钮」的最近容器
  function findModalContainer(marker, root) {
    let cur = marker;
    let depth = 0;
    while (cur && depth <= MAX_UP_LEVELS) {
      if (cur === root) return null;           // 走过头了，说明容器不在这棵树上
      if (findConfirmButton(cur)) return cur;
      cur = cur.parentNode;
      depth++;
    }
    return null;
  }

  function clickElement(el) {
    try {
      if (typeof el.click === 'function') {
        el.click();               // 会触发官方绑定的 onclick
        return true;
      }
    } catch (e) { /* 落到下面 dispatchEvent 兜底 */ }
    try {
      const win = pageWindows()[0] || (typeof window !== 'undefined' ? window : null);
      const MouseEventCtor = win && win.MouseEvent;
      if (MouseEventCtor) {
        el.dispatchEvent(new MouseEventCtor('click', { bubbles: true, cancelable: true }));
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  /* ---------------- 主扫描 ---------------- */

  function scanRoot(root) {
    const marker = findMarker(root);
    if (!marker) return false;

    const container = findModalContainer(marker, root);
    if (!container) return false;
    if (handledContainers.has(container)) return false;   // 幂等闸 1

    const btn = findConfirmButton(container);
    if (!btn) return false;
    if (clickedButtons.has(btn)) return false;            // 幂等闸 2

    // 点之前再确认一次：容器里 marker 仍在、按钮文案仍严格匹配
    if (textOf(container).indexOf(MARKER_TEXT) === -1) return false;
    if (normalize(textOf(btn)) !== CONFIRM_TEXT) return false;

    // 先登记再点击，防止 click 同步触发的 DOM 变更再次进入扫描
    handledContainers.add(container);
    clickedButtons.add(btn);

    const ok = clickElement(btn);
    console.log(
      LOG_PREFIX + ' 已点击「' + CONFIRM_TEXT + '」按钮' +
      (ok ? '（等价于用户手点官方确认）' : '（点击失败，可能已被官方移除）')
    );
    return ok;
  }

  function scan() {
    const shadowRoots = collectRoots();

    // observer 先挂好（与开关无关），这样运行中翻开开关能立刻生效
    for (let i = 0; i < shadowRoots.length; i++) attachObserver(shadowRoots[i]);
    try {
      if (typeof document !== 'undefined' && document) attachObserver(document);
    } catch (e) { /* ignore */ }

    if (!enabled) return;   // 总开关关：不查 DOM、不点任何东西

    for (let i = 0; i < shadowRoots.length; i++) {
      if (scanRoot(shadowRoots[i])) return;   // 一次只处理一个弹窗
    }

    // 兜底：官方 modal 的 parent 是 start.$win.container || $elements.root || document.body。
    // 当前两个都取不到时它会挂到 document.body，所以「没有任何 shadow root」时扫 document。
    // 有 shadow root 时不扫 document，避免在普通页面上做全量 DOM 遍历。
    if (shadowRoots.length === 0 && typeof document !== 'undefined' && document) {
      scanRoot(document);
    }
  }

  /* ---------------- 防失焦保活（v1.1.0 新增） ---------------- */
  /*
   * 为什么需要这一段：
   *   超星的播放器会在「页面失去焦点 / 被切到后台 / 长时间没有鼠标活动」时暂停视频，
   *   并弹出「检测到浏览器最小化/切屏，脚本可能无法正常运行，请保持网课页面在前台」。
   *   OCS 官方脚本里没有任何防失焦代码（全文件 SetCursorPos / jiggle / 防挂机 0 命中，
   *   mousemove 仅 5 处且全是面板拖拽与提示文案），启动参数里的
   *   --disable-background-timer-throttling 等只关浏览器内核节流，管不到页面 JS 的
   *   document.hasFocus() / visibilityState 判定。所以只能在本页面上下文里做两件事：
   *
   *     (1) 把 document.hidden / webkitHidden / visibilityState / webkitVisibilityState
   *         覆盖成「一直可见」，把 document.hasFocus() 覆盖成「一直有焦点」；
   *     (2) 定时派发合成 mousemove / pointermove / mouseover，让「无鼠标活动」计时器
   *         不断被清零。
   *
   *   两者都只是改写宿主对象属性 + 派发事件：不碰 video 元素、不改官方脚本、
   *   不发任何网络请求、不读写页面存储，因此可以随时用菜单项关掉。
   *
   * 已知限制（写清楚，避免以后把「环境问题」误判成「补丁失效」）：
   *   - 合成事件 isTrusted 恒为 false。若超星改成只认 isTrusted 的输入，第 (2) 条会失效，
   *     第 (1) 条仍有效（绝大多数播放器只判 hidden/visibilityState/hasFocus）。
   *   - 窗口被真正最小化时浏览器可能整页节流甚至冻结，页面内脚本救不了；
   *     本补丁针对的是「窗口还在、但鼠标移出/窗口失去焦点」这一种情况。
   *   - 只作用于被注入的那个 frame。chaoxing 的播放器在 iframe 里，靠 Tampermonkey
   *     向所有 frame 注入来覆盖；所以本脚本**不能**加 @noframes。
   */

  const KEEPALIVE_KEY = 'ocsKeepAlive';
  const HEARTBEAT_MS = 15000;

  let keepAliveEnabled = readBool(KEEPALIVE_KEY, true);

  function readBool(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') {
        const v = GM_getValue(key, fallback);
        return v === undefined || v === null ? fallback : Boolean(v);
      }
    } catch (e) { /* 非油猴环境按默认值 */ }
    return fallback;
  }

  function writeBool(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  // 把 document 的可见性/焦点判定改成常量。返回成功覆盖的属性个数（0 表示本环境不允许改）。
  function forceVisibleDocument(doc) {
    if (!doc) return 0;
    let count = 0;
    const define = (name, getter) => {
      try {
        Object.defineProperty(doc, name, { configurable: true, get: getter });
        count++;
      } catch (e) { /* 属性不可配置：跳过，不影响其余覆盖 */ }
    };
    define('hidden', () => false);
    define('webkitHidden', () => false);
    define('visibilityState', () => 'visible');
    define('webkitVisibilityState', () => 'visible');
    try {
      if (typeof doc.hasFocus === 'function') {
        doc.hasFocus = function () { return true; };
        count++;
      }
    } catch (e) { /* ignore */ }
    return count;
  }

  // 派发一次「人还在」的合成活动事件。coords 在视口内随机，避免固定坐标被模式识别。
  function dispatchActivity(win, doc) {
    if (!win || !doc) return false;
    let sent = false;
    const x = 40 + Math.floor(Math.random() * Math.max(1, (win.innerWidth || 800) - 80));
    const y = 40 + Math.floor(Math.random() * Math.max(1, (win.innerHeight || 600) - 80));
    const fire = (target, type, Ctor) => {
      if (!target || typeof target.dispatchEvent !== 'function') return;
      try {
        let ev = null;
        if (typeof Ctor === 'function') {
          ev = new Ctor(type, {
            bubbles: true, cancelable: false, view: win,
            clientX: x, clientY: y, screenX: x, screenY: y,
          });
        }
        if (ev) { target.dispatchEvent(ev); sent = true; }
      } catch (e) { /* 单个目标失败不影响其他目标 */ }
    };
    const MouseEv = win.MouseEvent;
    const PointerEv = win.PointerEvent;
    // 1) 文档级：覆盖监听在 document 上的「全局无操作」计时器
    fire(doc, 'mousemove', MouseEv);
    fire(doc, 'pointermove', PointerEv);
    fire(doc, 'mouseover', MouseEv);
    // 2) 元素级：覆盖挂在内层容器/播放器上的监听（超星播放器常把监听挂在容器上）
    let videos = [];
    try { videos = Array.prototype.slice.call(doc.querySelectorAll('video'), 0, 3); } catch (e) { videos = []; }
    for (let i = 0; i < videos.length; i++) {
      fire(videos[i], 'mousemove', MouseEv);
      fire(videos[i], 'mouseover', MouseEv);
    }
    return sent;
  }

  // 还原被覆盖的属性：删掉实例上的自有属性，原型上的原始 getter / 方法重新生效。
  function restoreVisibleDocument(doc) {
    if (!doc) return;
    const names = ['hidden', 'webkitHidden', 'visibilityState', 'webkitVisibilityState', 'hasFocus'];
    for (let i = 0; i < names.length; i++) {
      try { delete doc[names[i]]; } catch (e) { /* ignore */ }
    }
  }

  function keepAliveTick() {
    if (!keepAliveEnabled) return;
    const wins = pageWindows();
    for (let i = 0; i < wins.length; i++) {
      try {
        const win = wins[i];
        if (!win || !win.document) continue;
        // 每轮都重试一次覆盖：极端情况下页面自己又把属性写回去
        const n = forceVisibleDocument(win.document);
        dispatchActivity(win, win.document);
        if (n > 0 && !keepAliveAnnounced) {
          keepAliveAnnounced = true;
          console.log(
            LOG_PREFIX + ' 防失焦保活已生效（已覆盖 ' + n + ' 个可见性/焦点属性，' +
            '每 ' + (HEARTBEAT_MS / 1000) + 's 派发一次合成鼠标活动）'
          );
        }
      } catch (e) { /* 单窗口失败继续 */ }
    }
  }

  let keepAliveAnnounced = false;
  let keepAliveTimer = null;

  function startKeepAlive() {
    if (keepAliveTimer) return;
    keepAliveTick();
    keepAliveTimer = setInterval(keepAliveTick, HEARTBEAT_MS);
  }

  function toggleKeepAlive() {
    keepAliveEnabled = !keepAliveEnabled;
    writeBool(KEEPALIVE_KEY, keepAliveEnabled);
    console.log(
      LOG_PREFIX + ' 防失焦保活已' + (keepAliveEnabled ? '开启' : '关闭') +
      '（' + KEEPALIVE_KEY + '=' + keepAliveEnabled + '）'
    );
    if (keepAliveEnabled) {
      startKeepAlive();
    } else {
      // 关掉时必须真的还原，否则「关闭」只是停止派发事件、页面仍被误判为一直可见
      if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
      const wins = pageWindows();
      for (let i = 0; i < wins.length; i++) {
        try { restoreVisibleDocument(wins[i] && wins[i].document); } catch (e) { /* ignore */ }
      }
    }
  }

  function installKeepAlive() {
    // 覆盖要在 document-start 就位：官方/超星可能第一帧就读 visibilityState 决定是否暂停
    if (keepAliveEnabled) {
      keepAliveTick();
      startKeepAlive();
    }
    try {
      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand(
          '切换：防失焦保活（当前：' + (keepAliveEnabled ? '开' : '关') + '）',
          toggleKeepAlive
        );
      }
    } catch (e) { /* ignore */ }
    // 焦点/可见性真的变化时立刻补一次活动，缩短「已经暂停」的窗口
    try {
      if (typeof document !== 'undefined' && document && document.addEventListener) {
        document.addEventListener('visibilitychange', keepAliveTick, true);
      }
      if (typeof window !== 'undefined' && window && window.addEventListener) {
        window.addEventListener('blur', keepAliveTick, true);
        window.addEventListener('focus', keepAliveTick, true);
      }
    } catch (e) { /* ignore */ }
  }

  /* ---------------- ③ 答题模型浮标（省 / 自动 / 准） ---------------- */

  // 为什么不去改 OCS 官方浮窗：官方 UI 在 closed shadow root 里、由打包后的 Vue
  // 渲染，往里塞节点既要跟它抢 DOM，又会在官方脚本更新后消失。这里自建一个独立
  // 浮标，只通过中继的 /mode 接口切答题模型，和官方 UI 互不干扰。
  // 为什么不用 fetch：学习通是 https，页面里请求 http://127.0.0.1 属于混合内容，
  // 会被浏览器直接拦掉；必须用 GM_xmlhttpRequest（跨域走管理器，不受混合内容限制）。
  const RELAY_KEY = 'ocsRelayBase';
  const WIDGET_KEY = 'ocsModeWidget';
  const DEFAULT_RELAY = 'http://127.0.0.1:8787';
  const MODE_TIMEOUT_MS = 8000;
  const MODE_POLL_MS = 15000;
  const MODE_SHORT = { easy: '省', auto: '自动', hard: '准' };
  const POS_KEY = 'ocsModeWidgetPos';   // 浮标位置（拖动后记住，下次打开还在原地）

  let widgetEnabled = readWidgetEnabled();
  let widgetHost = null;
  let widgetRoot = null;
  let widgetTimer = null;
  // providers = 中继返回的供应商清单（脱敏），provider = 浮窗选的（''=默认线路），providerActive = 实际生效的那家
  let modeState = { ok: false, mode: 'auto', label: '', hint: '', busy: false, old: false, provider: '', providerActive: '', providers: [] };

  function relayBase() {
    try {
      if (typeof GM_getValue === 'function') {
        const v = String(GM_getValue(RELAY_KEY, '') || '').trim();
        if (v) return v.replace(/\/+$/, '');
      }
    } catch (e) { /* ignore */ }
    return DEFAULT_RELAY;
  }

  function readWidgetEnabled() {
    try {
      if (typeof GM_getValue === 'function') {
        const v = GM_getValue(WIDGET_KEY, true);
        return v === undefined || v === null ? true : Boolean(v);
      }
    } catch (e) { /* ignore */ }
    return true;
  }

  // 统一请求口：优先 GM_xmlhttpRequest（能发 http://127.0.0.1），没有就退回 fetch
  function relayRequest(path, options, cb) {
    const method = (options && options.method) || 'GET';
    const body = options && options.body;
    const url = relayBase() + path;
    const headers = body ? { 'content-type': 'application/json' } : {};
    let settled = false;
    const done = (err, res) => {
      if (settled) return;
      settled = true;
      cb(err, res);
    };
    if (typeof GM_xmlhttpRequest === 'function') {
      try {
        GM_xmlhttpRequest({
          method: method,
          url: url,
          headers: headers,
          data: body ? JSON.stringify(body) : undefined,
          timeout: MODE_TIMEOUT_MS,
          onload: function (res) {
            let data = null;
            try { data = JSON.parse(res.responseText); } catch (e) { data = null; }
            done(null, { status: res.status, data: data });
          },
          onerror: function () { done(new Error('network')); },
          ontimeout: function () { done(new Error('timeout')); },
        });
        return;
      } catch (e) { /* 管理器不支持时继续走 fetch */ }
    }
    try {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(function () { try { ctl.abort(); } catch (e) {} }, MODE_TIMEOUT_MS) : null;
      fetch(url, {
        method: method,
        headers: headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: ctl ? ctl.signal : undefined,
      }).then(function (r) {
        return r.text().then(function (t) {
          let data = null;
          try { data = JSON.parse(t); } catch (e) { data = null; }
          done(null, { status: r.status, data: data });
        });
      }).catch(function (e) { done(e); }).then(function () {
        if (timer) clearTimeout(timer);
      });
    } catch (e) {
      done(e);
    }
  }

  const WIDGET_CSS =
    ':host{all:initial}' +
    '.pill{position:fixed;right:16px;bottom:16px;z-index:2147483600;max-width:calc(100vw - 24px);' +
    'font:12px/1.4 -apple-system,"Segoe UI",Roboto,"Microsoft YaHei",sans-serif;' +
    'background:rgba(28,30,36,.92);color:#e8eaef;border-radius:12px;padding:8px 10px;' +
    'box-shadow:0 6px 20px rgba(0,0,0,.28);user-select:none;min-width:132px}' +
    '.head{display:flex;align-items:center;gap:6px;margin-bottom:6px;cursor:move;touch-action:none}' +
    '.dot{width:7px;height:7px;border-radius:50%;background:#8b8f98;flex:none}' +
    '.dot.ok{background:#3ecf8e}.dot.bad{background:#f0616d}' +
    '.ttl{flex:1;font-weight:600;letter-spacing:.3px;white-space:nowrap}' +
    '.fold{cursor:pointer;background:none;border:0;color:#9aa0ab;font-size:13px;padding:0 2px;line-height:1}' +
    '.sel{width:100%;margin:0 0 6px;box-sizing:border-box;cursor:pointer;border:1px solid rgba(255,255,255,.14);' +
    'background:rgba(255,255,255,.06);color:#d8dbe2;border-radius:7px;padding:3px 4px;font-size:11px;max-width:190px}' +
    '.sel:disabled{opacity:.5;cursor:not-allowed}' +
    '.btns{display:flex;gap:4px}' +
    '.btns button{flex:1;cursor:pointer;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);' +
    'color:#d8dbe2;border-radius:7px;padding:4px 0;font-size:12px;transition:background .15s,color .15s}' +
    '.btns button:hover{background:rgba(255,255,255,.14)}' +
    '.btns button.on{background:#3b82f6;border-color:#3b82f6;color:#fff;font-weight:600}' +
    '.btns button[disabled]{opacity:.45;cursor:not-allowed}' +
    '.hint{margin-top:6px;color:#9aa0ab;font-size:11px;max-width:190px;word-break:break-all}' +
    '.collapsed .btns,.collapsed .hint{display:none}' +
    '.collapsed .head{margin-bottom:0}';

  function el(tag, cls, txt) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt !== undefined) n.textContent = txt;
    return n;
  }

  // 节点引用直接存下来（不用 querySelector）：既少一次 DOM 查询，也让它能在
  // 没有真实浏览器的自测环境里跑通。
  const refs = { pill: null, dot: null, hint: null, fold: null, gear: null, sel: null, btns: [] };

  /* ---------------- 浮标位置：拖动 + 记忆 ---------------- */

  // 为什么需要拖动：OCS 页面右下角本身就有官方浮窗/重播按钮，固定挂在右下角必然
  // 互相压住 —— 压住上层就点不到下面的模式按钮。所以位置改成用户自己摆，并记在
  // GM 存储里，下次进页面还在原地；双击标题栏回到默认位置。
  let dragState = null;
  let dragEndAt = 0;   // 拖动刚结束的时间点，用来吞掉随之而来的误触 click

  // 学习通页面是 iframe 套 iframe，脚本会在每一层都注入一次；如果每层都画一个浮标，
  // 各层的右下角在同一块屏幕上叠加，看起来就是"两个浮标重叠、点不准"。
  // 所以只让最外层窗口画浮标（document-start 时 window.top 跨域会抛错，此时按"不是顶层"处理）。
  function isTopFrame() {
    try {
      if (typeof window === 'undefined' || !window) return true;
      const top = window.top;
      if (!top) return true;
      return top === window || top === window.self;
    } catch (e) {
      return false;
    }
  }

  function readPos() {
    try {
      if (typeof GM_getValue === 'function') {
        const raw = GM_getValue(POS_KEY, '');
        if (raw && typeof raw === 'string') {
          const o = JSON.parse(raw);
          if (o && isFinite(o.left) && isFinite(o.top)) return { left: o.left, top: o.top };
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function savePos(pos) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(POS_KEY, pos ? JSON.stringify(pos) : '');
    } catch (e) { /* ignore */ }
  }

  function clampPos(left, top) {
    const vw = (typeof window !== 'undefined' && window && window.innerWidth) || 1024;
    const vh = (typeof window !== 'undefined' && window && window.innerHeight) || 768;
    const w = (refs.pill && refs.pill.offsetWidth) || 150;
    const h = (refs.pill && refs.pill.offsetHeight) || 72;
    const maxLeft = Math.max(0, vw - w - 4);
    const maxTop = Math.max(0, vh - h - 4);
    return {
      left: Math.min(Math.max(0, left), maxLeft),
      top: Math.min(Math.max(0, top), maxTop),
    };
  }

  function applyPos(pos) {
    if (!refs.pill || !refs.pill.style) return;
    if (!pos) {
      refs.pill.style.left = '';
      refs.pill.style.top = '';
      refs.pill.style.right = '';
      refs.pill.style.bottom = '';
      return;
    }
    const p = clampPos(pos.left, pos.top);
    refs.pill.style.left = p.left + 'px';
    refs.pill.style.top = p.top + 'px';
    refs.pill.style.right = 'auto';
    refs.pill.style.bottom = 'auto';
  }

  function bindDrag(head) {
    if (!head || !head.addEventListener) return;
    const THRESHOLD = 4;   // 小于 4px 算点击，不算拖动

    const onMove = function (ev) {
      if (!dragState) return;
      const pt = (ev.touches && ev.touches[0]) ? ev.touches[0] : ev;
      if (!pt || pt.clientX === undefined) return;
      const dx = pt.clientX - dragState.x;
      const dy = pt.clientY - dragState.y;
      if (!dragState.moved && Math.abs(dx) + Math.abs(dy) < THRESHOLD) return;
      dragState.moved = true;
      dragState.pos = clampPos(dragState.left + dx, dragState.top + dy);
      applyPos(dragState.pos);
      if (ev.cancelable) ev.preventDefault();
    };

    const onUp = function () {
      if (!dragState) return;
      const moved = dragState.moved;
      const pos = dragState.pos;
      dragState = null;
      if (document && document.removeEventListener) {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('mouseup', onUp, true);
        document.removeEventListener('touchmove', onMove, true);
        document.removeEventListener('touchend', onUp, true);
      }
      if (moved && pos) {
        savePos(pos);
        dragEndAt = Date.now();
      }
    };

    const onDown = function (ev) {
      if (ev && ev.button !== undefined && ev.button !== 0) return;
      const pt = (ev.touches && ev.touches[0]) ? ev.touches[0] : ev;
      if (!pt || pt.clientX === undefined) return;
      const rect = (refs.pill && refs.pill.getBoundingClientRect)
        ? refs.pill.getBoundingClientRect()
        : { left: 0, top: 0 };
      dragState = { x: pt.clientX, y: pt.clientY, left: rect.left || 0, top: rect.top || 0, moved: false, pos: null };
      if (document && document.addEventListener) {
        document.addEventListener('mousemove', onMove, true);
        document.addEventListener('mouseup', onUp, true);
        document.addEventListener('touchmove', onMove, { capture: true, passive: false });
        document.addEventListener('touchend', onUp, true);
      }
    };

    head.addEventListener('mousedown', onDown, true);
    head.addEventListener('touchstart', onDown, { capture: true, passive: false });
    // 双击标题栏 = 回到默认右下角（万一拖到犄角旮旯找不回来）
    head.addEventListener('dblclick', function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      savePos(null);
      applyPos(null);
    }, true);
  }

  function buildWidget() {
    if (!document || !document.body) return;
    if (widgetHost && widgetHost.parentNode) return;
    // 同一页面被重复注入时（SPA 路由切换、油猴二次执行），旧浮标还留在 DOM 里，
    // 两个浮标叠在同一个右下角 → 看起来"重叠"、点到的可能是旧的。先把旧的摘掉。
    try {
      const olds = document.querySelectorAll ? document.querySelectorAll('#ocs-answer-mode-widget') : [];
      for (let i = 0; i < olds.length; i++) {
        if (olds[i] && olds[i].parentNode) olds[i].parentNode.removeChild(olds[i]);
      }
    } catch (e) { /* ignore */ }
    widgetHost = document.createElement('div');
    widgetHost.id = 'ocs-answer-mode-widget';
    widgetHost.style.cssText = 'all:initial;position:fixed;right:0;bottom:0;z-index:2147483600;';
    widgetRoot = widgetHost.attachShadow ? widgetHost.attachShadow({ mode: 'open' }) : null;
    if (!widgetRoot) widgetRoot = widgetHost; // 老内核没有 shadow DOM：直接插（可能被页面 CSS 干扰，但能用）

    const style = el('style');
    style.textContent = WIDGET_CSS;
    widgetRoot.appendChild(style);

    const pill = el('div', 'pill');
    const head = el('div', 'head');
    const dot = el('span', 'dot');
    const ttl = el('span', 'ttl', '答题模型');
    const gear = el('button', 'fold', '⚙');
    gear.setAttribute('title', '打开中继设置页：加供应商 / 填密钥 / 测连通');
    const fold = el('button', 'fold', '–');
    fold.setAttribute('title', '折叠/展开');
    head.appendChild(dot);
    head.appendChild(ttl);
    head.appendChild(gear);
    head.appendChild(fold);

    const btns = el('div', 'btns');
    const mk = (mode, label, title) => {
      const b = el('button', '', label);
      b.setAttribute('data-mode', mode);
      b.setAttribute('title', title);
      b.addEventListener('click', function (ev) {
        if (Date.now() - dragEndAt < 300) return;   // 刚拖完，这次 click 是误触
        if (ev && ev.preventDefault) ev.preventDefault();
        if (ev && ev.stopPropagation) ev.stopPropagation();
        applyMode(mode);
      }, true);
      return b;
    };
    const bEasy = mk('easy', '省', '只用便宜的快模型');
    const bAuto = mk('auto', '自动', '按题目难度自动分级');
    const bHard = mk('hard', '准', '一律用强模型');
    btns.appendChild(bEasy);
    btns.appendChild(bAuto);
    btns.appendChild(bHard);

    // 供应商下拉：默认线路 + 中继 config.providers 里的每一家（脱敏清单来自 GET /mode）
    const sel = el('select', 'sel');
    sel.setAttribute('title', '用哪一家答题；「默认线路」= config.json 里的顶层地址+密钥');
    sel.addEventListener('change', function (ev) {
      if (Date.now() - dragEndAt < 300) return;   // 刚拖完，这次是误触
      if (ev && ev.stopPropagation) ev.stopPropagation();
      applyProvider(sel.value);
    }, true);

    const hint = el('div', 'hint', '连接中…');
    pill.appendChild(head);
    pill.appendChild(sel);
    pill.appendChild(btns);
    pill.appendChild(hint);
    widgetRoot.appendChild(pill);
    document.body.appendChild(widgetHost);

    refs.pill = pill;
    refs.dot = dot;
    refs.hint = hint;
    refs.fold = fold;
    refs.gear = gear;
    refs.sel = sel;
    refs.btns = [bEasy, bAuto, bHard];

    applyPos(readPos());
    bindDrag(head);
    try {
      if (typeof window !== 'undefined' && window && window.addEventListener) {
        window.addEventListener('resize', function () {
          const p = readPos();
          if (p) applyPos(p);
        });
      }
    } catch (e) { /* ignore */ }

    gear.addEventListener('click', function (ev) {
      if (Date.now() - dragEndAt < 300) return;   // 刚拖完，这次 click 是误触
      if (ev && ev.preventDefault) ev.preventDefault();
      if (ev && ev.stopPropagation) ev.stopPropagation();
      const url = relayBase() + '/settings';
      try {
        if (window && typeof window.open === 'function') window.open(url, '_blank');
        else if (typeof GM_openInTab === 'function') GM_openInTab(url, { active: true });
      } catch (e) { /* ignore */ }
      console.log(LOG_PREFIX + ' 打开设置页：' + url);
    }, true);

    fold.addEventListener('click', function () {
      if (Date.now() - dragEndAt < 300) return;   // 刚拖完，这次 click 是误触
      const collapsed = refs.pill.classList.toggle('collapsed');
      refs.fold.textContent = collapsed ? '+' : '–';
    }, true);

    renderWidget();
    refreshMode();
    startModePolling();
  }

  function renderWidget() {
    if (!widgetRoot || !refs.pill) return;
    if (refs.dot) refs.dot.className = 'dot' + (modeState.busy ? '' : (modeState.ok ? ' ok' : ' bad'));
    for (let i = 0; i < refs.btns.length; i++) {
      const b = refs.btns[i];
      const m = b.getAttribute('data-mode');
      if (m === modeState.mode) b.classList.add('on');
      else b.classList.remove('on');
      b.disabled = Boolean(modeState.busy);
    }
    renderProviders();
    if (refs.hint) {
      if (modeState.busy) refs.hint.textContent = '切换中…';
      else if (modeState.ok) refs.hint.textContent = modeState.label || MODE_SHORT[modeState.mode] || '';
      else if (modeState.old) refs.hint.textContent = '中继版本过旧：重启服务后可用';
      else refs.hint.textContent = '中继未连接（' + relayBase() + '）';
    }
  }

  // 供应商下拉：只在清单变化时重建 option（避免轮询把用户正在点的下拉刷没）
  function renderProviders() {
    const sel = refs.sel;
    if (!sel) return;
    const list = Array.isArray(modeState.providers) ? modeState.providers : [];
    const sig = list.map(function (p) { return p.name + ':' + (p.model || '') + ':' + (p.hardModel || ''); }).join('|');
    if (sel.__sig !== sig) {
      sel.__sig = sig;
      while (sel.firstChild) sel.removeChild(sel.firstChild);
      const o0 = el('option', '', '默认线路');
      o0.value = '';
      sel.appendChild(o0);
      for (let i = 0; i < list.length; i++) {
        const p = list[i] || {};
        const o = el('option', '', String(p.name || '') + (p.vision ? ' 👁' : ''));
        o.value = String(p.name || '');
        o.setAttribute('title', (p.model ? '省档 ' + p.model : '') + (p.hardModel ? ' / 准档 ' + p.hardModel : '') + (p.vision ? ' / 支持图片' : ''));
        sel.appendChild(o);
      }
    }
    // 选中项按「实际生效的那家」显示：没配供应商就停在默认线路
    const active = String(modeState.providerActive || '');
    const want = active && active !== '默认' ? active : '';
    if (sel.value !== want) sel.value = want;
    sel.disabled = Boolean(modeState.busy) || !modeState.ok;
  }

  // 切供应商：只改供应商，不动档位（省/自动/准保持原样）
  function applyProvider(name) {
    if (modeState.busy) return;
    modeState.busy = true;
    renderWidget();
    const prev = { provider: modeState.provider, providerActive: modeState.providerActive, label: modeState.label };
    relayRequest('/mode', { method: 'POST', body: { provider: String(name || '') } }, function (err, res) {
      modeState.busy = false;
      if (err || !res || res.status !== 200 || !res.data || !res.data.ok) {
        modeState.provider = prev.provider;
        modeState.providerActive = prev.providerActive;
        modeState.label = prev.label;
        modeState.ok = false;
        modeState.old = Boolean(res && (res.status === 404 || res.status === 405));
        renderWidget();
        refreshMode();
        console.log(LOG_PREFIX + ' 切换供应商失败：' + (err ? err.message : 'HTTP ' + (res && res.status)));
        return;
      }
      modeState.ok = true;
      modeState.old = false;
      modeState.provider = res.data.provider || '';
      modeState.providerActive = res.data.providerActive || '';
      modeState.label = res.data.label || '';
      renderWidget();
      console.log(LOG_PREFIX + ' 供应商已切换为 ' + (modeState.providerActive || '默认线路') + '（' + modeState.label + '）');
    });
  }

  function refreshMode() {
    relayRequest('/mode', {}, function (err, res) {
      if (err || !res || res.status !== 200 || !res.data || !res.data.ok) {
        modeState.ok = false;
        modeState.busy = false;
        modeState.old = Boolean(res && (res.status === 404 || res.status === 405));
        renderWidget();
        return;
      }
      const d = res.data;
      modeState.ok = true;
      modeState.busy = false;
      modeState.mode = d.mode || 'auto';
      modeState.label = d.label || '';
      modeState.provider = d.provider || '';
      modeState.providerActive = d.providerActive || '';
      modeState.providers = Array.isArray(d.providers) ? d.providers : [];
      renderWidget();
    });
  }

  function applyMode(mode) {
    if (modeState.busy || mode === modeState.mode) {
      if (mode === modeState.mode) refreshMode();
      return;
    }
    modeState.busy = true;
    modeState.mode = mode;
    renderWidget();
    const prev = modeState.label;
    relayRequest('/mode', { method: 'POST', body: { mode: mode } }, function (err, res) {
      modeState.busy = false;
      if (err || !res || res.status !== 200 || !res.data || !res.data.ok) {
        // 失败要退回真实状态，不能让按钮显示一个没生效的档位
        modeState.label = prev;
        modeState.ok = false;
        modeState.old = Boolean(res && (res.status === 404 || res.status === 405));
        renderWidget();
        refreshMode();
        console.log(LOG_PREFIX + ' 切换答题模型失败：' + (err ? err.message : 'HTTP ' + (res && res.status)));
        return;
      }
      modeState.ok = true;
      modeState.old = false;
      modeState.mode = res.data.mode || mode;
      modeState.label = res.data.label || '';
      if (res.data.provider !== undefined) modeState.provider = res.data.provider || '';
      if (res.data.providerActive) modeState.providerActive = res.data.providerActive;
      renderWidget();
      console.log(LOG_PREFIX + ' 答题模型已切换为 ' + modeState.mode + '（' + modeState.label + '）');
    });
  }

  function startModePolling() {
    if (widgetTimer) return;
    widgetTimer = setInterval(function () {
      // 后台标签页也照样轮询：切档要能随时改，代价只是 15s 一次本机请求
      refreshMode();
    }, MODE_POLL_MS);
  }

  function toggleWidget() {
    widgetEnabled = !widgetEnabled;
    try { if (typeof GM_setValue === 'function') GM_setValue(WIDGET_KEY, widgetEnabled); } catch (e) { /* ignore */ }
    console.log(LOG_PREFIX + ' 答题模型浮标已' + (widgetEnabled ? '显示' : '隐藏'));
    if (widgetEnabled) {
      if (!widgetHost) buildWidget();
      else widgetHost.style.display = '';
      refreshMode();
      startModePolling();
    } else if (widgetHost) {
      widgetHost.style.display = 'none';
      if (widgetTimer) { clearInterval(widgetTimer); widgetTimer = null; }
    }
  }

  function installModeWidget() {
    try {
      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand(
          '切换：答题模型浮标（当前：' + (widgetEnabled ? '显示' : '隐藏') + '）',
          toggleWidget
        );
      }
    } catch (e) { /* ignore */ }
    if (!widgetEnabled) return;
    // 只在外层页面显示：内层 iframe 各画一个会叠在同一位置
    if (!isTopFrame()) return;
    if (document && document.body) buildWidget();
    else if (document && document.addEventListener) {
      document.addEventListener('DOMContentLoaded', function () { if (widgetEnabled) buildWidget(); }, { once: true });
    }
  }

  /* ---------------- 启动 ---------------- */

  function bootstrap() {
    registerMenu();

    try {
      if (typeof document !== 'undefined' && document) {
        // document-start 时 body 常常还没有，documentElement 一般已经在
        if (document.documentElement) {
          scheduleScan();
        } else {
          document.addEventListener('DOMContentLoaded', scheduleScan, { once: true });
        }
        // 官方脚本的 $win / $elements 是在 mount 之后才创建的，
        // 所以要在 DOM 就绪和 load 之后再各触发一次
        document.addEventListener('DOMContentLoaded', scheduleScan);
        if (document.addEventListener) {
          document.addEventListener('readystatechange', scheduleScan);
        }
      }
      if (typeof window !== 'undefined' && window && window.addEventListener) {
        window.addEventListener('load', scheduleScan);
      }
    } catch (e) {
      // 极端环境下事件绑定失败，仍然继续走下面的有界重试
    }

    // 有界重试：覆盖「我们的 tap 装晚了」「OCS mount 晚于 document-start」两类时序
    let attempt = 0;
    const retry = () => {
      attempt++;
      scheduleScan();
      if (attempt < RETRY_TIMES) {
        setTimeout(retry, RETRY_INTERVAL);
        return;
      }
      // 重试耗尽后只保留 observer 被动触发。若页面上确实有 OCS 但拿不到 root，
      // 提示一次以便排查（有 OCS 才提示，避免在无关站点刷日志）
      try {
        const wins = pageWindows();
        let hasOcs = false;
        for (let i = 0; i < wins.length; i++) {
          if (wins[i].OCS) { hasOcs = true; break; }
        }
        if (!warnedMissingRoot && hasOcs && capturedRoots.length === 0) {
          warnedMissingRoot = true;
          console.log(
            LOG_PREFIX + ' 未获取到 OCS 弹窗挂载点（closed shadow root 与 window.OCS 均不可用），' +
            '自动点击可能不生效；请确认官方脚本未被改写、且本脚本的 attachShadow tap 先于官方脚本执行。'
          );
        }
      } catch (e) { /* ignore */ }
    };
    setTimeout(retry, RETRY_INTERVAL);
  }

  // tap 必须在最早期安装，先于官方脚本创建 shadow root
  installShadowTap();
  installCustomElementTap();
  // 防失焦保活要在最早期生效（覆盖 visibilityState 后再加载播放器才有效）
  installKeepAlive();
  // 答题模型浮标：等 body 就绪再挂（浮标只是 UI，不必抢 document-start）
  installModeWidget();
  bootstrap();
})();