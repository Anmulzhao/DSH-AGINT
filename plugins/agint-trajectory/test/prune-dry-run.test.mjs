/**
 * agint-trajectory: pruneRows 的 dry-run 契约（2026-12-16）
 *
 * 背景：storage-prune 周任务会遍历各域 prune。trajectory 的 pruneRows 此前
 * **无条件真删** —— 调用方传 `{dryRun:true}` 也照样删，dry-run 开关形同虚设。
 *
 * ⛔ 调用契约：`table` 是 **async (name) => handle**，不是 handle 本身。
 *   第一版用例直接传 handle，等于 pruneRows 拿到函数就抛错 / 或调用不到真实表，
 *   三条用例其实都没测到东西（2026-12-16 质量工程师退回项）。
 *
 * 覆盖：
 *   1. 默认（不传 dryRun）= 演练：一条不删，removed/freedBytes 恒 0；
 *   2. dryRun:false 才真删，pinned 行永不删；
 *   3. 三约束（保留期 / 条数 / 字节）任一超限都产生候选。
 *
 * 运行：node --test plugins/agint-trajectory/test/prune-dry-run.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// 本沙箱可能没有 zod（仓库根没装 node_modules）⇒ 明确跳过并说明，
// 不把「环境缺口」伪装成「测试通过」。
let pruneRows;
let skipReason = null;
try {
  ({ pruneRows } = await import('../lib/governance.js'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  skipReason = `依赖缺失（${error.message.split('\n')[0]}）：装好 dsh 运行时后本文件才会真正执行`;
}
const t = (name, fn) => test(name, { skip: skipReason ?? false }, fn);

const DAY = 86_400_000;

function fakeTable(rows) {
  const store = new Map(rows.map((r) => [r.id, { ...r }]));
  return {
    store,
    entries: () => store.entries(),
    async delete(id) { return store.delete(id); },
  };
}

/** 契约形态：governance 要的是 async (tableName) => handle */
const tableOf = (fake) => async (tableName) => {
  assert.equal(tableName, 'trajectories', 'pruneRows 只应访问 trajectories 表');
  return fake;
};

const traj = (id, startedAt, extra = {}) => ({
  id,
  source: 'task',
  kind: 'success',
  title: id,
  startedAt: new Date(startedAt).toISOString(),
  endedAt: new Date(startedAt).toISOString(),
  durationMs: 1,
  bytes: 100,
  pinned: false,
  ...extra,
});

const cfg = { retentionDays: 90, maxCount: 1800, maxBytes: 64 * 1024 * 1024 };

t('默认演练：超期轨迹一条都不删，removed / freedBytes 恒 0', async () => {
  const old = Date.now() - 120 * DAY;
  const table = fakeTable([traj('old', old), traj('fresh', Date.now())]);

  const r = await pruneRows({ table: tableOf(table), cfg });

  assert.equal(r.dryRun, true, '未显式传 dryRun 必须演练');
  assert.equal(r.removed, 0, '演练不许报「已删」');
  assert.equal(r.freedBytes, 0, '演练不许报「已释放」');
  assert.equal(r.wouldRemove, 1);
  assert.ok(r.wouldFreeBytes > 0, '预计释放量要能读出来');
  assert.ok(table.store.has('old'), '演练不许真删');
  assert.ok(table.store.has('fresh'));
});

t('dryRun:false：超期行被删，pinned 行保留', async () => {
  const old = Date.now() - 120 * DAY;
  const table = fakeTable([
    traj('old', old),
    traj('pinned', old, { pinned: true }),
    traj('fresh', Date.now()),
  ]);

  const r = await pruneRows({ table: tableOf(table), cfg, opts: { dryRun: false } });

  assert.equal(r.removed, 1);
  assert.equal(r.dryRun, false);
  assert.equal(r.wouldRemove, 0, '真删档不再报候选');
  assert.ok(!table.store.has('old'));
  assert.ok(table.store.has('pinned'), 'pinned 是显式保护，任何约束都不许删它');
  assert.ok(table.store.has('fresh'));
});

t('条数超限也产生候选（不只按时间）', async () => {
  const now = Date.now();
  const rows = [traj('a', now - 3 * DAY), traj('b', now - 2 * DAY), traj('c', now - DAY)];
  const table = fakeTable(rows);

  const r = await pruneRows({
    table: tableOf(table),
    cfg: { ...cfg, maxCount: 2 },
    opts: { dryRun: false },
  });

  assert.equal(r.removed, 1, '超 1 条就删最旧的 1 条');
  assert.ok(table.store.has('c') && table.store.has('b'), '保留最新');
  assert.ok(!table.store.has('a'));
});

t('字节超限同样从最旧删起（不给「最后一条顶破上限」留口子）', async () => {
  const now = Date.now();
  // 每行 100B，上限 250B ⇒ 只留最新两条（200B），最旧的 a 被删
  const rows = [traj('a', now - 3 * DAY), traj('b', now - 2 * DAY), traj('c', now - DAY)];
  const table = fakeTable(rows);

  const r = await pruneRows({
    table: tableOf(table),
    cfg: { ...cfg, maxCount: 10, maxBytes: 250 },
    opts: { dryRun: false },
  });

  assert.equal(r.removed, 1);
  assert.ok(table.store.has('c') && table.store.has('b'), '保留最新两条');
  assert.ok(!table.store.has('a'), '删最旧，不是删最新');
});

t('单条轨迹自身超字节上限时不许把自己删空（保留最新优先于上限）', async () => {
  const now = Date.now();
  const rows = [traj('huge', now - DAY, { bytes: 10 * 1024 * 1024 })];
  const table = fakeTable(rows);

  const r = await pruneRows({
    table: tableOf(table),
    cfg: { ...cfg, maxCount: 10, maxBytes: 1024 },
    opts: { dryRun: false },
  });

  assert.equal(r.removed, 0);
  assert.ok(table.store.has('huge'), '唯一且最新的轨迹必须留下，否则上限把库删空');
});
