/**
 * agint-tool-stats/lib/turn-usage.js — turn 级**精确** token（宿主 provider 上报值）
 *
 * WHY（2026-12-13）
 * -----------------
 * `deltaTokens` 是「工具调用前后会话累计压力之差」：
 *   - 同一 turn 里只有第一次调用能拿到非零值（后续调用差值恒 0）；
 *   - 差值含该轮模型回复，且是固定启发式估算，**不是** provider 上报的计费额；
 *   - 历史行覆盖率长期偏低（2026-11-06 实读 38.4%），D-QAF 的 token 分母长期测不全。
 *
 * 宿主 `@deepseek-ai/dsh-token-meter/client` 的 `deriveTurnTokenUsage(events)`
 * 直接折叠一个完整 turn 的 attempt 生命周期，给 provider 上报的
 * `totalTokens / uncachedInputTokens / outputTokens / cacheRead / cacheWrite`。
 * 它吃的是**会话事件流**，所以历史会话也能算 —— 这正是覆盖率的那一半。
 *
 * ⛔ 为什么不把它塞进 `deltaTokens`
 * -------------------------------
 * 量纲不同：`deltaTokens` 是**一次工具调用**的读数，`deriveTurnTokenUsage` 是**一个 turn**
 * 的读数。一个 turn 里可以有多次工具调用；把 turn 总量写进每一次调用 = 重复计费，
 * 只写给其中一次 = 其余调用凭空为 0。两者都不能叫「提升精度」。
 * 因此：`deltaTokens` 原样保留，turn 级读数写 `agint_turn_usage.jsonl`（`source` 字段区分），
 * 下游 `resourceWindow().turnTokens` 优先用它（该路径 2026-12-09 已就绪）。
 *
 * 口径
 * ----
 * - `input_tokens` = `uncachedInputTokens`（未命中缓存的 prompt）
 * - `cache_read_input_tokens` / `cache_creation_input_tokens` = 上游给了才写数字，
 *   否则 `null`（**不写 0**：0 会被读成「测得零」）
 * - `total_tokens` = provider 上报的精确总量（含缓存），消费方应以它为准
 * - `model` = `routes` 里的 model 去重拼接；拿不到路由时为空串
 *
 * fail-closed：事件不全 / usage 缺失 / 计数不安全 ⇒ `deriveTurnTokenUsage` 返回
 * `undefined` ⇒ **不落盘**（不写 0、不猜）。
 */

import { appendFile, readFile, stat } from 'node:fs/promises';

const DAY_MS = 86400000;

/**
 * 折叠需要的全部事件类型（其余类型 `deriveTurnTokenUsage` 本来也忽略）。
 * 过滤只为了限制缓冲体积，不改变折叠语义。
 */
export const TURN_EVENT_TYPES = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'assistant/attempt',
  'assistant/message',
  'llm/retry',
  'llm/retry-started',
]);

let cachedDerive = null;
let loadAttempted = false;
let warned = false;

/**
 * 懒加载上游折叠函数。
 *
 * ⛔ 不能在模块顶层 import：仓库根某些环境解析不到
 * `@deepseek-ai/dsh-token-meter`（部署位可解析），顶层 import 会让
 * `plugin-check` 逐插件 import 整片红。缺失时**出声一次**并返回 null。
 *
 * @param {(msg: string) => void} [log]
 * @returns {Promise<((events: readonly object[]) => object|undefined)|null>}
 */
export async function loadDeriveTurnTokenUsage(log = null) {
  if (loadAttempted) return cachedDerive;
  loadAttempted = true;
  try {
    const mod = await import('@deepseek-ai/dsh-token-meter/client');
    if (typeof mod?.deriveTurnTokenUsage === 'function') {
      cachedDerive = mod.deriveTurnTokenUsage;
    }
  } catch (err) {
    if (!warned) {
      warned = true;
      const say = typeof log === 'function' ? log : (m) => console.info(m);
      say(`[agint-tool-stats] deriveTurnTokenUsage 不可用（turn 级精确 token 停用）：${err?.message ?? err}`);
    }
  }
  return cachedDerive;
}

/** 仅测试用：重置懒加载缓存。 */
export function __resetDeriveCacheForTests() {
  cachedDerive = null;
  loadAttempted = false;
  warned = false;
}

/**
 * 把 `TurnTokenUsage` 映射成 JSONL 行（与 turn.complete mod hook 同字段名）。
 *
 * @param {object} usage deriveTurnTokenUsage 的返回值
 * @param {{sessionId?: string|null, turn?: number|null, reason?: string, ts?: number|null}} meta
 * @returns {object|null} 不可信时 null（fail-closed）
 */
export function mapTurnUsage(usage, meta = {}) {
  if (!usage || typeof usage !== 'object') return null;
  const { uncachedInputTokens, outputTokens, totalTokens } = usage;
  if (!Number.isSafeInteger(totalTokens) || totalTokens < 0) return null;
  if (!Number.isSafeInteger(uncachedInputTokens) || uncachedInputTokens < 0) return null;
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 0) return null;

  const sessionId = meta.sessionId ?? null;
  const turn = Number.isInteger(meta.turn) ? meta.turn : null;
  const reason = typeof meta.reason === 'string' ? meta.reason : '';
  const routes = Array.isArray(usage.routes) ? usage.routes : [];
  const models = [...new Set(routes.map((r) => r?.model).filter((m) => typeof m === 'string' && m))];

  return {
    ts: Number.isFinite(meta.ts) ? meta.ts : Date.now(),
    turnId: `${sessionId ?? 'no-session'}#${turn ?? 'no-turn'}`,
    turn,
    sessionId,
    reason,
    isAborted: reason !== '' && reason !== 'completed',
    durationMs: null,
    // 四字段与 turn.complete 同形，下游 resourceWindow 零改动可读
    input_tokens: uncachedInputTokens,
    output_tokens: outputTokens,
    cache_read_input_tokens: Number.isSafeInteger(usage.cacheReadTokens) ? usage.cacheReadTokens : null,
    cache_creation_input_tokens: Number.isSafeInteger(usage.cacheWriteTokens) ? usage.cacheWriteTokens : null,
    total_tokens: totalTokens,
    model: models.join('+'),
    source: 'session-events',
  };
}

/**
 * 对一个完整 turn 的事件切片求精确用量并追加落盘。
 *
 * @returns {Promise<object|null>} 落盘的行；不可测或写失败时 null
 */
export async function recordTurnUsage({
  events, sessionId, turn, reason = '', turnUsagePath, derive, ts = null,
}) {
  if (typeof derive !== 'function' || !Array.isArray(events) || events.length === 0) return null;
  let usage;
  try {
    usage = derive(events);
  } catch {
    return null;
  }
  const end = events[events.length - 1];
  const record = mapTurnUsage(usage, {
    sessionId,
    turn,
    reason,
    ts: Number.isFinite(ts) ? ts : (Number.isFinite(end?.time) ? end.time : Date.now()),
  });
  if (!record) return null;
  await appendFile(turnUsagePath, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

/** 读已落盘行的 `session\0turn` 键（回填去重用）。文件不存在 ⇒ 空集。 */
export async function readTurnUsageKeys(turnUsagePath) {
  let text;
  try {
    text = await readFile(turnUsagePath, 'utf8');
  } catch {
    return new Set();
  }
  const keys = new Set();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.sessionId === 'string' && Number.isInteger(r.turn)) {
        keys.add(`${r.sessionId}\0${r.turn}`);
      }
    } catch { /* skip malformed */ }
  }
  return keys;
}

/**
 * 把会话日志按 turn 切成完整切片（turn/start … turn/end）。
 * 不完整的 turn（缺 start 或 end、或两个 start 之间没有 end）直接丢弃 —— fail-closed。
 *
 * @param {readonly object[]} events
 * @returns {Map<number, {events: object[], reason: string, endTime: number|null}>}
 */
export function groupTurns(events) {
  const out = new Map();
  let buf = null;
  for (const e of Array.isArray(events) ? events : []) {
    const type = e?.type;
    const turn = e?.data?.turn;
    if (type === 'turn/start') {
      if (buf) buf = null; // 上一个 turn 没收口 ⇒ 丢弃，不猜
      if (Number.isInteger(turn)) {
        // turn/start 本身也是折叠的边界事件，必须留在切片里。
        buf = { turn, events: [e], reason: '', endTime: null };
      }
      continue;
    }
    if (!buf || turn !== buf.turn) continue;
    if (TURN_EVENT_TYPES.has(type)) buf.events.push(e);
    if (type === 'turn/end') {
      buf.reason = typeof e?.data?.reason?.kind === 'string' ? e.data.reason.kind : '';
      buf.endTime = Number.isFinite(e?.time) ? e.time : null;
      out.set(buf.turn, buf);
      buf = null;
    }
  }
  return out;
}

/**
 * 历史回填：扫会话日志，为本机已有会话补 turn 级精确用量。
 *
 * 这是覆盖率那一半：`deltaTokens` 只能从「装上新版本之后」开始记，
 * 而 `deriveTurnTokenUsage` 吃事件流 ⇒ 历史 turn 也能算，基线窗不再被迫 unknown。
 *
 * @param {object} args
 * @param {string} args.sessionsRoot
 * @param {string} args.turnUsagePath
 * @param {number} [args.days]        只扫 mtime 在最近 N 天内改过的会话（默认 30）
 * @param {number} [args.nowMs]
 * @param {Function} args.derive
 * @param {Function} args.listLogs    (root) => [{sessionId, path}]
 * @param {Function} args.loadLog     (logInfo) => events
 * @param {(msg: string) => void} [args.log]
 * @returns {Promise<{sessions:number, turns:number, written:number, skipped:number, unmeasurable:number, failedSessions:number}>}
 */
export async function backfillTurnUsage({
  sessionsRoot, turnUsagePath, days = 30, nowMs = Date.now(), derive,
  listLogs, loadLog, log = () => {},
}) {
  const stats = { sessions: 0, turns: 0, written: 0, skipped: 0, unmeasurable: 0, failedSessions: 0 };
  if (typeof derive !== 'function' || typeof listLogs !== 'function' || typeof loadLog !== 'function') return stats;
  const sinceMs = nowMs - (Number.isFinite(days) && days > 0 ? days : 30) * DAY_MS;

  const existing = await readTurnUsageKeys(turnUsagePath);
  const logs = await listLogs(sessionsRoot);

  for (const info of logs) {
    try {
      const st = await stat(info.path);
      if (st.mtimeMs < sinceMs) continue;
      const events = await loadLog(info);
      stats.sessions += 1;
      const groups = groupTurns(events);
      for (const [turn, slice] of groups) {
        stats.turns += 1;
        const key = `${info.sessionId}\0${turn}`;
        if (existing.has(key)) { stats.skipped += 1; continue; }
        const record = await recordTurnUsage({
          events: slice.events,
          sessionId: info.sessionId,
          turn,
          reason: slice.reason,
          turnUsagePath,
          derive,
          ts: slice.endTime,
        });
        if (!record) { stats.unmeasurable += 1; continue; }
        existing.add(key);
        stats.written += 1;
      }
    } catch (err) {
      stats.failedSessions += 1;
      log(`[agint-tool-stats] backfillTurnUsage 跳过 ${info?.sessionId ?? info?.path}: ${err?.message ?? err}`);
    }
  }
  return stats;
}