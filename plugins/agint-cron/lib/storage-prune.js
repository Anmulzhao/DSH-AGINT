/**
 * agint-cron/lib/storage-prune.js — 存储回收（周任务，默认 dry-run）。
 *
 * 三件事（AGINT 侧此前**一件都没做**）：
 *   ① 调各域自带的 prune 能力（trajectory / eventBus / metrics / toolStats /
 *      skillAutocreate）—— 缺席就跳过，**记下跳过原因**，绝不报错中断；
 *   ② 一次性存量回收：`.bak-*` 只留最近 1 份（其余先打包 tar.gz 归档到
 *      `$DSH_HOME/.agint-backups/`，再删中间份）；
 *   ③ 清理孤儿 `.tmp`（mtime 早于 24 小时；活跃写入的 tmp 一定是刚产生的）。
 *
 * ⛔ **默认 dry-run = true**，理由（老板 2026-11-12 倾向，本实现采纳）：
 *   这个 job 是**无人值守**的定时任务，而删除是不可逆动作。默认真删意味着
 *   「某天配置错了 / 某个 tmp 其实还在用 / 某个 bak 是唯一的备份」都会在
 *   没人盯着的时候发生，且**没有回滚**。默认 dry-run 把「不可逆」变成
 *   「显式传 { dryRun: false } 才发生」—— 破坏性动作必须由人显式开一次。
 *   代价（诚实记下）：默认档下存量回收永远不落地，需要人工/配置开一次 apply；
 *   这比「悄悄删掉生产备份」安全得多。
 *
 * 每个步骤都 try/catch：单步失败不许中断整体（周任务跑一半崩掉，比少清一点更糟）。
 */

import { readdirSync, statSync, unlinkSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { gzipSync } from 'node:zlib';

/** 每个域文件保留几份 .bak-*（其余归档后删除） */
export const KEEP_BACKUPS_PER_DOMAIN = 1;
/** 孤儿 .tmp 的判定阈值（小时） */
export const TMP_MAX_AGE_HOURS = 24;
/**
 * 「一次性 apply」标记文件：放在**存储根的上一级**（与 storage-guard 的快照同层）。
 *
 * 为什么需要它：storage-prune 是**无人值守**的定时任务，删除不可逆 ⇒ 默认 dry-run。
 * 但老板批准的一次性存量回收（80 份 .bak 快照 84.5 MB + 11 个孤儿 .tmp 19.4 MB）
 * 需要真跑一次。若为此改配置再重启一次，代价是一次多余的宿主重启；而「改配置」
 * 这种一次性开关也容易留在配置里忘了关（⇒ 长期真删，无人值守）。
 *
 * ⇒ 用标记文件表达「这一次例外」：标记存在 → 本次 apply（真删）→ 执行完**删掉标记**
 * ⇒ 自动回到 dry-run。语义明确、不会遗留、不需要重启。
 */
export const APPLY_ONCE_MARKER = 'agint_storage_prune_apply_once';

/**
 * 回收审计日志（每次运行一行）。
 *
 * 为什么必须有它：这是**无人值守**的删除任务。没有审计时，事后只能看「存储变小了」，
 * 无法回答「哪一天删了什么、删了多少、是不是 dry-run」。审计行包含每步的
 * removed/skipped 与归档文件名，足以复盘一次回收。
 *
 * 文件放在存储根**上一级**（$DSH_HOME），与 storage-guard 快照同层 —— 不放进
 * storages/ 是为了不被误当成一个存储域（域文件会被宿主整体读写）。
 */
export const PRUNE_AUDIT_FILENAME = 'agint_storage_prune_audit.jsonl';
/**
 * 审计日志保留行数上限。
 *
 * 每周一行 ⇒ 200 行 ≈ 4 年；文件本身不许成为新的膨胀源（这正是本任务要治的病）。
 * 超限时保留最近 200 行（有界重写，不是无限追加）。
 */
export const PRUNE_AUDIT_MAX_LINES = 200;

/** 审计日志默认路径（$DSH_HOME/agint_storage_prune_audit.jsonl） */
export function defaultAuditPath(storageRoot) {
  return join(dirname(storageRoot), PRUNE_AUDIT_FILENAME);
}

/**
 * 追加一条审计并保持文件有界。
 *
 * @param {string} path
 * @param {object} record
 * @param {{maxLines?: number}} [opts]
 * @returns {{path:string, lines:number, truncated:number}}
 */
export function appendPruneAudit(path, record, { maxLines = PRUNE_AUDIT_MAX_LINES } = {}) {
  let lines = [];
  try {
    lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '');
  } catch { /* 文件不存在 = 第一次跑 */ }
  lines.push(JSON.stringify(record));
  const overflow = Math.max(0, lines.length - maxLines);
  const kept = overflow > 0 ? lines.slice(-maxLines) : lines;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${kept.join('\n')}\n`, 'utf8');
  return { path, lines: kept.length, truncated: overflow };
}

/**
 * 是否存在「一次性 apply」标记。
 * @param {string} markerPath
 * @returns {boolean}
 */
export function hasApplyOnceMarker(markerPath) {
  try { return existsSync(markerPath); } catch { return false; }
}

/**
 * 清掉「一次性 apply」标记（**跑完才清**）。
 *
 * 顺序很重要：先 apply → 再清标记。若在 apply 之前清，一次异常就会把
 * 「老板批准的一次回收」吞掉且无痕迹；跑完再清则最坏情况是下一轮再 apply
 * 一次（幂等，已删的不会再删）。
 *
 * @param {string} markerPath
 * @returns {boolean} 是否真的删掉了标记
 */
export function clearApplyOnceMarker(markerPath) {
  try {
    if (!existsSync(markerPath)) return false;
    unlinkSync(markerPath);
    return true;
  } catch {
    return false;
  }
}

function listFiles(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * 从 `.bak-YYYYMMDD-HHMMSS` 文件名里解析排序用的时间戳。
 * @param {string} name
 * @returns {number} 毫秒时间戳；解析不到返回 NaN
 */
export function backupStamp(name) {
  const m = /\.bak-(\d{8})-(\d{6})/.exec(name);
  if (!m) return NaN;
  const t = Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4, 6)}Z`);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * 规划 .bak-* 回收：每个域文件只保留**最近 1 份**，其余进归档候选。
 *
 * ⚠️ 排序判据是**文件名里的时间戳**（`.bak-YYYYMMDD-HHMMSS`），不是文件 mtime：
 *   mtime 会因复制、恢复、rsync 而改变 ⇒ 同一批备份的 mtime 可能相同或错乱
 *   （本机实测：一次创建的两个备份 mtime 落在同一毫秒 ⇒ 按 mtime 排序不稳定，
 *   「保留最近一份」变成随机的）。文件名里的时间戳是备份自己的身份，稳定可预期。
 *   文件名解析不到时间戳时才退回 mtime。
 *
 * @returns {Array<{base:string, keep:string[], archive:Array<{name,path,bytes,mtime}>}>}
 */
export function planBackupCleanup(root, { keepPerDomain = KEEP_BACKUPS_PER_DOMAIN } = {}) {
  const plan = [];
  const groups = new Map();
  for (const name of listFiles(root)) {
    if (!name.includes('.bak-')) continue;
    const base = name.slice(0, name.indexOf('.bak-'));
    let st;
    try { st = statSync(join(root, name)); } catch { continue; }
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push({
      name, path: join(root, name), bytes: st.size, mtime: st.mtimeMs,
      stamp: backupStamp(name),
    });
  }
  for (const [base, list] of groups) {
    list.sort((a, b) => {
      const sa = Number.isFinite(a.stamp) ? a.stamp : a.mtime;
      const sb = Number.isFinite(b.stamp) ? b.stamp : b.mtime;
      if (sa !== sb) return sb - sa;                 // 新的在前
      return b.mtime - a.mtime;                     // 同一时刻 ⇒ 用 mtime 兜底
    });
    plan.push({
      base,
      keep: list.slice(0, keepPerDomain).map((f) => ({ name: f.name, path: f.path })),
      archive: list.slice(keepPerDomain),
    });
  }
  return plan;
}

/**
 * 规划孤儿 .tmp 清理：隐藏 + .tmp 后缀 + mtime 早于 maxAgeHours。
 * @returns {Array<{name,path,bytes,mtime,ageHours}>}
 */
export function planTmpCleanup(root, { maxAgeHours = TMP_MAX_AGE_HOURS, now = Date.now() } = {}) {
  const cutoff = now - maxAgeHours * 3600_000;
  const out = [];
  for (const name of listFiles(root)) {
    if (!name.startsWith('.') || !name.endsWith('.tmp')) continue;
    let st;
    try { st = statSync(join(root, name)); } catch { continue; }
    if (st.mtimeMs >= cutoff) continue;            // 活跃写入的 tmp 一定是刚产生的
    out.push({
      name,
      path: join(root, name),
      bytes: st.size,
      mtime: new Date(st.mtimeMs).toISOString(),
      ageHours: Math.round(((now - st.mtimeMs) / 3600_000) * 100) / 100,
    });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** ustar 头（512 字节） */
function tarHeader(name, size, mtimeSec) {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 100, 'utf8');
  buf.write('0000600\0', 100, 8, 'utf8');
  buf.write('0000000\0', 108, 8, 'utf8');
  buf.write('0000000\0', 116, 8, 'utf8');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  buf.write(`${Math.floor(mtimeSec).toString(8).padStart(11, '0')}\0`, 136, 12, 'utf8');
  buf.write('        ', 148, 8, 'utf8');            // checksum 占位
  buf.write('0', 156, 1, 'utf8');                    // typeflag '0' = 普通文件
  buf.write('ustar\0', 257, 6, 'utf8');
  buf.write('00', 263, 2, 'utf8');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return buf;
}

/**
 * 打一个 tar.gz（纯 node 实现，不依赖系统 tar —— Windows/macOS 都能跑）。
 *
 * 返回实际入包名单：读不到的文件**跳过且必须报出来**。调用方只许删入包的文件，
 * 否则「读失败被静默 continue、随后仍被 unlink」= 没有备份的永久删除。
 *
 * @param {Array<{name:string, path:string}>} files
 * @returns {{buffer:Buffer, included:string[], skipped:Array<{name:string,error:string}>}}
 */
export function buildTarGz(files) {
  const chunks = [];
  const included = [];
  const skipped = [];
  for (const f of files) {
    let content;
    try { content = readFileSync(f.path); }
    catch (error) {
      skipped.push({ name: f.name, error: String(error?.message ?? error) });
      continue;
    }
    chunks.push(tarHeader(f.name, content.length, Date.now() / 1000));
    chunks.push(content);
    included.push(f.name);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));                    // 两个空块 = tar 结束标记
  return { buffer: gzipSync(Buffer.concat(chunks)), included, skipped };
}

/**
 * 执行 .bak-* 归档 + 删除。
 * @param {object} opts
 * @param {boolean} opts.dryRun true ⇒ 只算不落盘
 * @param {string} opts.backupDir 归档目录
 * @returns {{archivePath:string|null, archived:string[], deleted:string[], bytes:number, dryRun:boolean}}
 */
export function applyBackupArchive(plan, { backupDir, dryRun = true, now = Date.now() } = {}) {
  const toArchive = plan.flatMap((g) => g.archive);
  const bytes = toArchive.reduce((a, f) => a + f.bytes, 0);
  if (toArchive.length === 0) {
    return { archivePath: null, archived: [], deleted: [], bytes: 0, dryRun };
  }
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const archivePath = join(backupDir, `storages-bak-${stamp}.tar.gz`);
  if (dryRun) {
    return {
      archivePath,
      // 统一会计口径（2026-12-16）：dry-run 下「归档」一个都没发生，
      // 候选放 wouldArchive —— 审计里不许把「将删」写成「已删」。
      archived: [],
      wouldArchive: toArchive.map((f) => f.name),
      deleted: [],
      bytes: 0,
      wouldBytes: bytes,
      dryRun: true,
    };
  }
  mkdirSync(backupDir, { recursive: true });
  const packed = buildTarGz(toArchive);
  const packedNames = new Set(packed.included);
  // 一份都没读进包就写空归档：归档里没有内容，删了就真没了。
  if (packed.included.length > 0) writeFileSync(archivePath, packed.buffer);
  // 已释放字节按**删成功**的文件累加。原实现按计划求和：删失败（占用/权限）时
  // 审计与 storage.prune.freedBytes 会把没释放的字节写成已释放。
  const deleted = [];
  const deleteFailed = [];
  let freedBytes = 0;
  for (const f of toArchive) {
    // 未入包的绝不删：读失败 ⇒ 归档里没有它 ⇒ 删掉就是没有备份的永久删除。
    if (!packedNames.has(f.name)) continue;
    try {
      unlinkSync(f.path);
      deleted.push(f.name);
      freedBytes += f.bytes ?? 0;
    } catch (error) {
      // 单个删不掉不阻断：归档已经落盘，数据不丢；但必须记账，不许冒充已释放。
      deleteFailed.push({ name: f.name, error: String(error?.message ?? error) });
    }
  }
  // 自检：keep 的那一份必须还在原地（2026-11-12 加）
  //
  // 为什么需要：keep 的语义是「每个域保留最近 1 份 .bak 作为回滚点」。
  // 如果 apply 之后 keep 不见了，**归档里也没有它**（归档只装 archive 列表）
  // ⇒ 该域就彻底没有回滚点了，而且**全程无任何报错** —— 这正是「看起来在
  // 治理、实际静默失效」那一类缺陷。
  //
  // ⚠️ 2026-11-12 实测踩坑：有人用 `ls .bak-*` 检查残留 ⇒ 该 glob 只匹配
  // **以点开头**的隐藏文件，而实际文件名是 `agint_x.json.bak-<ts>` ⇒ 恒为空
  // ⇒ 误判成「keep 全丢了」，据此做了一次多余且有破坏性的「恢复」操作。
  // ⇒ 检查必须用 `*.bak-*`（或直接列目录再过滤），且要能区分
  // 「glob 没匹配到」与「匹配到 0 个」—— 前者 bash 会把模式原样传给 ls 并报错。
  const keepMissing = [];
  for (const g of plan) {
    for (const k of g.keep) {
      const path = k.path ?? k.name;
      if (!existsSync(path)) keepMissing.push(k.name ?? String(k));
    }
  }
  return {
    // archivePath 只在真有内容入包时给；archived = 实际入包名单（不是计划名单）
    archivePath: packed.included.length > 0 ? archivePath : null,
    archived: packed.included, wouldArchive: [], deleted, deleteFailed,
    archiveSkipped: packed.skipped,
    // bytes = 真正释放的字节（只算删成功的）；plannedBytes = 计划归档字节（对照用）
    bytes: freedBytes, plannedBytes: bytes, dryRun,
    keepCount: plan.reduce((a, g) => a + (g.keep?.length ?? 0), 0),
    keepMissing,
  };
}

/** 执行孤儿 .tmp 删除 */
export function applyTmpCleanup(plan, { dryRun = true } = {}) {
  const bytes = plan.reduce((a, f) => a + f.bytes, 0);
  // 同 applyBackupArchive：演练档 deleted 为空、bytes 为 0，候选放 candidates/wouldBytes。
  if (dryRun) return { deleted: [], bytes: 0, wouldBytes: bytes, dryRun: true, candidates: plan.map((f) => f.name) };
  const deleted = [];
  const deleteFailed = [];
  let freedBytes = 0;
  for (const f of plan) {
    try {
      unlinkSync(f.path);
      deleted.push(f.name);
      freedBytes += f.bytes ?? 0;
    } catch (error) {
      deleteFailed.push({ name: f.name, error: String(error?.message ?? error) });
    }
  }
  return { deleted, deleteFailed, bytes: freedBytes, plannedBytes: bytes, dryRun: false };
}

/** 一步的 skip/ok 记录（skip 必须写清「缺什么」） */
function skipped(step, reason) {
  return { step, status: 'skipped', reason };
}

/**
 * 跑一遍存储回收。
 *
 * @param {object} args
 * @param {object} args.services cron 的 services 快照（白名单）
 * @param {string} args.storageRoot 存储根
 * @param {boolean} [args.dryRun=true]
 * @param {string} [args.backupDir]
 * @returns {Promise<object>} 汇总（steps[] + files 段）
 */
export async function runStoragePrune({
  services = {}, storageRoot, dryRun = true, backupDir = null, now = Date.now(),
  tmpMaxAgeHours = undefined,
} = {}) {
  const steps = [];

  // ① 各域自带 prune —— 缺席是常态（eventBus/toolStats/skillAutocreate 至今
  //    没有提供 prune 能力），跳过并记原因，绝不报错。
  const pruneSteps = [
    ['trajectory', 'agint.trajectory.prune'],
    ['eventBus', 'agint.eventBus.prune'],
    ['metrics', 'agint.metrics.prune'],
    ['toolStats', 'agint.toolStats.prune'],
    // skillAutocreate：**故意没有 prune 能力**。设计稿 §4.2 规定 task_patterns
    // 超限只 warn，清理由策展人（curator P0-2）接手 ⇒ 这里只登记「为什么跳过」，
    // 不新造一个删除口（未定义保留期的域不贸然删）。
    ['skillAutocreate', 'agint.skillAutocreate.prunePatterns',
      '设计稿 §4.2：task_patterns 超限只 warn，清理由 curator 接手 ⇒ 不提供 prune'],
  ];
  for (const [name, key, note] of pruneSteps) {
    const fn = services?.[key];
    if (typeof fn !== 'function') {
      steps.push(skipped(name, note ?? `${key} not available（服务缺席是常态）`));
      continue;
    }
    try {
      const r = await fn({ dryRun });
      steps.push({
        step: name,
        status: 'ok',
        removed: r?.removed ?? 0,
        wouldRemove: r?.wouldRemove ?? r?.expired ?? 0,
        kept: r?.kept ?? null,
        dryRun: r?.dryRun ?? dryRun,
        detail: r ?? null,
      });
    } catch (error) {
      steps.push({ step: name, status: 'error', reason: String(error?.message ?? error) });
    }
  }

  // ② 存量回收：.bak-* 归档 + 孤儿 .tmp
  const files = { backups: null, tmp: null, errors: [] };
  try {
    const effectiveTmpMaxAgeHours = tmpMaxAgeHours ?? TMP_MAX_AGE_HOURS;
    const backupPlan = planBackupCleanup(storageRoot);
    const tmpPlan = planTmpCleanup(storageRoot, { now, maxAgeHours: effectiveTmpMaxAgeHours });
    const dir = backupDir ?? join(dirname(storageRoot), '.agint-backups');
    const applied = applyBackupArchive(backupPlan, { backupDir: dir, dryRun, now });
    const tmpApplied = applyTmpCleanup(tmpPlan, { dryRun });
    files.backups = {
      archivePath: applied.archivePath,
      archived: applied.archived,
      wouldArchive: applied.wouldArchive ?? [],
      deleted: applied.deleted,
      deleteFailed: applied.deleteFailed ?? [],
      archiveSkipped: applied.archiveSkipped ?? [],
      bytes: applied.bytes,
      wouldBytes: applied.wouldBytes ?? 0,
      plannedBytes: applied.plannedBytes ?? applied.wouldBytes ?? 0,
      keepPerDomain: KEEP_BACKUPS_PER_DOMAIN,
      // 自检：keep 必须还在原地（不在 ⇒ 该域没有回滚点了，且归档里也没有）
      keepCount: applied.keepCount ?? 0,
      keepMissing: applied.keepMissing ?? [],
      groups: backupPlan.map((g) => ({ base: g.base, keep: (g.keep ?? []).map((k) => k.name ?? String(k)), archiveCount: g.archive.length })),
    };
    if ((applied.keepMissing ?? []).length > 0) {
      // 失败可见：这是「回滚点静默消失」，不能只躺在返回值里等人看
      files.errors.push(
        `keep 自检失败：${applied.keepMissing.length} 份应保留的 .bak 不在原地 ` +
        `（${applied.keepMissing.slice(0, 3).join(', ')}...）—— 该域已无回滚点`,
      );
    }
    if ((applied.archiveSkipped ?? []).length > 0) {
      // 读不到 ⇒ 没进归档 ⇒ 原地保留。宁可少删，不许没有备份就删。
      files.errors.push(
        `.bak 归档跳过 ${applied.archiveSkipped.length} 份（读不到，已保留不删）：` +
        `${applied.archiveSkipped.slice(0, 3).map((f) => f.name).join(', ')}`,
      );
    }
    if ((applied.deleteFailed ?? []).length > 0) {
      files.errors.push(
        `.bak 删除失败 ${applied.deleteFailed.length} 份（归档已落盘，但这些字节没释放）：` +
        `${applied.deleteFailed.slice(0, 3).map((f) => f.name).join(', ')}`,
      );
    }
    files.tmp = {
      deleted: tmpApplied.deleted,
      deleteFailed: tmpApplied.deleteFailed ?? [],
      candidates: tmpPlan.map((f) => f.name),
      bytes: tmpApplied.bytes,
      wouldBytes: tmpApplied.wouldBytes ?? 0,
      plannedBytes: tmpApplied.plannedBytes ?? tmpApplied.wouldBytes ?? 0,
      // 报**实际生效**的窗口：写死常量会让配置成 48h 的审计记录谎称 24h
      maxAgeHours: effectiveTmpMaxAgeHours,
    };
    if ((tmpApplied.deleteFailed ?? []).length > 0) {
      files.errors.push(
        `孤儿 tmp 删除失败 ${tmpApplied.deleteFailed.length} 份：` +
        `${tmpApplied.deleteFailed.slice(0, 3).map((f) => f.name).join(', ')}`,
      );
    }
  } catch (error) {
    files.errors.push(String(error?.message ?? error));
  }

  return {
    dryRun,
    steps,
    files,
    // 已释放 / 预计释放分开报：演练档 totalFreedBytes 恒 0（一个字节都没少）。
    totalFreedBytes: (files.backups?.bytes ?? 0) + (files.tmp?.bytes ?? 0),
    wouldFreedBytes: (files.backups?.wouldBytes ?? 0) + (files.tmp?.wouldBytes ?? 0),
  };
}
