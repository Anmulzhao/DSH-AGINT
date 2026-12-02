#!/usr/bin/env node
/**
 * check-event-trigger-config.mjs —— 「事件快路径开关不许再被静默收口掉」门禁
 * （2026-12-03，提案 268d0850 check-B）
 *
 * ## 它防的是什么（真事故，不是假设）
 *
 * 事件触发桥 2026-11-12 首次打开（commit 4d80e60），2026-11-18 的 v0.28.0
 * 「收口」把 `eventTrigger.enabled` 从 `cordis.patch.yml` 整段删掉了：
 *   代码还在、单测全绿、README 与 CHANGELOG 都还写着「已接线」——
 *   **只有配置丢了**。桥静默回到默认关，skills-change 的 deliveries 自
 *   2026-11-17T11:50 起只剩 agint-curator，策展事件快路径停了 16 天。
 * 当时的四道门禁没有一条会红：它们查结构、查接线、查 schema，**不查配置里的开关**。
 *
 * ## 判据（三条，全部机械可判）
 *
 *   C1 仓库根 `cordis.patch.yml` 的 agint-cron 行必须声明
 *      `config.eventTrigger.enabled: true`（真源；install.sh 用这份覆盖部署位）。
 *   C2 部署位 `$DSH_HOME/.agint-bundle/cordis.patch.yml` 若存在，必须同样声明。
 *      不存在 ⇒ 只打 WARN（本机没装 ≠ 配置丢，不能拿它判红）。
 *   C3 代码侧护栏必须还在：`plugins/agint-cron/lib/index.js` 同时含
 *      `ensureEventTriggerBridge` 与 `scheduleEventTriggerRetry`。
 *      这条只防「有人把重试删回一次性 attach」——真正的行为判据在
 *      `test/event-trigger-wiring.test.mjs`（bus 迟到 provide ⇒ 同进程内自动挂上）。
 *
 * ⛔ 想关掉事件快路径，必须**同时**改本脚本并写明理由（人拍板的动作要留痕）。
 *    「改个 yml 就悄悄关掉」正是这次事故的形状，本门禁的存在意义就是让它红。
 *
 * 用法：node bin/check-event-trigger-config.mjs [--json]
 * 退出码：0 = 全部满足；1 = 有违反；2 = 脚本自身/环境不满足（拒绝判绿）
 *
 * 零依赖：只用 node:fs / node:path / node:url（不需要 js-yaml —— 只认结构，不解析整份 YAML）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ROW_ID = 'agint-cron';

/**
 * 在一份 patch 文本里定位 agint-cron 行的 `eventTrigger.enabled`。
 *
 * 为什么不用 YAML 解析：本仓 patch 含自定义 `!!js` 标签，标准解析器会挂
 * （见 bin/check-patch-yaml.mjs 的事故记录）。这里只需要「某个缩进块下有没有
 * 这个键、值是不是 true」，行扫描足够且不会因无关的 `!!js` 报错。
 *
 * @returns {{found:boolean, rowLine:number|null, enabled:boolean|null, reason:string}}
 */
export function inspectPatchText(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const rowIdx = lines.findIndex((l) => new RegExp(`^\\s*-\\s*id:\\s*${ROW_ID}\\s*$`).test(l));
  if (rowIdx < 0) {
    return { found: false, rowLine: null, enabled: null, reason: `找不到 \`- id: ${ROW_ID}\` 行` };
  }
  const rowIndent = lines[rowIdx].match(/^\s*/)[0].length;
  let section = null;
  for (let i = rowIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= rowIndent && !line.trim().startsWith('#')) break; // 行结束
    const m = /^\s*eventTrigger:\s*(.*)$/.exec(line);
    if (m) {
      const inline = m[1].trim();
      if (inline) {
        // 支持 `eventTrigger: { enabled: true }`
        const on = /enabled\s*:\s*true/.test(inline);
        const off = /enabled\s*:\s*false/.test(inline);
        return {
          found: true, rowLine: rowIdx + 1,
          enabled: on ? true : (off ? false : null),
          reason: inline,
        };
      }
      section = indent;
      continue;
    }
    if (section !== null) {
      // 还在 eventTrigger 块内（缩进更深）才认 enabled
      if (indent <= section) {
        return { found: true, rowLine: rowIdx + 1, enabled: null, reason: 'eventTrigger 块内没有 enabled 键' };
      }
      const e = /^\s*enabled:\s*(true|false)\s*$/.exec(line);
      if (e) {
        return { found: true, rowLine: rowIdx + 1, enabled: e[1] === 'true', reason: `enabled: ${e[1]}` };
      }
    }
  }
  return {
    found: true,
    rowLine: rowIdx + 1,
    enabled: null,
    reason: section === null ? 'agint-cron 行没有 eventTrigger 块' : 'eventTrigger 块内没有 enabled 键',
  };
}

/** 代码侧护栏存在性（C3）。返回缺失的符号清单。 */
export function checkCodeGuard(repoRoot = REPO_ROOT) {
  const p = join(repoRoot, 'plugins', 'agint-cron', 'lib', 'index.js');
  let src;
  try {
    src = readFileSync(p, 'utf8');
  } catch (e) {
    return { ok: false, path: p, missing: ['<file>'], error: e?.message ?? String(e) };
  }
  const missing = ['ensureEventTriggerBridge', 'scheduleEventTriggerRetry'].filter((s) => !src.includes(s));
  return { ok: missing.length === 0, path: p, missing };
}

export function run({ repoRoot = REPO_ROOT, home = process.env.DSH_HOME, json = false } = {}) {
  const results = [];
  const checkFile = (label, file, required) => {
    if (!existsSync(file)) {
      results.push({
        label, file, status: required ? 'FAIL' : 'WARN',
        detail: required ? '文件不存在（真源必须在）' : '部署位文件不存在（本机未安装）',
      });
      return;
    }
    const r = inspectPatchText(readFileSync(file, 'utf8'));
    if (!r.found) {
      results.push({ label, file, status: 'FAIL', detail: r.reason });
    } else if (r.enabled === true) {
      results.push({ label, file, status: 'PASS', detail: `第 ${r.rowLine} 行 eventTrigger.enabled=true` });
    } else {
      results.push({
        label, file, status: 'FAIL',
        detail: `第 ${r.rowLine} 行：eventTrigger.enabled ${r.enabled === false ? '= false' : '缺失'}`
          + ' —— 事件快路径会静默退回关闭（2026-11-18 就是这样丢了 16 天）',
      });
    }
  };

  checkFile('repo', join(repoRoot, 'cordis.patch.yml'), true);
  if (home) checkFile('bundle', join(home, '.agint-bundle', 'cordis.patch.yml'), false);

  const guard = checkCodeGuard(repoRoot);
  results.push({
    label: 'code-guard', file: guard.path,
    status: guard.ok ? 'PASS' : 'FAIL',
    detail: guard.ok
      ? 'ensureEventTriggerBridge + scheduleEventTriggerRetry 都在'
      : `缺：${guard.missing.join('、')}${guard.error ? ` (${guard.error})` : ''}`,
  });

  const failed = results.filter((r) => r.status === 'FAIL');
  const out = {
    ok: failed.length === 0,
    checkedAt: new Date().toISOString(),
    results,
    failed: failed.length,
  };
  if (json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    for (const r of results) {
      const icon = r.status === 'PASS' ? '✓' : (r.status === 'WARN' ? '⚠' : '✗');
      console.log(`${icon} [${r.status}] [${r.label}] ${r.file}`);
      console.log(`    ${r.detail}`);
    }
    console.log(out.ok
      ? '\nPASS —— 事件快路径开关与代码护栏都在位'
      : `\nFAIL —— ${failed.length} 项不满足：别让「配置丢」再静默发生一次`);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const out = run({ json: process.argv.includes('--json') });
    process.exitCode = out.ok ? 0 : 1;
  } catch (e) {
    console.error(`[check-event-trigger-config] 脚本自身出错：${e?.message ?? e}`);
    process.exitCode = 2;
  }
}
