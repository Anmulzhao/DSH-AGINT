/**
 * agint-budget-prior / prior.js
 *
 * 纯函数层：EWMA + 时间衰减（设计 §7.1）、推荐档位推导（§7.2）、三重安全阀（§7.3）。
 * 不碰磁盘、不碰 ctx —— 便于单测把边界钉死。
 */
import { SCHEMA_VERSION, TIER_RANK } from './constants.js';

/** 单条样本的最小形状校验。缺失即抛，由调用方决定「丢弃该样本」。 */
export function assertSample(sample) {
  if (!sample || typeof sample !== 'object') throw new Error('sample must be an object');
  if (!Number.isFinite(sample.tokens) || sample.tokens <= 0) {
    // 设计 R7：流式返回下拿不到 usage 时**丢弃该样本**，绝不记 0（记 0 会把先验p50往下拽，
    // 表现是「越跑越便宜」，然后被降级路由当成真的变便宜了）。
    throw new Error('sample.tokens must be a positive finite number (missing usage => drop sample)');
  }
  if (!Number.isFinite(sample.stepCount) || sample.stepCount < 1) {
    throw new Error('sample.stepCount must be >= 1');
  }
}

/**
 * 指数加权：old*(1-alpha) + sample*alpha。
 * @param {number} old
 * @param {number} sample
 * @param {number} alpha
 */
export function ewma(old, sample, alpha) {
  return old * (1 - alpha) + sample * alpha;
}

/**
 * 时间衰减权重：exp(-ln2 * Δt / halfLife)。
 * 长期未更新的先验自然失效（设计 §7.1）。
 * @param {number} lastUpdatedAt
 * @param {number} now
 * @param {number} halfLifeDays
 */
export function decayFactor(lastUpdatedAt, now, halfLifeDays) {
  const halfLifeMs = Math.max(1, halfLifeDays) * 86_400_000;
  const dt = Math.max(0, now - (Number.isFinite(lastUpdatedAt) ? lastUpdatedAt : now));
  return Math.exp((-Math.LN2 * dt) / halfLifeMs);
}

/**
 * 学习率：min(0.3, 2/(n+2)) * decay。
 * 上界 0.3 防单条离群样本翻转先验；2/(n+2) 让早期样本影响大、后期趋稳。
 * @param {number} sampleCount
 * @param {number} decay
 */
export function alphaFor(sampleCount, decay) {
  const n = Number.isFinite(sampleCount) && sampleCount > 0 ? sampleCount : 0;
  return Math.min(0.3, 2 / (n + 2)) * decay;
}

/**
 * 置信度：sampleFactor * (0.5 + 0.5 * variance)。
 * variance = 1 - min(1, p90/(p50*3)) —— 分布越集中越可信。
 * @param {object} prior
 * @param {object} cfg
 */
export function confidenceOf(prior, cfg) {
  const minSamples = Math.max(1, cfg.update.minSamples);
  const sampleFactor = Math.min(1, (prior.sampleCount || 0) / minSamples);
  const p50 = prior.cost?.tokens?.p50 || 0;
  const p90 = prior.cost?.tokens?.p90 || 0;
  const ratio = p50 > 0 ? p90 / (p50 * 3) : 1;
  const variance = 1 - Math.min(1, ratio);
  return Math.max(0, Math.min(1, sampleFactor * (0.5 + 0.5 * variance)));
}

/**
 * 推荐档位推导（设计 §7.2）。
 *
 * 冷启动判断必须放在最前：新模型/新指纹样本极少时，p90 会偏低，
 * 按分位数判断恰好会得出「很便宜，可以降级」——最危险的误判方向。
 *
 * @param {object} prior
 * @param {object} cfg
 * @returns {{modelTier:'cheap'|'mid'|'strong', reasoningEffort:string, confidence:number, coldStart:boolean, basis:string}}
 */
export function deriveRecommendation(prior, cfg) {
  const confidence = confidenceOf(prior, cfg);
  const coldStart = (prior.sampleCount || 0) < cfg.update.coldStartSamples;
  if (coldStart) {
    return { modelTier: 'strong', reasoningEffort: 'high', confidence, coldStart, basis: 'cold_start' };
  }
  const successRate = prior.quality?.successRate ?? 0;
  const truncationRate = prior.quality?.truncationRate ?? 0;
  if (successRate < 0.85 || truncationRate > 0.1) {
    return { modelTier: 'strong', reasoningEffort: 'high', confidence, coldStart, basis: 'quality_poor' };
  }
  const p90 = prior.cost?.tokens?.p90 ?? 0;
  if (p90 > 0 && p90 < cfg.thresholds.cheapTokensP90 && successRate > 0.95) {
    return { modelTier: 'cheap', reasoningEffort: 'low', confidence, coldStart, basis: 'cheap_and_stable' };
  }
  return { modelTier: 'mid', reasoningEffort: 'medium', confidence, coldStart, basis: 'default_mid' };
}

/**
 * 把一条样本并入先验，返回**新对象**（不改入参）。
 * @param {object} prior
 * @param {object} sample
 * @param {object} cfg
 * @param {number} [now]
 */
export function applySample(prior, sample, cfg, now = Date.now()) {
  assertSample(sample);
  const p = structuredClone(prior);
  const decay = decayFactor(p.lastUpdatedAt, now, cfg.update.halfLifeDays);
  const alpha = alphaFor(p.sampleCount, decay);

  // ⚠️ 首个样本**直接初始化**而不是从 0 起 EWMA。
  //   按设计稿的字面公式，空先验 p50=0、alpha=0.3 ⇒ p50 = 1000*0.3 = 300，
  //   即前几条样本系统性**低估**成本约 3 倍。低估值恰好会被读侧当成「很便宜，可以降级」，
  //   方向正是最危险的那一边。冷启动门槛确实挡住了它，但没理由把地基先做歪。
  //   只改 n=0 这一点，n≥1 完全按设计稿的 EWMA。
  const first = (p.sampleCount || 0) === 0;
  const put = (old, sample) => (first ? sample : ewma(old, sample, alpha));

  // P0 分位近似：p90 ≈ p50*1.4、p99 ≈ p50*1.96（设计 §10.4 末段）。
  // 代价是不保留原始样本 ⇒ 长尾估计粗糙；P3 若要真实分位，改成滚动保留近 N 条。
  p.cost.tokens.p50 = put(p.cost.tokens.p50, sample.tokens);
  p.cost.tokens.p90 = put(p.cost.tokens.p90, sample.tokens * 1.4);
  p.cost.tokens.p99 = put(p.cost.tokens.p99, sample.tokens * 1.96);

  if (Number.isFinite(sample.latencyMs) && sample.latencyMs >= 0) {
    p.cost.latencyMs.p50 = put(p.cost.latencyMs.p50, sample.latencyMs);
    p.cost.latencyMs.p90 = put(p.cost.latencyMs.p90, sample.latencyMs * 1.4);
  }
  p.cost.stepCount.p50 = put(p.cost.stepCount.p50, sample.stepCount);
  p.cost.stepCount.p90 = put(p.cost.stepCount.p90, sample.stepCount * 1.4);
  if (Number.isFinite(sample.usd) && sample.usd >= 0) {
    p.cost.usd.p50 = put(p.cost.usd.p50, sample.usd);
    p.cost.usd.p90 = put(p.cost.usd.p90, sample.usd * 1.4);
  }

  const truncated = sample.endReason === 'max-tokens' || sample.truncated === true;
  const blocked = sample.endReason === 'blocked';
  /**
   * `blocked` 是**策略拦截**，默认不计正负（2026-12-02 修正）。
   *
   * 证据：宿主的 blocked 只从 pre-step 的 reject 产出
   * （`dsh-agent-loop/lib/index.js:755-761`：`if (decision.kind === 'reject')
   * turnEnds = { kind: 'blocked' }`），而 AGINT 的 input-gateway / rules 正好挂在这条
   * 准入链上。它是「这一步被门禁拦了」，不是「模型能力不足」。
   *
   * 旧实现把 blocked 记成 error ⇒ 规则收得越紧，successRate 越低，推荐越向 strong 漂，
   * 且归因写成「模型不行」 —— 安全策略收紧直接变成成本上升。
   *
   * 现在：拦下的样本只更新 blockedRate，**successRate 这一次不更新**（既不算成功也不算
   * 失败），并且不改变 recommendation 的置信度来源。要回到旧行为把
   * `quality.blockedCountsAsFailure` 设成 true（配置可逆，不改码）。
   */
  const blockedCounts = cfg?.quality?.blockedCountsAsFailure === true;
  const errored = sample.endReason === 'error' || (blocked && blockedCounts) || sample.errored === true;
  const ok = !truncated && !errored && sample.retried !== true;
  if (!blocked || blockedCounts) {
    p.quality.successRate = put(p.quality.successRate, ok ? 1 : 0);
  }
  p.quality.truncationRate = put(p.quality.truncationRate ?? 0, truncated ? 1 : 0);
  p.quality.blockedRate = put(p.quality.blockedRate ?? 0, blocked ? 1 : 0);

  p.sampleCount = (p.sampleCount || 0) + 1;
  p.lastUpdatedAt = now;
  p.decayWeight = decay;
  p.schemaVersion = SCHEMA_VERSION;
  p.recommendation = deriveRecommendation(p, cfg);
  return p;
}

/**
 * 记一次「用户纠正」（弱负信号）。
 *
 * 纠正发生在**下一 turn**，此时上一 turn 的样本已经落盘。所以不回写成本，
 * 只把 userCorrectionRate 往上推一格 —— 单向棘轮正是靠这个字段拦降级。
 *
 * @param {object} prior
 * @param {object} cfg
 * @param {number} [now]
 */
export function applyCorrection(prior, cfg, now = Date.now()) {
  const p = structuredClone(prior);
  const decay = decayFactor(p.lastUpdatedAt, now, cfg.update.halfLifeDays);
  const alpha = alphaFor(p.sampleCount, decay);
  p.quality.userCorrectionRate = ewma(p.quality.userCorrectionRate ?? 0, 1, alpha);
  p.lastUpdatedAt = now;
  p.decayWeight = decay;
  p.recommendation = deriveRecommendation(p, cfg);
  return p;
}

/**
 * 记一次「用户要求升级」（弱负信号，设计 §6.5 升级率）。
 * @param {object} prior
 * @param {object} cfg
 * @param {number} [now]
 */
export function applyUpgradeRequest(prior, cfg, now = Date.now()) {
  const p = structuredClone(prior);
  const decay = decayFactor(p.lastUpdatedAt, now, cfg.update.halfLifeDays);
  const alpha = alphaFor(p.sampleCount, decay);
  p.quality.upgradeRate = ewma(p.quality.upgradeRate ?? 0, 1, alpha);
  p.lastUpdatedAt = now;
  p.decayWeight = decay;
  p.recommendation = deriveRecommendation(p, cfg);
  return p;
}

/**
 * 三重安全阀里的第 2、3 重（第 1 重「模型换代失效」由指纹键承担）。
 *
 * @param {object} args
 * @param {object} args.prior
 * @param {{modelTier:string, coldStart:boolean}} args.rec
 * @param {'cheap'|'mid'|'strong'|'unknown'} args.currentTier
 * @param {object} args.cfg
 * @param {string[]} [args.skills]
 * @returns {{ok: boolean, direction: 'downgrade'|'upgrade'|'hold', blockedBy?: string}}
 */
export function passesSafetyGate({ prior, rec, currentTier, cfg, skills = [] }) {
  const target = TIER_RANK[rec.modelTier];
  const current = TIER_RANK[currentTier];
  const direction = current === undefined || target === undefined
    ? 'hold'
    : target < current
      ? 'downgrade'
      : target > current
        ? 'upgrade'
        : 'hold';

  if (direction !== 'downgrade') return { ok: true, direction };

  if (!cfg.safety.allowDowngrade) return { ok: false, direction, blockedBy: 'allowDowngrade=false' };
  if (rec.coldStart || (prior.sampleCount || 0) < cfg.update.coldStartSamples) {
    return { ok: false, direction, blockedBy: 'cold_start' };
  }
  // 白名单看的是**当前任务**的技能，不是先验里的（先验里没有这个字段）。
  const hitSkill = (skills ?? []).find((s) => cfg.safety.neverDowngradeSkills.includes(s));
  if (hitSkill) return { ok: false, direction, blockedBy: `never_downgrade_skill:${hitSkill}` };

  const need = cfg.safety.downgradeRequires;
  if ((prior.quality?.successRate ?? 0) < need.successRate) {
    return { ok: false, direction, blockedBy: `successRate<${need.successRate}` };
  }
  if ((prior.quality?.userCorrectionRate ?? 0) > need.userCorrectionRate) {
    return { ok: false, direction, blockedBy: `userCorrectionRate>${need.userCorrectionRate}` };
  }
  if ((prior.quality?.truncationRate ?? 0) > 0.1) {
    return { ok: false, direction, blockedBy: 'truncationRate>0.1' };
  }
  return { ok: true, direction };
}
