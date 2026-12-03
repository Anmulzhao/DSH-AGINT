#!/usr/bin/env node
/**
 * 清掉 driver 遗留的「空壳父会话」目录（2026-12-03）。
 *
 * ## 为什么需要它
 * 2026-12-03 之前，`agint-evolution-driver` 每跑一次 LLM 单元就 `agents.create()`
 * 一个 `evolution-driver-<uuid>` 临时父会话、跑完 `dispose()`。宿主 dispose 只摘
 * **内存 store**、不删盘 ⇒ 本机实测 `$DSH_HOME/sessions/<cwd>/` 下堆了 85 个，
 * 每个 ~5.4KB。插件侧的修法（`lib/parent-session.js`）只保证**今后**不再增长，
 * 存量得靠这个脚本，且必须由人显式 `--apply`。
 *
 * ## 用法
 * ```bash
 * export DSH_HOME=/home/kylin/projects/DSH/AGINT-data
 * node bin/agint-driver-sessions.mjs                    # 只列清单（默认 dry-run）
 * node bin/agint-driver-sessions.mjs --older-than-days 1
 * node bin/agint-driver-sessions.mjs --apply            # 真删
 * ```
 *
 * ## 护栏（任何一条不过就跳过，逐条打印原因）
 * 1. 只认 `evolution-driver-` 前缀 —— 碰不到用户会话；
 * 2. 目录里只允许出现 `session.v4.jsonl.zstd` / `session.lock`（有附件/检查点就不动）；
 * 3. 默认只处理 `--older-than-days`（默认 3 天）之前创建的 —— 正在跑的 parent 一定比这新；
 * 4. 删除动作复用插件里的 `createSessionReaper`，判据与运行时回收完全同源。
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { createSessionReaper, resolveSessionsRoot, PARENT_SESSION_PREFIX } from '../plugins/agint-evolution-driver/lib/parent-session.js';

const DAY = 86_400_000;

function parseArgs(argv) {
  const out = { apply: false, json: false, olderThanDays: 3, sessionsRoot: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--dry-run') out.apply = false;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--older-than-days') {
      const n = Number(argv[i + 1]);
      if (!Number.isFinite(n) || n < 0) throw new Error('--older-than-days 需要一个 >= 0 的数字');
      out.olderThanDays = n;
      i += 1;
    } else if (arg === '--sessions-root') {
      out.sessionsRoot = argv[i + 1] ?? null;
      i += 1;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return out;
}

function fmtBytes(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(2)}MB`;
}

async function sizeOfDir(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    try {
      const st = await stat(p);
      if (st.isFile()) total += st.size;
    } catch { /* 忽略统计失败 */ }
  }
  return total;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node bin/agint-driver-sessions.mjs [--apply] [--older-than-days N] [--sessions-root P] [--json]');
    return 0;
  }
  const root = args.sessionsRoot ?? resolveSessionsRoot();
  if (!root) {
    console.error('✗ 拿不到 sessions 根：请先 export DSH_HOME（本沙箱不 export 会落到 ~/.dsh，那是另一套副本）');
    return 2;
  }

  let buckets = [];
  try {
    buckets = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(root, e.name));
  } catch (error) {
    console.error(`✗ 读不到 ${root}: ${error?.message ?? error}`);
    return 2;
  }

  const cutoff = Date.now() - args.olderThanDays * DAY;
  const candidates = [];
  const skipped = { fresh: 0, total: 0 };
  for (const bucket of buckets) {
    for (const dir of (await readdir(bucket, { withFileTypes: true })).filter((e) => e.isDirectory())) {
      if (!dir.name.startsWith(PARENT_SESSION_PREFIX)) continue;
      skipped.total += 1;
      const full = join(bucket, dir.name);
      let st;
      try { st = await stat(full); } catch { continue; }
      if (st.mtimeMs > cutoff) { skipped.fresh += 1; continue; }
      candidates.push({
        sessionId: dir.name,
        dir: full,
        mtime: new Date(st.mtimeMs).toISOString(),
        bytes: await sizeOfDir(full),
      });
    }
  }
  candidates.sort((a, b) => a.mtime.localeCompare(b.mtime));

  const totalBytes = candidates.reduce((sum, c) => sum + c.bytes, 0);
  const reap = createSessionReaper({ sessionsRoot: root });
  const removed = [];
  const failed = [];
  if (args.apply) {
    for (const c of candidates) {
      const out = await reap(c.sessionId);
      if (out.removed) removed.push({ ...c, dirs: out.dirs ?? out.count });
      else failed.push({ sessionId: c.sessionId, reason: out.reason });
    }
  }

  if (args.json) {
    console.log(JSON.stringify({
      sessionsRoot: root,
      mode: args.apply ? 'apply' : 'dry-run',
      olderThanDays: args.olderThanDays,
      found: skipped.total,
      staleSkipped: skipped.fresh,
      candidates: candidates.length,
      candidateBytes: totalBytes,
      removed: removed.length,
      failed,
      items: candidates,
    }, null, 2));
  } else {
    console.log(`sessions 根: ${root}`);
    console.log(`模式: ${args.apply ? 'APPLY（会真删）' : 'dry-run（只看不动）'}｜门槛: 早于 ${args.olderThanDays} 天`);
    console.log(`driver 父会话总数 ${skipped.total}｜未到门槛 ${skipped.fresh}｜候选 ${candidates.length}（${fmtBytes(totalBytes)}）`);
    for (const c of candidates) {
      const mark = args.apply
        ? (removed.some((r) => r.sessionId === c.sessionId) ? '已删' : '跳过')
        : '待删';
      console.log(`  [${mark}] ${c.sessionId}  ${fmtBytes(c.bytes)}  mtime=${c.mtime}`);
    }
    if (failed.length > 0) {
      console.log('未能删除:');
      for (const f of failed) console.log(`  ! ${f.sessionId}: ${f.reason}`);
    }
    if (!args.apply) console.log('\n以上仅为预览。确认无误后加 --apply 执行。');
  }
  if (args.apply && failed.length > 0) return 1;
  return 0;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error('✗ ' + (error?.stack ?? error));
  process.exit(3);
});
