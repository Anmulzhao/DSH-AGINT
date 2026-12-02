/**
 * agint-evolve: 两个新探针 + 两个新章节的渲染口径（2026-12-02，A1/A2 交汇处）
 *
 * 为何单独成文件：report.test.js 是「健康快照 → all.healthy」那套的老基线，
 * 这里钉的是**新判据的边界** —— 特别是「红了多久才算长期」「什么才该催」，
 * 这些边界一松，自动提案就会变成噪音源。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  findingsFromSnapshot, renderKnownRed, renderAutoPropose, buildReport,
} from '../lib/report.js';

const NOW = '2026-12-02T00:00:00.000Z';

const base = { collectedAt: NOW };

const entry = (over = {}) => ({
  file: 'a.test.mjs',
  test: '某条红的',
  disposition: 'fix',
  reason: '待修',
  owner: '',
  since: '2026-11-01', // 31 天前
  ...over,
});

test('tests.knownRed：超期（≥14 天）且标了 fix ⇒ warn，并带结构化事实', () => {
  const findings = findingsFromSnapshot({ ...base, knownRed: { entries: [entry()] } });
  const f = findings.find((x) => x.key === 'tests.knownRed');
  assert.ok(f, '应当报出来');
  assert.equal(f.level, 'warn');
  assert.match(f.message, /1 条超期/);
  assert.match(f.message, /31 天/);
  assert.equal(f.detail.facts.length, 1);
  assert.equal(f.detail.facts[0].ageDays, 31);
});

test('tests.knownRed：新红（未满 14 天）不催 —— 门禁当场就拦了，周报不重复喊', () => {
  const findings = findingsFromSnapshot({
    ...base,
    knownRed: { entries: [entry({ since: '2026-12-01' })] },
  });
  assert.equal(findings.find((x) => x.key === 'tests.knownRed'), undefined);
});

test('tests.knownRed：无主红立刻算超期（没人认领比红了多久更要紧）', () => {
  const findings = findingsFromSnapshot({
    ...base,
    knownRed: { entries: [entry({ disposition: 'unclassified', reason: '', since: '2026-12-01' })] },
  });
  const f = findings.find((x) => x.key === 'tests.knownRed');
  assert.ok(f);
  assert.match(f.message, /1 条无主/);
});

test('tests.knownRed：已认领的 env 类不催（在别的机器上是绿的，催只会教人删判断）', () => {
  const findings = findingsFromSnapshot({
    ...base,
    knownRed: { entries: [entry({ disposition: 'env', since: '2026-09-01' })] },
  });
  assert.equal(findings.find((x) => x.key === 'tests.knownRed'), undefined);
});

test('tests.knownRed：负控制（expected）永不催 —— 它红是正确状态', () => {
  const findings = findingsFromSnapshot({
    ...base,
    knownRed: { entries: [entry({ disposition: 'expected', since: '2026-01-01' })] },
  });
  assert.equal(findings.find((x) => x.key === 'tests.knownRed'), undefined);
});

test('tests.knownRed：since 缺失按「不知道多久」处理 ⇒ 也算待办', () => {
  const findings = findingsFromSnapshot({ ...base, knownRed: { entries: [entry({ since: null })] } });
  const f = findings.find((x) => x.key === 'tests.knownRed');
  assert.ok(f);
  assert.equal(f.detail.facts[0].ageDays, null);
});

test('tests.knownRed：清单没采到 ⇒ info 且文案说清「≠ 0 条红」', () => {
  const findings = findingsFromSnapshot({ ...base, knownRedUnresolved: true, knownRedReason: 'path' });
  const f = findings.find((x) => x.key === 'tests.knownRed.noSource');
  assert.ok(f);
  assert.equal(f.level, 'info');
  assert.match(f.message, /knownRedPath/);
  assert.match(f.message, /不等于「没有红测试」/);
  assert.equal(findings.find((x) => x.key === 'tests.knownRed'), undefined);
});

test('tests.knownRed：全绿（entries 为空）不产生任何 finding', () => {
  const findings = findingsFromSnapshot({ ...base, knownRed: { entries: [] } });
  assert.equal(findings.length, 1); // 只剩 all.healthy
  assert.equal(findings[0].key, 'all.healthy');
});

test('ingest.stale：超过阈值天数没采集 ⇒ warn', () => {
  const findings = findingsFromSnapshot({
    ...base,
    inputGateway: {
      channels: [{ channelId: 'C2', enabled: true, lastFetchAt: '2026-11-20T00:00:00.000Z', counters: { fetchCount: 5 } }],
    },
  });
  const f = findings.find((x) => x.key === 'ingest.stale');
  assert.ok(f);
  assert.match(f.message, /C2/);
  assert.equal(f.detail.facts[0].id, 'C2');
});

test('ingest.stale：从未采集 / 最近报错 都算滞留', () => {
  const findings = findingsFromSnapshot({
    ...base,
    inputGateway: {
      channels: [
        { channelId: 'C3', enabled: true, lastFetchAt: null, counters: { fetchCount: 0 } },
        { channelId: 'C4', enabled: true, lastFetchAt: NOW, lastError: 'boom', counters: { fetchCount: 3 } },
      ],
    },
  });
  const f = findings.find((x) => x.key === 'ingest.stale');
  assert.ok(f);
  assert.equal(f.detail.facts.length, 2);
  assert.match(f.detail.facts[0].why, /从未采集/);
  assert.match(f.detail.facts[1].why, /最近报错/);
});

test('ingest.stale：刚采过 / 已停用 都不报', () => {
  const findings = findingsFromSnapshot({
    ...base,
    inputGateway: {
      channels: [
        { channelId: 'C1', enabled: true, lastFetchAt: '2026-12-01T20:00:00.000Z', counters: { fetchCount: 9 } },
        { channelId: 'CX', enabled: false, lastFetchAt: null, counters: { fetchCount: 0 } },
      ],
    },
  });
  assert.equal(findings.find((x) => x.key === 'ingest.stale'), undefined);
});

test('ingest.stale：阈值可由快照覆盖（配置随快照走，report.js 不读 config）', () => {
  const snapshot = {
    ...base,
    thresholds: { ingestStaleDays: 1 },
    inputGateway: {
      channels: [{ channelId: 'C2', enabled: true, lastFetchAt: '2026-11-30T00:00:00.000Z', counters: { fetchCount: 2 } }],
    },
  };
  assert.ok(findingsFromSnapshot(snapshot).find((x) => x.key === 'ingest.stale'));
});

test('renderKnownRed：没采到要印原因，不能印「0 条」', () => {
  const lines = [];
  renderKnownRed(lines, null, { reason: 'parse' });
  const text = lines.join('\n');
  assert.match(text, /未采到/);
  assert.match(text, /解析失败/);
  // ⛔ 只禁止「正面断言 0 条」那种写法；警告文案里提到「不等于 0 条」是必须的。
  assert.doesNotMatch(text, /\*\*0 条红测试\*\*/);
});

test('renderKnownRed：真 0 条才印 0 条', () => {
  const lines = [];
  renderKnownRed(lines, { entries: [] });
  assert.match(lines.join('\n'), /\*\*0 条红测试\*\*/);
});

test('renderKnownRed：按归属分桶，无主的单独点出来', () => {
  const lines = [];
  renderKnownRed(lines, {
    entries: [
      entry(),
      entry({ test: '无主那条', disposition: 'unclassified', reason: '' }),
      entry({ test: '负控', disposition: 'expected' }),
    ],
  });
  const text = lines.join('\n');
  assert.match(text, /要修 1/);
  assert.match(text, /负控制 1/);
  assert.match(text, /无主 1/);
  assert.match(text, /不允许无主红测试常驻/);
});

test('renderAutoPropose：未启用 / dry-run / 真建 三种状态分开说', () => {
  const off = [];
  renderAutoPropose(off, { enabled: false, created: [], skipped: [] });
  assert.match(off.join('\n'), /未启用/);

  const dry = [];
  renderAutoPropose(dry, { enabled: true, dryRun: true, created: [], planned: [{ key: 'tests.knownRed', title: 'T' }], skipped: [] });
  assert.match(dry.join('\n'), /dry-run/);
  assert.match(dry.join('\n'), /\[tests\.knownRed\] T/);

  const made = [];
  renderAutoPropose(made, {
    enabled: true,
    dryRun: false,
    created: [{ id: 'abcdef1234', key: 'ingest.stale', title: '采集滞留' }],
    skipped: [{ key: 'cron.stale', reason: '本周自动提案配额已用尽（3/3）' }],
  });
  const text = made.join('\n');
  assert.match(text, /新建 \*\*1\*\* 条/);
  assert.match(text, /abcdef12/);
  assert.match(text, /配额已用尽/);
});

test('buildReport：新章节就位，且没采到时印的是「未采到」', () => {
  const md = buildReport({
    date: '2026-12-02',
    snapshot: { ...base, knownRedUnresolved: true, knownRedReason: 'path' },
    findings: findingsFromSnapshot({ ...base, knownRedUnresolved: true, knownRedReason: 'path' }),
    auto: { enabled: true, dryRun: true, created: [], planned: [], skipped: [] },
  });
  assert.match(md, /## 二·D、长期红测试/);
  assert.match(md, /## 二·E、自动提案/);
  assert.match(md, /未采到/);
  assert.match(md, /dry-run/);
});
