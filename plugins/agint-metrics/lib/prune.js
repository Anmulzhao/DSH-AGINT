/**
 * agint-metrics/lib/prune.js — metric 表的保留机制（90 天 + 周粒度降采样）。
 *
 * 为什么需要（2026-11-12 取证）：
 *   `metric` 表**每次采集为每个 key put 一条全新 uuid 行**
 *   （lib/service.js 的 doCollect 与 inc），行内重复存 key+label+unit 三元组；
 *   表声明**无任何上限**（lib/index.js 的 defineDomain 没有 maxRows 之类）。
 *   实测生产：`agint_metrics.json` 4624 行 / 1.59 MB，且每天只增不减 ——
 *   没有任何 job 负责清理它（cron 全量 27 个 job，逐条核对，负责清理的 0 个）。
 *
 * 做法（两段，不是一段）：
 *   ① **降采样**：把超期（ts 早于 maxAgeDays）的明细按「同一 key 的同一自然周」
 *      归并成**一条**周粒度归档行，meta 里标 `aggregated:'weekly'` + points 计数
 *      + 该周的 min/max/mean + 代表值语义（valueKind:'last' = 该周最后一次读数）。
 *      ⇒ 明细行不丢信息趋势，只是粒度变粗。
 *   ② **删明细**：删掉超期明细行。归档行**保留原 key**，这样 series(key) 仍能
 *      看到历史（只是粗了），而 summary() 取「每 key 最新一行」时不受影响
 *      （归档行的 ts 是那一周的末点，早于任何未超期行）。
 *
 * ⛔ 归档行**不得与原始行混淆**：meta.aggregated === 'weekly' 是硬标记，
 *   prune 自身靠它做幂等（已归档行不再二次降采样 —— 否则每周会把上周的归档行
 *   再归档一次，行数不降反增）。
 *
 * 口径诚实性：
 *   · ts 解析不出来的行**不删也不归档**（不猜它多老）；
 *   · 代表值取「该周最后一条」而不是求和 —— 指标里混着 gauge（字节数）与
 *     counter（次数），求和对 gauge 是错的；mean/min/max 一并存进 meta 供二次分析。
 */

const DAY_MS = 86_400_000;

/** 默认保留期（天） */
export const DEFAULT_MAX_AGE_DAYS = 90;

/**
 * ISO 周键（周一为一周之首）：'2026-W23'。
 * 用 UTC 计算，避免跨时区把同一条记录分到两周。
 */
export function isoWeekKey(ms) {
  const d = new Date(ms);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNr = (target.getUTCDay() + 6) % 7;            // 周一=0 … 周日=6
  target.setUTCDate(target.getUTCDate() - dayNr + 3);     // 移到本周周四
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const ftDayNr = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ftDayNr + 3);
  const week = 1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * DAY_MS));
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** 该行是不是「已归档的周粒度行」 */
export function isAggregatedRow(row) {
  if (!row || typeof row !== 'object') return false;
  const meta = typeof row.meta === 'string' ? row.meta : '';
  if (!meta) return false;
  try {
    const parsed = JSON.parse(meta);
    return parsed?.aggregated === 'weekly';
  } catch {
    return false;
  }
}

/**
 * 降采样 + 删除超期明细行。
 *
 * @param {object} args
 * @param {object} args.table 表句柄（需支持 entries/put/delete 或 deleteMany）
 * @param {Function} args.randomId () => string
 * @param {Function|null} args.publishFn 事件发布口（缺席 ⇒ 静默跳过）
 * @param {object} [args.opts]
 * @param {number} [args.opts.maxAgeDays=90]
 * @param {boolean} [args.opts.dryRun=true]  false 才真删；默认只算不写（存量回收默认不生效）
 * @returns {Promise<{removed:number,kept:number,aggregated:number,expired:number,dryRun:boolean,maxAgeDays:number}>}
 */
export async function pruneMetricTable({ table, randomId, publishFn, opts = {} } = {}) {
  const maxAgeDays = Number.isFinite(Number(opts.maxAgeDays)) && Number(opts.maxAgeDays) > 0
    ? Math.floor(Number(opts.maxAgeDays))
    : DEFAULT_MAX_AGE_DAYS;
  // 默认 dry-run：删数据的能力默认不执行，
  // 只有调用方显式传 false 才真删（存量回收不允许默认发生）。
  const dryRun = opts.dryRun !== false;
  const cutoff = Date.now() - maxAgeDays * DAY_MS;

  const all = [...table.entries()];
  const expired = [];
  for (const [id, row] of all) {
    if (!row || typeof row !== 'object') continue;
    if (isAggregatedRow(row)) continue;                   // 幂等：归档行不再处理
    const ts = Date.parse(row.ts);
    if (!Number.isFinite(ts)) continue;                   // ts 坏行：不猜、不动
    if (ts < cutoff) expired.push({ id, row, ts });
  }

  // 按「key + 自然周」归并
  const groups = new Map();
  for (const e of expired) {
    const week = isoWeekKey(e.ts);
    const gk = `${e.row.key}\u0000${week}`;
    let g = groups.get(gk);
    if (!g) {
      g = { key: e.row.key, week, points: 0, rows: [], firstTs: e.ts, lastTs: e.ts };
      groups.set(gk, g);
    }
    g.points += 1;
    g.rows.push(e);
    if (e.ts < g.firstTs) g.firstTs = e.ts;
    if (e.ts > g.lastTs) g.lastTs = e.ts;
  }

  const aggregates = [...groups.values()].map((g) => {
    const sorted = g.rows.slice().sort((a, b) => a.ts - b.ts);
    const rep = sorted[sorted.length - 1];               // 代表行 = 该周最后一条
    const values = sorted.map((x) => Number(x.row.value)).filter((v) => Number.isFinite(v));
    const sum = values.reduce((a, b) => a + b, 0);
    return {
      id: randomId(),
      key: g.key,
      label: typeof rep.row.label === 'string' ? rep.row.label : g.key,
      value: Number(rep.row.value),                        // valueKind:'last'
      unit: typeof rep.row.unit === 'string' ? rep.row.unit : '',
      meta: JSON.stringify({
        aggregated: 'weekly',
        points: g.points,
        week: g.week,
        weekStart: new Date(g.firstTs).toISOString(),
        weekEnd: new Date(g.lastTs).toISOString(),
        valueKind: 'last',
        mean: values.length ? sum / values.length : 0,
        min: values.length ? Math.min(...values) : 0,
        max: values.length ? Math.max(...values) : 0,
        maxAgeDays,
        prunedAt: new Date().toISOString(),
        originalMeta: typeof rep.row.meta === 'string' ? rep.row.meta : '',
      }),
      ts: new Date(g.lastTs).toISOString(),
    };
  });

  let removed = 0;
  if (!dryRun) {
    // 归档行先落（万一后面删失败，归档还在 ⇒ 不丢信息）
    for (const agg of aggregates) await table.put(agg.id, agg);
    const ids = expired.map((e) => e.id);
    if (ids.length > 0) {
      // 真表有 deleteMany（一次写盘）；假表（测试夹具）只有 delete ⇒ 逐条兜底
      if (typeof table.deleteMany === 'function') await table.deleteMany(ids);
      else for (const id of ids) await table.delete(id);
    }
    removed = ids.length;
  }

  const kept = dryRun ? all.length : all.length - expired.length + aggregates.length;

  if (!dryRun && typeof publishFn === 'function') {
    try {
      await publishFn({
        topic: 'metrics.pruned',
        version: 1,
        source: 'agint-metrics',
        payload: { removed, kept },
      });
    } catch { /* 事件发布失败不得影响 prune 主路径 */ }
  }

  return {
    // 统一会计口径（2026-12-16）：dry-run 下 removed 恒 0，候选数进 wouldRemove。
    removed,
    wouldRemove: dryRun ? expired.length : 0,
    kept,
    aggregated: dryRun ? 0 : aggregates.length,
    wouldAggregate: dryRun ? aggregates.length : 0,
    expired: expired.length,
    dryRun,
    maxAgeDays,
  };
}
