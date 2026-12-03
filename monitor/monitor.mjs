#!/usr/bin/env node
// OCS-AI 运维监控面板 —— 只读取本地真实数据源；任何数据源不可用时输出 unavailable + 最后成功时间，绝不生成虚构数字。
// 监听 127.0.0.1:8790，SSE 实时推送。含告警引擎、历史趋势采集、答题记录检索。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import net from 'node:net'

const here = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(here, '..')
const PUBLIC_DIR = path.join(here, 'public')
const ALERT_DIR = path.join(here, 'alerts')
const HISTORY_FILE = path.join(here, 'history.jsonl')
const CACHE_DIR = path.join(here, 'cache')
const PORT = Number(process.env.MON_PORT || 8790)
const HOST = '127.0.0.1'
const RELAY = process.env.MON_RELAY || 'http://127.0.0.1:8787'
const USAGE_FILE = path.join(PKG, 'usage.log')
// ---------- 多账号 profile 发现 ----------
// 命名约定（与 open-browser-edge.ps1 完全一致）：default 用 browser-profile-edge，其它账号 <id> 用 browser-profile-edge-<id>。
// 磁盘上的目录是事实，accounts.json 只提供显示名与课程链接；缺配置也能正常监测，只是显示名退化成「账号 <id>」。
const ACCOUNTS_FILE = path.join(PKG, 'accounts.json')
const PROFILE_PREFIX = 'browser-profile-edge'
const DEFAULT_ACCOUNT = 'default'
const DEFAULT_PROFILE_NAME = PROFILE_PREFIX
const TM_EXT_ID = 'iikmkjmpaadaobahmlepeloendndfphd'
const PROFILE_DIR = path.join(PKG, DEFAULT_PROFILE_NAME)
const TM_STORE = path.join(PKG, DEFAULT_PROFILE_NAME, 'Default', 'Local Extension Settings', TM_EXT_ID)

function profileNameOf(id) {
  return (!id || id === DEFAULT_ACCOUNT) ? PROFILE_PREFIX : (PROFILE_PREFIX + '-' + id)
}
function accountIdOfProfile(profileName) {
  if (profileName === PROFILE_PREFIX) return DEFAULT_ACCOUNT
  return profileName.startsWith(PROFILE_PREFIX + '-') ? profileName.slice(PROFILE_PREFIX.length + 1) : profileName
}
function tmStoreOf(profileName) {
  return path.join(PKG, profileName, 'Default', 'Local Extension Settings', TM_EXT_ID)
}
// ---------- 打开独立浏览器 ----------
// 复用 open-browser-edge.ps1（与托盘/cmd 入口同一逻辑）：-Account 指定账号，URL/窗口参数由脚本按 accounts.json 决定。
const BROWSER_LAUNCHER = path.join(PKG, 'open-browser-edge.ps1')
const browserLaunchAt = new Map()   // account id -> 上次点击时间（5 秒内重复点击忽略，防抖）
function openBrowser(accountId) {
  const id = accountId ? String(accountId) : DEFAULT_ACCOUNT
  const now = Date.now()
  const last = browserLaunchAt.get(id) || 0
  if (now - last < 5000) return { ok: false, error: '该账号刚触发过启动，请等几秒再试' }
  if (!fs.existsSync(BROWSER_LAUNCHER)) return { ok: false, error: '未找到 open-browser-edge.ps1' }
  browserLaunchAt.set(id, now)
  const child = spawn('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', BROWSER_LAUNCHER, '-Account', id,
  ], { cwd: PKG, detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  console.log('[' + new Date().toISOString() + '] browser launch requested: ' + id + ' (pid ' + child.pid + ')')
  return { ok: true, account: id }
}

function loadAccounts() {
  const map = new Map()
  try {
    const j = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'))
    for (const a of (Array.isArray(j.accounts) ? j.accounts : [])) {
      if (!a || !a.id) continue
      map.set(String(a.id), {
        id: String(a.id),
        label: a.label ? String(a.label) : ('账号 ' + a.id),
        url: a.url ? String(a.url) : '',
        cdpPort: Number(a.cdpPort) > 0 ? Number(a.cdpPort) : 0,
        enabled: a.enabled !== false
      })
    }
  } catch {}
  return map
}
function discoverProfiles() {
  const accounts = loadAccounts()
  const names = []
  try {
    for (const ent of fs.readdirSync(PKG, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const n = ent.name
      if (n !== PROFILE_PREFIX && !n.startsWith(PROFILE_PREFIX + '-')) continue
      names.push(n)
    }
  } catch {}
  if (!names.length) names.push(DEFAULT_PROFILE_NAME)
  names.sort((a, b) => (a === PROFILE_PREFIX ? -1 : (b === PROFILE_PREFIX ? 1 : a.localeCompare(b))))
  return names.map((profileName) => {
    const id = accountIdOfProfile(profileName)
    const acc = accounts.get(id)
    return {
      id, profileName,
      label: acc ? acc.label : (id === DEFAULT_ACCOUNT ? '默认账号' : ('账号 ' + id)),
      url: acc ? acc.url : '',
      cdpPort: acc ? (acc.cdpPort || 0) : 0,
      configured: !!acc
    }
  })
}
const SCRIPT_FALLBACK = path.join(PKG, 'OCS-5.8.0-鱼鱼版.user.js')
// 脚本文件可能在升级后改名（如 OCS-5.8.0-鱼鱼版.user.js）。每次采集都重新扫描 PKG 下的 OCS-*.user.js，
// 取「版本号最高，其次 mtime 最新」的一个；扫不到再退回固定文件名。这样换版本号不需要改监控代码。
function resolveScriptFile() {
  let best = null
  try {
    for (const f of fs.readdirSync(PKG)) {
      if (!/^OCS-.*\.user\.js$/i.test(f)) continue
      const full = path.join(PKG, f)
      const st = statSafe(full)
      if (!st.exists) continue
      const vm = f.match(/(\d+)\.(\d+)\.(\d+)/)
      const ver = vm ? (Number(vm[1]) * 1e6 + Number(vm[2]) * 1e3 + Number(vm[3])) : 0
      const score = ver * 1e13 + Math.min(st.mtime, 1e13) * 1e-3
      if (!best || score > best.score) best = { path: full, name: f, score, stat: st, version: vm ? vm[0] : '' }
    }
  } catch {}
  if (best) return best
  const st = statSafe(SCRIPT_FALLBACK)
  return { path: SCRIPT_FALLBACK, name: path.basename(SCRIPT_FALLBACK), score: 0, stat: st, version: '5.8.0' }
}
const STARTUP_DIR = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')

for (const d of [ALERT_DIR, CACHE_DIR]) { try { fs.mkdirSync(d, { recursive: true }) } catch {} }

// ---------- 告警阈值（可用 monitor/rules.json 覆盖） ----------
const DEFAULT_RULES = {
  relayDownSec: 60,
  relayLatencyMs: 20000,
  watchdogStaleSec: 180,
  browserDownSec: 600,
  scriptIdleSec: 1800,
  todayCostLimit: 5,
  answerErrorWindow: 10,
  answerErrorCount: 3
}
function loadRules() {
  const p = path.join(here, 'rules.json')
  try { return { ...DEFAULT_RULES, ...JSON.parse(fs.readFileSync(p, 'utf8')) } } catch { return { ...DEFAULT_RULES } }
}
let RULES = loadRules()

function watchLogCandidates() {
  const out = []
  for (const t of [process.env.TEMP, path.join(process.env.LOCALAPPDATA || '', 'Temp')]) {
    if (t && !out.includes(path.join(t, 'ocs-ai-relay-watchdog.log'))) out.push(path.join(t, 'ocs-ai-relay-watchdog.log'))
  }
  return out
}

const TZ = 'Asia/Shanghai'
const dayKey = (d) => new Date(d).toLocaleDateString('sv-SE', { timeZone: TZ })
const hourKey = (d) => { const s = tzParts(d); return s.y + '-' + s.mo + '-' + s.d + ' ' + s.h }
const tzParts = (d) => {
  const dt = d instanceof Date ? d : new Date(d)
  const p = (n) => String(n).padStart(2, '0')
  const s = new Date(dt.toLocaleString('en-US', { timeZone: TZ }))
  return { y: s.getFullYear(), mo: p(s.getMonth() + 1), d: p(s.getDate()), h: p(s.getHours()), mi: p(s.getMinutes()), se: p(s.getSeconds()) }
}
const isoLocal = (d) => {
  const dt = d instanceof Date ? d : new Date(d)
  if (!Number.isFinite(dt.getTime())) return null
  const p = tzParts(dt)
  return p.y + '-' + p.mo + '-' + p.d + ' ' + p.h + ':' + p.mi + ':' + p.se
}

function statSafe(p) { try { const st = fs.statSync(p); return { exists: true, mtime: st.mtimeMs, size: st.size } } catch { return { exists: false, mtime: 0, size: 0 } } }
function maxMtime(dirs) {
  let best = 0
  for (const d of dirs) {
    try { for (const f of fs.readdirSync(d)) { const st = statSafe(path.join(d, f)); if (st.mtime > best) best = st.mtime } } catch {}
  }
  return best
}
function readTail(p, want) {
  const st = statSafe(p)
  if (!st.exists) return null
  const fd = fs.openSync(p, 'r')
  const size = Math.min(st.size, want)
  const b = Buffer.allocUnsafe(size)
  fs.readSync(fd, b, 0, size, st.size - size)
  fs.closeSync(fd)
  return b.toString('utf8')
}

// ---------- 单源健康登记 ----------
const sourceHealth = new Map()
function markSource(id, ok, err) {
  const prev = sourceHealth.get(id) || { id, ok: null, lastOkAt: null, lastError: null }
  if (ok) { prev.ok = true; prev.lastOkAt = Date.now(); prev.lastError = null }
  else { prev.ok = false; prev.lastError = err ? String(err).slice(0, 200) : 'unavailable' }
  sourceHealth.set(id, prev)
  return prev
}

// ---------- 1. 中继 /health ----------
async function collectRelay() {
  const t0 = Date.now()
  try {
    const r = await fetch(RELAY + '/health', { signal: AbortSignal.timeout(2500) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    markSource('relay', true)
    return { ok: true, data: j, ms: Date.now() - t0 }
  } catch (e) {
    markSource('relay', false, e && e.message)
    return { ok: false, error: (e && e.message) || 'unavailable', data: null, ms: Date.now() - t0 }
  }
}

// ---------- 2. 中继 /debug/last ----------
async function collectDebug() {
  try {
    const r = await fetch(RELAY + '/debug/last', { signal: AbortSignal.timeout(2500) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    markSource('debug', true)
    return { ok: true, data: j }
  } catch (e) {
    markSource('debug', false, e && e.message)
    return { ok: false, data: null }
  }
}

// ---------- 2.5 人脸二维码链路（/api/face/status） ----------
// 人脸弹窗出现后如果送不出去，刷课会直接卡死在那儿——
// 但这条链路此前面板完全不看，等于最要命的故障是隐形的。这里把它接进采集。
async function collectFace() {
  try {
    const r = await fetch(RELAY + '/api/face/status', { signal: AbortSignal.timeout(4000) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    markSource('face', true)
    return { ok: true, data: j }
  } catch (e) {
    markSource('face', false, e && e.message)
    return { ok: false, data: null, error: (e && e.message) || 'unavailable' }
  }
}

// ---------- 2.6 观看进度上报（/api/report-watch） ----------
// 学习通播放器每约 60 秒 POST 一次 multimedia/log；连续 2 次非 200/无 isPassed 就说明
// 这段观看没入账（403 弹窗「视频播放异常」正是这个分支）。中继侧 report-watch.mjs 旁听 CDP 得出。
async function collectWatch() {
  try {
    const r = await fetch(RELAY + '/api/report-watch', { signal: AbortSignal.timeout(4000) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    markSource('watch', true)
    return { ok: true, data: j }
  } catch (e) {
    markSource('watch', false, e && e.message)
    return { ok: false, data: null, error: (e && e.message) || 'unavailable' }
  }
}

// ---------- 3. usage.log：费用聚合 + 全量答题记录索引 ----------
const ANS_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) answer (\S+) (\d+) (\d+)ms ~¥([\d.]+) \[([^\]]+)\]( [^q]*?(?:\[[^\]]*\] )*)q="([\s\S]*)"\s*->\s*([\s\S]*)$/
const answers = []        // 全量答题记录（按时间升序）
let answersRevision = 0
let usageScan = { size: 0, mtime: 0, readBytes: 0, truncated: false, lines: 0, badLines: 0 }

function parseAnswers(force) {
  const st = statSafe(USAGE_FILE)
  if (!st.exists) { markSource('usage', false, 'usage.log 不存在'); return { ok: false, stat: st } }
  const unchanged = !force && st.size === usageScan.size && st.mtimeMs === usageScan.mtime
  if (!unchanged) {
    const MAX = 40 * 1024 * 1024
    let buf = ''
    let truncated = false
    try {
      const fd = fs.openSync(USAGE_FILE, 'r')
      const want = Math.min(st.size, MAX)
      truncated = st.size > MAX
      const b = Buffer.allocUnsafe(want)
      fs.readSync(fd, b, 0, want, st.size - want)
      fs.closeSync(fd)
      buf = b.toString('utf8')
    } catch (e) { markSource('usage', false, e.message); return { ok: false, stat: st } }
    if (truncated) { const i = buf.indexOf('\n'); if (i >= 0) buf = buf.slice(i + 1) }
    answers.length = 0
    let lines = 0, bad = 0
    for (const line of buf.split('\n')) {
      lines++
      const m = ANS_RE.exec(line)
      if (!m) { if (line.includes(' answer ')) bad++; continue }
      const at = m[1], type = m[2], status = Number(m[3]), ms = Number(m[4]), cost = Number(m[5]) || 0, model = m[6]
      const flag = (m[7] || '').trim()
      const account = ((m[0] || '').match(/acc=(\S+)/) || [])[1] || ''
      const q = m[8], answer = m[9].trim()
      const d = new Date(at)
      answers.push({ at, tLocal: isoLocal(d), day: dayKey(d), hour: hourKey(d), type, status, ms, cost, model, q, answer, flag, account, ok: status === 200 && !!answer })
    }
    answersRevision++
    usageScan = { size: st.size, mtime: st.mtimeMs, readBytes: Math.min(st.size, MAX), truncated, lines, badLines: bad }
  }
  const agg = { totalCost: 0, totalCount: 0, todayCost: 0, todayCount: 0, byType: {}, byModel: {}, byAccount: {}, lastAt: null, lastMs: 0, msSum: 0, errCount: 0 }
  const todayKey = dayKey(Date.now())
  for (const a of answers) {
    agg.totalCost += a.cost; agg.totalCount++
    if (!a.ok) agg.errCount++
    const t = agg.byType[a.type] || (agg.byType[a.type] = { count: 0, cost: 0 })
    t.count++; t.cost += a.cost
    const m = agg.byModel[a.model] || (agg.byModel[a.model] = { count: 0, cost: 0 })
    m.count++; m.cost += a.cost
    if (a.day === todayKey) { agg.todayCost += a.cost; agg.todayCount++ }
    const ac = a.account || 'default'
    const aa = agg.byAccount[ac] || (agg.byAccount[ac] = { count: 0, cost: 0, todayCount: 0, todayCost: 0 })
    aa.count++; aa.cost += a.cost
    if (a.day === todayKey) { aa.todayCount++; aa.todayCost += a.cost }
    if (!agg.lastAt) { agg.lastAt = a.at; agg.lastMs = a.ms } else { agg.lastAt = a.at; agg.lastMs = a.ms }
    agg.msSum += a.ms
  }
  markSource('usage', true)
  return { ok: true, stat: st, agg }
}

// ---------- 4. 浏览器（profile 独占锁；不调用任何外部进程，避免权限/EPERM 问题） ----------
function collectOneBrowser(meta) {
  const dir = path.join(PKG, meta.profileName)
  let locked = false, lockErr = null
  try { const fd = fs.openSync(path.join(dir, 'lockfile'), 'r+'); fs.closeSync(fd) } catch (e) { locked = e.code === 'EBUSY'; lockErr = e.code }
  const tmStore = tmStoreOf(meta.profileName)
  return {
    ...meta,
    dir, locked, lockErr,
    // Edge 158 实测不在 profile 目录里留 lockfile/SingletonLock（运行中也没有），
    // 所以「锁文件」不是可靠信号；端口探活（probeCdpPorts）会把 locked 补正。
    lockedVia: locked ? 'lockfile' : '',
    portOpen: meta.cdpPort ? null : undefined,
    hist: statSafe(path.join(dir, 'Default', 'History')),
    prefs: statSafe(path.join(dir, 'Default', 'Preferences')),
    lock: statSafe(path.join(dir, 'lockfile')),
    profileExists: statSafe(dir).exists,
    tmStore,
    tmMtime: maxMtime([tmStore])
  }
}
// 返回数组：default 在前，其余按目录名。单个账号读失败不影响其它账号。
function collectBrowsers() {
  return discoverProfiles().map(collectOneBrowser)
}

function tcpProbe(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let done = false
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy() } catch {}; resolve(ok) }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

// 实测依据：debugging 端口只有浏览器真在跑才监听，比 lockfile 可靠得多。
// 结果写回 b.locked / b.lockedVia / b.portOpen，后续 evalRules 与快照直接用。
async function probeCdpPorts(browsers) {
  await Promise.all(browsers.filter((b) => b.cdpPort > 0).map(async (b) => {
    const ok = await tcpProbe(b.cdpPort)
    b.portOpen = ok
    if (ok) { b.locked = true; b.lockedVia = 'cdp:' + b.cdpPort }
  }))
  return browsers
}

// ---------- 5. 用户脚本 ----------
function collectScript(browsers) {
  const found = resolveScriptFile()
  const list = (Array.isArray(browsers) && browsers.length) ? browsers : collectBrowsers()
  const stores = list.map((b) => b.tmStore)
  const storeMtime = maxMtime(stores)
  return {
    script: found.stat, scriptName: found.name, scriptVersion: found.version,
    storeMtime, storePath: stores.length === 1 ? stores[0] : stores,
    profileCount: stores.length
  }
}

// ---------- 6. 看护任务 ----------
function collectWatchdog() {
  for (const p of watchLogCandidates()) {
    const st = statSafe(p)
    if (!st.exists) continue
    const tail = (readTail(p, 4096) || '').trim().split('\n').slice(-3)
    return { found: true, path: p, stat: st, tail }
  }
  return { found: false }
}

// ---------- 7. 开机自启 ----------
function collectStartup() {
  const names = ['AI 答题中继（自检）.lnk', 'AI 答题浏览器（开机自启）.lnk', 'AI 答题监控面板.lnk']
  const items = names.map((n) => { const s = statSafe(path.join(STARTUP_DIR, n)); return { name: n, exists: s.exists, mtime: s.mtime } })
  return { dir: STARTUP_DIR, items }
}

// ---------- 8. 历史采样 ----------
const samples = []
function loadHistory() {
  try {
    const txt = fs.readFileSync(HISTORY_FILE, 'utf8')
    const cutoff = Date.now() - 31 * 86400000
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue
      try { const o = JSON.parse(line); if (o && o.t >= cutoff) samples.push(o) } catch {}
    }
  } catch {}
}
let lastSampleAt = 0
function maybeSample(state) {
  const now = Date.now()
  if (now - lastSampleAt < 60000) return false
  lastSampleAt = now
  const s = {
    t: now,
    relayOk: state.relayOk ? 1 : 0,
    relayMs: state.relayMs || 0,
    browserOk: state.browserOk ? 1 : 0,
    browserCount: state.browserCount || 0,
    browserRunning: state.browserRunning || 0,
    scriptActive: state.scriptActive ? 1 : 0,
    watchdogOk: state.watchdogOk ? 1 : 0,
    todayCost: state.todayCost || 0,
    totalCost: state.totalCost || 0,
    totalCount: state.totalCount || 0
  }
  samples.push(s)
  try { fs.appendFileSync(HISTORY_FILE, JSON.stringify(s) + '\n') } catch {}
  if (samples.length > 60000) samples.splice(0, samples.length - 60000)
  return true
}

// ---------- 9. 告警引擎 ----------
const alertState = new Map()   // key -> {since, lastSeen, acked, ackedAt}
let activeAlerts = []
let alertRevision = 0

function evalRules(ctx) {
  const now = Date.now()
  const out = []
  const add = (key, sev, title, detail) => out.push({ key, sev, title, detail })
  const health = sourceHealth.get('relay') || {}

  if (!ctx.relay.ok) {
    const downMs = health.lastOkAt ? now - health.lastOkAt : (ctx.relayDownSince ? now - ctx.relayDownSince : 0)
    if (downMs >= RULES.relayDownSec * 1000) add('relay_down', 'high', 'AI 中继服务不可用', '已连续 ' + Math.round(downMs / 1000) + ' 秒无法访问 /health：' + (health.lastError || ''))
  }
  if (ctx.relay.ok && ctx.relay.data) {
    const h = ctx.relay.data
    if (h.keyConfigured === false) add('relay_nokey', 'high', '中继未配置 API Key', 'keyConfigured=false，答题会失败')
    if (Array.isArray(h.warnings) && h.warnings.length) add('relay_warn', 'warn', '中继自检有告警', h.warnings.join(' / ').slice(0, 300))
    if (ctx.relay.ms > RULES.relayLatencyMs) add('relay_slow', 'warn', '中继响应慢', '/health 耗时 ' + ctx.relay.ms + ' ms（阈值 ' + RULES.relayLatencyMs + ' ms）')
  }
  if (!ctx.watchdogOk) add('watchdog_stale', 'high', '看护任务心跳超时', '中继看护日志超过 ' + RULES.watchdogStaleSec + ' 秒未更新，自愈可能失效')
  if (ctx.usageOk && ctx.todayCost > RULES.todayCostLimit) add('cost_budget', 'warn', '今日费用超过阈值', '今日 ¥' + ctx.todayCost.toFixed(4) + ' > 阈值 ¥' + RULES.todayCostLimit)
  // 每个账号单独判定浏览器掉线：default 用 browser_down（兼容既有 ack），其它账号用 browser_down:<id>
  const list = Array.isArray(ctx.browsers) && ctx.browsers.length ? ctx.browsers : null
  if (list) {
    for (const b of list) {
      if (b.locked) continue
      if (!b.profileExists) continue
      const dsm = ctx.browserDownSinceMap || {}
      const since = dsm[b.id] || ctx.browserDownSince || now
      const downMs = now - since
      if (downMs < RULES.browserDownSec * 1000) continue
      add('browser_down' + (b.id === DEFAULT_ACCOUNT ? '' : ':' + b.id), 'warn',
        '浏览器未运行 · ' + b.label,
        'profile ' + b.profileName + '（' + b.id + '）已 ' + Math.round(downMs / 60000) + ' 分钟未运行，该账号刷课已停止')
    }
  } else if (!ctx.browserOk && ctx.browserExists) {
    const since = ctx.browserDownSince || now
    if (now - since >= RULES.browserDownSec * 1000) add('browser_down', 'warn', '浏览器未运行', 'Edge 独立窗口已 ' + Math.round((now - since) / 60000) + ' 分钟未运行，刷课已停止')
  }
  const anyLocked = list ? list.some((b) => b.locked) : ctx.browserOk
  if (anyLocked && !ctx.scriptActive && ctx.scriptIdleMs >= RULES.scriptIdleSec * 1000) {
    add('script_idle', 'info', '用户脚本长时间无活动', '浏览器在运行，但脚本已 ' + Math.round(ctx.scriptIdleMs / 60000) + ' 分钟无请求/存储更新')
  }
  if (ctx.usageOk && ctx.recentErrors >= RULES.answerErrorCount) {
    add('answer_errors', 'warn', '答题失败率偏高', '最近 ' + RULES.answerErrorWindow + ' 次答题中有 ' + ctx.recentErrors + ' 次非正常返回')
  }

  // ---- 人脸二维码链路 ----
  const face = ctx.face
  if (face && face.ok && face.data) {
    const f = face.data
    const nf = f.notify || {}
    const auto = f.auto || {}
    // 有二维码在等着人扫，却送不出去 → 这条最紧急，刷课就卡在这一步
    if (f.popup && f.popup.found && !nf.configured) {
      add('face_qr_stuck', 'high', '检测到人脸二维码，但没有送达通道',
        '二维码已弹出但无人能收到：' + ((nf.reasons || []).join('；') || '送达通道未配置'))
    }
    // 自动探测没开 → 只能靠人守着页面点按钮，等于没人值守时刷课必卡
    if (auto.enabled === false) {
      add('face_auto_off', 'warn', '人脸二维码自动探测已关闭',
        'faceNotify.auto=false，弹窗出现时需要手动打开 /face.html 点按钮才能取码')
    } else if (auto.running === false) {
      add('face_auto_stalled', 'high', '人脸二维码自动探测未运行',
        '定时器未启动（auto.running=false），弹窗出现时不会自动送码')
    }
    // 自动通道最近一次失败
    if (auto.lastError) {
      add('face_auto_error', 'warn', '人脸二维码自动送达最近一次失败', String(auto.lastError).slice(0, 300))
    }
    // 通道配了但最近一次送失败（双通道全挂会同时写 monitor/alerts/face-notify.txt）
    if (f.last && f.last.delivered === false) {
      // 实测失败原因在 deliverResult.detail；last.error 这个字段并不存在，用错字段这条告警永远不触发
      const detail = (f.last.deliverResult && f.last.deliverResult.detail) || f.last.error
      if (detail) add('face_deliver_failed', 'warn', '人脸二维码最近一次未送达', String(detail).slice(0, 300))
    }
  }

  // ---- 观看进度上报失败（report-watch）----
  // 连续 2 次 403/无 isPassed：这段时间观看时长不入账 → 任务点永远差几分钟，刷新补不回、只能重放
  const watch = ctx.watch
  const wAccts = watch && watch.ok && watch.data && watch.data.watch && watch.data.watch.accounts
    ? Object.values(watch.data.watch.accounts) : []
  for (const a of wAccts) {
    if (!a || !a.alert) continue
    add('report_failed:' + a.port, 'high', '观看进度上报失败 · ' + (a.account || a.port),
      '已连续 ' + (a.alert.count || 2) + ' 次上报失败（HTTP ' + (a.alert.status || '?') + '）：'
      + String(a.alert.snippet || '').slice(0, 200)
      + ' —— 这段时间的观看时长不会入账，立刻重载/重开该账号浏览器重新播放，别继续白播')
  }

  const nextKeys = new Set(out.map((a) => a.key))
  for (const k of [...alertState.keys()]) if (!nextKeys.has(k)) alertState.delete(k)
  const enriched = out.map((a) => {
    let st = alertState.get(a.key)
    if (!st) { st = { since: now, lastSeen: now, acked: false, ackedAt: null }; alertState.set(a.key, st) } else { st.lastSeen = now }
    return { ...a, since: st.since, durationSec: Math.round((now - st.since) / 1000), acked: !!st.acked, ackedAt: st.ackedAt }
  })
  const changed = JSON.stringify(enriched.map((a) => [a.key, a.acked])) !== JSON.stringify(activeAlerts.map((a) => [a.key, a.acked]))
  activeAlerts = enriched
  if (changed) { alertRevision++; persistAlerts() }
  return enriched
}

function persistAlerts() {
  try {
    fs.writeFileSync(path.join(ALERT_DIR, 'active.json'), JSON.stringify({ ts: Date.now(), tsLocal: isoLocal(Date.now()), alerts: activeAlerts }, null, 2))
    const lines = activeAlerts.filter((a) => !a.acked).map((a) => a.key + '|' + a.sev + '|' + a.title + '｜' + a.detail)
    fs.writeFileSync(path.join(ALERT_DIR, 'pending.txt'), lines.join('\r\n'), 'utf8')
  } catch (e) { console.error('persistAlerts', e.message) }
}
function loadAlertState() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ALERT_DIR, 'active.json'), 'utf8'))
    for (const a of j.alerts || []) alertState.set(a.key, { since: a.since, lastSeen: a.lastSeen, acked: !!a.acked, ackedAt: a.ackedAt || null })
  } catch {}
}

// ---------- 组装快照 ----------
const COMPONENT_TYPES = { relay: 'AI 中继器', browser: '浏览器', script: '用户脚本', task: '计划任务', autostart: '开机自启项', face: '人脸核验', report: '观看进度上报' }

function buildSnapshot(ctx) {
  const now = Date.now()
  const { relay, debug, face, usage, browser, browsers, script, watchdog, startup, watch } = ctx
  const health = sourceHealth.get('relay') || {}
  const debugH = sourceHealth.get('debug') || {}
  const faceH = sourceHealth.get('face') || {}
  const watchH = sourceHealth.get('watch') || {}
  const usageH = sourceHealth.get('usage') || {}
  const components = []

  {
    const h = relay.ok ? relay.data : null
    const cost = usage.ok ? usage.agg.todayCost : null
    components.push({
      id: 'relay', name: 'AI 中继服务', type: 'relay', typeLabel: COMPONENT_TYPES.relay,
      status: relay.ok ? 'running' : 'unavailable', statusText: relay.ok ? '在线' : '不可用',
      detail: h ? ('v' + (h.version || '?') + ' · 模型 ' + (h.model || '?') + ' · Key ' + (h.keyConfigured ? '已配置' : '未配置') + ' · 缓存 ' + (h.cache && h.cache.enabled ? '开' : '关'))
        : ('最后成功 ' + (health.lastOkAt ? isoLocal(health.lastOkAt) : '从未') + ' · ' + (health.lastError || '')),
      metrics: {
        '版本': h ? h.version : '—',
        '上游模型': h ? h.model : '—',
        'Key': h ? (h.keyConfigured ? '已配置' : '未配置') : '—',
        '缓存命中': h && h.cache ? String(h.cache.hits || 0) : '—',
        '监听': '127.0.0.1:8787'
      },
      cost: { today: cost, total: usage.ok ? usage.agg.totalCost : null, byAccount: usage.ok ? usage.agg.byAccount : null, note: '上游 API 实际计费（usage.log）' },
      updatedAt: health.lastOkAt || null
    })
  }
  // 每个账号一行浏览器组件。locked=该 profile 的 lockfile 被占用（Edge 正在用）。
  const browserList = Array.isArray(browsers) && browsers.length ? browsers : [browser]
  for (const b of browserList) {
    const running = b.locked
    const acctTag = b.id === DEFAULT_ACCOUNT ? '' : ' · ' + b.id
    components.push({
      id: 'browser:' + b.id, account: b.id,
      name: '浏览器 · ' + b.label, type: 'browser', typeLabel: COMPONENT_TYPES.browser,
      status: running ? 'running' : (b.profileExists ? 'stopped' : 'unavailable'),
      statusText: running ? '运行中' : (b.profileExists ? '未运行' : '不可用'),
      detail: running
        ? (b.lockedVia && b.lockedVia.startsWith('cdp:')
          ? ('调试端口 ' + b.cdpPort + ' 在线，说明 Edge 正在用 profile ' + b.profileName + acctTag)
          : ('profile ' + b.profileName + ' 独占锁被持有（Edge 正在用该 profile' + acctTag + '）'))
        : (b.cdpPort
          ? ('调试端口 ' + b.cdpPort + ' 未监听、profile 锁也没被占，说明该账号浏览器没开' + acctTag)
          : ('profile ' + b.profileName + ' 锁可写，说明浏览器未在此 profile 运行' + acctTag)),
      metrics: {
        '账号': b.id,
        'profile': b.profileName,
        '窗口活性': running ? ('已确认（' + (b.lockedVia === 'lockfile' ? 'profile 锁' : b.lockedVia) + '）') : '未运行',
        '调试端口': b.cdpPort ? (b.cdpPort + (b.portOpen === true ? ' 在线' : (b.portOpen === false ? ' 未监听' : ' 未知'))) : '—',
        'profile 锁文件': b.lock.exists ? ('存在 · ' + isoLocal(b.lock.mtime)) : ('缺失（Edge 158 即使运行中也不写，故按端口判定）'),
        '浏览历史更新': b.hist.exists ? isoLocal(b.hist.mtime) : '—',
        '篡改猴存储': b.tmMtime ? isoLocal(b.tmMtime) : '—'
      },
      cost: { today: null, total: null, note: '浏览器本身不计费，答题费用计入中继' },
      updatedAt: Math.max(b.hist.mtime || 0, b.tmMtime || 0) || null
    })
  }
  {
    const lastReq = usage.ok ? usage.agg.lastAt : null
    const storeAge = script.storeMtime ? now - script.storeMtime : null
    const reqAge = lastReq ? now - new Date(lastReq).getTime() : null
    const anyLocked = browserList.some((b) => b.locked)
    const lockedCount = browserList.filter((b) => b.locked).length
    let status = 'unavailable', statusText = '不可用'
    if (script.script.exists) {
      if (anyLocked && ((reqAge !== null && reqAge < 600000) || (storeAge !== null && storeAge < 600000))) { status = 'running'; statusText = '活跃' }
      else if (anyLocked) { status = 'idle'; statusText = '已注入 · 待机' }
      else { status = 'stopped'; statusText = '未运行' }
    }
    components.push({
      id: 'script', name: 'OCS 用户脚本（鱼鱼版）', type: 'script', typeLabel: COMPONENT_TYPES.script,
      status, statusText,
      detail: script.script.exists ? (script.scriptName + ' · ' + (script.script.size / 1024).toFixed(0) + ' KB · 篡改猴存储 ' + (script.storeMtime ? isoLocal(script.storeMtime) : '不可用') + (lastReq ? ' · 最近请求 ' + isoLocal(lastReq) : ' · 最近请求 无')) : '脚本文件不存在（' + PKG + ' 下未找到 OCS-*.user.js）',
      metrics: {
        '脚本文件': script.script.exists ? script.scriptName : '缺失',
        '文件版本': script.scriptVersion || '—',
        '文件大小': script.script.exists ? (script.script.size + ' B') : '缺失',
        '已登录 profile': lockedCount + ' / ' + browserList.length,
        '篡改猴存储更新': script.storeMtime ? isoLocal(script.storeMtime) : '不可用',
        '最近一次调用中继': lastReq ? isoLocal(lastReq) : '无记录',
        '答题次数（累计）': usage.ok ? String(usage.agg.totalCount) : '—'
      },
      cost: { today: null, total: null, note: '脚本本身不计费，答题费用计入中继' },
      updatedAt: script.storeMtime || null
    })
  }
  {
    const fresh = watchdog.found && now - watchdog.stat.mtime < RULES.watchdogStaleSec * 1000
    components.push({
      id: 'watchdog', name: '看护任务（每分钟自检）', type: 'task', typeLabel: COMPONENT_TYPES.task,
      status: watchdog.found ? (fresh ? 'running' : 'idle') : 'unavailable',
      statusText: watchdog.found ? (fresh ? '运行中' : '心跳超时') : '不可用',
      detail: watchdog.found ? ('日志 ' + watchdog.path + ' · 最后一行 ' + (watchdog.tail[watchdog.tail.length - 1] || '空')) : '未找到 watchdog 日志',
      metrics: {
        '心跳间隔': '60 秒',
        '日志末尾': watchdog.found ? (watchdog.tail[watchdog.tail.length - 1] || '—') : '—',
        '日志文件': watchdog.found ? watchdog.path.split('\\').pop() : '—'
      },
      cost: { today: null, total: null, note: '系统任务不计费' },
      updatedAt: watchdog.found ? watchdog.stat.mtime : null
    })
  }
  {
    const all = startup.items.every((i) => i.exists)
    const any = startup.items.some((i) => i.exists)
    components.push({
      id: 'autostart', name: '开机自启项', type: 'autostart', typeLabel: COMPONENT_TYPES.autostart,
      status: all ? 'running' : (any ? 'idle' : 'unavailable'),
      statusText: all ? ('已注册（' + startup.items.filter((i) => i.exists).length + '/' + startup.items.length + '）') : (any ? '部分缺失' : '未注册'),
      detail: startup.items.map((i) => (i.exists ? '✓ ' : '✗ ') + i.name).join(' · '),
      metrics: Object.fromEntries(startup.items.map((i) => [i.name.replace('.lnk', ''), i.exists ? '存在' : '缺失'])),
      cost: { today: null, total: null, note: '本次监控不涉及费用' },
      updatedAt: Math.max(...startup.items.map((i) => i.mtime || 0)) || null
    })
  }

  // 人脸核验链路：把 /api/face/status 收敛成一行组件，和中继/浏览器放在一起看
  {
    const f = face && face.ok ? face.data : null
    const auto = (f && f.auto) || {}
    const notify = (f && f.notify) || {}
    const popup = (f && f.popup) || {}
    const last = (f && f.last) || null
    const sent = last && last.deliverResult && Array.isArray(last.deliverResult.sent) ? last.deliverResult.sent : []
    let status = 'unavailable', statusText = '不可用'
    if (f) {
      if (auto.enabled === false) { status = 'idle'; statusText = '自动探测已关闭' }
      else if (auto.running === false) { status = 'stopped'; statusText = '自动探测未运行' }
      else if (popup.found) { status = 'running'; statusText = '二维码弹窗待扫码' }
      else { status = 'running'; statusText = '待命中' }
    }
    const accCov = Array.isArray(notify.accounts) && notify.accounts.length
      ? notify.accounts.map((a) => a.id + (a.covered ? '✓' : '✗')).join(' · ')
      : '—'
    const chList = Array.isArray(notify.channels) && notify.channels.length
      ? notify.channels.map((c) => (c.type || '?') + '/' + (c.account || '全部账号')).join(' · ')
      : '未配置'
    components.push({
      id: 'face', name: '人脸核验（二维码送达）', type: 'face', typeLabel: COMPONENT_TYPES.face,
      status, statusText,
      detail: f
        ? ('自动探测 ' + (auto.enabled ? '开' : '关') + ' · 每 ' + Math.round((auto.intervalMs || 3000) / 1000) + ' 秒扫一次 · 命中 ' + (auto.attempts || 0) + ' 次 / 送达 ' + (auto.delivered || 0) + ' 次'
          + (popup.found ? (' · 二维码弹窗在 ' + (f.popupAccount || '当前账号') + ' 页面等待扫码') : '')
          + (last ? (' · 最近一次 ' + (last.tsLocal || '—') + ' ' + (last.delivered ? '已送达' : '未送达')) : ''))
        : ('最后成功 ' + (faceH.lastOkAt ? isoLocal(faceH.lastOkAt) : '从未') + ' · ' + (faceH.lastError || '')),
      metrics: {
        'CDP 端口': f && Array.isArray(f.cdpPorts) ? f.cdpPorts.join(' / ') : '—',
        '二维码弹窗': f ? (popup.found ? ('在 ' + (f.popupAccount || '?') + ' 页面') : '未出现') : '—',
        '自动探测': f ? (auto.enabled ? (auto.running ? '运行中' : '定时器未启动') : '已关闭') : '—',
        '取码 / 送达': f ? ((auto.attempts || 0) + ' / ' + (auto.delivered || 0)) : '—',
        '送达通道': chList,
        '账号覆盖': accCov,
        '最近一次结果': last
          ? (last.delivered
              ? ('已送达 · ' + ((last.deliverResult && last.deliverResult.via) || '—'))
              : ('未送达 · ' + ((last.deliverResult && last.deliverResult.detail) || '未知原因')))
          : '—',
        '通道明细': sent.length ? sent.map((x) => (x.name || x.type || '?') + (x.ok ? ' 成功' : ' 失败')).join(' · ') : '—'
      },
      cost: { today: null, total: null, note: '人脸二维码送达不计费' },
      updatedAt: (last && last.ts) || faceH.lastOkAt || null
    })
  }
  // 观看进度上报：连续失败 = 这段观看时长不入账（任务点永远差一截，刷新也补不回）
  {
    const w = watch && watch.ok && watch.data ? (watch.data.watch || null) : null
    const list = w && w.accounts ? Object.values(w.accounts) : []
    const bad = list.filter((a) => a && a.alert)
    const okList = list.filter((a) => a && a.status === 'ok')
    let status = 'unavailable', statusText = '不可用'
    if (w) {
      if (!list.length) { status = 'idle'; statusText = '没有带调试端口的账号' }
      else if (bad.length) { status = 'running'; statusText = '上报失败：' + bad.map((a) => a.account || a.port).join('、') }
      else if (okList.length) { status = 'running'; statusText = '上报正常' }
      else { status = 'idle'; statusText = '等待上报' }
    }
    const sumOk = list.reduce((n, a) => n + (a.totalOk || 0), 0)
    const sumBad = list.reduce((n, a) => n + (a.totalBad || 0), 0)
    const seenList = list.filter((a) => a.lastSeenAt).sort((x, y) => new Date(y.lastSeenAt) - new Date(x.lastSeenAt))
    const lastAcc = seenList[0] || null
    const metrics = {}
    for (const a of list) {
      const key = (a.account || '?') + ' (' + a.port + ')'
      if (a.alert) metrics[key] = '连续 ' + a.alert.count + ' 次失败 · HTTP ' + (a.alert.status || '?') + ' · ' + String(a.alert.snippet || '').slice(0, 40)
      else if (a.error) metrics[key] = '连不上 CDP · ' + String(a.error).slice(0, 60)
      else if (a.status === 'ok') metrics[key] = '成功 ' + (a.totalOk || 0) + ' / 失败 ' + (a.totalBad || 0) + ' · isPassed=' + String(a.lastIsPassed)
      else metrics[key] = '还没有上报记录'
    }
    components.push({
      id: 'watch', name: '观看进度上报', type: 'report', typeLabel: COMPONENT_TYPES.report,
      status, statusText,
      detail: w
        ? ('旁听 CDP 的 multimedia/log 响应 · 累计成功 ' + sumOk + ' / 失败 ' + sumBad
          + (lastAcc ? (' · 最近一次 ' + (lastAcc.account || lastAcc.port) + ' ' + isoLocal(new Date(lastAcc.lastSeenAt)) + '（' + (lastAcc.lastStatus || '?') + '，isPassed=' + String(lastAcc.lastIsPassed) + '）') : '')
          + (bad.length ? (' · ' + bad.map((a) => (a.account || a.port) + ' 已连续 ' + a.alert.count + ' 次失败').join('，') + '，这段时间的观看时长不会入账') : ''))
        : ('读不到 /api/report-watch（' + (watchH.lastError || (watch && watch.error) || '中继可能还没重启加载新代码') + '）'),
      metrics,
      cost: { today: null, total: null, note: '旁听 CDP 响应，不产生费用' },
      updatedAt: w && w.updatedAt ? new Date(w.updatedAt).getTime() : null
    })
  }

  const recent = debug.ok && debug.data && Array.isArray(debug.data.items) ? debug.data.items.slice(-12).reverse() : []
  // 已登记账号（来自 accounts.json）：供前端「打开独立浏览器」按钮使用；与 discovered profiles 可能不同（配置了但还没开过浏览器）
  const registeredAccounts = [...loadAccounts().values()].map((a) => ({ id: a.id, label: a.label }))
  return {
    ts: now, tsLocal: isoLocal(now),
    components,
    registeredAccounts,
    accounts: (Array.isArray(browsers) ? browsers : (browser ? [browser] : [])).map((b) => ({
      id: b.id, label: b.label, profile: b.profileName, running: !!b.locked,
      configured: !!b.configured, histMtime: b.hist ? b.hist.mtime : null, tmMtime: b.tmMtime || null
    })),
    types: COMPONENT_TYPES,
    cost: usage.ok ? {
      available: true,
      today: usage.agg.todayCost, total: usage.agg.totalCost,
      todayCount: usage.agg.todayCount, totalCount: usage.agg.totalCount,
      avgPerQ: usage.agg.totalCount ? usage.agg.totalCost / usage.agg.totalCount : null,
      avgMs: usage.agg.totalCount ? usage.agg.msSum / usage.agg.totalCount : null,
      byType: usage.agg.byType, byModel: usage.agg.byModel, byAccount: usage.agg.byAccount,
      lastAt: usage.agg.lastAt,
      truncated: usage.agg.truncated,
      fileUpdatedAt: usage.stat.mtime
    } : { available: false, lastOkAt: usageH.lastOkAt || null, error: usageH.lastError || 'usage.log 不可读' },
    face: face && face.ok && face.data
      ? {
          ok: true,
          popupAccount: face.data.popupAccount || null,
          cdpPorts: face.data.cdpPorts || [],
          popup: face.data.popup || {},
          auto: face.data.auto || {},
          last: face.data.last || null,
          notify: face.data.notify || {}
        }
      : { ok: false, error: (face && face.error) || '人脸状态不可用', lastOkAt: faceH.lastOkAt || null },
    reportWatch: watch && watch.ok && watch.data && watch.data.watch
      ? {
          ok: true,
          updatedAt: watch.data.watch.updatedAt || null,
          accounts: Object.values(watch.data.watch.accounts || {}).map((a) => ({
            account: a.account, port: a.port, status: a.status,
            consecutiveBad: a.consecutiveBad, totalOk: a.totalOk, totalBad: a.totalBad,
            lastStatus: a.lastStatus, lastIsPassed: a.lastIsPassed, lastSnippet: a.lastSnippet,
            lastSeenAt: a.lastSeenAt, alert: a.alert || null, error: a.error || null
          }))
        }
      : { ok: false, error: (watch && watch.error) || (watch && watch.data && watch.data.reason) || 'report-watch 不可用', lastOkAt: watchH.lastOkAt || null },
    live: { debugOk: debug.ok, debugLastOkAt: debugH.lastOkAt || null, answers: recent },
    alerts: activeAlerts,
    alertRules: RULES,
    sources: [...sourceHealth.values()].map((s) => ({ id: s.id, ok: s.ok, lastOkAt: s.lastOkAt, lastError: s.lastError }))
  }
}

// ---------- 趋势聚合 ----------
function buildTrends(range, metric) {
  const now = Date.now()
  const buckets = []
  let step = 3600000, count = 24
  if (range === '7d') { step = 86400000; count = 7 }
  else if (range === '30d') { step = 86400000; count = 30 }
  const start = now - step * count
  const map = new Map()
  for (let i = 0; i < count; i++) {
    const t = start + i * step
    const label = range === '24h' ? (tzParts(t).h + ':00') : (tzParts(t).mo + '-' + tzParts(t).d)
    const b = { t, label, cost: 0, count: 0, msSum: 0, availSum: 0, availN: 0 }
    map.set(i, b); buckets.push(b)
  }
  for (const a of answers) {
    const ts = new Date(a.at).getTime()
    if (ts < start) continue
    const i = Math.floor((ts - start) / step)
    if (i < 0 || i >= count) continue
    const b = buckets[i]
    b.cost += a.cost; b.count++; b.msSum += a.ms
  }
  for (const s of samples) {
    if (s.t < start) continue
    const i = Math.floor((s.t - start) / step)
    if (i < 0 || i >= count) continue
    const b = buckets[i]
    b.availSum += s.relayOk ? 1 : 0; b.availN++
  }
  return {
    range, metric, step,
    buckets: buckets.map((b) => ({
      t: b.t, label: b.label, cost: b.cost, count: b.count,
      avgMs: b.count ? Math.round(b.msSum / b.count) : null,
      avail: b.availN ? b.availSum / b.availN : null,
      availSamples: b.availN
    })),
    hasAnswers: answers.length > 0,
    hasSamples: samples.length > 0,
    sampleCount: samples.length
  }
}

// ---------- 答题检索 ----------
function searchAnswers(q) {
  const kw = (q.get('q') || '').trim().toLowerCase()
  const type = q.get('type') || ''
  const model = q.get('model') || ''
  const status = q.get('status') || ''
  const from = q.get('from') ? new Date(q.get('from')).getTime() : null
  const to = q.get('to') ? new Date(q.get('to')).getTime() : null
  const sort = q.get('sort') || 'time_desc'
  const page = Math.max(1, Number(q.get('page') || 1))
  const pageSize = Math.min(200, Math.max(5, Number(q.get('pageSize') || 20)))

  let rows = answers
  if (kw) rows = rows.filter((a) => a.q.toLowerCase().includes(kw) || a.answer.toLowerCase().includes(kw))
  if (type) rows = rows.filter((a) => a.type === type)
  if (model) rows = rows.filter((a) => a.model === model)
  if (status) rows = rows.filter((a) => (status === 'ok' ? a.ok : !a.ok))
  if (from !== null && Number.isFinite(from)) rows = rows.filter((a) => new Date(a.at).getTime() >= from)
  if (to !== null && Number.isFinite(to)) rows = rows.filter((a) => new Date(a.at).getTime() <= to)

  const cmp = {
    time_desc: (x, y) => y.at.localeCompare(x.at),
    time_asc: (x, y) => x.at.localeCompare(y.at),
    cost_desc: (x, y) => y.cost - x.cost,
    ms_desc: (x, y) => y.ms - x.ms
  }[sort] || ((x, y) => y.at.localeCompare(x.at))
  rows = rows.slice().sort(cmp)

  const total = rows.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const p = Math.min(page, totalPages)
  const slice = rows.slice((p - 1) * pageSize, p * pageSize)
  const typeCounts = {}
  for (const a of answers) typeCounts[a.type] = (typeCounts[a.type] || 0) + 1
  const modelCounts = {}
  for (const a of answers) modelCounts[a.model] = (modelCounts[a.model] || 0) + 1
  const costSum = slice.reduce((s, a) => s + a.cost, 0)
  return { total, page: p, pageSize, totalPages, rows: slice, typeCounts, modelCounts, sliceCost: costSum, filteredCount: total }
}

// ---------- 采集循环 + SSE ----------
let latest = null
let tick = 0
const clients = new Set()
let relayDownSince = 0
let browserDownSince = 0
const browserDownSinceMap = new Map()   // account id -> 首次发现该账号浏览器掉线的时间

async function tickOnce() {
  const [relay, debug, face, watch] = await Promise.all([collectRelay(), collectDebug(), collectFace(), collectWatch()])
  const usage = parseAnswers(false)
  const browsers = await probeCdpPorts(collectBrowsers())
  const browser = browsers[0] || { locked: false, profileExists: false }
  const script = collectScript(browsers)
  const watchdog = collectWatchdog()
  const startup = collectStartup()
  const now = Date.now()

  if (relay.ok) { if (relayDownSince) relayDownSince = 0 } else if (!relayDownSince) relayDownSince = now
  // 每个账号独立维护「掉线起点」，互不掩盖
  const downSince = {}
  for (const b of browsers) {
    if (b.locked) continue
    if (!b.profileExists) continue
    if (!browserDownSinceMap.has(b.id)) browserDownSinceMap.set(b.id, now)
    downSince[b.id] = browserDownSinceMap.get(b.id)
  }
  for (const k of [...browserDownSinceMap.keys()]) if (!browsers.some((b) => b.id === k && !b.locked)) browserDownSinceMap.delete(k)
  if (browsers.some((b) => b.locked)) { if (browserDownSince) browserDownSince = 0 } else if (!browserDownSince && browser.profileExists) browserDownSince = now

  const lastReq = usage.ok ? usage.agg.lastAt : null
  const reqAge = lastReq ? now - new Date(lastReq).getTime() : Infinity
  const storeAge = script.storeMtime ? now - script.storeMtime : Infinity
  const scriptIdleMs = Math.min(reqAge, storeAge)
  const watchdogOk = watchdog.found && now - watchdog.stat.mtime < RULES.watchdogStaleSec * 1000
  const recentSlice = answers.slice(-RULES.answerErrorWindow)
  const recentErrors = recentSlice.filter((a) => !a.ok).length

  evalRules({
    relay, face, watch, usageOk: usage.ok, todayCost: usage.ok ? usage.agg.todayCost : 0,
    browserOk: browsers.some((b) => b.locked), browserExists: browsers.some((b) => b.profileExists), browserDownSince,
    browsers, browserDownSinceMap: downSince,
    scriptActive: scriptIdleMs < 600000, scriptIdleMs, watchdogOk,
    recentErrors, relayDownSince
  })

  maybeSample({
    relayOk: relay.ok, relayMs: relay.ms, browserOk: browsers.some((b) => b.locked),
    browserCount: browsers.length, browserRunning: browsers.filter((b) => b.locked).length,
    scriptActive: scriptIdleMs < 600000, watchdogOk,
    todayCost: usage.ok ? usage.agg.todayCost : 0,
    totalCost: usage.ok ? usage.agg.totalCost : 0,
    totalCount: usage.ok ? usage.agg.totalCount : 0
  })

  latest = buildSnapshot({ relay, debug, face, watch, usage, browser, browsers, script, watchdog, startup })
  tick++
  const payload = 'data: ' + JSON.stringify(latest) + '\n\n'
  for (const res of clients) { try { res.write(payload) } catch {} }
  return latest
}

let timer = null
function schedule() {
  clearTimeout(timer)
  const interval = clients.size > 0 ? 3000 : 10000
  timer = setTimeout(async () => { try { await tickOnce() } catch (e) { console.error(e) } schedule() }, interval)
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' }
const json = (res, obj, code) => { res.writeHead(code || 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)) }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + HOST)

  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    res.write(': connected\n\n')
    if (latest) res.write('data: ' + JSON.stringify(latest) + '\n\n')
    clients.add(res)
    req.on('close', () => clients.delete(res))
    schedule()
    return
  }
  if (url.pathname === '/api/snapshot') {
    return json(res, latest || (await tickOnce()))
  }
  if (url.pathname === '/api/answers') {
    return json(res, searchAnswers(url.searchParams))
  }
  if (url.pathname === '/api/trends') {
    return json(res, buildTrends(url.searchParams.get('range') || '24h', url.searchParams.get('metric') || 'cost'))
  }
  if (url.pathname === '/api/alerts') {
    return json(res, { ts: Date.now(), tsLocal: isoLocal(Date.now()), alerts: activeAlerts, rules: RULES })
  }
  if (url.pathname === '/api/alerts/ack' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try {
        const b = JSON.parse(body || '{}')
        const keys = Array.isArray(b.keys) ? b.keys : (b.key ? [b.key] : [])
        for (const k of keys) { const st = alertState.get(k); if (st) { st.acked = true; st.ackedAt = Date.now() } }
        activeAlerts = activeAlerts.map((a) => keys.includes(a.key) ? { ...a, acked: true, ackedAt: Date.now() } : a)
        alertRevision++
        persistAlerts()
        json(res, { ok: true, acked: keys, alerts: activeAlerts })
      } catch (e) { json(res, { ok: false, error: e.message }, 400) }
    })
    return
  }
  if (url.pathname === '/api/browser/open' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let account = DEFAULT_ACCOUNT
      try { const b = JSON.parse(body || '{}'); if (b.account) account = String(b.account) } catch {}
      const out = openBrowser(account)
      json(res, out, out.ok ? 200 : 400)
    })
    return
  }
  if (url.pathname === '/api/rules' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { const b = JSON.parse(body || '{}'); RULES = { ...RULES, ...b }; fs.writeFileSync(path.join(here, 'rules.json'), JSON.stringify(RULES, null, 2)); json(res, { ok: true, rules: RULES }) }
      catch (e) { json(res, { ok: false, error: e.message }, 400) }
    })
    return
  }
  if (url.pathname === '/api/health') {
    return json(res, { ok: true, uptime: process.uptime(), tick, answers: answers.length, samples: samples.length, answersRevision, alertRevision, tsLocal: isoLocal(Date.now()) })
  }

  let rel = url.pathname === '/' ? '/index.html' : url.pathname
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''))
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' })
    res.end(buf)
  })
})

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.error('port ' + PORT + ' already in use — monitor already running'); process.exit(0) }
  console.error(e); process.exit(1)
})

loadAlertState()
loadHistory()
server.listen(PORT, HOST, async () => {
  console.log('[' + new Date().toISOString() + '] ocs-monitor listening on http://' + HOST + ':' + PORT + '  relay=' + RELAY + '  pkg=' + PKG)
  try { await tickOnce() } catch (e) { console.error(e) }
  schedule()
})
