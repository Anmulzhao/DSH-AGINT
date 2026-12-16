/**
 * agint-ov-strategy — AGINT × OpenViking 策略层（v0.2.0 + 未发版增补 / OV 1.0.1 MCP 工具面）。
 *
 * 定位（设计稿 proposals/agint-ov-strategy.md，2026-09-27 老板拍板；
 * 1.0.1 适配见 proposals/agint-ov-strategy-mcp-1.0.md v1.1，2026-12-04；
 * 工具面二次实测与 §8.3 纳入见同文件 v1.2，2026-12-05）：
 *   本插件是 AGINT 侧【唯一】消费缝（单缝原则 R1），职责五件：
 *     1. 经验沉淀写入（dream/diagnosis 等产物 → OV，write-through 投影）
 *     2. 按域过滤（scope 白名单 + 长度过滤，噪声不入库）
 *     3. 策略侧召回（不经过 pre-step 的显式查询入口）
 *     4. 规则检索（rule_search：静态体检升级为服务端口径；返回是约束不是证据）
 *     5. 技能包安装（add_skill：OV 上创建/替换技能的唯一入口）
 *   另加两条只读观测：OV MCP 工具调用镜像进 agint 总线（通路 A）、
 *   凭据目录 privacy_tree（只出引用，不出值）。
 *
 * 契约变更（0.5.x → 1.0.1）：
 *   官方 bundle 不再 ctx.provide('openvikingMemory')，改为挂载 MCP 工具面。
 *   ⇒ 取 runtime 的那套（stateFor/ensureState/enqueueWrite/enqueuePending/dispose、
 *   伪会话、runtime 方法包装）整族删除；改为 ctx.get('tools') → tools.get(name)。
 *   证据：OV 1.0.1 `index.mjs` inject=["agents","sessions","tools"]、`mcp.mjs:17-19`。
 *
 * 四条硬规则：
 *   R1 单缝原则    —— 全仓只有本插件 ctx.get('tools') 调 OV 工具，其他插件只消费 agint.ovStrategy
 *   R2 正本与投影  —— 本插件不持有 storageDomain；数据先由生产者落自己的域，本插件只投影
 *   R3 召回是增益不是依赖 —— recall/remember 全软失败，消费方必须可脱 OV 运转
 *   R4 不重建传输  —— 不自建 HTTP 客户端、不自建 drainer；只用官方 MCP 工具 + 有界重试
 *
 * 明确不消费（红线，见设计稿 §2）：
 *   ⛔ mcp__openviking__remember  —— 1.0.1 自述「提交后台抽取」：无 URI、无幂等、
 *      抽取结果不可判定（2026-12-04 实测：119ms 返回，5 分钟后按唯一 token 检索零命中）
 *   ⛔ runtime.capture() / ExternalProvider 插槽 —— 前者双写，后者 §10.7 已拍板不接
 *
 * 调用约定（与宿主契约的一处偏离，理由见 README）：
 *   走 `definition.execute(args, { signal })`，不走 `ctx.tools.execute({calls})`。
 *   后者会过 tools/pre-execute（agint-rules 的 ask/deny 会把背景投影静默丢掉）
 *   并触发本插件自己的 tools/post-execute（自己观察自己）。dsh 自身的 OV 适配
 *   （`mcp.mjs` fillHistorySession）也是直接调 definition.execute。
 *
 * 全软依赖（inject = []）：tools 与 agint.eventBus.* 都不进 inject，缺席照常 apply。
 * kill-switch：config enabled:false 或 env AGINT_OV_STRATEGY=off；出厂即开（K51）。
 *
 * Loader row（cordis.patch.yml 模板，本文件不挂载）：
 *   - insert:
 *       - id: agint-ov-strategy
 *         name: ./plugins/agint-ov-strategy/lib/index.js
 *         config: {}
 */

import { createHash } from 'node:crypto';

const name = 'agint-ov-strategy';
// 全软依赖：tools（OV 1.0.1 MCP 工具面）与 agint.eventBus.* 都不进 inject ——
// 二者缺席时本插件必须照常 apply（设计稿 §5 失败域隔离）。
const inject = [];

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  // scope 白名单：按域过滤（设计稿 §3.1 守卫 4）
  scopes: ['dream', 'diagnosis', 'evolution', 'manual'],
  // 自动沉淀订阅的 topic（总线精确匹配，无 wildcard；新 topic 显式加）
  autoTopics: ['dream.completed', 'diagnosis.completed'],
  // 文本长度过滤（§3.1 守卫 5）
  minTextLength: 20,
  maxTextLength: 4000,
  // 投影根。`viking://~` 是用户 home 别名（不要写死 viking://user/<uid>）。
  // 选 ~/resources/dsh-agint/projection 的依据：2026-11-30 存储规约 §2 把 resources
  // 指派给「文档、方案、索引、归档」，且 ~/resources/dsh-agint/ 已是 AGINT 文档落点；
  // 账户级 viking://resources/agint 会造出第三个 AGINT 根目录（实测那里已有 dsh-agint/）。
  projectionRoot: 'viking://~/resources/dsh-agint/projection',
  // 工具名随服务端升级重同步（OV README 明说），故暴露可覆盖
  writeTool: 'mcp__openviking__write',
  searchTool: 'mcp__openviking__search',
  // ── 提案 v1.2 §8.3 纳入的三个工具（2026-12-05）────────────────────────
  // 判据只有「运行时 tools.get(name) 存在与否」；版本范围与包号都不作判据（§8.5）。
  ruleTool: 'mcp__openviking__rule_search',
  skillTool: 'mcp__openviking__add_skill',
  privacyTool: 'mcp__openviking__privacy_tree',
  resolveTool: 'mcp__openviking__privacy_resolve',
  // 规则检索的适用概率阈值（对齐工具默认 0.65）
  ruleThreshold: 0.65,
  // ⚠️ 出厂关：开了之后服务面可以解出明文凭据，等于把单缝变成凭据分发口。
  // 默认拒绝，需要时由运维在 cordis 配置里显式打开（提案 §8.3「只读侧」的收紧）。
  allowPrivacyResolve: false,
  // SKILL.md 体积上限（add_skill 是整包替换，超限直接拒，不做截断）
  maxSkillBytes: 200000,
  // wait:true = 写到索引可见才返回（实测 resources 6.6s / events 1.6s）
  waitForIndex: true,
  // 有界重试：默认 1 次（共 2 次尝试）。单次上限由 OV 侧 mcpToolCallTimeoutMs（60s）管
  maxRetries: 1,
  // 召回预算（对齐 OV search.max_tokens 默认 1600）
  recallMaxTokens: 1600,
  // 为真时 recall 传 exclude_uris:[projectionRoot]，避免 AGINT 召回自己写的投影
  excludeOwnProjection: false,
  // 观测镜像：OV MCP 工具调用（通路 A，1.0.1 下唯一能看见官方工具流量的窗口）
  observe: true,
  toolNamePattern: 'viking|openviking',
});

// ── 计数器（内存级，status() 出口；重启清零，够用）────────────────────────
function makeCounters() {
  return {
    attempted: 0, succeeded: 0, failed: 0, recalled: 0, retried: 0,
    observedTool: 0,
    // 提案 v1.2 §8.3 三条新通路各自的计数（不复用上面四个，口径不同）
    rulesQueried: 0, skillsInstalled: 0, privacyQueried: 0,
  };
}

// ── topic payload → 记忆文本（自动沉淀策略，设计稿 §4）────────────────────
// 返回 { scope, text, traceId } 或 null（不记）。
function dreamSummary(payload) {
  const p = payload || {};
  const promoted = Number(p.countPromoted || 0);
  if (promoted <= 0) return null;                   // 空转 sweep 不记（§4 触发条件）
  const dedupe = p.dedupeStats && typeof p.dedupeStats === 'object'
    ? `；去重 dropped=${p.dedupeStats.dropped ?? '?'}`
    : '';
  const text = `dream sweep 完成：sweepId=${p.sweepId ?? '?'}；`
    + `候选=${p.countCandidates ?? 0} 门禁=${p.countGated ?? 0} 晋升=${promoted}`
    + `${p.diaryPath ? `；diary=${p.diaryPath}` : ''}${dedupe}`;
  return { scope: 'dream', text, traceId: p.sweepId ? String(p.sweepId) : undefined };
}

function diagnosisSummary(payload) {
  const p = payload || {};
  let roots = '';
  if (p.rootCauseDistribution && typeof p.rootCauseDistribution === 'object') {
    try { roots = JSON.stringify(p.rootCauseDistribution); } catch { roots = '{}'; }
  }
  const text = `诊断报告完成：reportId=${p.reportId ?? '?'}；`
    + `clusterCount=${p.clusterCount ?? 0}；rootCauseDistribution=${roots}`;
  return { scope: 'diagnosis', text, traceId: p.reportId ? String(p.reportId) : undefined };
}

const TOPIC_SUMMARIZERS = {
  'dream.completed': dreamSummary,
  'diagnosis.completed': diagnosisSummary,
};

// ── 失败分类（1.0.1 下没有 HTTP status 可判）──────────────────────────────
// MCP 工具失败由 dsh-mcp-client 抛 Error（isError 结果 → throw）。文本形态两类：
//   ① 业务错误带大写码前缀：`INVALID_URI: Invalid URI: …` / `NOT_FOUND: …`（确定性）
//   ② 参数校验：`Error executing tool write: 1 validation error for writeArguments`（确定性）
// 其余（超时/网络/EPIPE/进程挂了）按可重试处理。两类都只在同一工具上重试，不算重建传输。
const CODE_PREFIX_RE = /^([A-Z][A-Z_]{2,}):/;

function errorText(err) {
  return String(err?.message ?? err ?? '').trim();
}

function isDeterministicError(err) {
  const t = errorText(err);
  if (CODE_PREFIX_RE.test(t)) return true;
  return /validation error/i.test(t);
}

function errorCode(err) {
  const t = errorText(err);
  const hit = t.match(CODE_PREFIX_RE);
  if (hit) return hit[1].toLowerCase().replace(/_/g, '-');
  if (/validation error/i.test(t)) return 'invalid-args';
  if (/abort/i.test(t)) return 'aborted';
  return 'unknown';
}

// ── 投影 URI 与正文 ──────────────────────────────────────────────────────
// 幂等键 = scope + (traceId | sha256(text) 前 12 位)；日期只进文件名 ⇒ **同日内** replace
// 幂等（跨天重投影会落第二份，边界见 README）。为什么不全用日期做目录：每天一个目录会
// 按天膨胀，且与既有 ~/resources/dsh-agint/ 的平铺习惯不一致（存储规约 §6 是「主题在前、
// 日期在后」的文件名，不是日期目录）。
function sanitizeSegment(value, max) {
  const s = String(value ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, max) || 'na';
}

function todayLocal(now) {
  const d = now instanceof Date ? now : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function makeProjectionKey(scope, text, traceId) {
  if (typeof traceId === 'string' && traceId.trim()) return sanitizeSegment(traceId, 60);
  return createHash('sha256').update(`${scope}\0${text}`).digest('hex').slice(0, 12);
}

function buildProjectionUri(cfg, scope, key, now) {
  const root = String(cfg.projectionRoot || DEFAULT_CONFIG.projectionRoot).replace(/\/+$/, '');
  const s = sanitizeSegment(scope, 24);
  return `${root}/${s}/agint-${s}-${key}-${todayLocal(now)}.md`;
}

function renderProjectionDoc({ scope, text, key, traceId, at }) {
  return [
    '<!-- agint-ov-strategy projection',
    `  来源: AGINT agint.ovStrategy.remember（scope=${scope}）`,
    `  key: ${key}${traceId ? `；traceId: ${traceId}` : ''}`,
    `  生成: ${at}`,
    '  正本: AGINT 自己的存储域；本文件只是投影，不是正本（R2）',
    '-->',
    '',
    `# agint-${scope} ${key}`,
    '',
    `[${scope}] ${String(text).trim()}`,
    '',
  ].join('\n');
}

// ── MCP 工具返回值 → 文本 ────────────────────────────────────────────────
// 实测：write/search 的 outputSchema 是 {result:string} ⇒ dsh 侧 value 形如
//   { content:[{type:'text',text}], structuredContent:{ result: '…', error?: {code,…} } }
// read 这类没有 outputSchema 的工具则只有 content。
function valueText(value) {
  if (!value || typeof value !== 'object') return '';
  const sc = value.structuredContent;
  if (sc && typeof sc === 'object' && typeof sc.result === 'string') return sc.result;
  const blocks = Array.isArray(value.content) ? value.content : [];
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

// 业务错误可能以「成功结果 + structuredContent.error」出现（实测 isError 已置真，
// 但仍做防御：只认显式 error.code，不按文本猜）。
function valueError(value) {
  const sc = value?.structuredContent;
  if (!sc || typeof sc !== 'object') return null;
  const e = sc.error;
  if (!e || typeof e !== 'object') return null;
  return { code: typeof e.code === 'string' ? e.code : 'unknown', message: typeof e.message === 'string' ? e.message : '' };
}

// ── 召回结果解析（XML 风格标签，不是 JSON）─────────────────────────────────
// 实测 mode:'context' 返回形如：
//   <memory uri="…" type="resources" score="0.98" detail="uri" />
//   <memory uri="…" type="events" score="0.98" detail="full">\n# 标题\n正文…\n</memory>
// detail="uri" 时是自闭合、无正文；目录 URI 也会作为条目返回（消费方需容忍）。
const MEMORY_TAG_RE = /<memory\b([^>]*?)\/>|<memory\b([^>]*?)>([\s\S]*?)<\/memory>/g;

function tagAttr(attrs, key) {
  const m = String(attrs).match(new RegExp(`${key}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
}

function parseRecallEntries(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  for (const m of text.matchAll(MEMORY_TAG_RE)) {
    const attrs = m[1] ?? m[2] ?? '';
    const body = m[3] ?? '';
    const uri = tagAttr(attrs, 'uri');
    if (!uri) continue;                             // 畸形标签直接跳过（不猜）
    const score = Number(tagAttr(attrs, 'score'));
    const title = body ? (body.match(/^#\s+(.+)$/m)?.[1]?.trim() || null) : null;
    out.push({
      uri,
      type: tagAttr(attrs, 'type'),
      score: Number.isFinite(score) ? score : null,
      detail: tagAttr(attrs, 'detail'),
      ...(title ? { title } : {}),
    });
  }
  return out;
}

function apply(ctx, config) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  // kill-switch（K51：kill-switch ≠ 默认关；env 只做总闸，不做配置面）
  if (String(process.env.AGINT_OV_STRATEGY || '').toLowerCase() === 'off') {
    cfg.enabled = false;
  }

  let disposed = false;
  let busWired = false;
  let hookWired = false;
  const counters = makeCounters();
  const unsubscribers = [];

  ctx.effect(() => () => {
    disposed = true;
    for (const u of unsubscribers) {
      try { u(); } catch { /* 卸载互不连坐 */ }
    }
    unsubscribers.length = 0;
  });

  // ── 工具面取用：调用时取，绝不缓存（OV 工具表随服务端升级重同步）─────────
  const toolsService = () => (typeof ctx.get === 'function' ? ctx.get('tools') : null);

  /** @returns {{def?: object, reason?: string}} */
  function resolveTool(toolName) {
    const tools = toolsService();
    if (!tools || typeof tools.get !== 'function') return { reason: 'tools-unavailable' };
    let def = null;
    try { def = tools.get(toolName); } catch { def = null; }
    if (!def || typeof def.execute !== 'function') return { reason: `tool-missing:${toolName}` };
    return { def };
  }

  // 单次工具调用（不重试；重试策略在调用方，便于把 attempts 记进事件）
  async function callTool(toolName, args) {
    const resolved = resolveTool(toolName);
    if (resolved.reason) {
      return { ok: false, reason: resolved.reason, deterministic: true, attempts: 0 };
    }
    const controller = new AbortController();
    try {
      // 只传 { signal }：MCP 工具正文结果只读 exec.signal；图片结果才需要 exec.agent
      //（本插件不产生图片）。理由与代价见文件头「调用约定」。
      const value = await resolved.def.execute(args, { signal: controller.signal });
      const bizErr = valueError(value);
      if (bizErr) {
        return {
          ok: false,
          reason: `tool-call-failed:${String(bizErr.code).toLowerCase().replace(/_/g, '-')}`,
          message: bizErr.message,
          deterministic: true,
          attempts: 1,
        };
      }
      return { ok: true, value, attempts: 1 };
    } catch (err) {
      return {
        ok: false,
        reason: `tool-call-failed:${errorCode(err)}`,
        message: errorText(err).slice(0, 300),
        deterministic: isDeterministicError(err),
        attempts: 1,
      };
    }
  }

  // ── 观测出口（软依赖 event-bus，降级不抛；与全仓消费方同策略）──────────
  async function publishEvent(topic, payload) {
    const p = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.publish') : null;
    if (typeof p !== 'function') return false;
    try {
      await p({ topic, version: 1, source: name, payload });
      return true;
    } catch {
      return false;                                 // 观测失败不反噬主路径（R3）
    }
  }

  const scopeAllowed = (scope) => Array.isArray(cfg.scopes) && cfg.scopes.includes(scope);

  // ══ 观测通路 A：镜像 dsh 里的 OV MCP 工具调用 ═════════════════════════════
  // 1.0.1 下 runtime 没了，这条是 AGINT 侧唯一能看见「模型真的在调 OV 工具」的窗口。
  // 因为策略层自己走 definition.execute（不过管线），不会把自己算成 OV 流量。
  // 签名对齐 bundle uri-guard.mjs 的 noticeVikingUri：(exec, result, next)，恒 next() 放行。
  const argKeys = (args) => {
    if (!args || typeof args !== 'object') return [];
    try { return Object.keys(args).slice(0, 8); } catch { return []; }
  };

  function wireToolObserver() {
    if (hookWired || !cfg.enabled || !cfg.observe) return;
    if (typeof ctx.on !== 'function') return;       // 宿主无钩子面 → 观测缺席
    try {
      const re = new RegExp(cfg.toolNamePattern, 'i');
      // err-scope: waterfall-next —— post-execute 是宿主 waterfall。
      //   cordis 4.2 起监听器抛错即断链（工具结果回不到调用方）⇒ 观测逻辑必须包住，
      //   无论如何都要 return next()。
      const unsub = ctx.on('tools/post-execute', async (exec, result, next) => {
        try {
          wireBusSubscriptions();                     // 每次工具调用都是一次补挂机会
          const toolName = String(exec?.name || '');
          if (re.test(toolName)) {
            counters.observedTool += 1;
            const errText = result?.error?.message || (result?.isError ? 'tool-error' : null);
            publishEvent('ov.tool.called', {
              tool: toolName,
              argKeys: argKeys(exec?.arguments),
              ok: !errText,
              error: errText,
            });
          }
        } catch { /* 观测失败不阻断工具结果 */ }
        return next();
      });
      if (typeof unsub === 'function') unsubscribers.push(unsub);
      hookWired = true;
    } catch {
      // 注册失败不抛（§5 失败域隔离）
    }
  }

  // ── 核心：经验沉淀写入（§3.1）───────────────────────────────────────────
  async function remember(input) {
    counters.attempted += 1;
    const fail = async (reason, extra = {}) => {
      counters.failed += 1;
      await publishEvent('ov.strategy.write-failed', {
        scope: input?.scope ?? null,
        traceId: input?.traceId ?? null,
        reason,
        attempts: extra.attempts ?? 0,
        ...(extra.message ? { message: extra.message } : {}),
      });
      return { ok: false, reason, attempts: extra.attempts ?? 0 };
    };

    if (disposed) return fail('disposed');
    if (!cfg.enabled) return fail('disabled');
    if (!input || typeof input !== 'object') return fail('bad-input');
    const { scope, text, traceId } = input;
    if (typeof scope !== 'string' || !scope) return fail('bad-scope');
    if (!scopeAllowed(scope)) return fail('scope-not-allowed');
    if (typeof text !== 'string' || text.trim().length < cfg.minTextLength) return fail('too-short');
    if (text.length > cfg.maxTextLength) return fail('too-long');

    const key = makeProjectionKey(scope, text, traceId);
    const at = new Date().toISOString();
    const uri = buildProjectionUri(cfg, scope, key, new Date(at));
    const content = renderProjectionDoc({ scope, text, key, traceId, at });

    const maxAttempts = 1 + Math.max(0, Number(cfg.maxRetries) || 0);
    let attempts = 0;
    let last = null;
    while (attempts < maxAttempts) {
      attempts += 1;
      const r = await callTool(cfg.writeTool, {
        uri,
        content,
        mode: 'replace',
        wait: Boolean(cfg.waitForIndex),
      });
      if (r.ok) {
        counters.succeeded += 1;
        await publishEvent('ov.strategy.remembered', {
          scope,
          uri,
          key,
          traceId: traceId ?? null,
          bytes: Buffer.byteLength(content, 'utf8'),
          attempts,
          api: 'mcp-1.0',
        });
        return { ok: true, uri, attempts };
      }
      last = r;
      if (r.deterministic) break;                   // 确定性失败重试无意义
      if (attempts < maxAttempts) counters.retried += 1;
    }
    return fail(last?.reason || 'tool-call-failed:unknown', {
      attempts,
      message: last?.message,
    });
  }

  // ── 策略侧召回（§3.2）：软失败是契约（R3）────────────────────────────────
  async function recall(query) {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (typeof query !== 'string' || !query.trim()) return { ok: false, reason: 'bad-query' };

    const args = { query: query.trim(), mode: 'context' };
    const budget = Number(cfg.recallMaxTokens);
    if (Number.isFinite(budget) && budget > 0) args.max_tokens = budget;
    if (cfg.excludeOwnProjection && cfg.projectionRoot) {
      args.exclude_uris = [String(cfg.projectionRoot)];
    }

    const r = await callTool(cfg.searchTool, args);
    if (!r.ok) {
      // 工具缺失/服务缺失照原样透出；调用失败统一叫 search-failed（口径对齐旧版）
      const reason = r.reason.startsWith('tool-call-failed:')
        ? r.reason.replace('tool-call-failed:', 'search-failed:')
        : r.reason;
      return { ok: false, reason };
    }
    const digest = valueText(r.value);
    counters.recalled += 1;
    return {
      ok: true,
      entries: parseRecallEntries(digest),
      digest: digest || null,
    };
  }

  // ── 规则检索（提案 v1.2 §8.3）：静态体检升级为服务端口径 ────────────────
  // 用途：`bin/agents-rule-audit.mjs` 现在只读本地文件判 6 类；这里给出 OV 侧
  // 「按任务上下文取适用规则」的正式通道。
  // ⚠️ 返回的是**约束**不是证据：消费方必须逐条判 applies_when / exception 再采用。
  // ⚠️ 0 命中不是错误（2026-12-05 实测 `Matched 0 active Rule(s)` 是正常空集）。
  // 不解析正文格式：服务端编排随时会变，本插件不猜（同 parseRecallEntries「畸形跳过」纪律）。
  async function rules(taskContext) {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (typeof taskContext !== 'string' || taskContext.trim().length < 8) {
      return { ok: false, reason: 'bad-task-context' };
    }

    const args = { task_context: taskContext.trim() };
    const th = Number(cfg.ruleThreshold);
    if (Number.isFinite(th) && th >= 0 && th <= 1) args.rule_probability_threshold = th;

    const r = await callTool(cfg.ruleTool, args);
    if (!r.ok) {
      return { ok: false, reason: r.reason.replace('tool-call-failed:', 'rule-search-failed:') };
    }
    counters.rulesQueried += 1;
    const digest = r.value === undefined ? '' : (typeof r.value === 'string' ? r.value : valueText(r.value));
    return { ok: true, digest: digest || null };
  }

  // ── 技能包安装（提案 v1.2 §8.3）：add_skill 是 OV 上创建/替换技能的唯一入口 ──
  // 为什么必须走它：用 write 往 skills/ 里写会让 abstract/overview/来源元数据一起失真。
  // 为什么只收 `data` 形态：`path` 形态返回的是「上传指令 + 一次 HTTP POST」，
  // 那等于自建传输，违反 R4。要装本地目录的调用方先自己读成 SKILL.md 文本再传进来。
  // 目标根限制：空 = 调用者私有技能；`viking://agent/skills` = 账户共享。其他一律拒。
  const SKILL_FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
  const SKILL_TARGET_ROOTS = ['viking://agent/skills'];

  async function installSkill(input) {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (!input || typeof input !== 'object') return { ok: false, reason: 'bad-input' };
    if (input.path) return { ok: false, reason: 'unsupported-path-form' };
    const { data, targetUri } = input;
    if (typeof data !== 'string' || !data.trim()) return { ok: false, reason: 'bad-skill-data' };
    if (Buffer.byteLength(data, 'utf8') > cfg.maxSkillBytes) {
      return { ok: false, reason: 'skill-too-large' };
    }
    const fm = data.match(SKILL_FRONTMATTER_RE);
    if (!fm || !/^\s*name\s*:\s*\S+/m.test(fm[1])) {
      return { ok: false, reason: 'bad-skill-frontmatter' };
    }

    const args = { data };
    if (typeof targetUri === 'string' && targetUri.trim()) {
      const target = targetUri.trim().replace(/\/+$/, '');
      if (!SKILL_TARGET_ROOTS.includes(target)) return { ok: false, reason: 'bad-target-uri' };
      args.target_uri = target;
    }

    const r = await callTool(cfg.skillTool, args);
    if (!r.ok) {
      return { ok: false, reason: r.reason.replace('tool-call-failed:', 'skill-install-failed:') };
    }
    counters.skillsInstalled += 1;
    const digest = r.value === undefined ? '' : (typeof r.value === 'string' ? r.value : valueText(r.value));
    return { ok: true, digest: digest || null };
  }

  // ── 凭据目录（提案 v1.2 §8.3「只读侧」）────────────────────────────────
  // privacy_tree 只返回引用与配置标志，**从不返回值**（工具自身承诺），
  // 所以可以放心透出给消费方做「这个 PAT 存没存」的判断。
  async function privacyTree(category) {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (category !== undefined && typeof category !== 'string') {
      return { ok: false, reason: 'bad-category' };
    }
    const args = {};
    if (typeof category === 'string' && category.trim()) args.category = category.trim();

    const r = await callTool(cfg.privacyTool, args);
    if (!r.ok) {
      return { ok: false, reason: r.reason.replace('tool-call-failed:', 'privacy-failed:') };
    }
    counters.privacyQueried += 1;
    const digest = r.value === undefined ? '' : (typeof r.value === 'string' ? r.value : valueText(r.value));
    return { ok: true, digest: digest || null };
  }

  // ── 凭据解引用（默认拒绝）─────────────────────────────────────────────
  // ⛔ 返回值是**明文**。开了这个口子，`agint.ovStrategy` 就成了凭据分发通道，
  //    R1 单缝也就名存实亡。所以默认 `allowPrivacyResolve:false` 直接拒。
  // ⛔ 拿到 value 的调用方：不得写日志、不得进事件载荷、不得回显到对话。
  async function privacyResolve(reference) {
    if (!cfg.allowPrivacyResolve) return { ok: false, reason: 'privacy-resolve-disabled' };
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (typeof reference !== 'string' || !reference.trim()) return { ok: false, reason: 'bad-reference' };

    const r = await callTool(cfg.resolveTool, { reference: reference.trim() });
    if (!r.ok) {
      return { ok: false, reason: r.reason.replace('tool-call-failed:', 'privacy-resolve-failed:') };
    }
    const value = typeof r.value === 'string' ? r.value : valueText(r.value);
    return { ok: true, value: value || null };
  }

  // ── 状态出口（§3.3）──────────────────────────────────────────────────────
  function toolsAvailable() {
    const tools = toolsService();
    const has = (n) => {
      try { return Boolean(tools && typeof tools.get === 'function' && tools.get(n)); } catch { return false; }
    };
    return {
      write: has(cfg.writeTool),
      search: has(cfg.searchTool),
      // §8.3 三条新通路：各自独立探测，缺谁报谁（不合并成一个布尔）
      ruleSearch: has(cfg.ruleTool),
      addSkill: has(cfg.skillTool),
      privacyTree: has(cfg.privacyTool),
      // resolve 单独一格：工具在 ≠ 允许用（还要 allowPrivacyResolve）
      privacyResolve: Boolean(cfg.allowPrivacyResolve) && has(cfg.resolveTool),
    };
  }

  function status() {
    ensureLateAttach();                             // 晚挂的唯一触发口（status 不缓存）
    return {
      name,
      enabled: cfg.enabled,
      api: 'mcp-1.0',
      toolsAvailable: toolsAvailable(),
      projectionRoot: cfg.projectionRoot,
      scopes: (cfg.scopes || []).slice(),
      autoTopics: (cfg.autoTopics || []).slice(),
      observer: {
        enabled: cfg.enabled && cfg.observe,
        hook: hookWired,
      },
      counters: { ...counters },
      disposed,
    };
  }

  // ── 总线自动沉淀（§4）：async 订阅（sync 配额 ≤3 属门禁边，本插件不占）──
  // 2026-10-07 修：agint-ov-strategy 与 agint-event-bus 的 apply 顺序不保证 ——
  // bus 缺席时静默 return，订阅此后再也不会建立（实测梦 sweep 投影 0 触发）。
  // 对齐 R3「全软依赖，调用时取，不许缓存」：幂等 + 由 ensureLateAttach 反复补挂。
  function wireBusSubscriptions() {
    if (busWired || disposed || !cfg.enabled) return;
    const topics = (cfg.autoTopics || []).filter(t => typeof TOPIC_SUMMARIZERS[t] === 'function');
    if (topics.length === 0) return;
    const subscribe = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.subscribe') : null;
    if (typeof subscribe !== 'function') return;    // bus 还没来 —— 下次补挂，不再一锤子买卖
    try {
      const unsub = subscribe(
        { subscriber: name, topics, mode: 'async' },
        async (envelope) => {
          const summarize = TOPIC_SUMMARIZERS[envelope?.topic];
          if (!summarize || disposed) return;
          const summary = summarize(envelope?.payload);
          if (!summary) return;                     // 不满足触发条件（如空转 sweep）
          await remember({ ...summary, meta: { via: 'bus', topic: envelope.topic } });
        },
      );
      if (typeof unsub === 'function') { unsubscribers.push(unsub); busWired = true; }
    } catch {
      // 订阅失败不抛（§5 失败域隔离表第 4 行）
    }
  }

  // 晚挂总闸：总线订阅与工具钩子的依赖都不保证先于本插件 apply。
  // 触发口：apply 末、status()、每次 tools/post-execute。
  function ensureLateAttach() {
    wireBusSubscriptions();
    wireToolObserver();
  }

  wireBusSubscriptions();
  wireToolObserver();

  ctx.provide('agint.ovStrategy', {
    remember, recall, rules, installSkill, privacyTree, privacyResolve, status,
  });
}

export {
  name,
  inject,
  apply,
  DEFAULT_CONFIG,
  TOPIC_SUMMARIZERS,
  isDeterministicError,
  errorCode,
  makeProjectionKey,
  buildProjectionUri,
  renderProjectionDoc,
  valueText,
  parseRecallEntries,
};
