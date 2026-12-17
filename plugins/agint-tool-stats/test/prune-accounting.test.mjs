/**
 * agint-tool-stats: prune 的 dry-run 会计口径（2026-12-16）
 *
 * 统一口径：dry-run 下 removed / freedBytes **恒 0**，「将删 / 将释放」进
 * wouldRemove / wouldFreeBytes。此前 dry-run 把候选数写进 removed ⇒ 审计里
 * 「将删」与「已删」长得一模一样（质量工程师退回项）。
 *
 * 本文件只 import lib/prune.js（纯 node:fs），不依赖 dsh/zod，任何环境都能跑。
 *
 * 运行：node --test plugins/agint-tool-stats/test/prune-accounting.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneToolStats } from '../lib/prune.js';

const DAY = 86_400_000;

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'agint-tool-stats-prune-'));
  const jsonlPath = join(dir, 'agint_tool_stats.jsonl');
  const rollupPath = join(dir, 'agint_tool_stats_rollup.jsonl');
  const now = Date.now();
  const text = [
    { ts: now - 40 * DAY, tool: 'bash', ok: true, latencyMs: 100 },
    { ts: now - 2 * DAY, tool: 'bash', ok: true, latencyMs: 10 },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n';
  await writeFile(jsonlPath, text, 'utf8');
  return { dir, jsonlPath, rollupPath, text, now };
}

test('dry-run：removed/freedBytes 恒 0，候选进 would*', async () => {
  const f = await fixture();
  try {
    const r = await pruneToolStats({
      jsonlPath: f.jsonlPath, rollupPath: f.rollupPath,
      opts: { maxAgeDays: 30, dryRun: true }, now: f.now,
    });
    assert.equal(r.dryRun, true);
    assert.equal(r.applied, false);
    assert.equal(r.removed, 0, '演练不许报「已删」');
    assert.equal(r.freedBytes, 0, '演练不许报「已释放」');
    assert.equal(r.wouldRemove, 1, '候选行数要在 wouldRemove');
    assert.equal(r.wouldFreeBytes > 0, true);
    assert.equal(r.rolled, 0, '演练没写 rollup，不许报「已聚合」');
    assert.equal(r.wouldRoll, 1, '候选 rollup 条数进 wouldRoll');
    assert.equal(await readFile(f.jsonlPath, 'utf8'), f.text, '演练不许改明细');
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('apply：removed/freedBytes 才有值，would* 归 0', async () => {
  const f = await fixture();
  try {
    const r = await pruneToolStats({
      jsonlPath: f.jsonlPath, rollupPath: f.rollupPath,
      opts: { maxAgeDays: 30, dryRun: false }, now: f.now,
    });
    assert.equal(r.removed, 1);
    assert.equal(r.wouldRemove, 0);
    assert.equal(r.wouldFreeBytes, 0);
    assert.equal(r.freedBytes > 0, true);
    assert.equal(r.rolled, 1, 'apply 才报已聚合');
    assert.equal(r.wouldRoll, 0);
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});
