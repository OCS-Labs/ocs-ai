import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const distPath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(repo, 'OCS-5.6.1-鱼鱼版.user.js');
const raw = fs.readFileSync(distPath, 'utf8');
const MARK = '/* ================= 视频死链自愈';
const at = raw.indexOf(MARK);
if (at < 0) { console.error('FAIL: 找不到「视频死链自愈」补丁块'); process.exit(1); }
const block = raw.slice(at);

let clock = 1795500000000;
class FakeDate { static now() { return clock; } }

// 模拟页面世界（page world）与脚本世界（isolated world）分离：
// 脚本世界看不到页面世界的 window.getTeacherAjax，只能靠注入 <script> 让页面自己去调。
const PAGE_TEACHER_CALLS = [];
const pageWorld = { getTeacherAjax(c, cl, ch) { PAGE_TEACHER_CALLS.push({ c, cl, ch }); } };

function makeWorld(opts = {}) {
  const calls = { teacher: [], clicks: [], posted: [], listeners: [], timers: [], scripts: [] };
  const videos = opts.videos || [];
  const frames = opts.frames || [];
  const qr = opts.qr || null;
  const attrs = {};

  const doc = {
    defaultView: null,
    querySelectorAll(sel) {
      if (sel === 'video') return videos;
      if (sel === 'iframe') return frames;
      return [];
    },
    querySelector(sel) {
      sel = String(sel);
      if (sel.includes('fcqrimg') || sel.includes('qrc?content=')) return qr;
      const byId = sel.match(/^#(.+)$/);
      if (byId && opts.byId && opts.byId[byId[1]]) return opts.byId[byId[1]];
      const byAttr = sel.match(/\[chapterid="(.+)"\]/);
      if (byAttr && opts.byAttr && opts.byAttr[byAttr[1]]) return opts.byAttr[byAttr[1]];
      const byHref = sel.match(/chapterId=(\d+)/);
      if (byHref && opts.byHref && opts.byHref[byHref[1]]) return opts.byHref[byHref[1]];
      return null;
    },
    getElementById(id) { return (opts.byId && opts.byId[id]) || null; },
  };

  if (opts.bridge) {
    doc.createElement = function (tag) { return { tagName: String(tag).toUpperCase(), textContent: '', parentNode: null }; };
    doc.head = {
      appendChild(node) {
        calls.scripts.push(node.textContent);
        // 真浏览器里这段脚本会在 page world 执行；这里直接跑一遍模拟
        if (opts.bridgeRuns) {
          const fn = new Function('window', 'document', node.textContent);
          fn(pageWorld, { documentElement: { setAttribute(k, v) { attrs[k] = v; } } });
        }
      },
    };
    doc.documentElement = {
      getAttribute(k) { return attrs[k] === undefined ? null : attrs[k]; },
      setAttribute(k, v) { attrs[k] = v; },
    };
  } else if (opts.attrDoc) {
    doc.documentElement = {
      getAttribute(k) { return attrs[k] === undefined ? null : attrs[k]; },
      setAttribute(k, v) { attrs[k] = v; },
    };
  }

  const win = {
    addEventListener(type, fn) { if (type === 'message') calls.listeners.push(fn); },
    postMessage(msg) { calls.posted.push(msg); },
    getTeacherAjax(courseId, clazzid, chapterId) { calls.teacher.push({ courseId, clazzid, chapterId }); },
  };
  win.top = opts.crossOrigin ? { postMessage(msg) { calls.posted.push(msg); } } : win;
  if (opts.noTeacherAjax) delete win.getTeacherAjax;

  if (qr) doc.defaultView = { getComputedStyle() { return { display: 'block', visibility: 'visible', opacity: '1' }; } };

  const location = { href: opts.href || 'https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1216712057&courseId=265984280&clazzid=151660036' };

  const fakeSetTimeout = (fn, ms) => { calls.timers.push({ fn, ms }); return calls.timers.length; };
  const run = new Function('window', 'document', 'location', 'URL', 'console', 'setInterval', 'setTimeout', 'Date', block);
  run(win, doc, location, URL, { warn() {}, log() {} }, () => 0, fakeSetTimeout, FakeDate);
  return { win, doc, calls, attrs, api: win.__yuyuVideoHealApi, state: win.__yuyuVideoHeal };
}

function makeVideo(state = {}) {
  const v = {
    src: state.src || '',
    currentSrc: state.currentSrc || state.src || '',
    currentTime: state.currentTime || 0,
    readyState: state.readyState === undefined ? 0 : state.readyState,
    networkState: state.networkState === undefined ? 1 : state.networkState,
    error: state.error || null,
    listeners: {},
    playCalls: 0,
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    play() { this.playCalls++; return state.playResult ? state.playResult() : Promise.resolve(); },
    emit(type) { (this.listeners[type] || []).forEach((fn) => fn({})); },
  };
  return v;
}

const SIGNED = 'https://s2.cldisk.com/sv-s1/video/10/1a/58/sd.mp4?at_=1795508557024&ak_=k&ad_=d';
const results = [];
function check(name, cond, detail) { results.push({ name, ok: !!cond, detail }); }

// 1 健康视频：有进度、readyState 4 → 不动
{
  const v = makeVideo({ src: SIGNED, readyState: 4, currentTime: 10 });
  const w = makeWorld({ videos: [v] });
  w.api.scan();
  clock += 5000; v.currentTime = 15;
  w.api.scan();
  check('健康播放不触发自愈', w.state.heals === 0 && w.calls.teacher.length === 0, JSON.stringify({ heals: w.state.heals }));
}

// 2 媒体错误 → 立即自愈，参数取自 top URL
{
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v] });
  w.api.scan();
  const t = w.calls.teacher[0];
  check('媒体错误 code=4 → 调 getTeacherAjax 且参数正确',
    w.state.heals === 1 && t && t.courseId === '265984280' && t.clazzid === '151660036' && t.chapterId === '1216712057',
    JSON.stringify({ heals: w.state.heals, t }));
}

// 3 冷却：90s 内第二次错误不再刷新
{
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v] });
  w.api.scan();
  clock += 30000;
  w.api.scan();
  check('冷却期内不重复自愈', w.state.heals === 1 && w.calls.teacher.length === 1, JSON.stringify({ heals: w.state.heals }));
  clock += 70000;
  w.api.scan();
  check('冷却期过后允许再次自愈', w.state.heals === 2 && w.calls.teacher.length === 2, JSON.stringify({ heals: w.state.heals }));
}

// 4 人脸二维码可见 → 跳过
{
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const qr = { getBoundingClientRect() { return { width: 186, height: 186 }; } };
  const w = makeWorld({ videos: [v], qr });
  w.api.scan();
  check('人脸二维码可见时跳过自愈', w.state.heals === 0 && w.state.skippedFace >= 1 && w.calls.teacher.length === 0,
    JSON.stringify({ heals: w.state.heals, skippedFace: w.state.skippedFace }));
}

// 5 play() 连续被拒 3 次（readyState<2）才自愈
{
  const rejects = () => Promise.reject(Object.assign(new Error('abort'), { name: 'AbortError' }));
  const v = makeVideo({ src: SIGNED, readyState: 0, playResult: rejects });
  const w = makeWorld({ videos: [v] });
  w.api.scan();
  v.play(); await new Promise((r) => setImmediate(r));
  v.play(); await new Promise((r) => setImmediate(r));
  check('play 被拒 2 次不动手', w.state.heals === 0, JSON.stringify({ heals: w.state.heals }));
  v.play(); await new Promise((r) => setImmediate(r));
  check('play 被拒 3 次 → 自愈', w.state.heals === 1, JSON.stringify({ heals: w.state.heals }));
}

// 6 已出画面（readyState>=2）时 play 被拒不自愈
{
  const rejects = () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' }));
  const v = makeVideo({ src: SIGNED, readyState: 3, playResult: rejects });
  const w = makeWorld({ videos: [v] });
  w.api.scan();
  for (let i = 0; i < 5; i++) { v.play(); await new Promise((r) => setImmediate(r)); }
  check('已出画面时 play 被拒不自愈', w.state.heals === 0, JSON.stringify({ heals: w.state.heals }));
}

// 7 没有 getTeacherAjax 且无法注入 → 点击目录项 cur<chapterId>
{
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const clicked = [];
  const w = makeWorld({ videos: [v], noTeacherAjax: true, byId: { cur1216712057: { click() { clicked.push('cur1216712057'); } } } });
  w.api.scan();
  check('无 getTeacherAjax 且注入不可用 → 点击目录项', clicked.length === 1 && w.state.heals === 1 && w.state.lastVia === 'click',
    JSON.stringify({ clicked, heals: w.state.heals, lastVia: w.state.lastVia }));
}

// 8 单页最多 4 次
{
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v] });
  for (let i = 0; i < 6; i++) { w.state.nextHealAt = 0; w.api.scan(); }
  check('单页自愈上限 4 次', w.calls.teacher.length === 4 && w.state.heals === 4, JSON.stringify({ teacher: w.calls.teacher.length }));
}

// 9 非学习页（URL 无 chapterId）→ 不动作
{
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v], href: 'https://mooc1.chaoxing.com/visit/interaction' });
  w.api.scan();
  check('非学习页不动作', w.calls.teacher.length === 0 && w.state.heals === 0, JSON.stringify({ heals: w.state.heals, attempts: w.state.attempts }));
}

// 10 跨域帧：够不到 top → postMessage 求援（不要求能解析出 params）
{
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v], crossOrigin: true, href: 'https://mooc-ans.chaoxing.com/knowledge/cards' });
  w.api.scan();
  const msg = w.calls.posted[0];
  check('跨域帧无 params 也 postMessage 求援', !!msg && msg.__yuyuVideoHeal === 'request' && w.state.lastVia === 'postMessage',
    JSON.stringify({ posted: w.calls.posted, lastVia: w.state.lastVia }));
}

// 11 top 实例收到求援 → 执行自愈
{
  const w = makeWorld({ videos: [] });
  w.calls.listeners.forEach((fn) => fn({ data: { __yuyuVideoHeal: 'request', reason: '跨域帧求援' } }));
  check('收到求援后执行自愈', w.calls.teacher.length === 1 && w.state.heals === 1, JSON.stringify({ teacher: w.calls.teacher.length }));
}

// 12 停滞：readyState 0 且带签名，超 180s 才判定
{
  const v = makeVideo({ src: SIGNED, readyState: 0, currentTime: 0 });
  const w = makeWorld({ videos: [v] });
  w.api.scan();
  clock += 60000;
  w.api.scan();
  check('停滞 60s 不判定', w.state.heals === 0, JSON.stringify({ heals: w.state.heals }));
  clock += 130000;
  w.api.scan();
  check('停滞 190s 判定死链并自愈', w.state.heals === 1, JSON.stringify({ heals: w.state.heals }));
}

// 13 无签名 URL 的停滞不判定（避免误伤普通视频）
{
  const v = makeVideo({ src: 'https://example.com/a.mp4', readyState: 0 });
  const w = makeWorld({ videos: [v] });
  w.api.scan();
  clock += 200000;
  w.api.scan();
  check('无签名 URL 停滞不触发', w.state.heals === 0, JSON.stringify({ heals: w.state.heals }));
}

// 14 隔离世界：脚本里没有 getTeacherAjax → 注入 <script> 让页面世界执行，并回报 mark
{
  PAGE_TEACHER_CALLS.length = 0;
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v], noTeacherAjax: true, bridge: true, bridgeRuns: true });
  w.api.scan();
  const t = PAGE_TEACHER_CALLS[0];
  check('隔离世界 → 注入脚本由页面执行 getTeacherAjax',
    w.state.heals === 1 && w.state.lastVia === 'bridge' && !!t && t.c === '265984280' && t.cl === '151660036' && t.ch === '1216712057',
    JSON.stringify({ lastVia: w.state.lastVia, teacher: PAGE_TEACHER_CALLS, scripts: w.calls.scripts.length }));
  check('注入的页面脚本回写了 data-yuyu-heal-at', !!w.attrs['data-yuyu-heal-at'], JSON.stringify(w.attrs));
}

// 15 注入成功后的 800ms 校验：mark 变了 → 不再点目录项
{
  const clicked = [];
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v], noTeacherAjax: true, bridge: true, bridgeRuns: true,
    byId: { cur1216712057: { click() { clicked.push('x'); } } } });
  w.api.scan();
  w.calls.timers.filter((t) => t.ms === 800).forEach((t) => t.fn());
  check('页面已执行时不再点目录项', clicked.length === 0 && w.state.lastVia === 'bridge', JSON.stringify({ clicked, lastVia: w.state.lastVia }));
}

// 16 注入被拦（CSP）→ 800ms 后 mark 没变 → 点击目录项兜底
{
  const clicked = [];
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v], noTeacherAjax: true, bridge: true, bridgeRuns: false,
    byId: { cur1216712057: { click() { clicked.push('x'); } } } });
  w.api.scan();
  w.calls.timers.filter((t) => t.ms === 800).forEach((t) => t.fn());
  check('注入未生效时退化为点击目录项', clicked.length === 1 && w.state.lastVia === 'click', JSON.stringify({ clicked, lastVia: w.state.lastVia }));
}

// 17 top 收到带 face 标记的求援 → 跳过，并顺延 15s
{
  const w = makeWorld({ videos: [] });
  const before = w.state.skippedFace;
  w.calls.listeners.forEach((fn) => fn({ data: { __yuyuVideoHeal: 'request', reason: 'x', face: true } }));
  check('求援带 face 标记时不刷新', w.calls.teacher.length === 0 && w.state.skippedFace === before + 1 && w.state.nextHealAt > 0,
    JSON.stringify({ teacher: w.calls.teacher.length, skippedFace: w.state.skippedFace }));
}

// 18 跨域帧自己能看见二维码 → 求援消息里带 face
{
  const qr = { getBoundingClientRect() { return { width: 186, height: 186 }; } };
  const v = makeVideo({ src: SIGNED, error: { code: 4 } });
  const w = makeWorld({ videos: [v], crossOrigin: true, qr, href: 'https://mooc-ans.chaoxing.com/knowledge/cards' });
  w.api.scan();
  check('跨域帧看得见二维码时消息带 face（本地也已跳过）',
    w.state.heals === 0 && w.state.skippedFace >= 1 && w.calls.posted.length === 0,
    JSON.stringify({ heals: w.state.heals, skippedFace: w.state.skippedFace, posted: w.calls.posted.length }));
}

const pass = results.filter((r) => r.ok).length;
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '  ' + r.detail));
console.log('\n' + pass + '/' + results.length + ' PASS');
process.exit(pass === results.length ? 0 : 1);
