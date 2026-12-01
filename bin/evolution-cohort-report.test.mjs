/**
 * bin/evolution-cohort-report.test.mjs —— 轮次口径汇总的自测
 *
 * 不读生产存储：全部走导出的纯函数 + 构造事件。
 * 锁住四件事，每件都是这次口径返工里踩过的：
 *   ① 连续失败要合并成 1 段（重试放大不能算成 N 个负样本）
 *   ② 一次成功必须切断失败段（「中间好过」和「一直坏」不是一回事）
 *   ③ 空档周要显形为 missing，且不许算进「连续成功周」
 *   ④ 无样本时返回 null + reason，**绝不返回 0**（0% 与「没测过」意思相反）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tickOutcome, buildEpisodes, isoWeekKey, mondayOf, summarize, countGateHits,
  SUMMARY_TOPIC, TOPIC_MUT_COMMITTED, TOPIC_MUT_PROPOSED, TOPIC_PROPOSED,
} from './evolution-cohort-report.mjs';

const T = (iso) => Date.parse(iso);
const ev = (topic, iso, payload = {}) => ({ id: `${topic}-${iso}`, topic, occurredAt: iso, ts: T(iso), payload });
const ok = (iso, extra = {}) => ev(SUMMARY_TOPIC, iso, { exitReason: 'no-actionable-candidate', lastError: null, ...extra });
const bad = (iso, msg = 'boom') => ev(SUMMARY_TOPIC, iso, { exitReason: 'proposal-transaction-failed', lastError: msg });

test('tickOutcome: 空串与 null 都算成功，非空算失败', () => {
  assert.equal(tickOutcome({ lastError: null }).failed, false);
  assert.equal(tickOutcome({ lastError: '' }).failed, false);
  assert.equal(tickOutcome({}).failed, false);
  assert.equal(tickOutcome({ lastError: 'x' }).failed, true);
  assert.equal(tickOutcome({ lastError: '   ' }).failed, false); // 纯空白不算失败，与 trim 判据一致
});

test('buildEpisodes: 连续失败合并成 1 段，成功切断，超时断开', () => {
  const ticks = [
    bad('2026-11-17T11:00:00Z', 'a'),
    bad('2026-11-17T11:10:00Z', 'a'),
    bad('2026-11-17T11:20:00Z', 'a'),
    ok('2026-11-17T11:30:00Z'),
    bad('2026-11-17T11:40:00Z', 'b'),
    bad('2026-11-17T13:00:00Z', 'b'), // 80min > 30min ⇒ 新段
  ].sort((x, y) => x.ts - y.ts);
  const eps = buildEpisodes(ticks, 1800);
  assert.equal(eps.length, 4);
  assert.equal(eps[0].ticks, 3); // 三次重试 = 一段
  assert.equal(eps[0].failed, true);
  assert.equal(eps[1].failed, false);
  assert.equal(eps[1].ticks, 1);
  assert.equal(eps[2].ticks, 1);
  assert.equal(eps[3].ticks, 1);
});

test('buildEpisodes: 601s 间隔在 600 阈值下不合并（生产实测中位数就卡在这）', () => {
  const ticks = [bad('2026-11-17T11:00:00Z'), bad('2026-11-17T11:10:01Z')];
  assert.equal(buildEpisodes(ticks, 600).length, 2);
  assert.equal(buildEpisodes(ticks, 1800).length, 1);
});

test('isoWeekKey / mondayOf: UTC ISO 周', () => {
  assert.equal(isoWeekKey(T('2026-11-17T00:00:00Z')), '2026-W47');
  assert.equal(isoWeekKey(T('2026-11-16T00:00:00Z')), '2026-W47'); // 周一
  assert.equal(isoWeekKey(T('2026-11-15T23:59:59Z')), '2026-W46'); // 周日仍属上周
  assert.equal(new Date(mondayOf(T('2026-11-17T12:00:00Z'))).toISOString(), '2026-11-16T00:00:00.000Z');
});

test('summarize: 无样本 ⇒ rate.value 为 null 且带 reason，不是 0', () => {
  const r = summarize([], {});
  assert.equal(r.perEvent.rate.value, null);
  assert.equal(r.perEpisode.rate.value, null);
  assert.equal(r.perEvent.rate.reason, 'NO_SAMPLES');
  assert.equal(r.sources.summaryTicks, 0);
  assert.equal(r.span.firstTs, null);
  assert.deepEqual(r.weeks, []);
  assert.equal(r.weekCoverage.longestConsecutiveSuccessWeeks, null);
});

test('summarize: 空档周显形为 missing，且不计入连续成功周', () => {
  const events = [
    ok('2026-10-05T00:00:00Z'), // W41
    // W42 无事件
    ok('2026-10-19T00:00:00Z'), // W43
    ok('2026-10-26T00:00:00Z'), // W44
  ];
  const r = summarize(events, {});
  const keys = r.weeks.map((w) => w.week);
  assert.deepEqual(keys, ['2026-W41', '2026-W42', '2026-W43', '2026-W44']);
  assert.equal(r.weeks[1].missing, true);
  assert.equal(r.weekCoverage.weeksWithEvents, 3);
  assert.deepEqual(r.weekCoverage.weeksMissing, ['2026-W42']);
  // 最长连续 = W43+W44 两段，不是 3（W41 被空档周隔断）
  assert.equal(r.weekCoverage.longestConsecutiveSuccessWeeks, 2);
});

test('summarize: 重试放大在两种口径下给出不同分母，且两者都可复算', () => {
  const events = [];
  for (let i = 0; i < 33; i += 1) {
    const mm = String(26 + Math.floor(i / 6)).padStart(2, '0');
    events.push(bad(`2026-11-17T${mm}:${String((i % 6) * 10).padStart(2, '0')}:00Z`, 'stopReason=error'));
  }
  events.push(ok('2026-11-17T23:00:00Z'));
  const r = summarize(events, { gapSec: 1800 });
  assert.equal(r.perEvent.denominator, 34);
  assert.equal(r.perEvent.ok, 1);
  assert.ok(r.perEpisode.denominator < r.perEvent.denominator);
  assert.equal(r.perEpisode.ok, 1);
  assert.ok(r.perEpisode.largestEpisodeTicks >= 2);
});

test('countGateHits: 按 driver 的 reason 原文归类，未归类必须显形（防文案漂移后静默归零）', () => {
  const ticks = [
    { payload: { failures: ['a: fabricated entities in newText: agint-nope (entity gate)'] } },
    { payload: { failures: ['b: oldText not found in target file', 'c: something totally new'] } },
    { payload: { lastError: 'x' } }, // 没有 failures 数组 ⇒ 不参与
  ];
  const g = countGateHits(ticks);
  assert.equal(g.failureLines, 3);
  assert.equal(g.hits.find((h) => h.key === 'entity-gate').count, 1);
  assert.equal(g.hits.find((h) => h.key === 'hallucination').count, 1);
  assert.equal(g.hits.find((h) => h.key === 'no-target').count, 0);
  assert.equal(g.unmatchedCount, 1);
  assert.equal(g.unmatchedTop[0][0], 'c: something totally new');
});

test('summarize: L2 漏斗按 proposalId 配对，未配对的 committed 要数出来', () => {
  const events = [
    ev(TOPIC_PROPOSED, '2026-10-04T00:00:00Z', { candidateId: 'c1' }),
    ev(TOPIC_MUT_PROPOSED, '2026-10-04T01:00:00Z', { proposalId: 'p1' }),
    ev(TOPIC_MUT_COMMITTED, '2026-10-04T02:00:00Z', { proposalId: 'p1' }),
    ev(TOPIC_MUT_COMMITTED, '2026-10-05T02:00:00Z', { proposalId: 'p9' }), // 没有 proposed
  ];
  const r = summarize(events, {});
  assert.equal(r.funnel.candidates, 1);
  assert.equal(r.funnel.mutationProposed, 1);
  assert.equal(r.funnel.mutationCommitted, 2);
  assert.equal(r.funnel.committedWithoutProposed, 1);
});
