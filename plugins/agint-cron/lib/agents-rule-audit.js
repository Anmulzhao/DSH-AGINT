/**
 * 规则文件体检器（agents-rule-audit）—— AGENTS.md 的「引用是否还成立」
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────────
 * AGENTS.md 是每轮注入的守则，99 次提交里绝大多数由人改。它的失效模式不是「写错」，
 * 而是**写对过、后来对象没了**：路径被删、脚本改名、cron job 改 id、服务改名。
 * 这类错误在运行时**完全静默** —— agent 读到一条指不到的路径，只会照着猜。
 *
 * 2026-12-05 拆 LOCAL-STATE 哨兵时就手工抓到两处：
 *   · 「数量看文末实况块」—— 块已删除
 *   · 「Cordis 插件本机实时版本看 AGENTS.local.md」—— 版本明细已移出该文件
 * 两次都是人肉回读全文才发现的。本模块把这件事变成可重复执行的一步。
 *
 * ── 判据（只做能机器判定的，绝不做「措辞好不好」的判断）──────────────────
 * 每条规则 = 文件里的一行（列表项 / 编号步骤 / 引用行 / 表格行）。对其中反引号包裹的
 * token 做 6 类核对，每一类都有明确真源：
 *
 *   1. stale-path      反引号里的仓库相对路径是否还存在（支持 `agint-*` 通配）
 *   2. stale-command   `node bin/xxx.mjs` 指向的脚本是否存在（block）
 *   3. host-absolute   本机绝对路径（`D:\...`、`/home/...`）不该出现在入库文件
 *   4. unknown-service `agint.xxx.yyy` 的服务根是否真的有 `ctx.provide('agint.xxx.*')`
 *   5. unknown-cron    提到 cron 的行里，反引号 id 是否在 jobs.js 的 id 清单里
 *   6. unknown-skill   提到技能的行里，反引号名字是否有 `presets/agint/skills/<名>/SKILL.md`
 *   另有 2 条跨行判定：
 *   7. duplicate-rule  归一化后完全相同的规则出现两次（重复=白占每轮预算）
 *   8. no-memory-evidence（opt-in）规则里的特征词在 agint.json 记忆表里 0 命中
 *      ⚠️ 只报「没找到」，不报「这条规则错」—— 记忆不是规则的唯一来源
 *
 * ── 两个入口 ────────────────────────────────────────────────────────────────
 *   auditRules({repoRoot, file})        纯函数，只读，返回报告（CLI 与 job 共用）
 *   runAgentsRuleAudit({repoRoot, ...}) 上面 + 把 block/warn 喂给
 *                                       `agint.evolution.addFailure`（job 用）
 *
 * ⚠️ 为什么喂 addFailure 而不是直接造提案：
 *   `agint.mutator` 的 findings 表唯一写入口是 `validate()`；driver 自己在
 *   `recordFailure()` 里也写明「落在 evolve 而不是 mutator.findings」
 *   （evolution-driver/lib/index.js:2669-2700）。正当路径是
 *   `agint.evolution.addFailure({pattern, category, severity, evidence})` —— 它直接喂
 *   self-model 与 evolve 循环，处置方式与 sandbox 插件的 `sandbox-smoke-failed:*` 一致。
 *
 * ⚠️ pattern 必须**稳定**：addFailure 按 pattern 文本去重（命中则 occurrences+1）。
 *   所以用 `agents-rule-audit:<check>:<target>`，同一问题反复检出只涨 occurrences，
 *   不会每次新增一行污染能力图谱（failure_pattern 按**行**计，7 天窗，阈值 2）。
 *
 * ⚠️ 为什么不输出 mutate 提案草案：`PROMPT_MUTATION` 的 payload 要 `promptId`
 *   匹配 `^[a-z][a-z0-9-]{2,30}$` 且必须带 `failureId`（mutator/lib/schema.js:44-49, 75），
 *   AGENTS.md 既不是 prompt id、这里也还没有 failure 行 id。硬凑出来的草案过不了
 *   `validate()`，属于「看起来能自动」的假自动化。提案该由 driver 用真 failure 行去提。
 *
 * ── 设计约束 ────────────────────────────────────────────────────────────────
 * · 零依赖（只用 node 内置模块）：本文件会被整目录部署到 `.agint-bundle`，
 *   那里没有仓库的 node_modules，也没有 bin/ 目录（⛔ 插件不能 import 仓库脚本）
 * · 只读：不写任何文件。报告落 cron_state 的 result summary
 * · 假阳性即事故：真源读不到时**不判定**（解析器自己不健壮时报出的红比不报更贵）
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 只会出现在规则文档里的强前缀；命中它才算「路径」，避免把普通词组当文件 */
const PATH_PREFIXES = ['docs/', 'bin/', 'plugins/', 'presets/', 'eval/', 'install/', 'test/', 'scripts/', 'storages/', 'wiki/', 'agint-presets/'];
/** 机器特有绝对路径：用户主目录 / 挂载点 / 自定义安装位（系统路径不算） */
const HOST_SPECIFIC_POSIX = /^\/(?:home|Users|root|mnt|media|Volumes|opt\/(?:apps|home))\//;

const SEV_ORDER = { block: 0, warn: 1, info: 2 };
export const DEFAULT_RULE_FILE = 'AGENTS.md';

// ── 真源索引 ───────────────────────────────────────────────────────────────

function readText(p) {
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

/** cron job id 清单：jobs.js 里 `id: 'x'`
 *  ⚠️ 用宽松匹配：fixture 里曾写成 `{ id: 'x' }` 单行对象，要求行首的版本就报 0 个 id，
 *  进而把 29 个真实 id 全报成「不存在」—— 解析器自己不健壮时产生的假阳性比不做检查更贵。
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
  const p = String(repoRoot).replace(/[\\/]+$/, '') + '.wiki';
  return existsSync(p) ? p : null;
}

function buildContext(repoRoot, fileLabel) {
  return {
    repoRoot,
    fileLabel,
    // 规则文档里的 `wiki/x.md` 相对该克隆根，不是仓库内目录。未 clone 时
    // **不能**当"路径不存在"报 —— 那是换机/未 clone 的正常状态，硬报会制造假阳性。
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
// 约定：每个 checker 收到 (token, rule, ctx, out) 并把 finding push 进 out。
// finding() 需要 ctx 只为标注「哪份文件第几行」，所以一路透传，不做全局态。

function finding(severity, check, rule, target, message, evidence, ctx) {
  const where = ctx?.fileLabel ?? DEFAULT_RULE_FILE;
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
      evidence: `${where}:${rule.line} ${message}（${evidence}）`.slice(0, 400),
    },
  };
}

function checkPath(token, rule, ctx, out) {
  const raw = stripPunct(token.raw);
  const cleaned = raw.replace(/[#?].*$/, '').replace(/:\d+(-\d+)?$/, '').replace(/\/$/, '');
  if (!cleaned) return;

  // `wiki/x.md` 相对 **wiki 克隆根**，不是仓库内目录：文档里写的那台机器上克隆的
  // 绝对位置不算数，`wiki/xxx.md` 只是「克隆根下的 xxx.md」。所以去掉前缀再解析。
  const isWiki = cleaned.startsWith('wiki/');
  if (isWiki && !ctx.wikiRoot) { ctx.wikiSkipped += 1; return; }
  const base = isWiki ? ctx.wikiRoot : ctx.repoRoot;
  const rel = isWiki ? cleaned.slice('wiki/'.length) : cleaned;
  const display = isWiki ? `wiki/${rel}` : rel;

  // 通配（docs/plugins/agint-*.md）：只核对父目录存在 —— 通配本身零命中是常态
  if (rel.includes('*')) {
    const dir = rel.slice(0, rel.lastIndexOf('/'));
    if (!existsSync(join(base, dir))) {
      out.push(finding('block', 'stale-path', rule, raw,
        `通配引用的父目录不存在：${display} 的上级 ${dir || '.'}/`,
        `路径来自 ${ctx.fileLabel}:${rule.line} 的反引号 token`, ctx));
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
    out.push(finding('warn', 'stale-path', rule, raw,
      `引用的路径不存在：${display}`,
      `相对${isWiki ? ' wiki 克隆' : '仓库根'}解析；其上级 ${pathDirOf(rel)} 存在=${existsSync(join(base, pathDirOf(rel)))}`, ctx));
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
    out.push(finding('block', 'stale-command', rule, token.raw,
      `命令指向的脚本不存在：${script}`, '反引号命令已失效，照抄执行会立即报错', ctx));
  }
}

function checkHostAbsolute(token, rule, ctx, out) {
  const raw = stripPunct(token.raw);
  out.push(finding('warn', 'host-absolute', rule, raw,
    '入库文件里出现本机绝对路径',
    '两机共用同一仓库：绝对路径对另一台机器是 outright 错误（AGENTS.md 红线原文）', ctx));
}

function checkService(token, rule, ctx, out) {
  const bare = stripPunct(token.raw);
  const root = bare.split('.').slice(0, 2).join('.');
  if (!ctx.serviceRoots.has(root)) {
    out.push(finding('warn', 'unknown-service', rule, bare,
      `没有插件 provide('${root}.*')`,
      `已扫到 ${ctx.serviceRoots.size} 个服务根，均不含 ${root}`, ctx));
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
    if (!/(?:cron|job|schedule|每日|每周|周[一二三四五六日]|[0-2]?\d[:：]\d\d)\s*[:：]?\s*$/i.test(prefix)) continue;
    if (ctx.cronJobIds.has(bare)) continue;
    // 与已知 id 仅差下划线/连字符时，明确指出正确写法 —— 这是最高频的一类笔误
    const near = [...ctx.cronJobIds].find((id) => id.replace(/-/g, '_') === bare.replace(/-/g, '_'));
    out.push(finding('warn', 'unknown-cron', rule, bare,
      near ? `cron job id 写错：应为 \`${near}\`` : `jobs.js 里没有 id 为 \`${bare}\` 的 job`,
      `真源 plugins/agint-cron/lib/jobs.js 共 ${ctx.cronJobIds.size} 个 id`, ctx));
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
    out.push(finding('warn', 'unknown-skill', rule, bare,
      `presets/agint/skills/ 下没有 ${bare}/SKILL.md`,
      `真源目录共 ${ctx.skillIds.size} 个技能`, ctx));
  }
}

function checkDuplicate(rules, ctx, out) {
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
      out.push(finding('warn', 'duplicate-rule', r, r.text.slice(0, 60),
        `与第 ${first.line} 行内容重复（归一化后完全相同）`,
        `重复条目白占每轮注入预算：第 ${first.line} 行 / 第 ${r.line} 行`, ctx));
    } else {
      seen.set(key, r);
    }
  }
}

function categoryFor(check) {
  if (check === 'unknown-service' || check === 'unknown-cron' || check === 'unknown-skill') return 'integration';
  if (check === 'duplicate-rule') return 'other';
  return 'correctness';
}

// ── 记忆证据（可选）────────────────────────────────────────────────────────

/** 记忆表在运行时存储域里；这里只读快照，读不到就明说，不猜路径 */
export function defaultMemoryFile() {
  const home = process.env.AGINT_DATA_HOME || process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'storages', 'agint.json');
}

function loadMemoryEntries(memoryFile) {
  const file = memoryFile || defaultMemoryFile();
  if (!existsSync(file)) return { file, entries: null };
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const t = j?.tables?.memory;
    const rows = Array.isArray(t) ? t : Object.values(t || {});
    return { file, entries: rows };
  } catch { return { file, entries: null }; }
}

function checkMemoryEvidence(rules, ctx, out, memory) {
  if (!memory.entries) {
    out.push(finding('info', 'memory-unavailable', { line: 0, text: '(全局)' }, memory.file,
      '读不到记忆表，跳过证据核对', `期望文件：${memory.file}`, ctx));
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
  out.push(finding('info', 'no-memory-evidence', { line: 0, text: '(全局)' }, `memory:${misses.length} 条`,
    `${misses.length}/${rules.length} 条规则的特征词在记忆表中 0 命中（仅供参考，不代表规则有错）`,
    `样例 ${sample}${misses.length > 8 ? ' …' : ''}`, ctx));
}

// ── 入口 ───────────────────────────────────────────────────────────────────

/**
 * 审计入口（纯函数、只读）。
 * @param {{repoRoot: string, file?: string, memory?: boolean, memoryFile?: string}} opts
 */
export function auditRules(opts = {}) {
  const repoRoot = opts.repoRoot;
  if (!repoRoot) {
    return { ok: false, error: 'auditRules: repoRoot 必填（没有仓库根就无法核对任何引用）', findings: [], stats: {} };
  }
  const relFile = opts.file ?? DEFAULT_RULE_FILE;
  // --file 可能是绝对路径（CLI 允许），resolve 对两种都成立
  const absFile = resolve(repoRoot, relFile);
  const text = readText(absFile);
  if (!text) return { ok: false, error: `读不到规则文件：${absFile}`, findings: [], stats: {} };

  const ctx = buildContext(repoRoot, relFile);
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
  checkDuplicate(rules, ctx, findings);
  if (ctx.wikiSkipped > 0) {
    findings.push(finding('info', 'wiki-not-cloned', { line: 0, text: '(全局)' }, 'wiki/',
      `跳过 ${ctx.wikiSkipped} 条 wiki/ 引用：本机未 clone <repo>.wiki`,
      'wiki 是独立克隆，缺失属环境状态；clone 后重跑即可真正核对', ctx));
  }
  if (opts.memory) checkMemoryEvidence(rules, ctx, findings, loadMemoryEntries(opts.memoryFile));

  findings.sort((a, b) => (SEV_ORDER[a.severity] - SEV_ORDER[b.severity]) || (a.line - b.line));

  const counts = { block: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;

  return {
    ok: true,
    tool: 'agents-rule-audit',
    version: 2,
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

/**
 * job 入口：审计 + 把 block/warn 喂给进化记忆（同一 pattern 只涨 occurrences）。
 *
 * @param {{repoRoot:string, file?:string, evolution?:object, maxEvolve?:number}} opts
 *   evolution 传 `services['agint.evolution']`；缺席时照常审计，但不落库（结果里写明）。
 */
export async function runAgentsRuleAudit(opts = {}) {
  const rep = auditRules({ repoRoot: opts.repoRoot, file: opts.file });
  // 读不到规则文件是**能力不可用**，不是「今天没问题」—— 必须显式抛错（K134）
  if (!rep.ok) throw new Error(`agents-rule-audit: ${rep.error}`);

  const maxEvolve = Number.isInteger(opts.maxEvolve) ? opts.maxEvolve : 5;
  const feed = rep.findings.filter((f) => f.severity !== 'info').slice(0, maxEvolve);
  const out = { attempted: feed.length, wrote: 0, deduped: 0, failed: [], skipped: null };

  const evolution = opts.evolution;
  if (feed.length > 0 && typeof evolution?.addFailure !== 'function') {
    // 只审计不落库：写进结果，别让它看起来像「已上报」
    out.skipped = 'agint.evolution 未挂载（addFailure 不可用）⇒ 仅审计，未落库';
  } else {
    for (const f of feed) {
      try {
        const r = await evolution.addFailure(f.evolve);
        out.wrote += 1;
        if (r && r._deduped) out.deduped += 1;
      } catch (e) {
        out.failed.push(`${f.check}:${f.target}`.slice(0, 80) + ` — ${(e && e.message ? e.message : String(e))}`.slice(0, 120));
      }
    }
  }

  return {
    ok: true,
    summary: {
      rules: rep.stats.rules,
      tokens: rep.stats.tokens,
      block: rep.stats.findings.block,
      warn: rep.stats.findings.warn,
      info: rep.stats.findings.info,
      evolved: out.wrote,
      deduped: out.deduped,
      failed: out.failed.length,
      top: rep.findings.filter((f) => f.severity !== 'info').slice(0, 5).map((f) => `${f.check}:${f.target}`.slice(0, 100)),
    },
    evolveWrites: out,
    findings: rep.findings,
    stats: rep.stats,
  };
}

/** 一行摘要（人读 / 日志用） */
export function summarizeAudit(rep) {
  if (!rep || rep.ok === false) return `规则体检未执行：${rep?.error ?? '无结果'}`;
  const s = rep.stats?.findings ?? { block: 0, warn: 0, info: 0 };
  return `规则 ${rep.stats?.rules ?? 0} 条 → block ${s.block} · warn ${s.warn} · info ${s.info}`
    + (rep.evolveWrites ? `（落库 ${rep.evolveWrites.wrote} 条，去重 ${rep.evolveWrites.deduped}）` : '');
}
