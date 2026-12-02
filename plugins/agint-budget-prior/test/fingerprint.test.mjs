import test from 'node:test';
import assert from 'node:assert/strict';
import { Fingerprinter, bucketize, countMentions, extractFileTypes } from '../lib/fingerprint.js';
import { normalizeConfig } from '../lib/config.js';
import { stableHash, stableStringify } from '../lib/hash.js';

const cfg = normalizeConfig({});

test('stableStringify 与键顺序无关', () => {
  assert.equal(stableStringify({ a: 1, b: { c: 2, d: 3 } }), stableStringify({ b: { d: 3, c: 2 }, a: 1 }));
  assert.equal(stableHash({ a: 1, b: 2 }), stableHash({ b: 2, a: 1 }));
  assert.notEqual(stableHash({ a: 1 }), stableHash({ a: 2 }));
  assert.equal(stableHash({ a: 1 }).length, 16);
});

test('undefined 不参与摘要（有没有这个键不影响 key）', () => {
  assert.equal(stableStringify({ a: 1, b: undefined }), stableStringify({ a: 1 }));
});

test('extractFileTypes 认中文文件名与拒绝域名/版本号尾巴', () => {
  const types = extractFileTypes('把 src/a.ts 和 报表.xlsx 一起看下，版本 3.14 见 example.com');
  assert.deepEqual(types, ['ts', 'xlsx']);
});

test('countMentions 认中文提及', () => {
  assert.equal(countMentions('@曹振 看下 @src/a.ts'), 2);
  assert.equal(countMentions('没有提及'), 0);
});

test('bucketize 边界左闭右开', () => {
  const b = [200, 1000, 5000];
  assert.deepEqual([0, 199, 200, 999, 1000, 5000].map((n) => bucketize(n, b)), [0, 0, 1, 1, 2, 3]);
});

test('读侧指纹不含工具序列；写侧补上并按长度截断', () => {
  const fp = new Fingerprinter(cfg);
  const read = fp.buildFromPrompt({ prompt: '改 a.ts', workspaceId: '/w', modelId: 'm1' });
  assert.deepEqual(read.toolSequencePrefix, []);
  assert.equal(read.toolSequenceKnown, false);

  const written = fp.buildFromTurn(read, ['bash', 'read', 'edit', 'grep']);
  assert.deepEqual(written.toolSequencePrefix, ['bash', 'read', 'edit']);
  assert.equal(written.toolSequenceKnown, true);
  assert.notEqual(read.key, written.key);
});

test('读侧只给 L1（工具序列未知时跳过 L3/L2）', () => {
  const fp = new Fingerprinter(cfg);
  const read = fp.buildFromPrompt({ prompt: 'x' });
  assert.deepEqual(fp.readKeys(read).map((k) => k.level), ['L1']);
  const written = fp.buildFromTurn(read, ['a']);
  assert.deepEqual(fp.writeKeys(written).map((k) => k.level), ['L3', 'L2', 'L1']);
});

test('同一层键稳定：同输入两次构造得同 key', () => {
  const fp = new Fingerprinter(cfg);
  const a = fp.buildFromPrompt({ prompt: 'x', workspaceId: '/w', modelId: 'm' });
  const b = fp.buildFromPrompt({ prompt: 'x', workspaceId: '/w', modelId: 'm' });
  assert.equal(a.key, b.key);
  assert.equal(fp.writeKeys(fp.buildFromTurn(a, ['t']))[2].key, fp.writeKeys(fp.buildFromTurn(b, ['t']))[2].key);
});

test('workspaceIsolation=false 时工作区并入 global 桶', () => {
  const iso = new Fingerprinter(normalizeConfig({ workspaceIsolation: false }));
  const fp = iso.buildFromPrompt({ prompt: 'x', workspaceId: '/w/a' });
  assert.equal(fp.workspaceId, 'global');
});

test('换模型即换键（模型换代隔离靠这一条）', () => {
  const fp = new Fingerprinter(cfg);
  const a = fp.buildFromPrompt({ prompt: 'x', modelId: 'm1' });
  const b = fp.buildFromPrompt({ prompt: 'x', modelId: 'm2' });
  assert.notEqual(a.key, b.key);
});
