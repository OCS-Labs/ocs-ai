import fs from 'node:fs'
// 从 server.mjs 里抠出纯函数 faceRepushDecision 单独测（不依赖中继进程）
const SERVER = new URL('../server.mjs', import.meta.url)
const src = fs.readFileSync(SERVER, 'utf8')
const start = src.indexOf('function faceRepushDecision(')
if (start < 0) { console.error('NOT FOUND'); process.exit(1) }
let i = src.indexOf('{', start), depth = 0, end = -1
for (let j = i; j < src.length; j++) {
  const c = src[j]
  if (c === '{') depth++
  else if (c === '}') { depth--; if (depth === 0) { end = j + 1; break } }
}
const code = src.slice(start, end)
const faceRepushDecision = new Function(code + '; return faceRepushDecision')()
const M = 60000
const cases = [
  { name: '没到上限 → 正常推', rd: { count: 3, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 10 * M, repushHardCap: 50 }, now: 5 * M, want: true, reason: 'under-cap' },
  { name: '到上限且兜底关闭 → 不推', rd: { count: 12, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 0, repushHardCap: 50 }, now: 999 * M, want: false, reason: 'fallback-off' },
  { name: '到上限但才过 9 分钟 → 不推', rd: { count: 12, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 10 * M, repushHardCap: 50 }, now: 9 * M, want: false, reason: 'too-soon' },
  { name: '到上限且已过 11 分钟 → 兜底放行', rd: { count: 12, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 10 * M, repushHardCap: 50 }, now: 11 * M, want: true, reason: 'fallback' },
  { name: '刚好等于兜底间隔（>= 边界）→ 放行', rd: { count: 12, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 10 * M, repushHardCap: 50 }, now: 10 * M, want: true, reason: 'fallback' },
  { name: '已达硬上限 50 → 不推', rd: { count: 50, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 10 * M, repushHardCap: 50 }, now: 999 * M, want: false, reason: 'hard-cap' },
  { name: '硬上限前一张（49）且间隔够 → 放行', rd: { count: 49, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 10 * M, repushHardCap: 50 }, now: 999 * M, want: true, reason: 'fallback' },
  { name: '上限 1 的退化配置：第 2 张已过间隔 → 放行', rd: { count: 1, lastAt: 0 }, ac: { redeliverMax: 1, repushEveryMs: 5 * M, repushHardCap: 50 }, now: 6 * M, want: true, reason: 'fallback' },
  { name: '到上限但刚过 1ms（lastAt=0, now=1）→ 还不够间隔，不推', rd: { count: 12, lastAt: 0 }, ac: { redeliverMax: 12, repushEveryMs: 10 * M, repushHardCap: 50 }, now: 1, want: false, reason: 'too-soon' },
  { name: '配置缺省（ac 空对象）→ 默认 12/10min/50', rd: { count: 3, lastAt: 0 }, ac: {}, now: 1, want: true, reason: 'under-cap' },
]
let pass = 0, fail = 0
for (const c of cases) {
  const got = faceRepushDecision(c.rd, c.ac, c.now)
  const ok = got.allow === c.want && got.reason === c.reason
  if (ok) pass++
  else { fail++; console.log('FAIL', c.name, '→', JSON.stringify({ allow: got.allow, reason: got.reason }), 'want', JSON.stringify({ allow: c.want, reason: c.reason })) }
}
console.log((fail === 0 ? 'ALL PASS ' : 'FAILED ') + pass + '/' + cases.length)
process.exit(fail === 0 ? 0 : 1)
