import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readdir, mkdir, mkdtemp, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BudgetStore, renameWithRetry } from '../lib/store.js';
import { normalizeConfig } from '../lib/config.js';
import { tmpRoot } from './_helpers.mjs';
import { SCHEMA_VERSION } from '../lib/constants.js';

const cfg = normalizeConfig({});
const SAMPLE = { tokens: 1200, latencyMs: 800, stepCount: 2, usd: null, endReason: 'completed' };

async function fresh() {
  const { root, cleanup } = await tmpRoot('store-');
  const store = new BudgetStore(root, cfg);
  await store.init();
  return { root, store, cleanup };
}

test('init 建目录 + 写 meta', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    for (const level of ['L1', 'L2', 'L3']) {
      const files = await readdir(join(root, 'priors', level));
      assert.deepEqual(files, []);
    }
    const meta = await store.readMeta();
    assert.equal(meta.schemaVersion, SCHEMA_VERSION);
    assert.equal(meta.lastCompactAt, null);
  } finally { await cleanup(); }
});

test('update → lookup 往返，文件真的落盘', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    const p = await store.update('L1', 'abc', SAMPLE);
    assert.equal(p.sampleCount, 1);
    const back = await store.lookup('L1', 'abc');
    assert.equal(back.sampleCount, 1);
    const files = await readdir(join(root, 'priors', 'L1'));
    assert.deepEqual(files, ['abc.json']);
  } finally { await cleanup(); }
});

test('同一 key 连续更新是累加的（不是覆盖）', async () => {
  const { store, cleanup } = await fresh();
  try {
    await store.update('L1', 'k', SAMPLE);
    await store.update('L1', 'k', SAMPLE);
    const p = await store.lookup('L1', 'k');
    assert.equal(p.sampleCount, 2);
  } finally { await cleanup(); }
});

test('分层回退：只写了 L1 时从 L3→L2→L1 逐级落到 L1', async () => {
  const { store, cleanup } = await fresh();
  try {
    await store.update('L1', 'only-l1', SAMPLE);
    const keys = [
      { level: 'L3', key: 'no-such-l3' },
      { level: 'L2', key: 'no-such-l2' },
      { level: 'L1', key: 'only-l1' },
    ];
    const found = await store.lookupWithFallback(keys);
    assert.equal(found.level, 'L1');
    assert.equal(found.matchedKey, 'only-l1');
    assert.deepEqual(found.triedLevels, ['L3', 'L2', 'L1']);
  } finally { await cleanup(); }
});

test('全都查不到 → L0（先验缺失是常态，不是错误）', async () => {
  const { store, cleanup } = await fresh();
  try {
    const found = await store.lookupWithFallback([{ level: 'L1', key: 'nope' }]);
    assert.equal(found.prior, null);
    assert.equal(found.level, 'L0');
    assert.equal(found.matchedKey, null);
  } finally { await cleanup(); }
});

test('样本量为 0 的空壳文件不算命中', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    await writeFile(
      join(root, 'priors', 'L1', 'zero.json'),
      JSON.stringify({ fingerprintKey: 'zero', level: 'L1', sampleCount: 0, schemaVersion: SCHEMA_VERSION }),
    );
    const found = await store.lookupWithFallback([{ level: 'L1', key: 'zero' }]);
    assert.equal(found.level, 'L0');
  } finally { await cleanup(); }
});

test('schema 版本不匹配 → 读空（不尝试兼容迁移）', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    await writeFile(
      join(root, 'priors', 'L1', 'old.json'),
      JSON.stringify({ fingerprintKey: 'old', level: 'L1', sampleCount: 5, schemaVersion: 0 }),
    );
    assert.equal(await store.lookup('L1', 'old'), null);
  } finally { await cleanup(); }
});

test('损坏文件被挪走并读空（不反复读同一个坏文件）', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    await writeFile(join(root, 'priors', 'L1', 'bad.json'), '{ not json ');
    assert.equal(await store.lookup('L1', 'bad'), null);
    const files = await readdir(join(root, 'priors', 'L1'));
    assert.equal(files.includes('bad.json'), false);
    assert.ok(files.some((f) => f.startsWith('bad.json.corrupt-')));
  } finally { await cleanup(); }
});

test('compact 归档稀疏过期条目，不删除（审计要能追溯）', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    const old = Date.now() - 200 * 86_400_000;
    await store.update('L1', 'stale', SAMPLE, old);
    await store.update('L1', 'fresh', SAMPLE, Date.now());
    for (let i = 0; i < 4; i += 1) await store.update('L1', 'dense', SAMPLE, old);
    const { archived } = await store.compact({ minSamples: 3, staleDays: 90 });
    assert.equal(archived.length, 1);
    assert.equal(archived[0].key, 'stale');
    const live = await readdir(join(root, 'priors', 'L1'));
    assert.deepEqual(live.sort(), ['dense.json', 'fresh.json']);
    const gone = await readdir(join(root, 'archive', 'L1'));
    assert.deepEqual(gone, ['stale.json']);
    assert.ok((await store.lastCompactAt()) > 0);
  } finally { await cleanup(); }
});

test('人工覆盖：set / get / clear，且按 keys 顺序命中', async () => {
  const { store, cleanup } = await fresh();
  try {
    await store.setOverride({ key: 'k1', tier: 'strong', effort: 'max', note: '发布类任务不降级' });
    const hit = await store.getOverride([{ level: 'L3', key: 'zzz' }, { level: 'L1', key: 'k1' }]);
    assert.equal(hit.tier, 'strong');
    assert.equal(hit.effort, 'max');
    assert.equal(hit.key, 'k1');
    assert.equal(await store.clearOverride('k1'), true);
    assert.equal(await store.getOverride([{ key: 'k1' }]), null);
    assert.equal(await store.clearOverride('k1'), false);
  } finally { await cleanup(); }
});

test('覆盖写入拒绝非法档位', async () => {
  const { store, cleanup } = await fresh();
  try {
    await assert.rejects(() => store.setOverride({ key: 'x', tier: 'ultra' }), /cheap\|mid\|strong/);
    await assert.rejects(() => store.setOverride({ tier: 'cheap' }), /requires key/);
  } finally { await cleanup(); }
});

test('sweepTmp 清掉被杀的写残留', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    await writeFile(join(root, 'priors', 'L1', 'a.json.tmp-1-2-abc'), '{}');
    assert.equal(await store.sweepTmp(), 1);
    const files = await readdir(join(root, 'priors', 'L1'));
    assert.deepEqual(files, []);
  } finally { await cleanup(); }
});

test('health 区分 UNREADABLE / EMPTY / OK', async () => {
  const { root, store, cleanup } = await fresh();
  try {
    assert.equal((await store.health()).status, 'EMPTY');
    await store.update('L1', 'k', SAMPLE);
    assert.equal((await store.health()).status, 'OK');
    // 指定一个不存在的根：不是「空库」而是「读不到」，两者的处置完全不同
    const missing = new BudgetStore(join(root, 'does-not-exist'), cfg);
    assert.equal((await missing.health()).status, 'UNREADABLE');
  } finally { await cleanup(); }
});

test('listPriors 按样本量降序，跨层收集', async () => {
  const { store, cleanup } = await fresh();
  try {
    await store.update('L1', 'a', SAMPLE);
    await store.update('L1', 'a', SAMPLE);
    await store.update('L3', 'b', SAMPLE);
    const rows = await store.listPriors({ limit: 10 });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].sampleCount, 2);
    assert.equal(rows[0].level, 'L1');
  } finally { await cleanup(); }
});

test('pathFor 拒绝未知层级（防止键落到别层目录）', async () => {
  const { store, cleanup } = await fresh();
  try {
    assert.throws(() => store.pathFor('L9', 'k'), /unknown level/);
    await mkdir(join(store.root, 'priors', 'L1'), { recursive: true });
  } finally { await cleanup(); }
});

// ── 原子写的 Windows 瞬时锁重试（2026-12-05：全仓并发跑时的偶发 EPERM）──
// 只测重试语义，不测真锁：真锁不可控、不可复现。用一个会抛错的 renameFn 顶替。
test('renameWithRetry：瞬时 EPERM 退避后成功，且不抛', async () => {
  let calls = 0;
  const slept = [];
  const renameFn = async () => {
    calls += 1;
    if (calls < 3) { const e = new Error('busy'); e.code = 'EPERM'; throw e; }
  };
  await renameWithRetry('from', 'to', { renameFn, sleep: async (ms) => { slept.push(ms); } });
  assert.equal(calls, 3, '第三次才成功 ⇒ 一共调 3 次');
  assert.deepEqual(slept, [15, 30], '退避是递增的，不是死循环空转');
});

test('renameWithRetry：一直 EPERM 到上限就抛，且清掉自己的 tmp', async () => {
  const from = join(await mkdtemp(join(tmpdir(), 'rename-retry-')), 'x.tmp');
  await writeFile(from, 'half', 'utf8');
  const renameFn = async () => { const e = new Error('locked'); e.code = 'EPERM'; throw e; };
  await assert.rejects(
    () => renameWithRetry(from, `${from}.final`, { renameFn, tries: 3, sleep: async () => {} }),
    /locked/,
  );
  await assert.rejects(() => stat(from), /ENOENT/, '失败要清 tmp，不留 .tmp- 垃圾');
});

test('renameWithRetry：非锁类错误（如 EXDEV）立即抛，不做无意义重试', async () => {
  let calls = 0;
  const renameFn = async () => { calls += 1; const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; };
  await assert.rejects(
    () => renameWithRetry('from', 'to', { renameFn, sleep: async () => {} }),
    /cross-device/,
  );
  assert.equal(calls, 1, 'EXDEV 重试也没用 ⇒ 只调一次');
});
