#!/usr/bin/env node
/**
 * check-dsh-compat.mjs — dsh 升级后的 AGINT 兼容性静态门禁（L0）
 *
 * # 为什么需要它
 *
 * AGINT 是 dsh 的**插件集合**，不是独立程序。它对 dsh 的耦合是「名字级」的：
 * preset / patch 里写着一串 `@deepseek-ai/dsh-*` 包名和工具名，由 dsh loader 在运行期解析。
 * 上游一旦改名 / 弃用 / 换解析规则，AGINT 不会报错在 AGINT 的代码里，而是表现为：
 *
 *   - 整张 preset 拒绝挂载（UI 只显示「加载失败」，**不落日志**）
 *   - N 条官方插件行 `never started`
 *   - 某个插件被静默 disable
 *
 * 历史上真实踩过三次（都写在 VERSION 的兼容矩阵里）：
 *   1. `@deepseek-ai/dsh-workflow-worker-thread@0.0.1-rc.3` 是 RC 包，dsh GA 后不带了
 *      → 整张 preset 拒绝挂载。
 *   2. 0.1.7 起包名由复数 `dsh-agent-presets` 改为单数 `dsh-agent-preset`，且不再扫
 *      `.agent-presets/` 目录 → 必须显式声明式注册，否则 preset 不可见。
 *   3. 0.1.7 起 preset 走 `cordis:include`，子条目 baseUrl 挪到 `.agent-presets/<id>/`
 *      → 裸包名解析不到 node_modules → 23 条官方插件行 never started。
 *
 * 这三次的共同点：**都是静态可判定的**（名字在不在、版本满不满足），
 * 但每次都靠人肉 grep + 事后发现。本脚本把这三件（以及 0.1.7 新加的 peer 校验）
 * 变成一条命令。
 *
 * # 检查项
 *
 *   A. 悬挂包名   —— AGINT 引用的 `@deepseek-ai/dsh-*` 在本机 dsh 里是否真的存在
 *   B. peer 预演  —— 用 dsh 同款规则预演 0.1.7+ 的插件兼容性校验，预测谁会被拒
 *   C. 版本漂移   —— VERSION 兼容矩阵写的 tested 版本 vs 本机实际版本
 *   D. 改名残留   —— 已知改名的包有没有残留旧名
 *   E. profile bundle 存在性 —— 部署位 profile 声明的 bundle 是否真的可解析
 *      （扣掉宿主 RETIRED_BUNDLES；退役包只报 info，因为它会被宿主自动摘掉）
 *
 * # 用法
 *
 *   node bin/check-dsh-compat.mjs            # 人类可读报告
 *   node bin/check-dsh-compat.mjs --json     # 机器可读（给 CI / 技能编排用）
 *   node bin/check-dsh-compat.mjs --strict   # info 级也算失败
 *
 * 退出码：0 = 通过；1 = 有问题；2 = 环境不满足（找不到 dsh / semver）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 宿主版本对照 —— 消「门禁对着 dsh 副本、对真实宿主失明」的假绿
import { checkHostVersion, findHostAppAsar, resolveHostDshVersion } from './host-version.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = new Set(process.argv.slice(2));
const AS_JSON = args.has('--json');
const STRICT = args.has('--strict');

/* ------------------------------------------------------------------ *
 * 0. 定位本机正在跑的那份 dsh
 * ------------------------------------------------------------------ */

/** 跨平台候选：npm 全局安装位。按优先级排列。 */
function dshRootCandidates() {
  const out = [];
  if (process.env.DSH_ROOT) out.push(process.env.DSH_ROOT);
  const appData = process.env.APPDATA;
  const localAppData = process.env.LOCALAPPDATA;
  if (appData) out.push(path.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  if (localAppData) out.push(path.join(localAppData, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  out.push('/usr/local/lib/node_modules/@deepseek-ai/dsh');
  out.push('/usr/lib/node_modules/@deepseek-ai/dsh');
  out.push(path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', 'dsh'));
  // AGINT 自带 dsh 运行时（2026-10-08 新增）
  //   对齐 install/install.sh 的 locate_dsh_dir() 途径 ③：$DSH_HOME/.agint-deps/dsh-runtime。
  //   ⛔ 必须排在下面「问 npm 自己」之前：npm root -g 跟随 PATH 首个 npm，而本机首个
  //   npm 是托管那份（前缀在沙箱），答出来的目录里没有 dsh —— 2026-10-08 实测，
  //   正是它造成「解析根缺失 + 零报错」的静默降级。自带这份不受 PATH / 全局环境影响。
  const homeRoot = process.env.HOME || process.env.USERPROFILE || '';
  const dshHome = process.env.DSH_HOME || (homeRoot ? path.join(homeRoot, '.dsh') : '');
  if (dshHome) out.push(path.join(dshHome, '.agint-deps', 'dsh-runtime'));
  // 最后兜底：问 npm 自己
  try {
    const root = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (root) out.push(path.join(root, '@deepseek-ai', 'dsh'));
  } catch { /* 没有 npm 就跳过 */ }
  return out;
}

/**
 * 读取一个候选目录下的 dsh 版本。
 *
 * ⛔ 2026-10-19 修复（P0）：「包树根」与「真正的 dsh 包」是两回事。
 *   `$DSH_HOME/.agint-deps/dsh-runtime/package.json` 的 `name` 恰好也叫
 *   `@deepseek-ai/dsh`，但它只是**包树的容器清单**（本机实测 0.2.0-rc.2，
 *   mtime 停留在 10-01），而真正在跑的内核在
 *   `<该目录>/node_modules/@deepseek-ai/dsh`（软链指向 kernel-0.2.1，实测 0.2.1-rc.2）。
 *   旧实现命中容器清单就 `return` ⇒ 持续报「版本漂移」，且真漂移来时会被这条假警报淹没。
 *   ⇒ 命中后必须**再往下探一层** `node_modules/@deepseek-ai/dsh`，它存在就以它为准。
 */
function readDshManifest(dir) {
  const manifest = path.join(dir, 'package.json');
  if (!fs.existsSync(manifest)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (pkg.name !== '@deepseek-ai/dsh') return null;
    const nested = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
    if (fs.existsSync(nested)) {
      try {
        const inner = JSON.parse(fs.readFileSync(nested, 'utf8'));
        if (inner.name === '@deepseek-ai/dsh' && typeof inner.version === 'string') {
          return { dir: path.join(dir, 'node_modules', '@deepseek-ai', 'dsh'), version: inner.version };
        }
      } catch { /* 内层读不了就退回外层 */ }
    }
    return { dir, version: pkg.version };
  } catch { /* 继续找下一个 */ }
  return null;
}

function findDshRoot() {
  for (const dir of dshRootCandidates()) {
    const hit = readDshManifest(dir);
    if (hit) return hit;
  }
  return null;
}

/** 本机 dsh 真实安装的 @deepseek-ai/* 包集合（含扁平化提升到父级的）。 */
function installedPackages(dshRoot) {
  const found = new Map();
  const scopes = [
    path.join(dshRoot, 'node_modules', '@deepseek-ai'),
    path.join(path.dirname(dshRoot), '@deepseek-ai'), // npm root/node_modules/@deepseek-ai
    path.join(path.dirname(path.dirname(dshRoot)), '@deepseek-ai'),
  ];
  for (const scope of new Set(scopes)) {
    if (!fs.existsSync(scope)) continue;
    for (const name of fs.readdirSync(scope)) {
      const manifest = path.join(scope, name, 'package.json');
      if (!fs.existsSync(manifest)) continue;
      if (!found.has(name)) {
        try { found.set(name, JSON.parse(fs.readFileSync(manifest, 'utf8')).version ?? '?'); }
        catch { found.set(name, '?'); }
      }
    }
  }
  return found;
}

function loadSemver(dshRoot) {
  const candidates = [
    path.join(dshRoot, 'node_modules', 'semver'),
    path.join(path.dirname(dshRoot), 'semver'),
    path.join(path.dirname(path.dirname(dshRoot)), 'semver'),
    'semver',
  ];
  for (const c of new Set(candidates)) {
    try { return require(c); } catch { /* 试下一个 */ }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 1. 扫描 AGINT 对 dsh 的引用
 * ------------------------------------------------------------------ */

/** 需要扫的目录：这些地方写的包名/工具名会被 dsh loader 真实解析。 */
const SCAN_DIRS = ['presets', 'profile-patches', 'patches', 'install', 'plugins'];
const SCAN_EXT = new Set(['.yml', '.yaml', '.json', '.sh', '.mjs', '.js', '.ps1']);
const PKG_RE = /@deepseek-ai\/dsh[A-Za-z0-9._-]*/g;

/** YAML/配置里 `name: '@deepseek-ai/dsh-x'` 形式 —— loader 会真的去解析它。 */
const NAME_VALUE_RE = /^\s*(?:-\s*)?name:\s*['"]?(@deepseek-ai\/dsh[A-Za-z0-9._-]*)/;

/**
 * 注释行前缀。注释里提到的旧包名**不是**生效引用 —— 历史上适配说明就写在注释里
 * （如 cordis.patch.yml 记录了「复数 dsh-agent-presets 止于 0.1.6」），
 * 不跳过会把「已正确适配」误报成「必然解析失败」。
 */
const COMMENT_RE = {
  '.yml': /^\s*(#|$)/,
  '.yaml': /^\s*(#|$)/,
  '.sh': /^\s*(#|$)/,
  '.ps1': /^\s*(#|$)/,
  '.js': /^\s*(\/\/|\/\*|\*|$)/,
  '.mjs': /^\s*(\/\/|\/\*|\*|$)/,
  '.json': /$^/, // JSON 无注释
};

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SCAN_EXT.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function scanReferences() {
  const refs = new Map(); // pkg -> { critical: Set<file>, info: Set<file> }
  const add = (pkg, file, critical) => {
    if (!refs.has(pkg)) refs.set(pkg, { critical: new Set(), info: new Set() });
    refs.get(pkg)[critical ? 'critical' : 'info'].add(path.relative(REPO_ROOT, file).replace(/\\/g, '/'));
  };
  for (const dir of SCAN_DIRS) {
    for (const file of walk(path.join(REPO_ROOT, dir))) {
      // package.json 的 peerDependencies 归 B 项处理，但其中的引用仍然登记
      const text = fs.readFileSync(file, 'utf8');
      const lines = text.split(/\r?\n/);
      const ext = path.extname(file);
      const commentRE = COMMENT_RE[ext];
      for (const line of lines) {
        if (commentRE && commentRE.test(line)) continue; // 注释里提到 ≠ 生效引用
        const m = line.match(NAME_VALUE_RE);
        // 只有 preset/patch YAML 的 name: 值会被 loader 直接解析 —— 失败即静默 disable
        // 或整张 preset 拒绝挂载。shell 脚本里的包名有条件分支与兜底，降级为 info。
        const critical = (ext === '.yml' || ext === '.yaml') && Boolean(m);
        for (const hit of line.matchAll(PKG_RE)) {
          const pkg = hit[0];
          if (/[-.]$/.test(pkg)) continue; // 不完整包名（通配写法 / 字符串拼接前缀）
          add(pkg, file, critical);
        }
      }
    }
  }
  return refs;
}

/* ------------------------------------------------------------------ *
 * 2. 各检查项
 * ------------------------------------------------------------------ */

/** D 项：已知改名表。新增坑就往这里加一行（这是知识沉淀的位置）。 */
const RENAMED = [
  {
    from: '@deepseek-ai/dsh-agent-presets',
    to: '@deepseek-ai/dsh-agent-preset',
    since: '0.1.7',
    why: '0.1.7 起 dsh 不再自动扫 .agent-presets/ 目录，包名由复数改单数，必须显式声明式注册',
  },
  {
    from: '@deepseek-ai/dsh-workflow-worker-thread',
    to: '@deepseek-ai/dsh-workflow-ptc',
    since: '0.1.1',
    why: 'RC 包已 GA 为 ptc，新版 dsh 不带旧包 → 整张 preset 拒绝挂载',
  },
  {
    // 2026-12-07 新增（dsh 0.2.3-alpha.3，Session 层拆包）。
    // `@deepseek-ai/dsh-session` **作为插件行**已失效：alpha.3 起它退化为纯库
    // （无 apply），组合里再写它会得到宿主侧一句谁都看不懂的
    // `invalid plugin, expect function or object with an "apply" method`。
    // 提供 `ctx.sessions` 的插件换成了 `dsh-session-store`。
    //
    // ⛔ 只在「name: 值」形式下才判 critical（见 checkRenames 的 level 推导）：
    //   AGINT 大量代码/注释以「包路径」形式提到 `dsh-session/lib/...`
    //   （`known-event-types.js` 实测仍留在该包下，并未跟着搬家），那不是插件行引用。
    //   把这条写成全等匹配会把「读源码路径」误报成「挂载了退役插件」。
    from: '@deepseek-ai/dsh-session',
    to: '@deepseek-ai/dsh-session-store',
    since: '0.2.3-alpha.3',
    why: 'alpha.3 起 Session 层拆成四个包：dsh-session 退化为纯库（无 apply），'
      + '提供 ctx.sessions 的插件改为 dsh-session-store；旧构造器 Session.create/'
      + 'SessionStore.create|prepare|fork 全部删除。写在组合/patch 的 name: 值里会报 '
      + '`invalid plugin, expect function or object with an "apply" method`',
  },
  {
    // 2026-12-12 新增（dsh 0.3.0-rc.1，工具执行器改注册表）。
    // rc.1 把「工具执行器」换成可组合的 Native/PTC **注册表**：
    // `dsh-tool-executor-native|-ptc` 两个包在 npm 上停在 0.2.2-rc.5 之前，
    // rc.1 的 dsh 依赖里只带 `dsh-tool-registry-native|-ptc`
    // （实测 kernel-0.3.0 树内两个 executor 包均不存在）。
    // 组合/patch 里再写旧名 ⇒ profile 起服务前就解析失败。
    from: '@deepseek-ai/dsh-tool-executor-native',
    to: '@deepseek-ai/dsh-tool-registry-native',
    since: '0.3.0-rc.1',
    why: 'rc.1 起工具执行器改为可组合 Native/PTC 注册表，包名由 tool-executor-* 改为 tool-registry-*',
  },
  {
    from: '@deepseek-ai/dsh-tool-executor-ptc',
    to: '@deepseek-ai/dsh-tool-registry-ptc',
    since: '0.3.0-rc.1',
    why: 'rc.1 起 PTC 走注册表形态（Node PTC 默认持久 scoped REPL，Python PTC 已移除）',
  },
];

/** A 项：悬挂包名 —— referenced 但本机 dsh 里不存在。 */
function checkDangling(refs, installed) {
  const issues = [];
  for (const [pkg, where] of refs) {
    if (pkg === '@deepseek-ai/dsh') continue;
    if (installed.has(pkg)) continue;
    // 裸包也可能以 scoped 短名形式存在（如 dsh-tools 由运行时注入）
    const bare = pkg.replace(/^@deepseek-ai\//, '');
    if (installed.has(bare)) continue;
    const level = where.critical.size > 0 ? 'critical' : 'info';
    issues.push({
      level,
      kind: 'dangling-package',
      package: pkg,
      files: [...where.critical, ...where.info].slice(0, 6),
      message: `AGINT 引用了 ${pkg}，但本机 dsh 里没装这个包`,
      remedy: '上游改名/弃用了。对照 VERSION 兼容矩阵与 dsh package.json deps 换成新包名，否则该行会被静默 disable 或整张 preset 拒绝挂载',
    });
  }
  return issues;
}

/** B 项：0.1.7+ 的 peer 兼容性校验预演，规则与 dsh app-boot 保持一致。 */
function checkPeerCompatibility(semver, runtimeVersion, installed) {
  const issues = [];
  const manifests = [];
  for (const dir of ['plugins', 'eval']) {
    for (const file of walk(path.join(REPO_ROOT, dir))) {
      if (path.basename(file) === 'package.json') manifests.push(file);
    }
  }
  const rootManifest = path.join(REPO_ROOT, 'package.json');
  if (fs.existsSync(rootManifest)) manifests.push(rootManifest);

  for (const file of manifests) {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const peers = pkg.peerDependencies;
    if (!peers || typeof peers !== 'object') continue;

    const bad = {};
    for (const [name, range] of Object.entries(peers)) {
      if (typeof range !== 'string') continue;
      if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue;
      // 与 app-boot 一致：workspace:* 视为当前 runtime 版本，恒通过
      const requirement = ['workspace:^', 'workspace:~', 'workspace:*'].includes(range) ? runtimeVersion : range;
      const ok = requirement.trim() !== ''
        && semver.satisfies(runtimeVersion, requirement, { includePrerelease: true });
      if (!ok) bad[name] = range;
    }
    if (Object.keys(bad).length === 0) continue;

    // dsh 侧还要求：不兼容时 manifest 必须有非空 name/version，否则直接 throw
    const missingIdentity = [];
    if (typeof pkg.name !== 'string' || pkg.name.trim() === '') missingIdentity.push('name');
    if (typeof pkg.version !== 'string' || pkg.version.trim() === '') missingIdentity.push('version');

    issues.push({
      level: 'critical',
      kind: 'peer-incompatible',
      file: path.relative(REPO_ROOT, file).replace(/\\/g, '/'),
      package: `${pkg.name ?? '?'}@${pkg.version ?? '?'}`,
      peers: bad,
      runtimeVersion,
      missingIdentity,
      message: `${pkg.name ?? file} 声明的 peer ${JSON.stringify(bad)} 不满足 dsh ${runtimeVersion}`,
      remedy: missingIdentity.length
        ? `manifest 缺 ${missingIdentity.join('/')}，dsh 会直接 throw（不是 disable）。补齐字段`
        : `放宽 peer range，或用 \`dsh plugin allow-version\` 对 ${pkg.name}@${pkg.version} 做精确版本豁免`,
    });
  }
  return issues;
}

/* ------------------------------------------------------------------ *
 * 2.4 manifest 契约（0.3.0 起）
 * ------------------------------------------------------------------ *
 * 宿主 app-boot 的版本判据是「own engines.dsh 优先，否则看 dsh peers」。
 * AGINT 根包两样都没有时，升级到 0.4.0 也不会被拦，故障会静默。
 * 2026-12-13 新增：把 manifestVersion / engines.dsh / engines.node / peer 声明
 * 变成静态可判定项。
 */

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function checkManifestContract(semver, runtimeVersion, dshRoot) {
  const issues = [];
  const rootFile = path.join(REPO_ROOT, 'package.json');
  const pkg = readJsonFile(rootFile);
  if (!pkg) {
    return [{
      level: 'critical',
      kind: 'manifest-unreadable',
      file: 'package.json',
      message: '根 package.json 读不了，无法检查 manifest 契约',
      remedy: '修 JSON 语法后再跑门禁',
    }];
  }

  const manifestVersion = pkg.dsh?.manifestVersion;
  if (manifestVersion !== 1) {
    issues.push({
      level: 'critical',
      kind: 'manifest-version-missing',
      file: 'package.json',
      message: `根 package.json 缺 dsh.manifestVersion（现值 ${JSON.stringify(manifestVersion)}，应为 1）`,
      remedy: '加 "dsh": { "manifestVersion": 1, "bundle": { ... } }；0.3.0 的 package-manifest 按此识别新清单',
    });
  }

  const dshRange = pkg.engines?.dsh;
  if (typeof dshRange !== 'string' || dshRange.trim() === '') {
    issues.push({
      level: 'critical',
      kind: 'engines-dsh-missing',
      file: 'package.json',
      message: '根 package.json 缺 engines.dsh —— 宿主没有版本闸，升级到不兼容内核时不会拦 AGINT',
      remedy: '加 "engines": { "dsh": ">=0.2.2-0 <0.4.0" }（或按当前支持策略收紧下限）',
    });
  } else if (!semver.satisfies(runtimeVersion, dshRange, { includePrerelease: true })) {
    issues.push({
      level: 'critical',
      kind: 'engines-dsh-incompatible',
      file: 'package.json',
      message: `根 package.json 的 engines.dsh ${dshRange} 不包含当前宿主 ${runtimeVersion}`,
      remedy: '放宽 engines.dsh，或确认这次升级是否真要支持该宿主版本',
    });
  }

  const ownNode = pkg.engines?.node;
  const hostPkg = readJsonFile(path.join(dshRoot, 'package.json'));
  const hostNode = hostPkg?.engines?.node;
  if (typeof ownNode !== 'string' || ownNode.trim() === '') {
    issues.push({
      level: 'critical',
      kind: 'engines-node-missing',
      file: 'package.json',
      message: '根 package.json 缺 engines.node',
      remedy: '与宿主 dsh 的 engines.node 对齐，避免“能装但宿主跑不起来”的假兼容',
    });
  } else if (typeof hostNode === 'string' && hostNode.trim() !== ''
    && !semver.subset(ownNode, hostNode, { includePrerelease: true })) {
    issues.push({
      level: 'critical',
      kind: 'engines-node-weaker',
      file: 'package.json',
      message: `根 package.json 的 engines.node ${ownNode} 宽于宿主要求 ${hostNode} —— 宿主跑不起来的 Node 也会被判为可装`,
      remedy: `把 engines.node 收到 ${hostNode}`,
    });
  }

  // 插件导入宿主包却没声明 peer：运行期靠提升/注入还能跑，包管理器看不到依赖关系。
  // 这是声明缺口，不阻塞挂载，报 info。
  const missingPeers = [];
  for (const file of walk(path.join(REPO_ROOT, 'plugins'))) {
    if (path.basename(file) !== 'package.json') continue;
    const plugin = readJsonFile(file);
    if (!plugin) continue;
    const dir = path.dirname(file);
    const imports = new Set();
    for (const js of walk(dir)) {
      if (path.extname(js) !== '.js') continue;
      if (js.split(path.sep).includes('test')) continue;
      const text = fs.readFileSync(js, 'utf8');
      for (const hit of text.matchAll(/from\s+['"]@deepseek-ai\/(dsh-tools|dsh-storage-domain|dsh-storage-json)['"]/g)) {
        imports.add(`@deepseek-ai/${hit[1]}`);
      }
    }
    if (imports.size === 0) continue;
    const peers = plugin.peerDependencies ?? {};
    const missing = [...imports].filter((name) => !(name in peers));
    if (missing.length > 0) {
      missingPeers.push(`${plugin.name ?? path.relative(REPO_ROOT, dir)} → ${missing.join(', ')}`);
    }
  }
  if (missingPeers.length > 0) {
    issues.push({
      level: 'info',
      kind: 'peer-declaration-missing',
      message: `${missingPeers.length} 个插件 import 宿主包但未声明 peer：${missingPeers.slice(0, 8).join('；')}${missingPeers.length > 8 ? ' …' : ''}`,
      remedy: '在这些插件的 package.json peerDependencies 里补上对应包；不补也能跑，但包管理器无法预演缺包',
    });
  }

  return issues;
}

/**
 * 解析根副本版本必须等于真实宿主版本（2026-12-15）。
 *
 * 故障链（2026-12-14 实测）：宿主升到 0.3.0-rc.2，解析根 kernel shim 仍铺 rc.1。
 * 宿主 boot 的兼容性预检（dsh-app-boot prepareProfileEntries）逐条读 manifest，
 * 精确钉住 rc.1 的 32 行官方插件被 disabled，cordis:include 整行被拒；
 * agentPresets 记录仍显示 broken 为空，界面无报错，但 agint 模块数为 0。
 *
 * 读不到宿主版本（CLI 形态 / 无 asar）时不判 —— 交给 checkHostVersion 发 info「没查」。
 */
function checkRuntimeCopyVersion(copyVersion, hostVersion) {
  if (!hostVersion || copyVersion === hostVersion) return [];
  return [{
    level: 'critical',
    kind: 'runtime-copy-drift',
    message: `解析根副本 dsh ${copyVersion} 与真实宿主 ${hostVersion} 不一致：宿主兼容性预检会静默禁用钉旧版本的 preset 行（agint 挂载成功但模块数 0）`,
    remedy: `把解析根 kernel shim 的 @deepseek-ai/dsh 对齐到 ${hostVersion}（改 package.json 版本后 npm install），再跑 check-roots 与 preset 预检回放`,
  }];
}

/** C 项：VERSION 兼容矩阵声明的 tested 版本 vs 本机实际。 */
function checkVersionDrift(runtimeVersion, semver) {
  const versionFile = path.join(REPO_ROOT, 'VERSION');
  if (!fs.existsSync(versionFile)) return [];
  const text = fs.readFileSync(versionFile, 'utf8');
  const issues = [];
  // 取矩阵里第一行（即「当前」那一行）
  const rows = text.split('\n').filter((l) => /^\|\s*v?\d+\.\d+\.\d+\s*\|/.test(l.trim()));
  if (rows.length === 0) return issues;
  const cells = rows[0].split('|').map((s) => s.trim()).filter(Boolean);
  const [agint, minimum, testedRaw] = cells;
  // 2026-10-19：tested 列允许带括号注解（现状写作「0.2.1-rc.2（另于 0.2.0-rc.2 验证）」）。
  // 全等字符串比较会把「注解」当成版本的一部分 ⇒ 明明一致却恒报 drift。
  // ⛔ 假警报比没警报更坏：真漂移来时会被这条淹没。
  // 取法：剥掉括号注解 → 取首段 → 按逗号拆成多个已验证版本，命中任一即算对上。
  const testedCell = (testedRaw || '').replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '');
  const testedVersions = testedCell
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter((s) => /^\d/.test(s));
  if (testedVersions.length > 0 && !testedVersions.includes(runtimeVersion)) {
    const tested = testedCell.trim();
    issues.push({
      level: 'info',
      kind: 'version-drift',
      declared: tested,
      actual: runtimeVersion,
      message: `VERSION 矩阵说 AGINT ${agint} 在 dsh ${tested} 上测过，本机实际是 ${runtimeVersion}`,
      remedy: '实测通过后更新 VERSION 矩阵的 dsh tested 列；没测过就先跑 L1 真机冒烟',
    });
  }
  if (minimum && !/^\d/.test(minimum)) {
    issues.push({ level: 'info', kind: 'version-matrix-unparsed', message: `无法解析 minimum=${minimum}` });
  }
  if (minimum && /^\d/.test(minimum)) {
    // 用 semver 比而不是自己拆字符串：预发布后缀（-rc.N）拆开后 Number('rc') 是 NaN，
    // 而 NaN !== NaN 恒真，会让比较在走到后缀段时直接短路返回错误结果——既把
    // 「完全相等」判成不等（0.1.7-rc.1 vs 自身 → 1），也把「预发布低于正式版」
    // 判反（0.1.7-rc.1 vs 0.1.7 → 1，应为 -1），后者会漏报 below-minimum。
    let cmp;
    try {
      semver.parse(minimum);
      semver.parse(runtimeVersion);
      cmp = (a, b) => semver.compare(a, b);
    } catch {
      issues.push({
        level: 'info',
        kind: 'version-matrix-unparsed',
        message: `minimum=${minimum} 或本机版本 ${runtimeVersion} 不是合法 semver，跳过下限比对`,
      });
      return issues;
    }
    if (cmp(runtimeVersion, minimum) < 0) {
      issues.push({
        level: 'critical',
        kind: 'below-minimum',
        message: `本机 dsh ${runtimeVersion} 低于 AGINT 要求的 minimum ${minimum}`,
        remedy: '升级 dsh 或降级 AGINT',
      });
    }
  }
  return issues;
}

/** D 项：已知改名的旧包名是否还有残留。 */
function checkRenames(refs, installed) {
  const issues = [];
  for (const r of RENAMED) {
    const where = refs.get(r.from);
    if (!where) continue;
    // ⛔ 2026-12-07 修：`installed` 的键是**裸名**（`dsh-session`），旧实现拿 scoped 全名
    //   （`@deepseek-ai/dsh-session`）去查 ⇒ 恒判「本机已无此包」。实测 rc.5 装着
    //   dsh-session@0.2.2-rc.5，却被报成「该行必然解析失败」。
    //   后果：真改名来临时，处置建议指向错误方向（旧包其实还在）。
    const bare = r.from.replace(/^@deepseek-ai\//, '');
    const stillExists = installed.has(r.from) || installed.has(bare);
    // 只在注释里提到旧名 = 已适配的痕迹，不构成风险；真正写在 name: 值里才是活引用
    const level = where.critical.size > 0 ? 'critical' : 'info';
    issues.push({
      level,
      kind: 'renamed-package',
      package: r.from,
      successor: r.to,
      since: r.since,
      files: [...where.critical, ...where.info].slice(0, 6),
      message: `仍在引用旧包名 ${r.from}（${r.since} 起已改为 ${r.to}）`,
      remedy: r.why + (stillExists
        ? `；当前机器上旧包仍在（${bare}@${installed.get(bare) ?? installed.get(r.from) ?? '?'}），未来升级会消失`
        : '；本机已无此包 → 该行必然解析失败'),
    });
  }
  return issues;
}

/* ------------------------------------------------------------------ *
 * 2.4 E 项：profile bundle 存在性（2026-12-07 新增）
 * ------------------------------------------------------------------ *
 * 背景：dsh 0.2.2-rc.5 的升级指南说 `@deepseek-ai/dsh-personalized-recommendations`
 * 已被列入 `RETIRED_BUNDLES`，`dsh-app-boot` 加载 profile 时会把它从
 * `dsh.profile.bundles` 摘掉并**重写 package.json**。
 *
 * ⛔ 实测纠正（2026-12-07，本机 dsh 0.2.2-rc.5）：
 *   `RETIRED_BUNDLES` 是一个 **Set**，且此刻只有两个成员
 *   （`dsh-experimental-schedule-bundle` / `dsh-experimental-agent-team-profile`），
 *   **不含** `dsh-personalized-recommendations`；该包在 rc.5 的 dependencies 里、
 *   node_modules 里都在，profile 的 20 条 bundles 也全部可解析。
 *   ⇒ 「退役名单」必须**从宿主 import 取**，抄名单或照文档推断都会错。
 *
 * 判据分两级（遵守「新门禁上线第一天必须能全过：破坏性判 ERROR，其余 WARN」）：
 *   - critical：bundle 在 profile 位、宿主树、npm 顶层三处**都**找不到，且不在
 *     `RETIRED_BUNDLES` 里 ⇒ 启动时必然 `skipping profile bundle`，该通路消失。
 *   - info：bundle 在 `RETIRED_BUNDLES` 里 ⇒ 宿主会自动摘掉并改写 package.json，
 *     属设计行为，只提示「预期 profile 会被改写一次，不是数据损坏」。
 */
function loadRetiredBundles(dshDir) {
  // dshDir 形如 `<root>/node_modules/@deepseek-ai/dsh`：
  //   dirname 一次 = scope 目录 `@deepseek-ai`，直接 + 包名才是正确路径。
  // 2026-12-13 修：旧候选第 2 条拼成 `@deepseek-ai/@deepseek-ai/dsh-official-bundles`
  // （多一层 scope），而第 1 条在 npm 平铺布局下不存在（dsh 包内部没有 node_modules）
  // ⇒ 两条全空 ⇒ RETIRED_BUNDLES 恒读不到 ⇒ 退役包被判成 critical。
  const scopeDir = path.dirname(dshDir);
  const candidates = [
    path.join(scopeDir, 'dsh-official-bundles'),
    path.join(path.dirname(scopeDir), '@deepseek-ai', 'dsh-official-bundles'),
    path.join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-official-bundles'),
  ];
  for (const c of new Set(candidates)) {
    try {
      const mod = require(c);
      const set = mod?.RETIRED_BUNDLES;
      if (set instanceof Set) return { set, source: c };
      if (Array.isArray(set)) return { set: new Set(set), source: c };
    } catch { /* 试下一个 */ }
  }
  return { set: null, source: null };
}

/** 找 DSH_HOME 下的 profile：优先 env，其次 ~/.dsh（与 dshRootCandidates 同源推导）。 */
function profilePackageCandidates() {
  const out = [];
  const homeRoot = process.env.HOME || process.env.USERPROFILE || '';
  const dshHome = process.env.DSH_HOME || (homeRoot ? path.join(homeRoot, '.dsh') : '');
  if (!dshHome) return out;
  const profilesDir = path.join(dshHome, 'profiles');
  let names = [];
  try { names = fs.readdirSync(profilesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { return out; }
  for (const name of names) {
    if (name === 'node_modules') continue;
    out.push({ profile: name, file: path.join(profilesDir, name, 'package.json'), dir: path.join(profilesDir, name) });
  }
  return out;
}

/**
 * asar 内是否存在某个包。
 *
 * Electron 宿主把 dsh 运行时连同官方 bundle 打进 app.asar（`dsh/node_modules/...`），
 * 磁盘上没有对应目录。只查 profile 位 / 宿主树 / npm 顶层，会把这类包判成 missing。
 * 2026-12-13 `@deepseek-ai/dsh-desktop-host` 就是这样假红 —— 它在
 * `app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json`，文件齐全。
 */
const asarPackageCache = new Map();
function asarHasPackage(asarPath, pkgName) {
  if (typeof asarPath !== 'string' || asarPath === '') return false;
  let names = asarPackageCache.get(asarPath);
  if (names === undefined) {
    names = new Set();
    try {
      const fd = fs.openSync(asarPath, 'r');
      try {
        const head = Buffer.alloc(16);
        fs.readSync(fd, head, 0, 16, 0);
        const headerSize = head.readUInt32LE(12);
        const raw = Buffer.alloc(headerSize);
        fs.readSync(fd, raw, 0, headerSize, 16);
        const header = JSON.parse(raw.toString('utf8').replace(/\u0000+$/u, ''));
        const stack = [['', header]];
        while (stack.length > 0) {
          const [prefix, node] = stack.pop();
          for (const [name, child] of Object.entries(node.files ?? {})) {
            const at = prefix === '' ? name : `${prefix}/${name}`;
            if (child.files) {
              stack.push([at, child]);
              continue;
            }
            const hit = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/u.exec(at);
            if (hit) names.add(hit[1]);
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // 读不到 asar 就留空集；调用方按其它三处判定，不因此报红。
    }
    asarPackageCache.set(asarPath, names);
  }
  return names.has(pkgName);
}

function checkProfileBundles(dshDir, installed) {
  const issues = [];
  const profiles = profilePackageCandidates();
  if (profiles.length === 0) return issues; // 没有部署位可查：不假装查过

  const { set: retired, source: retiredSource } = loadRetiredBundles(dshDir);
  // 读不到名单就不做「退役」推定 —— 否则会把正常包判成退役、或把退役包判成 critical。
  const retiredKnown = retired !== null;

  for (const prof of profiles) {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(prof.file, 'utf8')); } catch { continue; }
    const bundles = pkg?.dsh?.profile?.bundles;
    if (!Array.isArray(bundles)) continue;

    for (const name of bundles) {
      if (typeof name !== 'string' || name === '') continue;
      // 2026-12-13 修两处（两个都让这条判据长期假红）：
      // ① `installed` 参数收进来却从没用过 —— 它已按宿主版本锚定，是最权威的包清单，
      //    漏用等于把「宿主/解析根里明明有这个包」判成 missing。
      // ② `inTop` 拼成了 `@deepseek-ai/@deepseek-ai/dsh-base`（多一层 scope）：
      //    dshDir 已是 `<root>/node_modules/@deepseek-ai/dsh`，再 dirname 一次才是 scope 目录，
      //    而 name 本身带 `@deepseek-ai/` 前缀，必须上溯两级到 node_modules。
      const bare = name.replace(/^@deepseek-ai\//, '');
      if (installed.has(name) || installed.has(bare)) continue;
      const inProfile = fs.existsSync(path.join(prof.dir, 'node_modules', name, 'package.json'));
      const inHostTree = fs.existsSync(path.join(dshDir, 'node_modules', name, 'package.json'));
      const inTop = fs.existsSync(
        path.join(path.dirname(path.dirname(dshDir)), name, 'package.json'));
      // ④ Electron 宿主专属位置：官方 bundle 打进 app.asar，磁盘上没有目录。
      const inAsar = asarHasPackage(hostAsar?.path, name);
      if (inProfile || inHostTree || inTop || inAsar) continue;

      if (retiredKnown && retired.has(name)) {
        issues.push({
          level: 'info',
          kind: 'profile-bundle-retired',
          profile: prof.profile,
          package: name,
          retiredSource,
          message: `profile「${prof.profile}」的 bundles 仍写着已退役的 ${name}；宿主加载时会把它摘掉并重写 package.json`,
          remedy: '不用手删（宿主会处理），但要预期 profiles/' + prof.profile + '/package.json 被改写一次 —— 那是设计行为，不是数据损坏',
        });
        continue;
      }
      issues.push({
        level: 'critical',
        kind: 'profile-bundle-missing',
        profile: prof.profile,
        package: name,
        retiredKnown,
        message: `profile「${prof.profile}」声明的 bundle ${name} 在 profile 位 / 宿主树 / npm 顶层三处都找不到`
          + (retiredKnown ? '，且不在 RETIRED_BUNDLES 里' : '（且读不到宿主的 RETIRED_BUNDLES，无法排除它是退役包）'),
        remedy: '装上该包（profile 位 npm i，或升到带它的宿主版本），或从 dsh.profile.bundles 里删掉这一行；'
          + '否则启动日志会出现 `skipping profile bundle`，该通路静默消失',
      });
    }
  }
  return issues;
}

/* ------------------------------------------------------------------ *
 * 2.5 宿主版本对照（消「假绿」）
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 3. 主流程
 * ------------------------------------------------------------------ */

const dsh = findDshRoot();
if (!dsh) {
  console.error('找不到 @deepseek-ai/dsh 安装位置。设置 DSH_ROOT=<dsh 包目录> 再跑。');
  process.exit(2);
}
const semver = loadSemver(dsh.dir);
if (!semver) {
  console.error('找不到 semver（应在 dsh 的 node_modules 里）。设置 DSH_ROOT 指向正确的 dsh 包目录。');
  process.exit(2);
}

const installed = installedPackages(dsh.dir);
const refs = scanReferences();

/* ------------------------------------------------------------------ *
 * 2.6 判据版本锚定真实宿主（2026-11-29）
 * ------------------------------------------------------------------ *
 * 旧实现把 `dsh.version`（仓内 node_modules 副本）同时当「判据版本」和
 * 「宿主版本」。副本由运维一次性铺、版本锁死，宿主 Electron 却在 nightly
 * 通道持续升级 ⇒ 宿主升到 0.2.2-rc.5、副本仍 0.2.1-rc.2 时，宿主版本哨兵
 * 报 critical：判据树落后于宿主，A/B/C 三项对真实宿主无效（假绿）。
 *
 * ⛔ 不能改哨兵去「容忍漂移」——那等于拆掉抓假绿的判据。
 *
 * 2026-12-15 更正：上面曾写「也不能为对齐版本去重装 306 个包」。实测不成立 ——
 * npm install 约 2 分钟即可把 kernel shim 的 @deepseek-ai/* 全量对齐到宿主版本。
 * 副本落后宿主的代价是静默故障：宿主 boot 的兼容性预检（prepareProfileEntries）
 * 逐行禁用钉旧版本的 preset 行，agint 挂载成功但模块数 0，界面无报错。
 * 所以「副本版本 == 宿主版本」是硬判据，见 checkRuntimeCopyVersion。
 *
 * 判据锚定**真实宿主**。宿主版本从 asar 的 dsh 运行时包读取
 * （resolveHostDshVersion，与 host-version.mjs 同源），副本版本只在
 * 扫描包名/peer 时作解析根。两者一致是常态；读不到宿主时哨兵会发
 * info「没查」，不会假装一致。
 */
const hostAsar = findHostAppAsar();
const hostRuntime = hostAsar ? resolveHostDshVersion(hostAsar.path) : null;
const judgedVersion = hostRuntime?.version ?? dsh.version;
const judgeSource = hostRuntime ? hostRuntime.source : '仓内副本（未找到宿主，判据回落）';

const issues = [
  ...checkDangling(refs, installed),
  ...checkPeerCompatibility(semver, judgedVersion, installed),
  ...checkManifestContract(semver, judgedVersion, dsh.dir),
  ...checkVersionDrift(judgedVersion, semver),
  ...checkRenames(refs, installed),
  // E 项：部署位 profile 的 bundle 是否真的可解析（2026-12-07）
  ...checkProfileBundles(dsh.dir, installed),
  // 宿主版本对照：判据已锚定宿主，此调用在桌面版恒一致；CLI 形态按形态分流
  ...checkHostVersion(judgedVersion),
  // 解析根副本对齐宿主（2026-12-15）：副本落后 ⇒ 宿主预检静默禁用 preset 行
  ...checkRuntimeCopyVersion(dsh.version, hostRuntime?.version),
];

const critical = issues.filter((i) => i.level === 'critical');
const info = issues.filter((i) => i.level === 'info');

const report = {
  dshRoot: dsh.dir,
  // 判据版本（锚定宿主）。dshVersion 保留此键名：下游 / 测试读它做版本判据，
  // 现在它返回宿主版本而非仓内副本版本，正是修复点。
  dshVersion: judgedVersion,
  judgeSource,
  copyVersion: dsh.version,   // 仓内副本版本，仅作诊断，不参与判定
  installedDshPackages: installed.size,
  referencedDshPackages: refs.size,
  critical: critical.length,
  info: info.length,
  issues,
};

if (AS_JSON) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`dsh 判据版本 ${judgedVersion}（来源 ${judgeSource}）`);
  console.log(`仓内副本版本 ${dsh.version}  @ ${dsh.dir}（仅供解析包名，不参与版本判定）`);
  console.log(`本机已装 @deepseek-ai/* : ${installed.size} 个 | AGINT 引用 : ${refs.size} 个`);
  console.log('');
  if (issues.length === 0) {
    console.log('✅ 静态契约检查通过：无悬挂包名、无 peer 不兼容、无版本漂移、无改名残留');
  } else {
    for (const [label, list] of [['🔴 CRITICAL', critical], ['🔵 INFO', info]]) {
      if (list.length === 0) continue;
      console.log(`${label} (${list.length})`);
      for (const i of list) {
        console.log(`  - [${i.kind}] ${i.message}`);
        if (i.files?.length) console.log(`      位置: ${i.files.join(', ')}`);
        if (i.remedy) console.log(`      处置: ${i.remedy}`);
      }
      console.log('');
    }
  }
}

const failed = critical.length > 0 || (STRICT && info.length > 0);
process.exit(failed ? 1 : 0);
