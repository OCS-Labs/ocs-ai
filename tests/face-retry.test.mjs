import fs from 'node:fs'
// 从 server.mjs 里抠出纯函数 faceRetryPlan 单独测（不依赖中继进程）
// 场景来源：2026-11-24 litterbox 被 BunkerWeb 按 IP 封禁，accD 的码抓到却一张都没送到群里，
// 因为旧实现「送达失败也记指纹」→ 一次抖动就让这张码彻底作废。这里锁住新行为。
const SERVER = new URL('../server.mjs', import.meta.url)
const src = fs.readFileSync(SERVER, 'utf8')
const start = src.indexOf('function faceRetryPlan(')
if (start < 0) { console.error('NOT FOUND faceRetryPlan'); process.exit(1) }
let i = src.indexOf('{', start), depth = 0, end = -1
for (let j = i; j < src.length; j++) {
  const c = src[j]
  if (c === '{') depth++
  else if (c === '}') { depth--; if (depth === 0) { end = j + 1; break } }
}
const code = src.slice(start, end)
const faceRetryPlan = new Function(code + '; return faceRetryPlan')()

const cases = [
  { name: '第 1 次失败（上限 3）→ 重试，等 90s', tries: 1, ac: { retryMax: 3, retryGapMs: 90000 }, want: true, waitMs: 90000, attempt: 1 },
  { name: '第 2 次失败 → 还能重试', tries: 2, ac: { retryMax: 3, retryGapMs: 90000 }, want: true, waitMs: 90000, attempt: 2 },
  { name: '第 3 次失败 = 到上限 → 作废等换码', tries: 3, ac: { retryMax: 3, retryGapMs: 90000 }, want: false, waitMs: 0, attempt: 3 },
  { name: '超过上限（4）→ 仍然作废，不越界重试', tries: 4, ac: { retryMax: 3, retryGapMs: 90000 }, want: false, waitMs: 0, attempt: 4 },
  { name: '上限 1：第一次失败就作废', tries: 1, ac: { retryMax: 1, retryGapMs: 60000 }, want: false, waitMs: 0, attempt: 1 },
  { name: '配置缺省（ac 空）→ 默认 3 次 / 90s', tries: 1, ac: {}, want: true, waitMs: 90000, attempt: 1 },
  { name: '配置缺省时到默认上限', tries: 3, ac: {}, want: false, waitMs: 0, attempt: 3 },
  { name: '自定义间隔 5 分钟 → 按配置返回', tries: 1, ac: { retryMax: 3, retryGapMs: 300000 }, want: true, waitMs: 300000, attempt: 1 },
  { name: 'tries 传 0（脏数据）→ 当作 0 次失败，仍重试', tries: 0, ac: { retryMax: 3, retryGapMs: 90000 }, want: true, waitMs: 90000, attempt: 0 },
  { name: 'tries 传负数 → 归零，不误判成到上限', tries: -5, ac: { retryMax: 3, retryGapMs: 90000 }, want: true, waitMs: 90000, attempt: 0 },
]
let pass = 0, fail = 0
for (const c of cases) {
  const got = faceRetryPlan(c.tries, c.ac)
  const ok = got.retry === c.want && got.waitMs === c.waitMs && got.attempt === c.attempt && got.giveUp === !c.want
  if (ok) pass++
  else { fail++; console.log('FAIL', c.name, '→', JSON.stringify(got), 'want', JSON.stringify({ retry: c.want, waitMs: c.waitMs, attempt: c.attempt })) }
}
console.log((fail === 0 ? 'ALL PASS ' : 'FAILED ') + pass + '/' + cases.length)
process.exit(fail === 0 ? 0 : 1)
