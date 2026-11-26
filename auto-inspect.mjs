#!/usr/bin/env node
/**
 * auto-inspect.mjs —— DSH 端「浏览器 + 人脸链路」自动监察与安全修复
 *
 * 设计原则（与任务硬性规则一一对应）：
 *  1. 本次改动全部为新增（本模块、inspect-plan.json、tests/auto-inspect.test.mjs），不改 monitor.mjs / server.mjs / 用户脚本 / 注册表；
 *     回滚 = 删掉这三者与运行期目录（tmp/auto-inspect/、_backup/auto-inspect/<runId>/、报告/自动监察/）。
 *  2. 监察窗口由 inspect-plan.json 的 window.start / window.end 决定（+08:00）。
 *  3. brush.at 到点后，按账号拉起浏览器并导航到课程页，由既有 OCS 脚本 + companion 自动开始学习；
 *     用视频 currentTime 是否推进来验证「刷课真的开始」，不靠猜。
 *  4. 报错先分类，再匹配 playbook；playbook 必须 precheck → 建立回滚点 → 执行 → 验证。
 *  5. 验证失败立即停止自动修复（state.halt），保留回滚点，等人工处理。
 *  6. 窗口结束自动生成 Markdown 报告（报告/自动监察/），含改动清单与回滚状态。
 *
 * 用法：
 *   node auto-inspect.mjs once                 # 只读体检，不修复
 *   node auto-inspect.mjs once --repair        # 体检 + 允许按预案修复（人工显式授权）
 *   node auto-inspect.mjs run                  # 按 inspect-plan.json 窗口运行（需 enabled=true）
 *   node auto-inspect.mjs run --force --start "2026-11-25T08:30:00+08:00" --end "..." --brush "..."
 *   node auto-inspect.mjs status               # 查看最近一次运行状态
 *   node auto-inspect.mjs report               # 用当前 state 重新生成报告
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CdpSession, listTargets } from './face.mjs'

const SELF = fileURLToPath(import.meta.url)
const HERE = path.dirname(SELF)
const PLAN_FILE = path.join(HERE, 'inspect-plan.json')
const RUNTIME_DIR = path.join(HERE, 'tmp', 'auto-inspect')
const STATE_FILE = path.join(RUNTIME_DIR, 'state.json')
const EVENTS_FILE = path.join(RUNTIME_DIR, 'events.jsonl')
const LOG_FILE = path.join(RUNTIME_DIR, 'inspect.log')
const BACKUP_ROOT = path.join(HERE, '_backup', 'auto-inspect')
const REPORT_DIR = path.join(HERE, '报告', '自动监察')
const ACCOUNTS_FILE = path.join(HERE, 'accounts.json')
const RELAY = 'http://127.0.0.1:8787'
const RELAY_PORT = 8787
const TZ = 'Asia/Shanghai'
const MAX_SAMPLES = 2000

const DEFAULT_PLAN = {
  version: 1,
  enabled: false,
  window: { start: '', end: '' },
  brush: { at: [], accounts: [], verifySec: 60, retry: 1 },
  tickSec: 60,
  repair: { enabled: false, allowMedium: false, consecutiveTicks: 2, maxAttemptsPerAlert: 2, cooldownSec: 900 },
  report: { autoOnEnd: true },
}

// ---------------- 基础工具 ----------------
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }) }
function nowIso() { return new Date().toISOString() }
function stamp(d = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(d)
}
function fileStamp(d = new Date()) { return stamp(d).replace(/[: ]/g, '-') }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback } }
function writeJsonAtomic(p, obj) {
  ensureDir(path.dirname(p))
  const tmp = p + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2))
  fs.renameSync(tmp, p)
}
function appendLine(p, line) { ensureDir(path.dirname(p)); fs.appendFileSync(p, line + '\n') }
function logLine(text) { appendLine(LOG_FILE, stamp() + '  ' + text) }
function sha256File(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') } catch { return '' } }
function shortHash(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 10) }
function redactUrl(u) {
  try {
    const x = new URL(String(u))
    const params = [...x.searchParams.keys()]
    if (!params.length) return x.origin + x.pathname + '（url#' + shortHash(u) + '）'
    return x.origin + x.pathname + '？' + params.map((k) => k + '=***').join('&') + '（url#' + shortHash(u) + '）'
  } catch { return '（无法解析的 URL#' + shortHash(u) + '）' }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
function errMsg(e) { return e && e.message ? e.message : String(e) }

function tcpOpen(port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port })
    let done = false
    const fin = (v) => { if (done) return; done = true; try { s.destroy() } catch {}; resolve(v) }
    s.setTimeout(timeoutMs, () => fin(false))
    s.once('connect', () => fin(true))
    s.once('error', () => fin(false))
  })
}

async function fetchJson(url, timeoutMs = 4000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  return await r.json()
}

async function waitFor(fn, timeoutMs, stepMs = 1500) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeoutMs) {
    try { last = await fn(); if (last) return last } catch (e) { last = errMsg(e) }
    await sleep(stepMs)
  }
  return null
}

// ---------------- 配置 ----------------
function loadPlan(args = {}) {
  const raw = readJson(PLAN_FILE, null) || {}
  const plan = {
    ...DEFAULT_PLAN, ...raw,
    window: { ...DEFAULT_PLAN.window, ...(raw.window || {}) },
    brush: { ...DEFAULT_PLAN.brush, ...(raw.brush || {}) },
    repair: { ...DEFAULT_PLAN.repair, ...(raw.repair || {}) },
    report: { ...DEFAULT_PLAN.report, ...(raw.report || {}) },
  }
  if (args.start) plan.window.start = args.start
  if (args.end) plan.window.end = args.end
  if (args.brush) plan.brush.at = String(args.brush).split(',').map((s) => s.trim()).filter(Boolean)
  if (args.accounts) plan.brush.accounts = String(args.accounts).split(',').map((s) => s.trim()).filter(Boolean)
  if (args.force) plan.enabled = true
  if (args['no-repair']) plan.repair.enabled = false
  return plan
}
function parseTs(s, label) {
  const t = Date.parse(String(s || ''))
  if (!Number.isFinite(t)) throw new Error(label + ' 不是合法时间：' + s)
  return t
}
function loadAccounts() {
  const out = []
  try {
    const j = readJson(ACCOUNTS_FILE, {})
    for (const a of Array.isArray(j.accounts) ? j.accounts : []) {
      if (!a || !a.id || a.enabled === false) continue
      out.push({ id: String(a.id), label: a.label ? String(a.label) : String(a.id), url: a.url ? String(a.url) : '', cdpPort: Number(a.cdpPort) || 0 })
    }
  } catch {}
  return out
}
function readBootUrl(name) {
  // boot-url*.txt 的约定是「# 开头的行为注释」，真实地址在注释之后；
  // 只取首行会把所有带注释头的 boot 文件读成空串（v2.1.1 之前的实际表现）。
  try {
    const lines = fs.readFileSync(path.join(HERE, name), 'utf8').split(/\r?\n/)
    for (const raw of lines) {
      const v = raw.trim()
      if (!v || v.startsWith('#')) continue
      if (/^https?:\/\//i.test(v) && !/REPLACE_ME/i.test(v) && !/example\.com/i.test(v)) return v
    }
  } catch {}
  return ''
}
// 解析顺序：本账号 boot 文件 → 本账号 accounts.json 里的 url → 全局 boot 文件。
// 关键：本账号有独立地址时绝不回退到全局地址，避免把 A 账号带到 B 的课程页。
function resolveCourseUrl(acc) {
  const id = typeof acc === 'string' ? acc : String(acc.id || '')
  const own = typeof acc === 'object' && acc ? String(acc.url || '') : ''
  const specificLocal = id === 'default' ? 'boot-url.local.txt' : 'boot-url-' + id + '.local.txt'
  const v1 = readBootUrl(specificLocal)
  if (v1) return { url: v1, from: specificLocal }
  if (/^https?:\/\//i.test(own) && !/REPLACE_ME/i.test(own) && !/example\.com/i.test(own)) return { url: own, from: 'accounts.json' }
  if (id !== 'default') {
    const globalLocal = readBootUrl('boot-url.local.txt')
    if (globalLocal) return { url: globalLocal, from: 'boot-url.local.txt（全局兜底）' }
    const specificTxt = readBootUrl('boot-url-' + id + '.txt')
    if (specificTxt) return { url: specificTxt, from: 'boot-url-' + id + '.txt' }
  }
  const plain = readBootUrl('boot-url.txt')
  if (plain) return { url: plain, from: 'boot-url.txt' }
  return null
}
function findUserscript() {
  try {
    const f = fs.readdirSync(HERE).filter((n) => /^OCS-.*\.user\.js$/.test(n)).sort().pop()
    return f ? { file: f, path: path.join(HERE, f), size: fs.statSync(path.join(HERE, f)).size } : null
  } catch { return null }
}

// ---------------- 探针 ----------------
async function probeRelay() {
  const t0 = Date.now()
  try {
    const d = await fetchJson(RELAY + '/health', 3000)
    return { ok: true, ms: Date.now() - t0, version: d.version, keyConfigured: d.keyConfigured !== false, model: d.model, warnings: Array.isArray(d.warnings) ? d.warnings : [] }
  } catch (e) { return { ok: false, ms: Date.now() - t0, error: errMsg(e) } }
}

async function probeFace() {
  try {
    const d = await fetchJson(RELAY + '/api/face/status', 5000)
    const last = d.last || null
    return {
      ok: true,
      popupFound: !!(d.popup && d.popup.found),
      popupVisible: !!(d.popup && d.popup.visible),
      popupAccount: d.popupAccount || '',
      autoEnabled: !!(d.auto && d.auto.enabled),
      autoRunning: !!(d.auto && d.auto.running),
      notifyConfigured: !!(d.notify && d.notify.configured),
      notifyReasons: (d.notify && d.notify.reasons) || [],
      lastDelivered: last ? last.delivered !== false : null,
      lastAt: last && last.ts ? Number(last.ts) : 0,
      lastDeliverDetail: last && last.deliverResult ? String(last.deliverResult.detail || '') : '',
      lastFail: (d.delivery && d.delivery.lastFail) || null,
      okCount: (d.delivery && d.delivery.okCount) || 0,
      failCount: (d.delivery && d.delivery.failCount) || 0,
      autoLastError: (d.auto && d.auto.lastError) || '',
    }
  } catch (e) { return { ok: false, error: errMsg(e) } }
}

async function probeWatch() {
  try {
    const d = await fetchJson(RELAY + '/api/report-watch', 5000)
    const accs = (d.watch && d.watch.accounts) ? Object.values(d.watch.accounts) : []
    return {
      ok: true,
      updatedAt: d.watch && d.watch.updatedAt,
      accounts: accs.map((a) => ({
        account: a.account, port: a.port, status: a.status,
        consecutiveBad: a.consecutiveBad || 0, alert: a.alert || null,
        lastOkAt: a.lastOkAt || '', lastStatus: a.lastStatus, error: a.error || '',
      })),
    }
  } catch (e) { return { ok: false, error: errMsg(e), accounts: [] } }
}

async function probeMonitor() {
  const hist = path.join(HERE, 'monitor', 'history.jsonl')
  let ageSec = null
  try { ageSec = Math.round((Date.now() - fs.statSync(hist).mtimeMs) / 1000) } catch {}
  return { historyAgeSec: ageSec, alive: ageSec !== null && ageSec < 60 }
}
async function probeWatchdog() {
  const p = path.join(process.env.TEMP || '', 'ocs-ai-relay-watchdog.log')
  try { const st = fs.statSync(p); return { path: p, ageSec: Math.round((Date.now() - st.mtimeMs) / 1000) } } catch { return { path: p, ageSec: null } }
}

const PAGE_EXPR = [
  '(function(){',
  '  function scan(w, d){',
  '    if (!w || d > 3) return null;',
  '    try {',
  '      var vs = w.document.querySelectorAll("video");',
  '      for (var i = 0; i < vs.length; i++) {',
  '        if (vs[i].currentTime > 0) return { t: Math.round(vs[i].currentTime * 10) / 10, paused: !!vs[i].paused, ended: !!vs[i].ended };',
  '      }',
  '      var fs = w.document.querySelectorAll("iframe");',
  '      for (var j = 0; j < fs.length; j++) { var r = scan(fs[j].contentWindow, d + 1); if (r) return r; }',
  '    } catch (e) {}',
  '    return null;',
  '  }',
  '  var v = scan(window, 0);',
  '  return JSON.stringify({ ocs: !!window.OCS, url: location.href, title: document.title, video: v });',
  '})()',
].join('\n')

async function evalPage(port, target, timeoutMs = 6000) {
  const s = await CdpSession.connect(target.webSocketDebuggerUrl)
  try {
    const r = await s.call('Runtime.evaluate', { expression: PAGE_EXPR, returnByValue: true, awaitPromise: true }, timeoutMs)
    const raw = r && r.result ? r.result.value : ''
    try { return JSON.parse(raw) } catch { return { ocs: false, url: String(raw || ''), title: '', video: null } }
  } finally { try { s.close() } catch {} }
}

function pickChaoxing(list) {
  const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page')
  const pri = [/studentstudy/i, /mooc-ans|ananas/i, /mooc1\.chaoxing\.com/i, /chaoxing/i]
  for (const re of pri) { const hit = pages.find((t) => re.test(String(t.url || ''))); if (hit) return hit }
  return null
}

async function probeBrowsers() {
  const out = []
  for (const acc of loadAccounts()) {
    const rec = { id: acc.id, label: acc.label, cdpPort: acc.cdpPort, open: false, pages: 0, page: '', title: '', ocs: false, video: null, error: '' }
    if (!acc.cdpPort) { rec.error = '未配置调试端口'; out.push(rec); continue }
    rec.open = await tcpOpen(acc.cdpPort)
    if (!rec.open) { rec.error = 'CDP 端口未监听（浏览器未运行）'; out.push(rec); continue }
    try {
      const list = await listTargets(acc.cdpPort)
      rec.pages = (list || []).filter((t) => t && t.type === 'page').length
      const t = pickChaoxing(list)
      if (!t) { rec.error = '没有超星页面'; out.push(rec); continue }
      rec.page = redactUrl(t.url)
      try {
        const st = await evalPage(acc.cdpPort, t)
        rec.ocs = !!st.ocs
        rec.title = String(st.title || '')
        rec.video = st.video || null
      } catch (e) { rec.error = '页面求值失败：' + errMsg(e) }
    } catch (e) { rec.error = errMsg(e) }
    out.push(rec)
  }
  return out
}

async function probeScript() {
  const s = findUserscript()
  if (!s) return { found: false }
  let storeAgeSec = null
  const profs = ['browser-profile-edge', ...loadAccounts().filter((a) => a.id !== 'default').map((a) => 'browser-profile-edge-' + a.id)]
  for (const prof of profs) {
    const p = path.join(HERE, prof, 'Default', 'Local Extension Settings', 'iikmkjmpaadaobahmlepeloendndfphd')
    try { const age = (Date.now() - fs.statSync(p).mtimeMs) / 1000; storeAgeSec = storeAgeSec === null ? age : Math.min(storeAgeSec, age) } catch {}
  }
  return { found: true, name: s.file, size: s.size, storeAgeSec: storeAgeSec === null ? null : Math.round(storeAgeSec) }
}

async function probeOnce() {
  const [relay, face, watch, browsers, monitor, watchdog, script] = await Promise.all([
    probeRelay(), probeFace(), probeWatch(), probeBrowsers(), probeMonitor(), probeWatchdog(), probeScript(),
  ])
  return { at: Date.now(), atLocal: stamp(), relay, face, watch, browsers, monitor, watchdog, script }
}

// ---------------- 告警分类（纯函数，便于单测） ----------------
function classify(h) {
  const out = []
  const add = (key, sev, title, detail, evidence) => out.push({ key, sev, title, detail, evidence: evidence || {} })
  if (h.relay && !h.relay.ok) add('relay_down', 'high', 'AI 中继不可用', '无法访问 /health：' + (h.relay.error || ''))
  if (h.relay && h.relay.ok) {
    if (h.relay.keyConfigured === false) add('relay_nokey', 'high', '中继未配置 API Key', 'keyConfigured=false，答题会失败')
    if ((h.relay.warnings || []).length) add('relay_warn', 'warn', '中继自检告警', h.relay.warnings.join(' / ').slice(0, 300))
    if (h.relay.ms > 20000) add('relay_slow', 'warn', '中继响应慢', '/health 耗时 ' + h.relay.ms + 'ms')
  }
  for (const b of h.browsers || []) {
    if (!b.open) add('browser_down:' + b.id, 'warn', '浏览器未运行 · ' + b.label, 'CDP ' + b.cdpPort + ' 未监听', { account: b.id })
    else if (b.error === '没有超星页面') add('browser_no_page:' + b.id, 'info', '浏览器在线但没有超星页面 · ' + b.label, b.error, { account: b.id })
  }
  if (h.script && h.script.found && h.script.storeAgeSec !== null && h.script.storeAgeSec > 1800) {
    add('script_idle', 'info', '用户脚本长时间无活动', '篡改猴存储 ' + Math.round(h.script.storeAgeSec / 60) + ' 分钟未更新')
  }
  if (h.monitor && h.monitor.historyAgeSec !== null && h.monitor.historyAgeSec > 120) {
    add('monitor_stale', 'info', '监控面板停止采样', 'history.jsonl 已 ' + h.monitor.historyAgeSec + ' 秒未更新')
  }
  if (h.watchdog && h.watchdog.ageSec !== null && h.watchdog.ageSec > 900) {
    add('watchdog_stale', 'warn', '看护任务心跳超时', '看护日志已 ' + Math.round(h.watchdog.ageSec / 60) + ' 分钟未更新')
  }
  const f = h.face || {}
  if (f.ok) {
    if (f.popupFound && !f.notifyConfigured) add('face_qr_stuck', 'high', '检测到人脸二维码但没有送达通道', (f.notifyReasons || []).join('；') || '送达通道未配置')
    if (f.autoEnabled === false) add('face_auto_off', 'warn', '人脸二维码自动探测已关闭', 'auto.enabled=false')
    else if (f.autoRunning === false) add('face_auto_stalled', 'high', '人脸二维码自动探测未运行', 'auto.running=false')
    if (f.autoLastError) add('face_auto_error', 'warn', '人脸二维码自动送达最近一次失败', String(f.autoLastError).slice(0, 300))
    if (f.lastDelivered === false) add('face_deliver_failed', 'warn', '人脸二维码最近一次未送达', f.lastDeliverDetail || 'delivered=false')
  } else if (h.relay && h.relay.ok) {
    add('face_probe_failed', 'warn', '人脸链路状态读取失败', f.error || '')
  }
  for (const a of (h.watch && h.watch.accounts) || []) {
    if (a.alert) add('report_failed:' + a.port, 'high', '观看进度上报失败 · ' + (a.account || a.port), '连续 ' + (a.alert.count || 2) + ' 次失败（HTTP ' + (a.alert.status || '?') + '）：' + String(a.alert.snippet || '').slice(0, 160), { port: a.port, account: a.account })
  }
  return out
}

// ---------------- 修复预案 ----------------
const PLAYBOOKS = [
  {
    id: 'relay-start', match: (k) => k === 'relay_down', risk: 'medium',
    title: '重启 AI 中继（端口 8787 未监听时）',
    precheck: async () => {
      if (await tcpOpen(RELAY_PORT)) return { ok: false, detail: '端口 8787 已监听，疑似只是 /health 慢，不重启' }
      return { ok: true, detail: '端口 8787 未监听，符合重启条件' }
    },
    apply: async () => {
      const vbs = path.join(HERE, 'start-hidden.vbs')
      if (!fs.existsSync(vbs)) throw new Error('缺少 start-hidden.vbs')
      const child = spawn('wscript.exe', [vbs], { cwd: HERE, detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
      return { detail: '已通过 start-hidden.vbs 拉起中继（spawn pid ' + child.pid + '）', pid: child.pid }
    },
    verify: async () => {
      const h = await waitFor(async () => { const r = await probeRelay(); return r.ok ? r : null }, 40000, 2000)
      return h ? { status: 'ok', detail: '/health 已恢复（' + h.ms + 'ms，v' + h.version + '）' } : { status: 'fail', detail: '40 秒内 /health 仍未恢复' }
    },
    rollback: () => ({ type: 'process', command: '按需停止本次拉起的 node server.mjs（netstat -ano | findstr :8787 查 PID 后 taskkill）', note: '仅重启服务，未改任何文件；正常状态本就应该运行' }),
  },
  {
    id: 'browser-launch', match: (k) => k.startsWith('browser_down:'), risk: 'low',
    title: '拉起指定账号浏览器（复用 open-browser-edge.ps1）',
    precheck: async (ctx) => {
      const acc = ctx.account
      if (!acc) return { ok: false, detail: '无法从告警键解析账号' }
      const brushAccs = ctx.plan.brush.accounts || []
      if (brushAccs.length && !brushAccs.includes(acc.id)) return { ok: false, detail: '账号 ' + acc.id + ' 不在本次监察的 brush.accounts 白名单内（留空=全部账号），仅记录告警，不自动拉起浏览器' }
      if (await tcpOpen(acc.cdpPort)) return { ok: false, detail: '账号 ' + acc.id + ' 端口已恢复，无需拉起' }
      if (!fs.existsSync(path.join(HERE, 'open-browser-edge.ps1'))) return { ok: false, detail: '缺少 open-browser-edge.ps1' }
      return { ok: true, detail: '账号 ' + acc.id + ' 的 CDP ' + acc.cdpPort + ' 未监听' }
    },
    apply: async (ctx) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(HERE, 'open-browser-edge.ps1'), '-Account', ctx.account.id], { cwd: HERE, detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
      return { detail: '已请求启动账号 ' + ctx.account.id + '（pid ' + child.pid + '）' }
    },
    verify: async (ctx) => {
      const ok = await waitFor(() => tcpOpen(ctx.account.cdpPort), 75000, 2500)
      return ok ? { status: 'ok', detail: 'CDP ' + ctx.account.cdpPort + ' 已监听' } : { status: 'fail', detail: '75 秒内 CDP 端口仍未监听' }
    },
    rollback: (ctx) => ({ type: 'process', command: '关闭账号 ' + (ctx.account ? ctx.account.id : '') + ' 的浏览器窗口（CDP Browser.close 或手动关闭）', note: '仅拉起窗口，不修改 profile/配置' }),
  },
  {
    id: 'page-reload', match: (k) => k.startsWith('report_failed:'), risk: 'low',
    title: '重载超星页面（修复观看进度上报 403）',
    precheck: async (ctx) => {
      const port = ctx.alert.evidence.port
      if (!(await tcpOpen(port))) return { ok: false, detail: '端口 ' + port + ' 未监听，交给浏览器预案处理' }
      const list = await listTargets(port)
      const t = pickChaoxing(list)
      if (!t) return { ok: false, detail: '没有超星页面可重载' }
      ctx.target = t
      return { ok: true, detail: '找到超星页面，可重载' }
    },
    apply: async (ctx) => {
      const s = await CdpSession.connect(ctx.target.webSocketDebuggerUrl)
      try {
        await s.call('Page.enable', {}, 5000)
        await s.call('Page.reload', { ignoreCache: true }, 8000)
      } finally { try { s.close() } catch {} }
      await sleep(8000)
      return { detail: '已 Page.reload 超星页面（不修改任何本地文件）' }
    },
    verify: async (ctx) => {
      try {
        const list = await listTargets(ctx.alert.evidence.port)
        const t = pickChaoxing(list)
        if (!t) return { status: 'pending', detail: '页面重载后暂未找到超星页面，待下一采样确认' }
        const st = await evalPage(ctx.alert.evidence.port, t)
        if (!st.ocs) return { status: 'pending', detail: '页面已加载但用户脚本尚未注入，待下一采样确认' }
        return { status: 'pending', detail: '页面已重载且脚本已注入；上报是否恢复以下一采样为准' }
      } catch (e) { return { status: 'pending', detail: '页面校验异常：' + errMsg(e) } }
    },
    rollback: () => ({ type: 'page', command: '无需回滚：仅刷新页面，不改配置/文件；已上报进度由平台侧保留', note: '若需回到原页面，可在该账号浏览器按 Alt+←' }),
  },
  {
    id: 'study-kick', match: (k) => k === 'script_idle', risk: 'low',
    title: '重新导航到课程页触发自动学习',
    precheck: async (ctx) => {
      const all = loadAccounts()
      const acc = all.find((a) => ctx.plan.brush.accounts.includes(a.id)) || all[0]
      if (!acc || !(await tcpOpen(acc.cdpPort))) return { ok: false, detail: '没有在线账号可导航' }
      const cur = await readVideoProgress(acc)
      if (cur && cur.video && !cur.video.paused) return { ok: false, detail: '账号 ' + acc.id + ' 视频正在播放（currentTime ' + cur.video.t + 's），无需导航，仅记录告警' }
      const u = resolveCourseUrl(acc)
      if (!u) return { ok: false, detail: '账号 ' + acc.id + ' 没有可用课程 URL（boot-url*.local.txt 未配置）' }
      ctx.kick = { account: acc, url: u }
      return { ok: true, detail: '账号 ' + acc.id + ' 将导航到 ' + redactUrl(u.url) }
    },
    apply: async (ctx) => {
      const ok = await navigateToCourse(ctx.kick.account, ctx.kick.url.url)
      if (!ok.ok) throw new Error(ok.detail)
      return { detail: ok.detail }
    },
    verify: async (ctx) => {
      const v = await waitFor(async () => {
        const r = await readVideoProgress(ctx.kick.account)
        return r && r.video && !r.video.paused ? r : null
      }, 45000, 5000)
      return v ? { status: 'pending', detail: '页面已导航且检测到播放器（currentTime ' + v.video.t + 's），以下一采样确认推进' } : { status: 'pending', detail: '页面已导航，播放器暂未确认，待下一采样' }
    },
    rollback: () => ({ type: 'page', command: '无需回滚：仅导航页面，不改配置/文件', note: '' }),
  },
]

function matchPlaybook(alertKey) { return PLAYBOOKS.find((p) => p.match(alertKey)) || null }

// ---------------- 浏览器/CDP 动作 ----------------
async function readVideoProgress(acc) {
  try {
    if (!(await tcpOpen(acc.cdpPort))) return null
    const t = pickChaoxing(await listTargets(acc.cdpPort))
    if (!t) return null
    return await evalPage(acc.cdpPort, t)
  } catch { return null }
}

async function navigateToCourse(acc, url) {
  try {
    if (!(await tcpOpen(acc.cdpPort))) {
      const launched = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(HERE, 'open-browser-edge.ps1'), '-Account', acc.id], { cwd: HERE, detached: true, stdio: 'ignore', windowsHide: true })
      launched.unref()
      const up = await waitFor(() => tcpOpen(acc.cdpPort), 75000, 2500)
      if (!up) return { ok: false, detail: '浏览器启动后 75 秒内 CDP 未监听' }
      await sleep(6000)
    }
    const list = await listTargets(acc.cdpPort)
    const t = pickChaoxing(list)
    if (!t) {
      const r = await fetch('http://127.0.0.1:' + acc.cdpPort + '/json/new?' + encodeURIComponent(url), { method: 'PUT', signal: AbortSignal.timeout(8000) })
      if (!r.ok) return { ok: false, detail: '无法新建标签页：HTTP ' + r.status }
      await sleep(6000)
    } else {
      const s = await CdpSession.connect(t.webSocketDebuggerUrl)
      try {
        await s.call('Page.enable', {}, 5000)
        await s.call('Page.navigate', { url }, 10000)
      } finally { try { s.close() } catch {} }
      await sleep(6000)
    }
    return { ok: true, detail: '已导航到课程页 ' + redactUrl(url) }
  } catch (e) { return { ok: false, detail: errMsg(e) } }
}

async function brushAccount(acc, verifySec) {
  const rec = { at: Date.now(), atLocal: stamp(), account: acc.id, label: acc.label, url: '', ok: false, detail: '', videoStart: null, videoEnd: null }
  // 已在播放的页面不打断：先观察 20 秒，确认 currentTime 真的在推进就直接算成功。
  const pre = await readVideoProgress(acc)
  if (pre && pre.video && !pre.video.paused && pre.video.t > 0) {
    rec.videoStart = pre.video.t
    rec.url = pre.url ? redactUrl(pre.url) : ''
    const t0 = Date.now()
    let p2 = pre
    let lastT = pre.video.t
    while (Date.now() - t0 < 20000) {
      await sleep(5000)
      p2 = await readVideoProgress(acc)
      if (!p2 || !p2.video) continue
      if (typeof p2.video.t === 'number') lastT = p2.video.t
      if (!p2.video.paused && p2.video.t > rec.videoStart + 1) {
        rec.ok = true
        rec.videoEnd = p2.video.t
        rec.detail = '页面已在播放，未打断（currentTime ' + rec.videoStart + 's → ' + p2.video.t + 's）'
        return rec
      }
    }
    // 20 秒内没能确认推进，但页面确实处于「正在播放」：按不打断原则不再下发导航，
    // 把判断交回人工（旧实现会继续往下走 navigate，把正在播的视频打断）。
    rec.videoEnd = lastT
    rec.detail = '页面已在播放但 20 秒内未确认进度推进（currentTime 停在 ' + lastT + 's，可能缓冲或被页面暂停）；按不打断原则跳过导航，请人工确认'
    return rec
  }
  const u = resolveCourseUrl(acc)
  if (!u) { rec.detail = '未配置课程 URL（本账号 boot 文件与 accounts.json 均无可用地址）'; return rec }
  rec.url = redactUrl(u.url)
  rec.urlFrom = u.from
  const nav = await navigateToCourse(acc, u.url)
  rec.detail = nav.detail
  if (!nav.ok) return rec
  const a = await readVideoProgress(acc)
  rec.videoStart = a && a.video ? a.video.t : null
  const deadline = Date.now() + Math.max(20000, verifySec * 1000)
  let last = a
  while (Date.now() < deadline) {
    await sleep(8000)
    last = await readVideoProgress(acc)
    if (last && last.video && !last.video.paused) {
      rec.videoEnd = last.video.t
      if (rec.videoStart === null || rec.videoEnd > rec.videoStart + 1) {
        rec.ok = true
        rec.detail = '播放器 currentTime 已推进（' + (rec.videoStart === null ? '起始未知' : rec.videoStart + 's') + ' → ' + rec.videoEnd + 's）'
        return rec
      }
    }
  }
  rec.videoEnd = last && last.video ? last.video.t : null
  rec.detail = '验证 ' + verifySec + ' 秒内未观察到 currentTime 推进' + (last && last.ocs ? '（脚本已注入）' : '（脚本未注入）')
  return rec
}

// ---------------- 状态机 ----------------
function loadState() {
  return readJson(STATE_FILE, null) || {
    runId: '', phase: 'idle', plannedStart: '', plannedEnd: '', startedAt: 0, endedAt: '', heartbeatAt: '',
    counters: { ticks: 0, alerts: 0, repairs: 0, repairsOk: 0, repairsFail: 0, escalations: 0, brushes: 0 },
    alerts: {}, repairs: [], brush: [], samples: [], pendingVerify: [], halt: null, baseline: null, lastHealth: null,
  }
}
function saveState(s) {
  s.heartbeatAt = nowIso()
  if (s.samples.length > MAX_SAMPLES) s.samples = s.samples.slice(-MAX_SAMPLES)
  writeJsonAtomic(STATE_FILE, s)
}
function event(type, data) { appendLine(EVENTS_FILE, JSON.stringify({ t: Date.now(), iso: nowIso(), local: stamp(), type, ...data })) }

function applyAlerts(state, alerts) {
  const now = Date.now()
  const seen = new Set()
  for (const a of alerts) {
    seen.add(a.key)
    let rec = state.alerts[a.key]
    if (!rec) {
      rec = { key: a.key, sev: a.sev, title: a.title, detail: a.detail, firstAt: now, firstLocal: stamp(), lastAt: now, count: 0, status: 'open', attempts: 0, repairIds: [] }
      state.alerts[a.key] = rec
      state.counters.alerts++
      event('alert-open', { key: a.key, sev: a.sev, title: a.title, detail: a.detail })
      logLine('[ALERT] ' + a.key + ' ' + a.title + ' —— ' + a.detail)
    }
    rec.sev = a.sev; rec.title = a.title; rec.detail = a.detail
    rec.lastAt = now; rec.count++
    if (rec.status === 'recovered' || rec.status === 'repaired') rec.status = 'open'
  }
  for (const [k, rec] of Object.entries(state.alerts)) {
    if (seen.has(k)) continue
    if (rec.status === 'open' || rec.status === 'repair-failed') {
      rec.status = 'recovered'; rec.recoveredAt = now; rec.recoveredLocal = stamp()
      event('alert-recovered', { key: k, title: rec.title })
      logLine('[OK] ' + k + ' 已恢复')
    }
  }
}

function backupSnapshot(state) {
  const dir = path.join(BACKUP_ROOT, state.runId)
  ensureDir(dir)
  const files = ['inspect-plan.json', 'accounts.json', 'monitor/rules.json', 'server.mjs', 'monitor/monitor.mjs', 'open-browser-edge.ps1']
  const userjs = findUserscript()
  if (userjs) files.push(userjs.file)
  const manifest = { runId: state.runId, at: nowIso(), atLocal: stamp(), root: HERE, files: [] }
  for (const rel of files) {
    const p = path.join(HERE, rel)
    let st = null
    try { st = fs.statSync(p) } catch {}
    manifest.files.push({ path: rel, existed: !!st, sha256: st ? sha256File(p) : '', size: st ? st.size : 0, mtime: st ? new Date(st.mtimeMs).toISOString() : '' })
  }
  writeJsonAtomic(path.join(dir, 'manifest.json'), manifest)
  return { dir, manifest }
}

async function executeRepair(state, alert, pb, ctx) {
  state.counters.repairs++
  const id = 'R-' + String(state.counters.repairs).padStart(3, '0')
  const rec = {
    id, at: Date.now(), atLocal: stamp(), alertKey: alert.key, playbook: pb.id, title: pb.title, risk: pb.risk,
    precheck: null, backup: { dir: path.join(BACKUP_ROOT, state.runId), note: '启动时快照 + 本次修复前哈希' },
    action: null, result: null, verify: { status: 'pending', detail: '' }, rollback: null, status: 'running',
  }
  state.repairs.push(rec)
  saveState(state)
  try {
    rec.precheck = await pb.precheck(ctx)
    if (!rec.precheck.ok) {
      rec.status = 'skipped'; rec.result = { ok: false, detail: rec.precheck.detail }
      event('repair-skip', { id, alert: alert.key, playbook: pb.id, reason: rec.precheck.detail })
      logLine('[SKIP] ' + id + ' ' + pb.id + '：' + rec.precheck.detail)
      return rec
    }
    const pre = backupSnapshot(state)
    rec.backup = { dir: pre.dir, manifest: 'manifest.json', note: '仅进程/页面动作，不修改文件；快照用于事后核对' }
    rec.action = await pb.apply(ctx)
    rec.result = { ok: true, detail: rec.action.detail }
    const v = await pb.verify(ctx)
    rec.verify = { ...v, at: nowIso(), atLocal: stamp() }
    rec.rollback = pb.rollback(ctx)
    if (v.status === 'ok') { rec.status = 'verified'; state.counters.repairsOk++; alert.status = 'repaired' }
    else if (v.status === 'pending') {
      rec.status = 'pending-verify'
      state.pendingVerify.push({ repairId: id, alertKey: alert.key, playbook: pb.id, deadline: Date.now() + 180000, checks: 0 })
    } else {
      rec.status = 'verify-failed'; state.counters.repairsFail++
      state.halt = { at: nowIso(), atLocal: stamp(), reason: id + ' ' + pb.id + ' 验证失败：' + v.detail }
      event('halt', { reason: state.halt.reason })
      logLine('[HALT] 修复验证失败，停止自动修复：' + state.halt.reason)
    }
    event('repair', { id, alert: alert.key, playbook: pb.id, risk: pb.risk, precheck: rec.precheck, action: rec.action, verify: rec.verify, rollback: rec.rollback, status: rec.status })
    logLine('[REPAIR] ' + id + ' ' + pb.id + ' → ' + rec.status + '；' + (v.detail || ''))
    return rec
  } catch (e) {
    rec.status = 'error'; rec.result = { ok: false, detail: errMsg(e) }
    state.halt = { at: nowIso(), atLocal: stamp(), reason: id + ' ' + pb.id + ' 执行异常：' + errMsg(e) }
    event('repair-error', { id, alert: alert.key, playbook: pb.id, error: errMsg(e) })
    logLine('[ERROR] ' + id + ' ' + pb.id + '：' + errMsg(e) + '；停止自动修复')
    return rec
  } finally { saveState(state) }
}

async function maybeRepair(state, alerts, health, plan, opts) {
  if (!opts.allowRepair) return
  if (!plan.repair.enabled) { logLine('[NOTE] 修复开关未开启（repair.enabled=false），仅记录不修复'); return }
  if (state.halt) return
  const now = Date.now()
  for (const a of alerts) {
    const rec = state.alerts[a.key]
    if (!rec) continue
    if (rec.status === 'repaired') continue
    if (rec.attempts >= plan.repair.maxAttemptsPerAlert) { rec.status = 'escalated'; continue }
    if (now - (rec.lastAttemptAt || 0) < plan.repair.cooldownSec * 1000) continue
    if (rec.count < (plan.repair.consecutiveTicks || 2)) continue
    const pb = matchPlaybook(a.key)
    if (!pb) {
      if (rec.status !== 'escalated') {
        rec.status = 'escalated'; state.counters.escalations++
        event('escalate', { key: a.key, title: a.title, reason: '无匹配预案' })
        logLine('[ESCALATE] ' + a.key + ' 无匹配预案，等人工')
      }
      continue
    }
    if (pb.risk === 'medium' && !plan.repair.allowMedium) {
      rec.status = 'escalated'
      event('escalate', { key: a.key, reason: '预案 ' + pb.id + ' 为中风险，未获 allowMedium 授权' })
      continue
    }
    const acc = a.evidence && a.evidence.account ? loadAccounts().find((x) => x.id === a.evidence.account) : null
    rec.attempts++; rec.lastAttemptAt = now
    const r = await executeRepair(state, rec, pb, { alert: a, account: acc, plan, health, state })
    rec.repairIds.push(r.id)
  }
}

function checkPendingVerify(state, alerts) {
  if (!state.pendingVerify.length) return
  const keys = new Set(alerts.map((a) => a.key))
  const keep = []
  for (const p of state.pendingVerify) {
    p.checks++
    const rec = state.repairs.find((r) => r.id === p.repairId)
    if (!keys.has(p.alertKey)) {
      if (rec) { rec.verify = { status: 'ok', detail: '后续采样确认告警已清除', at: nowIso(), atLocal: stamp() }; rec.status = 'verified' }
      state.counters.repairsOk++
      event('verify-ok', { repairId: p.repairId, alert: p.alertKey, detail: '告警已清除' })
      logLine('[VERIFY] ' + p.repairId + ' 告警 ' + p.alertKey + ' 已清除')
      continue
    }
    if (Date.now() > p.deadline || p.checks >= 3) {
      if (rec) { rec.verify = { status: 'fail', detail: '3 个采样周期内告警仍未清除', at: nowIso(), atLocal: stamp() }; rec.status = 'verify-failed' }
      state.counters.repairsFail++
      state.halt = { at: nowIso(), atLocal: stamp(), reason: p.repairId + ' 延迟验证失败：' + p.alertKey + ' 仍存在' }
      event('halt', { reason: state.halt.reason })
      logLine('[HALT] ' + state.halt.reason)
      continue
    }
    keep.push(p)
  }
  state.pendingVerify = keep
}

// ---------------- 主检测循环 ----------------
async function tick(state, plan, opts = {}) {
  const health = await probeOnce()
  state.counters.ticks++
  state.lastHealth = health
  const alerts = classify(health)
  applyAlerts(state, alerts)
  checkPendingVerify(state, alerts)
  if (opts.allowRepair) await maybeRepair(state, alerts, health, plan, opts)
  state.samples.push({
    t: health.at, local: health.atLocal,
    relayOk: health.relay.ok, relayMs: health.relay.ms,
    facePopup: !!health.face.popupFound, faceAuto: !!health.face.autoRunning,
    watchAlerts: (health.watch.accounts || []).filter((a) => a.alert).length,
    browsers: (health.browsers || []).map((b) => ({ id: b.id, open: b.open, ocs: b.ocs, video: b.video ? b.video.t : null })),
    alertKeys: alerts.map((a) => a.key),
  })
  saveState(state)
  return { health, alerts }
}

function summarize(health) {
  const lines = []
  lines.push('中继：' + (health.relay.ok ? '在线 v' + health.relay.version + '（' + health.relay.ms + 'ms）' : '不可用（' + health.relay.error + '）'))
  lines.push('人脸：' + (health.face.ok
    ? ('自动探测' + (health.face.autoRunning ? '运行中' : '未运行') + '，弹窗' + (health.face.popupFound ? '存在' : '未检出') + '，最近送达' + (health.face.lastDelivered === null ? '无记录' : (health.face.lastDelivered ? '成功' : '失败')))
    : ('读取失败：' + health.face.error)))
  for (const b of health.browsers) lines.push('浏览器 ' + b.id + '：' + (b.open ? ((b.ocs ? '脚本已注入' : '在线/脚本未注入') + (b.video ? '，视频 ' + b.video.t + 's' : '')) : '未运行'))
  return lines.join('\n')
}

// ---------------- 报告 ----------------
function listInterventions() {
  try {
    return fs.readFileSync(path.join(RUNTIME_DIR, 'interventions.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

function table(headers, rows) {
  const esc = (s) => String(s === undefined || s === null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
  return ['| ' + headers.join(' | ') + ' |', '| ' + headers.map(() => '---').join(' | ') + ' |', ...rows.map((r) => '| ' + r.map(esc).join(' | ') + ' |')].join('\n')
}

function buildReport(state, reason) {
  const s = state
  const h = s.lastHealth || {}
  const alerts = Object.values(s.alerts || {})
  const repairs = s.repairs || []
  const brushes = s.brush || []
  const files = ['accounts.json', 'monitor/rules.json', 'server.mjs', 'monitor/monitor.mjs', 'open-browser-edge.ps1']
  const uj = findUserscript()
  if (uj) files.push(uj.file)
  const nowHashes = files.map((rel) => {
    const p = path.join(HERE, rel)
    let st = null
    try { st = fs.statSync(p) } catch {}
    return { path: rel, existed: !!st, sha256: st ? sha256File(p) : '' }
  })
  const changed = []
  const baseFiles = (s.baseline && s.baseline.manifest && s.baseline.manifest.files) || (s.baseline && s.baseline.files) || []
  if (Array.isArray(baseFiles)) {
    for (const b of baseFiles) {
      const n = nowHashes.find((x) => x.path === b.path)
      if (b.sha256 && n && n.sha256 && b.sha256 !== n.sha256) changed.push(b.path)
    }
  }
  const openAlerts = alerts.filter((a) => a.status === 'open' || a.status === 'repair-failed' || a.status === 'escalated')
  const md = []
  md.push('# 自动监察报告')
  md.push('')
  md.push('> 生成时间：' + stamp() + '（Asia/Shanghai） · 运行 ID：`' + (s.runId || '未开始') + '` · 结束原因：' + reason)
  md.push('')
  md.push('## 1. 监察时间段')
  md.push('')
  md.push(table(['项目', '值'], [
    ['计划开始', s.plannedStart || '—'], ['计划结束', s.plannedEnd || '—'],
    ['实际开始', s.startedAt ? stamp(new Date(s.startedAt)) : '—'],
    ['实际结束', s.endedAt ? stamp(new Date(s.endedAt)) : stamp()],
    ['采样次数', s.counters.ticks], ['时区', 'Asia/Shanghai (UTC+8)'],
  ]))
  md.push('')
  md.push('## 2. 浏览器运行状况')
  md.push('')
  md.push(table(['账号', 'CDP', '状态', '超星页面', '用户脚本', '视频 currentTime'], (h.browsers || []).map((b) => [
    b.label + '（' + b.id + '）', b.cdpPort, b.open ? '在线' : '未运行', b.page || b.error || '—', b.ocs ? '已注入' : '未注入', b.video ? b.video.t + 's' : '—',
  ])))
  md.push('')
  md.push('## 3. 人脸相关链路')
  md.push('')
  const f = h.face || {}
  md.push(table(['检查项', '结果'], [
    ['状态接口 /api/face/status', f.ok ? '可读' : '读取失败：' + (f.error || '')],
    ['二维码弹窗', f.ok ? (f.popupFound ? ('存在（' + (f.popupVisible ? '可见' : '隐藏/已处理') + '，账号 ' + (f.popupAccount || '未知') + '）') : '未检出') : '—'],
    ['自动探测定时器', f.ok ? (f.autoRunning ? '运行中' : '未运行') : '—'],
    ['自动探测开关', f.ok ? (f.autoEnabled ? '开启' : '关闭') : '—'],
    ['送达通道', f.ok ? (f.notifyConfigured ? '已配置' : ('未配置（' + (f.notifyReasons || []).join('；') + '）')) : '—'],
    ['最近一次送达', f.ok ? (f.lastDelivered === null ? '无记录' : (f.lastDelivered ? ('成功（' + (f.lastAt ? stamp(new Date(f.lastAt)) : '') + '）') : ('失败：' + (f.lastDeliverDetail || '')))) : '—'],
    ['累计送达', f.ok ? ('成功 ' + (f.okCount || 0) + ' 次 / 失败 ' + (f.failCount || 0) + ' 次') : '—'],
    ['最近自动送达错误', f.ok && f.autoLastError ? String(f.autoLastError).slice(0, 200) : '无'],
  ]))
  md.push('')
  md.push('## 4. 发现的报错')
  md.push('')
  if (!alerts.length) md.push('监察期间未发现报错。')
  else md.push(table(['告警键', '级别', '首次发现', '最后发现', '次数', '状态', '说明'], alerts.map((a) => [
    a.key, a.sev, a.firstLocal || '', a.lastAt ? stamp(new Date(a.lastAt)) : '', a.count, a.status, a.detail,
  ])))
  md.push('')
  md.push('## 5. 匹配并执行的修复预案')
  md.push('')
  if (!repairs.length) md.push('未执行任何修复（' + (s.halt ? ('已进入人工处理状态：' + s.halt.reason) : '没有满足条件的报错，或修复开关未开启') + '）。')
  else md.push(table(['编号', '触发告警', '预案', '风险', '前置校验', '执行动作', '验证结果', '状态'], repairs.map((r) => [
    r.id, r.alertKey, r.playbook, r.risk,
    r.precheck ? ((r.precheck.ok ? '通过：' : '未通过：') + r.precheck.detail) : '—',
    r.action ? r.action.detail : (r.result ? r.result.detail : '—'),
    r.verify ? (r.verify.status + '：' + (r.verify.detail || '')) : '—', r.status,
  ])))
  md.push('')
  const acts = listInterventions()
  if (acts.length) {
    md.push('')
    md.push('人工干预记录（操作者写入，非自动修复）：')
    md.push('')
    md.push(table(['时间', '动作', '原因', '回滚方式'], acts.map((a) => [a.atLocal || '', a.action || '', a.reason || '', a.rollback || ''])))
  }
  md.push('')
  md.push('## 6. 监察过程中的改动清单')
  md.push('')
  md.push('- 本次改动全部为新增：`auto-inspect.mjs`、`inspect-plan.json`、`tests/auto-inspect.test.mjs`；运行期只创建 `tmp/`、`_backup/`、`报告/` 三个目录，不修改既有运行代码。')
  md.push('- 运行期数据写入 `tmp/auto-inspect/`（已 gitignore），回滚快照写入 `_backup/auto-inspect/' + s.runId + '/`（已 gitignore），本报告写入 `报告/自动监察/`（已 gitignore，不入库）。')
  md.push('- 修复动作仅限：重载页面、拉起浏览器窗口、拉起中继进程；均不写入 `server.mjs` / `monitor/monitor.mjs` / 用户脚本 / 注册表。')
  md.push('')
  md.push('关键文件哈希核对（监察开始 vs 现在）：')
  md.push('')
  md.push(table(['文件', '开始时', '现在', '结论'], files.map((rel) => {
    const b = baseFiles.find((x) => x.path === rel)
    const n = nowHashes.find((x) => x.path === rel)
    return [rel, b && b.sha256 ? b.sha256.slice(0, 12) : '—', n && n.sha256 ? n.sha256.slice(0, 12) : '—', b && n && b.sha256 && n.sha256 ? (b.sha256 === n.sha256 ? '未变更' : '已变更（非本模块）') : (b ? '开始缺失/现在存在' : '新增/缺失')]
  })))
  md.push('')
  md.push('## 7. 刷课执行记录')
  md.push('')
  if (!brushes.length) md.push('监察窗口内未触发刷课（未配置 brush.at 或尚未到点）。')
  else md.push(table(['时间', '账号', '动作', 'currentTime', '结果'], brushes.map((b) => [
    b.atLocal, b.account, b.url || b.detail, (b.videoStart === null ? '—' : b.videoStart + 's') + ' → ' + (b.videoEnd === null ? '—' : b.videoEnd + 's'), b.ok ? '成功' : ('失败：' + b.detail),
  ])))
  md.push('')
  if (brushes.length && repairs.some((r) => r.playbook === 'study-kick' && r.status === 'verify-failed')) {
    md.push('')
    const interrupted = Array.from(new Set(brushes.filter((b) => !b.ok).map((b) => b.account)))
    md.push('> 注：上表 ' + (interrupted.length ? interrupted.join('、') : '部分账号') + ' 的刷课记录与 study-kick 的页面导航在时间上重叠（navigate 打断了正在播放的视频）。需要保留进度时请人工回退页面并核对 currentTime；本模块不自动回退。')
  }
  md.push('')
  md.push('## 8. 回滚状态与遗留风险')
  md.push('')
  md.push('- 全局回滚：删除 `auto-inspect.mjs`、`inspect-plan.json`、`start-inspect-hidden.vbs`、`tests/auto-inspect.test.mjs`，再删除 `tmp/auto-inspect/`、`_backup/auto-inspect/' + s.runId + '/`；既有功能零改动。')
  if (repairs.length) {
    md.push('- 本次修复的回滚方式：')
    for (const r of repairs) md.push('  - `' + r.id + '`（' + r.playbook + '）：' + (r.rollback ? (r.rollback.command + (r.rollback.note ? '；' + r.rollback.note : '')) : '见执行记录'))
  }
  md.push('- 回滚点目录：`_backup/auto-inspect/' + s.runId + '/manifest.json`（含关键文件 SHA-256 快照）。')
  md.push('- 遗留风险：')
  if (s.halt) md.push('  - **自动修复已停止**：' + s.halt.reason + '。需人工确认后再恢复。')
  if (openAlerts.length) md.push('  - 仍有未闭环告警：' + openAlerts.map((a) => a.key + '(' + a.sev + ')').join('、') + (openAlerts.some((a) => a.sev === 'high') ? '，其中含高风险项，需人工处理。' : '，均为低风险观察项。'))
  if (changed.length) md.push('  - 检测到以下既有文件在监察期间发生变化（非本模块写入，请核对）：' + changed.join('、'))
  if (!s.halt && !openAlerts.length && !changed.length) md.push('  - 无未闭环高危项；自动修复未触发回滚。')
  md.push('')
  md.push('## 9. 结论')
  md.push('')
  const verdict = s.halt ? '需人工处理' : (openAlerts.some((a) => a.sev === 'high') ? '存在高风险未闭环项' : (openAlerts.length ? '有告警待观察' : '运行正常'))
  md.push('- 总体判定：**' + verdict + '**')
  md.push('- 中继：' + (h.relay && h.relay.ok ? '在线' : '不可用') + '；人脸链路：' + (h.face && h.face.ok ? (h.face.autoRunning && h.face.notifyConfigured ? '可用' : '存在缺口') : '不可读'))
  md.push('- 本报告只陈述实际执行过的动作；未执行的动作不写成已完成。')
  md.push('')
  md.push('---')
  md.push('生成器：`auto-inspect.mjs` · 报告目录：`报告/自动监察/`')
  return md.join('\n')
}

function writeReport(state, reason) {
  ensureDir(REPORT_DIR)
  const md = buildReport(state, reason)
  const name = '自动监察-' + fileStamp() + '.md'
  const p = path.join(REPORT_DIR, name)
  fs.writeFileSync(p, md)
  fs.writeFileSync(path.join(REPORT_DIR, '自动监察-最新.md'), md)
  event('report', { path: '报告/自动监察/' + name, reason })
  logLine('[REPORT] ' + p)
  return p
}

// ---------------- CLI ----------------
function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true
      out[k] = v
    } else out._.push(a)
  }
  return out
}

async function cmdOnce(args) {
  const plan = loadPlan(args)
  const state = loadState()
  if (!state.runId) state.runId = 'once-' + fileStamp()
  state.phase = 'once'
  if (!state.startedAt) state.startedAt = Date.now()
  if (!state.baseline) state.baseline = backupSnapshot(state)
  const { health, alerts } = await tick(state, plan, { allowRepair: !!args.repair && plan.repair.enabled })
  console.log('— 自动监察（单次体检）' + (args.repair ? ' · 含修复' : ' · 不修复') + ' —')
  console.log(summarize(health))
  console.log('告警：' + (alerts.length ? alerts.map((a) => a.key).join(', ') : '无'))
  const p = writeReport(state, '单次体检')
  console.log('报告：' + p)
  console.log('状态：' + STATE_FILE)
  return 0
}

async function cmdRun(args) {
  const plan = loadPlan(args)
  if (!plan.enabled) {
    console.error('监察计划未启用：请把 inspect-plan.json 的 enabled 改为 true，或加 --force。')
    return 2
  }
  const start = parseTs(plan.window.start, 'window.start')
  const end = parseTs(plan.window.end, 'window.end')
  if (end <= start) { console.error('window.end 必须晚于 window.start'); return 2 }
  const state = loadState()
  const prevRunId = state.runId
  if (prevRunId) {
    try {
      const dir = path.join(BACKUP_ROOT, prevRunId)
      ensureDir(dir)
      if (fs.existsSync(STATE_FILE)) fs.copyFileSync(STATE_FILE, path.join(dir, 'final-state.json'))
      if (fs.existsSync(EVENTS_FILE)) fs.copyFileSync(EVENTS_FILE, path.join(dir, 'events.jsonl'))
    } catch {}
  }
  state.runId = 'run-' + fileStamp()
  state.phase = 'waiting'
  state.plannedStart = plan.window.start
  state.plannedEnd = plan.window.end
  state.startedAt = 0
  state.endedAt = ''
  state.alerts = {}; state.repairs = []; state.brush = []; state.samples = []; state.pendingVerify = []
  state.halt = null
  state.counters = { ticks: 0, alerts: 0, repairs: 0, repairsOk: 0, repairsFail: 0, escalations: 0, brushes: 0 }
  state.baseline = backupSnapshot(state)
  saveState(state)
  logLine('[RUN] 计划 ' + plan.window.start + ' → ' + plan.window.end + '，runId=' + state.runId)
  console.log('监察计划：' + plan.window.start + ' → ' + plan.window.end + '（Asia/Shanghai）')
  if (plan.brush.at.length) console.log('刷课时间点：' + plan.brush.at.join('；'))

  let finishing = false
  const finish = async (why) => { if (finishing) return; finishing = true; await finishRun(state, plan, why) }
  process.on('SIGINT', () => { logLine('[STOP] 收到 Ctrl+C，提前结束并生成报告'); finish('人工中断').then(() => process.exit(0)) })

  const waitMs = start - Date.now()
  if (waitMs > 0) {
    console.log('等待开始：' + Math.ceil(waitMs / 60000) + ' 分钟…')
    while (Date.now() < start) await sleep(Math.min(30000, start - Date.now()))
  }
  state.phase = 'running'
  state.startedAt = Date.now()
  saveState(state)
  console.log('监察开始：' + stamp())
  logLine('[RUN] 监察开始')

  const brushDone = new Set()
  while (Date.now() <= end) {
    const { health, alerts } = await tick(state, plan, { allowRepair: plan.repair.enabled })
    console.log('[' + stamp() + '] 中继' + (health.relay.ok ? 'OK' : 'DOWN') + ' · 人脸' + (health.face.autoRunning ? 'OK' : '异常') + ' · 浏览器' + health.browsers.filter((b) => b.open).length + '/' + health.browsers.length + ' · 告警' + alerts.length)
    for (const at of plan.brush.at) {
      const t = Date.parse(at)
      if (!Number.isFinite(t) || brushDone.has(at)) continue
      if (Date.now() >= t && Date.now() - t <= 15 * 60000) {
        brushDone.add(at)
        const accounts = plan.brush.accounts.length ? loadAccounts().filter((a) => plan.brush.accounts.includes(a.id)) : loadAccounts()
        for (const acc of accounts) {
          const r = await brushAccount(acc, plan.brush.verifySec || 60)
          state.brush.push(r); state.counters.brushes++
          event('brush', r)
          logLine('[BRUSH] ' + acc.id + ' ' + (r.ok ? '成功' : '失败') + '：' + r.detail)
          console.log('刷课 ' + acc.id + '：' + (r.ok ? ('已开始（' + r.videoStart + 's→' + r.videoEnd + 's）') : ('失败 ' + r.detail)))
        }
        saveState(state)
      }
    }
    const left = end - Date.now()
    await sleep(Math.max(5000, Math.min((plan.tickSec || 60) * 1000, left)))
  }
  await finish('监察窗口结束')
  return 0
}

async function finishRun(state, plan, reason) {
  if (state.phase === 'ended') return
  state.phase = 'ended'
  state.endedAt = Date.now()
  await tick(state, plan, { allowRepair: false })
  const p = writeReport(state, reason)
  saveState(state)
  console.log('监察结束：' + stamp())
  console.log('报告：' + p)
  console.log('回滚点：' + path.join(BACKUP_ROOT, state.runId))
}

function cmdStatus() {
  const s = loadState()
  const open = Object.values(s.alerts || {}).filter((a) => a.status === 'open' || a.status === 'escalated' || a.status === 'repair-failed')
  console.log(JSON.stringify({
    runId: s.runId, phase: s.phase, plannedStart: s.plannedStart, plannedEnd: s.plannedEnd,
    startedAt: s.startedAt ? stamp(new Date(s.startedAt)) : '', endedAt: s.endedAt ? stamp(new Date(s.endedAt)) : '',
    ticks: s.counters ? s.counters.ticks : 0, repairs: (s.repairs || []).length, halt: s.halt,
    openAlerts: open.map((a) => ({ key: a.key, sev: a.sev, status: a.status, count: a.count })),
    lastHealthAt: s.lastHealth ? s.lastHealth.atLocal : '',
  }, null, 2))
  return 0
}

function cmdReport() {
  const s = loadState()
  if (!s.runId) { console.error('没有可用的监察状态'); return 2 }
  const p = writeReport(s, s.halt ? (String(s.halt.reason).startsWith('人工中止') ? s.halt.reason : '人工中止：' + s.halt.reason) : '手动生成')
  console.log(p)
  return 0
}

async function main() {
  ensureDir(RUNTIME_DIR); ensureDir(REPORT_DIR); ensureDir(BACKUP_ROOT)
  const args = parseArgs(process.argv.slice(2))
  const cmd = args._[0] || 'status'
  if (cmd === 'once') return cmdOnce(args)
  if (cmd === 'run') return cmdRun(args)
  if (cmd === 'status') return cmdStatus()
  if (cmd === 'report') return cmdReport()
  console.log('用法：node auto-inspect.mjs [once|run|status|report] [--repair] [--force --start ... --end ... --brush ...]')
  return 2
}

const isDirect = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(SELF)
if (isDirect) {
  main().then((c) => process.exit(c || 0)).catch((e) => { console.error('FATAL', e); try { logLine('[FATAL] ' + errMsg(e)) } catch {}; process.exit(1) })
}

export const __test = { classify, matchPlaybook, redactUrl, parseTs, loadPlan, readBootUrl, resolveCourseUrl }
