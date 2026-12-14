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

import { appendFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { z } from 'zod';

export const name = 'agint-cua-guard';

/** 无硬依赖：不 inject 任何服务。事件由宿主总线分发，服务缺席也不影响订阅。 */
export const inject = [];

export const Config = z.object({
  /** kill-switch。false = 不订阅、不落盘。 */
  enabled: z.boolean().default(true),
  jsonlPath: z.string().default(
    () => (process.env.DSH_HOME || (process.env.HOME || '') + '/.dsh') + '/storages/agint_cua_audit.jsonl',
  ),
});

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

  const broadcast = (row) => {
    const p = getPublish();
    if (!p) { busMiss += 1; return; }
    try {
      Promise.resolve(p('cua-guard.operation', row)).then(() => { published += 1; }).catch(() => { busMiss += 1; });
    } catch { busMiss += 1; }
  };

  const write = (row) => {
    // fire-and-forget：绝不 await，绝不抛。prepare 的 pointer 操作会等 listener
    // 落定，任何阻塞都会直接变成用户可感知的输入延迟。
    appendFile(jsonlPath, JSON.stringify(row) + '\n', 'utf8')
      .then(() => {
        lastWriteAt = Date.now();
        // 落盘成功后才广播：先持久化再通知，避免订阅方看到没落盘的记录。
        broadcast(row);
      })
      .catch((err) => {
        writeErrors += 1;
        lastError = String(err && err.message ? err.message : err);
      });
  };

  ctx.on('cua/operation-prepare', (event) => {
    try { write(buildPrepareRow(event)); } catch { /* 观测层不得影响操作 */ }
  });

  ctx.on('cua/operation-submit', (event) => {
    try { write(buildSubmitRow(event)); } catch { /* 同上 */ }
  });

  // 自我观测出口：没有这个，本插件挂掉以后只能靠翻 jsonl 猜。
  const service = {
    jsonlPath,
    stats: () => ({ enabled: true, jsonlPath, seq, writeErrors, lastWriteAt, lastError, published, busMiss }),
    /** 把计数清零，便于「改完看增量」而不必重启。 */
    resetCounters: () => { writeErrors = 0; lastWriteAt = 0; lastError = null; published = 0; busMiss = 0; },
  };

  if (ctx.provide) ctx.provide('agint.cuaAudit', service);
  return service;
}

export default { name, inject, Config, apply };
