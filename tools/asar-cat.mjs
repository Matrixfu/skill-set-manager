#!/usr/bin/env node
// asar-cat.mjs — 读 Electron app.asar 里的单个文件（→ stdout）或列一个目录。
//
// 用法：
//   node tools/asar-cat.mjs <app.asar> <asar 内文件路径>
//   node tools/asar-cat.mjs <app.asar> --list <asar 内目录路径>
// 例：
//   node tools/asar-cat.mjs "C:\...\resources\app.asar" dsh/node_modules/@deepseek-ai/dsh-typert-protocol/src/index.ts
//   node tools/asar-cat.mjs "C:\...\resources\app.asar" --list dsh/node_modules/@deepseek-ai
//
// 为什么要脚本：pwsh / read / glob 都打不开 `resources\app.asar\dsh\...`（归档文件，
// 只有 Electron 自己的 fs 看得到），普通 node 也读不了——只能自己解析 header。
// 勘察源码别再拼 ELECTRON_RUN_AS_NODE 的 40 行 PowerShell 样板（2026-12-14 retro #3：
// 一次升级勘察重复了 6 次）。整目录提取用 tools/asar-extract-dir.mjs。
//
// header 布局（偏移实测钉死，与 asar-extract-dir.mjs 同源）：
//   0..3 = 4；4..7 = header 区总长（数据区起点 = 8 + 这个值）；12..15 = header JSON 字节长；16.. = JSON 本体。
import fs from "node:fs";

const args = process.argv.slice(2);
const listMode = args.includes('--list');
const paths = args.filter((a) => a !== '--list');
const asarPath = paths[0];
const target = paths[1] ?? '';
if (!asarPath || !target) {
  console.error("用法：node tools/asar-cat.mjs <app.asar> <asar 内文件路径> | node tools/asar-cat.mjs <app.asar> --list <asar 内目录路径>");
  process.exit(2);
}

const fd = fs.openSync(asarPath, "r");
try {
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const jsonStringSize = head.readUInt32LE(12);
  const headerBuf = Buffer.alloc(jsonStringSize);
  fs.readSync(fd, headerBuf, 0, jsonStringSize, 16);
  const header = JSON.parse(headerBuf.toString("utf8"));
  const dataOffset = 8 + head.readUInt32LE(4);

  let node = header;
  for (const part of target.split("/").filter(Boolean)) {
    node = node?.files?.[part];
    if (!node) throw new Error(`NOT_FOUND ${target}`);
  }

  if (listMode) {
    if (!node.files) throw new Error(`NOT_A_DIR ${target}`);
    for (const [name, child] of Object.entries(node.files)) {
      console.log(child.files ? `dir  ${name}/` : `file ${name} (${child.size ?? "?"} bytes)`);
    }
  } else {
    if (node.files) throw new Error(`NOT_A_FILE ${target}（要列目录用 --list）`);
    if (node.offset == null || node.size == null) throw new Error(`UNREADABLE ${target}（解包/链接节点）`);
    const buf = Buffer.alloc(Number(node.size));
    fs.readSync(fd, buf, 0, buf.length, dataOffset + Number(node.offset));
    process.stdout.write(buf.toString("utf8"));
  }
} finally {
  fs.closeSync(fd);
}