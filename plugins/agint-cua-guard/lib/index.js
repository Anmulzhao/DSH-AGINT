/**
 * agint-cua-guard — Computer Use 观测层（L2）。2026-12-14 立项，见
 * docs/CUA接入立项-20261214.md。
 *
 * 一句话：**CUA 每一次原生操作留痕，但不留内容。**
 *
 * 为什么只做观测、不做拦截（判据来自宿主能力面，不是猜测）：
 *   `cua/operation-prepare` 的官方契约写死「A listener's rejection is logged and
 *   does not prevent the operation」。也就是说 listener 抛错不阻止操作，只有
 *   pointer 输入会等 listener 落定。所以「按事件拒绝」做不到。唯一硬闸是
 *   `cuaAccess.setSystemInputBlocked(true)`，粒度是全局关掉系统输入 —— 用全局
 *   开关换逐条审批，等于让所有会话失去 CUA。故 L3 不做。
 *
 * ⛔ 脱敏硬约束：`CuaOperationInput` 的 `text` 分支带明文（官方明示「can contain
 *    secrets」，typeText/paste 都走它）。本插件**只记长度，不记内容**。
 *    往 jsonl 里写一次明文，等于把密钥永久留在磁盘上。
 *
 * 事件契约（取自 dsh 0.3.0-rc.2 api-catalog 的 TYPE_API，2026-12-14 实测）：
 *   CuaOperationPrepareEvent { sessionId, method, windowId?, input? }
 *   CuaOperationInput = {type:'pointer'} & ... | {type:'key',key,modifiers,direction?}
 *                     | {type:'text', text}
 *   CuaOperationSubmitEvent  { sessionId, method, target?{appId,appName,windowId?},
 *                              useSystemInput?, finished }
 *
 * 行为影响：零。listener 不抛错、不 await、不延迟操作。
 *
 * Loader row（cordis.patch.yml）：
 *   - id: agint-cua-guard
 *     name: ./plugins/agint-cua-guard/lib/index.js
 *     config: { enabled: true }
 */

import { appendFile, writeFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { z } from 'zod';

export const name = 'agint-cua-guard';

/**
 * 只 inject tools。
 *
 * 2026-12-14 实测：不 inject 时 `ctx.get('tools')` 恒为 null —— 插件 apply 早于
 * 工具注册表就绪。工具表探测必须靠这条 inject 保证时序（与 agint-tool-stats 同款）。
 *
 * ⛔ 不要 inject cuaAccess / cuaPrograms / cuaCompanionLauncher：这些服务若缺席，
 * fiber 会停在 `waiting for <svc>`，整个插件都不 apply —— 连审计都停掉。
 * CUA 是否挂载本身就是待测项，不能拿它当启动前提。
 */
export const inject = ['tools'];

export const Config = z.object({
  /** kill-switch。false = 不订阅、不落盘。 */
  enabled: z.boolean().default(true),
  jsonlPath: z.string().default(
    () => (process.env.DSH_HOME || (process.env.HOME || '') + '/.dsh') + '/storages/agint_cua_audit.jsonl',
  ),
  /**
   * 启动探针落盘位置。
   *
   * 为什么要探针：`cuaAccess` / `cua_run_code` 是否真的在宿主内，从进程外部
   * 拿不到判据（cordis ctx 在闭包里，不走模块导出，也不挂 globalThis）。
   * 唯一可靠出口是「在宿主内取一次，把结果写出来」。
   */
  probePath: z.string().default(
    () => (process.env.DSH_HOME || (process.env.HOME || '') + '/.dsh') + '/storages/agint_cua_probe.json',
  ),
  /** 探针重试：工具表可能晚于插件就绪，取不到就重试，最多这么多次。 */
  probeRetries: z.number().int().min(0).default(20),
  probeIntervalMs: z.number().int().min(0).default(300),
});

/**
 * 把任意形状的容器摊平成名字数组。
 *
 * 工具注册表的具体形状由宿主决定，这里不猜：Map / Array / 普通对象 /
 * 带 list() 的对象都试一遍。摊不出东西返回 null，由调用方记账成
 * 「形状未知」，而不是假装「没有 cua 工具」。
 *
 * @param {unknown} container
 * @returns {string[]|null}
 */
export function collectNames(container) {
  try {
    if (!container) return null;
    if (container instanceof Map) return [...container.keys()].map(String);
    if (Array.isArray(container)) {
      return container.map((x) => (typeof x === 'string' ? x : x && (x.name ?? x.id))).filter((x) => typeof x === 'string');
    }
    if (typeof container.list === 'function') return collectNames(container.list());
    if (typeof container === 'object') return Object.keys(container);
  } catch { /* 形状未知 */ }
  return null;
}

/**
 * 造一个服务取值器，优先走 ctx.root。
 *
 * 为什么不能只用 ctx.get：2026-12-14 实测，热重载后的 apply 拿到的是一个**子
 * scope**，`ctx.get('tools')` 恒 null —— 热重载路径与真实 boot 路径的 scope 不同。
 * 用 root 取值能穿透这一层，让探针在热重载下也给出可信结果，不必为「看一眼数据」
 * 付一次重启。
 *
 * @param {object} ctx cordis context
 * @returns {((key:string)=>any) & {viaRoot:boolean}}
 */
function makeGetter(ctx) {
  try {
    const root = ctx && ctx.root;
    if (root && root !== ctx && typeof root.get === 'function') {
      const fn = (key) => root.get(key);
      fn.viaRoot = true;
      return fn;
    }
  } catch { /* 落回 ctx.get */ }
  const fn = (key) => (ctx && typeof ctx.get === 'function' ? ctx.get(key) : null);
  fn.viaRoot = false;
  return fn;
}

/**
 * 探测 CUA 相关服务与工具是否真的挂上了。
 *
 * ⛔ 2026-12-14 实测纠正：`ctx.tools` 是**服务对象**，它的键是方法名
 *    （register / include / restrict / get / getAll ...），不是工具名。
 *    第一版探针直接摊平 ctx.get('tools') 得到 13 个「工具」，那是 13 个方法。
 *    取工具清单必须走 `getAll()`，判单个工具必须走 `get(name)`。
 *
 * @param {object} ctx cordis context
 * @returns {object} 可落盘的探测结果
 */
export function probeHost(ctx) {
  const get = makeGetter(ctx);
  const out = { ts: Date.now(), phase: 'probe', viaRoot: get.viaRoot, services: {}, tools: {} };
  for (const key of ['cuaAccess', 'cuaPrograms', 'cuaCompanionLauncher']) {
    try { out.services[key] = !!(ctx.get && ctx.get(key)); } catch { out.services[key] = null; }
    try { out.services[key + 'ViaRoot'] = !!get(key); } catch { out.services[key + 'ViaRoot'] = null; }
  }

  let t = null;
  try { t = get('tools'); } catch { t = null; }
  if (!t) {
    // 明确写 false，不留 undefined：下游读 undefined 会把它当成「没探过」。
    out.tools.shape = 'no-service';
    out.tools.hasRunCode = false;
    out.tools.getCuaRunCode = null;
    return out;
  }

  // 方法名留作诊断：服务在、但 getAll 不可用时能看出拿到的是什么。
  try { out.tools.methods = collectNames(t); } catch { out.tools.methods = null; }

  try {
    const all = typeof t.getAll === 'function' ? t.getAll() : null;
    const names = collectNames(all);
    if (names === null) {
      out.tools.shape = 'getAll-unknown';
    } else {
      out.tools.total = names.length;
      out.tools.sample = names.slice(0, 12);
      out.tools.cuaHits = names.filter((n) => /cua/i.test(n));
    }
  } catch { out.tools.shape = 'getAll-threw'; }

  // 单点判据：不依赖 getAll 的返回形状。
  try {
    out.tools.getCuaRunCode = typeof t.get === 'function' ? Boolean(t.get('cua_run_code')) : null;
  } catch { out.tools.getCuaRunCode = 'threw'; }

  out.tools.hasRunCode = out.tools.getCuaRunCode === true
    || (Array.isArray(out.tools.cuaHits) && out.tools.cuaHits.includes('cua_run_code'));
  return out;
}

/** 允许落盘的键白名单。新增键必须同时改这里与 test/smoke.mjs 的断言。 */
export const ROW_KEYS = Object.freeze([
  'ts', 'phase', 'seq', 'sessionId', 'method', 'windowId',
  'inputType', 'textLength', 'key', 'modifiers', 'direction',
  'appId', 'appName', 'useSystemInput',
]);

let seq = 0;

/** 取下一个序号。同进程内单调递增，用于把 prepare 与其后的 submit 串起来。 */
export function nextSeq() {
  seq += 1;
  return seq;
}

/**
 * prepare 行。
 *
 * 只透传白名单字段。`input.type === 'text'` 时**不复制 text**，只记长度。
 *
 * @param {object} event CuaOperationPrepareEvent
 * @param {number} [ts]  毫秒时间戳，测试注入
 * @param {number} [n]   序号，测试注入
 * @returns {object} 一行落盘记录
 */
export function buildPrepareRow(event, ts = Date.now(), n = nextSeq()) {
  const row = {
    ts,
    phase: 'prepare',
    seq: n,
    sessionId: typeof event?.sessionId === 'string' ? event.sessionId : null,
    method: typeof event?.method === 'string' ? event.method : null,
    windowId: typeof event?.windowId === 'string' ? event.windowId : null,
  };
  const input = event?.input;
  if (input && typeof input === 'object' && typeof input.type === 'string') {
    row.inputType = input.type;
    if (input.type === 'text' && typeof input.text === 'string') {
      // ⛔ 只记长度。永远不要写 input.text。
      row.textLength = input.text.length;
    }
    if (input.type === 'key') {
      if (typeof input.key === 'string') row.key = input.key;
      if (Array.isArray(input.modifiers)) row.modifiers = input.modifiers.map(String);
      if (typeof input.direction === 'string') row.direction = input.direction;
    }
  }
  return row;
}

/**
 * submit 行。target 里的 appName 是归因主键：事后要看「哪个应用被操作了」，只有这里。
 *
 * @param {object} event CuaOperationSubmitEvent
 * @param {number} [ts]
 * @param {number} [n]
 * @returns {object}
 */
export function buildSubmitRow(event, ts = Date.now(), n = nextSeq()) {
  const row = {
    ts,
    phase: 'submit',
    seq: n,
    sessionId: typeof event?.sessionId === 'string' ? event.sessionId : null,
    method: typeof event?.method === 'string' ? event.method : null,
    useSystemInput: event?.useSystemInput === true,
  };
  const target = event?.target;
  if (target && typeof target === 'object') {
    if (typeof target.appId === 'string') row.appId = target.appId;
    if (typeof target.appName === 'string') row.appName = target.appName;
    if (typeof target.windowId === 'string') row.windowId = target.windowId;
  }
  return row;
}

export function apply(ctx, config) {
  config = Config.parse(config ?? {});
  if (!config.enabled) return;

  const jsonlPath = resolvePath(config.jsonlPath);

  // 落盘失败必须可见。静默 catch 会让「插件没工作」和「插件工作了但写失败」
  // 长得一模一样 —— 这正是本项目最贵的教训（K51 精神）。
  let writeErrors = 0;
  let lastWriteAt = 0;
  let lastError = null;
  let published = 0;
  let busMiss = 0;

  // 总线是软依赖（不 inject）。取不到就只记账不抛 —— event-bus 缺席不得影响
  // 审计落盘。⚠️ 每次重新取：插件 apply 与服务注册没有顺序保证（取早了恒 null）。
  const getPublish = () => {
    try { return (typeof ctx.get === 'function' && ctx.get('agint.eventBus.publish')) || null; } catch { return null; }
  };

  const broadcast = (topic, row) => {
    const p = getPublish();
    if (!p) { busMiss += 1; return; }
    try {
      Promise.resolve(p(topic, row)).then(() => { published += 1; }).catch(() => { busMiss += 1; });
    } catch { busMiss += 1; }
  };

  const write = (row) => {
    // fire-and-forget：绝不 await，绝不抛。prepare 的 pointer 操作会等 listener
    // 落定，任何阻塞都会直接变成用户可感知的输入延迟。
    appendFile(jsonlPath, JSON.stringify(row) + '\n', 'utf8')
      .then(() => {
        lastWriteAt = Date.now();
        // 落盘成功后才广播：先持久化再通知，避免订阅方看到没落盘的记录。
        broadcast('cua-guard.operation', row);
      })
      .catch((err) => {
        writeErrors += 1;
        lastError = String(err && err.message ? err.message : err);
      });
  };

  // ── 启动探针 ──
  // 在宿主内取 cuaAccess / cuaPrograms / cuaCompanionLauncher 与工具注册表，
  // 结果写 agint_cua_probe.json 并发到总线。两个出口：文件写失败时总线仍留痕，
  // 否则「插件没加载」与「加载了但写文件失败」在外部看起来完全一样。
  //
  // ⚠️ 重试是必需的：工具表可能晚于插件就绪（inject tools 覆盖大部分情况，
  //    但服务注册仍是异步的）。工具表取不到就再来一次，最多 probeRetries 次。
  //    用尽仍取不到 → 如实记 shape: unknown，不报「0 个工具」。
  const probePath = resolvePath(config.probePath);
  let probe = null;
  let probeAttempts = 0;
  let probeError = null;
  let firstProbe = null;

  const persistProbe = async (result) => {
    probe = result;
    try {
      await writeFile(probePath, JSON.stringify(result, null, 2) + '\n', 'utf8');
    } catch (err) {
      probeError = 'write:' + String(err && err.message ? err.message : err);
    }
    broadcast('cua-guard.probe', { ...result, probeAttempts, probeError });
  };

  const runProbe = () => {
    let result;
    try {
      result = probeHost(ctx);
    } catch (err) {
      result = { ts: Date.now(), phase: 'probe', error: String(err && err.message ? err.message : err) };
    }
    // 首次快照单独留一份：final 与 first 不一致 = 时序问题（服务晚注册），
    // 两者相同且为 false = 真的没有。这条区分能省掉一次「以为是没挂载」的误判。
    if (firstProbe === null) firstProbe = result;

    const ready = Boolean(result.tools
      && (typeof result.tools.total === 'number' || result.tools.getCuaRunCode !== null));
    if (ready || probeAttempts >= config.probeRetries) {
      void persistProbe({ ...result, firstAttempt: firstProbe });
      return;
    }
    probeAttempts += 1;
    setTimeout(runProbe, config.probeIntervalMs);
  };
  runProbe();

  ctx.on('cua/operation-prepare', (event) => {
    try { write(buildPrepareRow(event)); } catch { /* 观测层不得影响操作 */ }
  });

  ctx.on('cua/operation-submit', (event) => {
    try { write(buildSubmitRow(event)); } catch { /* 同上 */ }
  });

  // 自我观测出口：没有这个，本插件挂掉以后只能靠翻 jsonl 猜。
  const service = {
    jsonlPath,
    probe,
    stats: () => ({ enabled: true, jsonlPath, seq, writeErrors, lastWriteAt, lastError, published, busMiss, probeAttempts, probeError }),
    /** 把计数清零，便于「改完看增量」而不必重启。 */
    resetCounters: () => { writeErrors = 0; lastWriteAt = 0; lastError = null; published = 0; busMiss = 0; },
  };

  if (ctx.provide) ctx.provide('agint.cuaAudit', service);
  return service;
}

export default { name, inject, Config, apply };
