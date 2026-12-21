/**
 * agint-cron: 存储治理两条 job 的行为回归（2026-12-16）
 *
 * 为什么必须测 job 而不是只测库函数：`runStoragePrune()` 之前就是「库函数写得好、
 * 没有任何调用点」。本测试直接调 `defaultJobs` 里的 action —— 一旦有人把 job 从
 * 列表里删掉、或把默认 dry-run 改反，这里会红。
 *
 * 覆盖：
 *   1. 两条 job 在册，排期与设计一致；
 *   2. storage-prune 默认演练（不删文件）+ 落审计 + 写指标 + 发事件；
 *   3. 一次性 apply 标记 ⇒ 真删，且跑完自动清标记（回到演练）；
 *   4. storage-guard 只读：扫描/快照/指标/缺口，不动任何文件。
 *
 * 运行：node --test plugins/agint-cron/test/storage-jobs.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultJobs } from '../lib/jobs.js';
import { APPLY_ONCE_MARKER, PRUNE_AUDIT_FILENAME } from '../lib/storage-prune.js';

const job = (id) => defaultJobs.find((j) => j.id === id);

async function withDshHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agint-storage-jobs-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedStorages(home) {
  const root = join(home, 'storages');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'agint_trajectory.json'), '{"tables":{}}\n');
  for (const stamp of ['20260101-000000', '20260102-000000']) {
    writeFileSync(join(root, `agint_trajectory.json.bak-${stamp}`), `bak-${stamp}`);
  }
  const tmp = join(root, '.agint_x.json.tmp');
  writeFileSync(tmp, 'partial');
  const old = new Date(Date.now() - 48 * 3600_000);
  utimesSync(tmp, old, old);
  return root;
}

function fakeMetrics() {
  const rows = [];
  return {
    rows,
    async record(input) {
      const list = Array.isArray(input) ? input : [input];
      rows.push(...list);
      return { count: list.length, skipped: 0, written: list };
    },
  };
}

function pruneServices(metrics) {
  const calls = [];
  const published = [];
  const step = (name, result) => async (opts) => { calls.push({ name, opts }); return result(opts); };
  return {
    calls,
    published,
    'agint.metrics': metrics,
    'agint.trajectory.prune': step('trajectory', (o) => ({ removed: o.dryRun ? 0 : 4, dryRun: o.dryRun })),
    'agint.eventBus.prune': step('eventBus', (o) => ({ removed: o.dryRun ? 0 : 6, dryRun: o.dryRun })),
    'agint.metrics.prune': step('metrics', (o) => ({ removed: o.dryRun ? 0 : 8, dryRun: o.dryRun })),
    'agint.toolStats.prune': step('toolStats', (o) => ({ removed: o.dryRun ? 0 : 2, dryRun: o.dryRun })),
    'agint.eventBus.publish': async (env) => { published.push(env); return { envelopeId: 'e' }; },
  };
}

test('两条存储治理 job 在册，排期符合注释', () => {
  assert.equal(job('storage-prune-weekly')?.schedule, '0 7 * * 0');
  assert.equal(job('storage-guard-daily')?.schedule, '30 12 * * *');
});

test('Config.parse 保留 storagePrune / storageGuard（zod 会 strip 未声明键）', async (ctx) => {
  // 根因回归（2026-12-16）：schema 漏声明时，patch.yml 里写 dryRun:false 也会被
  // zod strip ⇒ `cfg.dryRun !== false` 恒成立 ⇒ 回收永远停在演练档，且无任何报错。
  let Config;
  try {
    ({ Config } = await import('../lib/index.js'));
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    // 本沙箱没有 zod ⇒ 明确跳过（不伪装成通过）；有运行时的机器上会真实执行。
    return ctx.skip(`依赖缺失（${error.message.split('\n')[0]}）`);
  }
  const parsed = Config.parse({
    storagePrune: { dryRun: false, tmpMaxAgeHours: 48, backupDir: '/tmp/bk' },
    storageGuard: { storageRoot: '/tmp/st', snapshotPath: '/tmp/snap.json' },
  });
  assert.equal(parsed.storagePrune.dryRun, false, 'dryRun 必须活到 job 里');
  assert.equal(parsed.storagePrune.tmpMaxAgeHours, 48);
  assert.equal(parsed.storageGuard.storageRoot, '/tmp/st');
  assert.equal(parsed.storageGuard.snapshotPath, '/tmp/snap.json');
  // 未配置时保持 nullish：job 走「默认 dry-run = true」的安全档
  assert.equal(Config.parse({}).storagePrune ?? null, null);
});

test('storage-prune 默认演练：不删文件，但落审计 + 写指标 + 发事件', async () => {
  await withDshHome(async (home) => {
    const root = seedStorages(home);
    const before = readdirSync(root).sort();
    const metrics = fakeMetrics();
    const services = pruneServices(metrics);

    const out = await job('storage-prune-weekly').action(services);

    assert.equal(out.dryRun, true, '默认必须是演练');
    assert.deepEqual(readdirSync(root).sort(), before, '演练不许删文件');
    assert.equal(out.archivedBackups, 0, '演练档不许把「将归档」写成「已归档」');
    assert.equal(out.wouldArchiveBackups, 1, '两个 .bak 保留 1 份 ⇒ 1 份候选归档');
    assert.equal(out.totalFreedBytes, 0, '演练档已释放字节恒 0');
    assert.ok(out.wouldFreedBytes > 0);
    assert.ok(existsSync(join(home, PRUNE_AUDIT_FILENAME)), '每次运行都要留审计行');
    const audit = JSON.parse(readFileSync(join(home, PRUNE_AUDIT_FILENAME), 'utf8').trim().split('\n').at(-1));
    assert.equal(audit.dryRun, true);
    assert.ok(metrics.rows.some((r) => r.key === 'storage.prune.freedBytes'), '指标必须落');
    assert.equal(out.metricsRecorded > 0, true);
    assert.ok(services.published.some((e) => e.topic === 'storage.prune.ran'));
  });
});

test('一次性 apply 标记：真删 + 清标记（回到演练）', async () => {
  await withDshHome(async (home) => {
    const root = seedStorages(home);
    writeFileSync(join(home, APPLY_ONCE_MARKER), '');

    const out = await job('storage-prune-weekly').action(pruneServices(fakeMetrics()));

    assert.equal(out.dryRun, false);
    assert.equal(out.applyOnce, true);
    assert.deepEqual(readdirSync(root).filter((n) => n.includes('.bak-')), ['agint_trajectory.json.bak-20260102-000000']);
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith('.tmp')), []);
    assert.equal(existsSync(join(home, APPLY_ONCE_MARKER)), false, '跑完必须清标记，否则会长期真删');
    // 下一轮回到默认演练
    const again = await job('storage-prune-weekly').action(pruneServices(fakeMetrics()));
    assert.equal(again.dryRun, true);
  });
});

test('指标写失败不把回收判失败：进 warnings，errors 保持空', async () => {
  await withDshHome(async (home) => {
    seedStorages(home);
    const services = pruneServices({ async record() { throw new Error('metric store down'); } });

    const out = await job('storage-prune-weekly').action(services);

    assert.deepEqual(out.errors, [], '旁路失败不许冒充回收失败');
    assert.ok(out.warnings.some((w) => w.startsWith('metrics:')), '失败原因必须留痕');
    assert.equal(out.dryRun, true);
    assert.equal(out.metricsRecorded, 0);
  });
});

test('tmpMaxAgeHours 配置进 summary（审计不许谎称 24h）', async () => {
  await withDshHome(async (home) => {
    seedStorages(home);
    const services = pruneServices(fakeMetrics());
    services['agint.storagePrune'] = { tmpMaxAgeHours: 48 };

    const out = await job('storage-prune-weekly').action(services);

    assert.equal(out.tmpMaxAgeHours, 48);
    const audit = JSON.parse(readFileSync(join(home, PRUNE_AUDIT_FILENAME), 'utf8').trim().split('\n').at(-1));
    assert.equal(audit.tmpMaxAgeHours, 48, '审计记录必须写实际生效的窗口');
  });
});

test('storage-guard 只读：落快照 + 写指标 + 报缺口，不改任何文件', async () => {
  await withDshHome(async (home) => {
    const root = seedStorages(home);
    writeFileSync(join(root, 'agint_turn_usage.jsonl'), '{"a":1}\n');
    const before = readdirSync(root).sort();
    const metrics = fakeMetrics();
    const memory = {
      async list() {
        return [
          { type: 'lesson', content: '同一句' },
          { type: 'lesson', content: '同一句' },
          { type: 'decision', content: '另一句' },
        ];
      },
    };

    const out = await job('storage-guard-daily').action({ 'agint.metrics': metrics, 'agint.memory': memory });

    assert.deepEqual(readdirSync(root).sort(), before, '度量任务不许动存储文件');
    assert.equal(out.snapshotSaved, true);
    assert.ok(existsSync(join(home, 'agint_storage_guard.json')), '快照要落在 $DSH_HOME');
    assert.ok(metrics.rows.some((r) => r.key === 'storage.retention.gaps'));
    assert.ok(metrics.rows.some((r) => r.key === 'storage.memory.duplicateGroups'));
    assert.equal(out.duplicateGroups, 1, '同 type + 同 content 算一组重复');
    assert.ok(out.gaps.some((g) => g.name === 'agint_turn_usage'), '无保留期的 JSONL 必须进缺口清单');
  });
});
