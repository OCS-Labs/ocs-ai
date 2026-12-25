/**
 * ocsp-relay —— 给 OCSP 用的本地 OpenAI 兼容中继。
 *
 * OCSP（网课助手）的「自定义（OpenAI 兼容）」只认一个 baseUrl，
 * 这个服务把 POST /v1/chat/completions 原样转给 DeepSeek 官方接口，
 * 并在本地补上 API Key（浏览器里不用填真 Key，也不怕被站点脚本读到）。
 *
 * 零依赖，直接用 DSH 自带的 node 跑：node server.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'
import os from 'node:os'
import { findFacePopup, captureFaceQr, refreshFaceQr } from './face.mjs'
import { readMailCred, smtpSend, mailCredReady } from './mailer.mjs'
import { startReportWatch, readWatchState } from './report-watch.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const CONFIG_FILE = path.join(here, 'config.json')
const USAGE_FILE = path.join(here, 'usage.log')
// 鱼鱼页面事件上报：脚本每 5s / 关页前 flush，上限 300 条，只在本机端口暴露
const PAGE_LOG = []

// 用户脚本可能随升级改名（例如 OCS-5.9.0-鱼鱼版.user.js）。
// 每次请求都重新扫描包目录下的 OCS-*.user.js，取「版本号最高，其次 mtime 最新」的一个；
// 一个都扫不到时退回历史固定文件名，保证旧用法不炸。
const USERSCRIPT_FALLBACK = 'OCS-5.9.0-鱼鱼版.user.js'
function resolveUserscript() {
  const cands = []
  try {
    for (const f of fs.readdirSync(here)) {
      if (!/^OCS-.*\.user\.js$/i.test(f)) continue
      const full = path.join(here, f)
      let st
      try { st = fs.statSync(full) } catch { continue }
      if (!st.isFile()) continue
      const vm = f.match(/(\d+)\.(\d+)\.(\d+)/)
      const ver = vm ? Number(vm[1]) * 1e6 + Number(vm[2]) * 1e3 + Number(vm[3]) : 0
      cands.push({ file: f, full, size: st.size, mtime: st.mtimeMs, version: vm ? vm[0] : '', ver })
    }
  } catch {}
  cands.sort((a, b) => (b.ver - a.ver) || (b.mtime - a.mtime))
  if (cands.length) return cands[0]
  try {
    const full = path.join(here, USERSCRIPT_FALLBACK)
    const st = fs.statSync(full)
    return { file: USERSCRIPT_FALLBACK, full, size: st.size, mtime: st.mtimeMs, version: '5.9.0', ver: 5009000 }
  } catch { return null }
}

const defaults = {
  port: 8787,
  host: '127.0.0.1',
  apiKey: '',
  upstream: 'https://api.deepseek.com',
  defaultModel: 'deepseek-flash',
  // 元 / 百万 token（DeepSeek 官方价目，2026-11）
  price: { inputMiss: 2, inputHit: 0.04, output: 8 },
}
const readConfig = () => {
  if (!fs.existsSync(CONFIG_FILE)) return {}
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')
  try {
    return JSON.parse(raw)
  } catch (e) {
    log(`config.json 解析失败（${e.message}），先用默认配置`)
    return {}
  }
}
// deepseek-v4-pro：难题升级用的强模型（支持 reasoning_effort，无视觉）
const KNOWN_MODELS = ['deepseek-flash', 'deepseek-v4-pro']
const KNOWN_EFFORTS = ['low', 'high', 'max']
const EFFORT_MIN_TOKENS = { low: 512, high: 1024, max: 4096 }

function validateConfig(c) {
  const warnings = []
  // 未知模型名会被上游静默当成 flash，必须提示
  for (const key of ['answerModel', 'hardModel', 'defaultModel']) {
    const m = c[key]
    if (m && !KNOWN_MODELS.includes(m)) {
      warnings.push(`${key}="${m}" 不是已知模型（只有 ${KNOWN_MODELS.join(' / ')}），上游会静默当成 deepseek-flash`)
    }
  }

  // 非法力度被上游忽略
  const efforts = c.reasoningEffort || {}
  for (const [model, level] of Object.entries(efforts)) {
    if (level && !KNOWN_EFFORTS.includes(String(level))) {
      warnings.push(`reasoningEffort["${model}"]="${level}" 非法（只能是 low/high/max），已按 high 处理`)
      efforts[model] = 'high'
    }
  }
  // maxTokens 与力度不匹配：思考 token 会吃光额度导致空答案
  const activeEffort = String(efforts[c.hardModel] || efforts[c.answerModel] || 'high')
  const need = EFFORT_MIN_TOKENS[activeEffort] || 1024
  const cur = Number(c.maxTokens) || 2048
  if (cur < need) {
    warnings.push(`maxTokens=${cur} 对 effort=${activeEffort} 偏小（建议 ≥ ${need}），已临时抬到 ${need}`)
    c.maxTokens = need
  }
  c.maxTokens = Math.max(256, Number(c.maxTokens) || 2048)
  // 超时太小 + 高力度 = 必然超时
  const to = Number(c.timeoutMs) || 45000
  if (to < 15000 && activeEffort === 'max') {
    warnings.push(`timeoutMs=${to} 配 effort=max 很可能超时（建议 ≥ 30000）`)
  }
  c.timeoutMs = Math.max(3000, to)
  return warnings
}

const VERSION = (() => {
  try {
    const raw = fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8').replace(/^\uFEFF/, '')
    const m = JSON.parse(raw)
    return String(m.version || 'unknown')
  } catch {
    return 'unknown'
  }
})()

const cfg = { ...defaults, ...readConfig() }
const RECENT = []

const CACHE_FILE = new URL('./cache.json', import.meta.url)
const CACHE = (() => {
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8').replace(/^\uFEFF/, '')
    const obj = JSON.parse(raw)
    return obj && typeof obj === 'object' ? obj : {}
  } catch {
    return {}
  }
})()
let cacheHits = 0
let cacheDirty = false
function normKey(title, type, options) {
  const t = String(title || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（）()【】\[\]？?！!，,。.；;：:"'“”‘’·、\-_/\\|]/g, '')
    .slice(0, 160)
  // 题干 + 题型 + 选项摘要：只按题干会缓存跨题型/跨选项的错误答案，
  // 升级缓存键后旧条目自然失效，避免「第一次答错，后面三次都复用错答案」。
  const ty = String(type || '').trim()
  const oh = String(options || '').replace(/\s+/g, '').slice(0, 200)
  return ty || oh ? `${t}|${ty}|${oh}` : t
}
// 缓存开关：显式 useCache=true 一直有效；difficulty.enabled 打开时按 difficulty.cache 走
// （分级方案里「重复题 44%」是省成本的主要来源，但要用户先验过才生效，所以默认仍是关）。
function cacheEnabled() {
  if (cfg.useCache === true) return true
  return tieringOn() && DIFF.cache !== false
}
// 只缓存「结构可信」的答案：多选只缓存 ≥2 个字母，单选/判断认规范格式。
// 否则一次低质量调用会把错答案钉死，后续同题直接复用。
function cacheableAnswer(type, answer, optionsSet) {
  const a = String(answer || '').trim()
  if (!a) return false
  if (type === 'single' || type === '单选') return /^[A-H]$/u.test(a)
  if (type === 'multiple' || type === '多选') return /^[A-H]{2,8}$/u.test(a)
  if (type === 'judgement' || type === '判断') return /^(对|错|A|B)$/u.test(a)
  if (type === 'completion' || type === '填空') return a.length <= 500
  if (!type || type === 'unknown') return optionsSet && optionsSet.size >= 2 && /^[A-H]{2,8}$/u.test(a)
  return true
}
function cacheGet(title, type, options) {
  if (!cacheEnabled()) return ''
  const v = CACHE[normKey(title, type, options)]
  return typeof v === 'string' ? v : ''
}
function cachePut(title, answer, type, options, force) {
  if (!cacheEnabled() || !answer) return
  if (!force && !cacheableAnswer(type, answer, null)) return
  const k = normKey(title, type, options)
  if (!k) return
  if (CACHE[k] === answer) return
  CACHE[k] = answer
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(CACHE), 'utf8') } catch {}
}

const BLANKMAP_FILE = new URL('./blank-map.json', import.meta.url)
const BLANKMAP = (() => {
  try {
    const raw = fs.readFileSync(BLANKMAP_FILE, 'utf8').replace(/^\uFEFF/, '')
    const o = JSON.parse(raw)
    if (!o || typeof o !== 'object') return {}
    // 迁移：旧的 key 只去了空格，这里统一重新归一化
    const out = {}
    let changed = false
    for (const [k, v] of Object.entries(o)) {
      const nk = String(k).replace(/[\s\u3000]+/g, '')
        .replace(/[（）()【】\[\]？?！!，,。.；;：:"'“”‘’·、\-_/\\|]/g, '')
        .slice(0, 200)
      if (nk !== k) changed = true
      const num = Number(v) || 0
      if (nk && num > 0) out[nk] = num
    }
    if (changed) { try { fs.writeFileSync(BLANKMAP_FILE, JSON.stringify(out), 'utf8') } catch {} }
    return out
  } catch { return {} }
})()
function pickPath(obj, path) {
  if (!path) return ''
  let cur = obj
  for (const key of String(path).split('.')) {
    if (cur == null) return ''
    cur = Array.isArray(cur) && /^\d+$/.test(key) ? cur[Number(key)] : cur[key]
  }
  if (Array.isArray(cur)) return String(cur[0] ?? '')
  if (cur && typeof cur === 'object') return String(cur.answer ?? cur.result ?? '')
  return cur == null ? '' : String(cur)
}

async function askExternalBank(title, options, type) {
  const b = cfg.externalBank
  if (!b || b.enabled === false || !b.url) return ''
  try {
    const bodyTpl = String(b.bodyTemplate || '{"title":"${title}","options":"${options}","type":"${type}"}')
    const filled = bodyTpl
      .replace(/\$\{title\}/g, JSON.stringify(title).slice(1, -1))
      .replace(/\$\{options\}/g, JSON.stringify(options).slice(1, -1))
      .replace(/\$\{type\}/g, type)
    const method = String(b.method || 'POST').toUpperCase()
    let url = b.url
    if (method === 'GET') {
      // 支持 title/options/type 三个查询参数（ZE题库 等）
      const qp = []
      qp.push('title=' + encodeURIComponent(title))
      if (options) qp.push('options=' + encodeURIComponent(options))
      if (type) qp.push('type=' + encodeURIComponent(type))
      url = b.url + (b.url.includes('?') ? '&' : '?') + qp.join('&')
    }
    const res = await fetch(url, {
      method,
      headers: Object.assign({ 'content-type': 'application/json' }, b.headers || {}),
      body: method === 'GET' ? undefined : filled,
      signal: AbortSignal.timeout(Number(b.timeoutMs) || 8000),
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    const ans = json ? pickPath(json, b.answerPath || 'answer') : String(text || '').trim().slice(0, 200)
    const clean = String(ans || '').trim()
    if (!clean) return ''
    if (['single', 'multiple', 'judgement', '判断'].includes(type)) {
      const letters = clean.toUpperCase().replace(/[^A-H]/g, '')
      return letters || clean
    }
    return clean
  } catch (e) {
    log('external bank error: ' + e.message)
    return ''
  }
}

function blankKey(title) {
  // 和 cache 的 normKey 保持一致：去空格 + 去标点，避免题干标点差异导致记不住
  return String(title || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（）()【】\[\]？?！!，,。.；;：:"'“”‘’·、\-_/\\|]/g, '')
    .slice(0, 200)
}
function blankLookup(title) {
  const v = BLANKMAP[blankKey(title)]
  return Number(v) || 0
}
function blankSave(title, n) {
  const k = blankKey(title)
  if (!k || !n) return
  BLANKMAP[k] = Number(n)
  try { fs.writeFileSync(BLANKMAP_FILE, JSON.stringify(BLANKMAP), 'utf8') } catch {}
}


// 旧配置兜底：只有「未知模型」才忽略。deepseek-v4-pro 已在白名单里，
// 允许它作为难题升级模型（difficulty.enabled=true 时才会被真正用到）。
if (cfg.hardModel && !KNOWN_MODELS.includes(String(cfg.hardModel))) {
  log(`ignoring hardModel "${cfg.hardModel}" (known: ${KNOWN_MODELS.join(' / ')})`)
  cfg.hardModel = ''
}

// 老配置兜底：没写 guessWhenEmpty 的按 true 处理（宁可蒙一个，也别显示“无”）
if (cfg.guessWhenEmpty === undefined) cfg.guessWhenEmpty = true
if (cfg.fillBlanks === undefined) cfg.fillBlanks = 0

const CONFIG_WARNINGS = validateConfig(cfg)

// ─────────────────────────── 分级答题（方向2） ───────────────────────────
// 默认关闭：difficulty.enabled=false 时，模型选择/额度/缓存行为与旧版一致。
const DIFF = {
  enabled: false,
  rules: {},
  shadowRate: 0,
  cache: true,
  easyMaxTokens: 1024,
  hardMaxTokens: 4096,
  retryMaxTokens: 8192,
  consensus: { enabled: false, types: ['judgement', '判断'] },
  ...(cfg.difficulty && typeof cfg.difficulty === 'object' ? cfg.difficulty : {}),
}
DIFF.rules = {
  hardTypes: ['completion', 'multiple', '填空', '多选'],
  longTitle: 90,
  minOptionsHard: 5,
  hardKeywords: '计算|下列哪些|不包括|错误|不正确|排序|以上都',
  ...(DIFF.rules && typeof DIFF.rules === 'object' ? DIFF.rules : {}),
}
const BUDGET = { dailyYuan: 0, ...(cfg.budget && typeof cfg.budget === 'object' ? cfg.budget : {}) }
const SECURITY = {
  sharedToken: '',
  allowImages: true,
  originAllowlist: [],
  ...(cfg.security && typeof cfg.security === 'object' ? cfg.security : {}),
}

// ───────────────── 浮窗「答题模型」三档（auto / easy / hard） ─────────────────
// 存在 answer-mode.json：OCS 浮窗点一下就写这里，重启中继后仍然保持。
// auto = 按难度自动分级（要用 config.difficulty.enabled 才真的分级，否则等同 easy）；
// easy = 一律用 answerModel（便宜）；hard = 一律用 hardModel（准）。
const MODE_FILE = path.join(here, 'answer-mode.json')
const MODES = ['auto', 'easy', 'hard']
// provider = 浮窗里选的供应商名（'' = 跟随 config.activeProvider / 默认线路）
const RUNTIME = { mode: 'auto', provider: null }
function loadRuntimeMode() {
  try {
    const j = JSON.parse(String(fs.readFileSync(MODE_FILE, 'utf8')).replace(/^\uFEFF/, ''))
    const m = String((j && j.mode) || '')
    if (MODES.includes(m)) RUNTIME.mode = m
    // 没写这个键 = 没选过（跟随 config.activeProvider），和「显式选默认线路（''）」是两回事
    RUNTIME.provider = typeof (j && j.provider) === 'string' ? String(j.provider) : null
    const p = RUNTIME.provider || ''
    if (p && !providerList().some((x) => x.name === p)) {
      log('answer-mode.json 里选的供应商「' + p + '」已不在 config.providers 里，这次按默认线路答题')
    }
  } catch {}
}
function saveRuntimeMode(mode, provider) {
  if (!MODES.includes(mode)) return false
  RUNTIME.mode = mode
  if (provider !== undefined) RUNTIME.provider = provider === null ? null : String(provider)
  try {
    const payload = { mode: RUNTIME.mode, updatedAt: new Date().toISOString() }
    if (RUNTIME.provider !== null) payload.provider = RUNTIME.provider
    fs.writeFileSync(MODE_FILE, JSON.stringify(payload, null, 2), 'utf8')
    return true
  } catch (e) {
    log('save answer-mode.json failed: ' + (e && e.message))
    return false
  }
}
loadRuntimeMode()
// 分级（换模型 + 分额度）是否生效：难度开关打开，或者浮窗选了 easy/hard 手动指定
function tieringOn() { return Boolean(DIFF.enabled) || RUNTIME.mode !== 'auto' }
function modeLabel(mode, provider) {
  const p = activeProvider(provider === undefined ? RUNTIME.provider : provider)
  const easy = p.easy
  const hard = String(p.hard || '')
  const tag = p.source === 'provider' ? '（' + p.name + '）' : ''
  if (mode === 'easy') return '省 · 只用 ' + easy + tag
  if (mode === 'hard') return '准 · 只用 ' + (hard ? hard + tag : easy + '（这家没配强模型，等同省）')
  return (DIFF.enabled ? '自动 · 按难度' : '自动 · 按难度（分级未开，等同省）') + tag
}

if (cfg.hardModel && !(cfg.priceByModel && cfg.priceByModel[cfg.hardModel])) {
  CONFIG_WARNINGS.push('hardModel "' + cfg.hardModel + '" 没配 priceByModel：成本估算会按 price（低价档）算，会低估花费')
}

const METRICS = {
  startedAt: new Date().toISOString(),
  day: new Date().toISOString().slice(0, 10),
  costYuan: 0,
  byTier: {}, byModel: {}, byType: {}, escalateReasons: {}, emptyByModel: {},
  byAccount: {},   // { accD: { calls, costYuan } }：按答题账号分桶（随日重置）
  dedupSaved: 0, budgetSkips: 0, cacheHits: 0,
}
function bump(map, key) { map[key] = (map[key] || 0) + 1 }
function todayKey() { return new Date().toISOString().slice(0, 10) }

// OCS 传给题库的 options 是「纯文本换行拼接」，没有 A./B. 前缀；
// 所以旧判定 hasOptions 恒 false。这里两种都认：有前缀按前缀，没有就按行序推断。
function optionLetters(options) {
  const set = new Set()
  for (const line of String(options || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-H])[.、．)）]\s*\S/)
    if (m) set.add(m[1])
  }
  if (set.size) return set
  const lines = String(options || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  for (let i = 0; i < Math.min(lines.length, 8); i++) set.add(String.fromCharCode(65 + i))
  return set
}
function optionLineCount(options) {
  return String(options || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).length
}
// 难度判定：规则可解释，reasons 会写进日志与 /metrics，便于事后校准与下线
function classifyDifficulty({ type, title, options, images, allowImages }) {
  // 图片题：默认不许升级（大多数强模型没有图片输入）。只有当前这家供应商显式声明 vision=true
  // 才让它继续走下面的难度判定，否则升级＝把图丢掉。
  if (images && String(images).trim() && !allowImages) {
    return { hard: false, reasons: ['image:blocked'] }
  }
  const reasons = []
  const t = String(type || '')
  const r = DIFF.rules
  if (Array.isArray(r.hardTypes) && r.hardTypes.includes(t)) reasons.push('type:' + t)
  const n = optionLineCount(options)
  if (n > 0 && n >= (Number(r.minOptionsHard) || 5)) reasons.push('options:' + n)
  const len = String(title || '').length
  if (len > (Number(r.longTitle) || 90)) reasons.push('long-title:' + len)
  if (r.hardKeywords && new RegExp(String(r.hardKeywords), 'i').test(String(title || ''))) reasons.push('keyword')
  return { hard: reasons.length > 0, reasons }
}
function budgetBlocked() {
  const day = todayKey()
  if (METRICS.day !== day) { METRICS.costYuan = 0; METRICS.byAccount = {}; METRICS.day = day }
  const cap = Number(BUDGET.dailyYuan) || 0
  return cap > 0 && METRICS.costYuan >= cap
}
// 同题并发去重：payload 完全一致的上游请求只发一次（OCS 重试/多账号会同时打同一题）
const INFLIGHT = new Map()

// 本机滥用防护：token 与 Origin 白名单，默认都关（不填就不启用）
function denyBySecurity(req, res) {
  const token = String(SECURITY.sharedToken || '')
  if (token) {
    const got = String(req.headers['x-relay-token'] || '')
    if (got !== token) {
      json(res, 401, { ok: false, error: 'unauthorized: x-relay-token missing or invalid' }, req)
      return true
    }
  }
  const allow = Array.isArray(SECURITY.originAllowlist) ? SECURITY.originAllowlist.filter(Boolean) : []
  const origin = String(req.headers.origin || '')
  if (allow.length && origin && !allow.some((a) => origin === a || origin.endsWith(a))) {
    json(res, 403, { ok: false, error: 'origin not allowed: ' + origin }, req)
    return true
  }
  return false
}

// 供应商快照（脱敏）：apiKey 只回「有没有配」，绝不回内容
function providerSnapshot() {
  const list = providerList()
  const eff = activeProvider(RUNTIME.provider)
  return {
    selected: RUNTIME.provider || '',
    active: eff.name,
    source: eff.source,
    configured: list.length > 0,
    providers: list.map((p) => ({
      name: p.name,
      model: p.model,
      hardModel: p.hardModel,
      vision: p.vision === true,
      enabled: p.enabled,
      keyConfigured: Boolean(p.apiKey || cfg.apiKey),
    })),
  }
}

// GET /mode 的返回体：浮窗按它渲染三个按钮 + 供应商下拉
function modeSnapshot() {
  const prov = activeProvider(RUNTIME.provider)
  const easy = prov.easy
  const hard = String(prov.hard || '')
  const ps = providerSnapshot()
  return {
    ok: true,
    mode: RUNTIME.mode,
    label: modeLabel(RUNTIME.mode),
    modes: MODES.map((m) => ({
      mode: m,
      label: modeLabel(m),
      short: m === 'easy' ? '省' : m === 'hard' ? '准' : '自动',
      model: m === 'easy' ? easy : m === 'hard' ? (hard || easy) : '',
      available: m !== 'hard' || Boolean(hard),
    })),
    difficultyEnabled: Boolean(DIFF.enabled),
    tieringOn: tieringOn(),
    answerModel: easy,
    hardModel: hard,
    models: KNOWN_MODELS,
    provider: RUNTIME.provider || '',
    providerActive: prov.name,
    providerSource: prov.source,
    providers: ps.providers,
  }
}

function metricsSnapshot() {
  return {
    ok: true,
    startedAt: METRICS.startedAt,
    day: METRICS.day,
    costYuan: Number(METRICS.costYuan.toFixed(5)),
    byAccount: Object.fromEntries(Object.entries(METRICS.byAccount).map(([k, v]) => [k, { calls: v.calls, costYuan: Number(v.costYuan.toFixed(5)) }])),
    counts: {
      byTier: METRICS.byTier,
      byModel: METRICS.byModel,
      byType: METRICS.byType,
      escalateReasons: METRICS.escalateReasons,
      emptyByModel: METRICS.emptyByModel,
    },
    dedupSaved: METRICS.dedupSaved,
    budgetSkips: METRICS.budgetSkips,
    cache: { hits: cacheHits, size: Object.keys(CACHE).length },
    difficulty: {
      enabled: Boolean(DIFF.enabled),
      mode: RUNTIME.mode,
      tieringOn: tieringOn(),
      answerModel: activeProvider(RUNTIME.provider).easy,
      hardModel: String(activeProvider(RUNTIME.provider).hard || ''),
      provider: RUNTIME.provider || '',
      providerActive: activeProvider(RUNTIME.provider).name,
      easyMaxTokens: Number(DIFF.easyMaxTokens) || 1024,
      hardMaxTokens: Number(DIFF.hardMaxTokens) || 4096,
      rules: DIFF.rules,
      consensus: DIFF.consensus,
    },
    budget: { dailyYuan: Number(BUDGET.dailyYuan) || 0, spentToday: Number(METRICS.costYuan.toFixed(5)), byAccount: METRICS.byAccount, blocked: budgetBlocked() },
  }
}

// vision 能力判定：改成"按上游实际支持哪些模型来判断"，不再按名字瞎猜。
// 老逻辑只要看到 DeepSeek 官方接口就整体禁用视觉，连 deepseek-flash 这种
// 自带 image 输入的模型也被一起关掉了，结果图片题全废。
const VISION_MODEL_PATTERNS = [
  /^qwen\d?(\.\d+)?-vl/i,
  /^qwen-vl/i,
  /^gpt-4o/i,
  /^gpt-4\.1/i,
  /^gpt-4-turbo/i,
  /^gpt-5/i,
  /^o[34]-/i,
  /^gemini/i,
  /^glm-4v/i,
  /^glm-4\.5v/i,
  /^doubao.*vision/i,
  /^ernie/i,
  /^hunyuan/i,
  /^step-1v/i,
  /^minicpm-v/i,
  /^internvl/i,
  /^deepseek-flash/i,
]

// 视觉模型：优先用配置里写死的 visionModel，没写就跟着当前答题模型走。
function resolveVisionModel() {
  const explicit = String(cfg.visionModel || '').trim()
  if (explicit) return explicit
  const prov = activeProvider()
  return String(prov.model || cfg.answerModel || cfg.defaultModel || 'deepseek-flash')
}

// 返回 { enabled, model, reason, note }：reason 非空即禁用原因（会在 /health 露出）。
function getVisionCapability() {
  const prov = activeProvider()
  const model = resolveVisionModel()
  const explicit = String(cfg.visionModel || '').trim()
  const known = VISION_MODEL_PATTERNS.some((re) => re.test(model))
  const isDeepSeekUpstream = /api\.deepseek\.com/i.test(String(prov.baseUrl || ''))
  if (isDeepSeekUpstream) {
    if (!/^deepseek/i.test(model)) {
      return { enabled: false, model, reason: '上游 ' + prov.baseUrl + ' 是 DeepSeek 官方接口，只提供 deepseek-* 模型（其中 deepseek-flash 支持图片输入）；当前视觉模型 ' + model + ' 不在其中，已降级禁用', note: '' }
    }
    if (!/^deepseek-flash/i.test(model)) {
      return { enabled: false, model, reason: '上游 ' + prov.baseUrl + ' 的 ' + model + ' 只支持文本输入（图片模型请用 deepseek-flash），已降级禁用', note: '' }
    }
    return { enabled: true, model, reason: '', note: '' }
  }
  if (explicit && !known) {
    return { enabled: false, model, reason: 'config.json 里指定的视觉模型 ' + model + ' 不在已知支持图片输入的名单里（已知：qwen3-vl-plus、gpt-4o、gemini、deepseek-flash 等），为避免静默失败已禁用', note: '' }
  }
  return { enabled: true, model, reason: '', note: known ? '' : '模型名不在已知视觉模型表里，按乐观模式启用；若 /vision 报模型不支持，请在 config.json 里显式指定 visionModel' }
}

function log(line) {
  const stamp = new Date().toISOString()
  const text = `${stamp} ${line}`
  console.log(text)
  try {
    fs.appendFileSync(USAGE_FILE, text + '\n', 'utf8')
  } catch {}
}

function json(res, code, body, req) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8')
  const origin = String(req?.headers?.origin ?? '')
  const cors = origin
    ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-private-network': 'true', vary: 'origin' }
    : { 'access-control-allow-origin': '*', 'access-control-allow-private-network': 'true' }
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    ...cors,
  })
  res.end(buf)
}

// 把判断题的 对/错 映射成页面选项里真实存在的词（OCS 按“答案文字 == 选项文字”去点）
function mapJudgementToOptions(val, options) {
  const truthy = ['对', '正确', '√', '是', 'T', 'True', 'true']
  const falsy = ['错', '错误', '×', '否', 'F', 'False', 'false']
  const want = val === '对' ? truthy : falsy
  const opts = String(options || '')
    .split(/\r?\n/)
    .map((line) => {
      const m = line.match(/^\s*([A-H])[.、．)）]\s*(.+)$/)
      return m ? { letter: m[1], text: m[2].trim() } : null
    })
    .filter(Boolean)
  for (const o of opts) if (want.some((w) => o.text === w)) return o.text
  for (const o of opts) if (want.some((w) => o.text.includes(w))) return o.text
  if (opts.length === 2) return val === '对' ? opts[0].text : opts[1].text
  return val
}


// ---------------- 联网搜索（可选，默认关） ----------------
function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

async function searchContext(query) {
  const ws = cfg.webSearch || {}
  if (ws.enabled !== true) return ''
  const engine = String(ws.engine || 'bing').toLowerCase()
  const topN = Number(ws.topN) || 3
  const to = Number(ws.timeoutMs) || 5000
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'
  const q = encodeURIComponent(String(query).slice(0, 80))
  const urls = {
    bing: 'https://cn.bing.com/search?q=' + q + '&setlang=zh-CN',
    baidu: 'https://www.baidu.com/s?wd=' + q,
    so360: 'https://www.so.com/s?q=' + q,
  }
  const url = urls[engine] || urls.bing
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': ua, 'accept-language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(to),
    })
    const html = await r.text()
    let blocks = []
    if (engine === 'baidu') blocks = html.match(/<div[^>]*class="[^"]*(result|result-op)[^"]*"[\s\S]{0,2000}?<\/div>/g) || []
    else if (engine === 'so360') blocks = html.match(/<li[^>]*class="[^"]*res-list[^"]*"[\s\S]{0,2000}?<\/li>/g) || []
    else blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) || []
    const texts = blocks.map((b) => stripTags(b)).filter((t) => t.length > 30).slice(0, topN)
    if (!texts.length) return ''
    const merged = texts.map((t, i) => `[${i + 1}] ${t.slice(0, 260)}`).join('\n')
    log(`web: ${engine} 抓到 ${blocks.length} 条，采用 ${texts.length} 条`)
    return merged.slice(0, Number(ws.maxChars) || 900)
  } catch (e) {
    log('web search failed: ' + e.message)
    return ''
  }
}


// ---------------- 多模型（OpenAI 兼容） ----------------

// 拼 chat/completions 地址（baseUrl 可能带 /compatible-mode 这类路径）
function chatUrlOf(base) {
  const b = String(base || '').trim().replace(/\/+$/, '')
  return b + '/v1/chat/completions'
}

// 供应商清单（内部形态）：config.providers 里每一条 = 一家 OpenAI 兼容服务。
// model = 这家「便宜/常用」的模型（省档），hardModel = 这家的强模型（准档），两档必须同属一家，
// 否则模型名发到别家 baseUrl 上就是 400。
function providerList() {
  const list = Array.isArray(cfg.providers) ? cfg.providers.filter((p) => p && typeof p === 'object') : []
  return list
    .map((p) => ({
      name: String(p.name || '').trim(),
      baseUrl: String(p.baseUrl || '').trim(),
      apiKey: String(p.apiKey || '').trim(),
      model: String(p.model || '').trim(),
      hardModel: String(p.hardModel || '').trim(),
      // 只有显式写 true 才算「这家能看图片」：默认 false，宁可不让它升级，也不把图静默丢掉
      vision: p.vision === true,
      enabled: p.enabled === true,
    }))
    .filter((p) => p.name)
}

// 默认线路：顶层 apiKey + upstream，忽略 providers（老配置、或者浮窗显式选「默认线路」时走这里）
function defaultLine() {
  const easy = String(cfg.answerModel || cfg.defaultModel || 'deepseek-flash')
  return {
    name: '默认',
    baseUrl: String(cfg.upstream || 'https://api.deepseek.com'),
    apiKey: String(cfg.apiKey || ''),
    model: easy,
    easy,
    hard: String(cfg.hardModel || ''),
    vision: false,
    selected: false,
    source: 'default',
  }
}

function fromProvider(p, selected) {
  const easy = p.model || String(cfg.answerModel || cfg.defaultModel || 'deepseek-flash')
  return {
    name: p.name,
    baseUrl: p.baseUrl || String(cfg.upstream || 'https://api.deepseek.com'),
    apiKey: p.apiKey || String(cfg.apiKey || ''),
    model: easy,      // 兼容旧调用点
    easy,
    hard: p.hardModel || '',
    vision: p.vision === true,
    selected: Boolean(selected),
    source: 'provider',
  }
}

// 取当前生效的供应商。三种语义，别混：
//   undefined / null → 没选过 → 跟随 config.activeProvider（/settings 里「用它答题」那一家）
//   ''              → 用户显式选了「默认线路」（顶层 apiKey + upstream）
//   'X'             → 用户显式选了供应商 X；X 已不在 providers 里就退回 config 那条链
// 回退链：指定的那家 → config.activeProvider → 第一条 enabled → 默认线路
function activeProvider(nameOverride) {
  const list = providerList()
  const followConfig = nameOverride === undefined || nameOverride === null
  if (followConfig) {
    const wantCfg = String(cfg.activeProvider || '')
    const p = (wantCfg && list.find((x) => x.name === wantCfg)) || list.find((x) => x.enabled) || null
    return p ? fromProvider(p, Boolean(wantCfg && p.name === wantCfg)) : defaultLine()
  }
  const want = String(nameOverride)
  if (!want) return defaultLine()
  const wantCfg = String(cfg.activeProvider || '')
  const p =
    list.find((x) => x.name === want) ||
    (wantCfg && list.find((x) => x.name === wantCfg)) ||
    list.find((x) => x.enabled) ||
    null
  return p ? fromProvider(p, true) : defaultLine()
}

// 分模型单价：cfg.priceByModel[model] 优先，没配就回退 cfg.price（旧行为）。
// 不配 pro 单价时会低估预算消耗，所以启动时会 warn 一次（见 CONFIG_WARNINGS）。
function priceFor(model, providerName) {
  const m = String(model || '')
  const pn = String(providerName || '')
  const table = cfg.priceByModel && typeof cfg.priceByModel === 'object' ? cfg.priceByModel : {}
  // 两家可能都有叫 pro 的模型，单价不一样 → 先认 "供应商/模型"，再退回只按模型名（旧写法）
  const p = (pn && m && table[pn + '/' + m]) || (m && table[m])
  if (p && typeof p === 'object') {
    return {
      inputHit: Number(p.inputHit ?? cfg.price.inputHit) || 0,
      inputMiss: Number(p.inputMiss ?? cfg.price.inputMiss) || 0,
      output: Number(p.output ?? cfg.price.output) || 0,
    }
  }
  return cfg.price
}
function estimate(usage, model, providerName) {
  if (!usage) return 0
  const hit = usage.prompt_cache_hit_tokens ?? 0
  const miss = usage.prompt_cache_miss_tokens ?? Math.max(0, (usage.prompt_tokens ?? 0) - hit)
  const out = usage.completion_tokens ?? 0
  const price = priceFor(model, providerName)
  const yuan =
    (hit * price.inputHit + miss * price.inputMiss + out * price.output) / 1_000_000
  return yuan
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks)
}


// ---------------- 人脸二维码送达（faceNotify，零依赖） ----------------

// CDP 调试端口：从 accounts.json 收集每个账号的 cdpPort（主账号 9222 / accB 9223），
// 再补 cfg.faceCdpPort 兜底。人脸弹窗可能出现在任一账号的窗口里，所以要逐个探，
// 不能写死某一个端口——否则只有配了那个端口的账号能取码。
// 端口 → 账号 的对应关系必须保留：送达渠道是按 account 过滤的
// （sendViaSct / sendViaPushplus 里 c.account === meta.account），
// 之前只返回端口数组，导致 /api/face/capture 硬编码 account:'default'，
// accB 抓到的二维码永远走不到 accB 的渠道。
function faceCdpTargets() {
  const list = []
  const push = (p, account) => {
    const n = Number(p)
    if (!Number.isFinite(n) || n <= 0) return
    const acc = String(account || '')
    // 同一端口只收一次；账号名带上，供送达路由使用
    if (list.some((x) => x.port === n)) return
    list.push({ port: n, account: acc || 'default' })
  }
  try {
    const raw = fs.readFileSync(path.join(here, 'accounts.json'), 'utf8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw)
    for (const a of (Array.isArray(j.accounts) ? j.accounts : [])) {
      if (a && a.enabled !== false && a.cdpPort) push(a.cdpPort, a.id || a.label)
    }
  } catch {}
  push(cfg.faceCdpPort, 'default')
  if (!list.length) push(9223, 'default')
  return list
}

function faceCdpPorts() {
  return faceCdpTargets().map((t) => t.port)
}

// 按 accounts.json 的顺序逐个端口探人脸弹窗，第一个探测到弹窗的端口胜出。
// 全部没探到时返回每个端口的失败原因，供 /api/face/status 展示。
async function findFacePopupAny() {
  const tried = []
  // 「弹窗真的弹出来了、但二维码已失效」的候选。以前这种状态直接丢掉，
  // 上层只收到 found:false，于是自动轮询永远不知道页面正挂着一张死码在等人点刷新。
  let near = null
  for (const t of faceCdpTargets()) {
    try {
      const d = await findFacePopup(t.port)
      tried.push({ port: t.port, account: t.account, found: !!d.found, present: !!d.present, visible: !!d.visible, expired: !!d.expired, noTarget: !!d.noTarget, pages: d.pages, error: d.error })
      if (d.found) return { ...d, port: t.port, account: t.account, tried }
      // visible：弹窗关掉后 DOM 仍在、display 也不是 none，只有盒子尺寸为 0；
      // 不加这条就会对着一个已经关掉的弹窗反复点「刷新」。
      if (d.present && d.visible && !d.hidden && (d.expired || !d.src) && !near) near = { ...d, port: t.port, account: t.account }
    } catch (e) {
      tried.push({ port: t.port, account: t.account, found: false, error: String(e.message || e) })
    }
  }
  if (near) return { ...near, found: false, present: true, tried }
  return { found: false, tried }
}

// 多账号版：把所有「真的弹出来了」的人脸弹窗都收上来，而不是首个命中就返回。
// 起因（2026-11-23 accD）：findFacePopupAny 只返回第一个探到弹窗的端口，
// 只要 accB 的弹窗挂着没人扫，accD 的码就永远轮不到被推送——表现上就像「accD 又卡住了」。
// 这里一次收全：found=有可用码，near=弹窗在但码失效/没 src（交给上层点刷新）。
async function findFacePopupsAll() {
  const tried = []
  const found = []
  const near = []
  for (const t of faceCdpTargets()) {
    try {
      const d = await findFacePopup(t.port)
      tried.push({ port: t.port, account: t.account, found: !!d.found, present: !!d.present, visible: !!d.visible, expired: !!d.expired, noTarget: !!d.noTarget, pages: d.pages, error: d.error })
      if (d.found) { found.push({ ...d, port: t.port, account: t.account }); continue }
      // visible：弹窗关掉后 DOM 仍在、display 也不是 none，只有盒子尺寸为 0；
      // 不加这条就会对着一个已经关掉的弹窗反复点「刷新」。
      if (d.present && d.visible && !d.hidden && (d.expired || !d.src)) near.push({ ...d, port: t.port, account: t.account })
    } catch (e) {
      tried.push({ port: t.port, account: t.account, found: false, error: String(e.message || e) })
    }
  }
  return { found, near, tried }
}

// 送达通道到底配齐了没有——必须逐个键判空。
// 之前只看 channels.length > 0，key 全是空串也报「已配置」，
// 前端会显示绿灯然后静默失败，排查时极具误导性。
//
// 2026-11-22 变更：imgbbKey 不再是必需项。没配 key 时走免注册的 litterbox，
// 所以「图床」这一环永远不会缺；真正决定能不能送达的是「有没有一个带 key 的推送渠道」。
function faceNotifyState() {
  const fn = cfg.faceNotify && typeof cfg.faceNotify === 'object' ? cfg.faceNotify : {}
  const imgbbKey = String(fn.imgbbKey || '').trim()
  const channels = Array.isArray(fn.channels) ? fn.channels.filter((c) => c && typeof c === 'object') : []
  const usable = []
  const reasons = []
  const notes = []
  // 2026-11-24：litterbox 被 BunkerWeb 按 IP 封了（412/403），必须有第二家免注册图床兜底
  if (!imgbbKey) notes.push('imgbbKey 未配置，二维码图片走免注册的 litterbox，失败自动降级 freeimage.host（链接 1 小时过期）')
  // 各类型对应的「密钥字段名」；webhook 类统一叫 webhook，但 url/sendKey/token 也兼容
  const KEY_FIELD = { sct: 'sendKey', pushplus: 'token', dingtalk: 'webhook', wecom: 'webhook', feishu: 'webhook', email: 'to' }
  for (const c of channels) {
    const type = String(c.type || '').trim()
    const key = String(c.sendKey || c.token || c.webhook || c.url || c.to || '').trim()
    // 邮件渠道的「收件人」留空是合法的：默认发给发件人自己
    if (!key && type !== 'email') { reasons.push('渠道 ' + (type || '未知') + ' 的 ' + (KEY_FIELD[type] || 'webhook') + ' 为空'); continue }
    if (!KEY_FIELD[type]) { reasons.push('渠道类型 ' + type + ' 还不支持'); continue }
    usable.push({ type, account: String(c.account || '') || '(全部账号)' })
  }
  if (!usable.length) reasons.push('没有任何可用的送达渠道')
  // 逐账号覆盖：账号 → 群 → bot 一一对应时，最怕「A 账号的码送到 B 账号的群」。
  // 这里明确列出每个账号有没有可用通道，页面上直接标出来。
  const accounts = faceAccountList().map((a) => ({
    id: a.id,
    label: a.label,
    enabled: a.enabled,
    covered: accountDeliverable(a.id),
  }))
  const uncovered = accounts.filter((a) => a.enabled && !a.covered)
  if (uncovered.length) {
    reasons.push('账号 ' + uncovered.map((a) => a.id).join(' / ') + ' 没有对应的送达通道')
  }
  return {
    configured: usable.length > 0,
    imgbbKeySet: Boolean(imgbbKey),
    imageHost: imgbbKey ? 'imgbb' : 'litterbox→freeimage',
    channels: usable,
    accounts,
    reasons,
    notes,
  }
}

// 送达渠道的「公开视图」：webhook 只给打码后的尾巴，避免整条 URL 出现在页面/日志里。
// 打码规则：留前 4 + 后 4，中间固定 6 个圆点，前端可以据此判断「这是已配置的值，别覆盖」。
function maskSecret(s) {
  const v = String(s || '')
  if (!v) return ''
  if (v.length <= 12) return '••••••'
  return v.slice(0, 4) + '••••••' + v.slice(-4)
}

function faceChannelsPublic() {
  const fn = cfg.faceNotify && typeof cfg.faceNotify === 'object' ? cfg.faceNotify : {}
  const list = Array.isArray(fn.channels) ? fn.channels : []
  return list.filter((c) => c && typeof c === 'object').map((c) => {
    const type = String(c.type || '').trim()
    const isMail = type === 'email'
    // 邮件的密钥不是密钥而是收件人，打码没有意义，直接回显（方便核对发给谁）
    const secret = String(c.sendKey || c.token || c.webhook || c.url || c.to || '').trim()
    const at = faceAtConfig(c)
    return {
      type: type,
      id: channelId(c),
      name: String(c.name || ''),
      account: String(c.account || ''),
      set: isMail ? true : Boolean(secret),
      masked: isMail ? '' : maskSecret(secret),
      to: isMail ? String(c.to || '').trim() : '',
      atMobiles: at.mobiles,
      atUserIds: at.userIds,
      atAll: at.atAll,
    }
  })
}

// 最近一次人脸二维码状态（内存态，重启即清；管理页轮询用）
const FACE_STATE = {
  last: null,       // { ts, tsLocal, account, via, delivered, deliverResult, info }
  busy: false,      // 是否正在截取/送达中
}

// 送达流水（只有 sendFaceQR 会写；内存态，重启即清）
// 为什么要单独记：抓码成功 ≠ 送到了。页面只显示「弹窗检测」时，通道坏掉完全看不出来，
// 而失败痕迹只落在 usage.log 和 monitor/alerts/face-notify.txt 里，没人会去翻。
const FACE_DELIVERY = {
  lastOk: null,     // { ts, tsLocal, account, via, host, detail }
  lastFail: null,   // { ts, tsLocal, account, error }
  okCount: 0,
  failCount: 0,
}
function noteDelivery(ok, info = {}) {
  const rec = { ts: Date.now(), tsLocal: isoLocal(), account: info.account || '', via: info.via || '' }
  if (ok) {
    FACE_DELIVERY.okCount++
    FACE_DELIVERY.lastOk = { ...rec, host: info.host || '', detail: info.detail || '' }
  } else {
    FACE_DELIVERY.failCount++
    FACE_DELIVERY.lastFail = { ...rec, error: String(info.error || '') .slice(0, 300) }
  }
}

// 两个发件箱的"配没配"状态：读 DPAPI 要起一次 powershell，太贵，不能跟着 3 秒轮询跑。
// 所以做成 10 分钟 TTL 的懒探测：有人问就返回上次结果，过期了在后台刷新一次。
const MAIL_SLOT_INFO = { at: 0, probing: false, main: null, fallback: null }
const MAIL_SLOT_TTL = 10 * 60 * 1000
function refreshMailSlots() {
  if (MAIL_SLOT_INFO.probing) return
  MAIL_SLOT_INFO.probing = true
  Promise.all([mailCredReady(here, 'main'), mailCredReady(here, 'fallback')])
    .then(([m, f]) => {
      MAIL_SLOT_INFO.main = m
      MAIL_SLOT_INFO.fallback = f
      MAIL_SLOT_INFO.at = Date.now()
    })
    .catch(() => {})
    .then(() => { MAIL_SLOT_INFO.probing = false })
}
function mailSlotsSnapshot() {
  if (Date.now() - MAIL_SLOT_INFO.at > MAIL_SLOT_TTL) refreshMailSlots()
  const pick = (x) => (x ? { ok: !!x.ok, slot: x.slot, account: x.account || '', host: x.host || '', error: x.ok ? '' : String(x.error || '').slice(0, 160) } : null)
  return {
    main: pick(MAIL_SLOT_INFO.main),
    fallback: pick(MAIL_SLOT_INFO.fallback),
    checkedAt: MAIL_SLOT_INFO.at ? new Date(MAIL_SLOT_INFO.at).toISOString() : '',
  }
}

// 数据 URL → PNG Buffer（face.mjs 的 captureFaceQr 只回 data URL）
function dataUrlToBuffer(dataUrl) {
  const m = String(dataUrl || '').match(/^data:image\/[^;]+;base64,(.+)$/s)
  return m ? Buffer.from(m[1], 'base64') : null
}

// ---------------- 局域网直连图（方案 B） ----------------
//
// 问题：钉钉 markdown 里的 `![](https://i.ibb.co/...)` 是**手机客户端自己去拉图**，
// 家里 WiFi 到境外 CDN 不可达时图片就是空白（换流量就正常）。图床换来换去都在境外，
// 治不了根。
//
// 方案：中继自己把二维码落到本地 tmp/face-img/，再用**局域网地址**给图片——
// 手机和电脑在同一个 WiFi 下，直连电脑即可，一个字节都不过公网。
// 同时保留图床链接作为备选（人在外面用流量时点链接）。
//
// 安全：这张图单独开一个 8788 端口的只读小服务（0.0.0.0），
// 只认 /face-img/<16位hex>.png，别的路径一律 404；主中继仍然只听 127.0.0.1，
// 不把整套 API 暴露到局域网。
const FACE_IMG_DIR = path.join(here, 'tmp', 'face-img')
let FACE_LAN_URL = ''

function lanIPv4() {
  try {
    const nets = os.networkInterfaces()
    // 虚拟机 / 容器 / VPN 的网卡地址手机根本连不上，按名字排掉
    const VIRTUAL = /vmware|virtualbox|vethernet|hyper-v|wsl|docker|loopback|tap|tun|npcap|vpn/i
    const cands = []
    for (const key of Object.keys(nets)) {
      if (VIRTUAL.test(key)) continue
      for (const n of nets[key] || []) {
        if (n && n.family === 'IPv4' && !n.internal) cands.push(n.address)
      }
    }
    // 家用路由器几乎都是 192.168.x，其次 10.x；172.16-31 常见于虚拟网段，排最后
    const rank = (a) => (/^192\.168\./.test(a) ? 0 : /^10\./.test(a) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3)
    cands.sort((x, y) => rank(x) - rank(y))
    return cands[0] || ''
  } catch {
    return ''
  }
}

function faceImgPort() {
  return Math.max(0, Number((cfg.faceNotify && cfg.faceNotify.imgPort) || 0) || 0)
}

function saveFaceImage(pngBuffer) {
  try {
    if (!pngBuffer || !pngBuffer.length) return ''
    fs.mkdirSync(FACE_IMG_DIR, { recursive: true })
    const name = crypto.createHash('sha1').update(pngBuffer).digest('hex').slice(0, 16) + '.png'
    const file = path.join(FACE_IMG_DIR, name)
    if (!fs.existsSync(file)) fs.writeFileSync(file, pngBuffer)
    pruneFaceImages()
    return name
  } catch (e) {
    log('face 本地图落盘失败：' + e.message)
    return ''
  }
}

// 只留最近 1 小时的图：二维码 5 分钟就失效，留久了没意义还占地
function pruneFaceImages() {
  try {
    const now = Date.now()
    for (const f of fs.readdirSync(FACE_IMG_DIR)) {
      const p = path.join(FACE_IMG_DIR, f)
      try {
        if (now - fs.statSync(p).mtimeMs > 3600000) fs.unlinkSync(p)
      } catch {}
    }
  } catch {}
}

function faceImgPath(name) {
  // 只接受 16 位 hex + .png：正则锚定后既排除路径穿越，也避免按字符过滤时把 png 的字母吃掉
  const safe = String(name || '').trim()
  if (!/^[0-9a-f]{16}\.png$/i.test(safe)) return null
  const file = path.join(FACE_IMG_DIR, safe)
  return fs.existsSync(file) ? file : null
}

function serveFaceImg(res, name) {
  const file = faceImgPath(name)
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  try {
    const buf = fs.readFileSync(file)
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length, 'cache-control': 'no-store' })
    res.end(buf)
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('read failed')
  }
}

function faceLanUrl(pngBuffer) {
  const port = faceImgPort()
  if (!port) return ''
  const ip = lanIPv4()
  if (!ip) return ''
  const name = saveFaceImage(pngBuffer)
  if (!name) return ''
  return 'http://' + ip + ':' + port + '/face-img/' + name
}

// 只读图服务：独立端口、只认一条路径
function startFaceImgServer() {
  const port = faceImgPort()
  if (!port) return
  try {
    const srv = http.createServer((req, res) => {
      const p = String((req.url || '').split('?')[0])
      const m = p.match(/^\/face-img\/([^/]+)$/)
      if (!m) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      serveFaceImg(res, m[1])
    })
    srv.on('error', (e) => log('face 局域网图服务未启动（端口 ' + port + '）：' + e.message))
    srv.listen(port, '0.0.0.0', () => log('face 局域网图服务已就绪 http://' + (lanIPv4() || '0.0.0.0') + ':' + port + '/face-img/'))
  } catch (e) {
    log('face 局域网图服务异常：' + e.message)
  }
}

function isoLocal(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// 双通道都失败时写 monitor 告警（monitor.mjs 的 ALERT_DIR 同目录约定）
function pushFaceAlert(text) {
  try {
    const dir = path.join(here, 'monitor', 'alerts')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const file = path.join(dir, 'face-notify.txt')
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    const line = `${isoLocal()} ${text}`
    fs.writeFileSync(file, (prev ? prev + '\n' : '') + line, 'utf8')
    log('face alert: ' + text)
  } catch (e) {
    log('face alert 写入失败: ' + e.message)
  }
}

// ①-a imgbb 上传（expiration=600 秒自动过期，二维码不留存）
// 需要 imgbbKey（免费注册可拿）；没配就走下面的 litterbox，免注册。
async function uploadToImgbb(pngBuffer) {
  const key = String(cfg.faceNotify?.imgbbKey || '').trim()
  if (!key) throw new Error('faceNotify.imgbbKey 未配置')
  const form = new FormData()
  form.append('image', new Blob([pngBuffer], { type: 'image/png' }), 'face-qr.png')
  form.append('expiration', '600')
  const up = await fetch('https://api.imgbb.com/1/upload?key=' + encodeURIComponent(key), {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(15000),
  })
  const text = await up.text()
  let body = {}
  try { body = JSON.parse(text) } catch {}
  const url = body?.data?.url
  if (!up.ok || !url) throw new Error('imgbb HTTP ' + up.status + ' ' + String(body?.error?.message || text).slice(0, 120))
  return url
}

// ①-b litterbox 上传（catbox.moe 的临时桶，完全免注册免 key）
//
// 为什么要这一条：imgbb 虽然免费，但要注册拿 key；人脸二维码这条链路
// 卡在「没 key」上很久了 —— 一个需要用户先去注册的步骤，实际使用中就是
// 「这个功能永远用不上」。litterbox 直接 POST 就回一个 https 直链，
// 时效选 1h（二维码本身 5 分钟就过期，1h 已经很宽松），到期自动删除。
//
// 实测（2026-11-22）：POST 200，返回纯文本 URL（不是 JSON）；
// 再拉回来 status 200 / content-type image/png / 首字节 89504e47 = 真 PNG。
async function uploadToLitterbox(pngBuffer) {
  const form = new FormData()
  form.append('reqtype', 'fileupload')
  form.append('time', '1h')
  form.append('fileToUpload', new Blob([pngBuffer], { type: 'image/png' }), 'face-qr.png')
  const up = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(20000),
  })
  const text = (await up.text()).trim()
  if (!up.ok || !/^https?:\/\//i.test(text)) {
    throw new Error('litterbox HTTP ' + up.status + ' ' + String(text).slice(0, 120))
  }
  return text
}

// ①-c freeimage.host 上传（免注册；用官方文档里的公共 API key 即可匿名上传）
//
// 为什么要这一条（2026-11-24）：litterbox 上了 BunkerWeb，对本机出口 IP 直接
// 412「No file!」→ 403 Forbidden，二维码全账号都送不出去。实测 freeimage.host
// 能匿名上传并回 https://iili.io/xxx.png，GET 带 content-type: image/png。
// expiration=3600：码本身 5 分钟就废，1 小时足够，到期自动删。
// 需要自己的 key 时在 config.json 填 faceNotify.freeimageKey 覆盖。
const FREEIMAGE_PUBLIC_KEY = '6d207e02198a847aa98d0a2a901485a5'
async function uploadToFreeimage(pngBuffer) {
  const key = String(cfg.faceNotify?.freeimageKey || '').trim() || FREEIMAGE_PUBLIC_KEY
  const form = new FormData()
  form.append('key', key)
  form.append('format', 'json')
  form.append('expiration', '3600')
  form.append('source', new Blob([pngBuffer], { type: 'image/png' }), 'face-qr.png')
  const up = await fetch('https://freeimage.host/api/1/upload', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(20000),
  })
  const text = await up.text()
  let body = {}
  try { body = JSON.parse(text) } catch {}
  const url = String(body?.image?.url || '')
  if (!up.ok || !/^https?:\/\//i.test(url)) {
    const why = body?.status_txt || body?.error?.message || text
    throw new Error('freeimage HTTP ' + up.status + ' ' + String(why).slice(0, 120))
  }
  return url
}

// ① 图床主入口：imgbb（配了 key 就用）→ litterbox（免 key）→ freeimage（免 key 兜底）
// 三条都挂才算「图片没地方中转」。
async function uploadImage(pngBuffer) {
  const errors = []
  const hasImgbbKey = Boolean(String(cfg.faceNotify?.imgbbKey || '').trim())
  if (hasImgbbKey) {
    try {
      return { url: await uploadToImgbb(pngBuffer), host: 'imgbb' }
    } catch (e) {
      errors.push('imgbb: ' + ((e && e.message) || e))
      log('face 图床降级（imgbb）：' + ((e && e.message) || e))
    }
  }
  try {
    return { url: await uploadToLitterbox(pngBuffer), host: 'litterbox' }
  } catch (e) {
    errors.push('litterbox: ' + ((e && e.message) || e))
    log('face 图床降级（litterbox）：' + ((e && e.message) || e))
  }
  try {
    return { url: await uploadToFreeimage(pngBuffer), host: 'freeimage' }
  } catch (e) {
    errors.push('freeimage: ' + ((e && e.message) || e))
  }
  throw new Error(errors.join('；'))
}

// ---------------- 人脸二维码送达：多渠道并行 + 按账号定向 ----------------
//
// 2026-11-22 变更（用户目标：每个用户一个群、群里一个 bot，只管这个用户的码）。
// 旧实现用 find() 只取「第一个」匹配渠道，于是：
//   ① 同类型（都是钉钉）只能存一条、发一条，第二条要么被覆盖，要么根本发不出去；
//   ② 某一条失败就降级到下一类型，同类型的其他群再也收不到码。
// 新语义：
//   · 渠道按类型分组，组内所有「账号匹配」的渠道全部发一遍（并行扇出）；
//   · 群机器人（钉钉/企微/飞书）任一成功即算送达成功；
//   · Server酱 / pushplus 是「备用」，只有群机器人全都没送出去时才启用（不浪费 5 条/天的免费额度）；
//   · 绑定账号留空 = 全部账号；等于当前账号 = 定向投递（account → 群 → bot 一一对应）。
//   · 某一类型只要成功一条，就不再降级到更低优先级类型（保留原来的降级直觉）；
//   · 绑定账号留空 = 全部账号；等于当前账号 = 定向投递。

function faceAccountList() {
  const list = []
  try {
    const raw = fs.readFileSync(path.join(here, 'accounts.json'), 'utf8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw)
    for (const a of (Array.isArray(j.accounts) ? j.accounts : [])) {
      if (!a) continue
      list.push({
        id: String(a.id || a.label || ''),
        label: String(a.label || a.id || ''),
        cdpPort: Number(a.cdpPort) || 0,
        enabled: a.enabled !== false,
      })
    }
  } catch {}
  if (!list.length) list.push({ id: 'default', label: '主账号', cdpPort: 0, enabled: true })
  return list
}

// 取某个渠道类型下、账号匹配的所有渠道（account 留空 = 全部账号）
function channelsFor(kind, meta) {
  const acc = String((meta && meta.account) || '')
  return (cfg.faceNotify?.channels || []).filter((c) => {
    if (!c || String(c.type || '').trim() !== kind) return false
    const ca = String(c.account || '').trim()
    return !ca || ca === acc
  })
}

// 这个账号有没有至少一条带密钥、能收码的渠道
function accountDeliverable(acc) {
  const a = String(acc || '')
  return (cfg.faceNotify?.channels || []).some((c) => {
    if (!c) return false
    const ca = String(c.account || '').trim()
    if (ca && ca !== a) return false
    // 邮件渠道自带图片、不依赖图床，收件人留空时默认发给自己，所以永远算「可送达」
    if (String(c.type || '').trim() === 'email') return true
    return Boolean(String(c.sendKey || c.token || c.webhook || c.url || '').trim())
  })
}

// 渠道稳定标识：老配置没有 id 时由 类型|账号|密钥 派生，
// 保证「只改账号、不重填密钥」还能认回同一条渠道。
function channelId(c) {
  const id = String((c && c.id) || '').trim()
  if (id) return id
  const secret = String((c && (c.sendKey || c.token || c.webhook || c.url || c.to)) || '')
  const seed = String((c && c.type) || '') + '|' + String((c && c.account) || '') + '|' + secret
  return 'auto-' + crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12)
}

const FACE_TITLE = (meta) => '人脸验证二维码（' + (meta.account || 'default') + '）'
// 有效期 5 分钟：实测（2026-11-23 05:17–05:22）同一张码在发出后 301s 出现失效遮罩
// （.qrCover/.qrCoverbar 同时显示），中继随即点刷新换新码并重推。
const FACE_TIP = '请尽快用学习通「扫一扫」扫描，二维码 5 分钟后失效（失效后自动换新码并重新推送）。'

// 钉钉群机器人 @ 人：@ 信息放在请求体顶层 at 对象里，同时正文必须出现「@手机号 / @userId」，
// 只给 atMobiles 而正文没有 @ 字样，钉钉不会真的 @（官方文档明确要求）。
// 另外：被 @ 的手机号必须是该群成员，不是群成员会被脱敏且不生效。
const FACE_AT_MAX = 50

function faceAtConfig(ch) {
  const c = ch && typeof ch === 'object' ? ch : {}
  const norm = (v) => {
    const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[,，;；\s]+/)
    const out = []
    for (const x of arr) {
      const s = String(x || '').trim()
      if (s && !out.includes(s)) out.push(s)
    }
    return out
  }
  const atAll = c.atAll === true || c.atAll === 'true' || c.atAll === 1
  return {
    atAll,
    mobiles: norm(c.atMobiles).slice(0, FACE_AT_MAX),
    userIds: norm(c.atUserIds).slice(0, FACE_AT_MAX),
  }
}

function hasFaceAt(at) {
  return Boolean(at && (at.atAll || at.mobiles.length || at.userIds.length))
}

// 正文里的 @ 片段：钉钉按手机号 / userId 匹配真正的群成员
function faceAtText(at) {
  const parts = []
  for (const m of (at && at.mobiles) || []) parts.push('@' + m)
  for (const u of (at && at.userIds) || []) parts.push('@' + u)
  if (at && at.atAll) parts.push('@所有人')
  return parts.join(' ')
}

function faceAtPayload(at) {
  const p = {}
  if (at.atAll) p.isAtAll = true
  if (at.mobiles.length) p.atMobiles = at.mobiles
  if (at.userIds.length) p.atUserIds = at.userIds
  return p
}

function chResult(ch, ok, detail) {
  return {
    type: String((ch && ch.type) || ''),
    account: String((ch && ch.account) || ''),
    name: String((ch && ch.name) || ''),
    ok: !!ok,
    detail: String(detail || ''),
  }
}

// 逐条发送：成功的全记，失败的也记（最后统一报），不因第一条失败就放弃后面的
async function runChannels(list, sendFn, imageUrl, meta, pngBuffer) {
  const sent = []
  const errors = []
  for (const ch of list) {
    const tag = String(ch.type || '') + '@' + (String(ch.account || '') || '全部账号')
    try {
      await sendFn(ch, imageUrl, meta, pngBuffer)
      sent.push(chResult(ch, true, ''))
    } catch (e) {
      const msg = String((e && e.message) || e)
      errors.push(tag + ': ' + msg)
      sent.push(chResult(ch, false, msg))
    }
  }
  return { sent, errors }
}

// ② Server酱（免费 5 条/天，备用）
async function sctOne(ch, imageUrl, meta) {
  const key = String(ch.sendKey || '').trim()
  if (!key) throw new Error('sendKey 为空')
  const title = '人脸验证二维码（' + (meta.account || 'default') + '）'
  const desp = '发送时间：' + isoLocal() + '\n\n请尽快处理：\n\n![](' + imageUrl + ')\n\n二维码 5 分钟后失效（失效后自动换新码并重新推送）'
  const up = await fetch('https://sctapi.ftqq.com/' + encodeURIComponent(key) + '.send', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'title=' + encodeURIComponent(title) + '&desp=' + encodeURIComponent(desp),
    signal: AbortSignal.timeout(15000),
  })
  const text = await up.text()
  let body = {}
  try { body = JSON.parse(text) } catch {}
  if (!up.ok || body.code !== 0) throw new Error('Server酱 HTTP ' + up.status + ' ' + String(body.message || text).slice(0, 120))
  return 'sct'
}

async function sendViaSct(imageUrl, meta) {
  const list = channelsFor('sct', meta).filter((c) => String(c.sendKey || '').trim())
  if (!list.length) throw new Error('sct 渠道未配置 sendKey')
  const r = await runChannels(list, sctOne, imageUrl, meta)
  if (!r.sent.some((s) => s.ok)) throw new Error('sct 全部失败：' + r.errors.join('；'))
  return { via: 'sct' + (list.length > 1 ? '×' + list.length : ''), sent: r.sent }
}

// ③ pushplus 热备（实名 200 条/天，备用）
async function pushplusOne(ch, imageUrl, meta) {
  const token = String(ch.token || '').trim()
  if (!token) throw new Error('token 为空')
  const up = await fetch('https://www.pushplus.plus/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: token,
      title: '人脸验证二维码（' + (meta.account || 'default') + '）',
      content: '发送时间：' + isoLocal() + '\n\n请尽快处理：\n\n![](' + imageUrl + ')\n\n二维码 5 分钟后失效（失效后自动换新码并重新推送）',
      template: 'markdown',
    }),
    signal: AbortSignal.timeout(15000),
  })
  const text = await up.text()
  let body = {}
  try { body = JSON.parse(text) } catch {}
  if (!up.ok || body.code !== 200) throw new Error('pushplus HTTP ' + up.status + ' ' + String(body.msg || text).slice(0, 120))
  return 'pushplus'
}

async function sendViaPushplus(imageUrl, meta) {
  const list = channelsFor('pushplus', meta).filter((c) => String(c.token || '').trim())
  if (!list.length) throw new Error('pushplus 渠道未配置 token')
  const r = await runChannels(list, pushplusOne, imageUrl, meta)
  if (!r.sent.some((s) => s.ok)) throw new Error('pushplus 全部失败：' + r.errors.join('；'))
  return { via: 'pushplus' + (list.length > 1 ? '×' + list.length : ''), sent: r.sent }
}

// ④ 群机器人 webhook（钉钉 / 企业微信 / 飞书）
// 旧实现在这里：channelWebhook(kind, meta) 用 find() 只取第一条。
// 现在改为：按类型取全部匹配渠道，逐条发送。
//
// 实测（2026-11-22，假 token 打真接口，全部拿到业务级错误 = 端点活着 + 国内可达）：
//   钉钉 200 274ms {"errcode":300005,"errmsg":"token is not exist"}
//   企微 200 218ms {"errcode":93000,"errmsg":"invalid webhook url, ..."}
//   飞书 200 148ms {"code":19001,"msg":"param invalid: incoming webhook access token invalid"}
async function dingtalkOne(ch, imageUrl, meta) {
  const url = String(ch.webhook || ch.url || '').trim()
  if (!url) throw new Error('webhook 地址为空')
  const when = isoLocal()
  const at = faceAtConfig(ch)
  const atLine = faceAtText(at)
  const lines = [
    '### ' + FACE_TITLE(meta),
    '',
    '> ' + FACE_TIP,
    '',
    '- 发送时间：' + when,
  ]
  if (atLine) lines.push('- 提醒：' + atLine)
  // 优先用局域网直连图（同一 WiFi 下不经过任何 CDN）；外面用流量时点下面的图床链接
  const showUrl = FACE_LAN_URL || imageUrl
  lines.push('', '![](' + showUrl + ')')
  if (FACE_LAN_URL && imageUrl) lines.push('', '<font color="gray">图打不开？走流量时点这里：' + imageUrl + '</font>')
  else if (!showUrl) lines.push('', '（这次没有拿到可用的图片地址）')
  const payload = { msgtype: 'markdown', markdown: { title: FACE_TITLE(meta), text: lines.join('\n') } }
  if (hasFaceAt(at)) payload.at = faceAtPayload(at)
  const up = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  })
  const txt = await up.text()
  let body = {}
  try { body = JSON.parse(txt) } catch {}
  if (!up.ok || body.errcode !== 0) throw new Error('钉钉 HTTP ' + up.status + ' ' + String(body.errmsg || txt).slice(0, 120))
  return 'dingtalk'
}

async function sendViaDingtalk(imageUrl, meta) {
  const list = channelsFor('dingtalk', meta)
  if (!list.length) throw new Error('dingtalk 渠道未配置')
  const r = await runChannels(list, dingtalkOne, imageUrl, meta)
  if (!r.sent.some((s) => s.ok)) throw new Error('钉钉全部失败：' + r.errors.join('；'))
  return { via: 'dingtalk' + (list.length > 1 ? '×' + list.length : ''), sent: r.sent }
}

// 企微群机器人：markdown 不支持图片，所以直接发 image 消息（base64 + md5，限 2MB）
// 拿不到 buffer 或超 2MB 时退回 markdown 文本 + 链接
async function wecomOne(ch, imageUrl, meta, pngBuffer) {
  const url = String(ch.webhook || ch.url || '').trim()
  if (!url) throw new Error('webhook 地址为空')
  const canImage = Boolean(pngBuffer && pngBuffer.length && pngBuffer.length <= 2 * 1024 * 1024)
  const payload = canImage
    ? { msgtype: 'image', image: { base64: pngBuffer.toString('base64'), md5: crypto.createHash('md5').update(pngBuffer).digest('hex') } }
    : { msgtype: 'markdown', markdown: { content: '### ' + FACE_TITLE(meta) + '\n' + FACE_TIP + '\n\n发送时间：' + isoLocal() + '\n\n[点此查看二维码](' + imageUrl + ')' } }
  const up = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  })
  const txt = await up.text()
  let body = {}
  try { body = JSON.parse(txt) } catch {}
  if (!up.ok || body.errcode !== 0) throw new Error('企业微信 HTTP ' + up.status + ' ' + String(body.errmsg || txt).slice(0, 120))
  return 'wecom'
}

async function sendViaWecom(imageUrl, meta, pngBuffer) {
  const list = channelsFor('wecom', meta)
  if (!list.length) throw new Error('wecom 渠道未配置')
  const r = await runChannels(list, wecomOne, imageUrl, meta, pngBuffer)
  if (!r.sent.some((s) => s.ok)) throw new Error('企业微信全部失败：' + r.errors.join('；'))
  return { via: 'wecom' + (list.length > 1 ? '×' + list.length : ''), sent: r.sent }
}

// 飞书群机器人：webhook 不能上传图片（image 消息要 image_key），只能发文本 + 链接
async function feishuOne(ch, imageUrl, meta) {
  const url = String(ch.webhook || ch.url || '').trim()
  if (!url) throw new Error('webhook 地址为空')
  const up = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text: FACE_TITLE(meta) + '\n' + FACE_TIP + '\n发送时间：' + isoLocal() + '\n' + imageUrl } }),
    signal: AbortSignal.timeout(15000),
  })
  const txt = await up.text()
  let body = {}
  try { body = JSON.parse(txt) } catch {}
  if (!up.ok || body.code !== 0) throw new Error('飞书 HTTP ' + up.status + ' ' + String(body.msg || txt).slice(0, 120))
  return 'feishu'
}

async function sendViaFeishu(imageUrl, meta) {
  const list = channelsFor('feishu', meta)
  if (!list.length) throw new Error('feishu 渠道未配置')
  const r = await runChannels(list, feishuOne, imageUrl, meta)
  if (!r.sent.some((s) => s.ok)) throw new Error('飞书全部失败：' + r.errors.join('；'))
  return { via: 'feishu' + (list.length > 1 ? '×' + list.length : ''), sent: r.sent }
}

// ⑥ 邮件（QQ 邮箱 SMTP）：二维码作为邮件内嵌图片一起走，
// 不经过任何图床、也不经过群机器人——手机上只要邮箱能收信就能看图，
// 这正是「WiFi 打不开境外图床」的解法。
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
}

// 秒 → mm:ss（超过 1 小时用 h:mm:ss）。纯函数，便于单测。
function fmtFaceClock(sec) {
  if (sec == null || sec === '') return ''
  const n = Number(sec)
  if (!Number.isFinite(n) || n < 0) return ''
  const total = Math.floor(n)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (x) => String(x).padStart(2, '0')
  return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s)
}

// 把 face.mjs 采到的「弹窗那一刻的视频进度」渲染成几行文本。
// 没有可读的 video 就返回空数组，由 faceProgressHtml 明确写「未采集到」——
// 宁可说没采到，也不要在邮件里放一行看起来像进度的空壳。
function formatFaceProgress(progress) {
  if (!progress || typeof progress !== 'object') return []
  const v = progress.video && typeof progress.video === 'object' ? progress.video : null
  if (!v) return []
  const out = []
  const num = String(progress.chapterNumber || '').trim()
  const chapter = String(progress.chapter || '').trim()
  const title = chapter ? (num ? num + ' ' + chapter : chapter) : num
  if (title) out.push('章节：' + title)
  // duration=0 表示播放器还没读到时长，不能当成「00:00 的零长视频」；
  // currentTime=0 同理，宁可在没时长时退回只报百分比。
  const curSec = Number(v.currentTime)
  const durSec = Number(v.duration)
  const cur = Number.isFinite(curSec) && curSec > 0 ? fmtFaceClock(curSec) : ''
  const dur = Number.isFinite(durSec) && durSec > 0 ? fmtFaceClock(durSec) : ''
  const pctRaw = v.percent
  const pct0 = pctRaw == null || pctRaw === '' ? NaN : Number(pctRaw)
  const pct = Number.isFinite(pct0) ? Math.max(0, Math.min(100, Math.round(pct0))) : null
  let line = ''
  if (cur && dur) line = cur + ' / ' + dur
  else if (cur) line = cur
  else if (dur) line = '00:00 / ' + dur
  if (line && pct != null) line += '（' + pct + '%）'
  else if (!line && pct != null) line = pct + '%'
  if (line) out.push('进度：' + line)
  out.push('状态：' + (v.ended ? '已播放完' : (v.paused ? '已暂停' : '播放中')))
  const t = Number(progress.capturedAt)
  if (Number.isFinite(t) && t > 0) out.push('采集时间：' + isoLocal(t))
  return out
}

function faceProgressHtml(progress) {
  const lines = formatFaceProgress(progress)
  const head = '<div style="margin:14px 0 0;padding:12px 14px;border:1px solid #eee;border-radius:8px;font-size:14px;line-height:1.8">'
    + '<div style="font-weight:600;margin-bottom:4px">弹人脸识别时的视频进度</div>'
  if (!lines.length) return head + '<div style="color:#999">未采集到视频进度（页面上没有可读的 video 元素）</div></div>'
  return head + lines.map((x) => '<div>' + escapeHtml(x) + '</div>').join('') + '</div>'
}

// 发件箱槽位：main = 主发件箱；fallback = 兜底发件箱（26 号配好后自动接管）
// 为什么在"发信"这一层兜底：四个账号四条 email 通道共用同一个发件箱，
// 发件箱认证一失效就是四条通道同时失效（单点）。这里让它在失败时换第二个箱子重发。
const MAIL_SLOTS = ['main', 'fallback']

async function mailSendWithFallback({ to, subject, html, pngBuffer, pngName }) {
  const tried = []
  let lastErr = null
  for (const slot of MAIL_SLOTS) {
    let cred
    try {
      cred = await readMailCred(here, slot)
    } catch (e) {
      tried.push(slot + ' 槽未配置')
      continue
    }
    try {
      const r = await smtpSend({ cred, to, subject, html, pngBuffer, pngName })
      return { slot, via: r.via, host: r.host, from: cred.account, to: r.to, ms: r.ms, tried }
    } catch (e) {
      lastErr = e
      tried.push(slot + ' 失败：' + String((e && e.message) || e).slice(0, 120))
    }
  }
  const err = new Error('邮件发送失败（' + tried.join('；') + '）')
  err.detail = String((lastErr && lastErr.message) || '')
  throw err
}

async function emailOne(ch, imageUrl, meta, pngBuffer) {
  if (!pngBuffer || !pngBuffer.length) throw new Error('邮件通道需要原始二维码图片')
  const to = String((ch && ch.to) || '').trim()
  const acc = String((meta && meta.account) || 'default')
  const html = [
    '<div style="font-family:-apple-system,Segoe UI,Microsoft YaHei,Arial,sans-serif;font-size:15px;line-height:1.8;color:#222">',
    '<h3 style="margin:0 0 10px;font-size:17px">' + escapeHtml(FACE_TITLE(meta)) + '</h3>',
    '<p style="margin:0 0 12px;color:#444">' + escapeHtml(FACE_TIP) + '</p>',
    '<p style="margin:0 0 4px"><img src="cid:faceqr" alt="人脸验证二维码" style="width:240px;height:240px;border:1px solid #e5e5e5;border-radius:6px"></p>',
    faceProgressHtml(meta && meta.progress),
    '<p style="margin:12px 0 0;color:#888;font-size:13px">发送时间：' + isoLocal() + '<br>账号：' + escapeHtml(acc) + '</p>',
    '</div>',
  ].join('')
  const r = await mailSendWithFallback({
    to,
    subject: FACE_TITLE(meta),
    html,
    pngBuffer,
    pngName: 'face-qr-' + acc.replace(/[^\w-]/g, '_') + '.png',
  })
  if (r.slot !== 'main') log('face 主发件箱失败，已改用' + r.slot + ' 槽发件（' + r.from + '）')
  return 'email' + (r && r.via ? ':' + r.via : '') + (r.slot === 'main' ? '' : ':' + r.slot)
}

async function sendViaEmail(imageUrl, meta, pngBuffer) {
  const list = channelsFor('email', meta)
  if (!list.length) throw new Error('email 渠道未配置')
  const r = await runChannels(list, emailOne, imageUrl, meta, pngBuffer)
  if (!r.sent.some((s) => s.ok)) throw new Error('邮件全部失败：' + r.errors.join('；'))
  return { via: 'email' + (list.length > 1 ? '×' + list.length : ''), sent: r.sent }
}

// sender 主入口：图床上传（imgbb → litterbox）
//   → 群机器人（钉钉/企微/飞书）里所有匹配渠道全部发
//   → 群机器人全失败才启用 Server酱 / pushplus 备用
async function sendFaceQR(pngBuffer, meta = {}) {
  const started = Date.now()
  FACE_LAN_URL = ''
  // 图床不再强制要求 imgbbKey：没 key 就走免注册的 litterbox。
  // 2026-11-24：邮件渠道自带图片，图床挂了也照样能送，所以上传失败不再直接中止整条链路。
  let imageUrl = ''
  let host = ''
  let uploadErr = ''
  // 2026-11-24：只有「链接类」渠道（群机器人 / Server酱 / pushplus）才需要图床。
  // 纯邮件渠道把图内嵌在正文里，图床对它毫无用处——而二维码是敏感物，不该在没有
  // 任何渠道使用公网链接时还往图床传一份。
  const URL_KINDS = ['dingtalk', 'wecom', 'feishu', 'sct', 'pushplus']
  const needUrl = URL_KINDS.some((k) => channelsFor(k, meta).length > 0)
  if (needUrl) {
    try {
      const up = await uploadImage(pngBuffer)
      imageUrl = up.url
      host = up.host
    } catch (e) {
      uploadErr = String((e && e.message) || e)
      log('face 图床上传失败，改走自带图片的渠道：' + uploadErr)
    }
  }
  if (!imageUrl && !channelsFor('email', meta).length) {
    pushFaceAlert('人脸二维码送达失败：图床上传失败 ' + uploadErr)
    return { ok: false, via: 'imgbb', latencyMs: Date.now() - started, detail: '图床上传失败：' + uploadErr, sent: [] }
  }
  // 方案 B：把图落到本地，另给一个局域网直连地址。
  // 手机和电脑在同一个 WiFi 下时，钉钉里优先显示这张「不经过公网」的图。
  FACE_LAN_URL = needUrl ? faceLanUrl(pngBuffer) : ''
  const sent = []
  const errors = []
  const mark = (r) => {
    for (const s of (r && r.sent) || []) sent.push(s)
  }
  const label = (s) => s.type + '@' + (s.account || '全部账号') + (s.name ? '(' + s.name + ')' : '')

  // 第一轮：群机器人，全部匹配渠道并行扇出
  // 只跑「这个账号真的配了渠道」的那几个 sender：以前每个 sender 都会因为
  // 「xxx 渠道未配置」抛一次错并打一条降级日志，日志里全是噪音。
  let primaryOk = false
  const firstRound = [['email', sendViaEmail], ['dingtalk', sendViaDingtalk], ['wecom', sendViaWecom], ['feishu', sendViaFeishu]]
  for (const [kind, sender] of firstRound) {
    if (!channelsFor(kind, meta).length) continue
    // 没有图床链接时，链接类渠道发出去也只是一条空链接，直接跳过
    if (!imageUrl && kind !== 'email') continue
    try {
      const r = await sender(imageUrl, meta, pngBuffer)
      mark(r)
      primaryOk = true
    } catch (e) {
      errors.push(kind + ': ' + e.message)
      log('face 送达降级（' + kind + '）：' + e.message)
    }
  }
  // 第二轮：备用（Server酱 / pushplus）—— 只有前面一个都没送出去才用；它们只认图床链接
  if (!primaryOk && imageUrl) {
    for (const [kind, sender] of [['sct', sendViaSct], ['pushplus', sendViaPushplus]]) {
      if (!channelsFor(kind, meta).length) continue
      try {
        const r = await sender(imageUrl, meta, pngBuffer)
        mark(r)
        primaryOk = true
      } catch (e) {
        errors.push(kind + ': ' + e.message)
        log('face 送达降级（' + kind + '）：' + e.message)
      }
    }
  }
  const okCount = sent.filter((s) => s.ok).length
  if (okCount) {
    const tags = sent.filter((s) => s.ok).map(label).join(',')
    log('face 送达成功 host=' + (host || '无图床-邮件内嵌') + ' ' + (imageUrl || '-') + ' ' + (Date.now() - started) + 'ms 渠道=' + tags)
    noteDelivery(true, { account: meta.account, via: sent.filter((s) => s.ok).map((s) => s.type).join('+'), host, detail: imageUrl || 'email-inline' })
    return { ok: true, via: sent.filter((s) => s.ok).map((s) => s.type).join('+'), host, latencyMs: Date.now() - started, detail: imageUrl || 'email-inline', sent }
  }
  noteDelivery(false, { account: meta.account, error: errors.join('；') || '全部渠道失败' })
  pushFaceAlert('人脸二维码送达失败（全部渠道失败）：' + errors.join('；'))
  return { ok: false, via: 'none', host, latencyMs: Date.now() - started, detail: errors.join('；'), sent }
}

// ---------------- 人脸二维码送达通道：测试发送 ----------------
//
// 为什么要有：账号 → 群 → bot 一一对应时，最容易出错的是「webhook 填对了但发到别的群」。
// 每个渠道都能单独发一条纯文本测试，5 秒就知道这个 bot 到底通不通，不用等人脸弹窗。
// 测试消息不上传图床、不触发自动取码，所以不会浪费 litterbox 的文件配额。
async function sendChannelTest(ch) {
  const type = String((ch && ch.type) || '').trim()
  // 邮件渠道：用中继自己的 QQ 邮箱账号发一封纯文本测试信，验证 SMTP 是否通
  // ch.slot 可指定只测某个发件箱槽位（main / fallback）；不填则主发件箱失败自动换兜底
  if (type === 'email') {
    const wantSlot = String((ch && ch.slot) || '').trim().toLowerCase()
    const to = String((ch && ch.to) || '').trim()
    const acc = String((ch && ch.account) || '') || '全部账号'
    const htmlFor = (dest, from, note) => [
      '<div style="font-family:-apple-system,Segoe UI,Microsoft YaHei,Arial,sans-serif;font-size:15px;line-height:1.9;color:#222">',
      '<h3 style="margin:0 0 10px;font-size:17px">人脸二维码通道测试</h3>',
      '<p style="margin:0">渠道类型：email（QQ 邮箱 SMTP）</p>',
      '<p style="margin:0">绑定账号：' + escapeHtml(acc) + '</p>',
      '<p style="margin:0">发件账号：' + escapeHtml(from) + '</p>',
      '<p style="margin:0">收件人：' + escapeHtml(dest) + '</p>',
      '<p style="margin:0">发送时间：' + isoLocal() + '</p>',
      '<p style="margin:14px 0 0;color:#666">' + escapeHtml(note) + '</p>',
      '</div>',
    ].join('')
    if (wantSlot === 'main' || wantSlot === 'fallback') {
      const cred = await readMailCred(here, wantSlot)
      const dest = to || cred.account
      const html = htmlFor(dest, cred.account, '收到这封信，说明「' + wantSlot + '」这个发件箱可用。')
      const r = await smtpSend({ cred, to: dest, subject: '人脸二维码通道测试（邮件/' + wantSlot + '）', html })
      return 'email' + (r && r.via ? ':' + r.via : '') + (wantSlot === 'main' ? '' : ':' + wantSlot)
    }
    // 不指定槽位：走真实发送路径（主发件箱失败自动换兜底）
    const probeCred = await readMailCred(here, 'main').catch(() => null)
    const dest = to || (probeCred && probeCred.account) || ''
    const html = htmlFor(dest, (probeCred && probeCred.account) || '(主发件箱未配置)', '收到这封信，说明中继的 SMTP 通道可用；真正取到人脸二维码时会再发一封带图的邮件。')
    const r = await mailSendWithFallback({ to, subject: '人脸二维码通道测试（邮件）', html })
    return 'email' + (r && r.via ? ':' + r.via : '') + (r.slot === 'main' ? '' : ':' + r.slot)
  }
  const secret = String((ch && (ch.webhook || ch.url || ch.sendKey || ch.token)) || '').trim()
  if (!secret) throw new Error('这个渠道没有填写 webhook / 密钥')
  const acc = String((ch && ch.account) || '') || '全部账号'
  const when = isoLocal()
  const title = '人脸二维码通道测试'
  const body = [
    title,
    '',
    '渠道类型：' + type,
    '绑定账号：' + acc,
    '发送时间：' + when,
    '',
    '收到这条消息，说明这个机器人配置正确、可以正常收到人脸二维码。',
  ].join('\n')
  if (type === 'sct') {
    const up = await fetch('https://sctapi.ftqq.com/' + encodeURIComponent(secret) + '.send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'title=' + encodeURIComponent(title) + '&desp=' + encodeURIComponent(body),
      signal: AbortSignal.timeout(15000),
    })
    const text = await up.text()
    let j = {}
    try { j = JSON.parse(text) } catch {}
    if (!up.ok || j.code !== 0) throw new Error('Server酱 HTTP ' + up.status + ' ' + String(j.message || text).slice(0, 120))
    return 'sct'
  }
  if (type === 'pushplus') {
    const up = await fetch('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: secret, title: title, content: body, template: 'text' }),
      signal: AbortSignal.timeout(15000),
    })
    const text = await up.text()
    let j = {}
    try { j = JSON.parse(text) } catch {}
    if (!up.ok || j.code !== 200) throw new Error('pushplus HTTP ' + up.status + ' ' + String(j.msg || text).slice(0, 120))
    return 'pushplus'
  }
  if (type === 'wecom') {
    const up = await fetch(secret, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: body } }),
      signal: AbortSignal.timeout(15000),
    })
    const text = await up.text()
    let j = {}
    try { j = JSON.parse(text) } catch {}
    if (!up.ok || j.errcode !== 0) throw new Error('企业微信 HTTP ' + up.status + ' ' + String(j.errmsg || text).slice(0, 120))
    return 'wecom'
  }
  if (type === 'feishu') {
    const up = await fetch(secret, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: body } }),
      signal: AbortSignal.timeout(15000),
    })
    const text = await up.text()
    let j = {}
    try { j = JSON.parse(text) } catch {}
    if (!up.ok || j.code !== 0) throw new Error('飞书 HTTP ' + up.status + ' ' + String(j.msg || text).slice(0, 120))
    return 'feishu'
  }
  if (type === 'dingtalk') {
    // 测试消息也带 @，方便一次性验证「群成员手机号填对了没有」
    const at = faceAtConfig(ch)
    const atLine = faceAtText(at)
    let mdText = '### ' + title + '\n\n' + body.replace(/\n/g, '\n\n')
    if (atLine) mdText += '\n\n' + atLine
    const payload = { msgtype: 'markdown', markdown: { title: title, text: mdText } }
    if (hasFaceAt(at)) payload.at = faceAtPayload(at)
    const up = await fetch(secret, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    })
    const text = await up.text()
    let j = {}
    try { j = JSON.parse(text) } catch {}
    if (!up.ok || j.errcode !== 0) throw new Error('钉钉 HTTP ' + up.status + ' ' + String(j.errmsg || text).slice(0, 120))
    return 'dingtalk'
  }
  throw new Error('不支持的渠道类型：' + (type || '(空)'))
}


// ---------------- 人脸二维码：自动探测 + 自动送达 ----------------
//
// 之前整条链路只能靠人手动打开 /face.html 点按钮 —— 而人脸弹窗恰恰是在
// 人不在电脑前的时候弹出来的，手动点按钮等于这条链路根本没接上。
// 这里起一个常驻轮询：发现有「可用二维码」就自动取图并送达，
// 同一张二维码只送一次（用 src 的哈希做指纹），避免每 3 秒推一次微信。

const FACE_AUTO = {
  timer: null,
  lastKey: '',        // 最近一次处理过的二维码指纹（总览，仅供状态页展示）
  lastKeyTs: 0,
  // 去重指纹按「端口」分桶：accB 送过的码不能让 accD 的新码被误判成「已处理」。
  // 2026-11-23 之前全账号共用一个 lastKey，多账号同时挂码会互相顶掉。
  lastKeys: {},       // port -> 已处理过的二维码指纹
  lastByPort: {},     // port -> { ts, account, delivered, detail }：每个账号最近一次送达结果
  delivered: 0,       // 累计自动送达成功次数
  attempts: 0,        // 累计自动触发次数
  lastError: '',
  lastAt: 0,
  // —— 二维码失效自动刷新（2026-11-22）——
  refreshes: 0,           // 累计自动点「刷新」成功次数
  lastRefreshAt: 0,
  lastRefreshError: '',
  refreshByPort: {},      // port -> { lastAt, fails, nextAt }：按端口节流＋失败退避
  redeliver: {},          // 弹窗会话 key -> { count, firstAt, lastAt }：同会话重推计数
  lastSessionKey: '',
  redeliverSkipped: 0,    // 因超过重推上限而没推送的次数
  repushAfterCap: 0,      // 达到上限后「隔 N 分钟仍放行一张新码」的次数（2026-11-23 新增）
  // —— 送达失败退避重试（2026-11-24）——
  // 旧行为：送达失败也把这张码写进 lastKeys，于是「一次图床抖动 = 这张码彻底没人推」。
  // litterbox 被 WAF 封掉那天，accD 就是这么一张都没送到群里的。
  holdUntil: {},          // port -> 时间戳：退避窗口内不再碰同一张码，防止每 3 秒重试刷通道
  retries: {},            // port -> 当前这张码已经失败过几次
  retryKey: {},           // port -> 重试计数对应的指纹（换码即清零）
  // —— 弹窗时的视频进度（2026-11-27）——
  // 同一个「人脸采集请求」只记第一次被看到时的进度：后来重推的还是同一张验证请求，
  // 用户被拦下的播放位置不因为他 10 分钟后才看手机而改变。
  progressBySession: {},  // 会话 key -> { progress, lastSeenAt }
}

// 二维码指纹：src 里带 uuid / videojobid / realCollectTime，同一张码指纹稳定，
// 换一张码（刷新或新的采集请求）指纹就变，因此可以拿它做「已送过」判重。
function qrFingerprint(info) {
  const s = String((info && info.src) || '')
  if (!s) return ''
  const bits = []
  const grab = (re) => { const m = s.match(re); if (m) bits.push(m[1]) }
  grab(/[?&]videojobid=([^&]+)/)
  grab(/[?&]uuid=([^&]+)/)
  grab(/[?&]realCollectTime=([^&]+)/)
  grab(/[?&]enc=([^&]+)/)
  if (bits.length) return bits.join('|')
  // 兜底：整串的短哈希
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return 'h' + (h >>> 0).toString(36)
}

// 同一个「人脸采集请求」的标识：点刷新只换 uuid/enc，这三个参数不变；
// 换章节/换视频才会变。用它给「同一弹窗的第 N 次重推」计数，防止把群刷爆。
function qrSessionKey(info) {
  const s = String((info && info.src) || '')
  const pick = (k) => { const m = s.match(new RegExp('[?&]' + k + '=([^&]+)')); return m ? m[1] : '' }
  const bits = [pick('videojobid'), pick('chaptervideoobjectid'), pick('clazzid')].filter(Boolean)
  return bits.length ? bits.join('|') : ('url:' + String((info && info.pageUrl) || ''))
}

// 自动刷新的三个配置项：全部从 config.json 的 faceNotify 里取，缺省值保证开箱可用。
function faceAutoCfg() {
  const fn = cfg.faceNotify && typeof cfg.faceNotify === 'object' ? cfg.faceNotify : {}
  const num = (v, d, lo, hi) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return d
    return Math.max(lo, Math.min(hi, Math.round(n)))
  }
  return {
    autoRefresh: fn.autoRefresh !== false,
    refreshGapMs: num(fn.refreshGapMs, 5000, 2000, 120000),
    redeliverMax: num(fn.redeliverMax, 5, 1, 50),
    // 达到 redeliverMax 之后：距上次成功送达超过这么久，仍允许再推一张「新码」（默认 10 分钟）。
    // 为什么需要：码只有 5 分钟寿命，人隔半小时才看手机时，旧上限会让这一段视频的人脸验证永远收不到码；
    // 有这条兜底后，只要弹窗还在，群里最多每 10 分钟能收到一张新码，直到换章节（会话 key 变）或硬上限。
    // 0 = 关闭兜底（回到「到上限就彻底不推」的老行为）。
    repushEveryMs: num(fn.repushEveryMs, 600000, 0, 7200000),
    // 兜底的硬上限：再不管多久，同一弹窗最多推这么多条，防止一个卡住的弹窗全天刷群。
    repushHardCap: num(fn.repushHardCap, 50, 1, 200),
    // 送达失败退避：同一张码最多再试 retryMax 次，每次间隔 retryGapMs。
    // 次数用完就认账（这张码作废），等自动刷新换新码 —— 否则一个坏通道能刷爆群和告警文件。
    retryMax: num(fn.retryMax, 3, 1, 10),
    retryGapMs: num(fn.retryGapMs, 90000, 10000, 600000),
  }
}

// 这一轮能不能点「刷新」：两次点击至少间隔 refreshGapMs；连续失败则指数退避（最长 5 分钟）。
// 超星每点一次就废一张新码，点太勤反而让人扫到一半的码失效，所以必须节流。
function refreshGateOk(port, gapMs) {
  const st = FACE_AUTO.refreshByPort[port] || (FACE_AUTO.refreshByPort[port] = { lastAt: 0, fails: 0, nextAt: 0 })
  const now = Date.now()
  return now >= st.nextAt && (now - st.lastAt) >= gapMs
}

function noteRefreshResult(port, rf) {
  const st = FACE_AUTO.refreshByPort[port] || (FACE_AUTO.refreshByPort[port] = { lastAt: 0, fails: 0, nextAt: 0 })
  const now = Date.now()
  st.lastAt = now
  FACE_AUTO.lastRefreshAt = now
  if (rf && rf.ready) {
    st.fails = 0
    st.nextAt = 0
    FACE_AUTO.refreshes++
    FACE_AUTO.lastRefreshError = ''
    return
  }
  st.fails++
  st.nextAt = now + Math.min(5 * 60 * 1000, 5000 * Math.pow(2, Math.min(st.fails, 6)))
  FACE_AUTO.lastRefreshError = (rf && (rf.error || rf.why)) || '刷新后二维码仍未恢复'
  log('face 自动刷新失败（端口 ' + port + '）：' + FACE_AUTO.lastRefreshError)
}


// 重推计数表别无限长大：2 小时没人碰的会话直接清掉
function pruneFaceRedeliver() {
  const cut = Date.now() - 2 * 60 * 60 * 1000
  for (const k of Object.keys(FACE_AUTO.redeliver)) {
    const v = FACE_AUTO.redeliver[k]
    if (!v || (v.lastAt || 0) < cut) delete FACE_AUTO.redeliver[k]
  }
  for (const k of Object.keys(FACE_AUTO.progressBySession)) {
    const v = FACE_AUTO.progressBySession[k]
    if (!v || (v.lastSeenAt || 0) < cut) delete FACE_AUTO.progressBySession[k]
  }
}

async function faceAutoTick() {
  if (FACE_STATE.busy) return
  const nf = faceNotifyState()
  const ac = faceAutoCfg()
  pruneFaceRedeliver()
  let all
  try {
    all = await findFacePopupsAll()
  } catch (e) {
    FACE_AUTO.lastError = String((e && e.message) || e)
    return
  }

  // ① 弹窗在、但二维码已失效 → 先替人点一下页面上的「刷新」。
  //    这一步和送达通道无关：人就在电脑前的话，页面上有一张能扫的码本身就够了。
  //    以前这里直接 return，于是「码一过期链路就断」，而码只有 1~2 分钟寿命。
  //    多账号时每个端口各自节流，互不影响。
  for (const near of all.near) {
    if (!ac.autoRefresh) {
      FACE_AUTO.lastError = '检测到人脸弹窗（账号 ' + near.account + '），但二维码已失效；自动刷新开关是关的（faceNotify.autoRefresh=false）'
      continue
    }
    if (!refreshGateOk(near.port, ac.refreshGapMs)) continue   // 刚点过，等页面换码
    const rf = await refreshFaceQr(near.port, { timeoutMs: 6000 })
    noteRefreshResult(near.port, rf)
    if (!rf.ready) {
      FACE_AUTO.lastError = '二维码已失效（账号 ' + near.account + '），自动点「刷新」没救回来：' + (rf.error || '未知原因')
      continue
    }
    log('face 自动刷新成功（端口 ' + near.port + '，账号 ' + near.account + '）：' + (rf.method || 'click') + '，' + rf.waitedMs + 'ms')
    all.found.push({ ...rf.after, found: true, present: true, port: near.port, account: near.account, refreshed: true })
  }

  // ② 逐个送达：多个账号同时挂着人脸码时各推各的群，互不挤占。
  for (const detect of all.found) {
    try {
      await deliverOneFacePopup(detect, ac, nf)
    } catch (e) {
      FACE_AUTO.lastError = String((e && e.message) || e)
      log('face auto error: ' + FACE_AUTO.lastError)
    }
  }
}

// 纯函数：这一张新码到底要不要推（抽出来是为了能单测，不依赖浏览器/页面）。
// 返回 { allow, reason, sinceLast, every, hard, count }：
//   reason = under-cap（没到上限，正常推）/ fallback（到了上限但满足兜底间隔）/
//            too-soon（还没到兜底间隔）/ hard-cap（已达硬上限）/ fallback-off（兜底关掉了）
function faceRepushDecision(rd, ac, now) {
  const count = Number((rd && rd.count) || 0)
  const lastAt = Number((rd && rd.lastAt) || 0)
  const every = Number((ac && ac.repushEveryMs) || 0)
  const hard = Number((ac && ac.repushHardCap) || 50)
  const max = Number((ac && ac.redeliverMax) || 5)
  const sinceLast = now - lastAt
  if (count < max) return { allow: true, reason: 'under-cap', sinceLast: sinceLast, every: every, hard: hard, count: count }
  if (every <= 0) return { allow: false, reason: 'fallback-off', sinceLast: sinceLast, every: every, hard: hard, count: count }
  if (count >= hard) return { allow: false, reason: 'hard-cap', sinceLast: sinceLast, every: every, hard: hard, count: count }
  if (sinceLast < every) return { allow: false, reason: 'too-soon', sinceLast: sinceLast, every: every, hard: hard, count: count }
  return { allow: true, reason: 'fallback', sinceLast: sinceLast, every: every, hard: hard, count: count }
}

// 纯函数：一次送达失败之后，这张码还值不值得再试（抽出来是为了能单测）。
// 返回 { retry, waitMs, giveUp, attempt }：
//   attempt = 已经失败了几次（含这一次）；retry=false 表示到上限，这张码作废、等换码。
function faceRetryPlan(triesDone, ac) {
  const max = Number((ac && ac.retryMax) || 3)
  const gap = Number((ac && ac.retryGapMs) || 90000)
  const done = Math.max(0, Number(triesDone) || 0)
  if (done >= max) return { retry: false, waitMs: 0, giveUp: true, attempt: done }
  return { retry: true, waitMs: gap, giveUp: false, attempt: done }
}

// 送一张人脸二维码。去重按「端口」分桶：accB 送过的码不影响 accD 的新码。
async function deliverOneFacePopup(detect, ac, nf) {
  const bucket = String(detect.port || 0)
  const account = detect.account || 'default'
  const key = qrFingerprint(detect)
  if (key && key === FACE_AUTO.lastKeys[bucket]) return   // 这张码处理过了
  // 上一轮送失败了：退避窗口内不重复打通道（失败不再让这张码永久作废）
  if (Number(FACE_AUTO.holdUntil[bucket] || 0) > Date.now()) return
  // 换了新码就把重试计数归零，新码重新给满重试次数
  if (FACE_AUTO.retryKey[bucket] !== key) {
    FACE_AUTO.retryKey[bucket] = key
    FACE_AUTO.retries[bucket] = 0
  }
  // 通道没配齐：只记录「检测到」，不反复刷告警（用户看得见状态就够了）
  if (!nf.configured) {
    FACE_AUTO.lastError = '检测到二维码，但送达通道未配置：' + nf.reasons.join('；')
    // 不记指纹：用户补好通道后这张码还能补送（码 5 分钟内有效）
    return
  }
  // 该账号没有可用通道时也不要静默吞掉：否则「A 账号的码永远送不出去」没人看得见
  if (!accountDeliverable(account)) {
    FACE_AUTO.lastError = '检测到账号「' + account + '」的人脸二维码，但该账号没有绑定的送达通道'
    log('face auto：账号 ' + account + ' 无可用通道，暂不送达')
    return
  }
  // ② 同一个弹窗已经自动重推够多次：只保活（继续自动刷新），不再往群里推。
  //    否则一张死码会每 3 秒推一次，人不在时手机直接被刷爆。
  const sessionKey = bucket + '|' + qrSessionKey(detect)
  const rd = FACE_AUTO.redeliver[sessionKey] || (FACE_AUTO.redeliver[sessionKey] = { count: 0, firstAt: 0, lastAt: 0 })
  // 上限按「该端口这个弹窗会话」计：不同账号的 key 天然不同，不再靠 lastSessionKey 比较，
  // 否则 accB 的重推计数会把 accD 一起挡住。
  // 上限之后的兜底放行（2026-11-23）：码只有 5 分钟寿命，人隔几十分钟才看手机时，
  // 「到上限就彻底不推」等于这一段视频的人脸验证永远收不到码（码一直在页面上自己换新的）。
  // 规则见 faceRepushDecision：距上次成功送达 >= repushEveryMs 就再放一张新码，总数不超过硬上限。
  const gate = faceRepushDecision(rd, ac, Date.now())
  if (!gate.allow) {
    FACE_AUTO.lastKeys[bucket] = key
    FACE_AUTO.lastKey = key
    FACE_AUTO.lastKeyTs = Date.now()
    FACE_AUTO.redeliverSkipped++
    const why = gate.reason === 'fallback-off'
      ? '兜底重推已关闭（repushEveryMs=0）'
      : (gate.reason === 'hard-cap'
        ? '已达硬上限 ' + gate.hard + ' 次'
        : '距上次推送才 ' + Math.round(gate.sinceLast / 1000) + 's，未满兜底间隔 ' + Math.round(gate.every / 1000) + 's')
    FACE_AUTO.lastError = '账号「' + account + '」的同一个二维码弹窗已自动重推 ' + rd.count + ' 次（上限 ' + ac.redeliverMax + '，' + why + '），暂停推送以免刷屏；页面上的码仍在自动刷新，可直接扫'
    log('face auto：账号 ' + account + ' 同会话重推已达上限（' + rd.count + '/' + ac.redeliverMax + '），' + why + '，只保活不推送')
    return
  }
  if (gate.reason === 'fallback') {
    FACE_AUTO.repushAfterCap++
    log('face auto：账号 ' + account + ' 已达上限 ' + rd.count + '/' + ac.redeliverMax + '，但距上次已 ' + Math.round(gate.sinceLast / 1000) + 's ≥ ' + Math.round(gate.every / 1000) + 's，兜底放行第 ' + (rd.count + 1) + ' 次（硬上限 ' + gate.hard + '）')
  }
  FACE_AUTO.attempts++
  FACE_STATE.busy = true
  const meta = { account: account, ts: Date.now(), auto: true, refreshed: Boolean(detect.refreshed) }
  try {
    const cap = await captureFaceQr(detect.port)
    if (!cap.found || !cap.dataUrl) {
      // 取码失败也要留痕：否则 /api/face/status 看不出这个账号被尝试过（多账号时最难查的就是这个）
      FACE_AUTO.lastError = '自动取码失败（账号 ' + account + '）：' + (cap.error || '无 dataUrl')
      FACE_AUTO.lastByPort[bucket] = { ts: Date.now(), account: account, delivered: false, detail: String(cap.error || '无 dataUrl').slice(0, 120) }
      FACE_AUTO.holdUntil[bucket] = Date.now() + ac.retryGapMs
      log('face auto 取码失败（账号 ' + account + '）：' + (cap.error || '无 dataUrl'))
      return
    }
    // 进度在「这个弹窗会话第一次被看到」时定格；重推复用同一份，不跟着时间漂。
    // 同一段视频隔几天再弹一次，sessionKey 会撞上：所以用 lastSeenAt 判「还是不是同一次弹窗」，
    // 中间断档超过 5 分钟就当成新的一次，重新采集。
    const nowMs = Date.now()
    const prevProg = FACE_AUTO.progressBySession[sessionKey]
    const newEpisode = !prevProg || (nowMs - (prevProg.lastSeenAt || 0) > 5 * 60 * 1000)
    const fresh = cap.progress || null
    if (newEpisode) {
      // 新一次弹窗：以这次采集为准；这次没采到就记空，绝不沿用上一段的进度。
      FACE_AUTO.progressBySession[sessionKey] = { progress: fresh, lastSeenAt: nowMs }
    } else if (prevProg) {
      // 同一次弹窗的重推：进度定格在第一次看到时；第一次没采到、这次采到了才补上。
      if (!prevProg.progress && fresh) prevProg.progress = fresh
      prevProg.lastSeenAt = nowMs
    }
    meta.progress = (FACE_AUTO.progressBySession[sessionKey] || {}).progress || fresh || null
    meta.courseId = String((meta.progress && meta.progress.courseId) || '')
      || (cap.info && cap.info.pageUrl ? (String(cap.info.pageUrl).match(/courseId=(\d+)/) || [])[1] || '' : '')
    const png = dataUrlToBuffer(cap.dataUrl)
    const deliver = png
      ? await sendFaceQR(png, meta)
      : { ok: false, via: 'none', latencyMs: 0, detail: 'data URL 解码失败' }
    // 成功的码才记指纹（同一张码不重推）；
    // 失败的码留出退避重试：一次通道抖动不该让这张码彻底作废（2026-11-24 修正）。
    if (deliver.ok) {
      FACE_AUTO.lastKeys[bucket] = key
      FACE_AUTO.holdUntil[bucket] = 0
      FACE_AUTO.retries[bucket] = 0
    } else {
      const plan = faceRetryPlan((FACE_AUTO.retries[bucket] || 0) + 1, ac)
      FACE_AUTO.retries[bucket] = plan.attempt
      if (plan.retry) {
        FACE_AUTO.lastKeys[bucket] = ''
        FACE_AUTO.holdUntil[bucket] = Date.now() + plan.waitMs
      } else {
        FACE_AUTO.lastKeys[bucket] = key
        FACE_AUTO.holdUntil[bucket] = 0
      }
      log('face auto 送达失败（账号 ' + account + '，第 ' + plan.attempt + ' 次）：' + String(deliver.detail || '').slice(0, 160) + (plan.retry ? '，' + Math.round(plan.waitMs / 1000) + 's 后重试同一张码' : '，已达重试上限，等换码'))
    }
    FACE_AUTO.lastKey = key
    FACE_AUTO.lastKeyTs = Date.now()
    FACE_AUTO.lastAt = Date.now()
    FACE_AUTO.lastByPort[bucket] = { ts: Date.now(), account: account, delivered: deliver.ok, detail: String(deliver.ok ? (deliver.via || '') : (deliver.detail || '')) }
    if (deliver.ok) {
      FACE_AUTO.delivered++
      FACE_AUTO.lastError = ''   // 成功即清空：否则补好通道后页面还挂着旧报错
      // 只有真正推进群里的才算「重推」，用来给上限计数
      rd.count++
      if (!rd.firstAt) rd.firstAt = Date.now()
      rd.lastAt = Date.now()
      FACE_AUTO.lastSessionKey = sessionKey
    } else FACE_AUTO.lastError = String(deliver.detail || '')
    FACE_STATE.last = {
      ts: Date.now(), tsLocal: isoLocal(), account: meta.account,
      via: cap.via, delivered: deliver.ok, deliverResult: deliver,
      popup: cap.info, auto: true, progress: meta.progress,
      refreshed: Boolean(cap.refreshed), sessionKey: sessionKey, redeliverCount: rd.count,
    }
    log(`face auto via=${cap.via} account=${meta.account}${cap.refreshed ? '（已自动刷新二维码）' : ''} 送达=${deliver.ok ? deliver.via : deliver.detail}`)
  } catch (e) {
    FACE_AUTO.lastError = String((e && e.message) || e)
    log('face auto error: ' + FACE_AUTO.lastError)
  } finally {
    FACE_STATE.busy = false
  }
}

function startFaceAutoWatcher() {
  const fn = cfg.faceNotify && typeof cfg.faceNotify === 'object' ? cfg.faceNotify : {}
  if (fn.auto === false) { log('face 自动探测：已在 config.json 里关闭（faceNotify.auto=false）'); return }
  const interval = Math.max(1000, Number(fn.autoIntervalMs) || 3000)
  if (FACE_AUTO.timer) clearInterval(FACE_AUTO.timer)
  FACE_AUTO.timer = setInterval(() => {
    faceAutoTick().catch((e) => { FACE_AUTO.lastError = String((e && e.message) || e) })
  }, interval)
  FACE_AUTO.timer.unref?.()
  log(`face 自动探测已启动：每 ${interval}ms 检查一次各账号的 CDP 端口`)
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
  const method = String(req.method || '').toUpperCase()

  // req-dbg：记录所有入站请求（含来源），排查 Failed to fetch 用
  if (cfg.debugLog !== false) try {
    log(
      `req-dbg ${method} ${url.pathname} origin=${String(req.headers.origin ?? '-').slice(0, 60)} ` +
        `ua=${String(req.headers['user-agent'] ?? '-').slice(0, 20)}`,
    )
  } catch {}

  if (method === 'OPTIONS') {
    const o = String(req.headers.origin ?? '')
    const reqHeaders = String(req.headers['access-control-request-headers'] ?? 'content-type, authorization')
    const corsHeaders = o
      ? {
          'access-control-allow-origin': o,
          'access-control-allow-credentials': 'true',
          'access-control-allow-headers': reqHeaders,
          'access-control-allow-methods': 'GET,POST,HEAD,OPTIONS',
          'access-control-max-age': '600',
          'access-control-allow-private-network': 'true',
          vary: 'origin, access-control-request-headers',
        }
      : {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': reqHeaders,
          'access-control-allow-methods': 'GET,POST,HEAD,OPTIONS',
          'access-control-max-age': '600',
          'access-control-allow-private-network': 'true',
        }
    res.writeHead(204, corsHeaders)
    return res.end()
  }

  if (url.pathname === '/health') {
    const vc = getVisionCapability()
    return json(res, 200, {
      ok: true,
      version: VERSION,
      keyConfigured: Boolean(activeProvider(RUNTIME.provider).apiKey),
      upstream: activeProvider(RUNTIME.provider).baseUrl,
      model: activeProvider(RUNTIME.provider).easy,
      provider: activeProvider(RUNTIME.provider).name,
      providerSelected: RUNTIME.provider || '',
      providerSource: activeProvider(RUNTIME.provider).source,
      visionModel: vc.model,
      visionEnabled: vc.enabled,
      visionDisabledReason: vc.reason || undefined,
      visionNote: vc.note || undefined,
      features: { cors: true, getAnswer: true, errorField: true, vision: vc.enabled, reportWatch: true, difficulty: Boolean(DIFF.enabled), metrics: true, mode: true, providers: true },
      warnings: CONFIG_WARNINGS,
      cache: { enabled: cacheEnabled(), size: Object.keys(CACHE).length, hits: cacheHits, only: Boolean(cfg.cacheOnly) },
      mode: { current: RUNTIME.mode, label: modeLabel(RUNTIME.mode), tieringOn: tieringOn() },
      difficulty: {
        enabled: Boolean(DIFF.enabled),
        answerModel: activeProvider(RUNTIME.provider).easy,
        hardModel: String(activeProvider(RUNTIME.provider).hard || ''),
        easyMaxTokens: Number(DIFF.easyMaxTokens) || 1024,
        hardMaxTokens: Number(DIFF.hardMaxTokens) || 4096,
      },
      budget: { dailyYuan: Number(BUDGET.dailyYuan) || 0, spentToday: Number(METRICS.costYuan.toFixed(5)), byAccount: METRICS.byAccount, blocked: budgetBlocked() },
    }, req)
  }

  // 供应商清单（脱敏）：浮窗用 GET /mode 里带的 providers 就够，这个口给排查/脚本用
  if (url.pathname === '/providers') {
    return json(res, 200, { ok: true, ...providerSnapshot() }, req)
  }

  // 浮窗「答题模型」三档：GET 读当前档，POST 切换（写 answer-mode.json，重启保持）
  if (url.pathname === '/mode') {
    if (method === 'POST') {
      if (denyBySecurity(req, res)) return
      let b = {}
      try {
        b = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      } catch {
        return json(res, 400, { ok: false, error: 'invalid json' }, req)
      }
      const hasMode = Boolean(b) && b.mode !== undefined && b.mode !== null
      const hasProv = Boolean(b) && b.provider !== undefined && b.provider !== null
      if (!hasMode && !hasProv) {
        return json(res, 400, { ok: false, error: '要么传 mode（auto/easy/hard），要么传 provider（供应商名，空串=默认线路）' }, req)
      }
      const want = hasMode ? String(b.mode) : RUNTIME.mode
      if (!MODES.includes(want)) {
        return json(res, 400, { ok: false, error: 'mode 只接受 auto / easy / hard' }, req)
      }
      const wantProv = hasProv ? String(b.provider || '') : RUNTIME.provider
      if (wantProv && !providerList().some((x) => x.name === wantProv)) {
        return json(res, 400, { ok: false, error: 'provider「' + wantProv + '」不在 config.providers 里，先到 /settings 添加' }, req)
      }
      const saved = saveRuntimeMode(want, wantProv)
      log(
        'mode 切换为 ' + want + ' / 供应商 ' + (wantProv || '默认线路') +
          '（' + modeLabel(want) + '）' + (saved ? '' : ' ⚠ 落盘失败，重启后会回到旧值')
      )
      return json(res, 200, {
        ok: true,
        mode: RUNTIME.mode,
        provider: RUNTIME.provider || '',
        providerActive: activeProvider(RUNTIME.provider).name,
        label: modeLabel(RUNTIME.mode),
        persisted: saved,
        tieringOn: tieringOn(),
      }, req)
    }
    return json(res, 200, modeSnapshot(), req)
  }

  // 运行指标：给「打开开关前后对比」用的只读快照，只在本机监听端口上暴露
  if (url.pathname === '/metrics') {
    return json(res, 200, metricsSnapshot(), req)
  }

  if (url.pathname === '/api/page-log' && method === 'POST') {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      try {
        const b = JSON.parse(raw || '{}')
        const msgs = Array.isArray(b.items) ? b.items : (b.msg ? [b] : [])
        for (const m of msgs) {
          const msg = String((m && (m.msg || m.message)) || '').slice(0, 500)
          if (!msg) continue
          PAGE_LOG.push({ at: new Date().toISOString(), url: String((m && m.url) || '').slice(0, 120), msg })
        }
        while (PAGE_LOG.length > 300) PAGE_LOG.shift()
        return json(res, 200, { ok: true, count: PAGE_LOG.length }, req)
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message }, req)
      }
    })
    return
  }

  if (url.pathname === '/api/page-log') {
    return json(res, 200, { ok: true, items: PAGE_LOG.slice(-120) }, req)
  }

  // 观看进度上报探针：report-watch.mjs 的最近状态
  // 学习通播放器每约 60 秒往 mooc-ans/multimedia/log 上报一次；连续 2 次非 200 / 无 isPassed
  // 说明这段时间的时长没入账（403 就是权限被拒），watch.accounts[端口].alert 会带上原因。
  if (url.pathname === '/api/report-watch') {
    const st = readWatchState()
    return json(res, 200, {
      ok: true,
      watch: st || { accounts: {}, reason: 'report-watch 还没跑起来（中继刚启动或该功能被关闭）' },
    }, req)
  }

  // ocsjs / OCSP 的「题库」接口：收题目，问 DeepSeek，回一个答案
function parseAnswer(raw, wantsLetter, options) {
  let answer = String(raw ?? '').trim()
  answer = answer
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/^[答：:\s]+/u, '')
    .replace(/[。．.]+$/u, '')
    .replace(/^(正确答案|答案)[:：]?\s*/u, '')
  if (!wantsLetter) return { answer, letters: '' }

  // 整串都是字母/分隔符（A-H）才认，避免把 HTML、API 当成选项
  if (/^[A-H\s,、，/]+$/u.test(answer.toUpperCase())) {
    const letters = answer.toUpperCase().replace(/[^A-H]/g, '')
    if (letters) return { answer: letters.slice(0, 8), letters }
  }

  // 模型只说了"选项 C"这种
  const tagged = answer.toUpperCase().match(/(?:选项|选择|选)\s*([A-H])/u)
  if (tagged) return { answer: tagged[1], letters: tagged[1] }

  // 回了选项原文 → 反查字母
  const opts = [...options.matchAll(/^\s*([A-Z])[.、．)）]\s*(.+)$/gmu)].map((m) => ({
    letter: m[1],
    text: m[2].trim().replace(/\s+/g, '').toUpperCase(),
  }))
  const flat = answer.replace(/\s+/g, '').toUpperCase()
  const picked = []
  for (const o of opts) {
    if (o.text.length >= 2 && (flat === o.text || flat.includes(o.text))) picked.push(o.letter)
  }
  return { answer: picked.join(''), letters: picked.join('') }
}

  if (url.pathname === '/missed' || url.pathname === '/missed/') {
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>漏题清单 · 鱼鱼中继</title>
<style>
body{font:14px/1.6 system-ui,"Microsoft YaHei";margin:0;background:#f6f7f9;color:#1f2328}
header{background:#111827;color:#fff;padding:14px 20px}
main{max-width:900px;margin:18px auto;padding:0 16px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px 16px;margin-bottom:14px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{border-bottom:1px solid #eef0f3;padding:8px;text-align:left;vertical-align:top}
th{color:#6b7280;font-weight:500}
code{background:#f3f4f6;padding:1px 5px;border-radius:4px}
button{font:inherit;padding:5px 12px;border-radius:8px;border:1px solid #d0d7de;background:#fff;cursor:pointer}
.ok{color:#047857}.bad{color:#b91c1c}
</style></head><body>
<header><b>漏题清单</b> <span style="opacity:.75;font-size:13px">最近 200 次里，答案为空或出错的题</span> <a href="/fix" style="color:#93c5fd;margin-left:10px">错题纠正 →</a></header>
<main>
<div class="card" id="sum">加载中…</div>
<div class="card"><div id="list"></div></div>
</main>
<script>
function escHtml(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
async function load(){
  const d = await (await fetch('/debug/last?all=1')).json();
  const items = (d.items||[]);
  const bad = items.filter(it => !it.answer || String(it.answer).trim()==='');
  document.getElementById('sum').innerHTML =
    '总记录 <b>' + items.length + '</b> 条，其中 <b class="' + (bad.length?'bad':'ok') + '">' + bad.length + '</b> 条没答上' +
    (bad.length ? '。把这些题截图/复制下来，用 <a href="/ask">答题页</a> 补。' : ' 全部答上了。');
  if(!bad.length){ document.getElementById('list').innerHTML='<span class="ok">没有漏题</span>'; return }
  const rows = bad.slice().reverse().map(it =>
    '<tr><td>' + it.at.replace('T',' ').slice(0,19) + '</td><td>' + it.type + '</td>' +
    '<td>' + escHtml((it.title||'').slice(0,60)) + '</td><td><code>' + escHtml(it.answer||'(空)') + '</code></td>' +
    '<td>' + (it.ms||0) + 'ms</td>' +
    '<td><button data-t="' + encodeURIComponent((it.title||'').slice(0,300)) + '" data-y="' + (it.type||'single') + '">去补</button></td></tr>').join('');
  document.getElementById('list').innerHTML =
    '<table><tr><th>时间</th><th>题型</th><th>题目</th><th>答案</th><th>耗时</th><th></th></tr>'+rows+'</table>';
  document.querySelectorAll('button[data-t]').forEach(b=>{
    b.onclick = ()=>{ location.href = '/ask?q=' + b.dataset.t + '&type=' + b.dataset.y }
  });
}
load(); setInterval(load, 5000);
</script></body></html>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(html)
  }

  if (url.pathname === '/ocs.user.js') {
    try {
      const pick = resolveUserscript()
      if (!pick) {
        return json(res, 404, { error: { message: '包目录下未找到 OCS-*.user.js（' + here + '）' } }, req)
      }
      const raw = fs.readFileSync(pick.full)
      // 直接在浏览器打开本地址（没装篡改猴）时，浏览器把脚本当纯文本显示，满屏是 @match。
      // 在元数据块后面插一段注释，让第一眼看到的就是「你缺什么、怎么补」。
      const MARK = Buffer.from('// ==/UserScript==')
      const at = raw.indexOf(MARK)
      const HINT = Buffer.from([
        '',
        '// ─────  你为什么会看到这一页  ──────────────────────────────',
        '// 正常情况：浏览器里装了并启用「篡改猴」，打开本地址会直接弹「安装」窗口。',
        '// 你现在看到的是源码 —— 说明篡改猴还没装或没启用，本地址暂时只是把脚本当文本显示。',
        '// 先补这两步，再回来刷新本页：',
        '//   ① 装篡改猴：Edge 打开 edge://extensions → 左下「获取扩展」→ 搜 Tampermonkey → 添加；',
        '//                Chrome 打开 chrome://extensions → 打开应用商店 → 搜 Tampermonkey → 添加。',
        '//   ② 扩展页右上角打开「开发者模式」，再点篡改猴「详细信息」→ 打开「允许用户脚本」。',
        '// 有的浏览器会把本地址直接下载成 .js 文件，原因同上：篡改猴还没接住它。',
        '// 详细图文见压缩包里的「使用教程.md」第四节第 1、2 步。',
        '// ─────────────────────────────────────────────────────────',
      ].join('\n'), 'utf8')
      const buf = (at >= 0 && HINT.length)
        ? Buffer.concat([raw.subarray(0, at + MARK.length), HINT, raw.subarray(at + MARK.length)])
        : raw
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': buf.length,
        'x-userscript-file': encodeURIComponent(pick.file),
        'x-userscript-version': pick.version || '',
      })
      return res.end(buf)
    } catch (e) {
      return json(res, 500, { error: { message: '读取用户脚本失败：' + e.message } }, req)
    }
  }

  if (url.pathname === '/reload' && (method === 'POST' || method === 'GET')) {
    try {
      const fresh = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8').replace(/^\uFEFF/, ''))
      if (fresh && typeof fresh === 'object') {
        for (const k of Object.keys(CACHE)) delete CACHE[k]
        Object.assign(CACHE, fresh)
      }
      // 顺带重载 config.json（改 useCache / webSearch 后不用重启）
      try {
        const freshCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''))
        if (freshCfg && typeof freshCfg === 'object') {
          for (const k of Object.keys(freshCfg)) cfg[k] = freshCfg[k]
          // 老配置兜底值依然生效
          if (cfg.guessWhenEmpty === undefined) cfg.guessWhenEmpty = true
          if (cfg.fillBlanks === undefined) cfg.fillBlanks = 0
        }
      } catch {}

      try {
        const bm = JSON.parse(fs.readFileSync(BLANKMAP_FILE, 'utf8').replace(/^\uFEFF/, ''))
        if (bm && typeof bm === 'object') {
          for (const k of Object.keys(BLANKMAP)) delete BLANKMAP[k]
          Object.assign(BLANKMAP, bm)
        }
      } catch {}
      return json(res, 200, { ok: true, cache: Object.keys(CACHE).length, blanks: Object.keys(BLANKMAP).length }, req)
    } catch (e) {
      return json(res, 500, { ok: false, error: { message: e.message } }, req)
    }
  }

  if (url.pathname === '/blanks' && method === 'POST') {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      try {
        const b = JSON.parse(raw || '{}')
        const n = Number(b.blanks) || 0
        if (b.title && n > 0) blankSave(b.title, n)
        json(res, 200, { ok: true, remembered: n }, req)
      } catch (e) {
        json(res, 400, { error: { message: e.message } }, req)
      }
    })
    return
  }

  if (url.pathname === '/settings') {
    if (method === 'POST') {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        try {
          const b = JSON.parse(raw || '{}')
          const list = Array.isArray(b.providers) ? b.providers : []
          const clean = list
            .map((p) => ({
              name: String(p.name || '').trim(),
              baseUrl: String(p.baseUrl || '').trim(),
              apiKey: String(p.apiKey || '').trim(),
              model: String(p.model || '').trim(),
              hardModel: String(p.hardModel || '').trim(),
              vision: p.vision === true,
              enabled: p.enabled === true,
            }))
            .filter((p) => p.name && p.baseUrl && p.model)
          if (Array.isArray(b.providers) && b.providers.length > 0 && clean.length === 0) {
            return json(res, 400, { ok: false, error: { message: '这些条目都不完整（名称/baseUrl/模型名 三项必填），没有保存' } }, req)
          }
          const active = String(b.activeProvider || '')
          const fresh = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''))
          fresh.providers = clean
          fresh.activeProvider = active
          fs.writeFileSync(CONFIG_FILE, JSON.stringify(fresh, null, 2))
          cfg.providers = clean
          cfg.activeProvider = active
          log('settings saved: ' + clean.length + ' provider(s), active=' + (active || '(默认)'))
          return json(res, 200, { ok: true, providers: clean, activeProvider: active }, req)
        } catch (e) {
          return json(res, 400, { ok: false, error: { message: e.message } }, req)
        }
      })
      return
    }
    const cur = {
      providers: Array.isArray(cfg.providers) ? cfg.providers : [],
      activeProvider: cfg.activeProvider || '',
    }
    // 默认线路（config.json 顶层 apiKey/upstream）—— 只读展示用，2026-11-28
    const escHtml = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const DEFAULT_LINE = {
      base: String(cfg.upstream || 'https://api.deepseek.com').trim(),
      easy: String(cfg.model || cfg.answerModel || cfg.defaultModel || 'deepseek-flash').trim(),
      hard: String(cfg.hardModel || '').trim(),
      keyLen: String(cfg.apiKey || '').length,
      keyTail: String(cfg.apiKey || '').slice(-4),
    }
    const defaults = {
      deepseek: { name: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', hardModel: 'deepseek-v4-pro', vision: false },
      qwen: { name: '千问 Qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode', model: 'qwen-plus' },
      silicon: { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn', model: 'Qwen/Qwen2.5-72B-Instruct' },
    }
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>模型设置 · 鱼鱼中继</title>
<style>
body{font:14px/1.6 system-ui,"Microsoft YaHei";margin:0;background:#f6f7f9;color:#1f2328}
header{background:#111827;color:#fff;padding:14px 20px}
main{max-width:960px;margin:18px auto;padding:0 16px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px 16px;margin-bottom:14px}
input{font:inherit;padding:7px 9px;border:1px solid #d0d7de;border-radius:8px;width:100%;box-sizing:border-box}
label{font-size:12.5px;color:#6b7280;display:block;margin-bottom:3px}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid #2563eb;background:#2563eb;color:#fff;cursor:pointer}
button.sec{background:#fff;color:#111827;border-color:#d0d7de}
.p{display:grid;grid-template-columns:1fr 1fr;gap:8px;border:1px dashed #e5e7eb;border-radius:10px;padding:10px;margin-bottom:10px}
.hint{color:#6b7280;font-size:12.5px}
code{background:#f3f4f6;padding:1px 5px;border-radius:4px}
</style></head><body>
<header><b>模型设置</b> <span style="opacity:.75;font-size:13px">可以接千问 / 硅基流动 / 自建中转（OpenAI 兼容）</span></header>
<main>
<div class="card">
  <div><b>默认线路</b> <span class="hint">（只读：来自 config.json 顶层的 apiKey / upstream，不在下面的渠道列表里；想改它只能改 config.json）</span></div>
  <div style="margin-top:8px;font-size:13px;line-height:1.9">
    <div>baseUrl：<code>${escHtml(DEFAULT_LINE.base)}</code></div>
    <div>模型（省）：<code>${escHtml(DEFAULT_LINE.easy)}</code>${DEFAULT_LINE.hard ? ' ／ 强（准）：<code>' + escHtml(DEFAULT_LINE.hard) + '</code>' : ''}</div>
    <div>密钥：${DEFAULT_LINE.keyLen ? '已配置（' + DEFAULT_LINE.keyLen + ' 位，尾号 ' + escHtml(DEFAULT_LINE.keyTail) + '）' : '未配置'}</div>
  </div>
</div>
<div class="card">
  <div class="hint" style="margin-bottom:8px">每个模型填 <code>baseUrl</code>（不要带 /v1）、<code>密钥</code>、<code>模型名</code>；勾「用它答题」的那个生效。</div>
  <div id="list"></div>
  <div style="margin-top:10px">
    <button class="sec" onclick="add('custom')">+ 添加一栏</button>
    <button class="sec" onclick="add('qwen')">+ 千问预设</button>
    <button class="sec" onclick="add('silicon')">+ 硅基流动预设</button>
    <button class="sec" onclick="add('deepseek')">+ DeepSeek</button>
  </div>
</div>
<div class="card">
  <button onclick="save()">保存并立即生效</button>
  <span id="msg" class="hint"></span>
</div>
<div class="card">
  <div class="hint">中继会把题目按 OpenAI 兼容格式 POST 到 <code>baseUrl + /v1/chat/completions</code>；密钥只存在本机 config.json。</div>
</div>
</main>
<script>
var CUR = ${JSON.stringify(cur)};
var PRESETS = ${JSON.stringify(defaults)};
var providers = (CUR.providers && CUR.providers.length) ? CUR.providers.map(function(p){return JSON.parse(JSON.stringify(p))}) : [];
var active = CUR.activeProvider || '';

function esc(v){
  return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
}
function render(){
  var box = document.getElementById('list');
  if(!providers.length){ box.innerHTML = '<div class="hint">还没有配置，点下面按钮加一个。</div>'; return; }
  var html = '';
  for(var i=0;i<providers.length;i++){
    var p = providers[i];
    html += '<div class="p">'
      + '<div><label>名称</label><input value="'+esc(p.name)+'" oninput="providers['+i+'].name=this.value"></div>'
      + '<div><label>模型名（省档）</label><input value="'+esc(p.model)+'" oninput="providers['+i+'].model=this.value"></div>'
      + '<div><label>强模型（准档，可空）</label><input value="'+esc(p.hardModel||'')+'" oninput="providers['+i+'].hardModel=this.value" placeholder="留空 = 这家只用省档"></div>'
      + '<div><label>能看图片</label><label style="display:inline-flex;gap:6px;align-items:center"><input type="checkbox" '+(p.vision?'checked':'')+' onchange="providers['+i+'].vision=this.checked"> 这家支持图片输入（文字题不受影响）</label></div>'
      + '<div><label>baseUrl</label><input value="'+esc(p.baseUrl)+'" oninput="providers['+i+'].baseUrl=this.value"></div>'
      + '<div><label>密钥</label><input value="'+esc(p.apiKey)+'" oninput="providers['+i+'].apiKey=this.value" placeholder="sk-..."></div>'
      + '<div style="grid-column:1/3;display:flex;gap:14px;align-items:center">'
      + '<label style="margin:0"><input type="radio" name="active" '+(p.enabled?'checked':'')+' onchange="pick('+i+')" style="width:auto"> 用它答题</label>'
      + '<button class="sec" onclick="test('+i+')">测试</button>'
      + '<span class="hint" id="t'+i+'"></span>'
      + '<button class="sec" onclick="del('+i+')">删除</button>'
      + '</div></div>';
  }
  box.innerHTML = html;
}
function pick(i){
  for(var j=0;j<providers.length;j++){ providers[j].enabled = (j===i); }
  active = providers[i].name;
  render();
}
function add(kind){
  var d = PRESETS[kind] || {name:'新模型',baseUrl:'',model:''};
  providers.push({name:d.name,baseUrl:d.baseUrl,model:d.model,apiKey:'',enabled:false});
  render();
}
function del(i){ providers.splice(i,1); render(); }
function escHtml(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
async function save(){
  var msg = document.getElementById('msg');
  msg.textContent = '保存中…';
  var r = await fetch('/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({providers:providers,activeProvider:active})});
  var j = await r.json();
  msg.textContent = j.ok ? '已保存，立即生效' : ('失败：'+((j.error&&j.error.message)||''));
}
async function test(i){
  var el = document.getElementById('t'+i);
  el.textContent = '测试中…';
  var r = await fetch('/settings/test',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(providers[i])});
  var j = await r.json();
  el.textContent = j.ok ? ('通，'+j.ms+'ms，回答：'+(j.reply||'')) : ('不通：'+(j.error||''));
}
render();
</script></body></html>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(html)
  }

  if (url.pathname === '/settings/test' && method === 'POST') {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', async () => {
      const hintOf = (status, msg) => {
        const m = String(msg || '')
        if (status === 401 || status === 403) return '密钥不对或没权限：检查 sk-… 是否复制完整、是否被删了'
        if (status === 404) return '地址不对：baseUrl 只写到域名/前缀，不要带 /v1（常见：多写了一段路径）'
        if (status === 429) return '被限流或没额度了：换模型 / 充值 / 稍后再试'
        if (status >= 500) return '对方服务异常，稍后重试'
        if (/timeout|aborted/i.test(m)) return '超时：网络不通或对方太慢（公司网/校园网常见）'
        if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return '域名解析失败：检查 baseUrl 拼写'
        if (/ECONNREFUSED/i.test(m)) return '连不上：地址或端口不对（本机服务没启动？）'
        if (/ECONNRESET|connection reset/i.test(m)) return '连接被重置：旧连接失效或网络抖动，重开中继或换个网络再试'
        if (/fetch failed|ENETUNREACH|ETIMEDOUT|getaddrinfo/i.test(m)) return '连不上：地址写错、域名不通，或被公司网/校园网拦了'
        return ''
      }
      // undici 的 message 永远是「fetch failed」，真因在 cause 里；不取出来，失败就只剩一句兜底文案
      const causeOf = (e) => {
        const c = e && e.cause
        if (!c) return ''
        const parts = [c.code, c.errno, c.syscall, c.host].filter((x) => x !== undefined && x !== null && x !== '')
        return parts.length ? parts.join(' ') : String(c.message || '').slice(0, 80)
      }
      try {
        const p = JSON.parse(raw || '{}')
        const baseUrl = String(p.baseUrl || '').trim()
        const apiKey = String(p.apiKey || '').trim()
        const model = String(p.model || '').trim()
        if (!baseUrl || !model) {
          return json(res, 200, { ok: false, error: 'baseUrl 和模型名都要填', hint: '这两个是必填；密钥有些本地服务可以留空' }, req)
        }
        const target = chatUrlOf(baseUrl)
        const t0 = Date.now()
        let up, body = {}, text = ''
        const sendOnce = () => fetch(new URL(target), {
          method: 'POST',
          headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复两个字：可用' }], max_tokens: 256 }),
          signal: AbortSignal.timeout(20000),
        })
        try {
          up = await sendOnce()
          text = await up.text()
          try { body = JSON.parse(text) } catch { body = {} }
        } catch (e) {
          // 失败也落盘：时间戳 + 真因，下次反馈官方时不用再靠猜
          const cause1 = causeOf(e)
          log('settings/test FAIL #1: ' + target + ' model=' + model + ' ' + (Date.now() - t0) + 'ms ' + (cause1 ? String(e.message).slice(0, 160) + '（' + cause1 + '）' : String(e.message).slice(0, 160)))
          // 瞬时网络抖动很常见：重试一次再下结论（重试结果同样落盘）
          try {
            up = await sendOnce()
            text = await up.text()
            try { body = JSON.parse(text) } catch { body = {} }
          } catch (e2) {
            const cause2 = causeOf(e2)
            const msg2 = String(e2.message).slice(0, 160)
            log('settings/test FAIL #2: ' + target + ' model=' + model + ' ' + (Date.now() - t0) + 'ms ' + (cause2 ? msg2 + '（' + cause2 + '）' : msg2))
            return json(res, 200, {
              ok: false, url: target, model, ms: Date.now() - t0,
              error: cause2 ? msg2 + '（' + cause2 + '）' : msg2, hint: hintOf(0, (cause2 || '') + ' ' + String(e2.message)),
            }, req)
          }
          log('settings/test ok on retry: ' + model + ' ' + (Date.now() - t0) + 'ms')
        }
        const ms = Date.now() - t0
        const msg0 = (body && body.choices && body.choices[0] && body.choices[0].message) || {}
        const reply = String(msg0.content || msg0.reasoning_content || '').trim().slice(0, 30)
        if (up.status !== 200) {
          const em = (body && body.error && body.error.message) || text.slice(0, 120) || ''
          return json(res, 200, {
            ok: false, url: target, model, status: up.status, ms,
            error: ('HTTP ' + up.status + ' ' + em).slice(0, 180), hint: hintOf(up.status, em),
          }, req)
        }
        log('settings/test ok: ' + model + ' ' + ms + 'ms')
        return json(res, 200, {
          ok: true, url: target, model, status: up.status, ms, reply,
          note: reply ? '' : '通了，但回复是空的（某些模型只回思考内容或需要更长 max_tokens）',
        }, req)
      } catch (e) {
        return json(res, 200, { ok: false, error: String(e.message).slice(0, 160) }, req)
      }
    })
    return
  }


  // ---------------- 人脸二维码：检测 / 截取 / 送达 ----------------

  // 送达渠道的读写接口：让用户不用手改 config.json 就能配钉钉/企微/飞书/Server酱
  //
  // 为什么要这个页面：改 config.json 要「找到文件 → 编辑 JSON → 重启中继」，
  // 而且 JSON 写错一个逗号整个服务就起不来。配 webhook 这种一次性的小事
  // 不该有这么高的门槛。
  if (url.pathname === '/api/face/notify/test' && method === 'POST') {
    // 单条渠道测试：先保存（保证配置里有这条），再按这一条的密钥发一条纯文本测试
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', async () => {
      try {
        const b = JSON.parse(raw || '{}')
        const type = String((b && b.type) || '').trim()
        const id = String((b && b.id) || '').trim()
        const webhook = String((b && (b.webhook || b.url || b.sendKey || b.token)) || '').trim()
        const to = String((b && b.to) || '').trim()
        const account = String((b && b.account) || '').trim()
        const list = Array.isArray(cfg.faceNotify?.channels) ? cfg.faceNotify.channels : []
        // 优先按 id 找配置里那一条（channelId 对没有 id 的老配置用 类型|账号|密钥 派生）
        let ch = id ? list.find((o) => channelId(o) === id) : null
        if (!ch && (webhook || type === 'email')) ch = { type: type, account: account, webhook: webhook, to: to }
        if (!ch) return json(res, 200, { ok: false, error: '没有找到这个渠道（可能还没保存）' }, req)
        if (webhook) ch = { ...ch, webhook: webhook }
        // 邮件渠道的「收件人」以页面当前值为准（可能是刚改还没保存）
        if (type === 'email' && Object.prototype.hasOwnProperty.call(b, 'to')) ch = { ...ch, to: to }
        // 页面上的 @ 配置可能还没保存，测试时以页面当前值为准
        for (const k of ['atMobiles', 'atUserIds', 'atAll']) {
          if (Object.prototype.hasOwnProperty.call(b, k)) ch = { ...ch, [k]: b[k] }
        }
        const via = await sendChannelTest(ch)
        log('face 渠道测试成功 via=' + via + ' account=' + (ch.account || '全部账号'))
        return json(res, 200, { ok: true, via: via, account: String(ch.account || '') }, req)
      } catch (e) {
        return json(res, 200, { ok: false, error: String((e && e.message) || e).slice(0, 200) }, req)
      }
    })
    return
  }
  if (url.pathname === '/api/face/notify') {
    if (method === 'GET') {
      const fn = cfg.faceNotify && typeof cfg.faceNotify === 'object' ? cfg.faceNotify : {}
      return json(res, 200, {
        ok: true,
        imgbbKeySet: Boolean(String(fn.imgbbKey || '').trim()),
        auto: !(fn.auto === false),
        autoIntervalMs: Math.max(1000, Number(fn.autoIntervalMs) || 3000),
        autoRefresh: fn.autoRefresh !== false,
        refreshGapMs: faceAutoCfg().refreshGapMs,
        redeliverMax: faceAutoCfg().redeliverMax,
        repushEveryMs: faceAutoCfg().repushEveryMs,
        repushHardCap: faceAutoCfg().repushHardCap,
        channels: faceChannelsPublic(),
        notify: faceNotifyState(),
      }, req)
    }
    if (method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' }, req)
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      try {
        const b = JSON.parse(raw || '{}')
        const fresh = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''))
        const fn = fresh.faceNotify && typeof fresh.faceNotify === 'object' ? fresh.faceNotify : {}
        // imgbbKey：传空串 = 清掉（回落到免注册的 litterbox）；不传 = 保持原值
        if (typeof b.imgbbKey === 'string') fn.imgbbKey = b.imgbbKey.trim()
        if (typeof b.auto === 'boolean') fn.auto = b.auto
        if (b.autoIntervalMs !== undefined) {
          const n = Number(b.autoIntervalMs)
          if (!Number.isFinite(n)) return json(res, 400, { ok: false, error: 'autoIntervalMs 必须是数字' }, req)
          fn.autoIntervalMs = Math.max(1000, Math.min(60000, Math.round(n)))
        }
        // 二维码失效时要不要自动点页面上的「刷新」（默认开：这是人脸链路能不能自己续命的关键）
        if (typeof b.autoRefresh === 'boolean') fn.autoRefresh = b.autoRefresh
        if (b.refreshGapMs !== undefined) {
          const n = Number(b.refreshGapMs)
          if (!Number.isFinite(n)) return json(res, 400, { ok: false, error: 'refreshGapMs 必须是数字' }, req)
          fn.refreshGapMs = Math.max(2000, Math.min(120000, Math.round(n)))
        }
        if (b.redeliverMax !== undefined) {
          const n = Number(b.redeliverMax)
          if (!Number.isFinite(n)) return json(res, 400, { ok: false, error: 'redeliverMax 必须是数字' }, req)
          fn.redeliverMax = Math.max(1, Math.min(50, Math.round(n)))
        }
        // 达到上限后每隔多久仍允许再推一张新码（毫秒，0 = 关闭兜底）
        if (b.repushEveryMs !== undefined) {
          const n = Number(b.repushEveryMs)
          if (!Number.isFinite(n)) return json(res, 400, { ok: false, error: 'repushEveryMs 必须是数字' }, req)
          fn.repushEveryMs = Math.max(0, Math.min(7200000, Math.round(n)))
        }
        if (b.repushHardCap !== undefined) {
          const n = Number(b.repushHardCap)
          if (!Number.isFinite(n)) return json(res, 400, { ok: false, error: 'repushHardCap 必须是数字' }, req)
          fn.repushHardCap = Math.max(1, Math.min(200, Math.round(n)))
        }
        const KEY_FIELD = { sct: 'sendKey', pushplus: 'token', dingtalk: 'webhook', wecom: 'webhook', feishu: 'webhook', email: 'to' }
        if (Array.isArray(b.channels)) {
          const oldList = Array.isArray(fn.channels) ? fn.channels : []
          const kept = []
          const usedOld = new Set()
          const takeOld = (pred) => {
            for (let i = 0; i < oldList.length; i++) {
              if (usedOld.has(i)) continue
              const o = oldList[i]
              if (!o || typeof o !== 'object') continue
              if (pred(o, i)) { usedOld.add(i); return o }
            }
            return null
          }
          for (const c of b.channels) {
            if (!c || typeof c !== 'object') continue
            const type = String(c.type || '').trim()
            if (!KEY_FIELD[type]) return json(res, 400, { ok: false, error: '不支持的渠道类型：' + (type || '(空)') + '，只支持 ' + Object.keys(KEY_FIELD).join(' / ') }, req)
            const account = String(c.account || '').trim()
            const name = String(c.name || '').trim()
            const id = String(c.id || '').trim()
            const masked = String(c.masked || '').trim()
            const incoming = String(c.webhook || c.url || c.sendKey || c.token || c.to || '').trim()
            // 认领旧渠道（决定沿用哪条旧密钥）：
            //   ① id 相同 → 同一条渠道；
            //   ② id 不同但打码串相同 → 同一条渠道改了账号名（老配置没有 id 时也走这条）；
            //   ③ 都没有 → 新渠道。
            // 旧实现拿「类型+账号」当唯一键，所以同类型同账号的第二条会覆盖第一条 ——
            // 这正是「保存 accB 机器人后上一条就没了」的原因。
            let old = null
            if (id) old = takeOld((o) => channelId(o) === id)
            if (!old && masked) old = takeOld((o) => {
              if (String(o.type || '').trim() !== type) return false
              const s = String(o.sendKey || o.token || o.webhook || o.url || o.to || '').trim()
              return s ? maskSecret(s) === masked : false
            })
            const oldSecret = old ? String(old.sendKey || old.token || old.webhook || old.url || old.to || '').trim() : ''
            // masked 值是回显的打码串：原样回传表示「不改」，必须沿用旧密钥，
            // 否则用户只是改个账号名就会把 webhook 地址覆盖成 ••••••。
            const isMasked = !incoming || incoming.includes('••••••')
            const secret = isMasked ? oldSecret : incoming
            // 没填密钥的空渠道直接丢掉，别留在配置里误导人；邮件渠道例外——收件人留空 = 发给自己
            if (!secret && type !== 'email') continue
            // 绑定账号留空 = 「所有账号」：很多人只有一个推送群，不该因为页面当前是哪个账号而丢掉另一个账号的码。
            const item = { type: type, id: id || ('ch' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)), account: account }
            if (name) item.name = name
            item[KEY_FIELD[type]] = secret
            // @ 人配置（目前只有钉钉群机器人支持）：页面没带这几个字段时沿用旧渠道的值，
            // 免得用旧版页面保存一次就把已填的手机号清空。
            const atKeys = ['atMobiles', 'atUserIds', 'atAll']
            const hasAt = atKeys.some((k) => Object.prototype.hasOwnProperty.call(c, k))
            const at = faceAtConfig(hasAt ? c : (old || {}))
            if (at.mobiles.length) item.atMobiles = at.mobiles
            if (at.userIds.length) item.atUserIds = at.userIds
            if (at.atAll) item.atAll = true
            kept.push(item)
          }
          fn.channels = kept
        }
        fresh.faceNotify = fn
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(fresh, null, 2))
        cfg.faceNotify = fn
        // 立即重算并回显，前端不用再请求一次
        log('faceNotify 已更新：' + (fn.channels || []).length + ' 个渠道，auto=' + (fn.auto === false ? 'off' : 'on'))
        // 间隔/开关可能变了，重启轮询让它立即生效（不用重启整个中继）
        startFaceAutoWatcher()
        return json(res, 200, { ok: true, channels: faceChannelsPublic(), notify: faceNotifyState() }, req)
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message }, req)
      }
    })
    return
  }

  if (url.pathname.startsWith('/face-img/')) {
    serveFaceImg(res, url.pathname.slice('/face-img/'.length))
    return
  }

  if (url.pathname === '/api/face/status') {
    // 探一下各账号 CDP 上有没有超星页面、弹窗在不在，供 face.html 3 秒轮询
    let detect = { found: false, noTarget: true, tried: [] }
    try {
      detect = await findFacePopupAny()
    } catch (e) {
      detect = { found: false, error: e.message, tried: [] }
    }
    const ports = faceCdpPorts()
    return json(res, 200, {
      ok: true,
      cdpPort: detect.port || ports[0],
      cdpPorts: ports,
      popupAccount: detect.account || '',
      busy: FACE_STATE.busy,
      popup: {
        found: !!detect.found,
        present: !!detect.present,
        expired: !!detect.expired,
        hidden: !!detect.hidden,
        refresh: detect.refresh || null,
        noTarget: !!detect.noTarget,
        visible: !!detect.visible,
        error: detect.error,
        tried: detect.tried || [],
      },
      last: FACE_STATE.last,
    delivery: {
      lastOk: FACE_DELIVERY.lastOk,
      lastFail: FACE_DELIVERY.lastFail,
      okCount: FACE_DELIVERY.okCount,
      failCount: FACE_DELIVERY.failCount,
    },
      // 两个发件箱（主 / 兜底）的配置状态：兜底没配好时不会报错，只是不会被用到
      mail: mailSlotsSnapshot(),
      // 局域网直连图（方案 B）：手机和电脑在同一个 WiFi 时按这个前缀取图，不经过任何图床
      imgBase: faceImgPort() ? 'http://' + (lanIPv4() || '127.0.0.1') + ':' + faceImgPort() + '/face-img/' : '',
      notify: faceNotifyState(),
      auto: {
        enabled: !(cfg.faceNotify && cfg.faceNotify.auto === false),
        intervalMs: Math.max(1000, Number(cfg.faceNotify?.autoIntervalMs) || 3000),
        running: Boolean(FACE_AUTO.timer),
        attempts: FACE_AUTO.attempts,
        delivered: FACE_AUTO.delivered,
        lastError: FACE_AUTO.lastError,
        lastKeyTs: FACE_AUTO.lastKeyTs || 0,
        lastByPort: FACE_AUTO.lastByPort,
        // 二维码失效自动刷新：开关、节流、次数、最近一次失败原因、按端口的点击节流状态
        refresh: {
          enabled: faceAutoCfg().autoRefresh,
          gapMs: faceAutoCfg().refreshGapMs,
          redeliverMax: faceAutoCfg().redeliverMax,
          repushEveryMs: faceAutoCfg().repushEveryMs,
          repushHardCap: faceAutoCfg().repushHardCap,
          repushAfterCap: FACE_AUTO.repushAfterCap,
          retryMax: faceAutoCfg().retryMax,
          retryGapMs: faceAutoCfg().retryGapMs,
          retriesByPort: FACE_AUTO.retries,
          holdUntilByPort: FACE_AUTO.holdUntil,
          count: FACE_AUTO.refreshes,
          lastAt: FACE_AUTO.lastRefreshAt || 0,
          lastError: FACE_AUTO.lastRefreshError,
          skippedDeliveries: FACE_AUTO.redeliverSkipped,
          byPort: FACE_AUTO.refreshByPort,
        },
      },
    }, req)
  }

  if (url.pathname === '/api/face/capture' && method === 'POST') {
    // 截取二维码 → 送达（imgbb → Server酱 → pushplus → monitor 告警）
    if (FACE_STATE.busy) return json(res, 409, { ok: false, error: '上一次截取还在进行中' }, req)
    FACE_STATE.busy = true
    const meta = { account: 'default', ts: Date.now() }
    // 允许前端显式指定账号（多个账号同时弹人脸时，避免送到错的人那里）
    const wantAccount = String(url.searchParams.get('account') || '').trim()
    try {
      // 逐个账号端口尝试取码：第一个取到二维码的端口胜出
      let cap = { found: false }
      const capTargets = faceCdpTargets()
      const capPorts = capTargets.map((t) => t.port)
      const capTried = []
      for (const t of capTargets) {
        const port = t.port
        if (wantAccount && t.account !== wantAccount) continue
        try {
          const c = await captureFaceQr(port)
          // 记下 noTarget：区分「这个端口上没有超星页面」和「有页面但页面里没弹窗」，
          // 否则错误文案会误导用户去查错方向。
          capTried.push({ port, account: t.account, found: !!c.found, noTarget: !!c.info?.noTarget, via: c.via, error: c.error, refreshed: !!c.refreshed, refreshError: (c.refresh && c.refresh.error) || '' })
          if (c.found && c.dataUrl) { cap = { ...c, port, account: t.account }; break }
          cap = { ...c, port, account: t.account }
        } catch (e) {
          capTried.push({ port, account: t.account, found: false, noTarget: false, error: String(e.message || e) })
          cap = { found: false, port, account: t.account, error: String(e.message || e) }
        }
      }
      // 关键：账号以「取到二维码的那个端口」为准，不再硬编码 default，
      // 否则 accB 的码会被发给主账号的渠道。
      meta.account = (cap && cap.account) || 'default'
      if (!cap.found || !cap.dataUrl) {
        if (!capTried.length) {
          const detail = wantAccount
            ? `没有找到账号「${wantAccount}」（accounts.json 里没有这个 id 或它没配 cdpPort）`
            : '没有可探测的 CDP 端口（accounts.json 里没有任何账号配了 cdpPort）'
          FACE_STATE.last = { ts: Date.now(), tsLocal: isoLocal(), account: meta.account, via: 'none', delivered: false, deliverResult: null, error: detail }
          return json(res, 200, { ok: false, error: detail, cdpPorts: capPorts, tried: capTried }, req)
        }
        const perPort = capTried.map((t) => t.port + ':' + (t.error ? t.error : (t.noTarget ? '无超星页面' : '无弹窗'))).join('；')
        const allNoTarget = capTried.length > 0 && capTried.every((t) => !t.found && (t.noTarget || t.error))
        const baseDetail = allNoTarget
          ? `CDP ${capPorts.join(' / ')} 上都没有可用的超星页面（${perPort}）`
          : (cap.error
            ? `人脸二维码抓取失败（${perPort}）`
            : `已连上超星页面，但页面上没有检测到人脸二维码弹窗 #fcqrimg（${perPort}）`)
        // 二维码过期时中继会先替人点「刷新」；点不动的原因要一起回出来，否则只剩「抓取失败」四个字没法查。
        const refreshNote = capTried.map((t) => t.refreshError).filter(Boolean)
        const detail = refreshNote.length ? baseDetail + '；自动刷新失败：' + refreshNote.join('；') : baseDetail
        log('face capture 未取到：' + detail)
        FACE_STATE.last = { ts: Date.now(), tsLocal: isoLocal(), account: meta.account, via: 'none', delivered: false, deliverResult: null, error: detail }
        return json(res, 200, { ok: false, error: detail, cdpPorts: capPorts, tried: capTried }, req)
      }
      // 手动取码也一样带上「此刻」的视频进度，邮件里人和码能对上位置。
      meta.progress = cap.progress || null
      meta.courseId = String((meta.progress && meta.progress.courseId) || '')
        || (cap.info && cap.info.pageUrl ? (String(cap.info.pageUrl).match(/courseId=(\d+)/) || [])[1] || '' : '')
      const png = dataUrlToBuffer(cap.dataUrl)
      const deliver = png ? await sendFaceQR(png, meta) : { ok: false, via: 'none', latencyMs: 0, detail: 'data URL 解码失败' }
      FACE_STATE.last = {
        ts: Date.now(), tsLocal: isoLocal(), account: meta.account,
        via: cap.via, delivered: deliver.ok, deliverResult: deliver,
        popup: cap.info, progress: meta.progress, refreshed: Boolean(cap.refreshed),
      }
      log(`face capture via=${cap.via} dataUrl=${cap.dataUrl.length}字${cap.refreshed ? '（已自动刷新二维码）' : ''} 送达=${deliver.ok ? deliver.via : deliver.detail}`)
      return json(res, 200, {
        ok: true,
        via: cap.via,
        dataUrl: cap.dataUrl,
        refreshed: Boolean(cap.refreshed),
        refresh: cap.refresh || null,
        delivered: deliver.ok,
        deliver: deliver,
        info: cap.info,
        progress: cap.progress || null,
      }, req)
    } catch (e) {
      log('face capture error: ' + e.message)
      FACE_STATE.last = { ts: Date.now(), tsLocal: isoLocal(), account: meta.account, via: 'none', delivered: false, deliverResult: null, error: e.message }
      return json(res, 500, { ok: false, error: e.message }, req)
    } finally {
      FACE_STATE.busy = false
    }
  }

  if (url.pathname === '/face.html' || url.pathname === '/face') {
    // 管理页读包目录下的 face.html（零依赖，和 /missed /fix 一样的内联风格但独立成文件）
    try {
      const buf = fs.readFileSync(path.join(here, 'face.html'))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(buf)
    } catch (e) {
      return json(res, 404, { ok: false, error: 'face.html 不在包目录下：' + e.message }, req)
    }
  }

  if (url.pathname === '/vision' && method !== 'POST') {
    return json(res, 200, {
      ok: true,
      hint: '这个地址只接受 POST：{ image: "data:image/png;base64,..." }，会返回 { text }',
      visionModel: getVisionCapability().model,
    }, req)
  }

  if (url.pathname === '/vision' && method === 'POST') {
    if (denyBySecurity(req, res)) return
    if (SECURITY.allowImages === false) {
      return json(res, 200, { ok: false, error: 'images disabled by security.allowImages' }, req)
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', async () => {
      const started = Date.now()
      let b = null
      try {
        b = JSON.parse(raw || '{}')
      } catch {
        return json(res, 400, { ok: false, error: 'invalid json' }, req)
      }
      try {
        const img = String(b.image || '')
        if (!img.startsWith('data:image/')) {
          return json(res, 400, { ok: false, error: 'image 要是 data:image/... 的 base64' }, req)
        }
        const vc = getVisionCapability()
        if (!vc.enabled) {
          return json(res, 200, { ok: false, visionEnabled: false, error: vc.reason }, req)
        }
        const prov = activeProvider()
        const model = vc.model
        const prompt = String(b.prompt || '把图里的题目文字和所有选项原样读出来，保留题号与换行；不要答题、不要解释。')
        const payload = {
          model,
          messages: [{
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: img } },
              { type: 'text', text: prompt },
            ],
          }],
          max_tokens: 1600,
        }
        const up = await fetch(new URL(chatUrlOf(prov.baseUrl)), {
          method: 'POST',
          headers: { authorization: 'Bearer ' + prov.apiKey, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(40000),
        })
        const text0 = await up.text()
        let body = {}
        try { body = JSON.parse(text0) } catch {}
        if (up.status !== 200) {
          const em = (body && body.error && body.error.message) || text0.slice(0, 120)
          const hint = /model/i.test(em)
            ? '这个接口没有该视觉模型：看 /health 的 visionModel/visionEnabled，或换成支持图片输入的模型（DeepSeek 官方：deepseek-flash；千问：qwen3-vl-plus）'
            : ''
          log('vision failed: ' + up.status + ' ' + em)
          return json(res, 200, { ok: false, status: up.status, error: ('HTTP ' + up.status + ' ' + em).slice(0, 180), hint, model }, req)
        }
        const msg = (body.choices && body.choices[0] && body.choices[0].message) || {}
        const text = String(msg.content || '').trim()
        log(`vision ${model} ${Date.now() - started}ms -> ${text.slice(0, 40).replace(/\n/g, ' ')}`)
        return json(res, 200, { ok: !!text, text, model, ms: Date.now() - started }, req)
      } catch (e) {
        log('vision error: ' + e.message)
        return json(res, 200, { ok: false, error: String(e.message).slice(0, 180) }, req)
      }
    })
    return
  }

  if (url.pathname === '/fix') {
    if (method === 'POST') {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        try {
          const b = JSON.parse(raw || '{}')
          const t = String(b.title || '').trim()
          const a = String(b.answer || '').trim()
          if (!t || !a) return json(res, 400, { ok: false, error: { message: '题目和答案都要填' } }, req)
          cachePut(t, a, 'fix', '', true)
          log(`fix: ${t.slice(0, 24)} -> ${a}`)
          return json(res, 200, { ok: true, title: t, answer: a }, req)
        } catch (e) {
          return json(res, 400, { ok: false, error: { message: e.message } }, req)
        }
      })
      return
    }
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>错题纠正 · 鱼鱼中继</title>
<style>
body{font:14px/1.6 system-ui,"Microsoft YaHei";margin:0;background:#f6f7f9;color:#1f2328}
header{background:#111827;color:#fff;padding:14px 20px}
main{max-width:860px;margin:18px auto;padding:0 16px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px 16px;margin-bottom:14px}
textarea,input{width:100%;box-sizing:border-box;font:inherit;padding:8px;border:1px solid #d0d7de;border-radius:8px}
button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #2563eb;background:#2563eb;color:#fff;cursor:pointer}
.hint{color:#6b7280;font-size:12.5px}
code{background:#f3f4f6;padding:1px 5px;border-radius:4px}
</style></head><body>
<header><b>错题纠正</b> <span style="opacity:.75;font-size:13px">把题目和正确答案写进来，以后同一题就用这个答案</span></header>
<main>
<div class="card">
  <div class="hint" style="margin-bottom:8px">题目（粘题干即可，和 OCS 发过来的文字一致最好）</div>
  <textarea id="t" rows="3" placeholder="例：价值网络所具有的特质包括"></textarea>
  <div class="hint" style="margin:10px 0 8px">正确答案</div>
  <input id="a" placeholder="例：以顾客价值为中心|优势互补|合作竞争|动态性">
  <div style="margin-top:12px"><button onclick="save()">保存到本地题库</button> <span id="msg" class="hint"></span></div>
</div>
<div class="card">
  <div class="hint" style="margin-bottom:8px">最近答过的题（点一行填入题目）</div>
  <div id="recent" class="hint">加载中…</div>
</div>
</main>
<script>
function escHtml(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
async function save(){
  const t=document.getElementById('t').value.trim();
  const a=document.getElementById('a').value.trim();
  const msg=document.getElementById('msg');
  if(!t||!a){ msg.textContent='题目和答案都要填'; return }
  const r=await fetch('/fix',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:t,answer:a})});
  const j=await r.json();
  msg.textContent = j.ok ? '已保存（0 秒生效，不用重启）' : ('失败：'+(j.error&&j.error.message||''));
}
function escHtml(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
async function load(){
  try{
    const d=await (await fetch('/debug/last')).json();
    const items=(d.items||[]).slice().reverse().slice(0,15);
    if(!items.length){ document.getElementById('recent').textContent='还没有记录'; return }
    document.getElementById('recent').innerHTML = items.map(it=>
      '<div style="padding:4px 0;cursor:pointer" data-t="'+encodeURIComponent(it.title||'')+'">'+
      (it.answer?('<code>'+escHtml(it.answer)+'</code> '):'')+escHtml(it.title||'')+'</div>').join('');
    document.querySelectorAll('#recent div[data-t]').forEach(el=>{
      el.onclick=()=>{ document.getElementById('t').value=decodeURIComponent(el.dataset.t); }
    });
  }catch(e){}
}
load();
</script></body></html>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(html)
  }

  if (url.pathname === '/ask' || url.pathname === '/ask/') {
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>答题页 · OCS AI 中继</title>
<style>
body{font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif;margin:0;background:#f6f7f9;color:#1f2328}
header{background:#111827;color:#fff;padding:14px 20px}
main{max-width:760px;margin:18px auto;padding:0 16px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:16px 18px;margin-bottom:14px}
label{display:block;font-size:13px;color:#6b7280;margin:10px 0 4px}
textarea,input,select{width:100%;box-sizing:border-box;font:inherit;padding:8px 10px;border:1px solid #d0d7de;border-radius:8px;background:#fff}
textarea{min-height:72px;resize:vertical}
.row{display:flex;gap:10px}
.row>div{flex:1}
button{font:inherit;padding:9px 18px;border-radius:9px;border:0;background:#2563eb;color:#fff;cursor:pointer}
button.ghost{background:#fff;color:#374151;border:1px solid #d0d7de}
#out{margin-top:12px;font-size:22px;font-weight:700;color:#047857;word-break:break-all}
.meta{color:#6b7280;font-size:12px;margin-top:6px}
.hint{color:#6b7280;font-size:12px}
</style></head><body>
<header><b>答题页</b> <span style="opacity:.75;font-size:13px">粘题目 → 出答案，不依赖 OCS 面板</span></header>
<main>
<div class="card">
  <label>题目（题干）</label>
  <textarea id="title" placeholder="把题目粘进来，例如：U/C矩阵是用来进行（ ）的方法"></textarea>
  <label>选项（每行一个，没有选项就留空）</label>
  <textarea id="options" placeholder="A. 系统规划&#10;B. 系统分析&#10;C. 系统设计&#10;D. 系统实施"></textarea>
  <div class="row">
    <div>
      <label>题型</label>
      <select id="type">
        <option value="single">单选题</option>
        <option value="multiple">多选题</option>
        <option value="judgement">判断题</option>
        <option value="completion">填空题</option>
      </select>
    </div>
    <div style="display:flex;align-items:flex-end;gap:8px">
      <button onclick="ask()">出答案</button>
      <button class="ghost" onclick="reset()">清空</button>
    </div>
  </div>
  <div id="out"></div>
  <div class="meta" id="meta"></div>
  <div id="items" style="margin-top:10px;font-size:13px"></div>
  <div class="hint" style="margin-top:10px">填空多个空用 | 自动分开；Ctrl+Enter 也能提交。</div>
  <div style="margin-top:8px"><button class="ghost" onclick="copyAns()">复制答案</button></div>
</div>
<div class="card"><div class="hint">最近答过的题（点一行回填）</div><div id="recent" style="margin-top:8px"></div></div>
</main>
<script>
let last = '';
async function ask(){
  const t = document.getElementById('title').value.trim();
  if(!t){ document.getElementById('out').textContent = '先粘题目'; return; }
  document.getElementById('out').textContent = '…';
  document.getElementById('meta').textContent = '';
  const t0 = Date.now();
  try{
    const r = await fetch('/answer', {method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ title: t, options: document.getElementById('options').value.trim(), type: document.getElementById('type').value, blanks: Number(document.getElementById('blanks').value) || 0 })});
    const j = await r.json();
    last = j.answer || '';
    document.getElementById('out').textContent = last || '(空)';
    // 多空答案：逐项列出，方便一个一个复制
    const items = String(last || '').split('|').map(x => x.trim()).filter(Boolean);
    const box = document.getElementById('items');
    if (box) {
      box.innerHTML = items.length > 1
        ? items.map((v, i) => '<div style="display:flex;gap:8px;align-items:center;padding:3px 0">' +
            '<span style="color:#6b7280;min-width:26px">第' + (i + 1) + '空</span>' +
            '<code style="background:#f3f4f6;padding:2px 6px;border-radius:5px">' + v + '</code>' +
            '<button data-v="' + encodeURIComponent(v) + '" style="padding:2px 8px;border-radius:6px;border:1px solid #d0d7de;background:#fff;cursor:pointer">复制</button>' +
            '</div>').join('')
        : '';
      box.querySelectorAll('button[data-v]').forEach(b => {
        b.onclick = () => { try { navigator.clipboard.writeText(decodeURIComponent(b.dataset.v)) } catch (e) {} };
      });
    }
    document.getElementById('meta').textContent = '用时 ' + (Date.now()-t0) + 'ms · 模型 ' + (j.model||'-') + (j.cached?' · 缓存命中':'') + (j.error?(' · '+j.error):'');
    const blanksVal = Number(document.getElementById('blanks').value) || 0;
    if (blanksVal > 0) {
      fetch('/blanks', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ title: t, blanks: blanksVal }) }).catch(()=>{});
    }
  }catch(e){ document.getElementById('out').textContent = '失败：' + e.message; }
  load();
}
function reset(){ for(const id of ['title','options']) document.getElementById(id).value=''; document.getElementById('out').textContent=''; document.getElementById('meta').textContent=''; }
function copyAns(){ if(last) navigator.clipboard.writeText(last); }
function escHtml(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
async function load(){
  try{
    const d = await (await fetch('/debug/last')).json();
    const items = (d.items||[]).slice().reverse().slice(0,8);
    document.getElementById('recent').innerHTML = items.map((it,i)=>
      '<div style="padding:6px 0;border-bottom:1px solid #eef0f3;cursor:pointer" data-i="'+i+'"><span style="color:#6b7280;font-size:12px">'+it.type+'</span> '+(it.title||'').slice(0,34)+' <b style="color:#047857">'+(it.answer||'')+'</b></div>').join('');
    document.querySelectorAll('#recent div[data-i]').forEach(el=>{
      el.onclick = ()=>{ const it = items[Number(el.dataset.i)]; document.getElementById('title').value = it.title||''; document.getElementById('type').value = it.type||'single'; };
    });
  }catch(e){}
}
load();
// 预填：/ask?q=题干&type=completion
try {
  const sp = new URLSearchParams(location.search);
  const qq = sp.get('q');
  if (qq) {
    document.getElementById('title').value = decodeURIComponent(qq);
    const ty = sp.get('type');
    if (ty) document.getElementById('type').value = ty;
    setTimeout(ask, 300);
  }
} catch (e) {}
document.addEventListener('keydown', e=>{ if((e.ctrlKey||e.metaKey)&&e.key==='Enter') ask(); });
</script></body></html>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(html)
  }

  if (url.pathname === '/debug' || url.pathname === '/debug/') {
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>OCS AI 答题中继 · 自检页</title>
<style>
body{font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;margin:24px;background:#f6f7f9;color:#1f2328}
h1{font-size:18px;margin:0 0 4px}
.muted{color:#6b7280;font-size:12px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px;margin:14px 0}
.kv{display:grid;grid-template-columns:130px 1fr;gap:6px 12px}
.ok{color:#047857;font-weight:600}.bad{color:#b91c1c;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{border-bottom:1px solid #eef0f3;padding:6px 8px;text-align:left;vertical-align:top}
th{color:#6b7280;font-weight:500}
code{background:#f3f4f6;padding:1px 5px;border-radius:4px}
button{font:inherit;padding:6px 14px;border-radius:8px;border:1px solid #d0d7de;background:#fff;cursor:pointer}
button:hover{background:#f3f4f6}
.warn{background:#fffbeb;border-color:#fde68a}
</style></head><body>
<h1>OCS AI 答题中继 · 自检页</h1>
<div class="muted">这个页面不用开 F12，不会触发超星的反调试。每 5 秒自动刷新。 答错了？去 <a href="/fix">错题纠正</a> 改掉。<a href="/missed">漏题清单</a></div>

<div class="card" id="health">加载中…</div>
<div class="card"><button onclick="testAsk()">发一道测试题</button>
  <span class="muted" id="testResult"></span></div>
<div class="card"><div style="margin-bottom:8px">最近答题记录（最多 20 条）</div>
  <div id="recent" class="muted">加载中…</div></div>

<script>
function escHtml(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
async function load(){
  try{
    const h = await (await fetch('/health')).json();
    const warn = (h.warnings||[]);
    document.getElementById('health').innerHTML =
      '<div class="kv">'+
      '<div>运行状态</div><div class="'+(h.ok?'ok':'bad')+'">'+(h.ok?'正常':'异常')+'</div>'+
      '<div>版本</div><div><code>'+(h.version||'未知')+'</code></div>'+
      '<div>Key</div><div>'+(h.keyConfigured?'<span class="ok">已配置</span>':'<span class="bad">缺失</span>')+'</div>'+
      '<div>上游</div><div>'+h.upstream+'</div>'+
      '<div>模型</div><div>'+h.model+'</div>'+
      '</div>'+
      (warn.length?'<div style="margin-top:10px" class="card warn"><b>配置提醒</b><ul>'+
        warn.map(w=>'<li>'+w+'</li>').join('')+'</ul></div>':'');
  }catch(e){
    document.getElementById('health').innerHTML='<span class="bad">连不上中继：'+e.message+'</span>';
  }
  try{
    const d = await (await fetch('/debug/last')).json();
    const items = (d.items||[]).slice().reverse();
    if(!items.length){ document.getElementById('recent').textContent='还没有记录——让它答一道题就会出现。'; return; }
    const empties = items.filter(it=>!it.answer).length;
    const errs = items.filter(it=>it.error).length;
    const lastErr = (items.find(it=>it.error)||{}).error || '';
    let banner = '';
    if(empties === items.length && items.length > 0){
      banner = '<div class="card warn" style="border-color:#fca5a5;background:#fef2f2">'+
        '<b class="bad">最近 '+items.length+' 题全部没拿到答案</b>'+
        (lastErr?('<div style="margin-top:6px">最近一次错误：<code>'+escHtml(lastErr)+'</code></div>'):'')+
        '<div style="margin-top:6px;color:#6b7280">常见原因：Key 无效/余额为 0（401）、网络连不上上游、模型名不对。'+
        '到 platform.deepseek.com 看余额，或把这条错误发群里。</div></div>';
    }
    let rows = items.map(it=>'<tr><td>'+it.at.replace('T',' ').slice(0,19)+'</td><td>'+it.type+
      '</td><td>'+escHtml((it.title||'').slice(0,40))+'</td><td><code>'+escHtml(it.answer||'(空)')+
      '</code></td><td style="color:#b91c1c">'+escHtml(it.error||'')+
      '</td><td>'+(it.blanks??'-')+'</td><td>'+(it.parts??'-')+'</td><td>'+it.ms+'ms</td></tr>').join('');
    document.getElementById('recent').innerHTML =
      '<div class="muted" style="margin-bottom:6px">共 '+items.length+' 条：有答案 '+(items.length-empties)+'，空 '+empties+'，带错误 '+errs+'</div>'+
      '<table><tr><th>时间</th><th>题型</th><th>题目</th><th>答案</th><th>错误</th><th>空数</th><th>段数</th><th>耗时</th></tr>'+rows+'</table>'+banner;
  }catch(e){ document.getElementById('recent').textContent='读取记录失败：'+e.message; }
}
async function testAsk(){
  const el = document.getElementById('testResult');
  el.textContent=' 请求中…';
  try{
    const r = await fetch('/answer',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({title:'1 字节等于多少位？',options:'A. 4\\nB. 8\\nC. 16\\nD. 32',type:'single'})});
    const j = await r.json();
    el.textContent = ' 返回：'+(j.answer||'(空)')+(j.error?('  '+j.error):'');
  }catch(e){ el.textContent=' 失败：'+e.message; }
  load();
}
load(); setInterval(load, 5000);
</script></body></html>`
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    return res.end(html)
  }

  if (url.pathname === '/debug/last') {
    const all = url.searchParams.get('all') === '1'
    const items = all ? RECENT : RECENT.slice(-20)
    return json(res, 200, { count: items.length, items }, req)
  }

  if (url.pathname === '/answer' && (method === 'GET' || method === 'HEAD')) {
    return json(res, 200, {
      ok: true,
      version: VERSION,
      hint: '这个地址只接受 POST；GET 只用于探活。题库里请填 http://127.0.0.1:<端口>/answer',
    }, req)
  }

  if (url.pathname === '/answer' && method === 'POST') {

    let q
    try {
      q = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    } catch {
      return json(res, 400, { question: '', answer: '', error: 'invalid json' }, req)
    }
    const title = String(q.title ?? '').trim()
    const options = String(q.options ?? '').trim()
    // 缺失/未知题型不再默认当单选：旧实现 q.type ?? 'single' 会把没上报题型的题
    // 全部按单选提示，容易诱导模型只回一个字母（多选尤其吃亏）。
    const type = String(q.type ?? 'unknown').trim()
    const blanksHint = Number(q.blanks) || 0
    // 账号归属：请求体 account > ?account= > x-ocs-account 头；都不给 = default（旧行为）
    const account = String(q.account || url.searchParams.get('account') || req.headers['x-ocs-account'] || '').trim() || 'default'

    // 本地缓存命中：直接返回（0 秒、不花钱）
    if (title) {
      let hit = cacheGet(title, type, options)
      if ((type === 'sort' || type === '排序') && hit) hit = ''   // 排序题不走缓存，答案和顺序相关
      // 判断题缓存：按当前页面选项写法映射（对/正确/√/是）
      if (hit && (type === 'judgement' || type === '判断')) {
        hit = mapJudgementToOptions(String(hit).trim() === '错' ? '错' : '对', options)
      }
      if (hit && ['completion', '填空'].includes(type) && !hit.includes('|')) {
        const LISTY0 = /主要内容|要素|步骤|等级|分别|包括|组成|构成|有哪些|哪几|几个方面|类型|阶段/
        if (LISTY0.test(title) && hit.length >= 8) hit = ''   // 旧缓存是粘在一起的，重新问
      }
      if (hit && ['completion', '填空'].includes(type)) {
        const sep = String(cfg.fillSeparator || '|')
        let parts = String(hit).split(/[、,，;；\/|]+/u).map((x) => x.trim()).filter(Boolean)
        const blanksN = (String(title).match(/_{2,}|（\s*）|\(\s*\)/g) || []).length
        if (blanksN >= 2 && parts.length < blanksN && /\s/.test(String(hit).trim())) {
          const bySpace = String(hit).trim().split(/\s+/).filter(Boolean)
          if (bySpace.length >= 2) parts = bySpace
        }
        const markerCount0 = (String(title).match(/（\s*）|\(\s*\)|_{2,}/g) || []).length
        const remembered0 = blankLookup(title)
        const want0 = blanksHint > 0
          ? blanksHint
          : (remembered0 > 0 ? remembered0
            : (markerCount0 >= 2 ? markerCount0 : (Number(cfg.fillBlanks) || 0)))
        if (want0 > 0 && parts.length > 0) {
          if (parts.length > want0) {
            parts = parts.slice(0, want0 - 1).concat([parts.slice(want0 - 1).join(' ')])
          } else if (parts.length < want0) {
            while (parts.length < want0) parts.push('')
          }
        }
        if (parts.length > 1) hit = parts.join(sep)
      }
      if (hit) {
        cacheHits++
        log(`answer ${type} 200 0ms [cache] q="${title.slice(0, 24)}" -> ${hit}`)
        RECENT.push({
          at: new Date().toISOString(), type, title: title.slice(0, 120), options: '',
          answer: hit, blanks: 0, parts: 0, model: 'cache', status: 200, ms: 0,
        })
        if (RECENT.length > 200) RECENT.shift()
        return json(res, 200, { question: title, answer: hit, model: 'cache', cached: true }, req)
      }
      // 先问外部题库（免费题库）
      if (!hit && !cfg.cacheOnly) {
        const ext = await askExternalBank(title, options, type)
        if (ext) {
          let ans = ext
          if (['completion', '填空'].includes(type)) {
            const parts0 = String(ans).split(/[、,，;；\/|]+/u).map((x) => x.trim()).filter(Boolean)
            if (parts0.length > 1) ans = parts0.join(String(cfg.fillSeparator || '|'))
          }
          if (cfg.useCache === true) cachePut(title, ans, type, options, true)
          log(`answer ${type} 200 0ms [bank] q="${title.slice(0, 24)}" -> ${ans}`)
          RECENT.push({ at: new Date().toISOString(), type, title: title.slice(0, 120), options: '', answer: ans, blanks: 0, parts: 0, model: 'bank', status: 200, ms: 0 })
          if (RECENT.length > 200) RECENT.shift()
          return json(res, 200, { question: title, answer: ans, model: 'bank', cached: false }, req)
        }
      }

      if (cfg.cacheOnly) {
        log(`answer ${type} 200 0ms [cacheOnly] 未命中 → 空答案`)
        return json(res, 200, { question: title, answer: '', model: 'cache', cached: false, error: 'cacheOnly: 本地没有这道题' }, req)
      }
    }
    if (!title) return json(res, 200, { question: '', answer: '', error: 'empty title' }, req)
    // 配了 providers 但没顶层 apiKey 时，只要「当前生效的那家」有 key 就算配好了（旧代码在这里会误判成没配）
    const answerProv = activeProvider(RUNTIME.provider)
    if (!answerProv.apiKey) {
      return json(res, 500, { question: title, answer: '', error: 'relay 没配 apiKey（供应商「' + answerProv.name + '」也没填密钥）' }, req)
    }

    if (denyBySecurity(req, res)) return

    // 只有这几种题型才要字母；填空题 / 未知题型（无选项）要原文
    // 选项字母集合：OCS 传给题库的 options 是「纯文本换行拼接」，没有 A. 前缀，
    // 旧正则（只认 A. 前缀）会恒判 false → 恒走难题分支。这里两种写法都认。
    const optionsSet = optionLetters(options)
    const hasOptions = optionsSet.size >= 2
    const letterTypes = ['single', 'multiple', 'judgement', '单选', '多选', '判断']
    const isJudgement = type === 'judgement' || type === '判断'
    const isSort = type === 'sort' || type === '排序'
    const wantsLetter = !isSort && !isJudgement && (letterTypes.includes(type) || (type !== 'completion' && hasOptions))
    const sys =
      '你是答题助手，只输出答案本身。禁止解释、禁止标点、禁止"答案："之类的前缀。\n' +
      '单选题：只输出一个选项字母，如 A。\n' +
      '多选题：**逐项独立判断**每个选项是否成立，只勾选确定正确的，不要因为"相关/有一点影响"就选；' +
      '把正确选项的字母按顺序连写，如 ABD。\n' +
      (cfg.judgementStyle === 'letter'
        ? '判断题：对就输出 A，错就输出 B。\n'
        : '判断题：对就输出「对」，错就输出「错」，不要输出字母。\n') +
      '排序题：按题目要求的正确顺序输出选项字母，用 | 分隔，例如 C|D|A|B|E，不要解释。\n' +
      '填空题：只输出要填的内容原文。**如果答案包含多项**（题目问“主要内容/要素/步骤/等级/分别/包括/组成”等），' +
      '把每一项用 | 分开、按题目顺序、最多 6 项；只有一项时直接输出，不要加 |。\n' +
      '遇到"不属于/不是/错误的是"这类否定问法，仍然只输出正确选项的字母。\\n' +
      '多选题里如果四个选项看起来都对，通常意味着有一项只是"相关但不确定"——再检查一遍再决定。'
    // 联网搜索（可选）：把题面搜一下，摘要作为参考
    let webCtx = ''
    if (String(cfg.webSearch && cfg.webSearch.enabled) === 'true' || (cfg.webSearch && cfg.webSearch.enabled === true)) {
      try { webCtx = await searchContext(title) } catch {}
    }

    const baseMsg =
      `题型：${type}\n题目：${title}\n` + (options ? `选项：\n${options}\n` : '') +
      (webCtx ? `\n参考搜索结果（网上的说法，可能不准确，仅作判断参考）：\n${webCtx}\n` : '') +
      '\n请按规则只输出答案。'

    // ── 分级：difficulty.enabled=false 时与旧版完全一致（全 answerModel + cfg.maxTokens）──
    const tier = classifyDifficulty({ type, title, options, images: q.images, allowImages: answerProv.vision === true })
    const precision = cfg.precision !== false
    // 模型目录跟着「当前生效的供应商」走：选了别家就用别家的 easy/hard。
    // 绝不能在选了别家时回退到全局 cfg.hardModel —— 那个模型名发到别家 baseUrl 上直接 400。
    const hardModel = String(answerProv.hard || '')
    const mainModel = answerProv.easy
    let tierHard = false
    const tierReasons = tier.reasons.slice()
    const mode = RUNTIME.mode
    // 图片题不能进 pro（DeepSeek 只有 flash 支持图片输入）：手动选「准」时也要把它压回去，
    // 否则等于把图丢掉、又慢又贵还更不准。
    const imagesPresent = Boolean(q.images && String(q.images).trim())
    // 图片题能不能升级到强模型：只有这家显式写了 vision=true 才允许。
    // 否则升级＝把图丢掉、又慢又贵还更不准（DeepSeek 的 pro 就没有图片输入）。
    const visionOk = !imagesPresent || answerProv.vision === true
    if (tieringOn()) {
      // 浮窗手动档优先于自动判定：easy 强行压在快模型上，hard 强行推到强模型上
      if (mode === 'easy') {
        tierHard = false
        if (tier.hard) tierReasons.push('mode:easy')
      } else if (mode === 'hard' && hardModel && visionOk) {
        tierHard = precision
        if (!tier.hard) tierReasons.push('mode:hard')
      } else if (mode === 'hard' && !visionOk) {
        tierHard = false
        tierReasons.push('image:keep-flash')
      } else {
        tierHard = Boolean(tier.hard) && precision && Boolean(hardModel) && visionOk
        if (tier.hard && !hardModel) tierReasons.push('no-hard-model')
      }
      if (tierHard && budgetBlocked()) {
        tierHard = false
        tierReasons.push('budget')
        METRICS.budgetSkips++
      }
    }
    let model = tierHard ? hardModel : mainModel
    const baseMaxTokens = Number(cfg.maxTokens) || 2048
    const tokensFor = (hard) => {
      if (!tieringOn()) return baseMaxTokens
      return hard ? (Number(DIFF.hardMaxTokens) || 4096) : (Number(DIFF.easyMaxTokens) || 1024)
    }
    let maxTok = tokensFor(tierHard)
    // 硬题型用 max 力度会跑到 50 秒以上（思考 token 吃光额度直接返回空），默认压到 high
    const effortOverride = {}
    if (tierHard && !cfg.allowSlow) effortOverride[hardModel] = 'high'

    const started = Date.now()
    // useModel 必须优先：旧代码写成 prov.model || useModel，而 activeProvider() 的 model
    // 永远非空（answerModel 兜底），所以「难题换模型」从来没生效过。
    const askOnce = async (sysMsg, userMsg, temperature, useModel, maxTokens) => {
      const prov = activeProvider(RUNTIME.provider)
      const isDeepSeek = /deepseek/i.test(prov.baseUrl)
      const wantModel = String(useModel || prov.model || '')
      const wantMax = Number(maxTokens) || maxTok
      const payload = {
        model: wantModel,
        messages: [
          { role: 'system', content: sysMsg },
          { role: 'user', content: userMsg },
        ],
        max_tokens: wantMax,
      }
      // 思考模型的力度：flash/pro 都支持 low|high|max
      if (isDeepSeek) {
        const effort = String(effortOverride[useModel] || (cfg.reasoningEffort && cfg.reasoningEffort[useModel]) || cfg.reasoningEffortDefault || '')
        if (effort) payload.reasoning_effort = effort
      }
      payload.temperature = temperature
      // 同题并发去重：OCS 重试/多窗口会对同一题同时打进来，payload 一致就共用一次上游请求
      const sig = [wantModel, temperature, wantMax, sysMsg, userMsg].join('\u0000')
      if (INFLIGHT.has(sig)) {
        METRICS.dedupSaved++
        return { ...(await INFLIGHT.get(sig)), dedup: true }
      }
      const task = (async () => {
        // 上游超时：旧代码没设超时，上游卡住会一直挂着（OCS 侧 60s 先到，但 relay 线程不释放）
        const timeoutMs = Number(cfg.timeoutMs) || 45000
        const up = await fetch(new URL(chatUrlOf(prov.baseUrl)), {
          method: 'POST',
          headers: { authorization: `Bearer ${prov.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const body = await up.json()
        return { body, status: up.status, model: wantModel, maxTokens: wantMax, finish: body?.choices?.[0]?.finish_reason }
      })()
      INFLIGHT.set(sig, task)
      try {
        return await task
      } finally {
        INFLIGHT.delete(sig)
      }
    }
    // 双采样（可选，默认关）：判断题这类二选一题，两次不一致就交给强模型裁决
    const consensusWanted =
      Boolean(DIFF.enabled) &&
      Boolean(DIFF.consensus && DIFF.consensus.enabled) &&
      Array.isArray(DIFF.consensus && DIFF.consensus.types) &&
      DIFF.consensus.types.includes(type)

    // 答案里的字母是否都落在「本题实际选项」里（越界 = 幻觉，例如 4 个选项却回 ABCD+E）
    const letterOutOfRange = (a) => {
      if (!wantsLetter || !a) return false
      const s = String(a).toUpperCase().replace(/[^A-H]/g, '')
      return Boolean(s) && [...s].some((ch) => !optionsSet.has(ch))
    }
    try {
      // 双采样：只在 consensus.enabled 时多要一个样本，不一致交给强模型裁决
      const secondSample = consensusWanted
        ? askOnce(sys, baseMsg, 0.8, model, maxTok).catch(() => null)
        : null
      let { body, status } = await askOnce(sys, baseMsg, 0.2, model, maxTok)
      let parsed = parseAnswer(body.choices?.[0]?.message?.content, wantsLetter, options)
      let answer = parsed.answer
      let retried = false
      let usage = body.usage

      // 多选题只回一个字母：大多意味着漏选。追加一次「逐项判断」，
      // 新答案至少两项才采用；否则保持原答案（可能确实只有一项正确）。
      const isMultiType = type === 'multiple' || type === '多选'
      if (isMultiType && answer && optionsSet.size > 1 && String(answer).toUpperCase().replace(/[^A-H]/g, '').length < 2) {
        try {
          const multiSys = sys + '\n这是多选题：必须逐项独立判断每个选项；只输出确定正确的选项字母，按顺序连写。若确实只有一项正确，也至少输出该项；若没有把握，选出最可能的两个。只输出字母。'
          const again = await askOnce(multiSys, baseMsg, 0.2, model, maxTok)
          const pv = parseAnswer(again.body?.choices?.[0]?.message?.content, wantsLetter, options)
          if (pv.answer && String(pv.answer).toUpperCase().replace(/[^A-H]/g, '').length >= 2) {
            body = again.body
            status = again.status
            usage = again.body?.usage ?? usage
            parsed = pv
            answer = pv.answer
            retried = true
            tierReasons.push('multi-single-retry')
          }
        } catch {}
      }

      // 思考 token 吃光额度（finish_reason=length，content 为空）→ 提高额度重试一次
      // 旧代码改的是 cfg.maxTokens，而 payload 里 max_tokens 是写死的 2048 → 重试等于没提额度。
      if (!answer && body?.choices?.[0]?.finish_reason === 'length') {
        try {
          const bigger = tieringOn()
            ? Math.max(Number(DIFF.retryMaxTokens) || 8192, Number(DIFF.hardMaxTokens) || 4096)
            : Math.min(16384, Math.max(8192, baseMaxTokens * 2))
          const again = await askOnce(sys, baseMsg, 0.2, model, bigger)
          if (again.body?.choices?.[0]?.message?.content) {
            body = again.body
            status = again.status
            usage = body.usage ?? usage
            maxTok = bigger
            tierReasons.push('length-retry')
            parsed = parseAnswer(body.choices?.[0]?.message?.content, wantsLetter, options)
            answer = parsed.answer
            retried = true
          }
        } catch {}
      }

      // 双采样不一致：当成「不确定」，交给下面的升级分支
      if (secondSample) {
        try {
          const s = await secondSample
          const pv = parseAnswer(s?.body?.choices?.[0]?.message?.content, wantsLetter, options)
          if (pv.answer && answer && pv.answer !== answer) {
            answer = ''
            tierReasons.push('consensus-diff')
            retried = true
          }
        } catch {}
      }

      // 401/402 是 Key/余额问题，重试也没用，直接返回错误
      const retryable = status !== 401 && status !== 402 && status !== 400
      // 空答案 / 字母越界 → 升级一次（有 hardModel 就用强模型 + 大额度，否则同模型加强约束）
      // 字母越界只在分级开启时处理：关着的时候保持旧行为（照旧把答案交给脚本判）
      const invalidLetters = tieringOn() && letterOutOfRange(answer)
      if ((!answer || invalidLetters) && retryable && cfg.retryOnEmpty !== false) {
        retried = true
        if (!answer) tierReasons.push('empty')
        if (invalidLetters) tierReasons.push('bad-letters')
        const strictSys =
          sys + '\n重要：只允许输出答案本身，不得输出任何文字、解释或选项内容。' +
          (optionsSet.size ? '\n可选字母只有 ' + [...optionsSet].sort().join('') + '，不得输出其它字母。' : '')
        const strictMsg = baseMsg + '\n只输出答案。'
        // 图片题禁止升级到 pro：pro 不支持图片输入，升上去等于丢掉图，只会更慢更贵。
        const canUpgrade = Boolean(hardModel) && model !== hardModel && visionOk
        const nextModel = canUpgrade ? hardModel : model
        const nextMax = canUpgrade
          ? (Number(DIFF.hardMaxTokens) || 4096)
          : Math.max(maxTok, Number(DIFF.retryMaxTokens) || 8192)
        const second = await askOnce(strictSys, strictMsg, 0, nextModel, nextMax)
        maxTok = nextMax
        body = second.body
        status = second.status
        model = second.model
        usage = body.usage ?? usage
        parsed = parseAnswer(body.choices?.[0]?.message?.content, wantsLetter, options)
        answer = parsed.answer
        // 升级后仍然越界 → 宁可不答，也不把幻觉字母交给脚本
        if (letterOutOfRange(answer)) {
          answer = ''
          tierReasons.push('bad-letters-final')
        }
        if (canUpgrade) tierReasons.push('upgrade:' + nextModel)
      }

      // 多空填空被粘成一句话时，再问一次让模型拆成 | 形式
      const LISTY = /主要内容|要素|步骤|等级|分别|包括|组成|构成|有哪些|哪几|几个方面|类型|阶段/
      if (['completion', '填空'].includes(type) && answer && !String(answer).includes('|') && LISTY.test(title) && String(answer).length >= 8) {
        try {
          const splitSys = '你只做一件事：把给定的一段答案，按语义拆成若干项，用 | 连接，不解释、不加序号。'
          const splitMsg = `题目：${title}\n原答案：${answer}\n请输出拆好的形式，例如：项1|项2|项3`
          const rr = await askOnce(splitSys, splitMsg, 0, model)
          const raw2 = String(rr.body?.choices?.[0]?.message?.content || '').trim()
          if (raw2.includes('|')) {
            answer = raw2.split('|').map((x) => x.trim()).filter(Boolean).join('|')
            usage = rr.body?.usage ?? usage
          }
        } catch {}
      }

      // 填空题：把「、，；/」等分隔符统一成 fillSeparator（默认 |），OCS 按它分多个空
      if (['completion', '填空'].includes(type) && answer) {
        const sep = String(cfg.fillSeparator || '|')
        let parts = String(answer)
          .split(/[、,，;；\/|]+/u)
          .map((x) => x.trim())
          .filter(Boolean)
        // 题目里有几个空：____ / （ ） / ( )
        const blanks = (String(title).match(/_{2,}|（\s*）|\(\s*\)/g) || []).length
        // 空数≥2 但答案只有一段，且中间有空格 → 按空格拆（模型常用空格分隔）
        if (blanks >= 2 && parts.length < blanks && /\s/.test(String(answer).trim())) {
          const bySpace = String(answer).trim().split(/\s+/).filter(Boolean)
          if (bySpace.length >= 2) parts = bySpace
        }
        // 空数优先级：调用方给的 > 题面里的 （）/____ 数量 > 配置 fillBlanks
        const markerCount = (String(title).match(/（\s*）|\(\s*\)|_{2,}/g) || []).length
        const remembered = blankLookup(title)
        const want = blanksHint > 0
          ? blanksHint
          : (remembered > 0 ? remembered
            : (markerCount >= 2 ? markerCount : (Number(cfg.fillBlanks) || 0)))
        if (want > 0 && parts.length > 0) {
          if (parts.length > want) {
            // 多的合并到最后一段
            const head = parts.slice(0, want - 1)
            const tail = parts.slice(want - 1).join(' ')
            parts = head.concat([tail])
          } else if (parts.length < want) {
            // 少的用空位补齐（只填空串，不编造内容）
            while (parts.length < want) parts.push('')
          }
        }
        if (parts.length > 1) answer = parts.join(sep)
      }

      // 判断题：把 A/B 归一成 对/错（letter 模式则反过来）
      if (type === 'sort' || type === '排序') {
      const raw = String(answer || '').trim()
      let L = raw.toUpperCase().replace(/[^A-H]/g, '')
      if (!L) {
        // 模型给了中文项名：按选项文本映射回字母
        const optList = String(options || '')
          .split(/\r?\n/)
          .map((line) => {
            const m = line.match(/^\s*([A-H])[.、．)）]\s*(.+)$/)
            return m ? { letter: m[1], text: m[2].trim() } : null
          })
          .filter(Boolean)
        const parts = raw.split(/[|、,，;；\/\n]+/).map((x) => x.trim()).filter(Boolean)
        const mapped = []
        for (const part of parts) {
          const hit = optList.find((o) => o.text === part || o.text.includes(part) || part.includes(o.text))
          if (hit && !mapped.includes(hit.letter)) mapped.push(hit.letter)
        }
        L = mapped.join('')
      }
      answer = L ? L.split('').join('|') : raw
    }
    if (isJudgement) {
        const letter = String(answer || '').toUpperCase().replace(/[^AB]/g, '')
        const isTrue = /^(对|正确|True|T|√|是)$/iu.test(String(answer).trim())
        const isFalse = /^(错|错误|False|F|×|否)$/iu.test(String(answer).trim())
        if (cfg.judgementStyle === 'letter') {
          if (isTrue) answer = 'A'
          else if (isFalse) answer = 'B'
          else if (letter) answer = letter[0]
        } else {
          if (isTrue || letter === 'A') answer = '对'
          else if (isFalse || letter === 'B') answer = '错'
        }
      }
      if (isJudgement && answer) answer = mapJudgementToOptions(answer, options)

      // 复核（可选）：对难题再问一次，模型指出错误就采纳新答案
      let checked = false
      let changed = false
      const dcTypes = Array.isArray(cfg.doubleCheckTypes) ? cfg.doubleCheckTypes : ['completion', 'multiple']
      const firstCost = Date.now() - started
      const dcBudget = Number(cfg.doubleCheckBudgetMs) || 6000
      const dcAllowed = firstCost <= dcBudget
      if (cfg.doubleCheck && answer && dcTypes.includes(type) && !dcAllowed) {
        log(`check skipped (first answer took ${firstCost}ms > ${dcBudget}ms)`)
      }
      if (cfg.doubleCheck && answer && dcTypes.includes(type) && dcAllowed) {
        try {
          const verifySys =
            '你是复核员。用户会给你一道题、选项、以及另一个模型的答案。\n' +
            '如果那个答案正确，只输出：OK\n' +
            '如果错误或不完整，只输出你认为正确的答案（选择题只输出大写字母，填空题只输出答案原文，多个空用 | 分隔）。\n' +
            '不要解释。'
          const verifyMsg =
            `题型：${type}\n题目：${title}\n` + (options ? `选项：\n${options}\n` : '') +
            `待复核答案：${answer}\n请按规则输出。`
          const verify = await askOnce(verifySys, verifyMsg, 0, model)
          const raw = String(verify.body?.choices?.[0]?.message?.content || '').trim()
          const isOk = /^(ok|okay|正确|对|无误|没问题)[。.!！]?$/i.test(raw)
          if (raw && !isOk) {
            const parsed2 = parseAnswer(raw, wantsLetter, options)
            if (parsed2.answer && parsed2.answer !== answer) {
              answer = parsed2.answer
              changed = true
              usage = verify.body?.usage ?? usage
            }
          }
          checked = true
        } catch {}
      }

      // 投票：再问几次，取多数（只对选择/判断题，选准比快重要时开）
      const votes = Number(cfg.voteTimes) || 1
      if (votes >= 2 && answer && ['single', 'multiple', 'judgement', '判断'].includes(type)) {
        const tally = new Map()
        const add = (a) => { const k = String(a); tally.set(k, (tally.get(k) || 0) + 1) }
        add(answer)
        for (let i = 1; i < votes; i++) {
          try {
            const again = await askOnce(sys, baseMsg + '\n只输出答案。', 0.8, model)
            const rawV = String(again.body?.choices?.[0]?.message?.content || '')
            const pv = parseAnswer(rawV, wantsLetter, options)
            if (pv.answer) add(pv.answer)
            usage = again.body?.usage ?? usage
          } catch {}
        }
        let best = answer
        let bestN = 0
        for (const [k, n] of tally) if (n > bestN) { best = k; bestN = n }
        if (best !== answer) { log(`vote: ${answer} -> ${best} (${bestN}/${votes})`); answer = best }
      }

      if (answer) cachePut(title, answer, type, options)

      const yuan = estimate(usage, model, answerProv.source === 'provider' ? answerProv.name : '')
      // 指标：只在进程内累计，重启归零（/metrics 只读）
      const tierName = tieringOn() ? (tierHard ? 'hard' : 'easy') : 'off'
      bump(METRICS.byTier, tierName)
      bump(METRICS.byModel, model)
      bump(METRICS.byType, type)
      for (const rsn of tierReasons) bump(METRICS.escalateReasons, rsn)
      if (!answer) bump(METRICS.emptyByModel, model)
      METRICS.costYuan += yuan
      const acc = account || 'default'
      const accSlot = METRICS.byAccount[acc] || (METRICS.byAccount[acc] = { calls: 0, costYuan: 0 })
      accSlot.calls++; accSlot.costYuan += yuan
      log(
        `answer ${type} ${status} ${Date.now() - started}ms ~¥${yuan.toFixed(5)} [${model}]` +
          (answerProv.source === 'provider' ? ` [p:${answerProv.name}]` : '') +
          (tieringOn() ? ` [tier:${tierName}${mode !== 'auto' ? ':mode=' + mode : ''}${tierReasons.length ? ':' + tierReasons.join(',') : ''}]` : '') +
          (acc !== 'default' ? ` acc=${acc}` : '') +
          ` ${retried ? '[retry] ' : ''}${checked ? (changed ? '[check:改] ' : '[check:过] ') : ''}q="${title.slice(0, 24)}" -> ${answer || '(空)'}`,
      )
      // 实在没答案就蒙一个（单选取随机字母，多选随机 2 个，判断随机对/错）
      if (!answer && cfg.guessWhenEmpty) {
        const rnd = (n) => Math.floor(Math.random() * n)
        if (type === 'single') answer = 'ABCDEFGH'[rnd(4)]
        else if (type === 'judgement' || type === '判断') answer = Math.random() < 0.5 ? '对' : '错'
        else if (type === 'multiple') {
          const pool = ['A', 'B', 'C', 'D']
          const picked = pool.filter(() => Math.random() < 0.5)
          answer = (picked.length >= 2 ? picked : [pool[0], pool[1]]).join('')
        }
        if (answer) log(`guess -> ${answer}`)
      }

      const upstreamMsg = body && body.error && body.error.message ? String(body.error.message) : ''
      // 出错信息一律带上（即使蒙了一个答案），方便 /debug 排查
      const errText = upstreamMsg
        ? ('upstream ' + status + ': ' + upstreamMsg)
        : (answer ? undefined : ('upstream ' + status + ' 返回空答案'))
      RECENT.push({
        at: new Date().toISOString(),
        account: acc,
        type,
        title: title.slice(0, 120),
        options: String(options || '').slice(0, 400),
        answer: answer || '',
        error: errText || '',
        blanks: (String(title).match(/_{2,}|（\s*）|\(\s*\)/g) || []).length,
        parts: String(answer || '').split(/[|｜]/).filter(Boolean).length,
        model,
        status,
        checked,
        changed,
        ms: Date.now() - started,
      })
      if (RECENT.length > 200) RECENT.shift()

      return json(res, 200, {
        question: title,
        answer,
        model: body.model ?? model,
        error: errText,
        ...(tieringOn() ? { tier: tierHard ? 'hard' : 'easy', mode, tierReasons, maxTokens: maxTok } : {}),
        ...(answerProv.source === 'provider' ? { provider: answerProv.name } : {}),
      }, req)
    } catch (e) {
      log(`answer error ${e.message}`)
      // 网络/上游异常也回 200：OCS 只认 answer，200 才能把 error 带回去给人看
      return json(res, 200, { question: title, answer: '', error: 'request failed: ' + e.message }, req)
    }
  }

  const wantsModels = url.pathname === '/v1/models' || url.pathname === '/models'
  const wantsChat = url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions'

  if (!wantsChat && !wantsModels) {
    // 未知路径回 404（保留 hint，方便排查）；题库探活走 GET /answer，已是 200
    return json(res, 404, {
      error: { message: 'not found' },
      version: VERSION,
      hint: '答题请 POST /answer；OpenAI 兼容请用 /v1/chat/completions',
      path: url.pathname,
      method: method,
    }, req)
  }

  const auth = req.headers.authorization ?? ''
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
  const key = cfg.apiKey || bearer
  if (!key) {
    return json(res, 500, {
      error: {
        message: 'ocsp-relay 还没配置 API Key：编辑 config.json 里的 apiKey，或重启服务前设置环境变量 DEEPSEEK_API_KEY',
        type: 'relay_no_key',
      },
    }, req)
  }

  const target = new URL(cfg.upstream)
  target.pathname = (wantsChat ? '/v1/chat/completions' : '/v1/models')

  const started = Date.now()
  let payload = null
  if (wantsChat) {
    try {
      payload = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    } catch {
      return json(res, 400, { error: { message: 'invalid json body' } }, req)
    }
    if (!payload.model) payload.model = cfg.defaultModel
  }

  try {
    const upstreamRes = await fetch(target, {
      method: wantsChat ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: payload?.stream ? 'text/event-stream' : 'application/json',
      },
      body: wantsChat ? JSON.stringify(payload) : undefined,
    })

    if (payload?.stream && upstreamRes.body) {
      res.writeHead(upstreamRes.status, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'access-control-allow-origin': String(req.headers.origin ?? '*'),
      'access-control-allow-credentials': 'true',
      vary: 'origin',
      })
      const reader = upstreamRes.body.getReader()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
        buf += Buffer.from(value).toString('utf8')
      }
      res.end()
      log(`chat stream ${payload?.model ?? '?'} ${Date.now() - started}ms`)
      return
    }

    const text = await upstreamRes.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      body = { raw: text }
    }
    if (wantsChat) {
      const yuan = estimate(body.usage)
      const u = body.usage ?? {}
      log(
        `chat ${payload?.model ?? '?'} ${upstreamRes.status} ${Date.now() - started}ms ` +
          `in=${u.prompt_tokens ?? '-'} out=${u.completion_tokens ?? '-'} ~¥${yuan.toFixed(5)}`,
      )
    }
    const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    res.writeHead(upstreamRes.status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': buf.length,
      'access-control-allow-origin': String(req.headers.origin ?? '*'),
      'access-control-allow-credentials': 'true',
      vary: 'origin',
    })
    res.end(buf)
  } catch (e) {
    log(`error ${e.message}`)
    json(res, 502, { error: { message: 'relay upstream failed: ' + e.message, type: 'relay_upstream' } }, req)
  }
}


process.on('uncaughtException', (e) => {
  try { log('uncaughtException: ' + (e && e.stack ? e.stack.split('\n')[0] : e)) } catch {}
})
process.on('unhandledRejection', (e) => {
  try { log('unhandledRejection: ' + (e && e.message ? e.message : e)) } catch {}
})

const server = http.createServer((req, res) => {
  Promise.resolve(handle(req, res)).catch((e) => {
    const msg = e && e.message ? e.message : String(e)
    try { log('handler error: ' + msg) } catch {}
    try {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: msg } }))
      } else {
        res.end()
      }
    } catch {}
  })
})

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`port ${cfg.port} already in use — another relay is running, exiting quietly`)
    process.exit(0)
  }
  log('server error: ' + e.message)
  process.exit(1)
})

startFaceImgServer()
server.listen(cfg.port, cfg.host, () => {
  log(`ocsp-relay listening on http://${cfg.host}:${cfg.port}  key=${cfg.apiKey ? 'set' : 'MISSING'}  upstream=${cfg.upstream}`)
  const vc0 = getVisionCapability()
      if (!vc0.enabled) log('vision 已禁用：' + vc0.reason)
      else log('vision 已启用：模型 ' + vc0.model + (vc0.note ? '（' + vc0.note + '）' : ''))
  startFaceAutoWatcher()
  // 观看进度上报探针：只旁听 CDP 的 Network 响应，不注入页面、不改播放
  try {
    startReportWatch({ tickMs: 5000 })
    log('report-watch 已启动：每 5 秒巡检各账号 CDP 的 multimedia/log 响应')
  } catch (e) {
    log('report-watch 启动失败：' + (e && e.message ? e.message : String(e)))
  }
})
