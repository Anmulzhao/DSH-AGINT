// agint-executor（2026-11-07）：环境故障与提案失败分开记账。
//
// 这一组钉的是**归因**，不是「跑通」：
//   ① LLM 通道挂掉（driver 抛错）⇒ 顺延 + 退还尝试额度，**不**把提案记成 failed
//   ② 连续环境故障到阈值 ⇒ 熔断，本轮剩的不再捡；冷却期内 tick 直接跳过
//   ③ 非环境失败（LLM 产出不合格）照旧走原逻辑，不许被环境判据放行
//   ④ 判据与退避是纯函数：正反例逐条钉死
//
// 实机背景（提案 cdf41d63，2026-11-07 07:52–08:15）：
//   子代理每次 4–9 秒返回 stopReason=error、0 条消息；两次批准各烧 2 次重试额度，
//   最后面板显示「已批准·执行失败」，而提案一行代码都没改。
//
// 运行：node --test test/env-failure.test.mjs

import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';
import { isEnvironmentFailure, envBackoffMs } from '../lib/env.js';

function makeCtx() {
  const provides = new Map();
  return {
    effect(fn) { fn(); },
    provide(k, v) { provides.set(k, v); },
    get(k) { return provides.get(k) ?? null; },
    on() {},
    setInterval() { return { dispose() {} }; },
    setTimeout() { return { dispose() {} }; },
    logger: { warn() {}, info() {}, error() {} },
  };
}

function makeFakeEvolve({ proposal, jobs = [] } = {}) {
  const calls = { finish: [], requeue: [], markNotActionable: [] };
  const state = { proposal: proposal ? { ...proposal } : null, jobs: jobs.map((j) => ({ ...j })) };
  return {
    calls,
    state,
    async getProposal(id) { return state.proposal && state.proposal.id === id ? { ...state.proposal } : null; },
    async claimDueExecutions() {
      return state.jobs
        .filter((j) => j.state === 'queued' || j.state === 'deferred')
        .map((j) => ({ ...j, state: 'running', attempts: (j.attempts ?? 0) + 1 }));
    },
    async finishExecution(id, patch) { calls.finish.push({ id, patch }); return { id, ...patch }; },
    async requeueExecution(id, opts) { calls.requeue.push({ id, opts }); return { id, ...opts }; },
    async executionStats() { return { lastWeekCommits: 0 }; },
    async enqueueExecution() { return { enqueued: true, job: { id: 'exec-fake' } }; },
    async reapOrphanExecutions() { return { reaped: [], count: 0 }; },
  };
}

async function withExecutor({ evolve, driver, config = {}, force = true, extra = {} }, fn) {
  const ctx = makeCtx();
  ctx.provide('agint.evolve', evolve);
  // 额外 service（如 'agint.evolution' = evolution-memory，addFailure 的真实去处）。
  // ⛔ 别把 evolve 假件同时塞进 'agint.evolution'：生产里这是两个不同插件。
  for (const [k, v] of Object.entries(extra)) ctx.provide(k, v);
  if (driver !== undefined && driver !== null) ctx.provide('agint.evolutionDriver', driver);
  apply(ctx, { enabled: false, ...config });
  process.env.AGINT_EXECUTOR = 'on';
  try {
    await fn({ svc: ctx.get('agint.executor'), ctx, force });
  } finally {
    delete process.env.AGINT_EXECUTOR;
  }
}

const job = (over = {}) => ({
  id: 'exec-env-1', proposalId: 'p-env', mode: 'immediate', dueAt: new Date().toISOString(),
  state: 'queued', attempts: 0, ...over,
});
const approved = (over = {}) => ({ id: 'p-env', status: 'approved', execMode: 'immediate', blocker: '', ...over });
const llmBroken = () => ({
  runForProposal: async () => {
    throw new Error('evolution-driver aborted: llm unavailable: stopReason=error');
  },
});

// ── ① LLM 挂掉 ⇒ 顺延 + 退还额度，提案不记失败 ────────────────────────
{
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [job()] });
  await withExecutor({
    evolve,
    driver: llmBroken(),
    config: { maxAttempts: 2, retryDelayMs: 300_000 },
  }, async ({ svc }) => {
    const out = await svc.tick({ force: true });
    const r = out.results[0];
    assert.equal(r.env, true, '环境故障必须自报身份，日志/周报才归得了因');
    assert.equal(r.deferred, true, '环境故障是顺延，不是失败');
    assert.equal(evolve.calls.finish.length, 0, '⛔ 不许把提案结算成 failed');
    assert.equal(evolve.calls.requeue.length, 1);
    const opts = evolve.calls.requeue[0].opts;
    assert.equal(opts.deferred, true, 'deferred=true ⇒ 提案 execState=deferred，面板显示「已顺延」');
    assert.equal(opts.refundAttempt, true, '⛔ 必须退还本次 claim 消耗的尝试额度');
    assert.match(opts.reason, /环境不可用/);
    assert.ok(Date.parse(opts.dueAt) > Date.now(), '顺延时刻必须在将来');
    assert.equal(svc.status().envDeferred, 1);
    assert.equal(svc.status().failed, 0, 'failed 计数器不许被环境故障污染');
  });
}

// ── ② 连续环境故障到阈值 ⇒ 熔断，本轮剩的不再捡；冷却期内跳过 ─────────
{
  const evolve = makeFakeEvolve({
    proposal: approved(),
    jobs: [job({ id: 'exec-a' }), job({ id: 'exec-b' }), job({ id: 'exec-c' })],
  });
  const ctx = makeCtx();
  ctx.provide('agint.evolve', evolve);
  ctx.provide('agint.evolutionDriver', llmBroken());
  // enabled=true：熔断要验的是普通 tick 路径（force 允许穿透，不能用来验熔断）
  // effect() 里会 setInterval + wake，假 ctx 的 setTimeout 不触发回调 ⇒ 不会提前跑。
  apply(ctx, { enabled: true, envBreakerThreshold: 2, envBreakerCooldownMs: 600_000 });
  process.env.AGINT_EXECUTOR = 'on';
  try {
    const svc = ctx.get('agint.executor');
    const now = Date.now();
    const first = await svc.tick({ now });
    assert.equal(first.results.length, 2, '第二次环境故障后必须立刻停手，第三条不许再撞墙');
    assert.equal(svc.status().breakerTrips, 1);
    assert.equal(svc.status().envStreak, 2);
    const second = await svc.tick({ now: now + 1000 });
    assert.equal(second.skipped, true);
    assert.match(second.reason, /环境熔断中/);
    // 冷却结束后恢复
    const third = await svc.tick({ now: now + 600_001 });
    assert.notEqual(third.skipped, true, '冷却到期必须自动恢复，不能永久停摆');
  } finally {
    delete process.env.AGINT_EXECUTOR;
  }
}

// ── ③ 非环境失败不许被环境判据放行 ────────────────────────────────────
{
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [job()] });
  await withExecutor({
    evolve,
    driver: { runForProposal: async () => ({ skipped: true, failures: ['p-env: oldText not found in target file (hallucination guard)'] }) },
    config: { maxAttempts: 1, retryDelayMs: 1000 },
  }, async ({ svc }) => {
    const out = await svc.tick({ force: true });
    assert.notEqual(out.results[0].env, true, 'LLM 产出不合格不是环境故障');
    assert.equal(evolve.calls.finish.length, 1, '额度用完 ⇒ 照常结算为失败');
    assert.equal(evolve.calls.finish[0].patch.ok, false);
    assert.equal(svc.status().envDeferred, 0);
  });
}

// ── ④ 纯判据正反例 ────────────────────────────────────────────────────
{
  const envTrue = [
    'driver 抛错：evolution-driver aborted: llm unavailable: stopReason=error',
    'llm unavailable: timeout',
    'spawn provider not registered',
    'agents service missing (create() not callable)',
    'read failed: ECONNRESET',
    'HTTP 429 too many requests',
  ];
  for (const s of envTrue) assert.equal(isEnvironmentFailure(s), true, `应判为环境故障：${s}`);
  const envFalse = [
    'not-actionable（这条提案没有可改的目标）：no target asset resolved',
    'llm judged not applicable',
    'oldText not found in target file (hallucination guard)',
    'fabricated entities in newText: foo (entity gate)',
    'commit 未通过（policy/verify 拒绝）',
    '',
  ];
  for (const s of envFalse) assert.equal(isEnvironmentFailure(s), false, `不许判为环境故障：${s}`);

  assert.equal(envBackoffMs(1, 300_000, 1_800_000), 300_000);
  assert.equal(envBackoffMs(2, 300_000, 1_800_000), 600_000);
  assert.equal(envBackoffMs(9, 300_000, 1_800_000), 1_800_000, '必须封顶，不许无限翻倍');
  assert.equal(envBackoffMs(0, 300_000, 1_800_000), 300_000, 'attempts=0 按第一次算');
}

// ── ⑤ 提案级 commits[] 要透传给 evolve（面板只读 proposal 表）──────────
{
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [job()] });
  await withExecutor({
    evolve,
    driver: {
      runForProposal: async () => ({
        skipped: false,
        ok: true,
        commit: { ok: true, path: 'plugins/x/a.js', policyDecision: 'AUTO_DEPLOY' },
        commits: [
          { path: 'plugins/x/a.js', policyDecision: 'AUTO_DEPLOY' },
          { path: 'plugins/_shared/helper.js', created: true },
        ],
        scope: { complete: true, unitsApplied: 2, unitsTotal: 2, remainingUnits: [] },
      }),
    },
  }, async ({ svc }) => {
    await svc.tick({ force: true });
    assert.equal(evolve.calls.finish.length, 1);
    const patch = evolve.calls.finish[0].patch;
    assert.equal(patch.commits.length, 2, '⛔ 不许把多文件执行压成单个 commitPath');
    assert.equal(patch.commits[1].created, true);
    assert.equal(patch.partial, false, 'complete=true ⇒ 不是 partial');
  });
}

// ── ⑥ 顺延时刻不能用「tick 起始的 now」────────────────────────────────
//
// 2026-12-01 实机（提案 13f175ba）：一次 driver 调用跑满 LLM 超时 600s 才结算，
// 而 `now` 是 10 分钟前 claim 那一刻的 ⇒ `now + 300s` 落在**过去** ⇒
// 12:50:48 顺延、12:50:52 第 2 次执行就起跑（dueAt 写的是 12:45:32）。
// 「顺延」退化成「自旋」，每轮白付一次 10 分钟的 LLM 超时。
{
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [job()] });
  await withExecutor({
    evolve,
    driver: llmBroken(),
    config: { maxAttempts: 2, retryDelayMs: 300_000 },
  }, async ({ svc }) => {
    // 模拟「这条 job 是 12 分钟前 claim 的，现在才结算」
    const staleNow = Date.now() - 12 * 60_000;
    const out = await svc.tick({ force: true, now: staleNow });
    assert.equal(out.results[0].deferred, true, '仍然要判成环境顺延');
    const dueAt = evolve.calls.requeue[0].opts.dueAt;
    assert.ok(
      Date.parse(dueAt) > Date.now(),
      `⛔ 顺延时刻必须相对**结算时刻**，落在过去就等于立刻重试（自旋）：${dueAt}`,
    );
  });
}

// ── ⑦ 每轮 tick 都要补排「批准了但队列里没有执行」的提案 ───────────────
//
// 入队只发生在 setStatus() 那一次 syncExecutionQueue()，它抛错只留一条 warn。
// 面板把这种形态判成 stalled /「应入队未入队（缺陷）」、side=system ——
// 修法就在这里：每轮问一次 evolve，把它补回队列（dsh 自动化任务也才会被建出来）。
{
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [] });
  const calls = [];
  evolve.reconcileStalledQueue = async (opts) => {
    calls.push(opts);
    return { enqueued: 1, skipped: 0, details: [{ id: 'p-env' }] };
  };
  await withExecutor({ evolve, driver: llmBroken() }, async ({ svc }) => {
    await svc.tick({ force: true });
    assert.equal(calls.length, 1, '每轮 tick 必须补排一次');
    assert.ok(calls[0].minAgeMs > 0, '⛔ 必须带年龄闸，否则会和正在入队的批准路径抢排');
    assert.equal(svc.status().reconciled, 1, '补排次数要计数');
  });
}

// ── ⑧ 记账要带根因：环境故障标 ENVIRONMENT_SHIFT，提案失败不标 ──────────
//
// 病根（提案 13f175ba）：recordFailure 一律写 category='integration' 且不带根因，
// 于是 agint-self-model 把「执行器环境坏」读成「integration 域做不到」——
// 11-24 实测同一 7 天窗口 6 条 pass 都在，域却被钉死 CANNOT。
// 这里钉的是**源头**：执行器自己知道这条是不是环境故障，必须当场标出来。
{
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [job()] });
  const rows = [];
  const evolution = { addFailure: async (rec) => { rows.push(rec); return { id: `f-${rows.length}`, ...rec }; } };
  await withExecutor({
    evolve,
    extra: { 'agint.evolution': evolution },
    driver: llmBroken(),
    config: { maxAttempts: 2, retryDelayMs: 300_000 },
  }, async ({ svc }) => {
    await svc.tick({ force: true });
    const envRow = rows.find((r) => r.pattern === 'executor-env-unavailable');
    assert.ok(envRow, '环境顺延要落失败模式（周报/面板查得动）');
    assert.equal(envRow.rootCause, 'ENVIRONMENT_SHIFT',
      '⛔ 环境故障不标根因 ⇒ self-model 只能把它当域能力失败');
  });
}

// ⑧ 反向：非环境失败（LLM 产出不合格）不带 rootCause ⇒ 照常计入能力证据
{
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [job()] });
  const rows = [];
  const evolution = { addFailure: async (rec) => { rows.push(rec); return { id: `f-${rows.length}`, ...rec }; } };
  await withExecutor({
    evolve,
    extra: { 'agint.evolution': evolution },
    driver: { runForProposal: async () => ({ skipped: true, failures: ['p-env: oldText not found in target file (hallucination guard)'] }) },
    config: { maxAttempts: 1, retryDelayMs: 1000 },
  }, async ({ svc }) => {
    await svc.tick({ force: true });
    const runRow = rows.find((r) => r.pattern === 'executor-run-failed');
    assert.ok(runRow, '真失败也要落账');
    assert.equal('rootCause' in runRow, false,
      '⛔ 不许给真失败乱标根因 —— 那等于把真实退化洗白成环境问题');
  });
}

// ⑧ 熔断那条也要带根因（它是最容易被当成「域做不到」的一条：连续 N 次全挂）
{
  const evolve = makeFakeEvolve({
    proposal: approved(),
    jobs: [job({ id: 'exec-a' }), job({ id: 'exec-b' })],
  });
  const rows = [];
  const evolution = { addFailure: async (rec) => { rows.push(rec); return { id: `f-${rows.length}`, ...rec }; } };
  await withExecutor({
    evolve,
    extra: { 'agint.evolution': evolution },
    driver: llmBroken(),
    config: { enabled: true, envBreakerThreshold: 2, envBreakerCooldownMs: 600_000 },
  }, async ({ svc }) => {
    await svc.tick({ force: true });
    const breakerRow = rows.find((r) => r.pattern === 'executor-env-breaker');
    assert.ok(breakerRow, '熔断要落账');
    assert.equal(breakerRow.rootCause, 'ENVIRONMENT_SHIFT', '熔断是环境故障');
  });
}

// ── ⑨ 结案记账也按**判决名**标根因（env-blocked / interrupted 不是提案的错）──
//
// 这条口容易漏：settle() 里的 pattern 是动态拼的 `executor-verdict-<verdict>`，
// 生产实测已有 `executor-verdict-env-blocked`×2 / `executor-verdict-interrupted`×2
// 被记成 integration，等于把「通道挂了我被打断」写成「integration 域做不到」。
{
  const rows = [];
  const evolution = { addFailure: async (rec) => { rows.push(rec); return { id: `f-${rows.length}`, ...rec }; } };
  const evolve = makeFakeEvolve({ proposal: approved(), jobs: [job()] });
  evolve.settleExecution = async (id, patch) => ({ id, ...patch });
  await withExecutor({
    evolve,
    extra: { 'agint.evolution': evolution },
    driver: llmBroken(),
    // envMaxDeferrals=1：同一实例里第二次 tick 就走到上限 ⇒ env-blocked
    config: { maxAttempts: 5, retryDelayMs: 1000, envMaxDeferrals: 1, envBackoffMs: 1 },
  }, async ({ svc }) => {
    await svc.tick({ force: true });
    await svc.tick({ force: true });
    const row = rows.find((r) => r.pattern === 'executor-verdict-env-blocked');
    assert.ok(row, 'env-blocked 结案要落账');
    assert.equal(row.rootCause, 'ENVIRONMENT_SHIFT', 'env-blocked = 环境故障顺延到上限，不是提案的错');
  });
}

// ⑨ interrupted（宿主重启打断）：同样标环境类；exhausted 则**不标**（提案侧结论）
{
  const rows = [];
  const evolution = { addFailure: async (rec) => { rows.push(rec); return { id: `f-${rows.length}`, ...rec }; } };

  // interrupted：走 converge 历史悬案那条路（错误原文带「宿主重启」）
  const evolveA = makeFakeEvolve({ proposal: null, jobs: [] });
  evolveA.settleExecution = async (id, patch) => ({ id, ...patch });
  evolveA.listUnsettledProposals = async () => [{
    id: 'p-interrupted',
    execState: 'failed',
    error: '孤儿执行（宿主重启遗留的 running 行）已回收',
    updatedAt: new Date(Date.now() - 3600_000).toISOString(),
  }];
  await withExecutor({ evolve: evolveA, extra: { 'agint.evolution': evolution }, driver: llmBroken() },
    async ({ svc }) => {
      await svc.settleUnsettled();
      const row = rows.find((r) => r.pattern === 'executor-verdict-interrupted');
      assert.ok(row, 'interrupted 结案要落账');
      assert.equal(row.rootCause, 'ENVIRONMENT_SHIFT', '被重启打断不是域能力不足');
    });

  // exhausted：真失败到额度上限 ⇒ 不许标根因（否则等于把真实退化洗白）
  rows.length = 0;
  const evolveB = makeFakeEvolve({ proposal: approved(), jobs: [job({ id: 'exec-x' })] });
  evolveB.settleExecution = async (id, patch) => ({ id, ...patch });
  await withExecutor({
    evolve: evolveB,
    extra: { 'agint.evolution': evolution },
    driver: { runForProposal: async () => ({ skipped: true, failures: ['p-env: oldText not found in target file (hallucination guard)'] }) },
    config: { maxAttempts: 1, retryDelayMs: 1000 },
  }, async ({ svc }) => {
    await svc.tick({ force: true });
    const row = rows.find((r) => r.pattern === 'executor-verdict-exhausted');
    assert.ok(row, 'exhausted 结案要落账');
    assert.equal('rootCause' in row, false, 'exhausted 是提案侧结论，照常计入能力证据');
  });
}

console.log('env-failure.test.mjs: all cases passed');
