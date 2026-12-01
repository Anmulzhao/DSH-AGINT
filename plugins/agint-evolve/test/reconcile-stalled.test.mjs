// agint-evolve 补排队回归（2026-12-01，提案 13f175ba）。
//
// 事故形状：批准 → 入队是 `setStatus()` 里唯一一次 `syncExecutionQueue()`。
// 它抛错只留一条 warn，提案从此永久停在 `approved + execState=idle`。
// 面板把这种形态判成 `stalled` /「已批准·应入队未入队（缺陷）」、side=**system**，
// 也就是说这是一个**报了两周却没有修法**的警报。
//
// 这一组钉的是「补排的判定边界」，不是「跑通」：
//   R1 该补的补上：approved + immediate + idle + 队列空 ⇒ 入队，提案转 queued
//   R2 ⛔ 年龄闸：updatedAt 太新（批准路径可能正在入队）⇒ 不碰
//   R3 ⛔ manual / blocker / 已有活跃 job ⇒ 一条都不许补
//   R4 限流：一次最多 limit 条
//
// 运行：node --import ./test/_stub-register.mjs --test test/reconcile-stalled.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';

/**
 * 两表可读写的假 storageDomain。
 * ⛔ 不能只桩 proposal：补排队要读 execution 表判断「有没有活跃 job」，
 *    桩成永久空表等于把 R3 的一半判据测没了。
 */
function makeMockCtx(seeds = []) {
  const tables = new Map(); // name -> Map(id -> value)
  const tableOf = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  for (const row of seeds) tableOf('proposal').set(row.id, row);

  const ctx = {
    storageDomain: {
      async open(domainSpec) {
        for (const name of Object.keys(domainSpec.tables ?? {})) tableOf(name);
        return {
          name: domainSpec.name,
          version: domainSpec.version,
          table(name) {
            const m = tableOf(name);
            return {
              get: (id) => m.get(id) ?? null,
              put: async (id, value) => { m.set(id, value); return true; },
              delete: async (id) => m.delete(id),
              entries: () => [...m.entries()],
            };
          },
          async close() {},
        };
      },
    },
    tools: { register() {} },
    _provides: new Map(),
    _effects: [],
    provide(k, v) { this._provides.set(k, v); },
    get(k) { return this._provides.get(k) ?? null; },
    effect(fn) { this._effects.push(fn()); },
    on() {},
    setInterval() { return { dispose() {} }; },
  };
  return { ctx, tableOf };
}

const OLD = '2026-11-30T00:00:00.000Z';
const row = (over = {}) => ({
  id: 'p-reconcile-1',
  title: '待补排的提案',
  body: '正文',
  category: 'plugin',
  status: 'approved',
  source: '',
  note: '',
  blocker: '',
  unblockCondition: '',
  execMode: 'immediate',
  execAt: '',
  execState: 'idle',
  execAttempts: 0,
  execError: '',
  execStartedAt: '',
  execFinishedAt: '',
  autoExecutable: true,
  createdAt: OLD,
  updatedAt: OLD,
  ...over,
});

async function withEvolve(fn, { seeds = [], jobs = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agint-evolve-reconcile-'));
  const { ctx, tableOf } = makeMockCtx(seeds);
  apply(ctx, { root });
  const evolve = ctx.get('agint.evolve');
  // 执行行直接写进假表：补排要读它判「有没有活跃 job」。
  for (const j of jobs) tableOf('execution').set(j.id, j);
  try {
    await fn({ evolve, ctx });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// ── R1 该补的补上 ────────────────────────────────────────────────────
test('R1 已批准 + immediate + 队列空 ⇒ 补排一行执行并把提案转 queued', async () => {
  await withEvolve(async ({ evolve }) => {
    const out = await evolve.reconcileStalledQueue({ limit: 3, minAgeMs: 120_000 });
    assert.equal(out.enqueued, 1, 'plan 就绪却没有执行 ⇒ 必须补上');
    assert.equal(out.details[0].id, 'p-reconcile-1');
    assert.match(out.details[0].execId, /^exec-/, '要给出执行行 id，日志才追得下去');
    const p = await evolve.getProposal('p-reconcile-1');
    assert.equal(p.execState, 'queued', '⛔ 补排之后提案必须转 queued，否则下一轮还会被补一次');
  }, { seeds: [row()] });
});

// ── R2 年龄闸：批准路径此刻可能正在入队 ──────────────────────────────
test('R2 updatedAt 太新 ⇒ 不碰（批准路径正在入队，抢排会排出两条）', async () => {
  const now = Date.now();
  await withEvolve(async ({ evolve }) => {
    const out = await evolve.reconcileStalledQueue({ limit: 3, minAgeMs: 120_000, now });
    assert.equal(out.enqueued, 0, '刚刚更新的提案不许被抢排');
    const p = await evolve.getProposal('p-reconcile-1');
    assert.equal(p.execState, 'idle');
  }, { seeds: [row({ updatedAt: new Date(now - 5_000).toISOString() })] });
});

// ── R3 不该补的一条都不许补 ──────────────────────────────────────────
test('R3 manual / 有 blocker / 已有活跃 job ⇒ 全部跳过', async () => {
  const seeds = [
    row({ id: 'p-manual', execMode: 'manual' }),
    row({ id: 'p-blocked', blocker: '等前置' }),
    row({ id: 'p-scheduled', execMode: 'scheduled', execAt: '' }),
    row({ id: 'p-active' }),
  ];
  const jobs = [{
    id: 'exec-active-1', proposalId: 'p-active', mode: 'immediate',
    dueAt: OLD, state: 'queued', attempts: 0, createdAt: OLD, updatedAt: OLD,
  }];
  await withEvolve(async ({ evolve }) => {
    const out = await evolve.reconcileStalledQueue({ limit: 10, minAgeMs: 0 });
    assert.equal(out.enqueued, 0, '这一组没有一条该被补排');
    for (const id of ['p-manual', 'p-blocked', 'p-scheduled']) {
      const p = await evolve.getProposal(id);
      assert.equal(p.execState, 'idle', `${id} 不该被动过`);
    }
  }, { seeds, jobs });
});

// ── R4 限流 ──────────────────────────────────────────────────────────
test('R4 limit=1 ⇒ 一轮只补一条，剩下的留在下一轮', async () => {
  const seeds = [row({ id: 'p-a' }), row({ id: 'p-b' }), row({ id: 'p-c' })];
  await withEvolve(async ({ evolve }) => {
    const out = await evolve.reconcileStalledQueue({ limit: 1, minAgeMs: 0 });
    assert.equal(out.enqueued, 1, '存储抖动后不许一口气把队列灌满');
    const next = await evolve.reconcileStalledQueue({ limit: 1, minAgeMs: 0 });
    assert.equal(next.enqueued, 1, '下一轮继续补，不是永久丢弃');
  }, { seeds });
});

console.log('reconcile-stalled.test.mjs: all cases passed');
