/**
 * agint-input-gateway — Gateway 核心逻辑。
 *
 * 职责：注册 Channel → 定时/手动 fetch → 过滤去重配额 → 归一化 → 路由发布到 eventBus。
 *
 * 不做什么：
 *   - 不自己采集数据（Channel 负责）
 *   - 不自己消费信号（memory/evolve/dream 通过 eventBus subscribe 消费）
 *   - 不新建定时器机制（用 setInterval + ctx.effect dispose）
 *   - 不修改任何现有插件状态
 */

import { randomUUID } from 'node:crypto';
import {
  PLUGIN_NAME,
  CHANNEL_TYPES,
  TOPIC_PREFIX,
  DEFAULT_QUOTAS,
  DEFAULTS,
} from './schema.js';
import {
  emptyCounters, packCounters, emptyChannelState, packDedup,
} from './storage.js';
import { checkSignal, getSecurityRules } from './security.js';
import { readZeroHitState, updateZeroHitState, evaluateZeroHit } from './zero-hit.js';

// security 门禁检查范围：外部来源信号（外部世界 / 对抗 / 跨 Agent）。
// 内部通道（self-observation）与 human 不检 —— 它们不是"外部信号"。
const SECURITY_CHECKED_TYPES = new Set([
  CHANNEL_TYPES.EXTERNAL,
  CHANNEL_TYPES.ADVERSARIAL,
  CHANNEL_TYPES.CROSS_AGENT,
]);

export class InputGateway {
  /**
   * @param {object} deps
   * @param {Function} deps.table — storage table getter: (name) => Table
   * @param {Function} deps.getPublish — () => publishFn|null
   * @param {object} deps.config — 全局配置（从 storage 加载）
   * @param {Function} deps.debug — debug logger
   * @param {Function} deps.now — () => number (epoch ms)，可注入测试
   */
  constructor({ table, getPublish, config, debug, now = () => Date.now() }) {
    this._table = table;
    this._getPublish = getPublish;
    this._config = config;
    this._debug = debug || (() => {});
    this._now = now;

    /** @type {Map<string, object>} channelId → channel instance */
    this._channels = new Map();
    /** @type {Map<string, object>} channelId → runtime state（内存态，持久化到 channel_state 表） */
    this._channelState = new Map();
    /** @type {Map<string, object>} channelId → counters（内存态，持久化到 counters 表） */
    this._counters = new Map();
    /** @type {Map<string, number>} dedupKey → expiry epoch ms */
    this._dedup = new Map();
    /** @type {Map<string, Map<string, number>>} channelId → Map<source:signalType, countInWindow> */
    this._noise = new Map();
    /** @type {Map<string, number>} channelId → next fetch epoch ms（startScheduler 填充） */
    this._nextFetch = new Map();
    /** @type {Map<string, string>} channelId → 排期表达式（schema 常量，唯一真源） */
    this._cronExprs = new Map();
    /** @type {NodeJS.Timer|null} 调度定时器 */
    this._timer = null;
    /** 处置后置位，首轮/轮询 tick 不再跑 */
    this._disposed = false;
    /** _tick 重入锁：首轮微任务与手动/轮询 tick 交错时不并发采集 */
    this._ticking = false;

    // security 门禁动作（flag=标记放行 / drop=丢弃 / off=不检测）
    this._securityAction = config?.securityAction ?? DEFAULTS.securityAction;
  }

  // Channel 注册
  registerChannel(channel) {
    if (!channel || typeof channel.id !== 'string' || typeof channel.fetch !== 'function') {
      throw new Error('registerChannel: channel must have id and fetch(ctx)');
    }
    if (this._channels.has(channel.id)) {
      this._debug(`channel ${channel.id} already registered, overwriting`);
    }
    this._channels.set(channel.id, channel);

    // 初始化内存态（如果 storage 里有则加载）
    if (!this._channelState.has(channel.id)) {
      this._channelState.set(channel.id, emptyChannelState(
        channel.id,
        channel.type || CHANNEL_TYPES.SELF_OBSERVATION,
      ));
    }
    if (!this._counters.has(channel.id)) {
      this._counters.set(channel.id, emptyCounters(channel.id));
    }
    this._debug(`channel registered: ${channel.id} (type=${channel.type})`);
  }

  // 调度：定时检查
  /**
   * 启动定时调度。返回 disposer。
   * @param {object} cronExprs — { channelId: 'm h dom mon dow' }
   */
  startScheduler(cronExprs) {
    // 排期表达式的**唯一真源**是这里传入的 map（调用方传 schema 常量）。
    // ⛔ 不要回退到 channel.cron：那个字段曾经与 schema 常量不同步
    //   （upstream-release 写每日 06:00，schema 常量是周三 06:00），
    //   两处并存时先算下一次用常量、滚窗口用字段，排期会自己漂。
    this._cronExprs = new Map(Object.entries(cronExprs || {}));
    this._nextFetch = new Map();
    for (const [channelId, expr] of this._cronExprs) {
      this._nextFetch.set(channelId, this._computeNextCron(expr));
    }

    this._timer = setInterval(() => {
      void this._tick();
    }, DEFAULTS.cronCheckIntervalMs);
    // unref 不阻止进程退出
    if (typeof this._timer.unref === 'function') this._timer.unref();

    // 启动即跑一轮：不等首个 interval。排入微任务而非同步进入，保证同步 dispose
    // 能被下方 _disposed 守卫拦下；复用 _tick 的窗口/补跑判定，不绕过 enabled、
    // 配额与去重；_tick 内串行 await，首轮不并发打上游。
    queueMicrotask(() => { if (!this._disposed) void this._tick().catch(() => {}); });

    return () => {
      this._disposed = true;
      if (this._timer) { clearInterval(this._timer); this._timer = null; }
    };
  }

  /**
   * 计算下一次 fetch 时间。
   * 支持格式: "m h * * dow"，dow=-1/缺省 = 每天，dow=0 = 周日。
   */
  _computeNextCron(expr) {
    const parts = String(expr || '').trim().split(/\s+/);
    const minute = parseInt(parts[0] || '0', 10);
    const hour = parseInt(parts[1] || '2', 10);
    const dow = parts[4] ? parseInt(parts[4], 10) : -1; // -1 = 每天
    const now = new Date(this._now());
    const next = new Date(now);
    next.setHours(hour, minute, 0, 0);

    if (dow >= 0 && !Number.isNaN(dow)) {
      // 每周模式：找到下一个匹配 dow 的日期
      // JavaScript: 0=周日, 1=周一, ..., 6=周六（与 cron 一致）
      let daysAhead = (dow - next.getDay() + 7) % 7;
      if (daysAhead === 0 && next.getTime() <= now.getTime()) {
        daysAhead = 7; // 今天已过，等下周
      }
      if (daysAhead > 0) {
        next.setDate(next.getDate() + daysAhead);
      }
    } else {
      // 每日模式
      if (next.getTime() <= now.getTime()) {
        next.setDate(next.getDate() + 1);
      }
    }
    return next.getTime();
  }

  /**
   * 计算**最近一个已经过去的**计划时刻（epoch ms）。
   *
   * 与 `_computeNextCron` 严格对称：同一套 `m h * * dow` 方言、同一套 dow 语义。
   * 它存在的唯一理由是补跑。
   *
   * ## 为什么需要它（2026-12-01 实测的故障）
   *
   * `_computeNextCron` 只会把下一次推到「明天 / 下周」。宿主在计划时刻没开机时，
   * 那一轮采集就永久丢失 —— 下一轮要再等一个完整周期。实测证据：
   *   self-observation  stop 在 2026-11-07T18:00Z（= 11-08 02:00 +08）
   *   external-git / cross-agent  停在 11-08
   *   adversarial                 停在 11-11
   *   errorCount 全部为 0、signalsEmitted 也没涨 ⇒ 不是采集失败，是调度器没到点。
   * 宿主的使用模式是「双击才开」，凌晨不在线是常态，所以这条链饿死了 23 天。
   *
   * 修法：把最近计划时刻与 `state.lastFetchAt`（持久化在 channel_state 表）
   * 一比，只要计划时刻晚于上次采集就立刻补一次。语义与 agint-cron 的
   * `isDue(parsed, lastRunAt, now)` 一致，两套调度不会再各讲一套。
   *
   * @param {string} expr — `m h dom mon dow`
   * @returns {number} epoch ms；无法解析时返回 NaN
   */
  _latestCronTime(expr) {
    const parts = String(expr || '').trim().split(/\s+/);
    const minute = parseInt(parts[0] || '0', 10);
    const hour = parseInt(parts[1] || '2', 10);
    const dowRaw = parts[4];
    const dow = (!dowRaw || dowRaw === '*') ? -1 : parseInt(dowRaw, 10);
    if (Number.isNaN(minute) || Number.isNaN(hour)) return NaN;

    const now = new Date(this._now());
    const t = new Date(now);
    t.setHours(hour, minute, 0, 0);

    if (dow >= 0 && !Number.isNaN(dow)) {
      let daysBack = (t.getDay() - dow + 7) % 7;
      // 今天的这个时刻还没到 ⇒ 最近一次落在上一周
      if (daysBack === 0 && t.getTime() > now.getTime()) daysBack = 7;
      if (daysBack > 0) t.setDate(t.getDate() - daysBack);
    } else if (t.getTime() > now.getTime()) {
      // 每日模式：今天的还没到 ⇒ 最近一次是昨天
      t.setDate(t.getDate() - 1);
    }
    return t.getTime();
  }

  async _tick() {
    if (this._disposed || this._ticking) return;
    this._ticking = true;
    try {
      await this._runTick();
    } finally {
      this._ticking = false;
    }
  }

  async _runTick() {
    const now = this._now();
    for (const channelId of this._nextFetch.keys()) {
      const state = this._channelState.get(channelId);
      const expr = this._cronExprs.get(channelId);

      // 两条 due 通道，任一成立即采：
      //   ① 窗口到点 —— 原行为，保持兼容
      //   ② 补跑 —— 最近计划时刻晚于上次采集（宿主错过窗口）
      const nextAt = this._nextFetch.get(channelId);
      const dueByWindow = typeof nextAt === 'number' && now >= nextAt;

      let dueByBackfill = false;
      if (state && state.enabled) {
        const planned = this._latestCronTime(expr);
        const last = state.lastFetchAt ? Date.parse(state.lastFetchAt) : 0;
        // lastFetchAt 为 null（首次部署 / 从未采过）⇒ last=0 ⇒ 恒判 due，
        // 与 agint-cron 的「lastRunAt=null 恒判 due」同一语义（K54）。
        dueByBackfill = !Number.isNaN(planned) && planned > (Number.isNaN(last) ? 0 : last);
      }

      if (state && state.enabled && (dueByWindow || dueByBackfill)) {
        this._debug(
          `scheduler: auto fetch ${channelId}` +
          (dueByBackfill && !dueByWindow ? ' (backfill: missed scheduled slot)' : ''),
        );
        await this.fetchChannel(channelId, { auto: true });
      }

      // 无论采没采，窗口都滚到下一次 —— 否则 disabled 通道会一直停在过去，
      // 恢复启用时会立刻补一轮（这一轮是对的，但窗口也得跟着走）。
      if (expr) this._nextFetch.set(channelId, this._computeNextCron(expr));
    }
    // 清理过期 dedup
    for (const [key, expiry] of this._dedup) {
      if (now > expiry) this._dedup.delete(key);
    }
  }

  // 手动/强制 fetch
  async forceFetch(channelId) {
    if (!this._channels.has(channelId)) {
      throw new Error(`channel not found: ${channelId}`);
    }
    return this.fetchChannel(channelId, { force: true });
  }

  async fetchAll() {
    const results = {};
    for (const channelId of this._channels.keys()) {
      results[channelId] = await this.fetchChannel(channelId, { force: true });
    }
    return results;
  }

  async fetchChannel(channelId, opts = {}) {
    const channel = this._channels.get(channelId);
    if (!channel) return { ok: false, error: 'not found' };

    const state = this._channelState.get(channelId);
    if (!opts.force && !opts.auto && state && !state.enabled) {
      return { ok: false, error: 'channel disabled' };
    }
    if (opts.auto && state && !state.enabled) {
      return { ok: false, skipped: 'disabled' };
    }

    const startedAt = this._now();
    const counters = this._counters.get(channelId) || emptyCounters(channelId);
    counters.fetchCount += 1;

    let signals;
    try {
      // 超时保护。⚠️ 定时器必须显式清掉：race 结束后它还在跑，
      // 会把宿主（和任何跑这轮 fetch 的进程）多吊住 fetchTimeoutMs。
      // 2026-12-01 实测：补跑测试 6 条全绿却耗 30s，就是这些悬挂句柄。
      const timeoutMs = DEFAULTS.fetchTimeoutMs;
      let timer = null;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`fetch timeout after ${timeoutMs}ms`)),
          timeoutMs,
        );
      });
      try {
        signals = await Promise.race([
          Promise.resolve(channel.fetch(this._channelCtx(channelId))),
          timeout,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!Array.isArray(signals)) signals = [];
    } catch (e) {
      counters.errorCount += 1;
      state.lastError = e.message || String(e);
      state.lastFetchAt = new Date(startedAt).toISOString();
      state.lastFetchDurationMs = this._now() - startedAt;
      counters.lastFetchAt = state.lastFetchAt;
      this._counters.set(channelId, counters);
      this._channelState.set(channelId, state);
      await this._persistCounters(channelId, counters);
      await this._persistChannelState(channelId, state);
      this._debug(`fetch ${channelId} error: ${state.lastError}`);
      // 非 debug_mode 下 _debug 静默，抛错会隐身；与零命中告警同一 warn 出口，便于按 channelId 归因。
      console.warn(`[${PLUGIN_NAME}] channel ${channelId} fetch error: ${state.lastError} (errorCount=${counters.errorCount})`);
      return { ok: false, error: state.lastError, signals: 0 };
    }

    state.lastFetchAt = new Date(startedAt).toISOString();
    state.lastFetchDurationMs = this._now() - startedAt;
    state.lastError = null;
    counters.lastFetchAt = state.lastFetchAt;

    // 处理信号（过滤/去重/配额/路由/发布）
    const result = this.processSignals(signals, channel);

    // 零命中告警（2026-10-14）
    // 判据是「本次有没有真的产出信号」，不是「有没有跑」：fetch 成功但 emitted=0
    // 正是静默失明的形状（self-observation 的 streak 判据恒不触发就是这么隐身的）。
    // ⛔ 不阻断 fetch：只更新计数 + 落盘 + warn。告警链自己搞挂被告警对象是自伤。
    try {
      const prev = readZeroHitState(state);
      const next = updateZeroHitState(prev, { emitted: result.emitted });
      state.consecutiveZeroHit = next.consecutiveZeroHit;
      state.lastNonZeroAt = next.lastNonZeroAt;
      const z = evaluateZeroHit(next, {
        threshold: state.zeroHitAlertThreshold ?? undefined,
        enabled: state.zeroHitAlert !== false,
      });
      if (z.status === 'degraded') {
        // 打日志：工具输出之外还得能在宿主日志里 grep 到（可观测 > 静默）
        console.warn(`[agint-input-gateway] channel ${channelId}: ${z.reason}`);
      }
    } catch {
      // fail-open：告警链路不得影响 fetch 结果
    }

    counters.signalsEmitted += result.emitted;
    counters.signalsFiltered += result.filtered;
    counters.signalsDeduplicated += result.deduplicated;
    counters.securityScanned += result.securityScanned ?? 0;
    counters.securityFlagged += result.securityFlagged ?? 0;
    counters.securityDropped += result.securityDropped ?? 0;
    this._counters.set(channelId, counters);
    this._channelState.set(channelId, state);

    // 持久化 counters 和 channel_state（lastFetchAt 不能只在内存）
    await this._persistCounters(channelId, counters);
    await this._persistChannelState(channelId, state);

    this._debug(`fetch ${channelId}: in=${signals.length} emitted=${result.emitted} filtered=${result.filtered} dedup=${result.deduplicated}`);
    return { ok: true, in: signals.length, ...result };
  }

  /**
   * 即投入口（H1 方案②，v0.1.4）：订阅回调在事件到达时直接把信号喂进管线，
   * 不再经内存队列攒批 —— 攒批 + 模块级内存态正是跨重启丢信号的根因。
   * 不占 fetchCount（即投不是 fetch）；计数与 counters 持久化与 fetchChannel 同构。
   */
  async ingestImmediate(channelId, signals) {
    const channel = this._channels.get(channelId);
    if (!channel) return { ok: false, error: 'channel not found' };
    const state = this._channelState.get(channelId);
    if (state && !state.enabled) return { ok: false, skipped: 'disabled' };

    const list = Array.isArray(signals) ? signals : [];
    const counters = this._counters.get(channelId) || emptyCounters(channelId);
    let result;
    try {
      result = this.processSignals(list, channel);
    } catch (e) {
      counters.errorCount += 1;
      this._counters.set(channelId, counters);
      await this._persistCounters(channelId, counters);
      this._debug(`ingest ${channelId} error: ${e?.message ?? e}`);
      return { ok: false, error: e?.message ?? String(e) };
    }
    counters.signalsEmitted += result.emitted;
    counters.signalsFiltered += result.filtered;
    counters.signalsDeduplicated += result.deduplicated;
    counters.securityScanned = (counters.securityScanned ?? 0) + result.securityScanned;
    counters.securityFlagged = (counters.securityFlagged ?? 0) + result.securityFlagged;
    counters.securityDropped = (counters.securityDropped ?? 0) + result.securityDropped;
    this._counters.set(channelId, counters);
    await this._persistCounters(channelId, counters);
    this._debug(`ingest ${channelId}: in=${list.length} emitted=${result.emitted} filtered=${result.filtered}`);
    return { ok: true, in: list.length, ...result };
  }

  _channelCtx(channelId) {
    // Channel 需要的 ctx 最小集。后续按需扩展。
    return {
      channelId,
      debug: this._debug,
    };
  }

  // 信号处理流水线
  /**
   * @param {Array} rawSignals — Channel 产出的 InputSignal[]
   * @param {object} channel — channel instance
   */
  processSignals(rawSignals, channel) {
    let emitted = 0, filtered = 0, deduplicated = 0;
    let securityScanned = 0, securityFlagged = 0, securityDropped = 0;
    const now = this._now();
    const state = this._channelState.get(channel.id);
    const quota = (state?.quotaOverride != null)
      ? state.quotaOverride
      : (DEFAULT_QUOTAS[channel.type] ?? 20);
    let quotaUsed = 0;

    for (const sig of rawSignals) {
      // 1. 基本校验
      if (!sig || !sig.signalId || !sig.signalType) { filtered++; continue; }

      // 2. payload 大小截断
      sig.payload = this._truncatePayload(sig.payload);

      // 2.5 security 门禁（v0.3.0）：外部信号 prompt injection 检查。
      //   action=flag（默认）：命中标记 security 元数据后放行；
      //   action=drop：命中即丢弃；action=off：跳过本步。
      if (this._securityAction !== 'off' && SECURITY_CHECKED_TYPES.has(channel.type)) {
        securityScanned += 1;
        const sec = checkSignal(sig);
        if (sec.verdict === 'flagged') {
          securityFlagged += 1;
          if (this._securityAction === 'drop') {
            securityDropped += 1;
            filtered += 1;
            continue;
          }
          const rules = sec.matches.map((m) => m.ruleId);
          const labels = sec.matches.map((m) => m.label);
          if (sig.payload && typeof sig.payload === 'object') {
            sig.payload.security = { verdict: 'flagged', rules, labels };
          } else {
            sig.security = { verdict: 'flagged', rules, labels };
          }
        }
      }

      // 3. 置信度过滤
      const conf = Number(sig.confidence ?? 0.5);
      if (conf < this._config.confidenceThreshold) { filtered++; continue; }

      // 4. 去重
      const dedupKey = `${channel.id}:${sig.signalId}`;
      if (this._dedup.has(dedupKey)) { deduplicated++; continue; }
      this._dedup.set(dedupKey, now + DEFAULTS.dedupWindowMs);

      // 5. 噪声抑制（同 source+signalType 在滚动窗口内限流）。
      //    旧实现计数从不按时间复位 ⇒ boot 内累计 5 条后同键永久封死。
      const noiseKey = `${sig.source || 'unknown'}:${sig.signalType}`;
      let noiseMap = this._noise.get(channel.id);
      if (!noiseMap) { noiseMap = new Map(); this._noise.set(channel.id, noiseMap); }
      const noiseEntry = noiseMap.get(noiseKey);
      let noiseCount;
      if (!noiseEntry || now - noiseEntry.windowStart > DEFAULTS.noiseWindowMs) {
        noiseCount = 1;
        noiseMap.set(noiseKey, { count: 1, windowStart: now });
      } else {
        noiseCount = noiseEntry.count + 1;
        noiseMap.set(noiseKey, { count: noiseCount, windowStart: noiseEntry.windowStart });
      }
      if (noiseCount > DEFAULTS.noiseMaxPerSource) { filtered++; continue; }

      // 6. 配额
      if (quotaUsed >= quota) { filtered++; continue; }

      // 7. 构建 topic 并发布
      const topic = this._buildTopic(channel, sig);
      const published = this._publish(topic, channel, sig);
      if (published) { emitted++; quotaUsed++; } else { filtered++; }
    }

    return {
      emitted, filtered, deduplicated, quotaUsed, quota,
      securityScanned, securityFlagged, securityDropped,
    };
  }

  _buildTopic(channel, sig) {
    // input.signal.<channelType>.<signalType with dots→hyphens>
    const st = String(sig.signalType).replace(/\./g, '-').replace(/[^a-z0-9-]/gi, '');
    return `${TOPIC_PREFIX}.${channel.type}.${st}`;
  }

  _truncatePayload(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    try {
      const s = JSON.stringify(payload);
      if (s.length <= DEFAULTS.payloadMaxBytes) return payload;
      // 截断：保留 metadata + 摘要
      return {
        __truncated: true,
        originalSize: s.length,
        summary: s.slice(0, DEFAULTS.payloadMaxBytes - 100),
      };
    } catch {
      return { __nonSerializable: true };
    }
  }

  /**
   * 发布到 eventBus。检查 accepted 返回值（历史教训：不检查会静默丢弃）。
   */
  _publish(topic, channel, sig) {
    const publish = this._getPublish();
    if (typeof publish !== 'function') {
      this._debug(`eventBus unavailable, skipping publish ${topic}`);
      return false;
    }
    try {
      const result = publish({
        topic,
        version: 1,
        source: PLUGIN_NAME,
        payload: {
          signalId: sig.signalId,
          channelId: channel.id,
          channelType: channel.type,
          source: sig.source,
          signalType: sig.signalType,
          payload: sig.payload,
          confidence: sig.confidence ?? 0.5,
          relevance: sig.relevance ?? 0.5,
          occurredAt: sig.occurredAt || new Date(this._now()).toISOString(),
          rawRef: sig.rawRef,
        },
      });
      // publish 可能是 async
      Promise.resolve(result).then((r) => {
        if (r && r.accepted === false) {
          this._debug(`publish ${topic} rejected by eventBus (accepted=false): ${JSON.stringify(r)}`);
        }
      }).catch(() => {});
      return true;
    } catch (e) {
      this._debug(`publish ${topic} threw: ${e.message}`);
      return false;
    }
  }

  // 状态查询
  async getStatus() {
    const channels = [];
    for (const [id, ch] of this._channels) {
      channels.push(await this.getChannelStatus(id));
    }
    return {
      gateway: PLUGIN_NAME,
      enabled: this._config.enabled,
      channelCount: channels.length,
      channels,
      config: { ...this._config },
      security: {
        action: this._securityAction,
        ruleCount: getSecurityRules().length,
        checkedTypes: [...SECURITY_CHECKED_TYPES],
      },
    };
  }

  async getChannelStatus(channelId) {
    const state = this._channelState.get(channelId) || {};
    const counters = this._counters.get(channelId) || emptyCounters(channelId);
    const result = {
      channelId,
      channelType: state.channelType,
      enabled: state.enabled !== false,
      quota: state.quotaOverride ?? (DEFAULT_QUOTAS[state.channelType] ?? 20),
      lastFetchAt: state.lastFetchAt,
      lastFetchDurationMs: state.lastFetchDurationMs,
      lastError: state.lastError,
      counters: { ...counters },
    };
    // 附加 Channel 自报健康（如 adversarial 的 initError）
    const ch = this._channels.get(channelId);
    if (ch && typeof ch.health === 'function') {
      try { result.health = await ch.health(); } catch {}
    }
    // 附加零命中判定（2026-10-14）。⚠️ 不渲染 = 假绿：算出来了但看不见
    // （Playbook §3.19 同型）。tools.js 的两个 render 都必须把它打出来。
    result.zeroHit = evaluateZeroHit(readZeroHitState(state), {
      threshold: state.zeroHitAlertThreshold ?? undefined,
      enabled: state.zeroHitAlert !== false,
    });
    return result;
  }

  // 写操作（走 rule_check ask 门禁由 tools 层负责）
  setQuota(channelId, quota) {
    const state = this._channelState.get(channelId);
    if (!state) throw new Error(`channel not found: ${channelId}`);
    const q = Number(quota);
    if (!Number.isFinite(q) || q < 0 || q > 1000) {
      throw new Error(`quota must be 0-1000, got ${quota}`);
    }
    state.quotaOverride = q;
    this._channelState.set(channelId, state);
    this._persistChannelState(channelId, state);
    return { channelId, quota: q };
  }

  setChannelEnabled(channelId, enabled) {
    const state = this._channelState.get(channelId);
    if (!state) throw new Error(`channel not found: ${channelId}`);
    state.enabled = !!enabled;
    this._channelState.set(channelId, state);
    this._persistChannelState(channelId, state);
    return { channelId, enabled: state.enabled };
  }

  // 持久化（fire-and-forget，失败不影响主流程）
  async _persistCounters(channelId, counters) {
    try {
      const t = this._table('counters');
      await t.put(channelId, packCounters(channelId, counters));
    } catch { /* 软降级 */ }
  }

  async _persistChannelState(channelId, state) {
    try {
      const t = this._table('channel_state');
      await t.put(channelId, { ...state, updatedAt: new Date().toISOString() });
    } catch { /* 软降级 */ }
  }
}


