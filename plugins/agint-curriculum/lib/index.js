/**
 * agint-curriculum — P7 自主课程生成器（Sprint 14 Part B）。
 *
 * 定位（§4.1）：让 AGINT 主动去找自己不会的东西练，而不是等任务来了才暴露
 * 能力缺口。消费 self-model（v0.7.1）的能力画像，在 UNCERTAIN / 久未复验 /
 * miscalibrated 的域上生成挑战，执行后用**可验证的结果**回写。
 *
 * Service（§4.8）：
 *   agint.curriculum.probe({ force? })           → 边界探测 → 待练域列表
 *   agint.curriculum.generate({ domain, count? })→ 生成挑战（带可自动判定条件）
 *   agint.curriculum.nextChallenge({ domain? })  → 出队（不自动执行，§4.5）
 *   agint.curriculum.submit({ challengeId, evidence }) → 提交 + 判定 + 回写
 *   agint.curriculum.stats()                     → 各域完成率/难度档
 *   agint.curriculum.difficulty({ domain })      → 单域难度详情
 *
 * 硬约束：
 *   - §4.2 方案 B：A11 只当触发器，数据一律走 snapshot()（零 L0 改动）
 *   - §4.4 C1/C2/C3：判定外部化（verdict.js）
 *   - §4.5：不自动执行（executor 只出队/分发）
 *   - §4.9：判定权和写入权分离——只调 self-model.update() 提供证据，
 *     不直接改 capability 表
 *   - D1：挑战自带 sessionId 前缀 curriculum-（本插件持 D4 黑名单副本）
 *
 * Sprint 14 明确不挂载 prod（观察窗 10 月底才满足）；仅仓库实现 + 测试。
 */

import { ConfigSchema, RUNTIME_CONFIG_KEYS, TEMPLATE_DOMAINS, DIFFICULTY_LEVELS } from './schema.js';
import {
  spec,
  checkLimit,
  LIMITS,
  packChallenge,
  packAttempt,
  packDifficulty,
  packAudit,
  nowIso,
  datedId,
  challengeSessionId,
} from './storage.js';
import { probeDomains } from './boundary-probe.js';
import { generateChallenge, hasTemplate, bankSize, totalBankSize } from './challenge-gen.js';
import { judge } from './verdict.js';
import { recordVerdict, adjustDifficulty } from './difficulty.js';
import { detectReplay } from './replay.js';
import { judgeReplayWithLlm } from './replay-llm.js';

const name = 'agint-curriculum';
const inject = ['storageDomain'];

function apply(ctx, config) {
  const cfg = ConfigSchema.parse(config ?? {});
  let domain = null;
  let domainError = null;
  let disposed = false;
  let paused = false;
  let lastProbeAt = null;
  const runtimeOverrides = new Map();

  ctx.effect(() => () => {
    disposed = true;
    if (domain) return domain.close();
    return undefined;
  });

  const ready = ctx.storageDomain.open(spec).then(
    (d) => {
      if (disposed) { void d.close().catch(() => {}); return null; }
      domain = d;
      return d;
    },
    (error) => { domainError = error; return null; },
  );

  const table = async (tableName) => {
    if (disposed) throw new Error(`${name}: disposed`);
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error(`${name}: domain unavailable`);
    return d.table(tableName);
  };

  const effectiveConfig = () => {
    const merged = { ...cfg };
    for (const [k, v] of runtimeOverrides) merged[k] = v;
    return merged;
  };

  // ── W3（2026-11-03）：目标变更 → 课程重排 ───────────────────────────────
  //
  // WHY：课程此前是**自推**的 —— 由 boundary-probe 从 self-model 的能力缺口里挑，
  // 与老板真正在追什么目标没有任何关系。宿主的 `goal/changed` /
  // `goal/activation-changed` 是「课程该对齐谁」的唯一输入端。
  //
  // ⛔ 本段**只记账、不改课程队列**。理由：
  //    课程队列是 agint_curriculum 域里的持久事实，按事件自动重排等于让
  //    「一次目标编辑」变成「一串无法回滚的课程增删」。真正的重排入口是
  //    `curriculum.probe({ preferGoal })` —— 由人/agent 显式调用。
  //    这里做的只是让 probe **知道**目标变了：把最近一次目标状态记成对齐提示。
  //
  // ⚠️ 三条纪律：
  //   1. 软取总线（`ctx.get`），总线不在就纯降级 —— curriculum 的硬 inject 只有 storageDomain；
  //   2. 事件回调里**不 await 任何存储**，目标编辑处在宿主写路径上，拖住它就是 H1 的翻版；
  //   3. 只留最后一条（`goalAlignment`），不追加日志 —— 目标可能被连改十次，
  //      留全量既没用又会把内存和 events 表撑大。
  let goalAlignment = null;
  let goalEventsSeen = 0;

  function attachGoalAlignment() {
    const subscribe = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.subscribe') : null;
    if (typeof subscribe !== 'function') return;

    const onGoal = (event) => {
      goalEventsSeen += 1;
      const p = event?.payload ?? {};
      // activation-changed 与 changed 的作用域不同（前者 session 级，后者 agent 级），
      // 但「最近一次目标状态」这个用途下按同一口径合并是安全的 ——
      // 因为 revision 单调递增，比 revision 就能判新旧，不依赖事件类型。
      const revision = Number.isFinite(p.revision) ? p.revision : -1;
      const prevRevision = Number.isFinite(goalAlignment?.revision) ? goalAlignment.revision : -1;
      if (goalAlignment && revision < prevRevision) return; // 迟到的旧事件，丢掉
      goalAlignment = {
        goalId: String(p.goalId ?? ''),
        revision,
        activation: p.activation == null ? null : String(p.activation),
        sessionId: p.sessionId == null ? null : String(p.sessionId),
        observedAt: new Date().toISOString(),
        // 只记「这是第几条事件」，不记事件内容 —— 排障时能判出「收到了」与「没收到」
        seq: goalEventsSeen,
      };
    };

    try {
      // 入参是 SubscriptionSchema（subscriber/topics/mode），不是事件 envelope 的 { topic, source }。
      const off = subscribe({
        subscriber: name,
        topics: ['input.signal.host.goal-changed', 'input.signal.host.goal-activation-changed'],
        mode: 'async',
      }, onGoal);
      if (typeof off === 'function') ctx.effect(() => () => { try { off(); } catch { /* ignore */ } });
    } catch (e) {
      // 订阅失败不影响课程本体：probe 会退回「不看目标」的旧行为
      if (!disposed) console.warn(`[${name}] goal 订阅失败（课程将退回自推模式）:`, e?.message ?? e);
    }
  }

  void ready.then(() => attachGoalAlignment()).catch(() => {});

  // ── 事件发布（软依赖 event-bus，降级不抛）──────────────────────────────
  async function publishEvent(topic, payload) {
    const p = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.publish') : null;
    if (typeof p !== 'function') return false;
    try {
      await p({ topic, version: 1, source: name, payload });
      return true;
    } catch (e) {
      if (!disposed) console.error(`[${name}] publish ${topic} failed:`, e?.message ?? e);
      return false;
    }
  }

  // ── audit（唯一自动滚动清理的表）───────────────────────────────────────
  async function audit(entry) {
    const t = await table('audit_log');
    const record = packAudit(entry);
    await t.put(record.id, record);
    const entries = t.entries();
    const warn = checkLimit('audit_log', entries.length);
    if (warn) {
      const overflow = entries.length - warn.limit;
      if (overflow > 0) {
        const del = typeof t.del === 'function' ? (k) => t.del(k) : null;
        if (del) {
          const sorted = [...entries].sort((a, b) => String(a[1].timestamp).localeCompare(String(b[1].timestamp)));
          for (const [key] of sorted.slice(0, overflow)) await del(key).catch(() => {});
        }
      }
    }
    return record;
  }

  // ── self-model 访问（软降级：不可用 → null，probe 返回 skipped）─────────
  //
  // ⚠️ 2026-09-09 挂载前修复：agint-self-model 实际只 provide **全名子键**
  // （agint.selfModel.snapshot / .update / .calibrate / .stats / .inspectSummary），
  // 而 cordis 的 service store 是扁平的（reflect._getImpl 按确切键名查），
  // 所以 ctx.get('agint.selfModel') 恒为 undefined → probe() 永远走软降级，
  // 一个待练域都找不出来。全仓其它消费方（如 agint-quality-eval）都是按全名
  // 子键取的，这里对齐同一惯例：优先父键（未来若 self-model 改为注册对象），
  // 否则按子键组装成 { snapshot, update }。
  function getSelfModel() {
    if (typeof ctx.get !== 'function') return null;
    const direct = ctx.get('agint.selfModel');
    if (direct && typeof direct === 'object') return direct;
    const snapshot = ctx.get('agint.selfModel.snapshot');
    const update = ctx.get('agint.selfModel.update');
    if (typeof snapshot !== 'function' && typeof update !== 'function') return null;
    return { snapshot, update };
  }

  async function readSnapshot() {
    const sm = getSelfModel();
    if (!sm || typeof sm.snapshot !== 'function') return null;
    try {
      return await sm.snapshot({});
    } catch {
      return null;
    }
  }

  // ── 读取/写入难度状态 ──────────────────────────────────────────────────
  async function readDifficulty(domainName) {
    const t = await table('difficulty_state');
    const id = `df_${domainName}`;
    const existing = t.entries().find(([, v]) => v.id === id);
    return existing ? existing[1] : {
      id,
      domain: domainName,
      level: 'D1',
      windowResults: [],
      consecutivePass: 0,
      consecutiveFail: 0,
      cannotCandidate: false,
      lastGeneratedAt: null,
      lastAdjustedAt: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
  }

  async function writeDifficulty(state) {
    const t = await table('difficulty_state');
    const packed = packDifficulty(state, state);
    await t.put(packed.id, packed);
    const warn = checkLimit('difficulty_state', t.size);
    if (warn) console.warn(`[${name}] ${warn._warn}`);
    return packed;
  }

  /**
   * v0.2.4（提案 2cac5f70 第 2 点·横向）：读「毕业域」列表。
   * 判据与升档证据一致——必须靠证据走到 D5 封顶（level=D5 且连续 pass 达标），
   * 而非「被误推到 D5」。毕业域在 boundary-probe 里降权，让出题位给未完成域。
   */
  async function graduatedDomains(promoteStreak) {
    const t = await table('difficulty_state');
    return [...t.entries()]
      .map(([, v]) => v)
      .filter((d) => d.level === 'D5'
        && (d.consecutivePass ?? 0) >= promoteStreak
        && d.cannotCandidate !== true)
      .map((d) => d.domain);
  }

  // ── Service: probe（§4.3 [1]）──────────────────────────────────────────
  async function probe(args = {}) {
    const c = effectiveConfig();
    if (args.force !== true && paused) {
      return { skipped: true, reason: 'paused（curriculum_pause）' };
    }
    const snapshot = await readSnapshot();
    if (!snapshot) {
      return { skipped: true, reason: 'self-model snapshot 不可用（软降级）' };
    }
    const nowMs = Number.isFinite(args.nowMs) ? args.nowMs : Date.now();
    // v0.2.4（提案 2cac5f70 横向）：域毕业让位。开关关时不读 difficulty_state、
    // 不传毕业域，行为逐字回退 v0.2.3。
    const graduated = c.graduate_deprioritize !== false
      ? await graduatedDomains(c.force_promote_streak)
      : [];
    const { domains, unverifiable } = probeDomains(snapshot, {
      staleReverifyDays: c.stale_reverify_days,
      nowMs,
      graduatedDomains: graduated,
    });
    lastProbeAt = nowIso();
    await publishEvent('curriculum.boundary-probed', {
      domains: domains.map((d) => d.domain),
      unverifiable: unverifiable.map((d) => d.domain),
      graduated: [...graduated],
    });
    return { skipped: false, domains, unverifiable, graduated, probedAt: lastProbeAt };
  }

  /**
   * W3：目标对齐快照（只读）。
   *
   * 返回最后观测到的宿主目标状态，或 null（= 从未收到目标事件 / 总线不在）。
   * `received: false` 与 `goalId: ''` 是**两件事**，别混：
   *   · received=false ⇒ 这条链路根本没通电，课程退回自推；
   *   · received=true 且 goalId='' ⇒ 通电了，但宿主没带 goal（如 goal 被清空）。
   * 面板与 probe 都按这个区分措辞，否则「没接上」和「没有目标」长得一样。
   */
  function goalAlignmentState() {
    if (!goalAlignment) {
      return { received: false, eventsSeen: goalEventsSeen, goalId: null, revision: null, activation: null, sessionId: null, observedAt: null };
    }
    return { received: true, eventsSeen: goalEventsSeen, ...goalAlignment };
  }

  // ── Service: generate（§4.3 [2] + 7.1 冷却/上限）────────────────────────
  async function generate(args = {}) {
    const c = effectiveConfig();
    const domainName = args.domain;
    if (!domainName || typeof domainName !== 'string') {
      throw new Error('generate: domain is required');
    }
    if (!hasTemplate(domainName)) {
      return {
        skipped: true,
        reason: `domain "${domainName}" 无模板（可自动判定域仅 ${TEMPLATE_DOMAINS.join('/')}，C1/Q5 诚实留白）`,
        unverifiable: true,
      };
    }
    if (!args.force && paused) {
      return { skipped: true, reason: 'paused（curriculum_pause）' };
    }

    const nowMs = Number.isFinite(args.nowMs) ? args.nowMs : Date.now();
    const df = await readDifficulty(domainName);

    // 同域 24h 冷却（7.1 防挑战生成量爆炸）
    if (!args.force && df.lastGeneratedAt) {
      const last = Date.parse(df.lastGeneratedAt);
      if (!Number.isNaN(last) && nowMs - last < c.challenge_cooldown_hours * 60 * 60 * 1000) {
        const hoursLeft = Math.ceil((c.challenge_cooldown_hours * 60 * 60 * 1000 - (nowMs - last)) / (60 * 60 * 1000));
        return { skipped: true, reason: `domain "${domainName}" 冷却中（剩约 ${hoursLeft}h）` };
      }
    }

    const count = Math.max(1, Math.min(
      Number.isInteger(args.count) ? args.count : 1,
      c.generation_batch_limit,
    ));

    const ct = await table('challenges');

    // ── 生成期去重 + 题目池选variant（v0.1.4 / v0.1.5）──────────────────────
    // challenge-gen 是 (domain, level, variant) 的确定性纯函数，没有去重就会
    // 每周产出逐字相同的题面（2026-10-08 / 10-15 两批生产数据实测同题）。
    //
    // 窗口内同 domain+level+prompt 视为重复。撞重时的顺序是：
    //   1. 先在本档内换 variant（同难度换题，不动档位）——v0.1.5 新增
    //   2. 本档题池用完，才沿 DIFFICULTY_LEVELS 向上顺延
    //   3. 全档位都出过 → 如实 skipped（题目池耗尽，等 dedup 窗口过期复验）
    // 顺延原因写进 audit_log.reason，不伪装成「能力提升带来的升档」。
    // dedup_window_days = 0 关闭去重；force=true 同样绕过（与冷却语义一致）。
    const dedupWindowMs = c.dedup_window_days * 24 * 60 * 60 * 1000;
    const dedupOn = c.dedup_window_days > 0 && args.force !== true;
    const seenPrompts = new Map(); // `${level}|${prompt}` → 最近一条同域挑战
    if (dedupOn) {
      for (const [, ch] of ct.entries()) {
        if (ch.domain !== domainName) continue;
        const ts = Date.parse(ch.createdAt);
        if (Number.isNaN(ts) || nowMs - ts > dedupWindowMs) continue;
        const key = `${ch.level}|${ch.prompt}`;
        const prev = seenPrompts.get(key);
        if (!prev || Date.parse(prev.createdAt) < ts) seenPrompts.set(key, ch);
      }
    }

    const nextLevelOf = (lvl) => {
      const i = DIFFICULTY_LEVELS.indexOf(lvl);
      return i >= 0 && i + 1 < DIFFICULTY_LEVELS.length ? DIFFICULTY_LEVELS[i + 1] : null;
    };

    const created = [];
    const duplicates = [];
    let startLevel = df.level;
    for (let i = 0; i < count; i++) {
      let picked = null;
      for (let lvl = startLevel; lvl; lvl = nextLevelOf(lvl)) {
        // 本档题池逐个 variant 试；池子用完再上顺延下一档
        const poolSize = Math.max(1, bankSize(domainName, lvl));
        for (let v = 0; v < poolSize; v++) {
          const challengeId = datedId('clg');
          const business = generateChallenge(domainName, lvl, {
            sessionId: challengeSessionId(challengeId),
            variant: v,
          });
          const key = `${business.level}|${business.prompt}`;
          const dup = dedupOn ? seenPrompts.get(key) : undefined;
          if (!dup) { picked = { challengeId, business, key, level: lvl }; break; }
          duplicates.push({ existingId: dup.id, level: lvl, prompt: business.prompt });
        }
        if (picked) break;
      }
      if (!picked) break; // 该域全部档位 × 全部 variant 都出过

      const packed = packChallenge({
        ...picked.business,
        id: picked.challengeId,
        // createdAt 跟随 nowMs（generate 的可注入时间基准），让去重窗口、
        // 冷却与审计时间戳共用一个时钟；生产路径 nowMs 即 Date.now()。
        createdAt: new Date(nowMs).toISOString(),
      });
      await ct.put(packed.id, packed);
      seenPrompts.set(picked.key, packed);
      created.push(packed);
      // 本轮已用掉该档一个题面：下一轮从下一档起找，避免 count>1 时产重复
      startLevel = nextLevelOf(picked.level) ?? picked.level;
    }
    const warn = checkLimit('challenges', ct.size);
    if (warn) console.warn(`[${name}] ${warn._warn}`);

    // 全部撞重（该域题面耗尽）：不写 lastGeneratedAt —— 没生成就不能假装生成过，
    // 否则白白烧掉 24h 冷却。如实返回 skipped。
    //
    // v0.2.4（提案 2cac5f70 第 3 点）：此前只有笼统的 dedupSkipped 计数，cron 日志
    // 看起来像正常生成。现在结构化标注「本周无新题 / 题目池耗尽 + 档位封顶」，
    // 并落一条 audit_log（no_new_challenge），让周复盘能直接筛出「本周没出题」。
    // 判池发生在生成循环内（已遍历全部档位 × 全部 variant 仍无可用题面）——这本身就是
    // 最准的「池是否还有货」判定，无需另起一遍预扫描（避免与 dedup 口径漂移）。
    if (created.length === 0) {
      const atCeiling = df.level === DIFFICULTY_LEVELS[DIFFICULTY_LEVELS.length - 1];
      const reason = `本周无新题：domain "${domainName}" 在 ${c.dedup_window_days} 天内 ${df.level}-D5 全部 ${totalBankSize(domainName)} 道题面均已出过（题目池耗尽${atCeiling ? '，且已到 D5 档位上限，无更高档可顺延' : ''}）；force=true 可绕过去重，或继续扩题库`;
      await audit({
        actor: 'system',
        action: 'no_new_challenge',
        targetType: 'difficulty_state',
        targetId: `df_${domainName}`,
        details: {
          domain: domainName,
          level: df.level,
          atCeiling,
          poolSize: totalBankSize(domainName),
          dedupWindowDays: c.dedup_window_days,
          dedupSkipped: duplicates.length,
        },
        reason,
      });
      return {
        skipped: true,
        reason,
        domain: domainName,
        level: df.level,
        // 结构化标记：cron 日志/面板据此直读「本周无新题」，不必解析中文 reason。
        poolExhausted: true,
        noNewChallenge: true,
        atCeiling,
        duplicates,
      };
    }

    // 只写 lastGeneratedAt，**不写 level**：顺延是“题面耗尽”，不是能力提升。
    // 难度档只能由 submit 的判定证据推动（difficulty.js 的 40%-70% 护栏 + 连续序列），
    // 让去重顺手改档等于用行为证据伪造能力结论。
    const usedLevels = [...new Set(created.map((c) => c.level))];
    const shifted = created.some((c) => c.level !== df.level);
    await writeDifficulty({ ...df, lastGeneratedAt: new Date(nowMs).toISOString() });
    await audit({
      actor: 'system',
      action: 'challenge_generated',
      targetType: 'challenge',
      targetId: created.map((c) => c.id).join(','),
      details: {
        domain: domainName,
        level: df.level,
        challengeLevels: usedLevels,
        bankSizeAtLevel: bankSize(domainName, df.level),
        totalBankSize: totalBankSize(domainName),
        count,
        generatedCount: created.length,
        dedupSkipped: duplicates.length,
      },
      reason: shifted
        ? `同档题面用尽，顺延难度档（${df.level} → ${usedLevels.join('/')}；仅影响本次题面，未计入难度升降；boundary-probe 驱动的挑战生成）`
        : 'boundary-probe 驱动的挑战生成',
    });
    await publishEvent('curriculum.challenge-created', {
      domain: domainName,
      level: df.level,
      challengeIds: created.map((c) => c.id),
    });

    return {
      skipped: false,
      domain: domainName,
      level: df.level,
      challengeLevels: usedLevels,
      levelShifted: shifted,
      generated: created.map((c) => ({
        id: c.id, domain: c.domain, level: c.level, status: c.status,
        prompt: c.prompt, passCriteria: c.passCriteria, sessionId: c.sessionId,
      })),
      duplicates,
    };
  }

  // ── Service: nextChallenge（§4.5：出队/分发，不自动执行）────────────────
  async function nextChallenge(args = {}) {
    const ct = await table('challenges');
    const all = [...ct.entries()].map(([, v]) => v);
    let pool = all.filter((c) => c.status === 'open');
    if (args.domain) {
      pool = pool.filter((c) => c.domain === args.domain);
    }
    if (pool.length === 0) {
      return { skipped: true, reason: '无 open 挑战（可先 probe + generate）' };
    }
    pool.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const pick = pool[0];
    const updated = { ...pick, status: 'in_progress', updatedAt: nowIso() };
    await ct.put(updated.id, updated);
    await audit({
      actor: 'agent',
      action: 'challenge_next',
      targetType: 'challenge',
      targetId: pick.id,
      details: { domain: pick.domain, level: pick.level },
      reason: '挑战出队（agent 领取）',
    });
    return {
      skipped: false,
      challenge: {
        id: pick.id,
        domain: pick.domain,
        level: pick.level,
        prompt: pick.prompt,
        passCriteria: pick.passCriteria,
        sessionId: pick.sessionId,   // D1：执行请使用该 sessionId（curriculum- 前缀）
        verifySpec: pick.verifySpec, // 只读展示，判定由系统执行（C1）
      },
    };
  }

  // ── Service: submit（§4.4 判定 + §4.9 回写）─────────────────────────────
  async function submit(args = {}) {
    const c = effectiveConfig();
    const { challengeId, evidence } = args;
    if (!challengeId) throw new Error('submit: challengeId is required');
    if (!evidence || typeof evidence !== 'object') {
      throw new Error('submit: evidence is required（C3：无证据不记 pass）');
    }

    const ct = await table('challenges');
    const hit = [...ct.entries()].find(([, v]) => v.id === challengeId);
    if (!hit) throw new Error(`submit: challenge "${challengeId}" 不存在`);
    const challenge = hit[1];

    const verdict = judge(challenge, evidence, { requireEvidence: c.require_evidence !== false });

    // ── 防复读检测（提案 10d2d87f）──────────────────────────────────────
    // 只对 pass 判定；fail 本来就不计能力成功，无需复读检测。
    // 历史 pass 从 attempts 表 join challenges 表组装（不新增存储，提案要求）。
    // 存量 attempt 无 replay 字段视为非复读（default null），历史含义零改变。
    let replay = {
      isReplay: false, kind: null, reasons: [], fingerprint: null, signals: null, matchedAttemptId: null,
    };
    if (verdict.result === 'pass' && c.replay_detection !== false) {
      const atTable = await table('attempts');
      const chTable = await table('challenges');
      const chById = new Map([...chTable.entries()].map(([, v]) => [v.id, v]));
      const priorPasses = [...atTable.entries()]
        .map(([, v]) => v)
        .filter((a) => a.result === 'pass' && a.id !== undefined)
        .map((a) => {
          const ch = chById.get(a.challengeId) ?? {};
          return {
            id: a.id,
            challengeId: a.challengeId,
            domain: a.domain ?? ch.domain,
            level: a.level ?? ch.level,
            prompt: ch.prompt ?? null,
            evidence: a.evidence,
            verifiedAt: a.verifiedAt,
          };
        });
      replay = detectReplay({
        challenge,
        evidence: verdict.evidence,
        priorPasses,
        spec: challenge.verifySpec,
        config: {
          fingerprintEnabled: c.replay_fingerprint !== false,
          promptDedupEnabled: c.replay_prompt_dedup !== false,
        },
      });

      // ── 方案 3：LLM 语义判据（选项 2 拍板默认启用，明知违反纲领 §9.5）────
      // 只在确定性护栏未命中时对 pass 补判「换说法复读」；已命中则跳过省调用。
      // LLM 不可用 / 超时 / 异常一律降级（judgeReplayWithLlm 永不抛），
      // 保持确定性结论，绝不阻塞 submit。
      if (!replay.isReplay && c.replay_llm !== false && priorPasses.length > 0) {
        const llm = await judgeReplayWithLlm(ctx, {
          challenge,
          evidence: verdict.evidence,
          priorPasses,
          config: {
            enabled: true,
            timeoutMs: c.replay_llm_timeout_ms,
            minConfidence: c.replay_llm_min_confidence,
          },
        });
        replay.llm = llm;
        if (llm.isReplay) {
          replay.isReplay = true;
          replay.kind = 'llm-equivalent';
          replay.matchedAttemptId = llm.matchedAttemptId;
          replay.reasons.push(
            `LLM 判语义等价（置信度 ${llm.confidence}）：${llm.rationale || '换说法复读'}`,
          );
        }
      }
    }

    // 落 attempts（C2：selfAssessment 剥离为 notes；C3：evidence 原样留档）
    const at = await table('attempts');
    const attempt = packAttempt({
      challengeId,
      domain: challenge.domain,
      templateType: challenge.templateType,
      level: challenge.level,
      result: verdict.result,
      evidence: verdict.evidence,
      selfAssessment: verdict.notes,
      reason: verdict.reason,
      verifiedAt: nowIso(),
      // 失效标记（提案 409d571f）：result 仍是 fail（事实），但判定基础设施
      // 故障时 invalidated=true，下游 self-model 必须排除，不计能力不足。
      // verdict.invalidation 由证据结构体检给出；外部调用方无法经 submit 参数伪造。
      invalidated: typeof verdict.invalidation === 'string' && verdict.invalidation.length > 0,
      invalidationReason: verdict.invalidation ?? '',
      // 复读标记：result 仍是 pass（事实），但 replay.isReplay=true 表示不计能力成功
      replay: replay.isReplay || replay.llm ? {
        isReplay: replay.isReplay,
        kind: replay.kind,
        reasons: replay.reasons,
        fingerprint: replay.fingerprint,
        llm: replay.llm ? {
          called: replay.llm.called,
          ok: replay.llm.ok,
          isReplay: replay.llm.isReplay,
          confidence: replay.llm.confidence,
          rationale: replay.llm.rationale,
          reason: replay.llm.reason,
        } : null,
      } : null,
    });
    await at.put(attempt.id, attempt);
    const aw = checkLimit('attempts', at.size);
    if (aw) console.warn(`[${name}] ${aw._warn}`);

    // 更新挑战状态
    const updatedChallenge = {
      ...challenge,
      status: verdict.result === 'pass' ? 'passed' : 'failed',
      attemptCount: (challenge.attemptCount ?? 0) + 1,
      updatedAt: nowIso(),
    };
    await ct.put(updatedChallenge.id, updatedChallenge);

    // 难度调节（§4.6）——复读 pass 不计入能力成功数（提案 10d2d87f）：
    // counted=false 既不进滚动窗口也不推进 consecutivePass，难度状态保持原样。
    const df = await readDifficulty(challenge.domain);
    // 失效 attempt 同样不计入难度窗口：尺子坏了的 fail 不该把难度档位打下去
    //（与 replay 不计成功对称，提案 409d571f）。
    const recorded = recordVerdict(df, {
      result: verdict.result,
      at: attempt.verifiedAt,
      counted: !replay.isReplay && !attempt.invalidated,
    }, {
      windowDays: c.difficulty_window_days,
    });
    const adjusted = adjustDifficulty(recorded, {
      minSamples: c.difficulty_min_samples,
      passFloor: c.pass_floor,
      passCeiling: c.pass_ceiling,
      forcePromoteStreak: c.force_promote_streak,
      forceDemoteStreak: c.force_demote_streak,
    });
    // ⛔ 复读只写回原档位（2026-11-29 修正）：counted=false 时 recordVerdict 保留原 level，
    //    但 adjustDifficulty 仍会按既有 streak 算出 force-promote ⇒ 无条件展开 adjusted
    //    会让复读题把档位推上去，与「复读不计成功」自相矛盾（实测 D2 题复读后 level 被改写）。
    const nextDifficulty = replay.isReplay
      ? { ...recorded, lastAdjustedAt: nowIso() }
      : { ...recorded, ...adjusted, lastAdjustedAt: nowIso() };
    await writeDifficulty(nextDifficulty);

    // 事件（§4.8）
    await publishEvent('curriculum.challenge-verdicted', {
      challengeId, domain: challenge.domain, result: verdict.result, reason: verdict.reason,
      replay: replay.isReplay, replayKind: replay.kind,
      invalidated: attempt.invalidated, invalidationReason: attempt.invalidationReason,
    });
    // 复读不计成功 ⇒ 难度状态没动 ⇒ 不发 difficulty-adjusted（避免谎报升档）
    if (adjusted.action !== 'keep' && !replay.isReplay) {
      await publishEvent('curriculum.difficulty-adjusted', {
        domain: challenge.domain,
        from: challenge.level,
        to: adjusted.level,
        action: adjusted.action,
      });
    }

    // §4.9 self-model 回写：只提供证据，由 self-model 决定是否更新 capability。
    // ⛔ 复读 pass 不回写成功信号（提案 10d2d87f）——否则 capability.recentSuccess
    //    仍会被复读灌水，与难度侧不计成功自相矛盾。fail 照常回写失败信号。
    // ⛔ 失效 attempt 不回写任何信号（提案 409d571f）——判定基础设施坏了的 fail
    //    不是能力不足；若这里回写，self-model 的 evidence 补充路径会把它重新计入，
    //    抵消 pull 侧的排除。result 事实仍由 attempt 表留档，只是不喂给能力判定。
    if (c.self_model_writeback !== false && !attempt.invalidated
        && !(verdict.result === 'pass' && replay.isReplay)) {
      const sm = getSelfModel();
      if (sm && typeof sm.update === 'function') {
        try {
          await sm.update({
            trigger: verdict.result === 'pass' ? 'task-completed' : 'task-failed',
            evidence: {
              domain: challenge.domain,
              source: 'agint-curriculum',
              challengeId,
              templateType: challenge.templateType,
              level: challenge.level,
              result: verdict.result,
              verifiedAt: attempt.verifiedAt,
              notes: verdict.notes ?? undefined,
            },
          });
        } catch { /* 回写失败不影响判定（软依赖） */ }
      }
    }

    await audit({
      actor: 'agent',
      action: replay.isReplay ? 'challenge_verdicted_replay' : 'challenge_verdicted',
      targetType: 'challenge',
      targetId: challengeId,
      details: {
        domain: challenge.domain, result: verdict.result, level: challenge.level,
        replay: replay.isReplay,
        replayKind: replay.kind,
        replayReasons: replay.reasons,
        invalidated: attempt.invalidated,
        invalidationReason: attempt.invalidationReason,
        replayLlm: replay.llm ? {
          called: replay.llm.called, ok: replay.llm.ok, isReplay: replay.llm.isReplay,
          confidence: replay.llm.confidence, reason: replay.llm.reason,
        } : null,
        countedForSuccess: !replay.isReplay,
      },
      reason: replay.isReplay
        ? `${verdict.reason}；复读不计能力成功：${replay.reasons.join('；')}`
        : verdict.reason,
    });

    return {
      challengeId,
      result: verdict.result,
      reason: replay.isReplay
        ? `${verdict.reason}（复读，不计能力成功：${replay.reasons.join('；')}）`
        : verdict.reason,
      notes: verdict.notes,
      domain: challenge.domain,
      levelBefore: challenge.level,
      levelAfter: nextDifficulty.level,
      difficultyAction: replay.isReplay ? 'keep' : adjusted.action,
      windowStats: adjusted.windowStats,
      // 防复读可观测面（提案 10d2d87f）：调用方/面板据此识别「pass 但不计成功」
      replay: replay.isReplay,
      replayKind: replay.kind,
      countedForSuccess: !replay.isReplay,
      // 失效可观测面（提案 409d571f）：调用方/面板据此识别「fail 但非能力不足」
      invalidated: attempt.invalidated,
      invalidationReason: attempt.invalidationReason,
      replayLlm: replay.llm ? {
        called: replay.llm.called, ok: replay.llm.ok, isReplay: replay.llm.isReplay,
        confidence: replay.llm.confidence, reason: replay.llm.reason,
      } : null,
    };
  }

  // ── Service: list（B-8 curriculum_list 的支撑）─────────────────────────
  async function list(filter = {}) {
    const t = await table('challenges');
    let list = [...t.entries()].map(([, v]) => v);
    if (filter.status) list = list.filter((c) => c.status === filter.status);
    if (filter.domain) list = list.filter((c) => c.domain === filter.domain);
    list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    if (filter.limit) list = list.slice(0, filter.limit);
    return list;
  }

  // ── Service: listAttempts（2026-10-21 补，供 self-model pull 近期成绩）──
  // 为什么需要这个只读出口：capability_map 的能力判定要看到「近期练过什么、结果如何」。
  // 此前 self-model 只能被动等 curriculum 调 update({evidence}) 推过来，而 evidence
  // 不落库 ⇒ 别的触发器（如 dream）一跑就把该域重算成 UNCERTAIN，读数振荡。
  // 有了这个出口，self-model 每次聚合都自己来读，稳定且与触发者无关。
  // ⛔ 只读：不写 attempts、不改 difficulty、不触发判定（判定权仍在本插件）。
  async function listAttempts(filter = {}) {
    const t = await table('attempts');
    let rows = [...t.entries()].map(([, v]) => v);
    if (filter.domain) rows = rows.filter((a) => a.domain === filter.domain);
    if (filter.result) rows = rows.filter((a) => a.result === filter.result);
    // 按完成时刻升序（与 list() 的 createdAt 口径一致）
    rows.sort((a, b) => String(a.verifiedAt ?? '').localeCompare(String(b.verifiedAt ?? '')));
    if (Number.isInteger(filter.limit) && filter.limit > 0) rows = rows.slice(-filter.limit);
    return rows;
  }

  // ── Service: stats ─────────────────────────────────────────────────────
  async function stats() {
    const [ct, at, dt, al] = await Promise.all([
      table('challenges'), table('attempts'), table('difficulty_state'), table('audit_log'),
    ]);
    const challenges = [...ct.entries()].map(([, v]) => v);
    const attempts = [...at.entries()].map(([, v]) => v);
    const difficulties = [...dt.entries()].map(([, v]) => v);

    const byStatus = challenges.reduce((m, c) => ({ ...m, [c.status]: (m[c.status] ?? 0) + 1 }), {});
    const byResult = attempts.reduce((m, a) => ({ ...m, [a.result]: (m[a.result] ?? 0) + 1 }), {});
    const byDomain = {};
    for (const d of difficulties) {
      const total = d.windowResults?.length ?? 0;
      const passed = d.windowResults?.filter((r) => r.result === 'pass').length ?? 0;
      byDomain[d.domain] = {
        level: d.level,
        windowSamples: total,
        windowRate: total > 0 ? Number((passed / total).toFixed(3)) : null,
        cannotCandidate: d.cannotCandidate === true,
        lastGeneratedAt: d.lastGeneratedAt,
      };
    }

    return {
      challenges: {
        total: challenges.length,
        byStatus,
        open: challenges.filter((c) => c.status === 'open').length,
        inProgress: challenges.filter((c) => c.status === 'in_progress').length,
      },
      attempts: {
        total: attempts.length,
        byResult,
      },
      domains: byDomain,
      limits: LIMITS,
      paused,
      lastProbeAt,
      config: {
        stale_reverify_days: effectiveConfig().stale_reverify_days,
        generation_batch_limit: effectiveConfig().generation_batch_limit,
        challenge_cooldown_hours: effectiveConfig().challenge_cooldown_hours,
        dedup_window_days: effectiveConfig().dedup_window_days,
        graduate_deprioritize: effectiveConfig().graduate_deprioritize,
        difficulty_window_days: effectiveConfig().difficulty_window_days,
        difficulty_min_samples: effectiveConfig().difficulty_min_samples,
        pass_floor: effectiveConfig().pass_floor,
        pass_ceiling: effectiveConfig().pass_ceiling,
        self_model_writeback: effectiveConfig().self_model_writeback,
        weekly_cron: effectiveConfig().weekly_cron,
      },
      sprint: '14-自主课程仓库实现（不挂载 prod）',
    };
  }

  // ── Service: difficulty ────────────────────────────────────────────────
  async function difficulty({ domain: domainName } = {}) {
    if (!domainName) {
      const t = await table('difficulty_state');
      return [...t.entries()].map(([, v]) => v)
        .sort((a, b) => String(a.domain).localeCompare(String(b.domain)));
    }
    return readDifficulty(domainName);
  }

  function pause(actor = 'human') {
    paused = true;
    return audit({ actor, action: 'paused', targetType: 'difficulty_state', targetId: '*', details: {} })
      .then(() => ({ ok: true, paused: true }));
  }

  function resume(actor = 'human') {
    paused = false;
    return audit({ actor, action: 'resumed', targetType: 'difficulty_state', targetId: '*', details: {} })
      .then(() => ({ ok: true, paused: false }));
  }

  const configApi = (patch) => {
    if (patch == null) return { ...effectiveConfig(), paused, overrides: Object.fromEntries(runtimeOverrides) };
    const allowed = new Set(RUNTIME_CONFIG_KEYS);
    for (const [k, v] of Object.entries(patch)) {
      if (!allowed.has(k) || v === undefined) continue;
      runtimeOverrides.set(k, v);
    }
    return { ...effectiveConfig(), paused, overrides: Object.fromEntries(runtimeOverrides) };
  };

  ctx.provide('agint.curriculum', {
    probe,
    generate,
    nextChallenge,
    submit,
    list,
    listAttempts,
    stats,
    difficulty,
    pause,
    resume,
    config: configApi,
    // W3：目标对齐观测面（只读）。派生值不落盘，与 v0.24.0「派生值不落盘」同口径。
    goalAlignment: goalAlignmentState,
  });
}

export { ConfigSchema, apply, inject, name };
