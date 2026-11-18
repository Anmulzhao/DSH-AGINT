/**
 * sandbox.failed 订阅「挂载序陷阱」回归测试（2026-11-18，提案 c9bc75f8 后续缺陷）。
 *
 * 事实链（实跑取证）：
 *   ① agint-diagnosis mountOrder=20、agint-event-bus mountOrder=50；
 *      diagnosis 的 inject 只有 ['storageDomain'] ⇒ apply 发生得早。
 *   ② cordis 的 ctx.get(name) 是 **strict** 取值（cordis/lib/index.js:1354：
 *      提供方 fiber 未 active ⇒ 取不到 ⇒ 返回 undefined，不抛错）。
 *      ⇒ apply 期取 'agint.eventBus.subscribe' 得到 undefined。
 *   ③ 旧代码 `if (subscribe && typeof subscribe === 'function')` 于是**静默跳过订阅**，
 *      连一行日志都没有 ⇒ 整条 sandbox.failed 自动归因链路零流量。
 *      实测：探针 publish sandbox.failed → 只投递给 agint-quality-policy，
 *      agint-diagnosis 根本没订阅上（其 inject 是 ['agint.evolution'] ⇒ apply 晚 ⇒ 取得到）。
 *
 * 本文件验证修法（老板 2026-11-18 拍板 B）：
 *   - apply 期取不到 → **不静默**：stats().sandboxSubscription.state === 'pending' 且带原因；
 *   - 之后任意一次服务调用（stats/annotate/report）→ 自动重试并接上 → state === 'active'；
 *   - subscribe 抛错 → state === 'failed' 且带 lastError。
 *
 * Run: node plugins/agint-diagnosis/test/sandbox-subscription-timing.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const plugin = require('../lib/index.js');

/** 忠实 mock：entries() 迭代器 + size getter（宿主 dsh-storage-domain 语义）。 */
function faithfulTable(map) {
  return {
    get size() { return map.size; },
    entries() { return [...map.entries()][Symbol.iterator](); },
    put: async (k, v) => { map.set(k, v); },
    get: async (k) => map.get(k),
  };
}

/**
 * 构造 ctx：bus 可用性由 busReady 控制 —— 复现「apply 期 bus 未 active」。
 * @param {object} opts
 * @param {boolean} opts.busReady 初始 bus 是否可用
 * @param {boolean} opts.busThrows  subscribe 是否抛错
 */
function makeCtx({ busReady = false, busThrows = false } = {}) {
  const state = { busReady, busThrows, subscribeCalls: [], subs: [] };
  const stores = { annotations: new Map(), clusters: new Map(), reports: new Map() };
  const services = {};
  plugin.apply({
    storageDomain: {
      open: async () => ({
        table: (name) => faithfulTable(stores[name] || new Map()),
        close: async () => undefined,
      }),
    },
    get: (name) => {
      if (name === 'agint.evolution') return { queryFailures: async () => [] };
      if (name === 'agint.eventBus.subscribe') {
        if (!state.busReady) return undefined; // 复现 strict 取值：提供方 fiber 未 active
        return (rawSub, handler) => {
          state.subscribeCalls.push(rawSub);
          if (state.busThrows) throw new Error('sync 上限超');
          state.subs.push({ rawSub, handler });
          return () => { state.subs = state.subs.filter((s) => s !== undefined); };
        };
      }
      return null;
    },
    provide(name, fn) { services[name] = fn; },
    effect() { return () => undefined; },
  });
  return { services, stores, state };
}

// ── 修法 1：apply 期取不到 → 不静默，状态可见 ─────────────────────────

test('订阅未注册时 stats() 显式报 pending + 原因（不再无声消失）', async () => {
  const { services } = makeCtx({ busReady: false });
  const s = await services['agint.diagnosis.stats']();
  assert.ok(s.sandboxSubscription, 'stats() 必须暴露 sandboxSubscription 状态');
  assert.equal(s.sandboxSubscription.state, 'pending');
  assert.match(s.sandboxSubscription.lastError, /agint\.eventBus\.subscribe 尚不可用/);
  assert.ok(s.sandboxSubscription.attempts >= 1, '应记录尝试次数');
  assert.ok(s.sandboxSubscription.lastAttemptAt, '应记录尝试时间');
});

// ── 修法 2：之后任意服务调用 → 自动重试接上 ───────────────────────────

test('bus 就绪后，stats() 调用自动重试并接上订阅（state=active）', async () => {
  const { services, state } = makeCtx({ busReady: false });
  const s1 = await services['agint.diagnosis.stats']();
  assert.equal(s1.sandboxSubscription.state, 'pending');
  assert.equal(state.subscribeCalls.length, 0, 'bus 未就绪时不应尝试订阅');

  state.busReady = true;
  const s2 = await services['agint.diagnosis.stats']();
  assert.equal(s2.sandboxSubscription.state, 'active', 'bus 就绪后应自动接上');
  assert.equal(state.subscribeCalls.length, 1, '应恰好订阅一次');
  assert.deepEqual(state.subscribeCalls[0].topics, ['sandbox.failed']);
  assert.equal(state.subscribeCalls[0].mode, 'async');
  assert.equal(state.subscribeCalls[0].subscriber, 'agint-diagnosis');
  assert.ok(s2.sandboxSubscription.subscribedAt, '应记录订阅时刻');
});

test('订阅已接通后重复调用不再重复订阅（幂等）', async () => {
  const { services, state } = makeCtx({ busReady: true });
  await services['agint.diagnosis.stats']();
  await services['agint.diagnosis.stats']();
  await services['agint.diagnosis.stats']();
  assert.equal(state.subscribeCalls.length, 1, '幂等：只订阅一次');
});

// ── 修法 3：subscribe 抛错 → failed + lastError ────────────────────────

test('subscribe 抛错时状态为 failed 并带 lastError（可诊断）', async () => {
  const { services } = makeCtx({ busReady: true, busThrows: true });
  const s = await services['agint.diagnosis.stats']();
  assert.equal(s.sandboxSubscription.state, 'failed');
  assert.match(s.sandboxSubscription.lastError, /sync 上限超/);
});

// ── 端到端：订阅真的收到 sandbox.failed 就写表 ────────────────────────

test('订阅接通后，收到 sandbox.failed 事件会真的写进 annotations 表', async () => {
  const { services, stores, state } = makeCtx({ busReady: true });
  await services['agint.diagnosis.stats']();
  assert.equal(state.subs.length, 1, '订阅应已注册');

  // 模拟总线投递：调用订阅 handler
  await state.subs[0].handler({
    payload: {
      target: { path: 'plugins/agint-foo', name: 'agint-foo' },
      mode: 'sandbox',
      reason: 'plugin-not-found',
      failedChecks: [{ name: 'plugin-exports', detail: 'no export' }],
      durationMs: 5,
    },
  });

  assert.equal(stores.annotations.size, 1, '事件应落成 1 行 annotation');
  const row = [...stores.annotations.values()][0];
  assert.equal(row.rootCause, 'PLANNING_FAILURE', 'reason=plugin-not-found → PLANNING_FAILURE');
  assert.equal(typeof row.evidence, 'string');
});
