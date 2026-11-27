import fs from 'node:fs'
// 从 server.mjs 里抠出纯函数单独测（不依赖中继进程）：
// fmtFaceClock / formatFaceProgress 决定邮件正文里「视频进度」那几行，格式错了没人会去看邮件。
const SERVER = new URL('../server.mjs', import.meta.url)
const src = fs.readFileSync(SERVER, 'utf8')

function grab(name) {
  const start = src.indexOf('function ' + name + '(')
  if (start < 0) { console.error('NOT FOUND ' + name); process.exit(1) }
  let i = src.indexOf('{', start), depth = 0, end = -1
  for (let j = i; j < src.length; j++) {
    const c = src[j]
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) { end = j + 1; break } }
  }
  if (end < 0) { console.error('UNCLOSED ' + name); process.exit(1) }
  return src.slice(start, end)
}

const code = [grab('isoLocal'), grab('escapeHtml'), grab('fmtFaceClock'), grab('formatFaceProgress'), grab('faceProgressHtml')].join('\n')
const { fmtFaceClock, formatFaceProgress, isoLocal, faceProgressHtml } = new Function(code + '; return { fmtFaceClock, formatFaceProgress, isoLocal, faceProgressHtml }')()

let pass = 0, fail = 0
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want)
  if (g === w) pass++
  else { fail++; console.log('FAIL ' + name + '\n  got  ' + g + '\n  want ' + w) }
}

eq('0 秒', fmtFaceClock(0), '00:00')
eq('65 秒', fmtFaceClock(65), '01:05')
eq('776.7 秒', fmtFaceClock(776.7), '12:56')
eq('1431.4 秒', fmtFaceClock(1431.4), '23:51')
eq('3661 秒进位到小时', fmtFaceClock(3661), '1:01:01')
eq('负数不显示', fmtFaceClock(-5), '')
eq('NaN 不显示', fmtFaceClock(NaN), '')
eq('null 不显示', fmtFaceClock(null), '')

const at = new Date(2026, 10, 27, 9, 45, 12).getTime()
const full = {
  capturedAt: at,
  chapterNumber: '11.4',
  chapter: '《孙子兵法》内容',
  video: { currentTime: 776.7, duration: 1431.4, paused: false, ended: false, percent: 54 },
}
eq('完整进度', formatFaceProgress(full), [
  '章节：11.4 《孙子兵法》内容',
  '进度：12:56 / 23:51（54%）',
  '状态：播放中',
  '采集时间：' + isoLocal(at),
])

eq('暂停', formatFaceProgress({ ...full, video: { ...full.video, paused: true } })[2], '状态：已暂停')
eq('播完优先于暂停', formatFaceProgress({ ...full, video: { ...full.video, paused: true, ended: true } })[2], '状态：已播放完')

eq('没有章节号时只显示章节名', formatFaceProgress({ chapter: '绪论', video: { currentTime: 5, duration: 10, paused: true, percent: 50 } })[0], '章节：绪论')
eq('时长未知只报当前位置', formatFaceProgress({ video: { currentTime: 125, duration: 0, paused: false, percent: null } })[0], '进度：02:05')
eq('位置和时长都未知时只报百分比', formatFaceProgress({ video: { currentTime: 0, duration: 0, paused: false, percent: 0 } })[0], '进度：0%')
eq('百分比超界会被夹到 100', formatFaceProgress({ video: { currentTime: 10, duration: 10, paused: false, percent: 250 } })[0], '进度：00:10 / 00:10（100%）')
eq('没有 video → 空数组（由 HTML 写未采集到）', formatFaceProgress({ chapter: '只有章节' }), [])
eq('null → 空数组', formatFaceProgress(null), [])

const html = faceProgressHtml(full)
for (const needle of ['弹人脸识别时的视频进度', '章节：11.4 《孙子兵法》内容', '进度：12:56 / 23:51（54%）', '状态：播放中']) {
  const ok = html.includes(needle)
  if (ok) pass++
  else { fail++; console.log('FAIL HTML 缺少 ' + needle) }
}
if (html.includes('未采集到视频进度')) { fail++; console.log('FAIL 有进度时不应出现未采集到') } else pass++
if (faceProgressHtml(null).includes('未采集到视频进度')) pass++
else { fail++; console.log('FAIL 无进度时应明确写未采集到') }
// 章节名来自页面，必须转义，不能把 HTML 带进邮件
const xss = faceProgressHtml({ chapter: '<img src=x onerror=alert(1)>', video: { currentTime: 1, duration: 2, paused: false, percent: 50 } })
if (xss.includes('&lt;img src=x onerror=alert(1)&gt;') && !xss.includes('<img src=x onerror=')) pass++
else { fail++; console.log('FAIL 章节名未转义') }

console.log((fail === 0 ? 'ALL PASS ' : 'FAILED ') + pass + '/' + (pass + fail))
process.exit(fail === 0 ? 0 : 1)
