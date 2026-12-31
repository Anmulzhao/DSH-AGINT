/**
 * agint-budget-prior / index.js
 *
 * 预算先验插件入口（设计方案 v1.0 落地）。
 *
 * ┌─ 与设计稿的两处**必要偏离**（都已在本机 host 0.2.2-rc.5 上核实）───────────
 * │ 1. 读取路径不能挂 agent/request。
 * │    设计稿 §5.2 说「请求组装位点 = 模型调用配置的唯一修改点，本插件挂在下游覆盖」。
 * │    但宿主已把该事件标为 deprecated，且 agent-loop 在 model/provider/reasoningEffort
 * │    与 step 准备时固化的值不一致时**直接 throw**：
 * │      dsh-agent-loop/lib/index.js:1013
 * │      `agent/request proposed X after step preparation fixed Y; use agent.model.select()
 * │       before step preparation`
 * │    ⇒ 改用宿主唯一支持的 `agent.model.select()`（dsh-agent/lib/types/runtime-types.d.ts:63），
 * │      挂在 **agent/inbox/inserted**（新提示入队，step 尚未固化）与 **agent/pre-step**
 * │      （同一 turn 内后续 step）两处。代价：pre-step 里做的选择从**下一个 step** 生效，
 * │      这段滞后在审计 `detail.effectiveFrom` 里显式标注，不假装当步生效。
 * │ 2. 指纹里的 modelVersion 取模型 id。
 * │    ModelSelection 只有 provider/model/reasoningEffort，宿主不提供模型版本号。
 * │    「换模型即隔离」的目标仍成立（模型 id 变了键就变），但「同模型换小版本」隔离不了。
 * └──────────────────────────────────────────────────────────────────────────
 */
import { createRequire } from 'node:module';
import { resolveStoreRoot, normalizeConfig, Config } from './config.js';
import { Fingerprinter } from './fingerprint.js';
import { BudgetStore } from './store.js';
import { AuditWriter } from './audit.js';
import { deriveRecommendation, passesSafetyGate } from './prior.js';
import { detectCorrection, detectUpgradeRequest, messageText, summarizeTurn } from './quality.js';
import { EFFORT_RANK, REASON, TIER_RANK, emptyPrior } from './constants.js';
import { buildReport } from './report.js';
import { createReportTool } from './tools.js';

export const name = 'agint-budget-prior';
export const inject = ['agents', 'tools'];
export { Config };

/**
 * 已知档位 id 的兜底白名单已移到 constants.DEFAULT_ALLOW_EFFORTS，
 * 由配置 allowEfforts 承载（空数组 = 不校验，交给适配器抛错）。
 */

const MAX_TURN_BUFFERS = 128;
const CORRECTION_WINDOW_MS = 10 * 60 * 1000;

const requireFromHere = createRequire(import.meta.url);
let cachedHarnessVersion = null;

/** 宿主版本：能用就取，取不到记 unknown（unknown 会让 harness 维度合并，不影响正确性）。 */
export function harnessVersion() {
  if (cachedHarnessVersion) return cachedHarnessVersion;
  if (process.env.DSH_VERSION) {
    cachedHarnessVersion = process.env.DSH_VERSION;
    return cachedHarnessVersion;
  }
  for (const spec of ['@deepseek-ai/dsh/package.json', '@deepseek-ai/dsh-agent/package.json']) {
    try {
      cachedHarnessVersion = requireFromHere(spec).version;
      if (cachedHarnessVersion) return cachedHarnessVersion;
    } catch { /* 下一个候选 */ }
  }
  cachedHarnessVersion = 'unknown';
  return cachedHarnessVersion;
}

/** 工作区标识：会话 cwd。取不到就是 default（此时 workspaceIsolation 形同虚设，审计里看得见）。 */
export function workspaceOf(session) {
  const h = session?.header;
  const cwd = h?.meta?.cwd ?? h?.cwd ?? null;
  return typeof cwd === 'string' && cwd ? cwd : 'default';
}

/**
 * 是不是子代理会话（AGINT 自己起的执行体）。
 *
 * 两个来源都要看，因为读路径手上是 `agent`、写路径手上是 `session`：
 * - `agent.meta.origin === 'subagent'` / `agent.meta.parentSession`
 *   （`dsh-agent/lib/types/index.d.ts:63-67`）
 * - `session.header.meta` 同上字段（agents.create 时传的 meta 会落进会话头）
 *
 * ⛔ 默认既不读也不写这类会话：它们的提示是插件生成的通用任务书，最容易被 L0 泛指纹
 *   命中；让「省钱」去改自我进化/夜梦的思考深度，是本插件最不该做的事。
 */
export function isSubagent(agent, session) {
  const am = agent?.meta ?? {};
  if (am.origin === 'subagent' || am.parentSession) return true;
  const sm = session?.header?.meta ?? {};
  return sm.origin === 'subagent' || Boolean(sm.parentSession);
}

/** 当前生效的模型选择；返回 undefined 表示宿主没给出完整 provider+model。 */
export function currentSelection(agent) {
  try {
    const sel = agent?.model?.current?.();
    if (sel && sel.provider && sel.model) return { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort ?? null };
  } catch { /* 落到 options */ }
  const o = agent?.options ?? {};
  if (o.provider && o.model) return { provider: o.provider, model: o.model, reasoningEffort: o.reasoningEffort ?? null };
  return undefined;
}

/** 配置基线（用户原本选的模型）。用于「判定无先验时把之前改过的模型还回去」。 */
export function baselineSelection(agent) {
  const o = agent?.options ?? {};
  if (!o.provider || !o.model) return undefined;
  return { provider: o.provider, model: o.model, reasoningEffort: o.reasoningEffort ?? null };
}

/**
 * 当前选择落在哪个档位。
 *
 * 两种口径：
 * ① tiers 里配了模型 → 按模型 id 精确匹配；配了模型但当前模型不在表里
 *    → `unknown`（用户手选的模型，统计不该压过去）。
 * ② 一个模型都没配（默认：只调档位）→ 用推理档位反推等级（EFFORT_RANK）。
 *    这是近似口径，但对「只调 effort」的部署是唯一可用的方向判据。
 */
export function inferTier(sel, cfg) {
  if (!sel) return 'unknown';
  for (const tier of ['cheap', 'mid', 'strong']) {
    if (cfg.tiers[tier]?.model && cfg.tiers[tier].model === sel.model) return tier;
  }
  const anyModelConfigured = ['cheap', 'mid', 'strong'].some((t) => cfg.tiers[t]?.model);
  if (anyModelConfigured) return 'unknown';
  const rank = sel.reasoningEffort ? EFFORT_RANK[sel.reasoningEffort] : undefined;
  if (rank === undefined) return 'mid'; // 适配器默认档位：按中性算，宁可维持
  return rank <= 0 ? 'cheap' : rank === 1 ? 'mid' : 'strong';
}

/**
 * 由推荐档位算出目标选择。
 * @returns {{target?: object, reason?: string}}
 */
export function buildTarget(rec, current, cfg, effortAllow) {
  const tierCfg = cfg.tiers[rec.modelTier] ?? {};
  const model = tierCfg.model ?? current.model;
  const provider = tierCfg.model ? (tierCfg.provider ?? current.provider) : current.provider;
  const effort = tierCfg.effort ?? current.reasoningEffort ?? null;
  if (!tierCfg.model && !tierCfg.effort) return { reason: REASON.TIER_UNCONFIGURED };
  if (effort && effortAllow.length > 0 && !effortAllow.includes(effort)) return { reason: REASON.UNSUPPORTED_EFFORT };
  const target = { provider, model, reasoningEffort: effort ?? undefined };
  const same = target.provider === current.provider
    && target.model === current.model
    && (target.reasoningEffort ?? null) === (current.reasoningEffort ?? null);
  if (same) return { reason: REASON.NO_CHANGE };
  return { target };
}

/** 审计记录（设计 §6.4 字段 + detail 扩展）。 */
export function makeAudit({ sessionId, turn, step, fingerprintKey, matchedLevel, before, after, prior, reason, ts, detail }) {
  return {
    turnId: turn ?? -1,
    stepId: step ?? -1,
    sessionId: sessionId ?? 'unknown',
    fingerprintKey: fingerprintKey ?? '',
    matchedLevel: matchedLevel ?? 'L0',
    before: { modelId: before?.model ?? 'unknown', reasoningEffort: before?.reasoningEffort ?? null },
    after: { modelId: after?.model ?? 'unknown', reasoningEffort: after?.reasoningEffort ?? null },
    priorSnapshot: {
      confidence: prior?.recommendation?.confidence ?? (prior ? 0 : null),
      sampleCount: prior?.sampleCount ?? 0,
      costP50: Math.round(prior?.cost?.tokens?.p50 ?? 0),
    },
    reason,
    ts: ts ?? Date.now(),
    detail: detail ?? {},
  };
}

/** 无 ctx 的纯决策（单测直接调这个，避免为了测一条分支造一个假宿主）。 */
export function decide({ fp, prior, level, triedLevels, current, cfg, mode = cfg.mode, skills = [], override = null, capability = null }) {
  const base = { fp, prior, level, triedLevels, current, skills, override, capability };
  if (!cfg.enabled || mode === 'off') return { ...base, reason: REASON.DISABLED, apply: false };

  if (!prior && !override) return { ...base, reason: REASON.NO_PRIOR, apply: false };

  const rec = override
    ? { modelTier: override.tier, reasoningEffort: override.effort ?? current?.reasoningEffort ?? 'medium', confidence: 1, coldStart: false, basis: 'manual_override' }
    : (prior.recommendation ?? deriveRecommendation(prior, cfg));

  const currentTier = inferTier(current, cfg);
  if (currentTier === 'unknown') {
    // 用户手选了不在 tiers 里的模型 —— 不覆盖。设计 §11 的人工覆盖优先级高于自动学习，
    // 端口径一致：人已经表达过意图，统计不该压过去。
    return { ...base, rec, currentTier, reason: REASON.USER_OVERRIDE, apply: false };
  }

  if (rec.coldStart) return { ...base, rec, currentTier, reason: REASON.COLD_START_HOLD, apply: false };
  if ((rec.confidence ?? 0) < cfg.update.confidenceThreshold) {
    return { ...base, rec, currentTier, reason: REASON.LOW_CONFIDENCE_HOLD, apply: false };
  }

  const gate = passesSafetyGate({ prior: prior ?? { sampleCount: 0, skillNames: skills }, rec, currentTier, cfg, skills });
  // 人工覆盖优先：人已经明确写了「这个指纹固定用某档」，就不该再被冷启动/棘轮挡回去。
  // 唯一仍生效的开关是 allowDowngrade（总闸），关掉它表示「任何降级都不许」。
  const gateEffective = gate.ok || (override && gate.direction === 'downgrade' && cfg.safety.allowDowngrade)
    ? { ok: true, direction: gate.direction }
    : gate;
  if (!gateEffective.ok) return { ...base, rec, currentTier, gate: gateEffective, reason: REASON.SAFETY_GATE_BLOCKED, apply: false };

  /**
   * 跨子系统否决：只在**降级**方向生效。
   * 依据是 agint-self-model 的能力图谱（「这个域我做不到」），与本插件自己的
   * successRate 是两个独立证据源 —— 两个都同意才降，是设计 §7 单向棘轮的强化版。
   * 人工覆盖仍然优先（人已经明确表态，不再让统计/自我模型压过去）。
   */
  if (!override && gateEffective.direction === 'downgrade' && capability?.veto) {
    return {
      ...base,
      rec,
      currentTier,
      gate: { ...gateEffective, blockedBy: `self_model:${capability.domain}:${capability.status}` },
      reason: REASON.SELF_MODEL_VETO,
      apply: false,
    };
  }

  const built = buildTarget(rec, current, cfg, cfg.allowEfforts ?? []);
  if (built.reason) return { ...base, rec, currentTier, gate: gateEffective, reason: built.reason, apply: false };

  if (mode !== 'apply') return { ...base, rec, currentTier, gate: gateEffective, target: built.target, reason: REASON.OBSERVE_MODE, apply: false };

  return {
    ...base,
    rec,
    currentTier,
    gate: gateEffective,
    target: built.target,
    apply: true,
    reason: gateEffective.direction === 'downgrade' ? REASON.PRIOR_DOWNGRADE : REASON.PRIOR_UPGRADE,
  };
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  const root = resolveStoreRoot(cfg);
  const store = new BudgetStore(root, cfg);
  const audit = new AuditWriter(root);
  const fingerprinter = new Fingerprinter(cfg);

  /** @type {Map<string, object>} sessionId → 最近一次用户提示的文本与指纹 */
  const latestPrompt = new Map();
  /** @type {Map<string, object>} `sessionId#turn` → turn 缓冲 */
  const turnBuffers = new Map();
  /** @type {Map<string, number>} sessionId → 当前打开的 turn（PTC 派发事件不带 turn 字段，靠它归属） */
  const activeTurn = new Map();
  /** @type {Map<string, object>} sessionId → 本 turn 的读侧指纹（turn/start 时冻结） */
  const frozenFp = new Map();
  /** @type {Map<string, object>} sessionId → 上一条已落盘样本的键（供纠正信号回写） */
  const lastSample = new Map();
  /** @type {Map<string, object>} sessionId → 我们自己上次写入的选择（用于判定"现在的选择是不是我改的"） */
  const lastApplied = new Map();
  /** @type {Map<string, number>} sessionId → 上次记纠正的时间（防同一轮重复计数） */
  const lastCorrection = new Map();

  const stats = {
    decisions: 0,
    applied: 0,
    applyErrors: 0,
    samples: 0,
    droppedSamples: 0,
    errors: 0,
    lastError: null,
    /** 被范围策略跳过的决策/样本（子代理）。为 0 才说明「全都在管」。 */
    skippedSubagentDecisions: 0,
    skippedSubagentSamples: 0,
    /** 跨子系统检查的读数（unmapped 高 = 域映射没配，协同等于没接上）。 */
    selfModelQueries: 0,
    selfModelVetoes: 0,
    selfModelUnmapped: 0,
  };
  /**
   * 按 sessionId 记账的 Map 都会随会话数增长。进程长跑时必须封顶，
   * 否则「跑了一周之后内存慢慢涨」这种问题根本归因不到这里。
   */
  const capMap = (map, cap = 512) => {
    while (map.size > cap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const noteError = (where, err) => {
    stats.errors += 1;
    stats.lastError = `${where}: ${err?.message ?? String(err)}`;
    ctx.logger?.warn?.(`[agint-budget-prior] ${where} failed: ${err?.message ?? err}`);
  };

  const storeReady = store.init().catch((err) => noteError('store.init', err));

  // 与 agint-self-model 的协同：降级前问一句「这个域我做不到吗」
  const SELF_MODEL_TTL_MS = 30_000;
  /** @type {{at:number, snapshot:object}|null} snapshot() 每次都要读全表，30s 内复用 */
  let selfModelCache = null;

  const selfModelService = () => {
    try { return ctx.get?.('agint.selfModel') ?? null; } catch { return null; }
  };

  /**
   * 把指纹里能当「域」用的 token 映射到 self-model 的 domain。
   *
   * ⛔ 不做自动推断：生产 capability_map 实测只有 integration / other / unknown
   *   这类粗域（3 条），拿 workspace/skill 去猜映射就是假精度。
   *   映射只能由配置 `selfModel.domainHints` 显式声明，改一行就换一个口径，可审计。
   */
  function resolveDomain(fp) {
    const hints = cfg.selfModel?.domainHints ?? {};
    const ws = typeof fp?.workspaceId === 'string' ? fp.workspaceId : '';
    const base = ws.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const tokens = [...(fp?.skillNames ?? []), ...(fp?.fileTypes ?? []), base].filter(Boolean);
    for (const t of tokens) {
      if (typeof hints[t] === 'string' && hints[t]) return { domain: hints[t], via: t };
    }
    return null;
  }

  async function snapshotOf() {
    const now = Date.now();
    if (selfModelCache && now - selfModelCache.at < SELF_MODEL_TTL_MS) return selfModelCache.snapshot;
    const svc = selfModelService();
    if (!svc || typeof svc.snapshot !== 'function') return null;
    const snap = await svc.snapshot({});
    selfModelCache = { at: now, snapshot: snap };
    return snap;
  }

  /**
   * 降级前的跨域检查。
   * @returns {Promise<{checked:boolean, veto:boolean, reason?:string, domain?:string, status?:string, confidence?:number}>}
   *
   * fail-open 是刻意的：没服务 / 没映射 / 没记录 / 读失败都返回 veto=false 并写明 cause。
   * 宁可少一次否决，也不要因为「查不到」就假装查过了。
   */
  async function capabilityFor(fp) {
    if (!cfg.selfModel?.enabled) return { checked: false, veto: false, reason: 'disabled' };
    try {
      const mapped = resolveDomain(fp);
      if (!mapped) {
        stats.selfModelUnmapped += 1;
        return { checked: false, veto: false, reason: 'unmapped' };
      }
      const snap = await snapshotOf();
      if (!snap) return { checked: false, veto: false, reason: 'unavailable', domain: mapped.domain };
      const caps = (Array.isArray(snap.capabilities) ? snap.capabilities : [])
        .filter((c) => c?.domain === mapped.domain);
      if (caps.length === 0) return { checked: false, veto: false, reason: 'no_record', domain: mapped.domain };
      // 同域多条时取最悲观的一条：要降配就往「更不可能做到」的证据上看
      const worst = caps.reduce((a, b) => ((Number(b.confidence) || 0) < (Number(a.confidence) || 0) ? b : a));
      const status = worst.status ?? 'UNCERTAIN';
      const confidence = Number(worst.confidence) || 0;
      stats.selfModelQueries += 1;
      // 只有「明确判定做不到」且「确信度够」才否决。UNCERTAIN（没证据）不否决 —— 未知 ≠ 不能。
      const veto = (cfg.selfModel.vetoStatuses ?? []).includes(status)
        && confidence >= (cfg.selfModel.minConfidence ?? 0);
      if (veto) stats.selfModelVetoes += 1;
      return { checked: true, domain: mapped.domain, via: mapped.via, status, confidence, veto };
    } catch (err) {
      noteError('selfModel.snapshot', err);
      return { checked: false, veto: false, reason: 'error' };
    }
  }

  /** 当前读侧指纹：优先用 turn 冻结的那份，否则现算。 */
  function readFpFor(agent) {
    const session = agent?.session;
    const sid = session?.id ?? 'unknown';
    const frozen = frozenFp.get(sid);
    if (frozen) return frozen;
    const sel = currentSelection(agent) ?? { provider: 'unknown', model: 'unknown' };
    const entry = latestPrompt.get(sid);
    return fingerprinter.buildFromPrompt({
      prompt: entry?.text ?? '',
      skills: entry?.skills ?? [],
      attachmentCount: entry?.attachmentCount ?? 0,
      workspaceId: workspaceOf(session),
      modelId: sel.model,
      modelVersion: sel.model,
      harnessVersion: harnessVersion(),
    });
  }

  /** 决策 + 落审计 + 需要时改写。绝不抛。 */
  async function runDecision(agent, { turn, step, trigger }) {
    try {
      await storeReady;
      const session = agent?.session;
      const sid = session?.id ?? 'unknown';
      const current = currentSelection(agent);
      if (!current) return;

      // 范围策略：子代理默认不读不写（见 isSubagent 注释）
      if (!cfg.scope?.includeSubagents && isSubagent(agent, session)) {
        stats.skippedSubagentDecisions += 1;
        return;
      }

      const fp = readFpFor(agent);
      const keys = fingerprinter.readKeys(fp);
      const override = await store.getOverride(keys);
      const found = await store.lookupWithFallback(keys);

      /**
       * 只在「先验建议降档」时才问 self-model：升级方向不需要第二道否决，
       * 而 snapshot() 要读全表，不能每个 step 都付这个代价。
       */
      let capability = null;
      if (cfg.selfModel?.enabled && found.prior && !override) {
        const rr = TIER_RANK[found.prior.recommendation?.modelTier];
        const cr = TIER_RANK[inferTier(current, cfg)];
        if (Number.isFinite(rr) && Number.isFinite(cr) && rr < cr) capability = await capabilityFor(fp);
      }

      const verdict = decide({
        fp,
        prior: found.prior,
        level: found.level,
        triedLevels: found.triedLevels,
        current,
        cfg,
        mode: cfg.mode,
        override,
        capability,
      });

      // 关闭态不产生决策：既不审计也不触碰模型（否则每条消息都会落一行噪声）
      if (verdict.reason === REASON.DISABLED) return;

      let after = current;
      let applied = false;
      let applyError = null;
      let restored = false;

      if (verdict.apply) {
        try {
          agent.model.select({
            provider: verdict.target.provider,
            model: verdict.target.model,
            reasoningEffort: verdict.target.reasoningEffort,
          });
          lastApplied.set(sid, { ...verdict.target, ts: Date.now() });
          capMap(lastApplied);
          after = verdict.target;
          applied = true;
        } catch (err) {
          stats.applyErrors += 1;
          applyError = err?.message ?? String(err);
          noteError('model.select', err);
        }
      } else if (verdict.reason !== REASON.NO_CHANGE) {
        // 之前改过、这一轮判定不动 —— 把自己上次的改写还回去，避免旧决定黏住。
        // ⛔ NO_CHANGE 例外：那表示「当前配置已经等于推荐值」，把该保留的改写撤掉是反的。
        const rest = restoreBaseline(agent, sid, current);
        if (rest) {
          after = rest;
          restored = true;
        }
      }

      const reason = restored ? REASON.RESTORED_BASELINE : (applyError ? REASON.APPLY_ERROR : verdict.reason);
      stats.decisions += 1;
      if (applied) stats.applied += 1;

      await audit.write(makeAudit({
        sessionId: sid,
        turn,
        step,
        fingerprintKey: found.matchedKey ?? fp.key,
        matchedLevel: verdict.override ? (verdict.override.level ?? 'L1') : found.level,
        before: current,
        after,
        prior: found.prior,
        reason,
        detail: {
          trigger,
          applied,
          appliedVia: 'agent.model.select',
          // pre-step 里做的选择从下一 step 生效；inserted 触发的那次从本 turn 首个 step 生效。
          effectiveFrom: trigger === 'pre-step' ? `turn(${turn}).step(${(step ?? 0) + 1})` : `turn(${turn ?? 'next'}).step(1)`,
          direction: verdict.gate?.direction ?? null,
          blockedBy: verdict.gate?.blockedBy ?? null,
          reasonDetail: verdict.reason,
          tierBasis: verdict.rec?.basis ?? null,
          currentTier: verdict.currentTier ?? null,
          triedLevels: found.triedLevels,
          coldStart: verdict.rec?.coldStart ?? null,
          confidence: verdict.rec?.confidence ?? null,
          override: verdict.override ? { tier: verdict.override.tier, effort: verdict.override.effort } : null,
          // 跨子系统证据：null = 根本没查（升级方向 / 覆盖 / 无先验）
          selfModel: capability,
          applyError,
        },
      }));
    } catch (err) {
      noteError('runDecision', err);
    }
  }

  /**
   * 把我们自己上次做的改写还原成用户配置的基线。
   * 三个前置条件全满足才动手：
   *   ① 有我们自己的改写记录；② 当前选择**仍然等于**我们写的那份（用户没中途手改）；
   *   ③ 基线确实与当前不同。
   */
  function restoreBaseline(agent, sid, current) {
    const la = lastApplied.get(sid);
    if (!la) return null;
    const sameAsOurs = la.model === current.model && (la.reasoningEffort ?? null) === (current.reasoningEffort ?? null);
    if (!sameAsOurs) {
      lastApplied.delete(sid); // 用户中途换过模型：交还控制权，不再跟踪
      return null;
    }
    const base = baselineSelection(agent);
    if (!base) return null;
    if (base.model === current.model && (base.reasoningEffort ?? null) === (current.reasoningEffort ?? null)) {
      lastApplied.delete(sid);
      return null;
    }
    try {
      agent.model.select({ provider: base.provider, model: base.model, reasoningEffort: base.reasoningEffort ?? undefined });
      lastApplied.delete(sid);
      return base;
    } catch (err) {
      noteError('model.select(restore)', err);
      return null;
    }
  }

  // 写入路径：会话事件流（设计 §5.2「turn 是完整执行单元，只有到结束才知道总消耗」）
  ctx.on('session/event', (session, event) => {
    try {
      const sid = session?.id ?? 'unknown';
      const type = event?.type;
      // 真实 SessionEvent 是 { type, seq, time, data } 信封（dsh session/src/types.ts）；
      // 单测里事件字段摊在顶层。`event.data ?? event` 两种形态都认。
      const data = event?.data ?? event ?? {};
      if (type === 'turn/start') {
        const entry = latestPrompt.get(sid) ?? { text: '', skills: [], attachmentCount: 0 };
        const owner = ctx.agents?.get?.(sid);
        const sel = currentSelection(owner) ?? { model: 'unknown' };
        frozenFp.set(sid, fingerprinter.buildFromPrompt({
          prompt: entry.text,
          skills: entry.skills,
          attachmentCount: entry.attachmentCount,
          workspaceId: workspaceOf(session),
          modelId: sel.model,
          modelVersion: sel.model,
          harnessVersion: harnessVersion(),
        }));
        capMap(frozenFp);
        if (turnBuffers.size > MAX_TURN_BUFFERS) {
          const oldest = turnBuffers.keys().next().value;
          if (oldest !== undefined) turnBuffers.delete(oldest);
        }
        activeTurn.set(sid, data.turn);
        turnBuffers.set(`${sid}#${data.turn}`, {
          sessionId: sid,
          turn: data.turn,
          startedAt: Date.now(),
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, steps: 0, totalSteps: 0 },
          steps: [],
          stepCountMax: 0,
          toolCalls: [],
          modelId: sel.model,
          // 来源判定：agent 上有 meta.origin，session 头上有 agents.create 传的 meta；
          // 两处任一说是子代理就算（写路径拿不全，宁可放宽判定也不误学）
          subagent: isSubagent(owner, session),
        });
        return;
      }

      const turn = Number.isInteger(data?.turn) ? data.turn : activeTurn.get(sid);
      const buf = turnBuffers.get(`${sid}#${turn}`);
      if (!buf) return;

      if (type === 'tool/call') {
        // PTC 下顶层 tool/call 只剩程序入口 run_code，真实工具调用记在
        // tool/ptc-dispatch-start（dsh tool-registry-ptc/src/types.ts）。run_code
        // 不进序列：否则每个 PTC 会话的 toolSequencePrefix 首位都是它，L3 指纹退化。
        if (data?.name !== 'run_code') buf.toolCalls.push({ name: data?.name, arguments: data?.arguments });
        return;
      }
      if (type === 'tool/ptc-dispatch-start') {
        buf.toolCalls.push({ name: data?.name, arguments: data?.arguments });
        return;
      }
      if (type === 'assistant/message') {
        const u = data?.usage;
        if (u) {
          buf.usage.inputTokens += Number(u.inputTokens) || 0;
          buf.usage.outputTokens += Number(u.outputTokens) || 0;
          buf.usage.steps += 1;
          // totalTokens 只有在**每个 step 都给**时才是可信总量；部分缺失时宁可用 input+output
          if (Number.isFinite(u.totalTokens)) {
            buf.usage.totalTokens += u.totalTokens;
            buf.usage.totalSteps += 1;
          }
        }
        if (Number.isFinite(data?.step)) buf.steps.push(data.step);
        return;
      }
      if (type !== 'turn/end') return;

      turnBuffers.delete(`${sid}#${turn}`);
      activeTurn.delete(sid);
      const fp = frozenFp.get(sid);
      frozenFp.delete(sid);
      if (!fp) return;

      // 子代理样本默认不入库：它们的指纹粒度太粗，混进来会污染交互会话的 L0/L1 先验
      if (buf.subagent && !cfg.scope?.includeSubagents) {
        stats.skippedSubagentSamples += 1;
        return;
      }

      const sample = summarizeTurn(buf, data?.reason, { pricing: cfg.pricing });
      if (!sample) {
        stats.droppedSamples += 1; // 设计 R7：拿不到 usage 就丢，不记 0
        return;
      }

      const writeFp = fingerprinter.buildFromTurn(fp, sample.toolSequence);
      const keys = fingerprinter.writeKeys(writeFp);
      void (async () => {
        try {
          await storeReady;
          for (const { level, key } of keys) await store.update(level, key, sample);
          stats.samples += 1;
          lastSample.set(sid, { keys, ts: Date.now(), modelId: sample.modelId });
          capMap(lastSample);
        } catch (err) {
          noteError('store.update', err);
        }
      })();
    } catch (err) {
      noteError('session/event', err);
    }
  });

  // 读取路径 A：新提示入队（此刻 step 尚未固化，改动能落到本 turn 第一个 step）
  ctx.on('agent/inbox/inserted', (payload) => {
    try {
      const agent = payload?.agent;
      const session = agent?.session;
      const sid = session?.id ?? 'unknown';
      const text = messageText(payload?.message);
      if (!text) return; // 纯附件/空消息不构成指纹

      // 上一轮是否被纠正 / 被要求升级（弱负信号，设计 §6.5）
      const prev = lastSample.get(sid);
      const withinWindow = prev && Date.now() - prev.ts < CORRECTION_WINDOW_MS;
      const corrected = withinWindow && detectCorrection(text);
      const upgradeRequested = withinWindow && detectUpgradeRequest(text);
      if ((corrected || upgradeRequested) && Date.now() - (lastCorrection.get(sid) ?? 0) > 60_000) {
        lastCorrection.set(sid, Date.now());
        capMap(lastCorrection);
        void (async () => {
          try {
            await storeReady;
            for (const { level, key } of prev.keys) {
              if (corrected) await store.markCorrection(level, key);
              if (upgradeRequested) await store.markUpgradeRequest(level, key);
            }
          } catch (err) { noteError('markQualitySignal', err); }
        })();
      }

      latestPrompt.set(sid, {
        text,
        skills: [],
        attachmentCount: Array.isArray(payload?.message?.content)
          ? payload.message.content.filter((b) => b && b.type !== 'text').length
          : 0,
        ts: Date.now(),
      });
      capMap(latestPrompt);

      // 同一 turn 内的 steer/注入不在这里决策（交给 pre-step），避免一次 turn 反复改档
      if (agent?.status === 'running') return;
      void runDecision(agent, { turn: undefined, step: 1, trigger: 'inbox/inserted' });
    } catch (err) {
      noteError('agent/inbox/inserted', err);
    }
  });

  // 读取路径 B：每个 step 的准入点。必须交回控制流（waterfall 契约）
  // err-scope: waterfall-next —— 决策失败不得拦住 pre-step 链。
  //   cordis 4.2 起 emit/waterfall 的监听器抛错不再被吞：抛了就断链。
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      await runDecision(payload?.agent, { turn: payload?.turn, step: payload?.step, trigger: 'pre-step' });
    } catch (err) {
      noteError('agent/pre-step', err);
    }
    return next();
  });

  // 服务出口
  const service = {
    async status() {
      await storeReady;
      const health = await store.health();
      return {
        enabled: cfg.enabled,
        mode: cfg.mode,
        root,
        store: health,
        counters: { ...stats, auditWritten: audit.written, auditFailed: audit.failed },
        configError: cfg.__error ?? null,
        scope: { includeSubagents: cfg.scope?.includeSubagents === true },
        selfModel: {
          enabled: cfg.selfModel?.enabled !== false,
          available: typeof selfModelService()?.snapshot === 'function',
          minConfidence: cfg.selfModel?.minConfidence ?? null,
          vetoStatuses: cfg.selfModel?.vetoStatuses ?? [],
          domainHints: Object.keys(cfg.selfModel?.domainHints ?? {}).length,
        },
      };
    },
    async stats({ sinceDays = 7 } = {}) {
      await storeReady;
      return buildReport({ store, audit, cfg, sinceDays });
    },
    async listPriors({ level = null, limit = 50 } = {}) {
      await storeReady;
      return store.listPriors({ level, limit });
    },
    async getPrior({ level, key }) {
      await storeReady;
      if (!level || !key) throw new Error('getPrior requires { level, key }');
      return store.lookup(level, key);
    },
    async auditTail({ limit = 50, since = 0 } = {}) {
      return audit.tail({ limit, since });
    },
    async setOverride(o) {
      await storeReady;
      return store.setOverride(o);
    },
    async clearOverride({ key }) {
      await storeReady;
      return store.clearOverride(key);
    },
    /**
     * 运行期切模式（不落盘：进程重启回到配置文件的值）。
     * 设计 §9 的可逆性靠配置；这里是给「出事了一键停」用的应急口。
     */
    setMode({ mode }) {
      if (!['observe', 'apply', 'off'].includes(mode)) throw new Error('mode must be observe|apply|off');
      cfg.mode = mode;
      return { mode };
    },
    setEnabled({ enabled }) {
      cfg.enabled = Boolean(enabled);
      return { enabled: cfg.enabled };
    },
    async compact(o = {}) {
      await storeReady;
      return store.compact(o);
    },
    /** 空先验（诊断：判断「这个键到底有没有先验」而不是猜）。 */
    emptyPrior(level, key) {
      return emptyPrior(key, level);
    },
    /**
     * 手工探一次跨子系统检查（运维/验收用）。
     * 传一个指纹形状的对象即可，例如 { workspaceId, skillNames, fileTypes }。
     * 返回与决策时同构的结果：{ checked, veto, reason?, domain?, status?, confidence? }。
     */
    async selfModelProbe({ fp } = {}) {
      return capabilityFor(fp ?? {});
    },
  };
  ctx.provide('agint.budgetPrior', service);

  // model-visible 工具（host 平面注册 ⇒ 每个 preset 都可见）
  try {
    ctx.tools.register(createReportTool({ store, audit, cfg: () => cfg }));
  } catch (err) {
    noteError('tools.register', err);
  }

  // 启动期维护：清 tmp 残留 + 归档稀疏条目（都走 storeReady 之后，失败只记日志）
  void (async () => {
    try {
      await storeReady;
      const swept = await store.sweepTmp();
      if (swept > 0) ctx.logger?.info?.(`[agint-budget-prior] swept ${swept} stale tmp files`);
      const last = await store.lastCompactAt();
      if (!last || Date.now() - last > cfg.compact.intervalHours * 3_600_000) {
        const { archived } = await store.compact();
        if (archived.length > 0) ctx.logger?.info?.(`[agint-budget-prior] archived ${archived.length} sparse priors`);
      }
    } catch (err) {
      noteError('startup maintenance', err);
    }
  })();

  ctx.logger?.info?.(`[agint-budget-prior] ready · mode=${cfg.mode} · root=${root}`);
}
