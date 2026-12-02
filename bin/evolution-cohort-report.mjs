#!/usr/bin/env node
/**
 * bin/evolution-cohort-report.mjs —— 闭环连续验证的**轮次口径**汇总（2026-12-01）
 *
 * ## 为什么需要它
 *
 * 路线图把 `evolution.cycle.summary` 当 L1/L2 的唯一分母，但直接按「事件条数」当分母
 * 有三个已证实的缺陷（见 `AGINT-闭环连续验证4周汇总-20261201.md`）：
 *
 *   ① **成功路径不发 summary** —— 修在 driver v0.11.1；历史段仍缺，只能按「有 commit
 *      无 summary」补，本脚本**不猜**：缺就报缺。
 *   ② **重试放大** —— 2026-11-17 一次 6.69h 的运行事故被 ~10min 一次的 cron 记成
 *      33 条失败。按事件数算，同一次事故贡献 33 个负样本；按**事件段**算只贡献 1 个。
 *   ③ **双存储** —— single（`agint_event_bus.json`）与 per-record（`events/<uuid>.json`）
 *      各有对方没有的记录（实测 union 46,574 > single 42,871 > per 21,742，
 *      且 summary 的条数 single 50 / per 14 / union 51）。只读一处必漏。
 *
 * ⇒ 本脚本给出两种口径并排：`per-event`（旧口径，可与历史报告对比）与
 *   `per-episode`（去重口径，用于判达标）。
 *
 * ## 纪律
 *
 * - **只读**：不写任何存储。
 * - **空数据不写 0**：某周无事件就写「无事件」，指标无样本就写「无数据 + 原因」。
 *   0% 与「没测过」在报告里长得一样、意思相反（沿用 growth-report.mjs 的纪律）。
 * - **不替 driver 判定**：成功/失败只看 `payload.lastError` 是否为空。
 *   ⚠️ v0.11.1 前的历史事件里 lastError 是**进程粘性值**（一次历史失败会污染之后
 *   所有轮次），所以历史段的 per-event 成功率只能当**下界**读 —— 报告里显式标注。
 *
 * ## 用法
 *
 *   node bin/evolution-cohort-report.mjs                 # 默认读 DSH_HOME 下双存储
 *   node bin/evolution-cohort-report.mjs --json          # 机读
 *   node bin/evolution-cohort-report.mjs --since 2026-10-27 --episode-gap 1800
 *
 * 退出码：0 正常出报告 / 2 数据源不可用（不判绿也不判红）
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  collectEvents,
  collectRecordDir,
  mergeEvents,
  busStoragePath,
  recordDirPath,
} from './check-event-trigger-lag.mjs';

export const SUMMARY_TOPIC = 'evolution.cycle.summary';
export const TOPIC_PROPOSED = 'evolution.proposed';
export const TOPIC_MUT_PROPOSED = 'evolution.mutation.proposed';
export const TOPIC_MUT_COMMITTED = 'evolution.mutation.committed';
export const TOPIC_MUT_REJECTED = 'evolution.mutation.rejected';
export const TOPIC_MUT_ROLLEDBACK = 'evolution.mutation.rolledback';
export const DEFAULT_EPISODE_GAP_SEC = 1800;
// 为什么是 1800 而不是 600：生产实测 evolution 重试的相邻间隔中位数是 **601.3s**
// （2026-11-17 的 33 条：min 10s / median 601s / max 8894s），正好卡在 600 边界上。
// 用 600 当阈值等于「几乎不合并」—— 同一场事故照样被记成 33 个负样本，去重等于没做。
// 取 cron 节奏（10min）的 3 倍作抖动容差，并把 600/1800/3600 三档的段数一起打出来
// （见 renderMarkdown 的口径敏感性），让读者自己看结论是否随阈值翻转。

const DAY_MS = 86_400_000;

/**
 * 闸门命中口径（从 `cycle.summary.failures` 的**原文**里数）。
 *
 * 为什么只能数原文：driver 不为此发事件（`check-wiring` 会把「有人发、没人订」判成
 * NO_SUBSCRIBER 硬缺口，见 driver/lib/index.js 的 partialScope 注释），闸门拒绝只落
 * 在 summary.failures 数组里。所以要回答路线图那句「实体存在性门 N=3」到底咬过几次，
 * 只能扫这里。
 *
 * ⚠️ 这些 needle 是 driver 的 reason 文案，**改文案就会归零且不报错**。
 * 故报告同时打印「未归类失败行」，文案漂移会以未归类增多的形式显形，而不是静默 0。
 */
export const GATE_PATTERNS = Object.freeze([
  { key: 'entity-gate', needle: 'fabricated entities in newText' },
  { key: 'hallucination', needle: 'oldText not found' },
  { key: 'scope-pending', needle: '已有 PENDING proposal' },
  { key: 'no-target', needle: 'no target asset resolved' },
  { key: 'validate', needle: 'validate rejected' },
]);

/** 一条 summary 的成败：只看 lastError 是否为空。空串按成功算（历史里有这种写法）。 */
export function tickOutcome(payload) {
  const v = payload?.lastError;
  const failed = v !== null && v !== undefined && String(v).trim() !== '';
  return {
    failed,
    lastError: failed ? String(v) : null,
    exitReason: payload?.exitReason ?? null,
  };
}

/**
 * 把时间序列切成「轮次段」。
 *
 * 规则：**连续失败**的 tick，若相邻间隔 ≤ gapSec，合并成同一个失败段；
 * 任何一次成功 tick 都会切断失败段（它本身就是一次独立轮次）。
 * 这样一次 6.69h 的重试风暴 → 1 个失败段，而 10 次独立的「跑了但没事可做」仍是 10 轮。
 */
export function buildEpisodes(ticks, gapSec = DEFAULT_EPISODE_GAP_SEC) {
  const gapMs = gapSec * 1000;
  const episodes = [];
  let cur = null;
  for (const t of ticks) {
    const o = tickOutcome(t.payload);
    const startsNew = !cur
      || o.failed !== cur.failed
      || (t.ts - cur.lastTs) > gapMs;
    if (startsNew) {
      cur = {
        failed: o.failed,
        startTs: t.ts,
        lastTs: t.ts,
        ticks: 1,
        reasons: o.lastError ? [o.lastError] : [],
        exitReasons: o.exitReason ? [o.exitReason] : [],
      };
      episodes.push(cur);
    } else {
      cur.lastTs = t.ts;
      cur.ticks += 1;
      if (o.lastError) cur.reasons.push(o.lastError);
      if (o.exitReason) cur.exitReasons.push(o.exitReason);
    }
  }
  return episodes;
}

/** ISO 周键（UTC），如 2026-W47。 */
export function isoWeekKey(ts) {
  const d = new Date(ts);
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7; // 周一=1 … 周日=7
  date.setUTCDate(date.getUTCDate() + 4 - day); // 移到本周周四
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date - yearStart) / DAY_MS + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** 该时刻所在 ISO 周的周一 00:00Z（用于按日历周补齐空档）。 */
export function mondayOf(ts) {
  const d = new Date(ts);
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - (day - 1));
  return date.getTime();
}

function topReasons(reasons, limit = 3) {  const c = new Map();
  for (const r of reasons) {
    const key = String(r).replace(/\s+/g, ' ').slice(0, 120);
    c.set(key, (c.get(key) ?? 0) + 1);
  }
  return [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

/** 数闸门命中：扫 summary.failures 原文，按 GATE_PATTERNS 归类；未归类的单独计数。 */
export function countGateHits(ticks) {
  const lines = (ticks ?? []).flatMap((t) => (
    Array.isArray(t?.payload?.failures) ? t.payload.failures.map(String) : []
  ));
  const hits = GATE_PATTERNS.map((g) => ({ key: g.key, count: 0 }));
  const unmatched = [];
  for (const line of lines) {
    const hit = GATE_PATTERNS.find((g) => line.includes(g.needle));
    if (hit) hits.find((h) => h.key === hit.key).count += 1;
    else unmatched.push(line);
  }
  return {
    failureLines: lines.length,
    hits,
    unmatchedCount: unmatched.length,
    // 未归类 Top：文案漂移会在这里显形（而不是让某个闸门静默归零）
    unmatchedTop: topReasons(unmatched, 3),
  };
}

/**
 * 纯函数：从合并后的全量事件算出报告。
 * 无样本的地方返回 null + reason，不返回 0。
 */
export function summarize(events, { gapSec = DEFAULT_EPISODE_GAP_SEC, sinceTs = null } = {}) {
  const all = (events ?? []).filter((e) => e && typeof e.ts === 'number');
  const inWindow = sinceTs === null ? all : all.filter((e) => e.ts >= sinceTs);
  const summaries = inWindow.filter((e) => e.topic === SUMMARY_TOPIC);
  const ticks = summaries.sort((a, b) => a.ts - b.ts);

  const episodes = buildEpisodes(ticks, gapSec);
  const failedTicks = ticks.filter((t) => tickOutcome(t.payload).failed).length;
  const okTicks = ticks.length - failedTicks;
  const failedEpisodes = episodes.filter((e) => e.failed).length;
  const okEpisodes = episodes.length - failedEpisodes;

  const rate = (num, den) => (den > 0
    ? { value: num / den, num, den, pct: Number(((num / den) * 100).toFixed(1)) }
    : { value: null, num: 0, den: 0, reason: 'NO_SAMPLES' });

  // ── 按 ISO 周（UTC）──────────────────────────────────────────────────
  const weekMap = new Map();
  for (const t of ticks) {
    const key = isoWeekKey(t.ts);
    const w = weekMap.get(key) ?? { week: key, ticks: 0, ok: 0, failed: 0, exitReasons: new Map() };
    const o = tickOutcome(t.payload);
    w.ticks += 1;
    if (o.failed) w.failed += 1; else w.ok += 1;
    if (o.exitReason) w.exitReasons.set(o.exitReason, (w.exitReasons.get(o.exitReason) ?? 0) + 1);
    weekMap.set(key, w);
  }
  // 按**日历周**补齐空档：缺事件的周必须显形为 missing，而不是从表里消失。
  // （只列有事件的周会让「最长连续成功周」把断档周当成没发生，实测会报 8 周。）
  const weeks = [];
  if (ticks.length) {
    const firstMonday = mondayOf(ticks[0].ts);
    const lastMonday = mondayOf(ticks[ticks.length - 1].ts);
    for (let ms = firstMonday; ms <= lastMonday; ms += 7 * DAY_MS) {
      const key = isoWeekKey(ms);
      const w = weekMap.get(key);
      if (!w) {
        weeks.push({ week: key, ticks: 0, ok: 0, failed: 0, missing: true, exitReasons: [] });
      } else {
        weeks.push({
          week: w.week,
          ticks: w.ticks,
          ok: w.ok,
          failed: w.failed,
          missing: false,
          exitReasons: [...w.exitReasons.entries()].sort((a, b) => b[1] - a[1]),
        });
      }
    }
  }
  // 连续成功周：空档周算断档（无事件 ≠ 成功）。
  let longestRun = 0;
  let run = 0;
  for (const w of weeks) {
    if (!w.missing && w.ok > 0) { run += 1; longestRun = Math.max(longestRun, run); } else { run = 0; }
  }

  // ── L2 提案漏斗（按 proposalId 配对）────────────────────────────────
  const ids = (topic) => inWindow
    .filter((e) => e.topic === topic)
    .map((e) => e.payload?.proposalId)
    .filter((v) => typeof v === 'string' && v !== '');
  const mutProposed = new Set(ids(TOPIC_MUT_PROPOSED));
  const mutCommitted = new Set(ids(TOPIC_MUT_COMMITTED));
  const mutRejected = new Set(ids(TOPIC_MUT_REJECTED));
  const mutRolled = new Set(ids(TOPIC_MUT_ROLLEDBACK));
  const funnel = {
    candidates: inWindow.filter((e) => e.topic === TOPIC_PROPOSED).length,
    mutationProposed: mutProposed.size,
    mutationCommitted: mutCommitted.size,
    committedWithoutProposed: [...mutCommitted].filter((id) => !mutProposed.has(id)).length,
    rejected: mutRejected.size,
    rolledback: mutRolled.size,
    // 事件层看不出「有没有仪表」：主题在代码里已实现（driver publish 点存在）但 0 触发
    // 与「压根没写」在事件里长得一样 —— 只有读代码能分辨，故此处不下结论。
    rolledbackCaveat: mutRolled.size === 0
      ? '0 触发 ≠ 没仪表：evolution.mutation.rolledback 在 driver 里有 publish 点（L1498），需读码确认'
      : null,
  };

  const firstTs = ticks.length ? ticks[0].ts : null;
  const lastTs = ticks.length ? ticks[ticks.length - 1].ts : null;

  return {
    sources: {
      totalEvents: all.length,
      windowEvents: inWindow.length,
      summaryTicks: ticks.length,
    },
    span: { firstTs, lastTs },
    perEvent: {
      denominator: ticks.length,
      ok: okTicks,
      failed: failedTicks,
      rate: rate(okTicks, ticks.length),
    },
    perEpisode: {
      gapSec,
      denominator: episodes.length,
      ok: okEpisodes,
      failed: failedEpisodes,
      rate: rate(okEpisodes, episodes.length),
      largestEpisodeTicks: episodes.reduce((m, e) => Math.max(m, e.ticks), 0),
    },
    weeks,
    weekCoverage: {
      weeksSpanned: weeks.length,
      weeksWithEvents: weeks.filter((w) => !w.missing).length,
      weeksMissing: weeks.filter((w) => w.missing).map((w) => w.week),
      weeksWithSuccess: weeks.filter((w) => !w.missing && w.ok > 0).length,
      longestConsecutiveSuccessWeeks: weeks.length ? longestRun : null,
    },
    // 口径敏感性：结论若随阈值翻转，读者必须看得见（不然就是又一把「尺子」）。
    gapSensitivity: [...new Set([600, DEFAULT_EPISODE_GAP_SEC, 3600])]
      .sort((a, b) => a - b)
      .map((g) => ({ gapSec: g, denominator: buildEpisodes(ticks, g).length })),
    funnel,
    topFailureReasons: topReasons(
      ticks.flatMap((t) => (tickOutcome(t.payload).failed ? [tickOutcome(t.payload).lastError] : [])),
    ),
    // 闸门命中：这是路线图「实体存在性门 N=3」唯一的可证伪口径（见 GATE_PATTERNS 注释）
    gates: countGateHits(ticks),
  };
}

function pctOf(rate) {
  if (!rate || rate.value === null) return `无数据（${rate?.reason ?? 'NO_SAMPLES'}）`;
  return `${rate.pct}%（${rate.num}/${rate.den}）`;
}

export function renderMarkdown(r) {
  const L = [];
  L.push('# 闭环连续验证 — 轮次口径汇总\n');
  L.push(`- 事件总数（双源合并）：${r.sources.totalEvents}`);
  L.push(`- 窗口内事件：${r.sources.windowEvents}`);
  L.push(`- \`${SUMMARY_TOPIC}\` 条数：${r.sources.summaryTicks}`);
  if (r.span.firstTs) {
    L.push(`- 时间跨度：${new Date(r.span.firstTs).toISOString()} ～ ${new Date(r.span.lastTs).toISOString()}`);
  } else {
    L.push('- 时间跨度：无数据（窗口内没有 summary 事件）');
  }
  L.push('');
  L.push('## L1 运行成功率（两种口径并排）\n');
  L.push('| 口径 | 分母 | 成功 | 失败 | 成功率 |');
  L.push('|---|---:|---:|---:|---:|');
  L.push(`| per-event（旧口径，重试会被重复计负） | ${r.perEvent.denominator} | ${r.perEvent.ok} | ${r.perEvent.failed} | ${pctOf(r.perEvent.rate)} |`);
  L.push(`| per-episode（连续失败合并，间隔 > ${r.perEpisode.gapSec}s 才断开） | ${r.perEpisode.denominator} | ${r.perEpisode.ok} | ${r.perEpisode.failed} | ${pctOf(r.perEpisode.rate)} |`);
  L.push('');
  L.push(`> 最大单段失败包含 ${r.perEpisode.largestEpisodeTicks} 个 tick —— 这就是重试放大倍数。`);
  L.push('');
  L.push('## 按 ISO 周（UTC）\n');
  L.push('| 周 | tick | 成功 | 失败 | exitReason |');
  L.push('|---|---:|---:|---:|---|');
  for (const w of r.weeks) {
    if (w.missing) {
      L.push(`| ${w.week} | 无事件 | — | — | — |`);
      continue;
    }
    const reasons = w.exitReasons.map(([k, n]) => `${k}×${n}`).join(' / ') || '—';
    L.push(`| ${w.week} | ${w.ticks} | ${w.ok} | ${w.failed} | ${reasons} |`);
  }
  if (!r.weeks.length) L.push('| 无事件 | — | — | — | — |');
  L.push('');
  L.push(`- 跨度内周数：${r.weekCoverage.weeksSpanned}`);
  L.push(`- 有事件的周：${r.weekCoverage.weeksWithEvents}`);
  L.push(`- 无事件的周：${r.weekCoverage.weeksMissing.length ? r.weekCoverage.weeksMissing.join('、') : '无'}`);
  L.push(`- 有成功轮次的周：${r.weekCoverage.weeksWithSuccess}`);
  L.push(`- 最长连续成功周：${r.weekCoverage.longestConsecutiveSuccessWeeks ?? '无数据'}（空档周算断档）`);
  L.push('');
  L.push('口径敏感性（分母 = 段数）：'
    + r.gapSensitivity.map((g) => `${g.gapSec}s → ${g.denominator}`).join(' / '));
  L.push('');
  L.push('## L2 提案漏斗\n');
  L.push(`- \`${TOPIC_PROPOSED}\` 候选：${r.funnel.candidates}`);
  L.push(`- \`${TOPIC_MUT_PROPOSED}\`：${r.funnel.mutationProposed}`);
  L.push(`- \`${TOPIC_MUT_COMMITTED}\`：${r.funnel.mutationCommitted}（无对应 proposed 的 ${r.funnel.committedWithoutProposed} 条）`);
  L.push(`- \`${TOPIC_MUT_REJECTED}\`：${r.funnel.rejected}`);
  L.push(`- \`${TOPIC_MUT_ROLLEDBACK}\`：${r.funnel.rolledback}`);
  if (r.funnel.rolledbackCaveat) L.push(`  - ⚠️ ${r.funnel.rolledbackCaveat}`);
  L.push('');
  if (r.topFailureReasons.length) {
    L.push('## 失败原因 Top\n');
    for (const [reason, n] of r.topFailureReasons) L.push(`- ×${n} ${reason}`);
    L.push('');
  }
  L.push('## 闸门命中（扫 cycle.summary.failures 原文）\n');
  L.push('| 闸门 | 命中 |');
  L.push('|---|---:|');
  for (const h of r.gates.hits) L.push(`| ${h.key} | ${h.count} |`);
  L.push('');
  L.push(`- 失败行总数：${r.gates.failureLines}`);
  L.push(`- 未归类：${r.gates.unmatchedCount}`);
  for (const [reason, n] of r.gates.unmatchedTop) L.push(`  - ×${n} ${reason}`);
  L.push('');
  L.push('> ⚠️ entity-gate=0 只说明「窗口内没有一次实体门拒绝」，不说明门不存在 ——');
  L.push('> 门有单测（smoke.mjs 的 fabricated 用例）能证明它会咬；要证明它在生产咬过 N 次，只能看这张表。');
  L.push('');
  L.push('---\n');
  L.push('⚠️ 口径边界：v0.11.1 之前的 `lastError` 是进程粘性值（一次历史失败污染之后所有轮次），');
  L.push('所以历史段的 per-event 成功率只能当下界读；per-episode 口径不受粘性影响（它只关心连续性）。');
  return `${L.join('\n')}\n`;
}

/**
 * 「闭环连续运行成功率」护栏的机器判据（路线图 · 进化健康度护栏）。
 *
 * 为什么需要它：这条护栏从 2026-10 起只写在 wiki 表格里 —— 阈值 ≥80%、「低于 → 暂停
 * evolution-cycle」，但**没有任何代码实现它**。结果是它两年只在述职文档里出现过：
 * 红了没人被通知，绿了也没人被确认，条款形同虚设。
 *
 * ⛔ 本判据**只判不执行**：输出 PASS/BLOCK 与退出码，由人或门禁调用。
 *   它不会自己去停 evolution-cycle —— 自动停闭环是不可逆影响的动作，
 *   且当前分母口径刚修（成功路径补发 + 轮次去重都要重启后生效），
 *   在样本还没攒够之前自动停机等于自断供给。
 *
 * 口径要点（每条都是踩过的）：
 *   - 分母必须用 **per-episode**（连续失败合并），不是 per-event。生产重试间隔中位数
 *     601.3s ⇒ 用 600s 阈值等于不合并，一次重试风暴会被算成 N 个负样本。
 *   - 必须要求**样本充分性**（有事件的自然周 ≥4）。否则「跑了 2 次、1 次成功」能算出 50%，
 *     也能算出 100%，全是噪声。样本不足时判 INSUFFICIENT_SAMPLE，不放行也不定罪。
 *   - rate 为 null 时判 NO_DATA，**绝不把「没测过」当成 0%**。
 */
export const CLOSURE_GATE = {
  target: 0.80,
  minWeeksWithEvents: 4,
};

export function evaluateGate(report, opts = {}) {
  const target = opts.target ?? CLOSURE_GATE.target;
  const minWeeks = opts.minWeeksWithEvents ?? CLOSURE_GATE.minWeeksWithEvents;
  const weeksSeen = report?.weekCoverage?.weeksWithEvents ?? 0;
  const rate = report?.perEpisode?.rate ?? null;
  const base = {
    target,
    minWeeksWithEvents: minWeeks,
    weeksSeen,
    epiGapSec: report?.perEpisode?.gapSec ?? null,
    perEventRate: report?.perEvent?.rate?.value ?? null,
  };

  if (!rate || typeof rate.value !== 'number') {
    return { ...base, verdict: 'NO_DATA', rate: null, reason: `无可用样本（${rate?.reason ?? 'NO_SAMPLES'}）` };
  }
  if (weeksSeen < minWeeks) {
    return {
      ...base, verdict: 'INSUFFICIENT_SAMPLE', rate: rate.value,
      reason: `有事件的自然周 ${weeksSeen} 周 < 要求 ${minWeeks} 周；成功率先不判（样本不足时的百分比是噪声）`,
    };
  }
  if (rate.value < target) {
    return {
      ...base, verdict: 'BLOCK', rate: rate.value,
      reason: `per-episode ${rate.pct}%（${rate.num}/${rate.den}）< 目标 ${Math.round(target * 1000) / 10}%`,
    };
  }
  return {
    ...base, verdict: 'PASS', rate: rate.value,
    reason: `per-episode ${rate.pct}%（${rate.num}/${rate.den}）≥ 目标 ${Math.round(target * 1000) / 10}%`,
  };
}

export function gateExitCode(gate) {
  if (!gate) return 0;
  if (gate.verdict === 'PASS') return 0;
  if (gate.verdict === 'BLOCK') return 1;
  return 2; // NO_DATA / INSUFFICIENT_SAMPLE：不可判定，既不放行也不定罪
}

export function renderGate(gate) {
  const icon = { PASS: '✅', BLOCK: '⛔', NO_DATA: '⚪', INSUFFICIENT_SAMPLE: '⏳' }[gate.verdict] ?? '?';
  const L = [];
  L.push('');
  L.push('## 闭环成功率护栏（--gate）\n');
  L.push(`${icon} **${gate.verdict}** — ${gate.reason}`);
  L.push('');
  L.push(`- 判据：per-episode ≥ ${Math.round(gate.target * 1000) / 10}%，且有事件的自然周 ≥ ${gate.minWeeksWithEvents} 周`);
  L.push(`- 实测：per-episode ${gate.rate === null ? '无数据' : `${Math.round(gate.rate * 1000) / 10}%`}（分段阈值 ${gate.epiGapSec}s）／per-event ${gate.perEventRate === null ? '无数据' : `${Math.round(gate.perEventRate * 1000) / 10}%`}`);
  L.push(`- 有事件的自然周：${gate.weeksSeen} 周`);
  L.push('- ⛔ 本判据只判不执行：BLOCK 不代表已自动停 evolution-cycle，停不停要人拍板');
  return L.join('\n');
}

export function main(argv = process.argv.slice(2)) {
  const args = { json: false, gapSec: DEFAULT_EPISODE_GAP_SEC, sinceTs: null, dataHome: null, gate: false, gateTarget: undefined, gateMinWeeks: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--episode-gap') args.gapSec = Number(argv[++i]);
    else if (a === '--since') args.sinceTs = Date.parse(argv[++i] ?? '');
    else if (a === '--data-home') args.dataHome = argv[++i];
    else if (a === '--gate') args.gate = true;
    else if (a === '--gate-target') args.gateTarget = Number(argv[++i]);
    else if (a === '--gate-min-weeks') args.gateMinWeeks = Number(argv[++i]);
  }
  if (!Number.isFinite(args.gapSec) || args.gapSec <= 0) {
    console.error('[evolution-cohort-report] --episode-gap 必须是正数（秒）');
    return 2;
  }

  const singlePath = args.dataHome
    ? `${args.dataHome}/storages/agint_event_bus.json`
    : busStoragePath();
  const dir = args.dataHome
    ? `${args.dataHome}/storages/agint_event_bus`
    : recordDirPath();

  const sources = [];
  let single = [];
  try {
    single = collectEvents(JSON.parse(readFileSync(singlePath, 'utf8')));
    sources.push({ kind: 'single', path: singlePath, count: single.length, available: true });
  } catch (e) {
    sources.push({ kind: 'single', path: singlePath, count: 0, available: false, error: e?.message ?? String(e) });
  }

  let per = { events: [], fileCount: 0, errors: 0, dir: null, available: false };
  if (dir) {
    per = collectRecordDir(dir);
    sources.push({
      kind: 'per-record', path: per.dir, count: per.events.length,
      files: per.fileCount, errors: per.errors, available: per.available,
    });
  }

  const events = mergeEvents(single, per.events);
  if (events.length === 0) {
    console.error('[evolution-cohort-report] 两个事件源都读不到事件，判据不可用（不判绿也不判红）：');
    for (const s of sources) console.error(`  ${s.kind}: ${s.path} (${s.error ?? '0 条'})`);
    return 2;
  }

  const report = summarize(events, { gapSec: args.gapSec, sinceTs: args.sinceTs });
  const gate = args.gate
    ? evaluateGate(report, { target: args.gateTarget, minWeeksWithEvents: args.gateMinWeeks })
    : null;
  const out = { generatedAt: new Date().toISOString(), sources, ...report, ...(gate ? { gate } : {}) };
  if (args.json) {
    console.log(JSON.stringify(out, null, 2));
    return gateExitCode(gate);
  }
  console.log(renderMarkdown(report));
  console.log('## 数据源\n');
  for (const s of sources) {
    const extra = s.kind === 'per-record' ? `（${s.files} 个文件，坏文件 ${s.errors}）` : '';
    console.log(`- ${s.kind}: ${s.path} → ${s.count} 条${extra}${s.available ? '' : '（不可用）'}`);
  }
  if (gate) console.log(renderGate(gate));
  return gateExitCode(gate);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
