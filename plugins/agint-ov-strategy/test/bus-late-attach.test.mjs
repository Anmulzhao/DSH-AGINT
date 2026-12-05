#!/usr/bin/env node
// agint-ov-strategy / 总线订阅晚挂 + 工具面晚到 unit test
//
// 背景（2026-10-07 取证，1.0.1 适配后语义不变）：
// `wireBusSubscriptions()` 只在 apply 末尾调一次，bus 服务缺席时静默 return ⇒
// 订阅此后再也不会建立。实测 dream.completed（countPromoted=14）发出后，
// 订阅者列表里没有本插件，投影 0 触发，而观测事件却照常发布 ——
// 「一半活着一半死」，最容易被读成「功能没实现」而不是「顺序竞争」。
//
// 1.0.1 适配（2026-12-04）把「runtime 晚到」这一半换成了「tools 服务晚到」：
// 取用面从 ctx.get('openvikingMemory') 变成 ctx.get('tools')，晚挂纪律完全一致。
// 本文件只锁三件事：bus 晚到必须补挂、补挂必须幂等、两条晚挂路径都要活。
// 不断言 OV 侧写入成功与否（那是传输层，smoke.mjs 覆盖）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';

const WRITE_TOOL = 'mcp__openviking__write';
const SEARCH_TOOL = 'mcp__openviking__search';
const RULE_TOOL = 'mcp__openviking__rule_search';
const SKILL_TOOL = 'mcp__openviking__add_skill';
const PRIVACY_TOOL = 'mcp__openviking__privacy_tree';
const RESOLVE_TOOL = 'mcp__openviking__privacy_resolve';
const VALID_TEXT = '这是一条足够长的经验沉淀文本，用于通过最小长度过滤。';

function makeMockTools() {
  const calls = [];
  const stub = (fn) => ({ async execute(args) { calls.push(args); return fn ? fn(args) : { structuredContent: { result: 'ok' } }; } });
  const defs = new Map([
    [WRITE_TOOL, stub()],
    [SEARCH_TOOL, stub(() => ({ structuredContent: { result: '' } }))],
    // 2026-12-05 起工具面还有这四条（提案 v1.2 §8.3）；晚到断言要按真实面比
    [RULE_TOOL, stub(() => ({ structuredContent: { result: '' } }))],
    [SKILL_TOOL, stub()],
    [PRIVACY_TOOL, stub(() => ({ structuredContent: { result: '' } }))],
    [RESOLVE_TOOL, stub()],
  ]);
  return { calls, get: (n) => defs.get(n) };
}

function makeMockCtx({ tools = null, services = {} } = {}) {
  const provides = new Map();
  const effects = [];
  const hooks = new Map();
  const state = { tools };
  const get = (key) => {
    if (key === 'tools') return state.tools;
    if (key in services) return services[key];
    return undefined;
  };
  const ctx = {
    get,
    provide: (k, v) => { provides.set(k, v); },
    effect: (fn) => { effects.push(fn); },
    on: (event, handler) => {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(handler);
      return () => {};
    },
  };
  ctx.provides = provides;
  ctx.effects = effects;
  ctx.hooks = hooks;
  ctx.state = state;
  return { ctx };
}

function loadPlugin(ctx, config) {
  apply(ctx, config);
  return ctx.provides.get('agint.ovStrategy');
}

// ── ① bus 晚到：必须最终订阅上 ──────────────────────────────────────

test('bus 晚于 apply 注册 → 晚挂后订阅建立（修复前 0 次）', () => {
  const tools = makeMockTools();
  const services = {};                      // 故意为空：apply 时 bus 还没来
  const { ctx } = makeMockCtx({ tools, services });
  const svc = loadPlugin(ctx);

  // apply 阶段：拿不到 subscribe，订阅必然为 0
  assert.equal(svc.status().counters.attempted, 0);

  // bus 现在才注册（模拟 agint-event-bus 晚 apply）
  const subs = [];
  services['agint.eventBus.subscribe'] = (sub, handler) => {
    subs.push({ topics: sub.topics, handler, mode: sub.mode });
    return () => {};
  };

  // 晚挂触发口：status() → ensureLateAttach()
  svc.status();
  assert.equal(subs.length, 1, 'bus 晚到时订阅必须被补挂');
  assert.deepEqual(subs[0].topics, ['dream.completed', 'diagnosis.completed']);
  assert.equal(subs[0].mode, 'async');
});

// ── ② 幂等：补挂不能重复订阅 ────────────────────────────────────────

test('反复触发晚挂 → 订阅只建一次（否则每步都重订阅，事件重复处理）', () => {
  const tools = makeMockTools();
  const services = {
    'agint.eventBus.subscribe': () => () => {},
  };
  const { ctx } = makeMockCtx({ tools, services });
  const svc = loadPlugin(ctx);

  const subs = [];
  services['agint.eventBus.subscribe'] = (sub) => {
    subs.push(sub);
    return () => {};
  };

  // bus 本来就在时，apply 已经建过一次；这里重装一个计数版再验幂等
  svc.status();
  svc.status();
  svc.status();
  assert.equal(subs.length, 0, 'bus 一开始就在时，晚挂不得重复订阅');
  assert.equal(svc.status().observer.enabled, true, '观测开关仍开着');
});

// ── ③ 两半都活着才算修好（防「只补了一半」）────────────────────────

test('半死形态回归：tools 晚到 + bus 晚到，两条晚挂路径都要活', async () => {
  const services = {};
  const { ctx } = makeMockCtx({ tools: null, services });
  const svc = loadPlugin(ctx);

  assert.deepEqual(svc.status().toolsAvailable, {
    write: false, search: false, ruleSearch: false, addSkill: false,
    privacyTree: false, privacyResolve: false,
  });
  assert.equal(
    (await svc.remember({ scope: 'manual', text: VALID_TEXT })).reason,
    'tools-unavailable',
  );

  // tools 后到（模拟 OV bundle 晚于本插件 apply）
  ctx.state.tools = makeMockTools();

  const subs = [];
  services['agint.eventBus.subscribe'] = (sub) => { subs.push(sub); return () => {}; };

  svc.status();
  assert.deepEqual(svc.status().toolsAvailable, {
    write: true, search: true, ruleSearch: true, addSkill: true,
    privacyTree: true, privacyResolve: false,
  }, 'tools 晚到要能被发现（resolve 仍因未开启而 false）');
  assert.equal(subs.length, 1, 'bus 晚到也要能被补挂发现');
});
