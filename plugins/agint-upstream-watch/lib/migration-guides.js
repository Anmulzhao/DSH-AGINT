/**
 * agint-upstream-watch — 迁移说明源（`docs/upgrade-guide/**`）。
 *
 * ## 为什么需要这一层
 *
 * 判读器原来只探两处：GitHub release body（人写的摘要）+ npm 上的 `.d.ts` 依赖面（API 形状）。
 * 2026-12-05 实测发现这两处都会漏掉同一类变更：**API 还在，但用法被删**。
 * 例子是 dsh 0.2.3-alpha.2：`ctx.tools.register(tool, { when })` 的第二个参数被移除，
 * `register` 方法本身还在 ⇒ `.d.ts` 的导出面 diff 看不出来；release body 也没写；
 * 只有包内 `docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.md` 里写着
 * 「`register(tool, { when })`、`resolve()`、`schemas()`… 均已移除」。
 *
 * 而这份文档**随 npm 包发布**，不需要联网二次请求 —— 同一份 tarball 里就有。
 *
 * ## 本模块的产出定位
 *
 * **候选，不是判据**。它把自然语言迁移说明里"像接口名"的东西抽出来，与 AGINT 仓库里的
 * 实际用法求交集，得到"可能受影响的位置"。规则是启发式的（中英双语、句式会变），
 * 所以：
 *   - 抽出来只当**线索**，最终判断仍由人 / 判读器的结论段负责；
 *   - 抽不到不代表没影响（漏报比误报危险，但本层不给"无影响"的结论，只说"没抽到"）。
 *
 * ## 与 facts 的关系
 *
 * 产物挂进 `hostFace.migration`，属于**段 1（确定性事实）**：不调模型、可复算。
 * 体积有上限（见 `CAPS`），因为它会随 digest 一起落库。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { extractTextFiles } from './tarball.js';

/** tarball 里迁移说明的路径形态：`package/docs/upgrade-guide/<version>/<topic>/guide[.zh].md` */
export const GUIDE_PATH_RE = /^package\/docs\/upgrade-guide\/([^/]+)\/([^/]+)\/guide(\.zh)?\.md$/;

/** 落库体积上限：只留最近的版本，每层再截断。 */
export const CAPS = {
  versions: 6,
  topicsPerVersion: 40,
  identifiersPerTopic: 12,
  hits: 20,
};

/** 标识符筛选：够长、含字母、不像路径/文件名/纯数字。 */
function isIdentifier(raw) {
  const s = String(raw ?? '').trim();
  if (s.length < 2 || s.length > 80) return false;
  if (!/[A-Za-z\u4e00-\u9fa5]/.test(s)) return false;
  // 路径一律排除，但 scoped 包名（`@deepseek-ai/dsh-tool-office`）是有意义的标识符
  if (/[/\\]/.test(s) && !/^@[\w.-]+\/[\w.-]+$/.test(s)) return false;
  if (/\.(md|ts|js|json|yml|yaml)$/i.test(s)) return false;
  if (/^[\d.]+$/.test(s)) return false;            // 版本号 / 数字
  return true;
}

/** 去掉调用括号与参数，只留被点名的符号：`register(tool, { when })` → `register` */
export function normalizeIdentifier(raw) {
  return String(raw ?? '')
    .replace(/\([^)]*\)/g, '')
    .replace(/`/g, '')
    .trim();
}

function backticked(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('`', i);
    if (start < 0) break;
    const end = text.indexOf('`', start + 1);
    if (end < 0) break;
    const raw = text.slice(start + 1, end).trim();
    if (isIdentifier(raw)) out.push({ raw, called: raw.includes('(') });
    i = end + 1;
  }
  return out;
}

/**
 * 只留「像代码标识符」的：调用形式（`x(...)`）、含大写、含下划线或点号。
 *
 * 为什么要有这一层：guide 正文是自然语言，反引号里也会出现 `factory` / `text` / `meta`
 * 这种普通词。2026-12-05 实测：不加这层，83 篇说明抽出 334 个"移除项"，与仓库交集 20 条里
 * 大半是 `chunk` / `peer` 这类噪声。加上之后，`register(tool, { when })`、`setExecutor()`、
 * `ResolvedToolSet`、`applyPatch` 这类真 API 名仍全部保留。
 */
function isCodeLike(entry) {
  if (entry.called) return true;
  if (/^@[\w.-]+\/[\w.-]+$/.test(entry.raw)) return true;   // scoped 包名
  return /[A-Z_]|\./.test(entry.raw);
}

/** 极简 frontmatter（只有 `key: "..."` 标量，够用；不引 YAML 依赖） */
function readFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return { meta, body: text.slice(m[0].length) };
}

/** 取某一段（`## 变更` / `## 迁移`，英文 `## Changes` / `## Migration`） */
function section(body, names) {
  for (const n of names) {
    const re = new RegExp(`^##\\s*${n}\\s*$`, 'm');
    const m = re.exec(body);
    if (!m) continue;
    const rest = body.slice(m.index + m[0].length);
    const next = /^##\s+/m.exec(rest);
    return next ? rest.slice(0, next.index) : rest;
  }
  return '';
}

const REMOVE_RE = /移除|删除|不再|已移除|去掉了|removed|no longer|has been removed|were removed|is gone/i;
const RENAME_RE = /改为|换成|替换为|改名为|重命名|renamed|replaced by|moved to|→|->|=>/i;

/** 把一段说明切成句子（中英标点都切；够用即可） */
function sentences(text) {
  return String(text ?? '')
    .split(/\n+|(?<=[。；;.!?])\s/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 解析单篇迁移说明。
 *
 * @param {string} text  guide.md 正文（含 frontmatter）
 * @returns {{kind: string|null, description: string|null, removed: string[], renamed: Array<{from:string,to:string}>, identifierCandidates: number}}
 */
export function parseGuide(text) {
  const { meta, body } = readFrontmatter(String(text ?? ''));
  const change = section(body, ['变更', 'Changes', 'Change']);
  const migration = section(body, ['迁移', 'Migration']);

  const removed = new Set();
  const renamed = [];
  for (const s of [...sentences(change), ...sentences(migration)]) {
    const ids = backticked(s).filter(isCodeLike).map((e) => normalizeIdentifier(e.raw)).filter(Boolean);
    if (ids.length === 0) continue;
    if (RENAME_RE.test(s) && ids.length >= 2) {
      const to = ids[ids.length - 1];
      for (const from of ids.slice(0, -1)) if (from !== to) renamed.push({ from, to });
      continue;
    }
    if (REMOVE_RE.test(s)) for (const id of ids) removed.add(id);
  }

  const all = new Set(backticked(body).filter(isCodeLike).map((e) => normalizeIdentifier(e.raw)).filter(Boolean));
  return {
    kind: meta.kind ?? null,
    description: meta.description ?? null,
    removed: [...removed],
    renamed,
    identifierCandidates: all.size,
  };
}

/**
 * 从 tarball 字节里取出所有迁移说明并汇总。
 *
 * @param {Buffer} gzBuf  npm tarball（`@deepseek-ai/dsh`）
 * @returns {{status:'ok'|'unavailable', reason?:string, versions:Array, counts:object}}
 */
export function summarizeGuides(gzBuf) {
  return summarizeGuideFiles(extractTextFiles(gzBuf, (p) => GUIDE_PATH_RE.test(p)));
}

/**
 * 汇总一组「路径 → 文本」。与 tarball 解耦，便于离线用固定样本测。
 *
 * @param {Map<string,string>} files
 * @returns {{status:'ok'|'unavailable', reason?:string, versions:Array, counts:object}}
 */
export function summarizeGuideFiles(files) {
  if (!files || files.size === 0) {
    return { status: 'unavailable', reason: '没有 docs/upgrade-guide/**', versions: [], counts: zeroCounts() };
  }

  /** @type {Map<string, Map<string, {zh?:string, en?:string}>>} */
  const byVersion = new Map();
  for (const [p, text] of files) {
    const m = GUIDE_PATH_RE.exec(p);
    if (!m) continue;
    const [, rawVersion, topic, zh] = m;
    const version = rawVersion.replace(/^v/, '');
    if (!byVersion.has(version)) byVersion.set(version, new Map());
    const topics = byVersion.get(version);
    if (!topics.has(topic)) topics.set(topic, {});
    const slot = topics.get(topic);
    if (zh) slot.zh = text; else slot.en = text;
  }

  const versions = [...byVersion.keys()]
    .sort(compareVersions)
    .slice(-CAPS.versions)
    .map((version) => {
      const topics = [...byVersion.get(version).entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, CAPS.topicsPerVersion)
        .map(([topic, slot]) => {
          const zh = slot.zh ? parseGuide(slot.zh) : null;
          const en = slot.en ? parseGuide(slot.en) : null;
          const pick = zh ?? en;
          const removed = [...new Set([...(zh?.removed ?? []), ...(en?.removed ?? [])])];
          const renamedMap = new Map();
          for (const r of [...(zh?.renamed ?? []), ...(en?.renamed ?? [])]) renamedMap.set(`${r.from}→${r.to}`, r);
          return {
            topic,
            kind: pick?.kind ?? null,
            description: pick?.description ?? null,
            removed: removed.slice(0, CAPS.identifiersPerTopic),
            renamed: [...renamedMap.values()].slice(0, CAPS.identifiersPerTopic),
          };
        });
      return { version, topics };
    });

  const counts = zeroCounts();
  for (const v of versions) {
    counts.versions += 1;
    counts.topics += v.topics.length;
    counts.removed += v.topics.reduce((s, t) => s + t.removed.length, 0);
    counts.renamed += v.topics.reduce((s, t) => s + t.renamed.length, 0);
  }
  return { status: 'ok', versions, counts };
}

function zeroCounts() {
  return { versions: 0, topics: 0, removed: 0, renamed: 0 };
}

/** 粗排序：去掉前缀 v，按数字段比较；预发布按 semver 习惯排在正式版之前 */
function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/);
  const pb = String(b).replace(/^v/, '').split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? '';
    const y = pb[i] ?? '';
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx - ny;
      continue;
    }
    // 数字段缺省视为比预发布标签"大"（1.0.0 > 1.0.0-rc.1）
    if (Number.isFinite(nx)) return 1;
    if (Number.isFinite(ny)) return -1;
    const c = String(x).localeCompare(String(y));
    if (c !== 0) return c;
  }
  return 0;
}

/**
 * 仓库语料：只扫**真正会运行/会部署**的东西。
 *
 * ⛔ 不扫 `docs/`：`docs/dsh-surface-baseline.json` 这类基线文件把宿主所有符号都列了一遍，
 *    在里面命中什么也不说明问题（2026-12-05 实测：不排除时 20 条交集里 11 条来自该文件）。
 * ⛔ 不扫 `archived-plugins/`：撤挂的代码，命中也无意义。
 *
 * @param {string} repoRoot
 * @returns {Map<string,string>} 相对路径 → 文本
 */
export function loadCorpus(repoRoot, {
  dirs = ['plugins', 'bin', 'presets', 'install'],
  rootFiles = ['package.json', 'cordis.patch.yml'],
  maxFiles = 4000,
  maxBytes = 48 * 1024 * 1024,
} = {}) {
  const corpus = new Map();
  let bytes = 0;
  const addFile = (p) => {
    if (corpus.size >= maxFiles || bytes >= maxBytes) return;
    // ⛔ 不收 `.md`：CHANGELOG / README 是历史叙述，在那里命中不说明"现在还在用"
    if (!/\.(js|mjs|yml|yaml|json)$/.test(p)) return;
    if (/\.test\./.test(p)) return;
    let text;
    try {
      if (statSync(p).size > 512 * 1024) return;
      text = readFileSync(p, 'utf8');
    } catch { return; }
    bytes += text.length;
    corpus.set(relative(repoRoot, p), text);
  };
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (corpus.size >= maxFiles || bytes >= maxBytes) return;
      if (e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'test') continue;
        walk(p);
        continue;
      }
      addFile(p);
    }
  };
  for (const d of dirs) walk(join(repoRoot, d));
  for (const f of rootFiles) addFile(join(repoRoot, f));
  return corpus;
}

/**
 * 把「迁移说明里被移除/改名的标识符」与仓库实际用法求交集。
 *
 * @param {{versions: Array}} guides   summarizeGuides 的产物
 * @param {Map<string,string>} corpus  相对路径 → 文本
 * @returns {{hits: Array, scanned: number}}
 */
export function findUsageHits(guides, corpus) {
  const hits = [];
  let scanned = 0;
  for (const v of guides?.versions ?? []) {
    for (const t of v.topics ?? []) {
      for (const id of t.removed ?? []) {
        scanned += 1;
        const files = matchCorpus(corpus, id);
        if (files.length > 0) hits.push({ version: v.version, topic: t.topic, identifier: id, kind: 'removed', files });
      }
    }
  }
  return { hits: hits.slice(0, CAPS.hits), scanned };
}

/** 词边界匹配，避免 `register` 命中 `registerFoo`；`ctx.tools.register` 这类点号写法也算命中 */
function matchCorpus(corpus, identifier) {
  if (!identifier || identifier.length < 3) return [];
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 小写裸词（`text` / `peer` / `resource`）在自然语言里也是常见词 ⇒ 要求它真的被调用
  const bare = !/[A-Z_]|\./.test(identifier) && !identifier.startsWith('@');
  const re = bare
    ? new RegExp(`(^|[^A-Za-z0-9_$])${escaped}\\s*\\(`)
    : new RegExp(`(^|[^A-Za-z0-9_$])${escaped}([^A-Za-z0-9_$]|$)`);
  const files = [];
  for (const [path, text] of corpus) {
    if (re.test(text)) {
      files.push(path);
      if (files.length >= 3) break;
    }
  }
  return files;
}
