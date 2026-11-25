/**
 * report-watch.mjs —— 学习通「观看进度上报」健康探针（只读，不碰播放逻辑）。
 *
 * 背景：超星播放器每约 60 秒往 mooc-ans/multimedia/log 上报一次观看进度。
 *   正常：HTTP 200 + 响应体 {"isPassed":false|true,...}
 *   异常 403：响应体是一个「很抱歉，您没有权限访问这个页面！code=N」的 403 页面，
 *             这段时间的观看时长不入账（任务点会差几分钟），播放器随后弹
 *             「视频播放异常，请刷新重试 (code=N)」并暂停。
 *
 * 本模块通过 CDP 的 Network 域旁听这些响应，只做判定与记录：
 *   连续 2 次「非 200」或「响应体没有 isPassed」→ 记一条告警（report-watch.json / report-watch.log）。
 * 不注入页面、不改播放、不发任何请求给学习通。
 *
 * 用法：
 *   node report-watch.mjs                独立运行（每 5 秒巡检一次）
 *   import { startReportWatch } from './report-watch.mjs'   // 由 server.mjs 内嵌启动
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CdpSession, listTargets } from './face.mjs'

const selfPath = fileURLToPath(import.meta.url)
const here = path.dirname(selfPath)
const ACCOUNTS_FILE = path.join(here, 'accounts.json')
// 自测时用 env 指到临时路径，别把假 403 写进生产日志
const STATE_FILE = process.env.REPORT_WATCH_STATE || path.join(here, 'report-watch.json')
const LOG_FILE = process.env.REPORT_WATCH_LOG || path.join(here, 'report-watch.log')

const LOG_URL_RE = /\/mooc-ans\/multimedia\/log\//i
const BAD_THRESHOLD = 2
const TICK_MS = 5000
const SNIPPET_MAX = 160
const ENTRIES_MAX = 20

const isDirect = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(selfPath)

const state = {
  ts: 0,
  updatedAt: '',
  startedAt: new Date().toISOString(),
  accounts: {},
}
const sessions = new Map()

function nowIso() { return new Date().toISOString() }

function logLine(text) {
  try { fs.appendFileSync(LOG_FILE, nowIso() + ' ' + text + '\n') } catch {}
}

function readAccounts() {
  try {
    const j = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'))
    const list = Array.isArray(j.accounts) ? j.accounts : []
    return list
      .filter((a) => a && a.enabled !== false && Number(a.cdpPort) > 0)
      .map((a) => ({ account: String(a.id || ''), port: Number(a.cdpPort) }))
  } catch { return [] }
}

function ensureRecord(acc) {
  const key = String(acc.port)
  if (!state.accounts[key]) {
    state.accounts[key] = {
      account: acc.account,
      port: acc.port,
      status: 'unknown',
      consecutiveBad: 0,
      totalOk: 0,
      totalBad: 0,
      lastSeenAt: '',
      lastOkAt: '',
      lastBadAt: '',
      lastStatus: null,
      lastIsPassed: null,
      lastSnippet: '',
      alert: null,
      error: '',
      entries: [],
    }
  } else if (acc.account && state.accounts[key].account !== acc.account) {
    state.accounts[key].account = acc.account
  }
  return state.accounts[key]
}

function judge(status, body) {
  const text = String(body || '')
  const hasKey = /"isPassed"\s*:/.test(text)
  const m = text.match(/"isPassed"\s*:\s*(true|false)/)
  return {
    ok: status === 200 && hasKey,
    status,
    hasKey,
    isPassed: m ? m[1] === 'true' : null,
    snippet: text.replace(/\s+/g, ' ').slice(0, SNIPPET_MAX),
  }
}

function recordResult(rec, j) {
  const t = nowIso()
  rec.lastSeenAt = t
  rec.lastStatus = j.status
  rec.lastIsPassed = j.isPassed
  rec.lastSnippet = j.snippet
  rec.entries.push({ at: t, status: j.status, isPassed: j.isPassed, ok: j.ok })
  if (rec.entries.length > ENTRIES_MAX) rec.entries.shift()

  if (j.ok) {
    rec.totalOk += 1
    rec.lastOkAt = t
    rec.consecutiveBad = 0
    rec.status = 'ok'
    if (rec.alert) {
      logLine('[ok] ' + rec.account + ':' + rec.port + ' 上报恢复正常')
      rec.alert = null
    }
    return
  }

  rec.totalBad += 1
  rec.lastBadAt = t
  rec.consecutiveBad += 1
  rec.status = 'bad'
  const why = j.status !== 200 ? ('HTTP ' + j.status) : '响应里没有 isPassed'
  logLine('[bad] ' + rec.account + ':' + rec.port + ' ' + why + ' | ' + j.snippet)
  if (rec.consecutiveBad >= BAD_THRESHOLD && !rec.alert) {
    rec.alert = {
      code: 'report-failed',
      since: t,
      count: rec.consecutiveBad,
      status: j.status,
      reason: why,
      snippet: j.snippet,
    }
    logLine('[ALERT] ' + rec.account + ':' + rec.port + ' 连续 ' + rec.consecutiveBad + ' 次上报失败：' + why +
      ' —— 这段时间的观看时长不会入账，尽快重载/重开该账号浏览器（不要继续白播）')
  }
}

// 一个账号可能同时开着多个超星标签页（首页、课程列表、studentstudy…）。
// 视频播放器在 studentstudy 那个标签里，只挑第一个匹配到的会把旁听挂到错误页面（实测挂到过 www.chaoxing.com）。
// 因此：按优先级排序后，给每个超星页面都挂一个旁听会话。
const PAGE_PRIORITY = [/studentstudy/i, /mooc-ans|ananas/i, /mooc1\.chaoxing\.com/i, /chaoxing/i]
const MAX_TARGETS_PER_PORT = 6

function rankUrl(url) {
  const u = String(url || '')
  for (let i = 0; i < PAGE_PRIORITY.length; i++) if (PAGE_PRIORITY[i].test(u)) return i
  return PAGE_PRIORITY.length
}

function sessionKey(port, target) {
  return String(port) + ':' + String(target.id || target.webSocketDebuggerUrl || '')
}

async function onEvent(rec, sess, msg) {
  if (!msg || msg.method !== 'Network.responseReceived') return
  const params = msg.params || {}
  const resp = params.response || {}
  if (!LOG_URL_RE.test(String(resp.url || ''))) return
  let body = ''
  try {
    const r = await sess.call('Network.getResponseBody', { requestId: params.requestId }, 4000)
    body = r && r.body ? r.body : ''
  } catch { body = '' }
  recordResult(rec, judge(Number(resp.status) || 0, body))
  writeState()
}

async function attachTarget(acc, rec, target) {
  const key = sessionKey(acc.port, target)
  if (sessions.has(key)) return
  sessions.set(key, { connecting: true, session: null, targetUrl: String(target.url || '') })
  try {
    const sess = await CdpSession.connect(target.webSocketDebuggerUrl)
    await sess.call('Network.enable', {}, 5000)
    sess.onEvent((msg) => { onEvent(rec, sess, msg) })
    sess.socket.on('close', () => { sessions.delete(key) })
    sessions.set(key, { connecting: false, session: sess, targetUrl: String(target.url || '') })
    logLine('[attach] ' + rec.account + ':' + acc.port + ' ' + String(target.url || '').slice(0, 90))
  } catch (e) {
    sessions.delete(key)
    rec.error = (e && e.message) ? e.message : String(e)
  }
}

async function connect(acc, rec) {
  const port = acc.port
  let list = []
  try {
    list = await listTargets(port)
  } catch (e) {
    rec.error = 'CDP 连不上（浏览器没开？）：' + ((e && e.message) ? e.message : String(e))
    return
  }
  const pages = (Array.isArray(list) ? list : [])
    .filter((t) => t && t.type === 'page' && /chaoxing/i.test(String(t.url || '')))
  const liveKeys = new Set(pages.map((t) => sessionKey(port, t)))
  // 已经消失的标签页：断开会话，别把内存和旧 alert 挂着
  for (const key of [...sessions.keys()]) {
    if (!key.startsWith(port + ':') || liveKeys.has(key)) continue
    const s = sessions.get(key)
    try { if (s && s.session) s.session.close() } catch {}
    sessions.delete(key)
  }
  if (!pages.length) {
    rec.error = '没有找到超星页面（浏览器没开或不在学习通页面）'
    return
  }
  pages.sort((a, b) => rankUrl(a.url) - rankUrl(b.url))
  for (const t of pages.slice(0, MAX_TARGETS_PER_PORT)) await attachTarget(acc, rec, t)
  rec.error = ''
}

function writeState() {
  state.ts = Date.now()
  state.updatedAt = new Date().toISOString()
  const tmp = STATE_FILE + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
    fs.renameSync(tmp, STATE_FILE)
  } catch (e) {
    logLine('写状态文件失败：' + (e && e.message ? e.message : String(e)))
  }
}

// 供离线自测使用（不参与运行逻辑）
export const __test = { judge, recordResult, ensureRecord, state }

export function readWatchState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return null }
}

export function startReportWatch(opts = {}) {
  const tickMs = Math.max(2000, Number(opts.tickMs) || TICK_MS)
  const busy = new Set()
  const tick = () => {
    for (const acc of readAccounts()) {
      const rec = ensureRecord(acc)
      // 每轮都重新枚举目标：新开的标签页要挂上，关掉的要摘掉
      if (busy.has(acc.port)) continue
      busy.add(acc.port)
      connect(acc, rec).catch(() => {}).finally(() => busy.delete(acc.port))
    }
    writeState()
  }
  tick()
  const timer = setInterval(tick, tickMs)
  if (!isDirect && timer.unref) timer.unref()
  return {
    stop() {
      clearInterval(timer)
      for (const s of sessions.values()) {
        try { if (s.session) s.session.close() } catch {}
      }
      sessions.clear()
    },
    snapshot: () => state,
  }
}

if (isDirect) {
  logLine('[start] report-watch 独立运行')
  startReportWatch()
  console.log('report-watch 运行中：每 ' + (TICK_MS / 1000) + ' 秒巡检各账号 CDP 的 multimedia/log 响应')
  console.log('状态文件：' + STATE_FILE)
  console.log('日志文件：' + LOG_FILE)
}
