/**
 * 调度补跑测试（2026-12-01）。
 *
 * ## 它证明什么
 *
 * `startScheduler` 原实现只算「下一次」：宿主在计划时刻没开机，那一轮采集永久丢失。
 * 实测后果是五条采集线从 2026-11-07 起陆续饿死 23 天，errorCount 全程 0 ——
 * 不是采集失败，是调度器没到点。
 *
 * 本文件锁三件事：
 *   ① 错过窗口后启动 ⇒ 立刻补采一次（正例）
 *   ② 刚采过 ⇒ 不重复采（负控，防止「补」变成「每分钟狂采」）
 *   ③ channel 被停用 ⇒ 不采（负控，尊重 kill-switch）
 *
 * 时间全部注入，不依赖真实时钟。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { InputGateway } from '../lib/gateway.js';
import { CHANNEL_TYPES, DEFAULTS } from '../lib/schema.js';

// 2026-12-01 是周二，12:00 本地时间。用本地构造，避免与 _computeNextCron
// 内部的 setHours（本地时区语义）错位。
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

function makeChannel(id, expr) {
  const calls = { n: 0 };
  const channel = {
    id,
    type: CHANNEL_TYPES.SELF_OBSERVATION,
    cron: expr, // ⛔ 已不参与排期（真源是 startScheduler 的 map）；保留以防旧消费方读
    async fetch() { calls.n += 1; return []; },
  };
  return { channel, calls };
}

/** 组装一个只有一条通道的网关，并把 lastFetchAt 预置成指定值。 */
function setup({ expr, lastFetchAt, enabled = true }) {
  const gw = makeGateway();
  const { channel, calls } = makeChannel('probe', expr);

  // 先 startScheduler 建立 _cronExprs / _nextFetch，再注状态。
  // 注意：startScheduler 会起一个 60s setInterval，测试末尾必须 dispose。
  const dispose = gw.startScheduler({ probe: expr });

  gw.registerChannel(channel);
  const state = gw._channelState.get('probe');
  gw._channelState.set('probe', { ...state, lastFetchAt, enabled });

  return { gw, calls, dispose };
}

test('_latestCronTime：周任务取上一周的同名时刻', () => {
  const gw = makeGateway();
  // 周二 12:00 → 最近的周日 02:00 是 11-29
  assert.equal(
    gw._latestCronTime('0 2 * * 0'),
    new Date(2026, 10, 29, 2, 0, 0).getTime(),
  );
  // 周三 06:00 → 最近的是 11-25（上周三）
  assert.equal(
    gw._latestCronTime('0 6 * * 3'),
    new Date(2026, 10, 25, 6, 0, 0).getTime(),
  );
});

test('_latestCronTime：日任务今天已过取今天，未过取昨天', () => {
  const gw = makeGateway();
  // now = 12:00，03:30 已过 ⇒ 今天
  assert.equal(
    gw._latestCronTime('30 3 * * *'),
    new Date(2026, 11, 1, 3, 30, 0).getTime(),
  );
  // now = 12:00，23:30 未到 ⇒ 昨天
  assert.equal(
    gw._latestCronTime('30 23 * * *'),
    new Date(2026, 10, 30, 23, 30, 0).getTime(),
  );
});

test('补跑：错过窗口后 tick 立即补采一次', async () => {
  // 上次采集 2026-11-07；计划时刻 11-29 02:00 已经过去 ⇒ 必须补
  const { gw, calls, dispose } = setup({
    expr: '0 2 * * 0',
    lastFetchAt: '2026-11-07T18:00:07.788Z',
  });
  try {
    await gw._tick();
    assert.equal(calls.n, 1, '错过窗口应补采一次');
  } finally {
    dispose();
  }
});

test('负控：刚采过则不重复采（补跑不能变成狂采）', async () => {
  // 上次采集 11-29 03:00，晚于计划时刻 11-29 02:00 ⇒ 不 due
  const { gw, calls, dispose } = setup({
    expr: '0 2 * * 0',
    lastFetchAt: new Date(2026, 10, 29, 3, 0, 0).toISOString(),
  });
  try {
    await gw._tick();
    await gw._tick();
    assert.equal(calls.n, 0, '已经采过的一轮不应重复采');
  } finally {
    dispose();
  }
});

test('补跑：lastFetchAt 为 null（首次部署）立即采，且只采一次', async () => {
  const { gw, calls, dispose } = setup({ expr: '0 2 * * 0', lastFetchAt: null });
  try {
    await gw._tick();
    assert.equal(calls.n, 1, '从未采集的通道应立刻补一轮');
    // 第二轮：fetch 已把 lastFetchAt 写成 NOW ⇒ planned 早于 NOW ⇒ 不再 due
    await gw._tick();
    assert.equal(calls.n, 1, '补采后不应在同一周期内重复');
  } finally {
    dispose();
  }
});

test('负控：channel 停用时不采（kill-switch 优先于补跑）', async () => {
  const { gw, calls, dispose } = setup({
    expr: '0 2 * * 0',
    lastFetchAt: '2026-11-07T18:00:07.788Z',
    enabled: false,
  });
  try {
    await gw._tick();
    assert.equal(calls.n, 0, '停用的通道不得被补跑绕过');
  } finally {
    dispose();
  }
});
