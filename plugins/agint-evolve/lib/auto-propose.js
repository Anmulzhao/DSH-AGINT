/**
 * agint-evolve: findings → 提案草稿（纯函数，无 IO、无服务依赖）
 *
 * ## 为什么有这个文件
 *
 * 周复盘一直在产出 findings，但 findings 只会被**打印进 markdown**，然后等某个会话
 * 读到报告、再手动调 `evolve_propose`。没人读就零输入 —— 2026-11-29 提案池清零、
 * `evolution-cycle` 连续 `skipped=true / poolSize=0` 就是这么来的。断的不是门，
 * 是「发现 → 提案」这一跳没有机器通道。
 *
 * 本模块只做纯逻辑：给一批 findings，产出**可提交的草稿**。是否真提交、能不能提交
 * （去重 / 冷却 / 每周配额 / dry-run）由调用方（`index.js` 的 writeReview）决定。
 *
 * ## 三条边界（写在代码里，不靠记忆）
 *
 * 1. **白名单**：只有列在 `AUTO_PROPOSALS` 里的 key 才会成案。其余 finding 只进报告。
 *    自动成案的成本是「占用人的审批带宽」，宁少勿滥。
 * 2. **按 key 聚合**：同一个 key 的多条 finding 合成**一条**提案（列事实），
 *    不是一条 finding 一条提案。否则一次 29 个 cron job 失效会灌 29 条。
 * 3. **不自批**：草稿 status 恒为 proposed。自动成案只解决「没人读报告就零输入」，
 *    不解决「谁来判」。⚠️ 注意 `autoExecutable` 自 v0.21.0 起只是惰性历史标记
 *    （批准即自动执行），所以**不能**用它表达「这条别自动做」——真要不自动做，
 *    得设 `execMode: 'manual'`。本模块不设该字段：这些分诊单要么被人认领后拆解，
 *    要么被 driver 当成候选去试；两条路都需要人看结果，见下方 body 里的红线。
 */

export const AUTO_SOURCE_PREFIX = 'evolve-review:auto';

/** 白名单：finding key → 提案模板。⛔ 没列在这里的 key 永远不会自动成案。 */
export const AUTO_PROPOSALS = {
  'tests.knownRed': {
    category: 'other',
    sourceKey: 'tests.knownRed',
    title: (facts) => `清掉长期无主红测试：${facts.length} 条超期（最长 ${Math.max(...facts.map((f) => f.ageDays ?? 0))} 天）`,
    why: '路线图「基础设施静默失效」一节要求「长期红的逐条定归属，不允许无主红测试常驻」。'
      + '这条待办一直没做完，不是因为难，是因为红绿不可信（临时目录、依赖解析）——'
      + '`bin/run-tests.mjs` 修好跑法后，清单第一次可信。',
    evidence: (facts) => facts.map((f) => `- \`${f.file}\` · ${f.test}`
      + `（disposition=${f.disposition ?? 'unclassified'}，since ${f.since ?? '未知'}${f.owner ? `，owner ${f.owner}` : ''}）`),
    options: [
      '真要修 ⇒ 修完把条目从 `test/known-red.json` 删掉（`--update-baseline` 会自动丢弃已转绿的）',
      '确认无害 ⇒ disposition 改 `known-red` 并写清为什么可以留着',
      '本机/平台特有 ⇒ disposition 改 `env`，并在测试里补 `skip`（别让它常驻红）',
      '已经不该存在 ⇒ 删测试，别让它变成永久噪音',
    ],
    acceptance: '`node bin/run-tests.mjs` 退出 0（无新增红、无无主红）',
  },
  'ingest.stale': {
    category: 'service',
    sourceKey: 'ingest.stale',
    // 2026-12-13：这条模板的正文只写通道名（`adversarial` / `external-git`），
    // 抽不出任何仓库路径 ⇒ 执行器必定判 not-actionable。它本来就是要人查上游的分诊单，
    // 所以显式声明 manual：批准只改状态、不建自动执行任务。
    // ⛔ 不是为了绕过锚定门 —— 是如实声明「这条没有机器可改的目标」。
    execMode: 'manual',
    title: (facts) => `采集通道滞留：${facts.map((f) => f.id).join(' / ')}`,
    why: '2026-11-07 起五条采集线陆续停摆 23 天，期间 `errorCount` 全程为 0、'
      + '所有指标都显示「正常 —— 只是没有数据」。这类静默失效比崩溃贵，因为它不打断任何人。',
    evidence: (facts) => facts.map((f) => `- \`${f.id}\`：${f.why}`),
    options: [
      '查上游采集器是否真的还在跑（本次判据见 `input-gateway-watchdog`）',
      '确认通道是否应停用 ⇒ 停用要写进 config，而不是让它挂着当装饰',
      '若是调度窗口错过 ⇒ 应当由补跑逻辑兜住，别靠人盯',
    ],
    acceptance: '通道 `lastFetchAt` 回到 1 个周期内，或该通道被显式停用',
  },
  'cron.stale': {
    category: 'service',
    sourceKey: 'cron.stale',
    // 2026-12-13：正文只写 job id（`oracle-daily`），抽不出仓库路径 ⇒ 同上，显式 manual。
    execMode: 'manual',
    title: (facts) => `定时任务失效：${facts.map((f) => f.id).join(' / ')}`,
    why: 'cron 是 AGINT 唯一的节拍器。任务失效不会报错，只会「这一轮没发生」——'
      + '下游看到的永远是「没有新数据」，与「没有问题」长得一样。',
    evidence: (facts) => facts.map((f) => `- \`${f.id}\`：${f.reason ?? '未知原因'}`),
    options: [
      '确认是排班漂移（周期/时区）还是宿主不在线丢轮次',
      '需要补跑判据的，参照 2026-12-01 采集通道那批修法（最近计划时刻 vs 持久化 lastFetchAt）',
      '确实不再需要的任务 ⇒ 从 jobs.js 删掉，别留僵尸',
    ],
    acceptance: '该任务在下一个计划窗口内被观察到实际执行（不是只看 exitCode）',
  },
  'cron.staleInactive': {
    category: 'service',
    sourceKey: 'cron.staleInactive',
    // 2026-12-13：同上（正文只有 job id）。
    execMode: 'manual',
    title: (facts) => `定时任务久未活动：${facts.map((f) => f.id).join(' / ')}`,
    why: '「从没跑过」与「过期没跑」是两个维度：过期通道对从未运行的任务看不见，'
      + '于是新加的 job 写错 id 也永远不会被点名。',
    evidence: (facts) => facts.map((f) => `- \`${f.id}\`：${f.reason ?? '未知原因'}`),
    options: [
      '核对 id 是否拼错（写错 id 的 job 永远不会被唤起，且不报错）',
      '核对 schedule 表达式与宿主时区',
    ],
    acceptance: '该 job 在 metrics/cron 状态里出现最近一次实际执行时间',
  },
};

/** 中文里说人话的 key → 段落标题，避免提案标题里出现英文 key。 */
const KEY_LABEL = {
  'tests.knownRed': '长期红测试',
  'ingest.stale': '采集通道滞留',
  'cron.stale': '定时任务失效',
  'cron.staleInactive': '定时任务久未活动',
};

/**
 * 从 findings 里挑出可自动成案的部分，按 key 聚合成草稿。
 *
 * @param {Array<{level:string,key:string,message:string,detail?:object}>} findings
 * @param {{today?: string}} [opts]
 * @returns {Array<{key:string,source:string,title:string,body:string,category:string,assumedBy:string}>}
 */
export function buildDrafts(findings, opts = {}) {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const byKey = new Map();

  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || f.level === 'ok' || !AUTO_PROPOSALS[f.key]) continue;
    // detail 是结构化事实（探针负责填），没有就跳过 —— 拿 message 里的自然语言
    // 反解事实是最贵的一类脆弱耦合，宁可不提。
    const facts = Array.isArray(f.detail?.facts) ? f.detail.facts : [];
    if (facts.length === 0) continue;
    if (!byKey.has(f.key)) byKey.set(f.key, []);
    byKey.get(f.key).push(...facts);
  }

  const drafts = [];
  for (const [key, facts] of byKey) {
    const tpl = AUTO_PROPOSALS[key];
    if (!tpl) continue;
    const label = KEY_LABEL[key] ?? key;
    const body = [
      `> 本提案由 \`agint-evolve\` 周复盘自动生成（source=\`${AUTO_SOURCE_PREFIX}:${key}\`，${today}）。`,
      '> **未自批**：status 恒为 proposed，需人审后才会进执行队列。',
      '',
      '## 一、事实',
      '',
      ...tpl.evidence(facts),
      '',
      '## 二、为什么现在提',
      '',
      tpl.why,
      '',
      '## 三、处置选项',
      '',
      ...tpl.options.map((o, i) => `${i + 1}. ${o}`),
      '',
      '## 四、验收判据',
      '',
      `- ${tpl.acceptance}`,
      '',
      '## 五、边界',
      '',
      '- 同一 key 一周内最多提一条（配额 3 条/周，先到先得），已在池中或被否决过的不重复提。',
      `- 归因口径：${label}的事实由周复盘快照给出，不在这里二次推断。`,
    ].join('\n');

    drafts.push({
      key,
      source: `${AUTO_SOURCE_PREFIX}:${key}`,
      title: tpl.title(facts),
      body,
      category: tpl.category,
      assumedBy: 'agint-evolve:writeReview',
      // 2026-12-13：模板可显式声明 manual（正文没有机器可改的目标）。
      // 不声明 ⇒ 走默认计划（immediate），由锚定门在 propose() 里把关。
      ...(tpl.execMode ? { execMode: tpl.execMode } : {}),
    });
  }

  // 顺序稳定：先测试与采集（系统自产的信号），再 cron（多为配置性问题）。
  const order = ['tests.knownRed', 'ingest.stale', 'cron.stale', 'cron.staleInactive'];
  drafts.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  return drafts;
}

/**
 * 一周的起点（本地时区周一 00:00），用于「每周配额」。
 * @param {number} nowMs
 * @returns {number}
 */
export function startOfWeek(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7; // 周一 = 0
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

/**
 * 决定哪些草稿真的提交。三条闸门，顺序有讲究：
 *
 *   ① **去重**（池中已有同 key 的 proposed/approved）—— 重复提只会制造审批噪音
 *   ② **冷却**（近期被 rejected/wontfix）—— 同一件事一月内被否两次以上，就是骚扰
 *   ③ **配额**（本周自动提案数 ≥ cap）—— 防「一次事故灌满提案池」
 *
 * ⛔ 跳过必须带原因字符串：静默跳过会让「没提案」与「提了但被过滤」分不清，
 *   而这正是本模块要消灭的那类不可观测。
 *
 * @param {Array<object>} drafts
 * @param {{existing?: Array<object>, weeklyCap?: number, now?: number, cooldownDays?: number}} opts
 */
export function chooseDrafts(drafts, opts = {}) {
  const existing = Array.isArray(opts.existing) ? opts.existing : [];
  const weeklyCap = Number.isFinite(opts.weeklyCap) ? opts.weeklyCap : 3;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const cooldownDays = Number.isFinite(opts.cooldownDays) ? opts.cooldownDays : 30;
  const weekStart = startOfWeek(now);

  let used = existing.filter((p) => String(p.source ?? '').startsWith(AUTO_SOURCE_PREFIX)
    && Date.parse(p.createdAt ?? '') >= weekStart).length;

  const create = [];
  const skipped = [];

  for (const d of drafts) {
    const live = existing.find((p) => p.source === d.source && (p.status === 'proposed' || p.status === 'approved'));
    if (live) {
      skipped.push({ key: d.key, reason: `池中已有同类提案（${String(live.id).slice(0, 8)}，status=${live.status}）` });
      continue;
    }
    const cooled = existing.find((p) => p.source === d.source
      && (p.status === 'rejected' || p.status === 'wontfix')
      && now - Date.parse(p.updatedAt ?? p.createdAt ?? 0) < cooldownDays * 86400_000);
    if (cooled) {
      skipped.push({ key: d.key, reason: `近期已被否决（${String(cooled.id).slice(0, 8)}），${cooldownDays} 天内不重复提` });
      continue;
    }
    if (used >= weeklyCap) {
      skipped.push({ key: d.key, reason: `本周自动提案配额已用尽（${used}/${weeklyCap}）` });
      continue;
    }
    create.push(d);
    used += 1;
  }

  return { create, skipped };
}
