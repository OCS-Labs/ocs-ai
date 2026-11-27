#!/usr/bin/env node
// 哈希表自检：把「校验与说明.md」里的 SHA256 表与磁盘上的真实文件逐行比对。
//
// 用法（在仓库根目录跑，或任意目录用绝对路径）：
//   node scripts/verify-hashes.mjs              人读报告
//   node scripts/verify-hashes.mjs --json       stdout 只留一行机器可读 JSON（给 PowerShell / CI 用）
//   node scripts/verify-hashes.mjs --quiet      只在失败时输出
//   node scripts/verify-hashes.mjs --all        额外检查「仓库里有、表里没有」的漏收文件（要 git）
//   node scripts/verify-hashes.mjs --update     把 MISMATCH 的哈希就地改写回表中（--dry-run 只打印）
//
// 退出码：0 全部一致 / 1 有不一致或缺失 / 2 表格解析失败等自身故障
//
// 为什么要有它：改文档、改测试、改脚本之后，哈希表很容易忘同步，而「忘记同步」在
// 打包自证时表现为「用户核验失败」。上一轮审查就是靠这个逻辑查出 7 行哈希失效 + 漏收 1 个文件。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = "校验与说明.md";
const ROW_RE = /^([0-9A-Fa-f]{64})\s{2}(.+)$/;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const optJson = flag("--json");
const optQuiet = flag("--quiet");
const optAll = flag("--all");
const optUpdate = flag("--update");
const optDry = flag("--dry-run");

function fail(code, message) {
  if (optJson) {
    console.log(JSON.stringify({ ok: false, error: message, exitCode: code }));
  } else {
    console.error(message);
  }
  process.exit(code);
}

const manifestPath = path.join(ROOT, MANIFEST);
if (!fs.existsSync(manifestPath)) fail(2, "找不到 " + MANIFEST + "（预期在仓库根：" + ROOT + "）");

const raw = fs.readFileSync(manifestPath, "utf8");
const eol = raw.includes("\r\n") ? "\r\n" : "\n";
const lines = raw.split(/\r?\n/);

const rows = [];
lines.forEach((line, i) => {
  const m = line.match(ROW_RE);
  if (m) rows.push({ line: i, hash: m[1].toUpperCase(), file: m[2].trim() });
});
if (rows.length === 0) fail(2, "在 " + MANIFEST + " 里没找到任何 64 位十六进制哈希行，表格格式可能变了");

const sha256 = (abs) => crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex").toUpperCase();
const norm = (p) => p.split("\\").join("/");

const ok = [];
const mismatch = [];
const missing = [];
for (const row of rows) {
  const abs = path.join(ROOT, norm(row.file));
  if (!fs.existsSync(abs)) {
    missing.push(row);
    continue;
  }
  const actual = sha256(abs);
  if (actual !== row.hash) mismatch.push({ ...row, actual });
  else ok.push(row);
}

// --all：仓库里有、表里没有的漏收文件
let unlisted = [];
let gitError = null;
if (optAll) {
  let tracked = [];
  try {
    const out = execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "-z"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    tracked = out.split("\0").filter(Boolean);
  } catch (e) {
    // --all 是加分项：取不到文件清单就退化成「只查表里行」，不把整次自检判成故障
    gitError = String((e && e.message) || e).split("\n")[0];
  }
  const listed = new Set(rows.map((r) => norm(r.file)));
  const self = MANIFEST;
  unlisted = tracked.filter((f) => {
    const p = norm(f);
    if (p === self) return false;            // 本表自身不收录自己的哈希
    if (p.startsWith("node/")) return false; // 便携运行时不在表内
    return !listed.has(p);
  });
}

// --update：把 MISMATCH 行的哈希改回来（缺失文件无处可算，跳过并报错）
let updated = 0;
if (optUpdate && mismatch.length > 0) {
  const byLine = new Map(mismatch.map((r) => [r.line, r]));
  for (const [lineNo, row] of byLine) {
    lines[lineNo] = row.actual + "  " + row.file;
    updated++;
  }
  if (optDry) {
    if (!optQuiet) console.log("[dry-run] 将改写 " + updated + " 行哈希（未写盘）");
  } else {
    try {
      fs.writeFileSync(manifestPath, lines.join(eol), "utf8");
      if (!optQuiet) console.log("已改写 " + updated + " 行哈希 → " + MANIFEST);
    } catch (e) {
      fail(2, "写回 " + MANIFEST + " 失败（只读目录 / 权限不足？）：" + ((e && e.message) || e));
    }
  }
}

const bad = mismatch.length + missing.length;
const result = {
  ok: bad === 0,
  rows: rows.length,
  okCount: ok.length,
  mismatch: mismatch.length,
  missing: missing.length,
  unlisted: optAll ? unlisted.length : null,
  gitError,
  updated: optUpdate ? updated : null,
  dryRun: optUpdate ? optDry : null,
  manifest: MANIFEST,
  problems: {
    mismatch: mismatch.map((r) => ({ file: r.file, table: r.hash, actual: r.actual })),
    missing: missing.map((r) => r.file),
    unlisted,
  },
};

if (optJson) {
  console.log(JSON.stringify(result));
} else {
  if (!optQuiet || bad > 0) {
    if (gitError) console.log("警告：读不到 git ls-files（--all 的未收录检查已跳过）：" + gitError);
    for (const r of mismatch) console.log("MISMATCH " + r.file + "  表=" + r.hash.slice(0, 12) + "  实际=" + r.actual.slice(0, 12));
    for (const r of missing) console.log("MISSING  " + r.file + "（表里有、磁盘上没有）");
    for (const f of unlisted) console.log("UNLISTED " + f + "（仓库里有、表里没有）");
    const tail = optAll ? "  unlisted=" + unlisted.length : "";
    console.log("rows=" + rows.length + " ok=" + ok.length + " mismatch=" + mismatch.length + " missing=" + missing.length + tail);
    if (bad === 0 && (!optAll || unlisted.length === 0)) console.log("哈希表与磁盘一致。");
    if (optUpdate && updated > 0 && !optDry) console.log("提示：改完哈希后请重跑一次本脚本确认 rows/ok 归位。");
  }
}

process.exit(bad === 0 ? 0 : 1);
