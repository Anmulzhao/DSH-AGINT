/**
 * bin/check-event-trigger-config.mjs 的判据测试（2026-12-03，提案 268d0850）
 *
 * 只测纯判据（inspectPatchText / checkCodeGuard / run），不依赖真仓库内容 ——
 * 真仓库内容会变，判据不该跟着变。
 * 负例是重点：门禁必须**真的会红**，否则它就是一块装饰。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectPatchText, checkCodeGuard, run } from './check-event-trigger-config.mjs';

const PATCH_OK = `- insert:
    - id: agint-cron
      name: ./plugins/agint-cron/lib/index.js
      config:
        repoRoot: /tmp/x
        eventTrigger:
          enabled: true
    - id: agint-other
      name: ./plugins/agint-other/lib/index.js
      config:
        eventTrigger:
          enabled: false
`;

const PATCH_OFF = `- insert:
    - id: agint-cron
      name: ./plugins/agint-cron/lib/index.js
      config:
        eventTrigger:
          enabled: false
`;

const PATCH_MISSING_BLOCK = `- insert:
    - id: agint-cron
      name: ./plugins/agint-cron/lib/index.js
      config:
        repoRoot: /tmp/x
`;

const PATCH_NO_ROW = `- insert:
    - id: agint-memory
      name: ./plugins/agint-memory/lib/index.js
`;

function fixture({ patch = PATCH_OK, guard = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agint-etcfg-'));
  writeFileSync(join(root, 'cordis.patch.yml'), patch);
  const dir = join(root, 'plugins', 'agint-cron', 'lib');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.js'), guard
    ? 'function ensureEventTriggerBridge() {}\nfunction scheduleEventTriggerRetry() {}\n'
    : 'function attachOnce() {}\n');
  return root;
}

test('inspectPatchText：只认 agint-cron 那一行的 eventTrigger，不被邻居行污染', () => {
  const r = inspectPatchText(PATCH_OK);
  assert.equal(r.found, true);
  assert.equal(r.enabled, true, 'agint-other 的 enabled:false 不许被算到 agint-cron 头上');
});

test('inspectPatchText：enabled:false / 缺块 / 缺行 三种都要如实报', () => {
  assert.equal(inspectPatchText(PATCH_OFF).enabled, false);
  const miss = inspectPatchText(PATCH_MISSING_BLOCK);
  assert.equal(miss.found, true);
  assert.equal(miss.enabled, null);
  assert.match(miss.reason, /没有 eventTrigger/);
  const noRow = inspectPatchText(PATCH_NO_ROW);
  assert.equal(noRow.found, false);
  assert.match(noRow.reason, /找不到/);
});

test('inspectPatchText：行内写法 eventTrigger: { enabled: true } 也认', () => {
  const r = inspectPatchText('- id: agint-cron\n  config:\n    eventTrigger: { enabled: true }\n');
  assert.equal(r.enabled, true);
});

test('run：仓库 patch 开着 + 代码护栏在 ⇒ PASS', () => {
  const root = fixture();
  try {
    const out = run({ repoRoot: root, home: null });
    assert.equal(out.ok, true, JSON.stringify(out.results));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run：仓库 patch 把 enabled 改成 false ⇒ FAIL（这正是 2026-11-18 的收口动作）', () => {
  const root = fixture({ patch: PATCH_OFF });
  try {
    const out = run({ repoRoot: root, home: null });
    assert.equal(out.ok, false, '把开关关掉必须变红，否则「配置丢」又能静默复发');
    assert.match(out.results[0].detail, /enabled = false/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run：整块删掉 ⇒ FAIL 且措辞点名事故', () => {
  const root = fixture({ patch: PATCH_MISSING_BLOCK });
  try {
    const out = run({ repoRoot: root, home: null });
    assert.equal(out.ok, false);
    assert.match(out.results[0].detail, /16 天/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run：代码侧重试被删回一次性 attach ⇒ FAIL（护栏不能只在配置里）', () => {
  const root = fixture({ guard: false });
  try {
    const out = run({ repoRoot: root, home: null });
    assert.equal(out.ok, false);
    const g = out.results.find((r) => r.label === 'code-guard');
    assert.match(g.detail, /ensureEventTriggerBridge/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run：部署位不存在只 WARN，不判红（本机没装 ≠ 配置丢）', () => {
  const root = fixture();
  try {
    const out = run({ repoRoot: root, home: '/nonexistent-dsh-home' });
    assert.equal(out.ok, true);
    const bundle = out.results.find((r) => r.label === 'bundle');
    assert.equal(bundle.status, 'WARN');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('checkCodeGuard：文件不存在 ⇒ ok:false 而不是抛错', () => {
  const g = checkCodeGuard('/nonexistent-repo');
  assert.equal(g.ok, false);
  assert.ok(g.error);
});
