#!/usr/bin/env node
// 版本一致性：manifest.version ↔ CHANGELOG 首段 ↔ README 指针。
// 输出 version / tag；设置了 GITHUB_OUTPUT 时写进去给 workflow 用。
import fs from "node:fs";

const out = {};
const m = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
if (typeof m.version !== "string") {
  console.error("manifest.json 的 version 必须是字符串（数字会丢尾零）");
  process.exit(1);
}
if (!/^[0-9]+\.[0-9]+(\.[0-9]+)?$/.test(m.version)) {
  console.error("version 必须形如 1.98 / 2.0 / 1.99.1，当前：" + m.version);
  process.exit(1);
}
const lines = fs.readFileSync("docs/CHANGELOG.md", "utf8").split(/\r?\n/);
const idx = lines.findIndex((l) => l.startsWith("### v"));
if (idx < 0) { console.error("CHANGELOG 未找到 ### v 段"); process.exit(1); }
const head = lines[idx].match(/^### v([0-9]+\.[0-9]+(?:\.[0-9]+)?)/);
if (!head) { console.error("CHANGELOG 首段格式不对：" + lines[idx]); process.exit(1); }
if (head[1] !== m.version) {
  console.error("版本不一致：manifest=" + m.version + " changelog=" + head[1]);
  process.exit(1);
}
if (!lines[idx].includes("当前")) {
  console.error("CHANGELOG 首段缺少（当前）标记：" + lines[idx]);
  process.exit(1);
}
const readme = fs.readFileSync("README.md", "utf8");
if (!readme.includes("docs/CHANGELOG.md")) {
  console.error("README 缺少指向 docs/CHANGELOG.md 的指针");
  process.exit(1);
}
out.version = m.version;
// 两位版本（1.98）补成三段 tag（v1.98.0）；已带补丁号（1.99.1）直接用
out.tag = "v" + m.version + (m.version.split(".").length === 2 ? ".0" : "");
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, "version=" + out.version + "\ntag=" + out.tag + "\n");
}
const json = process.argv.includes("--json");
if (json) {
  // 给本机 PowerShell 用：stdout 只留机器可读的一行（PS 5.1 会把重定向的 stderr 当致命错误）
  console.log(JSON.stringify(out));
} else {
  console.log("版本一致：" + out.version + " → tag " + out.tag);
}
