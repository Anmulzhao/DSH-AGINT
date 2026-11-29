import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const name = 'agint-shutdown-trace';

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function createShutdownTracer(options = {}) {
  const sessionId = options.sessionId ?? randomUUID();
  const pid = options.pid ?? process.pid;
  const now = options.now ?? (() => performance.now());
  const timestamp = options.timestamp ?? (() => new Date().toISOString());
  const logFile = options.logFile ?? join(process.env.DSH_HOME ?? process.cwd(), 'logs', 'agint-shutdown-trace.jsonl');
  const write = options.write ?? ((line) => {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, line, 'utf8');
  });
  const onError = options.onError ?? ((error) => {
    try { process.stderr.write(`[agint-shutdown-trace] ${errorMessage(error)}\n`); } catch {}
  });
  let operationId = 0;

  const record = (event, meta, status, durationMs, error) => {
    const row = {
      timestamp: timestamp(),
      pid,
      sessionId,
      plugin: meta.plugin,
      fiberId: meta.fiberId,
      operationId: meta.operationId,
      label: meta.label,
      event,
    };
    if (durationMs !== undefined) row.durationMs = durationMs;
    if (status !== undefined) row.status = status;
    if (error !== undefined) row.error = errorMessage(error);
    try { write(`${JSON.stringify(row)}\n`); } catch (writeError) { onError(writeError); }
  };

  return {
    attach(ctx) {
      const instrumented = new WeakSet();
      ctx.on('internal/plugin', (fiber) => {
        if (fiber.name === name || !fiber.name.startsWith('agint-') || instrumented.has(fiber)) return;
        instrumented.add(fiber);
        const plugin = fiber.name;
        const fiberId = fiber.uid;
        const originalUnload = fiber._unload;
        if (typeof originalUnload === 'function') {
          fiber._unload = function(...args) {
            const id = ++operationId;
            const started = now();
            record('plugin.start', { plugin, fiberId, operationId: id, label: 'plugin' });
            const finish = (status, value) => {
              record('plugin.end', { plugin, fiberId, operationId: id, label: 'plugin' }, status, now() - started);
              return value;
            };
            try {
              return Promise.resolve(originalUnload.apply(this, args)).then(
                (value) => finish('ok', value),
                (error) => {
                  record('plugin.end', { plugin, fiberId, operationId: id, label: 'plugin' }, 'error', now() - started, error);
                  throw error;
                },
              );
            } catch (error) {
              record('plugin.end', { plugin, fiberId, operationId: id, label: 'plugin' }, 'error', now() - started, error);
              throw error;
            }
          };
        }
        const wrapCleanup = (cleanup, label) => function(...disposeArgs) {
          const id = ++operationId;
          const started = now();
          record('effect.start', { plugin, fiberId, operationId: id, label });
          try {
            const result = cleanup.apply(this, disposeArgs);
            if (result && typeof result.then === 'function') {
              return Promise.resolve(result).then(
                (value) => {
                  record('effect.end', { plugin, fiberId, operationId: id, label }, 'ok', now() - started);
                  return value;
                },
                (error) => {
                  record('effect.end', { plugin, fiberId, operationId: id, label }, 'error', now() - started, error);
                  throw error;
                },
              );
            }
            record('effect.end', { plugin, fiberId, operationId: id, label }, 'ok', now() - started);
            return result;
          } catch (error) {
            record('effect.end', { plugin, fiberId, operationId: id, label }, 'error', now() - started, error);
            throw error;
          }
        };
        const wrapSetup = (setup, label) => {
          if (typeof setup === 'function') return wrapCleanup(setup, label);
          if (setup && typeof setup.then === 'function') return Promise.resolve(setup).then((value) => wrapSetup(value, label));
          return setup;
        };
        const originalEffect = fiber.effect;
        if (typeof originalEffect === 'function') {
          fiber.effect = function(execute, label = 'anonymous') {
            return originalEffect.call(this, function(...args) {
              return wrapSetup(execute.apply(this, args), label);
            }, label);
          };
        }
      });
    },
  };
}

export function apply(ctx, config = {}) {
  createShutdownTracer(config).attach(ctx);
}

export { name };
