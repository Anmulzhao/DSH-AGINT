#!/usr/bin/env node
/**
 * build-presets.mjs — 子 preset（区块链 / 投研 / 运维 / 镜像）由母体 agint 生成
 *
 * 为什么要有它：
 *   5 份 agent.cordis.yml 原来各拷一份同一套 50+ 行工具面。dsh 每次升级或母体改行，
 *   都要在 5 个仓各改一遍——2026-12-31 适配 0.4.1 时就留下过三份真实漂移：
 *   子 preset 的 delegation / planning / tool-skill 还停在旧版文案与旧键
 *   （backgroundMode: continuable、缺 tool-document …）。
 *   本脚本把公共行收敛成单一来源：
 *     公共行 = presets/agint/agent.cordis.yml（母文件，手写）
 *     差异   = 子 preset 目录下 agent.delta.yml（persona / tool-web / 领域专属块）
 *     产物   = 同目录 agent.cordis.yml
 *
 * 合并规则：
 *   - 以母文件的块顺序为准（块 = `- id:` 起至下一 `- id:` 前，含其前导注释）；
 *   - delta 里同 id 的块 → 原位替换（persona、tool-web …）；
 *   - delta 里多出来的块 → 追加到末尾（如 agint-investor 的 crisis-engine）；
 *   - 文件头（preamble）= delta 的文件头 + 一行生成标记。
 *
 * targets（子 preset 目录映射，机器私有、不入库）：
 *   presets/_common/targets.local.json，模板见 targets.example.json。
 *   值 = 该 preset 的目录（含 agent.delta.yml 与待生成的 agent.cordis.yml）。
 *
 * 用法：
 *   node bin/build-presets.mjs            # 生成并写回
 *   node bin/build-presets.mjs --check    # 只校验产物与重算一致（不写；不一致 exit 1）
 *   node bin/build-presets.mjs --only agint-ops
 *   node bin/build-presets.mjs --targets <file.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_FILE = path.join(ROOT, 'presets', 'agint', 'agent.cordis.yml');
const DEFAULT_TARGETS = path.join(ROOT, 'presets', '_common', 'targets.local.json');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const ID_RE = /^- id:\s*(\S+)\s*$/;

/** 把一份 entry-list 文本切成 { preamble, blocks:[{id, lead, lines, tail}] }。
 *  lead = 顶格注释/空行（从上一块尾部剥来，视觉上属于本块）；lines 从 `- id:` 行起。 */
export function parseEntries(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const idxs = [];
  for (let i = 0; i < lines.length; i++) if (ID_RE.test(lines[i])) idxs.push(i);
  if (!idxs.length) throw new Error('no `- id:` entries found');
  const preamble = lines.slice(0, idxs[0]);
  const blocks = [];
  for (let k = 0; k < idxs.length; k++) {
    const s = idxs[k];
    const e = k + 1 < idxs.length ? idxs[k + 1] : lines.length;
    blocks.push({ id: lines[s].match(ID_RE)[1], lines: lines.slice(s, e), lead: [] });
  }
  for (let k = 0; k < blocks.length; k++) {
    const bl = blocks[k].lines;
    let j = bl.length - 1;
    const peeled = [];
    while (j > 0) {
      const l = bl[j];
      if (l.trim() === '' || /^#/.test(l)) { peeled.unshift(l); j--; } else break;
    }
    if (peeled.length) {
      blocks[k].lines = bl.slice(0, j + 1);
      if (k + 1 < blocks.length) blocks[k + 1].lead = peeled.concat(blocks[k + 1].lead);
      else blocks[k].tail = peeled;
    }
  }
  return { preamble, blocks };
}

/** parseEntries 的逆操作。 */
export function joinEntries({ preamble, blocks }) {
  const out = [];
  out.push(...preamble);
  for (const b of blocks) {
    out.push(...b.lead, ...b.lines);
  }
  const last = blocks[blocks.length - 1];
  if (last && last.tail) out.push(...last.tail);
  return out.join('\n');
}

const trimEndBlank = (lines) => {
  const a = lines.slice();
  while (a.length && a[a.length - 1].trim() === '') a.pop();
  return a;
};

/** delta 块前导空行压到恰好 1 个：避免生成物在块间比母体多出空行。 */
const normalizeLead = (lead) => {
  if (!lead || !lead.length) return lead;
  let i = 0;
  while (i < lead.length && lead[i].trim() === '') i++;
  if (i === 0) return lead;
  return ['', ...lead.slice(i)];
};

/** base（母体）+ delta → 生成的完整文本。 */
export function mergePreset(baseText, deltaText) {
  const base = parseEntries(baseText);
  const delta = parseEntries(deltaText);
  const baseIds = new Set(base.blocks.map((b) => b.id));
  const seen = new Set();
  const overrides = new Map();
  const extras = [];
  for (const b of delta.blocks) {
    if (seen.has(b.id)) throw new Error(`delta 内重复块 id: ${b.id}`);
    seen.add(b.id);
    if (baseIds.has(b.id)) overrides.set(b.id, { ...b, lead: normalizeLead(b.lead) });
    else extras.push({ ...b, lead: normalizeLead(b.lead) });
  }
  const blocks = base.blocks.map((b) => overrides.get(b.id) ?? b);
  // 追加 extra：它们从 delta 的尾部剥离带过来的 lead / tail 保持原样
  for (const x of extras) blocks.push(x);

  // 文件头 = delta 的 preamble + 生成标记
  const head = trimEndBlank(delta.preamble);
  const marker = [
    '# ⚠ 生成文件（勿手改）：公共行来自 DSH-AGINT presets/agint/agent.cordis.yml，',
    '#   本 preset 的差异在 agent.delta.yml。改完重跑：node bin/build-presets.mjs（母仓）。',
  ];
  return joinEntries({ preamble: [...head, '', ...marker, ''], blocks });
}

function loadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function main() {
  const check = flag('--check');
  const only = opt('--only', null);
  const targetsFile = opt('--targets', DEFAULT_TARGETS);
  if (!fs.existsSync(targetsFile)) {
    console.error(`[build-presets] 缺 targets 配置: ${targetsFile}`);
    console.error('  → cp presets/_common/targets.example.json presets/_common/targets.local.json 并按本机填路径');
    process.exit(2);
  }
  const targets = loadJson(targetsFile);
  const baseText = fs.readFileSync(BASE_FILE, 'utf8');

  let bad = 0;
  for (const [id, dir] of Object.entries(targets)) {
    if (only && id !== only) continue;
    const deltaFile = path.join(dir, 'agent.delta.yml');
    const outFile = path.join(dir, 'agent.cordis.yml');
    if (!fs.existsSync(deltaFile)) { console.error(`[build-presets] ${id}: 缺 ${deltaFile}`); bad++; continue; }
    let out;
    try {
      out = mergePreset(baseText, fs.readFileSync(deltaFile, 'utf8'));
    } catch (e) {
      console.error(`[build-presets] ${id}: ${e.message}`);
      bad++; continue;
    }
    const cur = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
    if (check) {
      const ok = cur === out;
      console.log(`${ok ? 'OK  ' : 'DIFF'} ${id}`);
      if (!ok) bad++;
    } else {
      if (cur === out) { console.log(`noop ${id}`); continue; }
      fs.writeFileSync(outFile, out, 'utf8');
      console.log(`wrote ${outFile}`);
    }
  }
  if (bad) { console.error(`[build-presets] ${check ? '不一致' : '失败'} ${bad} 项`); process.exit(1); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
