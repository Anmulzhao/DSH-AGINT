#!/usr/bin/env node
/**
 * bin/adopt-dsh.mjs —— 宿主（app.asar）升级的一条命令承接
 *
 * ## 为什么需要它（2027-01-02 立）
 *
 * dsh 每次更新，AGINT 要做的动作是固定的：从宿主 `resources/app.asar` 解出
 * `dsh/node_modules` 到 `$DSH_HOME/.agint-deps/kernel-<version>`、逐文件对
 * `desktop-runtime.json` 的 sha256 校验、把 5 条解析链接切过去、重录能力面基线、
 * 跑门禁。2027-01-02 承接 alpha.2 时这五步是手写三个一次性脚本做的，中途漏了
 * `profiles/<p>/plugins/node_modules/@deepseek-ai` 那条链接，靠 `check-roots` 才抓出来
 * —— 靠人记、靠碰巧，就是下次的坑（K252 同形状：链接指错层，停摆 50 分钟）。
 *
 * 本脚本把五步串成一条命令：**任何一步失败即停，不写半成品**。
 *
 * ## 它做什么（按顺序）
 *
 *   1. 读宿主 asar：`dsh/package.json` 取版本、`dsh/desktop-runtime.json` 取文件清单
 *      （path/bytes/sha256）与 `release.hostProtocolVersion`。两处版本不一致即停。
 *   2. 落 kernel：`$DSH_HOME/.agint-deps/kernel-<version>`。已存在→逐个复核 sha256，
 *      全过即复用；不存在→解到临时目录，逐文件核对 bytes+sha256，全过再改名为正式目录。
 *      根 `package.json` 用 shim（`agint-kernel-shim`）取代，并写 `agint-kernel-source.json`
 *      记来源（哪个 asar、清单 sha256）。
 *   3. 切链接：5 条（口径同 `bin/check-roots.mjs` 的 ROOTS）。只动符号链接/junction；
 *      遇上实体目录即停（不删人东西）。切换前把旧目标记进
 *      `$DSH_HOME/.agint-deps/kernel-links.prev.json`，`--rollback` 按它回退。
 *   4. 跑门禁：check-roots / check-dsh-compat / check-preset-parity / check-wiring /
 *      check-tool-schemas / check-memory。加 `--record-surface` 追加
 *      `dsh-surface --record`（能力面基线重录）。加 `--tests` 追加全量测试。
 *
 * ## 它不做什么
 *
 *   - **不重启宿主**：常驻 dsh 只许老板双击启动（AGENTS.md 铁律 13）。链接切完要
 *     重启才生效，脚本最后打印提醒。
 *   - **不动 dsh 安装目录**（只读 asar）。
 *   - **不删旧 kernel**：回滚还要用。清理由人决定。
 *
 * ## 用法
 *
 *   node bin/adopt-dsh.mjs                     # 承接当前宿主
 *   node bin/adopt-dsh.mjs --dry-run           # 只看计划，不写
 *   node bin/adopt-dsh.mjs --record-surface    # 顺带重录能力面基线
 *   node bin/adopt-dsh.mjs --tests             # 顺带跑全量测试
 *   node bin/adopt-dsh.mjs --rollback          # 按 prev 文件回退链接
 *
 * 参数：`--home DIR`（默认 env DSH_HOME） `--profile desktop` `--asar PATH`
 *       `--repo DIR` `--skip-gates` `--skip-tests`（同 --tests 的反面，默认就跳）
 *
 * 退出码：0 成 / 1 失败 / 2 前置或用法错
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findHostAppAsar, openAsar, readAsarFile } from './asar-read.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SHIM_NAME = 'agint-kernel-shim';
export const PREV_FILE = 'kernel-links.prev.json';

const log = (msg) => console.log(`[adopt-dsh] ${msg}`);

const isWin = process.platform === 'win32';
const normPath = (p) => path.resolve(p).replace(/\\/g, '/');
const samePath = (a, b) => (isWin ? normPath(a).toLowerCase() === normPath(b).toLowerCase() : normPath(a) === normPath(b));

/**
 * 5 条解析链接（与 bin/check-roots.mjs 的 ROOTS 同口径）。
 *   kind='scope'   → 目标 .../node_modules/@deepseek-ai（该目录下直接是 dsh-* 包）
 *   kind='modules' → 目标 .../node_modules（该目录下是 @deepseek-ai/...）
 */
export function linkPlan({ repoRoot = REPO_ROOT, home, profile = 'desktop' }) {
  return [
    { path: path.join(repoRoot, 'node_modules', '@deepseek-ai'), kind: 'scope', why: '仓内门禁/测试' },
    { path: path.join(home, '.agint-deps', 'dsh-runtime', 'node_modules', '@deepseek-ai'), kind: 'scope', why: 'install.sh 包树源' },
    { path: path.join(home, '.agent-presets', 'node_modules'), kind: 'modules', why: 'preset 内裸包名解析' },
    { path: path.join(home, '.agint-bundle', 'node_modules', '@deepseek-ai'), kind: 'scope', why: 'App 加载插件' },
    { path: path.join(home, 'profiles', profile, 'plugins', 'node_modules', '@deepseek-ai'), kind: 'scope', why: `profile ${profile} 插件解析` },
  ];
}

export function linkTarget(kernelDir, kind) {
  return kind === 'modules'
    ? path.join(kernelDir, 'node_modules')
    : path.join(kernelDir, 'node_modules', '@deepseek-ai');
}

/** 清单里的相对路径必须是纯相对、不含 `..` —— 解包是写盘动作，先挡路径穿越。 */
export function isSafeRelPath(p) {
  if (typeof p !== 'string' || !p) return false;
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) return false;
  const parts = p.split('/');
  return parts.every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * 按已装进 kernel 的 node_modules 生成 shim package.json（形状与手工承接时一致）。
 * @returns {{name: string, private: boolean, version: string, dependencies: Record<string,string>}}
 */
export function buildShimPackageJson(kernelDir) {
  const readVersion = (pkg) => {
    const f = path.join(kernelDir, 'node_modules', ...pkg.split('/'), 'package.json');
    try {
      const v = JSON.parse(fs.readFileSync(f, 'utf8')).version;
      if (typeof v === 'string' && v) return v;
    } catch { /* 下面统一报错 */ }
    throw new Error(`kernel 内缺 ${pkg}/package.json，无法生成 shim`);
  };
  const tilde = ['@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-group', '@deepseek-ai/cordis-plugin-include',
    '@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/cordis-plugin-timer', '@deepseek-ai/cosmokit', '@deepseek-ai/schemastery'];
  const dependencies = {};
  for (const name of tilde) dependencies[name] = `~${readVersion(name)}`;
  dependencies['@deepseek-ai/dsh'] = readVersion('@deepseek-ai/dsh');
  dependencies.zod = readVersion('zod');
  return { name: SHIM_NAME, private: true, version: '0.0.0', dependencies };
}

/**
 * 逐文件复核 kernel 与清单一致（磁盘实读，不信目录里有就算有）。
 * @returns {{ok: number, bad: string[]}}
 */
export function verifyKernel(kernelDir, files) {
  let ok = 0;
  const bad = [];
  for (const f of files) {
    // 根 package.json 由 shim 取代（不是清单里的原包），不能比 sha256；但必须是 shim，不许残留原包
    if (f.path === 'package.json') {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(kernelDir, 'package.json'), 'utf8'));
        if (pkg?.name === SHIM_NAME && pkg.dependencies) { ok++; continue; }
        bad.push('package.json（不是 agint-kernel-shim）');
      } catch {
        bad.push('package.json（缺或不可解析）');
      }
      continue;
    }
    const p = path.join(kernelDir, ...f.path.split('/'));
    let buf;
    try {
      buf = fs.readFileSync(p);
    } catch {
      bad.push(`${f.path}（缺文件）`);
      continue;
    }
    if (buf.length !== f.bytes) { bad.push(`${f.path}（字节 ${buf.length} ≠ ${f.bytes}）`); continue; }
    const sha = createHash('sha256').update(buf).digest('hex');
    if (sha !== f.sha256) { bad.push(`${f.path}（sha256 不符）`); continue; }
    ok++;
  }
  return { ok, bad };
}

/** 把 asar 里 dsh/node_modules 按清单解到 kernelDir。任何不一致立即抛错（调用方清理临时目录）。 */
function unpackKernel({ asarPath, rt, kernelDir }) {
  const tmp = `${kernelDir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const archive = openAsar(asarPath);
  if (!archive) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error(`打不开 asar：${asarPath}`); }
  let written = 0;
  let shimReplaced = false;
  try {
    for (const f of rt.files) {
      const buf = archive.readBuffer(`dsh/${f.path}`);
      if (!buf) throw new Error(`asar 内缺 dsh/${f.path}`);
      if (buf.length !== f.bytes) throw new Error(`字节数不符 dsh/${f.path}：${buf.length} ≠ ${f.bytes}`);
      const sha = createHash('sha256').update(buf).digest('hex');
      if (sha !== f.sha256) throw new Error(`sha256 不符 dsh/${f.path}`);
      if (f.path === 'package.json') { shimReplaced = true; continue; } // 根 package.json 由 shim 取代
      const dest = path.join(tmp, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (f.executable && !isWin) fs.writeFileSync(dest, buf, { mode: 0o755 });
      else fs.writeFileSync(dest, buf);
      written++;
      if (written % 4000 === 0) log(`  ... 已解 ${written}/${rt.files.length}`);
    }
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  } finally {
    archive.close();
  }
  if (!shimReplaced) log('  · 清单里没有根 package.json，shim 直接生成');
  fs.writeFileSync(path.join(tmp, 'package.json'), `${JSON.stringify(buildShimPackageJson(tmp), null, 2)}\n`);
  const rtText = JSON.stringify(rt);
  fs.writeFileSync(path.join(tmp, 'agint-kernel-source.json'), `${JSON.stringify({
    version: rt.release?.version ?? null,
    hostProtocolVersion: rt.release?.hostProtocolVersion ?? null,
    platform: rt.platform ?? null,
    arch: rt.arch ?? null,
    filesInManifest: rt.files.length,
    filesWritten: written,
    adoptedAt: new Date().toISOString(),
    source: { asar: asarPath, desktopRuntimeSha256: createHash('sha256').update(rtText).digest('hex') },
  }, null, 2)}\n`);
  fs.renameSync(tmp, kernelDir);
  return { written, shimReplaced };
}

function readLinkState(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return { exists: true, isLink: true, target: fs.readlinkSync(p) };
    return { exists: true, isLink: false, target: null };
  } catch {
    return { exists: false, isLink: false, target: null };
  }
}

function removeLink(p) {
  if (isWin) {
    try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); }
  } else {
    fs.unlinkSync(p);
  }
}

function makeLink(target, at) {
  fs.symlinkSync(target, at, isWin ? 'junction' : 'dir');
}

/** 按 kernelDir 切链接；返回 {changed:[...], skipped:[...]}。失败时自动恢复本次已改的链接。 */
export function switchLinks({ plan, kernelDir, prevPath, log: say = log }) {
  const changes = [];
  const skipped = [];
  for (const entry of plan) {
    const target = linkTarget(kernelDir, entry.kind);
    const cur = readLinkState(entry.path);
    if (cur.exists && !cur.isLink) {
      throw new Error(`${entry.path} 是实体目录，拒绝替换（先人工移走再跑）`);
    }
    if (cur.exists && samePath(cur.target, target)) {
      say(`= 已指向新 kernel  ${entry.path}`);
      continue;
    }
    if (!cur.exists && !fs.existsSync(path.dirname(entry.path))) {
      skipped.push(entry.path);
      say(`· 跳过（父目录不存在）  ${entry.path}`);
      continue;
    }
    changes.push({ path: entry.path, from: cur.exists ? cur.target : null, to: target, why: entry.why });
  }
  if (changes.length === 0) return { changed: [], skipped };

  const done = [];
  try {
    for (const c of changes) {
      if (c.from !== null) removeLink(c.path);
      makeLink(c.to, c.path);
      done.push(c);
      say(`→ 切换  ${c.path}\n          旧: ${c.from ?? '(无)'}\n          新: ${c.to}`);
    }
  } catch (e) {
    for (const c of done.reverse()) {
      try {
        if (readLinkState(c.path).exists) removeLink(c.path);
        if (c.from !== null) makeLink(c.from, c.path);
      } catch { /* 恢复尽力，下面原文报告 */ }
    }
    throw new Error(`切链接失败（已恢复本次改动）：${e.message}`);
  }

  // 只有真的改了才写 prev；同版本重跑不覆盖原始回退点
  fs.writeFileSync(prevPath, `${JSON.stringify({
    savedAt: new Date().toISOString(),
    kernelDir,
    links: changes.map((c) => ({ path: c.path, from: c.from, to: c.to })),
  }, null, 2)}\n`);
  return { changed: changes, skipped };
}

function runNode(script, args, { env, cwd = REPO_ROOT }) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', script), ...args], {
    cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, ms: Date.now() - t0 };
}

function gatesFor({ recordSurface, profile }) {
  const list = [
    { script: 'check-roots.mjs', args: profile === 'desktop' ? [] : ['--profile', profile] },
    { script: 'check-dsh-compat.mjs', args: [] },
    { script: 'check-preset-parity.mjs', args: ['--target=shipped'] },
    { script: 'check-wiring.mjs', args: [] },
    { script: 'check-tool-schemas.mjs', args: [] },
    { script: 'check-memory.mjs', args: [] },
  ];
  if (recordSurface) list.push({ script: 'dsh-surface.mjs', args: ['--record'] });
  return list;
}

function parseArgs(argv) {
  const getArg = (n, d) => {
    const i = argv.indexOf(n);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
  };
  return {
    home: getArg('--home', process.env.DSH_HOME || ''),
    profile: getArg('--profile', 'desktop'),
    asar: getArg('--asar', ''),
    repoRoot: path.resolve(getArg('--repo', REPO_ROOT)),
    dryRun: argv.includes('--dry-run'),
    recordSurface: argv.includes('--record-surface'),
    tests: argv.includes('--tests'),
    skipGates: argv.includes('--skip-gates'),
    rollback: argv.includes('--rollback'),
  };
}

function rollback({ home, repoRoot, profile, skipGates }) {
  const prevPath = path.join(home, '.agint-deps', PREV_FILE);
  if (!fs.existsSync(prevPath)) {
    console.error(`[adopt-dsh] 没有回退点文件：${prevPath}`);
    return 2;
  }
  const prev = JSON.parse(fs.readFileSync(prevPath, 'utf8'));
  if (!Array.isArray(prev.links) || prev.links.length === 0) {
    console.error('[adopt-dsh] 回退点文件里没有 links');
    return 2;
  }
  for (const l of prev.links) {
    if (l.from === null) {
      if (readLinkState(l.path).exists) { removeLink(l.path); log(`- 移除  ${l.path}`); }
      continue;
    }
    if (readLinkState(l.path).exists) removeLink(l.path);
    makeLink(l.from, l.path);
    log(`↩ 还原  ${l.path} → ${l.from}`);
  }
  log(`已回退到 ${prev.savedAt} 记录的旧链接（目标 kernel 可由 kernel-* 目录确认）`);
  if (!skipGates) {
    const r = runNode('check-roots.mjs', profile === 'desktop' ? [] : ['--profile', profile], {
      env: { ...process.env, DSH_HOME: home },
    });
    log(`check-roots ${r.code === 0 ? '通过' : '失败'}`);
    if (r.code !== 0) console.log(r.out.slice(-1500));
    return r.code === 0 ? 0 : 1;
  }
  return 0;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const a = parseArgs(argv);
  if (!a.home) { console.error('[adopt-dsh] 缺 DSH_HOME —— 设环境变量或传 --home'); return 2; }
  if (a.rollback) return rollback({ home: a.home, repoRoot: a.repoRoot, profile: a.profile, skipGates: a.skipGates });

  // 1. 读宿主
  let asarPath = a.asar;
  let asarSource = '--asar';
  if (!asarPath) {
    const found = findHostAppAsar({ env });
    if (!found) { console.error('[adopt-dsh] 找不到宿主 app.asar（设 DSH_HOST_APP_ASAR 或在 AGENTS.local.md 配 hostAppAsar）'); return 2; }
    asarPath = found.path; asarSource = found.source;
  }
  if (!fs.existsSync(asarPath)) { console.error(`[adopt-dsh] asar 不存在：${asarPath}`); return 2; }
  const hostPkg = JSON.parse(readAsarFile(asarPath, 'dsh/package.json') ?? 'null');
  if (!hostPkg?.version) { console.error('[adopt-dsh] 读不到 dsh/package.json 的版本'); return 2; }
  const version = hostPkg.version;
  const rtText = readAsarFile(asarPath, 'dsh/desktop-runtime.json');
  let rt;
  try { rt = JSON.parse(rtText ?? 'null'); } catch { rt = null; }
  if (!rt || !Array.isArray(rt.files) || rt.files.length === 0) { console.error('[adopt-dsh] 读不到 desktop-runtime.json 或清单为空'); return 2; }
  if (rt.release?.version !== version) {
    console.error(`[adopt-dsh] 版本不一致：dsh/package.json=${version}，desktop-runtime.json=${rt.release?.version}`);
    return 2;
  }
  const unsafe = rt.files.find((f) => !isSafeRelPath(f?.path) || typeof f.bytes !== 'number' || typeof f.sha256 !== 'string');
  if (unsafe) { console.error(`[adopt-dsh] 清单里有不认的条目：${JSON.stringify(unsafe).slice(0, 160)}`); return 2; }

  const kernelDir = path.join(a.home, '.agint-deps', `kernel-${version}`);
  const plan = linkPlan({ repoRoot: a.repoRoot, home: a.home, profile: a.profile });
  log(`宿主 dsh ${version}（hostProtocolVersion=${rt.release?.hostProtocolVersion ?? '?'}）`);
  log(`asar：${asarPath}  （来源 ${asarSource}）`);
  log(`kernel：${kernelDir}`);

  const kernelExists = fs.existsSync(kernelDir);

  // 2. 落 kernel
  if (kernelExists) {
    log('kernel 目录已存在 → 逐文件复核 sha256（约 2 万个文件）');
    const v = verifyKernel(kernelDir, rt.files);
    if (v.bad.length > 0) {
      console.error(`[adopt-dsh] kernel 复核失败 ${v.bad.length}/${rt.files.length}：\n  ${v.bad.slice(0, 8).join('\n  ')}`);
      console.error(`[adopt-dsh] 未改动任何链接。人工确认后删掉 ${kernelDir} 再重跑。`);
      return 1;
    }
    log(`kernel 复核通过：${v.ok}/${rt.files.length} 文件 sha256 一致`);
  } else if (a.dryRun) {
    log(`计划：解包 ${rt.files.length} 个文件到 kernel 目录（dry-run 不写）`);
  } else {
    log(`解包 ${rt.files.length} 个文件 → kernel 目录`);
    const u = unpackKernel({ asarPath, rt, kernelDir });
    log(`解包完成：核对并写入 ${u.written} 个文件（sha256 全部一致），根 package.json 由 shim 取代`);
  }

  // 3. 链接计划 / 切换
  const preview = plan.map((entry) => {
    const cur = readLinkState(entry.path);
    const target = linkTarget(kernelDir, entry.kind);
    if (cur.exists && !cur.isLink) return `  ✗ ${entry.path} 是实体目录（会拒绝替换）`;
    if (cur.exists && samePath(cur.target, target)) return `  = ${entry.path} 已指向新 kernel`;
    if (!cur.exists && !fs.existsSync(path.dirname(entry.path))) return `  · 跳过 ${entry.path}（父目录不存在）`;
    return `  → ${entry.path}\n      旧: ${cur.exists ? cur.target : '(无)'}\n      新: ${target}`;
  });

  if (a.dryRun) {
    log('链接计划：');
    console.log(preview.join('\n'));
    log(`门禁：${gatesFor({ recordSurface: a.recordSurface, profile: a.profile }).map((g) => g.script.replace('.mjs', '')).join(' ')}`);
    return 0;
  }

  const prevPath = path.join(a.home, '.agint-deps', PREV_FILE);
  let sw;
  try {
    sw = switchLinks({ plan, kernelDir, prevPath });
  } catch (e) {
    console.error(`[adopt-dsh] ${e.message}`);
    return 1;
  }
  log(sw.changed.length ? `链接已切换 ${sw.changed.length} 条（旧目标存于 ${prevPath}，回退：--rollback）`
    : '链接已全部指向该 kernel，无需改动');

  // 4. 门禁
  if (a.skipGates) {
    log('跳过门禁（--skip-gates）');
  } else {
    const envChild = { ...process.env, ...env, DSH_HOME: a.home };
    if (a.tests) envChild.AGINT_DSH_RUNTIME = path.join(kernelDir, 'node_modules');
    let failed = 0;
    for (const g of gatesFor({ recordSurface: a.recordSurface, profile: a.profile })) {
      const r = runNode(g.script, g.args, { env: envChild });
      const label = g.script.replace('.mjs', '');
      if (r.code === 0) log(`✓ ${label}（${(r.ms / 1000).toFixed(1)}s）`);
      else {
        failed++;
        log(`✗ ${label} 退出码 ${r.code}`);
        console.log(r.out.trimEnd().split('\n').slice(-15).map((l) => `    ${l}`).join('\n'));
      }
    }
    if (!a.recordSurface) log('能力面基线未重录（加 --record-surface 跑 dsh-surface --record）');
    if (a.tests) {
      const r = runNode('run-tests.mjs', [], { env: envChild });
      if (r.code === 0) log(`✓ run-tests（${(r.ms / 1000).toFixed(0)}s）`);
      else { failed++; log(`✗ run-tests 退出码 ${r.code}`); console.log(r.out.trimEnd().split('\n').slice(-20).map((l) => `    ${l}`).join('\n')); }
    }
    if (failed > 0) {
      console.error(`[adopt-dsh] ${failed} 项门禁未过。链接已切到新 kernel；回退：node bin/adopt-dsh.mjs --rollback`);
      return 1;
    }
    log('门禁全部通过');
  }

  log(`下一步：重启宿主（只许老板双击）。判据：重启后端口 pid 的 StartTime 晚于 ${new Date().toISOString()}，运行实例才加载 ${version} 的 kernel`);
  return 0;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(main());
