/**
 * agint-budget-prior / constants.js
 *
 * 只放常量与最小构造函数。数值口径全部带出处注释 —— 这个插件的价值就在于
 * 「同一个数字在写入、读取、审计三处必须是同一个定义」，散落就会漂。
 */

/** 先验文件 schema 版本。不匹配时**读空重建**，不做兼容迁移（设计 §8.2）。 */
export const SCHEMA_VERSION = 1;

/** 分层回退的粒度层级，细 → 粗。 */
export const LEVELS = ['L3', 'L2', 'L1'];

/** 档位排序：降级 = rank 变小，升级 = rank 变大（设计 §7.3 单向棘轮用）。 */
export const TIER_RANK = Object.freeze({ cheap: 0, mid: 1, strong: 2 });

/**
 * 推理档位 → 档位等级的映射。
 *
 * ⛔ 为什么需要它：默认配置里 `tiers.*.model` 全是 null（只调档位不换模型），
 *   此时无法用「当前模型 id」判断当前处在哪一档。若不额外给一个口径，
 *   `inferTier` 会恒返回 unknown，所有决策都会走「用户手选模型，不覆盖」分支，
 *   插件看起来在跑其实一个决策都不生效。所以纯档位模式下用档位反推等级。
 * ⚠️ 这是**近似**：档位 id 由适配器自治（deepseek: off/low/high/max），
 *   不在表里的 id 一律按 mid 处理（宁可判成"维持"，不判成"可以降级"）。
 */
export const EFFORT_RANK = Object.freeze({ off: 0, low: 0, medium: 1, mid: 1, high: 2, max: 2 });

/** 默认允许下发的档位 id（白名单，防配置写错把不支持的值打到适配器上）。 */
export const DEFAULT_ALLOW_EFFORTS = Object.freeze(['off', 'low', 'medium', 'high', 'max']);

/**
 * 决策原因枚举。
 *
 * 前 6 个是设计稿 §6.4 原定的取值；后 7 个是本机落地时新增的
 * （设计稿没有覆盖「配置没给模型」「宿主不认这个档位」「用户手选了模型」这些
 * 真实分支，静默归到 no_prior 会让审计失去归因能力）。
 */
export const REASON = Object.freeze({
  // ── 设计稿 §6.4 ──
  PRIOR_DOWNGRADE: 'prior_downgrade',
  PRIOR_UPGRADE: 'prior_upgrade',
  LOW_CONFIDENCE_HOLD: 'low_confidence_hold',
  NO_PRIOR: 'no_prior',
  SAFETY_GATE_BLOCKED: 'safety_gate_blocked',
  OBSERVE_MODE: 'observe_mode',
  // ── 落地新增（全部在审计里单独可数）──
  DISABLED: 'disabled',
  COLD_START_HOLD: 'cold_start_hold',
  USER_OVERRIDE: 'user_override',
  TIER_UNCONFIGURED: 'tier_unconfigured',
  UNSUPPORTED_EFFORT: 'unsupported_effort',
  NO_CHANGE: 'no_change',
  APPLY_ERROR: 'apply_error',
  RESTORED_BASELINE: 'restored_baseline',
  /**
   * 自我模型否决降级（2026-12-02 补）。
   * 与 SAFETY_GATE_BLOCKED 分开记：前者的依据是**本插件的统计**，后者的依据是
   * `agint.selfModel` 的跨域能力判断 —— 混在一个桶里就分不清「数据说别降」还是
   * 「另一个子系统说别降」。
   */
  SELF_MODEL_VETO: 'self_model_veto',
});

/** 全量原因集合（报告侧校验用，防拼错字符串静默丢桶）。 */
export const ALL_REASONS = Object.freeze(Object.values(REASON));

/**
 * turn 结束原因的判定口径（设计 §6.5）。
 * `TurnEndReason.kind` 来自宿主 dsh-session 的合并类型，实测取值：
 * completed / aborted / blocked / error / max-tokens / interrupted / forked。
 *
 * 2026-12-02 拆成两组：blocked 与另外两个**不是同一类证据**。
 * - 模型侧失败：max-tokens（截断）、error（LLM/传输错误）→ 计入 successRate
 * - 策略侧拦截：blocked（pre-step 返回 reject，见 prior.js applySample 注释）→ 不进 successRate
 */
export const MODEL_FAILURE_END = Object.freeze(['max-tokens', 'error']);
export const POLICY_BLOCKED_END = Object.freeze(['blocked']);

/** 用户「纠正」的弱信号正则（设计 §6.5「纠正率」，仅在下一 turn 的用户消息上判）。 */
export const CORRECTION_PATTERNS = Object.freeze([
  /不对/, /错了/, /不是这个/, /你搞错/, /重来/, /重新(做|来|生成)/,
  /我说的是/, /理解错/, /答非所问/, /别这样/, /stop\b/i, /wrong\b/i,
  /that's not/i, /redo\b/i, /再试一次/, /换个思路/,
]);

/** 用户显式要求换模型/重想的弱信号（设计 §6.5「升级率」）。 */
export const UPGRADE_REQUEST_PATTERNS = Object.freeze([
  /换个模型/, /换模型/, /换一个模型/, /用强一点的/, /再想(一遍|一次)/,
  /think harder/i, /use a better model/i, /escalate\b/i,
]);

/**
 * 空先验。质量字段的初值刻意取「无证据」而不是 0：
 * - successRate 初值 1 而不是 0 —— 否则前几条样本永远先触发「质量不佳→升级」；
 * - 其余负信号率初值 0。
 * 冷启动期由 sampleCount 门槛兜住，不靠初值兜。
 *
 * @param {string} key 指纹键
 * @param {'L0'|'L1'|'L2'|'L3'} level 层级
 * @param {number} [now]
 * @returns {object} BudgetPrior
 */
export function emptyPrior(key, level, now = Date.now()) {
  return {
    fingerprintKey: key,
    level,
    cost: {
      tokens: { p50: 0, p90: 0, p99: 0 },
      latencyMs: { p50: 0, p90: 0 },
      stepCount: { p50: 0, p90: 0 },
      usd: { p50: 0, p90: 0 },
    },
    quality: {
      successRate: 1,
      upgradeRate: 0,
      userCorrectionRate: 0,
      truncationRate: 0,
      /**
       * 策略拦截率（2026-12-02 补）：`turn/end.reason.kind === 'blocked'` 的占比。
       * ⛔ 它**不进 successRate**：宿主的 blocked 来自 pre-step 返回 reject
       *   （`dsh-agent-loop/lib/index.js:760`），是准入裁决否决了这一步，不是模型答不好。
       *   把它算成失败会造成「规则收得越紧 → 越推荐升级 → 越贵」的反向激励。
       */
      blockedRate: 0,
    },
    recommendation: {
      modelTier: 'strong',
      reasoningEffort: 'high',
      confidence: 0,
      coldStart: true,
    },
    sampleCount: 0,
    lastUpdatedAt: now,
    decayWeight: 1,
    schemaVersion: SCHEMA_VERSION,
  };
}

/** 一天的毫秒数（多处用，只定义一次）。 */
export const DAY_MS = 86_400_000;
