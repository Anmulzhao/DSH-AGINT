/**
 * agint-budget-prior / report.js
 *
 * 统计视图（设计 §11.1）。只读聚合，不写盘。
 *
 * 存在的理由：这个插件最容易出现的失效不是报错，而是**静默空转** ——
 * 跑起来了、审计一条没有、命中率恒 0，从外面看和「没装」完全一样。
 * 所以 status/report 必须把「有没有数据」「哪一层命中」「兜底率多高」摆在第一屏。
 */
import { DAY_MS } from './constants.js';

/**
 * @param {object} deps
 * @param {import('./store.js').BudgetStore} deps.store
 * @param {import('./audit.js').AuditWriter} deps.audit
 * @param {object} deps.cfg
 * @param {number} [deps.now]
 * @param {number} [deps.sinceDays]
 */
export async function buildReport({ store, audit, cfg, now = Date.now(), sinceDays = 7 }) {
  const [health, decisions, counts, overrides, lastCompactAt, priors] = await Promise.all([
    store.health(),
    audit.stats({ sinceDays, now }),
    store.counts(),
    store.readOverrides(),
    store.lastCompactAt(),
    store.listPriors({ limit: 10 }),
  ]);

  return {
    generatedAt: now,
    config: {
      enabled: cfg.enabled,
      mode: cfg.mode,
      confidenceThreshold: cfg.update.confidenceThreshold,
      coldStartSamples: cfg.update.coldStartSamples,
      minSamples: cfg.update.minSamples,
      halfLifeDays: cfg.update.halfLifeDays,
      allowDowngrade: cfg.safety.allowDowngrade,
      tierModels: {
        cheap: cfg.tiers.cheap.model,
        mid: cfg.tiers.mid.model,
        strong: cfg.tiers.strong.model,
      },
      tierEfforts: {
        cheap: cfg.tiers.cheap.effort,
        mid: cfg.tiers.mid.effort,
        strong: cfg.tiers.strong.effort,
      },
      includeSubagents: cfg.scope?.includeSubagents === true,
      blockedCountsAsFailure: cfg.quality?.blockedCountsAsFailure === true,
      selfModel: {
        enabled: cfg.selfModel?.enabled !== false,
        minConfidence: cfg.selfModel?.minConfidence ?? null,
        vetoStatuses: cfg.selfModel?.vetoStatuses ?? [],
        domainHints: cfg.selfModel?.domainHints ?? {},
      },
      configError: cfg.__error ?? null,
    },
    store: { ...health, counts, lastCompactAt },
    decisions,
    overrides: { count: Object.keys(overrides).length, keys: Object.keys(overrides).slice(0, 10) },
    priors: priors.map((p) => ({
      level: p.level,
      key: p.fingerprintKey,
      sampleCount: p.sampleCount,
      tokensP50: Math.round(p.cost?.tokens?.p50 ?? 0),
      tokensP90: Math.round(p.cost?.tokens?.p90 ?? 0),
      successRate: Number((p.quality?.successRate ?? 0).toFixed(3)),
      blockedRate: Number((p.quality?.blockedRate ?? 0).toFixed(3)),
      correctionRate: Number((p.quality?.userCorrectionRate ?? 0).toFixed(3)),
      tier: p.recommendation?.modelTier ?? null,
      effort: p.recommendation?.reasoningEffort ?? null,
      confidence: Number((p.recommendation?.confidence ?? 0).toFixed(3)),
      ageDays: Math.round((now - (p.lastUpdatedAt ?? now)) / DAY_MS),
    })),
  };
}

const pct = (v) => (typeof v === 'number' ? `${(v * 100).toFixed(1)}%` : 'n/a');

/** 人读渲染（工具的 render 用）。 */
export function formatReport(r) {
  const d = r.decisions;
  const lines = [];
  lines.push(`budget-prior · mode=${r.config.mode} · enabled=${r.config.enabled}`);
  lines.push(`先验库 ${r.store.status} @ ${r.store.root}`);
  lines.push(`键数 L1=${r.store.counts.L1} L2=${r.store.counts.L2} L3=${r.store.counts.L3} · 人工覆盖 ${r.overrides.count}`);
  lines.push(
    `近 ${d.sinceDays} 天决策 ${d.total} 条 · 实际改写 ${d.applied} · 兜底(L0) ${d.byLevel.L0 ?? 0} ` +
      `· 非兜底命中率 ${pct(d.priorHitRate)} · 降级占比 ${pct(d.downgradeShare)} · 安全阀拦截 ${d.safetyGateBlocked}`,
  );
  if (d.total === 0) {
    lines.push('⚠️ 审计为空：插件在跑但没产生决策（检查 mode/enabled，或会话确实没有触发 agent/inbox/inserted）');
  }
  if (r.config.configError) lines.push(`⚠️ 配置校验失败，已回落默认值：${r.config.configError}`);
  if (r.config.mode === 'observe') {
    lines.push('观察模式：只落审计，不改写模型与档位（设计 §9「上线必经阶段」）');
  }
  const top = r.priors.slice(0, 5);
  if (top.length > 0) {
    lines.push('样本最多的先验：');
    for (const p of top) {
      lines.push(`  ${p.level} ${p.key} n=${p.sampleCount} tok50=${p.tokensP50} ok=${p.successRate} → ${p.tier}/${p.effort} conf=${p.confidence}`);
    }
  }
  return lines.join('\n');
}
