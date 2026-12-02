/**
 * agint-budget-prior / audit.js
 *
 * 决策审计（设计 §6.4）：按天切分、仅追加、不改写。
 *
 * ⚠️ 本模块**不做删除**。`retentionDays` 只用于统计窗口，不用于清理 ——
 * 「不可篡改的审计」与「自动删旧审计」是互相矛盾的，同时存在等于审计可被
 * 时间冲刷掉。要清理必须人来删文件。
 */
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ALL_REASONS, DAY_MS } from './constants.js';

/** 本地日期 YYYY-MM-DD（按机器时区切分，与人工查日志的习惯一致）。 */
export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class AuditWriter {
  /**
   * @param {string} root 先验库根（$DSH_HOME/budget-prior）
   */
  constructor(root) {
    this.dir = join(root, 'audit');
    this.queue = Promise.resolve();
    this.written = 0;
    this.failed = 0;
    this.lastError = null;
  }

  pathFor(ts) {
    return join(this.dir, `${dayKey(ts)}.jsonl`);
  }

  /**
   * 追加一条。绝不抛 —— 审计失败只影响审计（设计 §4.3：仅丢审计，不影响主流程）。
   * @param {object} record
   * @returns {Promise<boolean>}
   */
  async write(record) {
    const run = async () => {
      try {
        await mkdir(this.dir, { recursive: true });
        await appendFile(this.pathFor(record.ts ?? Date.now()), `${JSON.stringify(record)}\n`, 'utf8');
        this.written += 1;
        return true;
      } catch (err) {
        this.failed += 1;
        this.lastError = err?.message ?? String(err);
        return false;
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => false);
    return p;
  }

  /** 当天文件路径（工具/报告用）。 */
  todayPath() {
    return this.pathFor(Date.now());
  }

  /** 最近的审计文件，新→旧。 */
  async files() {
    let names = [];
    try { names = await readdir(this.dir); } catch { return []; }
    return names.filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().reverse();
  }

  /**
   * 读最近若干条（跨天，新→旧后取前 limit 条，再按时间正序返回）。
   * @param {{limit?: number, since?: number}} [opts]
   */
  async tail({ limit = 50, since = 0 } = {}) {
    const files = await this.files();
    const out = [];
    for (const name of files) {
      let text = '';
      try { text = await readFile(join(this.dir, name), 'utf8'); } catch { continue; }
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const rec = JSON.parse(line);
          if (since && (rec.ts ?? 0) < since) continue;
          out.push(rec);
        } catch { /* 半截行（进程被杀）跳过，不因此中断 */ }
        if (out.length >= limit) return out.reverse();
      }
    }
    return out.reverse();
  }

  /**
   * 汇总指标（设计 §11.1 的五项 + 分层命中分布）。
   * @param {{sinceDays?: number, now?: number}} [opts]
   */
  async stats({ sinceDays = 7, now = Date.now() } = {}) {
    const since = now - Math.max(1, sinceDays) * DAY_MS;
    const files = await this.files();
    const byLevel = { L0: 0, L1: 0, L2: 0, L3: 0 };
    const byReason = Object.fromEntries(ALL_REASONS.map((r) => [r, 0]));
    let total = 0;
    let applied = 0;
    let downgrades = 0;
    let upgrades = 0;
    let blocked = 0;
    let confidenceSum = 0;
    let confidenceN = 0;

    for (const name of files) {
      let text = '';
      try { text = await readFile(join(this.dir, name), 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if ((rec.ts ?? 0) < since) continue;
        total += 1;
        byLevel[rec.matchedLevel] = (byLevel[rec.matchedLevel] ?? 0) + 1;
        byReason[rec.reason] = (byReason[rec.reason] ?? 0) + 1;
        if (rec.applied) applied += 1;
        if (rec.reason === 'prior_downgrade') downgrades += 1;
        if (rec.reason === 'prior_upgrade') upgrades += 1;
        if (rec.reason === 'safety_gate_blocked') blocked += 1;
        const c = rec.priorSnapshot?.confidence;
        if (typeof c === 'number') { confidenceSum += c; confidenceN += 1; }
      }
    }

    const rate = (n) => (total > 0 ? n / total : null);
    return {
      sinceDays,
      total,
      applied,
      byLevel,
      byReason,
      /** 兜底命中率：L0 占比。>40% 说明先验没积累起来。 */
      fallbackHitRate: rate(byLevel.L0 ?? 0),
      /** 非兜底命中率（G3：≥60% 才算先验生效）。 */
      priorHitRate: total > 0 ? (total - (byLevel.L0 ?? 0)) / total : null,
      downgradeShare: rate(downgrades),
      upgradeShare: rate(upgrades),
      safetyGateBlocked: blocked,
      avgConfidence: confidenceN > 0 ? confidenceSum / confidenceN : null,
      unattributedReasons: Object.entries(byReason).filter(([r, n]) => n > 0 && !ALL_REASONS.includes(r)).map(([r]) => r),
    };
  }
}
