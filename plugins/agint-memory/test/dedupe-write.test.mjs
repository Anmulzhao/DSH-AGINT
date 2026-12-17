/**
 * agint-memory: 写入内容去重（2026-12-16）
 *
 * 背景：memory 表没有上限、也没有内容去重 —— 同一句话被反复写入就多一行，
 * 而 decay 只按 level/置信度清，不认「重复」。这是记忆库只增不减的一半原因。
 *
 * 契约（含质量工程师要求钉死的三条边界）：
 *   1. 无 id 的 write：同 type + 同 content + 未 resolved ⇒ 合并到原行（不新增）；
 *   2. 合并时置信度取较大值、evidence 追加去重、updatedAt 刷新；
 *   3. 显式 id = 更新路径，不参与去重；
 *   4. resolved 的旧条目不算重复；`input.resolved === true` 也不走去重（状态变更）；
 *   5. `input.level` 被忽略（等级是衰减扫描的产物，不在这里覆盖）；
 *   6. 写回用**表键**：存量行内 id ≠ 表键时不许凭空多出一行。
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

/** ⛔ 每条记录都必须带 id：memorySchema 要求它；缺 id 的夹具会让 parse 直接抛。 */
const entry = (id, content, extra = {}) => ({
  id,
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
  const store = new Map(rows.map(([key, e]) => [key, { ...e }]));
  const table = {
    entries: () => store.entries(),
    get: (id) => store.get(id),
    put: async (key, rec) => { store.set(key, rec); return rec; },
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
    const { service, store } = makeService([
      ['m1', entry('m1', '重复的一句话', { confidence: 0.6, evidence: 'e1' })],
    ]);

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
    const { service, store } = makeService([['m1', entry('m1', '甲')]]);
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
      ['m1', entry('m1', '同一句')],
      ['m2', entry('m2', '同一句')],
    ]);
    const out = await service.write({ id: 'm2', type: 'lesson', content: '同一句', confidence: 0.8 });
    assert.equal(out.deduped, undefined);
    assert.equal(store.size, 2, '显式 id 不许把两条合并成一条');
  });
});

t('resolved 的历史条目不算重复（重复写入 = 新事实）', async () => {
  await withHome(async () => {
    const { service, store } = makeService([['m1', entry('m1', '已解决的事', { resolved: true })]]);
    const out = await service.write({ type: 'lesson', content: '已解决的事' });
    assert.equal(out.deduped, undefined);
    assert.equal(store.size, 2);
  });
});

t('边界①：input.resolved=true 不走去重（状态变更不是复述）', async () => {
  await withHome(async () => {
    const { service, store } = makeService([['m1', entry('m1', '要被标记解决的事')]]);
    const out = await service.write({ type: 'lesson', content: '要被标记解决的事', resolved: true });
    assert.equal(out.deduped, undefined, 'resolved 写不许被去重吞掉');
    assert.equal(out.resolved, true);
    assert.equal(store.size, 2, '原未解决行 + 新 resolved 行');
  });
});

t('边界②：input.level 被忽略（等级归 decay 管，不在写侧覆盖）', async () => {
  await withHome(async () => {
    const { service } = makeService([['m1', entry('m1', '同一条事实', { level: 'L1' })]]);
    const out = await service.write({ type: 'lesson', content: '同一条事实', level: 'L4' });
    assert.equal(out.deduped, true);
    assert.equal(out.level, 'L1', '去重合并不得改写等级');
  });
});

t('边界③：写回用表键 —— 存量行内 id ≠ 表键时不许多出一行', async () => {
  await withHome(async () => {
    // 表键 k1、行内 id m1（存量/迁移数据里可能出现）
    const { service, store } = makeService([['k1', entry('m1', '键与 id 不一致')]]);
    const out = await service.write({ type: 'lesson', content: '键与 id 不一致', confidence: 0.9 });

    assert.equal(store.size, 1, '不许因用行内 id 写回而多出一行');
    assert.ok(store.has('k1'), '必须写回原表键');
    assert.equal(store.has('m1'), false, '不许凭空创建 id 同名新键');
    assert.equal(out.id, 'm1', '返回行内 id（调用方读到的仍是同一条记录）');
  });
});
