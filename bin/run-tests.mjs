#!/usr/bin/env node
/**
 * bin/run-tests.mjs —— 全仓测试的**可复现跑法** + 长期红测试**归属门禁**（2026-12-02）
 *
 * ## 为什么需要它
 *
 * 路线图「基础设施静默失效」一节有一条待办：*跑全部插件测试，把长期红的逐条定归属
 * （修 / 删 / 标 known-red），不允许无主红测试常驻*。这条一直做不动，不是因为没人愿意，
 * 是因为**跑不出可信的红绿**。2026-12-02 实测三处：
 *
 *   ① `os.tmpdir()` 在本机是 10M tmpfs ⇒ 全仓测试大面积 `ENOSPC`，586 条假红；
 *   ② 插件 lib 里 `import '@deepseek-ai/dsh-storage-json'` 这类裸包名，仓库根没有
 *      `node_modules` ⇒ `ERR_MODULE_NOT_FOUND`，26 个文件整片红；
 *   ③ `bin/check-patch-yaml` 之类要 `AGINT_DSH_RUNTIME` 才拿得到 js-yaml。
 *
 * 三者都是**环境缺口**，但症状与「代码真的坏了」长得一模一样。人看一眼满屏红就关掉了，
 * 于是真红也一起被忽略 —— 这正是「测试写了、实现没落地」那类病的温床。
 *
 * 本脚本把上述环境缺口一次性补齐（临时目录、依赖软链、运行时路径），再跑测试，
 * 最后与 `test/known-red.json` 做差集：**只对「新增红」和「无主红」判失败**。
 *
 * ## 纪律
 *
 * - **不静默降级**：解析不到 dsh 运行时 ⇒ 退出码 2 并给修法，不当成「没有测试」。
 * - **不隐藏红**：基线里的红照样逐条打印，只是区分「已知 / 新增 / 无主」。
 * - **不替人定归属**：`--update-baseline` 只会把新红标成 `unclassified` 并**判红**，
 *   `disposition` / `reason` 必须人填（或由 agent 填后评审）。机器不猜「这条是环境问题」。
 * - **不做原地修复**：只跑、只报告；依赖软链是唯一写操作，且只写在 `node_modules/`（已 gitignore）。
 *
 * ## 用法
 *
 *   node bin/run-tests.mjs                  # 跑全仓，按基线判定
 *   node bin/run-tests.mjs --json           # 机读（含 failures / diff）
 *   node bin/run-tests.mjs --filter rules   # 只跑路径含 rules 的文件（跳过基线判定）
 *   node bin/run-tests.mjs --update-baseline # 重建基线：新红标 unclassified 并提示填归属
 *   node bin/run-tests.mjs --list           # 只列将要跑的文件，不执行
 *
 * 环境变量：`AGINT_DSH_RUNTIME`（dsh 安装的 node_modules）/ `DSH_ROOT` / `AGINT_TEST_NODE`
 *
 * 退出码：0 全绿或只剩已定归属的已知红 / 1 新增红或无主红 / 2 环境自检失败
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, lstatSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BASELINE_REL = 'test/known-red.json';
export const DISPOSITIONS = ['fix', 'known-red', 'env', 'expected'];

/** 测试文件判据：`*.test.mjs` / `*.test.js`。文件级失败条目也用这个名字形态。 */
export function isTestFilePath(p) {
  return /\.test\.(mjs|js)$/.test(String(p ?? ''));
}

function relPath(p, repoRoot) {
  const s = String(p ?? '').replace(/\\/g, '/');
  if (!repoRoot) return s;
  const root = String(repoRoot).replace(/\\/g, '/').replace(/\/+$/, '');
  return s.startsWith(root + '/') ? s.slice(root.length + 1) : s;
}

/**
 * 解析 node --test 的 TAP 输出。
 *
 * 只取两样东西：**叶子失败用例**（人读的红）与 **文件级失败**（模块加载失败这类整片红，
 * 名字本身就是文件路径）。node 汇总里的 `# fail` 会把文件级条目再算一次，所以两者
 * 数字不相等是正常的 —— 报告里并排印出来，避免「为什么 42 条却只列了 33 条」的困惑。
 *
 * @param {string} text TAP 文本
 * @param {{repoRoot?: string}} [opts]
 */
export function parseTap(text, opts = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const leafFailures = [];
  const fileFailures = [];
  const summary = { tests: null, pass: null, fail: null, skipped: null };
  let currentFile = null;
  let pendingError = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    // 模块加载 / 语法层错误会先打一行 `# Error [ERR_...]`，再报整文件失败。
    // 抓下来挂到下一个失败块上 —— 否则整片红只剩一句 "test failed"，查不动。
    const topError = line.match(/^# Error (.+)$/);
    if (topError) { pendingError = topError[1].trim(); continue; }

    const header = line.match(/^# Subtest: (.+)$/);
    if (header) {
      const name = header[1].trim();
      if (isTestFilePath(name)) currentFile = name;
      continue;
    }

    const sum = line.match(/^# (tests|pass|fail|skipped) (\d+)$/);
    if (sum) {
      summary[sum[1]] = Number(sum[2]);
      continue;
    }

    const point = line.match(/^(not ok|ok) \d+ - (.*)$/);
    if (!point) continue;

    // 逐块收集 location / error，块以 `  ...` 收尾。
    let location = null;
    let error = '';
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const l = lines[j];
      if (l.trim() === '...') break;
      const loc = l.match(/^\s+location: '(.+)'$/);
      if (loc && location === null) {
        // TAP 的 location 是 YAML 单引号串，Windows 路径里的 `\` 被转义成 `\\`。
        // 不还原就会得到 `D:\\DSH\\…`，再经 relPath 的 `\`→`/` 变成 `D://DSH//…`，
        // 与基线里的相对路径永远对不上 ⇒ 所有红都误判成「新增红」、所有基线都误判成
        // 「已转绿」（2026-12-05 在本机实测：39 红 / 36 绿全错位）。
        const raw = loc[1].replace(/\\\\/g, '\\');
        location = raw.replace(/:\d+:\d+$/, '');
      }
      if (error === '') {
        const inline = l.match(/^\s+error: (.*)$/);
        if (inline) {
          if (inline[1].trim() === '|-') {
            // 多行错误：后续更深缩进的行拼成一行，够判读即可（不追求还原换行）。
            const parts = [];
            for (let k = j + 1; k < lines.length && /^\s{4,}\S/.test(lines[k]); k += 1) {
              parts.push(lines[k].trim());
            }
            error = parts.join(' ');
          } else {
            // TAP 的单行 error 带引号（`error: 'test failed'`）。不剥引号会让
            // 「是不是那句没信息量的 test failed」判不出来 —— 整文件失败就查不动了。
            error = inline[1].trim().replace(/^'(.*)'$/, '$1');
          }
        }
      }
    }
    i = j;

    if (point[1] !== 'not ok') continue;

    const name = point[2];
    const fromLocation = location && isTestFilePath(location) ? location : null;
    const file = relPath(fromLocation ?? currentFile ?? '(unknown)', opts.repoRoot);
    // 整文件失败的块里 error 恒为 "test failed"（没有信息量），真正的加载错误在前面的
    // `# Error ...` 行里。所以文件级条目优先用 pendingError。
    const blockError = String(error || '');
    const isFileLevel = isTestFilePath(name);
    const picked = isFileLevel && (blockError === '' || blockError === 'test failed') && pendingError
      ? pendingError
      : blockError || pendingError;
    pendingError = '';
    const entry = { file, test: name, error: String(picked).slice(0, 400) };
    if (isFileLevel) {
      // 整文件失败：名字就是路径。统一成同一把 key，好进基线（否则每次跑都算新增红）。
      fileFailures.push({ ...entry, test: FILE_LEVEL_TEST, path: relPath(name, opts.repoRoot) });
    } else {
      leafFailures.push(entry);
    }
  }

  return { leafFailures, fileFailures, summary };
}

/** 整文件失败在基线里的统一 test 名（不随文件路径变，避免 key 漂移）。 */
export const FILE_LEVEL_TEST = '<整文件失败>';

/**
 * 把叶子失败与整文件失败合并成「这次真红的东西」，供基线与门禁统一比对。
 * ⛔ 只比叶子会导致「整片红但名字不是用例」的失败绕过门禁 —— 2026-12-02 实测踩到过。
 */
export function allFailures(parse) {
  return [...(parse?.leafFailures ?? []), ...(parse?.fileFailures ?? [])];
}

const keyOf = (f) => `${f.file}::${f.test}`;

/**
 * 与基线做差集。三种结论各有各的处置，不能混：
 *
 *   - `newRed`   基线里没有 ⇒ **新增红**，退出码 1（这是门禁真正要拦的东西）
 *   - `unowned`  基线里有、但没填 disposition/reason ⇒ **无主红**，退出码 1
 *     （路线图原话：不允许无主红测试常驻。空 reason 等于没人认领）
 *   - `fixed`    基线里有、这次绿了 ⇒ 提示基线过期，需要 `--update-baseline` 收尾
 *
 * @param {Array<{file:string,test:string}>} failures
 * @param {{entries?: Array<object>}} baseline
 */
export function diffBaseline(failures, baseline) {
  const base = new Map((baseline?.entries ?? []).map((e) => [`${e.file}::${e.test}`, e]));
  const redKeys = new Set(failures.map(keyOf));
  // 通配条目（`<file>::*`）只用于「同一文件里哪个用例红是随机的」那一类：
  // 并发抖动会轮换失败用例名，逐条登记等于每周都判一次「新增红」，门禁就废了。
  // ⛔ 通配不是豁免：它照样要有 disposition + reason，且**只覆盖该文件**。
  const lookup = (f) => base.get(keyOf(f)) ?? base.get(`${f.file}::*`) ?? null;
  const newRed = failures.filter((f) => !lookup(f));
  const known = failures.filter((f) => lookup(f));
  const unowned = known.filter((f) => {
    const e = lookup(f);
    return !e.disposition || e.disposition === 'unclassified' || !String(e.reason ?? '').trim();
  });
  const greenKeys = new Set(failures.map((f) => f.file));
  const fixed = [...base.entries()]
    .filter(([k, e]) => (e.test === '*' ? !greenKeys.has(e.file) : !redKeys.has(k)))
    .map(([, e]) => e);
  return { newRed, known, unowned, fixed };
}

/**
 * 重建基线。**保留**已有条目的 disposition / reason / since（归属是人定的，
 * 机器只更新「这一次还是红的」这个事实）；**丢弃**已经转绿的条目（它们不再是红）。
 *
 * @param {Array<{file:string,test:string}>} failures
 * @param {{entries?: Array<object>}} [previous]
 * @param {{today?: string}} [opts]
 */
export function buildBaseline(failures, previous = {}, opts = {}) {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const prev = new Map((previous?.entries ?? []).map((e) => [`${e.file}::${e.test}`, e]));
  const entries = [];
  const wildcardFiles = new Set();
  for (const f of failures) {
    // 该文件已有通配条目 ⇒ 不再逐条登记（否则通配变成摆设，且条目随抖动增殖）。
    const wild = prev.get(`${f.file}::*`);
    if (wild) {
      if (!wildcardFiles.has(f.file)) { entries.push({ ...wild }); wildcardFiles.add(f.file); }
      continue;
    }
    const old = prev.get(keyOf(f));
    entries.push(old
      ? { ...old, file: f.file, test: f.test }
      : { file: f.file, test: f.test, disposition: 'unclassified', reason: '', owner: '', since: today });
  }
  entries.sort((a, b) => a.file.localeCompare(b.file) || a.test.localeCompare(b.test));
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    note: '全仓测试的已知红清单（bin/run-tests.mjs 维护）。disposition: fix=要修 / known-red=已知缺陷暂接受 / env=本机环境或平台特有（正常开发机不红）/ expected=负控制，故意红。reason 必填，owner 可留空。since 由脚本在首次登记时写入，用于统计「红了多久」。test 写成 `*` = 该文件内失败用例名会轮换（并发抖动），只允许用于这种情况且必须写清 reason。',
    entries,
  };
}

/**
 * 找 dsh 运行时的 node_modules（测试要的 `@deepseek-ai/*` 与 js-yaml 都在里面）。
 * 顺序：显式环境变量 > DSH_ROOT/AGINT_DSH_ROOT > nvm 下的 dsh 安装 > 仓库软链反查。
 *
 * @param {{env?: Record<string,string|undefined>, home?: string, exists?: (p:string)=>boolean, readdir?: (p:string)=>string[]}} [ctx]
 * @returns {{nodeModules: string, source: string}|null}
 */
export function findDshRuntime(ctx = {}) {
  const env = ctx.env ?? process.env;
  const exists = ctx.exists ?? existsSync;
  const readdir = ctx.readdir ?? ((p) => readdirSync(p));
  const home = ctx.home ?? env.HOME ?? '';

  const candidates = [];
  if (env.AGINT_DSH_RUNTIME) candidates.push({ p: env.AGINT_DSH_RUNTIME, source: 'AGINT_DSH_RUNTIME' });
  if (env.DSH_ROOT) candidates.push({ p: join(env.DSH_ROOT, 'node_modules'), source: 'DSH_ROOT' });
  if (env.AGINT_DSH_ROOT) candidates.push({ p: join(env.AGINT_DSH_ROOT, 'node_modules'), source: 'AGINT_DSH_ROOT' });

  // nvm 下的全局安装（本机 dsh 的真实落位）。不调 npm，避免 PATH 与权限的连锁依赖。
  if (home) {
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    try {
      for (const v of readdir(nvmRoot)) {
        candidates.push({
          p: join(nvmRoot, v, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'),
          source: `nvm:${v}`,
        });
      }
    } catch { /* 没有 nvm 就跳过，这不是错误 */ }
  }

  for (const c of candidates) {
    if (!c.p) continue;
    // 判据用测试真正会 import 的包，而不是「目录存在」—— 空目录比没有更误导。
    if (exists(join(c.p, '@deepseek-ai', 'dsh-storage-json'))) return { nodeModules: c.p, source: c.source };
  }
  return null;
}

/**
 * 在仓库根建 `node_modules/` 软链，让插件 lib 里的裸包名能解析。
 *
 * 为什么是软链而不是 NODE_PATH：这些 import 是 **ESM**，ESM 解析不读 NODE_PATH，
 * 只按目录上溯找 node_modules。宿主跑起来没这个问题（bundle 自带 node_modules），
 * 只有「在仓库里直接跑测试」缺这一层。
 *
 * @returns {{created: string[], skipped: string[], reason?: string}}
 */
export function ensureDependencyLinks(repoRoot, nodeModules) {
  const target = join(repoRoot, 'node_modules');
  const created = [];
  const skipped = [];

  if (existsSync(target) && !lstatSync(target).isDirectory()) {
    return { created, skipped, reason: `${target} 已存在且不是目录（可能是文件或断链），不覆盖` };
  }
  try { mkdirSync(target, { recursive: true }); } catch (e) {
    return { created, skipped, reason: `建 ${target} 失败：${e?.message ?? e}` };
  }

  // `zod` 也要链：`agint-upstream-watch/lib/storage.js` 直接 import zod 做存储域 schema，
  // 缺它时「在仓库里单独跑该插件的 smoke」会 ERR_MODULE_NOT_FOUND（2026-12-05 实测：
  // check-wiring 的查 I 按 manifest 的 entry 直接 spawn smoke，带上 --import 才跑得通。
  // 链上之后两边口径一致）。
  for (const pkg of ['@deepseek-ai', 'js-yaml', 'zod']) {
    const dest = join(target, pkg);
    // ⛔ 断链必须重指（2026-12-08 实测）：软链指向 nvm 里某棵运行时树，那棵树被
    // 归档/删除后，`existsSync(dest)` 变 false，直接 symlinkSync 会 EEXIST 抛错，
    // 于是「所有插件裸包名解析」整片 ERR_MODULE_NOT_FOUND。用 lstat 区分
    // 「不存在」与「是断链」：断链先 unlink 再建，才算自愈。
    const st = lstatSync(dest, { throwIfNoEntry: false });
    if (st) {
      if (existsSync(dest)) { skipped.push(pkg); continue; }
      try { unlinkSync(dest); } catch { skipped.push(`${pkg}（断链且删不掉）`); continue; }
    }
    const src = join(nodeModules, pkg);
    if (!existsSync(src)) { skipped.push(`${pkg}（运行时里也没有）`); continue; }
    symlinkSync(src, dest, 'junction');
    created.push(pkg);
  }
  return { created, skipped };
}

/** 收集全仓测试文件。⛔ 两种扩展名都要：agint-evolve 等插件用的是 `.test.js`。 */
export function collectTestFiles(repoRoot) {
  const out = [];
  const push = (dir, filter) => {
    let names = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names) if (filter(n)) out.push(join(dir, n));
  };
  let plugins = [];
  try { plugins = readdirSync(join(repoRoot, 'plugins')); } catch { /* 无 plugins 目录 */ }
  for (const p of plugins) {
    if (p.startsWith('.') || p.startsWith('_')) continue;
    push(join(repoRoot, 'plugins', p, 'test'), (n) => /\.test\.(mjs|js)$/.test(n));
  }
  push(join(repoRoot, 'bin'), (n) => /\.test\.(mjs|js)$/.test(n));
  push(join(repoRoot, 'test'), (n) => /\.test\.(mjs|js)$/.test(n));
  return out.sort();
}

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

function parseArgs(argv) {
  const opts = { json: false, update: false, list: false, filter: null, keepTmp: false, concurrency: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--update-baseline') opts.update = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--keep-tmp') opts.keepTmp = true;
    else if (a === '--filter') { opts.filter = argv[i + 1]; i += 1; }
    else if (a === '--concurrency') { opts.concurrency = Number(argv[i + 1]); i += 1; }
    else if (a.startsWith('--filter=')) opts.filter = a.slice(9);
    else if (a.startsWith('--concurrency=')) opts.concurrency = Number(a.slice(14));
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

const USAGE = `用法: node bin/run-tests.mjs [--json] [--update-baseline] [--list] [--filter <substr>] [--keep-tmp]

  --json             输出机器可读结果
  --update-baseline  重建 ${BASELINE_REL}（新红标 unclassified，需人工填归属）
  --list             只列将执行的文件
  --filter <substr>  只跑路径包含该子串的文件（跳过基线判定）
  --keep-tmp         保留本次临时目录（排查写盘问题用）`;

export function formatReport({ parse, diff, runtime, files, tmpdir, nodeVersion, baselinePath }) {
  const lines = [];
  const s = parse.summary;
  lines.push('=== AGINT 全仓测试 ===');
  lines.push(`node ${nodeVersion} · 运行时 ${runtime.nodeModules}（来源 ${runtime.source}）`);
  lines.push(`临时目录 ${tmpdir}`);
  lines.push(`文件 ${files} · 用例 ${s.tests ?? '?'} · 通过 ${s.pass ?? '?'} · 失败 ${s.fail ?? '?'} · 跳过 ${s.skipped ?? '?'}`);
  lines.push(`红：叶子用例 ${parse.leafFailures.length} 条 / 文件级 ${parse.fileFailures.length} 个`);
  lines.push('');

  if (parse.leafFailures.length === 0 && parse.fileFailures.length === 0) {
    lines.push('✅ 全绿（无任何失败用例）');
    return lines.join('\n');
  }

  const groups = [
    ['新增红（基线里没有 ⇒ 门禁失败）', diff.newRed],
    ['无主红（在基线里但没填 disposition/reason ⇒ 门禁失败）', diff.unowned],
    ['已定归属的已知红', diff.known.filter((f) => !diff.unowned.includes(f))],
  ];
  for (const [title, list] of groups) {
    if (!list.length) continue;
    lines.push(`${title}（${list.length}）：`);
    for (const f of list) lines.push(`  · ${f.file}\n    ${f.test}${f.error ? `\n    ↳ ${f.error.slice(0, 160)}` : ''}`);
    lines.push('');
  }
  if (diff.fixed.length) {
    lines.push(`⚠ 基线里 ${diff.fixed.length} 条已转绿（基线过期，请跑 --update-baseline 收尾）：`);
    for (const f of diff.fixed) lines.push(`  ✓ ${f.file}\n    ${f.test}`);
    lines.push('');
  }
  if (parse.fileFailures.length) {
    lines.push(`⚠ 其中 ${parse.fileFailures.length} 个是**整文件失败**（模块加载 / 模块级断言，不是某个用例）：`);
    for (const f of parse.fileFailures) lines.push(`  ✗ ${f.file}${f.error ? ` — ${f.error.slice(0, 160)}` : ''}`);
    lines.push('');
  }
  lines.push(`基线：${baselinePath}`);
  return lines.join('\n');
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) { console.log(USAGE); return 0; }

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  const runtime = findDshRuntime({});
  if (!runtime) {
    console.error('[run-tests] 找不到 dsh 运行时（需要含 @deepseek-ai/dsh-storage-json 的 node_modules）。');
    console.error('  修法任选其一：');
    console.error('    1. export AGINT_DSH_RUNTIME=<dsh 安装根>/node_modules');
    console.error('    2. export DSH_ROOT=<dsh 包目录>');
    console.error('    3. 确认 dsh 已装在 ~/.nvm/versions/node/<ver>/lib/node_modules/@deepseek-ai/dsh');
    console.error('  ⛔ 本脚本不静默跳过：没有运行时，红绿都不可信，跑出来的数字不能当判据。');
    return 2;
  }

  const links = ensureDependencyLinks(repoRoot, runtime.nodeModules);

  const files = collectTestFiles(repoRoot).filter((f) => !opts.filter || f.includes(opts.filter));
  if (files.length === 0) {
    console.error(`[run-tests] 没有匹配的测试文件${opts.filter ? `（--filter ${opts.filter}）` : ''}`);
    return 2;
  }
  if (opts.list) { for (const f of files) console.log(relPath(f, repoRoot)); console.log(`共 ${files.length} 个文件`); return 0; }

  const tmpRoot = join(repoRoot, '.tmp-test');
  const tmpdir = join(tmpRoot, `run-${Date.now()}`);
  mkdirSync(tmpdir, { recursive: true });

  const args = ['--test', '--test-reporter=tap'];
  if (Number.isFinite(opts.concurrency) && opts.concurrency > 0) args.push(`--test-concurrency=${opts.concurrency}`);
  args.push(...files);

  // 运行时的**包根**（node_modules 的上一级）。一批门禁要它才肯干活：
  // `check-dsh-compat` / 神谕层演练都读 DSH_ROOT / AGINT_DSH_ROOT，缺了会降级成
  // 「找不到宿主 ⇒ 判据回落」，红的理由与代码无关。已显式设置的不覆盖。
  const dshRoot = dirname(runtime.nodeModules);
  const inherited = { ...process.env };
  if (!inherited.DSH_ROOT) inherited.DSH_ROOT = dshRoot;
  if (!inherited.AGINT_DSH_ROOT) inherited.AGINT_DSH_ROOT = dshRoot;

  const run = spawnSync(opts.nodeBin ?? process.env.AGINT_TEST_NODE ?? process.execPath, args, {
    cwd: repoRoot,
    env: { ...inherited, TMPDIR: tmpdir, TMP: tmpdir, TEMP: tmpdir, AGINT_DSH_RUNTIME: runtime.nodeModules },
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });

  const stdout = run.stdout ?? '';
  const parse = parseTap(stdout, { repoRoot });
  const baselinePath = join(repoRoot, BASELINE_REL);
  const baseline = readJson(baselinePath);
  // ⛔ 必须用合并后的全集：只看叶子会让「整文件失败」绕过门禁。
  const failures = allFailures(parse);
  const diff = diffBaseline(failures, baseline ?? { entries: [] });

  if (!opts.keepTmp) { try { rmSync(tmpdir, { recursive: true, force: true }); } catch { /* noop */ } }

  const report = formatReport({
    parse, diff, runtime, files: files.length, tmpdir,
    nodeVersion: process.version, baselinePath: relPath(baselinePath, repoRoot),
  });

  let code = 0;
  if (opts.update) {
    const next = buildBaseline(failures, baseline ?? {}, {});
    writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    console.log(report);
    const unclassified = next.entries.filter((e) => e.disposition === 'unclassified' || !String(e.reason ?? '').trim());
    if (unclassified.length) {
      console.log('');
      console.log(`[run-tests] 已写 ${relPath(baselinePath, repoRoot)}：${next.entries.length} 条红，其中 ${unclassified.length} 条待定归属。`);
      console.log('  ⛔ 未定归属的红在下次不带 --update-baseline 时会判失败 —— 这不是可以放着不管的状态。');
      for (const e of unclassified) console.log(`    - ${e.file} · ${e.test}`);
    }
    code = 0; // 建基线本身不算通过，也不算失败：判定留给下一次跑
  } else if (opts.filter) {
    console.log(report);
    console.log('');
    console.log(`[run-tests] --filter 模式：不做基线判定，${failures.length} 条红（退出码按红数）`);
    code = failures.length ? 1 : 0;
  } else if (!baseline) {
    console.log(report);
    console.log('');
    console.error(`[run-tests] 缺少基线 ${relPath(baselinePath, repoRoot)}。先跑 \`node bin/run-tests.mjs --update-baseline\` 并填好归属。`);
    code = 2;
  } else {
    console.log(report);
    console.log('');
    if (diff.newRed.length || diff.unowned.length) {
      console.error(`[run-tests] 门禁失败：新增红 ${diff.newRed.length} 条 / 无主红 ${diff.unowned.length} 条。`);
      console.error('  新增红 = 这次新坏的东西；无主红 = 坏了很久没人认领。两者都不允许静默留下。');
      if (diff.newRed.length) {
        console.error('  若确认无害：在基线里登记并写清 disposition + reason（不是删掉这条测试）。');
      }
      if (diff.unowned.length) {
        console.error(`  修法：编辑 ${relPath(baselinePath, repoRoot)}，给这些条目填 disposition(${DISPOSITIONS.join('/')}) 与 reason。`);
      }
      code = 1;
    } else {
      console.log(`✅ 通过：${diff.known.length} 条已知红均已定归属，无新增红${diff.fixed.length ? `；${diff.fixed.length} 条已转绿待收尾` : ''}。`);
    }
  }

  if (opts.json) {
    console.log(JSON.stringify({
      node: process.version,
      runtime,
      files: files.length,
      summary: parse.summary,
      failures,
      fileFailures: parse.fileFailures,
      diff: {
        newRed: diff.newRed.length,
        unowned: diff.unowned.length,
        known: diff.known.length,
        fixed: diff.fixed.map((f) => ({ file: f.file, test: f.test })),
      },
      exitCode: code,
    }, null, 2));
  }
  if (links.created.length) {
    console.log(`\n[run-tests] 已补依赖软链：${links.created.join(', ')} → ${runtime.nodeModules}`);
  }
  if (links.reason) console.log(`\n[run-tests] ⚠ 依赖软链未补齐：${links.reason}`);

  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
