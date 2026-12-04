#!/usr/bin/env node
/**
 * agents-rule-audit.mjs — 规则文件体检器（AGENTS.md 的「引用是否还成立」）
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────────
 * AGENTS.md 是每轮注入的守则，99 次提交里绝大多数由人改。它的失效模式不是「写错」，
 * 而是**写对过、后来对象没了**：路径被删、脚本改名、cron job 改 id、服务改名。
 * 这类错误在运行时**完全静默** —— agent 读到一条指不到的路径，只会照着猜。
 *
 * 2026-12-05 拆 LOCAL-STATE 哨兵时就手工抓到两处：
 *   · 「数量看文末实况块」—— 块已删除
 *   · 「Cordis 插件本机实时版本看 AGENTS.local.md」—— 版本明细已移出该文件
 * 两次都是人肉回读全文才发现的。本脚本把这件事变成可重复执行的一步。
 *
 * ── 判据（只做能机器判定的，绝不做「措辞好不好」的判断）──────────────────
 * 每条规则 = 文件里的一行（列表项 / 编号步骤 / 引用行 / 表格行）。对其中反引号包裹的
 * token 做 6 类核对，每一类都有明确真源：
 *
 *   1. stale-path      反引号里的仓库相对路径是否还存在（支持 `agint-*` 通配）
 *   2. stale-command   `node bin/xxx.mjs` 指向的脚本是否存在
 *   3. host-absolute   本机绝对路径（`D:\...`、`/home/...`）不该出现在入库文件
 *   4. unknown-service `agint.xxx.yyy` 的服务根是否真的有 `ctx.provide('agint.xxx.*')`
 *   5. unknown-cron    提到 cron 的行里，反引号 id 是否在 jobs.js 的 id 清单里
 *   6. unknown-skill   提到技能的行里，反引号名字是否有 `presets/agint/skills/<名>/SKILL.md`
 *   另有 2 条跨行判定：
 *   7. duplicate-rule  归一化后完全相同的规则出现两次（重复=白占每轮预算）
 *   8. no-memory-evidence（--memory）规则里的特征词在 agint.json 记忆表里 0 命中
 *      ⚠️ 只报「没找到」，不报「这条规则错」—— 记忆不是规则的唯一来源
 *
 * ── 输出契约：怎么被进化功能发现 ────────────────────────────────────────────
 * 默认只打印人读报告，**不写任何文件**。三种机器可读出口：
 *
 *   --json         完整结构化报告（stdout）
 *   --out <file>   同上，落盘（供将来 cron job / 面板读）
 *   --evolve-plan  输出一串 `agint.evolution.addFailure` 的**实参**（JSON 数组）
 *
 * ⚠️ 为什么是 addFailure 而不是直接造提案：
 *   `agint.mutator` 的 findings 表唯一写入口是 `validate()`（见 mutator/lib/index.js:453
 *   起的 4 条提案形态校验），塞进去属于滥用该表语义；driver 自己在
 *   `recordFailure()` 里也写明了「落在 evolve 而不是 mutator.findings」
 *   （evolution-driver/lib/index.js:2669-2700）。正当路径是
 *   `agint.evolution.addFailure({pattern, category, severity, evidence})` —— 它直接喂
 *   self-model 与 evolve 循环，处置方式与 sandbox 插件的 `sandbox-smoke-failed:*` 一致。
 *
 * ⚠️ pattern 必须**稳定**：addFailure 按 pattern 文本去重（evolution-memory/lib/index.js:367
 *   起，命中则 occurrences+1）。所以这里用 `agents-rule-audit:<check>:<target>`，
 *   同一问题反复检出只会涨 occurrences，不会每次新增一行污染能力图谱
 *   （failure_pattern 按**行**计，7 天窗，阈值 2 —— 见 AGENTS.md 能力图谱口径）。
 *
 * ⚠️ 为什么不输出 mutate 提案草案：`PROMPT_MUTATION` 的 payload 要 `promptId`
 *   匹配 `^[a-z][a-z0-9-]{2,30}$` 且必须带 `failureId`（mutator/lib/schema.js:44-49, 75），
 *   AGENTS.md 既不是 prompt id、这里也还没有 failure 行 id。硬凑出来的草案过不了
 *   `validate()`，属于「看起来能自动」的假自动化。提案该由 driver 用真 failure 行去提。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node bin/agents-rule-audit.mjs                    # 人读报告；有 block 则 exit 1
 *   node bin/agents-rule-audit.mjs --json             # 结构化
 *   node bin/agents-rule-audit.mjs --evolve-plan      # addFailure 实参数组
 *   node bin/agents-rule-audit.mjs --strict           # warn 也算失败
 *   node bin/agents-rule-audit.mjs --memory           # 追加记忆证据核对
 *   node bin/agents-rule-audit.mjs --file presets/agint/skills/x/SKILL.md
 *
 * 退出码：0 = 无 block（warn/info 允许）；1 = 有 block（或 --strict 下有 warn）；
 *        2 = 用法/内部错误。
 *
 * ── 设计约束 ────────────────────────────────────────────────────────────────
 * · 零依赖（仓库无 node_modules 也能跑）
 * · 只读：默认不写盘；--out 才写，且只写你指定的那个文件
 * · 可被进程内复用：`import { auditRules } from './agents-rule-audit.mjs'`
 *   （将来若做成 agint-cron job，直接 import 这个函数，不用 spawn 子进程）
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RULE_FILE = 'AGENTS.md';

/** 只会出现在规则文档里的强前缀；命中它才算「路径」，避免把普通词组当文件 */
const PATH_PREFIXES = ['docs/', 'bin/', 'plugins/', 'presets/', 'eval/', 'install/', 'test/', 'scripts/', 'storages/', 'wiki/', 'agint-presets/'];
/** 机器特有绝对路径：用户主目录 / 挂载点 / 自定义安装位（系统路径不算） */
const HOST_SPECIFIC_POSIX = /^\/(?:home|Users|root|mnt|media|Volumes|opt\/(?:apps|home))\//;

const SEV_ORDER = { block: 0, warn: 1, info: 2 };

// ── 真源索引 ───────────────────────────────────────────────────────────────

function readText(p) {
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

/** cron job id 清单：jobs.js 里 `id: 'x'`
 *  ⚠️ 用宽松匹配：fixture 里曾写成 `{ id: 'x' }` 单行对象，要求行首的版本就报 0 个 id，
 *  进而把 29 个真实 id 全报成「不存在」—— 解析器自己不健壮时产生的假阳性比不做检查更呑。
 */
function loadCronJobIds(repoRoot) {
  const src = readText(join(repoRoot, 'plugins/agint-cron/lib/jobs.js'));
  return new Set([...src.matchAll(/\bid:\s*'([a-z0-9][a-z0-9-]*)'/g)].map((m) => m[1]));
}

/** 技能目录名清单 */
function loadSkillIds(repoRoot) {
  try {
    return new Set(readdirSync(join(repoRoot, 'presets/agint/skills'), { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name));
  } catch { return new Set(); }
}

/**
 * 服务根清单：扫所有 plugin 的 `ctx.provide('agint.x.y')`，取前两段（`agint.x`）。
 * 只核对到「服务根存在」这一层：方法名清单要靠解析运行时对象，静态扫不可靠，
 * 硬报方法不存在会制造假阳性。
 */
function loadServiceRoots(repoRoot) {
  const roots = new Set();
  const dir = join(repoRoot, 'plugins');
  let names = [];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return roots; }
  for (const n of names) {
    const src = readText(join(dir, n, 'lib/index.js'));
    if (!src) continue;
    for (const m of src.matchAll(/ctx\.provide\('(agint\.[a-zA-Z0-9_]+)(?:\.[a-zA-Z0-9_]+)*'/g)) roots.add(m[1]);
  }
  return roots;
}

/** wiki 是独立克隆：<repoRoot>.wiki（GitHub wiki 的 clone 目录命名规则） */
function detectWikiRoot(repoRoot) {
  const p = repoRoot.replace(/[\\/]+$/, '') + '.wiki';
  return existsSync(p) ? p : null;
}

function buildContext(repoRoot) {
  return {
    repoRoot,
    // AGENTS.md 里的 `wiki/x.md` 相对该克隆根，不是仓库内目录。未 clone 时
    // **不能**当“路径不存在”报 —— 那是换机/未 clone 的正常状态，硬报会制造假阳性。
    wikiRoot: detectWikiRoot(repoRoot),
    cronJobIds: loadCronJobIds(repoRoot),
    skillIds: loadSkillIds(repoRoot),
    serviceRoots: loadServiceRoots(repoRoot),
    pathExistsCache: new Map(),
    wikiSkipped: 0,
  };
}

// ── 规则抽取 ───────────────────────────────────────────────────────────────

const RULE_LINE = /^\s*(?:[-*+]\s+|\d+\.\s+|>\s*|\|)/;

/**
 * 把文档切成「规则单元」。只取有实义的行：
 * 列表项、编号步骤、引用块、表格行（分隔行 |---|--- 跳过）、以及含反引号的普通行。
 */
export function extractRules(text) {
  const lines = text.split(/\r?\n/);
  const rules = [];
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t) return;
    if (/^#{1,6}\s/.test(t)) return;                       // 标题不是规则
    if (/^\|[\s:|-]+\|$/.test(t)) return;                  // 表格分隔行
    const isRule = RULE_LINE.test(line) || t.includes('`');
    if (!isRule) return;
    rules.push({ line: i + 1, text: t, tokens: extractTokens(t) });
  });
  return rules;
}

/** 反引号内的 token；带上 index 以便判定“这个反引号前面紧跟着 cron/时间” */
export function extractTokens(text) {
  const out = [];
  for (const m of text.matchAll(/`([^`\n]{1,200})`/g)) {
    const raw = m[1].trim();
    if (!raw) continue;
    out.push({ raw, kind: classifyToken(raw), index: m.index ?? 0 });
  }
  return out;
}

function classifyToken(raw) {
  if (/^https?:/i.test(raw)) return 'link';
  // “本机绝对路径”指的是**这台机器特有的**那些（盘符 / 用户主目录 / 自定义安装位），
  // 不是所有 `/` 开头的路径：`/proc/<pid>/environ`、`/etc/hosts`、`/usr/bin` 这类
  // 系统路径写进入库文档是正常的，首版把它们全报成了红线违规（假阳性）。
  if (/^[A-Za-z]:[\\/]/.test(raw) || HOST_SPECIFIC_POSIX.test(raw)) return 'host-absolute';
  if (raw.startsWith('$') || raw.startsWith('~')) return 'host-dependent';
  if (/^(node|npx|dsh)\s+/.test(raw)) return 'command';
  const bare = stripPunct(raw);
  if (PATH_PREFIXES.some((p) => bare.startsWith(p))) return 'path';
  // ⚠️ 不再把「含斜杠 + 像文件」一律当仓库路径：`lib/index.js`、`plugins/x/lib/index.js`
  //    这类是插件内部的相对角落，对仓库根不存在是正常的（首版误报过 `lib/index.js`）。
  //    只有命中上面 PATH_PREFIXES 的才算“相对仓库根”。
  if (/^agint\.[a-zA-Z]/.test(bare)) return 'service';
  return 'ident';
}

function stripPunct(s) {
  return s.replace(/[，。；：、）】」』"'!?,;:)\]}]+$/g, '').replace(/^[（【「『"'([]+/g, '');
}

// ── 检查器 ─────────────────────────────────────────────────────────────────

function push(list, f) { list.push(f); return list; }

function checkPath(token, rule, ctx, out) {
  const raw = stripPunct(token.raw);
  const cleaned = raw.replace(/[#?].*$/, '').replace(/:\d+(-\d+)?$/, '').replace(/\/$/, '');
  if (!cleaned) return;

  // `wiki/x.md` 相对 **wiki 克隆根**，不是仓库内目录：文档里写 `D:\DSH\wiki\` 是那台机器
  // 上克隆的位置，`wiki/xxx.md` 只是「克隆根下的 xxx.md」。所以去掉前缀再解析。
  const isWiki = cleaned.startsWith('wiki/');
  if (isWiki && !ctx.wikiRoot) { ctx.wikiSkipped += 1; return; }
  const base = isWiki ? ctx.wikiRoot : ctx.repoRoot;
  const rel = isWiki ? cleaned.slice('wiki/'.length) : cleaned;
  const display = isWiki ? `wiki/${rel}` : rel;

  // 通配（docs/plugins/agint-*.md）：只核对父目录存在 —— 通配本身零命中是常态
  if (rel.includes('*')) {
    const dir = rel.slice(0, rel.lastIndexOf('/'));
    if (!existsSync(join(base, dir))) {
      push(out, finding('block', 'stale-path', rule, raw,
        `通配引用的父目录不存在：${display} 的上级 ${dir || '.'}/`,
        `路径来自 ${rule.line} 行的反引号 token`));
    }
    return;
  }

  const abs = join(base, rel);
  let ok = ctx.pathExistsCache.get(abs);
  if (ok === undefined) {
    try { ok = existsSync(abs) && (statSync(abs).isDirectory() || statSync(abs).isFile()); } catch { ok = false; }
    ctx.pathExistsCache.set(abs, ok);
  }
  if (!ok) {
    push(out, finding('warn', 'stale-path', rule, raw,
      `引用的路径不存在：${display}`,
      `相对${isWiki ? ' wiki 克隆' : '仓库根'}解析；其上级 ${pathDirOf(rel)} 存在=${existsSync(join(base, pathDirOf(rel)))}`));
  }
}

function pathDirOf(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '.' : p.slice(0, i);
}

function checkCommand(token, rule, ctx, out) {
  const m = /^(?:node|npx|dsh)\s+(\S+\.(?:mjs|js|cjs|sh))/.exec(stripPunct(token.raw));
  if (!m) return;
  const script = m[1].replace(/^\.\//, '');
  if (!existsSync(join(ctx.repoRoot, script))) {
    push(out, finding('block', 'stale-command', rule, token.raw,
      `命令指向的脚本不存在：${script}`, '反引号命令已失效，照抄执行会立即报错'));
  }
}

function checkHostAbsolute(token, rule, ctx, out) {
  const raw = stripPunct(token.raw);
  push(out, finding('warn', 'host-absolute', rule, raw,
    '入库文件里出现本机绝对路径',
    '两机共用同一仓库：绝对路径对另一台机器是 outright 错误（AGENTS.md 红线原文）'));
}

function checkService(token, rule, ctx, out) {
  const bare = stripPunct(token.raw);
  const segs = bare.split('.');
  const root = segs.slice(0, 2).join('.');
  if (!ctx.serviceRoots.has(root)) {
    push(out, finding('warn', 'unknown-service', rule, bare,
      `没有插件 provide('${root}.*')`,
      `已扫到 ${ctx.serviceRoots.size} 个服务根，均不含 ${root}`));
  }
}

function checkCronInLine(rule, ctx, out) {
  if (!/cron|定时|job|每日|每周/i.test(rule.text)) return;
  // 真源读不到（文件不存在 / 格式变了）：不判定。报一堆“id 不存在”比不报更差。
  if (ctx.cronJobIds.size === 0) return;
  for (const tk of rule.tokens) {
    if (tk.kind !== 'ident') continue;
    const bare = stripPunct(tk.raw);
    if (!/^[a-z][a-z0-9_-]*$/.test(bare)) continue;
    // 只判「反引号前面紧跟着 cron / job / 时刻」的 token。
    // 首版按「整行含 cron」判定，结果把「host 版本、cron tick … 自查见技能 `check-soundness`」
    // 里的技能名报成了不存在的 cron job —— 同一条长句里两个不相干的词不能互相牵连。
    // 已知限制：写到「笔误 `x`」这种远离关键词的句式不会被检出（宁可漏报，不要假阳性）。
    const prefix = rule.text.slice(0, tk.index);
    if (!/(?:cron|job|schedule|每日|每周|周[一二三四五六日]|[0-2]?\d:\d\d)\s*[:：]?\s*$/i.test(prefix)) continue;
    if (ctx.cronJobIds.has(bare)) continue;
    // 与已知 id 仅差下划线/连字符时，明确指出正确写法 —— 这是最高频的一类笔误
    const near = [...ctx.cronJobIds].find((id) => id.replace(/-/g, '_') === bare.replace(/-/g, '_'));
    push(out, finding('warn', 'unknown-cron', rule, bare,
      near ? `cron job id 写错：应为 \`${near}\`` : `jobs.js 里没有 id 为 \`${bare}\` 的 job`,
      `真源 plugins/agint-cron/lib/jobs.js 共 ${ctx.cronJobIds.size} 个 id`));
  }
}

function checkSkillInLine(rule, ctx, out) {
  if (!/技能|skill|SKILL/i.test(rule.text)) return;
  if (ctx.skillIds.size === 0) return;
  for (const tk of rule.tokens) {
    if (tk.kind !== 'ident') continue;
    const bare = stripPunct(tk.raw);
    if (!/^[a-z][a-z0-9-]{2,}$/.test(bare)) continue;
    if (ctx.skillIds.has(bare)) continue;
    // 只报「像技能名但目录不存在」的：长度 ≥3 且含连字符或以 skill 结尾
    if (!bare.includes('-') && !/skill/i.test(bare)) continue;
    push(out, finding('warn', 'unknown-skill', rule, bare,
      `presets/agint/skills/ 下没有 ${bare}/SKILL.md`,
      `真源目录共 ${ctx.skillIds.size} 个技能`));
  }
}

function checkDuplicate(rules, out) {
  const seen = new Map();
  for (const r of rules) {
    const key = r.text
      .replace(/[`*_>|\-]/g, '')
      .replace(/\s+/g, '')
      .replace(/[，。；：、（）()【】「」"'!?,;:]/g, '')
      .toLowerCase();
    if (key.length < 12) continue;                        // 太短的不算重复（如表格分隔）
    if (seen.has(key)) {
      const first = seen.get(key);
      push(out, finding('warn', 'duplicate-rule', r, r.text.slice(0, 60),
        `与第 ${first.line} 行内容重复（归一化后完全相同）`,
        `重复条目白占每轮注入预算：第 ${first.line} 行 / 第 ${r.line} 行`));
    } else {
      seen.set(key, r);
    }
  }
}

// ── 记忆证据（可选）────────────────────────────────────────────────────────

function loadMemoryEntries() {
  const home = process.env.AGINT_DATA_HOME || process.env.DSH_HOME || join(homedir(), '.dsh');
  const file = join(home, 'storages', 'agint.json');
  if (!existsSync(file)) return { file, entries: null };
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const t = j?.tables?.memory;
    const rows = Array.isArray(t) ? t : Object.values(t || {});
    return { file, entries: rows };
  } catch { return { file, entries: null }; }
}

function checkMemoryEvidence(rules, out, memory) {
  if (!memory.entries) {
    push(out, finding('info', 'memory-unavailable', { line: 0, text: '(全局)' }, memory.file,
      '读不到记忆表，跳过证据核对', `期望文件：${memory.file}`));
    return;
  }
  const blob = memory.entries.map((e) => String(e.content ?? '')).join('\n');
  const misses = [];
  for (const r of rules) {
    const terms = [
      ...r.tokens.filter((t) => t.kind !== 'link').map((t) => stripPunct(t.raw)),
      ...[...r.text.matchAll(/[\u4e00-\u9fa5]{4,}/g)].map((m) => m[0]),
    ].filter((t) => t.length >= 4).slice(0, 8);
    if (terms.length === 0) continue;
    if (!terms.some((t) => blob.includes(t))) misses.push({ line: r.line, terms });
  }
  // 汇总成**一条** info：65 条规则逐条报“无证据”会把报告淹成噪音，
  // 而这本来就只是参考信号（记忆不是规则的唯一来源）。
  if (misses.length === 0) return;
  const sample = misses.slice(0, 8).map((m) => `L${m.line}:${m.terms[0]}`).join(' / ');
  push(out, finding('info', 'no-memory-evidence', { line: 0, text: '(全局)' }, `memory:${misses.length} 条`,
    `${misses.length}/${rules.length} 条规则的特征词在记忆表中 0 命中（仅供参考，不代表规则有错）`,
    `样例 ${sample}${misses.length > 8 ? ' …' : ''}`));
}

// ── 汇总 ───────────────────────────────────────────────────────────────────

function finding(severity, check, rule, target, message, evidence) {
  return {
    id: `${check}:${target}`.slice(0, 160),
    severity,
    check,
    line: rule.line,
    rule: String(rule.text ?? '').slice(0, 160),
    target: String(target).slice(0, 120),
    message,
    evidence,
    // addFailure 用：稳定 pattern + 值域内的 category/severity
    evolve: {
      pattern: `agents-rule-audit:${check}:${String(target).slice(0, 100)}`,
      category: categoryFor(check),
      severity: severity === 'block' ? 'high' : 'medium',
      evidence: `AGENTS.md:${rule.line} ${message}（${evidence}）`.slice(0, 400),
    },
  };
}

function categoryFor(check) {
  if (check === 'unknown-service' || check === 'unknown-cron' || check === 'unknown-skill') return 'integration';
  if (check === 'duplicate-rule') return 'other';
  return 'correctness';
}

/**
 * 审计入口（可被进程内复用）。
 * @param {{file?: string, repoRoot?: string, memory?: boolean}} opts
 */
export function auditRules(opts = {}) {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const relFile = opts.file ?? DEFAULT_RULE_FILE;
  const absFile = resolve(repoRoot, relFile);
  const text = readText(absFile);
  if (!text) {
    return { ok: false, error: `读不到规则文件：${absFile}`, findings: [], stats: {} };
  }

  const ctx = buildContext(repoRoot);
  const rules = extractRules(text);
  const findings = [];

  for (const r of rules) {
    for (const tk of r.tokens) {
      if (tk.kind === 'path') checkPath(tk, r, ctx, findings);
      else if (tk.kind === 'command') checkCommand(tk, r, ctx, findings);
      else if (tk.kind === 'host-absolute') checkHostAbsolute(tk, r, ctx, findings);
      else if (tk.kind === 'service') checkService(tk, r, ctx, findings);
    }
    checkCronInLine(r, ctx, findings);
    checkSkillInLine(r, ctx, findings);
  }
  checkDuplicate(rules, findings);
  if (ctx.wikiSkipped > 0) {
    push(findings, finding('info', 'wiki-not-cloned', { line: 0, text: '(全局)' }, 'wiki/',
      `跳过 ${ctx.wikiSkipped} 条 wiki/ 引用：本机未 clone <repo>.wiki`,
      'wiki 是独立克隆，缺失属环境状态；clone 后重跑即可真正核对'));
  }
  if (opts.memory) checkMemoryEvidence(rules, findings, loadMemoryEntries());

  findings.sort((a, b) => (SEV_ORDER[a.severity] - SEV_ORDER[b.severity]) || (a.line - b.line));

  const counts = { block: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;

  return {
    ok: true,
    tool: 'agents-rule-audit',
    version: 1,
    generatedAt: new Date().toISOString(),
    file: relFile,
    stats: {
      rules: rules.length,
      tokens: rules.reduce((n, r) => n + r.tokens.length, 0),
      findings: counts,
      sources: {
        cronJobs: ctx.cronJobIds.size,
        skills: ctx.skillIds.size,
        serviceRoots: ctx.serviceRoots.size,
      },
    },
    findings,
  };
}

// ── CLI ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const o = { json: false, evolvePlan: false, strict: false, memory: false, out: null, file: null, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--evolve-plan') o.evolvePlan = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--memory') o.memory = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--out') o.out = argv[++i] ?? null;
    else if (a === '--file') o.file = argv[++i] ?? null;
    else if (a === '--help' || a === '-h') o.help = true;
    else o.unknown = a;
  }
  return o;
}

function renderHuman(rep) {
  const lines = [];
  lines.push(`规则体检：${rep.file}`);
  lines.push(`规则 ${rep.stats.rules} 条 / token ${rep.stats.tokens} 个 — block ${rep.stats.findings.block} · warn ${rep.stats.findings.warn} · info ${rep.stats.findings.info}`);
  lines.push(`真源：cron ${rep.stats.sources.cronJobs} 个 id / 技能 ${rep.stats.sources.skills} 个 / 服务根 ${rep.stats.sources.serviceRoots} 个`);
  if (rep.findings.length === 0) {
    lines.push('', '未发现问题。');
    return lines.join('\n');
  }
  for (const sev of ['block', 'warn', 'info']) {
    const group = rep.findings.filter((f) => f.severity === sev);
    if (group.length === 0) continue;
    lines.push('', `── ${sev} (${group.length}) ──`);
    for (const f of group) {
      lines.push(`[${f.check}] ${rep.file}:${f.line}  \`${f.target}\``);
      lines.push(`  ${f.message}`);
      lines.push(`  · ${f.evidence}`);
    }
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node bin/agents-rule-audit.mjs [--json|--evolve-plan] [--memory] [--strict] [--out FILE] [--file PATH]');
    process.exit(0);
  }
  if (args.unknown) {
    console.error(`未知参数：${args.unknown}（--help 查看用法）`);
    process.exit(2);
  }

  const rep = auditRules({ file: args.file ?? DEFAULT_RULE_FILE, memory: args.memory });
  if (!rep.ok) {
    console.error(rep.error);
    process.exit(2);
  }

  if (args.evolvePlan) {
    // 只输出 addFailure 实参：schema 由 agint.evolution-memory/lib/schema.js 定
    const plan = rep.findings
      .filter((f) => f.severity !== 'info')
      .slice(0, 5)
      .map((f) => f.evolve);
    console.log(JSON.stringify(plan, null, 2));
  } else if (args.json) {
    console.log(JSON.stringify(rep, null, 2));
  } else if (!args.quiet) {
    console.log(renderHuman(rep));
  }

  if (args.out) {
    writeFileSync(resolve(args.out), `${JSON.stringify(rep, null, 2)}\n`, 'utf8');
    if (!args.quiet) console.error(`报告已写入 ${resolve(args.out)}`);
  }

  const fail = rep.stats.findings.block > 0 || (args.strict && rep.stats.findings.warn > 0);
  process.exit(fail ? 1 : 0);
}
