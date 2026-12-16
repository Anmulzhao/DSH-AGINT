// agint-evolve: 提案入库前的**目标资产锚定门**（2026-12-13）。
//
// ## 它拦的是什么
//
// 生产实测（2026-12-13 取证）：`agint_evolve.execution` 43 条失败里，
// **25 条是同一个原因** `no target asset resolved (mentioned:N inRepo:0)`。
// 这 25 条对应 22 条提案，其中 **11 条正文一条仓库路径都没写**（`mentioned:0`）。
// 它们的共同形态：正文只说「修 X 插件的 Y 工具 schema」，不写要改哪个文件。
//
// 代价不是「失败一次」这么轻：
//   - `mode=immediate` + `requestedBy=approval` ⇒ 批准即入队，driver 扫一遍仓库、
//     定位不到目标 ⇒ 1 秒内确定性失败（`deterministic=true`，不重试）。
//   - 提案被 executor 结案成 `not-actionable`（2026-11-08 起的终局判决）。
//     人的「批准」被机器判死，而机器从一开始就没有可改的东西。
//   - 白烧的还有审批带宽：这些提案最终 12 条 wontfix / 10 条 applied，
//     人的判断与机器的 not-actionable 一致 —— 提案在**写的时候**就没写清楚。
//
// ## 判据
//
// 只拦**会进自动执行队列**的提案（`execMode !== 'manual'`）。manual 的提案是
// 给人看的分诊单，本来就不需要机器定位目标；oracle 的美谕提案全部显式
// `execMode: 'manual'`，不受影响。
//
// 两级，顺序有讲究：
//   ① **弱门**（无 IO）：正文抽不出任何仓库路径 token ⇒ 拒。
//   ② **强门**（需仓库文件清单）：抽出的路径在仓库里一条都不存在、且没有
//      「新建资产」意图 ⇒ 拒。
//   拿不到仓库文件清单时**只跑弱门** —— 部署位解析不出仓库根是常态，
//   在那里强拦会把所有提案一起拒掉（症状与「提案池断流」一模一样）。
//
// ## ⛔ 跨插件不许 import
//
// `extractRepoPaths` / `normalizeRepoPath` / `detectNewAssetIntent` 都在
// agint-evolution-driver 里。本仓硬约定：跨插件源码 import 在部署位
// （各自独立目录）会直接 ENOENT。这里保留一份**同宽**实现 ——
// 与 mandate.js 那份「故意更窄」的取向相反：mandate 漏认路径 = 范围偏小 = 安全；
// 本门漏认路径 = **误拒一条本来能执行的提案** = 不安全。所以必须同宽，
// 并由 `test/anchor-gate.test.mjs` 与 driver 侧用例各自钉住行为一致。

/**
 * 路径 token。与 driver `PATH_TOKEN` 逐字同形（不引它，见文件头）。
 * 含目录分隔符的相对路径 + 常见源码/配置后缀 + 可选行号后缀。
 */
const PATH_TOKEN = '[~$A-Za-z0-9_\\-./{}]+\\.(?:json|mjs|cjs|js|md|yml|yaml|txt|sh)(?![A-Za-z0-9])(?::\\d+(?:-\\d+)?)?';

/**
 * 从提案文本里抽出所有「看起来是仓库路径」的 token。
 *
 * 三条口径与 driver `extractRepoPaths` 同宽（顺序即优先级）：
 *   ① 整段反引号就是一个路径；
 *   ② 反引号里是一段命令 ⇒ 片段内再扫一次 token，**只收含 `/` 的**
 *      （命令里的裸文件名 `package.json` 多半是参考，不是要改的目标）；
 *   ③ 统一按首次出现位置排序去重（文档顺序是 driver 的候选排序口径）。
 *
 * ⛔ 不从裸文本里抓（没有反引号就不算引用，噪音太大）；
 *    不在这里判存在性 —— 由 checkAnchor 的仓库清单过滤负责。
 *
 * @param {string} text
 * @returns {string[]} 去重后的路径 token（保持首次出现顺序）
 */
export function extractAnchorPaths(text) {
  const src = String(text ?? '');
  /** @type {{p:string, at:number}[]} */
  const hits = [];

  const bare = new RegExp('`(' + PATH_TOKEN + ')`', 'g');
  let m;
  while ((m = bare.exec(src)) !== null) hits.push({ p: m[1], at: m.index });

  const span = /`([^`\n]+)`/g;
  const token = new RegExp(PATH_TOKEN, 'g');
  while ((m = span.exec(src)) !== null) {
    const inner = m[1];
    token.lastIndex = 0;
    let t;
    while ((t = token.exec(inner)) !== null) {
      if (t[0].startsWith('//')) continue; // URL 的 `//example.com/a.js` 尾巴
      if (!t[0].replace(/^\.\//, '').includes('/')) continue;
      hits.push({ p: t[0], at: m.index + 1 + t.index });
    }
  }

  hits.sort((a, b) => a.at - b.at);
  const out = [];
  for (const h of hits) {
    const p = h.p.replace(/^\.\//, '');
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 部署位路径 → 仓库相对路径。与 driver `normalizeRepoPath` 同口径：
 * 只剥**已知的壳**，不做模糊猜测。剥完还不认识就原样返回，由调用方判「定位不到」。
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeAnchorPath(raw) {
  let p = String(raw ?? '').trim();
  if (!p) return '';
  p = p.replace(/:\d+(?:-\d+)?$/, '');              // 行号：index.js:793
  p = p.replace(/\\/g, '/');                        // Windows 分隔符
  p = p.replace(/^\.\//, '');
  p = p.replace(/^\$\{?DSH_HOME\}?\/?/, '');        // $DSH_HOME / ${DSH_HOME}
  p = p.replace(/^~\//, '');
  // ① 部署 bundle：<任意>/.agint-bundle/plugins/x → plugins/x
  let m = p.match(/\.agint-bundle\/(.+)$/);
  if (m) return m[1].replace(/^\.\//, '');
  // ② host 包位：⛔ 必须排在 ③ 之前 —— 这条路径里也含 `plugins/`
  m = p.match(/node_modules\/@agint\/host\/(.+)$/);
  if (m) return m[1];
  // ③ profile 实体位：profiles/<名>/plugins/x → plugins/x
  m = p.match(/(?:^|\/)profiles\/[^/]+\/plugins\/(.+)$/);
  if (m) return `plugins/${m[1]}`;
  // ④ 绝对路径带仓库根
  m = p.match(/\/(?:DSH-AGINT|DSH-AGINT\.wiki)\/(.+)$/);
  if (m) return m[1];
  return p;
}

/**
 * 正文里「要求新建资产」的信号。与 driver `scope.js` 的 `NEW_ASSET_HINTS` 同形。
 *
 * 命中即豁免强门：新建类提案正文写的路径在仓库里**本来就不存在**，
 * 拿存在性去判会把它们全部误拒。
 */
const NEW_ASSET_HINTS = [
  [/抽\s*(一\s*)?份?\s*(共用|共享|公共)/u, '要求抽共用模块'],
  [/(共用|共享|公共)\s*(模块|替身|基类|工具|文件)/u, '提到共用模块'],
  [/(新建|新增)\s*(一个)?\s*(共用|共享|公共)?\s*(文件|模块)/u, '要求新建文件/模块'],
  [/plugins\/_shared\//u, '正文写出共用目录路径'],
];

/**
 * @param {string} text
 * @returns {string[]} 命中的理由（空数组 = 没有这类要求）
 */
export function detectNewAssetIntent(text) {
  const s = String(text ?? '');
  const out = [];
  for (const [re, label] of NEW_ASSET_HINTS) {
    if (re.test(s) && !out.includes(label)) out.push(label);
  }
  return out;
}

/**
 * 后缀兜底：提案只写半截 `lib/index.js` 时，找出仓库里唯一能对上的那个。
 *
 * ⛔ 有歧义就返回 null —— 改错文件比不改更糟（与 driver `matchRepoFile` 同取向）。
 *
 * @param {string[]} mentioned 已归一化的路径
 * @param {string[]} repoFiles 仓库相对路径清单
 * @returns {string|null}
 */
export function matchAnchorFile(mentioned = [], repoFiles = []) {
  const set = new Set(repoFiles);
  const norm = [...new Set(mentioned.map(normalizeAnchorPath).filter(Boolean))];
  if (norm.some((p) => set.has(p))) return null; // 精确命中时不需要兜底

  const cands = new Set();
  for (const p of norm) {
    if (!p.includes('/')) continue; // 单段太泛（`index.js` 能匹配半个仓库）
    for (const f of set) {
      if (f === p) { cands.add(f); continue; }
      if (f.endsWith(`/${p}`) || p.endsWith(`/${f}`)) cands.add(f);
    }
  }
  const uniq = [...cands];
  if (uniq.length === 1) return uniq[0];
  if (!uniq.length) return null;
  // 多个候选：只有其中一个**完整包含**其余路径时才算确定，否则算歧义。
  const sorted = uniq.sort((a, b) => b.length - a.length);
  const top = sorted[0];
  return sorted.every((x) => x === top || top.endsWith(`/${x}`)) ? top : null;
}

/**
 * 从提案标题/正文里定位目标技能名。与 driver `resolveTargetSkill` 同口径：
 * 词边界命中、长名优先、无命中返回 null（不猜）。
 *
 * ⛔ 这一路必须先于路径判定：driver 的 `resolveTargetAssets` 就是先查技能、
 *    查不到才查仓库路径。门若只认路径，会把「改 github-push 技能」这类
 *    **driver 明明能执行**的提案误拒。
 *
 * @param {{title?:string, body?:string}} candidate
 * @param {string[]} skillNames 可用技能名清单
 * @returns {string|null}
 */
export function resolveAnchorSkill(candidate, skillNames = []) {
  if (!candidate || !Array.isArray(skillNames) || !skillNames.length) return null;
  const hay = `${candidate?.title ?? ''}\n${candidate?.body ?? ''}`.toLowerCase();
  const sorted = [...skillNames].sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const needle = String(name).toLowerCase();
    if (!needle) continue;
    const re = new RegExp(`(?<![a-z0-9-])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-])`);
    if (re.test(hay)) return name;
  }
  return null;
}

/**
 * 锚定门判定。
 *
 * @param {{title?:string, body?:string, source?:string}} candidate 提案（未落库的行即可）
 * @param {string[]|null} repoFiles 仓库相对路径清单；**null = 拿不到**（只跑弱门）
 * @param {string[]} [skillNames] 可用技能名；命中技能也算锚定成功
 * @returns {{ok:boolean, level:'none'|'weak'|'strong', mentioned:string[], inRepo:string[],
 *            suffixHit:string|null, skillHit:string|null, newAsset:string[], reason:string}}
 */
export function checkAnchor(candidate, repoFiles = null, skillNames = []) {
  const hay = `${candidate?.title ?? ''}\n${candidate?.body ?? ''}\n${candidate?.source ?? ''}`;
  const mentioned = extractAnchorPaths(hay);
  const newAsset = detectNewAssetIntent(hay);
  const norm = [...new Set(mentioned.map(normalizeAnchorPath).filter(Boolean))];

  // ── 技能通道：driver 先查技能，命中即锚定成功 ──────────────────────
  const skillHit = resolveAnchorSkill(candidate, skillNames);
  if (skillHit) {
    return {
      ok: true, level: 'strong', mentioned, inRepo: [], suffixHit: null, skillHit, newAsset,
      reason: `正文点名了技能 ${skillHit}（driver 先查技能通道）`,
    };
  }

  // ── 弱门：一条路径都没写 ──────────────────────────────────────────
  if (norm.length === 0) {
    return {
      ok: false, level: 'weak', mentioned, inRepo: [], suffixHit: null, skillHit: null, newAsset,
      reason: '提案正文没有写出任何仓库路径（反引号包裹的相对路径，如 '
        + '`plugins/agint-cron/lib/jobs.js`），也没有点名任何可用技能。'
        + '执行器靠这两条通道定位要改的目标，抽不到 ⇒ 批准后必定判 not-actionable。',
    };
  }

  // ── 拿不到仓库清单：只跑弱门 ──────────────────────────────────────
  if (!Array.isArray(repoFiles) || repoFiles.length === 0) {
    return {
      ok: true, level: 'weak', mentioned, inRepo: [], suffixHit: null, skillHit: null, newAsset,
      reason: `正文写了 ${norm.length} 条路径，但当前解析不出仓库文件清单，`
        + '存在性未校验（只过了弱门）',
    };
  }

  // ── 强门：写了路径，但仓库里一条都不存在 ──────────────────────────
  const set = new Set(repoFiles);
  const inRepo = norm.filter((p) => set.has(p));
  if (inRepo.length > 0) {
    return {
      ok: true, level: 'strong', mentioned, inRepo, suffixHit: null, skillHit: null, newAsset,
      reason: `正文写了 ${norm.length} 条路径，其中 ${inRepo.length} 条在仓库里真实存在`,
    };
  }
  const suffixHit = matchAnchorFile(mentioned, repoFiles);
  if (suffixHit) {
    return {
      ok: true, level: 'strong', mentioned, inRepo, suffixHit, skillHit: null, newAsset,
      reason: `正文写的路径在仓库里不逐字存在，但后缀唯一对得上 ${suffixHit}`,
    };
  }
  if (newAsset.length > 0) {
    return {
      ok: true, level: 'strong', mentioned, inRepo, suffixHit: null, skillHit: null, newAsset,
      reason: `正文写的路径在仓库里不存在，但命中新建资产意图（${newAsset.join('、')}）`,
    };
  }
  return {
    ok: false, level: 'strong', mentioned, inRepo, suffixHit: null, skillHit: null, newAsset,
    reason: `正文写了 ${norm.length} 条路径，但仓库里一条都不存在：${norm.join('、')}`
      + '。执行器会判 not-actionable。',
  };
}

/**
 * 锚定门失败时抛出的错误文本。措辞要能让人**当场改对**：
 * 两条出路（写清路径 / 显式声明 manual）都写出来。
 *
 * @param {{level:string, reason:string, mentioned:string[]}} verdict
 * @returns {string}
 */
export function anchorRejectionMessage(verdict) {
  return 'agint-evolve: 提案缺少可执行的目标资产，拒绝入库 ——\n'
    + `  ${verdict.reason}\n`
    + '  两条出路：\n'
    + '  ① 在正文用反引号写出要改的**仓库相对路径**（部署位路径也算，会自动归一）；\n'
    + '  ② 这条提案本来就要人做 ⇒ 显式传 execMode: "manual"，它只存为建议、不进自动执行队列。';
}
