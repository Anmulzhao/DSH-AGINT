/**
 * 工具面减法（gate.js）的回归测试。
 *
 * 锁住三件事：
 *   ① 名单里不能出现「仓库内部有引用」的工具 —— 那会打瞎 cron/dream/其他插件；
 *   ② dryRun 必须真的不动工具面（只记录）；
 *   ③ 非 dryRun 必须恰好调用一次 restrict，且名单经过 allow/extraDeny 合并。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DENY, installToolGate, schemaBytes } from '../lib/gate.js';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

/** DSH Timeline 的 5 个模型可见规划工具：规则要求使用，不能被工具闸门隐藏。 */
const TIMELINE_TOOLS = [
  'timeline_tree',
  'timeline_tasks',
  'timeline_pull',
  'timeline_read',
  'timeline_reply',
];

/** 这些工具在仓库里有内部调用方（cron/dream/ov-strategy 等），绝不能被 deny。 */
const MUST_NOT_DENY = [
  'abtest_start',
  'mcp__openviking__add_skill',
  'structured_output',
  'rule_check',
  'bash',
  'read',
  'write',
  'edit',
];

test('名单不包含有内部调用方的工具', () => {
  for (const name of MUST_NOT_DENY) {
    assert.equal(DEFAULT_DENY.includes(name), false, `${name} 有内部引用，不能 deny`);
  }
});

test('名单无重复项', () => {
  assert.equal(new Set(DEFAULT_DENY).size, DEFAULT_DENY.length);
});

test('Timeline 核心规划工具不进入默认 deny', () => {
  for (const name of TIMELINE_TOOLS) {
    assert.equal(DEFAULT_DENY.includes(name), false, `${name} 是规划工具，不能默认 deny`);
  }
});

test('仓库 cordis.patch.yml 不从 extraDeny 隐藏 Timeline 工具', () => {
  const yml = readFileSync(join(REPO, 'cordis.patch.yml'), 'utf8');
  for (const name of TIMELINE_TOOLS) {
    assert.doesNotMatch(
      yml,
      new RegExp(`^\\s*-\\s+${name}\\s*$`, 'm'),
      `${name} 不得再出现在 extraDeny（Timeline 是当前规划通路）`,
    );
  }
});

test('schemaBytes 与 wire 字段一致（name/description/input_schema）', () => {
  const tool = { name: 'x', description: 'abc', parameters: { type: 'object' } };
  const expected = Buffer.byteLength(JSON.stringify({
    name: 'x',
    description: 'abc',
    input_schema: { type: 'object' },
  }));
  assert.equal(schemaBytes(tool), expected);
});

function fakeCtx() {
  const handlers = new Map();
  return {
    handlers,
    on(event, fn) {
      (handlers.get(event) ?? handlers.set(event, []).get(event)).push(fn);
    },
    emit(event, payload) {
      for (const fn of handlers.get(event) ?? []) fn(payload);
    },
  };
}

function fakeAgent(tools, id = 'a1') {
  const calls = [];
  return {
    id,
    calls,
    ctx: {
      tools: {
        getAll: () => tools,
        restrict: (filter) => { calls.push(filter); return () => {}; },
      },
    },
  };
}

test('enabled=false 时不挂任何监听', () => {
  const ctx = fakeCtx();
  installToolGate(ctx, { enabled: false, dryRun: false, log: () => {} });
  assert.equal(ctx.handlers.size, 0);
});

test('dryRun 只记录，不调用 restrict', () => {
  const ctx = fakeCtx();
  const logs = [];
  installToolGate(ctx, { enabled: true, dryRun: true, log: (m) => logs.push(m) });
  const agent = fakeAgent([{ name: 'session_trace', description: 'd', parameters: {} }]);
  ctx.emit('agent/created', { agent });
  assert.equal(agent.calls.length, 0, 'dryRun 不应调用 restrict');
  assert.ok(logs.some((m) => m.includes('命中 1 个')), `日志应报命中数: ${logs.join(' | ')}`);
  assert.ok(logs.some((m) => m.includes('dryRun')));
});

test('非 dryRun 恰好调用一次 restrict，且 allow 能剔除名单项', () => {
  const ctx = fakeCtx();
  installToolGate(ctx, {
    enabled: true,
    dryRun: false,
    allow: ['session_trace'],
    extraDeny: ['my_extra_tool'],
    log: () => {},
  });
  const agent = fakeAgent([
    { name: 'timeline_tasks', description: 'd', parameters: {} },
    { name: 'session_trace', description: 'd', parameters: {} },
  ]);
  ctx.emit('agent/created', { agent });
  assert.equal(agent.calls.length, 1, '应恰好 restrict 一次');
  const { deny } = agent.calls[0];
  assert.equal(deny.includes('timeline_tasks'), false, 'Timeline 工具不应默认被 deny');
  assert.equal(deny.includes('session_trace'), false, 'allow 应剔除');
  assert.ok(deny.includes('my_extra_tool'), 'extraDeny 应并入');
});

test('同一 agent 重复 created 不重复 restrict', () => {
  const ctx = fakeCtx();
  installToolGate(ctx, { enabled: true, dryRun: false, log: () => {} });
  const agent = fakeAgent([{ name: 'session_trace', description: 'd', parameters: {} }]);
  ctx.emit('agent/created', { agent });
  ctx.emit('agent/created', { agent });
  assert.equal(agent.calls.length, 1);
});

test('agent/disposed 会释放 restrict', () => {
  const ctx = fakeCtx();
  let disposed = 0;
  installToolGate(ctx, { enabled: true, dryRun: false, log: () => {} });
  const agent = fakeAgent([{ name: 'session_trace', description: 'd', parameters: {} }]);
  agent.ctx.tools.restrict = (filter) => { agent.calls.push(filter); return () => { disposed += 1; }; };
  ctx.emit('agent/created', { agent });
  ctx.emit('agent/disposed', { agent });
  assert.equal(disposed, 1);
});
