/**
 * agint-tool-stats/lib/resource-window.js — 资源画像窗口聚合（纯函数）
 *
 * WHY
 * ---
 * D-QAF Phase 3 要求判「有效进化增量」：
 *
 *   有效进化增量 = Δ(任务完成率) / Δ(Token消耗 + 步数 + 时间)      ← docs/evolution-framework.md §5.2
 *
 * 此前这条公式**只在文档里**：分母的 token 项恒缺（docs/capability-boundary.md §4 F3），
 * 公式算不出来，于是「无效进化拒绝部署」这条硬约束从未真正生效。
 *
 * 本模块只做一件事：**把「一个时间窗内的资源读数」口径定死一次**。
 * 判定（有效 / 无效 / 测不出来）在 agint-quality-eval —— 度量归 tool-stats，判定归 eval，
 * 与 deployBudget 的分工一致（数据源不自建，读取口径唯一）。
 *
 * 口径（必须写死，否则数字会漂成新的假读数）
 * --------------------------------------------
 * - **任务** = (sessionId, turn) 一组工具调用。缺 sessionId 或缺 turn 的记录**无法归属任务**，
 *   计入步数但不计入任务数（否则会把「同一次调用的两段人生」当成两个任务）。
 * - **完成任务** = 该组内**全部**调用 ok。任一失败即未完成 —— 与 curator/skill-autocreate
 *   的 groupTaskCalls 同构（同一口径，避免两个插件对「完成」给出不同答案）。
 * - **步数** = 窗口内工具调用条数。
 * - **时间** = latencyMs 求和（只累加**测得**的值），同时给出测得条数。
 *
 * Token 双数据源（2026-12-09 升级；2026-12-13 补第二个 turn 级来源）
 * ---------------------------------------------------------------
 * - **tokens（工具级，旧口径）** = deltaTokens 求和（tokenMeter 调用前后会话累计差值）。
 *   ⚠️ 这是"工具调用口径"，不等于真实计费额。coverage < 1 时求和不完整。
 *   字段保持不变，effectiveDelta.js 等现有消费方零改动继续工作。
 * - **turnTokens（turn 级，精确口径）** = provider 上报的 turn 总量，两个来源：
 *   ① `turn.complete`（宿主 mod hook，billing 四字段；本机无 provider 时永不产出）
 *   ② `session-events`（`deriveTurnTokenUsage(events)` 折叠会话事件流，2026-12-13 起）
 *   同一 `(sessionId, turn)` 两个来源都有时**优先 turn.complete**，不重复计。
 *   总量以 `total_tokens` 为准（含缓存）；旧行没有该字段时回退四字段相加。
 *   优先于工具级 token —— 判定方有 turnTokens 时应该用它。
 *
 * 两条独立数据源，**不做加总**。各自 coverage、各自 measured 数。
 * 口径选择留给消费方（effectiveDelta.js 优先 turnTokens）。
 *
 * ⚠️ null（没测）≠ 0（测得零）：null 不计入求和也不计入 measured，0 两者都计。
 */

/**
 * 任务键：同一 session 的同一 turn 视为一个任务。
 * 用 NUL 分隔，避免 `sessionId='a' turn=1` 与 `sessionId='a1' turn=...` 撞键。
 */
export function taskKeyOf(record) {
  const sid = typeof record?.sessionId === 'string' && record.sessionId ? record.sessionId : null;
  const turn = Number.isInteger(record?.turn) ? record.turn : null;
  if (!sid && turn == null) return null;   // 不可归属
  return `${sid ?? 'no-session'}\0${turn ?? 'no-turn'}`;
}

/**
 * 窗口内资源读数。
 *
 * @param {Array<object>} records       agint_tool_stats.jsonl 的行（工具级）
 * @param {Array<object>} [turnRecords] agint_turn_usage.jsonl 的行（turn 级，可选）
 * @param {object} [opts]
 * @param {number|null} [opts.sinceMs]  含下界（ms）；null = 不设下界
 * @param {number|null} [opts.untilMs]  不含上界（ms）；null = 不设上界
 * @returns {{
 *   window: { sinceMs: number|null, untilMs: number|null },
 *   records: number,
 *   tasks: number,
 *   completedTasks: number,
 *   completionRate: number|null,
 *   steps: number,
 *   durationMs: number,
 *   durationMeasured: number,
 *   tokens: { sum: number, measured: number, coverage: number, source: string|null },
 *   turnTokens: {
 *     sum: number,
 *     input: number, output: number,
 *     cacheRead: number, cacheCreate: number,
 *     measured: number, coverage: number,
 *     perModel: Array<{ model: string, input: number, output: number, cacheRead: number, cacheCreate: number, turns: number }>,
 *   }|null,
 *   firstTs: number|null,
 *   lastTs: number|null,
 * }}
 */
export function summarizeResourceWindow(records = [], turnRecords = [], { sinceMs = null, untilMs = null } = {}) {
  const filtered = [];
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== 'object') continue;
    const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : null;
    // 时间窗过滤：ts 缺失的记录无法定位窗口 ⇒ 丢弃（不猜）。无窗口约束时保留。
    if (sinceMs !== null || untilMs !== null) {
      if (ts === null) continue;
      if (sinceMs !== null && ts < sinceMs) continue;
      if (untilMs !== null && ts >= untilMs) continue;
    }
    filtered.push({ ...r, ts });
  }

  const groups = new Map();
  let steps = 0;
  let durationMs = 0;
  let durationMeasured = 0;
  let tokenSum = 0;
  let tokenMeasured = 0;
  let tokenSource = null;
  let firstTs = null;
  let lastTs = null;

  for (const r of filtered) {
    steps += 1;
    if (typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs)) {
      durationMs += r.latencyMs;
      durationMeasured += 1;
    }
    // null 与 0 分开：只有 number 才算「测得」
    if (typeof r.deltaTokens === 'number' && Number.isFinite(r.deltaTokens)) {
      tokenSum += r.deltaTokens;
      tokenMeasured += 1;
    }
    if (typeof r.tokenSource === 'string' && r.tokenSource) tokenSource = r.tokenSource;

    if (r.ts !== null) {
      if (firstTs === null || r.ts < firstTs) firstTs = r.ts;
      if (lastTs === null || r.ts > lastTs) lastTs = r.ts;
    }

    const key = taskKeyOf(r);
    if (key === null) continue;
    if (!groups.has(key)) groups.set(key, { total: 0, ok: 0 });
    const g = groups.get(key);
    g.total += 1;
    if (r.ok === true) g.ok += 1;
  }

  let completedTasks = 0;
  for (const g of groups.values()) {
    if (g.total > 0 && g.ok === g.total) completedTasks += 1;
  }
  const tasks = groups.size;

  // ── turn 级 billing 聚合（2026-12-09 新增；2026-12-13 补 total/去重/覆盖率）──
  // 独立于工具级 token，不跟 deltaTokens 做加总。
  // 只累加 turn 级精确用量，null 与 0 严格区分。
  //
  // ⛔ 总量以 `total_tokens` 为准（provider 上报，含缓存）。四字段相加会漏缓存：
  //   `deriveTurnTokenUsage` 在路由未上报 cache 分桶时只给 uncachedInput + output，
  //   而 totalTokens 含缓存部分（本机实测 turn 1：14758 + 1062 = 15820，total 44474）。
  //   旧行（turn.complete mod hook）没有 total_tokens ⇒ 仍按四字段相加，行为不回归。
  //
  // ⛔ 去重：两个来源可能同时写同一 turn（session-events 与 turn.complete）。
  //   键 = (sessionId, turn)，**优先 turn.complete**（宿主计费引擎直给）。
  //   缺 sessionId/turn 的行无法归属，按行独立计入（不猜配对）。
  const byTurn = new Map();
  let turnIndex = 0;
  for (const r of Array.isArray(turnRecords) ? turnRecords : []) {
    if (!r || typeof r !== 'object') continue;
    const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : null;
    if (sinceMs !== null || untilMs !== null) {
      if (ts === null) continue;
      if (sinceMs !== null && ts < sinceMs) continue;
      if (untilMs !== null && ts >= untilMs) continue;
    }
    // 至少要有 input_tokens 才算有效 turn 记录
    if (typeof r.input_tokens !== 'number' || !Number.isFinite(r.input_tokens)) continue;

    const sid = typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : null;
    const turnNo = Number.isInteger(r.turn) ? r.turn : null;
    const key = sid !== null && turnNo !== null ? `${sid}\0${turnNo}` : `#row${turnIndex++}`;
    const prev = byTurn.get(key);
    if (!prev || (prev.source !== 'turn.complete' && r.source === 'turn.complete')) byTurn.set(key, r);
  }

  let turnTokenSum = 0;
  let turnTokenInput = 0;
  let turnTokenOutput = 0;
  let turnTokenCacheRead = 0;
  let turnTokenCacheCreate = 0;
  let turnTokenMeasured = 0;
  let turnFirstTs = null;
  let turnLastTs = null;
  const perModel = new Map();
  const measuredTaskKeys = new Set();

  for (const [key, r] of byTurn) {
    const input = r.input_tokens || 0;
    const output = r.output_tokens || 0;
    const cacheRead = r.cache_read_input_tokens || 0;
    const cacheCreate = r.cache_creation_input_tokens || 0;
    const total = typeof r.total_tokens === 'number' && Number.isFinite(r.total_tokens)
      ? r.total_tokens
      : input + output + cacheRead + cacheCreate;

    turnTokenSum += total;
    turnTokenInput += input;
    turnTokenOutput += output;
    turnTokenCacheRead += cacheRead;
    turnTokenCacheCreate += cacheCreate;
    turnTokenMeasured += 1;
    if (!key.startsWith('#row')) measuredTaskKeys.add(key);

    // 按 model 分组
    const model = typeof r.model === 'string' && r.model ? r.model : '(unknown)';
    if (!perModel.has(model)) perModel.set(model, { model, total: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, turns: 0 });
    const m = perModel.get(model);
    m.total += total;
    m.input += input;
    m.output += output;
    m.cacheRead += cacheRead;
    m.cacheCreate += cacheCreate;
    m.turns += 1;

    const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : null;
    if (ts !== null) {
      if (turnFirstTs === null || ts < turnFirstTs) turnFirstTs = ts;
      if (turnLastTs === null || ts > turnLastTs) turnLastTs = ts;
    }
  }

  // turn 覆盖率 = 窗口内「有 turn 级读数」的任务数 / 任务数。
  // 分母是工具记录里的 (sessionId,turn) 组 —— 没有分母时（tasks=0）退回 1，
  // 保持旧语义「有多少算多少」，而不是伪造一个 0 覆盖率。
  let turnCoveredTasks = 0;
  if (tasks > 0) {
    for (const key of groups.keys()) if (measuredTaskKeys.has(key)) turnCoveredTasks += 1;
  }
  const turnCoverage = tasks > 0 ? +(turnCoveredTasks / tasks).toFixed(4) : 1;

  return {
    window: { sinceMs, untilMs },
    records: filtered.length,
    tasks,
    completedTasks,
    completionRate: tasks ? +(completedTasks / tasks).toFixed(4) : null,
    steps,
    durationMs,
    durationMeasured,
    tokens: {
      sum: tokenSum,
      measured: tokenMeasured,
      coverage: filtered.length ? +(tokenMeasured / filtered.length).toFixed(4) : 0,
      source: tokenSource,
    },
    // turn 级 billing 数据 —— 没有任何 turnRecords 时返回 null
    turnTokens: turnTokenMeasured === 0 ? null : {
      sum: turnTokenSum,
      input: turnTokenInput,
      output: turnTokenOutput,
      cacheRead: turnTokenCacheRead,
      cacheCreate: turnTokenCacheCreate,
      measured: turnTokenMeasured,
      // coverage = 窗口内「有 turn 级读数」的任务数 / 任务数（2026-12-13 起有真实分母）。
      // 无工具任务时（tasks=0）退回 1：没有分母，不伪造覆盖率。
      // 消费方（effectiveDelta）据此判 token 项是否够完整。
      coverage: turnCoverage,
      // 窗口内 turn 实际跨越的时间范围（与工具级 firstTs/lastTs 可能不同）
      windowTs: { first: turnFirstTs, last: turnLastTs },
      // 按 model 分组，方便看成本都花在哪了
      perModel: Array.from(perModel.values()).sort((a, b) => (b.input + b.output) - (a.input + a.output)),
    },
    firstTs,
    lastTs,
  };
}
