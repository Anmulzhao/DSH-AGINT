#!/usr/bin/env node
/**
 * agint-dream smoke test (v0.3.0-C4 zstd contract validation).
 *
 * covers three layers required by plugin-preflight:
 *   1. import: sweep.js loads cleanly, key exports present
 *   2. contract: readSessionLog reads a real zstd-compressed session file
 *   3. decoder: node:zlib multi-frame zstd decode (no CLI required); a missing
 *      file still surfaces a friendly error instead of a bare ENOENT stack.
 *
 * Exit 0 = pass. Exit non-zero = smoke FAILED.
 *
 * Run: node plugins/agint-dream/test/smoke.mjs
 */
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  readSessionLog,
  collectSessionSignals,
  extractCandidates,
  scoreCandidates,
  gateCandidates,
  renderDiary,
  runSweep,
  DEFAULTS,
  listSessionLogs,
  isZstdAvailable,
  decodeZstdFrames,
} from '../lib/sweep.js';

console.log('[smoke] module=agint-dream');

// ── 1. import ────────────────────────────────────────────────────────────
assert.equal(typeof readSessionLog, 'function', 'readSessionLog must be a function');
assert.equal(typeof collectSessionSignals, 'function', 'collectSessionSignals must be a function');
assert.equal(typeof extractCandidates, 'function', 'extractCandidates must be a function');
assert.equal(typeof scoreCandidates, 'function', 'scoreCandidates must be a function');
assert.equal(typeof gateCandidates, 'function', 'gateCandidates must be a function');
assert.equal(typeof renderDiary, 'function', 'renderDiary must be a function');
assert.equal(typeof runSweep, 'function', 'runSweep must be a function');
assert.equal(typeof listSessionLogs, 'function', 'listSessionLogs must be a function');
assert.ok(DEFAULTS && typeof DEFAULTS === 'object', 'DEFAULTS must be exported');
// 2026-09-18 recalibration: 0.75 was OpenClaw-aligned but unreachable on this
// host (no retrieval relevance / phaseBoost; observed range 0.483~0.608).
assert.equal(DEFAULTS.minScore, 0.6, 'minScore should default to 0.6 (2026-09-18 recalibration)');
assert.equal(DEFAULTS.minRecall, 3, 'minRecall should default to 3');
assert.equal(DEFAULTS.minUniqueSessions, 2, 'minUniqueSessions should default to 2');
console.log('[smoke] import ✓ (8 functions + DEFAULTS exported)');

// ── 2. contract: real zstd session read ──────────────────────────────────
// Find at least one real session.jsonl.zstd under /dsh/sessions (the AGINT
// canonical location). If none exist, fall back to a synthesized .zstd
// fixture so the smoke is deterministic and not host-state dependent.
import { execFileSync as _efs } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readdirSync, statSync } from 'node:fs';

function findRealSession() {
  const root = '/dsh/sessions';
  try {
    const workspaces = readdirSync(root);
    for (const ws of workspaces) {
      const wsDir = join(root, ws);
      try {
        const sessions = readdirSync(wsDir);
        for (const sid of sessions) {
          const candidates = [
            join(wsDir, sid, 'session.jsonl.zstd'),
            join(wsDir, sid, 'session.v3.jsonl.zstd'),
          ];
          for (const c of candidates) {
            try {
              if (statSync(c).isFile()) return c;
            } catch {}
          }
        }
      } catch {}
    }
  } catch {}
  return null;
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agint-dream-smoke-'));
  const jsonlPath = join(dir, 'session.jsonl');
  const zstdPath = join(dir, 'session.jsonl.zstd');
  const records = [
    { type: 'session', id: 'smoke-fixture-001', createdAt: Date.now() },
    { type: 'user', seq: 0, text: '我喜欢简洁的代码风格' },
    { type: 'assistant', seq: 1, text: '收到，按 OpenClaw 风格走。' },
    { type: 'tool_use', seq: 2, name: 'memory_write' },
  ];
  writeFileSync(jsonlPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  _efs('zstd', ['-q', '-f', jsonlPath, '-o', zstdPath], { stdio: 'ignore' });
  return { dir, zstdPath, records };
}

let fixtureDir = null;
let sessionPath;
const realSession = findRealSession();
if (realSession) {
  sessionPath = realSession;
  console.log(`[smoke] using real session: ${sessionPath.slice(0, 60)}...`);
} else {
  const fx = makeFixture();
  fixtureDir = fx.dir;
  sessionPath = fx.zstdPath;
  console.log(`[smoke] using synthesized fixture: ${sessionPath}`);
}

try {
  const records = await readSessionLog(sessionPath);
  assert.ok(Array.isArray(records), 'readSessionLog must return an array');
  assert.ok(records.length > 0, 'must parse at least 1 record');
  // Every parsed record should be an object with a type field
  for (const r of records.slice(0, 5)) {
    assert.equal(typeof r, 'object', 'each record must be an object');
    assert.ok(typeof r.type === 'string', `each record must have a type string (got ${JSON.stringify(r).slice(0, 80)})`);
  }
  console.log(`[smoke] readSessionLog ✓ (${records.length} records parsed)`);
} finally {
  if (fixtureDir) {
    try { rmSync(fixtureDir, { recursive: true, force: true }); } catch {}
  }
}

// ── 3. decoder: node:zlib zstd (2026-12-13) ─────────────────────────────
// 3a. builtin decoder present
assert.equal(isZstdAvailable(), true, 'isZstdAvailable() should be true when node:zlib exposes zstd');
console.log('[smoke] isZstdAvailable() === true ✓');

// 3b. node:zlib multi-frame decode (2026-12-13)
// 宿主会话日志是多帧拼接；单次 zstdDecompressSync 只解第一帧（实测 272B vs 163913B）。
// 固定样本 = 两个独立帧拼接，解出来必须是两行 JSON。
const TWO_FRAME_ZSTD = Buffer.from(
  'KLUv/SQIQQAAeyJhIjoxfQri7+zgKLUv/SQIQQAAeyJiIjoyfQoE7lfA',
  'base64',
);
assert.equal(isZstdAvailable(), true, 'node:zlib must provide zstd on Node >=22.15');
const decoded = decodeZstdFrames(TWO_FRAME_ZSTD);
assert.ok(decoded, 'decodeZstdFrames must return a buffer for a valid two-frame input');
assert.equal(decoded.toString('utf8'), '{"a":1}\n{"b":2}\n',
  'multi-frame decode must concatenate every frame, not just the first');
await assert.rejects(
  () => readSessionLog('/tmp/nonexistent-agint-dream.jsonl.zstd'),
  /zstd decode .* failed/,
  'missing session file must throw a friendly zstd decode error',
);
console.log('[smoke] zstd multi-frame decoder ✓ (node:zlib, no CLI)');
// ── 4. manifest sanity (manifest.json shell field is the 2026-09-12 fix) ──
const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
assert.ok(Array.isArray(manifest.spec.permissions.shell), 'permissions.shell must be an array (declaring zstd CLI dependency)');
assert.ok(manifest.spec.permissions.shell.includes('zstd'), 'permissions.shell must declare "zstd"');
console.log(`[smoke] manifest ✓ (permissions.shell = ${JSON.stringify(manifest.spec.permissions.shell)})`);

// ── 5. output schema ↔ return shape conformance（提案 339c0892）─────────────
// 断言文件早就在，但没有任何门禁跑它 ⇒ 新增返回字段仍可带病上线。
// check-wiring 查 I 把本文件当 smoke 入口，串在这里就等于接进部署门。
// 只核 exit code 不够：测试被清空或跳过时同样 exit 0。必须核真的跑了用例。
const conformanceFile = fileURLToPath(new URL('./output-schema-conformance.test.mjs', import.meta.url));
let conformanceOut;
try {
  conformanceOut = execFileSync(process.execPath, ['--test', conformanceFile], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (err) {
  const detail = `${err.stdout ?? ''}${err.stderr ?? ''}`.slice(-1200);
  assert.fail(`output-schema-conformance 未通过，部署门必须挡住 schema 漂移：\n${detail}`);
}
// Node 24 的 node:test 默认 reporter 是 spec，输出 `ℹ pass 3`；旧版/TTY 下才是
// TAP 的 `# pass 3`。只认 TAP 会让本守卫在 Node 24 上恒报 pass=0/fail=1（假红），
// 进而把整个 smoke 挡在部署门外 —— 两种格式都要认，断言强度不变。
const conformancePassed = Number(/(?:#|ℹ)\s*pass\s+(\d+)/.exec(conformanceOut)?.[1] ?? 0);
const conformanceFailed = Number(/(?:#|ℹ)\s*fail\s+(\d+)/.exec(conformanceOut)?.[1] ?? 1);
assert.ok(conformancePassed >= 3 && conformanceFailed === 0,
  `一致性守卫必须真跑且全绿（pass=${conformancePassed} fail=${conformanceFailed}）`);
console.log(`[smoke] output schema ↔ return shape ✓ (${conformancePassed} pass / ${conformanceFailed} fail)`);

// ── summary ──────────────────────────────────────────────────────────────
console.log('[smoke] PASS ✓');
