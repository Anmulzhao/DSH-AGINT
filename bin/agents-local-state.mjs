#!/usr/bin/env node
// 本机实况自动同步器 —— **按归属拆成两个文件**
//
// 背景（2026-09-07 提案）：AGENTS.md 里的「本机实况快照」全是手写的，反复过期
// （例：文档写 13 个 preset tool rows，host 实际 16 个）。本脚本把这件事自动化。
//
// 2026-10-01 拆分的原因（多机仓库）：原设计把**每台机器私有的实测值**（DSH_HOME
// 绝对路径、host 挂载插件版本、cron tick 时间、仓库↔host 同步状态）写进了一个
// **两台机器共享提交的文件**。后果不是「过期」而是「对另一台机器 outright 错误」
// —— Windows 机器提交后，Linux 机器读到的 AGENTS.md 会声称自己的 DSH_HOME 是
// `C:\Users\Administrator\.dsh`。谁最后跑，谁的机器就是仓库事实。
//
// 拆分后按「谁来决定这个值」分：
//   AGENTS.md（入库，两机字节相同）  —— 仓库级事实：仓库版本 / preset tool rows /
//     preset skills。只从**仓库**读，不碰 host 部署位，所以两台机器产出必然一致。
//   AGENTS.local.md（.gitignore）   —— 本机私有实测：DSH_HOME / 仓库↔host 同步 /
//     host 挂载插件 / profile patch 段 / cron 实况 / 本机时间戳。
//
// 用法：
//   node bin/agents-local-state.mjs           # 探测并回写两个文件的标记块
//   node bin/agents-local-state.mjs --check   # 只检查是否过期；过期 exit 1，不写
//
// 设计约束：
// - 零依赖（仓库无 node_modules 也能跑）
// - 跨平台：路径一律走 join()/DSH_HOME env；写盘固定 LF，Windows 上不会被编辑器
//   转成 CRLF 后导致每次 --check 都误报 STALE
// - 只动 BEGIN/END 标记之间的内容，绝不碰 AGENTS.md 其他部分
// - hash 比对用 lib/index.js（2026-09-04「仓库 ≠ host 加载点」教训的自动化）

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AGENTS_MD = join(REPO_ROOT, 'AGENTS.md');
// 本机私有块：不入库（.gitignore），两台机器各持一份
const AGENTS_LOCAL = join(REPO_ROOT, 'AGENTS.local.md');
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
/**
 * 本机「AGINT 装在哪个 profile」的真源：install.sh 3.7 写的安装事实文件
 * `$DSH_HOME/.agint-bundle/profile.json`。
 *
 * ⚠️ 2026-10-20 修：此前这里写死 'web'。本机 2026-10-18 起只跑 desktop
 * （web profile 已退役，老板令），写死 web ⇒ 永远报「未探测到 host 插件目录 /
 * 挂载 0 个 / agint 段 0 个」——**假事实进本机实况块**。
 * 与 `bin/check-wiring.mjs`（2026-10-19 同款修）保持一致。
 */
function resolveHostProfileName() {
  try {
    const fact = JSON.parse(readFileSync(join(DSH_HOME, '.agint-bundle', 'profile.json'), 'utf8'));
    if (typeof fact?.profile === 'string' && fact.profile.trim() !== '') return fact.profile.trim();
  } catch {
    /* 文件不存在 / 不是 JSON / 没这个字段：继续回落，不吵 */
  }
  return 'web';
}
const HOST_PROFILE = resolveHostProfileName();
const HOST_PLUGINS_DIR = join(DSH_HOME, 'profiles', HOST_PROFILE, 'plugins');
const HOST_PRESET_DIR = join(DSH_HOME, '.agent-presets', 'agint');
const HOST_PATCH_YML = join(DSH_HOME, 'profiles', HOST_PROFILE, 'plugins', 'cordis.patch.yml');
const HOST_CRON_JSON = join(DSH_HOME, 'storages', 'agint_cron.json');
const REPO_PLUGINS_DIR = join(REPO_ROOT, 'plugins');
// 仓库级事实只从仓库读 —— 这是两台机器产出相同字节的关键，绝不能回退到 host 部署位
const REPO_PRESET_YML = join(REPO_ROOT, 'presets', 'agint', 'agent.cordis.yml');
const REPO_PRESET_SKILLS = join(REPO_ROOT, 'presets', 'agint', 'skills');

const BEGIN = '<!-- LOCAL-STATE:BEGIN (自动生成，勿手改) -->';
const END = '<!-- LOCAL-STATE:END -->';

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function listDirs(dir) {
  try {
    return readdirSync(dir).filter((n) => {
      try { return statSync(join(dir, n)).isDirectory(); } catch { return false; }
    });
  } catch { return []; }
}

// CHANGELOG 首个 `## vX.Y.Z` 优先（package.json 里是 cordis 脚手架版本 0.1.0，无意义）
function pluginVersion(pluginDir) {
  try {
    const cl = readFileSync(join(pluginDir, 'CHANGELOG.md'), 'utf8');
    // ⚠️ v 前缀可选（仓库两种格式并存：`## v0.6.5` 与 `## 0.6.6`），输出统一带 v。
    // 否则新条目不写 v 时正则跳过它、倒退抓到更旧的带 v 条目 —— 实锤：
    // mutator 0.6.7 期间本探测器显示 v0.6.5（2026-09-29）。
    const m = cl.match(/^##\s+(v?[\d][\w.-]*)/m);
    if (m) return m[1].startsWith('v') ? m[1] : `v${m[1]}`;
  } catch { /* no changelog */ }
  try {
    const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
    return pkg.version ? `pkg:${pkg.version}` : '—';
  } catch { return '—'; }
}

function probePlugins(baseDir) {
  const out = new Map();
  for (const name of listDirs(baseDir)) {
    if (!name.startsWith('agint-')) continue;
    const dir = join(baseDir, name);
    const entry = join(dir, 'lib', 'index.js');
    out.set(name, {
      version: pluginVersion(dir),
      hasEntry: existsSync(entry),
      hash: existsSync(entry) ? sha256(entry) : null,
    });
  }
  return out;
}

function probe() {
  const host = probePlugins(HOST_PLUGINS_DIR);
  const repo = probePlugins(REPO_PLUGINS_DIR);

  // 仓库 ↔ host 漂移（只比对两侧都有 lib/index.js 的）
  //
  // ⛔ 2026-10-29：分母必须是**真比对过**的数，不能拿插件总数当分母。
  //   本机 43 个插件里只有 36 个有 lib/index.js（agint-quality、agint-quality-contract、
  //   agint-quality-eval、agint-quality-report、agint-search-tools、agint-session-extract、
  //   agint-session-source 这 7 个没有），旧写法渲染成「43/43 个插件 lib/index.js 哈希一致，
  //   无漂移 ✅」⇒ 7 个从未参与比对的插件被算进了「已校验」的分母。
  //   一个口径没定义的 ✅ 比没有检查更危险 —— 它会替掉人肉排查（本仓技能 check-soundness 的命题）。
  const drift = [];
  let compared = 0;
  for (const [name, h] of host) {
    const r = repo.get(name);
    if (h.hash && r && r.hash) {
      compared += 1;
      if (h.hash !== r.hash) drift.push(name);
    }
  }
  // 比不了的（任一侧缺 lib/index.js）—— 必须显式点名，不能混进分母。
  const skipped = [...new Set([...host.keys(), ...repo.keys()])].filter((n) => {
    const h = host.get(n);
    const r = repo.get(n);
    return !(h.hash && r && r.hash);
  });
  const hostOnly = [...host.keys()].filter((n) => !repo.has(n));
  const repoOnly = [...repo.keys()].filter((n) => !host.has(n));

  // preset tool rows —— ⚠️ 读**仓库** presets/agint/agent.cordis.yml，不读 host 部署位。
  // 这是「两台机器产出相同字节」的关键：读部署位的话，Windows 机器装过什么就决定
  // 仓库里写什么，Linux 机器跑一次就把它改回去，来回打架。
  let presetRows = [];
  try {
    const yml = readFileSync(REPO_PRESET_YML, 'utf8');
    presetRows = [...yml.matchAll(/^- id: (agint-[a-z0-9-]+)-tools\s*$/gm)].map((m) => m[1]);
  } catch { /* preset missing */ }

  // preset skills —— 同理，读仓库 presets/agint/skills
  const presetSkills = listDirs(REPO_PRESET_SKILLS);

  // host patch agint 段
  //
  // ⚠️ 2026-10-20 修：此前读 `profiles/<p>/cordis.patch.yml`（profile 级 patch）。
  // profile 级那一份**按设计没有** AGINT 段（AGINT 段在 bundle 层，见
  // `docs/dsh-integration.md`），所以本行恒报「0 个」——不是没装，是读错了文件。
  // 真正带 AGINT 段的是 bundle 真身与其镜像位：`.agint-bundle/cordis.patch.yml`
  // 与 `profiles/<p>/plugins/cordis.patch.yml`。这里读镜像位。
  let patchSegs = [];
  try {
    const patch = readFileSync(HOST_PATCH_YML, 'utf8');
    patchSegs = [...new Set([...patch.matchAll(/^\s*- id: (agint-[a-z0-9-]+)\s*$/gm)].map((m) => m[1]))];
  } catch { /* patch missing */ }

  // cron 实况（agint_cron.json → cron_state: job → lastRunAt/lastResult）
  const cronJobs = [];
  try {
    const cron = JSON.parse(readFileSync(HOST_CRON_JSON, 'utf8'));
    const state = (cron.tables && cron.tables.cron_state) || {};
    for (const [name, v] of Object.entries(state)) {
      cronJobs.push({
        name,
        lastRunAt: (v && v.lastRunAt) || null,
        lastResult: (v && v.lastResult) || null,
      });
    }
    cronJobs.sort((a, b) => (b.lastRunAt || '').localeCompare(a.lastRunAt || ''));
  } catch { /* cron storage missing */ }

  // 仓库 VERSION 首行版本
  let repoVersion = '—';
  try {
    const ver = readFileSync(join(REPO_ROOT, 'VERSION'), 'utf8');
    repoVersion = (ver.match(/\|\s*(v[\d][\w.-]*)\s*\|/) || [])[1] || '—';
  } catch { /* no VERSION */ }

  return { host, repo, drift, hostOnly, repoOnly, compared, skipped, presetRows, presetSkills, patchSegs, cronJobs, repoVersion };
}

// ── 入库块：只放仓库级事实。两台机器跑出来必须字节相同（否则 git 天天打架）──
// ⛔ 2026-12-05：与 renderLocal 同因。本块随 AGENTS.md 每轮注入，且受 agents-size-guard
//    的 maxBytes 10000 硬限（改前 10,420 已超）。preset tool rows / skills 的**名单**
//    是审计信息，真源在 `presets/agint/agent.cordis.yml` 与 `presets/agint/skills/`。
//    本块只留数量 —— 数量变化本身就是有增删的信号。
function renderRepo(p) {
  return [
    BEGIN,
    '## 仓库实况（自动生成）',
    '',
    '> 由 `bin/agents-local-state.mjs` 回写，只含仓库级事实（两机字节相同），冲突时以本块为准；勿手改，更新跑同一脚本。',
    '> ⚠️ 本机实测值（DSH_HOME、host 插件版本、cron tick、同步状态）不在这里 —— 见 `AGENTS.local.md`（.gitignore，每机一份）。',
    '',
    `- **仓库版本**：${p.repoVersion}（VERSION 表首行）`,
    `- **preset**：${p.presetRows.length} 个 tool rows、${p.presetSkills.length} 个 skills（名单见 \`presets/agint/\`）`,
    '',
    END,
  ].join('\n');
}

// ── 不入库块：纯本机私有。含绝对路径是应该的 —— 它永远不会被另一台机器读到 ──
// ⛔ 2026-12-05：本文件整份会被 agent-instructions 在 `agent/pre-step` 注入，每轮都在上下文里。
//    原先全量罗列 46 个插件版本 + 31 个 cron tick（实测约占 3,784 B 中的 2,300 B），
//    但那是**审计信息**，不是每轮决策依据 —— 每轮为它付 token 不划算，且越长越容易
//    掩盖真正的异常。改为只留结论 + 异常项；明细查面板（`/api/agint-family/status`）。
//    「有没有漂移」这个判断所需的信息全部保留，删掉的只是可随时再查的清单。
function renderLocal(p) {
  const now = new Date();
  // ⛔ 2026-10-29（提案 fafd3229）：原来这里拼的是「UTC 的日期 + 本地时区的时分」，
  //    标签却只写 UTC —— 两个钟拼一个时刻，哪个口径都对不上。
  //    toISOString() 是 UTC；toTimeString() 不带时区转换，是**本地**时分。
  //    本机 TZ=Asia/Shanghai 时实测偏 16 小时（2026-10-29 00:26 +08 写成
  //    「2026-10-28 00:26 UTC」，真实 UTC 是「2026-10-28 16:26 UTC」）；
  //    跨本地午夜时日期与时分来自不同的钟，会拼出**盘上不存在的时刻**。
  //    两台机器时区不同 ⇒ 同一份代码错得不一样，而本文件按设计就是两台各持一份。
  //    改法：单一时间源，全程 UTC，标签与取值一致，跨机器可比。
  const ts = `${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

  const pluginSummary = p.host.size === 0
    ? '（未探测到）'
    : `${p.host.size} 个（版本明细查面板「家族」页或 /api/agint-family/status）`;

  const syncLine = p.host.size === 0
    ? `⚠️ 未探测到 host 插件目录（DSH_HOME 无 profiles/${HOST_PROFILE}/plugins？）`
    : p.drift.length === 0 && p.hostOnly.length === 0 && p.repoOnly.length === 0
      ? `${p.compared}/${p.repo.size} 个插件 lib/index.js 哈希一致，无漂移 ✅`
        + (p.skipped.length ? `（另有 ${p.skipped.length} 个插件无 lib/index.js，未参与比对：${p.skipped.join('、')}）` : '')
      : `⚠️ lib/index.js 哈希漂移：${p.drift.join('、') || '无'}`
        + (p.hostOnly.length ? `；仅 host 有：${p.hostOnly.join('、')}` : '')
        + (p.repoOnly.length ? `；仅仓库有：${p.repoOnly.join('、')}` : '')
        + (p.skipped.length ? `；${p.skipped.length} 个插件无 lib/index.js，未参与比对：${p.skipped.join('、')}` : '');

  // 异常优先：只列 lastResult 非 ok 的 job；全 ok 时只报数量 + 最近一次 tick。
  const cronFmt = (t) => (t ? t.slice(0, 16).replace('T', ' ') + 'Z' : 'never');
  const cronBad = p.cronJobs.filter((j) => j.lastResult && j.lastResult !== 'ok');
  const cronNewest = p.cronJobs[0];
  const cronLine = p.cronJobs.length === 0
    ? '（agint_cron.json 无 cron_state 或不可读）'
    : cronBad.length === 0
      ? `${p.cronJobs.length} 个 job 全部 ok`
        + (cronNewest ? `；最近 tick ${cronNewest.name} ${cronFmt(cronNewest.lastRunAt)}` : '')
      : `${p.cronJobs.length} 个 job，${cronBad.length} 个异常：`
        + cronBad.map((j) => `${j.name} ⚠️${j.lastResult}（${cronFmt(j.lastRunAt)}）`).join('、');

  return [
    BEGIN,
    '# 本机实况（自动生成，**不入库**）',
    '',
    '> 本文件由 `bin/agents-local-state.mjs` 生成，已在 `.gitignore` 中。',
    `> 本机探测时间：${ts}。勿手改；更新方式：` + '`node bin/agents-local-state.mjs`。',
    '>',
    '> 为什么要单独一个文件：这些值**每台机器都不同**（绝对路径、host 版本、cron tick）。',
    '> 原先它们写在 AGENTS.md 里，谁最后跑谁的机器就成了仓库事实，另一台机器读到的',
    '> 不是过期而是 outright 错误。仓库级事实见 AGENTS.md 的「仓库实况」块。',
    '',
    `- **DSH_HOME**：\`${DSH_HOME}\``,
    '  （推导：优先 `$DSH_HOME`；未设置时取用户主目录下的 `.dsh`）',
    `- **本机平台**：${process.platform} / ${process.arch}，Node ${process.version}`,
    `- **仓库根**：\`${REPO_ROOT}\``,
    `- **仓库 ↔ host 同步**：${syncLine}`,
    `- **host 挂载插件**：${pluginSummary}`,
    `- **cordis.patch.yml agint 段**（host ${HOST_PROFILE} profile，${p.patchSegs.length} 个）：${p.patchSegs.join('、') || '无'}`,
    `- **cron 实况**：${cronLine}`,
    '',
    END,
  ].join('\n');
}

// 跨机器读写：统一 LF。Windows 编辑器可能把已入库的块转成 CRLF，
// 那会让 --check 每次都误报 STALE —— 比对前先归一。
const norm = (s) => s.replace(/\r\n/g, '\n');

// 比对时必须剔除时间戳。⚠️ 本机块带分钟级「探测时间」：若把它算进漂移，
// 每次运行哪怕状态毫无变化也必然判定 STALE，这个门禁就废了。
// 真正要回答的问题是「本机状态变了吗」，时间戳只是最后一次写入的留痕。
const VOLATILE = /^> 本机探测时间：.*$/m;
const stripVolatile = (s) => s.replace(VOLATILE, '');

function inject(block, file) {
  const doc = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const d = norm(doc);
  const b = d.indexOf(BEGIN);
  const e = d.indexOf(END);
  let next;
  if (b !== -1 && e !== -1) {
    next = d.slice(0, b) + block + d.slice(e + END.length);
  } else {
    next = d.replace(/\s*$/, '\n') + '\n' + block + '\n';
  }
  if (next !== d) writeFileSync(file, next, 'utf8');
  return next !== d;
}

const checkOnly = process.argv.includes('--check');
const p = probe();
const targets = [
  { label: 'AGENTS.md（入库·仓库实况）', file: AGENTS_MD, block: renderRepo(p) },
  { label: 'AGENTS.local.md（不入库·本机实况）', file: AGENTS_LOCAL, block: renderLocal(p) },
];

function readBlock(file) {
  if (!existsSync(file)) return null;
  const d = norm(readFileSync(file, 'utf8'));
  const b = d.indexOf(BEGIN);
  const e = d.indexOf(END);
  return b !== -1 && e !== -1 ? d.slice(b, e + END.length) : null;
}

if (checkOnly) {
  let stale = 0;
  for (const t of targets) {
    const existing = readBlock(t.file);
    if (existing !== null && stripVolatile(existing) === stripVolatile(t.block)) {
      console.log(`OK: ${t.label} 与实测一致，无漂移。`);
      continue;
    }
    stale++;
    console.log(`STALE: ${t.label} 过期（或缺失）。变化点：`);
    if (existing) {
      for (const line of t.block.split('\n')) {
        if (line.startsWith(BEGIN) || line.startsWith(END) || line.startsWith('##')) continue;
        if (!existing.includes(line)) console.log('  + ' + line.slice(0, 160));
      }
      for (const line of existing.split('\n')) {
        if (line.startsWith(BEGIN) || line.startsWith(END) || line.startsWith('##') || line.startsWith('>') || line.startsWith('#')) continue;
        if (!t.block.includes(line)) console.log('  - ' + line.slice(0, 160));
      }
    } else {
      console.log('  （标记块不存在，需要首次写入）');
    }
  }
  process.exit(stale ? 1 : 0);
}

for (const t of targets) {
  const changed = inject(t.block, t.file);
  console.log(changed
    ? `${t.label} 已回写：${t.file}`
    : `${t.label} 已是最新，无需改动：${t.file}`);
}
