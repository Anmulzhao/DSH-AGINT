#!/usr/bin/env node
/**
 * tool-prompt-budget.mjs — 只读量化 dsh 会话里 tools[] 的真实体积与工具调用分布。
 *
 * 为什么需要它
 * ------------
 * 仓库里 `defineTool()` 的数量不是线上注入量：宿主自带工具、global 平面工具、
 * preset 工具行三者叠加后，一个真实会话可能暴露比仓库统计更多的工具。
 * 同时「工具描述占多少 token」不能用单次请求猜——必须看 request/header
 * 快照里实际序列化的 schema。
 *
 * 口径
 * ----
 * - 数据源：$DSH_HOME/sessions/**\/session*.jsonl.zstd（默认，只读）
 * - 每轮 tools[] 体积 = Σ JSON.stringify({name, description, input_schema: parameters}).length
 *   这与 dsh-llm-deepseek 的 serialize.ts 字段集合一致；是**字节**近似，不是
 *   provider 计费 token（见 docs/known-limitations/token-cost-not-billing-grade.md）。
 * - 一次 request/header = 一个工具集 series 的快照；同 series 内工具集不变。
 * - 调用次数来自 tool/call 事件，与 header 快照分开统计。
 *
 * 用法
 *   node bin/tool-prompt-budget.mjs [--sessions <dir>] [--since-days N]
 *                                   [--limit N] [--out <report.json>] [--json]
 *
 * 退出码：0 正常；1 参数/数据源错误。不写 AGINT-data，不修改任何会话。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const ZSTD_MAGIC = 4247762216;

function parseArgs(argv) {
  const out = { sinceDays: 0, limit: 0, json: false, gate: false, maxBytes: 160 * 1024 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--sessions') out.sessions = argv[++i];
    else if (a === '--since-days') out.sinceDays = Number(argv[++i]);
    else if (a === '--limit') out.limit = Number(argv[++i]);
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a === '--gate') out.gate = true;
    else if (a === '--max-bytes') out.maxBytes = Number(argv[++i]);
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.sessions) {
    out.sessions = path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'sessions');
  }
  if (!Number.isFinite(out.sinceDays) || out.sinceDays < 0) throw new Error('--since-days must be >= 0');
  if (!Number.isFinite(out.limit) || out.limit < 0) throw new Error('--limit must be >= 0');
  if (!Number.isFinite(out.maxBytes) || out.maxBytes <= 0) throw new Error('--max-bytes must be > 0');
  return out;
}

/** Faithful copy of bin/session-integrity.mjs:95 — frame boundaries, not magic scanning. */
export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`bad zstd magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw new Error(`reserved frame-header bit at byte ${offset - 1}`);
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error(`reserved block type at byte ${offset - 3}`);
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

/** Yield decoded event records from one session log, without holding the whole file. */
export function* readEvents(file) {
  const buf = fs.readFileSync(file);
  const { frames, tornStart } = scanZstdFrames(buf);
  if (tornStart !== undefined) throw new Error(`torn zstd tail at byte ${tornStart}`);
  for (const f of frames) {
    const text = zlib.zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { yield JSON.parse(line); } catch { /* torn JSON line: ignore */ }
    }
  }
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

/** DeepSeek adapter sends {name, description, input_schema}; count those bytes. */
export function toolSchemaBytes(tool) {
  return Buffer.byteLength(JSON.stringify({
    name: tool.name ?? '',
    description: tool.description ?? '',
    input_schema: tool.parameters ?? {},
  }));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  return {
    n: s.length,
    min: s[0] ?? null,
    p25: percentile(s, 0.25),
    median: percentile(s, 0.5),
    p90: percentile(s, 0.9),
    p99: percentile(s, 0.99),
    max: s[s.length - 1] ?? null,
    mean: s.length ? Math.round(s.reduce((a, b) => a + b, 0) / s.length) : null,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node bin/tool-prompt-budget.mjs [--sessions <dir>] [--since-days N] [--limit N] [--out <file>] [--json]');
    return;
  }
  if (!fs.existsSync(opts.sessions)) throw new Error(`sessions root not found: ${opts.sessions}`);

  let files = listLogs(opts.sessions);
  if (opts.sinceDays > 0) {
    const cutoff = Date.now() - opts.sinceDays * 86400_000;
    files = files.filter(f => fs.statSync(f).mtimeMs >= cutoff);
  }
  files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (opts.limit > 0) files = files.slice(0, opts.limit);

  const perHeaderBytes = [];
  const perHeaderToolCounts = [];
  const calls = new Map();
  const exposure = new Map();
  const toolBytes = new Map();
  const toolDescBytes = new Map();
  const presets = new Map();
  let sessionCount = 0;
  let headerCount = 0;
  let callCount = 0;
  let skipped = 0;
  let totalBytes = 0;

  for (const file of files) {
    try {
      let preset = '(unknown)';
      let sessionHeaders = 0;
      const presetToolCounts = [];
      for (const ev of readEvents(file)) {
        if (ev.type === 'session') {
          const p = ev.agentPreset ?? ev.data?.agentPreset;
          if (typeof p === 'string') preset = p;
        }
        if (ev.type === 'request/header' && Array.isArray(ev.data?.header?.tools)) {
          const tools = ev.data.header.tools;
          let bytes = 0;
          for (const t of tools) {
            if (typeof t?.name !== 'string') continue;
            const b = toolSchemaBytes(t);
            bytes += b;
            exposure.set(t.name, (exposure.get(t.name) ?? 0) + 1);
            toolBytes.set(t.name, b);
            toolDescBytes.set(t.name, Buffer.byteLength(String(t.description ?? '')));
          }
          perHeaderBytes.push(bytes);
          perHeaderToolCounts.push(tools.length);
          totalBytes += bytes;
          headerCount += 1;
          sessionHeaders += 1;
          presetToolCounts.push(tools.length);
        }
        if (ev.type === 'tool/call' && typeof ev.data?.name === 'string') {
          calls.set(ev.data.name, (calls.get(ev.data.name) ?? 0) + 1);
          callCount += 1;
        }
      }
      sessionCount += 1;
      const p = presets.get(preset) ?? { sessions: 0, headers: 0, toolCounts: [] };
      p.sessions += 1;
      p.headers += sessionHeaders;
      p.toolCounts.push(...presetToolCounts);
      presets.set(preset, p);
    } catch {
      skipped += 1;
    }
  }

  const toolRows = [...toolBytes.entries()].map(([name, bytes]) => ({
    name,
    bytes,
    descriptionBytes: toolDescBytes.get(name) ?? 0,
    exposure: exposure.get(name) ?? 0,
    calls: calls.get(name) ?? 0,
  })).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));

  const zeroCall = toolRows.filter(t => t.calls === 0);
  const zeroCallBytes = toolRows.reduce((n, t) => (t.calls === 0 ? n + t.bytes : n), 0);
  const everExposedBytes = toolRows.reduce((n, t) => n + t.bytes, 0);

  const report = {
    generatedAt: new Date().toISOString(),
    source: opts.sessions,
    filesScanned: files.length,
    filesSkipped: skipped,
    sessions: sessionCount,
    headerSnapshots: headerCount,
    toolCalls: callCount,
    bytesPerHeader: stats(perHeaderBytes),
    toolsPerHeader: stats(perHeaderToolCounts),
    totalHeaderBytes: totalBytes,
    distinctTools: toolRows.length,
    zeroCallTools: zeroCall.length,
    zeroCallSchemaBytes: zeroCallBytes,
    zeroCallShare: everExposedBytes ? Number((zeroCallBytes / everExposedBytes).toFixed(4)) : null,
    presets: [...presets.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.sessions - a.sessions),
    topByCalls: [...calls.entries()].map(([name, n]) => ({ name, calls: n }))
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)).slice(0, 40),
    topByBytes: toolRows.slice(0, 40),
    allTools: toolRows,
    zeroCall,
  };

  if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);

  const observed = report.bytesPerHeader.max ?? 0;
  const gate = opts.gate
    ? { observed, limit: opts.maxBytes, verdict: observed > opts.maxBytes ? 'BLOCK' : 'PASS' }
    : null;
  if (gate?.verdict === 'BLOCK') process.exitCode = 1;

  if (opts.json) {
    console.log(JSON.stringify({ ...report, gate }, null, 2));
  } else {
    const kb = n => n === null ? 'n/a' : `${(n / 1024).toFixed(1)} KB`;
    console.log(`sessions ${report.sessions} · files ${report.filesScanned} (skipped ${skipped}) · headers ${headerCount} · calls ${callCount}`);
    console.log(`bytes/header  min ${kb(report.bytesPerHeader.min)} · median ${kb(report.bytesPerHeader.median)} · p90 ${kb(report.bytesPerHeader.p90)} · max ${kb(report.bytesPerHeader.max)}`);
    console.log(`tools/header  median ${report.toolsPerHeader.median} · max ${report.toolsPerHeader.max}`);
    console.log(`distinct tools ${report.distinctTools} · zero-call ${report.zeroCallTools} (${(report.zeroCallShare * 100).toFixed(1)}% of exposed schema bytes)`);
    console.log('\ntop 20 by bytes:');
    for (const t of report.topByBytes.slice(0, 20)) {
      console.log(`  ${String(t.bytes).padStart(7)} B  calls=${String(t.calls).padStart(5)}  ${t.name}`);
    }
    console.log('\ntop 20 by calls:');
    for (const t of report.topByCalls.slice(0, 20)) {
      console.log(`  ${String(t.calls).padStart(5)}  ${t.name}`);
    }
    if (opts.out) console.log(`\nreport: ${opts.out}`);
    if (gate) console.log(`\n[gate] max bytes/header ${gate.observed} vs limit ${gate.limit} → ${gate.verdict}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try { main(); } catch (err) {
    console.error(`tool-prompt-budget: ${err.message}`);
    process.exit(1);
  }
}
