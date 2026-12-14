#!/usr/bin/env node
// 从 Electron app.asar 里整目录提取一个包（asar v2 header 布局，偏移口径与
// C:\AI\DSH_Hooks\tools\asar-extract.mjs 同源，但做目录级——后者只能单文件）。
//
// 用法：
//   node tools/asar-extract-dir.mjs <app.asar> <asar 内目录路径> <输出目录>
//   node tools/asar-extract-dir.mjs "C:\...\resources\app.asar" dsh/node_modules/@deepseek-ai/cordis tmp/vendor/cordis
//
// 为什么要脚本：pwsh / read 打不开 `resources\app.asar\dsh\...`（app.asar 是单个归档
// 文件，那个路径只有 Electron 自己的 fs 看得到），普通 node 也读不了——只能自己解析
// header。hot-sync-plugin.ps1 用它把 @deepseek-ai 依赖快照从「当前」app.asar 提取到
// tmp\vendor\，保证与运行中的 host 字节级一致（profile 根 node_modules 副本会随 DSH
// 升级漂移——2026-12-14 的 0.3.0-rc.1 兼容事故根因）。
//
// header 布局（偏移实测钉死，别再试错）：
//   0..3   = 4
//   4..7   = header 区总长（数据区起点 = 8 + 这个值）
//   8..11  = 未用
//   12..15 = header JSON 的字节长度
//   16..   = header JSON 本体
import fs from "node:fs";
import path from "node:path";

const [asarPath, target, outDir] = process.argv.slice(2);
if (!asarPath || !target || !outDir) {
  console.error("用法：node tools/asar-extract-dir.mjs <app.asar> <asar 内目录路径> <输出目录>");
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
  if (!node.files) throw new Error(`NOT_A_DIR ${target}`);

  // 清掉旧快照再提取，防止上游删除过的文件残留混用；tmp 下的产物目录，删除安全。
  fs.rmSync(outDir, { recursive: true, force: true });

  let count = 0;
  let skipped = 0;
  (function walk(asarNode, localDir) {
    fs.mkdirSync(localDir, { recursive: true });
    for (const [name, child] of Object.entries(asarNode.files ?? {})) {
      const local = path.join(localDir, name);
      if (child.files) {
        walk(child, local);
        continue;
      }
      if (child.offset == null || child.size == null) {
        skipped++; // 解包/链接等特殊节点，跳过并计数
        continue;
      }
      const buf = Buffer.alloc(Number(child.size));
      fs.readSync(fd, buf, 0, buf.length, dataOffset + Number(child.offset));
      fs.writeFileSync(local, buf);
      count++;
    }
  })(node, outDir);

  console.log(`WROTE_DIR ${outDir} ${count} files${skipped ? ` (${skipped} skipped)` : ""}`);
} finally {
  fs.closeSync(fd);
}