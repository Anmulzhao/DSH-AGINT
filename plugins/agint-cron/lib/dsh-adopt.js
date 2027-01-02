/**
 * 宿主升级自动承接（2027-01-02）—— dsh-adopt-watch 的本体。
 *
 * 为什么要有它：dsh-surface-watch（07:15）只会报「宿主换版本待承接」，
 * 但那个信号没人收（needsTakeover 全仓只有写入处，warn 进不了外部出口）。
 * 于是「发现升级 → 走承接」这一步还是靠人想起。本模块把承接做成机械动作：
 *
 *   探（dsh-surface --json）→ 宿主版本变了就跑 bin/adopt-dsh.mjs --record-surface
 *   （解包/逐文件 sha256 校验/切 5 条解析链/重录能力面/跑 6 项门禁）
 *   → 复探回到 exit 0 → 发事件 agint.dshAdopt.ran。
 *
 * 边界（不做的事）：
 *   - 不重启宿主：只许老板双击启动（AGENTS.md 铁律 13）。结果里标 needsRestart，
 *     运行实例仍是旧 kernel，要人重启后才生效。
 *   - 门禁红（真兼容破坏，例如 dsh 删了 AGINT 依赖的 API）不硬修：抛错并带
 *     adopt 输出尾巴，交给人/会话改代码。
 *   - 宿主版本一致（含只是能力面漂移）不承接：那是另一类事，抛给 dsh-surface-watch。
 */

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ADOPT_TOPIC = 'agint.dshAdopt.ran';
export const PROBE_TIMEOUT_MS = 180_000;
export const ADOPT_TIMEOUT_MS = 20 * 60_000;

export function defaultDshHome(env = process.env) {
  return env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
}

/**
 * 异步起子进程（不阻塞宿主事件循环——解包两万文件要几分钟，spawnSync 会把整个宿主冻住）。
 * stdout 与 stderr 分开返回：dsh-surface --json 的 JSON 只走 stdout，结论文本走 stderr，
 * 合起来解析必炸（实测）。
 * @returns {Promise<{code: number, stdout: string, stderr: string, out: string, spawnError: string|null, timedOut: boolean}>}
 */
export function runNodeScript(script, args, { nodePath = process.execPath, cwd, env, timeout } = {}) {
  return new Promise((resolve) => {
    execFile(nodePath, [script, ...args], { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const so = String(stdout ?? '');
      const se = String(stderr ?? '');
      const out = `${so}${se}`;
      if (!err) { resolve({ code: 0, stdout: so, stderr: se, out, spawnError: null, timedOut: false }); return; }
      const numeric = typeof err.code === 'number';
      resolve({
        code: numeric ? err.code : 1,
        stdout: so,
        stderr: se,
        out,
        spawnError: numeric ? null : (err.code || err.message || 'spawn-failed'),
        timedOut: err.killed === true,
      });
    });
  });
}

const tailLines = (text, n = 12) => String(text ?? '').trimEnd().split('\n').slice(-n).join('\n');

async function probe({ repoRoot, env, nodePath }) {
  const r = await runNodeScript(join(repoRoot, 'bin', 'dsh-surface.mjs'), ['--json'], {
    nodePath, cwd: repoRoot, env, timeout: PROBE_TIMEOUT_MS,
  });
  if (r.spawnError) throw new Error(`dsh-adopt-watch: dsh-surface 起不来：${r.spawnError}`);
  let doc;
  try {
    doc = JSON.parse(r.stdout.trim());
  } catch {
    throw new Error(`dsh-adopt-watch: dsh-surface --json 输出不可解析：${tailLines(r.out, 3)}`);
  }
  return { exit: typeof doc.exit === 'number' ? doc.exit : r.code, doc };
}

/**
 * 探宿主 → 有换版本就承接 → 复探确认。失败抛错（让调度层记 failed，不静默）。
 */
export async function runDshAdopt({ repoRoot, env = process.env, nodePath = process.execPath, publish = null } = {}) {
  const home = defaultDshHome(env);
  const first = await probe({ repoRoot, env, nodePath });
  const hostVersion = first.doc?.host?.version ?? null;

  if (first.exit === 2 || first.doc?.queried === false) {
    return { skipped: 'no-host', exit: first.exit, hostVersion };
  }
  if (first.doc?.upgrade?.hostChanged !== true) {
    return {
      skipped: first.exit === 0 ? 'no-upgrade' : 'surface-only',
      exit: first.exit, hostVersion,
      upgrade: first.doc?.upgrade ?? null,
    };
  }

  const adopt = await runNodeScript(join(repoRoot, 'bin', 'adopt-dsh.mjs'), ['--record-surface', '--home', home], {
    nodePath, cwd: repoRoot, env, timeout: ADOPT_TIMEOUT_MS,
  });
  const ok = adopt.code === 0;

  if (typeof publish === 'function') {
    try {
      await publish({
        // 字面量直写：bin/verify-event-topics.mjs 只扫三种字面量形态，常量名扫不到
        topic: 'agint.dshAdopt.ran',
        version: 1,
        source: 'agint-cron',
        payload: {
          at: new Date().toISOString(),
          ok,
          exitCode: adopt.code,
          timedOut: adopt.timedOut,
          hostVersion,
          needsRestart: ok,
          outputTail: tailLines(adopt.out, 12),
        },
      });
    } catch { /* best-effort：发不出去不该掩盖承接结果 */ }
  }

  if (!ok) {
    throw new Error(
      `dsh-adopt-watch: 自动承接失败（adopt-dsh 退出码 ${adopt.code}${adopt.timedOut ? '，超时被杀' : ''}）\n` +
      `  宿主 ${hostVersion}；解析链可能已切到新 kernel 但门禁未过，需人看：\n${tailLines(adopt.out, 10)}`,
    );
  }

  // 复探：能力面基线已重录 ⇒ 应回到 exit 0；否则说「已承接」就是假绿
  const second = await probe({ repoRoot, env, nodePath });
  if (second.exit !== 0) {
    throw new Error(
      `dsh-adopt-watch: adopt-dsh 已成功但复探 dsh-surface 仍为 exit ${second.exit}` +
      `（${second.doc?.exitText ?? '未知'}）—— 承接不算完`,
    );
  }
  return {
    adopted: true,
    hostVersion,
    exitBefore: first.exit,
    exitAfter: second.exit,
    needsRestart: true,
    howToActivate: '重启宿主（只许老板双击）；判据：端口 pid 的 StartTime 晚于本次承接时间',
  };
}
