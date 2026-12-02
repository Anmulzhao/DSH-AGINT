/**
 * agint-evolve: writeReview 的端到端验证（2026-12-02，A1）
 *
 * 单测钉的是「纯函数算得对不对」，这里钉的是**接线通不通**：
 * 真跑一次 writeReview → 快照读到 known-red 清单 → 探针报出 tests.knownRed / ingest.stale
 * → 自动提案落库 → 第二次跑被去重挡住。
 *
 * 用最小 mock ctx（与 test/smoke.mjs 同型），不起 dsh、不碰生产存储。
 * ⛔ 三个必须分开断言的东西：dry-run 不许落库、真跑必须落库、重复跑必须跳过。
 *    「提了但没落库」和「没东西可提」在返回体里长得一样，只能靠这三条区分。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../lib/index.js';
import { AUTO_SOURCE_PREFIX } from '../lib/auto-propose.js';

function makeMockCtx() {
  const tables = new Map();
  const provides = new Map();
  return {
    storageDomain: {
      async open(spec) {
        return {
          name: spec.name,
          version: spec.version,
          table(name) {
            let t = tables.get(name);
            if (!t) { t = new Map(); tables.set(name, t); }
            return {
              get: (id) => t.get(id) ?? null,
              put: async (id, value) => { t.set(id, value); return true; },
              delete: async (id) => t.delete(id),
              entries: () => [...t.entries()],
            };
          },
          async close() {},
        };
      },
    },
    _tables: tables,
    _effects: [],
    effect(fn) { this._effects.push(fn()); },
    provide(k, v) { provides.set(k, v); },
    get(k) { return provides.get(k) ?? null; },
    on() {},
    setInterval() { return { dispose() {} }; },
  };
}

const DAY = 86400_000;
const isoAgo = (days) => new Date(Date.now() - days * DAY).toISOString();

async function makeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'agint-auto-propose-'));
  const knownRedPath = join(dir, 'known-red.json');
  await writeFile(knownRedPath, JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    entries: [
      // 30 天前登记、标了 fix ⇒ 应当被提成「长期红测试」
      { file: 'plugins/x/test/x.test.mjs', test: '某条老的红的', disposition: 'fix', reason: '待修', owner: '', since: isoAgo(30).slice(0, 10) },
      // 负控制：永不催
      { file: 'plugins/x/test/y.test.mjs', test: '故意红', disposition: 'expected', reason: '负控制', owner: '', since: isoAgo(200).slice(0, 10) },
    ],
  }, null, 2), 'utf8');
  return { dir, knownRedPath };
}

function makeServices() {
  const provides = new Map();
  provides.set('agint.inputGateway', {
    async getStatus() {
      return {
        gateway: 'agint-input-gateway',
        channels: [
          // 12 天没采 ⇒ 滞留
          { channelId: 'C2', channelType: 'weekly', enabled: true, lastFetchAt: isoAgo(12), counters: { fetchCount: 6, signalsEmitted: 2 } },
          // 刚采过 ⇒ 不该报
          { channelId: 'C4', channelType: 'weekly', enabled: true, lastFetchAt: isoAgo(1), counters: { fetchCount: 9, signalsEmitted: 4 } },
        ],
      };
    },
  });
  return provides;
}

test('writeReview：dry-run 只算账不落库，报告里写明会提什么', async () => {
  const { dir, knownRedPath } = await makeFixture();
  try {
    const ctx = makeMockCtx();
    for (const [k, v] of makeServices()) ctx.provide(k, v);
    apply(ctx, { root: dir, knownRedPath, autoPropose: { dryRun: true } });
    const evo = ctx.get('agint.evolve');

    const out = await evo.writeReview({});

    const keys = out.findings.map((f) => f.key);
    assert.ok(keys.includes('tests.knownRed'), '长期红测试探针应触发');
    assert.ok(keys.includes('ingest.stale'), '采集滞留探针应触发');

    assert.equal(out.autoPropose.dryRun, true);
    assert.equal(out.autoPropose.created.length, 0, 'dry-run 不许落库');
    assert.deepEqual(out.autoPropose.planned.map((p) => p.key).sort(), ['ingest.stale', 'tests.knownRed']);

    const md = await readFile(join(dir, out.path), 'utf8');
    assert.match(md, /## 二·D、长期红测试/);
    assert.match(md, /## 二·E、自动提案/);
    assert.match(md, /dry-run/);
    assert.match(md, /某条老的红的/);

    // 提案表必须还是空的 —— 这是 dry-run 的唯一硬判据。
    const table = ctx._tables.get('proposal');
    assert.equal(table ? table.size : 0, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeReview：真跑落库，第二次被去重挡住（source 前缀可追溯）', async () => {
  const { dir, knownRedPath } = await makeFixture();
  try {
    const ctx = makeMockCtx();
    for (const [k, v] of makeServices()) ctx.provide(k, v);
    apply(ctx, { root: dir, knownRedPath, autoPropose: { dryRun: false } });
    const evo = ctx.get('agint.evolve');

    const first = await evo.writeReview({});
    assert.equal(first.autoPropose.enabled, true);
    assert.equal(first.autoPropose.created.length, 2, '两条 finding 各成一条提案');

    const rows = [...ctx._tables.get('proposal').values()];
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.status, 'proposed', '自动成案不自批');
      assert.ok(String(r.source).startsWith(`${AUTO_SOURCE_PREFIX}:`), 'source 必须能追溯到自动通道');
      assert.ok(r.title.length > 0);
      assert.match(r.body, /未自批/);
    }
    const byKey = rows.map((r) => r.source.split(':').pop()).sort();
    assert.deepEqual(byKey, ['ingest.stale', 'tests.knownRed']);

    // 第二份报告：同样两条 finding，但提案已在池中 ⇒ 一条都不许再提。
    const second = await evo.writeReview({});
    assert.equal(second.autoPropose.created.length, 0);
    assert.equal(second.autoPropose.skipped.length, 2);
    for (const s of second.autoPropose.skipped) assert.match(s.reason, /池中已有/);
    assert.equal(ctx._tables.get('proposal').size, 2, '不许重复落库');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeReview：enabled=false 时一条都不提，且报告说清「未启用」', async () => {
  const { dir, knownRedPath } = await makeFixture();
  try {
    const ctx = makeMockCtx();
    for (const [k, v] of makeServices()) ctx.provide(k, v);
    apply(ctx, { root: dir, knownRedPath, autoPropose: { enabled: false } });
    const evo = ctx.get('agint.evolve');

    const out = await evo.writeReview({});
    assert.equal(out.autoPropose.enabled, false);
    assert.equal(out.autoPropose.created.length, 0);
    assert.equal(ctx._tables.get('proposal')?.size ?? 0, 0);

    const md = await readFile(join(dir, out.path), 'utf8');
    assert.match(md, /未启用/);
    // findings 照报 —— 关掉自动提案不等于关掉发现。
    assert.ok(out.findings.some((f) => f.key === 'tests.knownRed'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeReview：清单缺失时报告印「未采到」，且不提「0 条红」也不成案', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agint-auto-propose-'));
  try {
    const ctx = makeMockCtx();
    for (const [k, v] of makeServices()) ctx.provide(k, v);
    apply(ctx, { root: dir, knownRedPath: join(dir, 'nope.json') });
    const evo = ctx.get('agint.evolve');

    const out = await evo.writeReview({});
    const md = await readFile(join(dir, out.path), 'utf8');
    assert.match(md, /红测试清单\*\*未采到\*\*/);
    assert.doesNotMatch(md, /\*\*0 条红测试\*\*/);
    // 只有采集滞留那一条能成案；清单缺席不许伪造一条「红测试」提案。
    assert.deepEqual(out.autoPropose.created.map((c) => c.key), ['ingest.stale']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
