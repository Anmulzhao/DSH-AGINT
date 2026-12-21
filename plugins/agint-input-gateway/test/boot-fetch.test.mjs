/**
 * 启动首轮与采集错误可见性测试（2026-12-21，EP-1）。
 *
 * 锁两件事：
 *   ① startScheduler 启动即跑一轮 tick，不等首个 60s interval；首轮复用 _tick 的
 *      窗口/补跑判定，尊重 enabled，dispose 后不再跑。
 *   ② 采集抛错提级到 console.warn（非 debug_mode 下 _debug 静默，否则抛错隐身）。
 *
 * 时间全部注入；不依赖真实 60s 定时器。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { InputGateway } from '../lib/gateway.js';
import { CHANNEL_TYPES, DEFAULTS } from '../lib/schema.js';

const NOW = new Date(2026, 11, 1, 12, 0, 0).getTime();

function makeGateway(now = NOW) {
  const tableMap = new Map();
  const mockTable = (name) => ({
    get: (k) => tableMap.get(`${name}:${k}`),
    put: async (k, v) => { tableMap.set(`${name}:${k}`, v); },
    entries: () => tableMap.entries(),
  });
  return new InputGateway({
    table: mockTable,
    getPublish: () => () => ({ accepted: true, deliveredTo: 0 }),
    config: { ...DEFAULTS },
    debug: () => {},
    now: () => now,
  });
}

function makeChannel(id, fetch) {
  const calls = { n: 0 };
  const channel = {
    id,
    type: CHANNEL_TYPES.SELF_OBSERVATION,
    async fetch(...args) { calls.n += 1; return fetch(...args); },
  };
  return { channel, calls };
}

/** 让出微任务队列，让 startScheduler 排入的首轮 _tick 跑完。 */
function flushMicrotasks() {
  return new Promise((r) => setImmediate(r));
}

test('启动即跑一轮：不等 interval 即采集一次', async () => {
  const gw = makeGateway();
  const { channel, calls } = makeChannel('probe', () => []);
  gw.registerChannel(channel);
  const dispose = gw.startScheduler({ probe: '0 2 * * 0' });
  try {
    await flushMicrotasks();
    assert.equal(calls.n, 1, '首次部署（lastFetchAt=null）首轮应立即补采一次');
  } finally {
    dispose();
  }
});

test('启动首轮尊重 kill-switch：disabled 通道不采', async () => {
  const gw = makeGateway();
  const { channel, calls } = makeChannel('probe', () => []);
  gw.registerChannel(channel);
  const state = gw._channelState.get('probe');
  gw._channelState.set('probe', { ...state, enabled: false });
  const dispose = gw.startScheduler({ probe: '0 2 * * 0' });
  try {
    await flushMicrotasks();
    assert.equal(calls.n, 0, '停用通道不得被启动首轮绕过');
  } finally {
    dispose();
  }
});

test('dispose 后启动首轮不再跑', async () => {
  const gw = makeGateway();
  const { channel, calls } = makeChannel('probe', () => []);
  gw.registerChannel(channel);
  const dispose = gw.startScheduler({ probe: '0 2 * * 0' });
  dispose(); // 同步处置，首轮微任务跑时应被守卫拦下
  await flushMicrotasks();
  assert.equal(calls.n, 0, 'dispose 后不得再触发采集');
});

test('采集抛错提级 warn：带 channelId 与 errorCount，状态落盘', async () => {
  const gw = makeGateway();
  const { channel } = makeChannel('probe', () => { throw new Error('boom'); });
  gw.registerChannel(channel);

  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => warns.push(String(msg));
  try {
    const res = await gw.fetchChannel('probe', { force: true });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'boom');
  } finally {
    console.warn = origWarn;
  }

  assert.equal(warns.length, 1, '抛错必须走 warn 出口，不能只进 _debug');
  assert.ok(warns[0].includes('probe'), 'warn 须带 channelId');
  assert.ok(warns[0].includes('boom'), 'warn 须带错误信息');
  assert.ok(/errorCount=1/.test(warns[0]), 'warn 须带 errorCount');

  assert.equal(gw._channelState.get('probe').lastError, 'boom');
  assert.equal(gw._counters.get('probe').errorCount, 1);
});
