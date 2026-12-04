#!/usr/bin/env node
/**
 * agents-rule-audit.mjs — 规则文件体检器的 **CLI 入口**
 *
 * ⛔ 判定逻辑不在这里。2026-12-05 起唯一实现在
 *    `plugins/agint-cron/lib/agents-rule-audit.js`，本文件只做参数解析 + 打印。
 *
 * 为什么搬家：同一件事有两份实现必然漂移，而 cron job 无法 spawn 仓库脚本
 * （部署位 `.agint-bundle` 里没有 bin/ 目录，只有 plugin 自己的 lib/）。
 * 所以逻辑必须住在插件里，CLI 反过来 import 插件 —— 方向不能反。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node bin/agents-rule-audit.mjs                    # 人读报告；有 block 则 exit 1
 *   node bin/agents-rule-audit.mjs --json             # 结构化
 *   node bin/agents-rule-audit.mjs --evolve-plan      # addFailure 实参数组
 *   node bin/agents-rule-audit.mjs --strict           # warn 也算失败
 *   node bin/agents-rule-audit.mjs --memory           # 追加记忆证据核对
 *   node bin/agents-rule-audit.mjs --file presets/agint/skills/x/SKILL.md
 *   node bin/agents-rule-audit.mjs --out report.json  # 落盘
 *
 * 退出码：0 = 无 block（warn/info 允许）；1 = 有 block（或 --strict 下有 warn）；
 *        2 = 用法/内部错误。
 *
 * 自动路径见 job `agents-rule-audit`（daily 12:00，AGENTS.md §复盘 附近有记录）。
 */

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 具名重导出：既有测试（test/agents-rule-audit.test.mjs）与本脚本共用一份实现
export { auditRules, extractRules, extractTokens, runAgentsRuleAudit, summarizeAudit } from '../plugins/agint-cron/lib/agents-rule-audit.js';

import { auditRules, DEFAULT_RULE_FILE } from '../plugins/agint-cron/lib/agents-rule-audit.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const o = { json: false, evolvePlan: false, strict: false, memory: false, out: null, file: null, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--evolve-plan') o.evolvePlan = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--memory') o.memory = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--out') o.out = argv[++i] ?? null;
    else if (a === '--file') o.file = argv[++i] ?? null;
    else if (a === '--help' || a === '-h') o.help = true;
    else o.unknown = a;
  }
  return o;
}

function renderHuman(rep) {
  const lines = [];
  lines.push(`规则体检：${rep.file}`);
  lines.push(`规则 ${rep.stats.rules} 条 / token ${rep.stats.tokens} 个 — block ${rep.stats.findings.block} · warn ${rep.stats.findings.warn} · info ${rep.stats.findings.info}`);
  lines.push(`真源：cron ${rep.stats.sources.cronJobs} 个 id / 技能 ${rep.stats.sources.skills} 个 / 服务根 ${rep.stats.sources.serviceRoots} 个`);
  if (rep.findings.length === 0) {
    lines.push('', '未发现问题。');
    return lines.join('\n');
  }
  for (const sev of ['block', 'warn', 'info']) {
    const group = rep.findings.filter((f) => f.severity === sev);
    if (group.length === 0) continue;
    lines.push('', `── ${sev} (${group.length}) ──`);
    for (const f of group) {
      lines.push(`[${f.check}] ${rep.file}:${f.line}  \`${f.target}\``);
      lines.push(`  ${f.message}`);
      lines.push(`  · ${f.evidence}`);
    }
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node bin/agents-rule-audit.mjs [--json|--evolve-plan] [--memory] [--strict] [--out FILE] [--file PATH]');
    process.exit(0);
  }
  if (args.unknown) {
    console.error(`未知参数：${args.unknown}（--help 查看用法）`);
    process.exit(2);
  }

  const rep = auditRules({ repoRoot: REPO_ROOT, file: args.file ?? DEFAULT_RULE_FILE, memory: args.memory });
  if (!rep.ok) {
    console.error(rep.error);
    process.exit(2);
  }

  if (args.evolvePlan) {
    // 只输出 addFailure 实参：schema 由 agint.evolution-memory/lib/schema.js 定
    const plan = rep.findings
      .filter((f) => f.severity !== 'info')
      .slice(0, 5)
      .map((f) => f.evolve);
    console.log(JSON.stringify(plan, null, 2));
  } else if (args.json) {
    console.log(JSON.stringify(rep, null, 2));
  } else if (!args.quiet) {
    console.log(renderHuman(rep));
  }

  if (args.out) {
    writeFileSync(resolve(args.out), `${JSON.stringify(rep, null, 2)}\n`, 'utf8');
    if (!args.quiet) console.error(`报告已写入 ${resolve(args.out)}`);
  }

  const fail = rep.stats.findings.block > 0 || (args.strict && rep.stats.findings.warn > 0);
  process.exit(fail ? 1 : 0);
}
