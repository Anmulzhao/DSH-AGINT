/**
 * Default cron jobs for 智进. Each receives a `services` map of host services
 * it may call. Action failures are caught and logged; they never crash the
 * scheduler.
 *
 * Jobs (as of P4 / Sprint 14；排期于 2026-09-28 重排，见
 * docs/operations/cron-schedule-principles.md)：
 *   memory-decay    Mon 02:30  L1-L4 遗忘扫描
 *   night-dream     daily 03:00 梦境 sweep
 *   metrics-collect daily 04:00 进化指标采集（时间序列）
 *   tool-stats-backfill daily 04:30 D2 工具统计反向回填
 *   prompt-static-check daily 04:45 Prompt SDK 静态检查
 *   skill-autocreate-aggregate daily 05:15 技能候选聚合（LLM 密集）
 *   skill-autocreate-release   daily 05:45 评估桥 + 发布队列
 *   skill-autocreate-observe   daily 06:15 观察期滚动
 *   curator-weekly  Mon 07:00  技能策展（**必须早于 evolve-review**）
 *   evolve-review   Mon 07:30  周复盘报告（数据快照 + 自动发现）
 *   oracle-weekly   Mon 08:00  美谕周报
 *   wiki-lint       Mon 09:30  Wiki 健康检查（断链/矛盾/孤岛）
 *   ledger-anchor   Mon 10:15  Evolution Ledger 外部锚定（git commit，⛔ 不 push）
 *   evolution-cycle Tue 07:00  闭环引擎驱动（复盘之后第一波）
 *   baseline-regression-suite Tue 09:30 mount 通道 baseline 状态
 *   curriculum-weekly Thu 09:30 自主课程：边界探测 → 待练域生成挑战
 *   skill-graph-weekly Fri 09:30 技能图谱周更
 *   oracle-daily    daily 09:00 美谕晨报
 *   oracle-monthly  每月 1 日 10:00 美谕月报
 *   diagnosis-watchdog 每 30min 诊断域看门狗（表占用率 / 频率熔断是否被咬）
 *   input-gateway-watchdog daily 06:00 输入网关四通道采集活性看门狗（补网关自带调度器的盲区）
 *   memory-provider-health daily 08:30 记忆 provider 定期健康检查（阶段 3）
 *   spec-index-refresh 每月 1 日 10:30 协议索引只读巡检（Phase-3 轨道 C）
 *   evolution-reconcile Tue 08:00 闭环取数三方对账（evolution-cycle 之后；Phase -1.1）
 *   outcome-measure   Tue 10:15 进化实测对账：双态跑改动面测试子集量 actualDelta（Phase 1.1 支点 1b）
 *   abtest-observe    daily 06:30 A/B 实验观察打分（候选对→语料→执行+打分→配对 report；LLM 密集，预算帽 60）
 *   prop-watch        daily 11:20 命题自动跟踪重判（扫命题库→拉新证据→重判→追加判定行）
 *   agents-rule-audit daily 12:00 AGENTS.md 引用体检（路径/脚本/服务/cron id 是否还成立）
 *   storage-prune-weekly Sun 07:00 存储回收（各域保留期 + .bak 归档 + 孤儿 tmp；默认 dry-run）
 *   storage-guard-daily  daily 12:30 存储体量日度量（域字节/行数/日增/JSONL/备份；只读）
 *   dsh-surface-watch  daily 07:15 宿主能力面巡检（换版本 / 能力面漂移即报）
 *
 * 排期硬约束（由 test/schedule-layout.test.mjs 强制）：
 *   ① 任意两个 job 不得落在同一分钟（含 daily × weekly 交叉）
 *   ② 相邻触发间隔 ≥15 分钟；LLM 密集型之间 ≥30 分钟
 *   ③ curator-weekly 必须早于 evolve-review（周复盘要吃本周策展报告）
 */

import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseCron, nextFire, lastFire } from './cron.js';
import { auditSpecIndex } from './spec-index-audit.js';
import { auditEvolutionReconcile } from './evolution-reconcile-audit.js';

export const defaultJobs = [
  {
    id: 'memory-decay',
    name: '记忆遗忘扫描',
    schedule: '30 2 * * 1', // Mon 02:30
    description: 'L1-L4 衰减扫描 + 应用降级/清除（weekly）',
    action: async (services) => {
      const memory = services['agint.memory'];
      if (!memory) throw new Error('memory-decay: agint.memory not available');
      const result = await memory.decayScanRun({ apply: true });
      return result;
    },
  },
  {
    id: 'wiki-lint',
    name: 'Wiki 健康检查',
    // 2026-09-28 重排：周日 03:00 → 周一 09:30。
    // ① 原 03:00 与 night-dream（daily 03:00）同分钟撞车；
    // ② 挪到周一白天，lint 结果在老板在线时产出；
    // ③ 不可取周一 09:00 —— 那是 oracle-daily（daily 09:00）的固定位。
    schedule: '30 9 * * 1', // Mon 09:30
    description: '断链/矛盾/孤岛三项检查（weekly）',
    action: async (services) => {
      const wiki = services['agint.wiki'];
      if (!wiki) throw new Error('wiki-lint: agint.wiki not available');
      const report = await wiki.lint();
      return report;
    },
  },
  {
    id: 'ledger-anchor',
    name: 'Ledger 外部锚定',
    // Mon 10:15：排在 evolve-review(07:30) 与 wiki-lint(09:30) 之后、且与
    // oracle-monthly(每月 1 日 10:00) 留足 15 分钟 —— 由 schedule-layout 门禁校验。
    schedule: '15 10 * * 1', // Mon 10:15
    description: '把 evolution_ledger 链头写入 docs 锚点文件并本地提交（§4.4.2；⛔ 不 push）',
    action: async (services) => {
      const evo = services['agint.evolution'];
      if (!evo?.ledger?.anchor) throw new Error('ledger-anchor: agint.evolution.ledger.anchor not available');
      const result = await evo.ledger.anchor();
      // 空链是正常状态（还没有进化入链），不算失败；其余 anchored:false 都要出声。
      if (!result.anchored && result.code !== 'LEDGER_EMPTY') {
        throw new Error(`ledger-anchor: 锚定未完成（${result.code}）${result.detail ? ` —— ${result.detail}` : ''}`);
      }
      return result;
    },
  },
  {
    id: 'frozen-anchor',
    name: 'Frozen 基准集锚定',
    // Mon 10:30：紧随 ledger-anchor(10:15)，语义相邻（都是「把仓库侧事实锚进宿主存储」）。
    // 排期门禁 test/schedule-layout.test.mjs 实测该位满足 ≥15 分间隔（原则②）。
    //
    // ⛔⛔ 为什么必须有这个 job（2026-10-04 取证）：
    //   `agint.evolution.recordFrozenSet` 只能**在宿主内**调 —— dsh 把整个存储域读进内存、
    //   每次 put 用内存态整体重写文件（last-write-wins），独立进程直写会被静默覆盖。
    //   而宿主侧**没有任何现成入口**能调它（已穷举）：
    //     · `/api/` RPC 通道：404（那是 platform 层，宿主服务不走它）
    //     · `agint-evolution-memory/lib/tools.js`：11 个工具全是 log/failure/template 族，
    //       **没有 frozen 工具**（preset 只挂了它，等于没挂）
    //   ⇒ cron job 的 `action(services)` 是唯一在宿主内执行的入口
    //   （先例：ledger-anchor 调 `agint.evolution.ledger.anchor`）。
    schedule: '30 10 * * 1', // Mon 10:30
    description: '读仓库侧 tiering 清单，入账一条 Frozen 基准集快照（只增不改）',
    action: async (services) => {
      const evo = services['agint.evolution'];
      if (!evo?.recordFrozenSet) throw new Error('frozen-anchor: agint.evolution.recordFrozenSet not available');
      // ⛔ repoRoot 未配时必须**显式失败**，不能静默跳过 ——
      //   「没配」与「没有变更」是两件事，混起来等于入账 job 看着成功其实没干活。
      const repoRoot = services['agint.repoRoot'];
      if (!repoRoot) {
        throw new Error('frozen-anchor: agint.repoRoot 未配置（cordis.patch.yml 的 agint-cron 行'
          + ' 需给 repoRoot）—— 无法读仓库侧清单，拒不入账');
      }

      // 聚合 hash 与名单**从仓库侧算**（唯一真源在 eval/；部署位没有 eval/）。
      // 复用 anchor-frozen-set.mjs 的判据层，避免「job 里的算法」与「脚本里的算法」两套口径。
      const { computeFrozenEntry } = await import('./frozen-anchor-core.js');
      const entry = await computeFrozenEntry({ repoRoot });

      // 已入账过同一份快照 ⇒ 不重复写（record() 对同 setId 会抛 frozen-set-already-exists，
      // 而 setId 含毫秒时间戳 ⇒ 每次 cron 跑都是新 id ⇒ 会在表里堆重复行）。
      const list = typeof evo.listFrozenSets === 'function' ? await evo.listFrozenSets() : null;
      if (Array.isArray(list)) {
        const dup = list.find((e) => e?.frozenAggregateHash === entry.frozenAggregateHash);
        if (dup) {
          return { recorded: false, reason: 'already-anchored', setId: dup.setId, ...entry };
        }
      }

      const written = await evo.recordFrozenSet({ ...entry, source: 'cron/frozen-anchor' });
      return { recorded: true, setId: written?.setId ?? null, ...entry };
    },
  },
  {
    id: 'metrics-collect',
    name: '进化指标采集',
    schedule: '0 4 * * *', // daily 04:00
    description: '采集 memory/wiki/cron/rules 健康指标写入时间序列（daily）',
    action: async (services) => {
      const metrics = services['agint.metrics'];
      if (!metrics) throw new Error('metrics-collect: agint.metrics not available');
      const result = await metrics.collect();
      return { count: result.count, collectedAt: result.collectedAt };
    },
  },
  {
    // P0-2 技能策展（Sprint 14 阶段 1）：每周策展。
    // - 2026-09-28 重排：Sun 02:00 → Mon 07:00 —— 仍刻意排在 evolve-review
    //   （现在周一 07:30）**之前**，让周复盘能吃到本周的策展报告
    //   （P0-2 §2.2 / §8.1 run_before_evolve_review）。
    // - 插件未挂载时 soft-skip（不报错），便于先挂 cron 再挂 curator。
    // - 归档是破坏性操作：首次挂载建议先跑 curator_dry_run 看一遍。
    //
    // ⛔⛔ 声明位置也是契约的一部分，不要挪动本块：
    // tick() 对到期 job 按 **声明顺序** 串行执行，所以「curator 早于 evolve-review」
    // 只在两种情况下都成立才叫成立 ——
    //   ① 正常排期：07:00 < 07:30（两个 tick，天然有序）；
    //   ② **同 tick 补跑**（宿主停机后重启，isDue 会把错过的一把全判 due）：
    //      此时排期时刻完全失效，谁先跑只由声明顺序决定。
    // 若把本块挪到 evolve-review 之后，补跑场景下周复盘就会读不到本周策展
    // 报告 —— 不报错，只是静默读到上周数据。test/schedule-layout.test.mjs
    // 对①②各有一条断言。
    id: 'curator-weekly',
    name: '技能策展',
    schedule: '0 7 * * 1',
    description: '扫描技能 → 聚合使用 → 状态转换 → 归档陈旧技能 → 写策展报告（weekly）',
    action: async (services) => {
      const curator = services['agint.curator'];
      if (!curator) return { skipped: true, reason: 'agint.curator not mounted' };
      const result = await curator.run({ trigger: 'cron:curator-weekly' });
      if (result.skipped) return { skipped: true, reason: result.reason };
      return {
        week: result.week,
        dryRun: result.dryRun,
        skillsScanned: result.skillsScanned,
        inference: result.inference,
        staled: result.applied?.staled?.length ?? 0,
        archived: result.applied?.archived?.length ?? 0,
        reactivated: result.applied?.reactivated?.length ?? 0,
      };
    },
  },
  {
    id: 'evolve-review',
    name: '智进周复盘',
    // 2026-09-28 重排：周日 03:45 → 周一 07:30。
    // ⛔ 必须晚于 curator-weekly（周一 07:00）—— 周复盘要吃本周策展报告
    // （P0-2 §2.2 / §8.1 run_before_evolve_review）。这条顺序契约由
    // test/schedule-layout.test.mjs 断言，调换会被测试拦下。
    schedule: '30 7 * * 1', // Mon 07:30
    description: '采集数据快照 → 自动发现 → 写入周复盘报告（weekly）',
    action: async (services) => {
      const evolve = services['agint.evolve'];
      if (!evolve) throw new Error('evolve-review: agint.evolve not available');
      const result = await evolve.writeReview({});
      return { path: result.path, findings: result.findings.length, collectedAt: result.snapshotCollectedAt,
        // 2026-12-02：自动提案的实际结果要能从这里读出来 ——
        // 「复盘跑了但提案池还是空的」只有这两个数字能分清是没东西提还是提失败了。
        autoCreated: result.autoPropose?.created?.length ?? 0,
        autoSkipped: result.autoPropose?.skipped?.length ?? 0,
        autoEnabled: result.autoPropose?.enabled !== false };
    },
  },
  {
    id: 'night-dream',
    name: '夜间梦境',
    schedule: '0 3 * * *', // daily 03:00 — 与 OpenClaw dreaming 默认一致，处理近 2 天会话
    description: '读会话日志 → 提取候选 → 评分门槛 → 提升进记忆 + 写梦境日记（daily）',
    action: async (services) => {
      const dream = services['agint.dream'];
      if (!dream) throw new Error('night-dream: agint.dream not available');
      const result = await dream.sweep({ apply: true });
      return {
        day: result.day,
        sessions: result.counts.sessions,
        candidates: result.counts.candidates,
        gated: result.counts.gated,
        promoted: result.counts.promoted,
        diaryPath: result.diaryPath,
        errors: result.errors.length,
      };
    },
  },
  {
    // D2 工具统计 JSONL 反向回填：用 session log 给 agint_tool_stats.jsonl
    // 补 callTs/latencyMs/turn/step/sessionId（emit 事件不带这些字段）。
    // 每日 04:30（在 metrics-collect 之后跑），幂等可重复。
    id: 'tool-stats-backfill',
    name: 'D2 工具统计回填',
    schedule: '30 4 * * *',
    description: '用 session log 给 agint_tool_stats.jsonl 反向补 latencyMs/turn/step（daily）',
    action: async (services) => {
      const toolStats = services['agint.toolStats'];
      if (!toolStats) throw new Error('tool-stats-backfill: agint.toolStats not available');
      const result = await toolStats.backfill({});
      return {
        records: result.records,
        updated: result.updated,
        unmatched: result.unmatched,
        sessions: result.sessions,
      };
    },
  },
  {
    // Sprint 6.1: Prompt SDK 批量静态检查
    // - 扫描所有 prompt manifest.json + template.md
    // - 跑 staticCheckPrompt (注入 / 占位符 / manifest 不一致 三类)
    // - blocker → evo.addFailure(pattern='prompt-static:<code>', category='prompt')
    // daily 04:45 不变；2026-09-28 重排后 04:45 独占（原 skill-autocreate-aggregate
    // 已挪到 05:15），与上一个触发点 tool-stats-backfill(04:30) 间隔 15 分钟。
    id: 'prompt-static-check',
    name: 'Prompt 静态检查',
    schedule: '45 4 * * *',
    description: '扫所有 prompt manifest+template 跑静态检查; blocker → evo failure pattern',
    action: async (services) => {
      const sdk = services['agint.promptSDK'];
      const evo = services['agint.evolution'];
      if (!sdk) throw new Error('prompt-static-check: agint.promptSDK not available');

      // 默认扫描根目录: SDK examples + 任意 plugin 的 prompt 子树
      const manifestsRoots = services['agint.manifestsRoots'] ?? [
        // 由 host 装配时注入, fallback 走 SDK examples
      ];

      // dynamic import to avoid pulling zod into the cron module's startup chain
      const { batchStaticCheck, reportFailuresToEvo } = await import(
        '../../agint-quality-sdk/lib/check-all.js'
      );

      const batch = await batchStaticCheck({ manifestsRoots });
      const recorded = await reportFailuresToEvo({ batchReport: batch, evo });
      return {
        scanned: batch.totalScanned,
        clean: batch.cleanCount,
        blockers: batch.blockerCount,
        warnings: batch.warnCount,
        failurePatternsRecorded: recorded.length,
      };
    },
  },
  {
    // Sprint 12 B3: baseline-regression-suite 真 cron hook.
    // - 2026-09-28 重排：Sun 03:15 → Tue 09:30（去周日单点，落老板在线时段）。
    //   不可取 09:00 —— oracle-daily 的固定位。
    // - 调 `agint.evolve.recordBaselineRun({channel:'mount', passRate, passed, total})`
    //   把 passRate < 0.95 写为 frozen=true
    // - 不直接跑回归测试 —— 测试入口是 `eval/run-baseline-regression.mjs`；
    //   此 cron 仅作为"调度器接入点"，把"通道 frozen 状态"持久化到 storage。
    // - 默认 passRate=1.0 / passed=0 / total=0（占位行）；
    //   真实 passRate 由后续 Sprint 13 B4 接入回归 runner 注入（见 design Sprint12 §B3）。
    id: 'baseline-regression-suite',
    name: 'Baseline Regression 周检',
    schedule: '30 9 * * 2', // Tue 09:30
    description: '把 mount 通道 baseline-regression 状态写一行 baseline_history（weekly）',
    action: async (services) => {
      const evolve = services['agint.evolve'];
      if (!evolve) throw new Error('baseline-regression-suite: agint.evolve not available');
      // 注入 passRate 由 Sprint 13 B4 接入回归 runner（design Sprint12 §B3）；
      // 当前以"占位行"语义写一行，让 baseline_history 表与 baselineGate 链路先跑通。
      const recorded = await evolve.recordBaselineRun({
        channel: 'mount',
        passRate: 1.0,
        passed: 0,
        total: 0,
        source: 'cron:baseline-regression-suite',
      });
      return {
        id: recorded.id,
        channel: recorded.channel,
        passRate: recorded.passRate,
        frozen: recorded.frozen,
      };
    },
  },
  {
    // P0-1 技能自动创建：每日聚合（设计稿 §3.1 [2]，Sprint 14 检测层）。
    // 2026-09-28 重排：04:45 → 05:15。原时刻与 prompt-static-check（04:45）
    // 同分钟撞车（本 job 是 LLM 密集型，与静态检查挤同一 tick）。
    // - 读 agint_tool_stats.jsonl 过去 24h → 任务实例聚合 → 模式检测 → 候选生成
    // - 仍在 tool-stats-backfill（04:30）之后 —— 吃它补完的 latencyMs/turn/step。
    // - 插件未挂载时 soft-skip（不报错），便于先挂 cron 再挂 autocreate。
    id: 'skill-autocreate-aggregate',
    name: '技能自动创建聚合',
    schedule: '15 5 * * *',
    description: '聚合工具调用 → 检测重复任务模式 → 生成技能候选提案（daily）',
    action: async (services) => {
      const ac = services['agint.skillAutocreate'];
      if (!ac) return { skipped: true, reason: 'agint.skillAutocreate not mounted' };
      const result = await ac.detect({ triggerEvent: 'cron:skill-autocreate-aggregate' });
      return {
        skipped: result.skipped ?? false,
        records: result.records,
        tasks: result.tasks,
        patternsUpserted: result.patternsUpserted,
        newRepeatPatterns: result.newRepeatPatterns,
        candidatesCreated: result.candidatesCreated,
      };
    },
  },
  {
    // P0-1 发布层（Sprint 16 + B 修复 2026-09-13）：每日发布窗口检查。
    // - daily 05:45（聚合 05:15 之后，给新候选留出评估时间）
    // - 先 evaluateQueue 把 PENDING_EVAL 候选推进评估（接通评估桥，此前无自动驱动），
    //   再 releaseQueue 遍历 QUEUED_FOR_RELEASE / BUDGET_WAIT 候选走三道门自动发布；
    //   两步在同一 cron 内顺序执行 → detect → eval → release → observe 单日闭环。
    // - 人工确认窗内（默认关）全部被门 2 拦下——正好实现拍板 2
    // - 插件未挂载时 soft-skip
    id: 'skill-autocreate-release',
    name: '技能自动创建发布窗口',
    schedule: '45 5 * * *',
    description: '评估桥(evaluateQueue)+发布队列(releaseQueue)：开关/确认窗/policy/预算 → 原子挂载（daily）',
    action: async (services) => {
      const ac = services['agint.skillAutocreate'];
      if (!ac?.releaseQueue) return { skipped: true, reason: 'agint.skillAutocreate.releaseQueue not mounted' };
      // 评估桥：把待评估候选推进到 QUEUED_FOR_RELEASE（失败单条容错，不影响发布）
      const evalRes = ac.evaluateQueue ? await ac.evaluateQueue().catch((e) => ({ error: String(e?.message ?? e) })) : null;
      const result = await ac.releaseQueue();
      return {
        skipped: result.skipped ?? false,
        evaluated: evalRes?.attempted ?? null,
        evalQueued: evalRes?.queued ?? null,
        evalFailed: evalRes?.failed ?? null,
        attempted: result.attempted,
        released: result.released,
        held: (result.results ?? []).filter((r) => !r.released).length,
      };
    },
  },
  {
    // P0-1 发布层（Sprint 16）：每日观察期滚动。
    // - daily 06:15（发布窗口 05:45 之后）
    // - OBSERVING release 判定：STABLE（窗满+调用达标）/ 自动回滚（0 调用三重确认）
    //   / 展期一次 / 数据源失效顺延
    id: 'skill-autocreate-observe',
    name: '技能自动创建观察期滚动',
    schedule: '15 6 * * *',
    description: '观察期判定：STABLE / 0调用自动回滚 / 展期（daily）',
    action: async (services) => {
      const ac = services['agint.skillAutocreate'];
      if (!ac?.observe) return { skipped: true, reason: 'agint.skillAutocreate.observe not mounted' };
      const result = await ac.observe();
      return {
        observing: result.observing,
        stable: result.stable,
        rolledBack: result.rolledBack,
        postponed: result.postponed,
      };
    },
  },
  {
    // P7 自主课程生成器（Sprint 14 Part B）：每周生成挑战。
    // - 2026-09-28 重排：Sun 05:00 → Thu 09:30（去周日单点，分散到周中）。
    //   不可取 09:00 —— oracle-daily（daily 09:00）的固定位。
    // - probe() 找待练域（UNCERTAIN / 校准失准 / CAN 超期未复验）→ 逐域
    //   generate({ count: 1 })。generate 自带同域 24h 冷却 + 批量上限 +
    //   无模板域诚实留白（unverifiable → skipped，不硬造）。
    // - 出队不自动执行（P7 §4.5）：挑战生成后躺着，由 agent 用
    //   curriculum_next 工具领取、真实执行后 curriculum_submit 提交。
    // - 插件未挂载 / paused 时 soft-skip（不报错），与 curator-weekly 同策略。
    id: 'curriculum-weekly',
    name: '自主课程生成',
    schedule: '30 9 * * 4', // Thu 09:30
    description: '边界探测 → 对待练域逐一生成挑战（出队不自动执行）（weekly）',
    action: async (services) => {
      const curriculum = services['agint.curriculum'];
      if (!curriculum) return { skipped: true, reason: 'agint.curriculum not mounted' };
      const probed = await curriculum.probe();
      if (probed.skipped) return { skipped: true, reason: probed.reason };
      const domains = (probed.domains ?? []).map((d) => d.domain);
      const results = [];
      for (const domain of domains) {
        const gen = await curriculum.generate({ domain, count: 1 });
        results.push({
          domain,
          skipped: gen.skipped ?? false,
          reason: gen.reason ?? null,
          level: gen.level ?? null,
          count: (gen.generated ?? []).length,
        });
      }
      return {
        probedDomains: domains,
        unverifiable: (probed.unverifiable ?? []).map((d) => d.domain),
        generated: results.filter((r) => !r.skipped && r.count > 0).length,
        results,
      };
    },
  },
  {
    // P2-2 技能图谱周更（Sprint 20）：全量重算节点 + 四类边，并上报覆盖率。
    // - 2026-09-28 重排：Sun 07:00 → Fri 09:30（去周日单点，分散到周中）。
    //   不可取 09:00 —— oracle-daily（daily 09:00）的固定位。
    // - 聚合一律走周更，事件只做脏标记 + 状态同步（P2-2 §5.1「简洁 > 冗余」）。
    // - **count-only 标定期是默认档**：updateFull 只写 meta，正式表 0 行，
    //   返回 lastCalibration 告诉老板「若转 live 会得到多少节点/边」。
    //   未跑过标定期直接调 setMode('live') 会被拒绝（对齐 P2-1 不变量）。
    // - updateFull 永不 throw（fail-open）；未挂载时 soft-skip（不报错）。
    id: 'skill-graph-weekly',
    name: '技能图谱周更',
    schedule: '30 9 * * 5', // Fri 09:30
    description: '技能节点全量刷新 + 四类边重算 + 覆盖率上报（weekly，默认 count-only 标定期）',
    action: async (services) => {
      const graph = services['agint.skillGraph'];
      if (!graph) return { skipped: true, reason: 'agint.skillGraph not mounted' };
      const updated = await graph.updateFull({ trigger: 'cron:skill-graph-weekly' });
      if (updated.skipped) return { skipped: true, reason: updated.reason };
      const coverage = await graph.getCoverage();
      return {
        mode: updated.mode,
        nodes: updated.nodes,
        edgesAdded: updated.edgesAdded,
        edgesRemoved: updated.edgesRemoved,
        durationMs: updated.durationMs,
        // ⚠️ 两个口径必须分开报，不可混：
        //   persisted = 正式表里真实存在的（count-only 档恒为 0）
        //   projected = 若转 live 会得到什么（只出现在 lastCalibration）
        persisted: coverage.edgesByType,
        persistedHealth: coverage.health,
        coverage: coverage.coverage,
        projected: updated.edgesByType,
        // count-only 档的解锁凭证：promotable=true 才允许 setMode('live')
        calibration: updated.calibration ?? null,
        error: updated.error ?? null,
      };
    },
  },
  {
    // 诊断域看门狗（2026-09-26 事故后新增，每 30 分钟）。
    //
    // 背景：09-26 诊断报告自激环把 reports 表灌到 12,605 条（cap 50），而
    // **没有任何机制在逼近上限前示警** —— 环跑了 18 分钟才靠人肉发现日志刷屏。
    // 事后二修给 report() 加了频率熔断，但即便熔断真被咬，也只有登录翻日志才知道。
    // 本 job 把「诊断域有没有失控」变成一个每半小时可见的信号。
    //
    // 三条判据（全是绝对值 ⇒ **无需持久化历史**）：
    //   ① 表占用率：≥80% cap → WARN；≥cap → CRITICAL（守门本应已拦住新写入）
    //   ② reportRateGuard.trips > 0 → WARN ★ 「频率熔断真被咬过」的唯一直接证据
    //   ③ reportRateGuard.recent > max/2 → WARN（近一个窗口内调用密集）
    //
    // 异常一律 throw：throw 会走 runOne 的 catch ⇒ console.error 立即可见 +
    // cron_state.lastError 落盘 + cron_list 报 lastOk=false。看门狗本该安静，
    // 要响就响得能被看见（静默失败正是 09-26 事故的教训之一）。
    // 服务未挂载时 soft-skip（返回 skipped），与其它 job 同策略。
    //
    // ⏳ 待验证不改（2026-09-28 提案登记）：`*/30 * * * *` → `*/30 7-23 * * *`
    // （48→34 次/日，-29%）的前提是「深夜无人活动」。先观测 diagnosis annotations
    // 的产出时间分布，确认深夜确无会话活动后再改；否则夜间失控将失去唯一告警源。
    // 表达式本身已验证可被 parseCron 解析（`*/30` 分钟位 × `7-23` 小时位）。
    id: 'diagnosis-watchdog',
    name: '诊断域看门狗',
    schedule: '*/30 * * * *', // 每 30 分钟
    description: '巡检诊断各表占用率 + 频率熔断状态；逼近 cap / 熔断被咬 / 调用密集时告警（每 30 分钟）',
    action: async (services) => {
      const stats = services['agint.diagnosis.stats'];
      if (!stats) return { skipped: true, reason: 'agint.diagnosis.stats not available' };

      const s = await stats();
      const limits = s.limits ?? {};
      const guard = s.reportRateGuard ?? {};
      const WARN_RATIO = 0.8;
      // 2026-10-05（老板裁定第 3 项）：告警分两级。
      //   warnings = 提示（逼近 80% / 熔断被咬）⇒ 只记不抛，job 仍算成功。
      //   criticals = 故障（表已满且**真的在拒收写入** / 非 reports 表已满）⇒ 抛，让调度层记failed。
      // 此前两级混在 `alerts` 里一起抛 ⇒ 纯观测任务因「逼近上限」被记 failed，污染 cron 状态。
      const warnings = [];
      const criticals = [];
      const usage = {};

      for (const [table, cap] of [
        ['annotations', limits.ANNOTATIONS],
        ['clusters', limits.CLUSTERS],
        ['reports', limits.REPORTS],
      ]) {
        const used = s[table];
        if (!Number.isFinite(used) || !Number.isFinite(cap) || cap <= 0) continue;
        const ratio = used / cap;
        usage[table] = { used, cap, pct: Math.round(ratio * 100) };
        if (used >= cap) {
          // 「表满」不等于「守门失效」（2026-12-08 修）。
          // 现场：reports 50/50 连续 4 天，每 30 分钟一条 CRITICAL 指着「守门失效」，
          // 而 report() 的 cap 判据一次都没漏。真故障是「满了没人清 ⇒ 落盘停摆」，
          // 需要清表/扩容，不是去修守门 —— 原文案把人引向错误的修法。
          // 判据：被拒计数 > 0 才是真的丢了写入（守门在拦，且拦到了新报告）。
          if (table === 'reports') {
            const rejected = Number(s.reportsFill?.rejected ?? 0);
            if (rejected > 0) {
              criticals.push(
                `CRITICAL reports 表已满 ${used}/${cap}，已拒收 ${rejected} 次新报告` +
                '（诊断落盘停摆 ⇒ 需人工清表或扩容；守门本身正常）',
              );
            } else {
              warnings.push(
                `WARN reports 表已满 ${used}/${cap}（守门正常拦截，本轮尚无新报告被拒；` +
                '但落盘随时会停摆 ⇒ 清表或扩容）',
              );
            }
          } else {
            criticals.push(
              `CRITICAL ${table} 表已满 ${used}/${cap}（守门已拦住新写入 ⇒ 该域写入停摆，需清理或扩容）`,
            );
          }
        } else if (ratio >= WARN_RATIO) {
          warnings.push(`WARN ${table} 表逼近上限 ${used}/${cap}（${Math.round(ratio * 100)}%）`);
        }
      }

      if (Number.isFinite(guard.max) && guard.max > 0) {
        if (Number(guard.trips) > 0) {
          warnings.push(
            `WARN report() 频率熔断已被咬 ${guard.trips} 次（window ${guard.windowMs}ms / max ${guard.max}）` +
            ' —— 存在短窗口高频调用 report 的驱动方，去看日志里的「调用方栈」',
          );
        }
        if (Number(guard.recent) > guard.max * 0.5) {
          warnings.push(`WARN 近 ${guard.windowMs}ms 内 report 调用 ${guard.recent} 次（上限 ${guard.max}）`);
        }
      }

      const summary = {
        usage,
        reportRateGuard: guard,
        checkedAt: new Date().toISOString(),
        warningCount: warnings.length,
        criticalCount: criticals.length,
      };
      if (warnings.length) {
        // WARN 只记不抛（2026-10-05 老板裁定第 3 项）。
        // 理由：watchdog 是**纯观测任务**，「逼近上限 80%」是提示不是故障；
        // 抛错会让调度层把本job 记成 failed，污染 cron 状态并掩盖真正的 CRITICAL。
        console.warn('[agint-cron:diagnosis-watchdog] ' + warnings.join(' ｜ ') + '\n  指标 ' + JSON.stringify(summary));
      }
      // 只有 CRITICAL 才抛：表满**且已在拒收写入**（或非 reports 表满）是真故障，必须让调度层知道。
      if (criticals.length) {
        console.warn('[agint-cron:diagnosis-watchdog] ' + criticals.join(' ｜ ') + '\n  指标 ' + JSON.stringify(summary));
        throw new Error('diagnosis-watchdog: ' + criticals.join(' ｜ '));
      }
      return { alert: warnings.length > 0, ...summary };
    },
  },
  {
    // 多源输入网关看门狗（2026-10-09 新增）。
    //
    // 为什么必须有它：agint-input-gateway 的采集走**插件自带调度器**
    // （gateway.js:101 startScheduler 的 setInterval），**不经过 agint-cron** ——
    // 所以 cron 列表里根本看不到这四条采集线。2026-10-09 实测：4 个 Channel
    // 里 3 个 lastFetch=never、4 个 signalsEmitted 全 0，而没有任何监控会报警，
    // 外部输入整条链路静默空转了一周还没人知道。
    //
    // 本 job 自身的设计前提（看门狗不能是 silent-zero）：
    //   getStatus() 返回 0 个通道 ⇒ 判 CRITICAL「探针失明」，**不能**当成
    //   「0 问题 = 健康」。2026-09-29 agint-input-gateway 5 个检测器里 4 个恒返回 0
    //   却报 ok=true，正是静默失明 —— 全绿比没监控更坏。
    id: 'input-gateway-watchdog',
    name: '输入网关看门狗',
    // daily 06:00：在 C4(03:30) 采集之后；与相邻 05:45 / 06:15 各隔 15 分钟
    // （满足 test/schedule-layout.test.mjs 原则② 的 `gap < 15` 判据）。
    schedule: '0 6 * * *',
    description: '巡检输入网关四通道采集活性：静默失效 / 反复报错 / 从未采集 / 空转零信号；探针失明即 CRITICAL（daily 06:00）',
    action: async (services) => {
      const gw = services['agint.inputGateway'];
      if (!gw || typeof gw.getStatus !== 'function') {
        return { skipped: true, reason: 'agint.inputGateway not available' };
      }
      const st = await gw.getStatus();

      // 探针自检
      const channels = Array.isArray(st?.channels) ? st.channels : [];
      if (channels.length === 0) {
        throw new Error(
          'input-gateway-watchdog: getStatus() 返回 0 个通道 —— 探针失明，' +
          '不能判定为健康（网关未挂载 / 初始化失败 / 状态结构变更）'
        );
      }

      // 各 Channel 的设计周期。源：agint-input-gateway/lib/schema.js 的
      // C2_CRON='0 2 * * 0'、C3_CRON='0 4 * * 0'、C4_CRON='30 3 * * *'、
      // C5_CRON='0 5 * * 0'。网关改名/改频率时这里要同步改。
      const PERIOD_MS = {
        'self-observation': 7 * 86400_000,
        'external-git': 7 * 86400_000,
        adversarial: 1 * 86400_000,
        'cross-agent': 7 * 86400_000,
      };
      const STALE_FACTOR = 2.5;           // 超过 2.5 倍周期才判静默失效
      const GRACE_MS = 6 * 3600_000;      // 再加 6h 宽限，避开刚过点的抖动
      const ERR_BURST = 3;                 // 累计报错达此数判故障

      const now = Date.now();
      const warnings = [];
      const criticals = [];
      const perChannel = [];

      for (const c of channels) {
        const id = c.channelId;
        const k = c.counters ?? {};
        const period = PERIOD_MS[id] ?? 0;
        // lastFetchAt 是 ISO 字符串或 null（storage.js:44 z.string().nullable()），
        // 不是 epoch 数字 —— 用 Number() 会得到 NaN，让 A 判据永不触发。
        const parsed = c.lastFetchAt ? Date.parse(c.lastFetchAt) : NaN;
        const lastMs = Number.isFinite(parsed) ? parsed : 0;

        const row = {
          channelId: id,
          type: c.channelType,
          enabled: c.enabled !== false,
          fetchCount: k.fetchCount ?? 0,
          emitted: k.signalsEmitted ?? 0,
          filtered: k.signalsFiltered ?? 0,
          errors: k.errorCount ?? 0,
          staleHours: lastMs ? Math.round((now - lastMs) / 3600_000) : null,
        };

        if (c.enabled === false) {
          row.verdict = 'disabled';
          perChannel.push(row);
          continue;
        }

        // 通道有两种产信号的方式，判据不能混用：
        //   ① immediate-emit（adversarial）：订阅事件，到达即投 ingestImmediate，
        //      fetch() 是**空 drain**（agint-input-gateway/lib/channels/adversarial.js:200
        //      明写「空 drain（心跳保留）」）⇒ counters.signalsEmitted 恒为 0 是**设计如此**。
        //   ② fetch 产出（self-observation / external-git / cross-agent）：信号在 fetch 里产出。
        // 拿①的 counters 去套②的空转判据，会把「上游没发事件」误报成「采集器失明」——
        // 这正是 check-soundness 说的：一个看似在校验、实则判错依据的门禁，比没有更坏。
        // 正确依据在 health() 里（preflight v0.5：检测器须自报活跃子源）。
        const h = c.health ?? {};
        const immediate = h.mode === 'immediate-emit';

        if (immediate && (h.status === 'degraded' || h.initError)) {
          // E. 订阅压根没建起来（比「没事件」更严重：收不到）
          criticals.push(
            `CRITICAL ${id} 事件订阅未建立：status=${h.status ?? 'unknown'}` +
            (h.initError ? ` initError=${h.initError}` : '')
          );
          row.verdict = 'CRITICAL:notSubscribed';
        } else if (Number(h.ingestFailed ?? 0) > 0) {
          // F. 订阅正常但即投失败
          warnings.push(`WARN ${id} 即投失败 ${h.ingestFailed} 次（订阅在，落地失败）`);
          row.verdict = 'WARN:ingestFailed';
        } else if (immediate) {
          // ① 即投模式：唯一可信的产出判据是 health().ingestedSignals
          const activeDetectors = Object.entries(h.detectors ?? {})
            .filter(([, v]) => v?.active).length;
          if (Number(h.ingestedSignals ?? 0) === 0) {
            warnings.push(
              `WARN ${id} 订阅正常（${activeDetectors} 个检测器 active）但本 boot 未收到任何事件` +
              ' —— 查上游是否真的 publish 了订阅主题'
            );
            row.verdict = 'WARN:noEvent';
          } else {
            row.verdict = 'ok';
          }
        } else if (lastMs && period && now - lastMs > period * STALE_FACTOR + GRACE_MS) {
          // A. 曾经跑过，之后再没跑 —— 采集线静默失效
          criticals.push(
            `CRITICAL ${id} 静默失效：上次采集在 ${row.staleHours} 小时前` +
            `（设计周期 ${period / 86400_000} 天，已超 ${STALE_FACTOR} 倍 + 6h 宽限）`
          );
          row.verdict = 'CRITICAL:stale';
        } else if (Number(k.errorCount ?? 0) >= ERR_BURST) {
          // B. 反复报错
          criticals.push(
            `CRITICAL ${id} 采集报错累计 ${k.errorCount} 次（最近：${c.lastError ?? '未记录'}）`
          );
          row.verdict = 'CRITICAL:errors';
        } else if (Number(k.fetchCount ?? 0) === 0) {
          // C. 从未采集。WARN 不抛：周频 Channel 刚上线属正常，抛了会污染 cron 状态
          warnings.push(`WARN ${id} 已启用但从未采集（fetchCount=0），确认网关调度器是否在跑`);
          row.verdict = 'WARN:neverFetched';
        } else if (Number(k.signalsEmitted ?? 0) === 0 && Number(k.signalsFiltered ?? 0) === 0) {
          // D. 空转：跑了 N 次，产出与过滤都是 0 ⇒ 采集器很可能整个瞎了
          warnings.push(
            `WARN ${id} 采集 ${k.fetchCount} 次但 signalsEmitted 与 signalsFiltered 均为 0` +
            ' —— 空转，疑似采集器失明（对照 2026-09-29 的静默失明事故）'
          );
          row.verdict = 'WARN:idle';
        } else {
          row.verdict = 'ok';
        }
        perChannel.push(row);
      }

      const summary = {
        channelCount: channels.length,
        perChannel,
        checkedAt: new Date(now).toISOString(),
        warningCount: warnings.length,
        criticalCount: criticals.length,
      };
      // 观测出口（2026-12-01 补）
      // console.warn 只写宿主 stdout，面板与外部都读不到（K113：logger 不是出口）。
      // 2026-11-07 起五条采集线陆续饿死，watchdog 每天 06:00 照常跑、照常喊，
      // 但喊声止步于日志 ⇒ 23 天无人察觉。有结论就必须发事件，不能只打印。
      // topic 固定、severity 区分等级：面板订阅一个 topic 就能出告警条。
      const publish = services['agint.eventBus.publish'];
      if ((criticals.length || warnings.length) && typeof publish === 'function') {
        try {
          await publish({
            topic: 'agint.inputGateway.stale',
            version: 1,
            source: 'agint-cron',
            payload: {
              at: new Date(now).toISOString(),
              severity: criticals.length ? 'critical' : 'warning',
              criticals,
              warnings,
              summary,
            },
          });
        } catch { /* best-effort：发不出去不改变 failed 语义 */ }
      }

      if (warnings.length) {
        // WARN 只记不抛（与 diagnosis-watchdog 同策略，2026-10-05 老板裁定）：
        // 纯观测任务的提示不该被调度层记成 failed，否则真正的 CRITICAL 会被淹没。
        console.warn('[agint-cron:input-gateway-watchdog] ' + warnings.join(' ｜ ') + '\n  指标 ' + JSON.stringify(summary));
      }
      if (criticals.length) {
        console.warn('[agint-cron:input-gateway-watchdog] ' + criticals.join(' ｜ ') + '\n  指标 ' + JSON.stringify(summary));
        throw new Error('input-gateway-watchdog: ' + criticals.join(' ｜ '));
      }
      return { alert: warnings.length > 0, ...summary };
    },
  },
  {
    // 闭环引擎的驱动入口（2026-09-27 新增，配合新插件 agint-evolution-driver）。
    // mutator / population 挂载至今从未运行，根因不是接线，是**缺 caller**：
    // mutate 的内容（oldText→newText）必须有人提供，而它自己的红线是「不调真 LLM」。
    // driver 就是那个 caller —— 本 job 只负责「每周唤它一次」。
    //
    // 时机：2026-09-28 重排：Sun 04:15 → Tue 07:00。仍是「紧跟 evolve-review
    // （周一 07:30）之后的第一波」—— 复盘刚产出新提案，driver 才有东西可挑。
    // ⛔ 不可取 04:00 —— 那是 metrics-collect（daily 04:00）的固定位；
    //    提案原稿写的 `0 4 * * 3` 正是踩了这个坑（新引入一处同分钟撞车）。
    //
    // ⚠️ 本 job 会真改仓库文件：driver 的 commit **默认开**（`AGINT_EVOLUTION_DRIVER_COMMIT=off` 才关；
    // 仓库根解析不到时本轮不落盘）。写入一律带 `.agint-preimage/` 备份，可回滚。
    // 它只做「提案 → 变异候选 → 入种群」，不做插件部署上线（那是 agint-mount 的腿）。
    // 服务未挂载时 soft-skip（与其它 job 同策略）—— driver 是软依赖插件，
    // 没挂它不代表 cron 出错。
    id: 'evolution-cycle',
    name: '闭环引擎驱动',
    schedule: '0 7 * * 2', // Tue 07:00
    description: '唤 agint-evolution-driver 跑一轮：提案 → LLM 构造原子编辑 → propose → ingest（weekly）',
    action: async (services) => {
      const driver = services['agint.evolutionDriver'];
      if (!driver) return { skipped: true, reason: 'agint.evolutionDriver not mounted' };
      const out = await driver.runOnce({});
      const status = typeof driver.status === 'function' ? driver.status() : {};
      return { ...out, status };
    },
  },
  {
    // Phase -1.1 收口：每期 evolution-cycle 后跑三方对账（取数口径统一）。
    // 排期 Tue 08:00 = evolution-cycle(Tue 07:00) 之后 1h，与 daily 08:30 留 30min，
    // 由 schedule-layout 门禁校验。判据复用 bin/reconcile-evolution-stats.mjs（单一源，
    // 见 lib/evolution-reconcile-audit.js）。只读不写盘；skipped ≠ ok（部署位无 bin/）。
    id: 'evolution-reconcile',
    name: '闭环取数对账',
    schedule: '0 8 * * 2', // Tue 08:00
    description: 'evolution-cycle 后按 event_bus→population→preimage→mutator 交叉对账，有报告性差异(R1/R2)抛错出声（Phase -1.1）',
    action: async (services) => {
      const repoRoot = services['agint.repoRoot'];
      const r = await auditEvolutionReconcile({ repoRoot });
      if (r.status === 'skipped') {
        return { skipped: true, reason: r.reason, job: 'evolution-reconcile' };
      }
      const c = r.result.counts;
      if (r.status === 'diff') {
        const d = r.result.diffs;
        throw new Error(
          `evolution-reconcile: 闭环取数报告性差异 R1=${d.R1_committedNotInPopulation.length} ` +
            `R2=${d.R2_committedMissingPreimage.length}（committed=${c.eventBusCommitted} / population=${c.populationVariants} / mutator=${c.mutatorCommits}）\n` +
            d.R2_committedMissingPreimage
              .map((x) => `  ⛔ 有 commit 无 preimage（不可回滚）: ${x.proposalId} → ${x.preimagePath}`)
              .join('\n'),
        );
      }
      // 返回 { report } → summarizeResult 把 report.counts 写进 cron 健康摘要。
      return { status: 'ok', report: r.result };
    },
  },
  {
    // Phase 1.1 支点 1b / R1′：给 1a 锁掉的预测补上对面那半 —— 实测的 actualDelta。
    //
    // 判据全在 `agint-evolution-driver/lib/outcome-measurer.js`（部署包无 bin/，
    // 见经验教训 §3.13）。本 job 只是薄壳：唤服务、把"需要人看"的情况出声报红。
    //
    // 时机：Tue 10:15。① 紧跟 evolution-cycle(Tue 07:00) 与 evolution-reconcile
    //   (Tue 08:00) 之后 —— 链上条目、对账都已完成，改动还在盘上（driver 不做 git
    //   commit，工作区没被后续提交冲掉）；② 与 09:30 baseline-regression-suite
    //   留 45 分钟（原则②），⛔ 不可取 10:00 / 10:30 —— 每月 1 日恰逢周二时那是
    //   oracle-monthly / spec-index-refresh 的固定位（原则① 同分钟撞车）。
    // 成本：一次测量 = 2× 子集耗时。子集是"改动面筛出来的测试"，实测插件级 <5 秒；
    //   一轮最多 DEFAULT_OUTCOME_LIMIT=5 条 ⇒ 排得进周窗口。
    // ⚠️ 不加进 HEAVY 集合：本 job 零 LLM 调用（只 spawn `node --test`），
    //   原则②b 的 30 分钟是给 LLM 密集任务留的。
    id: 'outcome-measure',
    name: '进化实测对账',
    schedule: '15 10 * * 2', // Tue 10:15
    description: '按改动面筛测试子集，双态跑（改后 / preimage 改前）量出 actualDelta 落 prediction_outcomes（weekly，零 LLM）',
    action: async (services) => {
      const driver = services['agint.evolutionDriver'];
      if (!driver || typeof driver.measureOutcomes !== 'function') {
        return { skipped: true, reason: 'agint.evolutionDriver.measureOutcomes not mounted' };
      }
      const out = await driver.measureOutcomes({});
      // 出声条件有两类，都不许静默过一周：
      //   ① 复原护栏未核过（临时换文件没干净收尾，源码树可能仍处基线态）；
      //   ② 归档校验发现篡改（锁重算对不上，或链上写着预测而锁行没了 = 删证据）。
      // ②是安全事件：`contract_locks` 既不可覆盖也不可删除，缺一行就有一段历史失去见证。
      const attention = (out.results ?? []).filter((r) => r.needsAttention === true);
      const tampered = out.audit?.tampered ?? [];
      const orphans = out.audit?.orphanPredictions ?? [];
      const problems = [];
      if (attention.length > 0) {
        problems.push(`复原护栏未核 ${attention.length} 条：`
          + attention.map((r) => `${r.contractId}(${r.status}) → ${r.changedPath ?? '?'}`).join('; '));
      }
      if (tampered.length > 0) {
        problems.push(`⛔ 锁重算对不上 ${tampered.length} 条：`
          + tampered.map((v) => `${v.contractId}(${v.status})`).join('; ')
          + ' —— 这些 Contract 不计入任何统计（设计 §2.4.2）');
      }
      if (orphans.length > 0) {
        problems.push(`⛔ 链上有预测而锁行缺失 ${orphans.length} 条：`
          + orphans.map((o) => `${o.contractId}(seq=${o.seq ?? '?'})`).join('; '));
      }
      if (problems.length > 0) throw new Error(`outcome-measure: ${problems.join(' / ')}`);
      // `report` 走 cron 的自动搬运（只认 scanned / counts）；
      // `summary` 是约定式通道（`summarizeResult` 原样搬进 lastResultSummary）。
      // ⛔ 只写 report 会丢数：measurable / attempted / deferred / auditChecked
      //   在 cron_state 里读不到，重启后与"根本没跑"无法区分（2026-10-03 实跑踩到）。
      return {
        status: out.ok ? 'ok' : 'skipped',
        summary: {
          scanned: out.scanned ?? 0,
          measurable: out.measurable ?? 0,
          attempted: out.attempted ?? 0,
          deferred: out.deferred ?? 0,
          counts: out.counts ?? {},
          auditChecked: out.audit?.checked ?? 0,
          auditStatus: out.audit?.status ?? null,
          bucketsWritten: out.buckets?.bucketsWritten ?? 0,
          bucketSampleTotal: out.buckets?.sampleTotal ?? 0,
        },
        report: {
          scanned: out.scanned ?? 0,
          measurable: out.measurable ?? 0,
          attempted: out.attempted ?? 0,
          deferred: out.deferred ?? 0,
          counts: out.counts ?? {},
          repoRoot: out.repoRoot ?? null,
          auditChecked: out.audit?.checked ?? 0,
          auditCounts: out.audit?.counts ?? {},
        },
      };
    },
  },
  {
    // 美的神谕层三档广播（2026-09-27 新增，配合新插件 agint-aesthetic-oracle，
    // 方案 v2.3 §5/§8 Day 1-2）。agint-metrics 之上的薄评论员：读 summary →
    // 评分 → 三问 → 广播；本插件只负责「按节奏唤它」，不碰任何数据面。
    //
    // 三档时刻与现有 job 无冲突（§7 错峰复核）：
    //   oracle-daily    0 9 * * *   daily 09:00（吃 04:00 metrics-collect 的数据，
    //                               广播首行如实标注 asOf，禁止反向触发采集）
    //   oracle-weekly   0 8 * * 1   weekly 周一 08:00（2026-09-28 重排：原周日
    //                               21:00 老板未必在，且把周报类都堆在周日；
    //                               挪到周一紧接 evolve-review 07:30 之后串读）
    //   oracle-monthly  0 10 1 * *  monthly 每月 1 日 10:00
    //
    // 自保全在服务侧（§6.2/§6.3）：runScheduled 内 3 次重试（1s/4s/16s 指数
    // 退避）+ 连续 3 次失败沉默 + 配额护栏 + kill-switch（config enabled:false
    // ⇒ 神谕层不 provide 服务 ⇒ 本三 job soft-skip，与 evolution-driver 同策略）。
    id: 'oracle-daily',
    name: '美谕晨报',
    schedule: '0 9 * * *', // daily 09:00
    description: '美的神谕层每日广播：读 metrics summary → 美总分 → 三问 → ≤5 行美评（daily）',
    action: async (services) => {
      const oracle = services['agint.aestheticOracle'];
      if (!oracle) return { skipped: true, reason: 'agint.aestheticOracle not mounted' };
      return oracle.runScheduled('daily');
    },
  },
  {
    id: 'oracle-weekly',
    name: '美谕周报',
    schedule: '0 8 * * 1', // Mon 08:00
    description: '美的神谕层每周广播：Q1 三问全量判定 + 周区间美评（weekly）',
    action: async (services) => {
      const oracle = services['agint.aestheticOracle'];
      if (!oracle) return { skipped: true, reason: 'agint.aestheticOracle not mounted' };
      return oracle.runScheduled('weekly');
    },
  },
  {
    id: 'oracle-monthly',
    name: '美谕月报',
    schedule: '0 10 1 * *', // 每月 1 日 10:00
    description: '美的神谕层每月广播：月度三问汇总 + 基线趋势（monthly）',
    action: async (services) => {
      const oracle = services['agint.aestheticOracle'];
      if (!oracle) return { skipped: true, reason: 'agint.aestheticOracle not mounted' };
      return oracle.runScheduled('monthly');
    },
  },
  {
    // P1-1 阶段 3（2026-10-01）：记忆 Provider 定期健康检查。
    //
    // 与「降级」是两件事：降级是**调用失败时**的护栏（阶段 2，实时），本 job 是
    // **没人调用时**也能发现 provider 悄悄不可用（周期性）。
    // ⚠️ 只告警不处置：连续未通过达阈值只发 memory.provider-unhealthy 事件 +
    // 一条 audit_log，切不切 provider 由人工决定（§9.3 自我评估禁止）。
    //
    // 排期：daily 08:30 —— ① 08:00 是 oracle-weekly（周一）固定位，09:00 是
    // oracle-daily 固定位，08:30 是两者之间唯一的空档；② 赶在老板在线前产出，
    // 白天会话开始时就能看到「外部 provider 还活着吗」。
    // 轻量（配置/凭证级校验，provider 实现 healthCheck() 才做真实探活），
    // 不进 HEAVY 集合。
    id: 'memory-provider-health',
    name: '记忆 Provider 健康检查',
    schedule: '30 8 * * *', // daily 08:30
    description: '巡检已注册记忆 provider 并落 health_checks（只告警，不自动切换）',
    action: async (services) => {
      const mp = services['agint.memoryProvider'];
      if (!mp) return { skipped: true, reason: 'agint.memoryProvider not mounted' };
      const r = await mp.runHealthCheck({ trigger: 'cron' });
      if (!r.enabled) return { skipped: true, reason: r.reason };
      return {
        checkedAt: r.checkedAt,
        total: r.total,
        healthy: r.healthy,
        unhealthy: r.unhealthy,
        skipped: r.skipped,
        error: r.error,
        activeProvider: r.activeProvider,
        // 连续未通过次数（>0 即告警中）；不在这里做任何处置动作
        unhealthyStreaks: r.unhealthyStreaks,
        providers: (r.results ?? []).map((x) => ({
          providerName: x.providerName,
          result: x.result,
          networkProbed: x.networkProbed,
          durationMs: x.durationMs,
          consecutiveFailures: x.consecutiveFailures,
        })),
      };
    },
  },
  {
    // Phase-3 轨道 C（2026-10-03）：协议索引月度巡检。
    //
    // 目的：INDEX.json 由 `node bin/build-spec-index.mjs` 在开发机生成并随
    // review 走；规范文件改了而索引没重生成时，`--check` 会红，但**没人会想起来跑**
    // —— 这正是 §0.1 反复出事的那类「静默漂移」。本 job 每月把它顶到台面上。
    //
    // ⛔ **只读**：审计不写盘（lib/spec-index-audit.js 头部有形态论证）。
    //   索引是仓库资产，改它要过 review，不能由宿主进程单方面决定。
    //
    // ⛔ **soft-skip 而不是抛错**：判据不可用（部署位没有 docs/、生成器缺失）
    //   属于「能力不在这一层」，不是「本次巡检失败」。抛错会在 cron 健康里
    //   留一条永久红色，而那条红色不指向任何可修的东西 —— 那是噪声，不是信号。
    //   ⚠️ 但 skip 必须写清**缺哪一项**（K134：能力不可用 vs 实现有 bug 要能分开）。
    //
    // ⚠️ 真正有漂移时**抛错**：那是要人修的，红色是对的。
    //
    // 排期：每月 1 日 10:30。
    //   ⛔ 设计稿建议的是 09:30 —— **不可用**。09:30 已被 4 个周任务占满
    //   （wiki-lint / baseline-regression-suite / curriculum-weekly / skill-graph-weekly），
    //   而 dom=1 会落在任意星期几 ⇒ 每月必撞一次。schedule-layout 门禁会拦下它。
    //   10:30 的理由：① 全窗口唯一空闲的半点（10:00 是 oracle-monthly）；
    //   ② 距 oracle-monthly 30 分钟，够它先跑完；③ 不占周一上午链路。
    id: 'spec-index-refresh',
    name: '协议索引月度巡检',
    schedule: '30 10 1 * *', // 每月 1 日 10:30
    description: '只读审计 docs/specs/INDEX.json 与磁盘规范是否漂移；漂移抛错，判据不可用则显式 skip（不写盘）',
    action: async (services) => {
      const repoRoot = services['agint.repoRoot'];
      const r = await auditSpecIndex({ repoRoot });
      if (r.status === 'skipped') {
        return { skipped: true, reason: r.reason, job: 'spec-index-refresh' };
      }
      if (r.status === 'drift') {
        // 抛错让 cron 健康记录留下明确失败。修法写进消息里，省一次查文档。
        throw new Error(
          `spec-index-refresh: 协议索引漂移 ${r.errors.length} 处` +
            ` —— 修法：跑 \`node bin/build-spec-index.mjs\` 重新生成后提交。\n` +
            r.errors.map((e) => `  - ${e}`).join('\n'),
        );
      }
      return {
        status: 'ok',
        specCount: r.specCount,
        pendingCount: r.pendingCount,
        untracked: r.untracked,
      };
    },
  },
  {
    // 工作区指令体积哨兵（2026-10-18 老板诉求）：每天核一次 AGENTS.md 双限。
    //
    // 背景：AGENTS.md 每轮注入上下文，体积 = 每轮固定开销。它自己写死了双限
    // （≤10000 字节 且 ≤5000 字符），但没人每天去核。超限只有两种发现方式：人碰巧
    // 看一眼，或宿主 12000 预算把整份**丢弃**（丢弃时不压缩，只报一句 Workspace
    // instruction budget）。本 job 把「核」自动化。
    //
    // ⛔ 老板 2026-10-18 拍板：只告警，不自动改。压缩顺序（删重复 → 删过期 →
    //   长段挪 docs/）是给人执行的判据，不是给无人值守脚本执行的 —— AI 自己决定
    //   删哪一段，可能删掉老板刚写进去的约定，而它自己不会觉得有问题。
    //
    // 排期 daily 06:45：① 全窗口唯一空闲的 :45（04:45 prompt-static-check、
    //   05:45 skill-autocreate-release 已占）；② 距 06:15 observe 与 08:30
    //   memory-provider-health 各 ≥30 分钟；③ 不占周一上午链路。
    //   纯 IO + 字符串统计，非 LLM 密集型 ⇒ 不进 HEAVY 集合。
    //
    // config 来自 patch.yml 的 agint-cron.config.agentsSizeGuard（形状同 repoRoot）；
    // 未配时抛错（K134：能力不可用 vs 实现有 bug 要能分开）—— 静默 skip 会让这个
    // 哨兵看起来在跑，实际一次都没核过。
    id: 'agents-size-guard',
    name: '工作区指令体积哨兵',
    schedule: '45 6 * * *', // daily 06:45
    description: '核 AGENTS.md 双限（10000 字节 / 5000 字符）+ 宿主 12000 预算；超限或逼近则写告警报告到 docs/（只告警不自动改）',
    action: async (services) => {
      const cfg = services['agint.agentsSizeGuard'];
      if (!cfg || !cfg.file) {
        throw new Error(
          'agents-size-guard: 未配置 agint-cron.config.agentsSizeGuard.file —— ' +
            '在 profile 的 cordis.patch.yml 里给 agint-cron 加 config.agentsSizeGuard{file,reportDir}',
        );
      }
      const { runAgentsSizeGuard, summarizeGuard } = await import('./agents-size-guard.js');
      // 记忆索引门禁：用 repoRoot 推脚本路径。未配 repoRoot ⇒ script=null，
      // 结果记 skipped 并写进报告（不静默跳过，K134）。
      const repoRoot = services['agint.repoRoot'];
      const memoryIndex =
        cfg.memoryIndex?.enabled === false
          ? { enabled: false }
          : {
              script: repoRoot ? join(repoRoot, 'bin', 'check-memory.mjs') : null,
              repo: repoRoot ?? undefined,
              memoryDir: cfg.memoryIndex?.memoryDir ?? undefined,
            };
      // 知识库表示层门禁：同样用 repoRoot 推脚本。
      // root 取运行中 agint.wiki 服务暴露的 root —— 不在这儿复制 patch.yml 的
      // 那串 !!js 回退链，否则改了 wiki 根，门禁会静默核到另一个目录（K133 第二种口径）。
      const wikiSvc = services['agint.wiki'];
      const wikiRoot = typeof wikiSvc?.root === 'string' && wikiSvc.root ? wikiSvc.root : null;
      const wikiIndex =
        cfg.wikiIndex?.enabled === false
          ? { enabled: false }
          : {
              script: repoRoot ? join(repoRoot, 'bin', 'wiki-build.mjs') : null,
              root: cfg.wikiIndex?.root ?? wikiRoot ?? undefined,
              maxRatio: typeof cfg.wikiIndex?.maxRatio === 'number' ? cfg.wikiIndex.maxRatio : undefined,
            };
      const r = await runAgentsSizeGuard({ ...cfg, memoryIndex, wikiIndex });
      return {
        summary: summarizeGuard(r),
        level: r.level,
        bytes: r.bytes,
        chars: r.chars,
        wroteReport: r.wroteReport,
        memoryIndexLevel: r.memoryIndex?.level ?? null,
        memoryIndexFail: r.memoryIndex?.fail ?? null,
        wikiIndexLevel: r.wikiIndex?.level ?? null,
        wikiIndexDrift: r.wikiIndex?.drift ?? null,
      };
    },
  },
  {
    // 工作区守则体检（2026-12-05）。size-guard 的姊妹件：它核「体积」，本 job 核
    // 「内容还指不指得到」—— AGENTS.md 的失效模式不是写错，而是**写对过、后来对象
    // 没了**（路径被删、脚本改名、cron id 改号）。这类错误运行时完全静默：agent 读到
    // 一条指不到的路径只会照着猜。2026-12-05 拆哨兵时两处悬挂引用都是人肉回读发现的。
    //
    // 排期 daily 12:00：① 全天唯一一段完全空着的整点（11:20 prop-watch 之后到次日
    //   02:30 之间没有任何 job）；② 距 prop-watch 40min ≥15min（原则②）；
    //   ③ 纯 IO + 字符串核对，非 LLM 密集型 ⇒ 不进 HEAVY 集合。
    //
    // 发现项的去向：block/warn 经 `agint.evolution.addFailure` 落进进化记忆，
    // pattern 稳定（`agents-rule-audit:<check>:<target>`），同一问题反复检出只涨
    // occurrences ⇒ 自模型与 evolve 循环能看见它，而不必新建一条事件 topic
    // （新建 topic 会撞 check-wiring 的 NO_SUBSCRIBER）。
    // ⛔ 只报不改文档：自动改守则等于让被约束者改约束（AGENTS.md 里已写明不自动化）。
    id: 'agents-rule-audit',
    name: '工作区守则体检',
    schedule: '0 12 * * *', // daily 12:00
    description: '核 AGENTS.md 反引号引用（路径/脚本/服务/cron id/技能）是否仍存在；block/warn 经 addFailure 进进化记忆（只报不改文档）',
    action: async (services) => {
      const repoRoot = services['agint.repoRoot'];
      // 没有仓库根就无法核对任何引用。静默 skip 会让这个哨兵看起来在跑、实际一次没核过
      // （K134：能力不可用 vs 实现有 bug 必须能分开）—— 与 agents-size-guard 同处置。
      if (!repoRoot) {
        throw new Error(
          'agents-rule-audit: agint.repoRoot 未配置 —— 在 profile 的 cordis.patch.yml 里' +
            '给 agint-cron 加 config.repoRoot（与 agents-size-guard 共用同一个键）',
        );
      }
      const { runAgentsRuleAudit } = await import('./agents-rule-audit.js');
      return runAgentsRuleAudit({
        repoRoot,
        // 懒解析：agint-evolution-memory 未挂载时为 undefined ⇒ 只审计不落库，
        // 结果里 skipped 字段写明（不静默）。
        evolution: services['agint.evolution'],
      });
    },
  },
  {
    // A/B 实验观察打分（方案 v2.1，2026-11-18）。LLM 密集型（执行+judge），
    // 预算帽 60 次/轮。daily 06:30：release 05:45 隔 45min、curator Mon 07:00
    // 与 evolution-cycle Tue 07:00 各隔 30min、oracle-weekly Mon 08:00 隔 90min
    // （HEAVY ≥30min）；observe 06:15 / size-guard 06:45 各隔 15min（原则②）。
    // 实体在 agint-abtest/lib/observe.js；本 job 只做服务白名单转接。
    // 服务缺席 / repoRoot 未配 / 无候选对 → soft-skip，不做定时空洞实验。
    id: 'abtest-observe',
    name: 'A/B 实验观察打分',
    schedule: '30 6 * * *',
    description: '候选对检测 → 任务语料 → 隔离执行+三层打分 → 配对 report（daily，预算帽 60）',
    action: async (services) => {
      const abtest = services['agint.abtest'];
      if (!abtest?._internal?.putSample) {
        return { skipped: true, reason: 'agint.abtest not mounted (or < v0.7.0)' };
      }
      const repoRoot = services['agint.repoRoot'];
      if (!repoRoot) {
        return { skipped: true, reason: 'agint.repoRoot 未配置（agint-cron 行 config.repoRoot）' };
      }
      const populationStats = services['agint.population.stats'];
      if (typeof populationStats !== 'function') {
        return { skipped: true, reason: 'agint.population.stats not mounted' };
      }
      const population = { stats: populationStats };
      const { runObserve } = await import('../../agint-abtest/lib/observe.js');
      // 迷你 ctx：只供 resolveLlmSelection / agents / subagents 软取，
      // 不透传宿主全量（services 白名单纪律）。
      const hostServices = {
        agents: services['host.agents'] ?? null,
        subagents: services['host.subagents'] ?? null,
        agentDefaultModel: services['host.agentDefaultModel'] ?? null,
      };
      const miniCtx = { get: (k) => hostServices[k] ?? null };
      const publish = services['agint.eventBus.publish'];
      return await runObserve({
        abtest, population,
        ctx: miniCtx,
        publish: typeof publish === 'function' ? publish : null,
        tasksDir: join(repoRoot, 'plugins', 'agint-abtest', 'tasks'),
        repoRoot,
      });
    },
  },
  {
    // 命题自动跟踪重判（2026-11-29 新增）。决策系统命题层的硬约束：
    // 「同一命题在证据截止时点变化后必须重算，并追加新日志行」（17 号 7.6.4）。
    // 系统里原先没有入口在执行它 —— 判定只能靠人在会话里手动调 crisis_prop，
    // 于是活命题的输出停在入库那一刻，而世界里还在继续走。CF-39 记了这条。
    //
    // 排期 daily 11:20：避开 02:30/03:00/04:00/04:30/04:45/05:15/05:45/06:00/
    // 06:15/06:30/06:45/07:00/07:30/08:00/08:30/09:00/09:30/10:00/10:15/10:30
    // 这些已占槽位与 */30 的半小时栅格；11:20 紧邻 11:00 之后无冲突。
    // 放在上午而不是深夜：回购进展公告这类披露集中在上午，11:20 能吃到当天上午的。
    //
    // 本体是巡检/驱动类 job ⇒ 失败**抛错**不静默 return（SKILL.md 的失败语义）：
    // 静默 skip 会让这个 job 看起来在跑、实际一次都没跑过（K134）。
    // 未配置 config.propWatch 也抛错 —— 「能力不可用」与「实现有 bug」要能分开。
    id: 'prop-watch',
    name: '命题自动跟踪重判',
    schedule: '20 11 * * *', // daily 11:20
    description: '扫决策系统命题库 → 拉取新证据 → 重判在运命题 → 追加判定行（daily）',
    action: async (services) => {
      const cfg = services['agint.propWatch'];
      if (!cfg || !cfg.root || !cfg.script || !cfg.contentRoot) {
        throw new Error(
          'prop-watch: 未配置 agint-cron.config.propWatch —— ' +
            '在 profile 的 cordis.patch.yml 里给 agint-cron 加 config.propWatch{root,script,contentRoot,python}',
        );
      }
      const { propWatchRunner, summarizePropWatch } = await import('./prop-watch.js');
      const result = propWatchRunner.run(cfg);

      // 观测出口：`return` 只把 lastResult 写成字符串 'ok'，不存结果内容，
      // 宿主进程外部读不到 ⇒ 想让「这轮跑出了什么」在外部可见，只能发事件。
      const publish = services['agint.eventBus.publish'];
      let eventEmitted = false;
      if (typeof publish === 'function') {
        try {
          await publish({
            topic: 'agint.propWatch.ran',
            version: 1,
            source: 'agint-cron',
            payload: {
              at: new Date().toISOString(),
              propsScanned: result.propsScanned,
              propsUpdated: result.propsUpdated,
              newItems: result.newItems,
              newEvidence: result.newEvidence,
              judgmentsAppended: result.judgmentsAppended,
              summary: result.summary,
            },
          });
          eventEmitted = true;
        } catch { /* best-effort：发不出去不该让 job 判失败 */ }
      }
      return {
        summary: result.summary,
        summaryText: summarizePropWatch(result),
        propsScanned: result.propsScanned,
        propsUpdated: result.propsUpdated,
        newItems: result.newItems,
        newEvidence: result.newEvidence,
        judgmentsAppended: result.judgmentsAppended,
        eventEmitted,
      };
    },
  },
  {
    // ── 存储回收（2026-12-16）─────────────────────────────────────────────
    //
    // 病：`runStoragePrune()` 全仓**没有任何调用点**，30 条 cron job 无一负责回收；
    // 各域自带的保留期（trajectory 90d / events 30d / metrics 90d / tool-stats 30d）
    // 全部「策略存在、永不执行」。本 job 就是那个缺失的调用点。
    //
    // 排期 Sun 07:00：trajectory 的 PRUNE_CRON 声明的是 `0 6 * * 0`，但 06:00 已被
    // input-gateway-watchdog 占用（schedule-layout 原则① 禁止同分钟）。07:00 与
    // 06:45 / 08:30 均 ≥15 分钟，是语义上最近的可用槽位。
    //
    // ⛔ 默认 dry-run（runStoragePrune 的 dryRun 默认 true）。真删需要二选一：
    //   ① config.storagePrune.dryRun === false（长期开关）；
    //   ② $DSH_HOME 下存在 agint_storage_prune_apply_once 标记（一次性 apply，
    //      跑完自动删除 ⇒ 不会遗留成长期真删）。
    //   删除是不可逆动作，无人值守任务不允许默认执行它。
    id: 'storage-prune-weekly',
    name: '存储回收',
    schedule: '0 7 * * 0', // Sun 07:00
    description: '按各域已有保留期回收（events/metrics/trajectory/toolStats）+ .bak 归档 + 孤儿 tmp（默认 dry-run）',
    action: async (services) => {
      const { runStoragePrune, appendPruneAudit, defaultAuditPath, hasApplyOnceMarker, clearApplyOnceMarker, APPLY_ONCE_MARKER } =
        await import('./storage-prune.js');
      const { resolveStorageRoot } = await import('./storage-guard.js');
      const cfg = services['agint.storagePrune'] ?? {};
      const storageRoot = resolveStorageRoot({ root: cfg.storageRoot ?? null });
      const markerPath = join(dirname(storageRoot), APPLY_ONCE_MARKER);
      const marker = hasApplyOnceMarker(markerPath);
      // 默认 dry-run：只有配置显式 false 或标记存在才真删。
      const dryRun = marker ? false : cfg.dryRun !== false;

      const result = await runStoragePrune({
        services,
        storageRoot,
        dryRun,
        backupDir: cfg.backupDir ?? null,
        tmpMaxAgeHours: cfg.tmpMaxAgeHours,
      });

      const steps = result.steps ?? [];
      const removedByDomain = {};
      for (const s of steps) {
        if (s.status === 'ok') removedByDomain[s.step] = s.removed ?? 0;
      }
      const errorSteps = steps.filter((s) => s.status === 'error');
      const fileErrors = result.files?.errors ?? [];
      // 审计/指标是**旁路**：写失败只记 warnings，不把已经跑完的回收判成失败。
      const warnings = [];
      const summary = {
        dryRun: result.dryRun,
        applyOnce: marker,
        storageRoot,
        removedByDomain,
        removedTotal: Object.values(removedByDomain).reduce((a, b) => a + b, 0),
        // 已发生 / 将发生分开报（演练档不许把「将删」写成「已删」）
        archivedBackups: result.files?.backups?.archived?.length ?? 0,
        wouldArchiveBackups: result.files?.backups?.wouldArchive?.length ?? 0,
        deletedBackups: result.files?.backups?.deleted?.length ?? 0,
        tmpCandidates: result.files?.tmp?.candidates?.length ?? 0,
        deletedTmp: result.files?.tmp?.deleted?.length ?? 0,
        tmpMaxAgeHours: result.files?.tmp?.maxAgeHours ?? null,
        totalFreedBytes: result.totalFreedBytes ?? 0,
        wouldFreedBytes: result.wouldFreedBytes ?? 0,
        skipped: steps.filter((s) => s.status === 'skipped').map((s) => s.step),
        errors: [...errorSteps.map((s) => `${s.step}: ${s.reason}`), ...fileErrors],
        warnings,
      };

      // 审计：每次运行一行（含 dry-run）。路径与快照同层，不放进 storages/。
      const auditPath = cfg.auditPath ?? defaultAuditPath(storageRoot);
      let audit = null;
      try {
        audit = appendPruneAudit(auditPath, { at: new Date().toISOString(), ...summary });
      } catch (error) {
        warnings.push(`audit: ${error?.message ?? error}`);
      }

      // 度量：把每域删了多少写成时间序列。指标缺席不阻断回收。
      let metricsRecorded = 0;
      const metrics = services['agint.metrics'];
      if (typeof metrics?.record === 'function') {
        const rows = Object.entries(removedByDomain).map(([domain, removed]) => ({
          key: `storage.prune.removed.${domain}`,
          value: removed,
          unit: 'count',
          label: `存储回收删除行数 ${domain}`,
          meta: { dryRun: result.dryRun, applyOnce: marker },
        }));
        rows.push({
          key: 'storage.prune.freedBytes', value: summary.totalFreedBytes, unit: 'bytes',
          label: '存储回收已释放字节（.bak 归档 + 孤儿 tmp）',
          meta: { dryRun: result.dryRun, wouldFreedBytes: summary.wouldFreedBytes },
        });
        rows.push({
          key: 'storage.prune.errors', value: summary.errors.length, unit: 'count',
          label: '存储回收错误数',
          meta: { errors: summary.errors.slice(0, 10), warnings: warnings.slice(0, 10) },
        });
        try {
          const r = await metrics.record(rows);
          metricsRecorded = r?.count ?? 0;
        } catch (error) {
          warnings.push(`metrics: ${error?.message ?? error}`);
        }
      }
      summary.metricsRecorded = metricsRecorded;
      summary.auditPath = audit?.path ?? null;
      summary.auditLines = audit?.lines ?? null;
      if (warnings.length > 0) {
        // 旁路失败要留痕，但不得把已经跑完的回收记成 failed（会掩盖真正的失败）。
        console.warn('[agint-cron:storage-prune-weekly] 旁路失败（回收结论不变）：' + warnings.join(' ｜ '));
      }

      // 观测出口：lastResult 只存 'ok'，回收结果必须自己发出来才在宿主外可见。
      const publish = services['agint.eventBus.publish'];
      if (typeof publish === 'function') {
        try {
          await publish({ topic: 'storage.prune.ran', version: 1, source: 'agint-cron', payload: summary });
        } catch { /* 发不出去不该让回收判失败 */ }
      }

      // 标记只在**跑完之后**清（apply 前清会吞掉一次批准；跑完清最多重跑一次，幂等）。
      if (marker) clearApplyOnceMarker(markerPath);

      // 失败可见：只有**回收本身**失败（步骤错误 / 归档 keep 自检失败 / 文件删不掉）
      // 才让调度层记 failed。审计与指标写失败在 warnings 里。
      if (summary.errors.length > 0) {
        throw new Error(`storage-prune: ${summary.errors.join(' ｜ ')}`);
      }
      return summary;
    },
  },
  {
    // ── 存储体量日度量（2026-12-16）─────────────────────────────────────────
    //
    // 病：storage-guard.js 早就写好了（域字节 / 行数 / 日增 / 备份占用 / 事件 topic），
    // 但它**没有任何调度入口** ⇒ 28 项指标里没有一项覆盖存储体积。
    //
    // 排期 daily 12:30：12:00 是 agents-rule-audit，12:30 与它相隔 30 分钟；
    // 选在白天是为了缺口告警能在老板在线时被看到。
    //
    // 职责边界：本 job **只读** —— 扫描、落快照、写指标、报缺口。
    // 删除一律在 storage-prune-weekly（且默认 dry-run）。度量与回收分开，
    // 才能出现「有回收路径 / 没回收路径」这张对照表。
    id: 'storage-guard-daily',
    name: '存储体量日度量',
    schedule: '30 12 * * *', // daily 12:30
    description: '扫存储域体积/行数/日增/JSONL/备份占用 → 写指标 + 快照，报「没有回收路径」的域（只读）',
    action: async (services) => {
      const guard = await import('./storage-guard.js');
      const cfg = services['agint.storageGuard'] ?? {};
      const storageRoot = guard.resolveStorageRoot({ root: cfg.storageRoot ?? null });
      const dshHome = guard.resolveDshHome();

      const scan = guard.scanStorage(storageRoot);
      // 存储根之外的只增目录：预算先验的决策审计（设计 §6.4 明确不自动删）
      scan.extras = guard.scanExtraDirs([{
        label: 'budget-prior-audit',
        dir: join(dshHome, 'budget-prior', 'audit'),
        note: 'budget-prior/lib/audit.js：不可篡改审计，清理必须人来删',
      }]);

      const snapshotPath = cfg.snapshotPath ?? join(dshHome, guard.SNAPSHOT_FILE);
      const today = guard.dayKey();
      const snapshots = guard.loadSnapshot(snapshotPath).snapshots;
      // 同日重跑时，上一份必须是**另一天**的快照，否则 delta 会变成「今天减今天」= 恒 0。
      const previous = snapshots.find((s) => s && s.date !== today) ?? null;
      const rows = guard.buildGuardMetrics({ scan, previous, today });
      const gaps = guard.retentionGaps(scan);

      // 记忆库重复内容组数（无保留期域的可解释读数；不删，只报）。
      let duplicateGroups = null;
      const memory = services['agint.memory'];
      if (typeof memory?.list === 'function') {
        try {
          const all = await memory.list();
          const seen = new Map();
          for (const m of all ?? []) {
            const k = `${m?.type ?? ''}\u0000${m?.content ?? ''}`;
            seen.set(k, (seen.get(k) ?? 0) + 1);
          }
          duplicateGroups = [...seen.values()].filter((n) => n > 1).length;
          rows.push({
            key: 'storage.memory.duplicateGroups',
            value: duplicateGroups,
            unit: 'count',
            label: '记忆库内容重复组数（写入端已去重，历史重复待 decay/人工）',
            meta: { entries: all?.length ?? 0 },
          });
        } catch { /* 记忆域不可用 ⇒ 少一个读数，不影响存储度量 */ }
      }

      const metrics = services['agint.metrics'];
      let metricsRecorded = 0;
      if (typeof metrics?.record === 'function') {
        try {
          metricsRecorded = (await metrics.record(rows))?.count ?? 0;
        } catch (error) {
          console.warn('[agint-cron:storage-guard-daily] 指标写入失败：' + (error?.message ?? error));
        }
      }

      let snapshotSaved = false;
      try {
        guard.saveSnapshot(snapshotPath, guard.toSnapshot(scan, { now: Date.now() }));
        snapshotSaved = true;
      } catch (error) {
        console.warn('[agint-cron:storage-guard-daily] 快照写入失败：' + (error?.message ?? error));
      }

      const summary = {
        root: storageRoot,
        snapshotPath,
        metrics: rows.length,
        metricsRecorded,
        snapshotSaved,
        totalBytes: scan.totalBytes,
        totalRows: scan.totalRows,
        backups: scan.backups?.length ?? 0,
        tmpFiles: scan.tmpFiles?.length ?? 0,
        jsonl: (scan.jsonl ?? []).map((f) => ({ name: f.name, bytes: f.bytes, lines: f.lines })),
        duplicateGroups,
        gaps,
        checkedAt: new Date().toISOString(),
      };

      if (gaps.length > 0) {
        // 只报不抛：没有保留期是**治理缺口**，不是本 job 的故障。
        // 抛错会让调度层把纯观测任务记 failed，反而掩盖真正的错误。
        console.warn(
          '[agint-cron:storage-guard-daily] 无回收路径的存储项 ' + gaps.length + ' 项：' +
          gaps.map((g) => `${g.name}(${g.reason})`).join(' ｜ '),
        );
      }
      return summary;
    },
  },
  {
    // 宿主能力面巡检（2026-12-21）。宿主换版本此前只靠人发现：dsh 0.3.0-rc.4
    // 14:59 就装上，25 分钟后才因 `runtime-copy-drift` 被人看见；期间门禁全绿，
    // 跑的却是旧解析根。dsh-surface 早就能答三问（换版本了没 / 能力面变了没 /
    // AGINT 依赖的还在没），缺的只是调度入口 —— 本 job 补这一格。
    //
    // 排期 daily 07:15：周一 07:00 curator / 07:30 evolve-review 之间（两侧各 15min），
    // 周二 07:00 evolution-cycle 之后 15min；纯读 asar + 哈希，非 LLM ⇒ 不进 HEAVY。
    //
    // 退出码语义直接沿用脚本（OK 0 / DIFF 1 / NO_ENV 2 / UPGRADED 3）：
    //   · UPGRADED 是**信号不是故障** ⇒ 返回 exit=3 并 warn，不抛（否则调度层记 failed，
    //     把「有新版本要承接」误报成「巡检坏了」）；
    //   · DIFF（能力面漂移 / 完整性不符）真抛：这是要人看的红；
    //   · NO_ENV（本机没有 dsh 安装）记 skipped，不抛也不计成功。
    id: 'dsh-surface-watch',
    name: '宿主能力面巡检',
    schedule: '15 7 * * *', // daily 07:15
    description: '每日核宿主版本与能力面（服务/事件/类型/包）：换版本（exit 3）或能力面漂移（exit 1）即报',
    action: async (services) => {
      const repoRoot = services['agint.repoRoot'];
      if (!repoRoot) {
        throw new Error(
          'dsh-surface-watch: 未配置 agint.repoRoot —— 无法定位 bin/dsh-surface.mjs；' +
            '在 profile 的 cordis.patch.yml 里给 agint-cron 配 config.repoRoot',
        );
      }
      const script = join(repoRoot, 'bin', 'dsh-surface.mjs');
      const r = spawnSync(process.execPath, [script, '--json'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 180_000,
      });
      if (r.error) throw new Error(`dsh-surface-watch: 起不来 ${script}：${r.error.message}`);

      const stdout = String(r.stdout || '').trim();
      let doc;
      try {
        doc = JSON.parse(stdout);
      } catch (e) {
        const tail = String(r.stderr || '').trim().split('\n').slice(-3).join(' | ');
        throw new Error(`dsh-surface-watch: --json 输出不可解析（${e.message}）stderr=${tail}`);
      }

      const exit = typeof doc.exit === 'number' ? doc.exit : (r.status ?? 1);
      const hostVersion = doc.host?.version ?? null;
      const upgrade = doc.upgrade ?? {};

      if (exit === 2 || doc.queried === false) {
        return { exit, skipped: 'no-host', hostVersion, reason: doc.error?.message ?? null };
      }
      if (exit === 3) {
        console.warn(
          `[agint-cron:dsh-surface-watch] 宿主换版本待承接：${hostVersion}` +
            `（hostChanged=${upgrade.hostChanged} surfaceChanged=${upgrade.surfaceChanged} ` +
            `packageChanged=${upgrade.packageChanged}）；按 docs/dsh-upgrade-handbook.md 承接`,
        );
        return { exit, hostVersion, upgrade, needsTakeover: true };
      }
      if (exit !== 0) {
        throw new Error(
          `dsh-surface-watch: 能力面判定 exit=${exit}（${doc.exitText ?? '未知'}）` +
            ` 宿主=${hostVersion} 完整性=${doc.integrity?.ok}`,
        );
      }
      return { exit, hostVersion, upgrade, counts: doc.counts ?? null };
    },
  },
  {
    // 宿主升级自动承接（2027-01-02）。dsh-surface-watch 只报「宿主换版本待承接」，
    // 但那个信号没送到人眼前（needsTakeover 全仓无读取方，warn 进不了外部出口）
    // ⇒ 承接动作也自动化：探到 hostChanged 就跑 bin/adopt-dsh.mjs --record-surface
    // （解包 / 逐文件 sha256 校验 / 切 5 条解析链 / 重录能力面 / 跑 6 项门禁），
    // 再复探 dsh-surface 回到 exit 0 才算完，并发事件 agint.dshAdopt.ran。
    //
    // 不重启宿主（只许老板双击）；门禁红（真兼容破坏）不硬修，抛错带输出尾巴交给人。
    // 子进程用异步 execFile：解包两万文件要几分钟，spawnSync 会把宿主事件循环冻住。
    //
    // 排期 daily 07:45：dsh-surface-watch（07:15）之后 30min；下一个日 job 08:30 前 45min。
    id: 'dsh-adopt-watch',
    name: '宿主升级自动承接',
    schedule: '45 7 * * *', // daily 07:45
    description: '每日探宿主版本（dsh-surface --json）；若已换版本 → 自动跑 adopt-dsh 承接并发事件；不重启宿主',
    action: async (services) => {
      const repoRoot = services['agint.repoRoot'];
      if (!repoRoot) {
        throw new Error(
          'dsh-adopt-watch: 未配置 agint.repoRoot —— 无法定位 bin/dsh-surface.mjs 与 bin/adopt-dsh.mjs；' +
            '在 profile 的 cordis.patch.yml 里给 agint-cron 配 config.repoRoot',
        );
      }
      const { runDshAdopt } = await import('./dsh-adopt.js');
      return await runDshAdopt({
        repoRoot,
        publish: services['agint.eventBus.publish'],
      });
    },
  },
];

/** Validate and parse job schedules into parsed cron objects. */
export function compileJobs(jobs = defaultJobs) {
  return jobs.map((job) => {
    if (!job.id || !job.schedule || typeof job.action !== 'function') {
      throw new Error(`agint-cron: invalid job spec (id=${job.id})`);
    }
    return { ...job, parsed: parseCron(job.schedule) };
  });
}