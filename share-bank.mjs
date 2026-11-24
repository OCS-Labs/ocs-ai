// 共享题库：导出/合并题库（cache.json + blank-map.json）
// 用法：
//   node share-bank.mjs export [输出文件]
//   node share-bank.mjs import <文件> [--dry]
// 题库文件格式：{"format":"ocs-ai-bank","version":1,"exportedAt":"...","entries":{key:answer},"blanks":{key:n}}

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

// 题库要写进“安装目录”（有 config.json 的那个）；在分发包目录里跑时不能写错地方
function pickDataDir() {
  const cands = [
    SCRIPT_DIR,
    process.cwd(),
    path.resolve(SCRIPT_DIR, '..'),
  ]
  for (const d of cands) {
    try {
      if (fs.existsSync(path.join(d, 'config.json'))) return d
    } catch {}
  }
  return SCRIPT_DIR
}

const HERE = pickDataDir()
const CACHE_FILE = path.join(HERE, 'cache.json')
const BLANK_FILE = path.join(HERE, 'blank-map.json')

if (!fs.existsSync(path.join(HERE, 'config.json'))) {
  console.log('')
  console.log('⚠ 注意：当前目录没有 config.json，看起来你是在“解压出来的包目录”里操作。')
  console.log('  题库会写到：' + HERE)
  console.log('  如果你已经装过，请到安装目录（就是含 config.json 的那个目录）里双击这些 cmd。')
  console.log('')
} else {
  console.log('题库目录：' + HERE)
}

function normKey(title) {
  return String(title || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（）()【】\[\]？?！!，,。.；;：:"'“”‘’·、\-_/\\|]/g, '')
    .slice(0, 200)
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const o = JSON.parse(raw)
    return o && typeof o === 'object' ? o : fallback
  } catch {
    return fallback
  }
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8')
}

// 解析文本/CSV：自动判断分隔符（TAB / || / 逗号 / 分号），支持双引号包裹
function parseDelimited(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'))
  if (!lines.length) return []
  const head = lines.slice(0, 5).join('\n')
  let delim = '\t'
  if (!head.includes('\t')) {
    if (head.includes('||')) delim = '||'
    else if (head.includes(',')) delim = ','
    else if (head.includes(';')) delim = ';'
  }

  const splitLine = (line) => {
    if (delim === '||') return line.split('||').map((s) => s.trim())
    const out = []
    let cur = ''
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') { cur += '"'; i++; continue }
        quoted = !quoted
        continue
      }
      if (ch === delim && !quoted) { out.push(cur.trim()); cur = ''; continue }
      cur += ch
    }
    out.push(cur.trim())
    return out
  }

  const rows = lines.map(splitLine).filter((cols) => cols.some((c) => c))
  // 表头行（第一列写着 题目/question 之类）跳过
  if (rows.length && /^(题目|问题|题干|question|title)$/i.test(rows[0][0].replace(/["']/g, '').trim())) rows.shift()
  return rows
}

function stamp() {  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function cmdExport(outArg) {
  const cache = readJson(CACHE_FILE, {})
  const blanks = readJson(BLANK_FILE, {})
  const entries = {}
  for (const [k, v] of Object.entries(cache)) {
    if (typeof v === 'string' && v.trim()) entries[k] = v.trim()
  }
  const out = outArg || path.join(HERE, `共享题库-${stamp()}.json`)
  writeJson(out, {
    format: 'ocs-ai-bank',
    version: 1,
    exportedAt: new Date().toISOString(),
    entries,
    blanks: Object.fromEntries(Object.entries(blanks).filter(([, n]) => Number(n) > 0)),
  })
  console.log(`已导出 ${Object.keys(entries).length} 道题 → ${out}`)
  console.log('把这个文件发给同学，他们用「导入题库.cmd」合并即可。')
}

async function cmdImport(fileArg, dry) {
  if (!fileArg) {
    console.error('用法：node share-bank.mjs import <题库文件.json|题目答案.txt>')
    process.exit(1)
  }
  const p = path.isAbsolute(fileArg) ? fileArg : path.join(process.cwd(), fileArg)
  if (!fs.existsSync(p)) {
    console.error('文件不存在：' + p)
    process.exit(1)
  }
  const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
  const cache = readJson(CACHE_FILE, {})
  const blanks = readJson(BLANK_FILE, {})
  const beforeCache = Object.keys(cache).length
  const beforeBlank = Object.keys(blanks).length
  let added = 0
  let updated = 0
  let skipped = 0

  const mergeEntry = (title, answer) => {
    const k = normKey(title)
    const a = String(answer || '').trim()
    if (!k || !a) { skipped++; return }
    if (!(k in cache)) { cache[k] = a; added++; return }
    if (cache[k] !== a) { cache[k] = a; updated++; return }
    skipped++
  }

  let json = null
  try { json = JSON.parse(text) } catch { json = null }

  if (json && (json.format === 'ocs-ai-bank' || json.entries)) {
    for (const [k, v] of Object.entries(json.entries || {})) mergeEntry(k, v)
    for (const [k, n] of Object.entries(json.blanks || {})) {
      const num = Number(n) || 0
      if (num > 0 && !(k in blanks)) { blanks[k] = num; }
    }
  } else {
    // 文本 / CSV：支持 TAB、||、逗号、分号分隔（Excel 另存 CSV 直接可用）
    const rows = parseDelimited(text)
    for (const cols of rows) {
      if (cols.length < 2) { skipped++; continue }
      const title = cols[0]
      // 两列：题目/答案；三列及以上：题目/.../最后一列当答案
      const answer = cols[cols.length - 1]
      mergeEntry(title, answer)
    }
  }

  if (dry) {
    console.log(`[试运行] 将新增 ${added}，更新 ${updated}，跳过 ${skipped}`)
    return
  }
  writeJson(CACHE_FILE, cache)
  writeJson(BLANK_FILE, blanks)
  console.log(`导入完成：新增 ${added}，更新 ${updated}，跳过 ${skipped}`)

  // 让正在运行的中继立刻载入新题（不用重启）
  try {
    const cfgFile = path.join(HERE, 'config.json')
    const cfg = readJson(cfgFile, {})
    const port = Number(cfg.port) || 8787
    const r = await fetch(`http://127.0.0.1:${port}/reload`, { method: 'POST' })
    if (r.ok) {
      const j = await r.json()
      console.log(`中继已热加载：缓存 ${j.cache} 条、空数记忆 ${j.blanks} 条`)
    }
  } catch {
    console.log('（中继没在运行，下次启动时自动载入）')
  }
  console.log(`本地题库：${beforeCache} → ${Object.keys(cache).length} 道；空数记忆：${beforeBlank} → ${Object.keys(blanks).length} 条`)
}

function looksLikeChoice(title) {
  return /【\s*(单选|多选|判断)|^\s*[（(]?\s*[A-D][)）、.]/m.test(title) || /选择题|判断题/.test(title)
}

function cmdCheck(fileArg) {
  if (!fileArg) {
    console.error('用法：node share-bank.mjs check <题库文件>')
    process.exit(1)
  }
  const p = path.isAbsolute(fileArg) ? fileArg : path.join(process.cwd(), fileArg)
  if (!fs.existsSync(p)) { console.error('文件不存在：' + p); process.exit(1) }
  const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')

  let rows
  try {
    const j = JSON.parse(text)
    rows = Object.entries(j.entries || {}).map(([k, v]) => [k, v])
  } catch {
    rows = parseDelimited(text)
  }

  const stats = { total: rows.length, ok: 0, shortTitle: 0, longAnswer: 0, notLetter: 0, emptyAnswer: 0 }
  const bad = []
  for (const cols of rows) {
    const title = String(cols[0] || '').trim()
    const answer = String(cols[cols.length - 1] || '').trim()
    if (!answer) { stats.emptyAnswer++; bad.push(['答案空', title, answer]); continue }
    if (title.length < 4) { stats.shortTitle++; bad.push(['题目太短', title, answer]); continue }
    if (answer.length > 80) { stats.longAnswer++; bad.push(['答案太长', title, answer]); continue }
    if (looksLikeChoice(title) && !/^[A-H]{1,8}$/i.test(answer.replace(/[\s,，、]/g, '')) && !/^(对|错|正确|错误|A|B)$/.test(answer)) {
      stats.notLetter++
      bad.push(['选择题答案不是字母', title, answer])
      continue
    }
    stats.ok++
  }

  console.log(`共 ${stats.total} 行：正常 ${stats.ok}，可疑 ${bad.length}`)
  console.log(`  答案空 ${stats.emptyAnswer}｜题目太短 ${stats.shortTitle}｜答案太长 ${stats.longAnswer}｜选择题非字母 ${stats.notLetter}`)
  if (bad.length) {
    console.log('\n前 10 条可疑（题目前 30 字 / 答案前 40 字）：')
    bad.slice(0, 10).forEach(([why, t, a], i) => {
      console.log(`  ${i + 1}) [${why}] ${t.slice(0, 30)}  =>  ${a.slice(0, 40)}`)
    })
  }
}

// ---------- 清洗一条答案 ----------
function cleanAnswer(title, rawAnswer) {
  let a = String(rawAnswer || '')
    .replace(/^\s*(答案|答|正确答案)\s*[:：]\s*/i, '')
    .replace(/[\u3000]+/g, ' ')
    .replace(/^[「『"']+|[」』"']+$/g, '')
    .trim()
  if (!a) return { ok: false, why: '答案空' }

  const isChoice = looksLikeChoice(title)

  // 判断题：统一成 对/错
  if (/判断/.test(title) || /^(对|错|正确|错误|√|×|T|F|true|false)$/i.test(a)) {
    if (/^(对|正确|√|T|true|是)$/i.test(a)) return { ok: true, answer: '对', fixed: a !== '对' }
    if (/^(错|错误|×|F|false|否)$/i.test(a)) return { ok: true, answer: '错', fixed: a !== '错' }
    const L = a.toUpperCase().replace(/[^AB]/g, '')
    if (L === 'A') return { ok: true, answer: '对', fixed: true }
    if (L === 'B') return { ok: true, answer: '错', fixed: true }
  }

  // 选择题：抽字母
  if (isChoice) {
    const letters = a.toUpperCase().replace(/[^A-H]/g, '')
    if (letters.length >= 1 && letters.length <= 8 && !/[不非无]/.test(a)) {
      const clean = Array.from(new Set(letters.split(''))).join('')
      return { ok: true, answer: clean, fixed: clean !== a }
    }
    // 看起来像“把几个选项都抄进来了”（含 2 个以上顿号/逗号，且不短）→ 丢弃
    const pieces = a.split(/[、,，;；\/]+/).map((x) => x.trim()).filter(Boolean)
    if (pieces.length >= 2 && a.length > 16) {
      return { ok: false, why: '选择题答案像选项全文（有 ' + pieces.length + ' 段）' }
    }
    // 写的是单个选项文字：保留（页面按文字匹配选项）
    if (a.length <= 40) return { ok: true, answer: a, fixed: false }
    return { ok: false, why: '选择题答案太长' }
  }

  // 填空：多个空统一用 | 分隔
  const parts = a.split(/[、,，;；\/\n]+|\s{2,}/).map((x) => x.trim()).filter(Boolean)
  if (parts.length > 1) {
    const joined = parts.slice(0, 6).join('|')
    return { ok: true, answer: joined, fixed: joined !== a }
  }
  return { ok: true, answer: a, fixed: false }
}

function cmdFix(fileArg, outArg) {
  if (!fileArg) {
    console.error('用法：node share-bank.mjs fix <题库文件> [输出文件]')
    process.exit(1)
  }
  const p = path.isAbsolute(fileArg) ? fileArg : path.join(process.cwd(), fileArg)
  if (!fs.existsSync(p)) { console.error('文件不存在：' + p); process.exit(1) }
  const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')

  let rows = []
  try {
    const j = JSON.parse(text)
    rows = Object.entries(j.entries || {}).map(([k, v]) => [k, v])
  } catch {
    rows = parseDelimited(text)
  }

  const entries = {}
  const blanks = {}
  const dropped = []
  let fixedCount = 0
  let keep = 0

  for (const cols of rows) {
    const title = String(cols[0] || '').trim()
    const rawAnswer = cols[cols.length - 1]
    if (title.length < 4) { dropped.push([title, rawAnswer, '题目太短']); continue }
    const r = cleanAnswer(title, rawAnswer)
    if (!r.ok) { dropped.push([title, rawAnswer, r.why]); continue }
    const k = title
    if (entries[k] !== undefined && entries[k] !== r.answer) {
      // 同一题出现多次且答案不同：保留第一个，记一笔
      dropped.push([title, rawAnswer, '重复题（答案不同，保留先出现的）'])
      continue
    }
    entries[k] = r.answer
    keep++
    if (r.fixed) fixedCount++
    // 填空：顺手记“这题几个空”
    if (!looksLikeChoice(title) && r.answer.includes('|')) {
      blanks[title] = r.answer.split('|').filter(Boolean).length
    }
  }

  const out = outArg || path.join(path.dirname(p), '清理后的题库.json')
  writeJson(out, {
    format: 'ocs-ai-bank',
    version: 1,
    exportedAt: new Date().toISOString(),
    cleaned: true,
    entries,
    blanks,
  })

  const dropFile = path.join(path.dirname(out), '需要人工看的行.csv')
  if (dropped.length) {
    const esc = (x) => '"' + String(x == null ? '' : x).replace(/"/g, '""') + '"'
    fs.writeFileSync(dropFile, '\ufeff题目,原答案,问题\n' + dropped.map((d) => d.map(esc).join(',')).join('\n'), 'utf8')
  }

  console.log(`共 ${rows.length} 行 → 保留 ${keep} 题（其中自动修正 ${fixedCount} 条），丢弃 ${dropped.length} 行`)
  console.log(`清理后的题库：${out}`)
  if (dropped.length) console.log(`需要人工看的：${dropFile}`)
  return out
}

const [, , cmd, arg1, arg2] = process.argv
if (cmd === 'export') cmdExport(arg1)
else if (cmd === 'import') await cmdImport(arg1, arg2 === '--dry')
else if (cmd === 'check') cmdCheck(arg1)
else if (cmd === 'fix') cmdFix(arg1, arg2)
else {
  console.log('用法：')
  console.log('  node share-bank.mjs export [输出文件]')
  console.log('  node share-bank.mjs import <文件> [--dry]')
  console.log('  node share-bank.mjs check <文件>      # 只检查，不改')
  console.log('  node share-bank.mjs fix <文件> [输出]  # 清洗后生成可用的题库')
}
