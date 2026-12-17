/**
 * agint-cron: 存储度量口径（保留期 / JSONL / 存储根外目录）回归
 *
 * 背景（2026-12-16）：storage-guard.js 早就有度量能力，但没有调度入口，
 * 也没有回答「谁在长、谁负责回收」。本次补三件：
 *   ① 保留期口径表（阈值只抄代码里已有的值，不发明数字）；
 *   ② 旁路 JSONL（tool_stats / turn_usage / hits / recall）体量与行数；
 *   ③ budget-prior 审计目录（设计禁止自动删 ⇒ 只度量为可见）。
 *
 * 负控制：有保留期的域（如 agint_metrics）**不得**出现在缺口清单里 ——
 * 否则「缺口」会退化成「全部域」的噪声，等于没有告警。
 *
 * 运行：node --test plugins/agint-cron/test/storage-guard-retention.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  describeRetention, retentionGaps, scanJsonlFiles, scanExtraDirs,
  buildGuardMetrics, RETENTION_POLICY, JSONL_POLICY,
} from '../lib/storage-guard.js';

test('保留期口径只引用代码已有值（抽查三条 + 无保留期域）', () => {
  assert.deepEqual(describeRetention('agint_trajectory.json'), {
    name: 'agint_trajectory', mode: 'days', value: 90,
    enforcedBy: 'agint.trajectory.prune',
    source: 'plugins/agint-trajectory/lib/schema.js DEFAULTS.RETENTION_DAYS',
  });
  assert.equal(describeRetention('agint_event_bus').value, 30);
  assert.equal(describeRetention('agint_metrics.json').value, 90);
  assert.equal(describeRetention('agint_turn_usage.jsonl').mode, 'none');
  assert.equal(describeRetention('agint').mode, 'none');
  assert.equal(describeRetention('没登记过的域'), undefined);
});

test('缺口清单：无保留期域进清单，有保留期域不进（负控制）', () => {
  const gaps = retentionGaps({
    domains: [{ domain: 'agint' }, { domain: 'agint_metrics' }, { domain: 'agint_trajectory' }],
    dirs: [],
    jsonl: [{ name: 'agint_turn_usage.jsonl' }, { name: 'agint_tool_stats.jsonl' }],
  });
  const names = gaps.map((g) => g.name).sort();
  assert.deepEqual(names, ['agint', 'agint_turn_usage'], '只有真正没有回收路径的项才报警');
  assert.ok(!names.includes('agint_metrics'), '有 90 天保留期的域不许出现在缺口里');
  assert.ok(!names.includes('agint_tool_stats'), 'tool-stats 有 30 天保留期');
});

test('旁路 JSONL：行数与字节可读，超限大文件只报字节（行数 -1，不冒充 0）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agint-jsonl-'));
  try {
    writeFileSync(join(dir, 'agint_turn_usage.jsonl'), '{"a":1}\n{"a":2}\n\n');
    writeFileSync(join(dir, 'agint_memory_hits.jsonl'), '{"ids":[]}\n');
    writeFileSync(join(dir, '未登记.jsonl'), '{"a":1}\n');
    const out = scanJsonlFiles(dir);
    const byName = Object.fromEntries(out.map((f) => [f.name, f]));
    assert.equal(byName['agint_turn_usage.jsonl'].lines, 2, '空行不计入行数');
    assert.equal(byName['agint_memory_hits.jsonl'].lines, 1);
    assert.equal(byName['未登记.jsonl'], undefined, '未登记的文件不进口径表（避免把任意文件当域）');
    assert.equal(byName['agint_turn_usage.jsonl'].retention.retentionDays, null);
    // 大文件上限：maxParseBytes 调到比文件小 ⇒ 行数记 -1
    const capped = scanJsonlFiles(dir, { maxParseBytes: 1 });
    assert.ok(capped.every((f) => f.lines === -1), '解析上限之内才数行');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('存储根外目录（budget-prior 审计）：存在则度量，不存在则静默跳过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agint-extra-'));
  try {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12-15.jsonl'), '{"a":1}\n');
    writeFileSync(join(audit, '2026-12-16.jsonl'), '{"a":2}\n');
    const found = scanExtraDirs([{ label: 'budget-prior-audit', dir: audit, note: 'x' }]);
    assert.equal(found.length, 1);
    assert.equal(found[0].files, 2);
    assert.ok(found[0].bytes > 0);
    const missing = scanExtraDirs([{ label: 'budget-prior-audit', dir: join(dir, 'nope') }]);
    assert.deepEqual(missing, [], '目录不存在 = 功能还没跑过，不许报错也不许伪造 0 行');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('指标行：包含缺口计数、JSONL 行数、外目录体积', () => {
  const scan = {
    domains: [], dirs: [], legacy: [], backups: [], tmpFiles: [], topics: [],
    totalBytes: 10, totalRows: 1, domainBytes: 10, allocatedBytes: 4096, backupBytes: 0,
    eventsTotal: 0,
    jsonl: [{ name: 'agint_turn_usage.jsonl', bytes: 20, lines: 2, retention: { retentionDays: null } }],
    extras: [{ label: 'budget-prior-audit', dir: '/tmp/x', files: 2, bytes: 30, note: 'n' }],
  };
  const rows = buildGuardMetrics({ scan, previous: null, today: '2026-12-16' });
  const keys = rows.map((r) => r.key);
  assert.ok(keys.includes('storage.retention.gaps'));
  assert.ok(keys.includes('storage.jsonl.lines.agint_turn_usage.jsonl'));
  assert.ok(keys.includes('storage.extra.bytes.budget-prior-audit'));
  const gapRow = rows.find((r) => r.key === 'storage.retention.gaps');
  assert.equal(gapRow.value, 1, 'turn_usage 是唯一没有回收路径的项');
  assert.deepEqual(gapRow.meta.gaps.map((g) => g.name), ['agint_turn_usage']);
});

test('口径表本身不许出现「没有 source」的条目（阈值必须可追溯）', () => {
  for (const [name, p] of Object.entries(RETENTION_POLICY)) {
    assert.ok(p.source && p.source.length > 10, `${name} 缺 source`);
    if (p.mode === 'none') assert.equal(p.value, null, `${name} 无保留期时 value 必须是 null`);
    else assert.ok(Number.isFinite(p.value) || p.mode === 'count', `${name} 有保留期就必须给出数值`);
  }
  for (const [name, p] of Object.entries(JSONL_POLICY)) {
    assert.ok(p.source, `${name} 缺 source`);
  }
});
