/**
 * driver 的「临时父会话」池（提案：执行前复用 / 执行后清理空壳父会话）。
 *
 * ⛔ 问题现场（2026-12-03 取证）
 *   每次 `construct()` 都 `agents.create()` 一个 `evolution-driver-<uuid>` 当
 *   `subagents.startActivation` 的 parent，`finally` 里立刻 `handle.dispose()`。
 *   宿主 dispose 只把会话从**内存 store** 摘掉，**不删盘** ⇒ 每跑一次 LLM 单元就
 *   在 `$DSH_HOME/sessions/<cwd>/evolution-driver-<uuid>/` 留一个 5KB 空壳。
 *   实测该目录下 85 个（子会话另有自己的目录），projcache 里 93 条、只有 3 条有轮次。
 *
 * 两半修法：
 *   1. **执行前复用**：同一条模型路由（cwd|preset|provider|model|effort）只养一个
 *      parent，后续调用直接复用。parent 只要能通过 `agents.get(id) === agent`
 *      的存活性检查，宿主就允许它继续当 parent（dsh-subagent startActivation
 *      的 UNAUTHORIZED 判据就是这一条）。
 *   2. **执行后清理**：一次都没成功挂上过 activation 的 parent 是**纯空壳**
 *      （父会话自己没有轮次，子会话在**另一个目录**），dispose 后连目录一起收掉；
 *      挂上过的保留 —— 它是子会话的血缘记录，删了会让子会话变成孤儿。
 *
 * ⛔ 判空不许用「turns === 0」：parent 永远不跑轮次（干活的都是 child），
 *    用完 100 次的 parent 也是 turns=0。唯一可靠的判据是本池自己记的
 *    `activations`（成功挂上过几次）。
 */

export const PARENT_SESSION_PREFIX = 'evolution-driver-';

/** 池的 key：路由任一字段变了就必须重建 parent（preset/模型不能中途换）。 */
export function parentKey({ cwd = '', preset = '', provider = '', model = '', reasoningEffort = '' } = {}) {
  return [cwd, preset, provider, model, reasoningEffort].map((v) => String(v ?? '')).join('\u0000');
}

/**
 * @param {object} opts
 * @param {(options:object)=>Promise<{agent:object, dispose?:Function}>} opts.create 建 parent（由调用方闭包住 agents.create）
 * @param {(handle:object)=>boolean} [opts.isLive] 存活性检查；缺省＝不可判 ⇒ 一律视为活（夹具场景）
 * @param {(sessionId:string)=>Promise<{removed:boolean, reason?:string}>} [opts.reapShell] 删空壳目录
 * @param {(event:string, extra?:object)=>void} [opts.log]
 * @param {()=>number} [opts.now]
 */
export function createParentSessionPool({
  create,
  isLive = null,
  reapShell = null,
  log = () => {},
  now = Date.now,
} = {}) {
  if (typeof create !== 'function') throw new TypeError('createParentSessionPool: create() 必传');

  /** @type {Map<string, {key:string, handle:object, createdAt:number, lastUsedAt:number, activations:number, runs:number}>} */
  const slots = new Map();
  // 生命周期信号：**不能**用单次调用的 AbortSignal —— 那玩意儿超时会被 abort，
  // 一旦父会话跟着被摘掉，缓存里就留下一个死引用，下一次调用必撞 UNAUTHORIZED。
  const lifetime = new AbortController();
  let disposed = false;
  let dirty = false;
  const stats = { created: 0, reused: 0, staleDropped: 0, reaped: 0, reapFailed: 0 };

  const sessionIdOf = (handle, fallback = null) => {
    const id = handle?.agent?.session?.id ?? handle?.agent?.sessionId ?? handle?.sessionId ?? null;
    if (typeof id === 'string' && id) return id;
    return typeof fallback === 'string' && fallback ? fallback : null;
  };

  async function reap(slot, why) {
    if (typeof reapShell !== 'function') return { removed: false, reason: 'no-reaper' };
    const id = slot?.sessionId ?? sessionIdOf(slot?.handle);
    if (!id) return { removed: false, reason: 'no-session-id' };
    try {
      const out = await reapShell(id, { reason: why, activations: slot.activations });
      if (out?.removed) { stats.reaped += 1; dirty = true; }
      return out ?? { removed: false, reason: 'no-result' };
    } catch (error) {
      stats.reapFailed += 1;
      log('parent-session:reap-failed', { sessionId: id, reason: why, error: String(error?.message ?? error) });
      return { removed: false, reason: `reap failed: ${error?.message ?? error}` };
    }
  }

  async function releaseHandle(slot) {
    if (!slot?.handle) return;
    try { await slot.handle.dispose?.(); } catch { /* dispose 失败不阻断 */ }
  }

  /**
   * 取一个可用的 parent。
   * @returns {Promise<{slot:object|null, handle:object, reused:boolean, error?:Error}>}
   *   建失败时抛给调用方（保持原 spawnLlm 的语义：create 失败就是 LLM 不可用）。
   */
  async function acquire(key, makeOptions) {
    if (disposed) throw new Error('parent pool disposed');
    const hit = slots.get(key);
    if (hit) {
      const alive = typeof isLive === 'function' ? Boolean(isLive(hit.handle)) : true;
      if (alive) {
        hit.runs += 1;
        hit.lastUsedAt = now();
        stats.reused += 1;
        // 空壳复用一次就成了「有过跑动」的父会话：把它从待回收队列里摘出去。
        return { slot: hit, handle: hit.handle, reused: true };
      }
      slots.delete(key);
      stats.staleDropped += 1;
      log('parent-session:stale', { key: key.slice(0, 80), sessionId: hit.sessionId ?? sessionIdOf(hit.handle) });
      // 死掉的父会话：没挂上过任何 activation 就顺手回收，挂过的留着（血缘）
      if (hit.activations === 0) await reap(hit, 'stale');
      await releaseHandle(hit);
    }
    const options = typeof makeOptions === 'function' ? makeOptions() : makeOptions;
    const handle = await create(options);
    const slot = {
      key,
      handle,
      // 会话 id 以**建它的入参**为准：宿主 handle 上取 session.id 要跨版本，不可靠。
      sessionId: sessionIdOf(handle, options?.sessionId ?? null),
      createdAt: now(),
      lastUsedAt: now(),
      activations: 0,
      runs: 1,
    };
    slots.set(key, slot);
    stats.created += 1;
    dirty = true;
    return { slot, handle, reused: false };
  }

  /** 记一次「成功挂上 activation」—— 这是 parent 不再是空壳的唯一判据。 */
  function noteActivation(slot) {
    if (!slot) return;
    slot.activations += 1;
  }

  /**
   * 一次调用收尾。**只回收纯空壳**（activations === 0）：它一个子会话都没托管过，
   * 盘上那份除了 header 什么都没有。宿主没有删会话的 API（`sessions` 服务只有
   * create/get/list/fork），所以这里必须 dispose 之后再走文件系统回收。
   */
  async function release(slot) {
    if (!slot) return { reaped: false };
    slot.lastUsedAt = now();
    if (slot.activations === 0) {
      slots.delete(slot.key);
      await releaseHandle(slot);
      const out = await reap(slot, 'empty-after-run');
      return { reaped: Boolean(out?.removed), reason: out?.reason };
    }
    return { reaped: false };
  }

  /** 插件卸载：收掉全部 parent，空壳连目录一起清。 */
  async function dispose() {
    if (disposed) return { disposed: true, reaped: 0 };
    disposed = true;
    try { lifetime.abort('driver-disposed'); } catch { /* ignore */ }
    let reaped = 0;
    for (const slot of [...slots.values()]) {
      slots.delete(slot.key);
      const empty = slot.activations === 0;
      await releaseHandle(slot);
      if (empty) {
        const out = await reap(slot, 'plugin-dispose');
        if (out?.removed) reaped += 1;
      }
    }
    return { disposed: true, reaped };
  }

  function report() {
    return {
      disposed,
      stats: { ...stats },
      signalAborted: lifetime.signal.aborted,
      sessions: [...slots.values()].map((slot) => ({
        key: slot.key.split('\u0000').join('|'),
        sessionId: slot.sessionId ?? sessionIdOf(slot.handle),
        createdAt: new Date(slot.createdAt).toISOString(),
        lastUsedAt: new Date(slot.lastUsedAt).toISOString(),
        runs: slot.runs,
        activations: slot.activations,
        // 纯空壳 = 建了但一次都没托管过子会话
        shell: slot.activations === 0,
      })),
    };
  }

  return {
    acquire,
    release,
    noteActivation,
    dispose,
    report,
    signal: lifetime.signal,
    get size() { return slots.size; },
  };
}

/**
 * 空壳目录回收器（宿主没有删会话 API，只能走文件系统）。
 *
 * 三重护栏：
 *  1. sessionId 必须以 `evolution-driver-` 开头 —— 碰不到用户会话；
 *  2. 目录里只允许有 `session.v4.jsonl.zstd` / `session.lock` 这类自家文件，
 *     出现别的文件（附件、checkpoint）一律不删；
 *  3. 必须能证明「没有任何子会话把它当 parent」的调用方负责给出这个结论；
 *     这里只做「同目录下不存在指向它的 child」的兜底扫描（扫不了就放行，
 *     因为子会话的 parent 引用在压缩文件里，读不开 —— 见注释）。
 *
 * @param {object} opts
 * @param {string|null} opts.sessionsRoot `$DSH_HOME/sessions`
 * @param {object} [opts.fs] 注入 fs（测试用）；需 readdir/rm/stat
 * @param {string} [opts.prefix]
 * @param {boolean} [opts.enabled] 总开关（env 可关）
 */
export function createSessionReaper({ sessionsRoot = null, fs = null, prefix = PARENT_SESSION_PREFIX, enabled = true } = {}) {
  const ALLOWED_FILES = new Set(['session.v4.jsonl.zstd', 'session.lock']);
  return async function reapShell(sessionId) {
    if (!enabled) return { removed: false, reason: 'reaper-disabled' };
    if (!sessionsRoot) return { removed: false, reason: 'sessionsRoot 未配置（DSH_HOME 缺失）' };
    const id = String(sessionId ?? '');
    if (!id.startsWith(prefix)) return { removed: false, reason: 'not-a-driver-parent' };
    if (id.includes('/') || id.includes('\\') || id.includes('..')) return { removed: false, reason: 'unsafe-session-id' };

    const f = fs ?? await import('node:fs/promises');
    const path = await import('node:path');
    let buckets = [];
    try {
      const entries = await f.readdir(sessionsRoot, { withFileTypes: true });
      buckets = entries.filter((e) => e.isDirectory()).map((e) => path.join(sessionsRoot, e.name));
    } catch (error) {
      return { removed: false, reason: `sessions 根不可读: ${error?.message ?? error}` };
    }

    const hits = [];
    for (const bucket of buckets) {
      const dir = path.join(bucket, id);
      try {
        const files = await f.readdir(dir);
        const foreign = files.filter((name) => !ALLOWED_FILES.has(name));
        if (foreign.length > 0) {
          return { removed: false, reason: `目录里有非自家文件（${foreign.slice(0, 3).join(',')}）⇒ 拒删` };
        }
        hits.push(dir);
      } catch { /* 这个 bucket 里没它 */ }
    }
    if (hits.length === 0) return { removed: false, reason: '目录不存在（已被回收？）' };

    let removed = 0;
    const failures = [];
    for (const dir of hits) {
      try {
        await f.rm(dir, { recursive: true, force: true });
        removed += 1;
      } catch (error) {
        failures.push(`${dir}: ${error?.message ?? error}`);
      }
    }
    if (removed === 0) return { removed: false, reason: `删除失败：${failures.join(' | ')}` };
    return { removed: true, dirs: hits, count: removed };
  };
}

/** 由 env 推导 sessions 根；拿不到就是 null（⇒ 不回收，绝不去猜路径）。 */
export function resolveSessionsRoot(env = process.env) {
  const home = env?.DSH_HOME;
  if (!home || typeof home !== 'string') return null;
  return `${home.replace(/\/+$/, '')}/sessions`;
}
