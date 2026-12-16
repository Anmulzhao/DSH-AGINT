#!/usr/bin/env node
// bin/lib/agint-init.mjs —— npm 分发入口（`npx @agint/host init`）
//
// 职责：把「npm 装好的包」接到「dsh 的部署位」上，并断言接上了。
//
// 为什么是**门面**而不是把 install.sh 重写一遍：
//   install.sh（96 KB）已经覆盖 preset 锚定、profile 清单注册、软链、
//   解析入口、zod bootstrap、装后静态校验六件事，任一处漏做都表现为
//   「装完像没装、零报错」。复制一份到 Node 等于制造第二个事实源，
//   两边迟早漂移。⇒ 本文件只做三件事：定位、传参、断言。
//
// 为什么必须先有 bash：install.sh 依赖 rsync/python3/msys 路径处理，
//   重写成跨平台 Node 是另一项工程。Windows 用户装 Git for Windows 即可。
//   找不到 bash 时给明确退路，不假装成功。
//
// 用法：
//   agint init   [--profile=<名>] [--dsh-home=<路径>] [--dry-run] [--no-check]
//   agint verify [--profile=<名>] [--dsh-home=<路径>]
//   agint -h | --help
//
// 退出码：0 = 成功；1 = 校验失败 / 安装失败；2 = 参数或环境缺失。

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLE_NAME = '@agint/host';

const C = {
  ok: (s) => `  ✓ ${s}`,
  bad: (s) => `  ✗ ${s}`,
  warn: (s) => `  ⚠ ${s}`,
  dim: (s) => `  · ${s}`,
};
const say = (s = '') => console.log(s);
const fail = (s) => console.error(s);

function usage() {
  say(`agint —— ${BUNDLE_NAME} 的 npm 安装入口`);
  say('');
  say('用法：');
  say('  agint init   [--profile=<名>] [--dsh-home=<路径>] [--dry-run] [--no-check]');
  say('  agint verify [--profile=<名>] [--dsh-home=<路径>]');
  say('');
  say('说明：');
  say('  init    调用包内 install/install.sh，把包铺到 $DSH_HOME，随后断言注册结果。');
  say('  verify  只做断言，不改任何文件。');
  say('  未给 --profile 时：先读 $AGINT_PROFILE，再探测 $DSH_HOME/profiles 下唯一已初始化的 profile。');
  say('  需要 bash 与 python3。Windows 请装 Git for Windows。');
}

// ── 参数 ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flags = new Set();
const opts = {};
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '-h' || a === '--help') flags.add('help');
  else if (a === '--dry-run') flags.add('dry-run');
  else if (a === '--no-check') flags.add('no-check');
  else if (a === '--force') flags.add('force');
  else if (a.startsWith('--profile=')) opts.profile = a.slice('--profile='.length);
  else if (a.startsWith('--dsh-home=')) opts.dshHome = a.slice('--dsh-home='.length);
  else if (a === '--profile' || a === '--dsh-home') {
    const key = a === '--profile' ? 'profile' : 'dshHome';
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) {
      fail(`[agint] ✗ ${a} 需要值`);
      process.exit(2);
    }
    opts[key] = v;
    i += 1;
  } else if (a.startsWith('-')) {
    fail(`[agint] ✗ 未知参数：${a}（--help 看用法）`);
    process.exit(2);
  } else if (!opts.cmd) opts.cmd = a;
  else {
    fail(`[agint] ✗ 多余参数：${a}`);
    process.exit(2);
  }
}

if (flags.has('help') || !opts.cmd) {
  usage();
  process.exit(flags.has('help') ? 0 : 2);
}
if (opts.cmd !== 'init' && opts.cmd !== 'verify') {
  fail(`[agint] ✗ 未知子命令：${opts.cmd}（只有 init / verify）`);
  process.exit(2);
}

// ── 定位 DSH_HOME / profile ─────────────────────────────────────────────────
const DSH_HOME = resolve(opts.dshHome || process.env.DSH_HOME || join(os.homedir(), '.dsh'));

if (!existsSync(DSH_HOME)) {
  fail(`[agint] ✗ DSH_HOME 不存在：${DSH_HOME}`);
  fail('  先让 dsh 启动一次以生成它，或用 --dsh-home=<路径> 指定。');
  process.exit(2);
}

function listProfiles() {
  const dir = join(DSH_HOME, 'profiles');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => existsSync(join(dir, n, 'package.json')));
}

let PROFILE = opts.profile || process.env.AGINT_PROFILE || '';
let profileSource = opts.profile ? '--profile' : process.env.AGINT_PROFILE ? '$AGINT_PROFILE' : '';
if (!PROFILE) {
  const found = listProfiles();
  if (found.length === 1) {
    [PROFILE] = found;
    profileSource = '自动探测';
  } else if (found.length === 0) {
    fail(`[agint] ✗ ${join(DSH_HOME, 'profiles')} 下没有已初始化的 profile`);
    fail('  先启动一次 dsh（desktop 启动桌面版；web 跑一次 dsh web），再重跑本命令。');
    process.exit(2);
  } else {
    fail(`[agint] ✗ 有多个 profile，无法自动选择：${found.join(', ')}`);
    fail('  用 --profile=<名> 指定。');
    process.exit(2);
  }
}

const PROFILE_OK = /^[A-Za-z0-9._-]+$/;
if (!PROFILE_OK.test(PROFILE) || PROFILE === '.' || PROFILE === '..') {
  fail(`[agint] ✗ profile 名不合法：${PROFILE}`);
  process.exit(2);
}
if (!existsSync(join(DSH_HOME, 'profiles', PROFILE, 'package.json'))) {
  fail(`[agint] ✗ profile "${PROFILE}" 未初始化：${join(DSH_HOME, 'profiles', PROFILE, 'package.json')} 不存在`);
  process.exit(2);
}

say(`[agint] 包根     ${PKG_ROOT}`);
say(`[agint] DSH_HOME ${DSH_HOME}`);
say(`[agint] profile  ${PROFILE}（${profileSource}）`);

// ── 断言器 ──────────────────────────────────────────────────────────────────
// 只判「装完当下 dsh 能不能看见」。这五条任一失败都会造成
// 「界面无报错、插件全灭」，所以每条都给可执行的补救方向。
function verify() {
  const problems = [];
  const warns = [];
  const bundleDir = join(DSH_HOME, '.agint-bundle');
  const patch = join(bundleDir, 'cordis.patch.yml');
  const profileDir = join(DSH_HOME, 'profiles', PROFILE);
  const manifest = join(profileDir, 'package.json');
  const link = join(profileDir, 'node_modules', '@agint', 'host');
  const presetDir = join(DSH_HOME, '.agent-presets', 'agint');
  const presetFile = join(presetDir, 'agent.cordis.yml');

  if (existsSync(patch)) say(C.ok(`bundle 实体 ${patch}`));
  else problems.push(`bundle 实体缺 cordis.patch.yml：${patch}`);

  if (existsSync(link)) {
    let real = '';
    try {
      real = realpathSync(link);
    } catch {
      real = '';
    }
    const pointsToBundle = !!real && resolve(real).toLowerCase() === resolve(bundleDir).toLowerCase();
    if (pointsToBundle) {
      say(C.ok('解析软链 node_modules/@agint/host → .agint-bundle'));
    } else {
      // 没有符号链接特权时，Git Bash 的 `ln -s` 会退化成整份复制：dsh 照样能
      // 加载，但两处内容会随升级漂移。内容一致就给 warn，不一致才算断。
      const linkPatch = join(link, 'cordis.patch.yml');
      const bundlePatch = join(bundleDir, 'cordis.patch.yml');
      const sameContent =
        existsSync(linkPatch) &&
        existsSync(bundlePatch) &&
        Buffer.compare(readFileSync(linkPatch), readFileSync(bundlePatch)) === 0;
      if (sameContent) {
        say(C.warn('node_modules/@agint/host 是实体副本而不是链接（内容与 .agint-bundle 一致）'));
        warns.push('node_modules/@agint/host 是实体副本：升级后会与 .agint-bundle 漂移，建议重装（Windows 需开发者模式或管理员权限才能建链接）');
      } else {
        problems.push(`node_modules/@agint/host 未指向 .agint-bundle（realpath=${real || '(悬空)'}），且内容不同源`);
      }
    }
  } else {
    problems.push(`缺解析软链：${link}（dsh 会解析不到 bundle，静默跳过）`);
  }

  if (existsSync(manifest)) {
    let pkg = null;
    try {
      pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    } catch (e) {
      problems.push(`profile 清单不是合法 JSON：${manifest}（${e.message}）`);
    }
    if (pkg) {
      const bundles = pkg?.dsh?.profile?.bundles;
      if (Array.isArray(bundles) && bundles.includes(BUNDLE_NAME)) {
        say(C.ok(`dsh.profile.bundles 含 ${BUNDLE_NAME}`));
      } else {
        problems.push(`dsh.profile.bundles 未注册 ${BUNDLE_NAME}（现象：装完像没装，零报错）`);
      }
      const spec = pkg?.dependencies?.[BUNDLE_NAME];
      const norm = (s) => resolve(String(s).replace(/^link:/, '')).toLowerCase();
      if (typeof spec === 'string' && spec.startsWith('link:') && norm(spec) === resolve(bundleDir).toLowerCase()) {
        say(C.ok(`dependencies["${BUNDLE_NAME}"] = ${spec}`));
      } else {
        problems.push(`dependencies["${BUNDLE_NAME}"] = ${JSON.stringify(spec)}，应为 link:${bundleDir}（pnpm 会剪掉未声明的包）`);
      }
    }
  } else {
    problems.push(`profile 清单不存在：${manifest}`);
  }

  if (existsSync(presetFile)) {
    const text = readFileSync(presetFile, 'utf8');
    const rows = [...text.matchAll(/^\s*name:\s*(\.\.\/\.\.\/\.agint-bundle\/plugins\/\S+)\s*$/gm)].map((m) => m[1]);
    const missing = rows.filter((rel) => !existsSync(join(presetDir, rel)));
    if (rows.length === 0) {
      problems.push(`preset 里没有任何 ../../.agint-bundle/plugins/ 工具行：${presetFile}`);
    } else if (missing.length > 0) {
      problems.push(`preset ${rows.length} 行工具里有 ${missing.length} 行指向不存在的文件（模型可见工具会缺）：${missing[0]}${missing.length > 1 ? ` 等` : ''}`);
    } else {
      say(C.ok(`preset ${rows.length} 行工具目标全部存在`));
    }
  } else {
    problems.push(`preset 定义缺：${presetFile}`);
  }

  const presetEntry = join(DSH_HOME, '.agent-presets', 'node_modules');
  let presetEntryOk = false;
  try {
    presetEntryOk = existsSync(join(presetEntry, '@deepseek-ai'));
  } catch {
    presetEntryOk = false;
  }
  if (presetEntryOk) say(C.ok('.agent-presets/node_modules 解析入口可达'));
  else warns.push(`preset 解析入口不可达：${presetEntry}（dsh ≥ 0.1.7 上 preset 会显示「加载失败」）`);

  const zodMain = join(bundleDir, 'node_modules', 'zod', 'index.js');
  if (!existsSync(zodMain)) {
    warns.push(`bundle 依赖根缺 zod：${zodMain}（裸 import 'zod' 的 11 个插件会启动失败）`);
  }

  for (const w of warns) say(C.warn(w));
  return { problems, warns };
}

if (opts.cmd === 'verify') {
  say('');
  say('[agint] 装后断言');
  const { problems } = verify();
  if (problems.length > 0) {
    fail('');
    for (const p of problems) fail(C.bad(p));
    fail(`\n[agint] ✗ ${problems.length} 项不通过`);
    process.exit(1);
  }
  say('\n[agint] ✅ 注册完整。重启 dsh 后生效（bundle 与 profile 层不热更新）。');
  process.exit(0);
}

// ── init：找 bash → 调 install.sh → 断言 ────────────────────────────────────
// 路径必须转成正斜杠：Git Bash 会把反斜杠当转义，D:\DSH 变成 D:DSH。
const toPosix = (p) => p.replace(/\\/g, '/');

function findBash() {
  if (process.env.AGINT_BASH && existsSync(process.env.AGINT_BASH)) return process.env.AGINT_BASH;
  const candidates = [];
  if (process.platform === 'win32') {
    // 从 Program Files 环境变量推导，不写死盘符/目录字面量（机器私有路径不入库）
    const roots = [...new Set([
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.ProgramW6432,
    ].filter(Boolean))];
    for (const r of roots) {
      candidates.push(join(r, 'Git', 'bin', 'bash.exe'));
      candidates.push(join(r, 'Git', 'usr', 'bin', 'bash.exe'));
    }
  }
  for (const p of candidates) if (existsSync(p)) return p;
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['bash'], { encoding: 'utf8' });
  if (probe.status === 0) {
    const first = String(probe.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    // Windows 上 `where bash` 可能命中 WSL 的 bash（System32\bash.exe），它跑不了 MSYS 脚本。
    if (first && !/System32\\bash\.exe$/i.test(first)) return first;
  }
  return '';
}

const bash = findBash();
if (!bash) {
  fail('[agint] ✗ 找不到 bash —— install/install.sh 需要它。');
  fail('  Windows：装 Git for Windows（https://git-scm.com/download/win），或用 AGINT_BASH=<bash 路径> 指定。');
  fail('  已有 bash 仍报错：确认不是 WSL 的 System32\\bash.exe。');
  fail('');
  fail('  手工安装退路（任一可用）：');
  fail(`    git clone https://github.com/Anmulzhao/DSH-AGINT.git`);
  fail(`    cd DSH-AGINT && ./install/install.sh --profile=${PROFILE} --force`);
  process.exit(2);
}

const installScript = join(PKG_ROOT, 'install', 'install.sh');
if (!existsSync(installScript)) {
  fail(`[agint] ✗ 包内缺安装脚本：${installScript}`);
  process.exit(2);
}

const py = spawnSync(bash, ['-lc', 'command -v python3'], { encoding: 'utf8' });
if (py.status !== 0 || !String(py.stdout || '').trim()) {
  fail('[agint] ✗ bash 里找不到 python3 —— install.sh 硬依赖它（patch 合并 / 无 rsync 时的文件同步）。');
  fail('  Windows：装 Python 3 并确认 `python3 --version` 在 PATH 里可用。');
  process.exit(2);
}

const args = [toPosix(installScript), `--profile=${PROFILE}`, '--force'];
if (flags.has('dry-run')) args.push('--dry-run');
if (flags.has('no-check')) args.push('--no-check');

say(`[agint] bash     ${bash}`);
say(C.dim(`调用 install/install.sh ${args.slice(1).join(' ')}`));
say('');

const res = spawnSync(bash, args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    DSH_HOME: toPosix(DSH_HOME),
    AGINT_HOME: toPosix(PKG_ROOT),
    AGINT_PROFILE: PROFILE,
  },
});

if (res.error) {
  fail(`[agint] ✗ 启动 install.sh 失败：${res.error.message}`);
  process.exit(1);
}
if (res.status !== 0) {
  fail('');
  fail(`[agint] ✗ install.sh 退出码 ${res.status} —— 未完成安装，不要重启 dsh。`);
  fail('  先读上面的报错；检查项：DSH_HOME 存在 / python3 可用 / 目标 profile 已初始化 / 写权限。');
  process.exit(res.status || 1);
}

say('');
if (flags.has('dry-run')) {
  // 干运行本来就不写文件，断言必然全红 —— 那不是失败，是没装。
  say('[agint] 干运行结束：未写任何文件，跳过装后断言。');
  say('  去掉 --dry-run 再跑一次即真实安装。');
  process.exit(0);
}

say('[agint] 装后断言');
const { problems } = verify();
if (problems.length > 0) {
  fail('');
  for (const p of problems) fail(C.bad(p));
  fail(`\n[agint] ✗ install.sh 成功但 ${problems.length} 项注册断言未通过 —— 现在重启 dsh 也看不到插件。`);
  process.exit(1);
}

say('');
say('[agint] ✅ 安装完成。下一步：重启 dsh（bundle 与 profile 层不热更新）。');
say('  重启后先跑 `agint verify`；再确认界面里智进 preset 与 25 个工具都在。');
