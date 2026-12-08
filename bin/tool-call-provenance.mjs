#!/usr/bin/env node
/**
 * tool-call-provenance.mjs — 只读：按「会话来源」拆分工具调用，给出可安全 deny 的名单。
 *
 * 为什么需要它
 * ------------
 * `tool-prompt-budget.mjs` 只回答「哪个工具零调用」。但零调用 ≠ 可删：
 *   - cron / dream / executor 拉起的会话可能这 14 天根本没跑到；
 *   - 子代理会话（origin=subagent）用的是**另一套**调用路径；
 *   - `tools.restrict()` 在 agent scope 上生效，子 scope 会 intersect 继承，
 *     所以 deny 错了会连子代理一起打瞎。
 * 本脚本把调用拆成 root / subagent / cron 三类，再交叉零调用清单。
 *
 * 口径
 * ----
 * - 来源判定（全部来自会话自身的元数据，不猜）：
 *     root      = session.origin 缺省 且 无 parentSession
 *     subagent  = session.origin === 'subagent'（或有 parentSession）
 *     cron      = 上述任一类里，subagent/descriptor.label 或首个 inbox 文本命中 /cron|定时|executor|dream/i
 * - 调用计数来自 tool/call 事件。
 * - 只读：不写 AGINT-data，不改任何会话。
 *
 * 用法
 *   node bin/tool-call-provenance.mjs [--sessions <dir>] [--since-days N] [--json] [--out <file>]
 *
 * 退出码：0 正常；1 参数/数据源错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { readEvents } from './tool-prompt-budget.mjs';

const CRON_RE = /cron|定时|executor|dream|watchdog|night-|轮询/i;

function parseArgs(argv) {
  const out = { sinceDays: 0, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--sessions') out.sessions = argv[++i];
    else if (a === '--since-days') out.sinceDays = Number(argv[++i]);
    else if (a === '--json') out.json = true;
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.sessions) {
    out.sessions = path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'sessions');
  }
  if (!Number.isFinite(out.sinceDays) || out.sinceDays < 0) throw new Error('--since-days must be >= 0');
  return out;
}

function listLogs(root, out = []) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const fp = path.join(root, e.name);
    if (e.isDirectory()) listLogs(fp, out);
    else if (/^session.*\.jsonl\.zstd$/.test(e.name)) out.push(fp);
  }
  return out;
}

function firstInboxText(inserted) {
  for (const item of inserted ?? []) {
    for (const block of item?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') return block.text;
    }
  }
  return '';
}

function classify(origin, hasParent, label, firstText) {
  const isSub = origin === 'subagent' || hasParent;
  const hay = `${label ?? ''}\n${firstText.slice(0, 600)}`;
  const isCron = CRON_RE.test(hay);
  if (isCron) return 'cron';
  return isSub ? 'subagent' : 'root';
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node bin/tool-call-provenance.mjs [--sessions <dir>] [--since-days N] [--json] [--out <file>]');
    return;
  }
  if (!fs.existsSync(opts.sessions)) throw new Error(`sessions root not found: ${opts.sessions}`);

  let files = listLogs(opts.sessions);
  if (opts.sinceDays > 0) {
    const cutoff = Date.now() - opts.sinceDays * 86400_000;
    files = files.filter((f) => fs.statSync(f).mtimeMs >= cutoff);
  }

  const SOURCES = ['root', 'subagent', 'cron'];
  const calls = new Map();          // tool -> { root, subagent, cron }
  const sessionsBy = { root: 0, subagent: 0, cron: 0 };
  const sessionsWithCalls = { root: 0, subagent: 0, cron: 0 };
  const cronLabels = new Map();
  let skipped = 0;

  for (const file of files) {
    try {
      let origin, hasParent = false, label = null, firstText = '', source = null;
      let nCalls = 0;
      for (const ev of readEvents(file)) {
        if (ev.type === 'session') {
          origin = ev.origin;
          hasParent = Boolean(ev.parentSession);
        } else if (ev.type === 'subagent/descriptor') {
          label = ev.data?.label ?? null;
        } else if (ev.type === 'agent/inbox/spliced' && !firstText) {
          firstText = firstInboxText(ev.data?.inserted);
        } else if (ev.type === 'tool/call' && typeof ev.data?.name === 'string') {
          source ??= classify(origin, hasParent, label, firstText);
          const row = calls.get(ev.data.name) ?? { root: 0, subagent: 0, cron: 0 };
          row[source] += 1;
          calls.set(ev.data.name, row);
          nCalls += 1;
        }
      }
      const finalSource = source ?? classify(origin, hasParent, label, firstText);
      sessionsBy[finalSource] += 1;
      if (nCalls > 0) sessionsWithCalls[finalSource] += 1;
      if (finalSource === 'cron' && label) {
        cronLabels.set(label, (cronLabels.get(label) ?? 0) + 1);
      }
    } catch {
      skipped += 1;
    }
  }

  const rows = [...calls.entries()].map(([name, v]) => ({
    name,
    ...v,
    total: v.root + v.subagent + v.cron,
  })).sort((a, b) => b.total - a.total);

  const report = {
    generatedAt: new Date().toISOString(),
    source: opts.sessions,
    files: files.length,
    skipped,
    sessionsBy,
    sessionsWithCalls,
    distinctCalledTools: rows.length,
    rows,
    cronLabels: [...cronLabels.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20),
  };

  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(report, null, 2));
  if (opts.json) { console.log(JSON.stringify(report, null, 2)); return; }

  console.log(`扫描 ${files.length} 个会话 · 跳过 ${skipped}`);
  console.log(`\n=== 会话来源 ===`);
  for (const s of SOURCES) {
    console.log(`  ${s.padEnd(9)} ${String(sessionsBy[s]).padStart(4)} 会话 · ${String(sessionsWithCalls[s]).padStart(4)} 个有调用`);
  }
  console.log(`\n=== 被调用过的工具：${rows.length} 个 ===`);
  console.log('  root   subagent   cron   合计  工具');
  for (const r of rows) {
    console.log(`  ${String(r.root).padStart(5)}  ${String(r.subagent).padStart(7)}  ${String(r.cron).padStart(5)}  ${String(r.total).padStart(6)}  ${r.name}`);
  }
  if (cronLabels.size > 0) {
    console.log(`\n=== 被识别为 cron 的会话标签（前 20）===`);
    for (const [label, n] of report.cronLabels) console.log(`  ${String(n).padStart(3)}  ${label}`);
  }
}

main();
