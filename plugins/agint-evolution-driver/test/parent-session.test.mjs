/**
 * parent-session.js 单测：parent 复用 + 空壳目录回收。
 *
 * ⛔ 为什么单独一个文件：smoke.mjs 里那三条（T51–T53）用的是假 agents，
 *    验不到「文件系统上到底删了什么」。回收器是**会删盘**的代码，
 *    必须用真目录、真文件验，且逐条验「拒绝删除」的护栏。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createParentSessionPool,
  createSessionReaper,
  parentKey,
  resolveSessionsRoot,
  PARENT_SESSION_PREFIX,
} from '../lib/parent-session.js';

const BUCKET = '--home-kylin-projects-DSH-DSH-AGINT--';

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), 'agint-parent-'));
  return root;
}

/** 造一个「和真机一致」的会话目录：bucket/<sessionId>/{session.v4.jsonl.zstd,session.lock} */
async function makeSession(root, id, extraFiles = []) {
  const dir = join(root, BUCKET, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'header\n');
  await writeFile(join(dir, 'session.lock'), '');
  for (const name of extraFiles) await writeFile(join(dir, name), 'x');
  return dir;
}

test('reaper：删掉 driver 空壳目录（只含自家文件）', async () => {
  const root = await makeRoot();
  try {
    const id = `${PARENT_SESSION_PREFIX}aaaa-1`;
    const dir = await makeSession(root, id);
    const reap = createSessionReaper({ sessionsRoot: root });
    const out = await reap(id);
    assert.equal(out.removed, true);
    assert.equal(out.dir === undefined || Array.isArray(out.dirs), true);
    const left = await readdir(join(root, BUCKET));
    assert.deepEqual(left, [], '目录必须真的没了');
    assert.equal(dir.includes(id), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reaper：三条拒绝删除的护栏（非前缀 / 非自家文件 / 路径穿越）', async () => {
  const root = await makeRoot();
  try {
    // ① 不是 driver 前缀 —— 用户会话绝不碰
    const user = 'e8fcad95-8888-483e-be3c-bf562f4eca78';
    await makeSession(root, user);
    // ② 是 driver 前缀，但目录里有附件这类非自家文件 ⇒ 拒删（可能有价值的痕迹）
    const odd = `${PARENT_SESSION_PREFIX}odd-1`;
    await makeSession(root, odd, ['attachment-1.png']);
    // ③ 正常空壳，作为对照组（证明前面两条不是「全都不删」）
    const good = `${PARENT_SESSION_PREFIX}good-1`;
    await makeSession(root, good);

    const reap = createSessionReaper({ sessionsRoot: root });
    assert.equal((await reap(user)).removed, false);
    assert.match((await reap(user)).reason, /not-a-driver-parent/);

    const oddOut = await reap(odd);
    assert.equal(oddOut.removed, false);
    assert.match(oddOut.reason, /非自家文件/);

    assert.equal((await reap('../etc')).removed, false);
    assert.equal((await reap(`${PARENT_SESSION_PREFIX}x/../../etc`)).removed, false);

    assert.equal((await reap(good)).removed, true);

    const left = (await readdir(join(root, BUCKET))).sort();
    assert.deepEqual(left, [odd, user].sort(), '只该删掉那一个空壳');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reaper：sessionsRoot 缺失或总开关关闭时一律不删（宁可留垃圾，不误删）', async () => {
  const root = await makeRoot();
  try {
    const id = `${PARENT_SESSION_PREFIX}noop-1`;
    await makeSession(root, id);

    const noRoot = createSessionReaper({ sessionsRoot: null });
    assert.equal((await noRoot(id)).removed, false);
    assert.match((await noRoot(id)).reason, /sessionsRoot/);

    const disabled = createSessionReaper({ sessionsRoot: root, enabled: false });
    assert.equal((await disabled(id)).removed, false);
    assert.match((await disabled(id)).reason, /disabled/);

    const left = await readdir(join(root, BUCKET));
    assert.deepEqual(left, [id], '两条降级路径都不许动手');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveSessionsRoot：只认 DSH_HOME，拿不到就 null（绝不去猜 ~/.dsh）', () => {
  assert.equal(resolveSessionsRoot({}), null);
  assert.equal(resolveSessionsRoot({ DSH_HOME: '' }), null);
  assert.equal(resolveSessionsRoot({ DSH_HOME: '/dsh/' }), '/dsh/sessions');
});

test('parentKey：路由任一段变化都要换 key（换模型不许复用旧 parent）', () => {
  const base = { cwd: '/r', preset: 'agint', provider: 'p', model: 'M', reasoningEffort: 'high' };
  assert.equal(parentKey(base), parentKey({ ...base }));
  for (const field of ['cwd', 'preset', 'provider', 'model', 'reasoningEffort']) {
    assert.notEqual(parentKey(base), parentKey({ ...base, [field]: 'changed' }), `${field} 必须参与 key`);
  }
});

test('pool：同 key 复用；不同 key 各建一个', async () => {
  let created = 0;
  const pool = createParentSessionPool({
    create: async () => {
      created += 1;
      return { agent: { id: `p${created}` }, dispose: async () => {} };
    },
  });
  const a = await pool.acquire('k1', () => ({}));
  const b = await pool.acquire('k1', () => ({}));
  const c = await pool.acquire('k2', () => ({}));
  assert.equal(created, 2);
  assert.equal(b.handle, a.handle, '同 key 必须拿到同一个 handle');
  assert.equal(c.reused, false);
  await pool.dispose();
});

test('pool：release 只回收「一次都没托管过 activation」的空壳', async () => {
  const reaped = [];
  let n = 0;
  const pool = createParentSessionPool({
    // 与 spawnLlm 一致：会话 id 由调用方在 create 入参里给（宿主 handle 上跨版本取不到）
    create: async (options) => {
      n += 1;
      return { agent: { id: options.sessionId }, dispose: async () => {} };
    },
    reapShell: async (id) => {
      reaped.push(id);
      return { removed: true };
    },
  });

  // ① 空壳：建了、没挂上 activation ⇒ release 时回收并摘出缓存
  const shell = await pool.acquire('k', () => ({ sessionId: 's1' }));
  const out = await pool.release(shell.slot);
  assert.equal(out.reaped, true);
  assert.deepEqual(reaped, ['s1']);
  assert.equal(pool.size, 0, '空壳不得继续占缓存槽');

  // ② 跑过的：release 不回收（它是子会话的血缘记录）
  const used = await pool.acquire('k', () => ({ sessionId: 's2' }));
  pool.noteActivation(used.slot);
  assert.equal((await pool.release(used.slot)).reaped, false);
  assert.equal(pool.size, 1);
  assert.equal(pool.report().sessions[0].shell, false);

  // ③ 卸载：跑过的只 dispose 不删目录
  const disposed = await pool.dispose();
  assert.equal(disposed.disposed, true);
  assert.deepEqual(reaped, ['s1'], '跑过的 parent 卸载时也不许删目录');
});

test('pool：reapShell 抛错不许把调用方带崩（记 fail，继续跑）', async () => {
  const logs = [];
  let n = 0;
  const pool = createParentSessionPool({
    create: async (options) => {
      n += 1;
      return { agent: { id: options.sessionId }, dispose: async () => {} };
    },
    reapShell: async () => {
      throw new Error('EACCES');
    },
    log: (event, extra) => logs.push({ event, extra }),
  });
  const slot = await pool.acquire('k', () => ({ sessionId: 's9' }));
  const out = await pool.release(slot.slot);
  assert.equal(out.reaped, false);
  assert.equal(pool.report().stats.reapFailed, 1);
  assert.equal(logs.at(-1).event, 'parent-session:reap-failed');
});

test('pool：dispose 之后的 acquire 必须失败（不许复活一个已卸载的池）', async () => {
  const pool = createParentSessionPool({ create: async () => ({ agent: { id: 'x' } }) });
  await pool.dispose();
  await assert.rejects(() => pool.acquire('k', () => ({})), /disposed/);
  assert.equal(pool.report().disposed, true);
  assert.equal(pool.signal.aborted, true);
});
