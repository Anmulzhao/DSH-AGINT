/**
 * agint-cron 入口接线集成测试（2026-11-12，评估报告 §七 步骤 1）
 *
 * WHY：test/smoke.mjs 是**纯逻辑**测试，从不 import lib/index.js ⇒
 * `ctx.provide('agint.cron', cronService)` 与 ensureEventTriggerAttached()
 * 这段接线此前一次都没被真跑过。单测 event-trigger.test.mjs 只覆盖桥的
 * 纯逻辑，覆盖不了「服务键取没取到 / 订阅挂没挂上 / dispose 收不收得回」。
 *
 * 用最小 fake ctx 直接调 apply()：不挂 cordis、不连 3080、不碰 storages。
 *
 * ⚠️ 2026-11-12：入口另有 `config.eventTrigger.enabled !== true ⇒ return` 的
 *    默认关闭守卫（并发写者加，理由：事件触发属行为变更，默认零风险）。
 *    所以验「事件桥真挂上」的用例必须显式传 { eventTrigger: { enabled: true } }；
 *    另留一条用例把「默认关闭」本身钉住，免得有人悄悄改默认值而无人察觉。
 *    ⛔ 本测试不判断开关该开该关 —— 那是配置决策，由人拍板。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';

const ENABLED = { eventTrigger: { enabled: true } };

function makeCtx({ bus = true } = {}) {
  const provided = new Map();
  const disposers = [];
  const subs = [];
  const offs = [];
  const services = bus
    ? {
      'agint.eventBus.subscribe': (sub, handler) => {
        subs.push({ sub, handler });
        return () => offs.push(sub.subscriber);
      },
      'agint.eventBus.inspect': () => [],
      'agint.eventBus.publish': async () => ({ accepted: true }),
    }
    : {};

  const ctx = {
    storageDomain: {
      open: () => Promise.resolve({
        table: () => ({
          // ⛔ entries() 返回 [key,value] 元组迭代器，不是数组
          entries: () => [][Symbol.iterator](),
          get: async () => null,
          put: async () => {},
          delete: async () => {},
          size: () => 0,
        }),
        close: async () => {},
      }),
    },
    // cordis effect：兼容「fn 返回 disposer」与「fn 自身即 disposer」两种写法
    effect: (fn) => {
      const d = fn();
      disposers.push(typeof d === 'function' ? d : fn);
    },
    setInterval: () => ({ dispose() {} }),
    get: (key) => services[key] ?? null,
    provide: (key, value) => { provided.set(key, value); },
  };
  return { ctx, provided, disposers, subs, offs };
}

const cleanup = (disposers) => {
  for (const d of disposers) { try { d(); } catch { /* ignore */ } }
};

test('默认关闭：未显式开启 eventTrigger.enabled 时不挂事件桥，cron 兜底照常', () => {
  const { ctx, provided, subs, disposers } = makeCtx({ bus: true });
  try {
    apply(ctx, {});
    const svc = provided.get('agint.cron');
    assert.ok(svc, 'agint.cron 必须 provide');
    assert.equal(svc.eventTrigger.status().attached, false);
    assert.equal(subs.length, 0, '默认关闭时不得产生任何事件总线订阅');
    assert.ok(svc.list().length >= 27, 'cron job 表完整，兜底不丢');
    assert.equal(typeof svc.runNow, 'function');
    assert.equal(typeof svc.health, 'function');
  } finally {
    cleanup(disposers);
  }
});

test('总线可用：apply 后 agint.cron 提供 eventTrigger 面，且两条订阅真挂上', () => {
  const { ctx, provided, subs, disposers } = makeCtx({ bus: true });
  try {
    apply(ctx, ENABLED);
    const svc = provided.get('agint.cron');
    assert.ok(svc, 'agint.cron 必须 provide');
    const s = svc.eventTrigger.status();
    assert.equal(s.attached, true);
    assert.equal(s.subscribed, 2);
    assert.equal(s.cronRetained, true, '事件快路径不得删 cron');
    assert.deepEqual(
      subs.map((x) => x.sub.topics[0]),
      ['input.signal.host.skills-change', 'curator.run-completed'],
    );
    assert.ok(svc.list().length >= 27, 'cron job 表仍完整');
    assert.equal(typeof svc.runNow, 'function');
    assert.equal(typeof svc.health, 'function');
  } finally {
    cleanup(disposers);
  }
});

test('总线缺席：软降级 attached:false，cron 服务完整可用（兜底不丢）', () => {
  const { ctx, provided, disposers } = makeCtx({ bus: false });
  try {
    apply(ctx, ENABLED);
    const svc = provided.get('agint.cron');
    assert.ok(svc);
    const s = svc.eventTrigger.status();
    assert.equal(s.attached, false);
    assert.equal(s.cronRetained, true);
    assert.ok(s.reason.includes('cron 兜底照常'));
    assert.ok(svc.list().length >= 27);
    assert.equal(typeof svc.runNow, 'function');
  } finally {
    cleanup(disposers);
  }
});

test('真实事件经入口订阅入队：pending=true + 5s 去抖 timer 排上', () => {
  const { ctx, provided, subs, disposers } = makeCtx({ bus: true });
  try {
    apply(ctx, ENABLED);
    const svc = provided.get('agint.cron');
    const handler = subs.find(
      (x) => x.sub.topics.includes('input.signal.host.skills-change'),
    )?.handler;
    assert.equal(typeof handler, 'function', 'skills-change 必须有订阅者');

    handler({ topic: 'input.signal.host.skills-change', payload: { hostEvent: 'skills/change' } });
    const s = svc.eventTrigger.status();
    const c = s.triggers.find((t) => t.jobId === 'curator-weekly');
    assert.equal(c.pending, true);
    assert.equal(c.timer, true, '5s 去抖 timer 已排上');

    // dry-run 的 run-completed 不该排 evolve-review 的 timer
    const doneHandler = subs.find((x) => x.sub.topics.includes('curator.run-completed'))?.handler;
    doneHandler({ topic: 'curator.run-completed', payload: { dryRun: true } });
    const e = svc.eventTrigger.status().triggers.find((t) => t.jobId === 'evolve-review');
    assert.equal(e.pending, false);
  } finally {
    cleanup(disposers); // 取消挂起的 5s timer，避免测试进程被拖住
  }
});

test('dispose 收回两条订阅与挂起 timer，不留野订阅', () => {
  const { ctx, provided, subs, offs, disposers } = makeCtx({ bus: true });
  apply(ctx, ENABLED);
  const handler = subs.find(
    (x) => x.sub.topics.includes('input.signal.host.skills-change'),
  ).handler;
  handler({ topic: 'input.signal.host.skills-change', payload: {} });
  assert.equal(offs.length, 0);
  cleanup(disposers);
  assert.equal(offs.length, 2, '两条订阅各自 unsubscribe');
  const s = provided.get('agint.cron').eventTrigger.status();
  assert.equal(s.attached, false);
});

test('config schema 不剥离 eventTrigger：patch.yml 里的开关真能到 apply', async () => {
  // ⛔ 为什么要这条：上面 5 条用例走 apply(ctx, cfg)，绕过了 cordis 的 zod 解析。
  //   zod object 默认 strip 未声明键 ⇒ 漏声明 schema 时，patch.yml 里写了
  //   eventTrigger.enabled: true 也会在 apply 里变成 undefined，桥永远不挂，
  //   而「接线代码在、用例全绿」看起来一切正常。2026-12-01 实测确认过这个洞。
  const { Config } = await import('../lib/index.js');
  const parsed = Config.parse({ eventTrigger: { enabled: true } });
  assert.equal(parsed.eventTrigger?.enabled, true, 'eventTrigger 必须声明在 Config 里');
});

// ── 挂载期竞态：取不到 subscribe 之后必须自己接上（2026-12-03，提案 268d0850）──
//
// ⛔ 这条用例针对的是一起 16 天无人发现的静默故障：apply 期 `ctx.get` 取一次，
//    取不到就永久 attached=false、只有一行 console.warn。生产实况（2026-11-17 起）
//    的 deliveries 里只剩 agint-curator，skills-change 事件 16 天没进过 agint-cron。
//    修法是「可用即挂 + 退避重试」—— 本用例把 bus 的 provide 推迟到 apply 之后，
//    断言它**在同一个进程内**自己接上了，且重试是幂等的（不重复订阅）。
test('挂载期取不到 subscribe ⇒ 退避重试，bus 就绪后自动挂上（幂等，不重复订阅）', () => {
  const provided = new Map();
  const disposers = [];
  const subs = [];
  const timers = [];
  let busReady = false;
  const busServices = () => (busReady
    ? {
      'agint.eventBus.subscribe': (sub, handler) => {
        subs.push({ sub, handler });
        return () => {};
      },
      'agint.eventBus.inspect': () => [],
      'agint.eventBus.publish': async () => ({ accepted: true }),
    }
    : {});

  const ctx = {
    storageDomain: {
      open: () => Promise.resolve({
        table: () => ({
          entries: () => [][Symbol.iterator](),
          get: async () => null,
          put: async () => {},
          delete: async () => {},
          size: () => 0,
        }),
        close: async () => {},
      }),
    },
    effect: (fn) => { const d = fn(); disposers.push(typeof d === 'function' ? d : fn); },
    setInterval: () => ({ dispose() {} }),
    // 可控时钟：apply 期排下的重试不真跑，由用例手动触发
    setTimeout: (fn, ms) => {
      const h = { fn, ms, dispose() { h.cancelled = true; } };
      timers.push(h);
      return h;
    },
    get: (key) => busServices()[key] ?? null,
    provide: (key, value) => { provided.set(key, value); },
  };

  try {
    apply(ctx, ENABLED);
    const svc = provided.get('agint.cron');
    const first = svc.eventTrigger.status();
    assert.equal(first.attached, false, 'apply 期取不到 service ⇒ 先不挂');
    assert.equal(first.phase, 'pending');
    assert.equal(first.attempts, 1);
    assert.ok(first.nextRetryAt, '必须留下重试时刻（否则人只能翻 stdout）');
    assert.match(first.lastError, /subscribe/);
    assert.equal(first.cronRetained, true, '降级期间 cron 兜底照常');
    assert.equal(subs.length, 0);

    // bus 迟到的 provide
    busReady = true;
    const pending = timers.filter((t) => !t.cancelled && !t.fired);
    assert.ok(pending.length >= 1, '必须排了重试 timer');
    pending[0].fired = true;
    pending[0].fn();

    const second = svc.eventTrigger.status();
    assert.equal(second.attached, true, '重试必须真的挂上，而不是再记一行 warn');
    assert.equal(second.phase, 'attached');
    assert.equal(second.attempts, 2);
    assert.ok(second.attachedAt);
    assert.equal(second.nextRetryAt, null, '挂上后不得再排重试');
    assert.equal(subs.length, 2, '两条订阅各挂一次');

    // 幂等：再补挂不得重复订阅
    assert.equal(svc.eventTrigger.attachNow(), true);
    assert.equal(subs.length, 2, '已挂上时 attachNow 必须幂等');
  } finally {
    cleanup(disposers);
  }
});

// ── 运行时门禁：开关开着但桥没挂上必须能被读数看见（check-A）──────────────
test('health() 在「开关开着但桥未挂上」时给 blocking 缺陷（不改 healthy 语义）', () => {
  const { ctx, provided, disposers } = makeCtx({ bus: false });
  try {
    apply(ctx, ENABLED);
    const svc = provided.get('agint.cron');
    const h = svc.health();
    assert.equal(h.eventTrigger.enabled, true);
    assert.equal(h.eventTrigger.ok, false);
    assert.equal(h.blocking.length, 1);
    assert.equal(h.blocking[0].id, 'event-trigger');
    // ⛔ healthy 只管调度时效（老板 2026-10-07 拍板 + run-state-accounting 用例钉着）
    assert.equal(h.healthy, h.issues.length === 0, 'healthy 不许被缺陷维度改写');
  } finally {
    cleanup(disposers);
  }
});

test('未启用时 health() 不报缺陷，也未启用不算「坏了」', () => {
  const { ctx, provided, disposers } = makeCtx({ bus: true });
  try {
    apply(ctx, {});
    const h = provided.get('agint.cron').health();
    assert.equal(h.eventTrigger.enabled, false);
    assert.equal(h.eventTrigger.ok, true);
    assert.deepEqual(h.blocking, []);
  } finally {
    cleanup(disposers);
  }
});
