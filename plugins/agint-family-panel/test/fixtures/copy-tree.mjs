// test/fixtures/copy-tree.mjs — 逐文件递归拷贝
//
// ⚠️⛔ 绝不用 `cpSync(src, dst, { recursive: true })`：Windows 上它崩原生层
//   0xC0000409（3221226505），进程零输出直接死，症状与「测试逻辑坏了」无法区分
//   （Phase-3 §0bis.1 缺陷 8；本仓 bin/check-spec-versioning.test.mjs 与
//   plugins/agint-cron/test/spec-index-refresh.test.mjs 都记过同一条）。
//
// 2026-12-05 复现：仓库位于 `D:\DSH\project源码\...`（含非 ASCII 段）时，
// `cpSync(递归)` 必崩；同样是这个 Node（v22.23.2）拷纯 ASCII 路径却正常。
// 逐文件拷不受影响 ⇒ 本仓凡要复制夹具，一律走这里。
import { mkdirSync, readdirSync, statSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';

export function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dst, name);
    if (statSync(s).isDirectory()) copyTree(s, d);
    else copyFileSync(s, d);
  }
}