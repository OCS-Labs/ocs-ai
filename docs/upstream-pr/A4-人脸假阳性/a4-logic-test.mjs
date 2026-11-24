import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 1) 从"已打补丁的源码"里抽出函数体（保证测的就是提交的代码，而不是另抄一份）
function extract(file, starts, endMarker) {
  const t = fs.readFileSync(file, 'utf8');
  const i = t.indexOf(starts);
  if (i === -1) throw new Error('start not found in ' + file + ': ' + starts);
  const j = endMarker ? t.indexOf(endMarker, i) : t.length;
  return t.slice(i, j);
}

// TS 注解剥离（只针对本补丁出现的简单形态）
function stripTs(src) {
  return src
    .replace(/\bexport\s+/g, '')
    .replace(/<HTMLElement>\(/g, '(')
    .replace(/\$\$el<[^>]+>\(/g, () => '$$el(')
    .replace(/\bas\s+HTMLElement\b/g, '')
    .replace(/:\s*Element\s*\|\s*null\s*\|\s*undefined\b/g, '')
    .replace(/:\s*Element\s*\|\s*null\b/g, '')
    .replace(/:\s*HTMLElement\b/g, '')
    .replace(/:\s*boolean\s*\{/g, ' {')
    .replace(/\}\)\s*$/, '}'); // 防残留
}

// 补丁后的源码目录：可用 argv[2] 指定，否则在常见位置里找（仓库根或 scratch/pr-a4 下）
function resolveRepo() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cands = [
    process.argv[2],
    process.env.A4_REPO,
    path.join(here, 'repo'),
    path.join(here, '../../..', 'scratch/pr-a4/repo'),
    path.join(process.cwd(), 'scratch/pr-a4/repo'),
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, 'packages/core/src/core/utils/dom.ts'))) return c;
  }
  throw new Error('找不到打过补丁的源码目录，请传入路径：node a4-logic-test.mjs <repo-dir>');
}
const REPO = resolveRepo();

const domFn = stripTs(extract(path.join(REPO, 'packages/core/src/core/utils/dom.ts'), 'export function isElementShown'));
const cxFn = stripTs(
  extract(
    path.join(REPO, 'packages/scripts/src/projects/cx.ts'),
    'function hasFaceRecognition() {',
    '\nfunction waitForNewFaceRecognition'
  )
).replace(/top\?\.document/g, 'globalThis.__doc');

// 2) 极简 fake DOM
class El {
  constructor(name, opt = {}) {
    this.name = name;
    this.style = {};
    this.computed = { display: opt.display || 'block', visibility: opt.visibility || 'visible', opacity: opt.opacity || '1' };
    this.rect = opt.rect || { width: 100, height: 100 };
    this.parentElement = null;
    this._src = opt.src || null;
    this._inner = [];
    this.ownerDocument = { defaultView: { getComputedStyle: (n) => n.computed } };
  }
  getBoundingClientRect() { return this.rect; }
  getAttribute(n) { return n === 'src' ? this._src : null; }
  querySelector(sel) {
    const keys = sel.split(',').map((s) => s.trim());
    return this._inner.find((e) => keys.includes('#' + e.name) || keys.includes('.' + e.name)) || null;
  }
}

const build = () => {
  const root = new El('root');
  const mask = new El('chapterVideoFaceMaskDiv', { display: 'none', rect: { width: 0, height: 0 } });
  mask.parentElement = root;
  const qr = new El('fcqrimg', { src: 'data:image/png;base64,xx' });
  qr.parentElement = mask;
  return { root, mask, qr };
};

const sandbox = { fn: null, doc: null };
const ctx = {
  globalThis: sandbox,
  window: { document: null },
  __doc: null,
  $$el: null
};
sandbox.__doc = null;

const code = domFn + '\n' + cxFn;
const factory = new Function('__env', 'with(__env){ ' + code + '\n return { isElementShown, isFaceMaskShown, hasFaceRecognition, hasNewFaceRecognition }; }');

function makeEnv(elements) {
  const env = {
    globalThis: {},
    __doc: {},
    $$el: () => elements
  };
  env.globalThis.__doc = env.__doc;
  return env;
}

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = got === want;
  ok ? pass++ : fail++;
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + ' → ' + got + (ok ? '' : ' (want ' + want + ')'));
};

// ---- isElementShown ----
const { root, mask, qr } = build();
const env1 = makeEnv([]);
const api1 = factory(env1);
t('正常可见元素', api1.isElementShown(root), true);
t('祖先 display:none', api1.isElementShown(qr), false);
const zero = new El('zero', { rect: { width: 0, height: 0 } });
zero.parentElement = root;
t('自身 0x0 盒子', api1.isElementShown(zero), false);
const hidden = new El('h', { visibility: 'hidden' });
hidden.parentElement = root;
t('visibility:hidden', api1.isElementShown(hidden), false);
const transparent = new El('o', { opacity: '0' });
transparent.parentElement = root;
t('opacity:0', api1.isElementShown(transparent), false);
t('null 安全', api1.isElementShown(null), false);

// ---- hasFaceRecognition ----
const face1 = new El('fcqrimg', { src: 'data:x' }); face1.parentElement = root;
t('faces: 有 src 且可见', factory(makeEnv([face1])).hasFaceRecognition(), true);
const face2 = new El('fcqrimg', { src: 'data:x' }); face2.parentElement = mask;
t('faces: 有 src 但弹窗收起（祖先 none）', factory(makeEnv([face2])).hasFaceRecognition(), false);
const face3 = new El('fcqrimg', {}); face3.parentElement = root;
t('faces: 无 src', factory(makeEnv([face3])).hasFaceRecognition(), false);

// ---- hasNewFaceRecognition / isFaceMaskShown ----
const m1 = new El('chapterVideoFaceMaskDiv'); m1.parentElement = root;
t('mask: 可见', factory(makeEnv([m1])).hasNewFaceRecognition(), true);

// 容器盒子 0x0 但仍是 display:block（绝对定位的内部视频仍可能可见）→ 内部可见即算显示
const m2 = new El('chapterVideoFaceMaskDiv', { rect: { width: 0, height: 0 } });
m2.parentElement = root;
const innerQr = new El('fcqrimg', { src: 'data:x' });
innerQr.parentElement = m2;
m2._inner.push(innerQr);
t('mask: 容器 0x0 但内部二维码可见', factory(makeEnv([m2])).hasNewFaceRecognition(), true);

// 容器 display:none 时，后代在浏览器里必然不可见（继承），内部兜底不应把它救回来
const m2b = new El('chapterVideoFaceMaskDiv', { display: 'none', rect: { width: 0, height: 0 } });
m2b.parentElement = root;
const innerQr2 = new El('fcqrimg', { src: 'data:x' });
innerQr2.parentElement = m2b;
m2b._inner.push(innerQr2);
t('mask: 容器 display:none（后代不可见）', factory(makeEnv([m2b])).hasNewFaceRecognition(), false);

const m3 = new El('chapterVideoFaceMaskDiv', { display: 'none', rect: { width: 0, height: 0 } });
m3.parentElement = root;
const innerHidden = new El('fcqrimg', { display: 'none', rect: { width: 0, height: 0 } });
innerHidden.parentElement = m3;
m3._inner.push(innerHidden);
t('mask: 容器与内部都不可见', factory(makeEnv([m3])).hasNewFaceRecognition(), false);

console.log('\nTOTAL pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
