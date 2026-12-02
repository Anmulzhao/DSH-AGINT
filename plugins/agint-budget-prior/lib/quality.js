/**
 * agint-budget-prior / quality.js
 *
 * 质量代理信号（设计 §6.5）。这一段是「最容易糊弄过去、但决定成败」的部分，
 * 所以每个信号的判定口径都写成可单测的纯函数，并在返回值里带 `signals` 明细，
 * 便于事后按原因归因（审计里能看见「这条为什么被判成失败」）。
 *
 * 硬负信号：max-tokens（预算给少了）、error/blocked（执行失败）
 * 软负信号：retried（同一 turn 内同名工具+相似参数重复调用）
 * 弱负信号：userCorrectionRate / upgradeRate（下一 turn 才判，见 prior.js）
 */
import { CORRECTION_PATTERNS, UPGRADE_REQUEST_PATTERNS } from './constants.js';

/**
 * 从 UserMessage 取纯文本。content 是 ContentBlock[]，只取 text 块；
 * 图像/附件块不计入（它们的成本不是文字长度能表达的）。
 * @param {{content?: unknown}} message
 * @returns {string}
 */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 是否像「用户纠正了上一轮」。命中任一正则即算。 */
export function detectCorrection(text) {
  return CORRECTION_PATTERNS.some((re) => re.test(text || ''));
}

/** 是否像「用户要求换模型/再想一遍」。 */
export function detectUpgradeRequest(text) {
  return UPGRADE_REQUEST_PATTERNS.some((re) => re.test(text || ''));
}

/**
 * 参数相似度归一：小写、压空白、连续数字折叠成 N。
 * 不追求语义相似 —— 同名工具 + 归一后同样参数出现两次就已经是很强的重试信号了。
 */
export function normalizeArgs(raw) {
  const s = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
  return s
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}[\]:,])\s*/g, '$1') // 去掉结构符号两侧空白：`{"n": 1}` 与 `{"n":1}` 视为等价
    .replace(/\d+/g, 'N')
    .slice(0, 400);
}

/**
 * 重试检测：同一 turn 内出现「同名工具 + 归一后相同参数」的第二次调用。
 * @param {{name: string, arguments?: string}[]} toolCalls
 * @returns {{retried: boolean, pairs: string[]}}
 */
export function detectRetry(toolCalls) {
  const seen = new Set();
  const pairs = [];
  for (const call of toolCalls || []) {
    const name = call?.name ?? 'unknown';
    const sig = `${name}::${normalizeArgs(call?.arguments)}`;
    if (seen.has(sig)) {
      if (!pairs.includes(sig)) pairs.push(sig);
    } else {
      seen.add(sig);
    }
  }
  return { retried: pairs.length > 0, pairs };
}

/**
 * 把 turn 缓冲压成一条样本。
 *
 * @param {object} buf
 * @param {{startedAt:number, usage:{inputTokens:number, outputTokens:number, totalTokens?:number}, steps:Set<number>|number[], toolCalls:{name:string,arguments?:string}[], modelId?:string}} buf
 * @param {{kind: string}} [endReason]
 * @param {{now?: number, pricing?: {inputPerMTok:number|null, outputPerMTok:number|null}}} [opts]
 * @returns {object|null} 样本；无可信 usage 时返回 null（调用方丢弃，绝不记 0）
 */
export function summarizeTurn(buf, endReason, opts = {}) {
  const now = opts.now ?? Date.now();
  const usage = buf?.usage ?? {};
  const input = Number(usage.inputTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  // 只有每个 step 都报了 totalTokens 才用总量（部分缺失时累加值会偏小 ⇒ 先验低估成本）
  const totalComplete = Number.isFinite(usage.totalSteps) && usage.totalSteps > 0 && usage.totalSteps === usage.steps;
  const total = totalComplete && Number.isFinite(usage.totalTokens) ? usage.totalTokens : input + output;
  if (!Number.isFinite(total) || total <= 0) return null;

  // steps 存的是「跑过的 step 序号集合」（assistant/message 每个 step 一条），
  // 用它而不是 turn 内的最大 step 号：中断的 step 不该被算成完整执行。
  const stepCount = Array.isArray(buf.steps) ? new Set(buf.steps).size : 0;
  const { retried, pairs } = detectRetry(buf.toolCalls);

  const pricing = opts.pricing ?? {};
  const usd =
    Number.isFinite(pricing.inputPerMTok) || Number.isFinite(pricing.outputPerMTok)
      ? ((input * (pricing.inputPerMTok ?? 0)) + (output * (pricing.outputPerMTok ?? 0))) / 1_000_000
      : null;

  return {
    tokens: total,
    inputTokens: input,
    outputTokens: output,
    latencyMs: Math.max(0, now - (buf.startedAt ?? now)),
    stepCount: Math.max(1, stepCount || (buf.stepCountMax ?? 1)),
    usd,
    endReason: endReason?.kind ?? 'unknown',
    retried,
    signals: {
      retriedPairs: pairs,
      endReason: endReason?.kind ?? 'unknown',
    },
    modelId: buf.modelId ?? 'unknown',
    toolSequence: (buf.toolCalls || []).map((c) => c?.name ?? 'unknown'),
  };
}
