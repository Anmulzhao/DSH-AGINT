/**
 * agint-budget-prior / tools.js
 *
 * model-visible 工具：budget_prior_report（设计 §11.2「统计命令」的落地形态）。
 *
 * ⛔ 输出 schema 是 **strict**（`additionalProperties: false`）：服务返回体多一个
 *   没声明的字段，整条工具输出就会被判失败。所以这里刻意只回扁平、可判定的字段，
 *   不把整个 report 对象直接透传。
 * ⛔ 不用 `null` 表示「没有数据」：JSON schema 里 number|null 的联合类型在宿主校验
 *   上容易出岔子。改用 `-1 = 无数据`，并在描述里写清。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { buildReport, formatReport } from './report.js';

/**
 * @param {{store: object, audit: object, cfg: () => object}} deps
 */
export function createReportTool(deps) {
  return defineTool({
    name: 'budget_prior_report',
    description:
      '查看预算先验插件的工作状态：近 N 天决策数、实际改写数、兜底(L0)占比、非兜底命中率、降级占比、' +
      '安全阀拦截数、各层先验键数、样本最多的几条先验。' +
      '用途：判断插件是否真在工作（决策数为 0 = 在跑但没生效，不是"没有问题"）。' +
      '字段约定：比率为 -1 表示无数据（不是 0%）。',
    parameters: {
      sinceDays: { type: 'number', description: '统计窗口天数，默认 7' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          mode: { type: 'string' },
          enabled: { type: 'boolean' },
          storeStatus: { type: 'string' },
          keysL1: { type: 'number' },
          keysL2: { type: 'number' },
          keysL3: { type: 'number' },
          overrides: { type: 'number' },
          decisions: { type: 'number' },
          applied: { type: 'number' },
          fallbackL0: { type: 'number' },
          priorHitRate: { type: 'number' },
          downgradeShare: { type: 'number' },
          safetyGateBlocked: { type: 'number' },
          avgConfidence: { type: 'number' },
          configError: { type: 'string' },
        },
      },
      render: (_args, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args = {}) {
      const cfg = deps.cfg();
      const sinceDays = Number.isFinite(args.sinceDays) && args.sinceDays > 0 ? args.sinceDays : 7;
      const report = await buildReport({ store: deps.store, audit: deps.audit, cfg, sinceDays });
      const d = report.decisions;
      const num = (v) => (typeof v === 'number' ? Number(v.toFixed(4)) : -1);
      return {
        text: formatReport(report),
        mode: report.config.mode,
        enabled: report.config.enabled,
        storeStatus: report.store.status,
        keysL1: report.store.counts.L1,
        keysL2: report.store.counts.L2,
        keysL3: report.store.counts.L3,
        overrides: report.overrides.count,
        decisions: d.total,
        applied: d.applied,
        fallbackL0: d.byLevel.L0 ?? 0,
        priorHitRate: num(d.priorHitRate),
        downgradeShare: num(d.downgradeShare),
        safetyGateBlocked: d.safetyGateBlocked,
        avgConfidence: num(d.avgConfidence),
        configError: report.config.configError ?? '',
      };
    },
  });
}
