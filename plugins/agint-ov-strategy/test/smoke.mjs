/**
 * agint-ov-strategy smoke tests — MCP 1.0 契约（OV 1.0.1 工具面）。
 * Run: node plugins/agint-ov-strategy/test/smoke.mjs
 *
 * 桩面：`ctx.get('tools')` → `tools.get(name)` → `definition.execute(args, {signal})`
 * （与生产调用同形；见 lib/index.js 文件头「调用约定」）。
 *
 * 覆盖（设计稿 proposals/agint-ov-strategy-mcp-1.0.md v1.1 §4.3）：
 *   T1  tools 服务缺失 → 'tools-unavailable'，不抛
 *   T2  工具名缺失 → 'tool-missing:write' / 'tool-missing:search'
 *   T3  kill-switch（env AGINT_OV_STRATEGY=off）→ 'disabled'，零工具调用
 *   T4  正常写入：URI 落 projectionRoot/<scope>/，mode=replace、wait=true、
 *       正文含 [scope] 与 key，返回 {ok,uri,attempts}，事件带 api:'mcp-1.0'
 *   T5  失败分类：确定性（INVALID_URI:）不重试；非确定性重试到 maxRetries
 *   T6  守卫链：scope 白名单 / 短文本 / 长文本 / 坏入参，零工具调用
 *   T7  recall 解析：structuredContent.result 的 XML（自闭合 + 成对 + 目录 URI）、
 *       content[] 兜底、失败软返回、bad-query
 *   T8  bus 订阅：dream promoted>0 才记 / =0 不记；diagnosis 恒记
 *   T9  status()：api / toolsAvailable / projectionRoot / 计数
 *   T10 卸载：解绑订阅、disposed 软失败、不再有 runtime 包装钩子
 *   T11 观测通路 A：OV 工具调用 → ov.tool.called，恒 next() 放行
 *   T12 配置覆盖：projectionRoot / excludeOwnProjection / waitForIndex
 *   T13 规则检索：0 命中不算错；阈值透传；缺失/失败软返回
 *   T14 技能安装：只收 data 形态（path 拒）；frontmatter 校验；目标根白名单
 *   T15 凭据：privacyTree 透出引用（不含值）；privacyResolve 默认拒绝，显式开启才可用
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name, inject, apply, DEFAULT_CONFIG, TOPIC_SUMMARIZERS,
  isDeterministicError, errorCode, makeProjectionKey, parseRecallEntries, valueText,
} from '../lib/index.js';

const flush = () => new Promise(r => setImmediate(r));
const VALID_TEXT = '这是一条足够长的经验沉淀文本，用于通过最小长度过滤。';
const WRITE_TOOL = 'mcp__openviking__write';
const SEARCH_TOOL = 'mcp__openviking__search';
const RULE_TOOL = 'mcp__openviking__rule_search';
const SKILL_TOOL = 'mcp__openviking__add_skill';
const PRIVACY_TOOL = 'mcp__openviking__privacy_tree';
const RESOLVE_TOOL = 'mcp__openviking__privacy_resolve';

// ── Mock 工具面：与 dsh 侧回调同形（execute(args, exec) → canonical value）──
function okWrite(args) {
  return {
    content: [{ type: 'text', text: `Wrote ${args.content.length} bytes to ${args.uri} (mode=${args.mode}).` }],
    structuredContent: { result: `Wrote ${args.content.length} bytes to ${args.uri} (mode=${args.mode}).` },
  };
}

function okSearch(text) {
  return {
    content: [{ type: 'text', text }],
    structuredContent: { result: text },
  };
}

// 2026-12-05 实测形态：结果是 Markdown 编排，不是 JSON。
// 0 命中长这样（不是错误）：`Matched 0 active Rule(s).` + `No active compiled Rule met …`
const SAMPLE_RULES = [
  '# Applicable OpenViking Rules',
  '',
  'These Rules are behavioral constraints.',
  '',
  '### R-001 投影不得写正本',
  '**Constraint**: 只写投影，不反向写回 AGINT。',
].join('\n');

const SAMPLE_PRIVACY = [
  '# Privacy',
  '',
  '## credential',
  '- target: viking://~/privacy/credential/github',
  '  - configured: true',
  '  - ref: {{ov_privacy:dayu:viking://~/privacy/credential/github#/values/pat}}',
].join('\n');

const VALID_SKILL_MD = [
  '---',
  'name: demo-skill',
  'description: 用于测试的技能包',
  '---',
  '',
  '# Demo Skill',
  '',
  '正文一行。',
].join('\n');

const SAMPLE_CONTEXT = [
  '<memory uri="viking://~/resources/dsh-agint/projection/dream/a.md" type="resources" score="0.98" detail="uri" />',
  '<memory uri="viking://~" type="resources" score="0.87" detail="uri" />',
  '<memory uri="viking://~/memories/events/2026/12/04/b.md" type="events" score="0.91" detail="full">',
  '# agint-dream abc123',
  '正文一行',
  '</memory>',
].join('\n');

function makeMockTools(handlers = {}) {
  const calls = [];
  const defs = new Map();
  const add = (toolName, handler) => defs.set(toolName, {
    name: toolName,
    async execute(args, exec) {
      calls.push({ name: toolName, args, signal: exec?.signal });
      return handler(args, exec);
    },
  });
  add(WRITE_TOOL, handlers.write || ((args) => okWrite(args)));
  add(SEARCH_TOOL, handlers.search || (() => okSearch(SAMPLE_CONTEXT)));
  add(RULE_TOOL, handlers.rule || (() => okSearch(SAMPLE_RULES)));
  add(SKILL_TOOL, handlers.skill || (() => okSearch('Installed skill "demo-skill" (1 file).')));
  add(PRIVACY_TOOL, handlers.privacy || (() => okSearch(SAMPLE_PRIVACY)));
  add(RESOLVE_TOOL, handlers.resolve || (() => okSearch('plain-secret-value')));
  return {
    calls,
    defs,
    get: (n) => defs.get(n),
    remove: (n) => defs.delete(n),
  };
}

// ── Mock host ctx：provides 表 + effect 捕获 + 可选服务 ─────────────────────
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
  ctx.state = state;                 // 用于「工具面晚到」的场景
  return { ctx };
}

function makeMockBus() {
  const published = [];
  const handlers = [];
  return {
    published,
    handlers,
    services: {
      'agint.eventBus.publish': async (envelope) => { published.push(envelope); return { accepted: true }; },
      'agint.eventBus.subscribe': (sub, handler) => {
        handlers.push({ topics: sub.topics, handler, mode: sub.mode });
        return () => {};
      },
    },
    async emit(topic, payload) {
      for (const h of handlers) {
        if (h.topics.includes(topic)) await h.handler({ topic, payload });
      }
    },
  };
}

function loadPlugin(ctx, config) {
  apply(ctx, config);
  return ctx.provides.get('agint.ovStrategy');
}

// ── T1 ───────────────────────────────────────────────────────────────────────
test('T1: tools 服务缺失 → tools-unavailable（remember 与 recall 都不抛）', async () => {
  const { ctx } = makeMockCtx({ tools: null });
  const svc = loadPlugin(ctx);
  const w = await svc.remember({ scope: 'manual', text: VALID_TEXT });
  assert.equal(w.ok, false);
  assert.equal(w.reason, 'tools-unavailable');
  const r = await svc.recall('任意查询');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'tools-unavailable');
  assert.deepEqual(svc.status().toolsAvailable, {
    write: false, search: false, ruleSearch: false, addSkill: false,
    privacyTree: false, privacyResolve: false,
  });
});

// ── T2 ───────────────────────────────────────────────────────────────────────
test('T2: 工具名缺失 → tool-missing:<name>，与「服务缺失」分开', async () => {
  const tools = makeMockTools();
  tools.remove(WRITE_TOOL);
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx);
  const w = await svc.remember({ scope: 'manual', text: VALID_TEXT });
  assert.equal(w.reason, `tool-missing:${WRITE_TOOL}`);

  const tools2 = makeMockTools();
  tools2.remove(SEARCH_TOOL);
  const { ctx: ctx2 } = makeMockCtx({ tools: tools2 });
  const svc2 = loadPlugin(ctx2);
  const r = await svc2.recall('任意查询');
  assert.equal(r.reason, `tool-missing:${SEARCH_TOOL}`);
  assert.deepEqual(svc2.status().toolsAvailable, {
    write: true, search: false, ruleSearch: true, addSkill: true,
    privacyTree: true, privacyResolve: false,
  });
});

// ── T3 ───────────────────────────────────────────────────────────────────────
test('T3: kill-switch env AGINT_OV_STRATEGY=off → disabled，零工具调用', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  process.env.AGINT_OV_STRATEGY = 'off';
  try {
    const svc = loadPlugin(ctx);
    const r = await svc.remember({ scope: 'manual', text: VALID_TEXT });
    assert.equal(r.reason, 'disabled');
    assert.equal(tools.calls.length, 0);
    assert.equal(svc.status().enabled, false);
  } finally {
    delete process.env.AGINT_OV_STRATEGY;
  }
  const { ctx: ctx2 } = makeMockCtx({ tools: makeMockTools() });
  assert.equal(loadPlugin(ctx2).status().enabled, true, 'env 缺省 = 开');
});

// ── T4 ───────────────────────────────────────────────────────────────────────
test('T4: 正常写入 → 投影 URI 落 projectionRoot/<scope>/，replace + wait', async () => {
  const tools = makeMockTools();
  const bus = makeMockBus();
  const { ctx } = makeMockCtx({ tools, services: bus.services });
  const svc = loadPlugin(ctx);

  const r = await svc.remember({ scope: 'evolution', text: VALID_TEXT, traceId: 'evo-9' });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.match(r.uri, /^viking:\/\/~\/resources\/dsh-agint\/projection\/evolution\/agint-evolution-evo-9-\d{4}-\d{2}-\d{2}\.md$/);

  assert.equal(tools.calls.length, 1);
  const call = tools.calls[0];
  assert.equal(call.name, WRITE_TOOL);
  assert.equal(call.args.uri, r.uri);
  assert.equal(call.args.mode, 'replace');
  assert.equal(call.args.wait, true);
  assert.match(call.args.content, /\[evolution\]/);
  assert.match(call.args.content, /evo-9/);
  assert.match(call.args.content, /^<!-- agint-ov-strategy projection/);
  assert.ok(call.signal, '执行上下文带 AbortSignal');

  const remembered = bus.published.filter(e => e.topic === 'ov.strategy.remembered');
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].source, name);
  assert.equal(remembered[0].payload.api, 'mcp-1.0');
  assert.equal(remembered[0].payload.uri, r.uri);
  assert.equal(remembered[0].payload.scope, 'evolution');
  assert.equal(remembered[0].payload.traceId, 'evo-9');
  assert.ok(remembered[0].payload.bytes > 0);
});

// ── T5 ───────────────────────────────────────────────────────────────────────
test('T5: 确定性失败不重试；非确定性失败重试 maxRetries 次', async () => {
  // ① 业务错误码前缀 = 确定性 ⇒ 只调 1 次
  const det = makeMockTools({ write: () => { throw new Error('INVALID_URI: Invalid scope \'nope\''); } });
  const bus1 = makeMockBus();
  const { ctx: c1 } = makeMockCtx({ tools: det, services: bus1.services });
  const s1 = loadPlugin(c1);
  const r1 = await s1.remember({ scope: 'manual', text: VALID_TEXT });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'tool-call-failed:invalid-uri');
  assert.equal(r1.attempts, 1);
  assert.equal(det.calls.length, 1, '确定性失败不得重试');

  // ② 参数校验（validation error）= 确定性
  const val = makeMockTools({ write: () => { throw new Error('Error executing tool write: 1 validation error for writeArguments'); } });
  const { ctx: c2 } = makeMockCtx({ tools: val });
  const r2 = await loadPlugin(c2).remember({ scope: 'manual', text: VALID_TEXT });
  assert.equal(r2.reason, 'tool-call-failed:invalid-args');
  assert.equal(val.calls.length, 1);

  // ③ 网络类 = 可重试 ⇒ 1 + maxRetries(=1) = 2 次
  const tr = makeMockTools({ write: () => { throw new Error('fetch failed: ECONNRESET'); } });
  const bus3 = makeMockBus();
  const { ctx: c3 } = makeMockCtx({ tools: tr, services: bus3.services });
  const s3 = loadPlugin(c3);
  const r3 = await s3.remember({ scope: 'manual', text: VALID_TEXT });
  assert.equal(r3.ok, false);
  assert.equal(r3.attempts, 2);
  assert.equal(tr.calls.length, 2);
  assert.equal(s3.status().counters.retried, 1);
  const failed = bus3.published.filter(e => e.topic === 'ov.strategy.write-failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].payload.attempts, 2);
  assert.doesNotMatch(failed[0].payload.reason, /bundle-unavailable/, '旧枚举不得再出现');
});

// ── T6 ───────────────────────────────────────────────────────────────────────
test('T6: 守卫链——scope 白名单 / 短文本 / 长文本 / 坏入参，零工具调用', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx);
  assert.equal((await svc.remember({ scope: 'random', text: VALID_TEXT })).reason, 'scope-not-allowed');
  assert.equal((await svc.remember({ scope: 'manual', text: '太短' })).reason, 'too-short');
  assert.equal((await svc.remember({ scope: 'manual', text: 'x'.repeat(4001) })).reason, 'too-long');
  assert.equal((await svc.remember(null)).reason, 'bad-input');
  assert.equal((await svc.remember({ text: VALID_TEXT })).reason, 'bad-scope');
  assert.equal(tools.calls.length, 0);
});

// ── T7 ───────────────────────────────────────────────────────────────────────
test('T7: recall 解析 XML 三种形态；失败软返回；bad-query', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx);
  const r = await svc.recall('上次 mount 失败的根因');
  assert.equal(r.ok, true);
  assert.equal(tools.calls[0].args.mode, 'context');
  assert.equal(tools.calls[0].args.max_tokens, DEFAULT_CONFIG.recallMaxTokens);
  assert.equal(r.entries.length, 3);
  assert.deepEqual(r.entries[0], {
    uri: 'viking://~/resources/dsh-agint/projection/dream/a.md',
    type: 'resources', score: 0.98, detail: 'uri',
  }, '自闭合标签（detail=uri，无正文）');
  assert.equal(r.entries[1].uri, 'viking://~', '目录 URI 也要照原样透出');
  assert.equal(r.entries[2].detail, 'full');
  assert.equal(r.entries[2].title, 'agint-dream abc123', '成对标签取首个 H1 作 title');
  assert.match(r.digest, /<memory /, 'digest 保留原文');

  // 只有 content[]、没有 structuredContent 的形态（如 read 类工具）
  const plain = makeMockTools({ search: () => ({ content: [{ type: 'text', text: '<memory uri="viking://x" type="resources" score="0.5" />' }] }) });
  const { ctx: c2 } = makeMockCtx({ tools: plain });
  const r2 = await loadPlugin(c2).recall('q');
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.entries.map(e => e.uri), ['viking://x']);

  // 失败
  const bad = makeMockTools({ search: () => { throw new Error('NOT_FOUND: no index'); } });
  const { ctx: c3 } = makeMockCtx({ tools: bad });
  const r3 = await loadPlugin(c3).recall('q');
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'search-failed:not-found');

  // 坏入参
  assert.equal((await svc.recall('  ')).reason, 'bad-query');
});

// ── T8 ───────────────────────────────────────────────────────────────────────
test('T8: bus 订阅——dream promoted>0 才记 / =0 不记；diagnosis 恒记', async () => {
  const tools = makeMockTools();
  const bus = makeMockBus();
  const { ctx } = makeMockCtx({ tools, services: bus.services });
  const svc = loadPlugin(ctx);
  assert.equal(bus.handlers.length, 1, '恰好建立一个订阅');
  assert.equal(bus.handlers[0].mode, 'async');
  assert.deepEqual(bus.handlers[0].topics, ['dream.completed', 'diagnosis.completed']);

  await bus.emit('dream.completed', { sweepId: '111', countCandidates: 5, countGated: 2, countPromoted: 0 });
  assert.equal(tools.calls.length, 0, '空转 sweep（promoted=0）不记');

  await bus.emit('dream.completed', {
    sweepId: '222', countCandidates: 5, countGated: 3, countPromoted: 2,
    diaryPath: '~/x/diary.md', dedupeStats: { dropped: 1 },
  });
  assert.equal(tools.calls.length, 1);
  assert.match(tools.calls[0].args.uri, /\/dream\/agint-dream-222-\d{4}-\d{2}-\d{2}\.md$/);
  assert.match(tools.calls[0].args.content, /^\[dream\] dream sweep 完成/m);
  assert.match(tools.calls[0].args.content, /晋升=2/);

  await bus.emit('diagnosis.completed', { reportId: 'rep-1', clusterCount: 3, rootCauseDistribution: { a: 2 } });
  assert.equal(tools.calls.length, 2);
  assert.match(tools.calls[1].args.uri, /\/diagnosis\/agint-diagnosis-rep-1-/);
  assert.match(tools.calls[1].args.content, /^\[diagnosis\] 诊断报告完成/m);
  assert.ok(svc.status().counters.succeeded >= 2);
});

// ── T9 ───────────────────────────────────────────────────────────────────────
test('T9: status() 暴露 api / toolsAvailable / projectionRoot 与计数', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx);
  const s0 = svc.status();
  assert.equal(s0.api, 'mcp-1.0');
  assert.equal(s0.enabled, true);
  assert.deepEqual(s0.toolsAvailable, {
    write: true, search: true, ruleSearch: true, addSkill: true,
    privacyTree: true, privacyResolve: false,
  }, 'resolve 单列一格：工具在 ≠ 允许用');
  assert.equal(s0.projectionRoot, DEFAULT_CONFIG.projectionRoot);
  assert.deepEqual(s0.scopes, ['dream', 'diagnosis', 'evolution', 'manual']);
  assert.equal(s0.disposed, false);
  assert.equal('runtimeAvailable' in s0, false, '旧字段必须消失（否则是假健康）');

  await svc.remember({ scope: 'manual', text: VALID_TEXT });
  await svc.recall('q');
  const s1 = svc.status();
  assert.equal(s1.counters.attempted, 1);
  assert.equal(s1.counters.succeeded, 1);
  assert.equal(s1.counters.recalled, 1);
});

// ── T10 ──────────────────────────────────────────────────────────────────────
test('T10: 卸载——解绑订阅；disposed 后软失败；无 runtime 包装钩子', async () => {
  const tools = makeMockTools();
  const bus = makeMockBus();
  let unsubCalled = false;
  bus.services['agint.eventBus.subscribe'] = () => () => { unsubCalled = true; };
  const { ctx } = makeMockCtx({ tools, services: bus.services });
  const svc = loadPlugin(ctx);
  assert.equal(ctx.effects.length, 1);
  assert.equal(svc.status().observer.hook, true, '通路 A 钩子已注册');
  const disposer = ctx.effects[0]();
  await disposer();
  assert.equal(unsubCalled, true, '订阅被解绑');
  const r = await svc.remember({ scope: 'manual', text: VALID_TEXT });
  assert.equal(r.reason, 'disposed');
  assert.equal(svc.status().disposed, true);
});

// ── T11 ──────────────────────────────────────────────────────────────────────
test('T11: 通路 A——OV 工具调用 → ov.tool.called；恒 next() 放行', async () => {
  const tools = makeMockTools();
  const bus = makeMockBus();
  const { ctx } = makeMockCtx({ tools, services: bus.services });
  const svc = loadPlugin(ctx);
  const handler = ctx.hooks.get('tools/post-execute')?.[0];
  assert.ok(handler, '已注册 tools/post-execute');

  let nextCalled = false;
  const out = await handler(
    { name: 'mcp__openviking__write', arguments: { uri: 'viking://a', content: 'x' } },
    { ok: true },
    async () => { nextCalled = true; return 'passed'; },
  );
  assert.equal(out, 'passed', '镜像不改写执行结果');
  assert.equal(nextCalled, true, '恒放行');
  await flush();
  const events = bus.published.filter(e => e.topic === 'ov.tool.called');
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.tool, 'mcp__openviking__write');
  assert.deepEqual(events[0].payload.argKeys, ['uri', 'content']);
  assert.equal(events[0].payload.ok, true);

  await handler({ name: 'shell', arguments: { cmd: 'ls' } }, {}, async () => 'ok');
  await flush();
  assert.equal(bus.published.filter(e => e.topic === 'ov.tool.called').length, 1, '非 OV 工具不镜像');
  assert.equal(svc.status().counters.observedTool, 1);
});

// ── T12 ──────────────────────────────────────────────────────────────────────
test('T12: 配置覆盖——projectionRoot / excludeOwnProjection / waitForIndex / maxRetries', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx, {
    projectionRoot: 'viking://~/memories/events/2026/12/04',
    excludeOwnProjection: true,
    waitForIndex: false,
    maxRetries: 0,
  });
  const r = await svc.remember({ scope: 'manual', text: VALID_TEXT });
  assert.equal(r.ok, true);
  assert.match(r.uri, /^viking:\/\/~\/memories\/events\/2026\/12\/04\/manual\/agint-manual-[0-9a-f]{12}-\d{4}-\d{2}-\d{2}\.md$/);
  assert.equal(tools.calls[0].args.wait, false);
  assert.equal(svc.status().projectionRoot, 'viking://~/memories/events/2026/12/04');

  await svc.recall('q');
  assert.deepEqual(tools.calls[1].args.exclude_uris, ['viking://~/memories/events/2026/12/04']);
});

// ── T13 ──────────────────────────────────────────────────────────────────────
test('T13: 规则检索——0 命中不算错；阈值透传；缺失与失败软返回', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx);

  const r = await svc.rules('实现 agint-ov-strategy 的 rule_search 通路');
  assert.equal(r.ok, true);
  assert.match(r.digest, /R-001/);
  assert.equal(tools.calls[0].name, RULE_TOOL);
  assert.equal(tools.calls[0].args.task_context, '实现 agint-ov-strategy 的 rule_search 通路');
  assert.equal(tools.calls[0].args.rule_probability_threshold, DEFAULT_CONFIG.ruleThreshold);
  assert.equal(svc.status().counters.rulesQueried, 1);

  // 工具端返回空集（2026-12-05 实测原文）⇒ 仍是 ok。查了没有，是事实，不是失败。
  const empty = makeMockTools({ rule: () => okSearch('Matched 0 active Rule(s).\nNo active compiled Rule met the current retrieval thresholds.') });
  const { ctx: c2 } = makeMockCtx({ tools: empty });
  const r2 = await loadPlugin(c2).rules('任意足够长的任务上下文');
  assert.equal(r2.ok, true, '0 命中不得报错');
  assert.match(r2.digest, /Matched 0 active Rule/);

  // 守卫：上下文太短/非字符串，零调用
  assert.equal((await svc.rules('短')).reason, 'bad-task-context');
  assert.equal((await svc.rules(null)).reason, 'bad-task-context');
  assert.equal(tools.calls.length, 1);

  // 工具缺失 ⇒ 原样透出（不得混淆成 rule-search-failed）
  const gone = makeMockTools();
  gone.remove(RULE_TOOL);
  const { ctx: c3 } = makeMockCtx({ tools: gone });
  assert.equal((await loadPlugin(c3).rules('任意足够长的任务上下文')).reason, `tool-missing:${RULE_TOOL}`);

  // 调用失败 ⇒ 改名规则与 search 一致
  const bad = makeMockTools({ rule: () => { throw new Error('NOT_FOUND: no rules'); } });
  const { ctx: c4 } = makeMockCtx({ tools: bad });
  assert.equal((await loadPlugin(c4).rules('任意足够长的任务上下文')).reason, 'rule-search-failed:not-found');
});

// ── T14 ──────────────────────────────────────────────────────────────────────
test('T14: 技能安装——只收 data 形态；frontmatter 校验；目标根白名单', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx);

  const r = await svc.installSkill({ data: VALID_SKILL_MD });
  assert.equal(r.ok, true);
  assert.equal(tools.calls[0].name, SKILL_TOOL);
  assert.equal(tools.calls[0].args.data, VALID_SKILL_MD);
  assert.equal('target_uri' in tools.calls[0].args, false, '不传 = 调用者私有技能');
  assert.equal(svc.status().counters.skillsInstalled, 1);

  const r2 = await svc.installSkill({ data: VALID_SKILL_MD, targetUri: 'viking://agent/skills/' });
  assert.equal(r2.ok, true);
  assert.equal(tools.calls[1].args.target_uri, 'viking://agent/skills', '尾斜杠归一');

  const before = tools.calls.length;
  // path 形态 = 上传指令 + 一次 HTTP POST ⇒ 自建传输，违反 R4
  assert.equal((await svc.installSkill({ path: '/tmp/demo-skill' })).reason, 'unsupported-path-form');
  assert.equal((await svc.installSkill(null)).reason, 'bad-input');
  assert.equal((await svc.installSkill({ data: '   ' })).reason, 'bad-skill-data');
  assert.equal((await svc.installSkill({ data: '# 没有 frontmatter' })).reason, 'bad-skill-frontmatter');
  assert.equal((await svc.installSkill({ data: '---\ndescription: 缺 name\n---\n\n# x' })).reason, 'bad-skill-frontmatter');
  assert.equal((await svc.installSkill({ data: VALID_SKILL_MD, targetUri: 'viking://resources/x' })).reason, 'bad-target-uri');
  assert.equal(
    (await svc.installSkill({ data: `${VALID_SKILL_MD}${'x'.repeat(DEFAULT_CONFIG.maxSkillBytes)}` })).reason,
    'skill-too-large',
  );
  assert.equal(tools.calls.length, before, '守卫命中零调用');

  const gone = makeMockTools();
  gone.remove(SKILL_TOOL);
  const { ctx: c2 } = makeMockCtx({ tools: gone });
  assert.equal((await loadPlugin(c2).installSkill({ data: VALID_SKILL_MD })).reason, `tool-missing:${SKILL_TOOL}`);
});

// ── T15 ──────────────────────────────────────────────────────────────────────
test('T15: 凭据——privacyTree 只出引用；privacyResolve 默认拒绝', async () => {
  const tools = makeMockTools();
  const { ctx } = makeMockCtx({ tools });
  const svc = loadPlugin(ctx);

  const t = await svc.privacyTree('credential');
  assert.equal(t.ok, true);
  assert.match(t.digest, /\{\{ov_privacy:/, '引用照原样透出');
  assert.doesNotMatch(t.digest, /plain-secret/, '目录不回值');
  assert.equal(tools.calls[0].name, PRIVACY_TOOL);
  assert.equal(tools.calls[0].args.category, 'credential');
  assert.equal(svc.status().counters.privacyQueried, 1);

  // 默认拒绝：连工具都不调（关着就不许出网）
  const before = tools.calls.length;
  assert.equal(
    (await svc.privacyResolve('{{ov_privacy:dayu:viking://~/privacy/credential/github#/values/pat}}')).reason,
    'privacy-resolve-disabled',
  );
  assert.equal(tools.calls.length, before);
  assert.equal(svc.status().toolsAvailable.privacyResolve, false, '工具在 ≠ 允许用');

  // 显式开启才可用
  const { ctx: c2 } = makeMockCtx({ tools });
  const svc2 = loadPlugin(c2, { allowPrivacyResolve: true });
  assert.equal(svc2.status().toolsAvailable.privacyResolve, true);
  const r = await svc2.privacyResolve('{{ov_privacy:dayu:x#/values/pat}}');
  assert.equal(r.ok, true);
  assert.equal(r.value, 'plain-secret-value');
  assert.equal((await svc2.privacyResolve('  ')).reason, 'bad-reference');
});

// ── 附加：导出的纯函数契约 ───────────────────────────────────────────────────
test('附加: 纯函数契约（inject / 幂等键 / 解析 / 失败分类）', () => {
  assert.deepEqual(inject, [], '全软依赖');
  assert.equal(isDeterministicError(new Error('NOT_FOUND: x')), true);
  assert.equal(isDeterministicError(new Error('ETIMEDOUT')), false);
  assert.equal(errorCode(new Error('PERMISSION_DENIED: x')), 'permission-denied');
  assert.equal(errorCode(new Error('boom')), 'unknown');

  // 幂等键：同 scope + 同 text 稳定；不同 scope 必须不同（防止跨域覆盖）
  const a = makeProjectionKey('dream', VALID_TEXT, undefined);
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.equal(a, makeProjectionKey('dream', VALID_TEXT, undefined));
  assert.notEqual(a, makeProjectionKey('manual', VALID_TEXT, undefined));
  assert.equal(makeProjectionKey('dream', VALID_TEXT, 'sweep-1'), 'sweep-1');
  assert.equal(makeProjectionKey('dream', VALID_TEXT, '我们/坏 名字'), 'na', '全非法字符返回 na');

  // 解析：畸形标签跳过、score 非数字置 null
  assert.deepEqual(parseRecallEntries('<memory type="x" />'), []);
  assert.equal(parseRecallEntries('<memory uri="viking://x" score="abc" />')[0].score, null);
  assert.deepEqual(parseRecallEntries('没有标签'), []);

  assert.equal(valueText(null), '');
  assert.equal(valueText({ structuredContent: { result: 'R' } }), 'R');
  assert.equal(valueText({ content: [{ type: 'text', text: 'A' }, { type: 'image' }] }), 'A');

  assert.deepEqual(Object.keys(TOPIC_SUMMARIZERS).sort(), ['diagnosis.completed', 'dream.completed']);
  assert.equal(DEFAULT_CONFIG.projectionRoot, 'viking://~/resources/dsh-agint/projection');
  assert.equal(DEFAULT_CONFIG.ruleTool, 'mcp__openviking__rule_search');
  assert.equal(DEFAULT_CONFIG.allowPrivacyResolve, false, '凭据解引用出厂必须是关的');
});
