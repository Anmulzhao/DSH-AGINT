/**
 * test/turn-usage.test.mjs — turn 级精确 token（2026-12-13）
 *
 * 测的是**口径**，不是实现抄写：
 *   1) 完整 turn ⇒ 精确用量落盘（input/output/total/model 与 provider 上报一致）
 *   2) 缺 turn/end ⇒ 不落盘（fail-closed，不写 0）
 *   3) assistant/message 没有 usage ⇒ 不落盘（不猜）
 *   4) 缓存分桶：上游给了才写数字，没给写 null（不是 0）
 *   5) groupTurns：不完整 turn 直接丢弃
 *   6) mapTurnUsage：不安全计数拒绝
 *   7) 回填：只写窗口内会话、幂等（第二次 skipped）
 *
 * 真调 `deriveTurnTokenUsage`（仓库根 node_modules 可解析）；
 * 解析不到时 skip 并说明，不改成假实现冒充。
 *
 * Run: node --test plugins/agint-tool-stats/test/turn-usage.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadDeriveTurnTokenUsage,
  mapTurnUsage,
  recordTurnUsage,
  groupTurns,
  backfillTurnUsage,
  __resetDeriveCacheForTests,
} from '../lib/turn-usage.js';

const derive = await loadDeriveTurnTokenUsage(() => {});
const skipNoDerive = derive ? false : '仓库侧解析不到 @deepseek-ai/dsh-token-meter';

const turnEvents = ({
  turn = 1, step = 1, usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  model = 'm1', provider = 'p1', withEnd = true,
} = {}) => {
  const events = [
    { type: 'turn/start', data: { turn } },
    { type: 'step/start', data: { turn, step } },
    { type: 'assistant/message', data: { turn, step, usage, message: { source: { kind: 'model', provider, model } } } },
    { type: 'step/end', data: { turn, step } },
  ];
  if (withEnd) events.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  return events;
};

async function tmpFile() {
  const dir = await mkdtemp(join(tmpdir(), 'agint-turn-usage-'));
  return { dir, path: join(dir, 'agint_turn_usage.jsonl') };
}

async function lines(path) {
  try {
    return (await readFile(path, 'utf8')).split('\n').filter((l) => l.trim());
  } catch {
    return [];
  }
}

test('完整 turn ⇒ 精确用量落盘，字段与 provider 上报一致', { skip: skipNoDerive }, async () => {
  const { dir, path } = await tmpFile();
  try {
    const rec = await recordTurnUsage({
      events: turnEvents(), sessionId: 's1', turn: 1, reason: 'completed', turnUsagePath: path, derive,
    });
    assert.ok(rec, '完整 turn 必须可测');
    assert.equal(rec.input_tokens, 100);
    assert.equal(rec.output_tokens, 20);
    assert.equal(rec.total_tokens, 120);
    assert.equal(rec.model, 'm1');
    assert.equal(rec.source, 'session-events');
    assert.equal(rec.cache_read_input_tokens, null, '未上报的缓存分桶写 null，不写 0');
    assert.equal(rec.turnId, 's1#1');
    assert.equal((await lines(path)).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('⛔ 阴性对照：缺 turn/end ⇒ 不落盘（不写 0）', { skip: skipNoDerive }, async () => {
  const { dir, path } = await tmpFile();
  try {
    const rec = await recordTurnUsage({
      events: turnEvents({ withEnd: false }), sessionId: 's1', turn: 1, turnUsagePath: path, derive,
    });
    assert.equal(rec, null);
    assert.equal((await lines(path)).length, 0, 'fail-closed：宁可不测，也不写假读数');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('⛔ 阴性对照：assistant/message 没有 usage ⇒ 不落盘', { skip: skipNoDerive }, async () => {
  const { dir, path } = await tmpFile();
  try {
    const events = turnEvents();
    delete events[2].data.usage;
    const rec = await recordTurnUsage({
      events, sessionId: 's1', turn: 1, turnUsagePath: path, derive,
    });
    assert.equal(rec, null);
    assert.equal((await lines(path)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('缓存分桶：上游给了才写数字，total 以 provider 上报为准', { skip: skipNoDerive }, async () => {
  const { dir, path } = await tmpFile();
  try {
    const events = turnEvents({
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 20, totalTokens: 135 },
    });
    const rec = await recordTurnUsage({
      events, sessionId: 's1', turn: 1, turnUsagePath: path, derive,
    });
    assert.ok(rec);
    assert.equal(rec.input_tokens, 10);
    assert.equal(rec.cache_read_input_tokens, 100);
    assert.equal(rec.cache_creation_input_tokens, 20);
    assert.equal(rec.total_tokens, 135, 'total 含缓存，不能用四字段相加替代');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('groupTurns：完整 turn 收口，缺 turn/end 的丢弃', () => {
  const events = [
    ...turnEvents({ turn: 1 }),
    // turn 2 没有 end（会话中断）
    ...turnEvents({ turn: 2, withEnd: false }),
  ];
  const groups = groupTurns(events);
  assert.equal(groups.size, 1);
  assert.ok(groups.has(1));
  assert.equal(groups.get(1).reason, 'completed');
});

test('mapTurnUsage：不安全计数拒绝（fail-closed）', () => {
  assert.equal(mapTurnUsage(null), null);
  assert.equal(mapTurnUsage({ uncachedInputTokens: 1, outputTokens: 1, totalTokens: Number.NaN }), null);
  assert.equal(mapTurnUsage({ uncachedInputTokens: -1, outputTokens: 1, totalTokens: 5 }), null);
});

test('回填：只写窗口内会话，第二次幂等跳过', { skip: skipNoDerive }, async () => {
  const { dir, path } = await tmpFile();
  const sessionsRoot = join(dir, 'sessions');
  try {
    await mkdir(join(sessionsRoot, 'ws', 'session-a'), { recursive: true });
    const logPath = join(sessionsRoot, 'ws', 'session-a', 'session.jsonl');
    await writeFile(logPath, turnEvents().map((e) => JSON.stringify(e)).join('\n'), 'utf8');

    const args = {
      sessionsRoot,
      turnUsagePath: path,
      days: 7,
      derive,
      listLogs: async () => [{ sessionId: 'session-a', path: logPath }],
      loadLog: async () => turnEvents(),
    };
    const first = await backfillTurnUsage(args);
    assert.equal(first.written, 1);
    assert.equal(first.turns, 1);
    assert.equal((await lines(path)).length, 1);

    const second = await backfillTurnUsage(args);
    assert.equal(second.written, 0);
    assert.equal(second.skipped, 1, '同一 (sessionId, turn) 不重写');
    assert.equal((await lines(path)).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('回填：days 窗口外的会话不扫（按 mtime）', { skip: skipNoDerive }, async () => {
  const { dir, path } = await tmpFile();
  const sessionsRoot = join(dir, 'sessions');
  try {
    await mkdir(join(sessionsRoot, 'ws', 'session-old'), { recursive: true });
    const logPath = join(sessionsRoot, 'ws', 'session-old', 'session.jsonl');
    await writeFile(logPath, '{}', 'utf8');
    // 把 mtime 推到 40 天前
    const old = new Date(Date.now() - 40 * 86400000);
    const { utimes } = await import('node:fs/promises');
    await utimes(logPath, old, old);

    const stats = await backfillTurnUsage({
      sessionsRoot, turnUsagePath: path, days: 7, derive,
      listLogs: async () => [{ sessionId: 'session-old', path: logPath }],
      loadLog: async () => turnEvents(),
    });
    assert.equal(stats.sessions, 0);
    assert.equal(stats.written, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('懒加载缓存可重置（测试隔离）', () => {
  __resetDeriveCacheForTests();
  assert.ok(true);
});

// ── 接线（不是只测函数）：apply 真注册 session/event，turn 完整就落盘 ──
test('apply 接线：session/event 一个完整 turn ⇒ agint_turn_usage.jsonl 多一行', { skip: skipNoDerive }, async () => {
  const { apply } = await import('../lib/index.js');
  const { dir, path } = await tmpFile();
  const handlers = new Map();
  const provides = new Map();
  const ctx = {
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    provide(k, v) { provides.set(k, v); },
    // 上游 mod 宿主：桩一个 add，避免 apply 里的 6s 重试链拖住测试
    get(k) { return k === 'claudeCodeMods' ? { add: () => () => {} } : (provides.get(k) ?? null); },
    tools: { register() {} },
    effect(fn) { return fn(); },
    emit(ev, ...args) { for (const fn of handlers.get(ev) ?? []) fn(...args); },
  };
  try {
    apply(ctx, { jsonlPath: join(dir, 'tool.jsonl'), turnUsagePath: path, sessionsRoot: dir });
    const session = { id: 's1' };
    ctx.emit('session/created', session);
    for (const e of turnEvents()) ctx.emit('session/event', session, { ...e, time: Date.now() });

    // 写队列是异步的（懒加载上游模块 + appendFile）⇒ 轮询到 2s
    let rows = [];
    for (let i = 0; i < 40; i++) {
      rows = await lines(path);
      if (rows.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(rows.length, 1, '接上了才会落盘；只测函数发现不了「没注册监听器」');
    const rec = JSON.parse(rows[0]);
    assert.equal(rec.sessionId, 's1');
    assert.equal(rec.turn, 1);
    assert.equal(rec.total_tokens, 120);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});