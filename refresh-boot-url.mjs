#!/usr/bin/env node
/**
 * refresh-boot-url.mjs -- 从已登录的账号浏览器里自动抓当前课程任务点地址，写回 boot-url-<账号>.local.txt
 *
 * 用法: node refresh-boot-url.mjs <账号id>        # 例如 default / accB / accC / accD
 *       node refresh-boot-url.mjs <账号id> --print
 *
 * 为什么需要它：学习通课程地址里的 cpi / enc 是跟「当前登录会话 + 账号」绑定的，
 * 换账号登录、账号迁移、换设备后旧地址就失效；用旧地址打开会被 mooc1 302 回 passport2 登录页，
 * 看起来就像「扫码登录了但没登上」。清 cookie / 清登录态对这个问题毫无作用。
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const accId = process.argv[2] || 'default';
const printOnly = process.argv.includes('--print');

const accountsPath = path.join(dir, 'accounts.json');
const rawAccounts = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
const accounts = Array.isArray(rawAccounts) ? rawAccounts : (rawAccounts.accounts || []);
const acc = accounts.find((a) => a.id === accId);
if (!acc) { console.error('accounts.json 里没有账号: ' + accId); process.exit(2); }
const port = Number(acc.cdpPort || 0);
if (!port) { console.error('账号 ' + accId + ' 没配 cdpPort，抓不到地址'); process.exit(2); }

async function rpc(wsUrl, fn) {
  const ws = new WebSocket(wsUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  try { return await fn(send); } finally { try { ws.close(); } catch {} }
}

async function evaluate(port, expression, url) {
  const target = await (await fetch('http://127.0.0.1:' + port + '/json/new?' + encodeURIComponent(url || 'about:blank'), { method: 'PUT' })).json();
  return rpc(target.webSocketDebuggerUrl, async (send) => {
    try {
      await send('Page.enable');
      if (url) { await send('Page.navigate', { url }); }
      await new Promise((r) => setTimeout(r, 6000));
      const ev = await send('Runtime.evaluate', { expression, returnByValue: true });
      const v = ev.result && ev.result.result ? ev.result.result.value : null;
      return { value: v, finalUrl: (ev.result && ev.result.result && ev.result.result.description) || null, targetId: target.id };
    } finally {
      try { await fetch('http://127.0.0.1:' + port + '/json/close/' + target.id); } catch {}
    }
  });
}

const listExpr = "JSON.stringify({title:document.title,url:location.href,mid:([...document.querySelectorAll('a')].map(a=>a.href).find(h=>/stucoursemiddle/.test(h))||''),study:([...document.querySelectorAll('a')].map(a=>a.href).find(h=>/studentstudy/.test(h))||''),body:(document.body?document.body.innerText:'').slice(0,120)})";

const r1 = await evaluate(port, listExpr, 'https://mooc1.chaoxing.com/visit/courses');
if (!r1.value) { console.error('抓「我的课程」失败：' + accId + ' 浏览器可能没开或未登录'); process.exit(3); }
const l = JSON.parse(r1.value);
console.log('[' + accId + '] 我的课程: ' + l.title + ' | ' + l.url);
console.log('  正文: ' + l.body.replace(/\s+/g, ' ').slice(0, 80));
if (/passport2\.chaoxing\.com\/login/.test(l.url)) { console.error('该账号未登录（被跳到登录页），请先扫码登录再跑本脚本'); process.exit(4); }
if (!l.mid) { console.error('课程列表里没找到课程链接（可能确实没有课）'); process.exit(5); }

const r2 = await evaluate(port, listExpr, l.mid);
const m = r2.value ? JSON.parse(r2.value) : null;
if (!m) { console.error('打开课程首页失败'); process.exit(6); }
console.log('  课程页: ' + m.title + ' | ' + (m.url || '').slice(0, 120));
const studyUrl = m.study || (m.url && /studentstudy/.test(m.url) ? m.url : '');
if (!studyUrl) { console.error('课程页里没找到任务点链接'); process.exit(7); }

const outUrl = studyUrl;
const file = path.join(dir, 'boot-url' + (accId === 'default' ? '' : '-' + accId) + '.local.txt');
if (printOnly) { console.log(outUrl); process.exit(0); }
const body = '# ' + accId + ' 启动时打开的课程页（refresh-boot-url.mjs 于 ' + new Date().toLocaleString('zh-CN') + ' 自动抓取）\n' +
  '# 学习通地址里的 cpi/enc 与会话绑定，换账号登录后旧地址会失效并被 302 踢回登录页 —— 那时重跑本脚本即可。\n' +
  outUrl + '\n';
fs.writeFileSync(file, body, 'utf8');
console.log('已写入 ' + file);
console.log(outUrl);
