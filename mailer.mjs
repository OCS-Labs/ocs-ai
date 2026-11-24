// 人脸二维码邮件通道：零依赖 SMTP（node:net + node:tls）
//
// 为什么不用 PowerShell 的 SmtpClient：本机 .NET/curl 走的是 Windows Schannel，
// 实测在这台机器上 AcquireCredentialsHandle 返回 SEC_E_NO_CREDENTIALS
// （"No credentials are available in the security package"），连 curl https 都挂，
// 所以 .NET 那条路不可靠，Node 自己的 OpenSSL 栈才是稳的。
//
// 凭证来源（二选一，先环境变量，后 DPAPI）：
//   1. 环境变量（与 qq-email skill 同名）：
//        main 槽：QQ_EMAIL_ACCOUNT / QQ_EMAIL_AUTH_CODE
//        fallback 槽：QQ_EMAIL_FALLBACK_ACCOUNT / QQ_EMAIL_FALLBACK_AUTH_CODE
//   2. %LOCALAPPDATA%\ocs-ai-release\mail.dpapi（DPAPI CurrentUser，{account,authCode,host}）
//      由 scripts/mail-cred.ps1 解出，明文只在内存里停留。
//
// 槽位（slot）：main = 主发件箱；fallback = 兜底发件箱（主发件箱认证/连接失败时才用）。
// SMTP 服务器地址随凭证走（cred.host），默认 smtp.qq.com——换服务商只改凭证，不改代码。
import net from 'node:net'
import tls from 'node:tls'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const DEFAULT_SMTP_HOST = 'smtp.qq.com'
const TIMEOUT_MS = 25000
const SLOTS = ['main', 'fallback']
function normSlot(slot) {
  const s = String(slot || 'main').trim().toLowerCase()
  return SLOTS.includes(s) ? s : 'main'
}

// ---------- 凭证 ----------
// 每个槽位独立缓存：主发件箱换了不影响兜底的缓存
const credCache = Object.create(null)

function readCredViaPs1(here, slot) {
  return new Promise((resolve, reject) => {
    const script = path.join(here, 'scripts', 'mail-cred.ps1')
    let child
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Slot', slot], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      return reject(e)
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { child.kill() } catch {}; reject(new Error('读取邮件凭证超时')) }, 15000)
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', () => {
      clearTimeout(timer)
      const line = out.trim().split(/\r?\n/).pop() || ''
      try {
        const j = JSON.parse(line)
        if (j && j.ok && j.account && j.authCode) {
          return resolve({ account: j.account, authCode: j.authCode, host: String(j.host || DEFAULT_SMTP_HOST) })
        }
      } catch {}
      const hint = slot === 'main' ? 'scripts\\setup-mail.ps1' : 'scripts\\setup-mail.ps1 -Slot ' + slot
      reject(new Error((slot === 'main' ? 'mail.dpapi' : 'mail-' + slot + '.dpapi') + ' 不可用（先跑 ' + hint + '，且必须是同一个 Windows 用户）' + (err ? ' / ' + err.trim().slice(0, 120) : '')))
    })
  })
}

function envCredFor(slot) {
  const upper = slot === 'main' ? '' : '_' + slot.toUpperCase()
  const acc = String(process.env['QQ_EMAIL' + upper + '_ACCOUNT'] || '').trim()
  const code = String(process.env['QQ_EMAIL' + upper + '_AUTH_CODE'] || '').trim()
  const host = String(process.env['QQ_EMAIL' + upper + '_HOST'] || '').trim()
  if (!acc || !code) return null
  return { account: acc, authCode: code, host: host || DEFAULT_SMTP_HOST, source: 'env', slot }
}

// 读某个槽位的发件凭证；没配置好就抛出可读错误（调用方据此判断要不要降级）
export async function readMailCred(here, slot = 'main') {
  const s = normSlot(slot)
  if (credCache[s]) return credCache[s]
  const env = envCredFor(s)
  if (env) {
    credCache[s] = env
    return env
  }
  const c = await readCredViaPs1(here, s)
  credCache[s] = { ...c, slot: s, source: 'dpapi' }
  return credCache[s]
}

// 只探「配没配」，不抛错——给状态页和降级判断用
export async function mailCredReady(here, slot = 'main') {
  try {
    const c = await readMailCred(here, slot)
    return { ok: true, slot: normSlot(slot), account: c.account, host: c.host || DEFAULT_SMTP_HOST, source: c.source }
  } catch (e) {
    return { ok: false, slot: normSlot(slot), error: String((e && e.message) || e) }
  }
}

export function forgetMailCred(slot) {
  if (slot === undefined) {
    for (const k of Object.keys(credCache)) delete credCache[k]
    return
  }
  delete credCache[normSlot(slot)]
}

// ---------- SMTP 行协议 ----------
function makeReader(sock) {
  let buf = ''
  const waiters = []
  const flush = () => {
    while (waiters.length) {
      const lines = []
      let pos = 0
      let complete = false
      for (;;) {
        const idx = buf.indexOf('\r\n', pos)
        if (idx < 0) break
        const line = buf.slice(pos, idx)
        pos = idx + 2
        lines.push(line)
        if (line.length < 4 || line[3] !== '-') { complete = true; break }
      }
      if (!complete) return
      buf = buf.slice(pos)
      waiters.shift().resolve(lines)
    }
  }
  const onData = (d) => { buf += d.toString('binary'); flush() }
  sock.on('data', onData)
  return {
    read: () => new Promise((resolve) => waiters.push({ resolve })),
    detach: () => { sock.removeListener('data', onData) },
  }
}

function withTimeout(promise, ms, what) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(what + ' 超时')), ms) }),
  ]).finally(() => clearTimeout(timer))
}

function expect(lines, codes, what) {
  const last = lines[lines.length - 1] || ''
  const code = Number(last.slice(0, 3))
  if (!codes.includes(code)) throw new Error(what + ' 失败：' + lines.join(' / ').slice(0, 200))
  return code
}

function b64Lines(buf) {
  return buf.toString('base64').replace(/(.{76})/g, '$1\r\n')
}

function dotStuff(s) {
  return s.replace(/\r\n\./g, '\r\n..').replace(/^\./, '..')
}

function buildMessage({ from, to, subject, html, pngBuffer, pngName }) {
  const domain = String(from.split('@')[1] || 'qq.com')
  const msgId = '<' + Date.now().toString(36) + '.' + Math.random().toString(36).slice(2, 10) + '@' + domain + '>'
  const subjectEnc = '=?UTF-8?B?' + Buffer.from(subject, 'utf8').toString('base64') + '?='
  const htmlB64 = b64Lines(Buffer.from(html, 'utf8'))
  if (!pngBuffer || !pngBuffer.length) {
    const plain = [
      'From: "ocs-ai face bot" <' + from + '>',
      'To: <' + to + '>',
      'Subject: ' + subjectEnc,
      'Date: ' + new Date().toUTCString(),
      'Message-ID: ' + msgId,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      htmlB64,
      '',
    ].join('\r\n')
    return dotStuff(plain)
  }
  const pngB64 = b64Lines(pngBuffer)
  const safeName = String(pngName || 'face-qr.png').replace(/[^\w.\-]/g, '_')
  const bMixed = 'ocs-ai-mixed-' + Date.now().toString(36)
  const bRel = 'ocs-ai-rel-' + Date.now().toString(36)
  const body = [
    'From: "ocs-ai face bot" <' + from + '>',
    'To: <' + to + '>',
    'Subject: ' + subjectEnc,
    'Date: ' + new Date().toUTCString(),
    'Message-ID: ' + msgId,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="' + bMixed + '"',
    '',
    '--' + bMixed,
    'Content-Type: multipart/related; boundary="' + bRel + '"',
    '',
    '--' + bRel,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    htmlB64,
    '--' + bRel,
    'Content-Type: image/png; name="' + safeName + '"',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <faceqr>',
    'Content-Disposition: inline; filename="' + safeName + '"',
    '',
    pngB64,
    '--' + bRel + '--',
    '',
    '--' + bMixed,
    'Content-Type: image/png; name="' + safeName + '"',
    'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="' + safeName + '"',
    '',
    pngB64,
    '--' + bMixed + '--',
    '',
  ].join('\r\n')
  return dotStuff(body)
}

// ---------- 发送 ----------
export async function smtpSend({ cred, to, subject, html, pngBuffer, pngName, timeoutMs = TIMEOUT_MS }) {
  const from = String((cred && cred.account) || '').trim()
  if (!from) throw new Error('邮件账户为空')
  const dest = String(to || from).trim()
  const started = Date.now()
  const payload = buildMessage({ from, to: dest, subject, html, pngBuffer, pngName })

  // SMTP 地址随凭证走：换服务商只改凭证里的 host，不动代码
  const host = String((cred && cred.host) || DEFAULT_SMTP_HOST)
  const connect = async (port) => {
    const sock = port === 465
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port })
    await withTimeout(new Promise((res, rej) => {
      sock.once(port === 465 ? 'secureConnect' : 'connect', res)
      sock.once('error', rej)
    }), timeoutMs, '连接 ' + host + ':' + port)
    return sock
  }

  const attempt = async (port) => {
    let sock = await connect(port)
    let rd = makeReader(sock)
    const say = (s) => sock.write(s + '\r\n')
    try {
      expect(await withTimeout(rd.read(), timeoutMs, 'SMTP 欢迎'), [220], 'SMTP 欢迎')
      say('EHLO ocs-ai.local')
      expect(await withTimeout(rd.read(), timeoutMs, 'EHLO'), [250], 'EHLO')

      if (port !== 465) {
        say('STARTTLS')
        expect(await withTimeout(rd.read(), timeoutMs, 'STARTTLS'), [220], 'STARTTLS')
        rd.detach()
        sock = tls.connect({ socket: sock, servername: host })
        await withTimeout(new Promise((res, rej) => {
          sock.once('secureConnect', res)
          sock.once('error', rej)
        }), timeoutMs, 'TLS 握手')
        rd = makeReader(sock)
        sock.write('EHLO ocs-ai.local\r\n')
        expect(await withTimeout(rd.read(), timeoutMs, 'EHLO(TLS)'), [250], 'EHLO(TLS)')
      }

      const sayTls = (s) => sock.write(s + '\r\n')
      sayTls('AUTH LOGIN')
      expect(await withTimeout(rd.read(), timeoutMs, 'AUTH LOGIN'), [334], 'AUTH LOGIN')
      sayTls(Buffer.from(from, 'utf8').toString('base64'))
      expect(await withTimeout(rd.read(), timeoutMs, 'AUTH 用户名'), [334], 'AUTH 用户名')
      sayTls(Buffer.from(String(cred.authCode || ''), 'utf8').toString('base64'))
      expect(await withTimeout(rd.read(), timeoutMs, 'AUTH 授权码'), [235], 'AUTH 授权码（可能已失效，重跑 setup-mail.ps1）')
      sayTls('MAIL FROM:<' + from + '>')
      expect(await withTimeout(rd.read(), timeoutMs, 'MAIL FROM'), [250], 'MAIL FROM')
      sayTls('RCPT TO:<' + dest + '>')
      expect(await withTimeout(rd.read(), timeoutMs, 'RCPT TO'), [250, 251], 'RCPT TO')
      sayTls('DATA')
      expect(await withTimeout(rd.read(), timeoutMs, 'DATA'), [354], 'DATA')
      sock.write(payload + '\r\n.\r\n')
      expect(await withTimeout(rd.read(), timeoutMs, '正文投递'), [250], '正文投递')
      sayTls('QUIT')
      return { ok: true, via: String(port), to: dest, host, ms: Date.now() - started, bytes: pngBuffer ? pngBuffer.length : 0 }
    } finally {
      try { sock.end() } catch {}
    }
  }

  let lastErr = null
  for (const port of [587, 465]) {
    try {
      return await attempt(port)
    } catch (e) {
      lastErr = e
    }
  }
  const err = new Error(String((lastErr && lastErr.message) || lastErr))
  err.attempts = [587, 465]
  throw err
}

// ---------- 命令行：发一封自检信（给 setup-mail.ps1 和人工排障用）----------
// 用法：node mailer.mjs --test [--slot fallback] [--to 收件人] [--text 附言]
// 输出：单行 JSON（ok/slot/from/host/to/via/ms 或 error），成功 exit 0，失败 exit 2
if (process.argv[1] && /mailer\.mjs$/i.test(process.argv[1])) {
  const argv = process.argv.slice(2)
  const getArg = (name, dflt = '') => {
    const i = argv.indexOf(name)
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
  }
  if (!argv.includes('--test')) {
    console.log('用法: node mailer.mjs --test [--slot main|fallback] [--to 收件人] [--text 附言]')
    process.exit(1)
  }
  const slot = normSlot(getArg('--slot', 'main'))
  const here = path.dirname(fileURLToPath(import.meta.url))
  try {
    const cred = await readMailCred(here, slot)
    const to = getArg('--to', '') || cred.account
    const extra = getArg('--text', '')
    const html = [
      '<div style="font-family:-apple-system,Segoe UI,Microsoft YaHei,Arial,sans-serif;font-size:15px;line-height:1.9;color:#222">',
      '<h3 style="margin:0 0 10px;font-size:17px">发件通道自检</h3>',
      '<p style="margin:0">槽位：' + slot + '</p>',
      '<p style="margin:0">发件账号：' + cred.account + '</p>',
      '<p style="margin:0">SMTP 服务器：' + (cred.host || DEFAULT_SMTP_HOST) + '</p>',
      '<p style="margin:0">收件人：' + to + '</p>',
      extra ? '<p style="margin:0">附言：' + extra + '</p>' : '',
      '<p style="margin:14px 0 0;color:#666">收到这封信说明这个发件箱可用。</p>',
      '</div>',
    ].join('')
    const r = await smtpSend({ cred, to, subject: '[ocs-ai] 发件通道自检（' + slot + '）', html })
    console.log(JSON.stringify({ ok: true, slot, from: cred.account, host: r.host, to: r.to, via: r.via, ms: r.ms }))
    process.exit(0)
  } catch (e) {
    console.log(JSON.stringify({ ok: false, slot, error: String((e && e.message) || e) }))
    process.exit(2)
  }
}
