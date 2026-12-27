#!/usr/bin/env node
/**
 * check-inject-declarations.mjs — 插件 manifest 的 inject 台账必须与 lib 导出的 inject 一致，
 * 且任何 inject 声明不得再出现裸 `timer`（dsh 0.4.0 起服务键是 `std:timer`）。
 *
 * # 为什么需要它
 * 1. 运行时 cordis 只认插件模块导出的 `inject`；`manifest.json` 的 `spec.cordis.inject`
 *    是台账（现在无执行消费方）。两者长期漂移：2026-12-27 实测 9 个插件不一致
 *    （多报 / 漏报 / 写成软依赖）。台账错不会当场报错，但会误导排障与后续装配工具。
 * 2. dsh 0.4.0-rc.1（cordis 4.3.0）把 timer 服务键从 `timer` 改到 `std:timer`。
 *    漏改的插件注入不到 timer，cordis 拒绝挂载，而症状只是「插件没出现」。
 *    这条门禁钉住两处：manifest 与所有 lib/*.js 的 inject 数组都不许出现 `timer`。
 *
 * # 用法
 *   node bin/check-inject-declarations.mjs [--plugins-dir <dir>] [--json]
 *
 * 退出码 0 = 通过；1 = 有漂移或裸 timer。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGINS = path.resolve(HERE, '..', 'plugins');

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
}

/** 去掉块注释与整行注释（本仓 lib 文件无嵌套块注释）。 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** 从源码静态读出顶层 `const inject = [...]` 的字符串数组；读不到返回 null。 */
export function readInjectArray(src) {
  const clean = stripComments(src);
  const m = clean.match(/^\s*const\s+inject\s*=\s*\[([\s\S]*?)\]\s*;?/m);
  if (!m) return null;
  const body = m[1].trim();
  if (!/^[\s'"`,A-Za-z0-9._:\-/]*$/.test(body)) return null;
  try {
    const arr = Function(`return [${body}]`)();
    return Array.isArray(arr) ? arr.map(String) : null;
  } catch {
    return null;
  }
}

/** 找出 lib 目录下所有 .js 文件里 inject 数组中的裸 `timer`。 */
export function findBareTimer(pluginsDir) {
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(m?js)$/.test(ent.name)) {
        const src = stripComments(fs.readFileSync(p, 'utf8'));
        const re = /\binject\s*[:=]\s*\[([\s\S]*?)\]/g;
        let m;
        while ((m = re.exec(src)) !== null) {
          if (/['"]timer['"]/.test(m[1])) {
            hits.push(`${path.relative(pluginsDir, p)}  inject 数组含裸 'timer'（应为 'std:timer'）`);
          }
        }
      }
    }
  };
  if (fs.existsSync(pluginsDir)) walk(pluginsDir);
  return hits;
}

/** 列出 plugins/<x> 与 plugins/<group>/<x> 两级目录。 */
function listPluginDirs(pluginsDir) {
  const out = [];
  for (const g of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!g.isDirectory() || g.name.startsWith('.') || g.name === 'node_modules') continue;
    const top = path.join(pluginsDir, g.name);
    if (fs.existsSync(path.join(top, 'manifest.json'))) out.push(top);
    for (const s of fs.readdirSync(top, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const nested = path.join(top, s.name);
      if (fs.existsSync(path.join(nested, 'manifest.json'))) out.push(nested);
    }
  }
  return out.sort();
}

export function check(pluginsDir) {
  const failures = [];
  let checked = 0;
  let skipped = 0;
  for (const dir of listPluginDirs(pluginsDir)) {
    const rel = path.relative(pluginsDir, dir).replace(/\\/g, '/');
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    } catch (e) {
      failures.push(`${rel}: manifest.json 解析失败（${e.message}）`);
      continue;
    }
    // 两种形状：新式 spec.cordis（多数）与旧式顶层 cordis（abtest / quality-sandbox / quality-static）。
    const cordis = (manifest.spec && manifest.spec.cordis) || manifest.cordis || null;
    for (const key of ['inject', 'optionalInject']) {
      for (const name of (cordis && Array.isArray(cordis[key]) ? cordis[key] : [])) {
        if (name === 'timer') failures.push(`${rel}: manifest cordis.${key} 含裸 'timer'（应为 'std:timer'）`);
      }
    }
    const libFile = path.join(dir, 'lib', 'index.js');
    if (!fs.existsSync(libFile)) { skipped += 1; continue; }
    const libInj = readInjectArray(fs.readFileSync(libFile, 'utf8'));
    if (libInj === null) { skipped += 1; continue; }
    const manifestInj = cordis && Array.isArray(cordis.inject) ? cordis.inject : null;
    if (manifestInj === null) {
      failures.push(`${rel}: manifest 缺 cordis.inject（lib 导出 ${JSON.stringify(libInj)}）`);
      continue;
    }
    checked += 1;
    const a = [...manifestInj].sort();
    const b = [...libInj].sort();
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      failures.push(`${rel}: manifest.inject=${JSON.stringify(manifestInj)} ≠ lib.inject=${JSON.stringify(libInj)}`);
    }
  }
  failures.push(...findBareTimer(pluginsDir));
  return { failures, checked, skipped };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const pluginsDir = path.resolve(argValue(argv, '--plugins-dir') || DEFAULT_PLUGINS);
  const r = check(pluginsDir);
  if (argv.includes('--json')) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const f of r.failures) console.error(`FAIL  ${f}`);
    console.log(`check-inject-declarations: compared ${r.checked} plugin(s), skipped ${r.skipped} (no lib inject), ${r.failures.length} failure(s)`);
  }
  process.exit(r.failures.length > 0 ? 1 : 0);
}
