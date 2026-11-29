import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShutdownTracer } from '../lib/index.js';

function makeHarness(options = {}) {
  const records = [];
  const listeners = [];
  const tracer = createShutdownTracer({
    write: (line) => records.push(JSON.parse(line)),
    now: () => 10,
    timestamp: () => '2026-11-24T00:00:00.000Z',
    sessionId: 'session-test',
    pid: 123,
    ...options,
  });
  tracer.attach({
    on(name, listener) {
      if (name === 'internal/plugin') listeners.push(listener);
      return () => {};
    },
  });
  return {
    records,
    emit(fiber) {
      for (const listener of listeners) listener(fiber);
    },
  };
}

function makeFiber(name, unload = async () => 'unloaded') {
  return {
    name,
    uid: 7,
    _unload: unload,
    effect(execute, label = 'anonymous') {
      const setup = execute();
      let cleanup;
      const ready = setup && typeof setup.then === 'function'
        ? Promise.resolve(setup).then((value) => { cleanup = value; })
        : null;
      if (!ready) cleanup = setup;
      return function(...args) {
        const run = () => typeof cleanup === 'function' ? cleanup.apply(this, args) : undefined;
        return ready ? ready.then(run) : run();
      };
    },
  };
}

test('wraps a disposer returned by asynchronous effect setup', async () => {
  const harness = makeHarness();
  const fiber = makeFiber('agint-rules');
  harness.emit(fiber);

  const dispose = fiber.effect(async () => async () => 'flushed', 'asyncSetup');
  assert.equal(await dispose(), 'flushed');
  assert.deepEqual(harness.records.map((row) => row.event), ['effect.start', 'effect.end']);
});

test('rethrows the same synchronous cleanup error after recording it', () => {
  const harness = makeHarness();
  const fiber = makeFiber('agint-rules');
  const failure = new Error('cleanup failed');
  harness.emit(fiber);

  const dispose = fiber.effect(() => () => { throw failure; }, 'flushAudit');
  assert.throws(() => dispose(), (error) => error === failure);
  assert.equal(harness.records[1].event, 'effect.end');
  assert.equal(harness.records[1].status, 'error');
  assert.equal(harness.records[1].error, 'cleanup failed');
});

test('rethrows the same asynchronous cleanup error after recording it', async () => {
  const harness = makeHarness();
  const fiber = makeFiber('agint-rules');
  const failure = new Error('async cleanup failed');
  harness.emit(fiber);

  const dispose = fiber.effect(() => async () => { throw failure; }, 'closeDomain');
  await assert.rejects(dispose(), (error) => error === failure);
  assert.equal(harness.records[1].event, 'effect.end');
  assert.equal(harness.records[1].status, 'error');
  assert.equal(harness.records[1].error, 'async cleanup failed');
});

test('does not instrument non-AGINT plugins', () => {
  const harness = makeHarness();
  const fiber = makeFiber('dsh-official');
  const originalEffect = fiber.effect;
  const originalUnload = fiber._unload;
  harness.emit(fiber);

  assert.equal(fiber.effect, originalEffect);
  assert.equal(fiber._unload, originalUnload);
  fiber.effect(() => () => {}, 'cleanup')();
  assert.equal(harness.records.length, 0);
});

test('continues cleanup when writing the trace fails', () => {
  const errors = [];
  const harness = makeHarness({
    write: () => { throw new Error('disk full'); },
    onError: (error) => errors.push(error),
  });
  const fiber = makeFiber('agint-rules');
  harness.emit(fiber);

  assert.equal(fiber.effect(() => () => 'flushed', 'flushAudit')(), 'flushed');
  assert.equal(errors.length, 2);
});

test('records plugin-level unload time and preserves its result', async () => {
  const times = [50, 80];
  const harness = makeHarness({ now: () => times.shift() ?? 80 });
  const fiber = makeFiber('agint-rules', async function(...args) {
    assert.equal(this, fiber);
    assert.deepEqual(args, ['reason']);
    return 'unloaded';
  });
  harness.emit(fiber);
  harness.emit(fiber);

  const pending = fiber._unload('reason');
  assert.equal(harness.records.length, 1);
  assert.equal(await pending, 'unloaded');
  assert.equal(harness.records.length, 2);
  assert.equal(harness.records[0].event, 'plugin.start');
  assert.equal(harness.records[1].event, 'plugin.end');
  assert.equal(harness.records[1].durationMs, 30);
  assert.equal(harness.records[1].status, 'ok');
});

test('instruments a fiber only once when Cordis emits it again', () => {
  const harness = makeHarness();
  const fiber = makeFiber('agint-rules');
  harness.emit(fiber);
  harness.emit(fiber);

  fiber.effect(() => () => {}, 'cleanup')();
  assert.equal(harness.records.length, 2);
  assert.deepEqual(harness.records.map((row) => row.event), ['effect.start', 'effect.end']);
});

test('records an asynchronous disposer after it settles', async () => {
  const times = [100, 125];
  const harness = makeHarness({ now: () => times.shift() ?? 125 });
  const fiber = makeFiber('agint-rules');
  harness.emit(fiber);

  const dispose = fiber.effect(() => async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return 'flushed';
  }, 'flushAudit');
  const pending = dispose();
  assert.equal(typeof pending.then, 'function');
  assert.equal(harness.records.length, 1);
  assert.equal(await pending, 'flushed');
  assert.equal(harness.records.length, 2);
  assert.equal(harness.records[1].event, 'effect.end');
  assert.equal(harness.records[1].durationMs, 25);
  assert.equal(harness.records[1].status, 'ok');
});

test('records a synchronous disposer without changing its return value', () => {
  const harness = makeHarness();
  const fiber = makeFiber('agint-rules');
  harness.emit(fiber);

  const dispose = fiber.effect(() => () => 'flushed', 'flushAudit');
  assert.equal(dispose(), 'flushed');
  assert.deepEqual(harness.records, [
    {
      timestamp: '2026-11-24T00:00:00.000Z',
      pid: 123,
      sessionId: 'session-test',
      plugin: 'agint-rules',
      fiberId: 7,
      operationId: 1,
      label: 'flushAudit',
      event: 'effect.start',
    },
    {
      timestamp: '2026-11-24T00:00:00.000Z',
      pid: 123,
      sessionId: 'session-test',
      plugin: 'agint-rules',
      fiberId: 7,
      operationId: 1,
      label: 'flushAudit',
      event: 'effect.end',
      durationMs: 0,
      status: 'ok',
    },
  ]);
});

test('does not instrument its own plugin fiber', () => {
  const harness = makeHarness();
  const fiber = makeFiber('agint-shutdown-trace');
  const originalEffect = fiber.effect;
  harness.emit(fiber);
  assert.equal(fiber.effect, originalEffect);
  assert.deepEqual(harness.records, []);
});

test('leaves fibers without Cordis internals unchanged', () => {
  const harness = makeHarness();
  const fiber = { name: 'agint-rules', uid: 8 };
  assert.doesNotThrow(() => harness.emit(fiber));
  assert.deepEqual(fiber, { name: 'agint-rules', uid: 8 });
  assert.deepEqual(harness.records, []);
});

test('mounts as a Cordis plugin and writes cleanup timing to the configured file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agint-shutdown-trace-'));
  const logFile = join(directory, 'logs', 'shutdown.jsonl');
  const listeners = [];
  try {
    const { apply } = await import('../lib/index.js');
    assert.equal(typeof apply, 'function');
    apply({
      on(event, listener) {
        if (event === 'internal/plugin') listeners.push(listener);
        return () => {};
      },
    }, { logFile, sessionId: 'mount-test' });

    const fiber = makeFiber('agint-rules');
    for (const listener of listeners) listener(fiber);
    const dispose = fiber.effect(() => () => 'closed', 'closeDomain');
    assert.equal(dispose(), 'closed');

    const rows = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(rows.map((row) => [row.event, row.plugin, row.label, row.status]), [
      ['effect.start', 'agint-rules', 'closeDomain', undefined],
      ['effect.end', 'agint-rules', 'closeDomain', 'ok'],
    ]);
    assert.equal(rows[0].sessionId, 'mount-test');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
