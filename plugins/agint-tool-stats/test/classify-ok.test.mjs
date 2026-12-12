/**
 * agint-tool-stats classify-ok.test.mjs — 2026-12-13 判据修正
 *
 * 背景：`classifyOk()` 原本纯文本启发式，工具正常输出里恰好含
 * `Error:` / `exit code: 1` 时会把成功判成失败（生产里 grep 日志、
 * 跑测试都会踩到）。dsh `tool/result.message` 自带 `isError` 布尔，
 * 由执行器直接给，是权威判据。
 *
 * 断言分两组：上位判据生效（含与文本启发式相反的情形）、无字段时回退不回归。
 *
 * Run: node --test plugins/agint-tool-stats/test/classify-ok.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyOk } from '../lib/aggregate.js';

// ── ① isError 在场：它说了算 ─────────────────────────────────────────

test('isError=false ⇒ ok，即使文案里含 Error:', () => {
  const msg = {
    role: 'tool',
    isError: false,
    content: [{ type: 'text', text: 'Error: something in a log file' }],
  };
  assert.equal(classifyOk(msg), true);
});

test('isError=false ⇒ ok，即使文案里含 exit code: 1', () => {
  assert.equal(classifyOk({ isError: false, content: 'exit code: 1' }), true);
});

test('isError=true ⇒ 失败，即使文案看起来正常', () => {
  assert.equal(classifyOk({ isError: true, content: 'looks fine' }), false);
});

test('嵌套 message.isError 也认（旧 emit 形态）', () => {
  assert.equal(classifyOk({ message: { isError: true } }), false);
  assert.equal(classifyOk({ message: { isError: false } }), true);
});

// ── ② isError 缺席：回退文本启发式，行为不得回归 ──────────────────────

test('无 isError ⇒ 文本启发式照旧（v3 会话路径）', () => {
  assert.equal(classifyOk({ content: 'exit code: 1' }), false);
  assert.equal(classifyOk({ content: 'sandbox: file access denied' }), false);
  assert.equal(classifyOk({ error: 'boom' }), false);
  assert.equal(classifyOk({ content: 'all good' }), true);
});

test('空结果一律判失败（既有语义不变）', () => {
  assert.equal(classifyOk(null), false);
  assert.equal(classifyOk(undefined), false);
});
