/**
 * agint-evolve: pure report logic (no I/O, no service access).
 *
 * findingsFromSnapshot() turns a live data snapshot into a list of
 * auto-detected issues (stale cron jobs, wiki broken links / contradictions /
 * orphans, rule redundancy, memory bloat or low confidence, declining
 * metrics). buildReport() renders the weekly review markdown with the data
 * snapshot table, findings, proposal section, and the routing rules (教训→
 * memory / 方法→准则 / 知识→wiki) — the 复盘闭环 Phase 1 (挖掘) + Phase 2
 * (归类) skeleton. Phase 3 (提案) happens in the model via evolve_propose.
 */

const DAY_MS = 86400_000;

/**
 * 距今天数（向下取整）。解析不出来返回 `null` —— ⛔ 不返回 0：
 * 「不知道多久」与「刚刚」在报告里长得一样，但一个该催、一个不该催。
 *
 * @param {string} iso
 * @param {number} nowMs
 * @returns {number|null}
 */
function daysSince(iso, nowMs) {
  const t = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(t) || !Number.isFinite(nowMs)) return null;
  return Math.floor((nowMs - t) / DAY_MS);
}

/** One finding: level ok|info|warn, machine key, human message. */
export function findingsFromSnapshot(snapshot) {
  const out = [];
  const s = snapshot ?? {};
  // 「多久没动」类判据统一用快照时刻当 now：报告是**某一时刻**的切片，
  // 用 Date.now() 会让同一份快照在不同时间渲染出不同结论。
  const nowMs = Date.parse(String(s.collectedAt ?? ''));
  const thresholds = s.thresholds ?? {};

  // ---- cron: blind spots (the 21-day blind-spot accident guard) ----
  const cron = s.cron;
  if (cron && Array.isArray(cron.issues) && cron.issues.length > 0) {
    for (const issue of cron.issues) {
      out.push({ level: 'warn', key: 'cron.stale', message: `定时任务失效：${issue.id}（${issue.reason ?? '未知原因'}）` });
    }
  }
  // 2026-11-08（提案 cdf41d63）：久未活动是独立维度。只报**过期通道没覆盖**的那些 ——
  // 跑过的 job 若久未活动必然也已过期（idle > 2P ⇒ > 1.5P），重复报只是噪音；
  // 真正的新增信号是「从没跑过」的 job（过期通道对它们用固定 7 天窗口兜底，看不见）。
  const inactive = Array.isArray(cron?.staleInactive) ? cron.staleInactive : [];
  const overdueIds = new Set((Array.isArray(cron?.issues) ? cron.issues : []).map((i) => i?.id));
  for (const issue of inactive) {
    if (overdueIds.has(issue?.id)) continue;
    out.push({ level: 'warn', key: 'cron.staleInactive', message: `定时任务久未活动：${issue.id}（${issue.reason ?? '未知原因'}）` });
  }

  // ---- wiki: knowledge health ----
  const wiki = s.wiki;
  if (wiki) {
    const broken = Array.isArray(wiki.brokenLinks) ? wiki.brokenLinks.length : 0;
    const contrad = Array.isArray(wiki.contradictions) ? wiki.contradictions.length : 0;
    const orphans = Array.isArray(wiki.orphans) ? wiki.orphans.length : 0;
    if (broken > 0) out.push({ level: 'warn', key: 'wiki.brokenLinks', message: `Wiki 有 ${broken} 个失效引用（断链）` });
    if (contrad > 0) out.push({ level: 'warn', key: 'wiki.contradictions', message: `Wiki 有 ${contrad} 个矛盾标记（⚠️）` });
    if (orphans > 0) out.push({ level: 'info', key: 'wiki.orphans', message: `Wiki 有 ${orphans} 个孤岛条目（未被引用，考虑合并或归档）` });
  }

  // ---- rules: adherence + redundancy ----
  const rules = s.rules;
  if (rules) {
    const totals = rules.totals ?? {};
    const hits = totals.hits ?? 0;
    const blocked = (totals.denies ?? 0) + (totals.asks ?? 0);
    if (Array.isArray(rules.lintIssues) && rules.lintIssues.length > 0) {
      out.push({ level: 'warn', key: 'rules.lint', message: `规则表有 ${rules.lintIssues.length} 个冗余/失效项（重复或非法 pattern）` });
    }
    if (hits > 0 && blocked > 0) {
      out.push({ level: 'info', key: 'rules.blocked', message: `门禁拦截/询问 ${blocked}/${hits} 次（遵守率 ${Math.round(((hits - blocked) / hits) * 100)}%）` });
    } else if (hits === 0) {
      out.push({ level: 'info', key: 'rules.noActivity', message: '本期无门禁活动（hits=0）——规则可能形同虚设，或本期没有危险操作' });
    }
  }

  // ---- memory: scale + confidence ----
  const memory = s.memory;
  if (memory) {
    if ((memory.total ?? 0) > 50) {
      out.push({ level: 'info', key: 'memory.bloat', message: `记忆 ${memory.total} 条——超过 50 条阈值，建议运行 memory_forget_scan` });
    }
    if (typeof memory.avgConfidence === 'number' && memory.avgConfidence < 0.4) {
      out.push({ level: 'warn', key: 'memory.confidence', message: `记忆平均置信度 ${memory.avgConfidence} < 0.4——大量低置信度条目，考虑清理或降级` });
    }
  }

  // ---- input gateway: external signals + security (v0.7.2) ----
  const ig = s.inputGateway;
  if (ig) {
    const channels = Array.isArray(ig.channels) ? ig.channels : [];
    for (const ch of channels) {
      const emitted = ch.counters?.signalsEmitted ?? 0;
      const fetched = ch.counters?.fetchCount ?? 0;
      if (fetched >= 2 && emitted === 0 && ch.enabled) {
        out.push({
          level: 'info',
          key: 'gateway.silent.' + ch.channelId,
          message: '输入网关 ' + ch.channelId + ' 已采集 ' + fetched + ' 次但从未产出信号——上游链可能空转（如 diagnosis 无聚类 / curriculum 无待练域）',
        });
      }
    }
    // 采集滞留（2026-12-02）：五条线停摆 23 天却「指标全绿 —— 只是没数据」那次事故的
    // 复盘结论是：**没有数据**与**没有问题**必须能被分开看见。
    // ⛔ 本判据故意做得粗（固定天数阈值 + 从未采集 + 报错），精判据在
    //   `input-gateway-watchdog`（按各通道设计周期算 5 倍 + 6h 宽限）。
    //   这里只负责「让周报也看得见」，不替代看门狗 —— 两处判据不一致时以看门狗为准。
    const staleDays = thresholds.ingestStaleDays ?? 7;
    const stale = [];
    for (const ch of channels) {
      if (ch.enabled === false) continue;
      const fetched = Number(ch.counters?.fetchCount ?? 0);
      if (fetched === 0) {
        stale.push({ id: ch.channelId, why: '已启用但从未采集（fetchCount=0）' });
        continue;
      }
      const lag = daysSince(ch.lastFetchAt, nowMs);
      if (lag !== null && lag >= staleDays) {
        stale.push({ id: ch.channelId, why: `上次采集在 ${lag} 天前（阈值 ${staleDays} 天）` });
        continue;
      }
      if (ch.lastError) stale.push({ id: ch.channelId, why: `最近报错：${String(ch.lastError).slice(0, 80)}` });
    }
    if (stale.length > 0) {
      out.push({
        level: 'warn',
        key: 'ingest.stale',
        message: `采集通道滞留 ${stale.length} 条：${stale.map((x) => x.id).join(' / ')} —— 停摆不会报错，只会「没有新数据」`,
        detail: { facts: stale },
      });
    }
    const sec = ig.security;
    if (sec && typeof sec.ruleCount === 'number' && sec.ruleCount > 0) {
      const flagged = channels.reduce((acc, c) => acc + (c.counters?.securityFlagged ?? 0), 0);
      const dropped = channels.reduce((acc, c) => acc + (c.counters?.securityDropped ?? 0), 0);
      if (flagged > 0 || dropped > 0) {
        out.push({
          level: 'warn',
          key: 'gateway.security',
          message: '外部信号 prompt injection 命中 ' + flagged + ' 条 / 丢弃 ' + dropped + ' 条（安全门禁 action=' + (sec.action ?? '-') + '）',
        });
      }
    }
  }

  // ---- metrics trends (when a metrics summary exists) ----
  const metrics = s.metrics;
  if (metrics && Array.isArray(metrics.metrics)) {
    for (const m of metrics.metrics) {
      if (typeof m.delta === 'number' && m.delta > 0) {
        // Positive delta on count metrics = deterioration; on adherencePct it is improvement.
        const worsening = m.key !== 'rules.adherencePct';
        if (worsening) {
          out.push({ level: 'warn', key: `trend.${m.key}`, message: `指标 ${m.key} 较上次恶化 +${m.delta}（当前 ${m.value}）` });
        }
      }
    }
  }

  // ---- eval 存量 FAIL 归因（A4 / 路线图 1.4）----
  // ⛔ 这里只报「有没有归因盲区」和「有没有真缺陷」，不报「fail 数减少」
  //   （fail 数变化是 driver 口径问题，误报会让人以为产品在变好）。
  const ev = s.evalFailAttribution;
  if (ev) {
    const unattr = ev.byCategory?.NOT_ATTRIBUTED ?? 0;
    if (unattr > 0) {
      out.push({
        level: 'warn',
        key: 'eval.fail.unattributed',
        message: `eval 存量 ${ev.total} 条 FAIL 里有 ${unattr} 条未归因 —— 归因盲区会让修法选错（改场景 vs 改代码）`,
      });
    }
    const defects = ev.byCategory?.REAL_DEFECT ?? 0;
    if (defects > 0) {
      out.push({
        level: 'warn',
        key: 'eval.fail.realDefect',
        message: `eval 有 ${defects} 条 REAL_DEFECT —— 被测代码不满足场景契约，须改产品代码并过门禁`,
      });
    }
    if (typeof ev.coverageMin === 'number' && typeof ev.coverage === 'number' && ev.coverage < ev.coverageMin) {
      out.push({
        level: 'warn',
        key: 'eval.fail.coverage',
        message: `eval FAIL 归因覆盖率 ${(ev.coverage * 100).toFixed(1)}% < 阈值 ${(ev.coverageMin * 100).toFixed(0)}%`,
      });
    }
  }

  // ---- 测试：长期红的归属（2026-12-02，A2 的产物是本条的输入源）----
  // 判据是「红了多久 + 有没有人认领」，**不是**「红了几条」：
  // 新坏的东西由 `bin/run-tests.mjs` 的门禁当场拦（新增红即 exit 1），周报只负责
  // 那种「红了很久、既没人修也没人标」的静默欠账 —— 这正是路线图里
  // 「不允许无主红测试常驻」那条待办要落地的形式。
  // ⛔ 负控制（disposition=expected）跳过：它红是正确状态，催它等于教人改松判据。
  const kr = s.knownRed;
  const krStaleDays = thresholds.knownRedStaleDays ?? 14;
  if (kr && Array.isArray(kr.entries)) {
    const facts = [];
    for (const e of kr.entries) {
      if (e.disposition === 'expected') continue;
      const unowned = !e.disposition || e.disposition === 'unclassified' || !String(e.reason ?? '').trim();
      const ageDays = daysSince(e.since, nowMs);
      // since 缺失 ⇒ 按「不知道多久」处理，算作待办：不知道比知道更该被看一眼。
      const overdued = ageDays === null || ageDays >= krStaleDays;
      // 已认领的 env 类不催：它在别的机器上是绿的，催只会教人删判断。
      if (e.disposition === 'env' && !unowned) continue;
      if (!unowned && !overdued) continue;
      facts.push({
        file: e.file,
        test: e.test,
        disposition: e.disposition ?? 'unclassified',
        since: e.since ?? null,
        owner: e.owner ?? '',
        ageDays,
      });
    }
    if (facts.length > 0) {
      const unownedCount = facts.filter((f) => f.disposition === 'unclassified').length;
      const maxAge = Math.max(...facts.map((f) => f.ageDays ?? 0));
      out.push({
        level: 'warn',
        key: 'tests.knownRed',
        message: `已知红测试 ${facts.length} 条超期未处置（最长 ${maxAge} 天${unownedCount ? `，其中 ${unownedCount} 条无主` : ''}）—— 红了不修也不标，等于长期噪音`,
        detail: { facts },
      });
    }
  } else if (s.knownRedUnresolved) {
    // 三态诚实：没采到不等于「0 条红」。部署位常解析不到仓库的 test/ 目录。
    const why = s.knownRedReason === 'path'
      ? '`knownRedPath` 未解析（插件不在仓库布局内）'
      : s.knownRedReason === 'parse'
        ? '基线文件存在但解析失败'
        : '基线文件不存在（还没跑过 `bin/run-tests.mjs --update-baseline`）';
    out.push({
      level: 'info',
      key: 'tests.knownRed.noSource',
      message: `红测试清单未采到：${why} —— 这不等于「没有红测试」`,
    });
  }

  if (out.length === 0) out.push({ level: 'ok', key: 'all.healthy', message: '未发现明显问题' });
  return out;
}
/** Row of the snapshot table: [域, 值描述]. */
function snapshotRow(key, value) {
  return `| ${key} | ${value} |`;
}

function renderSnapshotTable(s) {
  const rows = [];
  if (s.memory) {
    const m = s.memory;
    const byType = m.byType ?? {};
    rows.push(snapshotRow('记忆', `${m.total ?? 0} 条（教训 ${byType.lesson ?? 0} / 决策 ${byType.decision ?? 0} / 偏好 ${byType.preference ?? 0} / 规律 ${byType.pattern ?? 0}），平均置信度 ${m.avgConfidence ?? '-'}`));
  }
  if (s.wiki) {
    const w = s.wiki;
    rows.push(snapshotRow('Wiki', `${w.checked ?? 0} 个文件；断链 ${(w.brokenLinks ?? []).length} / 矛盾 ${(w.contradictions ?? []).length} / 孤岛 ${(w.orphans ?? []).length}`));
  }
  if (s.cron) {
    const c = s.cron;
    rows.push(snapshotRow('Cron', `${(c.jobs ?? []).length} 个任务；失效 ${(c.issues ?? []).length}`));
  }
  if (s.rules) {
    const r = s.rules;
    const totals = r.totals ?? {};
    const hits = totals.hits ?? 0;
    const blocked = (totals.denies ?? 0) + (totals.asks ?? 0);
    rows.push(snapshotRow('规则门禁', `命中 ${hits} 次，拦截/询问 ${blocked} 次${hits > 0 ? `，遵守率 ${Math.round(((hits - blocked) / hits) * 100)}%` : ''}；冗余/失效 ${(r.lintIssues ?? []).length}`));
  }
  if (s.metrics) {
    rows.push(snapshotRow('指标', `${s.metrics.count ?? 0} 项已采集（用 metrics_summary 看明细）`));
    // Sprint 12 / A10 — 周复盘模板新增两行：eventBus 死信率 + sync 订阅数
    const mList = Array.isArray(s.metrics.metrics) ? s.metrics.metrics : [];
    const sync = mList.find((m) => m.key === 'eventBus.syncSubscriptions');
    const dlRate = mList.find((m) => m.key === 'eventBus.deadletterRate');
    if (sync && sync.value !== undefined) {
      rows.push(snapshotRow('Event Bus sync 订阅数', `${sync.value} 个（上限 3）`));
    }
    if (dlRate && dlRate.value !== undefined) {
      let meta = '';
      try { const p = JSON.parse(dlRate.meta || '{}'); meta = `（死信 ${p.deadletterCount ?? 0} / 发布 ${p.publishedCount ?? 0}）`; } catch { /* ignore */ }
      rows.push(snapshotRow('Event Bus 死信率', `${dlRate.value}%${meta}`));
    }
  }
  if (s.sessions) {
    rows.push(snapshotRow('会话', s.sessions.count !== undefined ? `${s.sessions.count} 个历史会话` : '（sessionQuery 未接入）'));
  }
  // ── A4：eval 存量 FAIL 归因（固定章节的数据行）────────────────────
  // ⛔ 三态诚实：没采到 ≠ 0 个 fail。缺席时整行不印，不印「0 个」。
  if (s.evalFailAttribution) {
    const e = s.evalFailAttribution;
    const cov = e.coverage === null || e.coverage === undefined
      ? 'N/A'
      : `${(e.coverage * 100).toFixed(1)}%`;
    rows.push(snapshotRow(
      'eval 存量 FAIL 归因',
      `${e.total} 条 FAIL，已归因 ${e.attributed} 条（覆盖率 ${cov}）`
      + `；ASSERT_DRIFT ${e.byCategory?.ASSERT_DRIFT ?? 0} / HARNESS_GAP ${e.byCategory?.HARNESS_GAP ?? 0}`
      + ` / REAL_DEFECT ${e.byCategory?.REAL_DEFECT ?? 0} / NOT_ATTRIBUTED ${e.byCategory?.NOT_ATTRIBUTED ?? 0}`,
    ));
  }
  if (s.inputGateway) {
    const ig = s.inputGateway;
    const chs = Array.isArray(ig.channels) ? ig.channels : [];
    const emitted = chs.reduce((acc, c) => acc + (c.counters?.signalsEmitted ?? 0), 0);
    const flagged = chs.reduce((acc, c) => acc + (c.counters?.securityFlagged ?? 0), 0);
    const sec = ig.security ?? {};
    rows.push(snapshotRow('外部信号', chs.length + ' 个 Channel，累计产出 ' + emitted + ' 条信号；security 命中 ' + flagged + ' 条（action=' + (sec.action ?? '-') + '，' + (sec.ruleCount ?? 0) + ' 条规则）'));
  }
  if (s.knownRed) {
    const n = Array.isArray(s.knownRed.entries) ? s.knownRed.entries.length : 0;
    rows.push(snapshotRow('测试', `${n} 条已登记的已知红${s.knownRed.updatedAt ? `（基线更新于 ${s.knownRed.updatedAt.slice(0, 10)}）` : ''}`));
  }
  if (rows.length === 0) rows.push(snapshotRow('数据源', '全部不可用——检查 host 服务是否已挂载'));
  return rows.join('\n');
}

/**
 * 渲染 eval 存量 FAIL 归因固定章节（A4）。
 *
 * ⛔ 三态诚实（K 纪律）：
 *   - 数据源缺席 ⇒ 印「本周未采到」，**不印「0 个 FAIL」**
 *     （「没查」与「没有」在报告里长得一样，但含义相反）
 *   - 采到了 0 个 FAIL ⇒ 明说「0 个 FAIL（driver 全绿）」并提示「无内容可归因」
 *   - 归因盲区 / REAL_DEFECT 明写出来，不藏在总数里
 *
 * @param {string[]} lines
 * @param {object|null|undefined} e snapshot.evalFailAttribution
 */
export function renderEvalFailAttribution(lines, e, opts = {}) {
  if (!e) {
    // ⛔ 2026-10-04：区分「路径没解析出来」与「没采到数据」。
    //   部署位（~/.dsh/.agint-bundle/plugins/…）的祖先目录里没有 eval/ ⇒ 自动探测
    //   解析不出仓库根。这时报「未采到」会把运维引去查归因脚本，而真因是路径没解析出来。
    if (opts.pathUnresolved) {
      lines.push('- ⛔ **归因路径未解析**：本插件不在仓库布局内，向上找不到含 `eval/` 的目录。');
      lines.push('  这**不是**「0 个 FAIL」，也**不是**「本周没跑归因」—— 是插件根本没拿到产物路径。');
      lines.push('  修法二选一：');
      lines.push('  1. 在 `cordis.patch.yml` 的 `agint-evolve` 行显式给 `evalAttributionPath`（指向仓库的 `eval/attribution/fail-attribution.json`）；');
      lines.push('  2. 把 `eval/attribution/fail-attribution.json` 放到部署位可解析到的位置。');
      lines.push('  改完需重启宿主（boot 期配置）。');
      return;
    }
    lines.push('- 本周未采到 eval 归因数据（`agint-evolve` 未读到 `evalFailAttribution` 快照项）。');
    lines.push('  ⛔ 这不等于「0 个 FAIL」—— 没采到与没有，两回事。');
    lines.push('  补齐方式：让 `bin/attribute-eval-fails.mjs` 出 JSON，接进 `dataSnapshot()`。');
    return;
  }

  // ⛔ parseError 必须在任何 `?? 0` 之前短路。
  //   否则「产物坏了」会被 `total ?? 0` 吞成「0 个 FAIL」——
  //   那正是本节存在的理由要防的那类静默降级（K：空数据≠0）。
  if (e.parseError) {
    lines.push(`- ⛔ 归因产物解析失败：\`${e.parseError}\``);
    lines.push('  本章数据**不可信**，不许按 0 个 FAIL 读。请重跑 `bin/attribute-eval-fails.mjs --json` 后重试。');
    return;
  }

  const total = e.total ?? 0;
  const attributed = e.attributed ?? 0;
  const cov = typeof e.coverage === 'number' ? `${(e.coverage * 100).toFixed(1)}%` : 'N/A';
  const covMin = typeof e.coverageMin === 'number' ? `${(e.coverageMin * 100).toFixed(0)}%` : '未设阈值';
  // 2026-10-20：覆盖率分母已排除负控制。必须显式印出来，
  // 否则读者看到 total 与 attributed 对不上会以为算错了，或以为数字突然变好。
  const denominator = typeof e.denominator === 'number' ? e.denominator : total;
  const expectedRed = typeof e.expectedRed === 'number' ? e.expectedRed : null;
  lines.push(`- FAIL **${total}** 条，已归因 **${attributed}** 条，覆盖率 **${cov}**（阈值 ${covMin}）`
    + (expectedRed === null || expectedRed === 0
      ? ''
      : `　·　分母 **${denominator}** 条（已排除负控制 ${expectedRed} 条）`));

  if (total === 0) {
    lines.push('  - driver 本轮 0 个 FAIL ⇒ **无内容可归因**。这与「没跑」不同，driver 口径见 §一。');
    return;
  }

  if (e.parseError) {
    lines.push(`> ⛔ 归因产物解析失败：\`${e.parseError}\` ⇒ 本章数据不可信，请重跑 \`bin/attribute-eval-fails.mjs --json\`。`);
    return;
  }
  const cat = e.byCategory ?? {};
  lines.push('');
  lines.push('| 根因类 | 条数 | 该改什么 |');
  lines.push('|---|---|---|');
  lines.push(`| ASSERT_DRIFT（断言漂移） | ${cat.ASSERT_DRIFT ?? 0} | 改场景期望 |`);
  lines.push(`| HARNESS_GAP（评估基建缺口） | ${cat.HARNESS_GAP ?? 0} | 改 driver mock/派发 |`);
  lines.push(`| REAL_DEFECT（真产品缺陷） | ${cat.REAL_DEFECT ?? 0} | 改产品代码 + 过门禁 |`);
  lines.push(`| EXPECTED_RED（负控制，FAIL 是正确状态） | ${cat.EXPECTED_RED ?? 0} | ⛔ 不要修；变绿才是问题 |`);
  lines.push(`| NOT_ATTRIBUTED（未归因） | ${cat.NOT_ATTRIBUTED ?? 0} | 人工取证 |`);
  lines.push('');
  if ((cat.EXPECTED_RED ?? 0) > 0) {
    lines.push(`> ℹ️ **${cat.EXPECTED_RED} 条负控制** —— 故意构造为变红的夹具，其 FAIL 证明 ask/advisory 的 deny 守门有效。`
      + '它们**不计入覆盖率分母**（2026-10-20 口径）。⛔ 与旧报告对比时会看到覆盖率变大，那是口径变化。');
  }
  if ((cat.NOT_ATTRIBUTED ?? 0) > 0) {
    lines.push(`> ⚠️ **${cat.NOT_ATTRIBUTED} 条未归因** —— 归因盲区。错类会把修法引到反方向（改场景 vs 改代码），不许猜。`);
  }
  if ((cat.REAL_DEFECT ?? 0) > 0) {
    lines.push(`> ⚠️ **${cat.REAL_DEFECT} 条 REAL_DEFECT** —— 被测代码不满足场景契约，这是产品缺陷，须过门禁 + 实测。`);
  }
  if (Array.isArray(e.unattributedUnitIds) && e.unattributedUnitIds.length > 0) {
    lines.push(`> 未归因单元：${e.unattributedUnitIds.map((x) => '`' + x + '`').join(' · ')}`);
  }
  lines.push('> ⛔ 本章**不许**为了让 driver 全绿而放宽判据 —— 下一次真回归会被一起放过。');
  lines.push('> 完整证据链见 `docs/operations/eval-fail-attribution-<日期>.md`（由 `bin/attribute-eval-fails.mjs` 生成）。');
}

/**
 * Render the weekly review markdown.
 * @param {{date: string, snapshot: object, findings: Array, notes?: string}} input
 * @returns {string} markdown
 */
/**
 * 二·C 美之三问归因样本（提案 a85ef850；老板 2026-10-09 拍板「先建标注采集，再标定」）。
 *
 * 这一节存在的唯一理由：神谕层的 7 个判尺常量（4 阈值 + 权重/ε）**至今无回测依据**
 * —— 代码注释里写的是经验估算，不是标定。想把它们从「拍的」变成「测的」，就得先有
 * 成对样本：机器判的最丑维 ↔ 人工认定的最丑维。
 *
 * ⛔ 三态诚实（measure-before-quota §四）：
 *   - 服务缺席 / 采集失败 → 明写「未挂载或不可用」，**不印 0 条**；
 *   - 采到 0 条 → 印「0 条」，这是事实；
 *   - 采到 N 条但 humanVerdict 全为 null → 印「N 条待标注」，**不是**「N 条吻合」。
 *     null 是「还没标」，不是「标了没差异」——把它读成 0 会让下游以为对照已通过。
 */
export function renderOracleCalibration(lines, data) {
  if (!data) {
    lines.push('- 神谕层未挂载或不可用（agint.aestheticOracle 未提供 calibrationSamples）——');
    lines.push('  本节缺席**不是**「本周无归因样本」，本周期无法为权重标定积累对照。');
    return;
  }
  const samples = Array.isArray(data.samples) ? data.samples : [];
  const meta = [
    data.formulaVersion ? `公式 ${data.formulaVersion}` : null,
    data.scaleHash ? `判尺指纹 ${data.scaleHash}` : null,
    data.baseline?.method ? `基线口径 ${data.baseline.method}` : null,
  ].filter(Boolean).join('｜');

  if (samples.length === 0) {
    lines.push('- 本周期采到 **0 条**归因样本（神谕层服务在，但窗口内无 ok 广播）。');
    if (meta) lines.push(`  - ${meta}`);
    lines.push('- ⚠ 0 条样本是「没数据」，不是「没有问题」——本周期对权重标定无贡献。');
    return;
  }

  const byMachine = new Map();
  let annotated = 0;
  let matched = 0;
  for (const s of samples) {
    const key = s.machineWorst ?? '（无扣分维）';
    if (!byMachine.has(key)) byMachine.set(key, { n: 0, humanNull: 0 });
    const slot = byMachine.get(key);
    slot.n += 1;
    if (s.humanVerdict === null || s.humanVerdict === undefined) slot.humanNull += 1;
    else {
      annotated += 1;
      if (s.humanVerdict === s.machineWorst) matched += 1;
    }
  }

  lines.push(`- 本周期采到 **${samples.length} 条**机器侧归因样本${meta ? `（${meta}）` : ''}。`);
  lines.push('');
  lines.push('| 机器判的最丑维（Q2） | 样本数 | 其中待人工标注 |');
  lines.push('|---|---|---|');
  for (const [key, v] of [...byMachine.entries()].sort((a, b) => b[1].n - a[1].n)) {
    lines.push(`| ${key} | ${v.n} | ${v.humanNull} |`);
  }
  lines.push('');
  if (annotated === 0) {
    lines.push(`> ⚠ **${samples.length}/${samples.length} 条尚未人工标注**（humanVerdict = null = 还没标，不是「标了没差异」）。`);
    lines.push('> 权重标定的拟合样本量要求 8-12 周；在此之前**不得**改动 `scoring.js` 的 THRESHOLDS / DIM_WEIGHTS。');
  } else {
    const rate = Math.round((matched / annotated) * 100);
    lines.push(`> 已标注 ${annotated}/${samples.length} 条，其中机器与人工归因一致 ${matched} 条（${rate}%）。`);
    lines.push(`> 未标注 ${samples.length - annotated} 条——**分母是已标注数**，未标注的既不算吻合也不算不一致。`);
  }
  lines.push('');
  lines.push('> 人工标注口径（回填到 oracle 的 broadcasts 行或本节下方表格的 humanVerdict 列）：');
  lines.push('> `noise | confidence | redundancy | bloat | none | null`；`none` = 人工认定四维均无问题；');
  lines.push('> 取「本周期**实际动手处理**的最丑维度」，不是「读数上看起来最糟的」。');
}

/**
 * 渲染「长期红测试」章节（2026-12-02，A2 产物的人读面）。
 *
 * ⛔ 三态诚实（与 A4 归因章同一纪律）：
 *   - 清单没采到（路径没解析 / 文件不存在 / 文件坏了）⇒ 明写原因，**不印「0 条红」**
 *   - 采到但 0 条 ⇒ 印「0 条」，这是事实
 *   - 采到 N 条 ⇒ 按归属分桶印出来，无主的单列
 *
 * @param {string[]} lines
 * @param {object|null|undefined} kr snapshot.knownRed
 * @param {{reason?: string}} [opts]
 */
export function renderKnownRed(lines, kr, opts = {}) {
  if (!kr) {
    const why = opts.reason === 'path'
      ? '`knownRedPath` 未解析（插件不在仓库布局内）'
      : opts.reason === 'parse'
        ? '基线文件存在但解析失败'
        : '基线文件不存在（还没跑过 `bin/run-tests.mjs --update-baseline`）';
    lines.push(`- 红测试清单**未采到**：${why}。`);
    lines.push('  ⛔ 这不等于「0 条红测试」—— 没采到与没有，两回事。补齐方式见 `bin/run-tests.mjs`。');
    return;
  }
  const entries = Array.isArray(kr.entries) ? kr.entries : [];
  if (entries.length === 0) {
    lines.push('- **0 条红测试**（`test/known-red.json` 为空，全仓绿）。');
    return;
  }
  const by = { fix: 0, 'known-red': 0, env: 0, expected: 0, unclassified: 0 };
  for (const e of entries) by[e.disposition in by ? e.disposition : 'unclassified'] += 1;
  lines.push(`- 基线登记 **${entries.length}** 条红：要修 ${by.fix} / 已知缺陷 ${by['known-red']} / 环境 ${by.env}`
    + ` / 负控制 ${by.expected}${by.unclassified ? ` / **无主 ${by.unclassified}**` : ''}。`);
  lines.push('');
  lines.push('| 文件 | 用例 | 归属 | since | owner |');
  lines.push('|---|---|---|---|---|');
  for (const e of entries.slice(0, 25)) {
    lines.push(`| ${e.file} | ${String(e.test).slice(0, 42)} | ${e.disposition ?? 'unclassified'} | ${e.since ?? '-'} | ${e.owner || '-'} |`);
  }
  if (entries.length > 25) lines.push(`| … | 其余 ${entries.length - 25} 条见 \`test/known-red.json\` | | | |`);
  if (by.unclassified > 0) {
    lines.push('');
    lines.push('> ⚠ **有无主红**：无主 = 既没人修也没人标。路线图「不允许无主红测试常驻」说的就是这个状态，'
      + '`bin/run-tests.mjs` 会因此判红（退出码 1）。');
  }
}

/**
 * 渲染「自动提案」章节。写的是**这一轮实际发生了什么**（建了几条 / 跳过几条及原因），
 * 不是「计划做什么」—— 计划写进报告、动作失败，是最难查的一类假绿。
 */
export function renderAutoPropose(lines, auto) {
  if (!auto || auto.enabled === false) {
    lines.push('- 自动提案**未启用**（`autoPropose.enabled=false`）—— 本轮 findings 只进报告，不进提案池。');
    return;
  }
  const created = Array.isArray(auto.created) ? auto.created : [];
  const planned = Array.isArray(auto.planned) ? auto.planned : [];
  const skipped = Array.isArray(auto.skipped) ? auto.skipped : [];
  if (auto.dryRun) {
    lines.push(`- **dry-run**：本轮应提 ${planned.length} 条，未落库。`);
    for (const p of planned) lines.push(`  - [${p.key}] ${p.title}`);
    for (const s of skipped) lines.push(`  - 跳过 [${s.key}]：${s.reason}`);
    return;
  }
  lines.push(`- 本轮新建 **${created.length}** 条，跳过 **${skipped.length}** 条。`);
  for (const c of created) lines.push(`  - ✅ [${c.key}] ${c.title}（id=${String(c.id).slice(0, 8)}，status=proposed）`);
  for (const s of skipped) lines.push(`  - ⏭ [${s.key}] ${s.reason}`);
  if (created.length === 0 && planned.length === 0) {
    lines.push('  - ℹ️ 没有可成案的 finding（白名单内的探针都没触发）。这**不是**「系统健康」，');
    lines.push('    只是「这一轮没有需要成案的东西」—— 健康与否看上面「二、自动发现」。');
  }
}

export function buildReport({ date, snapshot, findings, notes, auto }) {
  const d = String(date ?? new Date().toISOString().slice(0, 10));
  const collectedAt = snapshot?.collectedAt ? String(snapshot.collectedAt) : new Date().toISOString();
  const lines = [];
  lines.push(`# 智进周复盘 ${d}`);
  lines.push('');
  lines.push(`> 自动生成于 ${collectedAt}｜数据源：agint-memory / agint-wiki / agint-cron / agint-rules / agint-metrics / agint-input-gateway`);
  lines.push('');
  lines.push('## 一、数据快照');
  lines.push('');
  lines.push('| 域 | 关键值 |');
  lines.push('|---|---|');
  lines.push(renderSnapshotTable(snapshot ?? {}));
  lines.push('');
  lines.push('## 二、自动发现');
  lines.push('');
  if (findings.length === 0) {
    lines.push('- 未发现明显问题');
  } else {
    for (const f of findings) {
      const icon = f.level === 'warn' ? '⚠️' : f.level === 'info' ? 'ℹ️' : '✅';
      lines.push(`- ${icon} [${f.key}] ${f.message}`);
    }
  }
  lines.push('');
  lines.push('## 二·B、eval 存量 FAIL 归因（A4 固定章节）');
  lines.push('');
  renderEvalFailAttribution(lines, snapshot?.evalFailAttribution, {
    pathUnresolved: snapshot?.evalFailAttributionUnresolved === true,
  });
  lines.push('');
  lines.push('## 二·C、美之三问归因样本（权重真标定的采集面）');
  lines.push('');
  renderOracleCalibration(lines, snapshot?.oracleCalibration);
  lines.push('');
  lines.push('## 二·A、外部信号与多源输入');
  lines.push('');
  const ig = snapshot?.inputGateway;
  if (ig && Array.isArray(ig.channels) && ig.channels.length > 0) {
    lines.push('| Channel | 类型 | 状态 | 采集 | 产出 | 过滤 | security |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const ch of ig.channels) {
      const c = ch.counters ?? {};
      lines.push('| ' + ch.channelId + ' | ' + ch.channelType + ' | ' + (ch.enabled ? '开' : '关') + ' | ' + (c.fetchCount ?? 0) + ' | ' + (c.signalsEmitted ?? 0) + ' | ' + (c.signalsFiltered ?? 0) + '（去重 ' + (c.signalsDeduplicated ?? 0) + '） | 命中 ' + (c.securityFlagged ?? 0) + ' / 丢 ' + (c.securityDropped ?? 0) + ' |');
    }
    const sec = ig.security ?? {};
    lines.push('');
    lines.push('> 门禁 action=' + (sec.action ?? '-') + '，规则 ' + (sec.ruleCount ?? 0) + ' 条，检查范围 ' + (Array.isArray(sec.checkedTypes) ? sec.checkedTypes.join(' / ') : '-') + '；命中信号附 security 元数据供下游复核。');
  } else {
    lines.push('- 输入网关未挂载或不可用（agint-input-gateway 未提供 getStatus）。');
  }
  lines.push('');
  lines.push('## 二·D、长期红测试（归属清单）');
  lines.push('');
  renderKnownRed(lines, snapshot?.knownRed, { reason: snapshot?.knownRedReason });
  lines.push('');
  lines.push('## 二·E、自动提案（findings → 提案池）');
  lines.push('');
  renderAutoPropose(lines, auto);
  lines.push('');
  lines.push('## 三、改进提案');
  lines.push('');
  lines.push('> 用 evolve_propose 在此追加提案（category: rule / skill / doc / preset / service / plugin / other），' +
    '状态用 evolve_set_status 跟踪（proposed → approved / rejected / wontfix → applied）。' +
    '注意 approved 与 applied 分工：approved = 人工批准等执行，applied = 已落地。');
  lines.push('');
  if (notes && String(notes).trim() !== '') {
    lines.push('## 四、备注');
    lines.push('');
    lines.push(String(notes).trim());
    lines.push('');
  }
  lines.push('## 五、哲学对齐检查');
  lines.push('');
  lines.push('> v0.2 起强制：每个复盘报告必须有本节（AGENTS.md 边界 + 路线图 §哲学锚点护栏硬要求）。详见 `docs/evolution-philosophy-checkpoints.md` 第四章。');
  lines.push('');
  lines.push('逐条对照哲学锚点（简洁 / 安全 / 真实 / 靠谱 / 主动）：');
  lines.push('- **简洁**：本期是否新增了同义工具 / 重复规则 / 冗余文档？');
  lines.push('- **安全**：本期落地的写工具是否走 D-QAF + ask 门禁？有无越权数据读取？');
  lines.push('- **真实**：本期复盘结论是否带文件:行号引用？数值与快照表一致？');
  lines.push('- **靠谱**：本期 owner 关闭的 ticket / 提案是否真有 commit + test 通过？');
  lines.push('- **主动**：本期是否发现 ≥1 个潜在隐患并自动起 proposal？');
  lines.push('');
  lines.push('收口结论（填一行）：本期哲学对齐度 = ⭕全过 / ⚠️N 项偏离（详述）。');
  lines.push('');
  lines.push('## 路由规范（复盘产出去向）');
  lines.push('');
  lines.push('- 教训（不可再做）→ agint-memory，type=lesson，必须带 evidence');
  lines.push('- 决策（如何取舍）→ agint-memory，type=decision');
  lines.push('- 方法/准则（可复用流程）→ 准则段落（AGENTS/agent-instructions）');
  lines.push('- 知识（领域事实）→ agint-wiki');
  lines.push('- 未采集指标（谄媚率/任务步数中位数）→ 需 session 日志挖掘，留待 evolve Phase 1 扩展');
  lines.push('');
  return lines.join('\n');
}
