#!/usr/bin/env node
/**
 * host-gap-probe — 宿主「看着有但撤不了」的 8 项缺口探针（只读）
 *
 * 为什么有它：2026-12-08 宿主覆盖度体检结论是「真正可撤的只有 4 个，其余 8 个
 * 宿主有相似能力但缺关键语义」。这个结论会随 dsh 升级失效 —— 但失效是**静默**的：
 * 宿主补上一个 `readSession()`，不会有人来通知 AGINT。
 * 于是把「当初凭什么判它缺」写成可执行的探针：下次升级后跑一次，谁松动了当场看得见。
 *
 * 判定口径（沿用体检报告，三条同时成立才叫「宿主覆盖」）：
 *   ① 宿主有可比实现  ② AGINT 那层不是纯转发  ③ 撤掉后调用链无断点
 * 本脚本只查 ①：**宿主那半边的缺口还在不在**。②③ 仍要人复评（脚本不替人做决定）。
 *
 * 退出码：0 = 8 项缺口都还在（无事发生）· 10 = 至少一项松动（该复评了）· 2 = 探测失败
 * 用法：node bin/host-gap-probe.mjs [--dsh-root <path>] [--json]
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const rootArg = argv.indexOf('--dsh-root');

function resolveDshRoot() {
  const explicit = rootArg >= 0 ? argv[rootArg + 1] : process.env.DSH_ROOT;
  const candidates = [explicit, join(dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh')]
    .filter(Boolean).map((p) => (p.endsWith('/') ? p.slice(0, -1) : p));
  for (const c of candidates) {
    if (c && existsSync(join(c, 'package.json'))) return c;
  }
  return null;
}

const DSH_ROOT = resolveDshRoot();
if (!DSH_ROOT) {
  console.error('[host-gap-probe] 找不到 dsh 安装根：传 --dsh-root，或设 DSH_ROOT（不要在没探测对象时报绿）');
  process.exit(2);
}

const PKG_DIR = join(DSH_ROOT, 'node_modules', '@deepseek-ai');

/** 收集某个包 lib/ 下的 js 文件（只扫一层 lib/*.js，够用且稳）。 */
function pkgFiles(pkg) {
  const dir = join(PKG_DIR, pkg, 'lib');
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 在若干包里找正则命中，返回 [{file,line,text}]（最多 3 条/探针）。 */
function scan(pkgs, regex, limit = 3) {
  const hits = [];
  for (const pkg of pkgs) {
    for (const f of pkgFiles(pkg)) {
      let src;
      try { src = readFileSync(f, 'utf8'); } catch { continue; }
      if (!regex.test(src)) continue;
      const lines = src.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i])) {
          hits.push({ file: f.replace(DSH_ROOT, '<dsh>'), line: i + 1, text: lines[i].trim().slice(0, 120) });
          if (hits.length >= limit) return hits;
        }
      }
    }
  }
  return hits;
}

/**
 * 8 项缺口。每项：
 *   gap  —— 当初判「撤不了」的理由（一句话，来自体检报告 §3）
 *   gone —— 出现这些命中即说明**缺口被补上了**（该复评）
 *   still—— 用于证明「缺口仍在」的正向证据（找不到就报「未取证」，不报绿）
 */
const ITEMS = [
  {
    id: 'agint-cron',
    host: 'dsh-schedule（schedule 服务，cron/rrule + storage v2）',
    gap: '无补跑（"without replaying a backlog"）、无事件触发、投递语义不同（AGINT 要往绑定会话注入提醒）',
    gone: /(catch[_-]?up|backfill|replayMissed|missedOccurrences|replayBacklog)/i,
    still: /without replaying a backlog/i,
    scope: ['dsh-schedule'],
  },
  {
    id: 'agint-session-extract',
    host: 'dsh-session-query-sqlite（sessionQuery 服务）',
    gap: '只有 searchSessions / searchEvents，没有 listSessions / readSession（AGINT 要按目录列会话、读原始记录做完整性检测）',
    gone: /\b(listSessions|readSession|readEvents|listEvents)\s*\(/,
    still: /\basync\s+searchSessions\s*\(/,
    scope: ['dsh-session-query-sqlite'],
  },
  {
    id: 'agint-tool-stats',
    host: 'dsh-token-meter（tokenMeter 服务）',
    gap: '只有 token 维度，没有 per-tool 调用数/失败率/延迟分位',
    gone: /(perTool|byTool|toolName\s*[:=]|toolBreakdown)/,
    still: /contextPressure/,
    scope: ['dsh-token-meter'],
  },
  {
    id: 'agint-memory',
    host: '无（宿主不存在长期记忆服务；openviking 是第三方 MCP）',
    gap: '宿主没有 memory 原语 —— 出现 provide(\'memory\') 即意味着可复评',
    gone: /provide\(\s*['"]memory['"]/,
    still: null,
    scope: ['*'],
  },
  {
    id: 'agint-rules',
    host: 'dsh-user-approval + dsh-permission-presets（审批与沙箱档位）',
    gap: '没有规则 DSL（deny/ask 规则表 + 审计），AGINT 靠 tools/pre-execute 做策略',
    gone: /provide\(\s*['"]rules['"]|ruleSet|denyRules\s*[:=]/,
    still: /super\(ctx, *['"]approval['"]\)/,
    scope: ['dsh-user-approval', 'dsh-permission-presets'],
  },
  {
    id: 'agint-metrics',
    host: 'dsh-otel（otel 服务）',
    gap: 'otel 是基础设施遥测，没有「定义领域指标 + 聚合」的公开面',
    gone: /(createCounter|createHistogram|defineMetric|meterProvider|getMeter\s*\()/,
    still: /super\(ctx, *['"]otel['"]\)/,
    scope: ['dsh-otel'],
  },
  {
    id: 'agint-compress-guard',
    host: 'dsh-compaction（compaction 服务 + compaction-basic 引擎）',
    gap: '宿主是压缩器，没有「压缩前后不变量闸门」的可否决钩子',
    gone: /(compaction\/pre|preCompact|beforeCompact|compaction\/(guard|veto)|onCompactStart)/,
    still: /super\(ctx, *['"]compaction['"]\)/,
    scope: ['dsh-compaction', 'dsh-compaction-basic'],
  },
  {
    id: 'agint-upstream-watch',
    host: 'dsh-plugin-manager（pluginManager 服务，管插件包版本）',
    gap: '管的是插件包版本；AGINT 要的是**宿主 npm tarball 的 .d.ts 依赖面 diff**（上游 API 变化）',
    gone: /(upstreamWatch|apiDiff|declarationDiff|compatWatch|releaseWatch)/i,
    still: /updateBundle/,
    scope: ['dsh-plugin-manager'],
  },
];

const allPkgs = existsSync(PKG_DIR) ? readdirSync(PKG_DIR) : [];
const rows = [];
for (const it of ITEMS) {
  const scope = it.scope[0] === '*' ? allPkgs : it.scope;
  const gone = scan(scope, it.gone);
  const still = it.still ? scan(scope, it.still, 1) : [];
  const state = gone.length > 0 ? 'MOVED' : (still.length > 0 || it.still === null ? 'GAP' : 'UNSURE');
  rows.push({ ...it, scope, gone, still, state });
}

const dshVersion = JSON.parse(readFileSync(join(DSH_ROOT, 'package.json'), 'utf8')).version;
const moved = rows.filter((r) => r.state === 'MOVED');
const unsure = rows.filter((r) => r.state === 'UNSURE');

if (asJson) {
  console.log(JSON.stringify({ dshVersion, dshRoot: DSH_ROOT, moved: moved.map((r) => r.id), rows }, null, 2));
} else {
  console.log(`[host-gap-probe] dsh ${dshVersion}  root=${DSH_ROOT}`);
  console.log('');
  for (const r of rows) {
    const mark = r.state === 'MOVED' ? '⚠ 松动' : r.state === 'GAP' ? '✓ 仍缺' : '? 未取证';
    console.log(`${mark}  ${r.id.padEnd(22)} ← ${r.host}`);
    console.log(`        判据：${r.gap}`);
    if (r.state === 'MOVED') {
      for (const h of r.gone) console.log(`        命中：${h.file}:${h.line}  ${h.text}`);
    } else if (r.state === 'UNSURE') {
      console.log('        未找到正向证据 —— 宿主包可能改名/重构，别当绿看，人工确认');
    }
    console.log('');
  }
  console.log(`合计：${rows.length} 项 · 仍缺 ${rows.length - moved.length - unsure.length} · 松动 ${moved.length} · 未取证 ${unsure.length}`);
  if (moved.length > 0) {
    console.log(`\n⇒ 有 ${moved.length} 项松动，重跑体检：先看 宿主覆盖度-可撤清单-20261208.md §3 的复评口径。`);
  } else if (unsure.length === 0) {
    console.log('\n⇒ 8 项缺口都还在，无需动作。');
  }
}

process.exitCode = moved.length > 0 ? 10 : (unsure.length > 0 ? 2 : 0);
