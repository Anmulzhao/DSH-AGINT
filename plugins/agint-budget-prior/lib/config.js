/**
 * agint-budget-prior / config.js
 *
 * 配置声明（Cordis 用 `Config` 做校验与 UI）+ 运行期归一化。
 *
 * ⛔ 为什么 schema 里几乎不写 `.default()`、而是在 normalizeConfig 里深合并：
 *   1. zod 的 `.default({})` 作用在 object 上时**不会再把内层字段跑一遍默认值**，
 *      于是 `config: {}` 进来会得到 `tiers: {}`，代码里 `cfg.tiers.cheap.effort`
 *      就是 undefined —— 正是本仓记过的「配置丢了但测试全绿」那类失效。
 *   2. DEFAULTS 只有一份、可被单测直接引用，比散在 schema 字面量里好核对。
 */
import { z } from 'zod';
import { DEFAULT_ALLOW_EFFORTS } from './constants.js';

const Tier = z
  .object({
    /** 目标模型 id；null = 只调档位不换模型（默认，避免拿占位模型名打爆真实请求）。 */
    model: z.string().min(1).nullable().optional(),
    /** 目标 provider；省略 = 沿用当前 provider（换 provider 要显式写，否则可能把模型打到不认它的端点上）。 */
    provider: z.string().min(1).optional(),
    /** 推理档位 id；null = 不动档位。宿主适配器自治，deepseek 实测为 off/low/high/max。 */
    effort: z.string().min(1).nullable().optional(),
  })
  .partial();

/**
 * 对外声明的配置 schema。全部可选 —— 缺省值即推荐值（设计 §9）。
 */
export const Config = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(['observe', 'apply', 'off']).optional(),
    workspaceIsolation: z.boolean().optional(),
    storeRoot: z.string().optional(),
    /**
     * 生效范围。默认只管**交互会话**。
     * 子代理（`agent.meta.origin === 'subagent'`，或带 `meta.parentSession`）默认既不读也不写：
     * AGINT 有 8 个插件会 `agents.create()` 起子代理（dream / evolution-driver / curriculum /
     * abtest / aesthetic-oracle / cron / skill-autocreate / upstream-watch），它们的任务书天然
     * 是「无 @、无文件名」的通用提示，最容易被 L0 泛指纹命中 —— 让省钱逻辑去改自我进化的
     * 思考深度，是最不该自动化的一件事。要覆盖子代理必须显式打开。
     */
    scope: z
      .object({
        includeSubagents: z.boolean().optional(),
      })
      .partial()
      .optional(),
    /**
     * 质量信号口径。
     * `blockedCountsAsFailure` 默认 false：宿主的 blocked 是 pre-step reject（策略拦截），
     * 不是模型失败。设 true 恢复旧口径（规则拦截会拉低 successRate）。
     */
    quality: z
      .object({
        blockedCountsAsFailure: z.boolean().optional(),
      })
      .partial()
      .optional(),
    /**
     * 与 agint-self-model 的协同（降级前的跨子系统否决）。
     * 无映射时**不否决**（fail-open）：生产 capability_map 只有 integration / other / unknown
     * 这类粗域，硬猜映射就是假精度。映射靠 domainHints 显式声明，可审计。
     */
    selfModel: z
      .object({
        enabled: z.boolean().optional(),
        minConfidence: z.number().min(0).max(1).optional(),
        vetoStatuses: z.array(z.string()).optional(),
        domainHints: z.record(z.string(), z.string()).optional(),
      })
      .partial()
      .optional(),
    fingerprint: z
      .object({
        toolPrefixLength: z.number().int().min(0).max(8).optional(),
        promptLengthBuckets: z.array(z.number().positive()).optional(),
      })
      .partial()
      .optional(),
    update: z
      .object({
        halfLifeDays: z.number().positive().optional(),
        minSamples: z.number().int().positive().optional(),
        coldStartSamples: z.number().int().nonnegative().optional(),
        confidenceThreshold: z.number().min(0).max(1).optional(),
      })
      .partial()
      .optional(),
    safety: z
      .object({
        allowDowngrade: z.boolean().optional(),
        downgradeRequires: z
          .object({
            successRate: z.number().min(0).max(1).optional(),
            userCorrectionRate: z.number().min(0).max(1).optional(),
          })
          .partial()
          .optional(),
        neverDowngradeSkills: z.array(z.string()).optional(),
      })
      .partial()
      .optional(),
    thresholds: z
      .object({
        cheapTokensP90: z.number().positive().optional(),
      })
      .partial()
      .optional(),
    /** 允许下发的推理档位白名单；空数组 = 不校验（交给适配器抛错）。 */
    allowEfforts: z.array(z.string()).optional(),
    tiers: z
      .object({
        cheap: Tier.optional(),
        mid: Tier.optional(),
        strong: Tier.optional(),
      })
      .partial()
      .optional(),
    pricing: z
      .object({
        /** 美元 / 百万输入 token；null = 不估算费用（usd 字段留空而不是记 0）。 */
        inputPerMTok: z.number().nonnegative().nullable().optional(),
        outputPerMTok: z.number().nonnegative().nullable().optional(),
      })
      .partial()
      .optional(),
    audit: z
      .object({
        retentionDays: z.number().int().positive().optional(),
      })
      .partial()
      .optional(),
    compact: z
      .object({
        minSamples: z.number().int().nonnegative().optional(),
        staleDays: z.number().positive().optional(),
        intervalHours: z.number().positive().optional(),
      })
      .partial()
      .optional(),
  })
  .partial();

/**
 * 缺省值 = 设计稿 §9 的推荐值。
 * 两处刻意的本机化：
 * - `tiers.*.model` 默认 null（设计稿写了 'cheap-model' 这类占位名，直接下发会把请求
 *   打到不存在的模型上）。默认只调档位，换模型要显式配。
 * - `tiers.mid.effort` 默认 null：mid 的含义是「维持」，不该顺手改档位。
 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'observe',
  workspaceIsolation: true,
  storeRoot: null,
  scope: { includeSubagents: false },
  quality: { blockedCountsAsFailure: false },
  selfModel: {
    enabled: true,
    minConfidence: 0.4,
    vetoStatuses: ['CANNOT'],
    domainHints: {},
  },
  fingerprint: {
    toolPrefixLength: 3,
    promptLengthBuckets: [200, 1000, 5000],
  },
  update: {
    halfLifeDays: 30,
    minSamples: 20,
    coldStartSamples: 20,
    confidenceThreshold: 0.5,
  },
  safety: {
    allowDowngrade: true,
    downgradeRequires: { successRate: 0.9, userCorrectionRate: 0.05 },
    neverDowngradeSkills: ['release', 'security-review'],
  },
  thresholds: { cheapTokensP90: 20_000 },
  allowEfforts: [...DEFAULT_ALLOW_EFFORTS],
  tiers: {
    cheap: { model: null, effort: 'low' },
    mid: { model: null, effort: null },
    strong: { model: null, effort: 'high' },
  },
  pricing: { inputPerMTok: null, outputPerMTok: null },
  audit: { retentionDays: 30 },
  compact: { minSamples: 3, staleDays: 90, intervalHours: 24 },
});

/** 只合并 plain object，null/数组/标量直接覆盖。 */
function deepMerge(base, patch) {
  if (patch === undefined || patch === null) return base;
  if (typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const b = out[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && v && typeof v === 'object' && !Array.isArray(v)
      ? deepMerge(b, v)
      : v;
  }
  return out;
}

/**
 * 把任意来源的配置归一化成完整对象。
 * 解析失败不抛 —— 插件内部错误不得沿主链路上抛（设计 §10.5 故障隔离），
 * 失败时返回全默认值并把错误挂在 `__error` 上供 status() 暴露。
 *
 * @param {unknown} raw
 * @returns {object} 完整配置（含 `__error?: string`）
 */
export function normalizeConfig(raw) {
  const merged = deepMerge(DEFAULTS, raw && typeof raw === 'object' ? raw : {});
  const parsed = Config.safeParse(raw && typeof raw === 'object' ? raw : {});
  if (!parsed.success) {
    return { ...merged, __error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  // 校验通过也仍用 merged：schema 里的 optional 不会填默认值，merged 才是完整配置。
  return merged;
}

/**
 * 先验库根目录。DSH_HOME 优先，其次 ~/.dsh —— 与仓内其它插件同一口径。
 * @param {object} cfg
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
export function resolveStoreRoot(cfg, env = process.env) {
  if (cfg.storeRoot) return cfg.storeRoot;
  const home = env.DSH_HOME || (env.HOME ? `${env.HOME}/.dsh` : '.dsh');
  return `${home}/budget-prior`;
}
