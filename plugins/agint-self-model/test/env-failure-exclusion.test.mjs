/**
 * agint-self-model — 「执行器环境故障」不许被读成「域能力失败」（提案 13f175ba）。
 *
 * 病根：agint-executor 的 recordFailure 把**所有**失败一律写成 category='integration'
 * 且不带根因，于是本插件把「执行器环境坏」读成「integration 域做不到」。11-24 实测：
 * 同一 7 天窗口里 6 条 pass 都在，integration 却被钉死 CANNOT / confidence=0.5。
 *
 * 修法：根因由写入方显式填（failure_pattern.rootCause），本插件只读字段。
 * 本文件钉住四件事，且每条都配负控制（防断言假绿）：
 *   ① 带 ENVIRONMENT_SHIFT 的行被排除 ⇒ 域回到 CAN
 *   ② 没有 rootCause 的旧行照常计入 ⇒ 仍 CANNOT（宁严不漏，真退化不能被吞）
 *   ③ 非环境根因（REASONING_ERROR 等）照常计入 ⇒ 仍 CANNOT（别把修复做成洗白）
 *   ④ 校准实测同口径：环境行不算进 actual 的失败面
 *
 * Run: node --test plugins/agint-self-model/test/env-failure-exclusion.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const selfModel = await import(new URL('../lib/index.js', import.meta.url));

const fresh = () => new Date().toISOString();
const ENV = 'ENVIRONMENT_SHIFT';

function mockCtx(services) {
  const provided = new Map(Object.entries(services));
  return {
    get: (k) => provided.get(k) ?? null,
    provide: (k, v) => provided.set(k, v),
    effect: (fn) => { try { const d = fn(); return typeof d === 'function' ? d : () => {}; } catch { return () => {}; } },
    storageDomain: { open: () => { throw new Error('test: no real storage'); } },
    on: () => () => {},
  };
}

/** 一个域的 n 条失败行；rootCause 不传即「修复前写入的历史行」。 */
const failuresFor = (category, n, rootCause) => Array.from({ length: n }, (_, i) => ({
  id: `pf-${category}-${i}`,
  category,
  pattern: `pattern-${i}`,
  updatedAt: fresh(),
  ...(rootCause ? { rootCause } : {}),
}));

/** 一个域的 n 条成功模板（能力证据的正面面）。 */
const templatesFor = (category, n) => Array.from({ length: n }, (_, i) => ({
  id: `pt-${category}-${i}`,
  category,
  pattern: `ok-${i}`,
  updatedAt: fresh(),
}));

function makeHarness({ failures, templates }) {
  const evolution = {
    queryFailures: async () => failures(),
    queryTemplates: async () => templates(),
    addFailure: async () => ({}),
    getLogRange: async () => [],
    stats: async () => ({}),
  };
  const services = {
    'agint.eventBus.publish': async () => ({ accepted: true }),
    'agint.eventBus.subscribe': () => () => {},
    'agint.evolution': evolution,
    // 根因分布全 0 ⇒ nonEnvRootCauseRatio=1（失败一律「可信」），
    // 这样能证明排除效果来自 failure_pattern.rootCause，而不是分布侧启发式。
    'agint.diagnosis': {
      report: async () => ({
        rootCauseDistribution: {
          REASONING_ERROR: 0, PLANNING_FAILURE: 0, PROMPT_DEFICIENCY: 0,
          TOOL_GAP: 0, KNOWLEDGE_GAP: 0, ENVIRONMENT_SHIFT: 0, UNCERTAIN: 0,
        },
      }),
    },
    'agint.metrics': {
      snapshot: async () => ({ metrics: [] }), collect: async () => ({}), summary: async () => ({ metrics: [] }),
    },
    'agint.toolStats': { summary: async () => ({ summary: [] }) },
  };
  const ctx = mockCtx(services);
  selfModel.apply(ctx, {});
  return {
    update: ctx.get('agint.selfModel.update'),
    snapshot: ctx.get('agint.selfModel.snapshot'),
    calibrate: ctx.get('agint.selfModel.calibrate'),
  };
}

const capOf = (snap, domain) => (snap.capabilities ?? []).find((c) => c.domain === domain);

test('① 6 条 pass + 6 条环境失败（显式 rootCause）⇒ integration 判 CAN，不是 CANNOT', async () => {
  const h = makeHarness({
    failures: () => failuresFor('integration', 6, ENV),
    templates: () => templatesFor('integration', 6),
  });
  await h.update({ trigger: 'weekly' });
  const cap = capOf(await h.snapshot({}), 'integration');
  assert.ok(cap, 'integration 必须出现在能力图里');
  assert.equal(cap.status, 'CAN', '环境故障不是能力不足 —— 6 条 pass 在，就该是 CAN');
  assert.ok(cap.confidence > 0.5, `confidence 不该被环境噪音压到 0.5，实际 ${cap.confidence}`);
});

test('② 负控制：同样的 6 条 pass + 6 条失败，但**没有** rootCause ⇒ 仍 CANNOT', async () => {
  const h = makeHarness({
    failures: () => failuresFor('integration', 6, undefined), // 修复前写入的历史行
    templates: () => templatesFor('integration', 6),
  });
  await h.update({ trigger: 'weekly' });
  const cap = capOf(await h.snapshot({}), 'integration');
  assert.equal(cap.status, 'CANNOT',
    '缺根因时不许排除 —— 静默洗白真实退化比误判更难查');
});

test('③ 负控制：非环境根因（REASONING_ERROR）照常计入 ⇒ CANNOT', async () => {
  const h = makeHarness({
    failures: () => failuresFor('integration', 2, 'REASONING_ERROR'),
    templates: () => templatesFor('integration', 6),
  });
  await h.update({ trigger: 'weekly' });
  const cap = capOf(await h.snapshot({}), 'integration');
  assert.equal(cap.status, 'CANNOT', '只排除环境类，其余根因的失败语义不变');
});

test('④ 校准同口径：环境失败行不算进 actual 的失败面（样本数也不含它）', async () => {
  const h = makeHarness({
    failures: () => failuresFor('codegen', 3, ENV),
    templates: () => templatesFor('codegen', 1),
  });
  await h.update({ trigger: 'weekly' });
  const rows = await h.calibrate({ windowDays: 7 });
  const row = rows.find((r) => r.domain === 'codegen');
  assert.ok(row, 'codegen 必须有校准行');
  assert.equal(row.samples, 1, '3 条环境失败必须从样本里剔除，只剩 1 条模板');
  assert.equal(row.actual, 1, '剔除后实际成功率应为 1（否则校准会把环境噪音当成能力退化）');
});

test('④ 负控制：同样 3 条失败但没有 rootCause ⇒ 仍计入，actual=0.25', async () => {
  const h = makeHarness({
    failures: () => failuresFor('codegen', 3, undefined),
    templates: () => templatesFor('codegen', 1),
  });
  await h.update({ trigger: 'weekly' });
  const rows = await h.calibrate({ windowDays: 7 });
  const row = rows.find((r) => r.domain === 'codegen');
  assert.equal(row.samples, 4, '4 条（3 失败 + 1 成功）');
  assert.equal(row.actual, 0.25);
});

test('⑤ 排除留有痕迹：可审计说明里点名排除了哪几条（不许静默丢数）', async () => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); };
  try {
    const h = makeHarness({
      failures: () => failuresFor('integration', 2, ENV),
      templates: () => templatesFor('integration', 3),
    });
    await h.update({ trigger: 'weekly' });
  } finally {
    console.warn = origWarn;
  }
  assert.ok(
    warns.some((w) => w.includes('环境类失败行') && w.includes('排除 2 条')),
    `应打印可审计的排除说明，实际：${JSON.stringify(warns)}`,
  );
});
