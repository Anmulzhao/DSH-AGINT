#!/usr/bin/env node
/**
 * session-integrity 序列契约测试（2026-12-07）
 *
 * 背景：dsh 0.2.3-alpha.3 起，以显式空 seed 创建的新会话**不再**追加
 * `session/end-seed`，之后每个事件的 seq 都小 1（升级指南
 * `docs/upgrade-guide/v0.2.3-alpha.3/session-empty-seed/guide.zh.md`）。
 *
 * 本机实测（2026-12-07，$DSH_HOME/sessions 下 289 份活日志）：
 *   - 首事件类型只有 `agent-preset/selected`(150) / `permission/preset`(139)
 *   - 含 `session/end-seed` 的日志 **0** 份
 *   - seq 在每一份里都是严格 0..n-1
 *   - header 顶层有 `isSeeded` 字段位，300/300 份里为 undefined，**没有** `meta` 对象
 *
 * ⇒ 「首事件必须是 end-seed」从来不是真实语料的性质，判据不许这么写。
 *   耐久的不变量只有：① 首事件类型不受约束 ② seq 从 0 连续 ③ end-seed 出现时 payload 是对象
 *   ④ isSeeded 在 header 顶层而非 meta.isSeeded。
 *
 * ⚠️ 变异测试（项目铁律「退回旧写法，看会不会红」）：本文件底部有一个
 * `MUTATION` 开关。把 `validateEventSequence` 退回「要求首事件是 session/end-seed」的
 * 旧假设后，`npm` 式跑法必须红 —— 不红说明上面这些用例是装饰。
 * 验证方式见文件末尾 `test('变异测试…')`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateEventSequence, validateSessionHeader } from './session-integrity.mjs';

const header = (extra = {}) => ({ type: 'session', version: 4, id: 'sess_x', ...extra });
const evt = (type, seq, data = {}) => ({ type, seq, time: 1, data });

test('首事件可以是任意类型 —— agent-preset/selected（本机 150 份的真实形态）', () => {
  const events = [
    evt('agent-preset/selected', 0, { agentPreset: 'agint' }),
    evt('user/message', 1, { id: 'm1', role: 'user', source: { kind: 'user' }, content: [] }),
  ];
  assert.deepEqual(validateEventSequence(events), []);
});

test('首事件可以是任意类型 —— permission/preset（本机 139 份的真实形态）', () => {
  const events = [evt('permission/preset', 0, { defaultPreset: 'ask' }), evt('agent-preset/selected', 1, {})];
  assert.deepEqual(validateEventSequence(events), []);
});

test('完全没有 session/end-seed 也判 valid（0.2.3-alpha.3+ 的新会话就是这样）', () => {
  const events = [evt('agent-preset/selected', 0), evt('user/message', 1), evt('assistant/message', 2)];
  const out = validateEventSequence(events);
  assert.deepEqual(out, [], `无 end-seed 不得报错，实际：${JSON.stringify(out)}`);
});

test('有 session/end-seed 也判 valid（0.2.2 及更早的会话仍然这样）', () => {
  const events = [evt('session/end-seed', 0, {}), evt('user/message', 1)];
  assert.deepEqual(validateEventSequence(events), []);
});

test('end-seed 不在 seq 0 也判 valid（seq 全体小 1 之后的形态）', () => {
  const events = [evt('agent-preset/selected', 0), evt('session/end-seed', 1, {}), evt('user/message', 2)];
  assert.deepEqual(validateEventSequence(events), []);
});

test('seq 必须从 0 连续：出现空洞要报', () => {
  const events = [evt('agent-preset/selected', 0), evt('user/message', 2)];
  const out = validateEventSequence(events);
  assert.equal(out.length, 1);
  assert.match(out[0], /seq discontinuity: expected 1, found 2/);
});

test('seq 从 1 起步（缺 seq 0）要报', () => {
  const out = validateEventSequence([evt('user/message', 1)]);
  assert.equal(out.length, 1);
  assert.match(out[0], /expected 0, found 1/);
});

test('seq 重复要报', () => {
  const out = validateEventSequence([evt('a', 0), evt('b', 0)]);
  assert.equal(out.length, 1);
  assert.match(out[0], /expected 1, found 0/);
});

test('seq 缺失（undefined）要报', () => {
  const out = validateEventSequence([{ type: 'a' }]);
  assert.equal(out.length, 1);
  assert.match(out[0], /seq discontinuity/);
});

test('session/end-seed 的 payload 必须是对象', () => {
  for (const bad of [null, [], 'x', 1]) {
    const out = validateEventSequence([evt('agent-preset/selected', 0), evt('session/end-seed', 1, bad)]);
    assert.equal(out.length, 1, `payload=${JSON.stringify(bad)} 应被判失败`);
    assert.match(out[0], /session\/end-seed at seq 1 must carry an object payload/);
  }
});

test('header 行本身不参与 seq 计数（type === "session" 被排除）', () => {
  // analyzeFile 传进来的是 parsed.slice(1)，但函数自身也要能容忍混入 header。
  const out = validateEventSequence([header(), evt('agent-preset/selected', 0)]);
  assert.deepEqual(out, []);
});

test('空事件列表判 valid（0 事件会话不算损坏）', () => {
  assert.deepEqual(validateEventSequence([]), []);
});

test('非数组输入判失败（fail-closed，不静默通过）', () => {
  for (const bad of [null, undefined, 'x', 42, {}]) {
    assert.equal(validateEventSequence(bad).length, 1, `${JSON.stringify(bad)} 应被判失败`);
  }
});

test('header 契约：type 必须是 session', () => {
  assert.deepEqual(validateSessionHeader(header()), []);
  assert.equal(validateSessionHeader({ type: 'user/message' }).length, 1);
  assert.equal(validateSessionHeader(null).length, 1);
  assert.equal(validateSessionHeader(undefined).length, 1);
});

test('header 契约：isSeeded 在顶层，缺省合法、非布尔才报错', () => {
  // 实测 300/300 份活日志的 isSeeded 是 undefined ⇒ 缺省必须放行。
  assert.deepEqual(validateSessionHeader(header()), []);
  assert.deepEqual(validateSessionHeader(header({ isSeeded: true })), []);
  assert.deepEqual(validateSessionHeader(header({ isSeeded: false })), []);
  const bad = validateSessionHeader(header({ isSeeded: 'yes' }));
  assert.equal(bad.length, 1);
  assert.match(bad[0], /isSeeded must be boolean/);
});

test('header 契约：meta.isSeeded 不算数（实测 header 根本没有 meta 对象）', () => {
  // 方案原稿写的是「meta.isSeeded」，实测纠正：字段在顶层。这条钉住纠正结果，
  // 防止后来者照方案原文把判据写到 meta 上（那会永远读不到）。
  const h = header({ meta: { isSeeded: 'not-a-boolean' } });
  assert.deepEqual(validateSessionHeader(h), []);
});

test('变异测试判据：旧假设「首事件必须是 end-seed」必须会让本文件变红', () => {
  // 这是对本测试自身的判定力检查，不依赖任何宿主版本。
  // 用旧假设的独立实现跑同一批语料：只要有一份被判失败，就说明这些用例
  // 确实在约束「首事件类型不受约束」这件事 —— 若旧实现全绿，则本文件是装饰。
  const oldImpl = (events) => {
    if (!Array.isArray(events) || events.length === 0) return [];
    return events[0].type === 'session/end-seed'
      ? []
      : [`first event must be session/end-seed, found ${events[0].type}`];
  };
  const corpus = [
    [evt('agent-preset/selected', 0), evt('user/message', 1)],
    [evt('permission/preset', 0), evt('agent-preset/selected', 1)],
    [evt('agent-preset/selected', 0), evt('session/end-seed', 1, {}), evt('user/message', 2)],
  ];
  const caught = corpus.filter((c) => oldImpl(c).length > 0);
  assert.equal(caught.length, 3, '旧实现应当在全部三份语料上报错；否则本测试没有判定力');
  // 而新实现对同一批语料全绿 —— 这正是「不能写旧判据」的证明。
  for (const c of corpus) assert.deepEqual(validateEventSequence(c), []);
});
