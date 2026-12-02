import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectCorrection, detectRetry, detectUpgradeRequest, messageText, normalizeArgs, summarizeTurn,
} from '../lib/quality.js';

const msg = (text, extra = []) => ({ role: 'user', content: [{ type: 'text', text }, ...extra] });

test('messageText 只取文本块，附件块不计入', () => {
  assert.equal(messageText(msg('hello', [{ type: 'image', source: 'x' }])), 'hello');
  assert.equal(messageText({ content: [] }), '');
  assert.equal(messageText(null), '');
});

test('纠正信号：中英文都能认', () => {
  assert.equal(detectCorrection('不对，你理解错了'), true);
  assert.equal(detectCorrection('重新做一遍'), true);
  assert.equal(detectCorrection("that's not what I meant"), true);
  assert.equal(detectCorrection('继续，把剩下的补完'), false);
});

test('升级请求信号', () => {
  assert.equal(detectUpgradeRequest('换个模型再试'), true);
  assert.equal(detectUpgradeRequest('再想一遍'), true);
  assert.equal(detectUpgradeRequest('把这个函数改成 async'), false);
});

test('normalizeArgs 折叠空白与数字（相似参数判同一调用）', () => {
  assert.equal(normalizeArgs('{"n": 1, "p": "a b"}'), normalizeArgs('{"n":999,"p":"a   b"}'));
  assert.notEqual(normalizeArgs('{"p":"a"}'), normalizeArgs('{"p":"b"}'));
});

test('重试检测：同名工具 + 相似参数出现两次', () => {
  const r = detectRetry([
    { name: 'bash', arguments: '{"cmd":"ls 1"}' },
    { name: 'read', arguments: '{"file":"a.ts"}' },
    { name: 'bash', arguments: '{"cmd":"ls 2"}' },
  ]);
  assert.equal(r.retried, true);
  assert.equal(r.pairs.length, 1);
});

test('重试检测：同名工具但参数不同不算重试', () => {
  const r = detectRetry([
    { name: 'bash', arguments: '{"cmd":"ls src"}' },
    { name: 'bash', arguments: '{"cmd":"cat a.ts"}' },
  ]);
  assert.equal(r.retried, false);
});

test('summarizeTurn：没有 usage 返回 null（调用方丢弃样本）', () => {
  assert.equal(summarizeTurn({ startedAt: Date.now(), usage: {}, steps: [1], toolCalls: [] }, { kind: 'completed' }), null);
  assert.equal(summarizeTurn({ startedAt: Date.now(), usage: { inputTokens: 0, outputTokens: 0 }, steps: [1] }, { kind: 'completed' }), null);
});

test('summarizeTurn：totalTokens 只在每步都给时才采信，否则用 input+output', () => {
  const now = Date.now();
  const base = {
    startedAt: now,
    steps: [1],
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 999, steps: 2, totalSteps: 2 },
  };
  assert.equal(summarizeTurn(base, { kind: 'completed' }, { now }).tokens, 999);

  // 只有部分 step 报了 totalTokens：累加值偏小（会低估成本）⇒ 必须退回 input+output
  const partial = { ...base, usage: { ...base.usage, totalTokens: 700, steps: 2, totalSteps: 1 } };
  assert.equal(summarizeTurn(partial, { kind: 'completed' }, { now }).tokens, 150);
});

test('summarizeTurn：step 去重、工具序列保序', () => {
  const s = summarizeTurn(
    {
      startedAt: Date.now(),
      usage: { inputTokens: 10, outputTokens: 10 },
      steps: [1, 1, 2],
      toolCalls: [{ name: 'bash' }, { name: 'read' }, { name: 'edit' }],
    },
    { kind: 'completed' },
  );
  assert.equal(s.stepCount, 2);
  assert.deepEqual(s.toolSequence, ['bash', 'read', 'edit']);
});

test('summarizeTurn：配了价格才估 usd，且按百万 token 计', () => {
  const s = summarizeTurn(
    { startedAt: Date.now(), usage: { inputTokens: 1_000_000, outputTokens: 0 }, steps: [1] },
    { kind: 'completed' },
    { pricing: { inputPerMTok: 2, outputPerMTok: 8 } },
  );
  assert.equal(s.usd, 2);
});

test('summarizeTurn：max-tokens / blocked 都进 endReason 供上层判硬负信号', () => {
  const s = summarizeTurn(
    { startedAt: Date.now(), usage: { inputTokens: 5, outputTokens: 5 }, steps: [1] },
    { kind: 'max-tokens' },
  );
  assert.equal(s.endReason, 'max-tokens');
  assert.equal(s.signals.endReason, 'max-tokens');
});

test('summarizeTurn：基础字段（token/延迟/步数）与未配价格时的 usd', () => {
  const now = Date.now();
  const s = summarizeTurn(
    {
      startedAt: now - 500,
      usage: { inputTokens: 100, outputTokens: 50, steps: 1, totalSteps: 1, totalTokens: 150 },
      steps: [1],
      toolCalls: [],
      modelId: 'm',
    },
    { kind: 'completed' },
    { now },
  );
  assert.equal(s.tokens, 150);
  assert.equal(s.latencyMs, 500);
  assert.equal(s.stepCount, 1);
  assert.equal(s.endReason, 'completed');
  assert.equal(s.usd, null, '没配价格就不估费用，不记 0');
});
