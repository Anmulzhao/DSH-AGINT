#!/usr/bin/env node
/**
 * tool-surface-audit.mjs — 把「每个工具的体积/调用次数」交叉到「谁提供它、代码里有没有引用」，
 * 输出一张可裁决的工具面清单。只读，不改任何配置、不写 AGINT-data。
 *
 * 为什么需要它
 * ------------
 * `bin/tool-prompt-budget.mjs` 只说「哪些工具占字节、被调了多少次」，不说「删掉它会动到谁」。
 * 而"零调用"到"可以删"之间还有三档：MCP 工具（程序化仍在用）、宿主 preset 行（可整行禁用）、
 * 自有插件工具（要改注册门控）。不做这层交叉，瘦身只能靠手工猜。
 *
 * 口径
 * ----
 * - 字节/调用数：完全来自 tool-prompt-budget（子进程调用，不重复实现其解析口径）。
 * - 归属：preset 行的 `name:` 指向的包 → 该包的 lib 里 `name: 'X'` 定义；否则按 MCP 前缀归类。
 * - 引用数：仓库内（排除 test/ 与 *.test.*）出现 `'X'` 字面量的次数，用来区分
 *   「模型从没调过、但代码里 programmatic 在用」与「彻底没人用」。
 *
 * 用法
 *   node bin/tool-surface-audit.mjs [--since-days N] [--out report.json] [--json] [--top N]
 *                                   [--dsh-root <宿主根>] [--preset <yml>]
 *
 * 退出码：0 正常；1 参数/依赖错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

function parseArgs(argv) {
  const out = {
    sinceDays: 14, top: 25, json: false,
    preset: path.join(REPO, 'presets/agint/agent.cordis.yml'),
    dshRoot: process.env.DSH_ROOT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--since-days') out.sinceDays = Number(argv[++i]);
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a === '--top') out.top = Number(argv[++i]);
    else if (a === '--preset') out.preset = path.resolve(argv[++i]);
    else if (a === '--dsh-root') out.dshRoot = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('node bin/tool-surface-audit.mjs [--since-days N] [--out f.json] [--json] [--top N]');
  process.exit(0);
}

// --- 1. 取预算口径（唯一实现者：tool-prompt-budget） ---
function loadBudget() {
  const argv = [path.join(HERE, 'tool-prompt-budget.mjs'), '--json', '--since-days', String(args.sinceDays)];
  const stdout = execFileSync(process.execPath, argv, { maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' });
  return JSON.parse(stdout);
}

// --- 2. 仓库内逐文件扫描（工具定义 / 字面量引用） ---
function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function scanSources() {
  const files = walk(path.join(REPO, 'plugins')).filter((p) => /\/lib\//.test(p) && /\.(js|mjs)$/.test(p));
  const owner = new Map();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const plugin = f.split(`${path.sep}plugins${path.sep}`)[1]?.split(path.sep)[0] ?? '?';
    for (const m of src.matchAll(/name:\s*['"]([a-zA-Z][a-zA-Z0-9_]*)['"]/g)) {
      if (!owner.has(m[1])) owner.set(m[1], plugin);
    }
  }
  const refs = new Map();
  for (const f of walk(REPO)) {
    if (!/\.(js|mjs|yml|json|md)$/.test(f)) continue;
    if (/\/test\//.test(f) || /\.test\./.test(f) || /\/node_modules\//.test(f)) continue;
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/['"]([a-zA-Z][a-zA-Z0-9_]{2,})['"]/g)) {
      refs.set(m[1], (refs.get(m[1]) ?? 0) + 1);
    }
  }
  return { owner, refs };
}

// --- 3. preset 行 → 包 ---
function presetRows(file) {
  if (!fs.existsSync(file)) return [];
  const rows = [];
  let cur = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const id = line.match(/^\s*-\s*id:\s*([\w.-]+)/);
    if (id) { cur = { id: id[1], pkg: null }; continue; }
    const name = line.match(/^\s*name:\s*['"]?([^'"\s]+)['"]?/);
    if (name && cur && !cur.pkg) { cur.pkg = name[1]; rows.push(cur); cur = null; }
  }
  return rows;
}

// --- 4. 宿主包 → 工具：读宿主自带的 tool-catalog（包列表 + 模型可见工具名），
//        比扫源码可靠 —— 源码里的工具名可能来自 helper/常量，正则抓不到。
function hostPackageTools(dshRoot) {
  const catalog = path.join(dshRoot ?? '', 'docs/tool-catalog.zh.md');
  const map = new Map();
  if (!dshRoot || !fs.existsSync(catalog)) return map;
  for (const line of fs.readFileSync(catalog, 'utf8').split('\n')) {
    if (!line.startsWith('| `@deepseek-ai/')) continue;
    const cols = line.split('|');
    if (cols.length < 3) continue;
    const pkg = cols[1].trim().replace(/`/g, '');          // `@deepseek-ai/dsh-tool-x`
    for (const m of cols[2].matchAll(/`([a-zA-Z][a-zA-Z0-9_]*)`/g)) {
      if (!map.has(m[1])) map.set(m[1], pkg);
    }
  }
  return map;
}

const budget = loadBudget();
const { owner, refs } = scanSources();
const rows = presetRows(args.preset);
const hostTools = hostPackageTools(args.dshRoot);

const out = budget.allTools.map((t) => {
  const name = t.name;
  const isMcp = name.startsWith('mcp__');
  const ownerPlugin = isMcp ? `mcp:${name.split('__')[1]}` : owner.get(name) ?? '?';
  const hostPkg = hostTools.get(name);
  // 同一个宿主包可能被多行挂载（如 subagent 的四个变体），这里列出全部候选行，由人裁决
  const hostRows = hostPkg ? rows.filter((r) => r.pkg === hostPkg).map((r) => r.id) : [];
  const row = hostRows.join('|') || null;
  const refCount = refs.get(name) ?? 0;
  let disposition;
  if (t.calls > 0) disposition = 'keep';
  else if (isMcp) disposition = 'mcp-hide';               // 程序化仍在用，只能隐藏模型面
  else if (hostRows.length > 0) disposition = 'row-disable'; // 宿主工具：禁用候选行（须查服务副作用）
  else if (hostPkg) disposition = 'host-row-missing';     // 宿主包有、preset 无对应行（全局 bundle 提供）
  else if (refCount > 1) disposition = 'defer';           // 自有工具且有引用 ⇒ 只能延迟/门控
  else disposition = 'drop';                              // 自有工具且零引用 ⇒ 可考虑删除
  return {
    name, bytes: t.bytes, calls: t.calls, exposure: t.exposure,
    owner: ownerPlugin, row: row ?? null, hostPkg: hostPkg ?? null, refs: refCount, disposition,
  };
});

const sum = (arr, f = (x) => x.bytes) => arr.reduce((s, x) => s + f(x), 0);
const byDisposition = {};
for (const r of out) (byDisposition[r.disposition] ??= []).push(r);
const totalBytes = sum(out);
const report = {
  generatedAt: new Date().toISOString(),
  sinceDays: args.sinceDays,
  tools: out.length,
  totalSchemaBytes: totalBytes,
  zeroCallBytes: sum(out.filter((r) => r.calls === 0)),
  byDisposition: Object.fromEntries(Object.entries(byDisposition).map(([k, v]) => [k, { tools: v.length, bytes: sum(v) }])),
  rows: out.sort((a, b) => b.bytes - a.bytes),
};

if (args.out) fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
if (args.json) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }

console.log(`工具 ${report.tools} 个 · schema 合计 ${totalBytes.toLocaleString()} B · 零调用 ${report.zeroCallBytes.toLocaleString()} B`);
console.log('按处置分类：');
for (const [k, v] of Object.entries(report.byDisposition)) {
  console.log(`  ${k.padEnd(12)} ${String(v.tools).padStart(3)} 个  ${v.bytes.toLocaleString().padStart(8)} B`);
}
console.log(`\n体积前 ${args.top} 名：`);
console.log(['bytes', 'calls', 'refs', 'disposition', 'row', 'owner', 'name'].join('\t'));
for (const r of report.rows.slice(0, args.top)) {
  console.log([r.bytes, r.calls, r.refs, r.disposition, r.row ?? '-', r.owner, r.name].join('\t'));
}
if (!args.out) console.log('\n（加 --out report.json 可落盘；加 --json 可给脚本消费）');
