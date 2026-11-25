import test from 'node:test'
import assert from 'node:assert/strict'
import { __test } from '../auto-inspect.mjs'

const { classify, matchPlaybook, redactUrl, parseTs, loadPlan } = __test

test('classify: 中继不可用 + 浏览器掉线 + 人脸缺口 + 上报失败', () => {
  const h = {
    relay: { ok: false, error: 'ECONNREFUSED' },
    browsers: [{ id: 'accB', label: '第二账号', cdpPort: 9223, open: false, error: 'CDP 端口未监听' }],
    face: { ok: true, popupFound: true, notifyConfigured: false, notifyReasons: ['无通道'], autoEnabled: true, autoRunning: true, lastDelivered: null },
    watch: { accounts: [{ account: 'accD', port: 9225, alert: { count: 2, status: 403, snippet: '403' } }] },
    script: { found: true, storeAgeSec: 10 },
    monitor: { historyAgeSec: 5 },
    watchdog: { ageSec: 5 },
  }
  const keys = classify(h).map((a) => a.key)
  assert.ok(keys.includes('relay_down'))
  assert.ok(keys.includes('browser_down:accB'))
  assert.ok(keys.includes('face_qr_stuck'))
  assert.ok(keys.includes('report_failed:9225'))
  assert.ok(!keys.includes('script_idle'))
})

test('classify: 全部正常时无告警', () => {
  const h = {
    relay: { ok: true, ms: 20, keyConfigured: true, warnings: [] },
    browsers: [{ id: 'accD', label: '第四账号', cdpPort: 9225, open: true, ocs: true, video: { t: 12 } }],
    face: { ok: true, popupFound: false, notifyConfigured: true, autoEnabled: true, autoRunning: true, lastDelivered: true },
    watch: { accounts: [{ account: 'accD', port: 9225, alert: null }] },
    script: { found: true, storeAgeSec: 10 },
    monitor: { historyAgeSec: 5 },
    watchdog: { ageSec: 5 },
  }
  assert.deepEqual(classify(h), [])
})

test('matchPlaybook: 报错键到预案一一匹配', () => {
  assert.equal(matchPlaybook('relay_down').id, 'relay-start')
  assert.equal(matchPlaybook('browser_down:accC').id, 'browser-launch')
  assert.equal(matchPlaybook('report_failed:9225').id, 'page-reload')
  assert.equal(matchPlaybook('script_idle').id, 'study-kick')
  assert.equal(matchPlaybook('face_qr_stuck'), null)
  assert.equal(matchPlaybook('face_auto_stalled'), null)
})

test('redactUrl: 参数全部打码，保留 origin/path', () => {
  const out = redactUrl('https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1&courseId=2&enc=secret')
  assert.match(out, /^https:\/\/mooc1\.chaoxing\.com\/mycourse\/studentstudy/)
  assert.ok(!out.includes('secret'))
  assert.ok(!out.includes('courseId=2'))
  assert.match(out, /courseId=\*\*\*/)
})

test('parseTs: 合法 ISO 可解析，非法值抛错', () => {
  assert.equal(parseTs('2026-11-25T08:00:00+08:00', 't'), Date.parse('2026-11-25T08:00:00+08:00'))
  assert.throws(() => parseTs('not-a-time', 't'), /不是合法时间/)
})

test('loadPlan: 默认值合并与命令行覆盖', () => {
  const p = loadPlan({ start: '2026-11-25T08:00:00+08:00', end: '2026-11-25T10:00:00+08:00', brush: '2026-11-25T08:05:00+08:00', force: true })
  assert.equal(p.enabled, true)
  assert.equal(p.window.start, '2026-11-25T08:00:00+08:00')
  assert.deepEqual(p.brush.at, ['2026-11-25T08:05:00+08:00'])
  assert.equal(typeof p.repair.maxAttemptsPerAlert, 'number')
  assert.equal(typeof p.tickSec, 'number')
})
