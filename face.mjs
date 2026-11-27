/**
 * face.mjs —— 超星「人脸核验」二维码的 CDP 检测与截取（零依赖）。
 *
 * 对应 报告/服务设计递交报告.md 第五节「二维码截取」，职责只有两件事：
 *   findFacePopup(port)   检测超星页面里的人脸弹窗（#fcqrimg）；
 *   captureFaceQr(port)   把二维码取成 data URL，取法按稳定性排序：
 *                         1) src 本身是 data:image/… → 直接用（无损）；
 *                         2) src 是 http(s) → 带页面 cookie 直接取原图（无损，不受遮挡/缩放影响）；
 *                         3) 兜底：Page.captureScreenshot 按元素矩形裁切放大 3 倍（报告实测 720x720 可扫）。
 *
 * 本模块只做「把二维码取出来送给人」，不做任何人脸识别绕过。
 * 被 server.mjs 引入；也可以单独跑：node face.mjs 9223
 */
import http from 'node:http'
import crypto from 'node:crypto'

const CDP_TIMEOUT = 8000

// ---------- CDP 的 HTTP 端点 ----------

function httpGetJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: Number(port), path: pathname, method: 'GET', timeout: CDP_TIMEOUT },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '[]')) }
          catch (e) { reject(new Error('/json 响应解析失败: ' + e.message)) }
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('CDP HTTP 超时（浏览器没开 --remote-debugging-port？）')))
    req.on('error', reject)
    req.end()
  })
}

export async function listTargets(port) {
  const list = await httpGetJson(port, '/json/list')
  return Array.isArray(list) ? list : []
}

export function pickFaceTarget(list) {
  // 口径与报告一致：type=page 且 url 含 chaoxing
  return list.find((t) => t && t.type === 'page' && /chaoxing/i.test(String(t.url || ''))) || null
}

// ---------- 最小 WebSocket 客户端（CDP 只能用 WS 调 Runtime/Page/Network） ----------

export class CdpSession {
  constructor(socket) {
    this.socket = socket
    this.buf = Buffer.alloc(0)
    this.fragments = []
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()
    this.dead = false
    socket.on('data', (d) => this._onData(d))
    socket.on('error', () => this._failAll('socket error'))
    socket.on('close', () => this._failAll('socket closed'))
  }

  static connect(wsUrl) {
    return new Promise((resolve, reject) => {
      let u
      try { u = new URL(wsUrl) } catch { return reject(new Error('非法 webSocketDebuggerUrl: ' + wsUrl)) }
      const key = crypto.randomBytes(16).toString('base64')
      const req = http.request({
        host: u.hostname,
        port: u.port || 80,
        path: u.pathname + (u.search || ''),
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-key': key,
          'sec-websocket-version': '13',
        },
        timeout: CDP_TIMEOUT,
      })
      req.on('response', (res) => { req.destroy(); reject(new Error('CDP WebSocket 升级失败 HTTP ' + res.statusCode)) })
      req.on('timeout', () => { req.destroy(); reject(new Error('CDP WebSocket 连接超时')) })
      req.on('error', reject)
      req.on('upgrade', (res, socket) => resolve(new CdpSession(socket)))
      req.end()
    })
  }

  _failAll(msg) {
    if (this.dead) return
    this.dead = true
    for (const p of this.pending.values()) p.reject(new Error('CDP: ' + msg))
    this.pending.clear()
  }

  _readFrame() {
    const buf = this.buf
    if (buf.length < 2) return null
    const b0 = buf[0]
    const b1 = buf[1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    const len0 = b1 & 0x7f
    let off = 2
    let len = len0
    if (len0 === 126) {
      if (buf.length < 4) return null
      len = buf.readUInt16BE(2); off = 4
    } else if (len0 === 127) {
      if (buf.length < 10) return null
      const big = buf.readBigUInt64BE(2)
      if (big > 67108864n) { this._failAll('帧过大'); return null }
      len = Number(big); off = 10
    }
    if (masked) off += 4 // 服务器帧按 RFC 不掩码；防御性兼容
    if (buf.length < off + len) return null
    const payload = Buffer.from(buf.subarray(off, off + len))
    this.buf = buf.subarray(off + len)
    return { fin, opcode, payload }
  }

  _writeFrame(opcode, payload) {
    const mask = crypto.randomBytes(4)
    const len = payload.length
    let header
    if (len < 126) { header = Buffer.alloc(2); header[1] = 0x80 | len }
    else if (len < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2) }
    else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2) }
    header[0] = 0x80 | opcode
    const masked = Buffer.allocUnsafe(len)
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4]
    try { this.socket.write(Buffer.concat([header, mask, masked])) } catch {}
  }

  _onData(chunk) {
    if (this.dead) return
    this.buf = Buffer.concat([this.buf, chunk])
    for (;;) {
      const frame = this._readFrame()
      if (!frame) return
      if (frame.opcode === 0x8) { // close
        try { this.socket.end() } catch {}
        this._failAll('连接被浏览器关闭')
        return
      }
      if (frame.opcode === 0x9) { this._writeFrame(0xA, frame.payload); continue } // ping → pong
      if (frame.opcode === 0x1 || frame.opcode === 0x2 || frame.opcode === 0x0) {
        this.fragments.push(frame.payload)
        if (!frame.fin) continue
        const full = Buffer.concat(this.fragments)
        this.fragments = []
        let msg = null
        try { msg = JSON.parse(full.toString('utf8')) } catch { continue }
        const p = msg && msg.id !== undefined ? this.pending.get(msg.id) : null
        if (p) {
          clearTimeout(p.timer)
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else p.resolve(msg.result)
        }
        else if (msg && msg.method) {
          // CDP 事件推送：交给订阅者（进度上报探针需要 Network.responseReceived）
          for (const fn of this.listeners) { try { fn(msg) } catch {} }
        }
      }
    }
  }

  onEvent(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  close() {
    this.dead = true
    try { this._writeFrame(0x8, Buffer.alloc(0)) } catch {}
    try { this.socket.end() } catch {}
    this._failAll('主动关闭')
  }

  call(method, params = {}, timeoutMs = CDP_TIMEOUT) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('CDP ' + method + ' 超时'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this._writeFrame(0x1, Buffer.from(JSON.stringify({ id, method, params }), 'utf8'))
    })
  }

  close() {
    this._failAll('主动关闭')
    try { this.socket.destroy() } catch {}
  }
}

// ---------- 人脸弹窗检测与截取 ----------

// 只认 #fcqrimg（报告实测的人脸弹窗二维码元素）；顺带取矩形与可见性
const DETECT_EXPR = `(() => {
  const img = document.querySelector('#fcqrimg');
  if (!img) return { found: false, present: false };
  // 关键：超星把弹窗结构常驻在 DOM 里，隐藏态下 src 属性是空串。
  // 而 img.src 在 src 属性为空时会回退成「文档地址」，拿它当图片会去抓 HTML 页，
  // 所以只认 getAttribute('src')。这一条修掉了「明明没弹窗却报检测到」的假阳性。
  const attr = img.getAttribute('src');
  const srcAttr = attr == null ? '' : String(attr).trim();
  const r = img.getBoundingClientRect();
  const visible = r.width > 10 && r.height > 10;
  // 祖先链被 display:none / visibility:hidden 罩住 = 弹窗没真正弹出来，二维码可能是旧的
  let hidden = false;
  for (let el = img; el && el !== document.documentElement; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') { hidden = true; break; }
  }
  // 「二维码已失效」遮罩：qrCover 是磨砂层，qrCoverbar 是横幅，两层任一可见即算失效。
  // 之前 querySelector('.qrCoverbar, .qrCover') 只拿第一个命中的元素，
  // 两层状态不一致时（例如横幅收起了、磨砂层还盖着）会误判成「码还能用」。
  const isShown = (el) => {
    if (!el) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getBoundingClientRect().height > 0;
  };
  let expired = false;
  try {
    const wrap = img.parentElement;
    expired = isShown(wrap && wrap.querySelector('.qrCover')) || isShown(wrap && wrap.querySelector('.qrCoverbar'));
  } catch {}
  // 「刷新」按钮（a.u-btn2.reflashOrBtn，onclick=getQRCodeURLShow1()）只在失效时露出来。
  // 把「有没有、可不可见」一并回给上层，由上层决定要不要替人点这一下。
  let refresh = { present: false, visible: false, text: '', cls: '', rect: null };
  try {
    const scope = (img.parentElement && img.parentElement.closest('.faceCollectQrPopVideo')) || document;
    const btn = scope.querySelector('a.reflashOrBtn') || document.querySelector('a.reflashOrBtn');
    if (btn) {
      const br = btn.getBoundingClientRect();
      const bcs = getComputedStyle(btn);
      refresh = {
        present: true,
        visible: br.width > 1 && br.height > 1 && bcs.display !== 'none' && bcs.visibility !== 'hidden' && !hidden,
        text: (btn.textContent || '').replace(/\s+/g, '').slice(0, 12),
        cls: String(btn.className || ''),
        rect: { x: br.x, y: br.y, w: br.width, h: br.height },
      };
    }
  } catch {}
  const ready = srcAttr !== '' && !hidden && !expired;
  return {
    found: ready,
    present: true,
    ready,
    hidden,
    expired,
    refresh,
    src: srcAttr,
    x: r.x, y: r.y, w: r.width, h: r.height,
    visible,
    pageUrl: location.href,
  };
})()`

export async function findFacePopup(port) {
  const targets = await listTargets(port)
  const target = pickFaceTarget(targets)
  if (!target) {
    return { found: false, noTarget: true, pages: targets.filter((t) => t.type === 'page').length }
  }
  const ws = await CdpSession.connect(target.webSocketDebuggerUrl)
  try {
    const res = await ws.call('Runtime.evaluate', { expression: DETECT_EXPR, returnByValue: true })
    const v = res && res.result && res.result.value
    if (!v) return { found: false, pageUrl: target.url }
    return { ...v, pageUrl: v.pageUrl || target.url }
  } finally {
    ws.close()
  }
}

// 弹窗那一刻的「视频进度」：章节名 + 视频 currentTime/duration。
// 超星把播放器塞在 iframe 里（top > mooc-ans cards > ananas video），顶层 document
// 取不到 <video>，所以按深度递归 contentDocument；跨域 iframe（如字幕桥）会抛
// SecurityError，必须逐个 try/catch，不能因为一个跨域框就整段失败。
const VIDEO_PROGRESS_EXPR = String.raw`(() => {
  const findVideo = (doc, depth) => {
    if (!doc || depth > 3) return null;
    let vids = null;
    try { vids = doc.querySelectorAll('video'); } catch (e) { vids = null; }
    if (vids) {
      for (let i = 0; i < vids.length; i++) {
        const v = vids[i];
        const d = Number(v.duration);
        if (isFinite(d) && d > 0.5) return v;
      }
    }
    let frames = null;
    try { frames = doc.querySelectorAll('iframe'); } catch (e) { frames = null; }
    if (frames) {
      for (let i = 0; i < frames.length; i++) {
        let inner = null;
        try { inner = frames[i].contentDocument; } catch (e) { inner = null; }
        if (!inner) continue;
        const hit = findVideo(inner, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  const v = findVideo(document, 0);
  const out = { capturedAt: Date.now(), pageUrl: location.href, chapter: '', chapterNumber: '', chapterId: '', courseId: '', video: null };
  try {
    const m = String(location.href).match(/[?&]courseId=(\d+)/);
    if (m) out.courseId = m[1];
  } catch (e) {}
  try {
    const active = document.querySelector('.posCatalog_select.posCatalog_active');
    if (active) {
      out.chapterId = String(active.id || '').replace(/^cur/, '');
      const bar = active.querySelector('.posCatalog_sbar');
      if (bar) out.chapterNumber = String(bar.textContent || '').replace(/\s+/g, ' ').trim();
      const name = active.querySelector('.posCatalog_name');
      if (name) {
        // 直接取 .posCatalog_name 的 text 会把章节号 em 也带进来，先 clone 再摘掉。
        const clone = name.cloneNode(true);
        const dup = clone.querySelector('.posCatalog_sbar');
        if (dup && dup.parentNode) dup.parentNode.removeChild(dup);
        out.chapter = String(clone.textContent || '').replace(/\s+/g, ' ').trim();
      }
    }
  } catch (e) {}
  if (v) {
    const d = Number(v.duration);
    const c = Number(v.currentTime);
    const dur = isFinite(d) && d > 0 ? d : 0;
    const cur = isFinite(c) && c > 0 ? c : 0;
    out.video = {
      currentTime: cur,
      duration: dur,
      paused: !!v.paused,
      ended: !!v.ended,
      readyState: Number(v.readyState) || 0,
      // 时长还没读出来时不要报 0%，否则邮件会把「未知」写成「一点没看」。
      percent: dur > 0 ? Math.max(0, Math.min(100, Math.round((cur / dur) * 100))) : null,
    };
  }
  return out;
})()`

// 专门采集视频进度（不碰二维码）。取不到（没有超星页面 / 跨域全挡 / 页面还没有 video）
// 返回 null，调用方按「未采集到」展示，绝不能让进度采集失败拖垮取码。
export async function collectVideoProgress(port) {
  const targets = await listTargets(port)
  const target = pickFaceTarget(targets)
  if (!target) return null
  const ws = await CdpSession.connect(target.webSocketDebuggerUrl)
  try {
    // 进度是附带信息，别让一个卡住的 iframe 拖慢取码：给它比普通 CDP 更短的超时。
    const v = await evalInPage(ws, VIDEO_PROGRESS_EXPR, 4000)
    if (!v || typeof v !== 'object') return null
    return { ...v, pageUrl: v.pageUrl || target.url }
  } catch {
    return null
  } finally {
    ws.close()
  }
}

// 在页面里求一段表达式的值（检测、点刷新都走这里，省得每处各自连一次 WS）
async function evalInPage(ws, expression, timeoutMs = CDP_TIMEOUT) {
  const res = await ws.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs)
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails
    throw new Error('页面脚本报错：' + ((d.exception && d.exception.description) || d.text || '未知'))
  }
  return res && res.result ? res.result.value : undefined
}

// 点弹窗里的「刷新」。优先点可见按钮 —— 相当于人在页面上真点一下，
// 页面自己的请求、loading、埋点都会跑；直接调全局函数留在兜底。
const CLICK_REFRESH_EXPR = `(() => {
  const img = document.querySelector('#fcqrimg');
  if (!img) return { ok: false, why: '页面上没有 #fcqrimg' };
  const scope = (img.parentElement && img.parentElement.closest('.faceCollectQrPopVideo')) || document;
  const btn = scope.querySelector('a.reflashOrBtn') || document.querySelector('a.reflashOrBtn');
  if (!btn) return { ok: false, why: '没找到「刷新」按钮 a.reflashOrBtn' };
  const r = btn.getBoundingClientRect();
  const cs = getComputedStyle(btn);
  if (r.width < 1 || r.height < 1 || cs.display === 'none' || cs.visibility === 'hidden') {
    return { ok: false, why: '「刷新」按钮不可见', w: Math.round(r.width), h: Math.round(r.height) };
  }
  try { btn.click(); } catch (e) { return { ok: false, why: 'click() 抛错：' + String((e && e.message) || e) }; }
  return { ok: true, text: (btn.textContent || '').replace(/\s+/g, '').slice(0, 12) };
})()`

// 兜底：直接调页面全局的换码函数（按钮被别的浮层挡住、或页面改了点法时还能救）
const CALL_REFRESH_FN_EXPR = `(() => {
  if (typeof window.getQRCodeURLShow1 !== 'function') return { ok: false, why: '页面没有 getQRCodeURLShow1 函数' };
  try { window.getQRCodeURLShow1(); } catch (e) { return { ok: false, why: String((e && e.message) || e) }; }
  return { ok: true };
})()`

// 轮询到二维码重新可用（或超时）。超星换码是一次异步请求，300~500ms 才回填 src。
async function waitQrReady(ws, deadline) {
  let last = null
  for (;;) {
    try { last = await evalInPage(ws, DETECT_EXPR) } catch { last = null }
    if (last && last.ready) return last
    if (Date.now() >= deadline) return last
    await new Promise((r) => setTimeout(r, 250))
  }
}

/**
 * 二维码失效时，替在电脑前的人点一下页面上的「刷新」，换一张能扫的新码。
 *
 * 超星的二维码只活 1~2 分钟，一旦出现「二维码已失效」遮罩，
 * 页面上的码就已经是死的（src 没变、只是被盖住）。以前这里只回一句
 * 「二维码已失效」，链路到此为止 —— 人不在电脑前就等于废了。
 * 这一步不碰任何人脸识别，只点一个页面本来就要人点的按钮。
 *
 * 返回 { clicked, method, ready, srcChanged, skipped, before, after, waitedMs, error }
 */
export async function refreshFaceQr(port, opts = {}) {
  const timeoutMs = Math.max(1500, Number(opts.timeoutMs) || 6000)
  const started = Date.now()
  const base = { clicked: false, method: '', ready: false, srcChanged: false, skipped: false }
  const before = await findFacePopup(port)
  if (before.noTarget) return { ...base, skipped: true, before, after: before, waitedMs: 0, error: 'CDP ' + port + ' 上没有超星页面' }
  if (!before.present) return { ...base, skipped: true, before, after: before, waitedMs: 0, error: '页面上没有人脸弹窗' }
  if (before.ready) return { ...base, ready: true, skipped: true, before, after: before, waitedMs: 0 }
  if (before.hidden) return { ...base, skipped: true, before, after: before, waitedMs: 0, error: '人脸弹窗被隐藏（不是一张正等人扫的码，别点）' }
  // 弹窗关掉之后 #fcqrimg 仍然留在 DOM 里（src 清空、祖先没有 display:none），
  // 只有元素的盒子还是 0 才说明它真的没显示出来。此时点「刷新」是空点，必须拦住。
  if (!before.visible) return { ...base, skipped: true, before, after: before, waitedMs: 0, error: '弹窗没真正显示（元素尺寸为 0），不点刷新' }

  const target = pickFaceTarget(await listTargets(port))
  if (!target) return { ...base, skipped: true, before, after: before, waitedMs: 0, error: '没找到超星页面' }
  const ws = await CdpSession.connect(target.webSocketDebuggerUrl)
  let clickErr = ''
  let method = ''
  try {
    let click = null
    try { click = await evalInPage(ws, CLICK_REFRESH_EXPR) } catch (e) { clickErr = String((e && e.message) || e) }
    if (click && click.ok) method = 'click'
    else clickErr = (click && click.why) || clickErr || '点了「刷新」但页面没反馈'

    // 先给 1.5s 让页面自己换码；没动静再直接调函数兜底，最后等满 timeoutMs
    let after = await waitQrReady(ws, Math.min(Date.now() + 1500, started + timeoutMs))
    if (!after || !after.ready) {
      try {
        const fb = await evalInPage(ws, CALL_REFRESH_FN_EXPR)
        if (fb && fb.ok) method = method ? method + '+fn' : 'fn'
        else if (!clickErr) clickErr = (fb && fb.why) || ''
      } catch (e) { if (!clickErr) clickErr = String((e && e.message) || e) }
      after = await waitQrReady(ws, started + timeoutMs)
    }
    const waitedMs = Date.now() - started
    const ok = Boolean(after && after.ready)
    const srcChanged = Boolean(ok && String(after.src || '') !== String(before.src || ''))
    return {
      clicked: Boolean(method),
      method,
      ready: ok,
      srcChanged,
      skipped: false,
      before,
      after: after || before,
      waitedMs,
      error: ok ? '' : (clickErr || ('点过刷新，' + waitedMs + 'ms 内二维码仍未恢复')),
    }
  } finally {
    ws.close()
  }
}

// 带页面 cookie 直接请求 src 原图（Q2 的兜底方案，对 http(s) 的 src 最稳）
async function fetchWithPageCookies(port, target, imageUrl) {
  const ws = await CdpSession.connect(target.webSocketDebuggerUrl)
  let cookieHeader = ''
  try {
    const res = await ws.call('Network.getCookies', { urls: [imageUrl] })
    cookieHeader = ((res && res.cookies) || []).map((c) => c.name + '=' + c.value).join('; ')
  } finally {
    ws.close()
  }
  const up = await fetch(imageUrl, {
    headers: {
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
      referer: String(target.url || ''),
    },
    signal: AbortSignal.timeout(CDP_TIMEOUT),
  })
  if (!up.ok) throw new Error('HTTP ' + up.status)
  const mime = String(up.headers.get('content-type') || '').split(';')[0].trim()
  if (mime && !/^image\//i.test(mime)) throw new Error('content-type 不是图片：' + mime)
  const buf = Buffer.from(await up.arrayBuffer())
  if (!buf.length) throw new Error('空响应')
  return 'data:' + (mime || 'image/png') + ';base64,' + buf.toString('base64')
}

export async function captureFaceQr(port, opts = {}) {
  // 默认先自救：二维码过期了就先替人点一下页面上的「刷新」，再取新码。
  // 超星的码 1~2 分钟就死，等我们反应过来再点，链路早就断了。
  const autoRefresh = opts.autoRefresh !== false
  let refreshed = null
  let info = await findFacePopup(port)
  // visible 而不是 hidden 才是「码真的摆在屏幕上」的判据：弹窗关掉后 DOM 还在、
  // display 也没被改成 none，只有盒子尺寸归零。
  if (!info.found && autoRefresh && info.present && info.visible && info.expired && !info.hidden) {
    refreshed = await refreshFaceQr(port, { timeoutMs: opts.refreshTimeoutMs })
    if (refreshed.ready) info = { ...refreshed.after, found: true, present: true, refreshed: true }
  }
  const refreshFlag = Boolean(refreshed && refreshed.ready)
  const refreshObj = refreshed || null
  if (!info.found) return { found: false, refreshed: refreshFlag, refresh: refreshObj, info }
  // 取码的同时把「弹窗那一刻的视频进度」采下来：人脸弹窗弹出时播放器通常已被暂停，
  // 这时读到的 currentTime 就是用户被拦下的位置。采集失败只回 null，绝不影响取码。
  let progress = null
  try { progress = await collectVideoProgress(port) } catch {}
  const withProgress = (o) => ({ ...o, progress })
  const src = String(info.src || '')

  // 1) src 就是内嵌图片数据 → 原图直出（无损）
  if (src.startsWith('data:image/')) {
    return withProgress({ found: true, dataUrl: src, via: 'src-data', refreshed: refreshFlag, refresh: refreshObj, info })
  }

  const targets = await listTargets(port)
  const target = pickFaceTarget(targets)

  // 超星的二维码 src 是**相对路径**（/mooc-ans/phone/course/qrc?content=...），
  // 之前只认 /^https?:///，相对路径会一路掉到截屏兜底，白白丢了无损原图。
  // 这里先用页面地址补成绝对 URL，再走带 cookie 的取值。
  let absSrc = ''
  if (/^https?:\/\//i.test(src)) {
    absSrc = src
  } else if (src.startsWith('/') && info.pageUrl) {
    try { absSrc = new URL(src, info.pageUrl).href } catch { absSrc = '' }
  }

  // 2) src 是 http(s) → 带页面 cookie 取原图（不受遮挡、缩放、渲染影响）
  let fetchErr = ''
  if (absSrc && target) {
    try {
      const dataUrl = await fetchWithPageCookies(port, target, absSrc)
      return withProgress({ found: true, dataUrl, via: 'src-fetch', refreshed: refreshFlag, refresh: refreshObj, info })
    } catch (e) {
      // 别静默吞掉：兜底到截屏后如果也失败，这条原因要能回给前端看
      fetchErr = String((e && e.message) || e)
    }
  }

  // 3) 截屏兜底：按元素矩形裁切、放大 3 倍（报告实测做法）
  if (target && info.visible && info.w > 10 && info.h > 10) {
    const ws = await CdpSession.connect(target.webSocketDebuggerUrl)
    try {
      const clip = {
        x: Math.max(0, Math.floor(info.x)),
        y: Math.max(0, Math.floor(info.y)),
        width: Math.max(10, Math.ceil(info.w)),
        height: Math.max(10, Math.ceil(info.h)),
        scale: 3,
      }
      const shot = await ws.call('Page.captureScreenshot', { format: 'png', clip })
      if (shot && shot.data) {
        return withProgress({ found: true, dataUrl: 'data:image/png;base64,' + shot.data, via: 'screenshot', refreshed: refreshFlag, refresh: refreshObj, info })
      }
    } finally {
      ws.close()
    }
  }

  const bits = []
  if (refreshed) bits.push(refreshed.ready ? '已自动点「刷新」换了一张新码' : '自动点「刷新」没救回来：' + (refreshed.error || '未知原因'))
  if (!src) bits.push('二维码 src 为空')
  if (info.hidden) bits.push('弹窗被隐藏（祖先 display:none / visibility:hidden）')
  if (info.expired) bits.push('二维码已失效（出现「二维码已失效」遮罩）')
  if (fetchErr) bits.push('取原图失败：' + fetchErr)
  if (!(info.visible && info.w > 10 && info.h > 10)) bits.push('元素矩形无效，截屏兜底也走不到')
  return withProgress({
    found: true,
    dataUrl: '',
    via: 'none',
    refreshed: refreshFlag,
    refresh: refreshObj,
    error: bits.length ? bits.join('；') : '未知原因，取不到二维码',
    info,
  })
}

// 单独跑：node face.mjs 9223          取码（失效会自动点刷新）
//         node face.mjs 9223 refresh  只点刷新看能不能救活，不取图
if (String(process.argv[1] || '').replace(/\\/g, '/').endsWith('/face.mjs')) {
  const port = Number(process.argv[2]) || 9223
  const cmd = String(process.argv[3] || '').trim()
  if (cmd === 'refresh') {
    console.log('[face] 检查/刷新 127.0.0.1:' + port + ' 的人脸二维码…')
    refreshFaceQr(port)
      .then((r) => {
        console.log(JSON.stringify({
          clicked: r.clicked, method: r.method, ready: r.ready, srcChanged: r.srcChanged,
          skipped: r.skipped, waitedMs: r.waitedMs, error: r.error,
          before: r.before && { present: r.before.present, ready: r.before.ready, expired: r.before.expired, hidden: r.before.hidden, refresh: r.before.refresh, src: String(r.before.src || '').slice(0, 80) },
          after: r.after && { ready: r.after.ready, expired: r.after.expired, src: String(r.after.src || '').slice(0, 80) },
        }, null, 2))
      })
      .catch((e) => { console.error('[face] 刷新失败：' + e.message); process.exitCode = 1 })
  } else {
  console.log('[face] 检测 127.0.0.1:' + port + ' 的超星页面…')
  captureFaceQr(port)
    .then((r) => {
      const brief = { ...r, dataUrl: r.dataUrl ? r.dataUrl.slice(0, 60) + '…(共 ' + r.dataUrl.length + ' 字符)' : '' }
      console.log(JSON.stringify(brief, null, 2))
    })
    .catch((e) => {
      console.error('[face] 失败：' + e.message)
      process.exitCode = 1
    })
  }
}
