// dsh-adopt-watch job 的行为门禁（2027-01-02）。
//
// 映射语义（不碰真宿主：repo 与两个脚本都是临时目录里的桩）：
//   hostChanged=true → 跑 adopt-dsh --record-surface --home <DSH_HOME> → 复探 exit 0 → 发事件 → 返回 adopted；
//   hostChanged=false（exit 0）→ 不跑 adopt、不发事件，返回 skipped=no-upgrade；
//   exit 2（无宿主）→ 不跑 adopt，返回 skipped=no-host；
//   adopt 失败（退出码 1）→ 抛错带尾巴，事件 ok=false；
//   未配 repoRoot ⇒ 抛（不静默 skip）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultJobs } from '../lib/jobs.js';
import { ADOPT_TOPIC } from '../lib/dsh-adopt.js';

const job = defaultJobs.find((j) => j.id === 'dsh-adopt-watch');

/**
 * 假仓：state.json 里放 probe（dsh-surface 的 JSON + 退出码）与 adoptCode（adopt-dsh 退出码）。
 * adopt 桩被调用时写 marker.txt（含参数字符串）并把 probe 改成已对齐（exit 0, hostChanged=false）。
 */
function fakeRepo({ probe, adoptCode = 0 }) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-adopt-watch-'));
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'state.json'), JSON.stringify({ probe, adoptCode }), 'utf8');
  writeFileSync(
    join(root, 'bin', 'dsh-surface.mjs'),
    `import { readFileSync } from 'node:fs';
const s = JSON.parse(readFileSync(new URL('../state.json', import.meta.url), 'utf8'));
process.stdout.write(JSON.stringify(s.probe));
process.exit(s.probe.exit);
`,
    'utf8',
  );
  writeFileSync(
    join(root, 'bin', 'adopt-dsh.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs';
const p = new URL('../state.json', import.meta.url);
const s = JSON.parse(readFileSync(p, 'utf8'));
writeFileSync(new URL('../marker.txt', import.meta.url), JSON.stringify({ argv: process.argv.slice(2), home: process.env.DSH_HOME ?? null }));
if (s.adoptCode === 0) {
  s.probe = { exit: 0, queried: true, host: { version: '9.9.9' }, upgrade: { hostChanged: false, surfaceChanged: false, packageChanged: false } };
  writeFileSync(p, JSON.stringify(s));
}
process.stdout.write('[adopt-dsh] stub adopt done, code=' + s.adoptCode + '\\n');
process.exit(s.adoptCode);
`,
    'utf8',
  );
  return root;
}

function harness() {
  const events = [];
  const publish = async (ev) => { events.push(ev); };
  return { events, publish };
}

const run = (repoRoot, publish) =>
  job.action({ 'agint.repoRoot': repoRoot, ...(publish ? { 'agint.eventBus.publish': publish } : {}) });

test('job 存在、排期 daily 07:45、id 唯一', () => {
  assert.ok(job, 'dsh-adopt-watch 必须登记在 defaultJobs');
  assert.equal(job.schedule, '45 7 * * *');
  assert.equal(defaultJobs.filter((j) => j.id === 'dsh-adopt-watch').length, 1);
});

test('未配 repoRoot ⇒ 抛（不静默 skip）', async () => {
  await assert.rejects(() => job.action({}), /未配置 agint\.repoRoot/);
});

test('hostChanged=true ⇒ 跑 adopt（带 --record-surface --home）、复探 exit 0、发事件、返回 adopted', async () => {
  const root = fakeRepo({
    probe: { exit: 3, queried: true, host: { version: '9.9.9' }, upgrade: { hostChanged: true, surfaceChanged: false, packageChanged: false } },
  });
  const { events, publish } = harness();
  try {
    const r = await run(root, publish);
    assert.equal(r.adopted, true);
    assert.equal(r.needsRestart, true);
    assert.equal(r.exitAfter, 0);
    const marker = JSON.parse(readFileSync(join(root, 'marker.txt'), 'utf8'));
    assert.deepEqual(marker.argv.slice(0, 1), ['--record-surface']);
    assert.ok(marker.argv.includes('--home'), 'adopt 必须显式传 --home');
    assert.equal(events.length, 1);
    assert.equal(events[0].topic, ADOPT_TOPIC);
    assert.equal(events[0].payload.ok, true);
    assert.equal(events[0].payload.needsRestart, true);
    assert.equal(events[0].payload.hostVersion, '9.9.9');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hostChanged=false（exit 0）⇒ 不跑 adopt、不发事件，返回 skipped=no-upgrade', async () => {
  const root = fakeRepo({
    probe: { exit: 0, queried: true, host: { version: '9.9.9' }, upgrade: { hostChanged: false, surfaceChanged: false, packageChanged: false } },
  });
  const { events, publish } = harness();
  try {
    const r = await run(root, publish);
    assert.equal(r.skipped, 'no-upgrade');
    assert.equal(existsSync(join(root, 'marker.txt')), false, '没换版本不许跑 adopt');
    assert.equal(events.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exit 2 无宿主 ⇒ skipped=no-host，不跑 adopt', async () => {
  const root = fakeRepo({ probe: { exit: 2, queried: false, host: { version: null }, error: { message: 'no host' } } });
  const { events, publish } = harness();
  try {
    const r = await run(root, publish);
    assert.equal(r.skipped, 'no-host');
    assert.equal(existsSync(join(root, 'marker.txt')), false);
    assert.equal(events.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('adopt 失败（退出码 1）⇒ 抛错带尾巴，事件 ok=false', async () => {
  const root = fakeRepo({
    probe: { exit: 3, queried: true, host: { version: '9.9.9' }, upgrade: { hostChanged: true, surfaceChanged: false, packageChanged: false } },
    adoptCode: 1,
  });
  const { events, publish } = harness();
  try {
    await assert.rejects(() => run(root, publish), /自动承接失败.*退出码 1/s);
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.ok, false);
    assert.equal(events[0].payload.needsRestart, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
