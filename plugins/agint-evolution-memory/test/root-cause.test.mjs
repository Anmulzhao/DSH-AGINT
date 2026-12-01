/**
 * agint-evolution-memory: failure_pattern 根因分流测试（2026-12-01，提案 13f175ba）。
 *
 * 病根：执行器 `recordFailure` 把**所有**失败一律写成 category='integration'
 * 且没有根因 ⇒ agint-self-model 把「执行器环境坏」读成「integration 域做不到」。
 * 实测同一 7 天窗口里 6 条 pass 都在，域却被钉死 CANNOT / confidence=0.5。
 *
 * 修法：根因由**写入方显式填**（`addFailure({ rootCause })`），判定方只读字段。
 * 本文件钉住三件容易反复坏掉的事：
 *   ① 显式 rootCause 真的落库、查得回；
 *   ② 存量行（无 rootCause）在去重分支被补写升级 —— 不补的话修复对已积起的
 *      行永远不生效（每条环境故障在第一次写入那一刻就定型了，之后都走去重捷径）；
 *   ③ 根因词表与 agint-diagnosis 的 ROOT_CAUSE_KINDS 逐字一致（parity-pin）。
 *
 * Run: node --test plugins/agint-evolution-memory/test/root-cause.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const libIndex = join(here, '..', 'lib', 'index.js');
const schemaPath = join(here, '..', 'lib', 'schema.js');
const diagnosisSchemaPath = join(here, '..', '..', 'agint-diagnosis', 'lib', 'schema.js');

function makeCtx() {
  const tables = {};
  const consoleWarns = [];
  const services = new Map();
  const tableHandle = (name) => {
    if (!tables[name]) tables[name] = new Map();
    return {
      put: async (id, value) => { tables[name].set(id, value); return true; },
      get: (id) => tables[name].get(id) ?? null,
      delete: async (id) => { tables[name].delete(id); return true; },
      entries: () => tables[name].entries(),
      get size() { return tables[name].size; },
    };
  };
  const origWarn = console.warn;
  console.warn = (...a) => { consoleWarns.push(a.join(' ')); };
  const ctx = {
    get: (k) => services.get(k),
    provide: (k, v) => { services.set(k, v); },
    effect: (fn) => { try { fn(); } catch { /* noop */ } return () => {}; },
    logger: { warn: () => {} },
    metrics: () => {},
    tables: {},
    storageDomain: {
      open: async () => ({ table: async (name) => tableHandle(name), close: async () => {} }),
    },
    tools: { register: () => {} },
  };
  return { ctx, tables, consoleWarns, restore: () => { console.warn = origWarn; } };
}

async function svc(env) {
  const mod = await import(`file://${libIndex.replace(/\\/g, '/')}`);
  await mod.apply(env.ctx);
  const s = env.ctx.get('agint.evolution');
  assert.ok(s, 'apply 后应 provide agint.evolution');
  await new Promise((r) => setTimeout(r, 30)); // 等 domain ready
  return s;
}

const failRows = (env) => [...(env.tables['failure_pattern']?.values() ?? [])];

test('R1 显式 rootCause 落库，且 queryFailures 能读回（判定方的唯一依据）', async () => {
  const env = makeCtx();
  try {
    const s = await svc(env);
    const r = await s.addFailure({
      pattern: 'executor-env-unavailable',
      category: 'integration',
      severity: 'high',
      evidence: 'llm unavailable',
      rootCause: 'ENVIRONMENT_SHIFT',
    });
    assert.equal(r.rootCause, 'ENVIRONMENT_SHIFT');
    const rows = await s.queryFailures({ days: 7 });
    const hit = rows.find((x) => x.pattern === 'executor-env-unavailable');
    assert.ok(hit, 'queryFailures 必须能读到这一行');
    assert.equal(hit.rootCause, 'ENVIRONMENT_SHIFT', 'queryFailures 必须把 rootCause 透出来（{id, ...rec}）');
  } finally {
    env.restore();
  }
});

test('R2 不传 rootCause ⇒ 记录里没有该字段（旧记录形状照读，不能被 default 成别的值）', async () => {
  const env = makeCtx();
  try {
    const s = await svc(env);
    const r = await s.addFailure({ pattern: 'executor-run-failed', category: 'integration', severity: 'high' });
    assert.equal('rootCause' in r, false, '未提供根因时不该凭空造一个字段');
    assert.equal('rootCause' in failRows(env)[0], false);
  } finally {
    env.restore();
  }
});

test('R3 存量升级：老行（无 rootCause）被同 pattern 再次 add 时补写，不新建行', async () => {
  const env = makeCtx();
  try {
    const s = await svc(env);
    // 模拟修复前写入的历史行：有 occurrences、无 rootCause
    await s.addFailure({ pattern: 'executor-env-unavailable', category: 'integration', severity: 'high' });
    assert.equal(failRows(env).length, 1);
    assert.equal('rootCause' in failRows(env)[0], false);

    const r2 = await s.addFailure({
      pattern: 'executor-env-unavailable',
      category: 'integration',
      severity: 'high',
      rootCause: 'ENVIRONMENT_SHIFT',
    });
    assert.equal(r2._deduped, true, '同 pattern 必须走去重分支');
    assert.equal(r2.rootCause, 'ENVIRONMENT_SHIFT', '去重分支绕过 schema.parse，必须自己补写');
    assert.equal(r2.occurrences, 2);
    assert.equal(failRows(env).length, 1, '补写升级不许新建第二行');
    // 补写必须落盘，而不只是改返回值
    assert.equal(failRows(env)[0].rootCause, 'ENVIRONMENT_SHIFT');
    const rows = await s.queryFailures({ days: 7 });
    assert.equal(rows[0].rootCause, 'ENVIRONMENT_SHIFT', '补写要能被 queryFailures 读到');
  } finally {
    env.restore();
  }
});

test('R4 已有 rootCause 不被覆盖（写入方改口也不改写历史）', async () => {
  const env = makeCtx();
  try {
    const s = await svc(env);
    await s.addFailure({ pattern: 'p-fixed', rootCause: 'TOOL_GAP' });
    const r = await s.addFailure({ pattern: 'p-fixed', rootCause: 'ENVIRONMENT_SHIFT' });
    assert.equal(r.rootCause, 'TOOL_GAP', '分歧说明写入方写错了，覆盖只会静默改写历史');
  } finally {
    env.restore();
  }
});

test('R5 词表外的 rootCause 被丢弃并留 warn（脏值不落库，也不抛）', async () => {
  const env = makeCtx();
  try {
    const s = await svc(env);
    const r = await s.addFailure({ pattern: 'p-bad', rootCause: 'enviroment_shift' }); // 拼错
    assert.equal('rootCause' in r, false, '词表外值必须丢弃');
    assert.ok(
      env.consoleWarns.some((w) => w.includes('rootCause') && w.includes('enviroment_shift')),
      `应留可查的 warn，实际：${JSON.stringify(env.consoleWarns)}`,
    );
  } finally {
    env.restore();
  }
});

test('R6 词表 parity：FAILURE_ROOT_CAUSES 与 agint-diagnosis 的 ROOT_CAUSE_KINDS 逐字一致', async () => {
  const own = await import(`file://${schemaPath.replace(/\\/g, '/')}`);
  const diag = await import(`file://${diagnosisSchemaPath.replace(/\\/g, '/')}`);
  assert.deepEqual(
    [...own.FAILURE_ROOT_CAUSES],
    [...diag.ROOT_CAUSE_KINDS],
    '两处词表漂移会让「排除环境行」时灵时不灵 —— 要么同步，要么改判据',
  );
  assert.equal(own.ENV_ROOT_CAUSE, 'ENVIRONMENT_SHIFT');
  assert.ok(diag.ROOT_CAUSE_KINDS.includes(own.ENV_ROOT_CAUSE));
});
