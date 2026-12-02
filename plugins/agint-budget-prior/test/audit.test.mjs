import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AuditWriter, dayKey } from '../lib/audit.js';
import { tmpRoot } from './_helpers.mjs';
import { REASON } from '../lib/constants.js';

function rec(over = {}) {
  return {
    turnId: 1,
    stepId: 1,
    sessionId: 's1',
    fingerprintKey: 'k',
    matchedLevel: 'L1',
    before: { modelId: 'm', reasoningEffort: 'high' },
    after: { modelId: 'm', reasoningEffort: 'low' },
    priorSnapshot: { confidence: 0.8, sampleCount: 30, costP50: 1200 },
    reason: REASON.OBSERVE_MODE,
    ts: Date.now(),
    ...over,
  };
}

test('dayKey 是本地的 YYYY-MM-DD', () => {
  const ts = new Date(2026, 11, 2, 13, 5).getTime();
  assert.equal(dayKey(ts), '2026-12-02');
});

test('写入后能读回来，且是 JSONL（一行一条）', async () => {
  const { root, cleanup } = await tmpRoot('audit-');
  try {
    const w = new AuditWriter(root);
    await w.write(rec());
    await w.write(rec({ turnId: 2 }));
    assert.equal(w.written, 2);
    const text = await readFile(w.todayPath(), 'utf8');
    assert.equal(text.trim().split('\n').length, 2);
    const tail = await w.tail({ limit: 10 });
    assert.equal(tail.length, 2);
    assert.equal(tail[0].turnId, 1, '返回按时间正序');
    assert.equal(tail[1].turnId, 2);
  } finally { await cleanup(); }
});

test('tail 跳过被杀留下的半截行，不因此中断', async () => {
  const { root, cleanup } = await tmpRoot('audit-');
  try {
    const w = new AuditWriter(root);
    await w.write(rec({ turnId: 7 }));
    const path = w.todayPath();
    const text = await readFile(path, 'utf8');
    await (await import('node:fs/promises')).writeFile(path, `${text}{"turnId": 8, "trunc`, 'utf8');
    const tail = await w.tail({ limit: 10 });
    assert.equal(tail.length, 1);
    assert.equal(tail[0].turnId, 7);
  } finally { await cleanup(); }
});

test('stats：命中分布、原因桶、兜底率、安全阀计数', async () => {
  const { root, cleanup } = await tmpRoot('audit-');
  try {
    const w = new AuditWriter(root);
    const now = Date.now();
    await w.write(rec({ matchedLevel: 'L1', reason: REASON.PRIOR_DOWNGRADE, applied: true, ts: now }));
    await w.write(rec({ matchedLevel: 'L0', reason: REASON.NO_PRIOR, applied: false, ts: now, priorSnapshot: { confidence: null } }));
    await w.write(rec({ matchedLevel: 'L3', reason: REASON.PRIOR_UPGRADE, applied: true, ts: now }));
    await w.write(rec({ matchedLevel: 'L1', reason: REASON.SAFETY_GATE_BLOCKED, applied: false, ts: now }));

    const s = await w.stats({ sinceDays: 7, now });
    assert.equal(s.total, 4);
    assert.equal(s.applied, 2);
    assert.deepEqual(s.byLevel, { L0: 1, L1: 2, L2: 0, L3: 1 });
    assert.equal(s.byReason[REASON.PRIOR_DOWNGRADE], 1);
    assert.equal(s.byReason[REASON.NO_PRIOR], 1);
    assert.equal(s.fallbackHitRate, 0.25);
    assert.equal(s.priorHitRate, 0.75);
    assert.equal(s.downgradeShare, 0.25);
    assert.equal(s.safetyGateBlocked, 1);
    assert.ok(s.avgConfidence > 0 && s.avgConfidence < 1);
    assert.deepEqual(s.unattributedReasons, []);
  } finally { await cleanup(); }
});

test('stats：没有决策时所有比率是 null（不是 0%）', async () => {
  const { root, cleanup } = await tmpRoot('audit-');
  try {
    const w = new AuditWriter(root);
    const s = await w.stats({ sinceDays: 7 });
    assert.equal(s.total, 0);
    assert.equal(s.fallbackHitRate, null);
    assert.equal(s.priorHitRate, null);
    assert.equal(s.downgradeShare, null);
    assert.equal(s.avgConfidence, null);
  } finally { await cleanup(); }
});

test('stats：窗口外记录不计入', async () => {
  const { root, cleanup } = await tmpRoot('audit-');
  try {
    const w = new AuditWriter(root);
    const now = Date.now();
    await w.write(rec({ ts: now - 40 * 86_400_000 }));
    await w.write(rec({ ts: now }));
    const s = await w.stats({ sinceDays: 7, now });
    assert.equal(s.total, 1);
  } finally { await cleanup(); }
});

test('审计目录按天切分', async () => {
  const { root, cleanup } = await tmpRoot('audit-');
  try {
    const w = new AuditWriter(root);
    await w.write(rec({ ts: Date.now() }));
    await w.write(rec({ ts: Date.now() - 2 * 86_400_000 }));
    const files = await readdir(join(root, 'audit'));
    assert.equal(files.length, 2);
    assert.ok(files.every((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)));
  } finally { await cleanup(); }
});
