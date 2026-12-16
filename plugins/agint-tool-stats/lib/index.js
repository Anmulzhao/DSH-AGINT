/**
 * agint-tool-stats: D2 — 工具使用统计服务（提供 `agint.toolStats`）。
 *
 * HOST plane, single instance. 监听 tools/result waterfall，追加写
 * ~/.dsh/storages/agint_tool_stats.jsonl；提供 5 个读取方法 + 1 个
 * model-visible 工具。
 *
 * 设计依据：wiki/AGINT/d2-dream-evolve-linkage.md Step 1。
 * 模型可见工具：tool_stats_summary（仅 1 个，最小可用）。
 *
 * Row (profile cordis.patch.yml):
 *   - insert:
 *       - id: agint-tool-stats
 *         name: ./plugins/agint-tool-stats/lib/index.js
 *         config:
 *           jsonlPath: .../agint_tool_stats.jsonl
 */

/**
 * 懒取上游服务的小工具（导出以便单测）。
 *
 * ⛔ 为什么不能 `const svc = ctx.get(key)` 在 apply 时取一次：
 *   插件 apply 与上游服务注册**没有顺序保证** —— 取早了就恒为 null，
 *   表现是"字段落了、值恒空"，看起来接上了其实没接（2026-10-21 运行态取证：
 *   重启后 20 条记录的 deltaTokens 全 null、tokenSource 19/20 为 null）。
 *   每次使用时重新取，才能覆盖"上游晚于本插件注册"的情况。
 *
 * @param {object} ctx  cordis context
 * @param {string} key  服务键
 * @returns {() => (object|null)}
 */
export function lazyService(ctx, key) {
  return () => {
    try { return (ctx.get && ctx.get(key)) || null; } catch { return null; }
  };
}

import { resolve as resolvePath, dirname as dirnamePath, join as joinPath } from 'node:path';
import { appendFile, readFile, stat, writeFile } from 'node:fs/promises';
import { pruneToolStats, ROLLUP_FILENAME } from './prune.js';import { createHash } from 'node:crypto';
import { z } from 'zod';
// 会话解析统一走中立提取器（双格式 v3/jsonl + 去重）——修 backfill 只认
// session.jsonl.zstd、漏读全部 v3 会话的历史 bug（Phase 1，2026-09-17）。
import {
  listSessionLogs,
  loadSession,
  extractToolCalls,
  decompressSession,
} from '../../agint-session-extract/index.js';
import { createSessionSource } from '../../agint-session-source/lib/index.mjs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  stableStringify,
  classifyError,
  classifyOk,
  summarize,
  slowest,
  failureRate,
  timeseries,
  repeatPatterns,
} from './aggregate.js';
// 资源窗口聚合（2026-10-26，D2）：给 D-QAF「有效进化增量」供料。
// 口径只在 resource-window.js 定义一次；本插件只负责读盘 + 传窗口。
import { summarizeResourceWindow } from './resource-window.js';
// turn 级精确 token（2026-12-13）：折叠会话事件流拿 provider 上报用量。
// ⛔ 不替换 deltaTokens（量纲不同，见文件头）；写 agint_turn_usage.jsonl 供 turnTokens 消费。
import {
  TURN_EVENT_TYPES,
  loadDeriveTurnTokenUsage,
  recordTurnUsage,
  backfillTurnUsage as backfillTurnUsageFromLogs,
} from './turn-usage.js';
// 工具面静态减法（2026-12-08）：deferLoading 路线在当前路由上被宿主剥掉、
// 端点也不认（见 gate.js 顶部取证），restrict 是唯一现成可用的减法。
import { installToolGate } from './gate.js';

const DAY_MS = 86400000;

const name = 'agint-tool-stats';
// tools 必须在 inject 里：要注册 model-visible 工具。
const inject = ['tools'];

const Config = z.object({
  jsonlPath: z.string().default(
    () => (process.env.DSH_HOME || (process.env.HOME + '/.dsh')) + '/storages/agint_tool_stats.jsonl',
  ),
  // turn 级 billing 数据落盘路径。粒度 = 一次 turn（一轮模型回复）的实际计费。
  // 来自宿主 claude-code-mods 的 turn.complete hook（含 TurnUsage 四字段）。
  turnUsagePath: z.string().default(
    () => (process.env.DSH_HOME || (process.env.HOME + '/.dsh')) + '/storages/agint_turn_usage.jsonl',
  ),
  sessionsRoot: z.string().default(
    () => (process.env.DSH_HOME || (process.env.HOME + '/.dsh')) + '/sessions',
  ),
  // 工具面减法。默认 dryRun：只记录「本来会 deny 什么、省多少字节」，
  // 不改变行为。名单误伤的后果是 UNKNOWN_TOOL 且**静默**（不报错、只调不到），
  // 所以必须先看日志再关 dryRun。
  toolGate: z.object({
    enabled: z.boolean().default(true),
    dryRun: z.boolean().default(true),
    extraDeny: z.array(z.string()).default(() => []),
    allow: z.array(z.string()).default(() => []),
  }).default(() => ({ enabled: true, dryRun: true, extraDeny: [], allow: [] })),
  // 参数正文落盘开关（2026-12-13 落地既有契约，见 test/smoke.mjs ①/②）。
  //
  // 默认 **false**：只落 `argsBytes`（原参数字节数）+ `argsPreview`（前 120 字符），
  // 不落 args 正文。理由（生产实测）：args 占全文件 57.5%，而每行**已经**有
  // `argFingerprint`(sha256) + `argsHash` ⇒ 正文对统计口径零增量，纯体积负担。
  // 需要看原始参数的场景（重复模式的人工核对）用 argsPreview 足够。
  // 置 true 恢复旧行为（落全文），供排障期临时开启。
  storeArgs: z.boolean().default(false),
});

function apply(ctx, config) {
  // 归一化入口（2026-12-13）：宿主传的是已解析配置，但测试与嵌入方可能直接
  // 传部分字段（如只给 jsonlPath + storeArgs）。不归一化会让 `resolvePath(undefined)` 抛错，
  // 而抛错发生在 default() 生效之前 —— 默认值本来就该在这里补齐。
  config = Config.parse(config ?? {});
  const jsonlPath = resolvePath(config.jsonlPath);
  const turnUsagePath = resolvePath(config.turnUsagePath);
  const sessionsRoot = resolvePath(config.sessionsRoot);

  // ── turn 级 billing（B2，2026-12-09）──
  // 宿主 mod hook：turn.complete 含 TurnUsage（input/output/cache token + model），
  // 是**实际计费额**（区别于 tokenMeter 的"调用前后会话累计差值"口径）。
  //
  // ⚠️ 软依赖 + 延迟注册（2026-12-09 运行态取证）：
  //   dsh profile 有两层 patch —— bundle 层（含 AGINT 自己）比 user patch 先 apply。
  //   claude-code-mods 是从 user patch insert 的，所以 **AGINT 先 apply、宿主插件后 apply**。
  //   如果同步注册，AGINT apply 时 claudeCodeMods 还没被 provide ⇒ 恒 null。
  //   修法：每 200ms 重试一次 lazyService，最多 30 次（~6s）。
  //   服务就绪后注册 mod 并返回 disposer，否则超时静默跳过。
  //
  // 同时桥接到 AGINT event-bus（2026-12-09 升级）：
  //   turn.complete 不只是 tool-stats 自己关心的落盘点，也是进化闭环的输入信号 ——
  //   哪个 model、哪轮对话花了多少、在什么时段，curriculum 可以据此调整课程节奏，
  //   budget-prior 可以据此校准预算分配。写 JSONL 是"存档"，publish 到 bus 是"即时广播"。
  //   ⚠️ bus publish 是 async 的，必须 fire-and-forget（不能阻塞 mod hook）。
  //      bus 缺席时静默跳过 —— event-bus 也是软依赖，不声明 inject。
  const getClaudeCodeMods = lazyService(ctx, 'claudeCodeMods');
  const getBusPublish = lazyService(ctx, 'agint.eventBus.publish');
  ctx.effect(() => {
    let disposed = false;
    let registeredDisposer = null;
    let retries = 0;
    const MAX_RETRIES = 30;  // 30 * 200ms = 6s
    const INTERVAL_MS = 200;

    const tryRegister = () => {
      if (disposed) return;
      const mods = getClaudeCodeMods();
      if (!mods || typeof mods.add !== 'function') {
        retries++;
        if (retries >= MAX_RETRIES) {
          console.info('[agint-tool-stats] claudeCodeMods not available after retries — turn.complete hook skipped');
          return;
        }
        setTimeout(tryRegister, INTERVAL_MS);
        return;
      }
      // 注册 mod（mods.add 返回 disposer）
      try {
        registeredDisposer = mods.add({
          name: 'agint-tool-stats',
          register(on) {
            // ── turn.complete hook（waterfall：保持链通，旁路落盘）──
            on('turn.complete', async ($, e, next) => {
              try {
                const usage = e?.usage;
                if (usage && typeof usage === 'object') {
                  const record = {
                    ts: Date.now(),
                    turnId: String(e.turnId ?? ''),
                    reason: String(e.reason ?? ''),
                    isAborted: !!e.isAborted,
                    durationMs: Number(e.durationMs ?? 0) || null,
                    sessionId: currentSessionId ?? null,
                    agentId: e.agentId ?? null,
                    input_tokens: Number(usage.input_tokens ?? 0) || 0,
                    output_tokens: Number(usage.output_tokens ?? 0) || 0,
                    cache_read_input_tokens: Number(usage.cache_read_input_tokens ?? 0) || 0,
                    cache_creation_input_tokens: Number(usage.cache_creation_input_tokens ?? 0) || 0,
                    model: String(usage.model ?? ''),
                  };
                  // ① 落 JSONL（持久存档）
                  await appendFile(turnUsagePath, JSON.stringify(record) + '\n', 'utf8');

                  // ② 写 $.state → 自动触发 band 刷新
                  //    SurfaceTable 跟踪 ui.render 时读了哪些 state slot，
                  //    一旦 state 变化就自动重绘 AbovePrompt band。
                  //    plugin name 必须跟 ui.render hook 里读的完全一致。
                  try {
                    await $.state.set(
                      { plugin: 'agint-tool-stats', key: 'latest-turn' },
                      {
                        input: record.input_tokens,
                        output: record.output_tokens,
                        cacheRead: record.cache_read_input_tokens,
                        cacheCreate: record.cache_creation_input_tokens,
                        model: record.model,
                        turnId: record.turnId,
                        reason: record.reason,
                        total: record.input_tokens + record.output_tokens + record.cache_read_input_tokens + record.cache_creation_input_tokens,
                      },
                    );
                  } catch (stateErr) {
                    console.debug('[agint-tool-stats] $.state.set failed (band refresh skipped):', stateErr?.message);
                  }

                  // ③ 发布到 AGINT event-bus（即时广播）
                  // ⚠️ fire-and-forget：绝不 await，hook 要快速返回
                  // bus 缺席（getBusPublish() 返回 null）时静默跳过
                  const busPublish = getBusPublish();
                  if (typeof busPublish === 'function') {
                    Promise.resolve()
                      .then(() => busPublish({
                        topic: 'input.signal.mod.turn-complete',
                        source: 'agint-tool-stats',
                        payload: {
                          // hostEvent 来源标注：这是 mod hook 桥来的，不是 ctx.on 事件
                          hostEvent: 'mod/turn-complete',
                          turnId: record.turnId,
                          reason: record.reason,
                          isAborted: record.isAborted,
                          durationMs: record.durationMs,
                          sessionId: record.sessionId,
                          agentId: record.agentId,
                          // TurnUsage 四字段（宿主 Billing 级）+ model
                          input_tokens: record.input_tokens,
                          output_tokens: record.output_tokens,
                          cache_read_input_tokens: record.cache_read_input_tokens,
                          cache_creation_input_tokens: record.cache_creation_input_tokens,
                          model: record.model,
                          total_tokens: record.input_tokens + record.output_tokens + record.cache_read_input_tokens + record.cache_creation_input_tokens,
                        },
                      }))
                      .catch((err) => console.debug('[agint-tool-stats] turn.complete bus publish failed:', err?.message ?? err));
                  }
                }
              } catch (err) {
                // hook 里不许抛 —— 抛了会击穿宿主的 hook 链（agint-event-bus H2 同形纪律）
                console.debug('[agint-tool-stats] turn.complete persist failed:', err?.message ?? err);
              }
              // 保持链通：AGINT 不消费 turn.complete 的 output，只旁路记录
              if (typeof next === 'function') return next(e);
              return { text: e?.answer ?? '' };
            });

            // ── ui.render hook（band 小条渲染）──
            // 宿主在 prompt 上方画 AbovePrompt band，通过 ui.render 事件调所有 mod 的这个 hook。
            // hook 返回 UiNode 树（Box/Text/Button），宿主序列化成纯数据后渲染。
            //
            // 关键机制：SurfaceTable 跟踪 hook 里 $.state.get() 读了哪些 slot，
            // 一旦 turn.complete hook 里 $.state.set() 写了同一个 slot → 自动重绘。
            // 所以这里只读、不写；刷新靠宿主的 state 跟踪链。
            //
            // band 内容：一行 row 布局，显示最近一次 turn 的 model + token 消耗。
            // 首次会话还没有 turn 数据 → 返回空（宿主不画这条 band）。
            on('ui.render', async ($, _input) => {
              try {
                // 读 state —— 宿主会跟踪这个 slot，变化时自动重绘
                const { value } = await $.state.get({ plugin: 'agint-tool-stats', key: 'latest-turn' });
                if (!value || typeof value !== 'object' || !value.model) {
                  return null;  // 没有数据就不画 band
                }

                // 拿到宿主给的 Box/Text/Button 构造器
                const { Box, Text } = $.ui.resolve();

                const total = value.total || (value.input + value.output + value.cacheRead + value.cacheCreate);
                // 格式化数字：≥1000 显示 12.3K
                const fmt = (n) => {
                  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
                  return String(n);
                };

                return Box({
                  flexDirection: 'row',
                  gap: 6,
                  paddingX: 2,
                  paddingY: 1,
                  children: [
                    Text({ bold: true, color: '#ff9944', children: `${value.model}` }),
                    Text({ color: '#66cc66', children: `in:${fmt(value.input)}` }),
                    Text({ color: '#88ccff', children: `out:${fmt(value.output)}` }),
                    value.cacheRead > 0
                      ? Text({ color: '#aa88ff', dimColor: true, children: `cache:${fmt(value.cacheRead)}` })
                      : null,
                    Text({ color: '#cccccc', children: `total:${fmt(total)}` }),
                    value.reason === 'answer'
                      ? Text({ color: '#66cc66', children: '✓' })
                      : Text({ color: '#ff6666', children: `✗ ${value.reason}` }),
                  ].filter(Boolean),
                });
              } catch (err) {
                // ui.render 里不许抛 —— 抛了这条 band 就整体不显示
                console.debug('[agint-tool-stats] ui.render failed:', err?.message);
                return null;
              }
            });
          },
        });
        console.info('[agint-tool-stats] turn.complete mod hook registered');
      } catch (err) {
        console.info('[agint-tool-stats] mod registration failed:', err?.message ?? err);
      }
    };
    tryRegister();

    // effect disposer：清理定时器 + 注销 mod
    return () => {
      disposed = true;
      if (registeredDisposer) {
        try { registeredDisposer(); } catch { /* ignore */ }
      }
    };
  }, 'agint-tool-stats: turn.complete mod hook');

  // ── 工具面减法（2026-12-08）──
  // 挂 agent/created（global: true，否则 scope-filtered 只收到自己 agent 的）。
  // 默认 dryRun：只在日志里报「命中几个、省多少字节」，不动工具面。
  ctx.effect(
    () => installToolGate(ctx, {
      enabled: config.toolGate?.enabled !== false,
      dryRun: config.toolGate?.dryRun !== false,
      extraDeny: config.toolGate?.extraDeny ?? [],
      allow: config.toolGate?.allow ?? [],
      log: (m) => console.log(`[agint-tool-stats:gate] ${m}`),
    }),
    'agint-tool-stats: tool gate',
  );

  // sessionId 缓存：tools/result 不带 sessionId，要从 session/event 维护。
  let currentSessionId = null;
  let writeQueue = Promise.resolve();

  // ── token 计量（2026-10-21 接上游 ctx.tokenMeter，见 capability-boundary.md §4 F3）──
  //
  // 为什么在这里接：D-QAF Phase 3 的「有效进化增量 = Δ(任务完成率) / Δ(Token消耗 +
  // 步数 + 时间)」里，token 项此前**恒缺** —— 全仓 grep token 只有 13 行「恒 null」
  // 占位注释。dsh 0.2.1 已提供确定性计量（replay-aware，不调模型），AGINT 只该消费。
  //
  // 口径（必须写清楚，否则这个数字会变成新的假读数）：
  //   ① 这是**一次工具调用前后**会话累计 token 的差值，不是这次调用本身的计费额。
  //      会话级的模型回复、压缩、重放都可能改变累计值。
  //   ② 上游缺席 ⇒ 该字段 null（不填 0）。0 会被下游当成「测得零」，
  //      而 null 是「没测」—— 两者在 D-QAF 里含义完全不同。
  //   ③ 测量失败不阻断工具统计本身（catch 后置 null）。
  // ⚠️ 2026-10-21 修（运行态取证）：上游服务**不能在 apply 时取一次**。
  //
  // 现象（重启后实测）：tool-stats 落盘的 20 条记录里 deltaTokens 恒 null、
  // tokenSource 19 条 null（仅 1 条 'tokenMeter'）⇒ "接上了 tokenMeter" 是假话。
  // 根因：`ctx.get('tokenMeter')` 在**插件 apply 时**求值，而 tokenMeter 服务
  // 可能在本插件之后才注册 ⇒ 快照恒 null。
  //   （宿主实测：`cordis_inspect_query{provider:Service, service:'tokenMeter'}`
  //     返回完整契约 ⇒ 服务确实在，只是取早了。）
  //
  // 修法：每次测量时**重新取**。不声明 inject 硬依赖，保持软依赖。
  const getTokenMeter = lazyService(ctx, 'tokenMeter');

  /** 取会话当前累计 token；拿不到返回 null（绝不返回 0 冒充）。 */
  function readTotalTokens(session, requestHeader) {
    const tm = getTokenMeter();
    if (!tm || typeof tm.measure !== 'function') return null;
    if (!session) return null;
    try {
      const m = tm.measure(session, requestHeader);
      const v = m?.totalTokens;
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  }

  /** 当前活跃 session 对象（session/created 时留一份引用，measure 要的是 Session 而非 id）。 */
  let currentSession = null;
  /** 每次工具调用开始前的累计值，供 tools/result 时算 delta。 */
  let tokensBeforeCall = null;

  // ── Throttle：tool_stats_summary 一小时最多 N 次，防失控 ──
  // 内部计数器：按 1 小时桶滚动清零。
  const THROTTLE_PER_HOUR = 5;
  let throttleWindowStart = Date.now();
  let throttleCount = 0;
  function checkThrottle() {
    const now = Date.now();
    if (now - throttleWindowStart > 3600_000) {
      throttleWindowStart = now;
      throttleCount = 0;
    }
    if (throttleCount >= THROTTLE_PER_HOUR) {
      const waitMin = Math.ceil((3600_000 - (now - throttleWindowStart)) / 60_000);
      throw new Error(
        `tool_stats_summary: throttled (${THROTTLE_PER_HOUR}/hour reached). ` +
        `Wait ~${waitMin} min, or read ~/.dsh/storages/agint_tool_stats.jsonl directly for raw data.`,
      );
    }
    throttleCount++;
  }

  // ── 维护当前 session id（监听 session/created 拿 id） ──
  // 2026-10-21：同时留一份 session 对象引用 —— tokenMeter.measure() 要的是 Session
  // 实例而不是 id，只存 id 会让 token 计量恒 null（那是"看起来接上了其实没接"）。
  // err-scope: host-aggregate —— session/created 是宿主 emit。
  //   cordis 4.2 起监听器抛错不再被吞，会聚合抛回宿主调用方 ⇒ 本地必须兜住。
  ctx.on('session/created', (session) => {
    try {
      currentSessionId = session?.id ?? session?.sessionId ?? null;
      currentSession = session ?? null;
      tokensBeforeCall = readTotalTokens(currentSession);
    } catch (err) {
      console.error('agint-tool-stats: session/created 监听失败（不阻断宿主）', err?.message ?? err);
    }
  });

  // ── 核心：监听 tools/result（emit 模式，只追加写） ──
  // 签名：'(exec: ToolExecution, result: ToolExecutionResult) => undefined'
  // emit 模式无 next()，不能修改结果。
  // ⚠️ 原文写「Listener failures are contained」——**cordis 4.2 起不再成立**：
  //   同步 emit 会跑完所有监听器再抛 AggregateError，抛错会回到宿主工具执行路径。
  // err-scope: host-aggregate —— 本监听器内任何 throw 都必须就地吞掉。
  ctx.on('tools/result', (exec, result) => {
    try {
      // token 增量：调用后测一次，减去调用前那次。两次都拿到了才有意义；
      // 任一为 null 就写 null（"没测"），不写 0（那是"测得零"，会被下游当成真值）。
      const tokensAfter = readTotalTokens(currentSession);
      const deltaTokens =
        tokensBeforeCall !== null && tokensAfter !== null
          ? tokensAfter - tokensBeforeCall
          : null;
      // 下一次调用的基线 = 本次的终点
      tokensBeforeCall = tokensAfter;
      // 供下游区分「读不到 tokenMeter」与「这次恰好增量为 0」
      // ⚠️ 这里必须在**每次**记录时重新判定上游在不在 —— 不能用 apply 时的快照
      //   （那条快照恒为 null，会让 tokenSource 永远说"上游缺席"）。
      const tokenSource = getTokenMeter() ? 'tokenMeter' : null;

      writeQueue = writeQueue
        .then(() => persist(exec, result, currentSessionId, jsonlPath, {
          deltaTokens,
          tokenSource,
          storeArgs: config.storeArgs,
        }))
        .catch((err) => {
          console.error('agint-tool-stats: persist failed', err.message);
        });
    } catch (err) {
      console.error('agint-tool-stats: tools/result 监听失败（不阻断宿主）', err?.message ?? err);
    }
  });

  // ── turn 级精确 token（2026-12-13，接上游 deriveTurnTokenUsage）────────
  //
  // 为什么在 turn 级另开一路而不是改 deltaTokens：
  //   deltaTokens = 一次工具调用前后的会话累计压力差（含该轮模型回复、启发式估算）。
  //   一个 turn 里多次工具调用共享同一笔模型开销 ⇒ 差值只落在第一次调用上。
  //   `deriveTurnTokenUsage(events)` 是 **一个完整 turn** 的 provider 上报总量，
  //   把它写进每次工具调用会重复计费，写进其中一次会让其余调用凭空为 0。
  //   ⇒ 两条口径并列：工具级 deltaTokens 不动，turn 级精确值落 agint_turn_usage.jsonl。
  //
  // 数据来源是 post-commit 的 `session/event` feed（与 agint-compress-guard 同款），
  // 不是 live Session 对象 —— 事件流可重放，历史 turn 也能算（见 backfillTurnUsage）。
  //
  // 纪律：
  //   ① 只缓冲折叠需要的事件类型，单 turn 超过 MAX_TURN_EVENTS ⇒ 整轮放弃（fail-closed）；
  //   ② derive 缺失（仓库侧解析不到上游包）/ 事件不全 ⇒ 不落盘，**不写 0**；
  //   ③ 监听器里不许抛（抛了会击穿宿主的 session/event 订阅链）。
  const MAX_TURN_EVENTS = 2000;
  const MAX_TURN_BUFFERS = 32;
  const turnBuffers = new Map();
  let turnWriteQueue = Promise.resolve();
  let deriveMissingLogged = false;

  ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type;
      const turn = event?.data?.turn;
      if (!Number.isInteger(turn)) return;
      const sid = session?.id ?? session?.sessionId ?? currentSessionId ?? null;
      const key = `${sid ?? 'no-session'}#${turn}`;

      if (type === 'turn/start') {
        // 缓冲上限：失控的 turn 不该把内存吃光。淘汰最旧的一条（它是未收口的 turn）。
        if (turnBuffers.size >= MAX_TURN_BUFFERS) turnBuffers.delete(turnBuffers.keys().next().value);
        turnBuffers.set(key, { events: TURN_EVENT_TYPES.has(type) ? [event] : [], overflow: false, reason: '' });
        return;
      }

      const buf = turnBuffers.get(key);
      if (!buf) return;
      if (TURN_EVENT_TYPES.has(type)) {
        if (buf.events.length < MAX_TURN_EVENTS) buf.events.push(event);
        else buf.overflow = true;
      }
      if (type !== 'turn/end') return;

      buf.reason = typeof event?.data?.reason?.kind === 'string' ? event.data.reason.kind : '';
      turnBuffers.delete(key);
      if (buf.overflow) {
        console.info(`[agint-tool-stats] turn ${key} 事件数超过 ${MAX_TURN_EVENTS}，跳过 turn 级精确 token（fail-closed）`);
        return;
      }
      const endTime = Number.isFinite(event?.time) ? event.time : Date.now();
      turnWriteQueue = turnWriteQueue
        .then(async () => {
          const derive = await loadDeriveTurnTokenUsage((m) => console.info(m));
          if (!derive) {
            if (!deriveMissingLogged) {
              deriveMissingLogged = true;
              console.info('[agint-tool-stats] turn 级精确 token 停用：上游 deriveTurnTokenUsage 不可用'); 
            }
            return;
          }
          await recordTurnUsage({
            events: buf.events,
            sessionId: sid,
            turn,
            reason: buf.reason,
            turnUsagePath,
            derive,
            ts: endTime,
          });
        })
        .catch((err) => console.debug('[agint-tool-stats] turn usage persist failed:', err?.message ?? err));
    } catch (err) {
      console.debug('[agint-tool-stats] session/event turn usage failed:', err?.message ?? err);
    }
  });

  // ── D1 迁移：会话内容读优先走上游 sessionQuery ──────────────────────────
  // 2026-10-21：backfill 原先 `loadSession(log.path)` 走本地 zstd 解压。
  // 上游 `sessionQuery.readSession(id)` 直接给重放校验过的事件流 ⇒ 不碰磁盘。
  // 上游缺席时回落本地（经 session-source 注入的 readLocal = decompressSession）。
  //
  // ⚠️ onFallback 必须传 —— session-source 的纪律是"回落要出声"。
  //   这里传的是工具（backfill），没有现成的审计出口，所以出声到 console。
  //   这不是静默降级：上游缺席时 backfill 仍在本地读，只是留了痕迹。
  const sessionSource = createSessionSource({
    ctx,
    fallback: async () => [],
    onFallback: (reason) => console.warn(`[agint-tool-stats] ${reason}`),
    source: 'tool-stats/backfill',
    readLocal: (path) => decompressSession(path),
  });

  // ── 读取：暴露 agint.toolStats Service ──
  const toolStats = {
    async summary(args = {}) {
      const records = await readAllRecords(jsonlPath);
      return summarize(records, { since: args.since });
    },
    async slowest(args = {}) {
      const records = await readAllRecords(jsonlPath);
      const limit = args.limit ?? 5;
      return slowest(summarize(records, { since: args.since }), limit);
    },
    async failureRate(args = {}) {
      const records = await readAllRecords(jsonlPath);
      const limit = args.limit ?? 5;
      return failureRate(summarize(records, { since: args.since }), limit);
    },
    async timeseries(args = {}) {
      if (!args.tool) throw new Error('agint.toolStats.timeseries: tool required');
      const records = await readAllRecords(jsonlPath);
      return timeseries(records, args.tool, { since: args.since, bucket: args.bucket });
    },
    async repeatPatterns(args = {}) {
      const records = await readAllRecords(jsonlPath);
      return repeatPatterns(records, {
        since: args.since,
        minRepeats: args.minRepeats ?? 3,
        maxResults: args.maxResults ?? 10,
      });
    },
    /**
     * 窗口资源读数（2026-12-09 升级：双数据源）—— 给 agint-quality-eval 的
     * 「有效进化增量 = Δ完成率 / Δ(token + 步数 + 时间)」供料。
     *
     * 双数据源（2026-12-09）：
     *   1. agint_tool_stats.jsonl（工具级）→ tokens（deltaTokens + 覆盖率）
     *      口径：tool call 前后会话累计 token 差。不等于真实计费额。
     *   2. agint_turn_usage.jsonl（turn 级）→ turnTokens（TurnUsage 四字段 + model 分组）
     *      口径：宿主 billing 引擎直接给的真实计费额。来自 turn.complete mod hook。
     *
     * 两条独立数据源，不做加总。turnTokens 优先（coverage 恒 1 = 完整）。
     * 消费方（effectiveDelta.js 2026-12-09 升级）：有 turnTokens 时用它，否则回退 tokens。
     *
     * 为什么由 tool-stats 出这个方法而不是让 eval 自己读 JSONL：
     *   JSONL 的字段与口径是**本插件的契约**（deltaTokens / token 覆盖 / 任务分组 /
     *   TurnUsage 四字段 / perModel）。让下游自己解析文件 = 同一口径出现两份实现。
     *
     * 窗口语义：`[now - (offsetDays + days), now - offsetDays)`（左闭右开）。
     *   - 近 7 天      → { days: 7, offsetDays: 0 }
     *   - 上一个 7 天  → { days: 7, offsetDays: 7 }
     *
     * @param {{days?: number, offsetDays?: number, nowMs?: number}} [args]
     */
    async resourceWindow(args = {}) {
      const [records, turnRecords] = await Promise.all([
        readAllRecords(jsonlPath),
        readAllRecords(turnUsagePath),
      ]);
      const nowMs = Number.isFinite(args.nowMs) ? args.nowMs : Date.now();
      const days = Number.isFinite(args.days) && args.days > 0 ? args.days : 7;
      const offsetDays = Number.isFinite(args.offsetDays) && args.offsetDays >= 0 ? args.offsetDays : 0;
      const untilMs = nowMs - offsetDays * DAY_MS;
      const sinceMs = untilMs - days * DAY_MS;
      return {
        ...summarizeResourceWindow(records, turnRecords, { sinceMs, untilMs }),
        days,
        offsetDays,
      };
    },
    /** 用 session log 给 JSONL 补 callTs/latencyMs/turn/step/sessionId。幂等。 */
    async backfill(args = {}) {
      const root = args.sessionsRoot ? resolvePath(args.sessionsRoot) : sessionsRoot;
      // D1：优先用本 apply 里创建的 sessionSource（上游优先）
      return backfill(root, jsonlPath, sessionSource);
    },

    /**
     * 历史回填 turn 级精确 token（2026-12-13）。
     *
     * 为什么需要：live 监听只能覆盖「装上新版本之后」的 turn；D-QAF 的基线窗
     * 是 **上一个 7 天**，不回填就永远比不出东西。
     * `deriveTurnTokenUsage` 吃事件流 ⇒ 历史会话可重放 ⇒ 基线窗立刻有数。
     *
     * ⛔ 幂等：已落盘的 `(sessionId, turn)` 不重写；上游包缺失时返回明确原因，不假装成功。
     *
     * @param {{days?: number, sessionsRoot?: string}} [args]
     */
    async backfillTurnUsage(args = {}) {
      const derive = await loadDeriveTurnTokenUsage((m) => console.info(m));
      if (!derive) {
        return {
          ok: false,
          reason: 'deriveTurnTokenUsage-unavailable',
          sessions: 0, turns: 0, written: 0, skipped: 0, unmeasurable: 0, failedSessions: 0,
        };
      }
      const root = args.sessionsRoot ? resolvePath(args.sessionsRoot) : sessionsRoot;
      const loadLog = async (info) => {
        if (sessionSource) {
          const read = await sessionSource.readEvents({ dir: info.sessionId, path: info.path, upstream: true });
          return read.events;
        }
        return loadSession(info.path);
      };
      const stats = await backfillTurnUsageFromLogs({
        sessionsRoot: root,
        turnUsagePath,
        days: Number.isFinite(args.days) ? args.days : 30,
        derive,
        listLogs: (r) => listSessionLogs(r, { warn: (m) => console.warn(`[agint-tool-stats] ${m}`) }),
        loadLog,
        log: (m) => console.warn(m),
      });
      return { ok: true, ...stats };
    },

    /**
     * 明细回收 + 周 rollup（2026-12-13 接线；口径本体在 lib/prune.js）。
     *
     * 这是 `agint-cron/lib/storage-prune.js` 清理清单里登记了很久的
     * `agint.toolStats.prune` —— 能力早就实现，缺的只是 provide 这一行。
     *
     * ⛔ 默认**真跑**（`dryRun` 必须显式传 true）：调用方是周清理 job，
     *    它自己有 dryRun 纪律；本方法再叠一层默认关闭会让那个 job 永远空转。
     * ⛔ 事件投递失败不影响 prune 成败 —— 总线只是通知，不是 RPC。
     */
    async prune(args = {}) {
      const rollupPath = args.rollupPath ?? joinPath(dirnamePath(jsonlPath), ROLLUP_FILENAME);
      const publish = async (topic, payload) => {
        const fn = ctx.get('agint.eventBus.publish');
        if (typeof fn !== 'function') return;
        await fn({ topic, payload });
      };
      return pruneToolStats({
        jsonlPath,
        rollupPath,
        opts: {
          maxAgeDays: args.maxAgeDays,
          dryRun: args.dryRun === true,
        },
        publish,
        now: typeof args.now === 'number' ? args.now : Date.now(),
      });
    },
  };

  ctx.provide('agint.toolStats', toolStats);
  // 单独 provide 一个键：smoke 与 cron 的清理清单都按这个键取，不经过对象属性。
  ctx.provide('agint.toolStats.prune', (args) => toolStats.prune(args));

  // ── 注册 model-visible 工具（让模型能在会话中调 summary） ──
  ctx.tools.register(defineTool({
    name: 'tool_stats_summary',
    description:
      '查询工具使用画像：每个工具的调用次数、失败率、平均延迟、p95 延迟。' +
      '数据来源：~/.dsh/storages/agint_tool_stats.jsonl。' +
      '典型用法：会话结束看一眼本周的工具表现，定位失败率高/延迟高的工具。' +
      `限速：${5}/小时（防失控）。超限抛错，此时可直接读上述 JSONL 取原始数据。`,
    parameters: {
      since: { type: 'string', description: '时间窗口，支持 s/m/h/d 后缀（如 "1h"、"7d"）；省略 = 全部' },
      limit: { type: 'number', description: '返回最多多少条（默认 20，按 calls 降序）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          summary: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_a, v) => {
        if (!v.summary?.length) return [{ type: 'text', text: 'tool_stats_summary: no data yet' }];
        const lines = v.summary.map((s) =>
          `  ${s.tool.padEnd(28)} ${String(s.calls).padStart(4)} calls · ${(s.failRate * 100).toFixed(1)}% fail · avg ${s.avgMs}ms · p95 ${s.p95Ms}ms`
        );
        return [{ type: 'text', text: `tool_stats_summary: ${v.summary.length} tools\n${lines.join('\n')}` }];
      },
    },
    async execute(args) {
      checkThrottle();
      const records = await readAllRecords(jsonlPath);
      const all = summarize(records, { since: args.since });
      const limit = args.limit ?? 20;
      return { summary: all.slice(0, limit) };
    },
  }));
}

/**
 * 按 `storeArgs` 产出参数相关字段（2026-12-13）。
 *
 * - `storeArgs:true`  ⇒ `{ args }`，与旧行为逐字一致（排障期临时开启）
 * - `storeArgs:false` ⇒ `{ argsBytes, argsPreview }`，正文不落盘
 *
 * `argsPreview` 固定 120 字符：足够人工核对"这个重复模式在调什么"，
 * 又不会让预览本身变成新的体积来源。
 *
 * @param {unknown} args
 * @param {boolean} storeArgs
 * @returns {{args?: unknown, argsBytes?: number, argsPreview?: string}}
 */
function argsFieldOf(args, storeArgs) {
  if (storeArgs) return { args };
  const text = JSON.stringify(args) ?? 'null';
  return { argsBytes: Buffer.byteLength(text, 'utf8'), argsPreview: text.slice(0, 120) };
}

async function persist(exec, result, sessionId, jsonlPath, tokenInfo = {}) {
  // emit 事件传过来的是展开对象（exec.name / exec.arguments），
  // 不是 Session Log 里那种嵌套的 {data: {...}} 结构。
  // 两种形态都兼容：直接属性优先，回退到 .data.xxx。
  const e = exec?.data ?? exec;
  const r = result?.data ?? result;
  const tool = e?.name ?? e?.tool ?? 'unknown';
  const args = e?.arguments ?? {};
  const execTime = e?.time ?? exec?.time ?? null;
  const resultTime = r?.time ?? result?.time ?? execTime;
  const latencyMs = (resultTime && execTime) ? (resultTime - execTime) : null;
  const resultText = r?.message?.content ?? r?.message ?? result?.message ?? result;
  const ok = classifyOk(r?.message ?? result);
  const errorKind = ok ? null : classifyError(tool, JSON.stringify(resultText).slice(0, 500));
  const argFingerprint = createHash('sha256')
    .update(`${tool}::${stableStringify(args)}`)
    .digest('hex');
  // ─── D-QAF 字段 (提案 42b038aa 组合级 C-HARM) ────────────────
  // argsHash: 纯 args 的 hash(不含 tool 名),用于 C-Reuse 检测同类调用
  // parentIdx: 调用依赖树父节点,用于 C-Alignment 并行/串行检测
  // 两者默认 null,LLM 不传也能正常 append(向后兼容)
  const argsHash = createHash('sha256')
    .update(stableStringify(args))
    .digest('hex')
    .slice(0, 16);
  const parentIdx = e?.parentIdx ?? exec?.parentIdx ?? null;
  const record = {
    ts: resultTime ?? Date.now(),
    sessionId,
    turn: e?.turn ?? null,
    step: e?.step ?? null,
    tool,
    callId: e?.callId ?? null,
    latencyMs,
    ok,
    errorKind,
    argFingerprint,
    argsHash,
    parentIdx,
    // ── token 计量（2026-10-21，消费上游 ctx.tokenMeter）──
    // deltaTokens: 本次调用前后会话累计 token 的差值。null = 没测到（不是 0）。
    // tokenSource: 'tokenMeter' = 上游在位；null = 上游缺席，全部记 null。
    // ⚠️ 口径：这是"调用前后的累计差"，含该轮模型回复，不等于本次工具调用本身的计费额。
    deltaTokens: tokenInfo.deltaTokens ?? null,
    tokenSource: tokenInfo.tokenSource ?? null,
    // ── 参数落盘（2026-12-13）──
    // storeArgs=false（默认）⇒ 不落正文，只落字节数与前 120 字符。
    // 判据：指纹（sha256）已在上面用**完整** args 算完，正文对统计口径零增量。
    ...argsFieldOf(args, tokenInfo.storeArgs === true),
  };
  await appendFile(jsonlPath, JSON.stringify(record) + '\n', 'utf8');
}

async function readAllRecords(jsonlPath) {
  try {
    await stat(jsonlPath);
  } catch {
    return [];
  }
  let text;
  try {
    text = await readFile(jsonlPath, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip malformed lines */
    }
  }
  return out;
}

// ── 回填：用 session log 给 JSONL 补 callTs / latencyMs / turn / step / sessionId ──
//
// D1 迁移（2026-10-21）：原先 `loadSession(log.path)` 走本地 zstd 解压。
// 上游 `sessionQuery.readSession(id)` 直接给重放校验过的事件流 ⇒ 不碰磁盘。
// 上游缺席时回落本地（经 session-source 注入的 readLocal）。
async function backfill(sessionsRoot, jsonlPath, sessionSource = null) {
  const records = await readAllRecords(jsonlPath);
  if (records.length === 0) return { records: 0, updated: 0, unmatched: 0, sessions: 0 };

  // 1. 索引所有 session log（中立提取器：v3 + jsonl 双格式、同会话去重）
  const callIdx = new Map();
  const logs = await listSessionLogs(sessionsRoot);
  for (const log of logs) {
    let events;
    // 优先走 sessionSource.readEvents（上游优先）；没有则回落 loadSession
    if (sessionSource) {
      const read = await sessionSource.readEvents({
        dir: log.sessionId, path: log.path, upstream: true,
      });
      events = read.events;
    } else {
      try { events = await loadSession(log.path); } catch { continue; }
    }
    for (const rec of extractToolCalls(events, { sessionId: log.sessionId })) {
      const cid = rec.callId;
      if (!cid || callIdx.has(cid)) continue;
      callIdx.set(cid, {
        callTs: rec.ts ?? null,
        turn: rec.turn ?? null,
        step: rec.step ?? null,
        sessionId: log.sessionId,
      });
    }
  }

  // 2. 关联 + 回填
  let updated = 0;
  let unmatched = 0;
  for (const r of records) {
    const cid = r.callId;
    if (!cid || !callIdx.has(cid)) {
      unmatched++;
      continue;
    }
    const meta = callIdx.get(cid);
    let changed = false;
    if (r.callTs == null && meta.callTs != null) { r.callTs = meta.callTs; changed = true; }
    if (r.latencyMs == null && r.callTs != null && r.ts != null && r.ts >= r.callTs) {
      r.latencyMs = r.ts - r.callTs;
      changed = true;
    }
    if (r.turn == null && meta.turn != null) { r.turn = meta.turn; changed = true; }
    if (r.step == null && meta.step != null) { r.step = meta.step; changed = true; }
    if (!r.sessionId && meta.sessionId) { r.sessionId = meta.sessionId; changed = true; }
    if (changed) updated++;
  }

  // 3. 写回（tmp + rename，atomic）
  const tmpPath = jsonlPath + '.tmp';
  const lines = records.map((r) => JSON.stringify(r));
  await writeFile(tmpPath, lines.join('\n') + '\n', 'utf8');
  const { rename } = await import('node:fs/promises');
  await rename(tmpPath, jsonlPath);

  return { records: records.length, updated, unmatched, sessions: logs.length };
}

export { Config, apply, inject, name, backfill, persist };