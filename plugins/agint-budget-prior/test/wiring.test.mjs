/**
 * 接线测试：用假 ctx / 假 agent 把 apply() 真正跑起来。
 *
 * 这一组是「代码写对了但没接上」的唯一防线 —— 单测全绿而事件名写错、
 * waterfall 不调 next、审计没落盘，都是这个仓踩过的真实失效。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { makeFakeAgent, makeFakeCtx, tmpRoot, userMessage } from './_helpers.mjs';
import { Fingerprinter } from '../lib/fingerprint.js';
import { BudgetStore } from '../lib/store.js';
import { normalizeConfig } from '../lib/config.js';
import { REASON } from '../lib/constants.js';

process.env.DSH_VERSION = '0.0.0-bp-test';

const { apply } = await import('../lib/index.js');

const SAMPLE = { tokens: 900, latencyMs: 400, stepCount: 1, usd: null, endReason: 'completed' };

async function waitFor(fn, { tries = 60, delay = 10 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, delay));
  }
  return false;
}

function rawConfig(storeRoot, over = {}) {
  return { storeRoot, ...over };
}

/** 预置一条「已经学够」的先验，让读取路径能走到 apply 分支。 */
async function seedPrior(storeRoot, { prompt, cwd, model, samples = 30, tokens = 3000 }) {
  const cfg = normalizeConfig(rawConfig(storeRoot));
  const fp = new Fingerprinter(cfg);
  const read = fp.buildFromPrompt({
    prompt,
    skills: [],
    attachmentCount: 0,
    workspaceId: cwd,
    modelId: model,
    modelVersion: model,
    harnessVersion: process.env.DSH_VERSION,
  });
  const { key } = fp.readKeys(read)[0];
  const store = new BudgetStore(storeRoot, cfg);
  await store.init();
  for (let i = 0; i < samples; i += 1) {
    await store.update('L1', key, { ...SAMPLE, tokens });
  }
  return { key, store };
}

test('apply 注册三个监听器 + 提供服务 + 注册工具', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root));
    assert.ok(ctx.handlers.has('session/event'), '必须订阅会话事件流（写入路径）');
    assert.ok(ctx.handlers.has('agent/inbox/inserted'), '必须订阅新提示入队（读取路径 A）');
    assert.ok(ctx.handlers.has('agent/pre-step'), '必须订阅 pre-step（读取路径 B）');
    assert.ok(ctx.provided.has('agint.budgetPrior'), '必须提供跨插件服务');
    assert.equal(ctx.registered.length, 1);
    assert.equal(ctx.registered[0].name, 'budget_prior_report');
  } finally { await cleanup(); }
});

test('写入路径：turn/start→tool/call→assistant/message→turn/end 生成三层先验', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root));
    const agent = makeFakeAgent({ sessionId: 's-w', cwd: '/w/write', model: 'deepseek-chat' });
    ctx.agents.get = () => agent;

    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage('把报表.xlsx 汇总一下') });
    await ctx.emit('session/event', agent.session, { type: 'turn/start', turn: 1 });
    await ctx.emit('session/event', agent.session, { type: 'tool/call', turn: 1, step: 1, name: 'bash', arguments: '{"cmd":"ls"}' });
    await ctx.emit('session/event', agent.session, {
      type: 'assistant/message', turn: 1, step: 1, usage: { inputTokens: 700, outputTokens: 300 },
    });
    await ctx.emit('session/event', agent.session, { type: 'turn/end', turn: 1, reason: { kind: 'completed' } });

    const ok = await waitFor(async () => {
      const counts = await (async () => {
        let n = 0;
        for (const level of ['L1', 'L2', 'L3']) {
          try { n += (await readdir(join(root, 'priors', level))).filter((f) => f.endsWith('.json')).length; } catch { /* 目录可能还没建 */ }
        }
        return n;
      })();
      return counts >= 3;
    });
    assert.equal(ok, true, '三层都该各写一条先验');

    const svc = ctx.provided.get('agint.budgetPrior');
    const rows = await svc.listPriors({ limit: 10 });
    assert.equal(rows.length, 3);
    for (const p of rows) {
      assert.equal(p.sampleCount, 1);
      assert.equal(Math.round(p.cost.tokens.p50), 1000);
      assert.equal(p.quality.successRate, 1);
    }
  } finally { await cleanup(); }
});

test('写入路径（真实 SessionEvent 信封 + PTC 嵌套调用）也产出三层先验', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root));
    const agent = makeFakeAgent({ sessionId: 's-ptc', cwd: '/w/ptc', model: 'deepseek-chat' });
    ctx.agents.get = () => agent;

    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage('用 PTC 跑一批文件') });
    // 真实宿主事件是 { type, seq, time, data } 信封（dsh session/src/types.ts SessionEvent），
    // 不是上面测试里摊平的形态。PTC 的嵌套调用记在 tool/ptc-dispatch-start，且不带 turn。
    await ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } });
    await ctx.emit('session/event', agent.session, { type: 'tool/call', seq: 1, time: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'run_code', arguments: '{"code":"..."}' } });
    await ctx.emit('session/event', agent.session, { type: 'tool/ptc-dispatch-start', seq: 2, time: 3, data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:0', name: 'bash', arguments: { command: 'ls' } } });
    await ctx.emit('session/event', agent.session, { type: 'tool/ptc-dispatch', seq: 3, time: 4, data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:0', name: 'bash', arguments: { command: 'ls' }, isError: false, content: [{ type: 'text', text: 'ok' }] } });
    await ctx.emit('session/event', agent.session, { type: 'assistant/message', seq: 4, time: 5, data: { turn: 1, step: 1, usage: { inputTokens: 700, outputTokens: 300 } } });
    await ctx.emit('session/event', agent.session, { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'completed' } } });

    const ok = await waitFor(async () => {
      let n = 0;
      for (const level of ['L1', 'L2', 'L3']) {
        try { n += (await readdir(join(root, 'priors', level))).filter((f) => f.endsWith('.json')).length; } catch { /* 目录可能还没建 */ }
      }
      return n >= 3;
    });
    assert.equal(ok, true, '真实信封 + PTC 事件下写入路径必须产出三层先验');

    const rows = await ctx.provided.get('agint.budgetPrior').listPriors({ limit: 10 });
    assert.equal(rows.length, 3);
    for (const p of rows) {
      assert.equal(p.sampleCount, 1);
      assert.equal(Math.round(p.cost.tokens.p50), 1000);
    }
  } finally { await cleanup(); }
});

test('没有 usage 的 turn 不写先验（绝不记 0）', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root));
    const agent = makeFakeAgent({ sessionId: 's-n', cwd: '/w/nousage' });
    ctx.agents.get = () => agent;

    await ctx.emit('session/event', agent.session, { type: 'turn/start', turn: 1 });
    await ctx.emit('session/event', agent.session, { type: 'turn/end', turn: 1, reason: { kind: 'completed' } });

    await new Promise((r) => setTimeout(r, 60));
    for (const level of ['L1', 'L2', 'L3']) {
      let files = [];
      try { files = await readdir(join(root, 'priors', level)); } catch { /* 可能不存在 */ }
      assert.deepEqual(files.filter((f) => f.endsWith('.json')), []);
    }
    const status = await ctx.provided.get('agint.budgetPrior').status();
    assert.equal(status.counters.droppedSamples, 1);
  } finally { await cleanup(); }
});

test('读取路径 A：无先验时记 no_prior 且不改写', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { mode: 'apply' }));
    const agent = makeFakeAgent({ sessionId: 's-a', cwd: '/w/a' });
    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage('随便聊聊') });

    const ok = await waitFor(async () => (await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 })).length > 0);
    assert.equal(ok, true);
    const [line] = await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 });
    assert.equal(line.reason, REASON.NO_PRIOR);
    assert.equal(line.matchedLevel, 'L0');
    assert.equal(agent.lastSelect(), null, '没有先验就绝不能动模型');
  } finally { await cleanup(); }
});

test('读取路径 B（apply 模式）：命中先验 → 降档并落审计', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const prompt = '把报表.xlsx 汇总一下';
    const cwd = '/w/apply';
    const model = 'deepseek-chat';
    await seedPrior(root, { prompt, cwd, model, samples: 30, tokens: 3000 });

    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { mode: 'apply' }));
    const agent = makeFakeAgent({ sessionId: 's-b', cwd, model, reasoningEffort: 'high' });
    ctx.agents.get = () => agent;

    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage(prompt) });
    await ctx.emit('session/event', agent.session, { type: 'turn/start', turn: 1 });

    const next = async () => ({ kind: 'enter', messages: [] });
    const out = await ctx.emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [], modelSelection: {} }, next);
    assert.equal(out.length, 1, 'waterfall 必须交回控制流');
    assert.equal(out[0].kind, 'enter', 'next() 的返回值要原样传下去');

    const sel = agent.lastSelect();
    assert.ok(sel, '命中先验后应该 select');
    assert.equal(sel.model, model, '默认不换模型（tiers.*.model 为 null）');
    assert.equal(sel.reasoningEffort, 'low', 'cheap 档对应 low');

    const tail = await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 10 });
    assert.ok(tail.some((r) => r.reason === REASON.PRIOR_DOWNGRADE && r.detail.applied === true));
  } finally { await cleanup(); }
});

test('观察模式：命中先验也只记审计，不改写', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const prompt = '把报表.xlsx 汇总一下';
    const cwd = '/w/observe';
    const model = 'deepseek-chat';
    await seedPrior(root, { prompt, cwd, model, samples: 30, tokens: 3000 });

    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { mode: 'observe' }));
    const agent = makeFakeAgent({ sessionId: 's-c', cwd, model, reasoningEffort: 'high' });
    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage(prompt) });

    const ok = await waitFor(async () => (await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 })).length > 0);
    assert.equal(ok, true);
    const [line] = await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 });
    assert.equal(line.reason, REASON.OBSERVE_MODE);
    assert.equal(line.detail.applied, false);
    assert.ok(line.detail.target === undefined || line.detail.applied === false);
    assert.equal(agent.lastSelect(), null);
  } finally { await cleanup(); }
});

test('enabled=false 完全不记审计（插件关闭 = 无决策）', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { enabled: false, mode: 'apply' }));
    const agent = makeFakeAgent({ sessionId: 's-d', cwd: '/w/off' });
    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage('x') });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 }), []);
  } finally { await cleanup(); }
});

test('人工覆盖压过自动学习：先验说 cheap，覆盖说 strong', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const prompt = '把报表.xlsx 汇总一下';
    const cwd = '/w/over';
    const model = 'deepseek-chat';
    const { key } = await seedPrior(root, { prompt, cwd, model, samples: 40, tokens: 500 });

    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { mode: 'apply' }));
    const svc = ctx.provided.get('agint.budgetPrior');
    await svc.setOverride({ key, tier: 'strong', effort: 'high', note: '这类任务手工定为强档' });

    const agent = makeFakeAgent({ sessionId: 's-e', cwd, model, reasoningEffort: 'low' });
    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage(prompt) });

    const ok = await waitFor(() => Boolean(agent.lastSelect()));
    assert.equal(ok, true, '覆盖应该让它升级到 high');
    assert.equal(agent.lastSelect().reasoningEffort, 'high');
  } finally { await cleanup(); }
});

test('用户手选模型（不在 tiers 里）时统计不覆盖', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const prompt = '把报表.xlsx 汇总一下';
    const cwd = '/w/manual';
    const model = 'deepseek-chat';
    // 先验按模型分桶：要验证「用户手选模型不该被覆盖」，先验必须建在**同一个**模型上
    await seedPrior(root, { prompt, cwd, model: 'user-picked-model', samples: 40, tokens: 500 });

    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, {
      mode: 'apply',
      tiers: { cheap: { model: 'cheap-x', effort: 'low' }, mid: { model: null, effort: null }, strong: { model: 'strong-x', effort: 'high' } },
    }));
    const agent = makeFakeAgent({ sessionId: 's-f', cwd, model: 'user-picked-model', reasoningEffort: 'high' });
    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage(prompt) });

    const ok = await waitFor(async () => (await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 })).length > 0);
    assert.equal(ok, true);
    const [line] = await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 });
    assert.equal(line.reason, REASON.USER_OVERRIDE);
    assert.equal(agent.lastSelect(), null);
  } finally { await cleanup(); }
});

test('运行中（running）的注入消息不单独决策，交给 pre-step', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { mode: 'apply' }));
    const agent = makeFakeAgent({ sessionId: 's-g', cwd: '/w/busy', status: 'running' });
    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage('补充上下文：文件已变更') });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(await ctx.provided.get('agint.budgetPrior').auditTail({ limit: 5 }), []);
  } finally { await cleanup(); }
});

test('status/report 能把「有插件没数据」说清楚', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root));
    const svc = ctx.provided.get('agint.budgetPrior');
    const status = await svc.status();
    assert.equal(status.mode, 'observe');
    assert.equal(status.store.status, 'EMPTY');
    const report = await svc.stats({ sinceDays: 7 });
    assert.equal(report.decisions.total, 0);
    assert.equal(report.decisions.priorHitRate, null);
  } finally { await cleanup(); }
});

test('setMode / setEnabled 运行期生效', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root));
    const svc = ctx.provided.get('agint.budgetPrior');
    assert.equal(svc.setMode({ mode: 'apply' }).mode, 'apply');
    assert.throws(() => svc.setMode({ mode: 'turbo' }), /observe\|apply\|off/);
    assert.equal(svc.setEnabled({ enabled: false }).enabled, false);
  } finally { await cleanup(); }
});

test('人工覆盖可以压过冷启动（人拍板的降级不该被棘轮挡回）', async () => {
  const { decide } = await import('../lib/index.js');
  const { emptyPrior } = await import('../lib/constants.js');
  const empty = emptyPrior('k', 'L1');
  const current = { provider: 'p', model: 'm', reasoningEffort: 'high' };
  const v = decide({
    fp: { skillNames: [] },
    prior: empty,
    level: 'L1',
    triedLevels: ['L1'],
    current,
    cfg: normalizeConfig({ mode: 'apply' }),
    override: { key: 'k', tier: 'cheap', effort: 'low', level: 'L1' },
  });
  assert.equal(v.apply, true);
  assert.equal(v.reason, REASON.PRIOR_DOWNGRADE);
  assert.equal(v.target.reasoningEffort, 'low');
});

test('allowDowngrade=false 是总闸：人工覆盖的降级同样拦', async () => {
  const { decide } = await import('../lib/index.js');
  const { emptyPrior } = await import('../lib/constants.js');
  const v = decide({
    fp: { skillNames: [] },
    prior: emptyPrior('k', 'L1'),
    level: 'L1',
    triedLevels: ['L1'],
    current: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    cfg: normalizeConfig({ mode: 'apply', safety: { allowDowngrade: false } }),
    override: { key: 'k', tier: 'cheap', effort: 'low', level: 'L1' },
  });
  assert.equal(v.apply, false);
  assert.equal(v.reason, REASON.SAFETY_GATE_BLOCKED);
});

/** 造一个「先验建议降档」的场景：便宜样本攒够，当前档位是 high。 */
async function seedCheap(root, { prompt = '把报表.xlsx 汇总一下', cwd = '/w/scope', model = 'deepseek-chat' } = {}) {
  await seedPrior(root, { prompt, cwd, model, samples: 40, tokens: 500 });
  return { prompt, cwd, model };
}

test('子代理默认不读不写（省钱逻辑不许碰自我进化）', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const { prompt, cwd, model } = await seedCheap(root);
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { mode: 'apply' }));
    const sub = makeFakeAgent({ sessionId: 's-sub', cwd, model, meta: { origin: 'subagent' } });
    ctx.agents.get = () => sub;
    const svc = ctx.provided.get('agint.budgetPrior');

    await ctx.emit('agent/inbox/inserted', { agent: sub, message: userMessage(prompt) });
    assert.equal(sub.lastSelect(), null, '子代理的档位不该被自动改写');
    assert.equal((await svc.auditTail({ limit: 5 })).length, 0, '不该产生决策审计');

    // 写入路径同样跳过：子代理样本不入库，避免污染交互会话的 L1/L0 先验
    await ctx.emit('session/event', sub.session, { type: 'turn/start', turn: 1 });
    await ctx.emit('session/event', sub.session, { type: 'assistant/message', turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 10 } });
    await ctx.emit('session/event', sub.session, { type: 'turn/end', turn: 1, reason: { kind: 'completed' } });
    await new Promise((r) => setTimeout(r, 60));

    const st = await svc.status();
    assert.equal(st.counters.skippedSubagentDecisions, 1);
    assert.equal(st.counters.skippedSubagentSamples, 1);
    assert.equal(st.scope.includeSubagents, false);
  } finally { await cleanup(); }
});

test('scope.includeSubagents=true 时子代理才纳入（显式开启才付这个代价）', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const { prompt, cwd, model } = await seedCheap(root, { cwd: '/w/scope2' });
    const ctx = makeFakeCtx();
    apply(ctx, rawConfig(root, { mode: 'apply', scope: { includeSubagents: true } }));
    const sub = makeFakeAgent({ sessionId: 's-sub2', cwd, model, meta: { origin: 'subagent' } });
    ctx.agents.get = () => sub;

    await ctx.emit('agent/inbox/inserted', { agent: sub, message: userMessage(prompt) });
    // pre-step 是 waterfall，会 await 决策；inbox 那条是 fire-and-forget，断言要等前者
    await ctx.emit('agent/pre-step', { agent: sub, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    assert.equal(sub.lastSelect()?.reasoningEffort, 'low');
  } finally { await cleanup(); }
});

test('self-model 否决：域被判定 CANNOT 时不降档，原因单独可数', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const { prompt, cwd, model } = await seedCheap(root, { cwd: '/w/veto' });
    const ctx = makeFakeCtx();
    ctx.setService('agint.selfModel', {
      snapshot: async () => ({ capabilities: [{ domain: 'integration', status: 'CANNOT', confidence: 0.5 }] }),
    });
    apply(ctx, rawConfig(root, {
      mode: 'apply',
      selfModel: { enabled: true, minConfidence: 0.4, domainHints: { xlsx: 'integration' } },
    }));
    const agent = makeFakeAgent({ sessionId: 's-veto', cwd, model, reasoningEffort: 'high' });
    ctx.agents.get = () => agent;
    const svc = ctx.provided.get('agint.budgetPrior');

    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage(prompt) });
    await ctx.emit('agent/pre-step', { agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    assert.equal(agent.lastSelect(), null, '被否决就不该改档');

    const [rec] = await svc.auditTail({ limit: 1 });
    assert.equal(rec.reason, REASON.SELF_MODEL_VETO);
    assert.equal(rec.detail.selfModel.checked, true);
    assert.equal(rec.detail.selfModel.domain, 'integration');
    // inbox（fire-and-forget）+ pre-step 各判一次，这个假宿主里会记两次；
    // 断言用 >=1：真实宿主同一 turn 也至少会被拦一次，关键是「一次都没漏」。
    assert.ok((await svc.status()).counters.selfModelVetoes >= 1);
  } finally { await cleanup(); }
});

test('self-model 没映射时 fail-open：不否决，但把 unmapped 记出来', async () => {
  const { root, cleanup } = await tmpRoot('wire-');
  try {
    const { prompt, cwd, model } = await seedCheap(root, { cwd: '/w/nomap' });
    const ctx = makeFakeCtx();
    ctx.setService('agint.selfModel', {
      snapshot: async () => ({ capabilities: [{ domain: 'integration', status: 'CANNOT', confidence: 0.9 }] }),
    });
    apply(ctx, rawConfig(root, { mode: 'apply' }));
    const agent = makeFakeAgent({ sessionId: 's-nomap', cwd, model, reasoningEffort: 'high' });
    ctx.agents.get = () => agent;
    const svc = ctx.provided.get('agint.budgetPrior');

    await ctx.emit('agent/inbox/inserted', { agent, message: userMessage(prompt) });
    await ctx.emit('agent/pre-step', { agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    assert.equal(agent.lastSelect()?.reasoningEffort, 'low', '没映射就不该假装查过');
    const st = await svc.status();
    assert.ok(st.counters.selfModelUnmapped >= 1);
    assert.equal(st.counters.selfModelVetoes, 0);
  } finally { await cleanup(); }
});
