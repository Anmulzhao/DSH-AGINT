/**
 * agint-memory-provider: raw 检查点滚动清理（2026-12-16）
 *
 * 背景：PRE_COMPRESS_CHECKPOINTS 的上限 500 早就写在 schema 里，但该表**只 warn**
 * 不清理 ⇒ 上限永远超着，「有阈值、无执行」（与 storage-prune 的其它域同病）。
 * 本次把 pre_compress_checkpoints 加进 ROLLING_TABLES：超限时删最旧的，保留最新 500。
 *
 * 运行：node --test plugins/agint-memory-provider/test/checkpoint-rolling.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

let schema;
let skipReason = null;
try {
  schema = await import('../lib/schema.js');
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  skipReason = `依赖缺失（${error.message.split('\n')[0]}）：装好 dsh 运行时后本文件才会真正执行`;
}
const t = (name, fn) => test(name, { skip: skipReason ?? false }, fn);

t('pre_compress_checkpoints 上限仍是 500，且已进入滚动清理集合', () => {
  assert.equal(schema.LIMITS.PRE_COMPRESS_CHECKPOINTS, 500, '阈值不许在本轮被改动');
  assert.ok(
    schema.ROLLING_TABLES.includes('pre_compress_checkpoints'),
    'raw 检查点必须在滚动集合里，否则 500 上限只是 warn',
  );
});

t('滚动集合不含 provider_config（每 provider 一条，删了就丢配置）', () => {
  assert.ok(!schema.ROLLING_TABLES.includes('provider_config'));
});
