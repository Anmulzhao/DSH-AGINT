import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alphaFor, applyCorrection, applySample, applyUpgradeRequest, assertSample,
  confidenceOf, decayFactor, deriveRecommendation, ewma, passesSafetyGate,
} from '../lib/prior.js';
import { emptyPrior } from '../lib/constants.js';
import { normalizeConfig } from '../lib/config.js';

const cfg = normalizeConfig({});
const DAY = 86_400_000;

function warmed(overrides = {}) {
  const p = emptyPrior('k', 'L1', Date.now());
  return { ...p, sampleCount: 30, ...overrides };
}

test('ewma 基本性质', () => {
  assert.equal(ewma(10, 20, 0), 10);
  assert.equal(ewma(10, 20, 1), 20);
  assert.equal(ewma(10, 20, 0.5), 15);
});

test('时间衰减：正好一个半衰期权重 0.5，越久越趋 0', () => {
  const now = Date.now();
  assert.ok(Math.abs(decayFactor(now - 30 * DAY, now, 30) - 0.5) < 1e-9);
  assert.ok(decayFactor(now - 365 * DAY, now, 30) < 0.001);
  assert.equal(decayFactor(now + 1000, now, 30), 1); // 未来时间戳不退化成负权重
});

test('学习率上界 0.3，且样本越多越小', () => {
  assert.equal(alphaFor(0, 1), 0.3);   // 2/2 = 1 → 被 0.3 截断
  assert.equal(alphaFor(1, 1), 0.3);   // 2/3 ≈ 0.67 → 截断
  assert.ok(Math.abs(alphaFor(8, 1) - 0.2) < 1e-9);
  assert.ok(alphaFor(100, 1) < 0.03);
  assert.equal(alphaFor(10, 0.5), alphaFor(10, 1) * 0.5);
});

test('样本校验：没有 usage 的样本必须被拒（不记 0）', () => {
  assert.throws(() => assertSample({ tokens: 0, stepCount: 1 }), /positive finite/);
  assert.throws(() => assertSample({ tokens: NaN, stepCount: 1 }), /positive finite/);
  assert.throws(() => assertSample({ tokens: 100, stepCount: 0 }), /stepCount/);
  assert.doesNotThrow(() => assertSample({ tokens: 1, stepCount: 1 }));
});

test('applySample 不改入参、样本量递增、推荐随之重算', () => {
  const base = emptyPrior('k', 'L1', Date.now());
  const next = applySample(base, { tokens: 1000, latencyMs: 100, stepCount: 1, usd: null, endReason: 'completed' }, cfg);
  assert.equal(base.sampleCount, 0, '入参不能被就地修改');
  assert.equal(next.sampleCount, 1);
  // 首个样本直接初始化（不从 0 起 EWMA），否则前几条会系统性低估成本 → 误判为便宜
  assert.equal(next.cost.tokens.p50, 1000);
  assert.equal(next.cost.tokens.p90, 1400);
  assert.equal(next.recommendation.coldStart, true);

  // 第二个样本开始才是 EWMA：alpha = 2/3 被 0.3 截断（时间衰减会带来 ~1e-7 的抖动）
  const third = applySample(next, { tokens: 2000, latencyMs: 100, stepCount: 1, endReason: 'completed' }, cfg);
  assert.ok(Math.abs(third.cost.tokens.p50 - ewma(1000, 2000, 0.3)) < 1e-3);
});

test('max-tokens 是硬负信号，但单条不翻转先验（防离群样本）', () => {
  let p = warmed();
  p = applySample(p, { tokens: 500, latencyMs: 10, stepCount: 1, endReason: 'max-tokens' }, cfg);
  assert.ok(p.quality.truncationRate > 0);
  assert.ok(p.quality.successRate < 1);
  // 30 条好样本里夹一条截断：alpha≈0.06，扣不到 0.85 以下 ⇒ 仍维持 mid。
  // 这正是设计 §6.5「多个弱信号必须一致」的意图，不是 bug。
  assert.notEqual(deriveRecommendation(p, cfg).basis, 'quality_poor');

  // 连续截断才会翻成升级
  for (let i = 0; i < 15; i += 1) {
    p = applySample(p, { tokens: 500, latencyMs: 10, stepCount: 1, endReason: 'max-tokens' }, cfg);
  }
  const rec = deriveRecommendation(p, cfg);
  assert.equal(rec.modelTier, 'strong');
  assert.equal(rec.basis, 'quality_poor');
});

test('冷启动 → strong+high（且 confidence 随样本量增长）', () => {
  const p = emptyPrior('k', 'L1', Date.now());
  assert.equal(confidenceOf(p, cfg), 0);
  const rec = deriveRecommendation(p, cfg);
  assert.equal(rec.coldStart, true);
  assert.equal(rec.modelTier, 'strong');
  assert.equal(rec.reasoningEffort, 'high');
  const full = warmed({ cost: { ...p.cost, tokens: { p50: 1000, p90: 1100, p99: 1200 } } });
  assert.ok(confidenceOf(full, cfg) >= 0.5);
});

test('便宜且稳定 → cheap+low；否则 mid+medium', () => {
  let p = warmed();
  for (let i = 0; i < 30; i += 1) {
    p = applySample(p, { tokens: 2000, latencyMs: 500, stepCount: 2, endReason: 'completed' }, cfg);
  }
  assert.equal(deriveRecommendation(p, cfg).modelTier, 'cheap');
  const mid = { ...p, cost: { ...p.cost, tokens: { p50: 50_000, p90: 60_000, p99: 70_000 } } };
  assert.equal(deriveRecommendation(mid, cfg).modelTier, 'mid');
});

test('置信度随方差扩大而下降（p90 远离 p50 就不敢信）', () => {
  const tight = warmed({ cost: { tokens: { p50: 1000, p90: 1100, p99: 1200 }, latencyMs: { p50: 0, p90: 0 }, stepCount: { p50: 0, p90: 0 }, usd: { p50: 0, p90: 0 } } });
  const wide = { ...tight, cost: { ...tight.cost, tokens: { p50: 1000, p90: 9000, p99: 9000 } } };
  assert.ok(confidenceOf(tight, cfg) > confidenceOf(wide, cfg));
});

test('单向棘轮：降级被四道门分别拦下', () => {
  const p = warmed({ quality: { successRate: 0.95, upgradeRate: 0, userCorrectionRate: 0, truncationRate: 0 } });
  const rec = { modelTier: 'cheap', coldStart: false };
  const cur = 'strong';

  assert.equal(passesSafetyGate({ prior: p, rec, currentTier: cur, cfg }).ok, true);
  assert.equal(
    passesSafetyGate({ prior: p, rec, currentTier: cur, cfg: { ...cfg, safety: { ...cfg.safety, allowDowngrade: false } } }).blockedBy,
    'allowDowngrade=false',
  );
  assert.equal(passesSafetyGate({ prior: p, rec: { ...rec, coldStart: true }, currentTier: cur, cfg }).blockedBy, 'cold_start');
  assert.match(
    passesSafetyGate({ prior: p, rec, currentTier: cur, cfg, skills: ['security-review'] }).blockedBy,
    /never_downgrade_skill/,
  );
  assert.match(
    passesSafetyGate({ prior: { ...p, quality: { ...p.quality, successRate: 0.8 } }, rec, currentTier: cur, cfg }).blockedBy,
    /successRate/,
  );
  assert.match(
    passesSafetyGate({ prior: { ...p, quality: { ...p.quality, userCorrectionRate: 0.2 } }, rec, currentTier: cur, cfg }).blockedBy,
    /userCorrectionRate/,
  );
});

test('升级不受单向棘轮限制（升级可以自动）', () => {
  const p = warmed({ quality: { successRate: 0.5, upgradeRate: 0, userCorrectionRate: 0.9, truncationRate: 0.5 } });
  const gate = passesSafetyGate({ prior: p, rec: { modelTier: 'strong', coldStart: false }, currentTier: 'cheap', cfg });
  assert.equal(gate.ok, true);
  assert.equal(gate.direction, 'upgrade');
});

test('纠正与升级请求只推对应质量字段', () => {
  const p = warmed();
  const c = applyCorrection(p, cfg);
  assert.ok(c.quality.userCorrectionRate > 0);
  assert.equal(c.quality.successRate, p.quality.successRate);

  const u = applyUpgradeRequest(p, cfg);
  assert.ok(u.quality.upgradeRate > 0);
  assert.equal(u.quality.userCorrectionRate, p.quality.userCorrectionRate);
});

test('blocked 是策略拦截：不进 successRate，单独记 blockedRate', () => {
  const before = warmed();
  const after = applySample(before, { tokens: 500, latencyMs: 10, stepCount: 1, endReason: 'blocked' }, cfg);
  assert.equal(after.quality.successRate, before.quality.successRate, '被门禁拦下不能算模型答错');
  assert.ok(after.quality.blockedRate > 0, '拦截率要单独可观测');
  assert.equal(after.sampleCount, before.sampleCount + 1, '成本样本照记，只是质量判定跳过');

  // 回退开关：老口径（blocked 计入失败）仍可用，不改码就能回到旧行为
  const legacy = applySample(
    warmed(),
    { tokens: 500, latencyMs: 10, stepCount: 1, endReason: 'blocked' },
    { ...cfg, quality: { blockedCountsAsFailure: true } },
  );
  assert.ok(legacy.quality.successRate < 1);
});
