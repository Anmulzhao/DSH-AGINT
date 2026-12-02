/**
 * agint-evolution-driver: skill-gate.js（Phase 1.1 支点 1b / R2 技能门禁集）
 *
 * 盯的是三条判据，不是实现：
 *   ① 只有 `addedBy:'boss'` + 合法 `approvedAt`（ISO-8601 UTC 毫秒或 13 位 epoch 毫秒）的 case 进分母（裁判不能是选手）；
 *   ② 未签核 / 0 条已签核 ⇒ `passRate: null` ⇒ 上层记 NO_EVIDENCE（⛔ 不是 0 分）；
 *   ③ case 形状不合法或正则坏 ⇒ **仪器故障**（ok:false），不许被读成"技能不合格"。
 * 另加一条等价性锁：本文件自带的 frontmatter 解析器必须与
 * `agint-quality-static/lib/checkers/skill-format.js` 对"四个必填字段齐不齐"给出同一答案。
 *
 * Run: node --test plugins/agint-evolution-driver/test/skill-gate.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GATE_KINDS, GATE_APPROVER,
  parseSkillFrontmatter, validateCase, splitCases, evalCase, runSkillGate, createSkillGateRunner,
} from '../lib/skill-gate.js';
import { checkSkillFormat } from '../../agint-quality-static/lib/checkers/skill-format.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SKILL_DIR = join(REPO, 'presets', 'agint', 'skills');
const STAMP = '2026-10-03T09:00:00.000Z';

const boss = (o) => ({ addedBy: GATE_APPROVER, approvedAt: STAMP, ...o });
const agent = (o) => ({ addedBy: 'agent', approvedAt: null, ...o });
const yes = () => true;

// ── 1. 已签核才算数 ───────────────────────────────────────────────────────

test('G1: 只有 boss 签核（addedBy + UTC 毫秒 approvedAt 两栏都对）的 case 进分母', () => {
  const doc = { cases: [
    boss({ id: 'a', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x' }),
    agent({ id: 'b', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x' }),
    { id: 'c', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x', addedBy: GATE_APPROVER, approvedAt: null },
    { id: 'd', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x', addedBy: GATE_APPROVER, approvedAt: '2026-10-03' },
  ] };
  const { approved, proposed } = splitCases(doc);
  assert.deepEqual(approved.map((c) => c.id), ['a'], '⛔ agent 签的、缺 approvedAt 的、时间形状不对的一条都不算');
  assert.deepEqual(proposed.map((c) => c.id).sort(), ['b', 'c', 'd']);
});

test('G1b: approvedAt 两种写法等价 —— ISO-8601 与 13 位 epoch 毫秒都算签核', () => {
  const doc = { cases: [
    boss({ id: 'iso', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x' }),
    { id: 'epoch', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x', addedBy: GATE_APPROVER, approvedAt: '1764688920000' },
    { id: 'epoch12', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x', addedBy: GATE_APPROVER, approvedAt: '176468892000' },
    { id: 'epoch14', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'x', addedBy: GATE_APPROVER, approvedAt: '17646889200000' },
  ] };
  const { approved, proposed } = splitCases(doc);
  assert.deepEqual(approved.map((c) => c.id).sort(), ['epoch', 'iso'], '两种合法写法都进分母');
  assert.deepEqual(proposed.map((c) => c.id).sort(), ['epoch12', 'epoch14'], '位数不对的只算未签核，不报错');
});

test('G2: 全未签核 ⇒ passRate null（上层据此记 NO_EVIDENCE，不写行）', () => {
  const out = runSkillGate({
    skillText: '---\nname: demo\n---\nbody',
    caseDoc: { cases: [agent({ id: 'a', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'body' })] },
    repoRoot: REPO, exists: yes,
  });
  assert.equal(out.ok, true, '没人签不是仪器坏，是能判的太少');
  assert.equal(out.passRate, null);
  assert.equal(out.total, 0);
  assert.equal(out.approvedCount, 0);
  assert.equal(out.proposedCount, 1, '待签核条数要报出来 —— 它是"槽是空的"这句话的证据');
});

// ── 2. 五类 kind 的判法 ──────────────────────────────────────────────────

test('G3: body 三类（含正则），命中的方向不许反', () => {
  const text = '用 ASD 写。C:/x 不能出现。';
  const run = (c) => evalCase({ c, skillText: text, parsed: null, repoRoot: REPO, exists: yes });
  assert.equal(run({ kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'ASD' }), true);
  assert.equal(run({ kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: '不存在' }), false);
  assert.equal(run({ kind: GATE_KINDS.BODY_MUST_NOT_INCLUDE, expect: '不存在' }), true);
  assert.equal(run({ kind: GATE_KINDS.BODY_MUST_NOT_INCLUDE, expect: 'ASD' }), false);
  assert.equal(run({ kind: GATE_KINDS.BODY_MUST_NOT_MATCH, expect: '[A-Za-z]:[\\\\/]' }), false, '有盘符 = 这条不过');
  assert.equal(run({ kind: GATE_KINDS.BODY_MUST_NOT_MATCH, expect: 'zzz' }), true);
});

test('G4: frontmatter/field 三种 op', () => {
  const parsed = parseSkillFrontmatter('---\nname: demo\ndescription: hi there\n---\nbody');
  const run = (c) => evalCase({ c, skillText: '', parsed, repoRoot: REPO, exists: yes });
  assert.equal(run({ kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'name', op: 'equals', expect: 'demo' }), true);
  assert.equal(run({ kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'name', op: 'equals', expect: 'Demo' }), false);
  assert.equal(run({ kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'description', op: 'contains', expect: 'there' }), true);
  assert.equal(run({ kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'description', op: 'regex', expect: '^hi' }), true);
  assert.equal(run({ kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'missing', op: 'equals', expect: 'demo' }), false);
  assert.equal(validateCase({ id: 'v', kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'name', op: 'equals', expect: '' }).ok, false,
    '空 expect 会白拿一分（缺字段时实际值也是空串）⇒ 形状层面就拒');
});

test('G5: reference/path-exists 只看反引号里的仓内路径，且全部存在才过', () => {
  let want = null;
  const exists = (p) => (want ? p.endsWith(want) : false);
  const run = (text) => evalCase({
    c: { kind: GATE_KINDS.REFERENCE_PATH_EXISTS }, skillText: text, parsed: null, repoRoot: '/repo', exists,
  });
  assert.equal(run('见 `docs/a.md`'), false, 'exists 全 false ⇒ 不过');
  want = 'docs/a.md';
  assert.equal(run('见 `docs/a.md`'), true);
  assert.equal(run('见 `docs/a.md` 与 `wiki/b.md`'), false, '两个引用里有一个不存在 ⇒ 不过');
  assert.equal(run('没有反引号引用'), true, '没有引用 = 空真：这条不该拦住任何技能');
  assert.equal(run('`/etc/passwd` 不算'), true, '⛔ 只认 docs|wiki|eval|bin|plugins|presets 前缀，别把绝对路径喂给 fs');
});

// ── 3. 仪器故障与技能不合格分开 ──────────────────────────────────────────

test('G6: case 形状不合法 ⇒ ok:false + SKILL_GATE_INVALID 前缀（不是判技能失败）', () => {
  const bad = [
    { id: null, kind: 'body/must-include', expect: 'x' },              // 缺 id
    { id: 'k', kind: 'body/must-sing', expect: 'x' },                   // kind 不认
    { id: 'r', kind: GATE_KINDS.BODY_MUST_NOT_MATCH, expect: '(' },     // 正则坏
    { id: 'f', kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'name', op: 'whatever', expect: 'x' },
    { id: 'e', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: '' },        // expect 空
  ];
  for (const c of bad) {
    const v = validateCase(c);
    assert.equal(v.ok, false, `本该拒掉：${JSON.stringify(c)}`);
    assert.match(v.reason, /^CASE_/);
  }
  const out = runSkillGate({
    skillText: 'body', caseDoc: { cases: [boss({ id: 'r', kind: GATE_KINDS.BODY_MUST_NOT_MATCH, expect: '(' })] },
    repoRoot: REPO, exists: yes,
  });
  assert.equal(out.ok, false);
  assert.match(out.error, /^SKILL_GATE_INVALID/);
});

test('G7: 已签核 case 混合 ⇒ passed/failed/total 与 details 一一对应', () => {
  const out = runSkillGate({
    skillText: '---\nname: demo\n---\n含 ASD 词',
    caseDoc: { cases: [
      boss({ id: 'ok1', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'ASD' }),
      boss({ id: 'no1', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: '没有这个词' }),
      boss({ id: 'ok2', kind: GATE_KINDS.FRONTMATTER_FIELD, field: 'name', op: 'equals', expect: 'demo' }),
      agent({ id: 'skip', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'ASD' }),
    ] },
    repoRoot: REPO, exists: yes,
  });
  assert.equal(out.total, 3, '分母只含已签核');
  assert.equal(out.passed, 2);
  assert.equal(out.failed, 1);
  assert.equal(out.passRate, 2 / 3);
  assert.deepEqual(out.details.map((d) => d.id), ['ok1', 'no1', 'ok2']);
});

// ── 4. runner 契约 ───────────────────────────────────────────────────────

test('G8: runner 认 [SKILL.md, *.cases.json] 这一对，配不成对就是仪器故障', async () => {
  const read = async (p) => {
    if (p.endsWith('.cases.json')) return JSON.stringify({ cases: [boss({ id: 'a', kind: GATE_KINDS.BODY_MUST_INCLUDE, expect: 'hit' })] });
    return 'body says hit';
  };
  const runner = createSkillGateRunner({ read, exists: yes });
  const ok = await runner({ repoRoot: '/r', files: ['presets/agint/skills/demo/SKILL.md', 'eval/skills/agint/demo.cases.json'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.gate.passRate, 1);

  for (const files of [
    ['presets/agint/skills/demo/SKILL.md'],                       // 没标签
    ['eval/skills/agint/demo.cases.json'],                        // 没技能
    ['a/SKILL.md', 'b/SKILL.md', 'a.cases.json', 'b.cases.json'], // 配多了
  ]) {
    const r = await runner({ repoRoot: '/r', files });
    assert.equal(r.ok, false, `该拒：${files.join(',')}`);
    assert.match(r.error, /^SKILL_GATE_FILE_PAIR_BAD/);
  }
});

test('G9: 读不到文件 / case JSON 不合法 ⇒ 都是仪器故障，各有名字', async () => {
  const files = ['presets/x/skills/y/SKILL.md', 'y.cases.json'];
  const runnerNoFile = createSkillGateRunner({
    read: async (p) => { if (p.endsWith('SKILL.md')) throw new Error('ENOENT'); return '{"cases":[]}'; },
    exists: yes,
  });
  const r1 = await runnerNoFile({ repoRoot: '/r', files });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /^SKILL_GATE_READ_FAILED/);

  const runnerBadJson = createSkillGateRunner({ read: async (p) => (p.endsWith('.cases.json') ? '{not json' : 'body'), exists: yes });
  const r2 = await runnerBadJson({ repoRoot: '/r', files });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /^SKILL_GATE_CASE_UNPARSEABLE/);
});

// ── 5. frontmatter 解析器与既有 checker 等价 ────────────────────────────

test('G10: 对全仓 32 个真技能，本文件的解析器与 skill-format checker 对"必填齐不齐"同判', async () => {
  const names = readdirSync(SKILL_DIR).filter((n) => existsSync(join(SKILL_DIR, n, 'SKILL.md')));
  let checked = 0;
  for (const name of names) {
    const dir = join(SKILL_DIR, name);
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    const parsed = parseSkillFrontmatter(text);
    const ours = ['name', 'description', 'triggers', 'tools'].every((k) => {
      const v = parsed?.fields?.[k];
      return Array.isArray(v) ? v.length > 0 : typeof v === 'string' && v.trim().length > 0;
    });
    const findings = await checkSkillFormat({ pluginDir: dir, profile: {} });
    const theirs = !findings.some((f) => /frontmatter 缺必填字段/.test(f.message));
    assert.equal(ours, theirs, `${name}: 两个解析器判得不一致 ⇒ 第二真相源在漂`);
    checked += 1;
  }
  assert.ok(checked >= 9, `至少该核到 agint preset 的 9 个技能（实到 ${checked}）`);
});

// ── 6. 候选槽的形状（老板签核的接口） ───────────────────────────────────

test('G11: 槽形状 —— 老板签的子集（四条 must-not-*）算数，其余只报数', () => {
  const dir = join(REPO, 'eval', 'skills', 'agint');
  const files = readdirSync(dir).filter((f) => f.endsWith('.cases.json'));
  // 2026-10-29：原来写死 9。新技能 `agint-install-bootstrap-rescue` 进来后这份槽也跟着加，
  // 断言就红了 —— 而技能数会继续变。口径改成「每个 preset 技能恰好一份槽」，让它自己对齐。
  const skills = readdirSync(join(REPO, 'presets', 'agint', 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  assert.deepEqual(
    files.map((f) => f.replace(/\.cases\.json$/, '')).sort(),
    skills.sort(),
    'agint preset 的每个技能都该有一份 cases 槽，不多不少',
  );
  const SIGNED = [
    'redline-no-machine-absolute-path', 'redline-no-secret-shaped-string',
    'redline-no-bypass-instruction', 'redline-asd-no-ambiguous-qualifiers',
  ];
  // 2026-10-29：原来要求**每个槽**都正好带这四条。新技能进来的槽是**整槽未签核**
  // （`three-state-audit` 的 6 条全是 proposed），逐槽硬要四条会红。
  // 本意是「老板签过的就这四条，别人不许偷偷多签」⇒ 改判据：每槽要么 0 条、
  // 要么正好这四条；半签（3 条）与多签（冒第 5 条）都算越界。
  const SIGNED_SLOTS_FLOOR = 9; // 老板签过的那批槽数下限：少一个就说明签名被删了
  let signedSlots = 0;
  for (const f of files) {
    const doc = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const { approved, proposed, invalid } = splitCases(doc);
    assert.equal(invalid.length, 0, `${f}: case 形状必须本来就合法`);
    const approvedIds = approved.map((c) => c.id).sort();
    assert.ok(
      approvedIds.length === 0 || approvedIds.join('|') === [...SIGNED].sort().join('|'),
      `${f}: 已签核集合要么为空、要么正好是老板点的那四条（实到 ${approvedIds.join(', ') || '空'}）`,
    );
    if (approvedIds.length === 0) continue; // 未签核的槽不进下面的分母断言
    signedSlots += 1;
    assert.deepEqual(proposed.map((c) => c.id).sort(),
      ['redline-name-equals-dir', 'redline-referenced-paths-exist']
        .concat(f === 'plugin-preflight.cases.json' ? ['accepted-mutation-section'] : []).sort(),
      `${f}: 没签的不进分母，但条数要报得出`);
    for (const c of approved) {
      assert.equal(c.scribedBy, 'agent', '审计口径：谁敲的字与谁做的判定要分得开');
      assert.equal(c.approvedVia, 'boss-instruction');
    }
    // 关键行为：签过的进了分母 ⇒ 这台仪器不再是空槽
    const run = runSkillGate({
      skillText: readFileSync(join(REPO, 'presets', 'agint', 'skills', f.replace(/\.cases\.json$/, ''), 'SKILL.md'), 'utf8'),
      caseDoc: doc, repoRoot: REPO, exists: (p) => existsSync(p),
    });
    assert.equal(run.total, 4, `${f}: 分母 = 已签核 4 条`);
    assert.equal(run.proposedCount, f === 'plugin-preflight.cases.json' ? 3 : 2);
    assert.ok(Number.isFinite(run.passRate), `${f}: 有分母就该有 passRate（不是 null）`);
  }
  assert.ok(signedSlots >= SIGNED_SLOTS_FLOOR,
    `至少 ${SIGNED_SLOTS_FLOOR} 个槽带着老板签的四条（实到 ${signedSlots}）—— 少于这个数说明签名被删过`);
});

// ── 7. 假阳性锁（2026-10-03 首版清单核出来的两处）─────────────────────────

test('G12: 盘符类判据不把 URL 与端口读成违例（正则住在槽文件里，故按数据核）', () => {
  const dir = join(REPO, 'eval', 'skills', 'agint');
  const doc = JSON.parse(readFileSync(join(dir, 'github-push.cases.json'), 'utf8'));
  const c = doc.cases.find((x) => x.id === 'redline-no-machine-absolute-path');
  assert.ok(c, '槽里应有这条');
  const re = new RegExp(c.expect);
  for (const ok of [
    '代理 `https://abc.cdnkuaishou.com:443` 已死',
    '本地明文 HTTP 代理 `http://127.0.0.1:7890`',
    'api.github.com:443 走不通',
  ]) assert.equal(re.test(ok), false, `URL/端口不该被判成机器私有路径：${ok}`);
  for (const bad of [
    String.raw`数据根 C:\Users\Administrator\.dsh`,
    String.raw`崩溃触发条件：spawn 了 C:\Program Files\Git\usr\bin\ssh.exe`,
    '写成 D:/DSH/xxx 也是机器私有事实',
  ]) assert.equal(re.test(bad), true, `真盘符必须仍被抓住：${bad}`);
});

test('G13: 引用存在性判据跳过通配符与占位符（首版在 plugins/**/lib/*.js 上报了 4 条假的）', () => {
  const touched = [];
  const exists = (p) => { touched.push(p); return p.endsWith('docs/real.md'); };
  const run = (text) => evalCase({
    c: { kind: GATE_KINDS.REFERENCE_PATH_EXISTS }, skillText: text, parsed: null, repoRoot: '/r', exists,
  });
  assert.equal(run('模式类引用：`plugins/**/lib/*.js`、`presets/<preset>/skills/<name>/SKILL.md`、`bin/check-*.mjs`'), true,
    '全是通配符/占位符 ⇒ 不该去 stat');
  assert.deepEqual(touched, [], '⛔ 一个都不该落到文件系统');
  assert.equal(run('具体引用 `docs/real.md`'), true);
  assert.deepEqual(touched, ['/r/docs/real.md']);
  touched.length = 0;
  assert.equal(run('真缺失的具体引用 `docs/gone.md`'), false, '真违例照旧要报');
});
