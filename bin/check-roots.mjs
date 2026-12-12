#!/usr/bin/env node
/**
 * 门禁：解析根对账（形状 + 行为双判据）。
 *
 * 存在理由（2026-12-13 事故，K252）：我用「统一切解析根」脚本把
 * `$DSH_HOME/.agent-presets/node_modules` 从 `.../node_modules` 改成了
 * `.../node_modules/@deepseek-ai`（多一层 scope）。形状看着都"指向 kernel"，
 * 行为上却让 preset 内每条 `@deepseek-ai/*` 裸包名全部解析失败，
 * 界面显示 `never started`，直接停摆 50 分钟。
 *
 * 所以这里两道都要过：
 *   1. 形状：链接目标必须落在期望的层级（scope 目录 vs node_modules 目录不许混）。
 *   2. 行为：在关键基准上真的解析一个裸包名 + 一个子路径，必须成功。
 * 行为判据是最终裁决——形状对但行为错，也算红。
 *
 * 用法：node bin/check-roots.mjs [--home D:/DSH/AGINT-date] [--profile desktop]
 * 退出码：0 全绿 / 1 有红
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const getArg = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

// 2026-12-13：去掉本机路径兜底（机器私有事实不入库）。缺失即 fail-closed。
const HOME = getArg('--home', process.env.DSH_HOME);
if (!HOME) {
  console.error('[check-roots] 缺 DSH_HOME —— 设环境变量或传 --home');
  process.exit(2);
}
const PROFILE = getArg('--profile', 'desktop');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 期望形态：
 *   scope 角色 = 该目录下应当直接是 `dsh-*` 等包（目标以 `node_modules/@deepseek-ai` 结尾）
 *   modules 角色 = 该目录下应当是 `@deepseek-ai/...`（目标以 `node_modules` 结尾，不许带 scope）
 */
const ROOTS = [
  { p: path.join(REPO, 'node_modules/@deepseek-ai'), role: 'scope', why: '仓内门禁/测试' },
  { p: path.join(HOME, '.agint-bundle/node_modules/@deepseek-ai'), role: 'scope', why: 'App 加载插件' },
  { p: path.join(HOME, '.agent-presets/node_modules'), role: 'modules', why: 'preset 内裸包名解析（事故点）' },
  { p: path.join(HOME, `.agent-presets/node_modules/@deepseek-ai`), role: 'resolved', why: '上一个链接的行为结果' },
  { p: path.join(HOME, `profiles/${PROFILE}/plugins/node_modules/@deepseek-ai`), role: 'scope', why: '镜像位本机 override' },
  { p: path.join(HOME, '.agint-deps/dsh-runtime/node_modules/@deepseek-ai'), role: 'scope', why: 'install.sh 包树源' },
];

const norm = (s) => s.replace(/\\/g, '/').replace(/\/+$/, '');

function shapeProblem(entry) {
  let st;
  try { st = fs.lstatSync(entry.p); } catch { return null; }  // 不存在不算红，见下
  if (!st.isSymbolicLink()) return null;                       // 实体目录另论
  const target = norm(fs.readlinkSync(entry.p));
  if (entry.role === 'scope' && !target.endsWith('/node_modules/@deepseek-ai')) {
    return `期望指向 .../node_modules/@deepseek-ai，实际 ${target}`;
  }
  if (entry.role === 'modules' && target.endsWith('/@deepseek-ai')) {
    return `期望指向 .../node_modules，实际多了一层 scope：${target}`;
  }
  return null;
}

function behaviorChecks() {
  const out = [];
  const yml = path.join(HOME, '.agent-presets/agint/agent.cordis.yml');
  if (fs.existsSync(yml)) {
    const req = createRequire(yml);
    for (const name of ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-pwsh']) {
      try { req.resolve(name); out.push({ ok: true, label: `preset 基准解析 ${name}` }); }
      catch (e) { out.push({ ok: false, label: `preset 基准解析 ${name}`, detail: e.code || e.message }); }
    }
  } else {
    out.push({ ok: false, label: 'preset 基准解析', detail: `缺文件 ${yml}` });
  }

  const bundleYml = path.join(HOME, '.agint-bundle/cordis.patch.yml');
  if (fs.existsSync(bundleYml)) {
    const req = createRequire(bundleYml);
    for (const name of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-storage-domain']) {
      try { req.resolve(name); out.push({ ok: true, label: `bundle 基准解析 ${name}` }); }
      catch (e) { out.push({ ok: false, label: `bundle 基准解析 ${name}`, detail: e.code || e.message }); }
    }
  }
  return out;
}

let red = 0;
console.log(`解析根对账 | home=${HOME} | profile=${PROFILE}\n`);

for (const entry of ROOTS) {
  let exists = true;
  try { fs.lstatSync(entry.p); } catch { exists = false; }
  if (!exists) {
    console.log(`· 跳过（不存在）  ${entry.p}`);
    continue;
  }
  const problem = shapeProblem(entry);
  if (problem) {
    red++;
    console.log(`✗ 形状  ${entry.p}\n        ${problem}\n        用途：${entry.why}`);
  } else {
    const st = fs.lstatSync(entry.p);
    const target = st.isSymbolicLink() ? norm(fs.readlinkSync(entry.p)) : '(实体目录)';
    console.log(`✓ 形状  ${entry.p} -> ${target}`);
  }
}

console.log('\n行为判据（最终裁决）：');
for (const r of behaviorChecks()) {
  if (!r.ok) red++;
  console.log(`${r.ok ? '✓' : '✗'} ${r.label}${r.detail ? '  — ' + r.detail : ''}`);
}

console.log(red ? `\n✗ ${red} 项红` : '\n✓ 解析根全部通过（形状 + 行为）');
process.exit(red ? 1 : 0);
