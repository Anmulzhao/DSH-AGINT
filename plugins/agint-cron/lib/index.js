/**
 * agint-cron: host service (provides agint.cron) — a tiny cron scheduler
 * built on cordis-plugin-timer. Maintains a 60-second tick, checks each
 * compiled job's schedule, fires when the next-fire minute passes since
 * the last run. Jobs due in the same tick run serially in declaration order
 * (see tick()); a per-job mutex plus a tick re-entrancy guard prevent
 * overlapping runs.
 *
 * 提案 35744895（2026-11-14）：同 tick 的 due job 分两层执行 —— fast 层先跑完，
 * heavy 层后跑，两层内部都保持声明顺序。长跑 job 因此不再堵住短 job。
 * diagnosis-watchdog 另走一条独立心跳通道，不受 tickRunning 抑制。
 * ⛔ 不做「按单个 job 预计耗时排序」：jobs.js 里有多条靠声明顺序维持的依赖链，
 *    排序会静默断链。跨层只搬「整条链」，链内相对顺序一律不动。
 *
 * Default jobs (memory-decay, wiki-lint, metrics-collect, evolve-review) are
 * registered at boot. The service exposes list / runNow / health for the
 * preset tools.
 *
 * Row (profile cordis.patch.yml):
 *   - insert:
 *       - id: agint-cron
 *         name: ./plugins/agint-cron/lib/index.js
 */

import { z } from 'zod';
import { nextFire, isDue, getHostCronEngine } from './cron.js';
import { classifyInactivity } from './staleness.js';
import { compileJobs } from './jobs.js';
import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { createHostBridge } from './host-schedule.js';
import { createEventTriggerBridge, outcomeOf } from './event-trigger.js';

const name = 'agint-cron';
const inject = ['timer', 'storageDomain'];

// ── tick 分层策略（提案 35744895）──────────────────────────────────────────
//
// HEAVY_LANE 是「可能跑很久」的 job 集合。它同时也是**顺序依赖分组**：
// 一条依赖链要么整条进 heavy，要么整条留 fast，绝不拆开。理由见 jobs.js 的
// curator-weekly 注释与 test/schedule-layout.test.mjs 原则③b —— 同 tick 补跑
// （宿主停机后重启，lastRunAt=null ⇒ isDue 恒真）时排期时刻完全失效，只有
// 声明顺序算数。全局按代价重排会让周复盘读到上周策展报告、让 autocreate
// 的 detect→release→observe 闭环错位，而且都不报错。
//
// ⚠️ 新增 heavy job 前先问：它有没有下游 job 吃它的产物？有 ⇒ 整条链一起搬。
//    test/tick-lane.test.mjs 对 ORDER_CHAINS 有「全在或全不在」的断言。
//
// 实测依据（2026-11-13 09:25–09:43）：开机补跑时 tool-stats-backfill 单独
// in flight 18 分钟，其后 17 个 job 全被挡住，cron_health 报 overdue 1077 min；
// 只能等 STALL_MS=15min 的接管 tick 放行。
const HEAVY_LANE = new Set([
  // 链①：周复盘吃本周策展报告（硬契约，门禁断言）。
  'curator-weekly', 'evolve-review',
  // 链②：backfill 补完 latencyMs/turn/step → aggregate 吃它 → release → observe。
  'night-dream', 'tool-stats-backfill',
  'skill-autocreate-aggregate', 'skill-autocreate-release', 'skill-autocreate-observe',
  // 链③：driver 产出 → 三方对账 → 实测对账。
  'evolution-cycle', 'evolution-reconcile', 'outcome-measure',
  // 无下游依赖的 LLM 密集 / 全量重算 job。
  'oracle-daily', 'oracle-weekly', 'oracle-monthly',
  'curriculum-weekly', 'skill-graph-weekly',
]);

/** 顺序依赖链。每条链必须整体落在同一层；门禁在 test/tick-lane.test.mjs。 */
const ORDER_CHAINS = Object.freeze([
  ['curator-weekly', 'evolve-review'],
  ['tool-stats-backfill', 'skill-autocreate-aggregate', 'skill-autocreate-release', 'skill-autocreate-observe'],
  ['evolution-cycle', 'evolution-reconcile', 'outcome-measure'],
]);

/** 唯一走独立心跳通道的 job：高频（每 30 分钟）、action 纯读、不写业务存储域。 */
const HEARTBEAT_JOB = 'diagnosis-watchdog';

// 导出给门禁测试。不是运行时服务面（与 cronStateSchema 同例）。
export const tickLane = Object.freeze({ HEAVY_LANE, ORDER_CHAINS, HEARTBEAT_JOB });

// 已由文件末尾的 `export { Config, ... }` 导出（门禁测试要用）。
// ⛔ 存在的理由：zod 默认 strip 未声明的键，而单测走 apply(ctx, cfg) 绕过 zod
//   ⇒ 「接线测试全绿」证明不了「patch.yml 里的开关真的能到 apply」。
//   只有直接 parse 一次才测得出来。
const Config = z
  .object({
    /**
     * AGINT 仓库根（绝对路径）。spec-index-refresh 读 `docs/specs/INDEX.json` 用。
     *
     * ⛔ 默认 null 是有意的：不猜目录。宿主上可能有多份 AGINT 检出（K125：
     *   两机共仓 + 硬编码绝对路径 = 谁后装谁覆盖），猜错会去审计另一份仓库，
     *   报出一堆并不存在的漂移 —— **假警报比不报警更坏**，它会训练人忽略这条。
     *   没配就 soft-skip，理由写进 lastResultSummary。
     */
    repoRoot: z.string().min(1).nullish(),
    /**
     * tick 分层策略（提案 35744895）。
     *
     * ⛔ 默认开：kill-switch ≠ 默认关。enabled:false 退回旧的单链串行 +
     *    watchdog 回归主 tick，整个新策略一行都不生效，可秒级回滚。
     * ⛔ 必须在这里声明：zod object 默认 strip 未声明键，漏声明 = 配置静默失效
     *    （与 agentsSizeGuard / storage 同一个洞）。
     */
    tickPolicy: z
      .object({
        enabled: z.boolean().nullish(),
        heartbeatMs: z.number().int().min(10_000).nullish(),
      })
      .nullish(),
    /**
     * 工作区指令体积哨兵（agents-size-guard job，daily 06:45）的配置。
     *
     * ⛔ 必须在这里显式声明：cordis 用 zod 解析行 config，**默认剥离未声明的键**
     *   （zod object 默认 strip）。2026-10-19 实测：只改 patch.yml 与 jobs.js、
     *   漏改本 schema ⇒ config 里根本不出现 agentsSizeGuard ⇒ job 抛
     *   "未配置 ... file"，而磁盘上的 patch.yml 明明写好了。症状与「配了没生效」
     *   一模一样，排查时极易误判为 YAML 或 !!js 求值问题。
     */
    agentsSizeGuard: z
      .object({
        file: z.string().min(1),
        reportDir: z.string().min(1),
        localFile: z.string().min(1).nullish(),
        maxBytes: z.number().int().positive().nullish(),
        maxChars: z.number().int().positive().nullish(),
        hostBudgetBytes: z.number().int().positive().nullish(),
        /**
         * 记忆索引门禁（2026-11-07 阶段 1）。默认开：job 用 agint.repoRoot 推
         * bin/check-memory.mjs，跑 --enforce --json。enabled=false 是 kill-switch。
         * ⛔ 必须在这里声明：zod 默认 strip 未声明键（与上面 agentsSizeGuard 同理）。
         */
        memoryIndex: z
          .object({
            enabled: z.boolean().nullish(),
            memoryDir: z.string().min(1).nullish(),
          })
          .nullish(),
        // 知识库表示层门禁（2026-11-07）。zod 默认剥离未声明键 ——
        // 少声明一个字段，配置就静默失效，门禁看起来在跑其实一次没核过（K134）。
        wikiIndex: z
          .object({
            enabled: z.boolean().nullish(),
            root: z.string().min(1).nullish(),
            maxRatio: z.number().positive().nullish(),
          })
          .nullish(),
      })
      .nullish(),
    /**
     * 命题自动跟踪重判（prop-watch job，daily 11:20）的配置。
     *
     * 跑的是决策系统的 `prop_watch.py`：轮询已登记源 → 发现新证据 → 重判在运命题
     * → 追加判定行。17 号 7.6.4 要求「证据截止时点变化后必须重算」，系统里原先
     * 没有入口在执行它（CF-39）。
     *
     * ⛔ 必须在这里声明：zod 默认 strip 未声明的键（与上面 agentsSizeGuard 同理）。
     *   漏声明 ⇒ patch.yml 里明明写了 config.propWatch，jobs.js 里却拿到 undefined
     *   ⇒ job 抛「未配置」，症状与「配了没生效」一模一样。
     * ⛔ python 是**命令数组**（如 ['py','-3.14']），不是单条命令字符串 ——
     *   Windows 上 spawnSync 单字符串不做参数切分，路径里的空格会炸。
     */
    propWatch: z
      .object({
        root: z.string().min(1),
        script: z.string().min(1),
        // ⛔ 2026-12-15：上一行之下原本漏了 contentRoot。patch.yml 里写了
        //   contentRoot，但 zod 默认 strip 未声明键 ⇒ 传播到 job 时已消失 ⇒
        //   job 抛「未配置 propWatch」，而磁盘配置明明完整。生产证据：
        //   agint_cron.json 的 prop-watch 自 2026-12-15T03:20 起 lastResult=error。
        //   回归测试见 test/prop-watch.test.mjs「Config schema 保留 contentRoot」。
        contentRoot: z.string().min(1),
        python: z.array(z.string().min(1)).min(1).nullish(),
        timeoutMs: z.number().int().positive().nullish(),
      })
      .nullish(),
    /**
     * 事件触发快路径（2026-12-01 接线）。
     *
     * ⛔ 必须在这里声明：zod 默认 strip 未声明的键（与上面 agentsSizeGuard /
     *   propWatch 同一个洞）。漏声明 ⇒ patch.yml 里写 `eventTrigger.enabled: true`
     *   也在 apply 里拿到 undefined ⇒ 桥永远不挂。而所有迹象都指向「代码在、
     *   测试过」—— 这是最难查的一类失效。
     * ⚠️ 单测绕过了 zod（直接 apply(ctx, cfg)），所以测试全绿也证明不了这一行存在。
     */
    eventTrigger: z
      .object({
        enabled: z.boolean().nullish(),
      })
      .nullish(),
    /**
     * 存储回收（storage-prune-weekly，周日 07:00）的配置。
     *
     * ⛔ 必须在这里声明：zod object 默认 **strip** 未声明的键。漏声明时
     *   patch.yml 里写 `dryRun: false` 也会在 apply 里消失 ⇒ `cfg.dryRun !== false`
     *   恒成立 ⇒ 回收**永远停在演练档**，而日志里看起来一切正常。
     *   这是本仓反复出现的同一个洞（agentsSizeGuard / propWatch / eventTrigger 同款）。
     * ⛔ dryRun 默认 true（安全档）：只有显式 false 才真删；
     *   一次性执行走 `$DSH_HOME/agint_storage_prune_apply_once` 标记，不需要改这里。
     */
    storagePrune: z
      .object({
        dryRun: z.boolean().nullish(),
        storageRoot: z.string().min(1).nullish(),
        backupDir: z.string().min(1).nullish(),
        auditPath: z.string().min(1).nullish(),
        tmpMaxAgeHours: z.number().positive().nullish(),
      })
      .nullish(),
    /**
     * 存储体量日度量（storage-guard-daily，daily 12:30）的配置。
     * ⛔ 同 storagePrune：不声明 = 配置静默失效。
     */
    storageGuard: z
      .object({
        storageRoot: z.string().min(1).nullish(),
        snapshotPath: z.string().min(1).nullish(),
      })
      .nullish(),
  })
  .optional();

// Persisted per-job run state. The scheduler keeps lastRunAt/lastResult/
// lastError in memory only, so a dsh process restart makes cron_list report
// `last=never` even for jobs that have run many times — the same class of bug
// agint-dream fixed by recovering lastSweep from diary mtime. We persist job
// state to an exclusive `agint_cron` storage domain so a rebooted host restores
// real last-run timestamps instead of looking never-run.
// Exported for the regression test that pins the `.nullish()` contract below.
// Not part of the plugin's runtime surface.
export const cronStateSchema = z.object({
  lastRunAt: z.string().nullable(),
  lastResult: z.string().nullable(),
  lastError: z.string().nullable(),
  // Job outcome summary (JSON string). MUST stay `.nullish()`, never `.nullable()`:
  // zod's `.nullable()` allows a null VALUE but still requires the KEY to be
  // present, so every record stored before this field existed would fail
  // `valueSchema.parse` at open (dsh-storage-domain README:94 / lib/index.js:371,
  // code `invalid-record`). That rejects the whole domain open, which silently
  // downgrades cron state to in-memory — the exact bug the persistence block
  // above was written to fix. Adding an optional key needs no version bump for
  // the same reason: README:153 rejects a spec whose version differs from the
  // stored one, so `version: 1` below must stay 1.
  lastResultSummary: z.string().nullish(),
  updatedAt: z.string(),
});

const spec = defineDomain({
  name: 'agint_cron',
  version: 1,
  tables: { cron_state: { valueSchema: cronStateSchema } },
});

function apply(ctx, config) {
  // Persisted state domain. Opened lazily; if it fails to open (or is empty on
  // first boot) we degrade to in-memory-only (the previous behaviour) rather
  // than blocking the scheduler.
  let domain = null;
  let domainError = null;
  let disposed = false;
  // 事件触发桥（2026-11-12 评估报告 §七 步骤 1）。默认不挂 —— 见下方 enabled 守卫。
  let eventBridge = null;
  const detachEventBridge = () => {
    if (!eventBridge) return;
    try { eventBridge.dispose(); } catch { /* 卸载互不连坐 */ }
    eventBridge = null;
  };

  // ── 事件桥的挂载状态（2026-12-03，提案 268d0850）──────────────────────
  //
  // ⛔ 这里修的是一个**静默失聪 16 天**的真事故。旧实现在 apply 期只 `ctx.get`
  //    取一次 `agint.eventBus.subscribe`：宿主里 agint-event-bus 的 provide 晚于
  //    本插件的 apply（同一 group 内子项顺序不保证）⇒ 取到 null ⇒ attach 失败
  //    ⇒ 整个进程生命周期 attached=false 且**永不重试**，只有一行 console.warn。
  //    生产证据：skills-change 的 deliveries 自 2026-11-17T11:50 起只含
  //    agint-curator、不含 agint-cron；策展事件快路径停了 16 天没人发现。
  //
  // 修法与 agint-diagnosis（lib/index.js ensureSandboxSubscription）同一范式：
  //    取不到 ⇒ 留痕（phase/lastError/attempts）+ 退避重试，**可用即挂**。
  //    订阅句柄只在 attach 成功时存在 ⇒ 重试天然幂等（失败先 dispose 再重建）。
  const EVENT_TRIGGER_RETRY_MIN_MS = 5_000;
  const EVENT_TRIGGER_RETRY_MAX_MS = 60_000;
  let eventTriggerRetryHandle = null;
  const eventTriggerState = {
    enabled: false,          // 由 config 决定，见 apply 末尾
    phase: 'disabled',       // disabled | pending | attached | disposed
    attempts: 0,
    lastError: null,
    lastAttemptAt: null,
    attachedAt: null,
    nextRetryAt: null,
    retryDelayMs: 0,
    recovered: 0,
  };

  function clearEventTriggerRetry() {
    if (eventTriggerRetryHandle === null) return;
    try { eventTriggerRetryHandle?.dispose?.(); } catch { /* noop */ }
    if (typeof eventTriggerRetryHandle === 'number') clearTimeout(eventTriggerRetryHandle);
    eventTriggerRetryHandle = null;
    eventTriggerState.nextRetryAt = null;
  }

  /**
   * 排一次重试。指数退避 5s→10s→…→60s 封顶，**不设次数上限**：
   * bus 可能在任何时刻才 active（宿主懒加载/重排），放弃重试就等于回到旧 bug。
   * 每次重试只做一次同步 `ctx.get` + 可能一次 subscribe，成本可忽略。
   */
  function scheduleEventTriggerRetry() {
    if (disposed || !eventTriggerState.enabled) return;
    if (typeof ctx.setTimeout !== 'function') return; // 无 timer 注入：留在 pending，由 health() 报红
    clearEventTriggerRetry();
    const n = Math.max(1, eventTriggerState.attempts);
    const wait = Math.min(EVENT_TRIGGER_RETRY_MAX_MS, EVENT_TRIGGER_RETRY_MIN_MS * 2 ** Math.min(6, n - 1));
    eventTriggerState.retryDelayMs = wait;
    eventTriggerState.nextRetryAt = new Date(Date.now() + wait).toISOString();
    eventTriggerRetryHandle = ctx.setTimeout(() => {
      eventTriggerRetryHandle = null;
      eventTriggerState.nextRetryAt = null;
      ensureEventTriggerBridge();
    }, wait);
  }

  /** 可用即挂：幂等；已挂上返回 true，取不到 service 就留痕 + 排重试。 */
  function ensureEventTriggerBridge() {
    if (!eventTriggerState.enabled || disposed) return false;
    if (eventBridge && eventBridge.status().attached) return true;
    const get = (k) => {
      try { return typeof ctx.get === 'function' ? ctx.get(k) : null; } catch { return null; }
    };
    const subscribe = get('agint.eventBus.subscribe');
    const publish = get('agint.eventBus.publish');
    const inspect = get('agint.eventBus.inspect');
    eventTriggerState.attempts += 1;
    eventTriggerState.lastAttemptAt = new Date().toISOString();
    if (typeof subscribe !== 'function') {
      eventTriggerState.phase = 'pending';
      eventTriggerState.lastError =
        'agint.eventBus.subscribe 尚不可用（提供方未 active）；事件快路径未挂上，cron 兜底照常';
      console.warn('[agint-cron:event-trigger] subscribe-unavailable ' + JSON.stringify({
        attempt: eventTriggerState.attempts,
        retryInMs: null,
        reason: eventTriggerState.lastError,
      }));
      scheduleEventTriggerRetry();
      return false;
    }
    // 上一次半挂（subscribe 抛错）可能留下部分订阅：先收回再重建，防重复订阅。
    detachEventBridge();
    eventBridge = createEventTriggerBridge({
      runNow: (id) => {
        const job = jobById.get(id);
        if (!job) return Promise.resolve({ skipped: true, reason: `no job '${id}'` });
        if (job.running) return Promise.resolve({ skipped: true, reason: 'running' });
        // ⛔ 必须回 `{ok,...}`：runOne 没有返回值，原写法恒 undefined ⇒ 桥把每次
        //    事件触发都当失败（2026-12-15 生产取证，见 outcomeOf 的 WHY）。
        return runOne(job).then(() => outcomeOf(job));
      },
      subscribe,
      publish: typeof publish === 'function' ? publish : null,
      inspect: typeof inspect === 'function' ? inspect : null,
      // 降级必须出声：订阅失败不该静默变成「事件触发好像开着」。
      log: (event, extra) => {
        console.warn('[agint-cron:event-trigger] ' + event + ' ' + JSON.stringify(extra ?? {}));
      },
    });
    const attached = eventBridge.attach();
    if (!attached.attached) {
      eventTriggerState.phase = 'pending';
      eventTriggerState.lastError = '订阅调用失败（subscribe 抛错或没有可用 trigger）；cron 兜底照常';
      console.warn('[agint-cron:event-trigger] 事件快路径未挂上 ⇒ 稍后重试，cron 兜底照常 ' + JSON.stringify({
        attempt: eventTriggerState.attempts,
      }));
      detachEventBridge();
      scheduleEventTriggerRetry();
      return false;
    }
    clearEventTriggerRetry();
    eventTriggerState.phase = 'attached';
    eventTriggerState.lastError = null;
    eventTriggerState.attachedAt = new Date().toISOString();
    eventTriggerState.retryDelayMs = 0;
    eventTriggerState.recovered += Number(attached.recovered) || 0;
    console.info(`[agint-cron:event-trigger] attached（第 ${eventTriggerState.attempts} 次尝试，recovered=${attached.recovered}）`);
    return true;
  }

  ctx.effect(() => {
    return () => {
      disposed = true;
      eventTriggerState.phase = 'disposed';
      // 重试 timer 与桥上的去抖 timer 一起收回，否则卸载后还会去跑一个不存在的 job。
      clearEventTriggerRetry();
      // ⛔ 桥上挂着两条订阅和可能待发的去抖 timer。不收回就是野订阅：
      //   进程里还在收事件、还会去 runNow 一个已经不存在的 job。
      detachEventBridge();
      if (domain) return domain.close();
    };
  });
  const ready = ctx.storageDomain.open(spec).then(
    (d) => {
      if (disposed) {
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
  const stateTable = async () => {
    if (disposed) throw new Error('agint-cron: disposed');
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error('agint-cron: domain unavailable');
    return d.table('cron_state');
  };
  const jobs = compileJobs().map((j) => ({
    ...j,
    lastRunAt: null,
    lastResult: null,
    lastError: null,
    lastResultSummary: null,
    running: false,
  }));
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const bootTime = Date.now();

  // 行动 #2a（2026-09-28）：宿主原生调度桥。job 表静态快照；宿主 dsh-schedule
  // 在首次 validateSchedules / mirrorCatalog 时懒加载（失败降级 hostAvailable:false，
  // 不影响 tick 执行）。cron 语义与宿主 canonicalizeCronExpression 对齐。
  const hostSchedule = createHostBridge({
    getService: (n) => (typeof ctx.get === 'function' ? ctx.get(n) : null),
    jobs: jobs.map((j) => ({ id: j.id, schedule: j.schedule })),
  });
  console.info(
    '[agint-cron] host-schedule bridge ' + JSON.stringify(hostSchedule.status()) +
    '（宿主 dsh-schedule 懒加载；cron_list 可查 hostSchedule 面）',
  );

  // D5 迁移（2026-10-21）：预热宿主 cron 规则引擎。
  // 引擎装好后，nextFire/lastFire 这两个**同步**调用点就走上游 dsh-schedule
  // （Temporal 日历 + IANA 时区），不再用自研的分钟粒度暴力扫描。
  // 预热是异步的：第一轮 tick 之前没装上也不影响 —— cron.js 会自动回落自研实现。
  void Promise.resolve(hostSchedule.ensureHost?.())
    .then(() => {
      const eng = getHostCronEngine();
      console.info(
        '[agint-cron] host cron engine ' + (eng ? 'ready（时刻计算走上游 dsh-schedule）' : 'unavailable（回落自研实现）'),
      );
    })
    .catch(() => { /* 宿主模块缺席 ⇒ 保持自研回落，不阻断 */ });

  // Hydrate persisted lastRunAt/lastResult/lastError per job so a rebooted
  // host does not report every job as never-run. The domain opens async, so we
  // update the job objects in place once ready; jobs start null (previous
  // behaviour) and are patched when the domain settles.
  ready.then((d) => {
    if (!d) return;
    const table = d.table('cron_state');
    for (const [jobId, rec] of table.entries()) {
      const job = jobById.get(jobId);
      if (!job) continue;
      if (rec.lastRunAt) job.lastRunAt = new Date(rec.lastRunAt).getTime();
      // 2026-10-07：存量记录里存在 lastResult='ok' 与 lastError 并存的脏数据
      // （失败分支不清 lastResult 的历史遗留）。hydrate 以 lastError 为准 ——
      // 否则重启后污染原样搬进内存，下一轮 list() 继续报假绿。
      if (rec.lastError) job.lastError = { message: rec.lastError };
      if (rec.lastResult === 'ok' && !rec.lastError) job.lastResult = { ok: true, restored: true };
      // `.nullish()` in cronStateSchema means a record written before this field
      // existed parses to `undefined` here — normalise to null for the tool face.
      if (rec.lastResultSummary !== undefined) job.lastResultSummary = rec.lastResultSummary;
    }
  }).catch(() => { /* domain unavailable or empty — jobs stay in-memory-only */ });

  // 60-second tick. Disposer registered so the interval is cleaned up on
  // fiber disposal (graceful shutdown or reload).
  const tickHandle = ctx.setInterval(() => void tick(), 60_000);
  ctx.effect(() => tickHandle.dispose);

  // ── 心跳旁路（提案 35744895）──────────────────────────────────────────────
  // 主 tick 的 `tickRunning` 在长跑 job 期间恒为 true，后续 tick 被抑制到
  // STALL_MS 才接管。看门狗每 30 分钟一次，正好落在盲区里 —— 监控自己先瞎。
  // 这条独立 interval 不读 tickRunning，因此长跑期间仍能在 ≤60s 内触发。
  //
  // ⛔ 为什么它安全（写竞争面）：
  //   · diagnosis-watchdog 的 action 只调 stats() 读占用率，不写任何业务存储域；
  //   · runOne 唯一写点是 persistJobState → agint_cron 域自己的那一行，
  //     下面给它加了进程内串行写队列，与并发的另一个 job 的 state 写不互相覆盖；
  //   · 心跳与主 tick 永不碰同一个 job：policyEnabled 时 tick() 会跳过它。
  // ⛔ 不要把这个集合扩到会写业务存储域的 job：three-state-audit §10 的存储是
  //    整单元 last-write-wins，并发写会静默丢数据（不是报 EPERM 那种可见故障）。
  const policyEnabled = () => config?.tickPolicy?.enabled !== false;
  const heartbeatMs = config?.tickPolicy?.heartbeatMs ?? 60_000;
  const heartbeatHandle = ctx.setInterval(() => { void heartbeatTick(); }, heartbeatMs);
  ctx.effect(() => heartbeatHandle.dispose);

  async function heartbeatTick() {
    if (!policyEnabled()) return; // kill-switch：watchdog 回归主 tick
    const job = jobById.get(HEARTBEAT_JOB);
    if (!job || job.running) return;
    if (!isDue(job.parsed, job.lastRunAt, Date.now())) return;
    try {
      await runOne(job);
    } catch (error) {
      console.error(
        '[agint-cron] heartbeat error for ' + HEARTBEAT_JOB + ': ' +
        (error && error.message ? error.message : String(error)),
      );
    }
  }

  // Service resolution map: jobs receive a snapshot of common host services
  // they need. Resolved lazily at tick time so services are available by then.
  const services = () => ({
    'agint.memory': ctx.get('agint.memory'),
    'agint.wiki': ctx.get('agint.wiki'),
    'agint.metrics': ctx.get('agint.metrics'),
    'agint.evolve': ctx.get('agint.evolve'),
    // 进化记忆域（ledger-anchor job 的 `evo.ledger.anchor` 从这里来）。懒解析；
    // agint-evolution-memory 未挂载时为 undefined → job 出声报错（该 job 不允许静默）。
    // ⛔ 别再漏这行：jobs.js 的 ledger-anchor 读的就是这个键，缺了它每次必报
    //   "not available"（2026-10-03 手工 runNow 实测钉死，test/ 的 stub 直传 services 遮住了这个洞）。
    'agint.evolution': ctx.get('agint.evolution'),
    'agint.toolStats': ctx.get('agint.toolStats'),
    'agint.dream': ctx.get('agint.dream'),
    'agint.promptSDK': ctx.get('agint.promptSDK'),
    'agint.skillAutocreate': ctx.get('agint.skillAutocreate'),
    'agint.curator': ctx.get('agint.curator'),
    'agint.curriculum': ctx.get('agint.curriculum'),
    // P2-2 技能图谱（mountOrder 28）。ctx.get 在 tick 时懒解析，晚挂载也能取到；
    // 未挂载时为 undefined → skill-graph-weekly job 走 soft-skip 不报错。
    'agint.skillGraph': ctx.get('agint.skillGraph'),
    // 诊断域看门狗（2026-09-26 事故后新增）：job 用它读各表占用率与 report()
    // 频率熔断状态（trips/recent）。同样懒解析；agint-diagnosis 未挂载时为
    // undefined → job 返回 {skipped:true} 而非报错。
    'agint.diagnosis.stats': ctx.get('agint.diagnosis.stats'),
    // 闭环引擎驱动（2026-09-27 新增 job evolution-cycle）。懒解析；
    // agint-evolution-driver 未挂载时为 undefined → job soft-skip 不报错。
    'agint.evolutionDriver': ctx.get('agint.evolutionDriver'),
    // 美的神谕层（2026-09-27 新增 job oracle-daily/weekly/monthly）。懒解析；
    // agint-aesthetic-oracle 未挂载（含 kill-switch enabled:false ⇒ 不 provide）
    // 时为 undefined → job soft-skip 不报错（§6.4：kill-switch 秒级可逆）。
    'agint.aestheticOracle': ctx.get('agint.aestheticOracle'),
    // P1-1 记忆 provider（阶段 3 定期健康检查，2026-10-01 新增 job
    // memory-provider-health）。懒解析；agint-memory-provider 未挂载时为
    // undefined → job soft-skip 不报错（该插件稳定性标记为 experimental）。
    'agint.memoryProvider': ctx.get('agint.memoryProvider'),
    // 多源输入网关看门狗（2026-10-09 新增 job input-gateway-watchdog）。
    // 读 `getStatus()` 巡检四个 Channel 的采集活性。懒解析；agint-input-gateway
    // 未挂载时为 undefined → job 返回 {skipped:true} 而非报错。
    // ⛔ 别再漏这行：jobs.js 的 input-gateway-watchdog 读的就是这个键 ——
    //   services 是白名单而非 ctx 全量透传（2026-10-09 加 job 时实测踩到：
    //   只改 jobs.js 会让该 job 每天报 skipped，症状与「网关没跑」一模一样）。
    'agint.inputGateway': ctx.get('agint.inputGateway'),
    sessionPersistence: ctx.get('sessionPersistence'),
    // Phase-3 轨道 C（spec-index-refresh）：审计要读**仓库里的** docs/specs/。
    // ⛔ 这不是宿主服务，是一个路径 —— 用 config 传，不进 ctx.get。
    //   默认为空 ⇒ job 走 REPO_ROOT_UNKNOWN soft-skip，而不是去猜一个目录
    //   （猜错 =  audits 另一份仓库的索引，报出一堆假的漂移，比不跑更坏）。
    'agint.repoRoot': config?.repoRoot ?? null,
    // 工作区指令体积哨兵（2026-10-18 新增 job agents-size-guard）。同样是 config
    // 而非宿主服务：被核文件与报告目录是**机器私有绝对路径**，不进 ctx.get。
    // ⛔ 别漏这行 —— 与 input-gateway-watchdog 同一个洞（2026-10-09 实测）：
    //   services 是白名单而非 ctx 全量透传，只改 jobs.js 会让该 job 每天抛
    //   "未配置 agint-cron.config.agentsSizeGuard.file"，症状与「哨兵没跑」一样。
    'agint.agentsSizeGuard': config?.agentsSizeGuard ?? null,
    // 命题自动跟踪重判（2026-11-29 新增 job prop-watch）。同样是 config 而非
    // 宿主服务：被跑的脚本与工作目录都是**机器私有绝对路径**，不进 ctx.get。
    // ⛔ 别漏这行 —— 与 input-gateway-watchdog 同一个洞（2026-10-09 实测）：
    //   services 是白名单而非 ctx 全量透传，只改 jobs.js 会让这个 job 每天抛
    //   「未配置 agint-cron.config.propWatch」，症状与「命题没在跟踪」一模一样。
    'agint.propWatch': config?.propWatch ?? null,
    // A/B 实验观察打分（2026-11-18 新增 job abtest-observe）。懒解析；
    // 未挂载时为 undefined → job soft-skip。⛔ 白名单纪律：只改 jobs.js
    // 不加这几行，job 会天天 skipped（input-gateway 同款洞，2026-10-09 实测）。
    'agint.abtest': ctx.get('agint.abtest'),
    // 只取 stats 子键（diagnosis.stats 同款先例）：observe job 只读变体清单。
    // ⛔ 别取伞键 agint.population —— 会让 check-wiring A2 把 population 全部
    //   模型平面服务面（promote/cull/fixate 等 9 个）判成死方法（2026-11-18 实测）。
    'agint.population.stats': ctx.get('agint.population.stats'),
    'agint.eventBus.publish': ctx.get('agint.eventBus.publish'),
    // ── 存储回收（2026-12-16）─────────────────────────────────────────────
    // 回收清单按**扁平键**取：storage-prune.js 的 pruneSteps 用的是
    // `agint.<域>.prune`，取不到就记 skipped（缺席是常态，不报错）。
    // ⛔ 白名单纪律：只改 jobs.js 不加这几行，周回收会永远报
    //   「not available」而看起来像「各域没提供 prune」（input-gateway 同款洞）。
    'agint.eventBus.prune': ctx.get('agint.eventBus.prune'),
    'agint.trajectory.prune': ctx.get('agint.trajectory.prune'),
    'agint.metrics.prune': ctx.get('agint.metrics.prune'),
    'agint.toolStats.prune': ctx.get('agint.toolStats.prune'),
    // 回收策略（dryRun / storageRoot / tmpMaxAgeHours）是**配置**不是宿主服务：
    // 默认 dryRun=true，只有显式写 dryRun:false 或落 apply-once 标记才真删。
    'agint.storagePrune': config?.storagePrune ?? null,
    // 存储体量日度量的覆盖项（storageRoot / snapshotPath）。同样走 config。
    'agint.storageGuard': config?.storageGuard ?? null,
    // 宿主子会话三件套：observe 的执行器/judge 走 agents.create + startActivation，
    // 模型路由走 agentDefaultModel（K114：meta.agentPreset 必传）。
    'host.agents': ctx.get('agents'),
    'host.subagents': ctx.get('subagents'),
    'host.agentDefaultModel': ctx.get('agentDefaultModel'),
  });

  // Jobs in one tick run to completion, in declaration order. Previously each
  // was fired with `void runOne(job)` (fire-and-forget), so completion order
  // was just whichever action happened to finish first. Measured on the
  // 2026-09-18 10:10 wake-up backfill: observe 10:10:54 → release 10:10:55 →
  // aggregate 10:11:30. The pass that *generates* candidates landed 36s AFTER
  // the pass that releases them, so everything it created missed that bus and
  // waited for the next one (next day 05:45, or the next wake-up) — collapsing
  // the deliberate 30-minute gap (aggregate 05:15 → release 05:45, see jobs.js；
  // 2026-09-28 重排前是 04:45 → 05:15）into roughly a day.
  //
  // A serialised tick can outlive the 60s interval, so re-entrant ticks are
  // suppressed. STALL_MS is the watchdog for a wedged job (e.g. a provider
  // that ignores the abort signal): without it `tickRunning` would never clear
  // and the scheduler would stop for good — worse than the old shape, where a
  // wedged job only ever blocked itself. On takeover the stale tick bails out
  // between jobs, and `job.running` still guards the wedged job from a
  // duplicate start.
  //
  // 2026-11-14：分层后 STALL_MS 不再是「长跑期间的唯一出路」。
  // fast 层串行跑完才轮到 heavy 层，所以长跑 job 挡不住短 job；心跳另走旁路。
  // 这 15 分钟现在只兑付「真的卡死」这一件事，语义回到它本来该有的样子。
  const STALL_MS = 15 * 60_000;
  let tickRunning = false;
  let tickStartedAt = 0;
  let tickGen = 0;

  async function tick() {
    const now = Date.now();
    if (tickRunning) {
      if (now - tickStartedAt < STALL_MS) return; // a tick is already in flight
      console.error(
        '[agint-cron] tick in flight for ' + Math.round((now - tickStartedAt) / 60_000) +
        ' min — taking over (a job is presumably wedged; job.running still guards it)',
      );
    }
    const gen = ++tickGen;
    tickRunning = true;
    tickStartedAt = now;
    try {
      // 先把本轮 due 的 job 收集齐，再分层执行。收集阶段与原来的逐条判定等价：
      // 原实现也用 tick 开头捕获的同一个 `now`，且前面的 job 不会改后面的 lastRunAt。
      const due = [];
      for (const job of jobs) {
        if (gen !== tickGen) return; // superseded by a newer tick — abandon this pass
        if (!job.id) continue; // (already filtered, but keep types)
        // 心跳已交给独立通道。⛔ 不跳过就会两边各跑一次同一个 job。
        if (policyEnabled() && job.id === HEARTBEAT_JOB) continue;
        try {
          // Backfill-aware due check (replaces the old nextFire-from-lastRun
          // logic that silently skipped weekly jobs whose narrow fire window
          // fell inside the host's offline hours). isDue() fires a job whose
          // most-recent scheduled occurrence is strictly after its last run —
          // which backfills a never-run job once on boot and catches up a
          // weekly that slipped past while the host was offline, without ever
          // double-firing the same occurrence.
          if (!isDue(job.parsed, job.lastRunAt, now)) continue;
          if (job.running) continue; // skip if previous run still in flight
          due.push(job);
        } catch (error) {
          console.error('[agint-cron] tick error for ' + job.id + ': ' + (error && error.message ? error.message : String(error)));
        }
      }

      // fast 先、heavy 后。两层内部都是 `due` 的原声明顺序 ⇒ 依赖链不断。
      // kill-switch 关闭时 ordered === due，逐字退回旧的单链串行行为。
      const ordered = policyEnabled()
        ? [
          ...due.filter((j) => !HEAVY_LANE.has(j.id)),
          ...due.filter((j) => HEAVY_LANE.has(j.id)),
        ]
        : due;

      for (const job of ordered) {
        if (gen !== tickGen) return; // superseded by a newer tick — abandon this pass
        // 收集到执行之间，旁路或 runNow 可能已抢先启动同一个 job。
        if (job.running) continue;
        try {
          // Run to completion before the next job is considered.
          await runOne(job);
        } catch (error) {
          console.error('[agint-cron] tick error for ' + job.id + ': ' + (error && error.message ? error.message : String(error)));
        }
      }
    } finally {
      if (gen === tickGen) tickRunning = false;
    }
  }

  // 2026-10-19：宿主 storage 的 atomic write 在 Windows 上会撞 EPERM。
  // 取证：dsh-storage-json/lib/index.js:25-40 是「写 .<uuid>.tmp → rename 覆盖目标」；
  // rename 撞上同一文件的另一个读者/写者即 EPERM（Windows 不允许替换被打开的文件）。
  // 实测（本机 storages 目录，复刻宿主同一套 writeAtomic）：
  //   · 单进程串行 60/60 成功 ⇒ 不是权限问题，是竞态；
  //   · 单进程内 8 并发 × 10 轮：54/80 成功、26/80 EPERM；
  //   · 8 worker_threads × 40：247/320 成功、73/320 EPERM。
  // 生产实证：curator-weekly 2026-10-18 23:00 EPERM，2026-10-19 手工重跑即 OK。
  //
  // 只对**这一类**瞬时错误重试：EPERM/EBUSY/EACCES 且发生在 rename/写盘语境。
  // 其余错误原样抛出 —— 用「重试」掩盖真错误 = 把故障换成静默失真。
  const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
  const RETRY_MAX = 3;      // 首次 + 2 次重试
  const RETRY_BASE_MS = 150;

  function isTransientWriteError(error) {
    const code = error?.code;
    if (typeof code !== 'string' || !RETRYABLE_CODES.has(code)) return false;
    // 只认写盘语境：rename 覆盖 / 打开 tmp / 写文件。只读失败不该重试。
    const msg = String(error?.message ?? '');
    return /rename|write|open|unlink|rm\b/i.test(msg);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function runOne(job) {
    job.running = true;
    const startedAt = new Date().toISOString();
    try {
      let result = null;
      for (let attempt = 1; ; attempt += 1) {
        try {
          result = await job.action(services());
          break;
        } catch (error) {
          if (attempt >= RETRY_MAX || !isTransientWriteError(error)) throw error;
          const waitMs = RETRY_BASE_MS * 2 ** (attempt - 1);
          console.warn(`[agint-cron] ${job.id} 写盘瞬时错误 ${error.code}，${waitMs}ms 后重试（${attempt}/${RETRY_MAX - 1}）`);
          await sleep(waitMs);
        }
      }
      job.lastResult = { ok: true, startedAt, result };
      job.lastError = null;
    } catch (error) {
      job.lastError = { startedAt, message: error && error.message ? error.message : String(error) };
      // 2026-10-07 假绿记账修复：失败必须把 lastResult 清掉。此前失败分支不清，
      // 一次成功留下的 lastResult 会一直留着；落盘时于是 lastResult='ok' 与
      // lastError=<本轮错误> 并存 —— list() 的 lastOk 读 lastResult 先命中，报 true，
      // health() 一并报 healthy。实证（生产存储 DSH_HOME/storages/agint_cron.json →
      // cron_state['skill-autocreate-aggregate']）：2026-10-07 05:15 写盘 EPERM，
      // 同一条记录 lastResult='ok' + lastError='EPERM: ... rename ...'。
      job.lastResult = null;
      console.error('[agint-cron] job ' + job.id + ' failed: ' + job.lastError.message);
    } finally {
      job.lastRunAt = Date.now();
      job.running = false;
      await persistJobState(job).catch(() => { /* state write must never break the run */ });
    }
  }

  // Job outcomes were reduced to the single string 'ok' on the way to disk, so
  // "what did it actually do?" was unanswerable after a restart. This extracts
  // a small, strictly structural summary: only fields that are provably present
  // are copied, nothing is inferred, and an unrecognised shape degrades to the
  // list of keys it returned. Must never throw — a failed summary degrades to
  // null, per the same "state write must never break the run" rule below.
  const SUMMARY_MAX_BYTES = 2000;
  const PREVIEW_MAX = 10;

  function summarizeResult(result) {
    try {
      if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
      const actions = Array.isArray(result.actions) ? result.actions : null;
      const report = result.report && typeof result.report === 'object' ? result.report : null;
      const summary = {};
      if (report && typeof report.scanned === 'number') summary.scanned = report.scanned;
      if (report && report.counts && typeof report.counts === 'object') summary.counts = report.counts;
      if (actions) {
        summary.actionsTotal = actions.length;
        summary.actionsPreview = actions.slice(0, PREVIEW_MAX).map((a) => {
          const o = a && typeof a === 'object' ? a : {};
          return {
            id: o.id ?? null,
            action: o.action ?? null,
            from: o.from ?? null,
            to: o.to ?? null,
            reason: o.reason ?? null,
          };
        });
      }
      if (Object.keys(summary).length === 0) {
        summary.keys = Object.keys(result).slice(0, 10);
        // 退化到 keys 时把顶层标量值一起搬上。「跑过、返回了这些键」回答不了
        // 「做了什么」—— 2026-10-04 实测：observe 与 anchor 都落这条分支，
        // observing=0 / anchored=true / commit=… 全部只余键名。数组/对象仍留给
        // 显式 result.summary 约定通道（nothing is inferred 不破：值一律原样抄）。
        for (const k of summary.keys) {
          const v = result[k];
          const t = typeof v;
          if (t === 'number' || t === 'boolean') summary[k] = v;
          else if (t === 'string') summary[k] = v.length > 120 ? v.slice(0, 120) + '…' : v;
        }
      }
      // 2026-09-29：约定式摘要通道。
      // 判据与本函数完全一致 —— 只搬「显式约定」的结构，**不猜**任何 job 特有字段
      //（nothing is inferred，见头注释）。job 想让运行结果在重启后仍可读，就自己放
      // `result.summary`，cron 只做限长搬运。
      //
      // 起因：evolution-cycle 的 commit 阶段 policyDecision 完全不可见 —— 它只出现在
      // driver 发的事件里，而事件未落盘；cron 这边又只写 Object.keys(result)。
      // 顶层那个 `policyDecision` 是**提案阶段**的 variant.policy_decision，与 commit
      // 阶段的决策不是一回事，抄它会得到误导性的答案。
      if (result.summary && typeof result.summary === 'object' && !Array.isArray(result.summary)) {
        // 先单独试一次可序列化性：job 的 summary 若含循环引用，不能连带把上面
        // 已经摘好的 scanned / counts / actions 一起拖成 null。
        let safe = true;
        try { JSON.stringify(result.summary); } catch { safe = false; }
        summary.result = safe ? result.summary : '[unserializable]';
      }
      const json = JSON.stringify(summary);
      // Never slice mid-JSON — an unparseable summary is worse than a marker.
      if (json.length > SUMMARY_MAX_BYTES) return JSON.stringify({ truncated: true, bytes: json.length });
      return json;
    } catch {
      return null;
    }
  }

  // Best-effort persist of a job's run state to the cron_state domain so a
  // later process restart can hydrate lastRunAt/lastResult/lastError. Failures
  // are swallowed: the in-memory state is authoritative for the current run.
  //
  // 2026-11-14：心跳旁路让两个 job 可能同时走到这里。dsh 存储域是「读内存态
  // → 改 → 整单元重写」；两次并发 put 会各自基于同一份旧快照，后写的盖掉先写的，
  // 且**不报任何错**（不是 Windows EPERM 那种可见竞态）。用一条进程内 promise
  // 链把所有 put 串行化。record 必须在入队前快照，否则排队期间 job 状态已变。
  let stateWriteTail = Promise.resolve();
  async function persistJobState(job) {
    const record = {
      lastRunAt: job.lastRunAt ? new Date(job.lastRunAt).toISOString() : null,
      // 2026-10-07：lastError 优先。即便内存里两者意外并存，也绝不把失败落成 'ok'。
      // 'error' 是新值域 —— schema 是 z.string().nullable()，旧记录仍解析得过；
      // hydrate 侧只认 'ok'，所以老读取方遇 'error' 会当作「无结果」，方向安全。
      lastResult: job.lastError ? 'error' : (job.lastResult ? 'ok' : null),
      lastError: job.lastError ? job.lastError.message : null,
      // 摘要跟着 lastResult 走：失败轮不留上一轮的结果摘要。
      lastResultSummary: job.lastError ? null : (job.lastResult ? summarizeResult(job.lastResult.result) : null),
      updatedAt: new Date().toISOString(),
    };
    const write = stateWriteTail.then(async () => {
      const table = await stateTable();
      await table.put(job.id, record);
    });
    // 2026-12-05：摘要原本只写进盘，内存态一直是 null ⇒ 本轮刚跑完的 job 在
    // `cron_list` / `health` 里查不到「刚才做了什么」，要等重启 hydrate 才有值。
    // 摘要本来就是这次刚算出来的，回填内存没有额外推断，只是让两个出口一致。
    job.lastResultSummary = record.lastResultSummary;
    // 一次写失败不能把后续写永久堵死；错误仍由 runOne 的 .catch 吞掉。
    stateWriteTail = write.catch(() => {});
    return write;
  }

  // ── 事件触发桥（默认关闭）──────────────────────────────────────────────
  //
  // 为什么默认关：事件快路径是**行为变更**（策展 / 复盘可能被更频繁唤起）。
  // 开之前必须满足「cron 兜底照常」—— 桥只加一条更快的触发路径，**永不删 cron job**
  // （桥的 status.cronRetained 恒 true，这是契约，不是开关）。
  //
  // 为什么必须显式 enabled===true：`config.eventTrigger` 缺失、空对象、key 写错
  // 一律按「关」处理。少挂一条订阅的成本是零，误开的成本是跑飞一轮全量策展。
  const eventTriggerCfg = config?.eventTrigger ?? {};
  eventTriggerState.enabled = eventTriggerCfg.enabled === true;
  eventTriggerState.phase = eventTriggerState.enabled ? 'pending' : 'disabled';
  // apply 期先试一次（bus 若已 active 就当场接上）；接不上不是终点 ——
  // ensureEventTriggerBridge 会退避重试到挂上为止（见上方状态注释）。
  if (eventTriggerState.enabled) ensureEventTriggerBridge();

  ctx.provide('agint.cron', {
    list() {
      const now = Date.now();
      return jobs.map((j) => ({
        id: j.id,
        name: j.name,
        schedule: j.schedule,
        description: j.description,
        lastRunAt: j.lastRunAt ? new Date(j.lastRunAt).toISOString() : null,
        nextRunAt: nextFire(j.parsed, new Date(j.lastRunAt ?? bootTime))?.toISOString() ?? null,
        // 2026-10-07：错误优先。有 lastError 一律报 false，不让残留的 lastResult 盖住。
        lastOk: j.lastError ? false : (j.lastResult ? true : null),
        lastError: j.lastError ? j.lastError.message : null,
        lastResultSummary: j.lastResultSummary ?? null,
        running: j.running,
      }));
    },

    async runNow(id) {
      const job = jobById.get(id);
      if (!job) throw new Error(`agint-cron: no job '${id}'`);
      if (job.running) throw new Error(`agint-cron: job '${id}' already running`);
      await runOne(job);
      // lastError 在内存里是 { startedAt, message } 对象（L265），而本工具输出
      // schema 声明 oneOf [string, null] ⇒ 原样返回会校验失败（matched 0），
      // 恰好把「为什么失败」这条最该看见的信息吞掉（2026-10-04 实测两次撞上）。
      // 出口统一转字符串；render 的 FAILED 分支因此恢复可用。
      const err = job.lastError;
      return { ok: job.lastError === null, lastResult: job.lastResult, lastError: err ? (err.message ?? String(err)) : null };
    },

    health() {
      const now = Date.now();
      const issues = [];
      // 2026-10-07：上轮失败的 job 单开一条通道，**只报不拦**（老板当日拍板口径）。
      // 为什么不能塞进 issues：`healthy = issues.length === 0` —— 塞进去就等于
      // 「有失败 ⇒ 不健康」，那是另一个语义，会连锁影响 agint-metrics / agint-evolve /
      // agint-curator 三处消费方。issues 的语义保持原样：只装 stale / overdue。
      // 2026-11-08（提案 cdf41d63）：失效拆两个维度 ——
      //   staleOverdue  = 过期未跑（本数组 = issues，历史别名保留，语义不变）
      //   staleInactive = 久未活动（距上次运行 > 2 个调度周期，见 lib/staleness.js）
      // healthy 仍只看过期维度：久未活动是观测信号，不改 healthy（沿用「只报不拦」口径）。
      const staleInactive = [];
      const failures = [];
      const status = jobs.map((j) => {
        const last = j.lastRunAt ?? bootTime;
        const expected = nextFire(j.parsed, new Date(last));
        const overdueMs = expected ? Math.max(0, now - expected.getTime()) : 0;
        // A job is stale if its expected run is more than 1.5 windows overdue.
        const windowMs = expected && j.lastRunAt ? expected.getTime() - (j.lastRunAt ?? expected.getTime()) : 7 * 86_400_000;
        const stale = j.lastRunAt === null ? (now - bootTime > windowMs * 2) : (overdueMs > windowMs * 0.5);
        if (stale) issues.push({ id: j.id, reason: 'overdue by ' + Math.round(overdueMs / 60_000) + ' min' });
        // 久未活动：独立维度。周期 = 相邻两次触发的间隔；从未运行的 job 从启动时刻起算。
        const inact = classifyInactivity({
          now,
          lastRunAt: j.lastRunAt,
          bootTime,
          expectedNextRunAt: expected ? expected.getTime() : null,
        });
        if (inact.staleInactive) {
          staleInactive.push({
            id: j.id,
            reason: 'inactive for ' + Math.round(inact.inactiveMs / 86_400_000) + ' days (period ' +
              Math.round(inact.periodMs / 86_400_000) + ' d)',
            inactiveMs: inact.inactiveMs,
            periodMs: inact.periodMs,
          });
        }
        const err = j.lastError ? j.lastError.message : null;
        if (err) {
          failures.push({
            id: j.id,
            reason: err,
            lastRunAt: j.lastRunAt ? new Date(j.lastRunAt).toISOString() : null,
          });
        }
        return {
          id: j.id,
          stale,
          // 两个维度分列，别再让下游只能看到一个 stale。
          staleOverdue: stale,
          staleInactive: inact.staleInactive,
          overdueMs,
          inactiveMs: inact.inactiveMs,
          periodMs: inact.periodMs,
          lastRunAt: j.lastRunAt ? new Date(j.lastRunAt).toISOString() : null,
          expectedNextRunAt: expected?.toISOString() ?? null,
          // 每个 job 也带上自己的 lastError，工具面不必再反查 failures。
          lastError: err,
        };
      });
      // 事件快路径的**运行时门禁**（2026-12-03，提案 268d0850 check-A）。
      //
      // 判据：patch 里 eventTrigger.enabled=true ⇒ 桥必须 attached，否则这是
      // 「配置声称开了、实际没通电」的缺陷。生产证据：2026-11-17 → 12-02，
      // 开关是 true，桥却因挂载期竞态永久 attached=false，16 天无人发现。
      //
      // ⛔ 不进 issues、不改 healthy：老板 2026-10-07 拍板 healthy 只看调度时效，
      //    run-state-accounting.test.mjs 有断言钉着。这里给独立的 `blocking`
      //    通道 —— 它是**缺陷**不是**告警**，工具面按 ERROR 渲染、metrics 按 0 落点。
      const bridgeAttached = Boolean(eventBridge && eventBridge.status().attached);
      const eventTriggerGate = {
        enabled: eventTriggerState.enabled,
        attached: bridgeAttached,
        phase: eventTriggerState.phase,
        attempts: eventTriggerState.attempts,
        lastError: eventTriggerState.lastError,
        lastAttemptAt: eventTriggerState.lastAttemptAt,
        attachedAt: eventTriggerState.attachedAt,
        nextRetryAt: eventTriggerState.nextRetryAt,
        ok: !eventTriggerState.enabled || bridgeAttached,
      };
      const blocking = [];
      if (!eventTriggerGate.ok) {
        blocking.push({
          id: 'event-trigger',
          reason: '事件快路径未挂上（eventTrigger.enabled=true）'
            + `: phase=${eventTriggerGate.phase} attempts=${eventTriggerGate.attempts}`
            + `${eventTriggerGate.lastError ? ` lastError=${eventTriggerGate.lastError}` : ''}`,
        });
      }
      return {
        healthy: issues.length === 0,
        issues,
        // 过期维度 = issues（同源同数组）。staleInactive 是新增维度。
        staleOverdue: issues,
        staleInactive,
        failures,
        // 缺陷维度（与 issues/failures 并列，互不改写对方语义）。
        blocking,
        eventTrigger: eventTriggerGate,
        jobs: status,
      };
    },

    // Internal helper for diagnostics; not part of the public surface but
    // useful for the boot-level diagnostic.
    _tickNow() { return tick(); },
    _jobs() { return jobById; },

    // 事件快路径的观测面。未启用时也要能回答「为什么没挂」——
    // 一个只有 attached:false 的 status 会让人去查订阅代码，而原因其实是开关没开。
    eventTrigger: {
      status() {
        // 运行时挂载状态（attempts / nextRetryAt / phase）是本次修复的重点：
        // 旧版只回答 attached，人看不出「在等 bus 还是已经放弃还是压根没开」。
        const runtime = { ...eventTriggerState };
        if (!eventBridge) {
          return {
            generatedAt: new Date().toISOString(),
            attached: false,
            subscribed: 0,
            cronRetained: true,
            triggers: [],
            ...runtime,
            reason: eventTriggerState.enabled
              ? (eventTriggerState.lastError
                ?? '等待 agint.eventBus 就绪；事件快路径未挂上，cron 兜底照常')
              : 'eventTrigger.enabled !== true ⇒ 事件快路径未启用，cron 兜底照常',
          };
        }
        const s = eventBridge.status();
        if (s.attached) return { ...s, ...runtime, attached: true };
        return {
          ...s,
          ...runtime,
          attached: false,
          reason: eventTriggerState.lastError
            ?? 'agint.eventBus.subscribe 不可用或订阅失败 ⇒ 事件快路径关闭，cron 兜底照常',
        };
      },
      triggers() {
        return eventBridge ? eventBridge.status().triggers : [];
      },
      /** 排障用：立刻再试一次挂载（不改开关，不影响 cron 兜底）。 */
      attachNow() {
        return ensureEventTriggerBridge();
      },
    },
    // 分层策略的运行时诊断面。不是 preset 工具，宿主内可查（含 kill-switch 实况）。
    _tickPolicy() {
      return {
        enabled: policyEnabled(),
        heartbeatMs,
        heartbeatJob: HEARTBEAT_JOB,
        heartbeatRunning: jobById.get(HEARTBEAT_JOB)?.running ?? null,
        heavyLane: jobs.filter((j) => HEAVY_LANE.has(j.id)).map((j) => j.id),
        fastLane: jobs.filter((j) => !HEAVY_LANE.has(j.id) && j.id !== HEARTBEAT_JOB).map((j) => j.id),
      };
    },

    // 行动 #2a（2026-09-28）：宿主原生调度桥面。validateSchedules 用宿主
    // canonicalizeCronExpression 校验全部 job；mirrorCatalog 只读镜像宿主
    // schedule.catalog() 的 agint-cron: 前缀条目。全软依赖，宿主未接入时
    // 返回 hostAvailable:false（不影响本调度器）。
    hostSchedule: {
      status: () => hostSchedule.status(),
      validateSchedules: () => hostSchedule.validateSchedules(),
      mirrorCatalog: () => hostSchedule.mirrorCatalog(),
    },
  });
}

export { Config, apply, inject, name };