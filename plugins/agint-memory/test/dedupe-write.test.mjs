/**
 * agint-memory: 写入内容去重（2026-12-16）
 *
 * 背景：memory 表没有上限、也没有内容去重 —— 同一句话被反复写入就多一行，
 * 而 decay 只按 level/置信度清，不认「重复」。这是记忆库只增不减的一半原因。
 *
 * 契约：
 *   1. 无 id 的 write：同 type + 同 content + 未 resolved ⇒ 合并到原行（不新增）；
 *   2. 合并时置信度取较大值、evidence 追加去重、updatedAt 刷新；
 *   3. 显式 id = 更新路径，不参与去重（调用方指定了要改哪一条）；
 *   4. resolved 的旧条目不算重复（它已经退出有效记忆，重复写入是新事实）。
 *
 * 运行：node --test plugins/agint-memory/test/dedupe-write.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let applyService;
let skipReason = null;
try {
  ({ apply: applyService } = await import('../lib/index.js'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  skipReason = `依赖缺失（${error.message.split('\n')[0]}）：装好 dsh 运行时后本文件才会真正执行`;
}
const t = (name, fn) => test(name, { skip: skipReason ?? false }, fn);

const entry = (content, extra = {}) => ({
  type: 'lesson',
  content,
  level: 'L1',
  confidence: 0.5,
  lastRecall: '2026-12-01T00:00:00.000Z',
  recalls: 0,
  evidence: '',
  resolved: false,
  replacedBy: null,
  lineageKey: null,
  supersedesKey: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});

function makeService(rows = []) {
  const store = new Map(rows.map(([id, e]) => [id, { ...e }]));
  const table = {
    entries: () => store.entries(),
    get: (id) => store.get(id),
    put: async (id, rec) => { store.set(id, rec); return rec; },
    delete: async (id) => store.delete(id),
  };
  let service = null;
  const ctx = {
    storageDomain: { open: async () => ({ table: () => table, close: async () => {} }) },
    provide(name, svc) { if (name === 'agint.memory') service = svc; },
    effect() {},
    get() { return undefined; },
  };
  applyService(ctx);
  assert.ok(service, 'fake ctx 必须拿到 agint.memory service');
  return { service, store };
}

async function withHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'agint-memory-dedupe-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

t('同一 type + 同一 content 再写一次：合并原行，不新增', async () => {
  await withHome(async () => {
    const { service, store } = makeService([['m1', entry('重复的一句话', { confidence: 0.6, evidence: 'e1' })]]);

    const out = await service.write({ type: 'lesson', content: '重复的一句话', confidence: 0.9, evidence: 'e2' });

    assert.equal(store.size, 1, '不许新增行');
    assert.equal(out.id, 'm1', '返回的必须是原行 id');
    assert.equal(out.deduped, true);
    assert.equal(out.confidence, 0.9, '置信度取较大值');
    assert.match(out.evidence, /e1/);
    assert.match(out.evidence, /e2/);
  });
});

t('内容不同 / 类型不同 ⇒ 各写一行（去重不许误伤）', async () => {
  await withHome(async () => {
    const { service, store } = makeService([['m1', entry('甲')]]);
    await service.write({ type: 'lesson', content: '甲', confidence: 0.5 });
    const other = await service.write({ type: 'lesson', content: '乙' });
    const otherType = await service.write({ type: 'decision', content: '甲' });

    assert.equal(store.size, 3);
    assert.equal(other.deduped, undefined);
    assert.equal(otherType.deduped, undefined);
  });
});

t('显式 id 的写是更新路径，不参与去重', async () => {
  await withHome(async () => {
    const { service, store } = makeService([
      ['m1', entry('同一句')],
      ['m2', entry('同一句')],
    ]);
    const out = await service.write({ id: 'm2', type: 'lesson', content: '同一句', confidence: 0.8 });
    assert.equal(out.deduped, undefined);
    assert.equal(store.size, 2, '显式 id 不许把两条合并成一条');
  });
});

t('resolved 的历史条目不算重复（重复写入 = 新事实）', async () => {
  await withHome(async () => {
    const { service, store } = makeService([['m1', entry('已解决的事', { resolved: true })]]);
    const out = await service.write({ type: 'lesson', content: '已解决的事' });
    assert.equal(out.deduped, undefined);
    assert.equal(store.size, 2);
  });
});
