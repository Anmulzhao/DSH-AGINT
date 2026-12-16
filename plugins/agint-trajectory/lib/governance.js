/**
 * agint-trajectory/lib/governance.js — stats / prune / 归因回填（§4.1 FROZEN 5 与 §4.2）。
 *
 * 抽出来的原因：index.js 承载这些会和记录主路径一起膨胀，而这些函数只读 +
 * 治理写入、不依赖运行时闭包状态，显式入参即可表达，也更好单测。
 * （注：仓库「单文件 ≤200 行」红线已于 2026-09-13 由老板取消，这里的拆分是
 *   按职责边界做的，不是为满足行数。）
 */

import { TrajectorySchema } from './schema.js';

/**
 * FROZEN 5：stats（§4.1）
 * @param {object} args
 * @param {Function} args.table async (name) => handle
 * @returns {Promise<object>}
 */
export async function computeStats(args = {}) {
  const { table, cfg, counters, calibration, sampleRates, mode, enabled, bus } = args;
  const t = await table('trajectories');
  const rows = [...t.entries()].map(([, v]) => v);
  const bySource = {};
  const byKind = {};
  let totalBytes = 0;
  let oldest = null;
  let newest = null;
  for (const r of rows) {
    bySource[r.source] = (bySource[r.source] ?? 0) + 1;
    byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    totalBytes += r.bytes ?? 0;
    if (!oldest || String(r.startedAt) < String(oldest)) oldest = r.startedAt;
    if (!newest || String(r.startedAt) > String(newest)) newest = r.startedAt;
  }
  const dropped = counters.droppedFull + counters.droppedDisabled + counters.droppedPayload;
  const denom = counters.total + dropped;
  return {
    total: rows.length,
    bySource,
    byKind,
    totalBytes,
    oldest,
    newest,
    counters: { ...counters },
    discardRate: denom > 0 ? Math.round((dropped / denom) * 10000) / 10000 : 0,
    truncateRate: counters.total > 0 ? Math.round((counters.truncatedCount / counters.total) * 10000) / 10000 : 0,
    budget: {
      maxCount: cfg.maxCount,
      maxBytes: cfg.maxBytes,
      maxPerDay: cfg.maxPerDay,
      retentionDays: cfg.retentionDays,
      countUsed: rows.length,
      bytesUsed: totalBytes,
      countPressure: rows.length / cfg.maxCount,
      bytePressure: cfg.maxBytes > 0 ? totalBytes / cfg.maxBytes : 0,
    },
    mode,
    enabled,
    sampleRates: { ...sampleRates },
    bus: bus ?? null,
    calibration: calibration?.lastReport ?? null,
    calibrationReady: calibration?.lastReport?.ready === true,
  };
}

/**
 * 非 FROZEN：prune（§4.2）—— 删最旧非 pinned，直到满足保留期 + 条数 + 字节。
 *
 * 调用契约：`table` 是 **async (name) => handle**（不是 handle 本身）。
 * 会计口径（与 storage-prune 各域统一）：dry-run 下 removed 恒 0、候选数进
 * wouldRemove，freedBytes 恒 0、预计释放进 wouldFreeBytes —— 「将删」不许写成「已删」。
 *
 * 删除方向（2026-12-16 修正）：
 *   ① 先删**超期**行（startedAt 早于 cutoff）；
 *   ② 幸存者按时间**从新到旧**占配额，直到条数 / 字节到达上限；
 *   ③ 超出配额的**从最旧开始**删。
 *   ⛔ 曾经的实现按升序累加、一撞上限就把**后续（更新）**的行全删掉 ——
 *   3 条轨迹 maxCount=2 会留下 [a,b] 删掉最新的 c，与本文档、service 用例名
 *   「保留最新」以及 storage-guard 的「删最旧」叙事全部相反。方向必须只有一份口径。
 *
 * @returns {Promise<{removed:number, wouldRemove:number, freedBytes:number,
 *   wouldFreeBytes:number, kept:number, dryRun:boolean,
 *   maxAgeDays:number, maxCount:number, maxBytes:number}>}
 */
export async function pruneRows(args = {}) {
  const { table, cfg, opts = {}, publish } = args;
  const maxAgeDays = opts.maxAgeDays ?? cfg.retentionDays;
  const maxCount = opts.maxCount ?? cfg.maxCount;
  const maxBytes = opts.maxBytes ?? cfg.maxBytes;
  // ⛔ 默认 dry-run（2026-12-16）：本函数会**真删**轨迹，而它的调用方是一个
  //   无人值守的周任务。默认值必须是「只算不删」，由调用方显式传 dryRun:false。
  //   改之前这里是「无条件真删」—— 调用方即使传了 {dryRun:true} 也照样删，
  //   等于 dry-run 开关是个摆设（比没有开关更危险：它给人已演练过的错觉）。
  const dryRun = opts.dryRun !== false;
  const t = await table('trajectories');
  const rows = [...t.entries()].map(([k, v]) => ({ key: k, row: v }));
  const cutoff = Date.now() - maxAgeDays * 86400_000;

  const removable = rows
    .filter(({ row }) => row.pinned !== true)
    .sort((a, b) => String(a.row.startedAt).localeCompare(String(b.row.startedAt)));
  const pinned = rows.filter(({ row }) => row.pinned === true);

  let keptCount = pinned.length;
  let keptBytes = pinned.reduce((a, r) => a + (r.row.bytes ?? 0), 0);

  // ① 先按保留期分桶：超期行无条件进候选（升序 ⇒ 候选里天然从旧到新）。
  const expired = [];
  const survivors = [];
  for (const item of removable) {
    if (Date.parse(item.row.startedAt) < cutoff) expired.push(item);
    else survivors.push(item);
  }

  // ② 幸存者从**最新**往旧占配额：先占满的是最新的，超预算的必然更旧。
  //    字节判定用「加上这条会不会超」（>），而不是原来「已经超了才停」——
  //    后者会让最后一条把总量顶到上限之上，上限形同虚设。
  //    唯一豁免：最新的那条即便自身超字节上限也必须留，否则「保留最新」会
  //    退化成「全删」（单条 100MB 轨迹撞 64MB 上限就是全库清空）。
  const overflow = [];
  let keptFromSurvivors = 0;
  for (let i = survivors.length - 1; i >= 0; i--) {
    const size = survivors[i].row.bytes ?? 0;
    const overCount = keptCount >= maxCount;
    const overBytes = keptFromSurvivors > 0 && keptBytes + size > maxBytes;
    if (overCount || overBytes) {
      overflow.push(survivors[i]);
      continue;
    }
    keptCount++;
    keptBytes += size;
    keptFromSurvivors++;
  }
  // ③ 删除顺序：先超期（旧→新），再超配额（旧→新）。
  const victims = [...expired, ...overflow.reverse()];

  const removed = [];
  let freedBytes = 0;
  for (const { key, row } of victims) {
    if (!dryRun) await t.delete(key);
    removed.push(key);
    freedBytes += row.bytes ?? 0;
  }

  if (!dryRun && removed.length && typeof publish === 'function') {
    await publish('trajectory.pruned', { removed: removed.length, freedBytes });
  }
  return {
    // dry-run 下 removed 恒 0（什么都没删），候选数放 wouldRemove —— 调用方
    // 读 removed 当「已删」时才不会把演练当成真删。
    removed: dryRun ? 0 : removed.length,
    wouldRemove: dryRun ? removed.length : 0,
    freedBytes: dryRun ? 0 : freedBytes,
    wouldFreeBytes: dryRun ? freedBytes : 0,
    kept: keptCount,
    dryRun,
    maxAgeDays,
    maxCount,
    maxBytes,
  };
}

/**
 * 非 FROZEN：linkAttribution（§4.2）—— diagnosis / mount 回填归因钩子。
 * @returns {Promise<object|null>}
 */
export async function linkAttributionRow(args = {}) {
  const { table, id, patch = {} } = args;
  if (!id) return null;
  const t = await table('trajectories');
  const cur = t.get(String(id));
  if (!cur) return null;
  const next = TrajectorySchema.parse({
    ...cur,
    outcome: {
      ...cur.outcome,
      errorClass: patch.errorClass ?? cur.outcome?.errorClass ?? null,
      attributionId: patch.attributionId ?? cur.outcome?.attributionId ?? null,
    },
    taskRef: { ...cur.taskRef, variantId: patch.variantId ?? cur.taskRef?.variantId ?? null },
  });
  await t.put(String(id), next);
  return next;
}

/**
 * 归因目标定位：只按**显式关联键**找（trajectoryId → sessionId），
 * 找不到就返回 null —— 不猜「最近一条失败轨迹」（真实 > 讨好）。
 */
export async function findAttributionTarget(args = {}) {
  const { table, ref = {} } = args;
  if (ref.trajectoryId) {
    const t = await table('trajectories');
    return t.get(String(ref.trajectoryId)) ?? null;
  }
  if (ref.sessionId) {
    const t = await table('trajectories');
    const rows = [...t.entries()]
      .map(([, v]) => v)
      .filter((r) => r.kind === 'failure' && r.taskRef?.sessionId === ref.sessionId)
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return rows[0] ?? null;
  }
  return null;
}
