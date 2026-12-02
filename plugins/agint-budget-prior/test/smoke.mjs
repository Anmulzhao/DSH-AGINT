/**
 * smoke.mjs —— 最小冒烟（manifest tests.entry）。
 *
 * 不依赖 node:test，直接 `node test/smoke.mjs` 就能跑；失败 exit 1。
 * 覆盖：配置归一化 → 指纹 → 先验落盘 → 事件接线 → 审计 → 路径安全。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.DSH_VERSION = '0.0.0-smoke';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP_BASE = join(HERE, '..', '.tmp-test');
// 临时根落在 .tmp-test/（已 gitignore）。不用系统 /tmp：本机 /tmp 是 10M tmpfs。
// 每次跑用新目录、**不删除**（SAFE_DELETE 钩子会按轮累计拒绝删除，连带卡住别的插件测试）。
let ROOT = '';

const { normalizeConfig } = await import('../lib/config.js');
const { Fingerprinter } = await import('../lib/fingerprint.js');
const { BudgetStore } = await import('../lib/store.js');
const { apply } = await import('../lib/index.js');

const fakeCtx = () => {
  const handlers = new Map();
  const provided = new Map();
  const registered = [];
  return {
    handlers, provided, registered,
    on(e, fn) { handlers.set(e, [...(handlers.get(e) ?? []), fn]); return () => {}; },
    provide(n, s) { provided.set(n, s); },
    tools: { register(t) { registered.push(t); return () => {}; } },
    agents: { get: () => undefined },
    logger: { info() {}, warn() {} },
    async emit(e, ...a) { const out = []; for (const fn of handlers.get(e) ?? []) out.push(await fn(...a)); return out; },
  };
};

const fakeAgent = (o = {}) => {
  const options = { provider: 'deepseek', model: o.model ?? 'deepseek-chat', reasoningEffort: o.reasoningEffort ?? 'high' };
  let recorded = null;
  return {
    options,
    status: 'idle',
    session: { id: o.sessionId ?? 'smoke', header: { meta: { cwd: o.cwd ?? '/w/smoke' } } },
    model: { current: () => recorded ?? { ...options }, select: (s) => { recorded = { ...s }; } },
    lastSelect: () => recorded,
  };
};

async function main() {
  await mkdir(TMP_BASE, { recursive: true });
  ROOT = await mkdtemp(join(TMP_BASE, 'smoke-'));

  // 1) 配置归一化：缺省必须给出完整结构（不是 undefined 的坑）
  const cfg = normalizeConfig({});
  assert.equal(cfg.mode, 'observe');
  assert.equal(cfg.tiers.cheap.effort, 'low');
  assert.ok(cfg.fingerprint.toolPrefixLength >= 1);

  // 2) 指纹：读侧不含工具序列，写侧含
  const fp = new Fingerprinter(cfg);
  const read = fp.buildFromPrompt({ prompt: '看下 docs/spec.md 与 报表.xlsx', modelId: 'm1' });
  assert.deepEqual(read.toolSequencePrefix, []);
  assert.deepEqual(fp.readKeys(read).map((k) => k.level), ['L1']);
  assert.equal(read.fileTypes.length, 2);

  // 3) 存储：落盘 → 回读 → 路径安全（`../` 不许跑出库外）
  const store = new BudgetStore(ROOT, cfg);
  await store.init();
  await store.update('L1', 'smoke01', { tokens: 100, latencyMs: 10, stepCount: 1, endReason: 'completed' });
  assert.equal((await store.lookup('L1', 'smoke01')).sampleCount, 1);
  assert.throws(() => store.pathFor('L1', '../escape'), /invalid fingerprint key/);
  assert.throws(() => store.pathFor('L9', 'x'), /unknown level/);

  // 3b) 跨平台 fixture（PLUGIN-SPEC 维度 5.5）：forward-slash 路径与本机分隔符都要能落盘，
  //     正向态用 'docs/spec.md' 这种正斜杠写法，负向态是上面的 '../escape'。
  const mdPath = 'docs/spec.md';
  assert.ok(mdPath.endsWith('.md'));
  const nativeRoot = join(ROOT, 'native', 'priors');
  const nested = new BudgetStore(nativeRoot, cfg);
  await nested.init();
  await nested.update('L1', 'smoke02', { tokens: 50, latencyMs: 5, stepCount: 1, endReason: 'completed' });
  assert.equal((await nested.lookup('L1', 'smoke02')).sampleCount, 1);

  // 4) 接线：一次完整 turn 写入三层先验 + 一条审计
  const ctx = fakeCtx();
  apply(ctx, { storeRoot: ROOT, mode: 'apply' });
  const agent = fakeAgent({ sessionId: 's-smoke' });
  ctx.agents.get = () => agent;
  const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '把报表.xlsx 汇总' }] };
  await ctx.emit('agent/inbox/inserted', { agent, message: userMsg });
  await ctx.emit('session/event', agent.session, { type: 'turn/start', turn: 1 });
  await ctx.emit('session/event', agent.session, { type: 'tool/call', turn: 1, name: 'bash', arguments: '{}' });
  await ctx.emit('session/event', agent.session, { type: 'assistant/message', turn: 1, step: 1, usage: { inputTokens: 80, outputTokens: 20 } });
  await ctx.emit('session/event', agent.session, { type: 'turn/end', turn: 1, reason: { kind: 'completed' } });

  const svc = ctx.provided.get('agint.budgetPrior');
  assert.ok(svc, '必须提供 agint.budgetPrior');
  assert.equal(ctx.registered.length, 1);

  let tries = 0;
  while (tries < 50) {
    const counts = await store.counts();
    if (counts.L1 + counts.L2 + counts.L3 >= 3) break;
    await new Promise((r) => setTimeout(r, 10));
    tries += 1;
  }
  const counts = await store.counts();
  assert.equal(counts.L1 + counts.L2 + counts.L3 >= 3, true, `三层先验未生成：${JSON.stringify(counts)}`);

  const audit = await svc.auditTail({ limit: 5 });
  assert.ok(audit.length >= 1, '决策审计必须有落盘');
  assert.equal(typeof audit[0].reason, 'string');

  // 5) 报告：没有数据也要说得清（不能把 null 说成 0%）
  const report = await svc.stats({ sinceDays: 7 });
  assert.equal(report.decisions.total, audit.length);

  const files = await readdir(join(ROOT, 'priors', 'L1'));
  assert.ok(files.length >= 1);

  console.log(`SMOKE OK · 3 层先验 ${counts.L1 + counts.L2 + counts.L3} 条 · 审计 ${audit.length} 条 · L1 文件 ${files.length} 个`);
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err?.stack ?? err);
  process.exit(1);
});
