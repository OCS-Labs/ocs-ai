import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import assert from 'node:assert';

/**
 * 填空题解析：官方 5.6.1 逻辑（含空格安全拆分）+ 本地「尽力填」兜底
 * 直接从产物里抠出三个纯函数执行，避免测试与实现分叉。
 */

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const distPath = process.argv[2]
  ? resolve(process.argv[2])
  : join(repo, 'OCS-5.6.1-鱼鱼版.user.js');

const src = readFileSync(distPath, 'utf8').replace(/\r\n/g, '\n');

/** 从源码里按大括号配对抠出一个函数（跳过字符串与注释） */
function extractFn(name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, 'function ' + name + ' not found');
  let i = src.indexOf('{', start);
  let depth = 0;
  let mode = null; // '"' | "'" | '`' | 'line' | 'block'
  for (; i < src.length; i++) {
    const c = src[i];
    const prev = src[i - 1];
    if (mode === 'line') { if (c === '\n') mode = null; continue; }
    if (mode === 'block') { if (c === '/' && prev === '*') mode = null; continue; }
    if (mode) {
      if (c === '\\') { i++; continue; }
      if (c === mode) mode = null;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') { mode = 'line'; continue; }
    if (c === '/' && src[i + 1] === '*') { mode = 'block'; continue; }
    if (c === '"' || c === "'" || c === '`') { mode = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces for ' + name);
}

const splitAnswerSrc = extractFn('splitAnswer');
const spaceSrc = extractFn('splitAnswerBySpaceSafely');
const completionSrc = extractFn('resolveCompletion');

const factory = new Function(
  'isProgramAnswer',
  splitAnswerSrc + '\n' + spaceSrc + '\n' + completionSrc + '\nreturn resolveCompletion;'
);
const resolveCompletion = factory(() => false);

const cases = [];
const t = (name, fn) => cases.push([name, fn]);

t('官方：分隔符精确匹配 3 段', () => {
  assert.deepStrictEqual(resolveCompletion([['答案1#答案2#答案3']], 3, ['#']), { finish: true, answers: ['答案1', '答案2', '答案3'] });
});

t('官方：空格安全拆分成功（中文 3 段）', () => {
  assert.deepStrictEqual(resolveCompletion([['北京 上海 广州']], 3, []), { finish: true, answers: ['北京', '上海', '广州'] });
});

t('官方：空格拆分拒绝中英混排 → 本地兜底', () => {
  assert.deepStrictEqual(resolveCompletion([['hello 世界']], 2, []), { finish: true, answers: ['hello 世界', ''] });
});

t('官方：空格拆分拒绝字数悬殊 → 本地兜底', () => {
  const r = resolveCompletion([['这是一段非常长的答案内容 短']], 2, []);
  assert.strictEqual(r.finish, true);
  assert.strictEqual(r.answers.length, 2);
  assert.strictEqual(r.answers[0], '这是一段非常长的答案内容 短');
  assert.strictEqual(r.answers[1], '');
});

t('本地兜底：1 段 vs 3 空', () => {
  assert.deepStrictEqual(resolveCompletion([['北京']], 3, []), { finish: true, answers: ['北京', '', ''] });
});

t('本地兜底：段数多于空数 → 截断', () => {
  assert.deepStrictEqual(resolveCompletion([['A#B#C#D#E']], 3, ['#']), { finish: true, answers: ['A', 'B', 'C'] });
});

t('本地兜底：段数少于空数 → 补空', () => {
  assert.deepStrictEqual(resolveCompletion([['A#B']], 3, ['#']), { finish: true, answers: ['A', 'B', ''] });
});

t('单空 + 多段 → 合并成一整句', () => {
  assert.deepStrictEqual(resolveCompletion([['A#B']], 1, ['#']), { finish: true, answers: ['A B'] });
});

t('多组答案：上一组不匹配则继续下一组', () => {
  assert.deepStrictEqual(resolveCompletion([['A#B#C#D'], ['甲#乙#丙']], 3, ['#']), { finish: true, answers: ['甲', '乙', '丙'] });
});

t('空答案组：绝不返回空串占位', () => {
  assert.deepStrictEqual(resolveCompletion([[''], []], 2, []), { finish: false });
});

t('JSON 数组答案优先', () => {
  assert.deepStrictEqual(resolveCompletion([['["甲","乙"]']], 2, []), { finish: true, answers: ['甲', '乙'] });
});

let pass = 0;
const fails = [];
for (const [name, fn] of cases) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('  FAIL ' + name); }
}
console.log('\n' + pass + '/' + cases.length + ' PASS');
if (fails.length) { console.log(fails.join('\n')); process.exit(1); }
