/**
 * agint-cron: preset-scoped tools (cron_list / cron_run_now / cron_health).
 * Consumes the host agint.cron service.
 *
 * Preset row (agent.agint.yml):
 *   - id: agint-cron-tools
 *     name: ../../plugins/agint-cron/lib/tools.js
 */

import { defineTool } from '@deepseek-ai/dsh-tools';

// Format an ISO timestamp in the host's local timezone with offset,
// e.g. "2026-08-21T03:00:00+08:00". Falls back to the raw string when
// the input is not parseable (so 'never' / 'n/a' pass through cleanly).
const HOST_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
function toLocalIso(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  // sv-SE locale yields ISO-ish yyyy-mm-dd HH:MM:ss; rejoin with 'T' and append offset.
  const local = d.toLocaleString('sv-SE', {
    timeZone: HOST_TZ,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const isoLike = local.replace(' ', 'T');
  const offsetMin = -d.getTimezoneOffset(); // local minus UTC, minutes
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const offset = sign + String(Math.floor(abs / 60)).padStart(2, '0') + ':' + String(abs % 60).padStart(2, '0');
  return isoLike + offset;
}

const name = 'agint-cron-tools';
const inject = ['tools', 'agint.cron'];

// Render a stored job-outcome summary (JSON string) as a compact trailing tag.
// Anything unparseable is shown as such rather than swallowed — a summary that
// silently renders as empty is exactly the "looks fine, says nothing" failure
// this field exists to end.
function fmtSummary(json) {
  if (!json) return '';
  let s;
  try {
    s = JSON.parse(json);
  } catch {
    return ' [summary unparseable]';
  }
  if (!s || typeof s !== 'object') return ' [summary?]';
  if (s.truncated) return ` [summary ${s.bytes}B truncated]`;
  const bits = [];
  if (typeof s.scanned === 'number') bits.push(`scanned=${s.scanned}`);
  if (s.counts && typeof s.counts === 'object') {
    for (const k of Object.keys(s.counts)) {
      if (typeof s.counts[k] === 'number') bits.push(`${k}=${s.counts[k]}`);
    }
  }
  if (typeof s.actionsTotal === 'number') bits.push(`actions=${s.actionsTotal}`);
  if (Array.isArray(s.keys)) bits.push(`keys=${s.keys.join('|')}`);
  return bits.length ? ` [${bits.join(' ')}]` : '';
}

function apply(ctx) {
  const cron = ctx['agint.cron'];

  ctx.tools.register(defineTool({
    name: 'cron_list',
    description: 'List all scheduled cron jobs with their schedule, last run, next scheduled run, and current health.',
    parameters: {},
    output: {
      // Raw JSON Schema form required by DSH: `required` is array on parent
      // object, not on each property; `required` not allowed beside `oneOf`.
      // See dsh-tools/lib/types/json-schema.js and the sibling fix in
      // plugins/agint-tool-stats (commit 791ab7b).
      schema: {
        type: 'object', additionalProperties: false,
        // required 已迁移至各属性（value schema DSL: 属性上的布尔 required: true）
        properties: {
          jobs: { required: true,
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              // required 已迁移至各属性（value schema DSL: 属性上的布尔 required: true）
              properties: {
                id: { required: true, type: 'string' },
                name: { required: true, type: 'string' },
                schedule: { required: true, type: 'string' },
                description: { required: true, type: 'string' },
                lastRunAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                nextRunAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                lastOk: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
                lastError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                lastResultSummary: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                running: { required: true, type: 'boolean' },
              },
            },
          },
        },
      },
      render: (_a, v) => v.jobs.length === 0
        ? [{ type: 'text', text: 'cron_list: no jobs' }]
        : [{
            type: 'text',
            text: v.jobs.map((j) => {
              const last = j.lastRunAt ? toLocalIso(j.lastRunAt).slice(0, 25) : 'never';
              const next = j.nextRunAt ? toLocalIso(j.nextRunAt).slice(0, 25) : 'n/a';
              return `${j.id.padEnd(18)} ${j.schedule.padEnd(12)} last=${last}  next=${next}  ${fmtSummary(j.lastResultSummary)}${j.running ? '[running]' : (j.lastError ? '[ERROR: ' + j.lastError + ']' : '')}`;
            }).join('\n'),
          }],
    },
    execute() {
      // agint.cron.list() is synchronous (returns the array directly).
      return Promise.resolve(cron.list()).then((jobs) => ({ jobs }));
    },
  }));

  ctx.tools.register(defineTool({
    name: 'cron_run_now',
    description: 'Manually trigger a cron job by id. Returns the job result or error. Use to test or backfill.',
    parameters: {
      id: { type: 'string', required: true, description: 'Job id (e.g. "memory-decay", "wiki-lint").' },
    },
    output: {
      // cron.runNow returns { ok, lastResult, lastError }. lastResult is the
      // job's own return value (object) when ok=true, or null when failed.
      schema: {
        type: 'object', additionalProperties: false,
        // required 已迁移至各属性（value schema DSL: 属性上的布尔 required: true）
        properties: {
          ok: { required: true, type: 'boolean' },
          lastResult: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          lastError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
      render: (_a, v) => [{
        type: 'text',
        text: v.ok ? 'cron_run_now: OK' : ('cron_run_now: FAILED — ' + v.lastError),
      }],
    },
    execute(args) {
      return cron.runNow(args.id);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'cron_health',
    description: 'Report cron health: overdue jobs, missed windows, last-run timestamps. Use if cron_list shows stale data.',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        // required 已迁移至各属性（value schema DSL: 属性上的布尔 required: true）
        properties: {
          health: { required: true, type: 'object', additionalProperties: true },
        },
      },
      render: (_a, v) => {
        const h = v.health;
        // 2026-10-07：失败走独立 failures 通道，**不并进 healthy**（只报不拦）。
        // 措辞必须把两者分开 —— 「healthy」+「N 个 job 上轮失败」并排出现时，
        // 读的人必须一眼看出 healthy 说的是调度时效，不是成败。
        const failed = Array.isArray(h.failures) ? h.failures.length : 0;
        // 2026-11-08：两个失效维度分开显示（提案 cdf41d63）。
        // 接了不消费 = 新的观测侧假绿：health() 报了久未活动，工具面看不见就等于没报。
        const inactive = Array.isArray(h.staleInactive) ? h.staleInactive.length : 0;
        const parts = [h.healthy ? 'healthy' : h.issues.length + ' issues'];
        if (inactive > 0) parts.push(inactive + ' 个 job 久未活动');
        if (failed > 0) parts.push(failed + ' 个 job 上轮失败');
        const lines = [`cron_health: ${parts.join('，')}`];
        h.issues.forEach((i) => lines.push(`  ! ${i.id}: ${i.reason}`));
        (h.staleInactive ?? []).forEach((i) => lines.push(`  ~ ${i.id}: ${i.reason}`));
        (h.failures ?? []).forEach((f) => {
          lines.push(`  x ${f.id}: ${f.reason}${f.lastRunAt ? '（' + f.lastRunAt + '）' : ''}`);
        });
        // 缺陷维度（2026-12-03）：配置声称开了、实际没通电。按 ERROR 措辞，
        // 与 failures/issues 分开列 —— 「没在跑」和「开关开着但线是断的」不是一件事。
        (h.blocking ?? []).forEach((b) => lines.push(`  ✗ ERROR ${b.id}: ${b.reason}`));
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    execute() {
      // agint.cron.health() is synchronous.
      return Promise.resolve(cron.health()).then((health) => ({ health }));
    },
  }));

  /**
   * 事件快路径的运行时读数（2026-12-03，提案 268d0850）。
   *
   * 为什么必须有这个工具：`agint.cron.eventTrigger.status()` 早就存在，但只有
   * 宿主内能调 —— preset 层看不到。结果「桥是聋的」这件事只能靠翻宿主 stdout
   * 的一行 console.warn 发现，实际潜伏了 16 天。
   * ⛔ 只读；要立刻补挂请用 status 里的 attempts/nextRetryAt 判断，别让工具带副作用。
   */
  // [2026-12-13 上下文瘦身] 摘除 cron_event_trigger_status（3 个月零调用）；恢复 = 取消本段注释
  // ctx.tools.register(defineTool({
    // name: 'cron_event_trigger_status',
    // description: 'Report the cron event fast-path bridge: whether it is attached to the event bus, retry attempts, last error, and per-trigger counters. Use when curator/evolve do not react to events.',
    // parameters: {},
    // output: {
      // schema: {
        // type: 'object', additionalProperties: false,
        // properties: {
          // enabled: { required: true, type: 'boolean' },
          // attached: { required: true, type: 'boolean' },
          // phase: { required: true, type: 'string' },
          // attempts: { required: true, type: 'number' },
          // subscribed: { required: true, type: 'number' },
          // cronRetained: { required: true, type: 'boolean' },
          // reason: { required: true, type: 'string' },
          // lastError: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          // lastAttemptAt: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          // attachedAt: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          // nextRetryAt: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          // triggers: {
            // required: true,
            // type: 'array',
            // items: {
              // type: 'object', additionalProperties: false,
              // properties: {
                // jobId: { required: true, type: 'string' },
                // topic: { required: true, type: 'string' },
                // pending: { required: true, type: 'boolean' },
                // runs: { required: true, type: 'number' },
                // failures: { required: true, type: 'number' },
                // cooldownSkips: { required: true, type: 'number' },
                // recovered: { required: true, type: 'number' },
                // lastError: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                // lastTriggeredAt: { required: true, oneOf: [{ type: 'number' }, { type: 'null' }] },
              // },
            // },
          // },
        // },
      // },
      // render: (_a, v) => {
        // const head = v.attached
          // ? 'cron_event_trigger_status: ATTACHED'
          // : (v.enabled ? 'cron_event_trigger_status: ERROR — 开关开着但桥未挂上' : 'cron_event_trigger_status: DISABLED（eventTrigger.enabled !== true）');
        // const lines = [
          // `${head} phase=${v.phase} attempts=${v.attempts} subscribed=${v.subscribed} cronRetained=${v.cronRetained}`,
          // `  reason: ${v.reason}`,
        // ];
        // if (v.lastError) lines.push(`  lastError: ${v.lastError}`);
        // if (v.nextRetryAt) lines.push(`  nextRetryAt: ${v.nextRetryAt}`);
        // if (v.attachedAt) lines.push(`  attachedAt: ${v.attachedAt}`);
        // for (const t of v.triggers) {
          // lines.push(`  - ${t.jobId} topic=${t.topic} pending=${t.pending} runs=${t.runs} `
            // + `failures=${t.failures} cooldownSkips=${t.cooldownSkips} recovered=${t.recovered}`
            // + (t.lastError ? ` lastError=${t.lastError}` : ''));
        // }
        // return [{ type: 'text', text: lines.join('\n') }];
      // },
    // },
    // execute() {
      // const s = cron.eventTrigger.status();
      // return Promise.resolve({
        // enabled: Boolean(s.enabled),
        // attached: Boolean(s.attached),
        // phase: String(s.phase ?? (s.attached ? 'attached' : 'unknown')),
        // attempts: Number(s.attempts) || 0,
        // subscribed: Number(s.subscribed) || 0,
        // cronRetained: s.cronRetained !== false,
        // reason: String(s.reason ?? ''),
        // lastError: s.lastError == null ? null : String(s.lastError),
        // lastAttemptAt: s.lastAttemptAt == null ? null : String(s.lastAttemptAt),
        // attachedAt: s.attachedAt == null ? null : String(s.attachedAt),
        // nextRetryAt: s.nextRetryAt == null ? null : String(s.nextRetryAt),
        // triggers: (Array.isArray(s.triggers) ? s.triggers : []).map((t) => ({
          // jobId: String(t.jobId ?? ''),
          // topic: String(t.topic ?? ''),
          // pending: Boolean(t.pending),
          // runs: Number(t.runs) || 0,
          // failures: Number(t.failures) || 0,
          // cooldownSkips: Number(t.cooldownSkips) || 0,
          // recovered: Number(t.recovered) || 0,
          // lastError: t.lastError == null ? null : String(t.lastError),
          // lastTriggeredAt: typeof t.lastTriggeredAt === 'number' ? t.lastTriggeredAt : null,
        // })),
      // });
    // },
  // }));
}

export { apply, inject, name };