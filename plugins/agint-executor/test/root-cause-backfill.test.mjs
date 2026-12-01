// agint-executor（2026-12-01）：存量失败行的根因回填。
//
// 钉的是「历史读数会不会被纠正」，不是「跑通」：
//   rootCause 是 12-01 才加的字段。生产实测积了 57 次环境故障
//   （env-unavailable 29 / env-breaker 21 / reaped-orphan 4 /
//     verdict-env-blocked 2 / verdict-interrupted 2）全都没有它 ⇒
//   self-model 的「排除环境噪音」过滤器对这些行永远命中 0 行，
//   「环境坏不再算成域做不到」这件事对存量读数完全不生效。
//
// addFailure 的去重分支只能补「下次复现」的那一条 —— 那不是回填。
//
// 运行：node --test test/root-cause-backfill.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { apply } from '../lib/index.js';

const here = dirname(fileURLToPath(import.meta.url));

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

/** 最小 evolve 假件：本轮没有待跑执行，只为把 tick 走到底。 */
function makeEvolve() {
  return {
    async claimDueExecutions() { return []; },
    async reapOrphanExecutions() { return { reaped: [], count: 0 }; },
    async executionStats() { return { lastWeekCommits: 0 }; },
  };
}

/** 只记录「回填规则」的 evolution-memory 假件（真实去处是 agint.evolution）。 */
function makeEvolution() {
  const calls = [];
  return {
    calls,
    async addFailure() { return { id: 'f-1' }; },
    async backfillFailureRootCause(opts) {
      calls.push(opts);
      return { scanned: 2, updated: 2, unchanged: 0, missing: [], details: [], dryRun: false };
    },
  };
}

const warnings = [];
async function withExecutor({ evolution }, fn) {
  const ctx = makeCtx();
  ctx.provide('agint.evolve', makeEvolve());
  if (evolution !== null) ctx.provide('agint.evolution', evolution);
  const origWarn = ctx.logger.warn;
  ctx.logger.warn = (msg, data) => { warnings.push(String(msg)); origWarn(msg, data); };
  apply(ctx, { enabled: true });
  process.env.AGINT_EXECUTOR = 'on';
  try {
    await fn({ svc: ctx.get('agint.executor') });
  } finally {
    delete process.env.AGINT_EXECUTOR;
  }
}

test('F1 首个 tick 把环境类清单整表交给回填（含判决式 pattern）', async () => {
  const evolution = makeEvolution();
  await withExecutor({ evolution }, async ({ svc }) => {
    await svc.tick({ force: true });
    assert.equal(evolution.calls.length, 1, '首个 tick 必须回填一次');
    const rules = evolution.calls[0].rules;
    const byPattern = new Map(rules.map((r) => [r.pattern, r.rootCause]));
    for (const p of [
      'executor-env-unavailable',
      'executor-env-breaker',
      'executor-reaped-orphan-execution',
      'executor-reap-orphans-failed',
      'executor-settle-failed',
      'executor-settle-verdict-failed',
      'executor-verdict-env-blocked',
      'executor-verdict-interrupted',
    ]) {
      assert.equal(byPattern.get(p), 'ENVIRONMENT_SHIFT', `清单缺 ${p} ⇒ 该 pattern 的历史行永远不会被纠正`);
    }
    assert.equal(rules.length, 8, `清单长度应为 8，实际 ${rules.length}：${[...byPattern.keys()].join(',')}`);
    assert.equal(svc.status().rootCauseBackfilled, true);
    assert.equal(svc.status().lastRootCauseBackfill.updated, 2);
  });
});

test('F2 第二个 tick 不再回填（每进程一次，不刷写盘也不刷日志）', async () => {
  const evolution = makeEvolution();
  await withExecutor({ evolution }, async ({ svc }) => {
    await svc.tick({ force: true });
    await svc.tick({ force: true });
    assert.equal(evolution.calls.length, 1, '回填是启动期一次性动作，不是每 tick 都写一遍存储');
  });
});

test('F3 负控制：真失败模式绝不在回填清单里（不许把域退化洗成环境问题）', async () => {
  const evolution = makeEvolution();
  await withExecutor({ evolution }, async ({ svc }) => {
    await svc.tick({ force: true });
    const patterns = new Set(evolution.calls[0].rules.map((r) => r.pattern));
    for (const p of [
      'executor-run-failed',
      'executor-run-not-actionable',
      'executor-run-refused',
      'executor-verdict-not-actionable',
      'executor-verdict-exhausted',
    ]) {
      assert.equal(patterns.has(p), false, `⛔ ${p} 是提案侧结论，回填根因等于把真实退化洗白`);
    }
  });
});

test('F4 evolution 没有回填能力（旧版本）⇒ tick 照跑，只留一次 warn', async () => {
  const stale = { async addFailure() { return { id: 'f-1' }; } };
  await withExecutor({ evolution: stale }, async ({ svc }) => {
    warnings.length = 0;
    const out = await svc.tick({ force: true });
    assert.equal(out.skipped, undefined, '缺少回填能力不能让整轮 tick 罢工');
    assert.equal(svc.status().rootCauseBackfilled, true, '能力缺失也算「尝试过」，别每 15s 重试');
    assert.equal(warnings.filter((w) => w.includes('回填')).length, 0, '能力缺失是已知状态，不必每轮告警');
  });
});

test('F5 parity：源码里每个传 ENV_ROOT_CAUSE 的调用点，pattern 都必须在清单里', async () => {
  // 为什么扫源码：清单与调用点是两份手写的东西。新增一个环境类调用点却忘了加进清单，
  // 后果是「新数据有根因、老数据没有」——读数时灵时不灵，比完全不修更难查。
  const src = await readFile(join(here, '..', 'lib', 'index.js'), 'utf8');
  const chunks = src.split('recordFailure(').slice(1);
  const fromSource = new Set();
  for (const raw of chunks) {
    const chunk = raw.slice(0, 300);
    if (!chunk.includes('ENV_ROOT_CAUSE')) continue;
    const literal = chunk.match(/^\s*'([^']+)'/);
    if (literal) { fromSource.add(literal[1]); continue; }
    if (chunk.includes('ENV_VERDICTS.has(verdict)')) {
      fromSource.add('executor-verdict-env-blocked');
      fromSource.add('executor-verdict-interrupted');
      continue;
    }
    assert.fail(`无法识别的 recordFailure 调用形态（新增时请同步本测试）：${chunk.slice(0, 160)}`);
  }
  assert.ok(fromSource.size >= 8, `扫描到的环境类调用点只有 ${fromSource.size} 个，扫描规则可能已失效`);

  const evolution = makeEvolution();
  await withExecutor({ evolution }, async ({ svc }) => {
    await svc.tick({ force: true });
    const listed = new Set(evolution.calls[0].rules.map((r) => r.pattern));
    for (const p of fromSource) {
      assert.ok(listed.has(p), `⛔ 调用点 ${p} 会写 rootCause，但回填清单里没有它 ⇒ 该 pattern 的历史行永远补不上`);
    }
  });
});
