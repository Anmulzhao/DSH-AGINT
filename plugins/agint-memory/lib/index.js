/**
 * agint-memory: host service plugin (provides `agint.memory`).
 *
 * HOST plane, single instance: opens the `agint` storage domain once and
 * serves every session. The domain name is exclusive per process
 * (already-open), which is exactly why this must be host-plane and why the
 * tools consumer lives in the preset instead.
 *
 * Row (profile cordis.patch.yml):
 *   - insert:
 *       - id: agint-memory
 *         name: agint-memory
 */

import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { decayScan, effectiveConfidence, nextLevel, shouldClear, scanHorizon } from './decay.js';
import { createHitStore, defaultHitsPath } from './hits.js';

const name = 'agint-memory';
const inject = ['storageDomain', 'agint.eventBus.subscribe'];

const Config = z.object({});

const memorySchema = z.object({
  id: z.string().min(1),
  type: z.enum(['lesson', 'decision', 'preference', 'pattern']),
  content: z.string().min(1),
  level: z.enum(['L1', 'L2', 'L3', 'L4']).default('L1'),
  confidence: z.number().min(0).max(1).default(0.5),
  lastRecall: z.string().default(() => new Date().toISOString()),
  recalls: z.number().int().min(0).default(0),
  evidence: z.string().default(''),
  resolved: z.boolean().default(false),
  replacedBy: z.string().nullable().default(null),
  // P0 (Sprint 13 / 2026-09-05)：validation gate + loss fraction budget 引入的 lineage 字段。
  // 向前兼容：旧 entry 没字段，zod 用 null default，新 entry 可选填。
  // lineageKey   - 合并关系链 ID；merged 操作时所有 priorEntries 必须同 lineageKey
  // supersedesKey - provenance 维度；supersede 操作时必带，匹配要被取代的 entry
  // 设计动机：openclaw `<!-- openclaw-memory-lineage:X -->` 注释的 P2 对齐版本。
  // 见 AGINT/计划-agint-dream升级三方向.md P0 段。
  lineageKey: z.string().nullable().default(null),
  supersedesKey: z.string().nullable().default(null),
  createdAt: z.string().default(() => new Date().toISOString()),
  updatedAt: z.string().default(() => new Date().toISOString()),
});

const spec = defineDomain({
  name: 'agint',
  version: 1,
  tables: { memory: { valueSchema: memorySchema } },
});

function apply(ctx) {
  let domain = null;
  let domainError = null;
  let disposed = false;

  // ctx.effect semantics: the callback runs IMMEDIATELY; its RETURN value is
  // the disposer that runs when this fiber is disposed (reload, unmount,
  // shutdown). The disposer closes the domain only if it is already open.
  ctx.effect(() => {
    return () => {
      disposed = true;
      if (domain) return domain.close();
    };
  });

  const ready = ctx.storageDomain.open(spec).then(
    (d) => {
      if (disposed) {
        // A reload disposed us before our own open settled. Close the domain
        // immediately so the replacement instance can open it (the domain
        // name is exclusive), and resolve null — never a fatal rejection.
        void d.close().catch(() => {});
        return null;
      }
      domain = d;
      return d;
    },
    (error) => {
      domainError = error;
      return null;
    },
  );

  const table = async () => {
    if (disposed) throw new Error('agint-memory: disposed');
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error('agint-memory: domain unavailable');
    return d.table('memory');
  };

  const nowIso = () => new Date().toISOString();

  // 召回命中计数（旁路文件；口径与实测依据见 lib/hits.js）。
  const hitStore = createHitStore(defaultHitsPath());
  const noteHits = async (ids) => {
    try { return await hitStore.note(ids); } catch { return 0; }
  };
  /** 把旁路命中数合并进条目的 recalls（读侧合并，不回写 memory 表）。 */
  const withHits = (entry, map) => {
    const extra = map.get(entry.id) ?? 0;
    if (!extra) return entry;
    return { ...entry, recalls: (entry.recalls ?? 0) + extra };
  };

  ctx.provide('agint.memory', {
    async read(id) {
      const t = await table();
      const rec = t.get(id);
      if (!rec) return null;
      // 与 list()/search() 同一口径：返回合并后的 recalls（见 lib/hits.js）。
      const map = await hitStore.snapshot();
      return withHits({ id, ...rec }, map);
    },

    async list(filter = {}) {
      const t = await table();
      const map = await hitStore.snapshot();
      const out = [];
      for (const [id, rec] of t.entries()) {
        if (filter.type && rec.type !== filter.type) continue;
        if (filter.level && rec.level !== filter.level) continue;
        out.push(withHits({ id, ...rec }, map));
      }
      return out;
    },

    async search(query, opts = {}) {
      const q = String(query ?? '').toLowerCase().trim();
      const t = await table();
      const out = [];
      for (const [id, rec] of t.entries()) {
        if (q && !(rec.content.toLowerCase().includes(q) || rec.evidence.toLowerCase().includes(q))) continue;
        if (opts.type && rec.type !== opts.type) continue;
        out.push({ id, ...rec, _eff: effectiveConfidence(rec) });
      }
      out.sort((a, b) => b._eff - a._eff);
      const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20;
      const found = out.slice(0, limit).map(({ _eff, ...rec }) => rec);
      // countHits：只有模型面向的检索才计数（口径见 lib/hits.js）。
      if (opts.countHits === true && found.length > 0) {
        await noteHits(found.map((r) => r.id));
      }
      const map = await hitStore.snapshot();
      return found.map((rec) => withHits(rec, map));
    },

    async write(input) {
      const t = await table();
      const now = nowIso();
      const existing = input.id ? t.get(input.id) : undefined;
      // ── 内容去重（2026-12-16）───────────────────────────────────────────
      // 病：memory 表无上限、无内容去重 ⇒ 同一句话被反复写入就多一行，
      // 而 decay 只按 level/置信度清，不认「重复」。这是记忆库只增不减的一半原因。
      //
      // 判据：**同 type + 同 content + 未 resolved**。三条边界（2026-12-16 明确）：
      //   ① 显式带 id 的调用是更新路径，不参与去重（调用方指定了要改哪一条）；
      //   ② `input.level` 被忽略：去重认的是「同一条事实」，等级是衰减扫描的产物，
      //      写侧改等级应由 decay 负责（不在这里覆盖）；
      //   ③ `input.resolved === true` 不走去重：那是状态变更，不是同一事实的复述；
      //   ④ 写回用**表键**（dup[0]）而不是行内 id —— 存量里可能存在 id ≠ 表键的记录，
      //      用行内 id 写回会凭空多出一行、旧行原样留着（等于没去重）。
      // lineageKey / supersedesKey 沿用原行 —— 同内容同类型就是同一条事实。
      if (!input.id && input.resolved !== true
        && typeof input.content === 'string' && input.content.trim() !== '') {
        const dup = [...t.entries()].find(([, rec]) =>
          rec?.resolved !== true && rec?.type === input.type && rec?.content === input.content);
        if (dup) {
          const [rowKey, rec] = dup;
          const extra = typeof input.evidence === 'string' ? input.evidence : '';
          const evidence = extra && !String(rec.evidence ?? '').includes(extra)
            ? (rec.evidence ? `${rec.evidence}；${extra}` : extra)
            : rec.evidence;
          const merged = memorySchema.parse({
            ...rec,
            confidence: Math.max(rec.confidence ?? 0, Number(input.confidence ?? 0) || 0),
            evidence,
            updatedAt: now,
          });
          await t.put(rowKey, merged);
          return { ...merged, deduped: true };
        }
      }
      const entry = memorySchema.parse({
        id: input.id ?? randomId(),
        type: input.type,
        content: input.content,
        level: input.level ?? existing?.level ?? 'L1',
        confidence: input.confidence ?? existing?.confidence ?? 0.5,
        lastRecall: existing ? existing.lastRecall : now,
        recalls: existing ? existing.recalls : 0,
        evidence: input.evidence ?? existing?.evidence ?? '',
        resolved: input.resolved ?? existing?.resolved ?? false,
        replacedBy: input.replacedBy ?? existing?.replacedBy ?? null,
        // P0：lineage 字段；新写入可显式带，未带从 existing 继承。
        lineageKey: input.lineageKey ?? existing?.lineageKey ?? null,
        supersedesKey: input.supersedesKey ?? existing?.supersedesKey ?? null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      await t.put(entry.id, entry);
      return { ...entry };
    },

    async recall(id) {
      const t = await table();
      const rec = t.get(id);
      if (!rec) return null;
      const updated = { ...rec, recalls: rec.recalls + 1, lastRecall: nowIso(), updatedAt: nowIso() };
      await t.put(id, updated);
      return { ...updated };
    },

    /**
     * 记一次「被模型检索命中」。走旁路计数，不写 memory 表
     * （单行写实测 ~700ms，依据见 lib/hits.js）。
     */
    async noteHits(ids) {
      return noteHits(ids);
    },

    /** 命中计数快照：{ id: 次数 }。 */
    async hitCounts() {
      const map = await hitStore.snapshot();
      return Object.fromEntries(map);
    },

    async remove(id) {
      const t = await table();
      const rec = t.get(id);
      if (rec) await t.delete(id);
      return Boolean(rec);
    },

    async decayScanRun(opts = {}) {
      const t = await table();
      const rows = [...t.entries()];
      const scan = decayScan(rows);
      // 0 动作自解释：把「池子最老几天 / 离下一次降级还差几天」并入 report。
      // 天数口径只来自 decay.js 的 scanHorizon；此处不重算，避免第二套基线。
      const report = { ...scan.report, ...scanHorizon(rows) };
      const applied = [];
      if (opts.apply) {
        const now = nowIso();
        for (const a of scan.actions) {
          if (a.action === 'downgrade') {
            const rec = t.get(a.id);
            if (rec) {
              await t.put(a.id, { ...rec, level: a.to, updatedAt: now });
              applied.push(a);
            }
          } else if (a.action === 'clear') {
            if (await t.delete(a.id)) applied.push(a);
          }
        }
      }
      return { actions: scan.actions, report, applied };
    },

    async stats() {
      const t = await table();
      const byType = {};
      const byLevel = {};
      let total = 0;
      let confidenceSum = 0;
      for (const [, rec] of t.entries()) {
        total += 1;
        byType[rec.type] = (byType[rec.type] ?? 0) + 1;
        byLevel[rec.level] = (byLevel[rec.level] ?? 0) + 1;
        confidenceSum += rec.confidence ?? 0;
      }
      const hitMap = await hitStore.snapshot();
      let hitTotal = 0;
      for (const n of hitMap.values()) hitTotal += n;
      return {
        total,
        byType,
        byLevel,
        avgConfidence: total ? confidenceSum / total : 0,
        hits: { entries: hitMap.size, total: hitTotal },
      };
    },
  });

  // ── C5: 订阅 input.signal.* 自动沉淀记忆 ──────────────────────────────
  void ready.then(async (d) => {
    if (disposed || !d) return;
    try {
      let subscribe = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.subscribe') : null;
      if (typeof subscribe !== 'function') {
        const ns = ctx.get('agint.eventBus');
        if (ns && typeof ns.subscribe === 'function') subscribe = ns.subscribe;
      }
      if (typeof subscribe !== 'function') return; // 软降级

      const unsubscribe = subscribe(
        {
          subscriber: 'agint-memory',
          topics: [
            'input.signal.external.repo-diff',
            'input.signal.self-observation.tool-anomaly',
            'input.signal.self-observation.rule-hotspot',
            'input.signal.self-observation.metric-regression',
            'input.signal.self-observation.compress-loss',
            'input.signal.self-observation.session-integrity',
            'input.signal.adversarial.counterfactual-result',
            'input.signal.adversarial.curriculum-result',
            'input.signal.adversarial.boundary-divergence',
          ],
          mode: 'async',
        },
        async (envelope) => {
          const p = envelope?.payload ?? {};
          const topic = envelope?.topic || '';
          try {
            let content = '';
            let confidence = 0.6;

            if (topic === 'input.signal.external.repo-diff') {
              if (!p.repoId || !p.newHead) return;
              content = `仓库 ${p.repoLabel || p.repoId} 更新: ${p.oldHead} → ${p.newHead}` +
                (p.newCommitCount ? ` (+${p.newCommitCount} commits)` : '') +
                `\n最新: ${p.latestCommit || '(无 message)'}`;
              confidence = 0.7;
            } else if (topic === 'input.signal.self-observation.tool-anomaly') {
              content = `工具异常: ${p.note || JSON.stringify(p)}`;
              confidence = 0.8;
            } else if (topic === 'input.signal.self-observation.rule-hotspot') {
              content = `规则拒绝: ${p.note || JSON.stringify(p)}`;
              confidence = 0.7;
            } else if (topic === 'input.signal.self-observation.metric-regression') {
              content = `指标退化: ${p.note || JSON.stringify(p)}`;
              confidence = 0.6;
            } else if (topic === 'input.signal.self-observation.compress-loss') {
              content = `压缩护栏异常: ${p.status || ''} ${p.note || ''}`;
              confidence = 0.9;
            } else if (topic === 'input.signal.self-observation.session-integrity') {
              content = `会话完整性异常: ${p.note || JSON.stringify(p)}`;
              confidence = 0.7;
            } else {
              return;
            }

            await write({
              type: 'pattern',
              content,
              confidence,
              evidence: `signalId=${envelope?.signalId || '?'}; topic=${topic}`,
              level: 'L1',
            });
          } catch { /* 写入失败不阻塞总线 */ }
        },
      );
      ctx.effect(() => () => { try { unsubscribe(); } catch {} });
    } catch { /* 订阅初始化失败不崩 */ }
  });
}

function randomId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export { Config, apply, inject, name };
