#!/usr/bin/env node
/**
 * check-wiring.mjs —— AGINT 接线完整性门禁（L0 静态 + 生产数据对账）
 *
 * 起源：K63「影子发布空壳识别法」+ 文档 §「通用教训」里点名要自动化的那个检查。
 * 之前每次盘点都是人肉 grep，结论写进文档后立刻开始腐坏（09-20 记的 3 个空壳服务，
 * 到 09-24 已经有 2 个被处理过，文档却还写着未处理）。
 *
 * 三查：
 *   A. 空壳服务  —— ctx.provide('agint.*') 注册了，但生产目录里没人 ctx.get 它
 *   A2. 死方法   —— 命名空间有人取（伞键），但方法名在生产代码里从未以调用形态出现
 *                   （2026-10-31 立；抓「以为通电实际没人跑」那一半 —— 见该段注释）
 *   B. 孤儿主题  —— 有订阅方、无发布方（或反之），且生产数据为 0
 *   C. 生产对账  —— 读真实事件存储，按 topic 计数，揭穿「代码有了但从未通电」
 *
 * 另有一查专门堵**上面三查共同的结构性盲区**：
 *   E'. 总线零感知 —— 已挂载、提供跨插件服务，却对事件总线毫无察觉的插件
 *
 * ⚠️ 判定边界（别过度归因）：
 *   - 生产调用点剔除 /test/ 与 eval/scenarios/ —— 测试自己调自己不算接线
 *   - 「有人喊」≠「有人应」：本脚本只证明调用点存在，不证明调用真跑到了（K64 教训）
 *   - 生产数据为 0 但接线完整 = 尚未触发，不是缺口（会标 NOT_YET_FIRED 而非 FAIL）
 *
 * 用法：
 *   node bin/check-wiring.mjs              人读输出
 *   node bin/check-wiring.mjs --json       CI 消费
 *   node bin/check-wiring.mjs --strict     NOT_YET_FIRED 也算失败
 *   node bin/check-wiring.mjs --static-only  静态模式：跳过查 E / 查 H（部署位相关）
 *                                            保留 A/B/C/D/F/G/I（设计 §5.2.2）
 *   node bin/check-wiring.mjs --update-baseline  更新查 A2 的 DEAD_METHOD 基线
 *                                            （唯一放行口：把当前死方法登记为「已认账」）
 *
 * 退出码：0 = 无缺口 / 1 = 有缺口 / 2 = 脚本自身出错
 */
import { readFileSync, readdirSync, statSync, existsSync, writeSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { looksLikeFileName } from './lib/service-key.mjs';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const BUS_STORAGE = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'storages', 'agint_event_bus.json')
  : join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'storages', 'agint_event_bus.json');

const EXEMPTIONS_FILE = join(REPO_ROOT, 'docs', 'wiring-exemptions.json');

const argv = process.argv.slice(2);
const AS_JSON = argv.includes('--json');
const STRICT = argv.includes('--strict');
// Phase 0 交付物（设计 §5.2.2）：静态模式跳过**部署位相关**的查 E / 查 H。
//   查 E（bundle 位 vs 镜像位）与查 H（仓库 ↔ 部署位）都需要 $DSH_HOME 真实存在，
//   在 CI / 未部署环境里它们要么恒空（existsSync 守卫直接短路），要么拿不到
//   部署位 —— 报出来的"一致"是**假绿**。静态模式下显式跳过并标注，
//   而不是让它静静地什么都不查。
//   查 I 依赖 E/H 产出的漂移集合，静态模式下集合为空 ⇒ 自然零成本跳过。
const STATIC_ONLY = argv.includes('--static-only');

/** 读豁免清单。⛔ 清单文件缺失 = 门禁失去治理入口，直接报错而不是静默放行。 */
let exemp = { shellServices: [], topics: [], domains: [] };
try {
  exemp = JSON.parse(readFileSync(EXEMPTIONS_FILE, 'utf8'));
} catch (e) {
  console.error(`[check-wiring] 读不到豁免清单 ${EXEMPTIONS_FILE}: ${e?.message || e}`);
  process.exit(2);
}
const exempTopic = new Map((exemp.topics || []).map((t) => [t.topic, t]));
const exempDomain = new Map((exemp.domains || []).map((d) => [d.domain, d]));
const exempService = new Map((exemp.shellServices || []).map((s) => [s.name, s]));
/** 冒牌服务名：看着像 agint.* 服务，其实是配置键之类。查 F 里要排除。 */
const exempNonService = new Set((exemp.nonServiceNames || []).map((x) => x.name));

const TOPIC_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*){1,3}$/;

/** 生产目录判定：排除测试、eval 驱动、备份、node_modules */
function isProdPath(rel) {
  const p = rel.split(sep).join('/');
  if (p.includes('/node_modules/')) return false;
  if (p.includes('/test/') || p.endsWith('.test.mjs') || p.endsWith('.test.js')) return false;
  if (p.includes('/eval/scenarios/')) return false;
  if (p.includes('/.agint-backups/') || p.includes('/fixtures/')) return false;
  return true;
}

/** 递归收集 .js/.mjs 文件 */
function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.(m?js|ts)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** 剔除注释行（K76 同源坑：注释里的包名会造误报） */
function stripComments(src) {
  return src
    .split('\n')
    .map((l) => {
      const t = l.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return '';
      return l;
    })
    .join('\n');
}

const allFiles = walk(join(REPO_ROOT, 'plugins')).map((f) => ({
  abs: f,
  rel: relative(REPO_ROOT, f),
}));

// ─────────────────────────── 查 A：空壳服务 ───────────────────────────
const provided = new Map(); // name -> [{file,line}]
const consumed = new Map(); // name -> [{file,line}]
const prodSources = []; // 查 A2 用：生产文件全文（已 stripComments）

for (const { abs, rel } of allFiles) {
  // ⛔ provide 侧也必须过滤生产路径（2026-10-04 补）。
  //
  // 原来只对**消费侧**调 isProdPath，于是「提供侧」把 test/ 与 fixtures/ 里的
  // 夹具代码也当成真注册：family-panel 新增扫描器夹具后，check-wiring 一次冒出
  // 13 条 SHELL_SERVICE(agint.shell.svc / agint.dup.top / agint.inner.svc …)，
  // 而基线只有 1 条 —— 全是夹具噪音，不是家族退化。
  //
  // 为什么以前没炸：family-panel 的旧夹具（test/fixtures/v2-home/…）里没有
  // ctx.provide，提供侧一直没被污染。判据一放宽就暴露了。
  // 夹具里的 provide 恰恰最该被排除：它测的是扫描器，不是插件。
  if (!isProdPath(rel)) continue;
  let src;
  try {
    src = readFileSync(abs, 'utf8');
  } catch {
    continue;
  }
  const code = stripComments(src);
  const lines = code.split('\n');

  lines.forEach((line, i) => {
    // 本行是不是「取不到就走默认值」的可选注入（含 ?? 兜底）—— 是则不算断链
    const HAS_FALLBACK = /\?\?/.test(line);
    // 注册：ctx.provide('agint.xxx', ...)
    for (const m of line.matchAll(/ctx\.provide\(\s*['"`](agint\.[a-zA-Z0-9_.:-]+)['"`]/g)) {
      if (!provided.has(m[1])) provided.set(m[1], []);
      provided.get(m[1]).push({ file: rel, line: i + 1 });
    }
    // 消费形态 1：ctx.get('agint.xxx') / ctx.get?.('agint.xxx')
    for (const m of line.matchAll(/ctx\.get\??\(\s*['"`](agint\.[a-zA-Z0-9_.:-]+)['"`]/g)) {
      addConsumed(m[1], rel, i + 1, 'get', HAS_FALLBACK);
    }
    // 消费形态 2：方括号访问 ctx['agint.mutator.stats']（tools.js 里的主流写法）
    for (const m of line.matchAll(/ctx(?:\[|\?\.\s*)\[?\s*['"`](agint\.[a-zA-Z0-9_.:-]+)['"`]\s*\]/g)) {
      addConsumed(m[1], rel, i + 1, 'bracket', HAS_FALLBACK);
    }
    // 消费形态 3：cordis inject 声明 —— `inject = ['tools', 'agint.curator']`
    for (const m of line.matchAll(/['"`](agint\.[a-zA-Z0-9_.:-]+)['"`]/g)) {
      if (/inject/.test(line) && !looksLikeFileName(m[1])) addConsumed(m[1], rel, i + 1, 'inject', HAS_FALLBACK);
    }
    // 消费形态 4：任意字符串字面量出现在生产代码里（弱证据，仅用于排除"完全没人提"）
    // ⛔ 文件名不是服务键：`join(home,'storages','agint.json')` 里的 'agint.json'
    //    曾让查 F 报 MISSING agint.json（2026-12-06 修）。判据在 bin/lib/service-key.mjs。
    for (const m of line.matchAll(/['"`](agint\.[a-zA-Z0-9_.:-]+)['"`]/g)) {
      if (isProdPath(rel) && !looksLikeFileName(m[1])) addConsumed(m[1], rel, i + 1, 'literal', HAS_FALLBACK);
    }
  });

  // inject 数组可能跨多行：`const inject = [\n  'storageDomain',\n  'agint.curator',\n];`
  const injectBlock = code.match(/inject\s*(?::\s*)?=?\s*\[([\s\S]{0,400}?)\]/);
  if (injectBlock) {
    for (const m of injectBlock[1].matchAll(/['"`](agint\.[a-zA-Z0-9_.:-]+)['"`]/g)) {
      if (looksLikeFileName(m[1])) continue;
      addConsumed(m[1], rel, 0, 'inject', false);
    }
  }
  // 查 A2 用：生产代码全文缓存（已 stripComments）。查 A 循环里顺手留一份，
  // 避免第二次遍历磁盘 —— 也保证「判死用的文本」与「判消费用的文本」是同一份。
  prodSources.push({ rel, code });
}

function addConsumed(name, file, line, via, hasFallback = false) {
  if (!consumed.has(name)) consumed.set(name, []);
  const list = consumed.get(name);
  // 同一处若已有记录，保留「无兜底」的那条（无兜底 = 更硬的证据）
  const prev = list.find((c) => c.file === file && c.line === line && c.via === via);
  if (prev) {
    if (!hasFallback) prev.hasFallback = false;
    return;
  }
  list.push({ file, line, via, hasFallback, name });
}

/**
 * 判定某服务是否有生产消费点。
 * 证据强度分两级（避免「命名空间拿到了」被当成「方法真被调」）：
 *   DIRECT         —— 精确名字被 ctx.get/inject 引用
 *   NAMESPACE_ONLY —— 只拿到父命名空间（如注入 'agint.mutator' 后调 .propose()）
 *                     静态分析到此为止：无法确证子键被访问，标为弱证据，不判 FAIL
 */
function evidenceOf(name) {
  const all = consumed.get(name) || [];
  const strong = all.filter((c) => isProdPath(c.file) && c.via !== 'literal');
  if (strong.length) return { level: 'DIRECT', calls: strong };
  const parts = name.split('.');
  for (let i = parts.length - 1; i > 1; i--) {
    const ns = parts.slice(0, i).join('.');
    const nsCalls = (consumed.get(ns) || []).filter((c) => isProdPath(c.file) && c.via !== 'literal');
    if (nsCalls.length) return { level: 'NAMESPACE_ONLY', calls: nsCalls, via: ns };
  }
  const mentioned = all.filter((c) => isProdPath(c.file) && c.via === 'literal');
  if (mentioned.length) return { level: 'MENTIONED', calls: mentioned };
  return { level: 'NONE', calls: [] };
}

const shellServices = [];
const weakServices = [];
for (const [name, regs] of [...provided].sort()) {
  const ev = evidenceOf(name);
  const testOnly = (consumed.get(name) || []).filter((c) => !isProdPath(c.file));
  if (ev.level === 'NONE') shellServices.push({ name, registeredAt: regs, testOnlyCallers: testOnly });
  else weakServices.push({ name, registeredAt: regs, evidence: ev, level: ev.level });
}

// ─────────────────────── 查 A2：DEAD_METHOD（命名空间在，方法从没被碰）───────────
/**
 * 为什么需要这一查（2026-10-31 立，源自 mutator.commit 取证）：
 *
 *   查 A 只能判到「这个名字从没被 ctx.get / inject 提起」。但一个服务一旦被
 *   **伞键**覆盖 —— driver 写 `ctx.get('agint.mutator')` 后调 `.propose()` ——
 *   同命名空间下**所有**子键都被判成 `NAMESPACE_ONLY`（弱证据），而
 *   `evidenceOf()` 明确「不判 FAIL」。于是：
 *
 *     · `agint.mutator` 命名空间 17 个服务里只有 3 条真 DIRECT；
 *     · `agint.mutator.commit` 生产零调用三个月（driver 走自己的 commitToRepo），
 *       commits 表靠另一条记账入口撑着，门禁一路全绿；
 *     · 真正在跑的方法与从没被碰过的方法，在报告里长得一模一样。
 *
 *   ⇒ 「每加一个新子系统，以为通电实际没人跑的面积 +1」不是有人偷懒，
 *     是判据在命名空间这一层**主动放弃了**。本查就是补上这一层。
 *
 * 判据（方向明确、宁漏勿错）：服务末段方法名必须在**生产代码**里以属性访问形态
 *   出现过 —— `.commit(` / `.commit?.` / `['commit']`。一次都没出现 ⇒ DEAD_METHOD。
 *   ⛔ 它是「有引用」的**下界**：证明不了真被调用（K64：有人喊≠有人应），
 *      但能精确抓出「整块从没被碰过」—— 那正是查 A 看不见的那一半。
 *      只在**零出现**时判死，避免把动态取用的活方法误判成尸体。
 *
 * 基线（docs/wiring-baseline.json）：存量死方法进基线、标 DEBT、不阻断；
 *   **新增即 FAIL**。没有基线，第一次上线会一次冒出几十条，人就会把这条查静音 ——
 *   等于没写。`--update-baseline` 是唯一放行口（= 承认这些死方法暂时留着）。
 */
const BASELINE_FILE = join(REPO_ROOT, 'docs', 'wiring-baseline.json');
const UPDATE_BASELINE = argv.includes('--update-baseline');
let deadBaseline = {};
try {
  deadBaseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))?.deadMethods ?? {};
} catch {
  // 允许缺失：首次生成前按空基线处理（此时所有存量死方法都算新增，正是要暴露的）
  deadBaseline = {};
}

// ── 非生产消费面（2026-12-13 补）────────────────────────────────────────
// 查 A2 原判据只认 `.method(` 形态，且只在 plugins/*/lib（生产路径）里找。
// 但 AGINT 的服务是**平铺 key**（ctx.provide('agint.mutator.commit')），
// 真实消费方常在别处：eval 驱动用 env.services['全名'](…)、场景清单写
// "service": "全名"、manifest 的 spec.cordis.services 声明、面板资产注释与
// 插件自带 test 的 services['全名'] 断言。把这些一律判成「死方法」是口径错，
// 不是接线缺口 —— 删掉平铺 provide 会直接打断 eval 场景（K143 同族）。
// 分层口径：在这些面上以**全名**出现 ⇒ 记 serviceFacet（报告里可见），
// 不计入 DEAD_METHOD；一处都没有 ⇒ 仍是真死服务，按原逻辑进基线 / FAIL。
// ⛔ 不复用 walk()：它只收 js/ts/mjs，会漏掉 eval 场景清单与 manifest.json。
function walkFacet(dir, out = []) {
  let es;
  try { es = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of es) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walkFacet(p, out);
    else if (/\.(m?js|json|html|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}
const facetSources = [];
function addFacetSource(abs) {
  const rel = relative(REPO_ROOT, abs);
  const p = rel.split(sep).join('/');
  if (p.includes('/node_modules/')) return;
  let code;
  try { code = stripComments(readFileSync(abs, 'utf8')); } catch { return; }
  facetSources.push({ rel, code });
}
// eval 全目录算 facet（驱动 + 场景清单），plugins 只收测试 / manifest / 面板资产。
for (const abs of walkFacet(join(REPO_ROOT, 'eval'))) addFacetSource(abs);
for (const abs of walkFacet(join(REPO_ROOT, 'plugins'))) {
  const p = relative(REPO_ROOT, abs).split(sep).join('/');
  if (!p.includes('/test/') && !/\.test\.(m?js)$/.test(p)
    && !p.endsWith('manifest.json') && !p.includes('/assets/')) continue;
  addFacetSource(abs);
}

function facetOf(fullName) {
  const q = new RegExp(`['"\`]${fullName.replace(/\./g, '\\.')}['"\`]`);
  const hits = facetSources.filter((f) => q.test(f.code));
  if (!hits.length) return null;
  const kinds = new Set(hits.map((f) => {
    const p = f.rel.split(sep).join('/');
    if (p.startsWith('eval/')) return 'eval';
    if (p.endsWith('manifest.json')) return 'manifest';
    if (p.includes('/assets/')) return 'panel';
    return 'test';
  }));
  return { facets: [...kinds].sort(), files: hits.slice(0, 3).map((f) => f.rel) };
}
const serviceFacets = [];
const deadMethods = [];
for (const s of weakServices) {
  if (s.level !== 'NAMESPACE_ONLY') continue;
  const method = s.name.split('.').pop();
  // 内部探针键（`_diagnosisCompletedObservationCount` 之类）不是对外方法，不适用
  if (!method || method.startsWith('_')) continue;
  // 判据是**调用形态**，不是「名字出现过」：
  //   `.commit(` / `.commit?.(` / `['commit'](`
  // ⛔ 为什么不能只判「出现」：`typeof mutator.commit?.get === 'function'` 这种**存在性探测**
  //   会让一个死方法看起来像活的 —— 生产里边恰好有一处，而 commit.get 根本不存在
  //   （population/lib/index.js:369，静默 no-op）。探测 = 「想知道有没有」，不是「用了」。
  // ⛔ 正则里可选链是 `\??\.?`（问号**可选**）。写成 `\?\.?` 会变成「必须有个问号」——
  //   第一版就这么错了：真调用 `mutator.propose(` 全部漏判，把 4 个活方法当成尸体。
  const re = new RegExp(
    `(?:\\.${method}\\s*\\??\\.?\\s*\\(|\\[\\s*['"\`]${method}['"\`]\\s*\\]\\s*\\()`,
  );
  const hit = prodSources.find((f) => re.test(f.code));
  if (hit) continue; // 生产 lib 里有调用形态 ⇒ 活
  const facet = facetOf(s.name);
  if (facet) { serviceFacets.push({ name: s.name, ...facet }); continue; }
  deadMethods.push({ name: s.name, method, registeredAt: s.registeredAt });
}
let deadAdded = deadMethods.filter((d) => !deadBaseline[d.name]);
let deadKnown = deadMethods.filter((d) => deadBaseline[d.name]);
const deadStale = Object.keys(deadBaseline).filter((n) => !deadMethods.some((d) => d.name === n));

if (UPDATE_BASELINE) {
  const next = {
    $comment:
      'check-wiring 查 A2 的 DEAD_METHOD 基线：ctx.provide 了、命名空间有人取、但服务全名'
      + '在生产 lib 里既无调用形态，也不在 eval/test/manifest/panel 消费面出现。'
      + '这里只放「已知且已认账」的存量；新增条目会让门禁 FAIL。'
      + '删条目（或方法复活）会自动进 stale 提示 —— 请顺手更新，别让基线变成尸体登记簿。',
    updatedAt: new Date().toISOString(),
    deadMethods: Object.fromEntries(
      deadMethods.map((d) => [d.name, { since: deadBaseline[d.name]?.since ?? new Date().toISOString().slice(0, 10), registeredAt: d.registeredAt.map((r) => `${r.file}:${r.line}`) }]),
    ),
  };
  writeFileSync(BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  console.log(`[check-wiring] 基线已更新：${BASELINE_FILE}（${deadMethods.length} 条 DEAD_METHOD）`);
  // 更新后本次按「全部已认账」计：放行口只放这一次，下一次跑再新增就照旧 FAIL。
  deadBaseline = next.deadMethods;
  deadAdded = [];
  deadKnown = deadMethods;
}

// ─────────────────────────── 查 B：主题发布/订阅 ───────────────────────────
const publishers = new Map(); // topic -> [{file,line}]
const subscribers = new Map(); // topic -> [{file,line}]

for (const { abs, rel } of allFiles) {
  let src;
  try {
    src = readFileSync(abs, 'utf8');
  } catch {
    continue;
  }
  const code = stripComments(src);
  const lines = code.split('\n');

  lines.forEach((line, i) => {
    // 订阅形态 1（强）：SubscriptionSchema 的复数 topics —— `topics: ['a', 'b']`
    for (const m of line.matchAll(/topics:\s*\[([^\]]*)\]/g)) {
      for (const t of m[1].matchAll(/['"`]([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3})['"`]/g)) {
        if (!TOPIC_RE.test(t[1])) continue;
        if (!subscribers.has(t[1])) subscribers.set(t[1], []);
        subscribers.get(t[1]).push({ file: rel, line: i + 1, via: 'topics-array' });
      }
    }
    // 订阅形态 2：subscribe(...) 调用附近（跨行配置表，窗口 15 行）
    //   ⚠️ 窗口内只认 `topic:` / `topics:` 键后的字符串 —— 全抓会把 inject 的服务名
    //      （如 'agint.evolution'）误当 topic，制造假缺口。
    if (/subscribe\s*\(/.test(line)) {
      const chunk = lines.slice(i, i + 15).join('\n');
      for (const m of chunk.matchAll(/topics?:\s*['"`\[]?\s*['"`]?([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3})['"`]/g)) {
        if (!TOPIC_RE.test(m[1])) continue;
        if (!subscribers.has(m[1])) subscribers.set(m[1], []);
        subscribers.get(m[1]).push({ file: rel, line: i + 1, via: 'subscribe-call' });
      }
    }
    // 发布 / 订阅二分：单数 `topic: 'x'` —— 以 **payload 是否存在** 为准
    //   EventEnvelope 必有 payload；订阅配置表（如 trajectory 的 {topic,source,role}）没有。
    const pubMatch = line.match(/topic:\s*['"`]([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3})['"`]/);
    if (pubMatch && TOPIC_RE.test(pubMatch[1])) {
      const chunk = lines.slice(i, i + 5).join('\n');
      const isEnvelope = /\bpayload\b|correlationId/.test(chunk);
      const bucket = isEnvelope ? publishers : subscribers;
      if (!bucket.has(pubMatch[1])) bucket.set(pubMatch[1], []);
      bucket.get(pubMatch[1]).push({ file: rel, line: i + 1, via: isEnvelope ? 'envelope' : 'topic-only' });
    }
  });
}

// ─────────────────────────── 查 C：生产数据对账 ───────────────────────────
let prodCounts = null;
let prodTotal = 0;
let prodDead = 0;
let prodError = null;
try {
  if (!existsSync(BUS_STORAGE)) throw new Error(`not found: ${BUS_STORAGE}`);
  const raw = JSON.parse(readFileSync(BUS_STORAGE, 'utf8'));
  // 存储形态：{ unit, global, tables: { events: { <uuid>: { envelope: { topic, ... } } }, deadletter: {...} } }
  const eventsTbl = raw?.tables?.events ?? raw?.events ?? raw;
  const rows = Array.isArray(eventsTbl) ? eventsTbl : Object.values(eventsTbl ?? {});
  prodCounts = new Map();
  for (const r of rows) {
    const t = r?.envelope?.topic ?? r?.topic;
    if (typeof t !== 'string') continue;
    prodTotal++;
    prodCounts.set(t, (prodCounts.get(t) || 0) + 1);
  }
  prodDead = (raw?.tables?.deadletter ? Object.keys(raw.tables.deadletter).length : 0);
} catch (e) {
  prodError = e?.message || String(e);
}

const allTopics = new Set([...publishers.keys(), ...subscribers.keys(), ...(prodCounts?.keys() ?? [])]);
const topicRows = [];
for (const t of [...allTopics].sort()) {
  const pubs = (publishers.get(t) || []).filter((p) => isProdPath(p.file));
  const subs = (subscribers.get(t) || []).filter((s) => isProdPath(s.file));
  const n = prodCounts ? (prodCounts.get(t) || 0) : null;
  let verdict;
  // ⚠️ 生产数据是「有没有人真在发」的最高判据，高于静态扫描：
  //    静态找不到发布方但生产有 N 条 ⇒ 发布方是动态构造（模板串/变量），不是缺口。
  if (pubs.length === 0 && subs.length > 0) verdict = n > 0 ? 'PUBLISHER_DYNAMIC' : 'ORPHAN_TOPIC';
  else if (pubs.length > 0 && subs.length === 0) verdict = n > 0 ? 'NO_SUBSCRIBER' : 'NOT_YET_FIRED';
  else if (pubs.length === 0 && subs.length === 0) verdict = n > 0 ? 'PUBLISHER_DYNAMIC' : 'DATA_ONLY';
  else if (n === 0) verdict = 'NOT_YET_FIRED';
  else verdict = 'OK';
  const ex = exempTopic.get(t);
  topicRows.push({
    topic: t,
    publishers: pubs,
    subscribers: subs,
    prodCount: n,
    verdict: ex ? 'EXEMPTED' : verdict,
    rawVerdict: verdict,
    exemption: ex || null,
  });
}

// ─────────────── 查 D：存储域通电（挂载了但从没写过 = 从未真正运行） ───────────────
// 判据：插件用 defineDomain({ name: 'agint_xxx' }) 声明了独占存储域，
//       但 $DSH_HOME/storages/ 里连 agint_xxx.json 都没有 —— 说明这个插件挂上后
//       一次都没被真正调用过（存储域是「首次写」才落盘的）。
//       ⚠️ 与「挂载了 ≠ 跑过」同族，但这是**外部可观测**的那一条：
//       不需要进宿主进程，看磁盘就知道。
const STORAGE_DIR = BUS_STORAGE.slice(0, BUS_STORAGE.lastIndexOf(sep));
const domains = new Map(); // domain -> {plugin, file, line}
for (const { abs, rel } of allFiles) {
  // ⛔ 2026-09-29 修误报：必须与查 F 一样只扫生产路径。
  // 查 D 的正则 `name: 'agint_xxx'` 只认字面量、不认上下文，测试里造的假对象
  // 属性会同样命中。实例：plugins/agint-skill-autocreate/test/tool-addition.test.mjs:72
  // 的 `{ name: 'agint_skill_x' }` 是「验证工具列表 append-only」的测试假数据，
  // 不是 defineDomain 声明，却被报成「存储域从未通电」。
  // 反向确认：已通电的 16 个域 + agint_curriculum 全部声明在 lib/*.js（生产路径），
  // 过滤 test/ 后无一漏网。
  if (!isProdPath(rel)) continue;
  let src;
  try {
    src = readFileSync(abs, 'utf8');
  } catch {
    continue;
  }
  // ⛔ 2026-12-13 修误报：只认 defineDomain({ ... }) 声明块里的 name:。
  // 原判据「任意行出现 name: 'agint_xxx'」把 tools.register(defineTool({
  // name: 'agint_update_apply' })) 里的**工具名**当成独占存储域名，报出两个
  // 根本不存在的「从未通电域」。生产 agint_tool_stats.jsonl 里这两个工具已有
  // 真实调用行（status 多次、apply 3 次 dryRun），所以这是纯误报，不是没跑过。
  // 窗口取 20 行：声明块的 name: 都在头几行，且行级窗口不会像括号配对那样越界（K132）。
  let declWindow = 0;
  stripComments(src)
    .split('\n')
    .forEach((line, i) => {
      if (/(?:const|export\s+const)\s+\w+\s*=\s*defineDomain\s*\(/.test(line)) declWindow = 20;
      if (declWindow === 0) return;
      declWindow -= 1;
      const m = line.match(/name:\s*['"`](agint_[a-z0-9_]+)['"`]/);
      if (!m) return;
      const plugin = rel.split(sep)[1] || rel;
      if (!domains.has(m[1])) domains.set(m[1], { plugin, file: rel, line: i + 1 });
    });
}

const energized = [];
const neverEnergized = [];
for (const [dom, info] of [...domains].sort()) {
  const f = join(STORAGE_DIR, `${dom}.json`);
  const size = existsSync(f) ? statSync(f).size : null;
  const ex = exempDomain.get(dom) || null;
  (size === null ? neverEnergized : energized).push({ domain: dom, ...info, size, exemption: ex });
}
const deadReal = neverEnergized.filter((d) => !d.exemption);
const deadExempt = neverEnergized.filter((d) => d.exemption);

// ──────── 查 E'：总线零感知（已挂载 + 提供跨插件服务，却从不碰事件总线）────────
// ⭐ 这一查专门堵**上面所有查法共同的结构性盲区**。
//
// 查 B/C 以 **topic 字符串**为索引：从订阅注册与 publish 调用点两侧收集 topic，
// 再与生产存储对账。于是「一个该发事件、却连主题名都没声明过的插件」
// **一行输出都不会有** —— 无论它该不该存在。
// 2026-10-09 人工盘点据此漏掉了 5 个插件（rules / restart / quality-contract /
// abtest / wiki），而门禁当时报的是 PASS。出处：
// proposals/agint-eventbus-unwired-plugins-20261009.md
//
// 判据（三条同时成立才算缺口）：
//   ① cordis.patch.yml 已挂载
//   ② ctx.provide('agint.*') —— 它提供跨插件服务，别人**可以**消费它
//   ③ lib/ 生产路径里 eventBus 引用数 = 0 —— 它对总线**毫无察觉**
// ⇒ UNWIRED（硬缺口）。不 provide 任何 agint.* 服务的纯工具插件不适用本查。
//
// ⚠️ 为什么按**入口路径**解析插件目录、而不是按 `- id:` 的名字：
//   id 与目录名不是一回事。实测 agint-quality-contract 的 id 是它，
//   真实源码却在 plugins/agint-quality/agint-quality-contract/（v0.6.3 剥离后的残留壳
//   plugins/agint-quality-contract/ 只剩 node_modules）。按 id 拼目录会指向空壳，
//   把「没接线」误判成「插件不存在」—— 本查第一版就踩了，已钉死在测试里。
const PATCH_YML = join(REPO_ROOT, 'cordis.patch.yml');
const exempPlugin = new Map((exemp.plugins || []).map((p) => [p.plugin, p]));
const mountedPlugins = [];
let patchError = null;
try {
  const yml = readFileSync(PATCH_YML, 'utf8');
  // 一条插件声明 = `- id: <id>` 紧跟 `name: <入口路径>`。容忍注释行与引号差异。
  for (const m of yml.matchAll(/-\s*id:\s*['"]?([\w.-]+)['"]?[ \t]*\r?\n[ \t]*name:\s*['"]?([^\s'"]+)['"]?/g)) {
    mountedPlugins.push({ id: m[1], entry: m[2] });
  }
} catch (e) {
  patchError = e?.message || String(e);
}

/** 该插件提供的 agint.* 服务名集合（按目录前缀匹配，兼容嵌套目录） */
function servicesOf(dirRel) {
  const out = new Set();
  for (const [name, sites] of provided) {
    if (sites.some((s) => s.file === dirRel || s.file.startsWith(dirRel + sep))) out.add(name);
  }
  return out;
}

const busBlind = []; // UNWIRED：挂了、服务也提供，却对总线毫无察觉
const busAware = []; // 已有 eventBus 引用的挂载插件
const noService = []; // 不 provide agint.* 服务的纯工具插件 —— 本查不适用
const mountMissing = []; // 挂载声明的入口在仓库里找不到

for (const { id, entry } of mountedPlugins) {
  // 入口 ./plugins/<...>/lib/index.js ⇒ 插件目录 = 上溯两级（lib → 插件根）
  const abs = join(REPO_ROOT, entry.replace(/^\.\//, ''));
  const dirAbs = dirname(dirname(abs));
  const dirRel = relative(REPO_ROOT, dirAbs);

  if (!existsSync(dirAbs)) {
    mountMissing.push({ plugin: id, entry });
    continue;
  }
  const services = servicesOf(dirRel);
  if (services.size === 0) {
    noService.push({ plugin: id });
    continue;
  }

  // eventBus 引用数：只扫 lib/ 下的**生产路径**，与查 A/D/F 同一口径
  let refs = 0;
  for (const f of walk(join(dirAbs, 'lib'))) {
    const relF = relative(REPO_ROOT, f);
    if (!isProdPath(relF)) continue;
    let src;
    try {
      src = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const hits = stripComments(src).match(/eventBus/g);
    if (hits) refs += hits.length;
  }

  const ex = exempPlugin.get(id) || null;
  const row = { plugin: id, dir: dirRel, services: [...services].sort(), busRefs: refs, exemption: ex };
  if (refs > 0) busAware.push(row);
  else if (ex) busBlind.push({ ...row, verdict: 'EXEMPTED' });
  else busBlind.push({ ...row, verdict: 'UNWIRED' });
}
const unwiredReal = busBlind.filter((p) => p.verdict === 'UNWIRED');
const unwiredExempt = busBlind.filter((p) => p.verdict === 'EXEMPTED');

// ───────── 查 F：命名空间错配（取了「没注册过的名字」= 恒 undefined） ─────────
// ⭐⭐⭐ 本仓最隐蔽的一类断链，机制见 plugins/agint-curriculum/lib/index.js:121-124：
//   cordis 的 service store 是**扁平的**（按确切键名查），
//   所以 ctx.provide('agint.mutator.propose') 之后，
//   ctx.get('agint.mutator') 恒为 undefined —— 不会报错，只会软降级。
// 于是出现一种「代码对、运行错」的状态：调用点写得很正常，
//   拿到的永远是 null，走 degrade/skipped 分支，日志里连一条 error 都没有。
const missingServices = [];
for (const [name, calls] of [...consumed].sort()) {
  if (!name.startsWith('agint.')) continue; // 宿主内建（storageDomain/tools 等）不在本仓注册
  if (provided.has(name)) continue; // 精确注册了，没问题
  // 这里**不排除 literal**：softDep(ctx, 'agint.mutator')、NAMES 数组里
  // 'agint.mutator.stats' 这类都是真实取用，漏掉它们就漏掉真错配。
  //
  // 但要排除**有兜底的可选注入**：`ctx.getService?.('agint.probeFn') ?? probeStaging`
  // 这种取不到就走默认，是设计上的可选项，不是断链 —— 报出来只会淹没真信号。
  const prodCalls = calls.filter(
    (c) => isProdPath(c.file) && !c.hasFallback && !exempNonService.has(name),
  );
  if (!prodCalls.length) continue;
  // 父键也没注册 ⇒ 真错配。父键注册了 ⇒ 是子键访问（如 agint.cron.xxx），合法。
  const parts = name.split('.');
  let parentProvided = false;
  for (let i = parts.length - 1; i > 1; i--) {
    if (provided.has(parts.slice(0, i).join('.'))) {
      parentProvided = true;
      break;
    }
  }
  if (parentProvided) continue;
  missingServices.push({ name, calls: prodCalls });
}

// ─────── 查 G：TS 源与产物一致性（只改 lib/*.js 会被下次 build 静默回退） ──────
// K78：有 src/*.ts 的插件，lib/*.js 是 tsc 产物。只改产物 = 改动活到下次 build 为止。
// 这里对账两边 provide 出来的服务键集合 —— 源里少了哪把钥匙，build 后就会消失。
const tsDrift = [];
{
  const pluginsRoot = join(REPO_ROOT, 'plugins');
  for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const srcDir = join(pluginsRoot, entry.name, 'src');
    const libDir = join(pluginsRoot, entry.name, 'lib');
    if (!existsSync(srcDir) || !existsSync(libDir)) continue;

    const keysIn = (dir) => {
      const set = new Set();
      for (const f of walk(dir)) {
        let s;
        try {
          s = readFileSync(f, 'utf8');
        } catch {
          continue;
        }
        for (const m of stripComments(s).matchAll(/ctx\.provide\(\s*['"`]([a-zA-Z0-9_.:-]+)['"`]/g)) {
          set.add(m[1]);
        }
      }
      return set;
    };
    const srcKeys = keysIn(srcDir);
    const libKeys = keysIn(libDir);
    const onlyLib = [...libKeys].filter((k) => !srcKeys.has(k)).sort();
    const onlySrc = [...srcKeys].filter((k) => !libKeys.has(k)).sort();
    if (onlyLib.length || onlySrc.length) {
      tsDrift.push({ plugin: entry.name, onlyInLib: onlyLib, onlyInSrc: onlySrc });
    }
  }
}

// ───────────── 查 E：多副本一致性（各部署位逐字节一致） ─────────────
// 背景：插件在本机有多份物理拷贝 —— bundle 位 + 每个 profile 的镜像位。
// preset 的 tools 行**若**指向镜像位，而服务插件走 bundle 位 → 走偏（只同步一处）时
// preset 加载的 tools.js 与 bundle 里的服务插件是两个模块实例，模块级状态
// 不共享，且不会报错。
// 2026-10-26 起 preset 工具行已锚 .agint-bundle/plugins（与服务插件同源），
// 这类风险面归零；计数仍分开报，好让「老写法又回来了」一眼可见。
//
// ⚠️ 2026-10-19 修：此前这里写死 `profiles/web`。web profile 已于 2026-10-18
// 退役删除 ⇒ existsSync 守卫直接短路 ⇒ 查 E/H 恒空 ⇒ 门禁报「一致」假绿，
// 而门禁自己的自测（bin/check-wiring.test.mjs）从那天起一直是红的。
// 现在按**实际布局探测**：bundle 位（.agint-bundle + 各 profile 的
// node_modules/@agint/host）+ 各 profile 的镜像位，全部纳入比对。
// 探测不到部署位时必须显式说「没查」，不能报「一致」。
function deploymentRoots() {
  const home = join(STORAGE_DIR, '..'); // $DSH_HOME
  const roots = [];
  const add = (p, label) => { if (existsSync(p)) roots.push({ label, path: p }); };
  add(join(home, '.agint-bundle', 'plugins'), 'bundle:.agint-bundle');
  const profilesDir = join(home, 'profiles');
  if (existsSync(profilesDir)) {
    for (const d of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      add(join(profilesDir, d.name, 'node_modules', '@agint', 'host', 'plugins'), `bundle:profiles/${d.name}`);
      add(join(profilesDir, d.name, 'plugins'), `mirror:profiles/${d.name}`);
    }
  }
  return roots;
}
const DEPLOY_ROOTS = deploymentRoots();

function sha(s) {
  return createHash('sha1').update(s).digest('hex').slice(0, 12);
}

// ───────────── 插件发现：兼容分组目录（嵌套）、根入口插件、lib 内 .mjs ─────────────
// 2026-10-26 实测的三类盲区（此前查 E / 查 H 只扫 `root/<名>/lib/*.js` 一层）：
//   1) 分组目录：plugins/agint-quality/ 本身不是插件，下面才挂着 contract / eval /
//      policy / report / sandbox 五个真插件 —— 只扫一层会把它们整批漏掉。
//      实测：改了 agint-quality/agint-quality-contract/lib/index.js，查 H 全程
//      未报漂移（仓库与部署位 md5 明确不同）。
//   2) 根入口插件：plugins/agint-session-extract/index.js（没有 lib/）。
//   3) lib 内 .mjs：plugins/agint-session-source/lib/index.mjs。
// 判定「是插件根」= 该目录自证：有 lib/ 或 manifest.json 或 index.(m)js。
// 不满足则视为分组目录继续下潜 —— 深度不设限，也不必维护白名单。
const REPO_PLUGINS = join(REPO_ROOT, 'plugins');

function discoverPluginDirs(root) {
  const out = [];
  const visit = (dir, rel) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(entries.map((e) => e.name));
    const isPlugin =
      names.has('lib') || names.has('manifest.json') || names.has('index.js') || names.has('index.mjs');
    if (isPlugin && rel) {
      out.push(rel); // 插件根：不再下潜（插件内部不嵌套插件）
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      visit(join(dir, e.name), rel ? `${rel}/${e.name}` : e.name);
    }
  };
  if (existsSync(root)) visit(root, '');
  return out.sort();
}

const PLUGIN_DIRS = discoverPluginDirs(REPO_PLUGINS);
/** 插件名 → 相对插件根（`agint-quality-contract` → `agint-quality/agint-quality-contract`）。
 *  查 I 要按相对路径拼 smoke 入口，只拿名字会拼到错误位置。 */
const PLUGIN_DIR_BY_NAME = new Map(PLUGIN_DIRS.map((d) => [d.slice(d.lastIndexOf('/') + 1), d]));

/** 列出某根下所有「需比对」的插件源文件，返回相对该根的 POSIX 路径。 */
function listPluginFiles(root) {
  const out = [];
  for (const rel of discoverPluginDirs(root)) {
    const dir = join(root, rel);
    for (const name of ['index.js', 'index.mjs']) {
      if (existsSync(join(dir, name))) out.push(`${rel}/${name}`);
    }
    const libDir = join(dir, 'lib');
    if (!existsSync(libDir)) continue;
    const walkLib = (cur, sub) => {
      let entries;
      try {
        entries = readdirSync(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const p = sub ? `${sub}/${e.name}` : e.name;
        if (e.isDirectory()) walkLib(join(cur, e.name), p);
        else if (/\.m?js$/.test(e.name)) out.push(`${rel}/lib/${p}`);
      }
    };
    walkLib(libDir, '');
  }
  return out;
}

const dup = {
  checked: 0,
  identical: 0,
  divergent: [],
  mirrorMissing: [],
  presetMirrorRefs: 0,
  presetAnchorRefs: 0,
  roots: DEPLOY_ROOTS.map((r) => r.label),
};
if (STATIC_ONLY) {
  dup.skipped = true;
  dup.skipReason = '依赖部署位（bundle 位 + 镜像位），静态模式不查';
} else if (DEPLOY_ROOTS.length < 2) {
  // 只有一个部署位 ⇒ 无「双副本」可比。这不是「一致」，是没得比。
  dup.noLayout = true;
  dup.skipReason = `只检出 ${DEPLOY_ROOTS.length} 个部署位（${DEPLOY_ROOTS.map((r) => r.label).join(', ') || '无'}）—— 无副本可比，查 E 没查过`;
} else {
  const ref = DEPLOY_ROOTS[0];
  for (const other of DEPLOY_ROOTS.slice(1)) {
    // 用插件发现而非 readdirSync 一层：bundle 位里 agint-quality/ 是分组目录，
    // 其下五个子插件的 tools.js / index.js 以前整个不在比对范围内。
    for (const relDir of discoverPluginDirs(ref.path)) {
      for (const sub of ['lib/tools.js', 'lib/index.js', 'index.js', 'index.mjs']) {
        const bPath = join(ref.path, relDir, sub);
        const mPath = join(other.path, relDir, sub);
        if (!existsSync(bPath)) continue;
        dup.checked++;
        if (!existsSync(mPath)) {
          dup.mirrorMissing.push(`${other.label}:${relDir}/${sub}`);
          continue;
        }
        let a;
        let b;
        try {
          a = readFileSync(bPath);
          b = readFileSync(mPath);
        } catch {
          continue;
        }
        if (sha(a) === sha(b)) dup.identical++;
        else dup.divergent.push(`${other.label}:${relDir}/${sub}`);
      }
    }
  }
  // preset 的工具行落在哪一位 = 双实例风险面的大小
  //
  // 2026-10-26 起 preset 的工具行锚在 `.agint-bundle/plugins/`（bundle 主挂载源），
  // 与服务插件指向同一份物理文件 ⇒ 只有一个模块实例，不构成风险。只有仍指向
  // `profiles/<名>/plugins/` 的老写法才是风险面。
  // 两类分开计：此前一条正则把两者都算进「引用镜像位」，改锚后会把「已修好」
  // 误报成「42 条风险」——数字越大越像有问题，实际含义正好相反。
  const presetsDir = join(STORAGE_DIR, '..', '.agent-presets');
  if (existsSync(presetsDir)) {
    for (const p of readdirSync(presetsDir, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      const yml = join(presetsDir, p.name, 'agent.cordis.yml');
      if (!existsSync(yml)) continue;
      const text = readFileSync(yml, 'utf8');
      dup.presetMirrorRefs += (text.match(/\.\.\/\.\.\/profiles\/[A-Za-z0-9._-]+\/plugins\/\S*tools\.js/g) || []).length;
      dup.presetAnchorRefs += (text.match(/\.\.\/\.\.\/\.agint-bundle\/plugins\/\S*tools\.js/g) || []).length;
    }
  }
}
const dupOk = dup.divergent.length === 0 && dup.mirrorMissing.length === 0;

// ───────────── 查 H：仓库 ↔ 部署位漂移（改了没上线 / 线上比仓库新） ─────────
// MEMORY 三层之痛：仓库有代码 ≠ 部署到宿主 ≠ 挂载生效。
// 查 E 只对比两份部署位，覆盖不到「改了仓库但忘了跑 install」——
// 而 umbrella 键那次就是这么差点漏验收的（02:20 部署，宿主 00:35 就起来了）。
//
// 这类漂移在开发中是**常态**（改完还没部署），所以默认只报清单、不进退出码；
// --strict 下才视为缺口。目的是让"上线前还有什么没同步"一眼可见。
// 扫描口径见上方 discoverPluginDirs / listPluginFiles —— 分组目录、根入口插件、
// lib 内 .mjs 都算在内（2026-10-26 修的三类盲区）。

// 注：`repoNewer` 这个名字是历史包袱 —— 它只是「两边 sha 不同」，**不含方向**。
// 哈希比对判不出谁新，部署位被手工改过也会落进这里（2026-10-26 变异实测确认过：
// 改部署位 → 被报成「仓库已改」）。所以输出措辞不能说「仓库已改」。
// 原 hostNewer 字段从未被赋值，已删除（死字段会让人以为方向是判过的）。
const drift = {
  checked: 0,
  repoNewer: [],
  repoOnly: [],
  hostOnly: [],
  roots: DEPLOY_ROOTS.map((r) => r.label),
};
if (STATIC_ONLY) {
  drift.skipped = true;
  drift.skipReason = '对比仓库与部署位，静态模式不查';
} else if (DEPLOY_ROOTS.length === 0 || !existsSync(REPO_PLUGINS)) {
  drift.noLayout = true;
  drift.skipReason = '部署位或仓库路径探测不到 —— 查 H 没查过，不是「已同步」';
} else {
  const repoFiles = new Set(listPluginFiles(REPO_PLUGINS));
  // 扫描范围自证：单层扫描的时代这三项都是空的，把它们导出后自测能钉死回归。
  drift.coverage = {
    plugins: PLUGIN_DIRS.length,
    filesPerRoot: repoFiles.size,
    nested: PLUGIN_DIRS.filter((d) => d.includes('/')),
    rootEntry: [...repoFiles].filter((f) => !f.includes('/lib/')),
    mjs: [...repoFiles].filter((f) => f.endsWith('.mjs')),
  };
  // 每个部署位都比一遍：漏同步的那一份正是查 H 要抓的
  for (const root of DEPLOY_ROOTS) {
    const hostFiles = new Set(listPluginFiles(root.path));
    for (const rel of repoFiles) {
      drift.checked++;
      const rp = join(REPO_PLUGINS, rel);
      const hp = join(root.path, rel);
      if (!hostFiles.has(rel)) {
        drift.repoOnly.push(`${root.label}:${rel}`);
        continue;
      }
      try {
        const a = readFileSync(rp);
        const b = readFileSync(hp);
        if (sha(a) !== sha(b)) drift.repoNewer.push(`${root.label}:${rel}`);
      } catch {
        /* ignore */
      }
    }
    // 反方向：部署位有、仓库没有 —— 更危险，说明宿主被本地改过而仓库不知情
    for (const rel of hostFiles) {
      if (!repoFiles.has(rel)) drift.hostOnly.push(`${root.label}:${rel}`);
    }
  }
}
const driftOk = drift.repoNewer.length === 0 && drift.hostOnly.length === 0;

// ───────── 查 I：漂移插件 smoke 验证（文件一致 ≠ 代码可用） ─────────
// 背景（2026-09-27 复盘收录）：同步 ov-strategy 时哈希/语法全过、门禁 PASS，
// 上线后 smoke 12/16 红 —— 根因是 lib 与 smoke 契约漂移（status().observe vs
// observer、apply 未初始 ensureObserver）。哈希一致只证明字节相同，不证明可用。
// 本查把「漂移插件的 smoke 必须通过」固化成门禁：
//   漂移集合 = 查 E divergent + 查 H repoNewer/hostOnly/repoOnly 的插件名；
//   无漂移时零成本跳过；有漂移时只跑漂移插件的 manifest.spec.tests.entry
//   （cwd=REPO_ROOT，满足「须 cwd=仓库根」的 smoke 前提）。
const driftPlugins = new Set();
for (const d of [...dup.divergent, ...drift.repoNewer, ...drift.hostOnly, ...drift.repoOnly]) {
  // 条目形如 `bundle:profiles/desktop:agint-x/lib/y.js` —— 标签本身含冒号，
  // 所以插件名不能靠「冒号前的那段」取，要认 `/<plugin>/lib/` 这个结构。
  //
  // 2026-10-26：分组目录（`agint-quality/agint-quality-contract/lib/index.js`）与
  // 根入口插件（`agint-session-extract/index.js`）以前取不到名字 —— 它们的漂移
  // 被查 H 看见了，却不会进查 I 跑 smoke，又退化成「看见了但没验证」。
  // 分隔符要认 `/` 与 `:` 两种，且 lib 形态取不到时退到根入口形态。
  const m = /(?:^|[:/])([a-z0-9][a-z0-9-]*)\/lib\//.exec(d) || /(?:^|[:/])([a-z0-9][a-z0-9-]*)\/index\.m?js$/.exec(d);
  if (m) driftPlugins.add(m[1]);
}
const smokeI = { checked: 0, pass: [], fail: [], skipped: driftPlugins.size === 0 };
for (const plugin of [...driftPlugins].sort()) {
  // 插件名 → 仓库内相对目录。嵌套插件（agint-quality/agint-quality-contract）
  // 若按名字拼路径会指到 plugins/agint-quality-contract（空壳残留目录）去。
  const dirRel = PLUGIN_DIR_BY_NAME.get(plugin) || plugin;
  let entry = 'test/smoke.mjs';
  try {
    const man = JSON.parse(readFileSync(join(REPO_PLUGINS, dirRel, 'manifest.json'), 'utf8'));
    entry = man?.spec?.tests?.entry || man?.tests?.entry || 'test/smoke.mjs';
  } catch {
    /* 无 manifest：用默认入口 */
  }
  const entryPath = join(REPO_PLUGINS, dirRel, entry);
  if (!existsSync(entryPath)) {
    // 「没有 smoke 入口」与「smoke 跑挂了」是两件事，消息必须分清 ——
    // 前者是「无法验证」，后者是「验证不通过」。两者都阻断，但别让日志撒谎。
    smokeI.fail.push(`${plugin}（无 smoke 入口 ${entry}，漂移无法验证）`);
    continue;
  }
  smokeI.checked++;
  const r = spawnSync(process.execPath, [entryPath], {
    cwd: REPO_ROOT,
    timeout: 60_000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status === 0) smokeI.pass.push(plugin);
  else smokeI.fail.push(`${plugin}（exit=${r.status ?? 'timeout'}${r.error ? ` ${r.error.code}` : ''}）`);
}
const smokeIOk = smokeI.fail.length === 0;

// ─────────────────────────── 输出 ────────────────────────────────────────
const fails = [
  ...shellServices.filter((s) => !exempService.has(s.name)).map((s) => ({ kind: 'SHELL_SERVICE', name: s.name })),
  // 查 A2：命名空间有人取、但方法名生产代码零出现 ⇒ 新增死方法。基线内的不算缺口（标 DEBT）。
  ...deadAdded.map((d) => ({ kind: 'DEAD_METHOD', name: d.name })),
  ...topicRows
    .filter((r) => r.verdict === 'ORPHAN_TOPIC' || r.verdict === 'NO_SUBSCRIBER')
    .map((r) => ({ kind: r.verdict, name: r.topic })),
  // 查 E'：应接入未接入的插件。判据见上方注释 —— 「已挂载 + 提供跨插件服务 + 总线零感知」。
  ...unwiredReal.map((p) => ({ kind: 'UNWIRED', name: p.plugin })),
  // 挂载清单读不到 ⇒ 本查处于「无法判定」状态。
  // 静默放行会让这一查在最需要它的时候（清单坏掉）悄悄消失，故按缺口处理。
  ...(patchError ? [{ kind: 'MOUNT_LIST_UNREADABLE', name: 'cordis.patch.yml' }] : []),
];
const soft = topicRows.filter((r) => r.verdict === 'NOT_YET_FIRED');
const exitCode =
  fails.length > 0 || (STRICT && soft.length > 0) || !dupOk || tsDrift.length > 0 || !smokeIOk ? 1 : 0;

if (AS_JSON) {
  // 2026-10-09 修：JSON 必须走**同步写**（fs.writeSync(fd 1)），不能用 console.log。
  // 原因：console.log 写管道（execFileSync / node:test 捕获场景）是异步的，而下面
  // 立即 process.exit —— 缓冲区没排空的数据被直接丢弃，下游 JSON.parse 报
  // 「Unexpected end of input」。重定向到文件时写是同步的，所以这个 bug 只在
  // 管道场景复现。查 E' 上线后报告变大超过管道缓冲，把雷引爆（check-wiring.test 首当其冲）。
  writeSync(1, JSON.stringify(
    {
        checkedAt: new Date().toISOString(),
        busStorage: BUS_STORAGE,
        prodTotal,
        prodDead,
        prodError,
        shellServices: shellServices.map((s) => ({
          name: s.name,
          registeredAt: s.registeredAt,
          testOnlyCallers: s.testOnlyCallers,
        })),
        deadMethods: {
          added: deadAdded.map((d) => ({ name: d.name, registeredAt: d.registeredAt })),
          baselined: deadKnown.map((d) => ({ name: d.name, registeredAt: d.registeredAt })),
          stale: deadStale,
          baselineFile: BASELINE_FILE,
        },
        // 2026-12-13：平铺 key 服务的非生产消费面。可见但不算死方法，防止「为绿而删」打断 eval。
        serviceFacets: serviceFacets.map((f) => ({ name: f.name, facets: f.facets, files: f.files })),
        weakServices: weakServices.map((s) => ({
          name: s.name,
          level: s.level,
          registeredAt: s.registeredAt,
          evidence: s.evidence.calls,
        })),
        topics: topicRows.map((r) => ({
          topic: r.topic,
          verdict: r.verdict,
          rawVerdict: r.rawVerdict,
          exemption: r.exemption,
          prodCount: r.prodCount,
          publishers: r.publishers,
          subscribers: r.subscribers,
        })),
        missingServices: missingServices.map((m) => ({
          name: m.name,
          callers: m.calls.map((c) => `${c.file}:${c.line}(${c.via})`),
        })),
        tsDrift,
        dualCopy: {
          ...dup,
          skipped: !!dup.skipped,
          skipReason: dup.skipReason ?? null,
          noLayout: !!dup.noLayout,
        },
        drift: {
          skipped: !!drift.skipped,
          skipReason: drift.skipReason ?? null,
          noLayout: !!drift.noLayout,
          roots: drift.roots,
          checked: drift.checked,
          // 扫描范围自证（2026-10-26）：单层扫描时代 coverage 三项全空 —— 自测靠它钉回归
          coverage: drift.coverage ?? null,
          repoNewer: drift.repoNewer,
          repoOnly: drift.repoOnly,
          hostOnly: drift.hostOnly,
          ok: driftOk,
        },
        smokeI: {
          checked: smokeI.checked,
          pass: smokeI.pass,
          fail: smokeI.fail,
          skipped: smokeI.skipped,
          ok: smokeIOk,
        },
        domains: {
          energized: energized.map((d) => ({ domain: d.domain, plugin: d.plugin, bytes: d.size })),
          neverEnergized: neverEnergized.map((d) => ({
            domain: d.domain,
            plugin: d.plugin,
            declaredAt: `${d.file}:${d.line}`,
            exemption: d.exemption,
          })),
        },
        busBlind: {
          patchError,
          mounted: mountedPlugins.length,
          unwired: unwiredReal.map((p) => ({
            plugin: p.plugin,
            dir: p.dir,
            services: p.services,
            busRefs: p.busRefs,
          })),
          // 三个桶都必须带 dir：自测「按入口路径解析目录」的断言会在三桶里找插件，
          // 少一个字段就意味着插件换个桶（未接线→已接线/豁免）该断言就假红。
          exempted: unwiredExempt.map((p) => ({
            plugin: p.plugin,
            dir: p.dir,
            services: p.services,
            busRefs: p.busRefs,
            reason: p.exemption?.reason ?? null,
          })),
          aware: busAware.map((p) => ({ plugin: p.plugin, dir: p.dir, services: p.services, busRefs: p.busRefs })),
          noService: noService.map((p) => p.plugin),
          mountMissing: mountMissing.map((p) => ({ plugin: p.plugin, entry: p.entry })),
        },
        exitCode,
      },
      2,
    ) + '\n');
  process.exit(exitCode);
}

const C = { red: '\x1b[31m', grn: '\x1b[32m', yel: '\x1b[33m', dim: '\x1b[2m', b: '\x1b[1m', r: '\x1b[0m' };
console.log(`${C.b}AGINT 接线完整性门禁${C.r}  ${C.dim}${new Date().toISOString()}${C.r}`);
console.log(`${C.dim}生产存储: ${BUS_STORAGE}${C.r}`);
if (prodError) console.log(`${C.yel}⚠ 生产存储读不到：${prodError}${C.r}\n`);
else console.log(`生产事件总数: ${prodTotal}（死信 ${prodDead}）\n`);

console.log(`${C.b}── 查 A：空壳服务（注册了但生产无人调用）──${C.r}`);
if (shellServices.length === 0) {
  console.log(`  ${C.dim}无${C.r}`);
} else {
  for (const s of shellServices) {
    console.log(`  ${C.red}SHELL${C.r} ${s.name}`);
    console.log(`    ${C.dim}注册: ${s.registeredAt.map((r) => `${r.file}:${r.line}`).join(', ')}${C.r}`);
    if (s.testOnlyCallers.length)
      console.log(`    ${C.dim}仅测试调用: ${s.testOnlyCallers.map((r) => `${r.file}:${r.line}`).join(', ')}${C.r}`);
  }
}

const nsOnly = weakServices.filter((s) => s.level === 'NAMESPACE_ONLY');
const mentioned = weakServices.filter((s) => s.level === 'MENTIONED');
if (nsOnly.length) {
  console.log(`\n${C.b}── 查 A'：弱证据服务（只拿到父命名空间，子键调用无法静态确证）──${C.r}`);
  for (const s of nsOnly) {
    const ev = s.evidence.calls[0];
    console.log(`  ${C.yel}WEAK${C.r} ${s.name}  ${C.dim}← ${ev.file}:${ev.line}${C.r}`);
  }
}
if (mentioned.length) {
  console.log(`\n${C.b}── 查 A''：仅字面量提及（生产代码里出现过名字，但无真实取用）──${C.r}`);
  for (const s of mentioned) {
    const ev = s.evidence.calls[0];
    console.log(`  ${C.dim}MENTION ${s.name}  ← ${ev.file}:${ev.line}${C.r}`);
  }
}

console.log(`\n${C.b}── 查 A2：DEAD_METHOD（命名空间有人取，但服务全名在生产 lib 零调用形态）──${C.r}`);
console.log(
  `  ${C.dim}基线 ${Object.keys(deadBaseline).length} 条 / 命中 ${deadMethods.length} 条` +
    `（新增 ${deadAdded.length}，已认账 ${deadKnown.length}，基线失效 ${deadStale.length}）${C.r}`,
);
console.log(`  ${C.dim}非生产消费面 ${serviceFacets.length} 条（eval/test/manifest/panel）—— 不计死方法，明细见 --json 的 serviceFacets${C.r}`);
for (const d of deadAdded) {
  console.log(`  ${C.red}DEAD${C.r} ${d.name}  ${C.dim}注册于 ${d.registeredAt.map((r) => `${r.file}:${r.line}`).join(', ')}${C.r}`);
}
for (const d of deadKnown) {
  console.log(`  ${C.yel}DEBT${C.r} ${d.name}  ${C.dim}（基线内，不阻断）${C.r}`);
}
for (const n of deadStale) {
  console.log(`  ${C.dim}STALE ${n} —— 基线里有、本次没命中：要么方法被删，要么真被用起来了 ⇒ 请 --update-baseline 收缩${C.r}`);
}
if (deadAdded.length === 0) {
  console.log(`  ${C.grn}无新增${C.r}：${deadKnown.length} 条存量死方法已进基线，新增会被这里拦住。`);
}

console.log(`\n${C.b}── 查 B/C：主题接线 × 生产数据 ──${C.r}`);
console.log(`  ${C.dim}${'TOPIC'.padEnd(30)}${'VERDICT'.padEnd(16)}PUB/SUB   PROD${C.r}`);
for (const r of topicRows) {
  const mark =
    r.verdict === 'OK' ? ' ' : r.verdict === 'NOT_YET_FIRED' ? `${C.yel}!${C.r}` : `${C.red}x${C.r}`;
  const v =
    r.verdict === 'OK' ? r.verdict : r.verdict === 'NOT_YET_FIRED' ? `${C.yel}${r.verdict}${C.r}` : `${C.red}${r.verdict}${C.r}`;
  console.log(
    `  ${mark} ${r.topic.padEnd(30)}${v.padEnd(16 + (v.length - r.verdict.length))}${r.publishers.length}/${r.subscribers.length}       ${r.prodCount ?? '-'}`,
  );
}

console.log(`\n${C.b}── 查 D：存储域通电（挂载了但从没写过 = 从未真正运行）──${C.r}`);
console.log(`  ${C.dim}已通电 ${energized.length} / 从未通电 ${neverEnergized.length}（其中豁免 ${deadExempt.length}）${C.r}`);
for (const d of deadReal) {
  console.log(`  ${C.red}DEAD${C.r} ${d.domain}  ${C.dim}(${d.plugin}) 声明于 ${d.file}:${d.line}${C.r}`);
}
for (const d of deadExempt) {
  console.log(`  ${C.dim}EXEMPT ${d.domain} (${d.plugin}) — ${d.exemption.reason}${C.r}`);
}

console.log(`\n${C.b}── 查 E'：总线零感知（已挂载 + 提供跨插件服务，却从不碰事件总线）──${C.r}`);
if (patchError) {
  console.log(`  ${C.red}读不到挂载清单 cordis.patch.yml：${patchError} —— 本查无法判定，按缺口处理${C.r}`);
} else {
  console.log(
    `  ${C.dim}已挂载 ${mountedPlugins.length} / 总线有感 ${busAware.length} / 零感知 ${busBlind.length}（其中豁免 ${unwiredExempt.length}）/ 无跨插件服务 ${noService.length}${C.r}`,
  );
  for (const p of unwiredReal) {
    console.log(
      `  ${C.red}UNWIRED${C.r} ${p.plugin.padEnd(26)}${C.dim}提供 ${p.services.length} 个服务但 eventBus 引用 0（${p.dir}）${C.r}`,
    );
    console.log(`         ${C.dim}服务：${p.services.join(', ')}${C.r}`);
  }
  for (const p of unwiredExempt) {
    console.log(`  ${C.dim}EXEMPT ${p.plugin} — ${p.exemption.reason}${C.r}`);
  }
  if (unwiredReal.length === 0) {
    console.log(`  ${C.grn}无缺口${C.r}：每个提供跨插件服务的挂载插件都在总线上有感知。`);
  }
}

console.log(`\n${C.b}── 查 F：命名空间错配（取了没注册的名字 ⇒ 恒 undefined，不报错只软降级）──${C.r}`);
if (missingServices.length === 0) {
  console.log(`  ${C.dim}无${C.r}`);
} else {
  for (const m of missingServices) {
    console.log(`  ${C.red}MISSING${C.r} ${m.name}`);
    for (const c of m.calls.slice(0, 3)) console.log(`    ${C.dim}← ${c.file}:${c.line} (${c.via})${C.r}`);
  }
}

console.log(`\n${C.b}── 查 G：TS 源/产物漂移（只改 lib 会被下次 build 静默回退，K78）──${C.r}`);
if (tsDrift.length === 0) {
  console.log(`  ${C.dim}无漂移${C.r}`);
} else {
  for (const d of tsDrift) {
    console.log(`  ${C.red}DRIFT${C.r} ${d.plugin}`);
    if (d.onlyInLib.length) console.log(`    ${C.red}仅在 lib（build 后丢失）: ${d.onlyInLib.join(', ')}${C.r}`);
    if (d.onlyInSrc.length) console.log(`    ${C.yel}仅在 src（产物未重建）: ${d.onlyInSrc.join(', ')}${C.r}`);
  }
}

console.log(`\n${C.b}── 查 E：多副本一致性（各部署位逐字节一致）──${C.r}`);
if (dup.roots.length) {
  console.log(`  ${C.dim}检出部署位 ${dup.roots.length} 个：${dup.roots.join(' · ')}${C.r}`);
}
if (dup.skipped) {
  console.log(`  ${C.dim}⊘ 跳过（--static-only）：${dup.skipReason}${C.r}`);
} else if (dup.noLayout) {
  console.log(`  ${C.yel}⊘ 没查：${dup.skipReason}${C.r}`);
} else if (!dup.checked) {
  console.log(`  ${C.yel}⊘ 没查：部署位里没有可比对的 lib 文件${C.r}`);
} else {
  console.log(
    `  ${dupOk ? C.dim : C.red}${dup.identical}/${dup.checked} 一致${C.r}  ${dup.presetMirrorRefs === 0 ? C.dim : C.red}preset 引镜像位 ${dup.presetMirrorRefs} 条${C.r}${C.dim} / 锚 bundle 位 ${dup.presetAnchorRefs} 条（无第二实例）${C.r}`,
  );
  for (const d of dup.divergent) console.log(`  ${C.red}DIVERGED${C.r} ${d}`);
  for (const d of dup.mirrorMissing) console.log(`  ${C.yel}MIRROR-MISSING${C.r} ${d}`);
}

console.log(`\n${C.b}── 查 H：仓库 ↔ 部署位漂移 ──${C.r}`);
if (drift.skipped) {
  console.log(`  ${C.dim}⊘ 跳过（--static-only）：${drift.skipReason}${C.r}`);
} else if (drift.noLayout) {
  console.log(`  ${C.yel}⊘ 没查：${drift.skipReason}${C.r}`);
} else if (!drift.checked) {
  console.log(`  ${C.yel}⊘ 没查：仓库或部署位里没有可比对的 lib 文件${C.r}`);
} else {
  console.log(
    `  ${C.dim}比对 ${drift.checked} 个 lib 文件${C.r}  ` +
      `${drift.repoNewer.length ? `${C.yel}待上线 ${drift.repoNewer.length}${C.r}  ` : `${C.grn}已全部同步${C.r}  `}` +
      `${drift.hostOnly.length ? `${C.red}部署位多出 ${drift.hostOnly.length}${C.r}  ` : ''}` +
      `${drift.repoOnly.length ? `${C.dim}仓库独有 ${drift.repoOnly.length}${C.r}` : ''}`,
  );
  const VERBOSE = argv.includes('--verbose');
  const show = (label, arr, color) => {
    if (!arr.length) return;
    const head = VERBOSE ? arr : arr.slice(0, 8);
    console.log(`  ${color}${label}${C.r}`);
    for (const f of head) console.log(`    ${C.dim}${f}${C.r}`);
    if (!VERBOSE && arr.length > head.length) console.log(`    ${C.dim}… 另 ${arr.length - head.length} 条（--verbose 展开）${C.r}`);
  };
  show(
    '不一致（仓库 ≠ 部署位；哈希比对判不出方向，最常见是仓库改了没跑 install）',
    drift.repoNewer,
    C.yel,
  );
  show('部署位独有（宿主被本地改过，仓库不知情 —— 下次 install 会被覆盖）', drift.hostOnly, C.red);
  show('仓库独有（新文件尚未部署）', drift.repoOnly, C.dim);
}

console.log(`\n${C.b}── 查 I：漂移插件 smoke 验证（文件一致 ≠ 代码可用）──${C.r}`);
if (driftPlugins.size === 0) {
  console.log(`  ${C.dim}跳过：无漂移插件（零成本）${C.r}`);
} else {
  console.log(
    `  ${smokeIOk ? C.dim : C.red}${smokeI.pass.length}/${smokeI.checked} 通过${C.r}` +
      (smokeI.fail.length ? `  ${C.red}FAIL ${smokeI.fail.join(', ')}${C.r}` : ''),
  );
  for (const f of smokeI.fail) {
    console.log(`    ${C.red}✗ ${f}${C.r}`);
  }
  if (smokeI.fail.length) {
    console.log(`    ${C.red}漂移插件 smoke 必须通过才能上线（K：哈希一致 ≠ 可用，2026-09-27 ov-strategy 教训）${C.r}`);
  } else {
    console.log(`    ${C.dim}漂移插件（${[...driftPlugins].sort().join(', ')}）smoke 全过，可上线${C.r}`);
  }
}

const modeSuffix = STATIC_ONLY ? '  [静态模式：查 E/H 已跳过]' : '';
console.log(`\n${C.b}结论${C.r}: ${fails.length} 硬缺口 / ${soft.length} 未触发 / ${deadReal.length} 域从未通电 / ${unwiredReal.length} 插件总线零感知 / ${deadAdded.length} 新增死方法（存量 ${deadKnown.length} 已认账）${STATIC_ONLY ? '' : dupOk ? '' : ' / 双副本已走偏'}${STATIC_ONLY ? '' : driftOk ? '' : ' / 存在待上线改动'}${smokeIOk ? '' : ' / smoke 未过'}${modeSuffix}`);
// 2026-10-19 修：末行的 PASS/FAIL 必须与退出码一致。此前 smoke 未过 / 双副本走偏 /
// TS 漂移会让退出码 = 1，而末行照样打 PASS —— 读末行的人会以为门禁放行了。
if (fails.length) console.log(`${C.red}FAIL${C.r} — ${fails.map((f) => `${f.kind}(${f.name})`).join(', ')}`);
else if (STRICT && soft.length) console.log(`${C.red}FAIL(strict)${C.r} — 存在从未触发的主题`);
else if (!smokeIOk) console.log(`${C.red}FAIL${C.r} — 漂移插件 smoke 未过`);
else if (!dupOk) console.log(`${C.red}FAIL${C.r} — 双副本已走偏`);
else if (tsDrift.length > 0) console.log(`${C.red}FAIL${C.r} — TS 源/产物漂移`);
else if (!driftOk) console.log(`${C.yel}PASS${C.r} — 门禁放行，但有 ${drift.repoNewer.length} 项待上线改动（未上线）`);
else console.log(`${C.dim}PASS${C.r}`);
process.exit(exitCode);
