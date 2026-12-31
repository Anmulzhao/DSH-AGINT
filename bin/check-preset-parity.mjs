#!/usr/bin/env node
/**
 * check-preset-parity.mjs — 智进(agint) preset 与 shipped standard preset 的能力行对齐门禁（旧版 dsh 回落 cordis）
 *
 * # 为什么需要它
 *
 * AGINT 的 agint preset 是**手抄** shipped `cordis` preset 的一份拷贝
 * （presets/agint/agent.cordis.yml 文件头自己写着 "Originally copied from ..."）。
 * 拷贝式平价有一个固有失效模式：**dsh 升级时 shipped preset 加了新行，agint 不会自动跟进**，
 * 而症状极其安静 —— 智进会话照常起，只是少了某个工具，没有任何一行报错。
 *
 * 这不是假想。2026-10-01 之前 agint 就比 cordis 少三行能力：
 *   - `command-goal`  —— `/goal` 人类命令行（create_goal 工具本身在，命令行不在）
 *   - `tool-cordis`   —— cordis_inspect_list / cordis_inspect_query 两个工具
 *   - `present`       —— 交付文件卡片
 * 而当时的排查还走错过一次弯路：文件里有一段注释断言 tool-cordis 不能挂，
 * 理由是「inspect provider 是进程级单例，第二个 preset 再挂会抛 already registered」，
 * **该理由与已发布代码矛盾**（host 层 cordis-inspect-providers 行全进程只注册一次，
 * preset 行只是读它，多 preset 挂载安全）。这段错误注释至今还留在仓库副本里。
 *
 * 一次人工核对只能证明「今天平了」。本脚本把它变成一条命令，让「明天 dsh 升级后平不平」
 * 变成机械可判定的事实。
 *
 * # 检查项
 *
 *   A. 能力行缺失   —— shipped 基线有、agint 副本没有的行（critical）
 *   B. 包名分歧     —— 同 id 指向不同包（critical）：说明有人手改过 agint 与上游分家
 *   C. 启用倒挂     —— 上游启用、agint 却 `disabled`（critical）
 *   D. 副本漂移     —— 仓库副本 vs 部署副本行集合不同（critical）：
 *                      VERSION「挂载-重启红线」明写「双副本必须同时同步」，
 *                      分叉时重装会拿旧副本覆盖已修好的部署位
 *   E. agint 冗余   —— agint 多出的行（info）：智进 25 个 agint-* 工具模块等，属预期超集
 *
 * # 为什么 E 不算缺口
 *
 * 目标是「agint 不比我弱」，不是「agint 逐行等于 cordis」。多出来的能力是超集，
 * 只有**缺失 / 分歧 / 倒挂**才是真缺口。
 *
 * # disabled 怎么求值
 *
 * shipped 与部署两边的 `disabled` 都有 `!!js` 表达式。YAML 解析后它们是**字符串**
 * （`"process.platform === 'win32'"`），直接按真值判断会把 Linux 上明明启用的
 * tool-bash 误判成禁用。所以：
 *   - 认识的两个平台表达式按真值在本机求值；
 *   - 其余（如 `!ctx.get('profileContext')`，需要 Loader 上下文）标为 dynamic，
 *     退化成**表达式文本比对** —— 两边文本一致即视为一致，不一致报 info（不猜）。
 *
 * # 数据源
 *
 *   目标（上游基线）
 *     - shipped: <dsh>/node_modules/@deepseek-ai/dsh-web-app/presets/cordis.patch.yml
 *       随 dsh 包发版，CI 里不需要起宿主 —— 这是它当主基线的原因。
 *     - live:    $DSH_HOME/profiles/<profile>/cordis.yml 里的 preset-cordis 行
 *       启动期组合产物，额外反映 profile 级 patch 覆盖。缺失时跳过并在报告里说明。
 *   被检（agint 副本）
 *     - repo:      presets/agint/agent.cordis.yml（本仓，随 git 走）
 *     - deployed:  $DSH_HOME/.agent-presets/agint/agent.cordis.yml（智进真正加载的那份）
 *
 * ⚠️ 已知边界：shipped 基线不含「profile 级 patch 对 preset-cordis 的覆盖」。
 *    本仓 profile patch 未触碰该 preset 行，故今日两者等价；若将来 profile 开始
 *    改写 preset 行，以 `--target live` 的结果为准。
 *
 * # 用法
 *
 *   node bin/check-preset-parity.mjs                 # 人类可读报告
 *   node bin/check-preset-parity.mjs --json          # 机器可读（给 CI / 技能编排用）
 *   node bin/check-preset-parity.mjs --strict        # info 级也算失败
 *   node bin/check-preset-parity.mjs --target=live   # 只用启动期组合当基线
 *   node bin/check-preset-parity.mjs --target=shipped
 *   node bin/check-preset-parity.mjs --target-file=shipped=<file>   # 自测用，指定基线
 *   node bin/check-preset-parity.mjs --agint=<label>=<file>         # 自测用，覆盖副本
 *
 * 环境变量：
 *   DSH_ROOT   覆盖 dsh 安装目录（默认按 check-dsh-compat.mjs 同一套候选路径找）
 *   DSH_HOME   覆盖 $DSH_HOME（默认 ~/.dsh）
 *
 * 退出码：0 = 通过；1 = 有缺口；2 = 环境不满足（找不到 dsh / yaml / 目标文件）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const AS_JSON = argv.includes('--json');
const STRICT = argv.includes('--strict');
const TARGET_FILTER = readFlag('--target');
const TARGET_OVERRIDES = argv.filter((a) => a.startsWith('--target-file=')).map((a) => a.slice('--target-file='.length));
const AGINT_OVERRIDES = argv.filter((a) => a.startsWith('--agint=')).map((a) => a.slice('--agint='.length));

function readFlag(name) {
  const hit = argv.find((a) => a === name || a.startsWith(`${name}=`));
  return hit ? (hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : '') : null;
}

// `--target` 是**过滤器**不是路径。传个文件名进来若被静默忽略，脚本就会拿真实基线
// 去比对，结论看着有模有样、比的却不是你想比的东西 —— 传错标志必须当场喊停。
if (TARGET_FILTER !== null && TARGET_FILTER !== 'live' && TARGET_FILTER !== 'shipped') {
  console.error(`--target 只接受 live 或 shipped（收到 "${TARGET_FILTER}"）。要指定具体基线文件请用 --target-file=<label>=<path>。`);
  process.exit(2);
}

/* ------------------------------------------------------------------ *
 * 1. 环境
 * ------------------------------------------------------------------ */

/**
 * 跨平台候选：npm 全局安装位。按优先级排列。
 * 与 check-dsh-compat.mjs 同一套 —— 别去猜 nvm 目录名：`process.versions.node`
 * 是 `24.19.0`，而 nvm 目录叫 `v24.19.0`，少个 v 就静默找不到（已踩）。
 */
function dshRootCandidates() {
  const out = [];
  if (process.env.DSH_ROOT) out.push(process.env.DSH_ROOT);
  // 本机真实宿主：Electron 把 dsh 装进 profile 的插件树，且 `yaml` 在 profile
  // node_modules 里可被 createRequire 向上解析到。仓内副本常常没有 yaml。
  const dshHome = process.env.DSH_HOME;
  if (dshHome) {
    try {
      const profilesDir = path.join(dshHome, 'profiles');
      for (const name of fs.readdirSync(profilesDir)) {
        out.push(path.join(profilesDir, name, 'plugins', 'node_modules', '@deepseek-ai', 'dsh'));
      }
    } catch { /* 没有 profiles 就跳过 */ }
  }
  const appData = process.env.APPDATA;
  const localAppData = process.env.LOCALAPPDATA;
  if (appData) out.push(path.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  if (localAppData) out.push(path.join(localAppData, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  out.push('/usr/local/lib/node_modules/@deepseek-ai/dsh');
  out.push('/usr/lib/node_modules/@deepseek-ai/dsh');
  out.push(path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', 'dsh'));
  try {
    const root = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (root) out.push(path.join(root, '@deepseek-ai', 'dsh'));
  } catch { /* 没有 npm 就跳过 */ }
  return out;
}

function findDshRoot() {
  for (const dir of dshRootCandidates()) {
    const manifest = path.join(dir, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (pkg.name === '@deepseek-ai/dsh') return { dir, version: pkg.version };
    } catch { /* 试下一个 */ }
  }
  return null;
}

const dsh = findDshRoot();
if (!dsh) {
  console.error('找不到 @deepseek-ai/dsh 安装位置。设置 DSH_ROOT=<dsh 包目录> 再跑。');
  process.exit(2);
}

// dsh.dir 可能经符号链接指向 kernel shim（$DSH_HOME/.agint-deps/kernel-*/node_modules/@deepseek-ai）。
// CJS 解析不 realpath 符号链接路径，兄弟依赖 yaml 会找不到；先取真实路径再建 require。
const dshRealDir = fs.realpathSync(dsh.dir);
const require = createRequire(path.join(dshRealDir, 'noop.js'));
let YAML;
try {
  YAML = require('yaml');
} catch {
  console.error(`找不到 yaml（应在 ${path.join(dsh.dir, 'node_modules')} 下）。设置 DSH_ROOT 指向正确的 dsh 包目录。`);
  process.exit(2);
}

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

/**
 * 解析 YAML。dsh 的组合文件里 `!!js` 是 Loader 表达式标签，标准 YAML 库不认，
 * 会打一堆 YAMLWarning；这里临时静音并把值当标量字符串取回（见文件头「disabled 怎么求值」）。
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

/* ------------------------------------------------------------------ *
 * 2. 取行（递归展开 cordis:group 的子行）
 * ------------------------------------------------------------------ */

/**
 * 把一个 plugins 数组摊平成能力行列表。
 * `group: true` 的行（cordis:group）本身不是能力，它把子行放在 config 数组里 ——
 * plan-mode / compaction-basic / tool-workflow 都在这儿，**漏了它们就等于漏了三组能力**。
 */
function collectRows(plugins, out = [], depth = 0) {
  if (!Array.isArray(plugins)) return out;
  for (const entry of plugins) {
    if (!entry || typeof entry !== 'object' || entry.id === undefined) continue;
    out.push({
      id: String(entry.id),
      name: entry.name === undefined ? null : String(entry.name),
      disabled: entry.disabled,
      depth,
      // 组行的 config 是子行数组，由上面的递归处理；这里只留叶子行的配置，
      // 供「同 id 配置键漂移」判据使用。
      config: Array.isArray(entry.config) ? undefined : entry.config,
    });
    if (Array.isArray(entry.config)) collectRows(entry.config, out, depth + 1);
  }
  return out;
}

function readRows(file) {
  const rows = collectRows(parseYaml(fs.readFileSync(file, 'utf8')));
  if (rows.length === 0) throw new Error('解析结果里没有插件行');
  return rows;
}

/** 自测用：直接指定基线文件，绕过自动发现（`--target-file=label=path`）。 */
function readTargetOverrides() {
  return TARGET_OVERRIDES.map((spec) => {
    const at = spec.indexOf('=');
    const label = at === -1 ? 'custom' : spec.slice(0, at);
    const file = at === -1 ? spec : spec.slice(at + 1);
    if (!fs.existsSync(file)) throw new Error(`基线文件不存在：${file}`);
    return { label, file, rows: readShippedStyle(file) };
  });
}

/**
 * shipped 基线候选（2026-12-31 dsh 0.4.1-alpha.1，智进切 PTC 后）：
 *   0.4.1 把 `ptc`（智能体模式）设为默认，`standard` 降为「传统模式」。AGINT
 *   preset 走 PTC 工具注册表 ⇒ 一律对 `ptc`；`standard` 与旧版 `cordis` 留作
 *   低版本/回退兜底，多版本都能跑本门禁。
 */
const SHIPPED_BASELINE_FILES = [
  { file: 'ptc.patch.yml', id: 'preset-ptc' },
  { file: 'standard.patch.yml', id: 'preset-standard' },
  { file: 'cordis.patch.yml', id: 'preset-cordis' },
];

/** shipped preset 的形态：patch 文件里 `insert:` 段落下的 preset-<id> 行。 */
function readShippedStyle(file, presetIds = SHIPPED_BASELINE_FILES.map((x) => x.id)) {
  const ids = Array.isArray(presetIds) ? presetIds : [presetIds];
  const doc = parseYaml(fs.readFileSync(file, 'utf8'));
  const entries = Array.isArray(doc) ? doc : [doc];
  for (const entry of entries) {
    for (const row of entry?.insert ?? []) {
      if (ids.includes(row?.id)) return collectRows(row.config?.plugins);
    }
  }
  // 兜底：也接受裸 plugins 数组，让自测不必非包一层 insert
  return readRows(file);
}

/**
 * 找 dsh-web-app 的 presets 目录。
 *
 * 三种真实布局：
 *   1. npm 平铺：<node_modules>/@deepseek-ai/dsh 与 dsh-web-app 是兄弟。
 *   2. 仓库内 dsh：<repo>/node_modules/@deepseek-ai/dsh，但仓库不装 dsh-web-app。
 *   3. Electron 桌面：dsh 在 app.asar，live 的 dsh-web-app 落在
 *      $DSH_HOME/profiles/<p>/plugins/node_modules/@deepseek-ai/dsh-web-app。
 *
 * 2026-12-13 修：第 2 种布局下旧逻辑两条候选都落空，门禁只能靠手传 DSH_ROOT。
 * 现在补 profile 插件树与 .agint-deps 内核树；都没有才判「基线不可得」。
 */
function dshWebAppPresetDirs() {
  const dirs = [];
  dirs.push(path.join(dsh.dir, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets'));
  dirs.push(path.join(path.dirname(dsh.dir), 'dsh-web-app', 'presets'));
  dirs.push(path.join(path.dirname(path.dirname(dsh.dir)), 'dsh-web-app', 'presets'));

  const profile = resolveLiveProfileName(dshHome);
  dirs.push(path.join(dshHome, 'profiles', profile, 'plugins', 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets'));

  for (const root of [path.join(dshHome, '.agint-deps'), path.join(dshHome, '.runtime')]) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch { /* 目录不存在就跳过 */ }
    for (const entry of entries) {
      // 2026-12-31 修：以前无条件遍历 .agint-deps 下所有 kernel-*。当前解析根切到
      // 缺 cordis.patch.yml 的 kernel 时，循环会落到更老的 kernel-0.2.1 上取到
      // 一份 2026-10 的存档当基线（8 条假红）。只认当前 dsh 实际所在的内核树。
      const kernelRoot = path.join(root, entry.name);
      let real = kernelRoot;
      try { real = fs.realpathSync(kernelRoot); } catch { /* 坏链接就跳过 */ }
      if (real !== activeKernelRoot) continue;
      dirs.push(path.join(kernelRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets'));
    }
  }
  return [...new Set(dirs)];
}

const activeKernelRoot = path.resolve(fs.realpathSync(dsh.dir), '..', '..', '..');

function readShippedPreset(fileName, presetId, label) {
  for (const dir of dshWebAppPresetDirs()) {
    const file = path.join(dir, fileName);
    if (!fs.existsSync(file)) continue;
    const rows = readShippedStyle(file, presetId);
    if (rows.length > 0) return { label, file, rows };
  }
  return null;
}

function readShippedTarget() {
  for (const { file, id } of SHIPPED_BASELINE_FILES) {
    const hit = readShippedPreset(file, id, 'shipped');
    if (hit) return hit;
  }
  return null;
}

/**
 * live 组合：正在跑的 profile 实际用的那棵树。
 *
 * ⚠️ 为什么不能只读 profiles/<p>/cordis.yml（2026-10-01 实测踩坑）：
 * 该文件**不保证是物化后的树**。dsh 0.2.0-rc.2 用 `agint-restart` 拉起（`dsh web`、
 * 不带 --profile）后，它被写成 4 行的空根：
 *     # dsh profile root — an empty entry list. The tree is composed as patches...
 *     []
 * 同一版本、早先那次带 --profile 的启动则写了 238 行。两种形态取决于启动方式。
 * 于是「文件里没有 preset-cordis → 返回 null → 调用方 if(live) 跳过」，门禁会
 * **静默丢掉整条 live 基线还照样报绿** —— 正是本门禁要防的那类假绿。
 *
 * 现在：先试 cordis.yml（快路径，兼容物化形态），拿不到再回退到
 * `dsh --profile <p> --dump-config`（权威、与启动方式无关）。两条都拿不到时
 * 返回 reason，由调用方**判红**，不再静默跳过。
 */
/**
 * 门禁要查的 live profile 名（2026-10-08）。
 *
 * 优先级：env.DSH_PROFILE → 安装事实文件 $DSH_HOME/.agint-bundle/profile.json → 'web'
 *
 * ⚠️ 不能只靠 `DSH_PROFILE || 'web'`：
 *   ① DSH_PROFILE 是 dsh 的 **shell 调用**环境变量（只在 bash/pwsh 子进程里注入，
 *      从不写进 process.env），从命令行手跑这个门禁时它通常不存在；
 *   ② AGINT 装到 desktop 后，回落 'web' 会让门禁去读 **web** 的 live 基线 ——
 *      查的是没装 AGINT 的那个 profile，判据全绿但**查错了对象**（假绿）。
 *   安装事实文件由 install.sh 3.7 写入，是本机「AGINT 装在哪个 profile」的真源。
 */
function resolveLiveProfileName(home) {
  const fromEnv = (process.env.DSH_PROFILE || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const fact = JSON.parse(fs.readFileSync(path.join(home, '.agint-bundle', 'profile.json'), 'utf8'));
    if (typeof fact?.profile === 'string' && fact.profile.trim() !== '') return fact.profile.trim();
  } catch {
    /* 文件不存在 / 不是 JSON / 没这个字段：继续回落，不吵 */
  }
  return 'web';
}

function readLiveTarget(profile = 'web') {
  const file = path.join(dshHome, 'profiles', profile, 'cordis.yml');
  const liveIds = SHIPPED_BASELINE_FILES.map((x) => x.id);
  if (fs.existsSync(file)) {
    const doc = parseYaml(fs.readFileSync(file, 'utf8'));
    const entries = Array.isArray(doc) ? doc : [doc];
    for (const row of entries) {
      if (liveIds.includes(row?.id)) {
        const rows = collectRows(row.config?.plugins);
        if (rows.length > 0) return { label: 'live', file, rows };
      }
    }
  }

  // 回退：向 dsh 要权威组合。慢（要起一次进程）但与启动方式无关。
  //
  // ⚠️ Windows 上两处坑（2026-10-20 实测）：
  //   ① `dsh` 在 Windows 上是 `dsh.cmd`（批处理），`execFileSync` 不带 shell 时
  //      直接 ENOENT —— 不是「dsh 没装」。
  //   ② dsh 的报错走 **stderr**（`error: profile "desktop" is managed exclusively by
  //      the Electron application`），stdio 忽略 stderr 就只能看到「输出里没有
  //      preset-cordis 行」，把真实原因丢了。
  // 两条都修：win32 走 shell，stderr 一起收。
  let out;
  let err = '';
  try {
    out = execFileSync('dsh', ['--profile', profile, '--dump-config'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      timeout: 120000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    err = `${e.stderr ?? ''}${e.stdout ?? ''}`.trim();
    if (/managed exclusively by the Electron application/i.test(err)) {
      return {
        error: `dsh 拒绝 dump-config：profile "${profile}" 由 Electron 应用独占管理`,
        reason: 'electron-managed-profile',
        detail: err.split('\n')[0],
      };
    }
    if (e.code === 'ENOENT') {
      return {
        error: `找不到可执行的 dsh（${e.message.split('\n')[0]}）`,
        reason: 'dsh-not-executable',
        detail: '',
      };
    }
    return { error: `dsh --profile ${profile} --dump-config 执行失败：${e.message.split('\n')[0]}` };
  }
  const rows = pickPresetCordis(out);
  if (rows === null) {
    return { error: `dsh --profile ${profile} --dump-config 的输出里没有 preset-ptc / preset-standard / preset-cordis 行` };
  }
  return { label: 'live', file: `dsh --profile ${profile} --dump-config`, rows };
}

/** 从一段 YAML 文本里取出 shipped preset（ptc / standard / 旧版 cordis）的能力行；取不到返回 null。 */
function pickPresetCordis(text) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  const ids = SHIPPED_BASELINE_FILES.map((x) => x.id);
  for (const row of Array.isArray(doc) ? doc : [doc]) {
    if (ids.includes(row?.id)) {
      const rows = collectRows(row.config?.plugins);
      if (rows.length > 0) return rows;
    }
  }
  return null;
}

function readAgintCopies() {
  if (AGINT_OVERRIDES.length > 0) {
    return AGINT_OVERRIDES.map((spec) => {
      const at = spec.indexOf('=');
      const label = at === -1 ? spec : spec.slice(0, at);
      const file = at === -1 ? spec : spec.slice(at + 1);
      return { label, file: path.resolve(REPO_ROOT, file), rows: readRows(file) };
    });
  }
  const candidates = [
    { label: 'repo', file: path.join(REPO_ROOT, 'presets', 'agint', 'agent.cordis.yml') },
    { label: 'deployed', file: path.join(dshHome, '.agent-presets', 'agint', 'agent.cordis.yml') },
  ];
  const copies = [];
  for (const c of candidates) {
    if (!fs.existsSync(c.file)) continue;
    copies.push({ ...c, rows: readRows(c.file) });
  }
  if (copies.length === 0) {
    console.error(`找不到 agint preset 副本（试过 ${candidates.map((c) => c.file).join('、')}）。`);
    process.exit(2);
  }
  return copies;
}

/* ------------------------------------------------------------------ *
 * 3. 判据
 * ------------------------------------------------------------------ */

/** 认识的两个平台表达式按真值在本机求值；其余标 dynamic，退化成文本比对。 */
function resolveDisabled(value) {
  if (value === undefined || value === null || value === false) return { state: 'enabled' };
  if (value === true) return { state: 'disabled' };
  if (typeof value === 'string') {
    const expr = value.trim();
    if (expr === "process.platform === 'win32'") return { state: process.platform === 'win32' ? 'disabled' : 'enabled' };
    if (expr === "process.platform !== 'win32'") return { state: process.platform !== 'win32' ? 'disabled' : 'enabled' };
    return { state: 'dynamic', expr };
  }
  return { state: 'dynamic', expr: JSON.stringify(value) };
}

function rowKey(row) {
  return `${row.id}::${row.name ?? ''}`;
}

/**
 * 同 id 行的配置键允许分歧清单。
 *
 * 只登记「明知不同、且理由成立」的键；其余一律报 config-drift。
 * 2026-12-13 加这条判据的直接原因：0.3.0 删了 `backgroundMode` /
 * `enableRunInBackground`，旧门禁只比行 id，两个死键挂了半年没人发现。
 */
const CONFIG_ALLOWLIST = new Map([
  ['persona.prefix', 'AGINT 的 persona 是智进自己的身份，必须与 coding agent 不同'],
  ['tool-subagent.modelSelection', 'AGINT 子代理固定继承宿主模型，不给模型加选择参数'],
  ['tool-subagent.modelDiscovery', '同上：不开模型发现，省 schema 与误选成本'],
  ['tool-subagent.allowedAgentPresets', '2026-12-31 子角色分派接线：给模型 agent_preset 枚举，智进会话按领域选智进家族 preset 起子代理（不传=继承父会话 preset）；官方 ptc 不配这一项，故为刻意差异'],
  ['skill-filesystem.customSkillDirs', '两边都指向 preset 自带 skills/，表达式形态不同'],
  ['tool-skill.excludedSkills', 'AGINT 不暴露 official-plugins / personalized-pages 两个上游技能入口（0.3.0 宿主包名变化，避免列出不可用项）'],
]);

/**
 * 刻意替换的能力行：id → { name, why }。
 *
 * 2026-12-31（切 PTC 实测硬伤）：智进 preset 的裸包名按 .agent-presets/node_modules
 * 解析到 AGINT 内核副本，而宿主 base 层的 ptc-runtime-node 来自 app.asar 内核副本。
 * dsh 0.4.1 的 PTC 在宿主进程内跨包做 `instanceof PtcInspectableValue`：
 * 两份 dsh-ptc-runtime 是两个类 ⇒ 恒 false ⇒ 每次 tools.xxx() 抛
 * 「binding resolution must be lossless JSON」。改挂 shim（转发宿主 app.asar 里的
 * 同版注册表，两端同源）是刻意替换，登记在此，避免被 package-divergence 判红。
 */
const PACKAGE_ALLOWLIST = new Map([
  ['tool-registry-ptc', {
    name: './ptc-registry-shim.mjs',
    why: 'shim 转发宿主 app.asar 的 dsh-tool-registry-ptc（与 base 层 ptc-runtime-node 同源同内核）；直挂裸包名会跨两份内核副本导致 instanceof 失效',
  }],
]);

function stableValue(value) {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableValue(value[k])}`).join(',')}}`;
  }
  if (value === undefined) return 'undefined';
  return JSON.stringify(value);
}

function shortValue(value) {
  const text = stableValue(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** 叶子行配置深比较。只报差异键，不把整份 config 铺进日志。 */
function compareConfig(tRow, cRow, copyLabel) {
  const issues = [];
  const t = tRow.config ?? {};
  const c = cRow.config ?? {};
  const keys = [...new Set([...Object.keys(t), ...Object.keys(c)])].sort();
  for (const key of keys) {
    if (stableValue(t[key]) === stableValue(c[key])) continue;
    const allowKey = `${tRow.id}.${key}`;
    if (CONFIG_ALLOWLIST.has(allowKey)) continue;
    issues.push({
      level: 'info',
      kind: 'config-drift',
      row: tRow.id,
      key,
      target: tRow.name,
      copy: copyLabel,
      message: `能力行 ${tRow.id} 的配置键 ${key} 两边不同：上游 ${shortValue(t[key])}，agint/${copyLabel} ${shortValue(c[key])}`,
      remedy: '确认是刻意改写还是漏跟上游；刻意改写请登记到 CONFIG_ALLOWLIST 并写理由',
    });
  }
  return issues;
}

function compare(target, copy) {
  const issues = [];
  const targetById = new Map(target.rows.map((r) => [r.id, r]));
  const copyById = new Map(copy.rows.map((r) => [r.id, r]));

  for (const [id, tRow] of targetById) {
    const cRow = copyById.get(id);
    if (!cRow) {
      issues.push({
        level: 'critical',
        kind: 'missing-row',
        row: id,
        target: tRow.name,
        message: `缺失能力行 ${id}（上游基线有 ${tRow.name}，agint/${copy.label} 没有）`,
        remedy: `把该行补进 presets/agint/agent.cordis.yml 与部署位（两份都要），否则智进会话静默少这项能力`,
      });
      continue;
    }
    if (cRow.name !== tRow.name) {
      const allow = PACKAGE_ALLOWLIST.get(id);
      if (!(allow && cRow.name === allow.name)) {
        issues.push({
          level: 'critical',
          kind: 'package-divergence',
          row: id,
          target: tRow.name,
          actual: cRow.name,
          message: `能力行 ${id} 指向不同包：上游 ${tRow.name}，agint/${copy.label} ${cRow.name}`,
          remedy: '确认是刻意替换还是手改漏跟上游；刻意替换请在本脚本的忽略清单里显式登记，别默默分家',
        });
      }
    }
    const tDis = resolveDisabled(tRow.disabled);
    const cDis = resolveDisabled(cRow.disabled);
    if (tDis.state === 'enabled' && cDis.state === 'disabled') {
      issues.push({
        level: 'critical',
        kind: 'disabled-regression',
        row: id,
        message: `能力行 ${id} 在上游启用、在 agint/${copy.label} 被 disabled —— 等于没有这项能力`,
        remedy: `去掉该行的 disabled${cRow.name ? `（包 ${cRow.name}）` : ''}`,
      });
    } else if (tDis.state === 'dynamic' || cDis.state === 'dynamic') {
      if ((tDis.expr ?? 'enabled') !== (cDis.expr ?? 'enabled')) {
        issues.push({
          level: 'info',
          kind: 'dynamic-disabled-mismatch',
          row: id,
          message: `能力行 ${id} 的 disabled 表达式两边不同（无法静态求值，按文本比对）：上游 ${tDis.expr ?? '（无）'}，agint/${copy.label} ${cDis.expr ?? '（无）'}`,
          remedy: '需在真实 Loader 上确认；本门禁不猜 ctx 上下文',
        });
      }
    } else if (tDis.state === 'disabled' && cDis.state === 'enabled') {
      issues.push({
        level: 'info',
        kind: 'superset-row',
        row: id,
        message: `能力行 ${id} 上游 disabled、agint/${copy.label} 启用（超集，允许）`,
        remedy: '',
      });
    }
    issues.push(...compareConfig(tRow, cRow, copy.label));
  }

  for (const [id, cRow] of copyById) {
    if (targetById.has(id)) continue;
    issues.push({
      level: 'info',
      kind: 'agint-extra-row',
      row: id,
      message: `agint/${copy.label} 多出行 ${id}（${cRow.name}）`,
      remedy: '',
    });
  }

  return issues;
}

/** 双副本一致性：仓库与部署位分叉时，重装会把已修好的部署位覆盖回旧版。 */
function compareCopies(repoCopy, deployedCopy) {
  if (!repoCopy || !deployedCopy) return [];
  const a = new Map(repoCopy.rows.map((r) => [r.id, rowKey(r)]));
  const b = new Map(deployedCopy.rows.map((r) => [r.id, rowKey(r)]));
  const issues = [];
  const onlyRepo = [...a.keys()].filter((id) => !b.has(id));
  const onlyDeployed = [...b.keys()].filter((id) => !a.has(id));
  for (const id of onlyDeployed) {
    issues.push({
      level: 'critical',
      kind: 'copy-drift',
      row: id,
      message: `部署位有、仓库副本没有的能力行 ${id} —— 从仓库重装会把它抹掉`,
      remedy: `presets/agint/agent.cordis.yml 补上 ${id}（VERSION 红线：双副本必须同时同步）`,
    });
  }
  for (const id of onlyRepo) {
    issues.push({
      level: 'critical',
      kind: 'copy-drift',
      row: id,
      message: `仓库副本有、部署位没有的能力行 ${id} —— 部署位落后于仓库`,
      remedy: '重装或手工同步部署位，否则仓库改动从未真正生效过',
    });
  }
  return issues;
}

/* ------------------------------------------------------------------ *
 * 4. 主流程
 * ------------------------------------------------------------------ */

const targets = [];
// 基线取不到时收集在这里，最后与比对结果合并（不能就地 push：issues 在下方才声明）
const baselineFailures = [];
if (TARGET_OVERRIDES.length > 0) {
  try {
    targets.push(...readTargetOverrides());
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
} else {
  if (TARGET_FILTER !== 'live') {
    const shipped = readShippedTarget();
    if (!shipped) {
      // 附上已探测的位置，别只丢一句「找不到」让人无从下手
      const tried = dshWebAppPresetDirs().flatMap((dir) =>
        SHIPPED_BASELINE_FILES.map((x) => path.join(dir, x.file)));
      const hit = tried.find((f) => fs.existsSync(f));
      const hint = hit
        ? `${hit} 存在但里面没有 preset-ptc / preset-standard / preset-cordis 行（该文件可能被换版）`
        : `${tried.join(' | ')} 均不存在（dsh 安装于 ${dsh.dir}；可用 DSH_ROOT 覆盖）`;
      console.error(`读不到 shipped preset 基线。已探测：${hint}`);
      process.exit(2);
    }
    targets.push(shipped);
  }
  if (TARGET_FILTER !== 'shipped') {
    const live = readLiveTarget(resolveLiveProfileName(dshHome));
    if (live?.error) {
      // 关键：拿不到基线必须判红。静默跳过 = 门禁少查一半还报绿（2026-10-01 实踩）。
      //
      // ⚠️ 2026-10-20：按真实原因分诊，别再一律说「确认 dsh 可执行」——
      // 本机 dsh 可执行，是 **profile 由 Electron 独占**（2026-10-18 老板令：Windows
      // 只跑 desktop），dsh 拒绝被别的进程 dump-config。这类机器上 live 基线
      // **按设计拿不到**，只能查 shipped 基线 ⇒ 给出准确处置，不伪装成可修的故障。
      const electronManaged = live.reason === 'electron-managed-profile';
      baselineFailures.push({
        level: 'critical',
        kind: 'baseline-unavailable',
        row: 'preset-ptc',
        copy: 'live',
        targets: [],
        message: electronManaged
          ? `取不到 live 基线：${live.error}（${live.detail || ''}）`
          : `取不到 live 基线，本次没查它：${live.error}`,
        remedy: electronManaged
          ? '本机 profile 由 Electron 独占，dsh 拒绝被外部 dump-config ⇒ live 基线按设计不可得。'
            + '改用 `--target=shipped` 查上游能力基线（等价：shipped 视图已覆盖「能力行缺失 / 双副本漂移」两类）；'
            + '要查运行期真实组合，走 `cordis_inspect_list` + `Config.listConfigs`（需在宿主内执行）'
          : '确认 dsh 可执行且 `dsh --profile <p> --dump-config` 能出组合；或用 --target=shipped 只查 shipped 基线',
      });
    } else if (live) {
      targets.push(live);
    }
  }
}
if (targets.length === 0) {
  console.error('没有任何可用基线：live 组合文件不存在且未允许用 shipped。');
  process.exit(2);
}

let copies;
try {
  copies = readAgintCopies();
} catch (e) {
  console.error(`读取 agint 副本失败：${e.message}`);
  process.exit(2);
}

/**
 * 跨基线去重。
 *
 * shipped 与 live 是同一份上游能力的两个视角（前者随包发版，后者是启动期组合产物），
 * 它们一致时每条发现都会原样报两遍。两遍不增加信息量，只会把 3 条真缺口淹没在 6 条里。
 * 同一 (kind,row,copy) 的发现合并成一条，附上命中它的基线列表。
 */
function mergeIssues(issues) {
  const byKey = new Map();
  for (const issue of issues) {
    const key = `${issue.kind}|${issue.row ?? ''}|${issue.copy ?? ''}|${issue.key ?? ''}`;
    const hit = byKey.get(key);
    if (hit) {
      if (issue.target && !hit.targets.includes(issue.target)) hit.targets.push(issue.target);
      continue;
    }
    byKey.set(key, { ...issue, targets: issue.target ? [issue.target] : [] });
  }
  return [...byKey.values()];
}

const issues = mergeIssues([
  // 基线缺失也要进 issues（2026-10-01：静默跳过 = 少查一半还报绿）
  ...baselineFailures,
  ...targets.flatMap((target) =>
    copies.flatMap((copy) =>
      compare(target, copy).map((i) => ({ ...i, target: target.label, copy: copy.label })),
    ),
  ),
]);
for (const i of compareCopies(
  copies.find((c) => c.label === 'repo'),
  copies.find((c) => c.label === 'deployed'),
)) {
  issues.push({ ...i, targets: [] });
}

const critical = issues.filter((i) => i.level === 'critical');
const info = issues.filter((i) => i.level === 'info');

/** shipped(cordis) 与 live 是否描述同一份上游能力；standard 是另一份基线，不参与此判据。 */
function targetsAgree() {
  const a = targets.find((t) => t.label === 'shipped');
  const b = targets.find((t) => t.label === 'live');
  if (!a || !b) return null;
  const key = (t) => t.rows.map((r) => `${r.id}::${r.name ?? ''}::${String(r.disabled ?? '')}`).sort().join('\n');
  return key(a) === key(b);
}

const report = {
  dshVersion: dsh.version,
  targets: targets.map((t) => ({ label: t.label, file: t.file, rows: t.rows.length })),
  targetsAgree: targetsAgree(),
  agintCopies: copies.map((c) => ({ label: c.label, file: c.file, rows: c.rows.length })),
  critical: critical.length,
  info: info.length,
  issues,
};

if (AS_JSON) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`dsh ${dsh.version}  @ ${dsh.dir}`);
  for (const t of targets) console.log(`基线 ${t.label.padEnd(8)}: ${t.rows.length} 行  ${t.file}`);
  for (const c of copies) console.log(`被检 ${c.label.padEnd(9)}: ${c.rows.length} 行  ${c.file}`);
  if (targetsAgree() === true) console.log('（两个基线描述同一份上游能力，发现已跨基线去重）');
  if (targetsAgree() === false) console.log('⚠️ shipped 与 live 基线不一致 —— profile 级 patch 改写了 preset 行，以 live 为准');
  console.log('');

  if (critical.length === 0 && info.length === 0) {
    console.log('✅ preset 平价检查通过：agint 副本不弱于 shipped 基线（standard），双副本一致');
  }

  if (critical.length > 0) {
    console.log(`🔴 CRITICAL (${critical.length})`);
    for (const i of critical) {
      console.log(`  - [${i.kind}] ${i.message}`);
      if (i.targets.length > 1) console.log(`      基线: ${i.targets.join(' + ')}`);
      if (i.remedy) console.log(`      处置: ${i.remedy}`);
    }
    console.log('');
  }

  if (info.length > 0) {
    // agint-extra-row 是**预期**的（25 个 agint-* 工具模块 + ralph 超集），
    // 逐行铺开会把真缺口埋掉 —— 按 kind 归并，超集类只报计数。
    const byKind = new Map();
    for (const i of info) {
      if (!byKind.has(i.kind)) byKind.set(i.kind, []);
      byKind.get(i.kind).push(i);
    }
    console.log(`🔵 INFO (${info.length})`);
    for (const [kind, list] of byKind) {
      if (kind === 'agint-extra-row') {
        const perCopy = new Map();
        for (const i of list) perCopy.set(i.copy, (perCopy.get(i.copy) ?? 0) + 1);
        const detail = [...perCopy].map(([c, n]) => `${c} ${n} 行`).join('，');
        console.log(`  - [${kind}] agint 超集：${detail}（智进自带的 agint-* 工具模块，预期内，不需处置）`);
        console.log(`      逐行明细见 --json`);
        continue;
      }
      for (const i of list) {
        console.log(`  - [${kind}] ${i.message}`);
        if (i.remedy) console.log(`      处置: ${i.remedy}`);
      }
    }
    console.log('');
  }
}

const failed = critical.length > 0 || (STRICT && info.length > 0);
process.exit(failed ? 1 : 0);
