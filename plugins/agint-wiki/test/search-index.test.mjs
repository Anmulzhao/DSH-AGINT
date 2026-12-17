/**
 * agint-wiki: 检索索引（2026-12-16）
 *
 * 背景：search()/lint() 此前每次都对整棵 wiki 树 walk + readFile + toLowerCase ——
 * 检索没有索引，只有全表扫描。本次加进程内索引（rel → mtime/size/content/lower）。
 *
 * 契约：
 *   1. 命中内容正确（索引不改变可见结果）；
 *   2. write/remove 后立刻反映（不靠 mtime 兜底：同毫秒同长度改写会骗过缓存）；
 *   3. 外部改动文件（mtime/size 变）后 search 能看到新内容；
 *   4. 删除的文件不再出现在结果里。
 *
 * 运行：node --test plugins/agint-wiki/test/search-index.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let apply;
let skipReason = null;
try {
  ({ apply } = await import('../lib/index.js'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  skipReason = `依赖缺失（${error.message.split('\n')[0]}）：装好 dsh 运行时后本文件才会真正执行`;
}
const t = (name, fn) => test(name, { skip: skipReason ?? false }, fn);

function makeCtx() {
  const provides = new Map();
  return {
    provides,
    effect(fn) { if (typeof fn === 'function') fn(); },
    provide(k, v) { provides.set(k, v); },
    get(k) { return provides.get(k) ?? null; },
    on() {},
  };
}

function withWiki(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agint-wiki-index-'));
  const ctx = makeCtx();
  apply(ctx, { root: dir });
  const wiki = ctx.provides.get('agint.wiki');
  return Promise.resolve(fn({ wiki, dir })).finally(() => rmSync(dir, { recursive: true, force: true }));
}

t('search 命中索引内容；write 后立刻可见（不靠 mtime）', async () => {
  await withWiki(async ({ wiki }) => {
    await wiki.write('notes/alpha.md', '智进索引 alpha 第一条');
    const first = await wiki.search('alpha');
    assert.equal(first.length, 1);
    assert.equal(first[0].path, 'notes/alpha.md');

    // 同长度、同毫秒的改写：mtime 可能不变，索引必须靠 write 侧失效
    await wiki.write('notes/alpha.md', '智进索引 alpha 第二条');
    const second = await wiki.search('第二条');
    assert.equal(second.length, 1, '写后缓存必须失效');
    const stale = await wiki.search('第一条');
    assert.equal(stale.length, 0, '旧内容不许留在索引里');
  });
});

t('外部改动（mtime/size 变）后 search 能看到新内容', async () => {
  await withWiki(async ({ wiki, dir }) => {
    await wiki.write('notes/beta.md', 'beta 原文');
    assert.equal((await wiki.search('beta')).length, 1);

    const abs = join(dir, 'notes', 'beta.md');
    writeFileSync(abs, 'beta 外部改写后内容更长一些\n', 'utf8');
    const future = new Date(Date.now() + 5000);
    utimesSync(abs, future, future);

    const hits = await wiki.search('外部改写');
    assert.equal(hits.length, 1, 'mtime 变化必须触发重建');
    assert.equal((await wiki.search('原文')).length, 0);
  });
});

t('remove 后不再命中；不存在的路径不留在索引', async () => {
  await withWiki(async ({ wiki }) => {
    await wiki.write('notes/gamma.md', 'gamma 内容');
    assert.equal((await wiki.search('gamma')).length, 1);
    assert.equal(await wiki.remove('notes/gamma.md'), true);
    assert.equal((await wiki.search('gamma')).length, 0);
  });
});
