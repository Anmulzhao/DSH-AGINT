/**
 * agint-cron/lib/storage-guard.js — 存储域体积 / 行数 / 日增 的每日度量（纯逻辑）。
 *
 * 为什么要有它（2026-11-12 取证）：
 *   · AGINT 有 27 个 cron job，**没有一个负责存储清理**（逐条核对，负责清理的 0 个）；
 *   · 28 项指标里**没有一项覆盖存储体积或日增**（逐条核对，覆盖存储的 0 项）；
 *   · `agint_metrics` 域 `metric` 表每次采集为每个 key put 一条**全新 uuid 行**
 *     （agint-metrics/lib/service.js），表声明无任何上限 ⇒ 实测 4624 行 / 1.59 MB 且只增不减；
 *   · `agint_trajectory` 域的 90 天 / 1800 条 / 64 MB 三重约束**早就写好了**，
 *     但接线端空着（agint-trajectory/lib/schema.js 的 PRUNE_CRON 注释自认
 *     「本版只暴露 prune()，调度由外部 cron 接」）⇒ 策略存在但永不执行。
 *
 * 本文件是**只读**的：扫目录、读 JSON、算指标。它不删任何东西、不改任何域。
 * 真正的回收在 storage-prune.js（且默认 dry-run）。
 *
 * 口径（每个数字都要能说清它是什么）：
 *   storage.bytes.<domain>      每个**存储域文件**（$DSH_HOME/storages/*.json）的字节。
 *                                剔除 `.bak-*` 与隐藏 `.tmp`（它们不是域数据）。
 *   storage.rows.<domain>.<table>  每个表的行数（域文件 tables.<table> 的键数）。
 *   storage.dailyDelta.bytes     今日快照总量 − 昨日快照总量（**首次运行只有基线，delta=0**）。
 *   storage.dailyDelta.rows      同上（行数）。
 *   storage.writeAmplification   昨日磁盘写入量 ÷ 净增量。**本版取不到写入量 ⇒ 恒为 -1**
 *                                并在 meta 里注明「不可得」（不拿别的数冒充它）。
 *   storage.events.topTopic      事件表（agint_event_bus 域 events 表）Top-N topic 与占比。
 *                                值域是 number（metric 表 value 必须是数字）⇒
 *                                value = Top-1 的条数，topic 名单与占比放 meta。
 *   storage.backup.bytes         `.bak-*` 与隐藏 `.tmp` 占用的字节。
 *
 * ⛔ **第一批 delta 必然为空/0，这是预期状态，不是故障**：净增需要「昨日快照」，
 *   首次运行只落基线、次日才有 delta。任何把首日 delta=0 判成「存储没长」的告警
 *   都是误判 —— 本文件用 meta.baseline=true 明确标出「这天的 0 是基线，不是净增」。
 */

import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** per-record 事件表 topic 抽样的上限（全读 3 万个文件太慢） */
export const TOPIC_SAMPLE_FILES = 2000;

/**
 * 各域的保留期口径（**只抄代码里已有的值**，不在这里发明阈值）。
 *
 * 为什么集中在一处：判断「这个域在长」需要先知道「它本该被谁回收」。
 * 拿不到保留期的域不是「没问题」，是「没人负责」—— 必须与有保留期的域分开报，
 * 否则一个永不回收的域会混在绿指标里（这正是 2026-11-12 取证时存储只增不减的原因）。
 *
 * 字段：
 *   mode: 'days'（按时间）| 'count'（按条数）| 'none'（无保留期）
 *   value: 阈值（mode='none' 时为 null）
 *   enforcedBy: 真正执行回收的能力（服务键或「表内自滚动」）
 *   source: 阈值出处（文件 + 常量名），便于日后核对，不写二手转述
 */
export const RETENTION_POLICY = Object.freeze({
  agint_trajectory: {
    mode: 'days', value: 90, enforcedBy: 'agint.trajectory.prune',
    source: 'plugins/agint-trajectory/lib/schema.js DEFAULTS.RETENTION_DAYS',
  },
  agint_metrics: {
    mode: 'days', value: 90, enforcedBy: 'agint.metrics.prune',
    source: 'plugins/agint-metrics/lib/prune.js DEFAULT_MAX_AGE_DAYS',
  },
  agint_event_bus: {
    mode: 'days', value: 30, enforcedBy: 'agint.eventBus.prune',
    source: 'plugins/agint-event-bus/lib/index.js MIGRATION_MAX_AGE_DAYS',
  },
  agint_skill_autocreate: {
    mode: 'count', value: 1000, enforcedBy: 'audit_log 写入时自滚动（其余表仅 warn）',
    source: 'plugins/agint-skill-autocreate/lib/schema.js LIMITS.AUDIT_LOG',
  },
  agint_memory_provider: {
    mode: 'count', value: 1000, enforcedBy: '写入时自滚动（activation_log / audit_log / health_checks / fallback_events）',
    source: 'plugins/agint-memory-provider/lib/schema.js LIMITS + ROLLING_TABLES',
  },
  // ── 无保留期：只度量、只告警，不删 ────────────────────────────────────
  agint: {
    mode: 'none', value: null, enforcedBy: null,
    source: '记忆库（agint.json）：代码里没有条数/字节上限，decay 只做 L1-L4 降级与清除',
  },
  agint_turn_usage: {
    mode: 'none', value: null, enforcedBy: null,
    source: 'agint_turn_usage.jsonl：只增无轮转',
  },
  agint_memory_hits: {
    mode: 'none', value: null, enforcedBy: null,
    source: 'agint_memory_hits.jsonl：只增无轮转',
  },
  agint_dream_recall: {
    mode: 'none', value: null, enforcedBy: null,
    source: 'agint_dream_recall.jsonl：只增无轮转',
  },
});

/**
 * 旁路 JSONL 的口径表。键 = 文件名。
 * retention 为 null = 代码里没有保留期 ⇒ 只度量 + 告警（不猜一个数去删）。
 */
export const JSONL_POLICY = Object.freeze({
  'agint_tool_stats.jsonl': { retentionDays: 30, enforcedBy: 'agint.toolStats.prune', source: 'plugins/agint-tool-stats/lib/prune.js DEFAULT_MAX_AGE_DAYS' },
  'agint_tool_stats_rollup.jsonl': { retentionDays: null, enforcedBy: null, source: '周 rollup 汇总行，设计上不删' },
  'agint_turn_usage.jsonl': { retentionDays: null, enforcedBy: null, source: '无保留期定义' },
  'agint_memory_hits.jsonl': { retentionDays: null, enforcedBy: null, source: '无保留期定义' },
  'agint_dream_recall.jsonl': { retentionDays: null, enforcedBy: null, source: '无保留期定义' },
});

/** 域/文件名 → 保留期描述（查不到 ⇒ undefined，不冒充「有」也不冒充「没有」） */
export function describeRetention(name) {
  const base = String(name ?? '').replace(/\.(json|jsonl)$/i, '');
  const domainPolicy = RETENTION_POLICY[base];
  if (domainPolicy) return { name: base, ...domainPolicy };
  const filePolicy = JSONL_POLICY[`${base}.jsonl`];
  if (filePolicy) {
    return {
      name: base,
      mode: Number.isFinite(filePolicy.retentionDays) ? 'days' : 'none',
      value: Number.isFinite(filePolicy.retentionDays) ? filePolicy.retentionDays : null,
      enforcedBy: filePolicy.enforcedBy,
      source: filePolicy.source,
    };
  }
  return undefined;
}

/** 存储度量快照文件名（放在 $DSH_HOME 根，不放 storages/ —— 理由见文末） */
export const SNAPSHOT_FILE = 'agint_storage_guard.json';
/** 快照保留份数：只留最近 2 天（今天 + 昨天），文件自己不许膨胀 */
export const SNAPSHOT_KEEP = 2;
/** 单文件解析上限：超过就不解析（行数记 -1），避免一个巨型域把宿主内存打爆 */
export const MAX_PARSE_BYTES = 64 * 1024 * 1024;
/** Top-N topic 的 N */
export const TOPIC_TOP_N = 5;

/**
 * 盘上块大小。NTFS / ext4 默认 4096。
 *
 * 为什么需要它（提案 d6994da2，2026-11-14）：per-record 布局是**一条事件一个文件**，
 * 一个 200 字节的记录在盘上占满一个 4KB 块。按逻辑字节求和会系统性少报 5–20 倍，
 * 于是"存储只长了 3MB"和"盘快满了"可以同时为真。
 */
export const BLOCK_SIZE = 4096;

/**
 * 计量口径版本。
 *
 * v1（≤2026-11-13）：纯逻辑字节，冻结的 legacy 单文件与活跃 per-record 目录重复计入。
 * v2（本版）：块占用口径 + legacy 单文件单独归口 + 快照自带版本号。
 *
 * ⛔ 口径变了必须升版本。否则新旧快照相减出来的 delta 里混着口径差，
 *   会被当成"今天长了 40MB"这种假读数。
 */
export const MEASUREMENT_VERSION = 2;

/** 把逻辑字节换算成盘上块占用。0 字节不算块（空文件不占数据块）。 */
export function allocatedOf(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.ceil(n / BLOCK_SIZE) * BLOCK_SIZE;
}

/**
 * 定位 DSH_HOME。
 * 优先 $DSH_HOME（宿主进程里有，见 AGENTS.local.md 的实测），退回 ~/.dsh。
 */
export function resolveDshHome(env = process.env, home = homedir()) {
  const v = env?.DSH_HOME;
  if (typeof v === 'string' && v.trim()) return v.trim();
  return join(home, '.dsh');
}

/**
 * 定位存储根。
 * @param {object} opts
 * @param {string} [opts.root] 显式覆盖（机器私有路径由配置给，不写死）
 */
export function resolveStorageRoot({ env = process.env, home = homedir(), root = null } = {}) {
  if (typeof root === 'string' && root.trim()) return root.trim();
  return join(resolveDshHome(env, home), 'storages');
}

function isBackupName(name) {
  return name.includes('.bak-');
}

function isHiddenTmp(name) {
  return name.startsWith('.') && name.endsWith('.tmp');
}

/**
 * 读一个 legacy 单文件的表行数。读不到或过大返回 -1（不可知，不冒充 0）。
 * legacy 文件的唯一用途是"与活跃行数对照"，所以行数必须尽量读出来。
 */
function countRowsOfFile(path, size, maxParseBytes) {
  if (size > maxParseBytes) return -1;
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    let rows = 0;
    for (const rec of Object.values(doc?.tables ?? {})) {
      rows += rec && typeof rec === 'object' ? Object.keys(rec).length : 0;
    }
    return rows;
  } catch {
    return -1;
  }
}

/**
 * 扫存储根：域字节 / 表行数 / 备份占用 / 事件 topic 分布。
 * 只读。任何单文件失败都记进 errors，不中断整体扫描。
 */
/**
 * 递归统计一个 per-record 布局的目录：`<dir>/<table>/<key>.json`。
 *
 * 深度固定两层（目录 → 表目录 → 记录文件），不无限递归。
 * @param {string} dirPath
 * @returns {{bytes:number, allocatedBytes:number, files:number, rows:number, tables:Array<{table:string,rows:number}>}}
 *   bytes = 逻辑字节（口径保留，便于与历史数字对照）；
 *   allocatedBytes = 按 BLOCK_SIZE 对齐后的盘上占用（同一文件多算也不重复，逐文件取整）。
 */
export function scanPerRecordDir(dirPath) {
  const out = { bytes: 0, allocatedBytes: 0, files: 0, rows: 0, tables: [] };
  let tableDirs;
  try {
    tableDirs = readdirSync(dirPath, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return out;
  }
  for (const td of tableDirs) {
    const tablePath = join(dirPath, td.name);
    let files;
    try { files = readdirSync(tablePath, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json')); }
    catch { continue; }
    let bytes = 0;
    let allocated = 0;
    for (const f of files) {
      try {
        const size = statSync(join(tablePath, f.name)).size;
        bytes += size;
        allocated += allocatedOf(size);
      } catch { /* ignore */ }
    }
    out.bytes += bytes;
    out.allocatedBytes += allocated;
    out.files += files.length;
    out.rows += files.length;
    out.tables.push({ table: td.name, rows: files.length });
  }
  return out;
}

/**
 * 抽样统计 per-record 事件表的 topic 分布（全读太慢：3 万条 = 3 万次文件读）。
 * @param {string} eventsDir
 * @param {number} limit
 */
export function sampleTopics(eventsDir, limit = 2000) {
  const counts = new Map();
  let total = 0;
  let sampled = 0;
  let files;
  try { files = readdirSync(eventsDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json')); }
  catch { return { topics: [], total: 0, sampled: false }; }
  for (const f of files.slice(0, limit)) {
    let doc;
    try { doc = JSON.parse(readFileSync(join(eventsDir, f.name), 'utf8')); }
    catch { continue; }
    const rec = doc?.record ?? doc;
    const topic = rec?.envelope?.topic ?? rec?.topic ?? '(unknown)';
    counts.set(topic, (counts.get(topic) ?? 0) + 1);
    sampled++;
  }
  total = files.length;
  return {
    topics: [...counts.entries()].map(([topic, count]) => ({ topic, count })).sort((a, b) => b.count - a.count),
    total,
    sampled: sampled < files.length,
  };
}

/**
 * 扫旁路 JSONL 的体量（只读）：字节 + 行数 + 保留期口径。
 *
 * 为什么行数要数而不只报字节：一条记录几百字节时，「7.9MB」读不出「还能撑多久」；
 * 行数才能与「按天新增」对上。超过 maxParseBytes 的文件只报字节、行数记 -1（不冒充 0）。
 *
 * @param {string} root 存储根
 * @param {{maxParseBytes?: number}} [opts]
 * @returns {Array<{name:string,bytes:number,lines:number,retention:object|null}>}
 */
export function scanJsonlFiles(root, { maxParseBytes = MAX_PARSE_BYTES } = {}) {
  const out = [];
  for (const [name, policy] of Object.entries(JSONL_POLICY)) {
    const path = join(root, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile()) continue;
    let lines = -1;
    if (st.size <= maxParseBytes) {
      try {
        const text = readFileSync(path, 'utf8');
        lines = text.length === 0 ? 0 : text.split('\n').filter((l) => l.trim() !== '').length;
      } catch { lines = -1; }
    }
    out.push({ name, bytes: st.size, lines, retention: { ...policy } });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/**
 * 扫存储根之外的「只增目录」（当前只有 budget-prior 审计）。
 *
 * ⛔ 不删：budget-prior/lib/audit.js 明确「审计不可篡改，清理必须人来删」。
 *   本函数只让它**可见**（现状是：它永久保留，而没有任何指标覆盖它）。
 *
 * @param {Array<{label:string, dir:string, note?:string}>} dirs
 * @returns {Array<{label:string,dir:string,files:number,bytes:number,note:string}>}
 */
export function scanExtraDirs(dirs = []) {
  const out = [];
  for (const item of dirs) {
    if (!item || typeof item.dir !== 'string') continue;
    let names = [];
    try {
      names = readdirSync(item.dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
    } catch {
      continue;                     // 目录不存在 = 该功能还没跑过，不报错
    }
    let bytes = 0;
    for (const n of names) {
      try { bytes += statSync(join(item.dir, n)).size; } catch { /* ignore */ }
    }
    out.push({
      label: item.label,
      dir: item.dir,
      files: names.length,
      bytes,
      note: item.note ?? '',
    });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

export function scanStorage(root, { now = Date.now(), maxParseBytes = MAX_PARSE_BYTES } = {}) {
  const out = {
    root,
    scannedAt: new Date(now).toISOString(),
    domains: [],
    dirs: [],
    topicsSampled: false,
    totalBytes: 0,
    /**
     * per-record 目录的盘上块占用合计。
     * ⚠️ 口径只管目录布局（一条记录一个文件的场景），单文件域仍用 bytes 读。
     *   per-record 才会出现"小记录吃满一块"的放大，单文件域没有这个问题。
     */
    allocatedBytes: 0,
    domainBytes: 0,
    totalRows: 0,
    /** 冻结的 legacy 单文件（同域已有非空 per-record 目录时归到这里） */
    legacy: [],
    legacyBytes: 0,
    backupBytes: 0,
    backups: [],
    tmpFiles: [],
    topics: [],
    eventsTotal: 0,
    /** 旁路 JSONL（tool_stats / turn_usage / hits / recall / rollup）体量 */
    jsonl: [],
    errors: [],
  };
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    out.errors.push({ file: root, error: String(error?.message ?? error) });
    return out;
  }

  // ── 第一遍：目录（per-record 布局）──────────────────────────────────────
  //
  // ⛔ 为什么必须先扫目录再扫文件：只有知道哪个域有非空的 per-record 目录，
  //   才能判出同名的 `*.json` 单文件是"冻结的回滚备份"还是"当前活跃域"。
  //   单循环（边扫边判）会因 readdir 顺序不定而给出两种结果。
  //
  // ⛔ 为什么必须扫目录本身：event bus 已切到 per-record 布局，数据在
  //   `<storages>/agint_event_bus/events/<id>.json` 这样的**目录树**里。
  //   只扫 *.json 文件 ⇒ 新布局的数据完全不被度量 ⇒ 日增恒为 0 ⇒
  //   监控对新布局失明（最坏的一类：看起来「存储没长」，实际数据在别处疯长）。
  const activeDirDomains = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirName = entry.name;
    const stat = scanPerRecordDir(join(root, dirName));
    if (stat.files === 0 && stat.bytes === 0) continue;
    activeDirDomains.add(dirName);

    out.totalBytes += stat.bytes;
    out.allocatedBytes += stat.allocatedBytes;
    out.domainBytes += stat.bytes;
    out.totalRows += stat.rows;
    out.dirs.push({
      domain: dirName, dir: dirName, layout: 'per-record',
      bytes: stat.bytes, allocatedBytes: stat.allocatedBytes,
      blockAmplification: stat.bytes > 0
        ? Math.round((stat.allocatedBytes / stat.bytes) * 1000) / 1000
        : 0,
      files: stat.files, rows: stat.rows, tables: stat.tables,
    });
    // 事件表 topic 分布：per-record 下每条记录一个文件，全读太慢 ⇒ 抽样
    // （上限 TOPIC_SAMPLE_FILES），并在结果里标明抽样口径，不假装是全量。
    if (dirName === 'agint_event_bus' && out.topics.length === 0) {
      const sample = sampleTopics(join(root, dirName, 'events'), TOPIC_SAMPLE_FILES);
      out.eventsTotal = sample.total;
      out.topics = sample.topics;
      out.topicsSampled = sample.sampled;
    }
  }

  // ── 第二遍：文件 ────────────────────────────────────────────────────────
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const path = join(root, name);
    let st;
    try { st = statSync(path); } catch { continue; }

    if (isBackupName(name)) {
      out.backups.push({ name, bytes: st.size, mtime: new Date(st.mtimeMs).toISOString() });
      out.backupBytes += st.size;
      continue;
    }
    if (isHiddenTmp(name)) {
      out.tmpFiles.push({
        name,
        bytes: st.size,
        mtime: new Date(st.mtimeMs).toISOString(),
        ageHours: Math.round(((now - st.mtimeMs) / 3600_000) * 100) / 100,
      });
      out.backupBytes += st.size;      // 备份口径含孤儿 .tmp（任务书口径）
      continue;
    }

    // 其余常规文件计入总量（含 .jsonl 等非域文件）
    out.totalBytes += st.size;
    if (!name.endsWith('.json')) continue;

    const domain = name.slice(0, -'.json'.length);

    // 同名非空 per-record 目录存在 ⇒ 本文件是切换布局时冻结的回滚备份。
    // 它仍占盘（totalBytes 已计），但**不再冒充运行态**：否则同一批数据
    // 会被算两次（目录一次、文件一次），行数跟着翻倍，日增也失真。
    if (activeDirDomains.has(domain)) {
      out.legacyBytes += st.size;
      out.legacy.push({
        domain,
        file: name,
        bytes: st.size,
        allocatedBytes: allocatedOf(st.size),
        rows: countRowsOfFile(path, st.size, maxParseBytes),
      });
      continue;
    }

    out.domainBytes += st.size;
    if (st.size > maxParseBytes) {
      out.domains.push({ domain, file: name, bytes: st.size, rows: -1, tables: [], parseSkipped: 'too-large' });
      out.errors.push({ file: name, error: `size ${st.size} > maxParseBytes ${maxParseBytes}（行数不可知，记 -1）` });
      continue;
    }
    let doc = null;
    try {
      doc = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      out.domains.push({ domain, file: name, bytes: st.size, rows: -1, tables: [], parseSkipped: 'malformed' });
      out.errors.push({ file: name, error: String(error?.message ?? error) });
      continue;
    }
    const unitName = typeof doc?.unit?.name === 'string' ? doc.unit.name : domain;
    const tables = [];
    let rows = 0;
    for (const [tableName, records] of Object.entries(doc?.tables ?? {})) {
      const n = records && typeof records === 'object' ? Object.keys(records).length : 0;
      tables.push({ table: tableName, rows: n });
      rows += n;
    }
    out.domains.push({ domain, unit: unitName, file: name, bytes: st.size, rows, tables });
    out.totalRows += rows;

    // 事件表 topic 分布（只对 agint_event_bus 域做，避免为它再解析一遍）
    //
    // ⚠️ 2026-11-12：若存在同名 per-record 目录，则**当前活跃布局是目录**，
    //   旧的 single 文件只是回滚备份（不再增长）⇒ topic 分布必须取自目录，
    //   否则会报出「静止的旧分布」，看起来像没变化。
    const hasPerRecordDir = existsSync(join(root, 'agint_event_bus'));
    if ((unitName === 'agint_event_bus' || domain === 'agint_event_bus') && !hasPerRecordDir) {
      const counts = new Map();
      const events = doc?.tables?.events;
      if (events && typeof events === 'object') {
        for (const rec of Object.values(events)) {
          const topic = rec?.topic ?? rec?.envelope?.topic ?? '(unknown)';
          counts.set(topic, (counts.get(topic) ?? 0) + 1);
        }
      }
      out.eventsTotal = [...counts.values()].reduce((a, b) => a + b, 0);
      out.topics = [...counts.entries()]
        .map(([topic, count]) => ({
          topic,
          count,
          share: out.eventsTotal > 0 ? Math.round((count / out.eventsTotal) * 10000) / 10000 : 0,
        }))
        .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic))
        .slice(0, TOPIC_TOP_N);
    }
  }

  out.backups.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  out.tmpFiles.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  // 旁路 JSONL：单文件域之外的另一半体积来源（四个 append-only 文件此前完全不可见）
  out.jsonl = scanJsonlFiles(root, { maxParseBytes });
  return out;
}

/** 快照的日期键（UTC 日） */
export function dayKey(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 读快照文件（不存在 ⇒ 空快照，不抛） */
export function loadSnapshot(path) {
  try {
    const raw = readFileSync(path, 'utf8');
    const doc = JSON.parse(raw);
    const snapshots = Array.isArray(doc?.snapshots) ? doc.snapshots : [];
    return { version: doc?.version ?? 1, snapshots };
  } catch {
    return { version: 1, snapshots: [] };
  }
}

/**
 * 写快照文件（只保留最近 SNAPSHOT_KEEP 份，文件自己不许膨胀）。
 * 写失败不抛 —— 调用方把它记成 skipped 原因。
 */
export function saveSnapshot(path, snapshot, { keep = SNAPSHOT_KEEP } = {}) {
  const existing = loadSnapshot(path);
  const today = snapshot.date;
  const kept = existing.snapshots
    .filter((s) => s && s.date !== today)
    .concat([snapshot])
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, keep);
  const doc = { version: 1, updatedAt: new Date().toISOString(), snapshots: kept };
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return doc;
}

/**
 * 保留期缺口清单：哪些域/JSONL **没有**可执行的回收路径。
 *
 * 判据只有一条：describeRetention 找不到，或找到且 mode='none'。
 * count/days 都算「有负责方」，哪怕执行方是表内自滚动。
 *
 * @param {object} scan scanStorage 的返回值
 * @returns {Array<{name:string, kind:'domain'|'jsonl', reason:string}>}
 */
export function retentionGaps(scan = {}) {
  const seen = new Set();
  const gaps = [];
  const push = (name, kind) => {
    const policy = describeRetention(name);
    const base = String(name).replace(/\.(json|jsonl)$/i, '');
    if (seen.has(base)) return;
    if (policy && policy.mode !== 'none') { seen.add(base); return; }
    seen.add(base);
    gaps.push({
      name: base,
      kind,
      reason: policy ? policy.source : '未登记保留期（storage-guard.RETENTION_POLICY 里没有这一项）',
    });
  };
  for (const d of scan.domains ?? []) push(d.domain, 'domain');
  for (const d of scan.dirs ?? []) push(d.domain, 'domain');
  for (const f of scan.jsonl ?? []) push(f.name, 'jsonl');
  return gaps;
}

/** 造指标行（key / value / unit / label / meta）。
 * 固定族 5 条 + 每域 1 条 + 每表 1 条。
 */
export function buildGuardMetrics({ scan, previous = null, today = null }) {
  const metrics = [];
  const baseline = !previous;
  const windowDays = previous && previous.date && today
    ? Math.max(1, Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(previous.date + 'T00:00:00Z')) / 86_400_000))
    : 0;
  const prevVersion = Number(previous?.measurementVersion ?? 1);
  // 口径变了，delta 就不能当真实增长读（v1 逻辑字节 → v2 块占用 + legacy 单列）。
  // 只标注、不改数：改数会让历史序列断掉，标注能让读的人自己判断。
  const accountingSwitched = !baseline && prevVersion !== MEASUREMENT_VERSION;
  const deltaMeta = {
    baseline,
    windowDays,
    previousDate: previous?.date ?? null,
    measurementVersion: MEASUREMENT_VERSION,
    previousMeasurementVersion: baseline ? null : prevVersion,
    accountingNote: baseline
      ? `首次运行：本版口径 v${MEASUREMENT_VERSION}（块占用 + legacy 单列），只落基线`
      : accountingSwitched
        ? `口径切换：上一份快照 v${prevVersion}，本次 v${MEASUREMENT_VERSION}`
          + ' ⇒ 本日 delta 含口径差，不得当作真实增长'
        : `口径一致（v${MEASUREMENT_VERSION}）`,
    note: baseline
      ? '首次运行：只落基线，昨日快照不存在 ⇒ delta 恒为 0（预期状态，不是故障）'
      : '今日快照 − 昨日快照',
  };

  for (const d of scan.domains ?? []) {
    metrics.push({
      key: `storage.bytes.${d.domain}`,
      value: d.bytes,
      unit: 'bytes',
      label: `存储域 ${d.domain} 体积`,
      meta: { file: d.file, rows: d.rows, parseSkipped: d.parseSkipped ?? null },
    });
    for (const t of d.tables ?? []) {
      metrics.push({
        key: `storage.rows.${d.domain}.${t.table}`,
        value: t.rows,
        unit: 'count',
        label: `存储表 ${d.domain}.${t.table} 行数`,
        meta: { file: d.file },
      });
    }
  }

  // per-record 布局的目录（2026-11-12 补）：单独归口，不与同名 .json 文件的
  // 指标 key 冲突（同一个 domain 名可能同时存在 single 旧文件与 per-record 目录）。
  for (const d of scan.dirs ?? []) {
    metrics.push({
      key: `storage.bytes.perrecord.${d.domain}`,
      value: d.bytes,
      unit: 'bytes',
      label: `per-record 目录 ${d.domain} 体积`,
      meta: { dir: d.dir, layout: 'per-record', files: d.files, rows: d.rows },
    });
    // 块口径（提案 d6994da2）：一条 200 字节的事件在盘上占满一块。
    // 逻辑字节与盘上占用分开报，不互相替代 —— 一个回答"数据多少"，
    // 一个回答"盘还剩多少"，混用会让两边都读错。
    metrics.push({
      key: `storage.bytes.perrecord.${d.domain}.allocatedBytes`,
      value: d.allocatedBytes ?? 0,
      unit: 'bytes',
      label: `per-record 目录 ${d.domain} 盘上块占用`,
      meta: {
        dir: d.dir, blockSize: BLOCK_SIZE, files: d.files,
        note: '按 4KB 逐文件向上取整；0 字节文件不算块',
      },
    });
    metrics.push({
      key: `storage.bytes.perrecord.${d.domain}.blockAmplification`,
      value: d.blockAmplification ?? 0,
      unit: 'ratio',
      label: `per-record 目录 ${d.domain} 块放大倍数（盘上占用 ÷ 逻辑字节）`,
      meta: { dir: d.dir, bytes: d.bytes, allocatedBytes: d.allocatedBytes ?? 0 },
    });
    for (const t of d.tables ?? []) {
      metrics.push({
        key: `storage.rows.perrecord.${d.domain}.${t.table}`,
        value: t.rows,
        unit: 'count',
        label: `per-record 表 ${d.domain}.${t.table} 行数`,
        meta: { dir: d.dir, layout: 'per-record' },
      });
    }
  }

  // 冻结的 legacy 单文件：单独归口，不进运行态体积 / 行数。
  // 但仍要有指标 —— 它占着盘，也需要被看见（B2/B3）。
  for (const l of scan.legacy ?? []) {
    metrics.push({
      key: `storage.legacy.bytes.${l.domain}`,
      value: l.bytes,
      unit: 'bytes',
      label: `冻结回滚备份 ${l.domain} 体积（不计入运行态）`,
      meta: {
        file: l.file, rows: l.rows, allocatedBytes: l.allocatedBytes ?? 0,
        note: '同域已有非空 per-record 目录 ⇒ 本文件不再增长，只占盘',
      },
    });
  }
  // 事件表的**活跃**行数：per-record 目录里的文件数才是当前布局的真实行数
  // （旧的 single 文件是回滚备份，不再增长 —— 拿它算行数会高估且不再变化）。
  const activeEvents = (scan.dirs ?? []).find((d) => d.domain === 'agint_event_bus');
  if (activeEvents) {
    const ev = (activeEvents.tables ?? []).find((t) => t.table === 'events');
    metrics.push({
      key: 'storage.events.activeRows',
      value: ev?.rows ?? 0,
      unit: 'count',
      label: '事件表活跃行数（per-record 当前布局）',
      meta: { layout: 'per-record', dir: activeEvents.dir, note: '旧的 single 文件是回滚备份，不再增长' },
    });
  }

  metrics.push({
    key: 'storage.dailyDelta.bytes',
    value: baseline ? 0 : (scan.totalBytes - (previous?.totalBytes ?? 0)),
    unit: 'bytes',
    label: '存储净增字节（今日 − 昨日）',
    meta: deltaMeta,
  });
  metrics.push({
    key: 'storage.dailyDelta.rows',
    value: baseline ? 0 : (scan.totalRows - (previous?.totalRows ?? 0)),
    unit: 'count',
    label: '存储净增行数（今日 − 昨日）',
    meta: deltaMeta,
  });
  metrics.push({
    key: 'storage.writeAmplification',
    value: -1,
    unit: 'ratio',
    label: '写放大（昨日写入量 ÷ 净增字节）',
    // ⛔ 取不到磁盘写入量就写 -1 并说明，**不拿别的数冒充它**（measure-before-quota：
    //   分母/分子口径没定义清楚时，宁可留空也不要造一个假指标）。
    meta: {
      unavailable: true,
      note: '磁盘写入量不可测（宿主未暴露写放大计数）⇒ -1 表示「未取到」，不是「放大倍数为 -1」',
    },
  });
  metrics.push({
    key: 'storage.events.topTopic',
    value: scan.topics?.[0]?.count ?? 0,
    unit: 'count',
    label: '事件表 Top-1 topic 条数（名单见 meta.top）',
    meta: {
      total: scan.eventsTotal ?? 0,
      top: scan.topics ?? [],
      note: 'metric 表 value 必须是数字 ⇒ value=Top-1 条数；topic 名单与占比在 meta.top',
    },
  });
  metrics.push({
    key: 'storage.backup.bytes',
    value: scan.backupBytes ?? 0,
    unit: 'bytes',
    label: '备份与孤儿临时文件占用（.bak-* + 隐藏 .tmp）',
    meta: {
      bakCount: scan.backups?.length ?? 0,
      bakBytes: (scan.backups ?? []).reduce((a, b) => a + b.bytes, 0),
      tmpCount: scan.tmpFiles?.length ?? 0,
      tmpBytes: (scan.tmpFiles ?? []).reduce((a, b) => a + b.bytes, 0),
    },
  });

  // ── 旁路 JSONL（tool_stats / turn_usage / hits / recall / rollup）─────────
  // 这四个文件此前**一个指标都没有**：只增不轮转，却完全不在度量面上。
  for (const f of scan.jsonl ?? []) {
    metrics.push({
      key: `storage.jsonl.bytes.${f.name}`,
      value: f.bytes,
      unit: 'bytes',
      label: `旁路 JSONL ${f.name} 体积`,
      meta: { lines: f.lines, retention: f.retention ?? null },
    });
    if (Number.isFinite(f.lines) && f.lines >= 0) {
      metrics.push({
        key: `storage.jsonl.lines.${f.name}`,
        value: f.lines,
        unit: 'count',
        label: `旁路 JSONL ${f.name} 行数`,
        meta: { retention: f.retention ?? null },
      });
    }
  }

  // ── 存储根之外的只增目录（budget-prior 审计）────────────────────────────
  // 设计明确禁止自动删（audit.js 文件头），所以这里只让它可见，不给删除建议。
  for (const e of scan.extras ?? []) {
    metrics.push({
      key: `storage.extra.bytes.${e.label}`,
      value: e.bytes,
      unit: 'bytes',
      label: `存储根外目录 ${e.label} 占用`,
      meta: { dir: e.dir, files: e.files, note: e.note },
    });
  }

  // ── 保留期缺口（度量面必须能回答「谁在长、谁负责回收」）─────────────────
  const gaps = retentionGaps(scan);
  metrics.push({
    key: 'storage.retention.gaps',
    value: gaps.length,
    unit: 'count',
    label: '没有回收路径的存储项数量（只告警，不删）',
    meta: {
      gaps,
      note: '这些域/JSONL 代码里没有保留期定义 ⇒ 本版只度量 + 告警，不贸然删除',
    },
  });

  return metrics;
}

/** 快照的紧凑形态（只存能算 delta 的量，文件自己有上限） */
export function toSnapshot(scan, { now = Date.now() } = {}) {
  const domains = {};
  const tables = {};
  for (const d of scan.domains ?? []) {
    domains[d.domain] = d.bytes;
    for (const t of d.tables ?? []) tables[`${d.domain}.${t.table}`] = t.rows;
  }
  return {
    date: dayKey(now),
    takenAt: new Date(now).toISOString(),
    // 口径版本必须进快照：下次算 delta 时要靠它判"上一份是不是同一把尺子"。
    // 缺这个字段的旧快照一律按 v1 处理（B5）。
    measurementVersion: MEASUREMENT_VERSION,
    totalBytes: scan.totalBytes ?? 0,
    allocatedBytes: scan.allocatedBytes ?? 0,
    legacyBytes: scan.legacyBytes ?? 0,
    domainBytes: scan.domainBytes ?? 0,
    totalRows: scan.totalRows ?? 0,
    backupBytes: scan.backupBytes ?? 0,
    domains,
    tables,
  };
}
