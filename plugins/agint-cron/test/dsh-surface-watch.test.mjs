// dsh-surface-watch job 的行为门禁（2026-12-21）。
//
// 只测映射语义，不测 dsh-surface 本体（那个有 bin/dsh-surface.test.mjs 自己的门禁）：
//   exit 3（换版本）⇒ 返回 needsTakeover，不抛 —— 信号不是故障；
//   exit 1（能力面漂移 / 完整性不符）⇒ 抛；
//   exit 2（本机无 dsh）⇒ 记 skipped，不抛也不计成功；
//   未配 repoRoot ⇒ 抛（K134：别静默 skip 成「核过了」）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultJobs } from '../lib/jobs.js';

const job = defaultJobs.find((j) => j.id === 'dsh-surface-watch');

function fakeRepo(payload) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-surface-watch-'));
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(
    join(root, 'bin', 'dsh-surface.mjs'),
    `process.stdout.write(${JSON.stringify(JSON.stringify(payload))});\n`,
    'utf8',
  );
  return root;
}

const run = (repoRoot) => job.action({ 'agint.repoRoot': repoRoot });

test('job 存在、排期 daily 07:15、id 唯一', () => {
  assert.ok(job, 'dsh-surface-watch 必须登记在 defaultJobs');
  assert.equal(job.schedule, '15 7 * * *');
  assert.equal(defaultJobs.filter((j) => j.id === 'dsh-surface-watch').length, 1);
});

test('未配 repoRoot ⇒ 抛（不静默 skip）', async () => {
  await assert.rejects(() => job.action({}), /未配置 agint\.repoRoot/);
});

test('exit 3 换版本 ⇒ 返回 needsTakeover，不抛', async () => {
  const root = fakeRepo({
    exit: 3,
    queried: true,
    host: { version: '0.3.0-rc.9' },
    upgrade: { hostChanged: true, surfaceChanged: false, packageChanged: false },
  });
  try {
    const r = await run(root);
    assert.equal(r.exit, 3);
    assert.equal(r.needsTakeover, true);
    assert.equal(r.hostVersion, '0.3.0-rc.9');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exit 0 ⇒ 原样返回计数', async () => {
  const root = fakeRepo({
    exit: 0,
    queried: true,
    host: { version: '0.3.0-rc.4' },
    upgrade: { hostChanged: false, surfaceChanged: false, packageChanged: false },
    counts: { services: 139, events: 113, types: 1716, inheritedCtx: 0, packages: 394 },
  });
  try {
    const r = await run(root);
    assert.equal(r.exit, 0);
    assert.equal(r.counts.services, 139);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exit 1 能力面漂移 ⇒ 抛', async () => {
  const root = fakeRepo({
    exit: 1,
    exitText: 'drift',
    queried: true,
    host: { version: '0.3.0-rc.4' },
    integrity: { ok: true },
    upgrade: { hostChanged: false, surfaceChanged: true, packageChanged: false },
  });
  try {
    await assert.rejects(() => run(root), /能力面判定 exit=1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exit 2 本机无 dsh ⇒ 记 skipped，不抛', async () => {
  const root = fakeRepo({ exit: 2, queried: false, host: { version: null }, error: { message: 'no host' } });
  try {
    const r = await run(root);
    assert.equal(r.exit, 2);
    assert.equal(r.skipped, 'no-host');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
