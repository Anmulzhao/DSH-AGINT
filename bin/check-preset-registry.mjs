#!/usr/bin/env node
// 检查 profile patch 是否漏写 `disabled: false`，导致插件永远不激活。
//
// 背景（2026-12-13，AGINT v0.34.0 适配 dsh 0.3.0-rc.1）：
//   rc.1 把 agent-preset-registry 收进 @deepseek-ai/dsh-base，并出厂设为
//   `disabled: true`（dsh-base/cordis.patch.yml:187）。
//   cordis patch 的 `- id: X` 只**合并 config**，不覆盖 `disabled`。
//   ⇒ profile 层只写 config、没写 `disabled: false`，该服务就永远不激活。
//   ⇒ agentPresets 服务不存在 ⇒ 全部 agent preset 注册不上 ⇒ UI 显示「加载失败」。
//
// 判据：对目标 dsh 的每个 bundle patch，收集出厂 `disabled: true` 的条目 id；
//   再在 profile patch 里找声明了同 id、却没写 `disabled: false` 的条目。
//   交集非空即红。
//
// 用法：
//   node bin/check-preset-registry.mjs                      # 默认 desktop + 自动找 kernel
//   node bin/check-preset-registry.mjs --profile agint
//   node bin/check-preset-registry.mjs --kernel D:/DSH/AGINT-date/.agint-deps/kernel-0.3.0
//   node bin/check-preset-registry.mjs --strict             # 无 profile patch 也算红
//
// 退出码：0 = 无问题；1 = 有红；2 = 无法定位输入（不是红，是缺前提）。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')
    ? process.argv[i + 1]
    : fallback;
}

/**
 * 数据根必填（2026-12-13）：原先兜底写死本机路径，源码里留了机器私有事实，
 * 换机器就静默扫错目录。现在缺失即 fail-closed —— 门禁读错根比报错更危险。
 */
const DSH_HOME = process.env.DSH_HOME;
if (!DSH_HOME) {
  console.error('[check-preset-registry] 缺 DSH_HOME —— 设环境变量，或在 $DSH_HOME/.env 里给');
  process.exit(2);
}

/** 只遍历「条目数组」，不深入 config 对象（config.id 不是插件 id）。 */
function rows(node, out = []) {
  if (!Array.isArray(node)) return out;
  for (const entry of node) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.id === 'string') out.push(entry);
    if (Array.isArray(entry.insert)) rows(entry.insert, out);
    if (Array.isArray(entry.config)) rows(entry.config, out);
  }
  return out;
}

function loadPatch(file) {
  return rows(parseYaml(fs.readFileSync(file, 'utf8')));
}

function findKernel(explicit) {
  if (explicit) return explicit;
  const home = DSH_HOME;
  const deps = path.join(home, '.agint-deps');
  if (!fs.existsSync(deps)) return undefined;
  const kernels = fs.readdirSync(deps)
    .filter((d) => d.startsWith('kernel-') && fs.existsSync(path.join(deps, d, 'node_modules', '@deepseek-ai')))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return kernels.length ? path.join(deps, kernels[kernels.length - 1]) : undefined;
}

const profile = arg('profile', 'desktop');
const kernel = findKernel(arg('kernel', undefined));
const home = DSH_HOME;
const profilePatch = path.join(home, 'profiles', profile, 'cordis.patch.yml');

if (!kernel) {
  console.error('无法定位 kernel（没有 .agint-deps/kernel-*）。用 --kernel 指定。');
  process.exit(2);
}

// yaml 由 dsh 宿主的 node_modules 提供（白名单 docs/zero-deps-allowlist.json）。
// kernel 可能经符号链接指向 shim：CJS 解析不 realpath，兄弟依赖会找不到，先取真实路径再建 require。
const kernelReal = fs.realpathSync(kernel);
const require = createRequire(path.join(kernelReal, 'noop.js'));
let YAML;
try {
  YAML = require('yaml');
} catch {
  console.error(`找不到 yaml（应在 ${path.join(kernel, 'node_modules')} 下）。`);
  process.exit(2);
}

/**
 * 解析 YAML。patch 里 `!!js` 是 Loader 表达式标签，标准 YAML 库不认会打
 * YAMLWarning；这里临时静音并把值当标量字符串取回（与 check-preset-parity 同口径）。
 */
function parseYaml(text) {
  const realWarn = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return YAML.parse(text);
  } finally {
    process.emitWarning = realWarn;
  }
}

if (!fs.existsSync(profilePatch)) {
  console.error(`无 profile patch：${profilePatch}`);
  process.exit(process.argv.includes('--strict') ? 1 : 0);
}

// 1. 出厂禁用的 id（扫目标 dsh 全部 bundle patch）
const scope = path.join(kernel, 'node_modules', '@deepseek-ai');
const factoryDisabled = new Map(); // id -> 声明它的 bundle
for (const pkg of fs.readdirSync(scope)) {
  const patchFile = path.join(scope, pkg, 'cordis.patch.yml');
  if (!fs.existsSync(patchFile)) continue;
  let entries;
  try {
    entries = loadPatch(patchFile);
  } catch {
    continue; // 上游 patch 解析失败由 check-patch-yaml 负责，这里不重复报
  }
  for (const e of entries) {
    if (e.disabled === true && !factoryDisabled.has(e.id)) factoryDisabled.set(e.id, pkg);
  }
}

// 2. profile 层声明了、但没启用
const declared = loadPatch(profilePatch);
const failures = [];
for (const e of declared) {
  if (!factoryDisabled.has(e.id)) continue;
  if (e.disabled === false) continue;
  failures.push({
    id: e.id,
    bundle: factoryDisabled.get(e.id),
    why: e.disabled === true ? 'profile 显式写了 disabled: true' : 'profile 没写 disabled: false',
  });
}

if (failures.length === 0) {
  console.log(`✅ preset-registry: profile "${profile}" 已启用全部 ${factoryDisabled.size} 个出厂禁用条目中它声明的那部分`);
  process.exit(0);
}

console.error(`❌ preset-registry: profile "${profile}" 有 ${failures.length} 个条目永远不会激活`);
for (const f of failures) {
  console.error(`  - ${f.id}（${f.bundle} 出厂 disabled: true；${f.why}）`);
  console.error(`    修法：在 ${profilePatch} 的该条目下加一行  disabled: false`);
}
console.error('\n说明：cordis patch 的 `- id: X` 只合并 config，不覆盖 disabled。');
process.exit(1);
