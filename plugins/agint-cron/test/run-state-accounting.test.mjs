/**
 * cron 运行状态记账：失败不许落成 ok（2026-10-07 假绿事故）。
 *
 * 为什么需要测这个：生产存储 DSH_HOME/storages/agint_cron.json 的
 * cron_state['skill-autocreate-aggregate'] 同一条记录里写着
 *   lastResult = 'ok'
 *   lastError  = "EPERM: operation not permitted, rename ...agint_skill_autocreate.json"
 * 而 cron_health 报 healthy。根因：runOne 的 catch 分支只写 job.lastError，
 * 不清上一次成功留下的 job.lastResult；落盘时两个字段各写各的，
 * 读侧 list() 的 lastOk 又先判 lastResult —— 于是一轮真实失败被记成成功。
 *
 * 这里盯的是**行为**，不是字符串：把 runOne / persistJobState / health 从模块里
 * 源码提取出来，用 new Function 构造自包含环境后真跑一遍。
 * 断言常量或断言源码文本都证明不了本 bug —— 本 bug 就是「文本看着对，跑起来错」。
 *
 * 第一组判据（落盘记账，每条都有正例 + 负例，防"永远有信号"的反向失明）：
 *   1. action 成功 → lastResult 有值、lastError 为 null、落盘 lastResult='ok'
 *   2. action 抛错 → lastResult 必须被清成 null（回归点，删掉这行本测试变红）
 *   3. 落盘时 lastError 优先：失败轮 lastResult 落 'error' 而非 'ok'
 *   4. list() 的 lastOk 错误优先：有 lastError 一律 false
 *
 * 第二组判据（health() 的 failures 通道 —— 老板 2026-10-07 拍板「只报不拦」）：
 *   5. 上轮失败的 job 进 failures，**不进 issues** —— healthy 语义不许被改
 *   6. 每个 job 的 status 带自己的 lastError
 *   7. 工具面 render 必须消费 failures（接了不消费 = 新的观测侧假绿）
 *
 * 第三组判据（health() 的失效两维度 —— 提案 cdf41d63，2026-11-08）：
 *   8. health() 同时给 staleOverdue（过期未跑）与 staleInactive（久未活动）
 *   9. 久未活动用真实调度周期，周期从「上次运行 → 下一次应触发」推
 *  10. healthy 仍只看过期维度（久未活动是观测，不改 healthy）
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { classifyInactivity } from '../lib/staleness.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const CRON_LIB = join(HERE, '..', 'lib', 'index.js');
const src = readFileSync(CRON_LIB, 'utf8');

/**
 * 从源码里提取一个具名函数，跳过注释与字符串字面量再配平花括号。
 * 跳过是必需的：函数体内的注释会随修复不断增补，里面出现一个 `{`
 * 就会让朴素的配平计数提前归零，测试报"找不到函数"而不是报真 bug。
 */
function extractFunction(source, header) {
  const start = source.indexOf(header);
  assert.ok(start > 0, `找不到 ${header} —— 改它之前先确认签名没变`);
  const bodyStart = source.indexOf('{', start);
  assert.ok(bodyStart > 0, `${header} 找不到函数体起点`);

  let depth = 0;
  let i = bodyStart;
  let inLine = false;
  let inBlock = false;
  let quote = null;

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];

    if (inLine) {
      if (c === '\n') inLine = false;
      i++;
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') { inBlock = false; i += 2; continue; }
      i++;
      continue;
    }
    if (quote) {
      if (c === '\\') { i += 2; continue; }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '/' && next === '/') { inLine = true; i += 2; continue; }
    if (c === '/' && next === '*') { inBlock = true; i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; i++; continue; }

    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
    i++;
  }
  throw new Error(`${header} 花括号配平失败 —— 源码可能被改坏`);
}

const runOneSrc = extractFunction(src, 'async function runOne(');
const persistSrc = extractFunction(src, 'async function persistJobState(');
const listBodySrc = extractFunction(src, 'list() {');
// `health() {…}` 是对象方法简写，提取出来不能直接当表达式求值 —— 加 `function ` 前缀
// 变成具名函数表达式，`return (function health(){…})` 才合法（方法简写会 SyntaxError）。
const healthSrc = 'function ' + extractFunction(src, 'health() {');
const toolsSrc = readFileSync(join(HERE, '..', 'lib', 'tools.js'), 'utf8');

// 摘要走真实现（照抄 summary-channel.test.mjs 的提取法）——桩摘要会让
// "成功轮摘要照常落盘" 这条判据变成自证，测不出 persistJobState 有没有接线。
const SUMMARY_MAX_BYTES = 2000;
const PREVIEW_MAX = 10;
const summarizeResult = new Function(
  'SUMMARY_MAX_BYTES', 'PREVIEW_MAX', `return (${extractFunction(src, 'function summarizeResult(')});`,
)(SUMMARY_MAX_BYTES, PREVIEW_MAX);

const silentConsole = { error() {}, log() {}, info() {}, warn() {} };

/**
 * runOne 的重试链路依赖（2026-10-21 补）。
 *
 * 背景：提交 f8882e1 给 runOne 加了「写盘 EPERM 瞬时重试」，函数体里新增引用
 *   RETRY_MAX / RETRY_BASE_MS / isTransientWriteError / sleep
 * 而 isTransientWriteError 又引用 RETRYABLE_CODES。
 * `new Function` 的作用域是**全局**（拿不到模块级 const/function），注入清单没同步
 * ⇒ 负例跑到 line 340 的 `attempt >= RETRY_MAX` 就抛 ReferenceError，
 *   原始错误 'EPERM: rename denied' 被掩盖 ⇒ 断言报「lastError 消息不对」，
 *   看起来像记账 bug，实际是**测试自己没跟上实现**。
 *
 * ⛔ 这条不能靠"把断言改松"绕过：负例要验的正是「原始错误原样落到 lastError」。
 *   修法是把依赖显式注入，值从源码读出（不硬编码，避免实现改值后测试静默漂移）。
 */
const retryMax = Number(/const RETRY_MAX = (\d+);/.exec(src)?.[1] ?? 3);
const retryBaseMs = Number(/const RETRY_BASE_MS = (\d+);/.exec(src)?.[1] ?? 150);
const retryableCodes = new Set(
  // 源码里是单引号字面量（['EPERM', 'EBUSY', 'EACCES']），JSON.parse 不吃单引号 ⇒ 正则取
  [...(/const RETRYABLE_CODES = new Set\(\[([^\]]*)\]\);/.exec(src)?.[1] ?? '')
    .matchAll(/'([^']+)'/g)].map((m) => m[1]),
);
const isTransientWriteError = new Function(
  'RETRYABLE_CODES', `return (${extractFunction(src, 'function isTransientWriteError(')});`,
)(retryableCodes);

/** 造一个能真跑起来的 runOne：services / persistJobState / console 都是注入的。 */
function makeRunOne({ onPersist } = {}) {
  // 注入清单必须跟实现同步（与 2026-10-21 的 RETRY_* 同一类）。2026-11-14 的
  // persistJobState 新增 stateWriteTail（心跳旁路并发时的 state 写串行队列）；
  // 漏注入会让负例抛 ReferenceError，把原始的 EPERM 错误盖掉 —— 测的就成了
  // 「测试自己没跟上实现」，不是记账行为。
  const persistJobState = new Function(
    'stateTable', 'summarizeResult', 'stateWriteTail', `return (${persistSrc});`,
  )(
    async () => ({ put: async () => {} }),
    summarizeResult,
    Promise.resolve(),
  );
  return new Function(
    'services', 'persistJobState', 'console',
    'RETRY_MAX', 'RETRY_BASE_MS', 'isTransientWriteError', 'sleep',
    `return (${runOneSrc});`,
  )(
    () => ({}),
    onPersist || persistJobState,
    silentConsole,
    retryMax,
    retryBaseMs,
    isTransientWriteError,
    // 测试里不等真实退避时间（否则每次负例多花 450ms），但保留"确实是异步等待"的语义
    (ms) => new Promise((r) => setTimeout(r, 0, ms)),
  );
}

const mkJob = (action) => ({
  id: 'probe-job',
  action,
  running: false,
  lastRunAt: null,
  lastResult: null,
  lastError: null,
  lastResultSummary: null,
});

describe('cron runOne · 失败必须清掉 lastResult', () => {
  test('负例：action 抛错后 lastResult 不得残留上一轮的成功值', async () => {
    const job = mkJob(async () => { throw new Error('EPERM: rename denied'); });
    // 预置一次"上一轮成功"——本 bug 的触发条件正是这个残留值
    job.lastResult = { ok: true, startedAt: '2026-10-06T21:00:00.000Z', result: { skipped: false } };

    await makeRunOne()(job);

    assert.equal(job.lastError?.message, 'EPERM: rename denied', '失败必须留下 lastError');
    assert.equal(
      job.lastResult, null,
      '失败后 lastResult 必须是 null；留在这里就会让落盘写出 lastResult=ok + lastError=EPERM',
    );
    assert.equal(job.lastResultSummary, null, '失败轮不得留上一轮的结果摘要');
    assert.equal(job.running, false, 'finally 必须复位 running');
  });

  test('正例：action 成功时 lastResult 有值、lastError 被清空', async () => {
    const job = mkJob(async () => ({ scanned: 3, candidatesCreated: 1 }));
    job.lastError = { message: '上一次失败残留' };

    await makeRunOne()(job);

    assert.equal(job.lastError, null, '成功必须清掉上一轮的 lastError');
    assert.equal(job.lastResult?.ok, true, '成功必须写 lastResult');
    assert.equal(job.lastResult?.result.candidatesCreated, 1, 'lastResult 必须带上真实返回值');
  });
});

describe('cron persistJobState · lastError 优先于 lastResult', () => {
  const buildPersist = () => {
    const build = new Function(
      'stateTable', 'summarizeResult', 'stateWriteTail', `return (${persistSrc});`,
    );
    // 每个用例一条新队列，互不串；真运行时 apply() 里只有一份共享队列。
    return (table, summary) => build(table, summary, Promise.resolve());
  };
  const capture = () => {
    const writes = [];
    return { writes, table: async () => ({ put: async (k, v) => writes.push(v) }) };
  };

  test('失败轮落 lastResult=\'error\'，绝不落 \'ok\'', async () => {
    const { writes, table } = capture();
    const persist = buildPersist()(table, summarizeResult);

    await persist({
      id: 'skill-autocreate-aggregate',
      lastRunAt: 1_757_202_936_425,
      // 内存里两者意外并存（存量脏数据 hydrate 进来的形状）
      lastResult: { ok: true, restored: true },
      lastError: { message: 'EPERM: operation not permitted, rename ...' },
      lastResultSummary: '{"stale":true}',
    });

    assert.equal(writes.length, 1, 'persistJobState 必须写且只写一条');
    assert.equal(
      writes[0].lastResult, 'error',
      '有 lastError 时 lastResult 必须落 error；落 ok 就是本 bug 的落盘形态',
    );
    assert.match(writes[0].lastError, /^EPERM/, 'lastError 原文必须落盘，便于事后取证');
    assert.equal(writes[0].lastResultSummary, null, '失败轮不得落上一轮的摘要');
  });

  test('成功轮仍落 lastResult=\'ok\'，摘要照搬（不回退）', async () => {
    const { writes, table } = capture();
    const persist = buildPersist()(table, summarizeResult);

    await persist({
      id: 'oracle-daily',
      lastRunAt: 1_757_202_936_425,
      lastResult: { ok: true, result: { score: 98.8 } },
      lastError: null,
      lastResultSummary: null,
    });

    assert.equal(writes[0].lastResult, 'ok', '成功轮行为不变');
    assert.equal(writes[0].lastError, null);
    assert.equal(JSON.parse(writes[0].lastResultSummary).score, 98.8, '成功轮摘要照常落盘');
  });

  test('从未跑过的 job 落 lastResult=null（不凭空造 error）', async () => {
    const { writes, table } = capture();
    const persist = buildPersist()(table, summarizeResult);

    await persist({ id: 'never-run', lastRunAt: null, lastResult: null, lastError: null, lastResultSummary: null });

    assert.equal(writes[0].lastResult, null, '没跑过就是 null，不许写 error');
    assert.equal(writes[0].lastError, null);
  });
});

describe('cron list() · lastOk 错误优先', () => {
  test('lastError 与 lastResult 并存时 lastOk 必须是 false', () => {
    // 判据落在读侧出口：即便内存里两者并存（存量 hydrate 路径），lastOk 也不许报 true
    assert.match(
      listBodySrc,
      /lastOk:\s*j\.lastError\s*\?\s*false\s*:/,
      'list() 的 lastOk 必须先判 lastError —— 先判 lastResult 会被残留成功值盖住',
    );
  });
});

/**
 * health() 依赖闭包里的 jobs / bootTime / nextFire，三样都注入。
 *
 * nextFire 是可控的：它返回 `lastRunAt + offsetMs`。
 *   offset = +3h ⇒ expected 在未来 ⇒ overdueMs = 0 ⇒ 不 stale
 *   offset = -3h ⇒ expected 在 3 小时前 ⇒ overdueMs 远大于 windowMs*0.5 ⇒ stale
 * jobs 上挂一个 __staleOffsetMs 就能逐 case 切换。
 */
const HOUR = 3_600_000;

function makeHealth(jobs, opts = {}) {
  // classifyInactivity 必须注入：health() 是从源码里抠出来的独立函数体，
  // new Function 的作用域拿不到模块级 import（不注入 ⇒ ReferenceError ⇒
  // 测的是「测试自己没跟上实现」，不是真 bug）。
  //
  // 2026-12-03（提案 268d0850）：health() 新增事件快路径门禁，引用
  // `eventBridge` 与 `eventTriggerState` 两个闭包变量 —— 同样必须显式注入。
  // 默认值 = 「未启用」：既有用例（调度时效 / failures 通道）不该被新维度牵连。
  const eventBridge = opts.eventBridge ?? null;
  const eventTriggerState = opts.eventTriggerState ?? {
    enabled: false, phase: 'disabled', attempts: 0, lastError: null,
    lastAttemptAt: null, attachedAt: null, nextRetryAt: null,
  };
  return new Function(
    'jobs', 'bootTime', 'nextFire', 'classifyInactivity', 'eventBridge', 'eventTriggerState',
    `return (${healthSrc});`,
  )(
    jobs,
    Date.now() - 10 * HOUR,
    (_parsed, from) => new Date(from.getTime() + (jobs.__staleOffsetMs ?? 3 * HOUR)),
    classifyInactivity,
    eventBridge,
    eventTriggerState,
  );
}

describe('cron health() · failures 通道（只报不拦）', () => {
  test('上轮失败的 job 进 failures，且 healthy 仍为 true', () => {
    const jobs = [
      { id: 'ok-job', lastRunAt: Date.now() - 2 * HOUR, lastError: null },
      { id: 'bad-job', lastRunAt: Date.now() - 2 * HOUR, lastError: { message: 'EPERM: rename denied' } },
    ];
    const h = makeHealth(jobs)();

    assert.equal(h.failures.length, 1, '失败 job 必须被报出来');
    assert.equal(h.failures[0].id, 'bad-job');
    assert.match(h.failures[0].reason, /EPERM/, '失败原因原文必须透传，不能只剩一个 flag');
    assert.equal(
      h.healthy, true,
      'healthy 只看调度时效（issues），不许被失败判据改写——老板 2026-10-07 拍板「只报不拦」',
    );
  });

  test('失败 job 不进 issues（否则 healthy 会被连带改写）', () => {
    const jobs = [{ id: 'bad-job', lastRunAt: Date.now() - 2 * HOUR, lastError: { message: 'boom' } }];
    const h = makeHealth(jobs)();

    assert.equal(
      h.issues.length, 0,
      '失败不是调度问题，不许混进 issues——issues.length===0 直接决定 healthy',
    );
  });

  test('失败与逾期同时发生：issues 装逾期、failures 装失败，healthy=false 归因于逾期', () => {
    const jobs = [
      { id: 'bad-and-late', lastRunAt: Date.now() - 2 * HOUR, lastError: { message: 'boom' } },
    ];
    // nextFire 返回「比上次运行早 3 小时」⇒ overdueMs 远超 windowMs*0.5 ⇒ stale
    jobs.__staleOffsetMs = -3 * HOUR;
    const h = makeHealth(jobs)();

    assert.equal(h.failures.length, 1, '失败仍要报');
    assert.equal(h.failures[0].id, 'bad-and-late');
    assert.equal(h.issues.length, 1, '逾期照旧进 issues');
    assert.equal(h.healthy, false, '这次不健康的原因是逾期，不是失败');
  });

  test('每个 job 的 status 带自己的 lastError（工具面不必反查）', () => {
    const jobs = [
      { id: 'ok-job', lastRunAt: Date.now() - 2 * HOUR, lastError: null },
      { id: 'bad-job', lastRunAt: Date.now() - 2 * HOUR, lastError: { message: 'boom' } },
    ];
    const h = makeHealth(jobs)();

    const byId = Object.fromEntries(h.jobs.map((j) => [j.id, j]));
    assert.equal(byId['ok-job'].lastError, null, '成功 job 的 lastError 必须是 null 而不是 undefined');
    assert.equal(byId['bad-job'].lastError, 'boom');
  });

  test('正例：全成功时 failures 是空数组（不是 null、不是缺字段）', () => {
    const jobs = [{ id: 'ok-job', lastRunAt: Date.now() - 2 * HOUR, lastError: null }];
    const h = makeHealth(jobs)();

    assert.deepEqual(h.failures, [], '无失败时必须给空数组，工具面才能无条件 forEach');
  });
});

describe('cron_health 工具面 · 必须消费 failures', () => {
  test('render 读 failures 并渲染（接了不消费 = 新的观测侧假绿）', () => {
    assert.match(toolsSrc, /h\.failures/, 'render 必须读 h.failures，否则 health() 加的通道在工具面看不见');
    assert.match(toolsSrc, /h\.healthy/, 'render 必须继续显示 healthy（只报不拦口径的另一半）');
  });

  test('render 不许把 failures 并进 healthy 的措辞', () => {
    // 「healthy」与「N 个 job 上轮失败」要并排出现，但 healthy 的取值不许被 failures 决定
    assert.doesNotMatch(
      toolsSrc,
      /healthy[^\n]*\?\s*['"]healthy['"]\s*:\s*[^\n]*failures/,
      'healthy 的三元表达式里不得出现 failures —— 那等于「失败即不健康」，越过老板拍板的口径',
    );
  });
});

/**
 * health() 的失效两维度（提案 cdf41d63，2026-11-08）。
 *
 * nextFire 桩返回「上次运行 + offsetMs」⇒ 调度周期 = offsetMs。
 * 关键反例：**从未运行**的 job。过期通道对这类 job 用固定 7 天窗口兜底，
 * 久未活动用真实周期（P）—— 所以久未活动能抓到「每日任务从没跑过」，
 * 这正是拆维度要新增的信号（否则该盲区永远看不见）。
 */
describe('cron health() · 失效两维度（过期未跑 / 久未活动）', () => {
  test('health() 同时给 staleOverdue 与 staleInactive 两个通道', () => {
    const jobs = [{ id: 'j1', lastRunAt: Date.now() - 1 * HOUR, lastError: null }];
    const h = makeHealth(jobs)();

    assert.ok(Array.isArray(h.staleOverdue), 'staleOverdue 必须是数组');
    assert.ok(Array.isArray(h.staleInactive), 'staleInactive 必须是数组');
    assert.equal(h.staleOverdue, h.issues, 'staleOverdue 与 issues 同源（历史别名，不许分叉）');
  });

  test('从未运行的 job 进 staleInactive，但不进 issues，healthy 不变', () => {
    const jobs = [{ id: 'never-run', lastRunAt: null, lastError: null }];
    const h = makeHealth(jobs)();

    assert.equal(h.staleInactive.length, 1, '从未运行的 job 必须被久未活动维度抓到');
    assert.equal(h.staleInactive[0].id, 'never-run');
    assert.equal(h.issues.length, 0, '过期通道对从未运行的 job 用固定 7 天窗口，不该在这里报');
    assert.equal(h.healthy, true, 'healthy 只看过期维度（沿用 2026-10-07「只报不拦」口径）');
  });

  test('周期取自调度本身，并逐 job 暴露', () => {
    const jobs = [{ id: 'daily', lastRunAt: Date.now() - 10 * HOUR, lastError: null }];
    jobs.__staleOffsetMs = 3 * HOUR; // 周期 3 小时 ⇒ idle 10 小时 > 2×3 小时
    const h = makeHealth(jobs)();

    assert.equal(h.staleInactive.length, 1, 'idle 超过 2 个周期必须判久未活动');
    const job = h.jobs.find((j) => j.id === 'daily');
    assert.equal(job.periodMs, 3 * HOUR, '每个 job 必须带自己的调度周期');
    assert.equal(job.staleInactive, true, '逐 job 必须给两个维度的判定');
    assert.equal(job.staleOverdue, true);
    assert.ok(job.inactiveMs > 0, '必须带 idle 时长');
  });

  test('刚跑过的 job 两个维度都不报', () => {
    const jobs = [{ id: 'fresh', lastRunAt: Date.now() - 1 * HOUR, lastError: null }];
    const h = makeHealth(jobs)();

    assert.equal(h.issues.length, 0);
    assert.equal(h.staleInactive.length, 0);
    assert.equal(h.healthy, true);
  });
});

describe('cron_health 工具面 · 必须消费两个失效维度', () => {
  test('render 读 staleInactive（接了不消费 = 新的观测侧假绿）', () => {
    assert.match(toolsSrc, /h\.staleInactive/, 'render 必须读 h.staleInactive，否则新维度在工具面看不见');
  });
});
