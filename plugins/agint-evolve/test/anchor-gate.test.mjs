// agint-evolve: 提案入库前的目标资产锚定门（2026-12-13）。
//
// ## 它防的是什么
//
// 生产实测：`agint_evolve.execution` 43 条失败里 25 条是
// `no target asset resolved (mentioned:N inRepo:0)`，对应 22 条提案，
// 其中 11 条正文**一条仓库路径都没写**。
//
// 所以这里逐条钉住三件事：
//   ① 抽取口径与 driver **同宽** —— 漏认路径 = 误拒一条本来能执行的提案；
//   ② 弱门 / 强门分级 —— 拿不到仓库清单时只跑弱门（部署位是常态）；
//   ③ 负向对照 —— 门必须真的会拒（K151：抄现成红当负控前先验它真会红）。
//
// 运行：node --test plugins/agint-evolve/test/anchor-gate.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractAnchorPaths,
  normalizeAnchorPath,
  detectNewAssetIntent,
  matchAnchorFile,
  checkAnchor,
  anchorRejectionMessage,
} from '../lib/anchor-gate.js';

// ── 抽取：与 driver extractRepoPaths 同宽 ──────────────────────────────

test('抽取①：整段反引号就是一个路径', () => {
  assert.deepEqual(
    extractAnchorPaths('修 `plugins/agint-cron/lib/jobs.js` 的 schema'),
    ['plugins/agint-cron/lib/jobs.js'],
  );
});

test('抽取②：反引号里夹命令 ⇒ 片段内再扫（driver 2026-10-29 补的那一类）', () => {
  // 漏掉这一类 = 门误拒 driver 本来认得的提案。
  assert.deepEqual(
    extractAnchorPaths("跑 `grep -niE 'assistant' plugins/agint-dream/lib/tools.js` 找问题"),
    ['plugins/agint-dream/lib/tools.js'],
  );
});

test('抽取②：命令里的裸文件名不收（多半是参考，不是要改的目标）', () => {
  // ② 只收含 `/` 的 token。①（整段反引号 = 一个路径）不受此限 —— 那是 driver
  // 2026-10-29 逐字保留的原口径，本门必须同宽，见下一条。
  assert.deepEqual(extractAnchorPaths('跑 `grep -n x package.json` 看'), []);
});

test('抽取①：整段反引号里的裸文件名照收（driver 原口径，逐字保留）', () => {
  // ⛔ 别把这条当缺陷改掉：driver 的 ① 不要求含 `/`。本门若比 driver 窄，
  //    会误拒 driver 认得出来的提案。
  assert.deepEqual(
    extractAnchorPaths('对照 `package.json` 与 `AGENTS.md`'),
    ['package.json', 'AGENTS.md'],
  );
});

test('抽取③：按首次出现位置排序去重（文档顺序是 driver 的候选排序口径）', () => {
  const out = extractAnchorPaths(
    '先看 `b/x.js`，再看 `a/y.js`，回头又提 `b/x.js`',
  );
  assert.deepEqual(out, ['b/x.js', 'a/y.js']);
});

test('抽取：不从裸文本里抓（没有反引号就不算引用，噪音太大）', () => {
  assert.deepEqual(extractAnchorPaths('要改 plugins/agint-cron/lib/jobs.js 这个文件'), []);
});

test('抽取：URL 的 // 尾巴不误当路径', () => {
  assert.deepEqual(extractAnchorPaths('见 `https://example.com/a.js`'), []);
});

test('抽取：路径可带行号后缀', () => {
  assert.deepEqual(
    extractAnchorPaths('改 `plugins/agint-evolve/lib/index.js:793`'),
    ['plugins/agint-evolve/lib/index.js:793'],
  );
});

// ── 归一化：与 driver normalizeRepoPath 同口径 ─────────────────────────

test('归一化：四类部署位壳都能剥回仓库相对路径', () => {
  assert.equal(
    normalizeAnchorPath('~/.dsh/.agint-bundle/plugins/agint-evolve/lib/index.js:793'),
    'plugins/agint-evolve/lib/index.js',
  );
  assert.equal(
    normalizeAnchorPath('profiles/web/plugins/agint-curator/lib/index.js'),
    'plugins/agint-curator/lib/index.js',
  );
  assert.equal(
    normalizeAnchorPath('node_modules/@agint/host/plugins/x/lib/a.js'),
    'plugins/x/lib/a.js',
  );
  assert.equal(
    normalizeAnchorPath('D:/DSH/project源码/DSH-AGINT/bin/run-tests.mjs'),
    'bin/run-tests.mjs',
  );
});

test('归一化：剥完还不认识就原样返回（不猜）', () => {
  assert.equal(normalizeAnchorPath('some/other/place.js'), 'some/other/place.js');
  assert.equal(normalizeAnchorPath(''), '');
});

// ── 弱门：无 IO，拦住「正文一条路径都没写」────────────────────────────

test('弱门：正文没写任何路径 ⇒ 拒（生产 11 条就是这一类）', () => {
  const v = checkAnchor({
    title: '修 agint-rules 工具 schema',
    body: 'rule_list 返回含未声明字段，导致 strict 校验失败。方案：补声明。',
  }, null);
  assert.equal(v.ok, false);
  assert.equal(v.level, 'weak');
  assert.match(v.reason, /没有写出任何仓库路径/);
});

test('弱门：写了路径但拿不到仓库清单 ⇒ 放行，只标 weak（部署位常态）', () => {
  // ⛔ 这一条是防「部署位解析不出仓库根 ⇒ 强拦 ⇒ 提案池断流」。
  const v = checkAnchor({ body: '改 `plugins/x/lib/a.js`' }, null);
  assert.equal(v.ok, true);
  assert.equal(v.level, 'weak');
  assert.match(v.reason, /存在性未校验/);
});

test('弱门：仓库清单是空数组也当「拿不到」（不是「仓库里没有」）', () => {
  const v = checkAnchor({ body: '改 `plugins/x/lib/a.js`' }, []);
  assert.equal(v.ok, true, '空清单不能等价于「一条都不存在」');
  assert.equal(v.level, 'weak');
});

// ── 强门：有仓库清单 ──────────────────────────────────────────────────

const REPO = [
  'plugins/agint-cron/lib/jobs.js',
  'plugins/agint-evolve/lib/index.js',
  'bin/run-tests.mjs',
  'test/known-red.json',
];

test('强门：路径在仓库里真实存在 ⇒ 放行', () => {
  const v = checkAnchor({ body: '改 `plugins/agint-cron/lib/jobs.js`' }, REPO);
  assert.equal(v.ok, true);
  assert.equal(v.level, 'strong');
  assert.deepEqual(v.inRepo, ['plugins/agint-cron/lib/jobs.js']);
});

test('强门：写了路径但仓库里一条都不存在 ⇒ 拒（生产 11 条是这一类）', () => {
  const v = checkAnchor({
    title: '把 agint-curator 多根扫描修复回灌仓库',
    body: '改动落在 `profiles/web/plugins/agint-curator/lib/index.js` 与 `lib/schema.js`',
  }, REPO);
  assert.equal(v.ok, false);
  assert.equal(v.level, 'strong');
  assert.match(v.reason, /仓库里一条都不存在/);
});

test('强门：后缀唯一对得上 ⇒ 放行（提案只写半截路径）', () => {
  const v = checkAnchor({ body: '改 `agint-cron/lib/jobs.js`' }, REPO);
  assert.equal(v.ok, true);
  assert.equal(v.suffixHit, 'plugins/agint-cron/lib/jobs.js');
});

test('强门：新建资产意图 ⇒ 豁免（新建类提案的路径本来就不存在）', () => {
  const v = checkAnchor({
    body: '新建一个共用模块 `plugins/_shared/anchor.mjs`，把三处重复的判据收进去',
  }, REPO);
  assert.equal(v.ok, true, `新建意图不该被强门拒：${v.reason}`);
  assert.ok(v.newAsset.length > 0);
});

// ── 后缀兜底：歧义不猜 ────────────────────────────────────────────────

test('后缀兜底：多个候选 ⇒ null（改错文件比不改更糟）', () => {
  assert.equal(
    matchAnchorFile(['lib/index.js'], ['plugins/a/lib/index.js', 'plugins/b/lib/index.js']),
    null,
  );
});

test('后缀兜底：唯一候选 ⇒ 命中', () => {
  assert.equal(
    matchAnchorFile(['lib/jobs.js'], ['plugins/agint-cron/lib/jobs.js']),
    'plugins/agint-cron/lib/jobs.js',
  );
});

test('后缀兜底：单段路径太泛，不参与（`index.js` 能匹配半个仓库）', () => {
  assert.equal(matchAnchorFile(['index.js'], ['plugins/a/index.js']), null);
});

// ── 拒信：两条出路都写出来 ────────────────────────────────────────────

test('拒信：同时给出「写路径」与「声明 manual」两条出路', () => {
  const v = checkAnchor({ body: '没有路径' }, null);
  const msg = anchorRejectionMessage(v);
  assert.match(msg, /仓库相对路径/);
  assert.match(msg, /execMode: "manual"/);
});

// ── 负向对照（K151）：门必须真的会拒 ─────────────────────────────────

test('负控：把门判据换成「永远放行」时，上面那条拒的用例必须失败', () => {
  // 这条不测生产代码，测的是**测试本身有没有牙**：
  // 若 checkAnchor 退化成恒 ok，本文件的弱门/强门用例会红。
  const v = checkAnchor({ body: '没有路径' }, null);
  assert.notEqual(v.ok, true, '门退化成了恒放行 —— 弱门用例失去意义');
  assert.equal(typeof v.reason, 'string');
  assert.ok(v.reason.length > 0);
});

// ── 新建意图检测：与 driver scope.js 同形 ─────────────────────────────

test('新建意图：四条信号都能命中', () => {
  assert.ok(detectNewAssetIntent('抽一份共用的判据出来').length > 0);
  assert.ok(detectNewAssetIntent('提到共用模块').length > 0);
  assert.ok(detectNewAssetIntent('新增一个文件').length > 0);
  assert.ok(detectNewAssetIntent('放 plugins/_shared/ 下').length > 0);
  assert.deepEqual(detectNewAssetIntent('普通正文，无新建意图'), []);
});
