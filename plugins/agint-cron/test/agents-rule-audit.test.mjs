// plugins/agint-cron/test/agents-rule-audit.test.mjs —— job 接线与去重语义
//
// 判定逻辑本身的精度由 test/agents-rule-audit.test.mjs 覆盖（用 bin 入口，测同一实现）。
// **本文件只钉住这个 job 特有的四件事** —— 它们都不是「算得对不对」，而是接线错法：
//   ① job 必须真注册进 defaultJobs，且排期落在没人的分钟（排期门禁之外再钉一次语义）；
//   ② repoRoot 缺失必须**抛错**而不是 soft-skip（静默 skip = 看起来在跑、其实一次没核过）；
//   ③ addFailure 收到的是 block/warn，且 pattern 前缀固定（否则每次新建行污染能力图谱）；
//   ④ 审计本身只读：跑完 AGENTS.md 字节不变（一个每天跑的东西绝不能改被它体检的文件）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultJobs } from '../lib/jobs.js';
import { runAgentsRuleAudit, summarizeAudit } from '../lib/agents-rule-audit.js';
import { apply as applyCron } from '../lib/index.js';

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ara-job-'));
  mkdirSync(join(root, 'plugins/agint-cron/lib'), { recursive: true });
  mkdirSync(join(root, 'presets/agint/skills/good-skill'), { recursive: true });
  writeFileSync(join(root, 'presets/agint/skills/good-skill/SKILL.md'), '# ok\n');
  writeFileSync(join(root, 'plugins/agint-cron/lib/jobs.js'), "const jobs = [{ id: 'evolve-review' }];\n");
  writeFileSync(join(root, 'AGENTS.md'), [
    '- 失效引用 `docs/gone.md`',
    '- 每日 07:30 cron `evolve_review`',
    '',
  ].join('\n'));
  return root;
}

/** 记录调用并模拟 evolution-memory 的去重返回 */
function fakeEvolution({ dedupe = false, fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async addFailure(arg) {
      calls.push(arg);
      if (fail) throw new Error('boom');
      return dedupe ? { _deduped: true } : { id: 'x' };
    },
  };
}

const job = defaultJobs.find((j) => j.id === 'agents-rule-audit');

test('job 已注册：id 唯一、daily 12:00、描述里写明「只报不改」', () => {
  assert.ok(job, 'agents-rule-audit 必须出现在 defaultJobs 里');
  assert.equal(defaultJobs.filter((j) => j.id === 'agents-rule-audit').length, 1);
  assert.equal(job.schedule, '0 12 * * *');
  assert.match(job.description, /addFailure/);
  assert.match(job.description, /不改/);
});

test('repoRoot 缺失：抛错，不 soft-skip', async () => {
  await assert.rejects(
    () => job.action({ 'agint.repoRoot': null, 'agint.evolution': fakeEvolution() }),
    /repoRoot 未配置/,
  );
});

test('runAgentsRuleAudit：block/warn 喂进 addFailure，pattern 前缀固定', async () => {
  const root = makeRepo();
  try {
    const evo = fakeEvolution();
    const r = await runAgentsRuleAudit({ repoRoot: root, evolution: evo });

    assert.equal(r.summary.warn, 2, 'docs/gone.md + evolve_review 两处 warn');
    assert.equal(r.summary.block, 0);
    assert.equal(evo.calls.length, 2);
    for (const c of evo.calls) {
      assert.match(c.pattern, /^agents-rule-audit:[a-z-]+:/, 'pattern 必须可去重');
      assert.ok(c.evidence.length > 0);
      assert.ok(['security', 'correctness', 'integration', 'perf', 'other'].includes(c.category));
    }
    assert.deepEqual(
      evo.calls.map((c) => c.pattern).sort(),
      ['agents-rule-audit:stale-path:docs/gone.md', 'agents-rule-audit:unknown-cron:evolve_review'],
    );
    assert.equal(r.evolveWrites.wrote, 2);
    assert.equal(r.evolveWrites.deduped, 0);
    assert.match(summarizeAudit(r), /落库 2 条/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('addFailure 去重命中与单条失败都不让整轮炸掉', async () => {
  const root = makeRepo();
  try {
    const r = await runAgentsRuleAudit({ repoRoot: root, evolution: fakeEvolution({ dedupe: true }) });
    assert.equal(r.evolveWrites.wrote, 2);
    assert.equal(r.evolveWrites.deduped, 2);

    const r2 = await runAgentsRuleAudit({ repoRoot: root, evolution: fakeEvolution({ fail: true }) });
    assert.equal(r2.evolveWrites.wrote, 0);
    assert.equal(r2.evolveWrites.failed.length, 2);
    assert.equal(r2.summary.failed, 2);
    assert.equal(r2.summary.warn, 2, '落库失败不影响审计结果');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evolution 未挂载：只审计不落库，并在结果里写明 skipped', async () => {
  const root = makeRepo();
  try {
    const r = await runAgentsRuleAudit({ repoRoot: root, evolution: undefined });
    assert.equal(r.summary.warn, 2);
    assert.equal(r.evolveWrites.attempted, 2);
    assert.equal(r.evolveWrites.wrote, 0);
    assert.match(r.evolveWrites.skipped, /未挂载/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('只读：跑完被体检文件字节不变', async () => {
  const root = makeRepo();
  try {
    const before = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    await runAgentsRuleAudit({ repoRoot: root, evolution: fakeEvolution() });
    assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('规则文件缺失：抛错（能力不可用 vs 今天没问题要能分开）', async () => {
  const root = makeRepo();
  try {
    writeFileSync(join(root, 'AGENTS.md'), '');
    await assert.rejects(
      () => runAgentsRuleAudit({ repoRoot: root, evolution: fakeEvolution() }),
      /读不到规则文件/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('apply 级：真的跑得起来（services 白名单 → runNow → 进化记忆收到行）', async () => {
  // 前面的用例直接调 action()，绕过了 index.js 的 services() 快照表 —— 那正是
  // 2026-10-04 ledger-anchor「测试全绿、生产必报 not available」的洞。
  // 这里走真实 apply + runNow，把白名单这一环也钉住。
  const root = makeRepo();
  try {
    const evo = fakeEvolution();
    const provided = {};
    const ctx = {
      get: (name) => (name === 'agint.evolution' ? evo : undefined),
      provide: (n, svc) => { provided[n] = svc; },
      effect: (fn) => { fn(); },
      setInterval: (fn) => ({ fn, dispose() {} }),
      storageDomain: {
        open: async () => ({
          table: () => ({ entries: () => [], put: async () => true, get: () => null, delete: async () => true }),
          close: async () => {},
        }),
      },
    };
    applyCron(ctx, { repoRoot: root });

    const svc = provided['agint.cron'];
    assert.ok(svc, 'apply 后应 provide agint.cron');
    const r = await svc.runNow('agents-rule-audit');
    assert.equal(r.ok, true, `runNow 失败：${r.lastError}`);
    assert.equal(r.lastResult.result.summary.warn, 2, '白名单通了，job 才能拿到 repoRoot 并真的核出问题');
    assert.equal(evo.calls.length, 2, 'addFailure 必须经 services 白名单真的被调到');

    // 落盘摘要：重启后要能回答「这轮查出了什么」
    const listed = svc.list().find((j) => j.id === 'agents-rule-audit');
    assert.equal(listed.lastOk, true);
    assert.match(String(listed.lastResultSummary), /"warn":2/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
