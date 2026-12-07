/**
 * agint-diagnosis v0.6.0 — 归因引擎骨架。
 *
 * 本文件只交付 Service 接口契约 + storage domain 装配 + LIMITS 守门，
 * 算法本体（6 类根因判定 / 反事实模拟 / 聚类 / report 聚合）由后续
 * 子任务 #3-#6 实现。
 *
 * Service（FROZEN，设计稿 §2.1）：
 *   - agint.diagnosis.annotate      占位（sub-task #3）
 *   - agint.diagnosis.counterfactual 占位（sub-task #4）
 *   - agint.diagnosis.cluster        占位（sub-task #5）
 *   - agint.diagnosis.report         占位（sub-task #5）
 *
 * 设计原则（设计稿 §六）：
 *   - 简洁 > 冗余：单插件净增 ≤300 行
 *   - 安全 > 效率：归因结果只读 failure_pattern，不调用
 *     agint-quality-contract FROZEN 接口
 *   - 真实 > 讨好：占位显式抛 not implemented，绝不静默
 *   - 主动 > 被动：开 domain 时就检查 LIMITS，给出 warn 让老板提前看见
 *
 * Loader row (cordis.patch.yml 模板，本文件不挂载)：
 *   - insert:
 *       - id: agint-diagnosis
 *         name: ./plugins/agint-diagnosis/lib/index.js
 *         config: {}
 */

import {
  spec,
  checkLimit,
  packAnnotation,
  packCluster,
  packReport,
  unpackAnnotation,
  unpackCluster,
  unpackReport,
  annotationEntrySchema,
  clusterEntrySchema,
  reportEntrySchema,
} from './storage.js';
import {
  AnnotationSchema,
  ClusterSchema,
  DiagnosisReportSchema,
  RootCauseKindSchema,
  LIMITS,
} from './schema.js';
import { classify as rootCauseClassify } from './root-cause-classifier.js';
import { simulate as counterfactualSimulate } from './counterfactual-simulator.js';
import { aggregateClusters, collectFailureIdsFromAnnotations } from './cluster-aggregator.js';
import { aggregateReport } from './report-aggregator.js';
import { z } from 'zod';

// 冷启动阈值：failure_pattern 表总样本数 < 此值 → 拒绝 annotate
// 设计稿 §二.2 + §五「冷启动提示」+ 子任务 #3 / #4 交付要求
const COLD_START_MIN = 10;

// Plugin 标识 — 跟兄弟插件对齐
const name = 'agint-diagnosis';

// 硬依赖：storageDomain 必须先 mount 才能 open domain。
// 软依赖：agint.evolution（读 failure_pattern 给 annotate 用）——
// 用 ctx.get 读取，不阻塞挂载。
const inject = ['storageDomain'];

const Config = z.object({
  // report() 频率熔断上限（次/分钟）。默认 30，出厂即开；调大即可放宽（不改代码）。
  // 注意：调过 reports cap（50）后本守门就形同虚设，应与 cap 一起改。
  rate_max_per_min: z.number().int().positive().optional(),
});

function nowIso() {
  return new Date().toISOString();
}

function apply(ctx, config = {}) {
  let domain = null;
  let domainError = null;
  let disposed = false;

  // ── report() 频率熔断（2026-09-26 二修）─────────────────────────────────
  //
  // 现场：11:40:40 → 11:58:10 之间 report() 被调用 **12,605 次**（每秒 ~11 次），
  // 且 reports 表 -> 12,615 条而 cap 是 50 —— 表满守门**没有拦住**。
  // 上一轮（同日）只在 agint-self-model 内部堵了「trigger==='diagnosis-completed'」
  // 那一处再入边；但这次全部报告都是 `windowDays=7`，即
  // `aggregateCapabilityEvidence` 的 `fromDiagnosisEvent=false` 分支 —— 说明
  // **驱动来自 self-model 之外的连续调用**，堵再入边对它无效。
  //
  // 因此这里改为「与调用方无关」的守门：60s 滑动窗口内第 N 次调用直接拒绝，
  // 并在首次触发时打印调用栈前若干帧，把调用方钉死在日志里。
  // 设计权衡：reports 表上限 50/窗口，因此取 30 次/分钟——**低于 cap**，
  // 让频率熔断当第一道防线（它会抛错、带调用栈），cap 退为存储兜底。
  // 宁可误伤极端批量场景（会显式抛错、可看见），也不要再一次静默灌满存储。
  const RATE_WINDOW_MS = 60_000;
  const RATE_MAX = Number.isInteger(config?.rate_max_per_min) && config.rate_max_per_min > 0
    ? config.rate_max_per_min
    : 30;
  let _rateHits = [];
  let _rateTrips = 0;
  // 已通过守门、但尚未落盘的 report 数。cap 判据是「读内存 -> 写磁盘」，
  // 并发调用会集体读到同一个 size 从而集体放行（现场 12,615 条就是这么来的）；
  // 把在途数并进判据即闭合该窗口。
  let _reportsInFlight = 0;

  // 「表满被拒」计数（2026-12-08）。为什么必须单独计：
  //   守门拦住写入 ≠ 守门失效。这两个事实混在一起报，watchdog 就会把
  //   「表正常填满、只是没人清」误指成代码 bug。
  //   现场：reports 50/50 自 2026-12-04 起持续 4 天，每 30 分钟一条
  //   CRITICAL「守门本应已拦住新写入 ⇒ 守门失效」——而守门一次都没漏；
  //   真故障是「满了没人清 ⇒ 诊断落盘停摆」，需要的是清表/扩容，不是修守门。
  let _reportsRejected = 0;
  let _reportsRejectedAt = null;
  function noteReportsRejected() {
    _reportsRejected += 1;
    _reportsRejectedAt = nowIso();
    // 首条 + 每 50 条打一次：既不静默，也不刷屏
    if (_reportsRejected === 1 || _reportsRejected % 50 === 0) {
      console.warn(
        `[agint-diagnosis] report() 因 reports 表满被拒第 ${_reportsRejected} 次`
        + `（cap ${LIMITS.REPORTS}）—— 诊断落盘已停摆，需人工清表或扩容`,
      );
    }
  }
  /** 与调用方无关的频率熔断；超限即抛（不静默降级）。 */
  function rateGuard(where) {
    const now = Date.now();
    _rateHits = _rateHits.filter((t) => now - t < RATE_WINDOW_MS);
    _rateHits.push(now);
    if (_rateHits.length <= RATE_MAX) return;
    _rateTrips += 1;
    if (_rateTrips === 1 || _rateTrips % 100 === 0) {
      const frames = String(new Error('rate-limit').stack ?? '')
        .split('\n').slice(1, 9).join('\n');
      console.warn(
        `[agint-diagnosis] ${where} 频率熔断：${RATE_WINDOW_MS}ms 内第 ${_rateHits.length} 次`
        + `（上限 ${RATE_MAX}）被拒，累计 ${_rateTrips} 次。调用方栈：\n${frames}`,
      );
    }
    throw new Error(
      `${where} rate limited: ${_rateHits.length} calls within ${RATE_WINDOW_MS}ms (max ${RATE_MAX})`,
    );
  }

  // lifecycle：所有副作用走 ctx.effect，保证 graceful shutdown（设计稿 §八 + AGENTS.md 挂载红线）
  ctx.effect(() => () => {
    disposed = true;
    try { if (typeof _sandboxFailedUnsubscribe === 'function') _sandboxFailedUnsubscribe(); } catch { /* ignore */ }
    if (domain) return domain.close();
    return undefined;
  });

  const ready = ctx.storageDomain.open(spec).then(
    (d) => {
      if (disposed) { void d.close().catch(() => {}); return null; }
      domain = d;
      return d;
    },
    (error) => { domainError = error; return null; },
  );

  const table = async (tableName) => {
    if (disposed) throw new Error('agint-diagnosis: disposed');
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error('agint-diagnosis: domain unavailable');
    return d.table(tableName);
  };

  const t_annotations = () => table('annotations');
  const t_clusters = () => table('clusters');
  const t_reports = () => table('reports');

  // ── stats helper（smoke / 后续 dashboard 都用到）───────────────────────

  async function stats() {
    const a = await t_annotations();
    const c = await t_clusters();
    const r = await t_reports();
    // 订阅状态随取随更新：stats() 是运维唯一能问「链路通没通」的入口，
    // 不能只在 apply 期看一眼（那时 bus 可能还没 active）。
    ensureSandboxSubscription();
    return {
      annotations: a.size,
      clusters: c.size,
      reports: r.size,
      limits: LIMITS,
      reportRateGuard: { windowMs: RATE_WINDOW_MS, max: RATE_MAX, trips: _rateTrips, recent: _rateHits.length },
      // 表满被拒计数：watchdog 用它区分「守门失效」与「满了没人清」（见 noteReportsRejected）
      reportsFill: { cap: LIMITS.REPORTS, rejected: _reportsRejected, lastRejectedAt: _reportsRejectedAt },
      // sandbox.failed 自动归因链路的接通状态（state/attempts/lastError）
      sandboxSubscription: { ..._sandboxSubscription },
    };
  }

  // ── FROZEN Service 出口（设计稿 §2.1）──────────────────────────────────
  // 占位实现：所有 4 个服务都显式抛 not implemented。
  // 后续 sprint #3-#6 把算法注入到对应函数体里——不要悄悄改 Service 签名。

  /**
   * `agint.diagnosis.annotate({ failureId, trajectory }) → { rootCause, confidence, evidence }`
   * 子任务 #3 实现：6 类根因特征投票（设计稿 §二.3）。
   *
   * 流程（子任务 #3 精确范围）：
   *   1) 软依赖 `agint.evolution`（用 ctx.get，不阻塞挂载）。
   *      如未注入 → 用入参 trajectory；如已注入 → 按 failureId 从
   *      failure_pattern 表取真实步骤序列（trajectory 字段缺失时兜底）。
   *   2) cold-start 守门：failure_pattern 样本数 < COLD_START_MIN 抛错。
   *   3) 表满守门：annotations ≥ LIMITS.ANNOTATIONS 抛错（不静默）。
   *   4) 调 rootCauseClassify(trajectory) → { rootCause, confidence, evidence }。
   *   5) 写 agint_diagnosis.annotations 表（一行）。
   *   6) 返回 FROZEN 业务字段（剥 storage metadata）。
   *
   * 红线：
   *   - 不写 failure_pattern（设计稿 §二.2 / §八）。
   *   - 不调真 LLM（设计稿 §八）。
   */
  async function annotate(input) {
    // 惰性重试 sandbox.failed 订阅（挂载序陷阱：apply 期 bus 可能还没 active）。
    ensureSandboxSubscription();
    // 参数名断层修复（提案 49ac5e58 改动 1）：
    // 工具层 diagnosis_annotate 传的是 { event: {id,...}, category, notes }，
    // 旧代码只读 input.failureId ⇒ event.id 填了也读不到，必抛 failureId is required。
    // 现在两种形状都接受：优先显式 failureId，回退 event.id。
    const failureId = (input && typeof input.failureId === 'string' && input.failureId)
      || (input && input.event && typeof input.event.id === 'string' ? input.event.id : '')
      || '';
    if (!failureId) throw new Error('annotate: failureId is required（可直接传 failureId，或传 event.id）');
    // 调用方给的人工类别提示：不参与投票（分类器只吃 trajectory），但记入 evidence
    // 供审计，避免「必填却静默丢弃」（提案 49ac5e58 改动 3）。
    const categoryHint = (input && typeof input.category === 'string' && input.category)
      || (input && input.event && typeof input.event.category === 'string' ? input.event.category : '')
      || '';
    const analystNotes = (input && typeof input.notes === 'string') ? input.notes : '';

    // ── 软依赖：尝试从 agint-evolution-memory.failure_pattern 取真实 trajectory
    const evolution = ctx.get && typeof ctx.get === 'function' ? ctx.get('agint.evolution') : null;
    let patternCount = 0;
    let fetchedTrajectory = null;
    if (evolution && typeof evolution.queryFailures === 'function') {
      try {
        // 先看整表样本数（cold-start 守门用）
        const all = await evolution.queryFailures({ limit: 1000 });
        patternCount = Array.isArray(all) ? all.length : 0;
        // 按 failureId 拉一条作为 trajectory（这里允许演化：failureId 既可对应 pattern.id 也可对应 pattern 文本）
        const matched = patternCount > 0
          ? all.filter((rec) => rec && (rec.id === failureId || rec.pattern === failureId))
          : [];
        if (matched.length > 0) {
          // 把单条 failure_pattern 包装成 trajectory（设计稿「步骤序列」语义对齐：单步也是序列）
          fetchedTrajectory = matched.map((rec) => ({
            pattern: rec.pattern ?? '',
            evidence: rec.evidence ?? '',
            severity: rec.severity ?? '',
            occurrences: rec.occurrences ?? 1,
            category: rec.category ?? '',
          }));
        }
      } catch (err) {
        // 容错：兄弟 service 失败不阻断——继续用入参 trajectory
        patternCount = 0;
      }
    }

    // ── cold-start 守门（语义不变，仅把隐藏前置写进错误信息 —— 提案 49ac5e58 改动 2）
    if (patternCount < COLD_START_MIN) {
      // 把两种“进不来”的原因都写清，别只抛一句笼统的 cold-start：
      //   - failureId 在表里找不到 → 开头先报 not found（可操作：核对 id / 喂种子）
      //   - 表里有货但样本不足 → 报 cold-start，写清当前 N/10 与喂种子路径
      // 保留 "cold-start: failure_pattern 样本数 N < M" 子串，兼容既有断言正则。
      const notFoundPrefix = (patternCount > 0 && !fetchedTrajectory)
        ? `annotate: failureId "${failureId}" 未在 failure_pattern 表中找到`
          + `（已查 ${patternCount} 条，匹配 id 或 pattern 字段均失败）；`
        : '';
      throw new Error(
        notFoundPrefix
        + `cold-start: failure_pattern 样本数 ${patternCount} < ${COLD_START_MIN}，`
        + `无法可靠投票（当前 ${patternCount}/${COLD_START_MIN}）；`
        + `需先喂失败种子，用 evolution_addFailure 写入 failure_pattern 表至 ≥${COLD_START_MIN} 条后再标注`,
      );
    }

    // ── 表满守门（不静默）
    const t = await t_annotations();
    if (t.size >= LIMITS.ANNOTATIONS) {
      throw new Error(`annotations table full (cap ${LIMITS.ANNOTATIONS})`);
    }

    // ── 调算法：显式 trajectory 优先（2026-11-18 修复，提案 49ac5e58 后续）
    // 旧顺序是「failure_pattern 单行 > 入参 trajectory」⇒ 只要 failureId 命中表内，
    // 调用方给的真实失败步骤序列就被丢弃，6 类投票只看到 1 步 ⇒ 恒判 UNCERTAIN。
    // 实测对照（同一份 3 步 trajectory）：命中表内 → UNCERTAIN(conf=0)；
    // 不命中表内 → TOOL_GAP(conf=1)。
    // 现在：显式 trajectory > failure_pattern 单行兜底 > 空数组。
    const explicitTrajectory = Array.isArray(input && input.trajectory) ? input.trajectory : null;
    const hasExplicit = Boolean(explicitTrajectory && explicitTrajectory.length > 0);
    const hasFetched = Boolean(fetchedTrajectory && fetchedTrajectory.length > 0);
    const trajectory = hasExplicit ? explicitTrajectory : (hasFetched ? fetchedTrajectory : []);
    const trajectorySource = hasExplicit ? 'explicit' : (hasFetched ? 'failure_pattern' : 'empty');

    const result = rootCauseClassify(trajectory);

    // ── 写 agint_diagnosis.annotations 表
    const evidenceStr = JSON.stringify({
      matchedFeatures: result.evidence.matchedFeatures,
      scores: result.evidence.scores,
      tied: result.evidence.tied ?? null,
      note: result.evidence.note ?? null,
      // 审计用：调用方的人工类别提示 + 备注。不参与投票，仅留痕（提案 49ac5e58 改动 3）。
      hintCategory: categoryHint || null,
      analystNotes: analystNotes || null,
      // 投票证据来源：explicit = 调用方给的步骤序列；failure_pattern = 单行兜底；
      // empty = 无证据（此时判 UNCERTAIN 是诚实结果，不是失灵）。
      trajectorySource,
      trajectorySteps: Array.isArray(trajectory) ? trajectory.length : 0,
    });
    const business = {
      failureId,
      rootCause: result.rootCause,
      confidence: result.confidence,
      evidence: evidenceStr,
    };
    const entry = packAnnotation(business);
    await t.put(entry.id, entry);

    return unpackAnnotation(entry);
  }

  /**
   * `agint.diagnosis.counterfactual({ failureId, modifiedStrategy })
   *   → { successRate, divergentSteps }`
   * 子任务 #4 实现：反事实模拟（确定性重放，不调真 LLM）。
   *
   * 流程（任务描述 §2 精确范围）：
   *   1) 软依赖 `agint.evolution`（用 ctx.get，不阻塞挂载）。
   *      通过 evolution.queryFailures({ limit: 1000 }) 拉整 failure_pattern 表。
   *   2) cold-start 守门：failure_pattern 样本数 < COLD_START_MIN 抛错
   *      （复用 #3 COLD_START_MIN=10，基于 failure_pattern 表，与 #3 annotate 一致）。
   *   3) 按 failureId 找 entry；找不到 → 抛 failureId not found。
   *   4) 调 counterfactualSimulator.simulate({ failureId, modifiedStrategy,
   *      trajectory, evolution, memory }) → { successRate, divergentSteps }。
   *   5) 返回 FROZEN 业务字段（不写任何 agint_diagnosis 表，纯计算型接口）。
   *
   * 红线（设计稿 §八 + 任务描述）：
   *   - 不调真 LLM（确定性 perturb + classifier 重判）。
   *   - 不写 annotations / clusters / reports 任一表（counterfactual 无副作用）。
   *   - 不写 failure_pattern（设计稿 §八 红线）。
   */
  async function counterfactual(input) {
    const failureId = input && typeof input.failureId === 'string' ? input.failureId : '';
    if (!failureId) throw new Error('counterfactual: failureId is required');

    const modifiedStrategy = input && typeof input.modifiedStrategy === 'string'
      ? input.modifiedStrategy
      : '';

    const evolution = ctx.get && typeof ctx.get === 'function' ? ctx.get('agint.evolution') : null;
    if (!evolution || typeof evolution.queryFailures !== 'function') {
      throw new Error('counterfactual: agint.evolution service 不可用（queryFailures 缺失）');
    }

    const memory = ctx.get && typeof ctx.get === 'function' ? ctx.get('agint.memory') : null;

    const trajectory = input && Array.isArray(input.trajectory) ? input.trajectory : null;

    return counterfactualSimulate({
      failureId,
      modifiedStrategy,
      trajectory,
      evolution,
      memory,
    });
  }

  /**
   * `agint.diagnosis.cluster({ failureIds }) → Cluster[]`
   * 子任务 #5：substring 聚类（复用 evolution-memory.queryFailures）。
   * 软依赖 evolution；表满抛错（不静默）；只写 clusters 表；不写 failure_pattern。
   */
  async function cluster(input) {
    const failureIds = Array.isArray(input && input.failureIds) ? input.failureIds : null;
    const maxClusters = (input && typeof input.maxClusters === 'number') ? input.maxClusters : LIMITS.CLUSTERS;
    const evolution = ctx.get && typeof ctx.get === 'function' ? ctx.get('agint.evolution') : null;
    if (!evolution || typeof evolution.queryFailures !== 'function') {
      throw new Error('cluster: agint.evolution service 不可用（queryFailures 缺失）');
    }

    let allFailures;
    try { allFailures = await evolution.queryFailures({ limit: 1000 }); }
    catch (err) { throw new Error(`cluster: queryFailures 失败：${err && err.message ? err.message : String(err)}`); }
    if (!Array.isArray(allFailures)) allFailures = [];

    let candidates;
    if (failureIds && failureIds.length > 0) {
      const idSet = new Set(failureIds.filter((x) => typeof x === 'string' && x.length > 0));
      candidates = allFailures.filter((rec) => rec && idSet.has(rec.id));
    } else {
      const annoIds = await collectFailureIdsFromAnnotations(await t_annotations());
      candidates = allFailures.filter((rec) => rec && annoIds.has(rec.id));
    }

    const t = await t_clusters();
    const existingCount = t.size;
    if (existingCount >= LIMITS.CLUSTERS) {
      throw new Error(`clusters table full (cap ${LIMITS.CLUSTERS})`);
    }

    const clusters = await aggregateClusters({ failurePatterns: candidates, evolution, maxClusters });
    const available = LIMITS.CLUSTERS - existingCount;
    if (clusters.length > available) {
      throw new Error(`clusters table full (cap ${LIMITS.CLUSTERS})`);
    }

    const written = [];
    for (const c of clusters) {
      const entry = packCluster(c);
      await t.put(entry.id, entry);
      written.push(unpackCluster(entry));
    }
    return written;
  }

  /**
   * `agint.diagnosis.report({ windowDays }) → DiagnosisReport`
   * 子任务 #5：window-based 聚合 + 写 reports 表 + 写 wiki/memory 钩子（容错）。
   * 软依赖 evolution（必填）/ wiki / memory；表满抛错；不写 failure_pattern。
   */
  async function report(input) {
    // 与调用方无关的频率熔断：任何来源 60s 内超限即拒（见 apply() 内的说明）。
    rateGuard('agint.diagnosis.report');
    // 惰性重试 sandbox.failed 订阅（挂载序陷阱：apply 期 bus 可能还没 active）。
    ensureSandboxSubscription();
    const windowDays = (input && typeof input.windowDays === 'number') ? input.windowDays : 7;
    const maxClusters = (input && typeof input.maxClusters === 'number') ? input.maxClusters : LIMITS.CLUSTERS;
    const evolution = ctx.get && typeof ctx.get === 'function' ? ctx.get('agint.evolution') : null;
    const wiki = ctx.get && typeof ctx.get === 'function' ? ctx.get('agint.wiki') : null;
    const memory = ctx.get && typeof ctx.get === 'function' ? ctx.get('agint.memory') : null;

    const tr = await t_reports();
    if (tr.size + _reportsInFlight >= LIMITS.REPORTS) {
      noteReportsRejected();
      throw new Error(`reports table full (cap ${LIMITS.REPORTS})`);
    }

    const ta = await t_annotations();
    const annotations = [];
    for (const [, entry] of ta.entries()) annotations.push(entry);

    const reportData = await aggregateReport({ annotations, evolution, windowDays, maxClusters });
    const entry = packReport(reportData);

    // 2026-10-05（老板裁定A+C 组合）：空壳报告守门——无annotation 时**不落 reports 行**。
    //
    // 背景（生产取证）：reports 表47/50（94%），但 47/47 条的annotationCount=0 且
    // clusterCount=0、rootCauseDistribution 七键全 0 ⇒ 100% 无信息量空壳。
    // 根因不在本插件：annotations表恒 0 行，因为 annotate() 要failure_pattern
    // 样本 ≥ COLD_START_MIN(=10) 才放行（lib/index.js COLD_START_MIN，设计稿 §二.2
    // 的冷启动守门，**有意设计，不改**）而生产表只有 8 条 ⇒ 差 2 条。
    //
    // 为什么挡在这里而不是聚合前：aggregateReport 要读 evolution 做统计，
    // 先聚合再判能拿到真实 annotationCount；返回结构与事件发布路径**完全不变**，
    // 只把「本来要写进磁盘的空壳」掐掉。
    //
    // 语义变化（须与老板确认过的 C 项对齐）：无原料时 report() **不再写表、不发
    // diagnosis.completed 事件**，直接返回未落盘的 report。冷启动期
    // 「没有诊断产物」改由 stats() 与本返回值体现，不再在表里堆垃圾行。
    if ((reportData.annotationCount || 0) === 0) {
      const skipped = {
        ...unpackReport(entry),
        skipped: true,
        skipReason: 'no-annotations',
        skipDetail: `annotations 表 0 行（failure_pattern 样本不足 COLD_START_MIN=${COLD_START_MIN}，冷启动守门），本轮不落 reports 行`,
      };
      if (!disposed) {
        console.warn(
          `[agint-diagnosis] report()跳过落盘：annotations=0（空壳报告守门）。` +
          `windowDays=${windowDays}；样本恢复后自动恢复正常落盘。`,
        );
      }
      return skipped;
    }

    _reportsInFlight += 1;
    try {
      if (tr.size + _reportsInFlight > LIMITS.REPORTS) {
        noteReportsRejected();
        throw new Error(`reports table full (cap ${LIMITS.REPORTS})`);
      }
      await tr.put(entry.id, entry);
    } finally {
      _reportsInFlight -= 1;
    }

    // 副作用：写 wiki + memory 钩子（容错——失败不阻断 report 返回）
    const dateStr = (reportData.generatedAt || nowIso()).slice(0, 10);
    const wikiPath = `AGINT/diagnosis-report-${dateStr}.md`;
    const dist = reportData.rootCauseDistribution || {};
    const distLines = Object.entries(dist).sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `- **${k}**: ${v}`).join('\n');
    const markdown = [
      `# Diagnosis Report — ${dateStr}`,
      '',
      `- windowDays: ${reportData.windowDays}`,
      `- generatedAt: ${reportData.generatedAt}`,
      `- annotationCount: ${reportData.annotationCount}`,
      `- clusterCount: ${reportData.clusterCount}`,
      '',
      '## rootCauseDistribution',
      '',
      distLines,
      '',
      '_来源：agint-diagnosis.report — 子任务 #5 落地（不调真 LLM）_',
    ].join('\n');

    if (wiki && typeof wiki.write === 'function') {
      try { await wiki.write(wikiPath, markdown); }
      catch (err) { console.warn(`[agint-diagnosis] wiki.write 失败：${err && err.message ? err.message : String(err)}`); }
    }
    if (memory && typeof memory.write === 'function') {
      const total = reportData.annotationCount || 0;
      const sorted = Object.entries(dist).sort((a, b) => b[1] - a[1]);
      const topName = sorted[0] ? sorted[0][0] : 'UNCERTAIN';
      const topCount = sorted[0] ? sorted[0][1] : 0;
      const summary = `Sprint 7 diagnosis report windowDays=${reportData.windowDays} annotations=${total} top=${topName}=${topCount}`;
      try {
        await memory.write({
          type: 'pattern',
          content: summary,
          level: 'L1',
          confidence: 0.5,
          evidence: `report ${entry.id} generatedAt=${reportData.generatedAt}`,
        });
      } catch (err) { console.warn(`[agint-diagnosis] memory.write 失败：${err && err.message ? err.message : String(err)}`); }
    }

    // ── Sprint 12 / A6 — T1 影子期：publish diagnosis.completed ────────────
    // 红线（AGENTS.md / A6）：
    //   - 单 service 接口 ctx.get('agint.eventBus.publish')（不用伞键）
    //   - 软降级：bus 不可用静默；不阻断 unpackReport 返回
    //   - report 主路径完整保留（unpackReport 在 publish 之后调用，确保业务流不切）
    // payload schema：plugins/agint-diagnosis/schemas/diagnosis-completed.schema.yaml v1
    const p = (typeof ctx.get === 'function') ? ctx.get('agint.eventBus.publish') : null;
    if (typeof p === 'function') {
      try {
        await p({
          topic: 'diagnosis.completed',
          version: 1,
          source: 'agint-diagnosis',
          payload: {
            reportId: entry.id,
            targetIds: Array.isArray(reportData.targetIds) ? reportData.targetIds : [],
            rootCauseDistribution: reportData.rootCauseDistribution || {},
            clusterCount: reportData.clusterCount ?? 0,
            evaluatedAt: reportData.generatedAt || nowIso(),
          },
        });
      } catch (e) {
        if (!disposed) console.error('[agint-diagnosis] publish failed:', e?.message ?? e);
      }
    }

    return unpackReport(entry);
  }

  // ── Sprint 12 / A3 — T1 影子期：async 订阅 sandbox.failed → analyzeFailedSmoke ──
  // 不进入 FROZEN Service 列表；软依赖 eventBus，subscribe 失败 log 不抛。
  // 输出写到 agint_diagnosis.annotations 表（与 annotate 一致路径）。
  //
  // ⚠️ 挂载序陷阱（2026-11-18 实测取证，提案 c9bc75f8 后续缺陷）：
  //   本插件 mountOrder=20，agint-event-bus mountOrder=50 ⇒ **本插件先 apply**。
  //   而 `ctx.get('agint.eventBus.subscribe')` 在提供方 fiber 尚未 active 时返回
  //   **undefined**（cordis ServiceContext.get 的 strict 语义：提供方 fiber 未 active ⇒ 取不到）。
  //   旧写法 `if (subscribe && typeof subscribe === 'function')` 于是**静默跳过订阅**，
  //   连一行日志都没有 —— 表现是「sandbox.failed 链路整条零流量」，查起来极难。
  //   实测反证：同一插件在**运行时**取 `agint.eventBus.publish` 是拿得到的
  //   （diagnosis.completed 有 16 条真实发布记录，source=agint-diagnosis），
  //   说明 bus 本身健康，问题只在**取服务的时机**。
  //
  // 修法（老板 2026-11-18 拍板 B）：订阅改成**惰性 + 可重试 + 失败显式告警**：
  //   ① 不在 apply 期一次性 subscribe，改为「首次需要时」+「每次 report/annotate 时重试」；
  //   ② 取不到服务时**显式记状态**（stats().sandboxSubscription），不再无声消失；
  //   ③ 订阅成功后把状态改写成 active，让「链路是否接通」在数据层可见。
  let _sandboxFailedUnsubscribe = null;
  /** sandbox.failed 订阅状态（进 stats()，让「链路是否接通」可观测）。 */
  const _sandboxSubscription = {
    state: 'pending', // pending（还没接上）| active（已订阅）| failed（订阅抛错）
    attempts: 0,
    lastError: null,
    lastAttemptAt: null,
    subscribedAt: null,
  };

  /**
   * 尝试订阅 sandbox.failed。幂等：已订阅直接返回 true。
   * @returns {boolean} 本次调用后是否处于已订阅状态。
   */
  function ensureSandboxSubscription() {
    if (_sandboxFailedUnsubscribe) return true;
    if (disposed) return false;
    _sandboxSubscription.attempts += 1;
    _sandboxSubscription.lastAttemptAt = new Date().toISOString();
    let subscribe = null;
    try {
      subscribe = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.subscribe') : null;
    } catch (err) {
      _sandboxSubscription.state = 'failed';
      _sandboxSubscription.lastError = err?.message ?? String(err);
      if (!disposed) {
        console.error('[agint-diagnosis] 取 agint.eventBus.subscribe 失败:', _sandboxSubscription.lastError);
      }
      return false;
    }
    if (typeof subscribe !== 'function') {
      // 关键：取不到**必须留痕**。旧代码在这里直接跳过 ⇒ 整条链路静默零流量。
      _sandboxSubscription.state = 'pending';
      _sandboxSubscription.lastError =
        'agint.eventBus.subscribe 尚不可用（提供方 fiber 未 active）；订阅未注册，sandbox.failed 自动归因当前不通';
      return false;
    }
    try {
      _sandboxFailedUnsubscribe = subscribe(
        {
          subscriber: 'agint-diagnosis',
          topics: ['sandbox.failed'],
          mode: 'async',
          timeoutMs: 5000,
        },
        async (env) => {
          try {
            await analyzeFailedSmoke(env?.payload ?? {});
          } catch (err) {
            if (!disposed) console.error('[agint-diagnosis] analyzeFailedSmoke failed:', err?.message ?? err);
          }
        },
      );
      _sandboxSubscription.state = 'active';
      _sandboxSubscription.subscribedAt = new Date().toISOString();
      _sandboxSubscription.lastError = null;
      if (!disposed) {
        console.info(`[agint-diagnosis] sandbox.failed 订阅已注册（第 ${_sandboxSubscription.attempts} 次尝试）`);
      }
      return true;
    } catch (err) {
      _sandboxFailedUnsubscribe = null;
      _sandboxSubscription.state = 'failed';
      _sandboxSubscription.lastError = err?.message ?? String(err);
      if (!disposed) {
        console.error('[agint-diagnosis] eventBus.subscribe(sandbox.failed) failed:', _sandboxSubscription.lastError);
      }
      return false;
    }
  }

  // apply 期先试一次（bus 若已 active 就当场接上）；接不上也没关系，后续会重试。
  ensureSandboxSubscription();

  /**
   * Sprint 12 / A3 — analyzeFailedSmoke(payload) → { rootCause, confidence, evidence }
   *
   * 输入来自 sandbox.failed 事件的 payload：
   *   { target, mode, reason, failedChecks, durationMs }
   *
   * 输出：根因候选（启发式 v1；规则版，可直接进 FROZEN schema）
   *   - reason 关键词 → RootCauseKind 映射（planner / env-shift / tool-gap / reasoning-error）
   *   - failedChecks 名称 → 补充证据（加入 evidence 数组）
   *   - confidence：reason 命中 + 1，failedChecks 长度 > 0 + 0.1，封顶 0.95
   *
   * 写表：annotations（与 annotate 共用路径）；rootCause 必为 RootCauseKindSchema enum 之一。
   */
  async function analyzeFailedSmoke(payload) {
    // 空串也要归一到 'unknown'：旧写法 String(payload?.reason ?? 'unknown') 会把
    // '' 保留下来，reason='' 时一条规则都不命中，rootCause 落到兜底分支。
    const reason = String(payload?.reason ?? '').trim() || 'unknown';
    const failed = Array.isArray(payload?.failedChecks) ? payload.failedChecks : [];
    const targetPath = String(payload?.target?.path ?? '');

    // ── reason → rootCause 启发式映射（v1）───────────────────────────
    // 枚举对齐 RootCauseKindSchema：reasoning-error / tool-gap / knowledge-gap /
    //                            planning-failure / environment-shift / prompt-deficiency /
    //                            uncertain
    let rootCause = 'uncertain';
    let matchedRule = null;
    const reasonLower = reason.toLowerCase();
    if (reasonLower.includes('timeout') || reasonLower.includes('memory')) {
      rootCause = 'environment-shift';
      matchedRule = 'reason:env-shift(memory-or-timeout)';
    } else if (reasonLower.includes('import') || reasonLower.includes('exports') || reasonLower.includes('package-json')) {
      rootCause = 'tool-gap';
      matchedRule = 'reason:tool-gap(import-or-export-shape)';
    } else if (reasonLower.includes('network') || reasonLower.includes('dns')) {
      rootCause = 'environment-shift';
      matchedRule = 'reason:env-shift(network)';
    } else if (reasonLower.includes('plugin-not-found') || reasonLower.includes('package-json-missing')) {
      rootCause = 'planning-failure';
      matchedRule = 'reason:planning-failure(missing-artifact)';
    } else if (reasonLower.includes('unparseable-stdout') || reasonLower.includes('confine')) {
      rootCause = 'prompt-deficiency';
      matchedRule = 'reason:prompt-deficiency(runtime-misconfig)';
    } else if (reasonLower.includes('smoke-failed')) {
      // smoke-failed 是兜底 reason——按 failedChecks 进一步细分
      const names = failed.map((f) => String(f?.name ?? '').toLowerCase());
      if (names.some((n) => n.includes('plugin-exports') || n.includes('plugin-import'))) {
        rootCause = 'tool-gap';
        matchedRule = 'reason:smoke-failed+checks:plugin-shape';
      } else if (names.some((n) => n.includes('no-external-network'))) {
        rootCause = 'environment-shift';
        matchedRule = 'reason:smoke-failed+checks:network';
      } else {
        rootCause = 'reasoning-error';
        matchedRule = 'reason:smoke-failed+checks:unknown-shape';
      }
    }

    // ── failedChecks 名称 → 证据补强 ───────────────────────────────
    const evidence = [];
    if (matchedRule) evidence.push(matchedRule);
    for (const fc of failed.slice(0, 5)) {
      evidence.push(`check:${fc?.name ?? 'unknown'}:${String(fc?.detail ?? '').slice(0, 80)}`);
    }

    // ── confidence 计算（启发式）───────────────────────────────────
    let confidence = 0.5;
    if (matchedRule) confidence += 0.2;
    if (failed.length > 0) confidence += 0.1;
    if (failed.length >= 3) confidence += 0.1;
    confidence = Math.min(confidence, 0.95);

    // ── FROZEN enum 归一（2026-11-18 修复）────────────────────────────
    // 映射表给出的是小写连字符形态（'environment-shift'），而 AnnotationSchema
    // 的 rootCause 是 FROZEN 7 类大写枚举（'ENVIRONMENT_SHIFT'）⇒ 旧代码 packAnnotation
    // 必抛 zod 校验错 ⇒ sandbox.failed 这条自动归因路径**一行都写不进去**
    // （且 evidence 传的是数组，schema 要求 string —— 两处都错）。
    const rootCauseEnum = rootCause.replace(/-/g, '_').toUpperCase();

    // ── 写 annotations 表（不阻塞；cold-start 不强制；reasoning-error 写一条说明）──
    let written = false;
    let writeError = null;
    try {
      const tbl = await t_annotations();
      const id = `sandbox-failed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const entry = packAnnotation({
        id,
        failureId: targetPath || reason,
        rootCause: rootCauseEnum,
        confidence,
        evidence: JSON.stringify(evidence),
        generatedAt: nowIso(),
        source: 'sandbox.failed',
      });
      await tbl.put(id, entry);
      written = true;
    } catch (err) {
      writeError = err?.message ?? String(err);
    }

    return {
      rootCause: rootCauseEnum,
      confidence,
      evidence,
      targetPath,
      reason,
      written,
      writeError,
    };
  }

  // 提供 4 个 Service + 1 个 stats（stats 不在 FROZEN 列表内，仅 host-side
  // dashboard / smoke 用；model 平面不可见）。
  ctx.provide('agint.diagnosis.annotate', annotate);
  ctx.provide('agint.diagnosis.counterfactual', counterfactual);
  ctx.provide('agint.diagnosis.cluster', cluster);
  ctx.provide('agint.diagnosis.report', report);
  ctx.provide('agint.diagnosis.stats', stats);
  // Sprint 12 / A3: 暴露 analyzeFailedSmoke 供 host-side / 测试调用
  ctx.provide('agint.diagnosis.analyzeFailedSmoke', analyzeFailedSmoke);

  // 暴露调参 / 守门接口（host-side，不进 model 工具）
  ctx.provide('agint.diagnosis.checkLimit', checkLimit);
  ctx.provide('agint.diagnosis.limits', LIMITS);

  // 暴露 pack/unpack helpers（host-side，后续算法实现要复用）
  ctx.provide('agint.diagnosis.io', {
    packAnnotation,
    packCluster,
    packReport,
    unpackAnnotation,
    unpackCluster,
    unpackReport,
    schemas: {
      Annotation: annotationEntrySchema,
      Cluster: clusterEntrySchema,
      Report: reportEntrySchema,
    },
  });

  // ── umbrella 键（2026-09-24 补）──────────────────────────────────────
  // cordis service store 扁平：只有全名子键时 ctx.get('agint.diagnosis') 恒 undefined。
  // 影响面最大 —— agint-mutator 的 PROPOSERS 软依赖写的就是命名空间
  // （'agint.diagnosis'），拿不到 ⇒ attribution-driven 与 strategy-rewrite
  // 永远走 degrade，且不报错。agint-skill-autocreate 同样按命名空间取。
  // 纯加法，全名子键一个不动。
  ctx.provide('agint.diagnosis', {
    annotate,
    counterfactual,
    cluster,
    report,
    stats,
    analyzeFailedSmoke,
    checkLimit,
    limits: LIMITS,
    io: {
      packAnnotation,
      packCluster,
      packReport,
      unpackAnnotation,
      unpackCluster,
      unpackReport,
    },
  });
}

export {
  Config,
  apply,
  inject,
  name,
  // 重新导出 FROZEN schemas 方便 host-side 算法实现引用
  AnnotationSchema,
  ClusterSchema,
  DiagnosisReportSchema,
  RootCauseKindSchema,
  LIMITS,
};
