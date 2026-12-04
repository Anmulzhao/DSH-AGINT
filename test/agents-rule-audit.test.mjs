// test/agents-rule-audit.test.mjs —— bin/agents-rule-audit.mjs 的判定力测试
//
// 目的不是「跑通」，而是钉住三件事：
//   ① token 分类不会把普通词组当路径（首版误报过 `lib/index.js`）；
//   ② 每类判定的真源是真的被读（modified fixture 能让结论翻转）；
//   ③ --evolve-plan 的 pattern 稳定 ⇒ addFailure 才会去重而不是每次新增行。
//
// 全部用临时目录夹具，不碰仓库文件。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditRules, extractRules, extractTokens } from '../bin/agents-rule-audit.mjs';

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'rule-audit-'));
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'presets/agint/skills/good-skill'), { recursive: true });
  mkdirSync(join(root, 'plugins/agint-cron/lib'), { recursive: true });
  mkdirSync(join(root, 'plugins/agint-mutator/lib'), { recursive: true });
  writeFileSync(join(root, 'bin/real.mjs'), 'export {};\n');
  writeFileSync(join(root, 'docs/real.md'), '# real\n');
  writeFileSync(join(root, 'presets/agint/skills/good-skill/SKILL.md'), '# ok\n');
  writeFileSync(join(root, 'plugins/agint-cron/lib/jobs.js'), "const jobs = [\n  { id: 'night-dream' },\n  { id: 'evolve-review' },\n];\n");
  writeFileSync(join(root, 'plugins/agint-mutator/lib/index.js'), "ctx.provide('agint.mutator.propose', fn);\n");
  return root;
}

test('token 分类：路径 / 命令 / 本机绝对 / 服务 / 链接 / 标识符', () => {
  const tokens = extractTokens([
    '`docs/real.md`',
    '`node bin/real.mjs`',
    '`D:\\DSH\\wiki\\`',
    '`agint.mutator.propose`',
    '`https://example.com/x`',
    '`$DSH_HOME/storages`',
    '`lib/index.js`',
    '`plugin-preflight`',
    '`/proc/<pid>/environ`',
  ].join(' '));
  const kind = Object.fromEntries(tokens.map((t) => [t.raw, t.kind]));
  assert.equal(kind['docs/real.md'], 'path');
  assert.equal(kind['node bin/real.mjs'], 'command');
  assert.equal(kind['D:\\DSH\\wiki\\'], 'host-absolute');
  assert.equal(kind['agint.mutator.propose'], 'service');
  assert.equal(kind['https://example.com/x'], 'link');
  assert.equal(kind['$DSH_HOME/storages'], 'host-dependent');
  // 关键回归：插件内部的相对角落不能被当成「相对仓库根」的路径
  assert.equal(kind['lib/index.js'], 'ident');
  assert.equal(kind['plugin-preflight'], 'ident');
  // 关键回归：系统路径不是「本机绝对路径」（只有盘符/主目录/自定义安装位才算）
  assert.equal(kind['/proc/<pid>/environ'], 'ident');
});

test('规则抽取：跳过标题与表格分隔行，保留列表/编号/引用/表格行', () => {
  const rules = extractRules([
    '# 标题',
    '## 二级标题',
    '- 列表项 `docs/real.md`',
    '1. 编号步骤',
    '> 引用行',
    '| 列 | 列 |',
    '|---|---|',
    '',
  ].join('\n'));
  assert.deepEqual(rules.map((r) => r.line), [3, 4, 5, 6]);
});

test('四类判定各自命中，且真源变化能让结论翻转', () => {
  const root = makeRepo();
  try {
    writeFileSync(join(root, 'AGENTS.md'), [
      '- 正常引用 `docs/real.md` 与 `node bin/real.mjs`',
      '- 失效引用 `docs/gone.md`',
      '- 失效命令 `node bin/gone.mjs`',
      '- Windows 路径 `D:\\DSH\\wiki\\` 不该入库',
      '- 服务 `agint.mutator.propose` 与 `agint.nobody.atAll`',
      '- 每日 03:00 `night-dream`，另含 cron `evolve_review`',
      '- 自查见技能 `good-skill` 与 `no-such-skill`',
      '- 重复规则条目：两机共用同一仓库，机器私有事实不入库',
      '- 重复规则条目：两机共用同一仓库，机器私有事实不入库',
      '',
    ].join('\n'));

    const rep = auditRules({ repoRoot: root });
    const byCheck = (c) => rep.findings.filter((f) => f.check === c);

    assert.equal(byCheck('stale-path').length, 1, '只应报 docs/gone.md');
    assert.equal(byCheck('stale-path')[0].target, 'docs/gone.md');
    assert.equal(byCheck('stale-command').length, 1);
    assert.equal(byCheck('stale-command')[0].severity, 'block');
    assert.equal(byCheck('host-absolute').length, 1);
    assert.equal(byCheck('unknown-service').length, 1, 'agint.mutator 存在，只报 nobody');
    assert.equal(byCheck('unknown-service')[0].target, 'agint.nobody.atAll');
    assert.equal(byCheck('unknown-skill').length, 1, 'good-skill 存在，只报 no-such-skill');
    assert.equal(byCheck('duplicate-rule').length, 1);
    assert.equal(byCheck('unknown-cron').length, 1);
    assert.match(byCheck('unknown-cron')[0].message, /evolve-review/, '应指出正确 id');

    // 真源翻转：补上缺失文件与服务后，对应类别应清零
    writeFileSync(join(root, 'docs/gone.md'), '# back\n');
    writeFileSync(join(root, 'bin/gone.mjs'), 'export {};\n');
    writeFileSync(join(root, 'plugins/agint-mutator/lib/index.js'),
      "ctx.provide('agint.mutator.propose', fn);\nctx.provide('agint.nobody.atAll', fn);\n");
    const rep2 = auditRules({ repoRoot: root });
    assert.equal(rep2.findings.filter((f) => f.check === 'stale-path').length, 0);
    assert.equal(rep2.findings.filter((f) => f.check === 'stale-command').length, 0);
    assert.equal(rep2.findings.filter((f) => f.check === 'unknown-service').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evolve 实参：pattern 稳定（同输入两次一致）且值域合法', () => {
  const root = makeRepo();
  try {
    writeFileSync(join(root, 'AGENTS.md'), '- 失效引用 `docs/gone.md`\n');
    const a = auditRules({ repoRoot: root });
    const b = auditRules({ repoRoot: root });
    const pa = a.findings.map((f) => f.evolve.pattern);
    const pb = b.findings.map((f) => f.evolve.pattern);
    assert.deepEqual(pa, pb, 'pattern 必须稳定，否则 addFailure 无法去重');
    for (const f of a.findings) {
      assert.match(f.evolve.pattern, /^agents-rule-audit:[a-z-]+:.+$/);
      assert.ok(['security', 'correctness', 'integration', 'perf', 'other'].includes(f.evolve.category));
      assert.ok(['low', 'medium', 'high'].includes(f.evolve.severity));
      assert.ok(f.evolve.evidence.length > 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('规则文件不存在时返回 ok:false 而不是空报告', () => {
  const root = makeRepo();
  try {
    const rep = auditRules({ repoRoot: root, file: 'NOPE.md' });
    assert.equal(rep.ok, false);
    assert.match(rep.error, /读不到规则文件/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
