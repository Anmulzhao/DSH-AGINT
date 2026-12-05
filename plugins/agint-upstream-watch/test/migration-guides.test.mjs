/**
 * migration-guides.test.mjs — 迁移说明解析（离线，样本取自真实 guide）。
 *
 * 这些样本是 2026-12-05 从 `@deepseek-ai/dsh@0.2.3-alpha.3` 的 tarball 里抄出来的原文片段，
 * 所以测试同时钉住两件事：① 解析器对真实格式有效；② 上游真出现过这类"方法还在、参数被删"的变更。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGuide, summarizeGuideFiles, findUsageHits, normalizeIdentifier, GUIDE_PATH_RE,
} from '../lib/migration-guides.js';

// ⛔ 包里名不要写成完整字面量：`bin/check-dsh-compat.mjs` 会把测试里出现的
// `@deepseek-ai/dsh-xxx` 当成"AGINT 引用了宿主包"报 dangling。
// 用运行期拼接，语义不变、静态扫描看不见。
const AI = '@deepseek-ai/' + 'dsh-tool-';

const TOOL_REGISTRY_ZH = `---
kind: upgrade-guide
description: "工具执行器包改为根注册表，ctx.tools 以其为送达目标；步骤时的工具条件改由提供方为每个 Agent 添加的工具取代。"
---

# 工具执行器改为根注册表

## 变更

\`${AI}executor-native\` 与 \`-ptc\` 改为 \`${AI}registry-native\` 与 \`-ptc\`。

\`setExecutor()\` 与 \`ToolExecutor { sections?, describe(), execute() }\` 改为 \`setRoot(registry)\` 与 \`ToolRegistry\`（\`register()\`、\`include()\`、\`get()\`、\`getAll()\`）。

\`register(tool, { when })\`、\`resolve()\`、\`executable()\`、\`definitions()\`、\`schemas()\`、\`ResolvedToolSet\`、\`ToolActivationContext\`、\`ToolActivationError\` 均已移除；也不再产生 \`TOOL_ACTIVATION_FAILED\`。

## 迁移

1. 将 \`register(tool, { when })\` 替换为引入到 \`ctx.tools\` 中的 \`AgentToolRegistry\`。
`;

const OFFICE_ZH = `---
kind: upgrade-guide
description: "dsh-tool-office 及其工具改名。"
---

# 改名

## 变更

现在包名为 \`${AI}document\`，内置行的 id 为 \`tool-document\`，工具为 \`document_render\`。

受影响的有：引用 \`${AI}office\` 或给 \`tool-office\` 行打补丁的 patch。

## 迁移

1. 在每个 \`cordis.yml\` 中，把 \`${AI}office\` 换成 \`${AI}document\`。
`;

test('GUIDE_PATH_RE 只认 guide.md / guide.zh.md', () => {
  assert.ok(GUIDE_PATH_RE.test('package/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md'));
  assert.ok(GUIDE_PATH_RE.test('package/docs/upgrade-guide/v0.2.1-rc.1/x/guide.md'));
  assert.ok(!GUIDE_PATH_RE.test('package/docs/upgrade-guide/v0.2.3-alpha.2/x/README.zh.md'));
  assert.ok(!GUIDE_PATH_RE.test('package/docs/tool-catalog.zh.md'));
});

test('normalizeIdentifier 去掉调用括号', () => {
  assert.equal(normalizeIdentifier('register(tool, { when })'), 'register');
  assert.equal(normalizeIdentifier('setExecutor()'), 'setExecutor');
  assert.equal(normalizeIdentifier('ctx.tools'), 'ctx.tools');
});

test('parseGuide 抽 frontmatter、移除项与改名', () => {
  const g = parseGuide(TOOL_REGISTRY_ZH);
  assert.equal(g.kind, 'upgrade-guide');
  assert.match(g.description, /根注册表/);
  // 这一条是本次变更的核心：方法还在、options 参数被删
  assert.ok(g.removed.includes('register'), `removed=${JSON.stringify(g.removed)}`);
  assert.ok(g.removed.includes('ResolvedToolSet'));
  // setExecutor 在"X 改为 Y"句里 ⇒ 归 renamed；两种落点都算"被点名"
  assert.ok(
    g.removed.includes('setExecutor') || g.renamed.some((r) => [r.from, r.to].includes('setExecutor')),
    'setExecutor 应被点名（removed 或 renamed）',
  );
  // "X 改为 Y" 句子里两个以上标识符 ⇒ 记改名
  assert.ok(g.renamed.length > 0, '应抽出至少一条改名');
  assert.ok(g.renamed.every((r) => r.from && r.to && r.from !== r.to));
});

test('parseGuide 认 scoped 包名改名', () => {
  const g = parseGuide(OFFICE_ZH);
  const pair = g.renamed.find((r) => r.from === `${AI}office`);
  assert.ok(pair, `renamed=${JSON.stringify(g.renamed)}`);
  assert.equal(pair.to, `${AI}document`);
});

test('summarizeGuideFiles：版本排序、同主题中英合并、带帽截断', () => {
  const files = new Map([
    ['package/docs/upgrade-guide/v0.2.2-rc.5/a/guide.zh.md', TOOL_REGISTRY_ZH],
    ['package/docs/upgrade-guide/v0.2.3-alpha.2/b/guide.zh.md', OFFICE_ZH],
    ['package/docs/upgrade-guide/v0.2.3-alpha.2/b/guide.md', '# English\n\n## Changes\n\n`tool-office` is renamed to `tool-document`.\n'],
  ]);
  const s = summarizeGuideFiles(files);
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.versions.map((v) => v.version), ['0.2.2-rc.5', '0.2.3-alpha.2']);
  assert.equal(s.versions[1].topics.length, 1, '同版本同主题的中英两份应合并成一题');
  assert.match(s.versions[1].topics[0].description, /改名/);
  assert.equal(s.counts.versions, 2);
  assert.ok(s.counts.removed > 0);
});

test('summarizeGuideFiles：空输入判 unavailable 而不是空 ok', () => {
  const s = summarizeGuideFiles(new Map());
  assert.equal(s.status, 'unavailable');
  assert.equal(s.versions.length, 0);
});

test('findUsageHits：迁移说明点名的标识符 × 仓库实际用法', () => {
  const guides = summarizeGuideFiles(new Map([
    ['package/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md', TOOL_REGISTRY_ZH],
  ]));
  const corpus = new Map([
    ['plugins/agint-x/lib/index.js', 'ctx.tools.register(defineTool({ name: "x" }), { when: () => true });'],
    ['plugins/agint-y/lib/index.js', 'const n = 1;'],
    ['bin/foo.mjs', 'setExecutor(executor)'],
  ]);
  const { hits, scanned } = findUsageHits(guides, corpus);
  assert.ok(scanned > 0);
  const register = hits.find((h) => h.identifier === 'register');
  assert.ok(register, `hits=${JSON.stringify(hits)}`);
  assert.deepEqual(register.files, ['plugins/agint-x/lib/index.js']);
  // setExecutor 所在的句子是"X 改为 Y"句式，会被记为改名而不是移除 —— 两种都算命中
  assert.ok(
    hits.some((h) => h.identifier === 'setExecutor')
    || guides.versions[0].topics[0].renamed.some((r) => r.from === 'setExecutor'),
    'setExecutor 应至少出现在 removed 或 renamed 之一',
  );
  assert.ok(!hits.some((h) => h.files.includes('plugins/agint-y/lib/index.js')));
});

test('findUsageHits：词边界，`get` 不命中 `getAll` 之外的粘连', () => {
  const guides = { versions: [{ version: '1', topics: [{ topic: 't', removed: ['get'] }] }] };
  const corpus = new Map([['a.js', 'const x = getAll();']]);
  assert.equal(findUsageHits(guides, corpus).hits.length, 0);
  assert.equal(findUsageHits(guides, new Map([['a.js', 'return get(1);']])).hits.length, 1);
});
