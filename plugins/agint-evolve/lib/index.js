/**
 * agint-evolve: host service plugin (provides `agint.evolve`).
 *
 * HOST plane, single instance: the review loop's data + proposal layer.
 *
 * - Reviews are markdown files under a configured root (default
 *   ${HOME}/projects/agint-dsh/reviews) — files stay human-readable and
 *   diff-able, same medium as the wiki.
 * - Proposals live in the `agint_evolve` storage domain (unique name, K12)
 *   so their status can be queried and updated across sessions.
 *
 * The intelligence stays in the model: dataSnapshot() gathers facts from the
 * agint-* services, writeReview() renders a review report with auto-detected
 * findings, and the session reads the report, proposes improvements
 * (evolve_propose), and tracks them (evolve_set_status). The Sunday cron job
 * `evolve-review` calls writeReview() automatically.
 *
 * Row (profile cordis.patch.yml):
 *   - insert:
 *       - id: agint-evolve
 *         name: ./plugins/agint-evolve/lib/index.js
 *         config:
 *           root: .../agint-dsh/reviews
 */

import { readFile, writeFile, readdir, stat, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { findingsFromSnapshot, buildReport } from './report.js';
// 2026-12-02：findings → 提案草稿（纯函数）。⛔ 它不提交任何东西 ——
// 提交与否由 writeReview 里的去重 / 冷却 / 配额决定，别把策略挪进这个模块。
import { buildDrafts, chooseDrafts, AUTO_SOURCE_PREFIX } from './auto-propose.js';
// 2026-12-13：提案入库前的目标资产锚定门（纯函数，判据与 driver 同宽）。
// ⛔ 不要改成从 agint-evolution-driver import —— 跨插件源码 import 在部署位会 ENOENT。
import { checkAnchor, anchorRejectionMessage } from './anchor-gate.js';
// W8-3 审批凭据：纯函数模块，无外部依赖。
// ⛔ 不要改成从 agint-evolution-driver import —— 跨插件源码 import 在部署位会 ENOENT。
import { grantMandate, checkMandate } from './mandate.js';
import {
  EXEC_MODES,
  EXEC_STATES,
  EXEC_VERDICTS,
  JOB_STATES,
  normalizeExec,
  validateExecPlan,
  autoEnqueueBlocker,
  computeDueAt,
  isJobDue,
  isOrphanExecution,
  weeklyUsage,
  startOfWeek,
  describeExecution,
  // 别名：服务上也有同名方法，直接用原名在 svc 里会看起来像自引用。
  ticketStage as stageOf,
  TICKET_STAGES,
} from './execution.js';

const name = 'agint-evolve';
const inject = ['storageDomain'];

const Config = z.object({
  root: z.string().min(1, 'agint-evolve: config.root is required'),
  // A4：eval 存量 FAIL 归因产物（`node bin/attribute-eval-fails.mjs --json` 的落盘产物）。
  // 可选 —— 不配就整章印「本周未采到」，⛔ 绝不印「0 个 FAIL」（K：没查 ≠ 没有）。
  // ⚠️ 路径在 apply() 里从 import.meta.url 推导（仓库根 = 插件所在 plugins/<name>/lib 的上两级），
  //    不用环境变量：cron 的 cwd 与宿主环境都不可靠（与 quality-sandbox 同款做法）。
  evalAttributionPath: z.string().min(1).optional(),
  // 2026-10-30：`partial`（job 成功、提案没做完）之后最多自动续跑几次。
  // ⛔ 0 = 不续跑（回到 2026-10-28 的行为：落进「等手动执行」工作单）。
  // 默认 5 —— 与 unitsTotal 的常见量级同阶，且真正的止损是「这一轮有没有推进」
  // （见 continuePartial：剩余单元没变就不再排），这个数只是兜底。
  maxAutoContinuations: z.number().int().nonnegative().max(50).default(5),
  // 2026-11-14：提案**批准后的默认执行计划**，由服务端在 propose() 写进提案行。
  // 出厂即开（immediate）；配成 'manual' 可一键退回「批准只改状态、不建任务」。
  // ⛔ 这里改的是「新提案的默认计划」，不是「已批准老行的行为」——老行没有
  //    execMode 字段，normalizeExec() 仍把缺字段归一成 manual，升级不会让存量
  //    提案突然开始改代码。两个默认值服务两个不同目的，不冲突。
  defaultExecMode: z.enum(EXEC_MODES).default('immediate'),
  // ⛔ 2026-12-01 删桥：原 scheduleBridge 配置项（批准后建 dsh 原生自动化任务）已移除。
  //    原因见 docs：那条任务到点只是拉起一个 agent 会话再调回 executor 的 tick
  //    （且 force 穿透环境熔断），成本高、不替代轮询、还够不到队列不变量。
  //    残留配置写在这里不会报错（zod 默认剥离未知键），但已无任何行为。
  //
  // 2026-12-02（A1）：**findings 自动转提案**。修的是「周复盘只写 md，没人读就零输入」——
  //   2026-11-29 提案池清零、evolution-cycle 连续 skipped=true/poolSize=0 的机制层根因。
  //   ⛔ 出厂默认只开「白名单 + 每周 3 条 + 30 天冷却」，不是全量自动提案：
  //      自动成案的成本是占用人的审批带宽，宁可少提。
  autoPropose: z.object({
    enabled: z.boolean().default(true),
    // 只算账不落库：想在真机上先看一周会提什么，用这个。
    dryRun: z.boolean().default(false),
    weeklyCap: z.number().int().min(0).max(20).default(3),
    cooldownDays: z.number().int().min(1).max(365).default(30),
    // 「红多久算长期」—— 与 test/known-red.json 的 since 配合。小于 14 天的新红由
    // bin/run-tests.mjs 的门禁当场拦，不需要周报再催一遍。
    knownRedStaleDays: z.number().int().min(1).max(365).default(14),
    // 采集通道「多久不采算滞留」。⛔ 粗判据：精判据在 input-gateway-watchdog
    // （按各通道设计周期算 5 倍 + 6h 宽限），两处不一致时以看门狗为准。
    ingestStaleDays: z.number().int().min(1).max(90).default(7),
  }).default({}),
  // A2 产物路径：全仓测试的 known-red 归属清单（bin/run-tests.mjs 维护）。
  // 与 evalAttributionPath 同款：部署位祖先里没有 test/ ⇒ 必须显式给，
  // 否则 knownRedUnresolved=true，周报明写「未采到」而不是「0 条红」。
  knownRedPath: z.string().min(1).optional(),
  // 2026-12-13：锚定门用的仓库根。省略时按 env AGINT_REPO_ROOT → 逐级向上探测。
  // 三处都解析不出 ⇒ anchorRepoFiles 传 null，锚定门**只跑弱门**（见 propose）。
  // ⛔ 不在这里默认成某个固定路径：解析不出与「仓库里没这个文件」是两件事。
  anchorRepoRoot: z.string().min(1).optional(),
  // 锚定门总开关。出厂即开；关掉只用于排查「门是不是误拦了某条本该执行的提案」。
  anchorGate: z.boolean().default(true),
});

/**
 * 从本文件位置向上找**真实存在 `eval/` 的仓库根**。
 *
 * ⛔ 2026-10-04 部署位实测修正（A4 原实现的真缺陷）：
 *   原实现按固定层数 `new URL('../../../')` 推根，这隐含假设「插件住在**仓库**的
 *   plugins/ 下」。但宿主真正加载的是**部署位**那份：
 *     boot 源  ~/.dsh/.agint-bundle/plugins/agint-evolve/lib/index.js
 *     镜像位  ~/.dsh/profiles/web/plugins/agint-evolve/lib/index.js
 *   往上三级分别是 `.agint-bundle/` 与 `profiles/web/` —— **两处都没有 `eval/`**。
 *   ⇒ 固定层数在部署位必推错目录，周报永远印「本周未采到」，而且看不出是路径错
 *     还是真没数据（静默降级，正是本节要防的那类失败）。
 *
 * 改为**逐级向上探测 + 存在性判据**：命中含 `eval/` 的祖先才算找到。
 * 找不到就返回 null，让调用方把「路径没解析出来」当成一种**独立的可观测状态**
 * 报出来，而不是伪装成「没采到数据」。
 *
 * 不用环境变量、不用 cwd（K：cron 的 cwd 与宿主环境都不可靠）。
 * @returns {string|null} 仓库根绝对路径；探测不到返回 null
 * 导出供单测直接验「生产函数在当前所在位置的行为」——
 * ⛔ 只在测试里复算一遍算法不算数：复算的那份和生产的不是同一份代码。
 */
export function repoRootFromHere() {
  let dir = dirname(fileURLToPath(import.meta.url));
  // 最多向上 8 级：lib→插件→plugins→(仓库|bundle|profile)→…
  // 超過这个深度还没命中 eval/，基本可判定「此处不是仓库布局」，早停不空转。
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, 'eval'))) return dir;
    const up = dirname(dir);
    if (up === dir) break; // 到根了
    dir = up;
  }
  return null;
}

// 提案状态五档（2026-10-23 加 `approved`）。
//
// ⛔ 为什么不复用 `applied` 表示「老板批准了」：`applied` 的语义是**已落地**，
//    note 里写的是落地证据（改了什么文件）。把「同意做」写成 `applied` 会让
//    proposal 表说假话 —— 而未落地的提案占着 applied，事后无法区分「真做完」
//    与「只是点了头」。`approved` 补的是「人工批准、尚未执行」这一档，
//    它让待批队列第一次有出口：proposed → approved → applied。
//
// 状态流转（只增不改，历史行全部仍合法）：
//   proposed ──批准──▶ approved ──落地──▶ applied
//        └──拒绝──▶ rejected
//        └──暂不处理──▶ wontfix
//   人工改判允许回 proposed（家族面板提供「撤销」，走 setStatus 同一出口）。
const proposalSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  category: z.enum(['rule', 'skill', 'doc', 'preset', 'service', 'plugin', 'other']).default('other'),
  status: z.enum(['proposed', 'approved', 'applied', 'rejected', 'wontfix']).default('proposed'),
  source: z.string().default(''),
  note: z.string().default(''),
  // 2026-10-27：`approved` 只说了「同意做」，没说「现在能做」。
  //
  // 实测反例（提案 a85ef850）：老板 2026-10-26 批准"权重真标定"，可这条的
  // 前置是「攒够 8-12 周人工标注样本」，当周周报明确 31/31 未标注且**冻结**
  // 权重常量。于是它在待办里挂成一张「工作单」，催人去动手 —— 而真动手就
  // 违反自家门禁。这一档缺的不是状态，是「为什么还不能做」的表达位。
  //
  //   blocker           —— 阻塞原因（卡在什么上）
  //   unblockCondition  —— 解锁条件（等什么满足才算能动手）
  //
  // 空串 = 没卡住。历史行没有这两个字段 ⇒ 读到 undefined，一律按空串归一
  // （normalize()），绝不把「字段缺席」读成「阻塞原因未知」。
  blocker: z.string().default(''),
  unblockCondition: z.string().default(''),
  // 2026-10-27：`approved` 之后由谁动手？此前答案是「没有人」—— driver 只挑
  // status:'proposed'，approved 的行它不看，于是批准完的提案在家族面板里挂成
  // 一张催办工作单。这七个字段是「批准即入执行流程」的载体：
  //
  //   execMode          manual（只批准）/ immediate（立即）/ scheduled（定时）
  //   execAt            scheduled 的到期时刻（ISO）；其余模式为空串
  //   execState         idle / queued / running / succeeded / failed / deferred / cancelled
  //   execAttempts      已尝试次数（由执行器 claim 时自增）
  //   execError         最近一次失败/顺延的原因（空串 = 没有）
  //   execStartedAt     最近一次开始执行的时刻
  //   execFinishedAt    最近一次结束（成功或失败）的时刻
  //
  // ⛔ schema 默认仍是 manual，但它的含义是**历史行兜底**，不是新提案的口径：
  //    加字段之前写的老行没有 execMode，读进来由 normalizeExec() 归一成 manual，
  //    于是升级不会让存量提案突然开始改代码。
  //    新提案的计划由 propose() 显式写入（默认来自 config.defaultExecMode = immediate），
  //    所以「批准」这一动作不再依赖调用方记得传 execMode —— 批准即形成自动化任务。
  //    要「只批准、不自动跑」，由**提议方**显式声明 execMode='manual'（结构化否决，
  //    不是靠正文里写一句「永不 auto-apply」让执行器去猜）。
  execMode: z.enum(EXEC_MODES).default('manual'),
  execAt: z.string().default(''),
  execState: z.enum(EXEC_STATES).default('idle'),
  execAttempts: z.number().int().nonnegative().default(0),
  execError: z.string().default(''),
  execStartedAt: z.string().default(''),
  execFinishedAt: z.string().default(''),
  // 2026-11-07：提案级执行的「范围账」。
  //
  // 以前只有 job 上有 unitsApplied/unitsTotal/remainingUnits，面板只读 proposal 表
  // ⇒ 老板在家族面板里看不到「这条提案改了哪几个文件、还差几个」。
  // driver v0.11.0 起一次执行交回 commits[]（含新建文件），在这里同步写到提案行。
  // ⛔ 全部 default：老提案没有这些字段，读进来一律按「没有范围信息」处理。
  execUnitsApplied: z.number().int().nonnegative().default(0),
  execUnitsTotal: z.number().int().nonnegative().default(0),
  execRemainingUnits: z.array(z.string()).default([]),
  execCommits: z.array(z.object({
    path: z.string(),
    policyDecision: z.string().default(''),
    created: z.boolean().default(false),
  })).default([]),
  // 2026-11-08：执行器的**终局判决**（提案 cdf41d63 收口）。
  //
  // 在此之前，一次自动执行只有「跑成了」和「没跑成」两种落法：后者把提案留在
  // `approved + execState=failed`（悬案，等一个不会自动来的动作）。实测当天
  // 生产存储里 2 条提案就停在这个状态，37 条执行行全是 failed。
  //
  // 判决 = 「为什么没落地」的一个可读字段。空串 = 还没判（尚未执行或还在顺延）。
  // ⛔ default('')：老行照读不报错；加字段不改 domain version（见上方注释）。
  // 枚举口径见 lib/execution.js 的 EXEC_VERDICTS。
  execVerdict: z.string().default(''),
  // 判决时刻（ISO）。空串 = 没判过。
  execVerdictAt: z.string().default(''),
  // 2026-10-27：这条提案**能不能被自动执行**。
  //
  // 实机反例（首跑就撞上）：oracle 周报产出的「美谕提案：决策确信度 扣 1.7 分」，
  // 正文自述「纯机械动作提案，status 锁 proposed，**永不 auto-apply**；是否执行
  // 由老板裁定」「不改动、不删除、不自动生效」—— 它要的动作是**人去复核一条
  // 记忆条目**，不是改代码。但面板默认 execMode=immediate ⇒ 它被塞进自动执行
  // 队列 ⇒ driver 定位不到可改的目标资产 ⇒ 两次都在 1 秒内失败。
  //
  // 缺的就是「我不可自动执行」这个表达位。⛔ 默认 true：字段是后加的，老提案
  // （含 driver/mutator 产出的）一律仍可执行，不会因这次升级突然被挡。
  autoExecutable: z.boolean().default(true),
  // 2026-10-27 补回：这两个时间戳字段在本次加 blocker/execMode/autoExecutable
  // 时被漏掉了 —— schema 里没声明 ⇒ 存储域 open 时 zod **strip 掉**（未知键）
  // ⇒ 内存里的提案行没有 createdAt ⇒ listProposals 排序
  //   `b.createdAt.localeCompare(a.createdAt)` 直接抛 TypeError，
  //   工具 evolve_proposals 全挂；更糟的是 setStatus 用「已 strip 的内存行」
  //   写回磁盘，把该行的 createdAt 永久抹掉（实测 3 行中招）。
  // ⛔ default('')：老行照读不报错（加字段不改 domain version，见上方注释）。
  createdAt: z.string().default(''),
  updatedAt: z.string().default(''),
  // 2026-10-27：提案的**成立条件** —— 这条结论依赖哪一版判尺口径。
  //
  // 实机反例（提案 a85ef850）：2026-10-09 12:58 立项「用 Q2 最丑归因标定权重」，
  // 当时 q2Worst 按**绝对扣分**排序，权重直接决定归因，这条建议成立；同日 13:07
  // 落地的 f51d3280 把排序改成 ratio(deduction/maxWeight)，而
  // `deduction = maxWeight × g(value, threshold)` ⇒ 权重在分子分母被约掉，
  // 归因只由阈值决定。于是这条提案**静默失效**，却仍挂在台账里「待批」，
  // 直到 18 天后人工点开才发现方法已无意义。
  //
  //   formulaVersion  propose 时由当前判尺口径自动填（oracle 未挂载 ⇒ 空串=未知）
  //   assumedBy       可选，人写的更强假设锚点（如 `scoring.js@r2`）
  //   conflictsWith   声明与哪些提案互斥（创建时校验，见 propose）
  //
  // ⛔ formulaVersion 空串 = **口径未知**，不是「与当前一致」。历史行没有这个字段，
  //    一律读成空串 —— 绝不因为「没记」就判它失效（那会把 90+ 条老提案集体标黄）。
  formulaVersion: z.string().default(''),
  assumedBy: z.string().default(''),
  conflictsWith: z.array(z.string()).default([]),
  // 2026-11-03（W8-3）：**审批凭据** —— 批准那一刻的改动范围。
  //
  // 为什么需要：`approved` 只说「同意做」，没说「同意改哪些东西」。driver 从提案
  // **正文**抽路径再写仓库，所以「改哪里」是执行那一刻才定的。正文批准后被改宽，
  // 或抽取规则变宽，都会让一次批准覆盖到没人批过的文件，而台账上毫无异常。
  //
  //   proposalId     凭据归属（防挪用；与提案 id 不符 ⇒ 直接判越权）
  //   paths          批准时从正文抽出的仓库相对路径（归一 + 排序）
  //   grantedAt      签发时刻
  //   policyVersion  签发时的判尺口径（空串 = 未知，不猜）
  //
  // ⛔ 必须 nullable + default(null)：老提案（90+ 条）没有这个字段，若设成
  //    `.default({...})` 会给它们凭空造一份「批准范围为空」的凭据 ——
  //    那会让 checkMandate 把「没有凭据」（unknown）误读成「批准了零个文件」。
  //    null 与「有凭据但是空数组」必须可区分。
  mandate: z.object({
    proposalId: z.string().default(''),
    paths: z.array(z.string()).default([]),
    grantedAt: z.string().default(''),
    policyVersion: z.string().default(''),
  }).nullable().default(null),
});

// Sprint 12 B3: baseline_history 表由 cron `baseline-regression-suite` 写入，
// 由 `agint.evolve.baselineGate(channel)` 读取上一周期 frozen 状态。
// 一行 = 一次 cron 跑的结果。id = ISO 时间戳（毫秒精度）。
const baselineHistorySchema = z.object({
  id: z.string().min(1),
  channel: z.string().min(1), // 当前固定 'mount'，预留扩展
  passRate: z.number().min(0).max(1),
  passed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  frozen: z.boolean(),
  source: z.string().default('cron:baseline-regression-suite'),
  ranAt: z.string(),
});

/**
 * 一次执行（`execution` 表一行）。
 *
 * 为什么执行记录要独立成表，而不是只记在提案行上：
 *   提案行只放得下「最近一次」的状态，而自动执行是会失败重试的 ——
 *   「第一次为什么失败、重试了几次、每次写到了哪个文件」必须留得下来，
 *   否则出事时只能看到一句 `execError`，查不到演化过程（本仓的审计要求）。
 *
 * 一行 = 一次批准触发的一次执行（重试复用同一行，attempts 自增，log 追加）。
 */
const executionSchema = z.object({
  id: z.string().min(1),
  proposalId: z.string().min(1),
  mode: z.enum(['immediate', 'scheduled']).default('immediate'),
  dueAt: z.string().default(''),
  state: z.enum(JOB_STATES).default('queued'),
  attempts: z.number().int().nonnegative().default(0),
  requestedBy: z.string().default('approval'),
  ok: z.boolean().default(false),
  mutationId: z.string().default(''),
  commitPath: z.string().default(''),
  policyDecision: z.string().default(''),
  reason: z.string().default(''),
  error: z.string().default(''),
  // 2026-10-30：这一轮的范围账（只有 partial 才有值）。续跑判据全靠它：
  //   done = unitsTotal - remainingUnits.length，比上一轮大 ⇒ 这一轮真的推进了。
  // ⛔ 不用 unitsApplied 比：driver 报的是**本轮**落地数（通常恒为 1），
  //    拿它跟前一轮比永远「没进展」，会把续跑刚开就掐死。
  unitsApplied: z.number().int().nonnegative().nullable().default(null),
  unitsTotal: z.number().int().nonnegative().nullable().default(null),
  remainingUnits: z.array(z.string()).default([]),
  // 这是第几次自动续跑（0 = 首次执行，不是续跑）。
  continuations: z.number().int().nonnegative().default(0),
  // 逐次尝试的追加日志（截断到 4KB，防止一行长到把存储文件撑爆）
  log: z.string().default(''),
  startedAt: z.string().default(''),
  finishedAt: z.string().default(''),
  createdAt: z.string().default(''),
  updatedAt: z.string().default(''),
});

// ⛔ domain version 刻意**不升**（2026-10-27）。dsh 的 json backend 是硬版本校验
//    （storage-json/lib/index.js:102 `stored version != expected` 直接抛
//    version-mismatch，没有 compatibleVersions 通道），升版本 = 现有
//    agint_evolve.json 里 50+ 条提案整表读不出来，域直接开不了。
//    加表 + 加可选字段（带 default）在这个 backend 上是安全的：未声明的表按空表
//    加载（parse 里 `tables[table] === undefined → 空 Map`），老记录缺的键由 zod
//    default 补齐。1→2 那次升版本是加 baseline_history 表时做的，代价是手工迁移；
//    这次没有必须升的理由，就不制造一次「必须先迁移再启动」的窗口。
const spec = defineDomain({
  name: 'agint_evolve',
  version: 2,
  tables: {
    proposal: { valueSchema: proposalSchema },
    baseline_history: { valueSchema: baselineHistorySchema },
    execution: { valueSchema: executionSchema },
  },
});

const PROPOSAL_STATUSES = ['proposed', 'approved', 'applied', 'rejected', 'wontfix'];
const PROPOSAL_CATEGORIES = ['rule', 'skill', 'doc', 'preset', 'service', 'plugin', 'other'];

// 锚定门扫仓库的忽略集与封顶（2026-12-13）。与 driver 的 REPO_SCAN_* 同值：
// 两边判据不同源会让「门放行、driver 定位不到」这种矛盾无法取证。
const ANCHOR_SCAN_IGNORES = new Set([
  '.git', 'node_modules', '.workbuddy', 'dist', 'build', 'coverage',
  '.agint-preimage', '.DS_Store',
]);
const ANCHOR_SCAN_MAX_FILES = 3000;

/**
 * 提案行归一：补齐 2026-10-27 新增的阻塞字段（blocker / unblockCondition）。
 *
 * 为什么必须有这一层：存储层按原样返回行，**不会**重新过 schema；加字段前写入的
 * 历史行没有这两个键。若不归一，每个读出口（tools / 家族面板 / 周报）都要各自
 * `?? ''`，早晚有一处忘 —— 而忘掉的表现是「阻塞原因丢了」，不是报错。
 *
 * ⛔ 字段缺席（undefined）与空串在**展示口径**上等价（都=没卡住），但语义不同：
 *    前者是「这行写在加字段之前」，后者是「明确判过没卡住」。这个等价只在这里做，
 *    别处不许再自行猜测。
 */
export function normalizeProposal(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  return normalizeExec({
    ...rec,
    blocker: typeof rec.blocker === 'string' ? rec.blocker : '',
    unblockCondition: typeof rec.unblockCondition === 'string' ? rec.unblockCondition : '',
  });
}

/**
 * 一条提案此刻是不是「批准了但动不了手」。
 *
 * 判据只有一处（本函数），面板/工具都读它 —— 判据散成两份就会出现
 * 「待办说卡住、提案台说可催办」的自相矛盾。
 * ⛔ 只看 status==='approved'：proposed 挂 blocker 没意义（还没批），
 *    applied 挂 blocker 自相矛盾（事实已发生，去 setStatus 时会被一并清掉）。
 */
export function proposalBlocked(rec) {
  if (!rec || rec.status !== 'approved') return false;
  const b = normalizeProposal(rec).blocker.trim();
  return b !== '';
}

/**
 * 这条提案的成立条件是否已被判尺口径的变更甩在身后。
 *
 * 返回 `'r2→r4'` 表示「立项时按 r2 成立，现在是 r4，结论未必还站得住」；
 * 返回 `''` 表示**没有依据说它失效** —— 三态而非二态：
 *   - 提案记了口径 + 当前口径已知 + 两者不同  ⇒ 有差值（标黄）
 *   - 提案没记口径（历史行 / oracle 未挂载）  ⇒ 空（未知，不指控）
 *   - 两者相同                                ⇒ 空（仍然成立）
 *
 * ⛔ 只产提示，**不改 status**：判失效要人确认。f51d3280 那次就是「看起来完全
 *    正常的待批提案」，机器没资格替人决定它是不是已经废了。
 */
export function proposalStaleSince(rec, current) {
  const own = String(rec?.formulaVersion ?? '').trim();
  const cur = String(current ?? '').trim();
  if (!own || !cur || own === cur) return '';
  return `${own}→${cur}`;
}

/**
 * 读接口的统一出口：归一化 + 两个**派生值**（`staleSince` / `stage*`）。
 *
 * ⛔ 派生值都**不进 schema、不落盘** —— 它们随当前口径与执行队列变化，写进存储行
 *    就会在下次变化时变成过期事实。`createdAt` 被 zod strip 那次是「该在的不在」，
 *    这类是「不该在的在」，两个方向都会让台账说假话。
 * ⛔ 三处读路径（propose / listProposals / getProposal）必须都走这里：
 *    少一处，那一路的使用者就看不到 stage，于是各自再算一遍 —— 判据又散开了。
 *
 * stage 摊平成四个字段（而不是塞一个对象）是为了跟 `staleSince` / `blocker` 一样
 * 能被面板直接 `it.stage` 读到；嵌一层 `stage.stage` 只会让人写错。
 */
export function decorateProposal(rec, currentFormulaVersion) {
  const row = normalizeProposal(rec);
  const s = stageOf(row);
  return {
    ...row,
    staleSince: proposalStaleSince(rec, currentFormulaVersion),
    stage: s.stage,
    stageSide: s.side,
    stageLabel: s.label,
    stageWhy: s.why,
  };
}

/**
 * 锚定门用的仓库文件清单（2026-12-13）。
 *
 * 判据与 driver `listRepoFiles` 同口径：跳过同一批忽略目录、同样封顶。
 * 拿不到仓库根 ⇒ 返回 null（调用方据此只跑弱门），**不返回空数组**：
 * 空数组在 checkAnchor 里等价于「仓库里一条都不存在」，会把所有提案一起拒掉。
 *
 * @param {string|null} repoRoot
 * @returns {Promise<string[]|null>}
 */
async function listAnchorRepoFiles(repoRoot) {
  if (!repoRoot) return null;
  const { readdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const out = [];
  const walk = async (dir) => {
    if (out.length >= ANCHOR_SCAN_MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= ANCHOR_SCAN_MAX_FILES) return;
      if (e.name.startsWith('.') && e.name !== '.github') continue;
      if (ANCHOR_SCAN_IGNORES.has(e.name)) continue;
      const rel = join(dir, e.name).slice(repoRoot.length + 1).split('\\').join('/');
      if (e.isDirectory()) await walk(join(dir, e.name));
      else out.push(rel);
    }
  };
  try {
    await walk(repoRoot);
  } catch {
    return null;
  }
  // 扫到 0 个文件 = 仓库根解析错了（指向了空目录），不是「仓库里没这个文件」。
  return out.length > 0 ? out : null;
}

/**
 * 锚定门用的技能名清单（2026-12-13）。
 *
 * driver 的 `resolveSkillRoot` 按序试三处：仓库 `presets/agint/skills` →
 * `$DSH_HOME/.agent-presets/agint/skills` → 插件自身上三级。这里取前两处
 * （第三处在部署位必然 ENOENT，见 driver 那段注释）。
 *
 * 扫不到 ⇒ 返回空数组（不是 null）：空数组只表示「这条通道没有可用技能」，
 * 门照常跑路径判据；返回 null 会被误当成「技能通道不可用」。
 *
 * @param {string|null} repoRoot
 * @returns {Promise<string[]>}
 */
async function listAnchorSkillNames(repoRoot) {
  const { readdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const roots = [];
  if (repoRoot) roots.push(join(repoRoot, 'presets', 'agint', 'skills'));
  if (process.env.DSH_HOME) roots.push(join(process.env.DSH_HOME, '.agent-presets', 'agint', 'skills'));
  for (const r of roots) {
    try {
      const entries = await readdir(r, { withFileTypes: true });
      const names = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      if (names.length) return names;
    } catch {
      /* 试下一个根 */
    }
  }
  return [];
}

function apply(ctx, config) {
  const root = resolve(config.root);
  // 2026-11-14：批准即形成自动化任务。白名单兜底，防止 patch 里写了个拼错的
  // 值让 propose() 静默产出一条永不入队的提案（症状与「批准没生效」一模一样）。
  const DEFAULT_EXEC_MODE = EXEC_MODES.includes(config.defaultExecMode)
    ? config.defaultExecMode
    : 'immediate';
  // 2026-10-30：partial 之后自动续跑的次数上限（0 = 关掉续跑）。
  const MAX_AUTO_CONTINUATIONS = Math.max(0, Number(config.maxAutoContinuations ?? 5) || 0);
  // A4：归因 JSON 路径。两级来源，优先级 config > 自动探测。
  // 不依赖 cwd / 环境变量（cron 的 cwd 不保证是仓库根，宿主环境变量也没约定）。
  //
  // ⛔ 自动探测在**部署位**多半解析不出仓库根（插件住在 ~/.dsh/.agint-bundle/plugins/
  //    或 ~/.dsh/profiles/web/plugins/ 下，祖先里没有 eval/）。此时 pathResolved=false
  //    会进快照，由周报明确印「路径没解析出来」——
  //    这与「解析出来了但文件不存在」「文件坏了」是三件不同的事，不能混成一个「未采到」。
  const autoRoot = config.evalAttributionPath ? null : repoRootFromHere();
  const pathResolved = Boolean(config.evalAttributionPath) || autoRoot !== null;
  const evalAttributionPath = config.evalAttributionPath
    ? resolve(config.evalAttributionPath)
    : autoRoot
      ? resolve(autoRoot, 'eval', 'attribution', 'fail-attribution.json')
      : null;

  // ── 锚定门（2026-12-13）──────────────────────────────────────────────
  // 仓库根三级：config > env AGINT_REPO_ROOT > 逐级向上探测。
  // 三级都拿不到 ⇒ anchorRepoFiles 传 null，门只跑弱门（见 propose）。
  const anchorRepoRoot = config.anchorRepoRoot
    ? resolve(config.anchorRepoRoot)
    : String(process.env.AGINT_REPO_ROOT ?? '').trim() || repoRootFromHere();
  const ANCHOR_GATE_ON = config.anchorGate !== false;
  // 懒扫 + 只扫一次：propose 是低频操作，但一次全仓扫描仍要几十毫秒，
  // 每次 propose 重扫既浪费也会让「同一条提案两次判据不同」变得可能。
  let anchorFilesCache; // undefined = 没扫过；null = 扫不了；string[] = 清单
  const anchorRepoFiles = async () => {
    if (!ANCHOR_GATE_ON) return null;
    if (anchorFilesCache === undefined) {
      anchorFilesCache = await listAnchorRepoFiles(anchorRepoRoot);
    }
    return anchorFilesCache;
  };
  // 技能名清单：driver 先查技能通道，门必须同口径，否则会误拒「改 github-push 技能」这类提案。
  let anchorSkillsCache; // undefined = 没扫过；string[] = 清单（扫不到给空数组）
  const anchorSkillNames = async () => {
    if (!ANCHOR_GATE_ON) return [];
    if (anchorSkillsCache === undefined) {
      anchorSkillsCache = await listAnchorSkillNames(anchorRepoRoot);
    }
    return anchorSkillsCache;
  };

  // A1：自动提案的三个参数（出厂值在 schema 里，这里只做落地归一）。
  const AUTO = {
    enabled: config.autoPropose?.enabled !== false,
    dryRun: config.autoPropose?.dryRun === true,
    weeklyCap: Math.max(0, Number(config.autoPropose?.weeklyCap ?? 3) || 0),
    cooldownDays: Math.max(1, Number(config.autoPropose?.cooldownDays ?? 30) || 30),
    knownRedStaleDays: Math.max(1, Number(config.autoPropose?.knownRedStaleDays ?? 14) || 14),
    ingestStaleDays: Math.max(1, Number(config.autoPropose?.ingestStaleDays ?? 7) || 7),
  };
  // A2 产物路径。与 evalAttributionPath 同一条纪律：config 优先，其次按仓库根推。
  // ⛔ 推不出来就置 null，让周报印「未采到」，绝不当成「0 条红」。
  const knownRedPath = config.knownRedPath
    ? resolve(config.knownRedPath)
    : autoRoot
      ? resolve(autoRoot, 'test', 'known-red.json')
      : null;

  // ---- storage domain (double-sentinel pattern, K4/K8) ----
  let domain = null;
  let domainError = null;
  let disposed = false;

  ctx.effect(() => {
    return () => {
      disposed = true;
      if (domain) return domain.close();
    };
  });

  const ready = ctx.storageDomain.open(spec).then(
    (d) => {
      if (disposed) {
        void d.close().catch(() => {});
        return null;
      }
      domain = d;
      return d;
    },
    (error) => {
      domainError = error;
      return null;
    },
  );

  const table = async () => {
    if (disposed) throw new Error('agint-evolve: disposed');
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error('agint-evolve: domain unavailable');
    return d.table('proposal');
  };

  const historyTable = async () => {
    if (disposed) throw new Error('agint-evolve: disposed');
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error('agint-evolve: domain unavailable');
    return d.table('baseline_history');
  };

  const nowIso = () => new Date().toISOString();
  const randomId = () => {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    return `p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  };

  // ---- 执行队列（2026-10-27）---------------------------------------------
  // 「批准即入队、执行器来捡」的存取层。判据全在 lib/execution.js（纯函数），
  // 这里只做读改写。⛔ 不在这里判断「该不该跑」—— 那是调用方的事，
  // 判定散进存取层就会出现「同一个问题两个答案」。
  const executionTable = async () => {
    if (disposed) throw new Error('agint-evolve: disposed');
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error('agint-evolve: domain unavailable');
    return d.table('execution');
  };

  const execWake = () => {
    // 入队后立刻捅一下执行器，别等下一个 tick（「立即执行」只等 30 秒很怪）。
    // ⛔ 软依赖：执行器没挂 / 抛错都不影响入队事实。
    try {
      const ex = typeof ctx.get === 'function' ? ctx.get('agint.executor') : null;
      if (ex && typeof ex.wake === 'function') ex.wake();
    } catch { /* noop */ }
  };

  const activeJobsFor = async (proposalId) => {
    const et = await executionTable();
    const out = [];
    for (const [id, row] of et.entries()) {
      if (!row || row.proposalId !== proposalId) continue;
      if (row.state === 'queued' || row.state === 'running' || row.state === 'deferred') out.push({ id, ...row });
    }
    return out;
  };

  /** 读-改-写提案行（只动执行相关字段；状态迁移走 applyStatus）。 */
  const markProposal = async (proposalId, patch) => {
    const t = await table();
    const rec = t.get(proposalId);
    if (!rec) return null;
    const updated = normalizeProposal({ ...rec, ...patch, updatedAt: nowIso() });
    await t.put(proposalId, updated);
    return updated;
  };

  /**
   * 判决 + 结案的**唯一实现**（2026-11-08）。
   *
   * ⛔ 为什么单独成函数而不是服务方法：结案要同时做四件事（写判决字段 / 落终态 /
   *    撤掉同提案的其他排队执行 / 追加 note），这四件事必须**一次做完**，
   *    分两处写就会出现「状态结了、队列没撤」或「队列撤了、状态没结」的半截状态 ——
   *    半截状态正是这次要消灭的悬案。
   */
  const settleOne = async (proposalId, { verdict, reason, status = 'wontfix' } = {}) => {
    const t = await table();
    const rec = t.get(proposalId);
    if (!rec) return null;
    // ⛔ 只动 approved。sweep 是异步的：列出候选之后、写回之前，人可能已把它
    //    改判成 applied/rejected/wontfix/proposed。抢写会把人的决定覆盖掉。
    //    返回 null（不是 rec）⇒ 调用方据此如实报告「没结成」，不谎报成功；
    //    重复结案同样被这里挡住，note 不会被追加第二遍。
    if (rec.status !== 'approved') return null;
    const v = EXEC_VERDICTS.includes(String(verdict)) ? String(verdict) : 'exhausted';
    const ts = nowIso();
    const why = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || '未提供理由';
    const evidence = `执行器判决「${v}」：${why} —— 已结案（status=${status}），不再自动重跑；`
      + '要复活：把状态改回 proposed 并重新批准即可重跑';
    const note = rec.note ? `${rec.note} ｜ ${evidence}` : evidence;
    const updated = await markProposal(proposalId, {
      status,
      execMode: 'manual',
      execState: 'idle',
      execVerdict: v,
      execVerdictAt: ts,
      execError: evidence.slice(0, 500),
      execFinishedAt: ts,
      note,
    });
    // 同一提案若还排着别的执行，一并撤掉（已结案 ⇒ 不该再排）。
    const others = await activeJobsFor(proposalId);
    if (others.length) await cancelJobs(others, `提案已结案（判决 ${v}）`);
    return updated;
  };

  const cancelJobs = async (jobs, reason) => {
    const et = await executionTable();
    const ts = nowIso();
    const done = [];
    for (const job of jobs) {
      if (!job || job.state === 'succeeded') continue;
      const next = executionSchema.parse({
        ...job,
        state: 'cancelled',
        reason: reason || job.reason || '',
        finishedAt: ts,
        updatedAt: ts,
        log: [job.log, `${ts} cancelled ${reason ?? ''}`.trim()].filter(Boolean).join('\n').slice(-4000),
      });
      await et.put(job.id, next);
      done.push(next);
    }
    return done;
  };

  /**
   * 一条提案入队。判据走 `autoEnqueueBlocker()`（单一事实源）。
   * @returns {{enqueued:boolean, job?:object, reason?:string}}
   */
  async function enqueueOne(rec, { by = 'approval', force = false, continuations = 0 } = {}) {
    const jobs = await activeJobsFor(rec.id);
    // ⛔ 正在跑的时候，force 也不允许再排一条：两条执行会同时改同一处资产，
    //    第二条的旧锚点必然失配（phantom 冲突），徒增一次失败记录。
    const running = jobs.find((j) => j.state === 'running');
    if (running) return { enqueued: false, reason: 'already-running', job: running };
    const why = autoEnqueueBlocker(rec, jobs);
    if (why && !force) return { enqueued: false, reason: why };
    if (jobs.length && !force) return { enqueued: false, reason: 'already-queued', job: jobs[0] };
    const et = await executionTable();
    const now = Date.now();
    const ts = new Date(now).toISOString();
    const job = executionSchema.parse({
      id: `exec-${now}-${Math.random().toString(36).slice(2, 8)}`,
      proposalId: rec.id,
      mode: rec.execMode === 'scheduled' ? 'scheduled' : 'immediate',
      dueAt: computeDueAt(rec.execMode, rec.execAt, now),
      state: 'queued',
      attempts: 0,
      continuations: Math.max(0, Number(continuations) || 0),
      requestedBy: by,
      log: `${ts} queued（${rec.execMode}）by ${by}`
        + (continuations ? ` · 续跑第 ${continuations} 次` : ''),
      createdAt: ts,
      updatedAt: ts,
    });
    await et.put(job.id, job);
    await markProposal(rec.id, { execState: 'queued', execError: '', execFinishedAt: '' });
    return { enqueued: true, job };
  }

  /**
   * 部分落地之后：还有剩余单元就**自动再排一次**（2026-10-30）。
   *
   * ## 为什么必须在这里做
   *
   * `partial` 表示「job 成功、提案没做完」—— 一次执行只能落一个原子单元，而提案
   * 横跨多文件是常态。2026-10-29 实机（`a6e6e1d9`，1/3）：跑完就停在那儿，
   * 面板把它归进「已批准·等手动执行（工作单）」—— 那正是老板说的「让我去执行」。
   * 根治不在面板改分档，而在**这里没人续跑**：`syncExecutionQueue` 只在 setStatus
   * 时被调，partial 只是一个 markProposal，没人再问「还剩的谁来跑」。
   *
   * ## 止损三条（缺一条都可能变成烧 token 的死循环）
   *
   *   ① **必须有剩余单元**：`remainingUnits` 为空（含 requiresNewAsset 的空快照）
   *      ⇒ 不续跑 —— 没有可改的目标，再跑一次只会得到同样的结论。
   *   ② **这一轮必须真的推进**：`done = unitsTotal − remaining.length` 要比**其它**
   *      执行行都大。⛔ 不能拿 `unitsApplied` 比：driver 报的是本轮落地数（恒为 1），
   *      跟上一轮比永远「没进展」，续跑刚开就被掐死。
   *   ③ **次数上限** `maxAutoContinuations`（默认 5，配置可关）：兜底，不指望它止损。
   *
   * ⛔ 周额度不在这里判：入队照排，到顶由执行器 `defer` 顺延到下周 ——
   *    「现在不能跑」和「不必排」是两件事，在这里提前拦会把续跑变成静默丢弃。
   */
  async function continuePartial(proposalId, justFinished) {
    if (MAX_AUTO_CONTINUATIONS === 0) return { enqueued: false, reason: 'off' };
    const rec = await table().then((t) => t.get(proposalId));
    if (!rec || rec.status !== 'approved') return { enqueued: false, reason: 'not-approved' };
    if (String(rec.blocker ?? '').trim() !== '') return { enqueued: false, reason: 'blocked' };

    // ⛔ 用 entries() 而不是 values()：存储表与测试替身只共同承诺 entries()/get/put/delete。
    const rows = [...(await executionTable()).entries()].map(([, j]) => j).filter((j) => j && j.proposalId === proposalId);
    const done = (j) => {
      const total = Number(j?.unitsTotal);
      const left = Array.isArray(j?.remainingUnits) ? j.remainingUnits.length : 0;
      return Number.isFinite(total) && total > 0 ? Math.max(0, total - left) : 0;
    };
    const remaining = Array.isArray(justFinished.remainingUnits) ? justFinished.remainingUnits.length : 0;
    if (remaining === 0) return { enqueued: false, reason: 'no-remaining' };

    const mine = done(justFinished);
    const prevBest = rows
      .filter((j) => j.id !== justFinished.id)
      .reduce((m, j) => Math.max(m, done(j)), 0);
    if (mine <= prevBest) return { enqueued: false, reason: 'no-progress' };

    const used = rows.reduce((m, j) => Math.max(m, Number(j.continuations) || 0), 0);
    if (used >= MAX_AUTO_CONTINUATIONS) return { enqueued: false, reason: 'cap' };

    const out = await enqueueOne(rec, { by: 'auto-continue', continuations: used + 1 });
    if (out.enqueued) execWake();
    return out;
  }

  /**
   * 提案状态/执行计划写完之后，把队列调整到与之一致。
   *
   * 四种情形：
   *   ① 不在 approved（被撤销/拒绝/人工标记落地）→ 撤销所有活跃执行
   *   ② approved 且正在跑 → 不动（别把正在跑的活掐了）
   *   ③ approved 但不满足自动执行条件（有 blocker / 改成 manual / 定时没填时间）
   *      → 撤掉排着的队，execState 归 idle
   *   ④ approved 且该跑而没有活跃 job → 入队
   */
  async function syncExecutionQueue(rec, { autoEnqueue = true } = {}) {
    const jobs = await activeJobsFor(rec.id);
    if (rec.status !== 'approved') {
      if (jobs.length) await cancelJobs(jobs, `提案状态变为 ${rec.status}`);
      if (rec.execState === 'queued' || rec.execState === 'deferred') {
        await markProposal(rec.id, { execState: rec.status === 'applied' ? 'succeeded' : 'cancelled' });
      }
      return { cancelled: jobs.length };
    }
    if (rec.execState === 'running' || jobs.some((j) => j.state === 'running')) return { kept: 'running' };
    if (!autoEnqueue) return { skipped: 'autoEnqueue-off' };
    const why = autoEnqueueBlocker(rec, jobs);
    if (why === 'already-queued') return { kept: 'queued' };
    if (why) {
      if (jobs.length) await cancelJobs(jobs, `不再满足自动执行条件（${why}）`);
      if (rec.execState === 'queued' || rec.execState === 'deferred') {
        await markProposal(rec.id, { execState: 'idle' });
      }
      return { skipped: why };
    }
    const out = await enqueueOne(rec, { by: 'approval' });
    if (out.enqueued) execWake();
    return out;
  }

  // ---- review files: path discipline + walk (same as agint-wiki) ----
  // Windows 路径逃逸误报修复（2026-10-14）：
  // `resolve()` 在 win32 返回反斜杠路径（`D:\...\reviews`），而判据
  // `abs.startsWith(root + '/')` 拼出的 `D:\...\reviews/` 与真实
  // `D:\...\reviews\xxx.md` 永不匹配 ⇒ 所有合法相对路径都被判 escapes root。
  // 症状（实测）：evolve_read path="2026-10-12-周复盘.md" 抛
  //   `agint-evolve: path escapes root` ⇒ 14 份复盘报告一份都读不到。
  // 修法与 agint-wiki v0.4 同型（plugins/agint-wiki/lib/index.js:43-51）：
  //   比较前把两侧都归一化成正斜杠。不削弱安全 —— `../` 经 resolve() 后
  //   会真正跳出 root，归一化后照样被拒（回归用例覆盖）。
  const normRoot = root.replace(/\\/g, '/');

  const clean = (p) => {
    // 2026-11-11：只剥「一个」额外前导斜杠；剥完仍呈绝对形态时按绝对路径解析。
    //   旧写法 replace(/^\/+/, '') 把 POSIX 的 `//tmp/root/x.md` 剥成相对路径
    //   `tmp/root/x.md`，再 resolve(root, ...) 得到 root/tmp/root/x.md ⇒ Linux 上
    //   readReview 恒返回 null（smoke 11c 红）；Windows 因盘符仍是绝对形态而恒绿。
    //   用 path.isAbsolute 让两端判据一致；相对路径（含 `/ok.md`）仍按 root 解析，
    //   `../` 逃逸与 root 边界闸不变。
    const raw = String(p ?? '');
    let stripped = raw.startsWith('/') ? raw.slice(1) : raw;
    // 2026-11-12（Windows 回归修复）：`//C:\...` 剥掉一个斜杠后是 `/C:\...`，
    //   win32.resolve 把它读成「当前盘根 + C:\...」⇒ 得到 `C:\C:\...` ⇒ 越界。
    //   剥开后紧跟盘符形态的，再剥这一个斜杠；POSIX 的 `/tmp/...` 不剥
    //   （再剥就退回相对路径，Linux 上 readReview 恒读不到 —— 见 8839d8b）。
    if (stripped.startsWith('/') && /^[A-Za-z]:[\\/]/.test(stripped.slice(1))) {
      stripped = stripped.slice(1);
    }
    if (!stripped.endsWith('.md')) throw new Error(`agint-evolve: path must end with .md (got "${p}")`);
    const absoluteForm = isAbsolute(stripped) || /^[A-Za-z]:[\\/]/.test(stripped);
    const abs = absoluteForm ? resolve(stripped) : resolve(root, stripped);
    const normAbs = abs.replace(/\\/g, '/');
    if (normAbs !== normRoot && !normAbs.startsWith(normRoot + '/')) throw new Error(`agint-evolve: path escapes root (got "${p}")`);
    // 2026-11-08：rel 必须是相对 root 的路径。此前直接回 trimmed，
    // 绝对路径输入会把盘符路径原样带回 readReview 的返回体（模型侧看见绝对路径）。
    // abs 已经过了上面的 root 边界检查，切片出来的相对路径一定还在 root 内。
    const rel = normAbs === normRoot ? '' : normAbs.slice(normRoot.length + 1);
    return { rel, abs };
  };

  const walk = async (dir) => {
    const out = [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return out;
      throw error;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await walk(abs));
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(relative(root, abs));
    }
    return out;
  };

  const readMaybe = async (abs) => {
    try {
      return await readFile(abs, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };

  // ---- live data snapshot from the sibling agint-* services ----
  const safe = async (fn) => {
    try {
      const v = fn();
      return v && typeof v.then === 'function' ? await v : v;
    } catch {
      return null;
    }
  };

  async function dataSnapshot() {
    const memory = ctx.get('agint.memory');
    const wiki = ctx.get('agint.wiki');
    const cron = ctx.get('agint.cron');
    const rules = ctx.get('agint.rules');
    const metrics = ctx.get('agint.metrics');
    const sessionQuery = ctx.get('sessionQuery');
    const inputGateway = ctx.get('agint.inputGateway');

    const snapshot = { collectedAt: nowIso() };
    // 阈值随快照走：report.js 是纯函数，不该去读插件配置。
    snapshot.thresholds = {
      knownRedStaleDays: AUTO.knownRedStaleDays,
      ingestStaleDays: AUTO.ingestStaleDays,
    };

    // A2 产物：全仓测试的 known-red 归属清单。三态必须分开（沿用 A4 的纪律）：
    //   ① 路径没解析出来（部署位不在仓库布局内）  ② 文件不存在（还没建基线）
    //   ③ 文件坏了（parse 失败）
    // 三者都不等于「0 条红测试」—— 混成一个「未采到」会把运维引去查错地方。
    if (!knownRedPath) {
      snapshot.knownRedUnresolved = true;
      snapshot.knownRedReason = 'path';
    } else {
      const raw = await safe(() => readFile(knownRedPath, 'utf8'));
      if (typeof raw !== 'string' || raw.trim() === '') {
        snapshot.knownRedUnresolved = true;
        snapshot.knownRedReason = 'missing';
      } else {
        try {
          const parsed = JSON.parse(raw);
          const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
          // 只搬周报要用的字段：清单是给人读的，别把脚本内部字段带进渲染层。
          snapshot.knownRed = {
            updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
            entries: entries.map((e) => ({
              file: String(e?.file ?? ''),
              test: String(e?.test ?? ''),
              disposition: typeof e?.disposition === 'string' ? e.disposition : 'unclassified',
              reason: String(e?.reason ?? ''),
              owner: String(e?.owner ?? ''),
              since: typeof e?.since === 'string' ? e.since : null,
            })),
          };
        } catch (parseErr) {
          snapshot.knownRedUnresolved = true;
          snapshot.knownRedReason = 'parse';
          try {
            ctx.logger?.warn?.('evolve: known-red 基线解析失败', { path: knownRedPath, error: parseErr?.message });
          } catch { /* noop */ }
        }
      }
    }

    if (memory && typeof memory.stats === 'function') snapshot.memory = await safe(() => memory.stats());

    if (wiki && typeof wiki.lint === 'function') {
      snapshot.wiki = await safe(() => wiki.lint());
    }

    if (cron && typeof cron.health === 'function') snapshot.cron = await safe(() => cron.health());

    if (rules) {
      const audit = rules.audit ? await safe(() => rules.audit()) : null;
      const lintIssues = rules.lint ? await safe(() => rules.lint()) : null;
      if (audit || lintIssues) {
        snapshot.rules = {
          totals: audit?.totals ?? null,
          fired: audit?.rules ?? [],
          lintIssues: Array.isArray(lintIssues) ? lintIssues : [],
        };
      }
    }

    if (metrics && typeof metrics.summary === 'function') snapshot.metrics = await safe(() => metrics.summary());

    // 神谕层归因样本（提案 a85ef850 第 3 步；老板 2026-10-09 拍板「先建标注采集，
    // 再标定」）。7 个判尺常量至今无回测依据——要标定就得先有「机器判的最丑维
    // ↔ 人工认定的最丑维」成对样本。神谕层是机器侧样本的天然产地（它逐轮记了
    // score/worstKey/verdict），但此前没人把这些行读出来做对照。
    // ⛔ 缺席即 null，不静默跳过：oracle 未挂载与「采集到 0 条」是两句话。
    const oracle = ctx.get('agint.aestheticOracle');
    if (oracle && typeof oracle.calibrationSamples === 'function') {
      snapshot.oracleCalibration = await safe(() => oracle.calibrationSamples({}));
    }

    if (sessionQuery && typeof sessionQuery.listSessions === 'function') {
      snapshot.sessions = await safe(async () => {
        const list = await sessionQuery.listSessions();
        const arr = Array.isArray(list) ? list : [];
        return { count: arr.length, latest: arr[0] ? (arr[0].title ?? arr[0].id ?? '') : '' };
      });
    }

    // v0.7.2：多源输入网关（外部信号 Channel 状态 + security 门禁计数）
    if (inputGateway && typeof inputGateway.getStatus === 'function') {
      snapshot.inputGateway = await safe(() => inputGateway.getStatus());
    }

    // A4：eval 存量 FAIL 归因。⛔ 读不到 ⇒ 整个键缺席，让周报印「本周未采到」，
    //   绝不塞一个 { total: 0 } —— 「没采到」与「真的 0 个 fail」含义相反。
    //
    //   ⛔⛔ 2026-10-04 部署位实测：三种失败态必须各自可观测，不能都退化成「未采到」——
    //     ① pathUnresolved 路径没解析出来（部署位插件不在仓库布局里，祖先无 eval/）
    //     ② 文件不存在        （路径对，产物没生成）
    //     ③ parseError        （路径对，文件坏）
    //   ①②③ 混成一个「未采到」时，运维会去查归因脚本，而真因是插件根本找不到仓库。
    if (!pathResolved) {
      // 状态①：显式带上，让周报说清是「路径没解析出来」而不是「没数据」。
      snapshot.evalFailAttributionUnresolved = true;
      try {
        ctx.logger?.warn?.('evolve: eval 归因路径未解析（不在仓库布局内，需在 config 显式给 evalAttributionPath）', {
          pluginLocation: fileURLToPath(import.meta.url),
        });
      } catch { /* noop */ }
    } else if (evalAttributionPath) {
      const raw = await safe(() => readFile(evalAttributionPath, 'utf8'));
      if (typeof raw === 'string' && raw.trim() !== '') {
        try {
          const parsed = JSON.parse(raw);
          // 只取白名单字段：周报是给人读的，不该被产物文件里的额外键带偏。
          // 2026-10-20：expectedRed / denominator 一并搬运 ——
          //   覆盖率分母已排除负控制，周报必须能印出分母口径，
          //   否则 total 与 attributed 对不上，读者会以为算错或以为数字突变。
          snapshot.evalFailAttribution = {
            total: Number(parsed.total) || 0,
            attributed: Number(parsed.attributed) || 0,
            coverage: typeof parsed.coverage === 'number' ? parsed.coverage : null,
            coverageMin: typeof parsed.coverageMin === 'number' ? parsed.coverageMin : null,
            expectedRed: typeof parsed.expectedRed === 'number' ? parsed.expectedRed : null,
            denominator: typeof parsed.denominator === 'number' ? parsed.denominator : null,
            byCategory: parsed.byCategory && typeof parsed.byCategory === 'object' ? parsed.byCategory : {},
            realDefects: Number(parsed.realDefects) || 0,
            generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : null,
            unattributedUnitIds: Array.isArray(parsed.results)
              ? parsed.results.filter((r) => r?.category === 'NOT_ATTRIBUTED').map((r) => r.unitId).filter(Boolean)
              : [],
          };
        } catch (parseErr) {
          // 产物文件坏了也要如实说，不能静默当 0。
          snapshot.evalFailAttribution = {
            total: null, attributed: null, coverage: null, coverageMin: null,
            byCategory: {}, realDefects: 0, generatedAt: null,
            parseError: parseErr?.message ?? String(parseErr),
            unattributedUnitIds: [],
          };
        }
      }
    }

    return snapshot;
  }

  // ── evolution.proposed 发布（Sprint 12 A1 接线，2026-09-20） ──────────────
  // 背景：本主题此前**只有订阅方、没有生产发布方** —— agint.population.publishProposed
  //   注册了但生产调用点为 0，生产数据只剩 3 条 09-04 的历史探针。真正的提案源
  //   （生产 55 条）是这里的 propose()，所以发布方接在此处。
  //   取证与判据见 docs/known-limitations/event-bus-shadow-publish-gap.md。
  // 订阅方：agint-evolution-memory（影子写 evolution_log）/ agint-quality-eval /
  //   agint-trajectory（count-only 标定期）。
  // 红线：**直连路径完整保留** —— 落库与返回值不因发布失败而改变；
  //   bus 缺失或 publish 抛错只告警，不阻断 propose。
  async function publishProposed(rec) {
    const publish = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.publish') : null;
    if (typeof publish !== 'function') {
      try {
        ctx.logger?.warn?.('evolve: evolution.proposed publish skipped', {
          proposalId: rec.id, reason: 'agint.eventBus.publish unavailable',
        });
      } catch { /* noop */ }
      return { published: false, reason: 'eventBus-unavailable' };
    }
    try {
      const result = await publish({
        topic: 'evolution.proposed',
        version: 1,
        source: 'agint-evolve',
        payload: {
          proposalId: rec.id,
          kind: rec.category || 'other',
          payload: rec,
          origin: 'agint-evolve',
        },
      });
      return { published: true, envelopeId: result?.envelopeId, deliveredTo: result?.deliveredTo ?? 0 };
    } catch (err) {
      try {
        ctx.logger?.warn?.('evolve: evolution.proposed publish failed', {
          proposalId: rec.id, error: err instanceof Error ? err.message : String(err ?? 'unknown'),
        });
      } catch { /* noop */ }
      return { published: false, reason: `publish-threw:${err?.message || err}` };
    }
  }

  // ── evolution.status-changed 发布（2026-11-02 接线）─────────────────────
  //
  // ## 补的是哪个洞
  //
  // `evolution.proposed` 是提案链路上**唯一**的可观测出口：提案被创建时发一条，
  // 之后的**每一次决定**（批准 / 驳回 / 落地 / 暂不处理）都只改存储、不发事件。
  // 2026-11-02 实测：把 `3c988611` 从 approved 改成 rejected，总线里前后没有一行新数据
  // ⇒ 「谁在什么时候判了什么」只能靠翻 `agint_evolve.json` 的行尾 note，事件侧完全空白。
  //
  // ## 为什么挂 applyStatus 而不是 setStatus
  //
  // 状态有两条写入路径：人工 `setStatus()`（面板 / 工具）与执行器 `finishExecution()`
  // 直接调 `applyStatus()` 结案。挂在上层会漏掉机器落地那半边，审计链就断在中间。
  // `applyStatus` 是唯一写入口 ⇒ 挂这里，两条路径自动都覆盖。
  //
  // ## 只在状态**真的变了**时发
  //
  // `setStatus` 允许「状态不变、只补 blocker / 执行计划」（幂等语义，见 applyStatus 注释）。
  // 那种写不是一次决定，发事件会把审计链冲成噪声 ⇒ 判据是 `prevStatus !== status`。
  //
  // ## 红线（与 publishProposed 同一条）
  //
  // 落库与返回值不因发布失败而改变：bus 缺失 / publish 抛错只告警，不阻断状态写入。
  //
  // 订阅方：`agint-trajectory`（`evolution.status-changed` → 轨迹表，role:'record'）。
  async function publishStatusChanged(rec, prevStatus) {
    const publish = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.publish') : null;
    if (typeof publish !== 'function') {
      try {
        ctx.logger?.warn?.('evolve: evolution.status-changed publish skipped', {
          proposalId: rec.id, reason: 'agint.eventBus.publish unavailable',
        });
      } catch { /* noop */ }
      return { published: false, reason: 'eventBus-unavailable' };
    }
    try {
      const result = await publish({
        topic: 'evolution.status-changed',
        version: 1,
        source: 'agint-evolve',
        payload: {
          proposalId: rec.id,
          from: prevStatus,
          to: rec.status,
          kind: rec.category || 'other',
          // note 上限 200 字：事件是通知面不是数据面，全文在存储行里。
          note: String(rec.note ?? '').slice(0, 200),
          blocker: String(rec.blocker ?? '').slice(0, 200),
          execMode: rec.execMode ?? 'manual',
          origin: 'agint-evolve',
        },
      });
      return { published: true, envelopeId: result?.envelopeId, deliveredTo: result?.deliveredTo ?? 0 };
    } catch (err) {
      try {
        ctx.logger?.warn?.('evolve: evolution.status-changed publish failed', {
          proposalId: rec.id, error: err instanceof Error ? err.message : String(err ?? 'unknown'),
        });
      } catch { /* noop */ }
      return { published: false, reason: `publish-threw:${err?.message || err}` };
    }
  }

  /**
   * 提案状态落盘的**核心**（不碰队列）。
   *
   * 为什么从 setStatus 里拆出来：执行器成功落地后要写 `applied`，
   * 但它不该再走一次「入队/撤销队列」的同步 —— 那条路径会把它自己刚写的
   * 执行记录判成「不该有活跃 job」而撤掉。
   *   写状态（applyStatus）与对齐队列（syncExecutionQueue）是两件事，
   *   setStatus = 两者串联；finishExecution 只调前者。
   */
  /**
   * 当前判尺口径。取不到 ⇒ 空串 = 口径未知，**不猜**。
   *
   * 由神谕层提供（`agint.aestheticOracle.formulaVersion`，静态常量）。
   * ⛔ 不在这里 import scoring.js：evolve 与 oracle 是两个独立插件，
   *    跨插件源码 import 会在部署位（各自独立目录）直接 ENOENT。
   */
  function currentFormulaVersion() {
    try {
      const oracle = ctx.get('agint.aestheticOracle');
      const v = oracle && typeof oracle.formulaVersion === 'string' ? oracle.formulaVersion.trim() : '';
      return v;
    } catch {
      return '';
    }
  }

  async function applyStatus(id, status, note, opts = {}) {
    const t = await table();
    const rec = t.get(id);
    if (!rec) return null;
    // 旧状态要在覆写前抓：事件 payload 的 `from` 靠它（2026-11-02）。
    const prevStatus = rec.status;
    if (!PROPOSAL_STATUSES.includes(status)) throw new Error(`agint-evolve: invalid status "${status}"`);
    const o = opts && typeof opts === 'object' ? opts : {};
    // 2026-11-03：note 与 blocker / execMode 统一成**冻结语义**。
    //   未传（undefined / null）⇒ 保留现状；传 '' ⇒ 显式清除；传非空 ⇒ 覆盖。
    // ⛔ 原实现是 `note ?? rec.note ?? ''` 配 `setStatus(note = '')` 默认参数：
    //    默认值先把 undefined 降级成空串，`??` 就再也拦不住 —— 于是「只改状态」
    //    这一最无害的调用成了「静默删掉上一轮人工记录」的入口。
    //    真凶是**默认参数**，不是 `??`（传 null 时 `??` 是能拦住的，用例 N4 钉着）。
    const nextNote = note === undefined || note === null
      ? (rec.note ?? '')
      : note;
    if (typeof nextNote !== 'string') {
      throw new Error(`agint-evolve: note 必须是字符串（收到 ${typeof nextNote}）`);
    }
    const updated = normalizeProposal({ ...rec, status, note: nextNote, updatedAt: nowIso() });
    // 2026-11-03（W8-3）：进入 approved 的那一刻签发审批凭据。
    //
    // 只在**没有凭据时**签发（`rec.mandate == null`）：
    //   - 已批准后再改 blocker / 执行计划 ⇒ 不该重签，否则「改一句阻塞原因」
    //     就能把范围悄悄刷新成新正文 —— 那等于给越权开了后门。
    //   - 从 applied/rejected 改判回 approved ⇒ 原文已变，这时**应该**重签，
    //     因为这是一次新的批准（旧凭据对应的是旧状态下的决定）。
    if (status === 'approved' && (rec.mandate === null || rec.mandate === undefined)) {
      updated.mandate = grantMandate(updated, currentFormulaVersion());
    }
    // 离开 approved ⇒ 凭据作废。凭据的意义是「这次批准覆盖什么」，
    // 状态已经不是批准了，留着它只会让下次核对拿一份过期授权。
    // （改判回 proposed 再批准会重新签发，见上。）
    if (status !== 'approved' && updated.mandate !== null && updated.mandate !== undefined) {
      updated.mandate = null;
    }
    if (typeof o.blocker === 'string') updated.blocker = o.blocker.trim();
    if (typeof o.unblockCondition === 'string') updated.unblockCondition = o.unblockCondition.trim();
    // 2026-10-27：显式改「能不能自动执行」。⛔ 只认布尔 —— 传字符串/数字一律
    // 当作没传（不猜）。人工把一条提案标成不可自动执行，是给它的兜底闸。
    if (typeof o.autoExecutable === 'boolean') updated.autoExecutable = o.autoExecutable;
    // 执行计划：显式传才改（同 blocker 的冻结语义）—— 判据在 validateExecPlan。
    if (typeof o.execMode === 'string' || typeof o.execAt === 'string') {
      const plan = validateExecPlan({
        execMode: typeof o.execMode === 'string' ? o.execMode : updated.execMode,
        execAt: typeof o.execAt === 'string' ? o.execAt : updated.execAt,
      });
      if (!plan.ok) throw new Error(`agint-evolve: ${plan.reason}`);
      updated.execMode = plan.mode;
      updated.execAt = plan.at;
    }
    // 落地即解除阻塞。applied 是事实（代码已经改了），再挂着 blocker 会让
    // 行内自相矛盾；但**不许静默丢**——原阻塞原因转写进 note，留审计痕迹。
    if (status === 'applied' && updated.blocker !== '') {
      const was = updated.blocker;
      updated.note = `${updated.note}${updated.note ? ' ｜ ' : ''}解除阻塞（原：${was}）`;
      updated.blocker = '';
      if (typeof o.unblockCondition !== 'string') updated.unblockCondition = '';
    }
    await t.put(id, updated);
    // 状态真的变了才算一次「决定」⇒ 发事件。幂等写（只补 blocker / 执行计划）不发，
    // 否则审计链会被同一状态的重复写冲成噪声。发布失败不影响返回值（红线同 propose）。
    if (prevStatus !== status) {
      await publishStatusChanged(updated, prevStatus);
    }
    return updated;
  }

  // ── A1：findings → 提案（2026-12-02）─────────────────────────────────────
  //
  // ## 补的是哪个洞
  // 周复盘一直在产 findings，但 findings 只会被打印进 md，然后**等某个会话读到报告、
  // 再手动调 evolve_propose**。没人读 = 零输入：2026-11-29 提案池清零后，
  // evolution-cycle 连续跑出 `skipped=true / poolSize=0`，闭环空转但没人看见。
  // 断的不是门（门拦截审计 0 条），是「发现 → 提案」这一跳没有机器通道。
  //
  // ## 红线
  //   - **不自批**：建出来的提案 status 恒为 proposed，审批仍归人。
  //   - **不阻断报告**：提案层任何异常只降级成 `skipped` + 日志，
  //     复盘报告照写 —— 报告本身是审计证据，不能被下游故障连坐。
  //   - **可解释的跳过**：每条 skipped 都带原因（池中已有 / 冷却中 / 配额用尽 / 创建失败）。
  //     静默跳过会让「没东西可提」与「提了被过滤」分不清。
  async function autoProposeFromFindings(findings, { dryRun = AUTO.dryRun } = {}) {
    const base = { enabled: AUTO.enabled, dryRun, created: [], planned: [], skipped: [] };
    if (!AUTO.enabled) {
      base.skipped.push({ key: '*', reason: 'autoPropose.enabled=false' });
      return base;
    }
    const drafts = buildDrafts(findings);
    if (drafts.length === 0) return base;

    let existing = [];
    try {
      existing = await svc.listProposals();
    } catch (err) {
      // 读不到提案表就没法去重 ⇒ 宁可这一轮不提，也不能靠猜重复提交。
      base.skipped = drafts.map((d) => ({ key: d.key, reason: `读提案表失败：${err?.message ?? err}` }));
      return base;
    }

    const plan = chooseDrafts(drafts, {
      existing,
      weeklyCap: AUTO.weeklyCap,
      cooldownDays: AUTO.cooldownDays,
    });
    base.skipped = plan.skipped;
    if (dryRun) {
      base.planned = plan.create.map((d) => ({ key: d.key, title: d.title, source: d.source }));
      return base;
    }

    for (const d of plan.create) {
      try {
        const rec = await svc.propose({
          title: d.title,
          body: d.body,
          category: d.category,
          source: d.source,
          assumedBy: d.assumedBy,
          // 2026-12-13：模板显式声明的 manual 透传下去。
          // 不传 ⇒ 走默认 immediate，由锚定门把关（正文没路径的模板已在
          // auto-propose.js 里显式声明 manual，不会走到门里被拒）。
          ...(d.execMode ? { execMode: d.execMode } : {}),
        });
        base.created.push({ id: rec.id, key: d.key, title: rec.title });
      } catch (err) {
        base.skipped.push({ key: d.key, reason: `创建失败：${err?.message ?? err}` });
      }
    }
    if (base.created.length) {
      try {
        ctx.logger?.info?.('evolve: 周复盘自动提案', {
          created: base.created.map((c) => c.key),
          skipped: base.skipped.length,
          cap: AUTO.weeklyCap,
          source: AUTO_SOURCE_PREFIX,
        });
      } catch { /* noop */ }
    }
    return base;
  }

  // ---- service ----
  const svc = {
    dataSnapshot,

    /** Collect snapshot, detect findings, write reviews/<date>-周复盘.md. */
    async writeReview(opts = {}) {
      const snapshot = await dataSnapshot();
      const findings = findingsFromSnapshot(snapshot);
      const date = String(opts.date ?? new Date().toISOString().slice(0, 10));
      // 先算自动提案（创建与否），再渲染报告 —— 报告要写「这次提了/没提」的真话，
      // 不能先写「将提 3 条」再失败。⛔ 顺序不可调。
      const auto = await autoProposeFromFindings(findings, { dryRun: opts.dryRun });
      const markdown = buildReport({ date, snapshot, findings, notes: opts.notes, auto });

      await mkdir(root, { recursive: true });
      const base = `${date}-周复盘.md`;
      let rel = base;
      let n = 2;
      while (await readMaybe(join(root, rel)) !== null) {
        rel = `${date}-周复盘-${n}.md`;
        n += 1;
      }
      await writeFile(join(root, rel), markdown, 'utf8');
      const info = await stat(join(root, rel));
      return { path: rel, bytes: info.size, findings, snapshotCollectedAt: snapshot.collectedAt, autoPropose: auto };
    },

    async listReviews() {
      const files = await walk(root);
      const out = [];
      for (const rel of files) {
        const info = await stat(join(root, rel));
        out.push({ path: rel, size: info.size, mtime: info.mtime.toISOString() });
      }
      return out.sort((a, b) => b.path.localeCompare(a.path));
    },

    async readReview(p) {
      const { rel, abs } = clean(p);
      const content = await readMaybe(abs);
      return content === null ? null : { path: rel, content };
    },

    async propose(input) {
      const t = await table();
      const cur = currentFormulaVersion();
      // 2026-10-27：声明式互斥检查。⛔ 只认调用方**显式给的** conflictsWith ——
      // 自动判断「这两条建议互相矛盾」要上 LLM 且误报率高，本条不碰语义比对。
      // 校验口径：目标提案处于 applied / approved 才算「已生效、会打架」；
      // rejected / wontfix / proposed 三档不拦（还没生效，或者已被否）。
      const declared = Array.isArray(input.conflictsWith)
        ? input.conflictsWith.map((s) => String(s ?? '').trim()).filter(Boolean)
        : [];
      if (declared.length) {
        const live = declared
          .map((cid) => ({ id: cid, rec: t.get(cid) }))
          .filter((x) => x.rec && (x.rec.status === 'applied' || x.rec.status === 'approved'));
        if (live.length) {
          const named = live
            .map((x) => `${x.id.slice(0, 8)}（${x.rec.status}）「${String(x.rec.title ?? '').slice(0, 40)}」`)
            .join('；');
          throw new Error(
            `agint-evolve: 与已生效提案互斥，拒绝创建 —— ${named}。`
            + '如两者确实可共存，请在正文「关联」节写清如何并存，并去掉 conflictsWith 后重提。',
          );
        }
      }
      // 2026-11-14：执行计划在**提议时**就定下来，批准只负责「按这份计划建任务」。
      // 判据只有一份（validateExecPlan），与 setStatus / 面板共用；非法计划直接抛，
      // 不静默降级成另一个模式 —— 静默降级会让「定时」看起来生效其实没生效。
      const plan = validateExecPlan({
        execMode: input.execMode ?? DEFAULT_EXEC_MODE,
        execAt: input.execAt,
      });
      if (!plan.ok) throw new Error(`agint-evolve: ${plan.reason}`);
      // 2026-12-13：目标资产锚定门。提案入库前就判「执行器能不能定位到要改的文件」。
      //
      // 生产实测：43 条执行失败里 25 条是 `no target asset resolved`，
      // 对应 22 条提案，其中 11 条正文一条仓库路径都没写。它们的代价不是失败一次：
      // 批准即入队 ⇒ 1 秒内确定性失败 ⇒ 提案被结案成 not-actionable，
      // 人的「批准」被机器判死，而机器从一开始就没有可改的东西。
      //
      // ⛔ 只拦会进自动执行队列的提案（execMode !== 'manual'）：manual 的提案是
      //    给人看的分诊单，本来就不需要机器定位目标（oracle 的美谕提案全走这条）。
      // ⛔ 拿不到仓库文件清单时只跑弱门 —— 部署位解析不出仓库根是常态，
      //    在那里强拦会把所有提案一起拒掉（症状与「提案池断流」一模一样）。
      if (plan.mode !== 'manual' && ANCHOR_GATE_ON) {
        const verdict = checkAnchor(
          { title: input.title, body: input.body, source: input.source ?? '' },
          await anchorRepoFiles(),
          await anchorSkillNames(),
        );
        if (!verdict.ok) throw new Error(anchorRejectionMessage(verdict));
      }
      const rec = proposalSchema.parse({
        id: input.id ?? randomId(),
        title: input.title,
        body: input.body,
        category: input.category ?? 'other',
        status: 'proposed',
        source: input.source ?? '',
        note: input.note ?? '',
        // 2026-10-27：复核类提案显式声明「不可自动执行」（oracle 走这条）。
        // ⛔ 只认显式 false —— 少写一个字段 = 可执行（默认 true，向后兼容）。
        autoExecutable: input.autoExecutable === false ? false : true,
        // 一行提案 = 一份任务规格。批准时 setStatus 的冻结语义会保留这份计划，
        // syncExecutionQueue 据此往 execution 表写一行 queued 任务。
        execMode: plan.mode,
        execAt: plan.at,
        // 成立条件快照：这条结论按哪一版判尺口径成立。空串 = oracle 未挂载，
        // 口径未知 —— 后续不据此判失效，但至少能看出「这条没记」。
        formulaVersion: cur,
        assumedBy: String(input.assumedBy ?? '').trim(),
        conflictsWith: declared,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
      await t.put(rec.id, rec);
      // A1 接线：落库后发布 evolution.proposed（失败不影响返回值）
      await publishProposed(rec);
      // 刚创建 ⇒ 口径必然等于当前（或未知）⇒ staleSince 恒为空，仍带上以对齐输出面。
      return decorateProposal(rec, cur);
    },

    async listProposals(filter = {}) {
      const t = await table();
      const cur = currentFormulaVersion();
      const out = [];
      for (const [id, rec] of t.entries()) {
        if (filter.status && rec.status !== filter.status) continue;
        if (filter.category && rec.category !== filter.category) continue;
        // 2026-10-27：blocked 过滤 —— 回答「批准了但还没法动手的有哪些」，
        // 不靠调用方自己从 blocker 字符串反推。
        if (filter.blocked === true && !proposalBlocked(rec)) continue;
        if (filter.blocked === false && proposalBlocked(rec)) continue;
        // staleSince 是**派生值**，不进 schema、不落盘：它随当前口径变化，
        // 一旦写进存储行就会在下次口径变更时变成过期事实（与 createdAt 被
        // strip 那类坑同源，方向相反）。
        out.push(decorateProposal({ id, ...rec }, cur));
      }
      // 2026-10-27：createdAt 空值安全。schema 已补回该字段，但历史行可能真的没有
      // （2026-10-27 之前的写坏行），排序不该被一条脏数据整段掀翻。
      out.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
      return out;
    },

    async getProposal(id) {
      const t = await table();
      const rec = t.get(id);
      if (!rec) return null;
      return decorateProposal(rec, currentFormulaVersion());
    },

    /**
     * 一条提案此刻卡在谁身上（纯函数出口，零 IO）。
     *
     * 存在的理由：别的插件（executor / 面板 / 工具）要判「这条还有没有人管」时，
     * 不该自己再写一遍判据 —— 那正是 stage 要消灭的东西。
     * ⛔ 收的是**提案行**，不是 id：调用方手上已经有行时不该再多一次读盘。
     */
    ticketStage(rec) {
      return stageOf(rec);
    },
    /** 全部 stage 档位的名字（面板做图例 / 工具做校验时用，别各自硬编码）。 */
    stages() {
      return [...TICKET_STAGES];
    },

    /**
     * checkMandate(id) —— 核对该提案此刻的改动范围是否仍在批准范围内。
     *
     * 2026-11-03（W8-3）：给 agint-executor 在**动手之前**调。
     * 返回三态 `{state: 'ok'|'mismatch'|'unknown', extra, granted, current, reason}`。
     *
     * ⛔ 调用方必须区分 unknown 与 ok：
     *    unknown = 老提案没凭据（升级前批的）⇒ **放行**，但要在日志里留痕，
     *              否则「没验过」和「验过了」在台账上长得一模一样。
     *    mismatch ⇒ 拒绝执行，让它回队列等重新审批。
     * 把 unknown 当 mismatch 会让升级瞬间所有历史提案集体停摆；
     * 把 unknown 当 ok 又会让「没验过」冒充「验过了」—— 两者都不行。
     *
     * 未知 id 返回 null（与 getProposal 同口径：找不到就是找不到）。
     */
    async checkMandate(id) {
      const t = await table();
      const rec = t.get(id);
      if (!rec) return null;
      return checkMandate(rec);
    },

    /**
     * setStatus(id, status, note, opts)
     *
     * note（2026-11-03 起）：与 blocker 同一**冻结语义** —— 不传（undefined/null）
     * = 保留现状，传 '' = 显式清除，传非空 = 覆盖。
     * ⛔ 此前不传等价于清空：`note=''` 默认参数先把 undefined 降级成空串，
     *    再被 `note ?? rec.note` 当成「用户就是要空」⇒ 一次只改状态的调用
     *    （工具不带 note、服务直调两参数）会静默抹掉上一轮人工判断。
     *    要清记录必须显式传空串。
     *
     * opts.blocker / opts.unblockCondition：只在**显式传字符串**时才改。
     * 不传 = 冻结现状 —— 否则每次改状态都会把上次写的阻塞原因洗成空，
     * 正是「状态变了但理由静默消失」那一族坑。
     * 传 '' = 明确清除（解锁后回到工作单）。
     *
     * opts.execMode / opts.execAt（2026-10-27）：批准时选执行方式。
     *   同样只在显式传时才改；execMode=immediate|scheduled 且提案处于 approved
     *   且没有 blocker ⇒ **自动入执行队列**，由 agint-executor 捡起来跑。
     *   opts.autoEnqueue === false 可以只写计划不入队（给"先批准、等会儿手动放行"用）。
     */
    async setStatus(id, status, note, opts = {}) {
      const rec = await applyStatus(id, status, note, opts);
      if (!rec) return null;
      // 2026-10-28：执行态必须跟着状态归位 —— 状态与执行态各说各话是最贵的不一致。
      //
      // 实机（提案 `846f4fbb`）：它被自动执行误结案成 applied（其实只落地了 3~4 个单元里的
      // 1 个），人工改判回 `approved` 之后 `execState` 仍停在 `succeeded`，
      // 面板照 `m['succeeded']` 显示「已落地」—— 与台账的 status 完全相反。
      // 读的人看到的标签说"做完了"，而台账说"没做完"，两边都不像在撒谎，
      // 这才是它比单纯的字段错误更难查的原因。
      //
      //    **兼职两种口径**：`succeeded` 只在 status=applied 时成立（一次成功 ⇒ 提案做完）；
      //    `partial` / `failed` / `running` 只在 status 属于 approved/applied 时有意义。
      // ⛔ 有活跃执行的提案不动：那边正在跑，队列是事实，不能抢在它前面归位。
      // ⛔ 归位发生在 `syncExecutionQueue` **之前**：execMode 还是 immediate 时再入队是合法的，
      //    队列优先，不该被归位逻辑抢掉（这条写反会让「重新批准」静默降级成什么都没排）。
      const execAliveStatus = rec.status === 'approved' || rec.status === 'applied';
      const staleExec = rec.execState === 'succeeded'
        ? rec.status !== 'applied'
        : (!execAliveStatus && ['partial', 'failed', 'running'].includes(rec.execState));
      if (staleExec) {
        const live = await activeJobsFor(id);
        if (live.length === 0) await markProposal(id, { execState: 'idle' });
      }
      // 计划写完立刻对齐队列：批准即执行就是在这里发生的。
      try {
        await syncExecutionQueue(rec, { autoEnqueue: opts?.autoEnqueue !== false });
      } catch (error) {
        // 入队失败不能把「状态已改」这件事一起吞掉：状态是事实，队列是可重试的。
        try {
          ctx.logger?.warn?.('evolve: syncExecutionQueue failed', {
            proposalId: id, error: error instanceof Error ? error.message : String(error ?? 'unknown'),
          });
        } catch { /* noop */ }
      }
      // 回读一次：syncExecutionQueue 可能改了 execState。
      return (await svc.getProposal(id)) ?? rec;
    },

    /**
     * `markNotActionable()` 保留为兼容入口（2026-11-07 老调用方仍在调）。
     *
     * ⚠️ 口径已在 2026-11-08 变更：它不再「退出自动队列、留一句请人工结案」，
     * 而是直接走 `settleOne()` 给出终局判决并结案（status=wontfix +
     * execVerdict=not-actionable）。理由与复活路径见上面的 `settleExecution`。
     * 老板当日裁定：机器不许留悬案；可逆性由「改回 proposed 再批准」保证。
     */
    /**
     * **终局判决 + 结案**（2026-11-08，提案 cdf41d63 收口）。
     *
     * ## 它补的是哪个洞
     *
     * 一次自动执行的结局只有两种落法时，失败的提案会永远停在
     * `status=approved + execState=failed` —— 老板在面板上看到「已批准·执行失败·等处理」，
     * 而**没有任何自动机制会来结它**。实测（2026-11-08 生产存储）：approved 2 条
     * 全是这种形态，37 条执行行全是 failed，0 条 deferred。
     *
     * ⇒ 执行器必须给出**判决**（「为什么没落地」），提案必须落到**终态**。
     *
     * ## 口径
     *
     *   · `applied` / `partial` 不走这里（成功路径在 finishExecution 里）。
     *   · 其余判决（not-actionable / exhausted / env-blocked / interrupted）⇒
     *     `status=wontfix`（暂不处理 = 结案），`execMode=manual`（不再自动重跑），
     *     `execState=idle`（不再是「执行失败」的悬案态），并把理由原文写进
     *     execError + note。
     *   · **可逆**：把 status 改回 `proposed` 再批准即可复活（setStatus 支持任意切换）。
     *     判决文案里必须写清这条复活路径 —— 否则人看到「已结案」会以为这条提案作废了。
     *
     * @param {string} id 提案 id
     * @param {object} o
     * @param {string} o.verdict 判决（EXEC_VERDICTS 之一）
     * @param {string} o.reason 理由原文（可复现，必须带）
     * @param {string} [o.status] 终局状态，默认 wontfix
     * @returns {Promise<object|null>} 更新后的提案行
     */
    async settleExecution(id, opts = {}) {
      return settleOne(id, opts);
    },

    /**
     * 列出**历史悬案**候选（2026-11-08）。只读，不改任何东西。
     *
     * 判据：status='approved' 且 execState ∈ {failed, idle} 且 execVerdict===''。
     * 这正是「执行完了但没人结」的历史欠账形状。
     *
     * ⚠️ 只列**有执行行证据**的候选：找不到执行行、或行里没有错误原文 ⇒ 不列
     * （宁可留着悬案，也不凭 execError 文本编一个判决出来）。
     *
     * ⛔ 这里**不判**判决：判决的判据在 agint-executor/lib/verdict.js（单一事实源）。
     *    evolve 只提供候选与写回（`settleExecution`），不自己解释失败。
     */
    async listUnsettledProposals() {
      const t = await table();
      const et = await executionTable();
      const out = [];
      for (const [id, rec] of t.entries()) {
        if (!rec) continue;
        if (rec.status !== 'approved') continue;
        if (rec.execState !== 'failed' && rec.execState !== 'idle') continue;
        if (String(rec.execVerdict ?? '') !== '') continue;
        // 取这条提案最后一条执行行作为判决依据。
        let last = null;
        for (const [jid, row] of et.entries()) {
          if (!row || row.proposalId !== id) continue;
          if (!last || String(row.updatedAt ?? '') > String(last.updatedAt ?? '')) last = { id: jid, ...row };
        }
        if (!last) continue;
        const errText = String(last.error || last.reason || '').trim();
        if (!errText) continue;
        out.push({
          id,
          execId: last.id,
          execState: last.state,
          error: errText,
          updatedAt: String(last.updatedAt ?? ''),
        });
      }
      return out;
    },

    /**
     * 补排队（2026-12-01）：把 **approved + 计划就绪 + 队列里没有执行** 的提案重新入队。
     *
     * ## 补的是哪个洞
     *
     * 入队只发生在 `setStatus()` 里那唯一一次 `syncExecutionQueue()`。它抛错会被
     * 就地 catch 成一条 warn（「状态是事实，队列是可重试的」—— 但**没人重试**），
     * 提案从此永久停在 `approved + execState=idle`。
     *
     * 面板把这种形态判成 `stalled` /「已批准·应入队未入队（缺陷）」，side=**system**，
     * 语义是「没人在等，这是系统该修的缺陷」—— 于是这个判据从被写下的那天起就在
     * 报一个没有修法的警报。本方法就是它的修法。
     *
     * 实机（2026-12-01 提案 13f175ba）：批准接口同步等入队，被面板聚合快照的冷构建
     * 拖了 72.6s（12:39:18.998 → 12:40:31.628）。那 72.6s 里面板已经把它渲染成缺陷；
     * 如果那次 `enqueueOne` 抛错，它会永远停在缺陷态，dsh 自动化任务也不会被建出来。
     *
     * ## 四条边界（缺一条就会造成新的伤害）
     *
     *   ① **只补「该跑而没排」**：判据复用 `autoEnqueueBlocker()`（单一事实源）——
     *      manual / scheduled 没填时刻 / 有 blocker / 已有活跃 job 一律不动。
     *   ② **只捡静息态**：failed / partial 有人要处理，deferred / queued / running 本来就在队列里。
     *   ③ **年龄闸**：`updatedAt` 比 minAgeMs 新的不碰。批准路径此刻正在入队，
     *      两边同时 `enqueueOne()` 会各写一行（都判定「没有活跃 job」）。
     *   ④ **每轮限流**：一次只补 limit 条，存储抖动后不会一口气把队列灌满。
     *
     * @param {{now?:number, limit?:number, minAgeMs?:number}} [opts]
     * @returns {Promise<{scanned:number, enqueued:number, skipped:number, details:object[]}>}
     */
    async reconcileStalledQueue(opts = {}) {
      const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
      const limit = Number.isFinite(Number(opts.limit)) ? Math.max(1, Number(opts.limit)) : 3;
      const minAgeMs = Number.isFinite(Number(opts.minAgeMs)) ? Math.max(0, Number(opts.minAgeMs)) : 120_000;
      const t = await table();
      const out = { scanned: 0, enqueued: 0, skipped: 0, details: [] };
      for (const [id, rec] of t.entries()) {
        if (!rec || rec.status !== 'approved') continue;
        out.scanned += 1;
        if (out.enqueued >= limit) break;
        // ② 只捡静息态
        const n = normalizeExec(rec) ?? {};
        if (!['idle', 'cancelled', 'succeeded'].includes(n.execState)) continue;
        // ③ 年龄闸：批准路径自己可能正在入队
        const stamp = Date.parse(String(rec.updatedAt ?? ''));
        if (Number.isFinite(stamp) && now - stamp < minAgeMs) continue;
        const jobs = await activeJobsFor(id);
        // ① 判据只有一份
        if (autoEnqueueBlocker(rec, jobs) !== null) { out.skipped += 1; continue; }
        const r = await enqueueOne(rec, { by: 'reconcile' });
        if (r.enqueued) {
          out.enqueued += 1;
          out.details.push({ id, execId: r.job?.id ?? '' });
        } else {
          out.details.push({ id, reason: r.reason ?? '' });
        }
      }
      if (out.enqueued > 0) execWake();
      return out;
    },

    async markNotActionable(id, reason) {
      const t = await table();
      const rec = t.get(id);
      if (!rec) return null;
      if (rec.status !== 'approved') return rec;
      // 2026-11-08：确定性不可执行 ⇒ **结案**（wontfix + 判决），不再停在
      // 「已批准 + 请人工结案」。老板 2026-11-08 明确要求：执行器要么给执行结果，
      // 要么给最终判决并结案，不许留悬案。
      // 复活路径写进 note：改回 proposed 再批准即可重跑。
      const updated = await settleOne(id, {
        verdict: 'not-actionable',
        reason: String(reason ?? '') || '未解析到可执行目标',
      });
      return updated ?? rec;
    },

    async removeProposal(id) {
      const t = await table();
      const ok = await t.delete(id);
      return Boolean(ok);
    },

    async stats() {
      const t = await table();
      let total = 0;
      const byStatus = {};
      const byCategory = {};
      for (const [, rec] of t.entries()) {
        total += 1;
        byStatus[rec.status] = (byStatus[rec.status] ?? 0) + 1;
        byCategory[rec.category] = (byCategory[rec.category] ?? 0) + 1;
      }
      return { total, byStatus, byCategory };
    },

    /**
     * Sprint 12 B3: baselineGate(channel, opts)
     *
     * Input:
     *   channel: string  —— 当前固定 'mount'，预留多通道扩展
     *   opts:
     *     since?: string (ISO) —— 只看此时间之后的最近一次；缺省 = 全部
     *     now?:   Date   —— 测试注入；缺省 = new Date()
     *
     * Output:
     *   { frozen: boolean, lastRunAt: string|null, since: string|null, source: string }
     *
     * 副作用：
     *   - 读 baseline_history 表（filter by channel + since）
     *   - 不写任何字段 —— "只读 + 写 status" 中的只读部分
     *
     * 缺数据时返回 { frozen:false, lastRunAt:null, since, source:'empty' }，
     * 让 driver dispatcher 与 cron 调用方都有稳定空值语义。
     */
    async baselineGate(channel = 'mount', opts = {}) {
      const t = await historyTable();
      const since = typeof opts.since === 'string' ? opts.since : null;
      let latest = null;
      for (const [id, rec] of t.entries()) {
        if (rec.channel !== channel) continue;
        if (since && rec.ranAt < since) continue;
        if (!latest || rec.ranAt > latest.ranAt) latest = { id, ...rec };
      }
      if (!latest) {
        return { frozen: false, lastRunAt: null, since, source: 'empty' };
      }
      return {
        frozen: latest.frozen === true,
        lastRunAt: latest.ranAt,
        since,
        source: latest.source ?? 'cron:baseline-regression-suite',
      };
    },

    /**
     * Sprint 12 B3: 由 `agint-cron` 的 `baseline-regression-suite` job 调用，
     * 写一行 baseline_history。返回写入的记录 id。
     *
     * Input:
     *   channel:    string        —— 'mount'（预留扩展）
     *   passRate:   number 0..1
     *   passed:     int
     *   total:      int
     *   source?:    string        —— 默认 'cron:baseline-regression-suite'
     *
     * 副作用：
     *   - 写 baseline_history 一行（id = ranAt ISO 字符串）
     *   - 不动 mutation / 不动 policy
     */
    async recordBaselineRun(input) {
      const channel = String(input?.channel ?? 'mount');
      const passRate = Number(input?.passRate ?? 0);
      const passed = Number(input?.passed ?? 0);
      const total = Number(input?.total ?? 0);
      const source = String(input?.source ?? 'cron:baseline-regression-suite');
      const ranAt = nowIso();
      const rec = baselineHistorySchema.parse({
        id: ranAt,
        channel,
        passRate,
        passed,
        total,
        frozen: passRate < 0.95,
        source,
        ranAt,
      });
      const t = await historyTable();
      await t.put(rec.id, rec);
      return { id: rec.id, ...rec };
    },

    /**
     * Sprint 12 B3: 列出 baseline_history 全部行，按 ranAt 倒序。
     * 调试 / 报告 / 测试用。
     */
    async listBaselineHistory(filter = {}) {
      const t = await historyTable();
      const out = [];
      for (const [id, rec] of t.entries()) {
        if (filter.channel && rec.channel !== filter.channel) continue;
        out.push({ id, ...rec });
      }
      out.sort((a, b) => b.ranAt.localeCompare(a.ranAt));
      return out;
    },

    // ── 执行队列（2026-10-27）─────────────────────────────────────────
    //
    // 「批准即执行」的存取层。谁来跑不在这里 —— 由 agint-executor 的 tick 调
    // `claimDueExecutions()` 捡到期任务，跑完把结果交回 `finishExecution()`。
    // ⛔ 分工是刻意的：本插件管**事实**（谁批准了、什么时候该跑、跑到哪一步），
    //    执行器管**动作**（起 LLM、写仓库）。把 LLM 调用塞进数据层，周报和面板
    //    就会跟着一个长跑任务一起卡住。

    /**
     * 手动入队（面板「立即执行」/ 工具 evolve_executions run-now）。
     * force=true 时不看 autoEnqueueBlocker（用于「上周被上限顺延，今天手动放行」），
     * 但 blocker 与状态仍会被执行器的 tick 再复核一次 —— 不是"绕过门禁"的通道。
     */
    async enqueueExecution(id, opts = {}) {
      const t = await table();
      const rec = t.get(id);
      if (!rec) return { enqueued: false, reason: 'proposal-not-found' };
      const normalized = normalizeProposal({ ...rec });
      // 手动入队允许临时改计划：显式给了 execMode 就按它走。
      let plan = null;
      if (typeof opts.execMode === 'string' || typeof opts.execAt === 'string') {
        plan = validateExecPlan({
          execMode: typeof opts.execMode === 'string' ? opts.execMode : normalized.execMode,
          execAt: typeof opts.execAt === 'string' ? opts.execAt : normalized.execAt,
        });
        if (!plan.ok) return { enqueued: false, reason: plan.reason };
        await markProposal(id, { execMode: plan.mode, execAt: plan.at });
      }
      const target = await svc.getProposal(id);
      const out = await enqueueOne(target, {
        by: opts.by ?? 'manual',
        force: opts.force === true,
      });
      if (out.enqueued) execWake();
      return out;
    },

    /** 到期的执行行 → 置 running 并返回（执行器的 claim 动作）。 */
    async claimDueExecutions(opts = {}) {
      const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
      const limit = Number.isFinite(Number(opts.limit)) ? Math.max(1, Number(opts.limit)) : 1;
      const et = await executionTable();
      const due = [];
      for (const [id, row] of et.entries()) {
        if (!row) continue;
        if (!isJobDue({ id, ...row }, now)) continue;
        due.push({ id, ...row });
      }
      due.sort((a, b) => String(a.dueAt ?? '').localeCompare(String(b.dueAt ?? '')));
      const claimed = [];
      for (const row of due) {
        if (claimed.length >= limit) break;
        const ts = new Date(now).toISOString();
        const next = executionSchema.parse({
          ...row,
          state: 'running',
          attempts: (Number(row.attempts) || 0) + 1,
          startedAt: ts,
          updatedAt: ts,
          log: [row.log, `${ts} running（第 ${(Number(row.attempts) || 0) + 1} 次）`].filter(Boolean).join('\n').slice(-4000),
        });
        await et.put(row.id, next);
        await markProposal(row.proposalId, {
          execState: 'running',
          execStartedAt: ts,
          execAttempts: next.attempts,
          execError: '',
        });
        claimed.push(next);
      }
      return claimed;
    },

    /**
     * 一次执行的终局。ok=true 时**同时**把提案标 applied（带落地证据）——
     * 「执行成功」与「提案已落地」在自动执行这条路径上必须是同一刻，
     * 否则面板会同时显示「已批准待执行」和「已落地」。
     */
    async finishExecution(execId, patch = {}) {
      const et = await executionTable();
      const job = et.get(execId);
      if (!job) return null;
      const ok = patch.ok === true;
      const wanted = patch.state;
      const state = ok
        ? 'succeeded'
        : (wanted === 'deferred' || wanted === 'cancelled' ? wanted : 'failed');
      const ts = nowIso();
      const detail = patch.error || patch.reason || '';
      // 2026-11-07：把 driver 交回的 commits[] / 范围账同步写到提案行（面板只读 proposal 表）。
      const commits = Array.isArray(patch.commits)
        ? patch.commits
          .filter((c) => c && typeof c === 'object' && typeof c.path === 'string')
          .map((c) => ({
            path: c.path,
            policyDecision: String(c.policyDecision ?? ''),
            created: c.created === true,
          }))
        : [];
      const hasNum = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
      const unitsApplied = hasNum(patch.unitsApplied)
        ? Number(patch.unitsApplied)
        : (commits.length > 0 ? commits.length : (ok ? 1 : 0));
      const unitsTotal = hasNum(patch.unitsTotal)
        ? Number(patch.unitsTotal)
        : Math.max(unitsApplied, 1);
      const scopeFields = {
        execUnitsApplied: unitsApplied,
        execUnitsTotal: unitsTotal,
        execRemainingUnits: Array.isArray(patch.remainingUnits)
          ? patch.remainingUnits.filter((x) => typeof x === 'string') : [],
        execCommits: commits,
      };
      const next = executionSchema.parse({
        ...job,
        state,
        ok,
        mutationId: patch.mutationId ?? job.mutationId ?? '',
        commitPath: patch.commitPath ?? job.commitPath ?? '',
        policyDecision: patch.policyDecision ?? job.policyDecision ?? '',
        reason: patch.reason ?? job.reason ?? '',
        error: patch.error ?? job.error ?? '',
        // 2026-10-30：范围账（续跑判据的唯一来源，见 continuePartial）
        unitsApplied: patch.unitsApplied ?? job.unitsApplied ?? null,
        unitsTotal: patch.unitsTotal ?? job.unitsTotal ?? null,
        remainingUnits: Array.isArray(patch.remainingUnits) ? patch.remainingUnits : (job.remainingUnits ?? []),
        continuations: Math.max(0, Number(job.continuations) || 0),
        finishedAt: ts,
        updatedAt: ts,
        log: [job.log, `${ts} ${state}${detail ? ` ${detail}` : ''}`].filter(Boolean).join('\n').slice(-4000),
      });
      await et.put(execId, next);

      // ── 部分落地（2026-10-28，提案 `846f4fbb` 实证）──────────────────
      //
      // 「job 成功」≠「提案做完」。一次自动执行的原子单元是一个文件的一次编辑，
      // 而提案横跨多文件是常态 —— driver v0.9.0 起会把 `scope`（unitsApplied/unitsTotal/
      // remainingUnits）从返回值里带出来，执行器据此打 `partial=true`。
      //
      // ⛔ 这里**不**走 applyStatus('applied')：
      //    2026-10-28 23:31 那次就是这样把 846f4fbb 结案的 —— 3 个单元只落地 1 个
      //    （`agint-evolve` 的替身收窄了），却记成 `status=applied · execError=''`；
      //    台账一结案，`agint-input-gateway` 的替身、共用模块、真调断言全部失去入口。
      //    剩下两种之前的选项都不成立：报失败会把已落地的那份说成没做；报成功是撒谎。
      //
      // ⇒ 提案 status 保持 `approved`（仍然是要做的事），execState 打到 `partial`，
      //    execError 里写明「落地了哪个、还差哪些」，面板一眼能看见欠账。
      if (ok && patch.partial === true) {
        const rec2 = await table().then((t) => t.get(job.proposalId));
        const units = patch.unitsTotal ? `${patch.unitsApplied ?? 1}/${patch.unitsTotal}` : '多单元';
        const evidence = `部分落地（${units} 个原子单元，job 已成功但提案未完）：`
          + `已落地 ${patch.commitPath || '（无路径）'}`
          + `${patch.policyDecision ? ` · policy=${patch.policyDecision}` : ''}`
          + `${patch.mutationId ? ` · mutation=${patch.mutationId}` : ''}`
          + ` · 剩余单元 ${Array.isArray(patch.remainingUnits) && patch.remainingUnits.length
            ? patch.remainingUnits.join('、')
            : '（提案要求新建资产，或 units 未上报）'}`
          + ` —— agint-executor 于 ${ts}`;
        const note2 = rec2?.note ? `${rec2.note} ｜ ${evidence}` : evidence;
        await markProposal(job.proposalId, {
          note: note2,
          execState: 'partial',
          execError: (patch.reason || `部分落地 ${units} 个单元，剩余单元见 note`).slice(0, 500),
          execAttempts: next.attempts,
          execFinishedAt: ts,
          ...scopeFields,
        });
        // ⛔ 不同"撤别的活跃 job"分支：partial 不是「已落地」，别的排队的执行
        //   正是用来补剩余单元的，掐掉它们等于把拆出来的子任务一起杀掉。
        //
        // 2026-10-30：**自动续跑剩余单元**。不续跑的话这条提案就停在 partial ——
        // 面板归「已批准·等手动执行（工作单）」，等于把机器没干完的活摆回人面前。
        // 停下来的三种情形要在 execError 里写明原因，否则读的人分不清
        // 「做完了」「还在排」「做不动了」。
        const cont = await continuePartial(job.proposalId, next);
        if (!cont.enqueued) {
          const why = {
            off: '续跑已关闭（maxAutoContinuations=0）',
            'no-remaining': '没有剩余单元可跑，停在这里',
            'no-progress': '这一轮没推进任何单元（剩余清单没变）—— 不再自动重试，要人看',
            cap: `已自动续跑 ${MAX_AUTO_CONTINUATIONS} 次仍未做完 —— 不再自动重试，要人看`,
            blocked: '提案被标了 blocker，不续跑',
            'not-approved': '提案已不在 approved，不续跑',
            'already-queued': '已有排队中的执行，不重复排',
            'already-running': '已有执行在跑，不重复排',
          }[cont.reason] || `未续跑（${cont.reason}）`;
          await markProposal(job.proposalId, {
            execError: `${String(patch.reason || '').slice(0, 300)} ｜ ${why}`.slice(0, 500),
          });
        }
        return next;
      }

      if (ok) {
        const rec = await table().then((t) => t.get(job.proposalId));
        const evidence = `自动执行落地：${patch.commitPath || '（无路径）'}`
          + `${patch.policyDecision ? ` · policy=${patch.policyDecision}` : ''}`
          + `${patch.mutationId ? ` · mutation=${patch.mutationId}` : ''}`
          + ` —— agint-executor 于 ${ts}`;
        const note = rec?.note ? `${rec.note} ｜ ${evidence}` : evidence;
        await applyStatus(job.proposalId, 'applied', note, {});
        await markProposal(job.proposalId, {
          execState: 'succeeded',
          execError: '',
          execAttempts: next.attempts,
          execFinishedAt: ts,
          ...scopeFields,
        });
        // 同一提案若还排着别的执行，一并撤掉（一次落地就够，不重复改同一处）。
        const others = (await activeJobsFor(job.proposalId)).filter((j) => j.id !== execId);
        if (others.length) await cancelJobs(others, '同一提案已落地');
      } else if (state === 'failed') {
        await markProposal(job.proposalId, {
          execState: 'failed',
          execError: (patch.error || patch.reason || '未知原因').slice(0, 500),
          execAttempts: next.attempts,
          execFinishedAt: ts,
          ...scopeFields,
        });
      } else if (state === 'deferred') {
        await markProposal(job.proposalId, {
          execState: 'deferred',
          execError: (patch.reason || '').slice(0, 500),
          ...scopeFields,
        });
      } else if (state === 'cancelled') {
        await markProposal(job.proposalId, { execState: 'cancelled' });
      }
      return next;
    },

    /**
     * 重新排队（失败重试 / 周上限顺延）。dueAt 决定什么时候再被 claim；
     * deferred=true 表示「不是失败，是等条件」，面板按 supply 显示。
     *
     * `refundAttempt: true`（2026-11-07）：把这次 claim 消耗的尝试次数**退还**。
     * 只给「环境故障」用（LLM 通道 / 宿主能力不可用，见 agint-executor/lib/env.js）：
     * attempts 的语义是「这条提案最多试几次」，而通道挂掉与提案本身无关。
     * 不退还的后果（实机 cdf41d63）：批准后 9 秒内两次撞上同一个通道故障，
     * 额度烧完 ⇒ 提案被记成 failed，通道恢复后也没有资格再跑。
     */
    async requeueExecution(execId, opts = {}) {
      const et = await executionTable();
      const job = et.get(execId);
      if (!job) return null;
      const ts = nowIso();
      const deferred = opts.deferred === true;
      const state = deferred ? 'deferred' : 'queued';
      const dueAt = typeof opts.dueAt === 'string' && opts.dueAt !== ''
        ? opts.dueAt
        : new Date(Date.now()).toISOString();
      const refund = opts.refundAttempt === true;
      const attempts = refund
        ? Math.max(0, (Number(job.attempts) || 0) - 1)
        : (Number(job.attempts) || 0);
      const next = executionSchema.parse({
        ...job,
        state,
        attempts,
        dueAt,
        reason: opts.reason ?? job.reason ?? '',
        error: deferred ? '' : (opts.error ?? job.error ?? ''),
        finishedAt: '',
        updatedAt: ts,
        log: [job.log, `${ts} ${state} → ${dueAt}${opts.reason ? ` ${opts.reason}` : ''}${refund ? '（退还本次尝试额度）' : ''}`].filter(Boolean).join('\n').slice(-4000),
      });
      await et.put(execId, next);
      await markProposal(job.proposalId, {
        execState: state,
        execError: deferred ? (opts.reason ?? '') : (opts.error ?? ''),
        ...(refund ? { execAttempts: attempts } : {}),
      });
      return next;
    },

    /**
     * 回收孤儿执行（2026-11-02，提案 `a6e6e1d9` 实证）。
     *
     * ## 为什么需要它
     *
     * 实机：`exec-1793280728689-kmy9h1` 停在 `state='running'`，startedAt=
     * 2026-11-01T16:00:04.986Z，finishedAt=''，面板显示「已批准·执行中」，
     * 但**没有任何东西在跑**。原因链见 `execution.js` 的 `isOrphanExecution` 注释。
     * 队列不自愈：running 行永不被 claim（CLAIMABLE 只有 queued/deferred），
     * 又被 `activeJobsFor` 算成活跃 job ⇒ 提案再也排不进去。
     *
     * ## 回收动作的三条边界
     *
     *   ① **绝不**把提案标 applied：中断的是「一次执行」，不是「这件事做完了」。
     *      提案仍是 approved，剩余单元仍有入口（partial 的自动续跑机制继续有效）。
     *   ② 行落到 `failed`（不是 cancelled）：中断是失败，不是人撤销。
     *   ③ 不自动重排：重排由提案自己的续跑/入队机制决定（`autoEnqueueBlocker`），
     *      执行器不越权 —— 否则一次重启能凭空多出 N 条自动执行。
     *
     * @param {object} opts
     * @param {number} opts.now 当前时刻（毫秒）
     * @param {number} opts.mountedAt 本进程挂载时刻（毫秒）
     * @param {number} opts.staleMs 超时兜底阈值（毫秒）
     * @param {string[]} [opts.excludeIds] 本进程正在跑的 job id（不判孤儿）
     */
    async reapOrphanExecutions(opts = {}) {
      const et = await executionTable();
      const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
      const mountedAt = Number.isFinite(Number(opts.mountedAt)) ? Number(opts.mountedAt) : 0;
      const staleMs = Number.isFinite(Number(opts.staleMs)) ? Number(opts.staleMs) : 30 * 60 * 1000;
      const excludeIds = Array.isArray(opts.excludeIds) ? opts.excludeIds : [];
      const reaped = [];
      for (const [id, row] of et.entries()) {
        if (!row) continue;
        const verdict = isOrphanExecution({ id, ...row }, { now, mountedAt, staleMs, excludeIds });
        if (!verdict.orphan) continue;
        const ts = new Date(now).toISOString();
        const next = executionSchema.parse({
          ...row,
          state: 'failed',
          ok: false,
          reason: `孤儿执行已回收：${verdict.reason}`,
          error: `宿主重启/进程中断导致本次执行未结算（${verdict.reason}）`,
          finishedAt: ts,
          updatedAt: ts,
          log: [row.log, `${ts} failed 孤儿回收：${verdict.reason}`].filter(Boolean).join('\n').slice(-4000),
        });
        await et.put(id, next);
        // 提案侧：释放「执行中」这盏灯，但保持 approved —— 剩余单元不能失去入口。
        await markProposal(row.proposalId, {
          execState: 'failed',
          execError: `上次执行因宿主重启/进程中断未结算（${verdict.reason}）—— 提案未完成，可重新入队`,
          execFinishedAt: ts,
        });
        reaped.push({ id, proposalId: row.proposalId, reason: verdict.reason });
      }
      return { reaped, count: reaped.length };
    },

    /**
     * 撤销执行。参数可以是 execution id，也可以是 proposal id
     * （面板拿到的是提案 id，工具拿到的是执行 id —— 两种都得认，不然必有一边点不动）。
     */
    async cancelExecution(idOrExecId, reason = '手动撤销') {
      const et = await executionTable();
      const direct = et.get(idOrExecId);
      if (direct) {
        const [done] = await cancelJobs([{ id: idOrExecId, ...direct }], reason);
        if (done) await markProposal(direct.proposalId, { execState: 'cancelled' });
        return done ? [done] : [];
      }
      const jobs = await activeJobsFor(idOrExecId);
      if (!jobs.length) return [];
      const done = await cancelJobs(jobs, reason);
      await markProposal(idOrExecId, { execState: 'cancelled' });
      return done;
    },

    async listExecutions(filter = {}) {
      const et = await executionTable();
      const since = typeof filter.since === 'string' ? filter.since : null;
      const limit = Number.isFinite(Number(filter.limit)) ? Math.max(1, Number(filter.limit)) : 200;
      const out = [];
      for (const [id, row] of et.entries()) {
        if (!row) continue;
        if (filter.proposalId && row.proposalId !== filter.proposalId) continue;
        if (filter.state && row.state !== filter.state) continue;
        if (since && String(row.updatedAt ?? '') < since) continue;
        out.push({ id, ...row, summary: describeExecution({ id, ...row }) });
      }
      out.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
      return out.slice(0, limit);
    },

    /** 执行队列体检：排队/在跑/本周落地数 —— 执行器与面板共用一套口径。 */
    async executionStats(opts = {}) {
      const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
      const rows = await svc.listExecutions({ limit: 1000 });
      const byState = {};
      for (const r of rows) byState[r.state] = (byState[r.state] ?? 0) + 1;
      // 自然周口径（见 execution.js startOfWeek 的注释）。
      const week = weeklyUsage(rows, now, Math.max(1, now - startOfWeek(now)));
      return {
        total: rows.length,
        byState,
        queued: rows.filter((r) => r.state === 'queued' || r.state === 'deferred').length,
        running: byState.running ?? 0,
        // ⛔ W8-1（v0.18.0）：这个数现在是**提案去重后**的条数，不再等于 jobs.length。
        //    字段名保持不变（执行器 `decideRun({ weekCommits })` 与面板都按它判上限），
        //    语义变更见 weeklyUsage 的注释。要看「跑了几次」读 weekExecutions。
        lastWeekCommits: week.count,
        // 明细：这一周真正跑成功的**执行行**数（含同一提案的续跑行）。
        // ⛔ 与 lastWeekCommits 必须分开报：面板写「本周落地 3 条提案（共 7 次执行）」
        //    才是可核对的；只报一个数会让人把「续跑」误读成「又落地一条新提案」。
        weekExecutions: week.jobs.length,
        weekProposals: week.proposals,
        weekSince: week.since,
        weekOf: new Date(startOfWeek(now)).toISOString(),
        latest: rows[0] ?? null,
      };
    },

    /**
     * 面板/工具用的展示口径（一句话）。⛔ 不在 UI 里各自拼字符串：
     * 「失败：x」和「x」两种写法会让同一个状态看起来像两件事。
     */
    describeExecution(job) {
      return describeExecution(job);
    },

    _statuses: PROPOSAL_STATUSES,
    _categories: PROPOSAL_CATEGORIES,
    _execModes: EXEC_MODES,
    _execStates: EXEC_STATES,
  };

  ctx.provide('agint.evolve', svc);
}

export { Config, apply, inject, name };
