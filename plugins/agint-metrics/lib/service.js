/**
 * agint-metrics/lib/service.js — service implementation for the kv time series.
 *
 * Extracted from index.js in Sprint 12 / A5 to keep index.js ≤ 200 行 (红线).
 * Provides the agint.metrics service: collect / summary / series / keys / stats.
 *
 * The collect() method iterates over computable metric keys, each one writing
 * one record into the metric table. Sources are resolved lazily so boot order
 * does not matter.
 */

import { z } from 'zod';
import { flushSnapshotOnce, METRICS_SNAPSHOT_TOPIC } from './snapshotPublisher.js';
import { makeSkillsFsSource } from './metrics-ext.js';

export const metricSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  label: z.string().default(''),
  value: z.number(),
  unit: z.string().default(''),
  meta: z.string().default(''),
  ts: z.string().default(() => new Date().toISOString()),
});

export { METRICS_SNAPSHOT_TOPIC };

export function defaultRandomId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Build the agint.metrics service object.
 * @param {object} args
 * @param {object} args.ctx — Cordis ctx (sources resolved via ctx.get at call time)
 * @param {Function} args.table — async () => table handle
 * @param {Function} args.computeMetrics — pure fn from ./metrics.js
 * @param {Function} args.describeMetric — pure fn from ./metrics.js
 * @param {Function} args.randomId — () => string
 * @returns {object} agint.metrics service
 */
export function buildMetricsService({ ctx, table, computeMetrics, describeMetric, randomId = defaultRandomId }) {
  const sources = () => ({
    cron: ctx.get('agint.cron'),
    rules: ctx.get('agint.rules'),
    wiki: ctx.get('agint.wiki'),
    memory: ctx.get('agint.memory'),
    // event-bus 提供单 service 接口（无伞键）；metricsSnapshot 为 A10 尾巴暴露的指标入口
    eventBus: { metricsSnapshot: ctx.get('agint.eventBus.metricsSnapshot') },
    // Day 0（2026-09-27，方案 C）：神谕层所需原子指标的三个新 source。
    // 懒解析 + 缺席软降级（computeMetricsExt 内部防御），未挂载只跳过对应 key。
    skillAutocreate: ctx.get('agint.skillAutocreate'),
    evolution: ctx.get('agint.evolution'),
    skillsFs: makeSkillsFsSource(),
  });

  // Sprint 12 / A7 — T1 影子期：collect 尾部 fire-and-forget publish metrics.snapshot。
  // 软降级：bus 不可用静默（flushSnapshotOnce 内部处理）；主写路径 collect 返回值不变。
  // 用 let self 引用，避免 collect/summary 在对象方法 this 绑定上的歧义。
  const self = {};
  // 主写 collect（不含 A7 影子副作用）——被 collect() 与 _collectRaw() 复用。
  const doCollect = async () => {
    const t = await table();
    const records = await computeMetrics(sources());
    const now = new Date().toISOString();
    const written = [];
    for (const rec of records) {
      const record = metricSchema.parse({ id: randomId(), ...rec, ts: now });
      await t.put(record.id, record);
      written.push({ key: record.key, value: record.value, unit: record.unit, ts: record.ts });
    }
    const uncollected = [];
    for (const rec of written) if (rec.value === undefined) uncollected.push(rec.key);
    return { collectedAt: now, count: written.length, collected: written };
  };
  const doSnapshotFlush = async () => {
    const publishFn = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.publish') : null;
    return flushSnapshotOnce({
      publishFn,
      collectFn: () => self._collectRaw(),
      summaryFn: () => self.summary(),
      randomIdFn: randomId,
    });
  };

  const service = {
    /**
     * inc —— 供 `agint-event-bus` 的 busCtx.metrics 出口使用（2026-11-02 补）。
     *
     * ⛔ 为什么现在才补：`bus.js` 从 v0.7.0 起就调 `ctx.metrics(key, delta)`，
     * 而 busCtx.metrics 的实现是 `if (m?.inc) return m.inc(key, delta)` ——
     * **本服务从来没有 inc 方法**。于是总线的全部计数（publishInvalid / handlerError /
     * deliveryFailed / deadletter，以及 2026-11-02 B1 新加的 hostBridge*）
     * **一直是静默丢弃的**：不报错、不落表、调用方拿不到任何信号。
     *
     * 这是本项目最典型的失败形状 —— 不是"算错了"，是"这条路上什么都没发生，而没人知道"。
     * 它恰好挡在「可观测性能不能成立」的入口上，所以补上。
     *
     * 语义：写一条增量记录（与 eventCounters 同形），查询走 summary / series。
     * 不走聚合写入：失败本身应当低频，低频还聚合会把「偶发一次」抹成「一直有」。
     */
    async inc(key, delta = 1) {
      if (typeof key !== 'string' || key.length === 0) return false;
      const n = Number(delta);
      if (!Number.isFinite(n)) return false;
      const t = await table();
      const record = metricSchema.parse({
        id: randomId(),
        key,
        label: key,
        value: n,
        unit: 'count',
        meta: JSON.stringify({ via: 'inc' }),
        ts: new Date().toISOString(),
      });
      await t.put(record.id, record);
      return true;
    },

    /**
     * record —— 写**外部度量**（gauge 语义：value 就是读数本身）。
     *
     * 与 inc 的分工（两者写同一张 metric 表、同一套 schema，差别只在语义标注）：
     *   inc    = 增量计数，value = delta，unit 恒 count；
     *   record = 快照读数，value = 绝对量，unit 由调用方给。
     *
     * 为什么需要它（2026-12-16）：存储治理侧的度量（域字节 / 表行数 / JSONL 行数）
     * 是 gauge 不是计数器。此前服务只有 inc，外部只能把字节数当「增量」写进去
     * ⇒ summary 的 delta 与 series 的趋势都会读成噪声。
     *
     * 坏行策略：key 空 / value 非有限数 ⇒ 跳过（不抛）并计入 skipped，
     * 让调用方能看见「写了 10 行只落 8 行」而不是静默少写。
     *
     * @param {Array<{key:string,value:number,unit?:string,label?:string,meta?:object|string}>|object} rows
     * @returns {Promise<{count:number, skipped:number, written:Array, at:string}>}
     */
    async record(rows) {
      const list = Array.isArray(rows) ? rows : [rows];
      const t = await table();
      const ts = new Date().toISOString();
      const written = [];
      let skipped = 0;
      for (const row of list) {
        if (!row || typeof row.key !== 'string' || row.key.length === 0) { skipped += 1; continue; }
        const value = Number(row.value);
        if (!Number.isFinite(value)) { skipped += 1; continue; }
        const meta = row.meta === undefined
          ? ''
          : (typeof row.meta === 'string' ? row.meta : JSON.stringify(row.meta));
        const record = metricSchema.parse({
          id: randomId(),
          key: row.key,
          label: typeof row.label === 'string' && row.label ? row.label : row.key,
          value,
          unit: typeof row.unit === 'string' ? row.unit : '',
          meta,
          ts,
        });
        await t.put(record.id, record);
        written.push({ key: record.key, value: record.value, unit: record.unit, ts: record.ts });
      }
      return { count: written.length, skipped, written, at: ts };
    },

    // 主 collect：写表 + 尾部触发 A7 影子 publish（fire-and-forget，软降级不破坏主路径）
    async collect() {
      const result = await doCollect();
      if (typeof ctx.get === 'function' && ctx.get('agint.eventBus.publish')) {
        try { doSnapshotFlush(); } catch { /* shadow side-effect must not break collect */ }
      }
      return result;
    },

    // 内部 collect（不含 flush 副作用）：供 flushSnapshotOnce 复用，避免 self.collect 递归
    async _collectRaw() {
      return doCollect();
    },

    async summary() {
      const t = await table();
      const latest = new Map();
      const prev = new Map();
      for (const [, rec] of t.entries()) {
        const cur = latest.get(rec.key);
        if (!cur || rec.ts > cur.ts) {
          if (cur) prev.set(rec.key, cur);
          latest.set(rec.key, rec);
        } else if (!prev.has(rec.key) && rec.ts < cur.ts) {
          prev.set(rec.key, rec);
        }
      }
      const metrics = [];
      for (const [key, rec] of latest.entries()) {
        const p = prev.get(key);
        metrics.push({
          key,
          label: rec.label,
          value: rec.value,
          unit: rec.unit,
          // 2026-09-28 修复：summary 必须透传 meta。神谕层的 noise/confidence/
          // redundancy 派生全靠 meta（noEvidence.count / rulesTotal / wiki.total /
          // avgConfXCompliance / fileCount）——本字段缺席时消费侧全 null，权重
          // 归一后美总分虚标 100（2026-09-28 晨报事故）。series() 一直带 meta
          // （见下），summary 漏了，属于 Day 0 接缝缺口。
          meta: rec.meta,
          ts: rec.ts,
          delta: p && typeof p.value === 'number' && typeof rec.value === 'number' ? rec.value - p.value : null,
        });
      }
      metrics.sort((a, b) => a.key.localeCompare(b.key));
      const asOf = metrics.reduce((m, x) => (x.ts > m ? x.ts : m), '');
      return { asOf, count: metrics.length, metrics };
    },

    async series(key, opts = {}) {
      const t = await table();
      const days = Number.isInteger(opts?.days) && opts.days > 0 ? opts.days : 0;
      const cutoff = days > 0 ? Date.now() - days * 86_400_000 : 0;
      const points = [];
      for (const [, rec] of t.entries()) {
        if (rec.key !== key) continue;
        const tMs = new Date(rec.ts).getTime();
        if (cutoff && tMs < cutoff) continue;
        points.push({ ts: rec.ts, value: rec.value, meta: rec.meta });
      }
      points.sort((a, b) => a.ts.localeCompare(b.ts));
      const def = describeMetric(key);
      return { key, label: def?.label ?? key, unit: def?.unit ?? '', points };
    },

    async keys() {
      const t = await table();
      const byKey = new Map();
      for (const [, rec] of t.entries()) {
        const cur = byKey.get(rec.key);
        if (!cur || rec.ts > cur.ts) byKey.set(rec.key, rec.ts);
      }
      const out = [];
      for (const [key, ts] of byKey.entries()) out.push({ key, lastCollectedAt: ts });
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },

    async stats() {
      const t = await table();
      let total = 0;
      const byKey = {};
      for (const [, rec] of t.entries()) {
        total += 1;
        byKey[rec.key] = (byKey[rec.key] ?? 0) + 1;
      }
      return { total, byKey };
    },

    // Sprint 12 / A7 — 暴露给 driver/e2e 的 fake-timer 兼容入口：绕开真 timer 主动 flush。
    // 返回 { published, total, degraded }；bus 不可用即 degraded=true。
    async _flushSnapshotOnce() {
      const publishFn = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.publish') : null;
      return doSnapshotFlush();
    },
  };

  self.collect = service.collect;
  self.summary = service.summary;
  self._collectRaw = service._collectRaw;
  return service;
}