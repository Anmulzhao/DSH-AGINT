import test from 'node:test';
import assert from 'node:assert/strict';

import { looksLikeFileName } from './service-key.mjs';

test('文件名被判成文件名（查 F 不得把它当服务键）', () => {
  assert.equal(looksLikeFileName('agint.json'), true, 'storages/agint.json 就是这条误报的原型');
  assert.equal(looksLikeFileName('agint.jsonl'), true);
  assert.equal(looksLikeFileName('agint.md'), true);
  assert.equal(looksLikeFileName('agint.yaml'), true);
  assert.equal(looksLikeFileName('agint.log'), true);
  assert.equal(looksLikeFileName('agint.db'), true);
  assert.equal(looksLikeFileName('agint.test.mjs'), true, '多段文件名也要认');
  assert.equal(looksLikeFileName('AGINT.JSON'), true, '扩展名大小写不敏感');
});

test('真服务键不被误摘（漏判会放过真错配，误摘会造出假红）', () => {
  for (const name of [
    'agint.mutator', 'agint.mutator.stats', 'agint.cron.jobs', 'agint.selfModel',
    'agint.evolution-driver', 'agint.shell.svc', 'agint.budgetPrior.priors',
  ]) {
    assert.equal(looksLikeFileName(name), false, `${name} 是点分服务键，不是文件名`);
  }
});

test('边界：非字符串/空串不算文件名，别让 null 混过去', () => {
  assert.equal(looksLikeFileName(''), false);
  assert.equal(looksLikeFileName(undefined), false);
  assert.equal(looksLikeFileName(null), false);
  assert.equal(looksLikeFileName('  agint.json  '), true, '带空白也要认（扫描拿到的字面量可能带缩进）');
});