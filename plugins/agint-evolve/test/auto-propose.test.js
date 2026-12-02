/**
 * agint-evolve: findings → 提案草稿的纯逻辑单测（2026-12-02，A1）
 *
 * 这三条闸门（去重 / 冷却 / 配额）是「自动提案」唯一的止损阀。它们错了会有两种后果，
 * 两种都很难在线上看出来：
 *   - 太松 ⇒ 提案池被自动提案灌满，人的审批带宽被吃光，最后没人看提案（比断流更糟）
 *   - 太紧 ⇒ 永远提不出来，看起来「跑了但没结果」，与断流同症状
 * 所以这里逐个边界钉住。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildDrafts, chooseDrafts, startOfWeek, AUTO_SOURCE_PREFIX, AUTO_PROPOSALS } from '../lib/auto-propose.js';

const krFinding = (facts) => ({
  level: 'warn',
  key: 'tests.knownRed',
  message: 'x',
  detail: { facts },
});

test('buildDrafts：白名单内的 key 聚合成一条草稿，事实逐条进正文', () => {
  const drafts = buildDrafts([
    krFinding([
      { file: 'a.test.mjs', test: '红一', disposition: 'fix', since: '2026-11-01', ageDays: 31 },
      { file: 'b.test.mjs', test: '红二', disposition: 'unclassified', since: '2026-11-20', ageDays: 12 },
    ]),
  ], { today: '2026-12-02' });

  assert.equal(drafts.length, 1);
  const d = drafts[0];
  assert.equal(d.key, 'tests.knownRed');
  assert.equal(d.source, `${AUTO_SOURCE_PREFIX}:tests.knownRed`);
  assert.equal(d.category, 'other');
  assert.match(d.title, /2 条超期/);
  assert.match(d.title, /31 天/);
  assert.match(d.body, /a\.test\.mjs/);
  assert.match(d.body, /b\.test\.mjs/);
  // 三件必须写死在正文里：来源、不自批、验收判据。
  assert.match(d.body, /未自批/);
  assert.match(d.body, /node bin\/run-tests\.mjs/);
  assert.match(d.body, /evolve-review:auto:tests\.knownRed/);
});

test('buildDrafts：同一 key 的多条 finding 合并成一条（不是一条 finding 一条提案）', () => {
  const drafts = buildDrafts([
    krFinding([{ file: 'a.test.mjs', test: '红一', disposition: 'fix', ageDays: 30 }]),
    krFinding([{ file: 'b.test.mjs', test: '红二', disposition: 'fix', ageDays: 20 }]),
  ]);
  assert.equal(drafts.length, 1);
  assert.match(drafts[0].title, /2 条/);
});

test('buildDrafts：白名单外的 key 不成案（自动成案的成本是审批带宽）', () => {
  const drafts = buildDrafts([
    { level: 'warn', key: 'wiki.brokenLinks', message: '断链 3 个', detail: { facts: [{ file: 'x' }] } },
    { level: 'info', key: 'memory.bloat', message: '记忆太多', detail: { facts: [{ file: 'y' }] } },
  ]);
  assert.equal(drafts.length, 0);
  for (const k of Object.keys(AUTO_PROPOSALS)) assert.ok(!AUTO_PROPOSALS[k].sourceKey.includes('wiki'));
});

test('buildDrafts：没有结构化事实就跳过（不拿自然语言反解事实）', () => {
  assert.equal(buildDrafts([{ level: 'warn', key: 'tests.knownRed', message: '红了 3 条' }]).length, 0);
  assert.equal(buildDrafts([{ level: 'warn', key: 'tests.knownRed', message: 'x', detail: { facts: [] } }]).length, 0);
});

test('buildDrafts：ok 级 finding 不成案', () => {
  assert.equal(buildDrafts([{ level: 'ok', key: 'tests.knownRed', message: 'x', detail: { facts: [{ file: 'a' }] } }]).length, 0);
});

test('buildDrafts：顺序稳定（测试与采集优先于 cron）', () => {
  const drafts = buildDrafts([
    { level: 'warn', key: 'cron.stale', message: 'x', detail: { facts: [{ id: 'job-a', reason: 'overdue' }] } },
    krFinding([{ file: 'a.test.mjs', test: '红', disposition: 'fix', ageDays: 30 }]),
    { level: 'warn', key: 'ingest.stale', message: 'x', detail: { facts: [{ id: 'C2', why: '10 天没采' }] } },
  ]);
  assert.deepEqual(drafts.map((d) => d.key), ['tests.knownRed', 'ingest.stale', 'cron.stale']);
});

test('chooseDrafts：池中已有同类提案 ⇒ 跳过，且原因点名了那条提案', () => {
  const drafts = buildDrafts([krFinding([{ file: 'a.test.mjs', test: '红', disposition: 'fix', ageDays: 30 }])]);
  const out = chooseDrafts(drafts, {
    existing: [{ id: 'abcdef123456', source: drafts[0].source, status: 'proposed', createdAt: '2026-12-01T00:00:00Z' }],
    now: Date.parse('2026-12-02T00:00:00Z'),
  });
  assert.equal(out.create.length, 0);
  assert.match(out.skipped[0].reason, /池中已有/);
  assert.match(out.skipped[0].reason, /abcdef12/);
});

test('chooseDrafts：已生效（applied）不算池中占位 ⇒ 允许再提', () => {
  const drafts = buildDrafts([krFinding([{ file: 'a.test.mjs', test: '红', disposition: 'fix', ageDays: 30 }])]);
  const out = chooseDrafts(drafts, {
    existing: [{ id: 'x', source: drafts[0].source, status: 'applied', createdAt: '2026-10-01T00:00:00Z' }],
    now: Date.parse('2026-12-02T00:00:00Z'),
  });
  assert.equal(out.create.length, 1);
});

test('chooseDrafts：近期被否决 ⇒ 冷却期内不重复提，过了冷却再提', () => {
  const drafts = buildDrafts([krFinding([{ file: 'a.test.mjs', test: '红', disposition: 'fix', ageDays: 30 }])]);
  const rejected = { id: 'r1', source: drafts[0].source, status: 'rejected', updatedAt: '2026-11-25T00:00:00Z' };
  const cool = chooseDrafts(drafts, { existing: [rejected], now: Date.parse('2026-12-02T00:00:00Z'), cooldownDays: 30 });
  assert.equal(cool.create.length, 0);
  assert.match(cool.skipped[0].reason, /近期已被否决/);

  const warm = chooseDrafts(drafts, { existing: [rejected], now: Date.parse('2027-01-05T00:00:00Z'), cooldownDays: 30 });
  assert.equal(warm.create.length, 1);
});

test('chooseDrafts：每周配额按「本周已建自动提案数」算，不按本轮 draft 数', () => {
  const drafts = buildDrafts([
    krFinding([{ file: 'a.test.mjs', test: '红', disposition: 'fix', ageDays: 30 }]),
    { level: 'warn', key: 'ingest.stale', message: 'x', detail: { facts: [{ id: 'C2', why: '10 天没采' }] } },
  ]);
  const now = Date.parse('2026-12-02T00:00:00Z'); // 周三；本周起点 = 11-30 本地 00:00
  const weekStartIso = new Date(startOfWeek(now)).toISOString();

  const out = chooseDrafts(drafts, {
    now,
    weeklyCap: 1,
    existing: [{ id: 'w1', source: `${AUTO_SOURCE_PREFIX}:tests.knownRed`, status: 'applied', createdAt: weekStartIso }],
  });
  assert.equal(out.create.length, 0);
  assert.equal(out.skipped.length, 2);
  for (const s of out.skipped) assert.match(s.reason, /配额已用尽/);
});

test('chooseDrafts：上周建的不占本周配额', () => {
  const drafts = buildDrafts([krFinding([{ file: 'a.test.mjs', test: '红', disposition: 'fix', ageDays: 30 }])]);
  const now = Date.parse('2026-12-02T00:00:00Z');
  const lastWeek = new Date(startOfWeek(now) - 3 * 86400_000).toISOString();
  const out = chooseDrafts(drafts, {
    now,
    weeklyCap: 1,
    existing: [{ id: 'w0', source: `${AUTO_SOURCE_PREFIX}:cron.stale`, status: 'applied', createdAt: lastWeek }],
  });
  assert.equal(out.create.length, 1);
});

test('startOfWeek：周一起点，与星期几无关', () => {
  // 2026-12-02 是周三；该周周一 = 2026-11-30（本地时区）。
  assert.equal(
    startOfWeek(new Date(2026, 11, 2, 10, 30, 0).getTime()),
    new Date(2026, 10, 30, 0, 0, 0, 0).getTime(),
  );
  // 周日属于「上一周」的末尾，不是新一周的开头。
  assert.equal(
    startOfWeek(new Date(2026, 11, 6, 23, 0, 0).getTime()),
    new Date(2026, 10, 30, 0, 0, 0, 0).getTime(),
  );
  assert.equal(
    startOfWeek(new Date(2026, 11, 7, 0, 0, 1).getTime()),
    new Date(2026, 11, 7, 0, 0, 0, 0).getTime(),
  );
});
