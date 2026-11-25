#!/usr/bin/env node
// 隐私门禁匹配器：只做正则判断，不调用 git。
// 输入由调用方准备（CI 用 bash、本机用 PowerShell 各自跑 git），这样扫描器本身
// 不依赖子进程管道，CI 与本机行为一致，规则只有 scripts/gate-rules.json 一份。
// 用法：node scripts/privacy-gate.mjs --changed changed.txt --added added.txt [--rules ...]
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
function opt(name, def) {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}
const changedPath = opt("changed", "");
const addedPath = opt("added", "");
const rulesPath = opt("rules", "scripts/gate-rules.json");
function lines(text) { return text.split(/\r?\n/).filter((l) => l.length > 0); }

function main() {
  const rules = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
  const pathRe = new RegExp(rules.forbiddenPaths);
  const secretRe = new RegExp(rules.secretPatterns);

  const changed = changedPath && fs.existsSync(changedPath) ? lines(fs.readFileSync(changedPath, "utf8")) : [];
  const added = addedPath && fs.existsSync(addedPath) ? lines(fs.readFileSync(addedPath, "utf8")) : [];

  console.log("变更文件 " + changed.length + " 个，待扫新增行 " + added.length + " 行");
  const problems = [];
  for (const f of changed) {
    if (pathRe.test(f)) problems.push("[L1] 禁止入库的路径: " + f);
  }
  console.log("L1 路径黑名单：" + (problems.length ? problems.length + " 处命中" : "通过（0 命中）"));

  const alRel = path.resolve(rules.allowlist || ".github/privacy-allowlist.txt");
  let allow = [];
  if (fs.existsSync(alRel)) {
    allow = lines(fs.readFileSync(alRel, "utf8"));
    console.log("已应用例外清单（" + allow.length + " 条）");
  }
  // 结构化豁免：整行形如「64 位大写十六进制 + 两空格 + 路径」的是校验表行（校验与说明.md 的 SHA256 表）。
  // 这种行必然含 11 位连续数字，会被手机号规则误判；但它只可能来自本机重算的哈希表，
  // 任何真实密钥/手机号都不可能恰好构成这个整行形状。规则写在 gate-rules.json 的 structuralExemptions。
  const struct = (rules.structuralExemptions || []).map((x) => new RegExp(x));
  const skippedStruct = added.filter((line) => struct.some((r) => r.test(line.trim()))).length;
  if (skippedStruct) console.log("结构化豁免跳过 " + skippedStruct + " 行（校验与说明哈希表）");
  const kept = added.filter((line) => !allow.some((a) => line.includes(a)) && !struct.some((r) => r.test(line.trim())));
  let hits2 = 0;
  kept.forEach((line, i) => {
    if (secretRe.test(line)) {
      hits2++;
      problems.push("[L2] 第 " + (i + 1) + " 行: " + line.trim().slice(0, 180));
    }
  });
  console.log("L2 新增行扫描：" + (hits2 ? hits2 + " 处命中" : "通过（0 命中）"));

  if (problems.length) {
    for (const p of problems) console.log(p);
    console.log("::error::隐私门禁未通过，拒绝推送");
    return 1;
  }
  console.log("隐私门禁通过");
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  console.log("::error::门禁扫描器自身故障：" + (e && e.message ? e.message : e));
  process.exit(2);
}
