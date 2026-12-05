/**
 * bin/run-tests.mjs 单测 —— 只测纯逻辑（TAP 解析 / 基线差集 / 运行时发现），
 * 不在这里真跑全仓测试（那会把单测变成 74s 的马拉松，且互相污染临时目录）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseTap, diffBaseline, buildBaseline, findDshRuntime, collectTestFiles, isTestFilePath,
  allFailures, FILE_LEVEL_TEST,
} from './run-tests.mjs';

const REPO = '/repo';

const TAP = `TAP version 13
# Subtest: plugins/a/test/one.test.mjs
ok 1 - 第一条通过
  ---
  duration_ms: 1.0
  ...
# Subtest: 第二条失败
not ok 2 - 第二条失败
  ---
  duration_ms: 2.0
  location: '/repo/plugins/a/test/one.test.mjs:31:5'
  error: |-
    期望 1 实际 2
    at Test.<anonymous> (file:///repo/plugins/a/test/one.test.mjs:31:5)
  ...
# Subtest: bin/b.test.mjs
not ok 3 - bin/b.test.mjs
  ---
  duration_ms: 3.0
  location: '/repo/bin/b.test.mjs:1:1'
  error: 'Cannot find package X'
  code: 'ERR_MODULE_NOT_FOUND'
  ...
1..3
# tests 3
# pass 1
# fail 2
# skipped 1
`;

test('parseTap：叶子失败按 location 归到测试文件，多行 error 压成一行', () => {
  const { leafFailures, fileFailures, summary } = parseTap(TAP, { repoRoot: REPO });
  assert.equal(leafFailures.length, 1);
  assert.deepEqual(
    { file: leafFailures[0].file, test: leafFailures[0].test },
    { file: 'plugins/a/test/one.test.mjs', test: '第二条失败' },
  );
  assert.match(leafFailures[0].error, /期望 1 实际 2/);
  assert.equal(fileFailures.length, 1);
  assert.equal(fileFailures[0].file, 'bin/b.test.mjs');
  assert.match(fileFailures[0].error, /Cannot find package X/);
  assert.deepEqual(summary, { tests: 3, pass: 1, fail: 2, skipped: 1 });
});

test('parseTap：Windows 路径的 YAML 转义要还原（否则基线键永远对不上）', () => {
  // TAP 把 location 写成 YAML 单引号串，Windows 的 `\` 在里面是 `\\`。
  // 不还原 ⇒ file 变成 `D://repo//bin//x.test.mjs` ⇒ 与基线相对路径永不相等 ⇒
  // 「所有红 = 新增红、所有基线 = 已转绿」。2026-12-05 本机实测 39 红 / 36 绿全错位。
  const tap = String.raw`# Subtest: D:\repo\bin\x.test.mjs
not ok 1 - 某条失败
  ---
  duration_ms: 1
  location: 'D:\\repo\\bin\\x.test.mjs:3:1'
  error: 'boom'
  ...
`;
  const { leafFailures } = parseTap(tap, { repoRoot: 'D:/repo' });
  assert.equal(leafFailures.length, 1);
  assert.equal(leafFailures[0].file, 'bin/x.test.mjs');
});

test('parseTap：没有 location 的失败回落到最近一次文件头', () => {
  const tap = `# Subtest: plugins/c/test/c.test.mjs
not ok 1 - 无 location 的失败
  ---
  duration_ms: 1
  error: 'boom'
  ...
`;
  const { leafFailures } = parseTap(tap, { repoRoot: REPO });
  assert.equal(leafFailures.length, 1);
  assert.equal(leafFailures[0].file, 'plugins/c/test/c.test.mjs');
});

test('parseTap：全绿时两个列表都为空（不许把「没跑」当绿）', () => {
  const tap = `# Subtest: /repo/plugins/d/test/d.test.mjs
ok 1 - 通过
  ---
  duration_ms: 1
  ...
1..1
# tests 1
# pass 1
# fail 0
`;
  const r = parseTap(tap, { repoRoot: REPO });
  assert.equal(r.leafFailures.length, 0);
  assert.equal(r.summary.tests, 1);
  assert.equal(r.summary.fail, 0);
});

test('diffBaseline：新增红 / 无主红 / 转绿三种结论互不混淆', () => {
  const failures = [
    { file: 'a.test.mjs', test: '老的红的' },
    { file: 'a.test.mjs', test: '没人认领的' },
    { file: 'b.test.mjs', test: '刚坏的' },
  ];
  const baseline = {
    entries: [
      { file: 'a.test.mjs', test: '老的红的', disposition: 'env', reason: '需要 dsh 安装根' },
      { file: 'a.test.mjs', test: '没人认领的', disposition: 'unclassified', reason: '' },
      { file: 'c.test.mjs', test: '已经修好了', disposition: 'fix', reason: 'x' },
    ],
  };
  const d = diffBaseline(failures, baseline);
  assert.deepEqual(d.newRed.map((f) => f.test), ['刚坏的']);
  assert.deepEqual(d.unowned.map((f) => f.test), ['没人认领的']);
  assert.deepEqual(d.fixed.map((f) => f.test), ['已经修好了']);
  assert.equal(d.known.length, 2);
});

test('diffBaseline：disposition 有值但 reason 为空仍算无主（空理由等于没人认领）', () => {
  const d = diffBaseline(
    [{ file: 'a.test.mjs', test: 't' }],
    { entries: [{ file: 'a.test.mjs', test: 't', disposition: 'fix', reason: '   ' }] },
  );
  assert.equal(d.unowned.length, 1);
});

test('diffBaseline：空基线把一切都判成新增红（不静默放行）', () => {
  const d = diffBaseline([{ file: 'a.test.mjs', test: 't' }], { entries: [] });
  assert.equal(d.newRed.length, 1);
  assert.equal(d.unowned.length, 0);
});

test('buildBaseline：保留已有归属、丢弃已转绿、新红标 unclassified 并记 since', () => {
  const next = buildBaseline(
    [{ file: 'a.test.mjs', test: '老红' }, { file: 'a.test.mjs', test: '新红' }],
    {
      entries: [
        { file: 'a.test.mjs', test: '老红', disposition: 'fix', reason: '待修', owner: 'kylin', since: '2026-11-01' },
        { file: 'b.test.mjs', test: '好了', disposition: 'fix', reason: 'x', since: '2026-10-01' },
      ],
    },
    { today: '2026-12-02' },
  );
  assert.equal(next.entries.length, 2);
  const old = next.entries.find((e) => e.test === '老红');
  assert.deepEqual(
    { disposition: old.disposition, reason: old.reason, owner: old.owner, since: old.since },
    { disposition: 'fix', reason: '待修', owner: 'kylin', since: '2026-11-01' },
  );
  const fresh = next.entries.find((e) => e.test === '新红');
  assert.equal(fresh.disposition, 'unclassified');
  assert.equal(fresh.reason, '');
  assert.equal(fresh.since, '2026-12-02');
});

test('findDshRuntime：优先 AGINT_DSH_RUNTIME，且必须真有 dsh-storage-json', () => {
  const runtime = '/rt/node_modules';
  const found = findDshRuntime({
    env: { AGINT_DSH_RUNTIME: runtime, DSH_ROOT: '/other' },
    home: '/home/u',
    exists: (p) => p === join(runtime, '@deepseek-ai', 'dsh-storage-json'),
    readdir: () => [],
  });
  assert.deepEqual(found, { nodeModules: runtime, source: 'AGINT_DSH_RUNTIME' });
});

test('findDshRuntime：目录存在但缺包 ⇒ 继续找，不当成可用', () => {
  const found = findDshRuntime({
    env: { AGINT_DSH_RUNTIME: '/empty/node_modules' },
    home: '/home/u',
    exists: () => false,
    readdir: () => [],
  });
  assert.equal(found, null);
});

test('findDshRuntime：回落到 nvm 下的 dsh 安装', () => {
  const nvm = join('/home/u', '.nvm', 'versions', 'node');
  const found = findDshRuntime({
    env: {},
    home: '/home/u',
    exists: (p) => p === join(nvm, 'v24.21.0', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-storage-json'),
    readdir: (p) => (p === nvm ? ['v24.21.0'] : []),
  });
  assert.equal(found?.source, 'nvm:v24.21.0');
});

test('collectTestFiles：覆盖 .test.js 与 .test.mjs，跳过下划线开头的辅助文件', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agint-run-tests-'));
  try {
    mkdirSync(join(repo, 'plugins', 'p1', 'test'), { recursive: true });
    writeFileSync(join(repo, 'plugins', 'p1', 'test', 'a.test.js'), '');
    writeFileSync(join(repo, 'plugins', 'p1', 'test', 'b.test.mjs'), '');
    writeFileSync(join(repo, 'plugins', 'p1', 'test', '_stub.js'), '');
    mkdirSync(join(repo, 'bin'), { recursive: true });
    writeFileSync(join(repo, 'bin', 'c.test.mjs'), '');
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(join(repo, 'test', 'd.test.mjs'), '');

    const files = collectTestFiles(repo).map((f) => f.slice(repo.length + 1).replace(/\\/g, '/'));
    assert.deepEqual(files.sort(), [
      'bin/c.test.mjs',
      'plugins/p1/test/a.test.js',
      'plugins/p1/test/b.test.mjs',
      'test/d.test.mjs',
    ]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('isTestFilePath：文件级条目的判据', () => {
  assert.equal(isTestFilePath('bin/x.test.mjs'), true);
  assert.equal(isTestFilePath('/abs/path/y.test.js'), true);
  assert.equal(isTestFilePath('第二条失败'), false);
  assert.equal(isTestFilePath('lib/index.js'), false);
});

test('整文件失败：名字是路径，但必须进基线（否则整片红绕过门禁）', () => {
  const tap = `# Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'
# Subtest: plugins/f/test/f.test.mjs
not ok 1 - plugins/f/test/f.test.mjs
  ---
  location: '/repo/plugins/f/test/f.test.mjs:1:1'
  error: 'test failed'
  ...
`;
  const parse = parseTap(tap, { repoRoot: REPO });
  assert.equal(parse.fileFailures.length, 1);
  assert.equal(parse.fileFailures[0].test, FILE_LEVEL_TEST);
  assert.equal(parse.fileFailures[0].path, 'plugins/f/test/f.test.mjs');
  // 顶层的 `# Error` 会被挂到整文件条目上 —— 否则只有一句 "test failed"，查不动。
  assert.match(parse.fileFailures[0].error, /ERR_MODULE_NOT_FOUND/);
  const all = allFailures(parse);
  assert.equal(all.length, 1);
  assert.equal(all[0].file, 'plugins/f/test/f.test.mjs');
});

test('diffBaseline：通配条目覆盖同文件内的任意失败用例（并发抖动用）', () => {
  const baseline = {
    entries: [{ file: 'bin/flaky.test.mjs', test: '*', disposition: 'known-red', reason: '并发抖动' }],
  };
  const d1 = diffBaseline([{ file: 'bin/flaky.test.mjs', test: '这轮红的是这条' }], baseline);
  const d2 = diffBaseline([{ file: 'bin/flaky.test.mjs', test: '下轮红的换了另一条' }], baseline);
  assert.equal(d1.newRed.length, 0);
  assert.equal(d2.newRed.length, 0);
  // 通配只覆盖本文件：别的文件同名失败仍是新增红。
  const d3 = diffBaseline([{ file: 'bin/other.test.mjs', test: '这轮红的是这条' }], baseline);
  assert.equal(d3.newRed.length, 1);
  // 该文件这轮全绿 ⇒ 通配条目算「已转绿、基线过期」。
  const d4 = diffBaseline([], baseline);
  assert.equal(d4.fixed.length, 1);
});

test('buildBaseline：有通配条目的文件不再逐条登记', () => {
  const next = buildBaseline(
    [{ file: 'bin/flaky.test.mjs', test: 'A' }, { file: 'bin/flaky.test.mjs', test: 'B' }, { file: 'bin/solid.test.mjs', test: 'C' }],
    { entries: [{ file: 'bin/flaky.test.mjs', test: '*', disposition: 'known-red', reason: '并发抖动', since: '2026-12-02' }] },
    { today: '2026-12-02' },
  );
  assert.deepEqual(
    next.entries.map((e) => `${e.file}::${e.test}`),
    ['bin/flaky.test.mjs::*', 'bin/solid.test.mjs::C'],
  );
  assert.equal(next.entries.find((e) => e.test === 'C').disposition, 'unclassified');
});
