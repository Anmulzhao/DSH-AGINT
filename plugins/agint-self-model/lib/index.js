/**
 * agint-self-model v0.7.1 — Cordis 入口（Sprint 13 / Part 2）
 *
 * 定位（设计稿 §4.1 / D2）：只读观察者。聚合 evolution-memory / diagnosis /
 * metrics / tool-stats 形成自我画像；输出能力边界供 curriculum（Sprint 14）
 * 消费；发布 A11 self.model.updated（T1 影子期 publish-only）。
 *
 * 5 Service（3 FROZEN + 2 辅助，设计稿 §4.3）：
 *   agint.selfModel.snapshot({ domain? })        → SelfModelSnapshot
 *   agint.selfModel.update({ trigger, evidence }) → { ok, updatedDomains[] }
 *   agint.selfModel.calibrate({ windowDays? })    → CalibrationResult[]
 *   agint.selfModel.stats()                       → 计数摘要（辅助）
 *   agint.selfModel.inspectSummary()              → 巡检摘要（辅助）
 *
 * 事件集成（设计稿 §4.5）：
 *   - 消费（影子）：订阅 A6 diagnosis.completed / A8 dream.completed → 轻量 update
 *   - 发布（A11）：self.model.updated（publish-only；payload FROZEN）
 *
 * 不变量：
 *   - 不写 qualityPolicy / mutator / population 任何状态（D2；self-model-isolation 强制）
 *   - 所有数据来源调用软降级（D6 复用，缺失即空/零，不影响契约）
 */

import { openStore, nowIso } from './storage.js';
import {
  readCapabilities, recomputeCapabilities,
} from './capability.js';
import {
  readReasoningProfile, readResourceBaseline, recomputeObservation,
} from './observation.js';
import { createSnapshotIngest, METRICS_SNAPSHOT_TOPIC } from './metricsIngest.js';
import {
  runCalibration, summarizeCalibration, readCalibrationLog,
} from './calibration.js';
import {
  UpdateTriggerSchema, DEFAULT_CALIBRATION_WINDOW_DAYS,
} from './schema.js';
import { z } from 'zod';

const name = 'agint-self-model';
// 依赖收敛：diagnosis / eventBus 只有子服务（agint.diagnosis.* / agint.eventBus.*），
// 没有整体聚合服务；两者在 buildDeps 里均已软降级，故不声明为硬依赖，
// 否则 cordis 会永久等待不存在的服务名导致 entry 不激活。
const inject = [
  'storageDomain',
  'agint.evolution',
  'agint.metrics',
  'agint.toolStats',
];
const Config = z.object({
  /**
   * 自激环熔断开关（2026-09-26 新增；默认 true = 出厂即开，K51）。
   *
   * 背景：A6 订阅 diagnosis.completed → selfUpdate → 回调 diagnosis.report()
   * → report() 末尾重新 publish diagnosis.completed ⇒ 无界正反馈环。
   * 开：来源为 diagnosis.completed 的刷新不再回调 report()（分布取事件载荷）。
   * 关（false）：恢复 2026-09-26 之前的行为，仅供回滚 / 对照实验。
   */
  diagnosis_loop_guard: z.boolean().default(true),
});

// ── 数据来源访问器（软降级；D6 复用既有 Service）────────────────────────────

function buildDeps(ctx) {
  return {
    get(svcName) {
      try {
        return (typeof ctx.get === 'function') ? ctx.get(svcName) : null;
      }
      catch {
        return null;
      }
    },
  };
}

// ── 根因分流（2026-12-01，提案 13f175ba）─────────────────────────────────────

/** 环境类根因（取值同 agint-diagnosis ROOT_CAUSE_KINDS；由**写入方**显式填）。 */
const ENV_ROOT_CAUSE = 'ENVIRONMENT_SHIFT';

/**
 * 这条 failure_pattern 是否属于「执行器/宿主环境故障」，而不是「某个域做不到」。
 *
 * ⛔ 只认显式 `rootCause` 字段。绝不按 pattern / evidence 文本匹配 ——
 *    文本匹配等于尺子自己坏了，会制造第二类假读数（把真失败洗白）。
 *    没有该字段的行一律**照常算作真实失败**：宁严不漏，真实能力退化不能被吞掉。
 *
 * 两处消费口共用本函数（能力图谱聚合 + 校准实测），否则同一个病只修一半：
 * 能力图谱不再被环境噪音钉死，校准误差却还在拿环境噪音当「实际成功率」。
 */
function isEnvFailureRow(rec) {
  return rec?.rootCause === ENV_ROOT_CAUSE;
}

// ── 聚合：能力图谱证据（从 evolution + diagnosis 按 domain 聚合）──────────────

async function aggregateCapabilityEvidence(deps, { windowDays = 7, fromDiagnosisEvent = false, diagnosisDistribution = null, evidence = null } = {}) {
  let failures = [];
  let templates = [];
  const evo = deps.get('agint.evolution');
  try {
    if (evo && typeof evo.queryFailures === 'function') {
      failures = (await evo.queryFailures({ days: windowDays })) ?? [];
    }
  }
  catch { failures = []; }

  // ── 环境类失败行不计入能力不足（2026-11-24 提案：根因分流）────────────────
  // 背景：执行器把基础设施故障（llm unavailable / verdict 耗尽或中断 / 宿主重启
  // 遗留的 running 执行）也记成 category='integration' 的 failure_pattern，于是
  // self-model 把「执行器环境坏」读成「integration 域做不了」——2026-11-24 复核实测：
  // 同一 7 天窗口里 6 条 pass 都在，域却被钉死 CANNOT / confidence=0.5。
  // 判据见 isEnvFailureRow（只认显式 rootCause，由 evolution-memory 侧写入时填）。
  const allFailures = Array.isArray(failures) ? failures : [];
  const envFailureRows = allFailures.filter(isEnvFailureRow);
  const envFailureNote = envFailureRows.length > 0
    ? `排除 ${envFailureRows.length} 条环境类失败行（执行器基础设施故障，非能力不足）：`
      + envFailureRows.map((f) => f?.pattern ?? '?').join('、')
    : null;
  if (envFailureRows.length > 0) {
    failures = allFailures.filter((f) => !isEnvFailureRow(f));
  }

  try {
    if (evo && typeof evo.queryTemplates === 'function') {
      templates = (await evo.queryTemplates({ days: windowDays })) ?? [];
    }
  }
  catch { templates = []; }

  // ── curriculum 成绩（2026-10-21 补，pull 形态）─────────────────────────────
  // 为什么不靠 push：第一版（0.7.8）是「调用方传 evidence 进来」，但 evidence 是
  // 一次性入参、**不落库**。于是出现振荡：T1 curriculum 推 3 条 pass ⇒ integration=CAN；
  // T2 dream 触发 update（不传 evidence）⇒ 聚合只剩 failures/templates ⇒ 同一域被
  // 重算成 UNCERTAIN。能力读数会随「哪个触发器最后跑」来回拉，那不可用。
  // ⇒ 改成 pull：每次聚合都去 curriculum 拿近期成绩，稳定、与触发者无关。
  //
  // 软降级：curriculum 服务不可用（未挂载 / 未 provide / 读失败）时按 0 处理，
  // 不抛 —— 与上面 queryFailures / queryTemplates 的 catch 同口径。
  let curriculumAttempts = [];
  try {
    const cu = deps.get('agint.curriculum');
    // ⛔ 必须用 listAttempts 而不是 list()：list() 返回的是 **challenges** 表
    //    （plugins/agint-curriculum/lib/index.js:513-521 实证），那上面没有 result 字段，
    //    拿它当成绩会全部落成 fail（result===undefined）。listAttempts 才是 attempts 明细。
    if (cu && typeof cu.listAttempts === 'function') {
      const rows = await cu.listAttempts({ limit: 200 });
      curriculumAttempts = Array.isArray(rows) ? rows : [];
    }
  }
  catch { curriculumAttempts = []; }
  // 提案 409d571f：排除显式标记的失效 attempt（判定基础设施故障，非能力不足）。
  // ⛔ 只认 invalidated===true 这个显式字段，绝不按 reason 文本匹配 ——
  //    文本匹配等于「尺子又坏了」，会制造第二类假读数。default false 的行照常计入。
  const invalidatedAttempts = curriculumAttempts.filter((a) => a?.invalidated === true);
  const attemptNote = invalidatedAttempts.length > 0
    ? `排除 ${invalidatedAttempts.length} 条失效 attempt（判定基础设施故障）：`
      + invalidatedAttempts.map((a) => a?.challengeId ?? a?.id ?? '?').join('、')
    : null;
  // 两类「不是能力不足」的排除合并成一条可审计说明（进 evidence.invalidationNote + 控制台）。
  const excludedNote = [envFailureNote, attemptNote].filter(Boolean).join('；') || null;

  // 只认窗口内的 attempt；实测生产 6 条的完成时刻字段均为 verifiedAt
  const attemptCutoff = Date.now() - windowDays * 86_400_000;
  const recentAttempts = curriculumAttempts.filter((a) => {
    if (a?.invalidated === true) return false;
    const ts = Date.parse(a?.verifiedAt ?? a?.createdAt ?? '');
    return Number.isNaN(ts) || ts >= attemptCutoff;
  });

  // 全局非环境根因占比（diagnosis 根因分布代理；ENVIRONMENT_SHIFT 视为环境噪音）
  //
  // 自激环熔断（2026-09-26）：来源为 diagnosis.completed 时**不得**回调
  // diagnosis.report() —— 那是 selfUpdate 里第二条会把环合上的路径
  // （第一条在 observation.js 的 recomputeObservation）。分布取事件载荷。
  let nonEnvRatio = 1;
  try {
    let dist = null;
    if (fromDiagnosisEvent) {
      dist = (diagnosisDistribution && typeof diagnosisDistribution === 'object') ? diagnosisDistribution : {};
    }
    else {
      const diag = deps.get('agint.diagnosis');
      if (diag && typeof diag.report === 'function') {
        const rep = await diag.report({ windowDays });
        dist = rep?.rootCauseDistribution ?? {};
      }
    }
    if (dist) {
      const total = Object.values(dist).reduce((s, v) => s + (Number(v) || 0), 0);
      const env = Number(dist.ENVIRONMENT_SHIFT) || 0;
      nonEnvRatio = total > 0 ? Math.max(0, Math.min(1, (total - env) / total)) : 1;
    }
  }
  catch { /* ignore */ }

  const byDomain = new Map();
  const push = (domain, kind, ref) => {
    const d = domain && typeof domain === 'string' && domain.length > 0 ? domain : 'unknown';
    if (!byDomain.has(d)) byDomain.set(d, { ok: 0, fail: 0, refs: [] });
    byDomain.get(d)[kind] += 1;
    if (ref) byDomain.get(d).refs.push(String(ref));
  };
  for (const f of (Array.isArray(failures) ? failures : [])) push(f?.category ?? 'unknown', 'fail', f?.pattern);
  for (const t of (Array.isArray(templates) ? templates : [])) push(t?.category ?? 'unknown', 'ok', t?.pattern);

  // curriculum 成绩并入（pull 源，与触发者无关）
  // 判据：result==='pass' 记 ok，其余记 fail。域缺省落 unknown（与上面两源同口径）。
  for (const a of recentAttempts) {
    push(
      typeof a?.domain === 'string' && a.domain.length > 0 ? a.domain : 'unknown',
      a?.result === 'pass' ? 'ok' : 'fail',
      a?.challengeId ?? a?.id ?? 'curriculum.attempt',
    );
  }

  // ── 调用方当场提供的证据（2026-10-21 补）─────────────────────────────────
  // 为什么必须有这一段：`selfUpdate` 的形参里一直有 `evidence`，但**从未传给本函数**
  // （:232 那行只传了 windowDays / fromDiagnosisEvent / diagnosisDistribution）。
  // 结果：agint-curriculum 每次判定后都调 `selfModel.update({evidence:{domain,result,...}})`
  // 回写成绩，6 条全 pass、两域难度都升到 D2 —— 而 capability_map 里那两域**纹丝不动**，
  // 因为聚合的证据只来自 failure_pattern / success_template 两张库存表。
  //
  // ⚠️ 这是**补充源**，不是主源：evidence 不落库、只对当次调用有效。
  //    主源是上面的 curriculum pull（稳定）。这里保留是为了让「调用方刚提交的成绩
  //    立刻反映」，避免它的效果要等到下一次读表才出现（同一次 update 内即时可见）。
  //    两条路径都计入会重复计数 —— 所以只在 pull 没覆盖到该 challengeId 时才补。
  if (evidence && typeof evidence === 'object') {
    const already = recentAttempts.some(
      (a) => evidence.challengeId && (a?.challengeId === evidence.challengeId || a?.id === evidence.challengeId),
    );
    if (!already) {
      push(
        typeof evidence.domain === 'string' && evidence.domain.length > 0 ? evidence.domain : 'unknown',
        evidence.result === 'pass' ? 'ok' : 'fail',
        evidence.challengeId ?? evidence.source ?? 'self-model.update',
      );
    }
  }

  // 失效 attempt 排除的可审计记录（提案 409d571f）：不进 FROZEN 的 CapabilityEntry，
  // 只落在内部证据对象（buildCapabilityEntry 只取 4 字段，不会被污染）+ 控制台。
  if (excludedNote) console.warn(`[agint-self-model] ${excludedNote}`);
  const aggregated = [];
  for (const [domain, info] of byDomain) {
    aggregated.push({
      domain,
      capability: domain, // v0.7.1 每域单能力（简化；curriculum 消费前最小集）
      evidence: {
        recentSuccess: info.ok,
        recentFailure: info.fail,
        nonEnvRootCauseRatio: nonEnvRatio,
        evidenceRefs: info.refs.slice(0, 20),
        invalidationNote: excludedNote,
      },
    });
  }
  return aggregated;
}

// ── 聚合：校准实测 per domain（evolution 成功率）────────────────────────────

/**
 * 域归属：failure_pattern 有 category，success_template 没有 category 只有 appliesTo。
 * 旧代码两者都读 category，templates 全落进 'unknown'（提案 4df1c0db 缺陷 3）。
 */
function domainOf(rec) {
  const c = rec?.category;
  if (typeof c === 'string' && c.trim()) return c.trim();
  const a = rec?.appliesTo;
  if (typeof a === 'string' && a.trim()) return a.trim();
  if (Array.isArray(a)) {
    const hit = a.find((x) => typeof x === 'string' && x.trim());
    if (hit) return hit.trim();
  }
  return 'unknown';
}

/**
 * 先验预测：取能力图当前 confidence。
 * 旧代码两处都传 getPriorPredicted: () => null，runCalibration 回落到
 * calibration_log 里「上一轮自己写的 predicted」，而该表唯一写者写的就是 0
 * ⇒ 自引用闭环，生产 26 行 calibration_log 的 predicted 恒 0（缺陷 2）。
 * capability_map.confidence 是自我模型对「该域能不能做到」的当前预测，
 * 与 actual（窗口内进化成功率）同量纲，可直接算校准误差。
 * 取不到时返回 undefined：保留 runCalibration 原有的回落路径，不猜。
 */
function priorPredicted(store, domain) {
  try {
    for (const [, rec] of store.tables.capabilityMap.entries()) {
      if (rec?.domain === domain && Number.isFinite(rec.confidence)) return rec.confidence;
    }
  } catch { /* 软降级：能力图不可读时不猜 */ }
  return undefined;
}

async function buildCalibrationDomains(deps, { windowDays }) {
  let failures = [];
  let templates = [];
  const evo = deps.get('agint.evolution');
  try {
    if (evo && typeof evo.queryFailures === 'function') failures = (await evo.queryFailures({ days: windowDays })) ?? [];
  }
  catch { failures = []; }
  try {
    if (evo && typeof evo.queryTemplates === 'function') templates = (await evo.queryTemplates({ days: windowDays })) ?? [];
  }
  catch { templates = []; }
  // 窗口对称（缺陷 1）：queryFailures 读 days，queryTemplates 的版本不读。
  // 在消费侧按同一口径过滤，不改跨插件契约。时间戳缺失或非法时保留该行，
  // 与 queryFailures「宁多不少」的口径一致。
  const cutoffMs = Number.isFinite(windowDays) && windowDays > 0
    ? Date.now() - windowDays * 86_400_000 : null;
  const inWindow = (rec) => {
    if (cutoffMs === null) return true;
    const ts = Date.parse(rec?.updatedAt ?? rec?.createdAt ?? '');
    return Number.isNaN(ts) || ts >= cutoffMs;
  };
  const byDomain = new Map();
  const push = (domain, kind) => {
    const d = domain && typeof domain === 'string' && domain.length > 0 ? domain : 'unknown';
    if (!byDomain.has(d)) byDomain.set(d, { ok: 0, fail: 0 });
    byDomain.get(d)[kind] += 1;
  };
  for (const f of (Array.isArray(failures) ? failures : [])) {
    // 与能力图谱聚合同口径：环境类失败行不是该域的失败（见 isEnvFailureRow）。
    if (isEnvFailureRow(f)) continue;
    if (inWindow(f)) push(domainOf(f), 'fail');
  }
  for (const t of (Array.isArray(templates) ? templates : [])) if (inWindow(t)) push(domainOf(t), 'ok');
  return [...byDomain.entries()].map(([domain, info]) => {
    const total = info.ok + info.fail;
    return { domain, actual: total > 0 ? info.ok / total : 0, samples: total };
  });
}

// ── 发布 A11（T1 影子期 publish-only；软降级）───────────────────────────────

async function publishUpdated(ctx, { changedDomains, snapshot }) {
  const publish = (typeof ctx.get === 'function') ? ctx.get('agint.eventBus.publish') : null;
  if (typeof publish !== 'function') return false;
  try {
    await publish({
      topic: 'self.model.updated',
      version: 1,
      source: 'agint-self-model',
      payload: {
        changedDomains,
        capabilitySummary: {
          canCount: snapshot.capabilities.filter((c) => c.status === 'CAN').length,
          cannotCount: snapshot.capabilities.filter((c) => c.status === 'CANNOT').length,
          uncertainCount: snapshot.capabilities.filter((c) => c.status === 'UNCERTAIN').length,
        },
        calibrationSummary: snapshot.calibrationSummary,
      },
    });
    return true;
  }
  catch {
    return false; // 软降级：影子期 publisher 不可用时静默跳过
  }
}

// ── snapshot 构造 ──────────────────────────────────────────────────────────

async function buildSnapshot(store) {
  const [capabilities, reasoningProfile, resourceBaseline, calibrationSummary] = await Promise.all([
    readCapabilities(store),
    readReasoningProfile(store),
    readResourceBaseline(store),
    summarizeCalibration(store),
  ]);
  return { capabilities, reasoningProfile, resourceBaseline, calibrationSummary };
}

// ── 主 update（轻量重算 + 可选全量校准 + A11 发布）─────────────────────────

async function selfUpdate(ctx, store, deps, { trigger, evidence, metricsIngest, diagnosisDistribution = null, loopGuard = true, onGuardTrip = null }) {
  // 校验 trigger（FROZEN enum；非法即抛）
  UpdateTriggerSchema.parse(trigger);
  const now = nowIso();
  // 自激环熔断（2026-09-26）：本次刷新的来源若是 diagnosis.completed，则
  // selfUpdate 内部**两处**都不许回调 diagnosis.report()（aggregateCapabilityEvidence
  // 与 recomputeObservation 各一处），否则 report() 会重新 publish
  // diagnosis.completed ⇒ 再次进入本函数 ⇒ 无界正反馈环。
  // loopGuard=false 关闭熔断 = 恢复旧行为（可回滚开关，见 Config.diagnosis_loop_guard）。
  const fromDiagnosisEvent = loopGuard === true && trigger === 'diagnosis-completed';
  // 熔断计数在 selfUpdate 统一记一次（一次刷新 = 一次熔断）；两处调用点各记
  // 一次会让计数翻倍，对外不可解释。
  if (fromDiagnosisEvent && typeof onGuardTrip === 'function') {
    try { onGuardTrip(); } catch { /* ignore */ }
  }
  const aggregated = await aggregateCapabilityEvidence(deps, {
    windowDays: 7, fromDiagnosisEvent, diagnosisDistribution, evidence,
  });
  // ⛔ knownDomains 的用途（2026-10-21 补）：7 天窗口会把全部历史失败滤掉，
  //    此时 integration/correctness 不会出现在 aggregated 里。而 recomputeCapabilities
  //    是 upsert —— 不出现的域**不会被更新**，旧读数（可能是 45 天前的 CANNOT）就留在表里
  //    冒充现状。传已知域清单让它把「本轮无证据」显式降为 UNCERTAIN。
  //    已知域取两处并集：本轮聚合结果 + 表里已有的域（这样才能覆盖「本轮消失」的情况）。
  const knownDomains = [...new Set([
    ...aggregated.map((a) => a.domain),
    ...Array.from(store.tables.capabilityMap.entries()).map(([, rec]) => rec?.domain).filter(Boolean),
  ])];
  const updatedDomains = await recomputeCapabilities(store, aggregated, { now, knownDomains });
  await recomputeObservation(store, deps, { now, metricsIngest, fromDiagnosisEvent, diagnosisDistribution });

  // weekly 触发器走全量校准主路径（设计稿 §4.5）
  let miscalibrated = [];
  if (trigger === 'weekly') {
    const result = await runCalibration({
      store,
      getDomains: () => buildCalibrationDomains(deps, { windowDays: DEFAULT_CALIBRATION_WINDOW_DAYS }),
      getPriorPredicted: (domain) => priorPredicted(store, domain),
      writeFailure: async (domain, error) => {
        const evo = deps.get('agint.evolution');
        if (evo && typeof evo.addFailure === 'function') {
          await evo.addFailure({
            pattern: `self-model-miscalibration:${domain}`,
            category: 'self-model',
            severity: 'low',
            evidence: `calibration error ${error} > threshold (domain=${domain})`,
          });
        }
      },
      now,
    });
    miscalibrated = result.miscalibrated;
  }

  const snapshot = await buildSnapshot(store);
  if (trigger === 'weekly' && miscalibrated.length > 0) {
    // 周复盘告警（控制台；真实告警走 wiki 复盘模板由 quality-report 消费）
    console.warn(`[agint-self-model] calibration miscalibrated domains: ${miscalibrated.join(', ')}`);
  }
  // A11 发布（T1 影子期 publish-only；软降级不阻塞）
  await publishUpdated(ctx, { changedDomains: updatedDomains, snapshot });
  return { ok: true, updatedDomains };
}

// ── apply ───────────────────────────────────────────────────────────────────

function apply(ctx, config = {}) {
  const store = openStore(ctx);
  const deps = buildDeps(ctx);
  const disposers = [];

  // ── 自激环熔断（2026-09-26）────────────────────────────────────────────
  // 默认开（config.diagnosis_loop_guard !== false，K51「出厂即开」）。
  // 可观测 > 可审批：触发时计数 + 打一条日志（仅首次，避免风暴期刷屏），
  // 计数经 stats() / inspectSummary() 的 diagnosisLoopGuard 暴露给外部巡检。
  const loopGuard = config?.diagnosis_loop_guard !== false;
  let guardTrips = 0;
  const onGuardTrip = () => {
    guardTrips += 1;
    if (guardTrips === 1) {
      console.warn(
        '[agint-self-model] diagnosis.completed 自激环熔断触发：本次刷新不再回调 '
        + 'diagnosis.report()（根因分布改取事件载荷）。后续同类事件静默累计，'
        + '计数见 stats().diagnosisLoopGuard.trips。',
      );
    }
  };

  // A7 对账器（Sprint 16）：消费 metrics.snapshot 事件，与直连 metrics.snapshot() 对账。
  // v0.7.3：统计经 onPersist 节流落 metrics_ingest 单行表（纯观测表，非业务表），
  // 让 bin/t2-reconcile.mjs 能在 dsh 进程外读一致率（内存统计重启即丢）。
  // v0.7.4（T2 切换）：mode='apply' —— 结算批次重建快照经 getLastSnapshot() 暴露，
  // resource_baseline 的 latency-ms 权威路径切到事件（observation.js 消费）。
  const metricsIngest = createSnapshotIngest({
    getDirectSnapshot: async () => {
      // 直连对账源 = agint.metrics.summary()（FROZEN 契约方法；snapshot() 从未存在，
      // 生产里一直返回 null 导致对账空转——T2 apply 后暴露，已修正）
      const m = deps.get('agint.metrics');
      if (!m || typeof m.summary !== 'function') return null;
      try {
        const s = await m.summary();
        const arr = Array.isArray(s?.metrics) ? s.metrics : [];
        return {
          asOf: s?.asOf ?? new Date().toISOString(),
          count: arr.length,
          metrics: arr.map((r) => ({ key: r?.key, value: r?.value })),
        };
      } catch { return null; }
    },
    mode: 'apply',
    onPersist: (s) => {
      const t = store.tables.metricsIngest;
      if (!t || typeof t.put !== 'function') return;
      const r = t.put('latest', {
        id: 'latest',
        kind: 'metrics-ingest-stats',
        stats: s,
        persistedAt: nowIso(),
      });
      if (r && typeof r.catch === 'function') r.catch(() => { /* 落盘失败不 fatal */ });
    },
  });

  ctx.effect(() => () => {
    try { void metricsIngest.flush(); } catch { /* ignore：dispose 期兜底落盘尾部批次 */ }
    try { store.close?.(); } catch { /* ignore */ }
    for (const d of disposers) { try { d(); } catch { /* ignore */ } }
  });

  // Service: snapshot
  async function snapshot({ domain } = {}) {
    const snap = await buildSnapshot(store);
    if (domain && typeof domain === 'string' && domain.length > 0) {
      return { ...snap, capabilities: snap.capabilities.filter((c) => c.domain === domain) };
    }
    return snap;
  }

  // Service: update
  async function update(input = {}) {
    return selfUpdate(ctx, store, deps, {
      trigger: input?.trigger ?? 'weekly',
      evidence: input?.evidence,
      metricsIngest,
      diagnosisDistribution: input?.diagnosisDistribution ?? null,
      loopGuard,
      onGuardTrip,
    });
  }

  // Service: calibrate
  async function calibrate({ windowDays } = {}) {
    const wd = Number.isInteger(windowDays) && windowDays > 0 ? windowDays : DEFAULT_CALIBRATION_WINDOW_DAYS;
    const result = await runCalibration({
      store,
      getDomains: () => buildCalibrationDomains(deps, { windowDays: wd }),
      getPriorPredicted: (domain) => priorPredicted(store, domain),
      writeFailure: async (d, error) => {
        const evo = deps.get('agint.evolution');
        if (evo && typeof evo.addFailure === 'function') {
          await evo.addFailure({
            pattern: `self-model-miscalibration:${d}`,
            category: 'self-model',
            severity: 'low',
            evidence: `calibration error ${error} > threshold (domain=${d})`,
          });
        }
      },
    });
    return result.results;
  }

  // Service: stats（辅助）
  async function stats() {
    const [cap, reason, res, cal] = await Promise.all([
      store.tables.capabilityMap.size(),
      store.tables.reasoningProfile.size(),
      store.tables.resourceBaseline.size(),
      store.tables.calibrationLog.size(),
    ]);
    return {
      capabilityMap: cap, reasoningProfile: reason,
      resourceBaseline: res, calibrationLog: cal,
      // 自激环熔断的观测出口：enabled=false 表示已回滚到旧行为。
      diagnosisLoopGuard: { enabled: loopGuard, trips: guardTrips },
    };
  }

  // Service: inspectSummary（辅助，对齐 event-bus 惯例）
  async function inspectSummary() {
    const [capCount, calSummary] = await Promise.all([
      store.tables.capabilityMap.size(),
      summarizeCalibration(store),
    ]);
    return {
      capabilityCount: capCount,
      reasoningCount: await store.tables.reasoningProfile.size(),
      resourceCount: await store.tables.resourceBaseline.size(),
      calibrationCount: await store.tables.calibrationLog.size(),
      calibrationSummary: calSummary,
      metricsIngest: metricsIngest.stats(),
      diagnosisLoopGuard: { enabled: loopGuard, trips: guardTrips },
    };
  }

  ctx.provide('agint.selfModel.snapshot', snapshot);
  ctx.provide('agint.selfModel.update', update);
  ctx.provide('agint.selfModel.calibrate', calibrate);
  ctx.provide('agint.selfModel.stats', stats);
  ctx.provide('agint.selfModel.inspectSummary', inspectSummary);

  // ── umbrella 键（2026-09-24 补）──────────────────────────────────────
  // cordis service store 扁平，只有全名子键时 ctx.get('agint.selfModel') 恒 undefined。
  // agint-curriculum 就栽在这上面（2026-09-09 记录：probe() 永远走软降级，
  // 一个待练域都找不出来），当时只能在消费方写「父键 → 子键组装」绕过。
  // 补 umbrella 键后消费方可直接按命名空间取；纯加法，全名子键不动。
  ctx.provide('agint.selfModel', {
    snapshot,
    update,
    calibrate,
    stats,
    inspectSummary,
  });

  // 影子消费：A6 diagnosis.completed / A8 dream.completed → 真实调用 selfUpdate 写库
  // （2026-09-20 更正：原注释写「audit-only」与实现不符 —— handler 走的是
  //  selfUpdate(ctx, store, ...) 会落库，实测 capability_map.lastVerifiedAt 随事件更新。
  //  唯一的「影子」语义在于：它是 bus 触发的旁路，主路径仍是显式 update()。
  //  handler 契约：永不抛，异常静默吞掉。）
  try {
    const subscribe = (typeof ctx.get === 'function') ? ctx.get('agint.eventBus.subscribe') : null;
    if (typeof subscribe === 'function') {
      const offA6 = subscribe(
        { subscriber: 'agint-self-model', topics: ['diagnosis.completed'], mode: 'async' },
        // 自激环熔断（2026-09-26）：本 handler 由 diagnosis.completed 驱动，
        // 其内部**不得**再回调 diagnosis.report()。根因分布直接取自本事件
        // 载荷（就是刚发布的那份报告），既不丢数据也不会把环重新合上。
        async (envelope) => {
          try {
            await selfUpdate(ctx, store, deps, {
              trigger: 'diagnosis-completed',
              metricsIngest,
              diagnosisDistribution: envelope?.payload?.rootCauseDistribution ?? null,
              loopGuard,
              onGuardTrip,
            });
          } catch { /* ignore */ }
        },
      );
      const offA8 = subscribe(
        { subscriber: 'agint-self-model', topics: ['dream.completed'], mode: 'async' },
        async () => { try { await selfUpdate(ctx, store, deps, { trigger: 'dream-completed', metricsIngest, loopGuard, onGuardTrip }); } catch { /* ignore */ } },
      );
      if (typeof offA6 === 'function') disposers.push(offA6);
      if (typeof offA8 === 'function') disposers.push(offA8);

      // A7 metrics.snapshot（Sprint 16 新增消费方；影子对账，handler 内部永不抛）
      const offA7 = subscribe(
        { subscriber: 'agint-self-model', topics: [METRICS_SNAPSHOT_TOPIC], mode: 'async' },
        async (envelope) => { await metricsIngest.ingest(envelope); },
      );
      if (typeof offA7 === 'function') disposers.push(offA7);
    }
  }
  catch { /* bus 不可用：影子订阅静默跳过 */ }
}

export { Config, apply, name, inject };
