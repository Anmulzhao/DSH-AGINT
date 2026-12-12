#!/usr/bin/env node
/**
 * 门禁：preset 里每一条 `name:` 必须能从该 preset 文件所在目录真正解析出来。
 *
 * 为什么需要它（2026-12-13 的真实事故）：
 *   App 用 `--expose-internals` 启动，cordis loader 于是走
 *   `internal.import(name, ctx.baseUrl)`；`cordis-plugin-include` 把 baseUrl
 *   设成**被 include 的 yml 所在目录**。于是 preset 里所有裸包名
 *   (`@deepseek-ai/dsh-*`) 都会从该目录向上找 node_modules。
 *   一旦 `$DSH_HOME/.agent-presets/node_modules` 没有 `@deepseek-ai/` 这一层
 *   （例如被指向 .../node_modules/@deepseek-ai），全部 row 的 import 失败，
 *   loader 的 `_init()` 直接 return ⇒ `entry.fiber === undefined`
 *   ⇒ 界面显示 `xxx: never started`（整份 preset 加载失败）。
 *   这个错误只在 App 里出现，CLI 复现不出来（CLI 走 import.meta.url 基准）。
 *
 * 只检查**真的被 profile 声明挂载**的 preset（patch 里 `path: file://...yml` 指向的文件），
 * 避免把历史备份目录（*.tmp-*）算进来。
 *
 * 用法：
 *   node bin/check-preset-resolve.mjs [--profile desktop] [--home D:/DSH/AGINT-date]
 * 退出码：0 全绿 / 1 有解析失败
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

// 2026-12-13：去掉本机路径兜底（机器私有事实不入库）。缺失即 fail-closed。
const HOME = getArg('--home', process.env.DSH_HOME);
if (!HOME) {
  console.error('[check-preset-resolve] 缺 DSH_HOME —— 设环境变量或传 --home');
  process.exit(2);
}
const PROFILE = getArg('--profile', 'desktop');
const profileDir = path.join(HOME, 'profiles', PROFILE);

const PATCH_CANDIDATES = [
  path.join(profileDir, 'cordis.patch.yml'),
  path.join(profileDir, 'plugins', 'cordis.patch.yml'),
];

/** 子 bundle（.agint-*-bundle）也各自声明 preset，一并纳入。 */
function bundlePatchFiles() {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(HOME); } catch { return out; }
  for (const name of entries) {
    if (!/^\.agint-.*-bundle$/.test(name)) continue;
    const f = path.join(HOME, name, 'cordis.patch.yml');
    if (fs.existsSync(f)) out.push({ file: f, text: fs.readFileSync(f, 'utf8') });
  }
  return out;
}

function readPatchFiles() {
  const out = [];
  for (const f of PATCH_CANDIDATES) {
    if (!fs.existsSync(f)) continue;
    out.push({ file: f, text: fs.readFileSync(f, 'utf8') });
  }
  return out;
}

/** patch 里 agent-preset 的 include 目标（只认带 file:// 的绝对路径）。 */
function declaredPresetFiles(patches) {
  const set = new Set();
  for (const { text } of patches) {
    for (const m of text.matchAll(/path:\s*['"]?(file:\/\/[^\s'"]+\.ya?ml)['"]?/g)) {
      set.add(m[1]);
    }
  }
  return [...set];
}

const NAME_RE = /^\s*(?:-\s*)?name:\s*(['"]?)([^'"\n#]+?)\1\s*$/gm;
const SKIP = new Set(['cordis:include', 'cordis:group', '@deepseek-ai/cordis-plugin-include', '@deepseek-ai/cordis-plugin-group']);

function checkPreset(fileUrl) {
  let file;
  try {
    file = fileURLToPath(fileUrl);
  } catch (e) {
    return { file: fileUrl, problems: [`file URL 无法转路径: ${e.message}`] };
  }
  if (!fs.existsSync(file)) return { file, problems: ['preset 文件不存在'] };

  const text = fs.readFileSync(file, 'utf8');
  const req = createRequire(file);
  const problems = [];
  let checked = 0;
  for (const m of text.matchAll(NAME_RE)) {
    const name = m[2].trim();
    if (!name || SKIP.has(name)) continue;
    if (name.startsWith('cordis:')) continue;
    checked++;
    if (name.startsWith('file://')) {
      let p;
      try { p = fileURLToPath(name); } catch { problems.push(`${name}（file URL 非法）`); continue; }
      if (!fs.existsSync(p)) problems.push(`${name}（文件不存在）`);
      continue;
    }
    try {
      req.resolve(name);
    } catch (e) {
      problems.push(`${name}（${e.code || e.message}）`);
    }
  }
  return { file, checked, problems };
}

function main() {
  if (!fs.existsSync(profileDir)) {
    console.error(`✗ profile 不存在: ${profileDir}`);
    process.exit(1);
  }
  const patches = readPatchFiles();
  if (patches.length === 0) {
    console.error(`✗ 未找到 patch: ${PATCH_CANDIDATES.join(' | ')}`);
    process.exit(1);
  }
  const presets = declaredPresetFiles([...patches, ...bundlePatchFiles()]);
  if (presets.length === 0) {
    console.error('✗ patch 里没有声明任何 preset（path: file://....yml）');
    process.exit(1);
  }

  const scopeHint = path.join(HOME, '.agent-presets', 'node_modules', '@deepseek-ai');
  console.log(`preset 解析门禁 | profile=${PROFILE} | 声明 ${presets.length} 个 preset`);
  console.log(`解析锚点提示: ${scopeHint} ${fs.existsSync(scopeHint) ? '✓ 存在' : '✗ 缺失（裸包名会全部解析失败）'}`);

  let bad = 0;
  for (const p of presets) {
    const r = checkPreset(p);
    const label = path.basename(path.dirname(r.file));
    if (r.problems.length) {
      bad++;
      console.log(`✗ ${label}: ${new Set(r.problems).size} 个 name 解析失败 / 检查 ${r.checked} 条`);
      for (const x of [...new Set(r.problems)].slice(0, 10)) console.log(`    ${x}`);
    } else {
      console.log(`✓ ${label}: ${r.checked} 条 name 全部可解析`);
    }
  }
  console.log(bad ? `\n✗ ${bad} 个 preset 有问题` : '\n✓ 全部 preset 解析通过');
  process.exit(bad ? 1 : 0);
}

main();
