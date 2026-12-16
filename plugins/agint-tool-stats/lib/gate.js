/**
 * agint-tool-stats / gate.js — 工具面静态减法（`tools.restrict`）。
 *
 * 为什么放在这里
 * --------------
 * 本插件已经 inject `tools` 且在做工具使用统计，是"按调用数据决定工具面"的
 * 天然落点；另起一个插件要重走入族登记（cordis.patch.yml + 母 preset + profile
 * patches + family-panel + check-wiring），成本远大于收益。
 *
 * 为什么是 restrict 而不是 deferLoading
 * ------------------------------------
 * 2026-12-08 实测（`smoke-projection.mjs` / `smoke-defer-minimax.mjs`）：
 *   ① `conversationUpdates()`（dsh-llm-pi-ai/lib/index.js:824）要求 compat 带
 *      `supportsMidConvoSystemMessages`，否则 `return {}` ⇒ 线上三条路由
 *      （MiniMax-M4 / M3.1-Flash / hy4flash-workbuddy）的 compat 都没有它
 *      ⇒ `toolUpdate=undefined` ⇒ `projectToolUpdates()` 主动剥掉 `deferLoading`；
 *   ② 即便手工把 `defer_loading: true` 直发 MiniMax anthropic 端点，模型
 *      照常列出并调用被延迟的工具 —— 字段被静默丢弃（200，不报错）。
 * 所以延迟加载这条路当前**两道门都关着**；`tools.restrict` 是宿主现成、且
 * 不依赖 provider 能力的唯一减法。
 *
 * 语义（dsh-tools/lib/index.js:571-590）
 * ------------------------------------
 * - 必须 scoped ctx；只挡 **inherited**（global/祖先注册），不影响本 scope 自己的注册；
 * - AGINT 42 个插件都在 global 注册 ⇒ 对 agent 而言全是 inherited ⇒ 可挡；
 * - 子 scope 会 intersect 继承 ⇒ 子代理一并受限（这正是我们要的，但也是风险：
 *   deny 错会连子代理一起打瞎）；
 * - deny 的名字不必预先存在（"a name nothing offers is accepted"）。
 *
 * 名单口径（2026-12-08，`bin/tool-call-provenance.mjs` + 源码引用交叉）
 * -------------------------------------------------------------------
 * 入选条件三条同时成立：
 *   ① 14 天 749 个请求头 / 11,401 次调用里**任何来源**（root / subagent / cron）
 *      都没被调用过；
 *   ② 仓库里除定义文件外**没有任何内部引用**（grep plugins/ bin/ install/）；
 *   ③ 语义上是观测/统计/诊断/管理类，不是通用执行或编辑能力。
 * 明确排除（虽零调用但保留）：`apply_patch`、`exit_plan_mode`、`bash-exec`。
 */

/** 默认 deny 名单。名字取自线上真实 header，不是仓库 defineTool 统计。 */
export const DEFAULT_DENY = Object.freeze([
  // 时间线 5 个核心规划工具（2026-12-16 解除 deny）：DSH 0.3.0-rc.3 的 Timeline
  // 已接管 AGINT 的任务规划，系统提示要求用 timeline_tree/tasks/pull 建树、更新、
  // 收尾，用 timeline_read/reply 读计划、回讨论。再 deny 会让规则没有工具承接。
  // 回归测试看 test/gate.test.mjs；部署位配置还须同步清掉 extraDeny 里的 timeline_read。
  // 会话调试/追踪
  'session_event_read',
  'session_event_trace',
  'session_trace',
  // 种群统计
  'population_evaluate',
  'population_stats',
  // 诊断
  'diagnosis_counterfactual',
  'diagnosis_cluster',
  'crisis_shadow_run',
  // 事件总线 / 指标（内部 lib 直调，不走工具面）
  'eventBus_subscribe',
  'mutator_logMetric',
  // IM 群文件（人工操作用）
  'dsh_im_group_history',
  'dsh_im_group_file',
  'dsh_im_return_file',
  // 统计读取（本插件自己的工具，模型用不到聚合结果）
  'tool_stats_summary',
  // 运维
  'restart_cancel',
  'schedule_edit',
  'terminal_signal',
  'terminal_close',
  'terminal_list',
  'user_terminal_read',
  // 工作树（AGINT 不用 git worktree 流程）
  'create_worktree',
  'enter_worktree',
  'exit_worktree',
  // 子代理分叉（用 subagent 而非 fork）
  'subagent_fork',
  // MCP 资源发现（AGINT 只用 openviking 的固定几个）
  'list_mcp_resources',
  'list_mcp_resource_templates',
  // OpenViking 管理面（知识录入/权限/隐私，AGINT 走 ov-strategy 的 lib 直调）
  'mcp__openviking__add_resource',
  'mcp__openviking__set_acl',
  'mcp__openviking__get_acl',
  'mcp__openviking__list_users',
  'mcp__openviking__list_groups',
  'mcp__openviking__privacy_upsert',
  'mcp__openviking__download',
  'mcp__openviking__invoke_mcp_tool',
  'mcp__openviking__cancel_watch',
]);

/** 估算一个工具声明在 wire 上的字节数（与 dsh-llm-deepseek 序列化字段一致）。 */
export function schemaBytes(tool) {
  return Buffer.byteLength(JSON.stringify({
    name: tool?.name ?? '',
    description: tool?.description ?? '',
    input_schema: tool?.parameters ?? {},
  }));
}

/**
 * 在 agent 创建时按名单收窄工具面。
 *
 * @param {object} ctx  cordis context（插件级，非 scoped）
 * @param {object} options
 * @param {boolean} options.enabled   总开关；false 时完全不挂监听
 * @param {boolean} options.dryRun    true 时只记录，不真正 restrict
 * @param {string[]} options.extraDeny 追加名单
 * @param {string[]} options.allow     从内置名单里剔除（白名单豁免）
 * @param {(msg: string) => void} [options.log]
 * @returns {() => void} 卸载函数
 */
export function installToolGate(ctx, options = {}) {
  const {
    enabled = true,
    dryRun = true,
    extraDeny = [],
    allow = [],
    log = (m) => console.log(`[agint-tool-stats:gate] ${m}`),
  } = options;

  if (!enabled) {
    log('disabled (enabled=false)，不挂 agent/created 监听');
    return () => {};
  }

  const allowSet = new Set(allow);
  const deny = [...new Set([...DEFAULT_DENY, ...extraDeny])].filter((n) => !allowSet.has(n));
  const denySet = new Set(deny);
  const masks = new Map();
  let reported = false;

  const attach = (agent) => {
    if (!agent || masks.has(agent)) return;
    const scopedTools = agent.ctx?.tools;
    if (!scopedTools || typeof scopedTools.restrict !== 'function') {
      log(`agent ${agent.id ?? '?'}: scoped tools 不可用，跳过（宿主 API 变更？）`);
      return;
    }

    let visible = [];
    try {
      visible = scopedTools.getAll?.() ?? [];
    } catch { /* getAll 不可用时退化为不统计字节 */ }

    const hit = visible.filter((t) => denySet.has(t.name));
    const savedBytes = hit.reduce((s, t) => s + schemaBytes(t), 0);

    if (!reported) {
      reported = true;
      log(
        `名单 ${deny.length} 个 · 本 agent 可见 ${visible.length} 个 · 命中 ${hit.length} 个 · ` +
        `预计省 ${savedBytes} B${dryRun ? ' · dryRun（未生效）' : ''}`,
      );
      if (hit.length > 0) log(`命中: ${hit.map((t) => t.name).join(', ')}`);
    }

    if (dryRun) return;

    const dispose = scopedTools.restrict({ deny });
    masks.set(agent, dispose);
    log(`已 restrict: deny ${hit.length}/${deny.length} 个（agent ${agent.id ?? '?'}）`);
  };

  // err-scope: host-aggregate —— agent/created / disposed 是宿主同步 emit。
  //   cordis 4.2 起监听器抛错会聚合抛到宿主调用方（agent 创建/销毁流程），
  //   所以 attach/dispose 的失败必须在本插件内吞掉，只留日志。
  const onCreated = ({ agent }) => {
    try {
      attach(agent);
    } catch (err) {
      log(`agent ${agent?.id ?? '?'}: attach 失败（不阻断宿主创建）: ${err?.message ?? err}`);
    }
  };
  const onDisposed = ({ agent }) => {
    try {
      const dispose = masks.get(agent);
      masks.delete(agent);
      dispose?.();
    } catch (err) {
      log(`agent ${agent?.id ?? '?'}: dispose 失败（不阻断宿主销毁）: ${err?.message ?? err}`);
    }
  };

  ctx.on('agent/created', onCreated, { global: true });
  ctx.on('agent/disposed', onDisposed, { global: true });

  return () => {
    for (const dispose of masks.values()) dispose();
    masks.clear();
  };
}
