/**
 * 事件错误归属（err-scope）的回归测试。
 *
 * 背景：cordis 4.2 起，同步 emit 会跑完所有监听器再抛 AggregateError。
 * 监听器抛错不再是"只影响自己"，而是回到宿主的调用方（写路径、agent 创建、
 * 工具结果投递）。所以 AGINT 的每个接线点必须自己决定错误的归属。
 *
 * 本文件锁三件事：
 *   ① 负向对照：不兜底的监听器确实会让 emit 抛 AggregateError（证明判据是活的）；
 *   ② gate.js：restrict / dispose 抛错时，agent/created 与 agent/disposed 不向上抛；
 *   ③ 静态审计：仓库里每个 ctx.on / ctx.emitEvent 接线点都有本地兜底；
 *      waterfall 接线点还必须把 `return next()` 放在 try 之外（链不能断）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installToolGate } from '../lib/gate.js';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const PLUGINS = join(REPO, 'plugins');

/** cordis 4.2 的同步 emit 语义：跑完全部监听器，再把错误聚合成 AggregateError。 */
function cordis42Emit(handlers, event, payload) {
  const errors = [];
  for (const fn of handlers.get(event) ?? []) {
    try {
      fn(payload);
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, `emit ${event} failed`);
}

function fakeCtx() {
  const handlers = new Map();
  return {
    handlers,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
  };
}

function throwingAgent() {
  return {
    id: 'a1',
    ctx: {
      tools: {
        getAll: () => [{ name: 'abtest_start', description: 'x', parameters: {} }],
        restrict: () => { throw new Error('restrict boom'); },
      },
    },
  };
}

test('负向对照：不兜底的监听器会让 emit 抛 AggregateError（判据是活的）', () => {
  const handlers = new Map([['x', [() => { throw new Error('boom'); }]]]);
  assert.throws(
    () => cordis42Emit(handlers, 'x', {}),
    (err) => err instanceof AggregateError && err.errors.length === 1,
  );
});

test('gate.js：restrict 抛错时 agent/created 不向上抛', () => {
  const ctx = fakeCtx();
  const logs = [];
  installToolGate(ctx, { enabled: true, dryRun: false, log: (m) => logs.push(m) });

  assert.doesNotThrow(() => cordis42Emit(ctx.handlers, 'agent/created', { agent: throwingAgent() }));
  assert.ok(logs.some((m) => m.includes('attach 失败')), `日志应留下失败痕迹，实际: ${logs.join(' | ')}`);
});

test('gate.js：dispose 抛错时 agent/disposed 不向上抛', () => {
  const ctx = fakeCtx();
  const logs = [];
  installToolGate(ctx, { enabled: true, dryRun: false, log: (m) => logs.push(m) });

  // 先让一个不抛的 agent 进来，把 disposer 存进 masks，再替换成会抛的。
  const okAgent = {
    id: 'a2',
    ctx: { tools: { getAll: () => [], restrict: () => () => { throw new Error('dispose boom'); } } },
  };
  cordis42Emit(ctx.handlers, 'agent/created', { agent: okAgent });
  assert.doesNotThrow(() => cordis42Emit(ctx.handlers, 'agent/disposed', { agent: okAgent }));
  assert.ok(logs.some((m) => m.includes('dispose 失败')), `日志应留下失败痕迹，实际: ${logs.join(' | ')}`);
});

// ── 静态审计 ────────────────────────────────────────────────────────────

function listLibFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === 'test' || e.startsWith('.')) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...listLibFiles(p));
    else if (e.endsWith('.js')) out.push(p);
  }
  return out;
}

const WIRE_RE = /ctx\.on\(\s*['"`]([^'"`]+)['"`]|ctx\.emitEvent\?\.?\(\s*['"]([^'"]+)['"]/;
const WATERFALL = new Set(['agent/pre-step', 'tools/pre-execute', 'tools/post-execute']);

function hasGuard(lines, idx) {
  for (let i = Math.max(0, idx - 4); i < idx; i++) {
    if (/\btry\s*\{/.test(lines[i])) return true;
  }
  for (let i = idx; i < Math.min(idx + 30, lines.length); i++) {
    if (i > idx && WIRE_RE.test(lines[i])) break;
    if (/\btry\s*\{/.test(lines[i])) return true;
  }
  const ref = lines[idx].match(/ctx\.on\([^,]+,\s*([A-Za-z_$][\w$]*)\s*[,)]/);
  if (ref) {
    const def = lines.findIndex((l) => new RegExp(`\\b${ref[1]}\\s*=\\s*(async\\s*)?\\(`).test(l));
    if (def >= 0) {
      for (let i = def; i < Math.min(def + 25, lines.length); i++) {
        if (/\btry\s*\{/.test(lines[i])) return true;
      }
    }
  }
  return false;
}

/**
 * waterfall 接线点：必须存在一条「抛错也能交回控制流」的出口。
 * 判据：
 *   · try 块里没有 `return next()` ⇒ 正常出口在 try 外，只要窗口里有 next() 即可；
 *   · try 块里有 `return next()` ⇒ catch 必须也能 return，否则 try 内抛错就断链。
 */
function nextOutsideTry(lines, idx) {
  const window = lines.slice(idx, Math.min(idx + 40, lines.length));
  const tryIdx = window.findIndex((l) => /\btry\s*\{/.test(l));
  if (tryIdx < 0) return window.some((l) => /return\s+next\(\)/.test(l));

  const catchIdx = window.findIndex((l, i) => i > tryIdx && /\}\s*catch/.test(l));
  const inTry = window.slice(tryIdx + 1, catchIdx < 0 ? window.length : catchIdx);
  const inCatch = catchIdx < 0 ? [] : window.slice(catchIdx + 1, catchIdx + 6);

  if (!inTry.some((l) => /return\s+next\(\)/.test(l))) {
    return window.some((l) => /return\s+next\(\)/.test(l));
  }
  return inCatch.some((l) => /\breturn\b/.test(l));
}

test('负向对照：静态审计对坏形态必须报红（判据不是空壳）', () => {
  const bare = ["ctx.on('session/created', (s) => {", '  doWork(s);', '});'];
  assert.equal(hasGuard(bare, 0), false, '裸监听器必须被判为未兜底');

  const guarded = ["ctx.on('session/created', (s) => {", '  try { doWork(s); } catch { /* 吞 */ }', '});'];
  assert.equal(hasGuard(guarded, 0), true, '带 try 的监听器必须判为已兜底');

  const brokenWaterfall = [
    "ctx.on('tools/pre-execute', async (exec, next) => {",
    '  try {',
    '    await check(exec);',
    '    return next();',      // ← 出口在 try 内
    '  } catch (err) {',
    '    log(err);',           // ← catch 吞了但不交回控制流 ⇒ 断链
    '  }',
    '});',
  ];
  assert.equal(nextOutsideTry(brokenWaterfall, 0), false, 'try 内出口 + catch 不返回 必须判为断链');

  const safeWaterfall = [
    "ctx.on('tools/pre-execute', async (exec, next) => {",
    '  try {',
    '    await check(exec);',
    '    return next();',
    '  } catch {',
    '    return next();',      // ← catch 也交回控制流
    '  }',
    '});',
  ];
  assert.equal(nextOutsideTry(safeWaterfall, 0), true, 'try 内出口 + catch 返回 必须判为安全');

  const goodWaterfall = [
    "ctx.on('tools/pre-execute', async (exec, next) => {",
    '  try {',
    '    await check(exec);',
    '  } catch { /* 放行 */ }',
    '  return next();',
    '});',
  ];
  assert.equal(nextOutsideTry(goodWaterfall, 0), true, 'return next() 在 try 外必须判为安全');
});

test('静态审计：每个事件接线点都有本地兜底，waterfall 不断链', () => {
  const problems = [];
  let total = 0;
  for (const file of listLibFiles(PLUGINS)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return;
      const m = line.match(WIRE_RE);
      if (!m) return;
      total += 1;
      const event = m[1] ?? m[2];
      const where = `${file.replace(REPO + '\\', '').replace(/\\/g, '/')}:${i + 1} ${event}`;
      if (!hasGuard(lines, i)) problems.push(`未兜底 ${where}`);
      else if (WATERFALL.has(event) && !nextOutsideTry(lines, i)) {
        problems.push(`waterfall 可能断链（return next() 不在 try 之外） ${where}`);
      }
    });
  }
  assert.ok(total >= 20, `接线点计数异常（${total}），审计可能没扫到文件`);
  assert.deepEqual(problems, [], `共 ${total} 个接线点`);
});
