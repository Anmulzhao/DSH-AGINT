/**
 * 测试公用：临时目录 + 假宿主（ctx / agent）。
 *
 * ⛔ 为什么临时目录不落在系统 /tmp：本机 /tmp 是 10M tmpfs，node --test 自己还要在
 *   那里写临时文件，先被我们占满就会得到一批 ENOSPC 假红（2026-12-02 实测 586 条）。
 *   一律落在插件目录下的 .tmp-test/。
 */
import { mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 建一个隔离临时根，返回 {root, cleanup}。
 *
 * ⛔ cleanup **刻意什么都不做**（不是忘了写）。
 *   本机沙箱的 SAFE_DELETE 钩子按「轮次」累计删除数，超过阈值（实测 50）就拒绝后续删除 ——
 *   影响面不止本插件：本轮其它插件的测试会连带因为 unlink 被拒而变红（2026-12-02 实测：
 *   agint-quality-sandbox 两条 + 本插件 sweepTmp 一条）。测试为了清理而制造别人的假红，
 *   是最亏的交换。残留在 `.tmp-test/`（已 gitignore），单个目录 ~1KB。
 */
export async function tmpRoot(prefix = 'bp-') {
  const base = join(HERE, '..', '.tmp-test');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, prefix));
  return { root, cleanup: async () => {} };
}

/** 假 cordis ctx：只实现本插件用到的面。记录注册过的监听器与服务。 */
export function makeFakeCtx() {
  const handlers = new Map();
  const provided = new Map();
  const registered = [];
  const logs = [];
  const services = new Map();
  const ctx = {
    handlers,
    provided,
    registered,
    logs,
    services,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    provide(name, svc) {
      provided.set(name, svc);
    },
    /** 读取别的插件提供的服务（本插件只用 agint.selfModel）。 */
    get(name) {
      return services.get(name);
    },
    /** 测试注入外部服务。 */
    setService(name, svc) {
      services.set(name, svc);
    },
    tools: {
      register(tool) {
        registered.push(tool);
        return () => {};
      },
    },
    agents: { get: () => undefined },
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
    },
    /** 触发某个事件的**第一个**监听器（多数事件本插件只注册一个）。 */
    async emit(event, ...args) {
      const list = handlers.get(event) ?? [];
      const out = [];
      for (const fn of list) out.push(await fn(...args));
      return out;
    },
  };
  return ctx;
}

/**
 * 假 agent。
 * @param {{sessionId?: string, cwd?: string, provider?: string, model?: string, reasoningEffort?: string|null, status?: string, meta?: object}} [o]
 */
export function makeFakeAgent(o = {}) {
  const options = {
    provider: o.provider ?? 'deepseek',
    model: o.model ?? 'deepseek-chat',
    reasoningEffort: o.reasoningEffort ?? null,
  };
  let recorded = null;
  const agent = {
    options,
    meta: o.meta ?? {},
    status: o.status ?? 'idle',
    session: { id: o.sessionId ?? 'sess-1', header: { meta: { cwd: o.cwd ?? '/w/demo' } } },
    model: {
      current: () => recorded ?? { provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort ?? undefined },
      select: (sel) => { recorded = { ...sel }; },
    },
    /** 测试断言用：最后一次 select 的内容。 */
    lastSelect: () => recorded,
  };
  return agent;
}

/** 构造一条 user 消息（messageText 只认 text 块）。 */
export function userMessage(text, extraBlocks = []) {
  return {
    id: 'm-1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }, ...extraBlocks],
  };
}
