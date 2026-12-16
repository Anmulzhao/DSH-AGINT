/**
 * agint-cua-guard 静态与单元验收。
 *
 * 运行：node --test test/smoke.mjs
 *
 * 最重要的一条是「不泄明文」：CuaOperationInput 的 text 分支带明文（官方明示
 * 可能含 secrets）。这里用一条真实形态的密钥串做 negative control —— 只要
 * 它出现在序列化结果里，测试就红。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  name as pluginName,
  inject,
  Config,
  apply,
  buildPrepareRow,
  buildSubmitRow,
  probeHost,
  ROW_KEYS,
  nextSeq,
} from '../lib/index.js';

// 假的明文凭据。任何形式出现在落盘行里都算失败。
const SECRET = 'sk-live-CUA-TEST-9f3a-secret-do-not-persist';

/** 每个用例独立的序号，避免跨用例依赖全局计数。 */
function fixedSeq(n = nextSeq()) { return n; }

test('导出契约：name / inject / Config / apply', () => {
  assert.equal(pluginName, 'agint-cua-guard');
  assert.ok(Array.isArray(inject), 'inject 必须是数组');
  assert.deepEqual(inject, ['tools'], '只 inject tools：CUA 服务缺席时插件仍须 apply');
  assert.equal(typeof apply, 'function');
  assert.equal(typeof Config?.parse, 'function', 'Config 必须是 zod schema');
});

test('脱敏：text 分支只记长度，明文零泄漏', () => {
  const row = buildPrepareRow(
    { sessionId: 's1', method: 'typeText', windowId: 'w1', input: { type: 'text', text: SECRET } },
    1700000000000,
    fixedSeq(),
  );
  const serialized = JSON.stringify(row);
  assert.ok(!serialized.includes(SECRET), '明文出现在落盘行里 —— 这是硬失败');
  assert.ok(!serialized.includes('sk-live'), '明文片段出现在落盘行里');
  assert.equal(row.inputType, 'text');
  assert.equal(row.textLength, SECRET.length, '只保留长度');
  assert.equal(row.text, undefined, '不允许存在 text 字段');
});

test('脱敏：key 分支可以记键名，但不记任何文本', () => {
  const row = buildPrepareRow(
    { sessionId: 's1', method: 'pressKey', input: { type: 'key', key: 'Enter', modifiers: ['Shift'], direction: 'down' } },
    1700000000000,
    fixedSeq(),
  );
  assert.equal(row.inputType, 'key');
  assert.equal(row.key, 'Enter');
  assert.deepEqual(row.modifiers, ['Shift']);
  assert.equal(row.direction, 'down');
  assert.equal(row.textLength, undefined);
});

test('脱敏：pointer 分支不落坐标正文', () => {
  const row = buildPrepareRow(
    { sessionId: 's1', method: 'click', input: { type: 'pointer', x: 100, y: 200, button: 'left' } },
    1700000000000,
    fixedSeq(),
  );
  assert.equal(row.inputType, 'pointer');
  assert.equal(row.x, undefined, '坐标不进落盘行');
  assert.equal(row.y, undefined);
});

test('键白名单：任何行的键都在 ROW_KEYS 内', () => {
  const rows = [
    buildPrepareRow({ sessionId: 's', method: 'm', input: { type: 'text', text: 'x' } }, 1, 1),
    buildPrepareRow({ sessionId: 's', method: 'm', input: { type: 'key', key: 'a', modifiers: [] } }, 1, 2),
    buildSubmitRow({ sessionId: 's', method: 'm', target: { appId: 'a1', appName: 'Notepad', windowId: 'w' }, useSystemInput: true }, 1, 3),
  ];
  const allowed = new Set(ROW_KEYS);
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      assert.ok(allowed.has(k), `未登记字段 ${k} —— 新增键须同时改 ROW_KEYS 与本断言`);
    }
  }
});

test('submit 行带归因主键 appName 与 useSystemInput', () => {
  const row = buildSubmitRow(
    { sessionId: 's1', method: 'click', target: { appId: 'app-1', appName: 'Notepad', windowId: 'w9' }, useSystemInput: true },
    1700000000000,
    fixedSeq(),
  );
  assert.equal(row.phase, 'submit');
  assert.equal(row.appName, 'Notepad');
  assert.equal(row.appId, 'app-1');
  assert.equal(row.windowId, 'w9');
  assert.equal(row.useSystemInput, true);
});

test('prepare 行缺字段时给 null，不抛', () => {
  const row = buildPrepareRow({}, 1, 1);
  assert.equal(row.sessionId, null);
  assert.equal(row.method, null);
  assert.equal(row.inputType, undefined);
});

test('apply：enabled=false 时不订阅（kill-switch 生效）', () => {
  let onCalls = 0;
  const ctx = {
    on() { onCalls += 1; },
    provide() {},
  };
  const ret = apply(ctx, { enabled: false });
  assert.equal(onCalls, 0, 'kill-switch 关掉后不许订阅任何事件');
  assert.equal(ret, undefined);
});

test('apply：默认配置订阅两条事件并暴露服务', () => {
  const seen = [];
  let provided = null;
  const dir = mkdtempSyncSafe();
  const ctx = {
    on(evt) { seen.push(evt); },
    provide(key, val) { provided = { key, val }; },
  };
  const svc = apply(ctx, { jsonlPath: join(dir, 'audit.jsonl'), probeRetries: 0, probeIntervalMs: 0 });
  assert.deepEqual([...seen].sort(), ['cua/operation-prepare', 'cua/operation-submit']);
  assert.equal(provided.key, 'agint.cuaAudit');
  assert.equal(typeof svc.stats, 'function');
  const st = svc.stats();
  assert.equal(st.enabled, true);
  assert.equal(st.writeErrors, 0);
});

test('落盘：写一行后能读回，且内容是合法 JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-guard-'));
  const file = join(dir, 'audit.jsonl');
  const handlers = {};
  const ctx = {
    on(evt, fn) { handlers[evt] = fn; },
    provide() {},
  };
  try {
    const svc = apply(ctx, { jsonlPath: file, probeRetries: 0, probeIntervalMs: 0 });
    handlers['cua/operation-prepare']({
      sessionId: 'sess-x',
      method: 'typeText',
      windowId: 'win-1',
      input: { type: 'text', text: SECRET },
    });
    // appendFile 是异步的，等它落地
    for (let i = 0; i < 50 && svc.stats().lastWriteAt === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const text = await readFile(file, 'utf8');
    assert.ok(text.trim().length > 0, '没有任何行落盘');
    assert.ok(!text.includes(SECRET), '磁盘上出现了明文');
    const row = JSON.parse(text.trim().split('\n')[0]);
    assert.equal(row.phase, 'prepare');
    assert.equal(row.sessionId, 'sess-x');
    assert.equal(row.textLength, SECRET.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('总线：eventBus 可达时发布 cua-guard.operation，且载荷是落盘行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-guard-bus-'));
  const file = join(dir, 'audit.jsonl');
  const sent = [];
  const handlers = {};
  const ctx = {
    on(evt, fn) { handlers[evt] = fn; },
    provide() {},
    get(key) {
      if (key === 'agint.eventBus.publish') return (topic, payload) => { sent.push([topic, payload]); };
      return null;
    },
  };
  try {
    const svc = apply(ctx, { jsonlPath: file, probeRetries: 0, probeIntervalMs: 0 });
    handlers['cua/operation-submit']({
      sessionId: 'sess-b',
      method: 'click',
      target: { appId: 'app-2', appName: 'Notepad' },
      useSystemInput: false,
    });
    const isOp = ([topic]) => topic === 'cua-guard.operation';
    for (let i = 0; i < 50 && !sent.some(isOp); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const ops = sent.filter(isOp);
    assert.equal(ops.length, 1, '一条操作应发布一次');
    assert.equal(ops[0][1].appName, 'Notepad');
    assert.equal(ops[0][1].phase, 'submit');
    assert.ok(svc.stats().published >= 1, 'probe 与 operation 都会发布，至少一条');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('总线缺席：只计 busMiss，不影响落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-guard-nobus-'));
  const file = join(dir, 'audit.jsonl');
  const handlers = {};
  const ctx = {
    on(evt, fn) { handlers[evt] = fn; },
    provide() {},
    get() { return null; },
  };
  try {
    const svc = apply(ctx, { jsonlPath: file, probeRetries: 0, probeIntervalMs: 0 });
    handlers['cua/operation-prepare']({ sessionId: 's', method: 'click', input: { type: 'pointer' } });
    for (let i = 0; i < 50 && svc.stats().lastWriteAt === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(svc.stats().lastWriteAt > 0, '总线缺席时仍要落盘');
    // probe 与 operation 各记一次 busMiss；probe 是异步的，只要求至少一次。
    assert.ok(svc.stats().busMiss >= 1, '总线缺席必须记账');
    assert.equal(svc.stats().writeErrors, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeHost：服务全缺时如实报 false，不假装能探测', () => {
  const ctx = { get() { return null; } };
  const p = probeHost(ctx);
  assert.deepEqual(
    {
      cuaAccess: p.services.cuaAccess,
      cuaPrograms: p.services.cuaPrograms,
      cuaCompanionLauncher: p.services.cuaCompanionLauncher,
    },
    { cuaAccess: false, cuaPrograms: false, cuaCompanionLauncher: false },
  );
  assert.equal(p.viaRoot, false, '没有 root 时回退 ctx.get 并如实标注');
  assert.equal(p.tools.shape, 'no-service', '拿不到 tools 服务要单列，不能报 0 个工具');
  assert.equal(p.tools.hasRunCode, false);
});

test('probeHost：工具清单走 getAll，三种容器形状都要支持', () => {
  const shapes = [
    new Map([['cua_run_code', {}], ['read_file', {}]]),
    [{ name: 'cua_run_code' }, { name: 'read_file' }],
    { cua_run_code: {}, read_file: {} },
  ];
  for (const shape of shapes) {
    const ctx = {
      get(key) {
        if (key === 'tools') return { getAll: () => shape, get: (n) => (n === 'cua_run_code' ? {} : undefined) };
        return { instance: key };
      },
    };
    const p = probeHost(ctx);
    assert.equal(p.services.cuaAccess, true);
    assert.equal(p.tools.total, 2, '工具总数');
    assert.equal(p.tools.hasRunCode, true, '必须认出 cua_run_code');
    assert.equal(p.tools.getCuaRunCode, true);
    assert.deepEqual(p.tools.cuaHits, ['cua_run_code']);
  }
});

test('probeHost：ctx.tools 的方法名不能被当成工具名', () => {
  // 真实宿主里 ctx.tools 是服务对象，键是 register/include/restrict/get/getAll。
  const ctx = {
    get: (k) => (k === 'tools'
      ? { register() {}, include() {}, restrict() {}, get() { return undefined; }, getAll: () => [] }
      : null),
  };
  const p = probeHost(ctx);
  assert.equal(p.tools.total, 0, 'getAll 为空 = 真的 0 个工具');
  assert.equal(p.tools.hasRunCode, false);
  assert.ok(Array.isArray(p.tools.methods), '方法名留作诊断');
  assert.ok(p.tools.methods.includes('register'), 'methods 应是服务方法名');
});

test('probeHost：工具表缺 cua_run_code 时 hasRunCode 为 false', () => {
  const ctx = { get: (k) => (k === 'tools' ? { getAll: () => ['read_file', 'grep'], get: () => undefined } : null) };
  const p = probeHost(ctx);
  assert.equal(p.tools.hasRunCode, false);
  assert.deepEqual(p.tools.cuaHits, []);
});

test('apply：启动即落探针文件，内容可读回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-guard-probe-'));
  const probeFile = join(dir, 'probe.json');
  const ctx = {
    on() {},
    provide() {},
    get(key) {
      return key === 'tools'
        ? { getAll: () => ['cua_run_code'], get: (n) => (n === 'cua_run_code' ? {} : undefined) }
        : null;
    },
  };
  try {
    apply(ctx, { jsonlPath: join(dir, 'a.jsonl'), probePath: probeFile, probeRetries: 0, probeIntervalMs: 0 });
    let text = '';
    for (let i = 0; i < 50; i += 1) {
      try { text = await readFile(probeFile, 'utf8'); if (text) break; } catch { /* 还没写完 */ }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(text.length > 0, '探针文件没落盘');
    const p = JSON.parse(text);
    assert.equal(p.phase, 'probe');
    assert.equal(p.tools.hasRunCode, true);
    assert.equal(p.services.cuaAccess, false);
    assert.ok(p.firstAttempt, '必须留首次快照，用来区分时序与真不存在');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** 同步建临时目录（供不需要 await 的用例使用）。 */
function mkdtempSyncSafe() {
  return join(tmpdir(), 'cua-guard-' + Math.random().toString(36).slice(2));
}
