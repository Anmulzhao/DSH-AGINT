/**
 * agint-budget-prior / store.js
 *
 * 先验库（设计 §8）：目录布局、原子写、schema 版本、缓存、归档压缩、人工覆盖。
 *
 * 三个刻意的保守设定：
 * 1. **原子写 = 同目录 tmp + rename**。跨目录 rename 会变成 copy+unlink，中途被杀就是半截文件。
 * 2. **版本不匹配读空**。不做兼容迁移 —— 结构演进后读到错位字段比读不到更危险。
 * 3. **损坏不修复**。读到坏 JSON 就挪成 `.corrupt-<ts>` 并返回 null 让它重建
 *    （设计 R9：先怀疑写坏了，别在原地猜）。
 */
import { mkdir, readFile, readdir, rename, open, unlink, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LEVELS, SCHEMA_VERSION, emptyPrior } from './constants.js';
import { applyCorrection, applySample, applyUpgradeRequest } from './prior.js';

const CACHE_LIMIT = 4096;

/** Windows 上 rename 撞到瞬时句柄的码：不是数据问题，是「再等几毫秒」的问题。 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * 同目录 tmp → rename，遇瞬时锁按退避重试。
 *
 * Windows 上 rename 覆盖既有文件，若目标此刻被杀软扫描或别的读者握着句柄，
 * 会抛 EPERM/EACCES/EBUSY。实测：全仓并发跑测试时偶发一次
 * （agint-budget-prior wiring「观察模式：命中先验也只记审计」），单跑 3/3 不复现。
 * 重试有上限，超了照抛 —— 真锁死必须暴露，不许吞成成功。
 *
 * @param {string} from 源（同目录 tmp）
 * @param {string} to 目标
 * @param {{renameFn?: Function, tries?: number, sleep?: Function}} [opts] 仅测试注入用
 */
export async function renameWithRetry(from, to, opts = {}) {
  const renameFn = opts.renameFn ?? rename;
  const tries = opts.tries ?? 8;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  for (let i = 0; ; i += 1) {
    try {
      await renameFn(from, to);
      return;
    } catch (err) {
      if (!RENAME_RETRY_CODES.has(err?.code) || i >= tries - 1) {
        // 留垃圾不如留错误：清掉自己的 tmp，再把原始错误抛上去
        try { await unlink(from); } catch { /* 已经不在 */ }
        throw err;
      }
      await sleep(15 * (i + 1));
    }
  }
}

export class BudgetStore {
  /**
   * @param {string} root 先验库根目录（$DSH_HOME/budget-prior）
   * @param {object} cfg 归一化配置
   */
  constructor(root, cfg) {
    this.root = root;
    this.cfg = cfg;
    /** @type {Map<string, object>} */
    this.cache = new Map();
    this.writeQueue = Promise.resolve();
    this.ready = false;
  }

  get priorsDir() { return join(this.root, 'priors'); }
  get auditDir() { return join(this.root, 'audit'); }
  get archiveDir() { return join(this.root, 'archive'); }
  get metaPath() { return join(this.root, 'meta.json'); }
  get overridesPath() { return join(this.root, 'overrides.json'); }

  pathFor(level, key) {
    if (!LEVELS.includes(level)) throw new Error(`budget-prior: unknown level ${level}`);
    // 指纹键是 sha256 前 16 位；这里再校验一次形状，防止外部（人工覆盖接口、报告参数）
    // 传进 `../` 之类把文件写到库外面去。
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key)) {
      throw new Error(`budget-prior: invalid fingerprint key ${JSON.stringify(key)}`);
    }
    return join(this.priorsDir, level, `${key}.json`);
  }

  /** 建目录 + 写 meta。幂等。 */
  async init() {
    if (this.ready) return;
    for (const level of LEVELS) await mkdir(join(this.priorsDir, level), { recursive: true });
    await mkdir(this.auditDir, { recursive: true });
    await mkdir(this.archiveDir, { recursive: true });
    const meta = await this.readMeta();
    if (!meta || meta.schemaVersion !== SCHEMA_VERSION) {
      await this.writeAtomic(this.metaPath, { schemaVersion: SCHEMA_VERSION, createdAt: Date.now(), lastCompactAt: null });
    }
    this.ready = true;
  }

  async readMeta() {
    try {
      const raw = JSON.parse(await readFile(this.metaPath, 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }

  async jsonOrNull(path) {
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      return null; // 不存在 = 无先验（常态，不是错误）
    }
    try {
      return JSON.parse(text);
    } catch {
      // 损坏：挪走而不是反复读同一个坏文件
      try { await rename(path, `${path}.corrupt-${Date.now()}`); } catch { /* 挪不走也不再抛 */ }
      return null;
    }
  }

  /** 原子写：同目录 tmp → rename。 */
  async writeAtomic(path, value) {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await renameWithRetry(tmp, path);
  }

  cacheSet(cacheKey, prior) {
    if (this.cache.size >= CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(cacheKey, prior);
  }

  /**
   * 读单层先验。版本不匹配 → null（读空重建）。
   * @param {'L1'|'L2'|'L3'} level
   * @param {string} key
   */
  async lookup(level, key) {
    const cacheKey = `${level}:${key}`;
    if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);
    const prior = await this.jsonOrNull(this.pathFor(level, key));
    if (!prior || prior.schemaVersion !== SCHEMA_VERSION || prior.level !== level) return null;
    this.cacheSet(cacheKey, prior);
    return prior;
  }

  /**
   * 按给定键序列由细到粗回退。
   * @param {{level:string,key:string}[]} keys
   * @returns {Promise<{prior: object|null, level: string, matchedKey: string|null, triedLevels: string[]}>}
   */
  async lookupWithFallback(keys) {
    const triedLevels = [];
    for (const { level, key } of keys) {
      triedLevels.push(level);
      const prior = await this.lookup(level, key);
      // sampleCount > 0 才算命中：空壳文件（刚建目录/刚归档）不算先验
      if (prior && (prior.sampleCount || 0) > 0) return { prior, level, matchedKey: key, triedLevels };
    }
    return { prior: null, level: 'L0', matchedKey: null, triedLevels };
  }

  /**
   * 并入一条样本并落盘。串行化写，避免同一 key 的读改写交错。
   * @param {'L1'|'L2'|'L3'} level
   * @param {string} key
   * @param {object} sample
   * @param {number} [now]
   */
  async update(level, key, sample, now = Date.now()) {
    const run = async () => {
      const existing = (await this.lookup(level, key)) ?? emptyPrior(key, level, now);
      const next = applySample(existing, sample, this.cfg, now);
      await this.writeAtomic(this.pathFor(level, key), next);
      this.cacheSet(`${level}:${key}`, next);
      return next;
    };
    const p = this.writeQueue.then(run, run);
    this.writeQueue = p.catch(() => {});
    return p;
  }

  /**
   * 记一次用户纠正（只推 userCorrectionRate，不动成本）。
   * @param {'L1'|'L2'|'L3'} level
   * @param {string} key
   * @param {number} [now]
   */
  async markCorrection(level, key, now = Date.now()) {
    const run = async () => {
      const existing = await this.lookup(level, key);
      if (!existing) return null;
      const next = applyCorrection(existing, this.cfg, now);
      await this.writeAtomic(this.pathFor(level, key), next);
      this.cacheSet(`${level}:${key}`, next);
      return next;
    };
    const p = this.writeQueue.then(run, run);
    this.writeQueue = p.catch(() => {});
    return p;
  }

  /**
   * 记一次「用户要求换模型/再想一遍」（弱负信号，设计 §6.5 升级率）。
   * @param {'L1'|'L2'|'L3'} level
   * @param {string} key
   * @param {number} [now]
   */
  async markUpgradeRequest(level, key, now = Date.now()) {
    return this.bump(level, key, (p) => applyUpgradeRequest(p, this.cfg, now), now);
  }

  /** 通用「只推某个质量字段」的读改写（串行队列，与 update 共用）。 */
  async bump(level, key, mutate, now = Date.now()) {
    const run = async () => {
      const existing = await this.lookup(level, key);
      if (!existing) return null;
      const next = mutate(existing);
      next.lastUpdatedAt = now;
      await this.writeAtomic(this.pathFor(level, key), next);
      this.cacheSet(`${level}:${key}`, next);
      return next;
    };
    const p = this.writeQueue.then(run, run);
    this.writeQueue = p.catch(() => {});
    return p;
  }

  /** 各层键数（诊断用：L0 命中率高说明先验没积累起来）。 */
  async counts() {
    const out = { L1: 0, L2: 0, L3: 0 };
    for (const level of LEVELS) {
      try {
        const files = await readdir(join(this.priorsDir, level));
        out[level] = files.filter((f) => f.endsWith('.json')).length;
      } catch {
        out[level] = 0;
      }
    }
    return out;
  }

  /** 列出先验（按样本量降序），供先验浏览器/报告用。 */
  async listPriors({ level = null, limit = 50 } = {}) {
    const levels = level ? [level] : LEVELS;
    const rows = [];
    for (const lv of levels) {
      let files = [];
      try { files = await readdir(join(this.priorsDir, lv)); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const p = await this.jsonOrNull(join(this.priorsDir, lv, f));
        if (!p || p.schemaVersion !== SCHEMA_VERSION) continue;
        rows.push(p);
      }
    }
    rows.sort((a, b) => (b.sampleCount || 0) - (a.sampleCount || 0));
    return rows.slice(0, Math.max(1, limit));
  }

  /**
   * 归档稀疏条目（设计 §8.2）：样本 < minSamples 且超过 staleDays 未更新。
   * 移动而非删除 —— 降级路由的审计要能追到当初依据的先验版本。
   * @param {{minSamples?: number, staleDays?: number, now?: number}} [opts]
   */
  async compact(opts = {}) {
    const minSamples = opts.minSamples ?? this.cfg.compact.minSamples;
    const staleDays = opts.staleDays ?? this.cfg.compact.staleDays;
    const now = opts.now ?? Date.now();
    const archived = [];
    for (const level of LEVELS) {
      let files = [];
      try { files = await readdir(join(this.priorsDir, level)); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const path = join(this.priorsDir, level, f);
        const p = await this.jsonOrNull(path);
        if (!p) continue;
        const stale = now - (p.lastUpdatedAt || 0) > staleDays * 86_400_000;
        if ((p.sampleCount || 0) < minSamples && stale) {
          const dest = join(this.archiveDir, level, f);
          await mkdir(dirname(dest), { recursive: true });
          await rename(path, dest);
          this.cache.delete(`${level}:${f.replace(/\.json$/, '')}`);
          archived.push({ level, key: f.replace(/\.json$/, ''), sampleCount: p.sampleCount || 0 });
        }
      }
    }
    if (archived.length > 0) {
      const meta = (await this.readMeta()) ?? { schemaVersion: SCHEMA_VERSION, createdAt: now };
      await this.writeAtomic(this.metaPath, { ...meta, schemaVersion: SCHEMA_VERSION, lastCompactAt: now });
    }
    return { archived };
  }

  /** 上次压缩时间（报告用）。 */
  async lastCompactAt() {
    const meta = await this.readMeta();
    return meta?.lastCompactAt ?? null;
  }

  /** 先验库是否可读且非空（设计 R6：容器重建后先验清零要能报警）。 */
  async health() {
    let readable = true;
    try { await stat(this.priorsDir); } catch { readable = false; }
    const counts = readable ? await this.counts() : { L1: 0, L2: 0, L3: 0 };
    const total = counts.L1 + counts.L2 + counts.L3;
    return { root: this.root, readable, counts, total, status: !readable ? 'UNREADABLE' : total === 0 ? 'EMPTY' : 'OK' };
  }

  // ── 人工覆盖（设计 §11：人工优先级高于自动学习）──

  async readOverrides() {
    const raw = await this.jsonOrNull(this.overridesPath);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  /**
   * 固定某个指纹键的档位。
   * @param {{key:string, tier:'cheap'|'mid'|'strong', effort?:string|null, note?:string, level?:string}} o
   */
  async setOverride(o) {
    if (!o?.key) throw new Error('budget-prior: override requires key');
    if (!['cheap', 'mid', 'strong'].includes(o.tier)) throw new Error('budget-prior: override tier must be cheap|mid|strong');
    const all = await this.readOverrides();
    all[o.key] = {
      tier: o.tier,
      effort: o.effort ?? null,
      level: o.level ?? 'L1',
      note: o.note ?? '',
      ts: Date.now(),
    };
    await this.writeAtomic(this.overridesPath, all);
    return all[o.key];
  }

  async clearOverride(key) {
    const all = await this.readOverrides();
    if (!(key in all)) return false;
    delete all[key];
    await this.writeAtomic(this.overridesPath, all);
    return true;
  }

  async getOverride(keys) {
    const all = await this.readOverrides();
    for (const { key } of keys) {
      if (all[key]) return { ...all[key], key };
    }
    return null;
  }

  /** 清理 tmp 残留（进程被杀留下的 .tmp-*）。 */
  async sweepTmp() {
    let removed = 0;
    for (const level of LEVELS) {
      let files = [];
      try { files = await readdir(join(this.priorsDir, level)); } catch { continue; }
      for (const f of files) {
        if (!f.includes('.tmp-')) continue;
        try { await unlink(join(this.priorsDir, level, f)); removed += 1; } catch { /* 忽略 */ }
      }
    }
    return removed;
  }
}
