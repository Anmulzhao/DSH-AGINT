/**
 * agint-cron: 存储回收（storage-prune）回归
 *
 * 背景（2026-12-16）：`runStoragePrune()` 此前**全仓零调用点** —— 30 条 cron job
 * 无一负责回收，各域自带保留期全部「策略存在、永不执行」。本测试锁死接线后的契约：
 *
 *   1. dry-run 必须真的不删（默认档就是 dry-run，无人值守任务不允许默认删除）；
 *   2. apply 必须真的删，且 .bak 先归档再删、每个域保留 1 份回滚点；
 *   3. 每个域 prune 收到的 dryRun 与本次运行一致（不能出现「外层演练、内层真删」）；
 *   4. 审计日志有界（每周一行，不许成为新的膨胀源）。
 *
 * 运行：node --test plugins/agint-cron/test/storage-prune.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runStoragePrune, appendPruneAudit, hasApplyOnceMarker, clearApplyOnceMarker,
  applyBackupArchive, applyTmpCleanup,
  PRUNE_AUDIT_MAX_LINES, APPLY_ONCE_MARKER, TMP_MAX_AGE_HOURS,
} from '../lib/storage-prune.js';

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agint-storage-prune-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 三个备份 + 两个孤儿 tmp（mtime 早于 24 小时） */
function seedStorage(root) {
  writeFileSync(join(root, 'agint_a.json'), '{"tables":{}}\n');
  for (const stamp of ['20260101-000000', '20260102-000000', '20260103-000000']) {
    writeFileSync(join(root, `agint_a.json.bak-${stamp}`), `old-${stamp}`);
  }
  for (const name of ['.agint_a.json.tmp', '.agint_b.json.tmp']) {
    const path = join(root, name);
    writeFileSync(path, 'partial');
    const old = new Date(Date.now() - 48 * 3600_000);
    utimesSync(path, old, old);
  }
}

/** 假服务：记录调用参数，返回固定形状 */
function fakeServices() {
  const calls = [];
  const make = (name, result) => async (opts) => {
    calls.push({ name, opts });
    return typeof result === 'function' ? result(opts) : result;
  };
  return {
    calls,
    services: {
      'agint.trajectory.prune': make('trajectory', (o) => ({ removed: o.dryRun ? 0 : 3, dryRun: o.dryRun })),
      'agint.eventBus.prune': make('eventBus', (o) => ({ removed: o.dryRun ? 0 : 5, dryRun: o.dryRun })),
      'agint.metrics.prune': make('metrics', (o) => ({ removed: o.dryRun ? 0 : 7, dryRun: o.dryRun })),
      'agint.toolStats.prune': make('toolStats', (o) => ({ removed: o.dryRun ? 0 : 9, dryRun: o.dryRun })),
    },
  };
}

test('默认 dry-run：文件一个都不删，各域 prune 收到 dryRun=true', async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, 'storages');
    mkdirSync(root);
    seedStorage(root);
    const before = readdirSync(root).sort();
    const { services, calls } = fakeServices();

    const result = await runStoragePrune({ services, storageRoot: root });

    assert.equal(result.dryRun, true, '未显式传 dryRun 时必须走演练');
    assert.deepEqual(readdirSync(root).sort(), before, 'dry-run 不许删任何文件');
    // 会计口径：演练档不许把「将归档 / 将释放」写成「已归档 / 已释放」
    assert.deepEqual(result.files.backups.archived, [], 'dry-run 未归档任何文件');
    assert.equal(result.files.backups.wouldArchive.length, 2, '候选归档数要能读出来');
    assert.equal(result.totalFreedBytes, 0, 'dry-run 已释放字节恒 0');
    assert.ok(result.wouldFreedBytes > 0, '预计释放字节要能读出来');
    assert.equal(calls.length, 4, '四个可用的域 prune 都该被调用');
    for (const c of calls) assert.equal(c.opts.dryRun, true, `${c.name} 必须收到 dryRun=true`);
    for (const s of result.steps.filter((x) => x.step !== 'skillAutocreate')) {
      assert.equal(s.status, 'ok');
    }
  });
});

test('apply（dryRun=false）：.bak 归档后删、每域留 1 份、孤儿 tmp 被删', async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, 'storages');
    const backupDir = join(dir, '.agint-backups');
    mkdirSync(root);
    seedStorage(root)
    const { services } = fakeServices();

    const result = await runStoragePrune({ services, storageRoot: root, dryRun: false, backupDir });

    // .bak：最近一份保留，其余 2 份进归档并删除
    const left = readdirSync(root).filter((n) => n.includes('.bak-')).sort();
    assert.deepEqual(left, ['agint_a.json.bak-20260103-000000'], '每域只留最近 1 份回滚点');
    assert.equal(result.files.backups.archived.length, 2);
    assert.equal(result.files.backups.deleted.length, 2);
    assert.deepEqual(result.files.backups.keepMissing, [], 'keep 自检必须通过');
    assert.ok(existsSync(result.files.backups.archivePath), '归档文件必须落盘');
    assert.ok(result.files.backups.archivePath.startsWith(backupDir));

    // 孤儿 tmp：两个都删
    assert.deepEqual(readdirSync(root).filter((n) => n.startsWith('.') && n.endsWith('.tmp')), []);
    assert.equal(result.files.tmp.deleted.length, 2);

    // 域 prune 也真跑
    for (const s of result.steps.filter((x) => x.step !== 'skillAutocreate')) {
      assert.equal(s.status, 'ok');
      assert.ok(s.removed > 0, `${s.step} 在 apply 档应报真删条数`);
    }
  });
});

test('会计口径：删失败的文件不计入已释放字节，并记进 deleteFailed', async () => {
  await withTempDir(async (dir) => {
    const liveBak = join(dir, 'agint_a.json.bak-20260101-000000');
    writeFileSync(liveBak, 'x'.repeat(100));

    const out = applyBackupArchive([{
      base: 'agint_a.json',
      keep: [],
      archive: [
        { name: 'agint_a.json.bak-20260101-000000', path: liveBak, bytes: 100, mtime: Date.now() },
      ],
    }], { backupDir: join(dir, 'bk'), dryRun: false });

    assert.equal(out.deleted.length, 1);
    assert.equal(out.deleteFailed.length, 0);
    assert.equal(out.bytes, 100, '已释放字节只算真正删掉的那份');
    assert.deepEqual(out.archived, ['agint_a.json.bak-20260101-000000'], 'archived = 实际入包名单');

    const liveTmp = join(dir, '.agint_a.json.tmp');
    writeFileSync(liveTmp, 'seven');
    const tmp = applyTmpCleanup([
      { name: '.agint_a.json.tmp', path: liveTmp, bytes: 5 },
      { name: '.agint_b.json.tmp', path: join(dir, '.agint_b.json.tmp'), bytes: 500 },
    ], { dryRun: false });

    assert.equal(tmp.deleted.length, 1);
    assert.equal(tmp.bytes, 5, '孤儿 tmp 同口径：只算真删的');
    assert.equal(tmp.deleteFailed.length, 1);
  });
});

test('读不到的文件不进归档、也不许删（没有备份的永久删除）', async () => {
  await withTempDir(async (dir) => {
    const goodBak = join(dir, 'agint_a.json.bak-20260101-000000');
    writeFileSync(goodBak, 'ok');
    // 用目录制造「存在但读不出内容」：readFileSync 抛 EISDIR
    const unreadable = join(dir, 'agint_a.json.bak-20251231-000000');
    mkdirSync(unreadable);

    const out = applyBackupArchive([{
      base: 'agint_a.json',
      keep: [],
      archive: [
        { name: 'agint_a.json.bak-20260101-000000', path: goodBak, bytes: 2, mtime: Date.now() },
        { name: 'agint_a.json.bak-20251231-000000', path: unreadable, bytes: 999, mtime: Date.now() },
      ],
    }], { backupDir: join(dir, 'bk'), dryRun: false });

    assert.deepEqual(out.archived, ['agint_a.json.bak-20260101-000000'], 'archived 只列真正入包的');
    assert.equal(out.archiveSkipped.length, 1, '读失败必须留痕');
    assert.equal(out.archiveSkipped[0].name, 'agint_a.json.bak-20251231-000000');
    assert.ok(existsSync(unreadable), '未入包的文件必须原地保留');
    assert.equal(out.deleted.length, 1);
    assert.equal(out.bytes, 2, '只算真删的那份');
    assert.equal(out.plannedBytes, 1001, '计划字节仍要能对照');
  });
});

test('全部读不到 ⇒ 不落空归档、一个都不删', async () => {
  await withTempDir(async (dir) => {
    const a = join(dir, 'x.bak-20260101-000000');
    const b = join(dir, 'x.bak-20260102-000000');
    mkdirSync(a);
    mkdirSync(b);
    const out = applyBackupArchive([{
      base: 'x',
      keep: [],
      archive: [
        { name: 'x.bak-20260101-000000', path: a, bytes: 10, mtime: Date.now() },
        { name: 'x.bak-20260102-000000', path: b, bytes: 20, mtime: Date.now() },
      ],
    }], { backupDir: join(dir, 'bk'), dryRun: false });

    assert.equal(out.archivePath, null, '没有内容入包就不许落归档文件');
    assert.deepEqual(out.deleted, []);
    assert.equal(out.bytes, 0);
    assert.ok(existsSync(a) && existsSync(b));
  });
});

test('tmpMaxAgeHours 透传到执行与报告（不许写死常量）', async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, 'storages');
    mkdirSync(root);
    seedStorage(root);
    const result = await runStoragePrune({ services: {}, storageRoot: root, tmpMaxAgeHours: 48 });
    assert.equal(result.files.tmp.maxAgeHours, 48, '报告口径必须等于实际生效的窗口');
    assert.notEqual(result.files.tmp.maxAgeHours, TMP_MAX_AGE_HOURS);
  });
});

test('缺席的 prune 能力记 skipped（带原因），不报错中断', async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, 'storages');
    mkdirSync(root);
    const result = await runStoragePrune({ services: {}, storageRoot: root });
    const byStep = Object.fromEntries(result.steps.map((s) => [s.step, s]));
    assert.equal(byStep.trajectory.status, 'skipped');
    assert.match(byStep.trajectory.reason, /not available|设计稿/);
    assert.equal(byStep.skillAutocreate.status, 'skipped');
    assert.match(byStep.skillAutocreate.reason, /curator/, 'skillAutocreate 必须说清为什么跳过（设计稿 §4.2）');
  });
});

test('审计日志：每次运行一行，且超过上限时只保留最近 N 行', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'agint_storage_prune_audit.jsonl');
    for (let i = 0; i < PRUNE_AUDIT_MAX_LINES + 3; i += 1) {
      appendPruneAudit(path, { run: i });
    }
    const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim());
    assert.equal(lines.length, PRUNE_AUDIT_MAX_LINES, '审计文件必须有界');
    assert.deepEqual(JSON.parse(lines.at(-1)), { run: PRUNE_AUDIT_MAX_LINES + 2 }, '保留的是最近的行');
    assert.ok(!readFileSync(path, 'utf8').includes('"run":0'), '最旧的行应被截掉');
  });
});

test('一次性 apply 标记：存在即真删，清标记后回到 dry-run', async () => {
  await withTempDir(async (dir) => {
    const marker = join(dir, APPLY_ONCE_MARKER);
    assert.equal(hasApplyOnceMarker(marker), false);
    writeFileSync(marker, '');
    assert.equal(hasApplyOnceMarker(marker), true);
    assert.equal(clearApplyOnceMarker(marker), true);
    assert.equal(hasApplyOnceMarker(marker), false, '清掉后必须回到演练档');
    assert.equal(clearApplyOnceMarker(marker), false, '重复清不报错');
  });
});
