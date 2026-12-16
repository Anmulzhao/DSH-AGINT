/**
 * prop-watch job 的执行体：跑决策系统的 `prop_watch.py`。
 *
 * 为什么单独一个文件
 * ------------------
 * jobs.js 是 60KB 的定义文件，job 的动作逻辑不往里堆（与 agents-size-guard.js
 * 同一分层）。job 本体只做「取配置 → 调这里 → 抛错或返回」。
 *
 * 它做什么
 * --------
 * 决策系统的命题层要求「同一命题在证据截止时点变化后必须重算，并追加新日志行」
 * （17 号 7.6.4）。系统里原先**没有**任何入口在检测到新证据后触发重算 ——
 * 判定只能靠人在会话里手动调 crisis_prop。于是活命题的输出会停在入库那一刻，
 * 而世界里还在继续走（五粮液那条回购命题：2026-10 之后公司每月都发回购进展
 * 公告，命题的概率不会自己动）。
 *
 * `prop_watch.py` 补这一环：轮询已登记源 → 发现新公告 → 抽指标 → 写证据 →
 * 算状态评估 → 重判 → 追加 prop_results.csv 一行。本 job 只负责把它按时跑起来。
 *
 * 失败语义
 * --------
 * **失败必须抛错**，不能静默 return。理由与 agents-size-guard 同款：
 * 「能力不可用」与「实现有 bug」必须能分开 —— 静默 skip 会让这个 job 看起来
 * 在跑，实际一次都没跑过（K134）。抛错 ⇒ console.error 立即可见 +
 * cron_state.lastError 落盘 + cron_list 报 lastOk=false。
 *
 * 观测出口
 * --------
 * `return` 只把 lastResult 写成字符串 'ok'，不存结果内容；宿主进程外部读不到。
 * 想让「这轮为什么没产出」在外部可见，唯一出路是发事件（见 index.js 的
 * agint.eventBus.publish）。本模块返回结构化摘要，由 job 负责发事件。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

const DEFAULT_PYTHON = ['py', '-3.14']
const DEFAULT_TIMEOUT_MS = 300000
/** 脚本内的 SPEC_DIR 常量（prop_watch.py:60）。改名要同步改脚本。 */
const SPEC_DIR_NAME = 'prop_watch_specs'

/**
 * 跑一次 prop_watch.py。
 *
 * @param {object} cfg
 * @param {string} cfg.root        决策系统框架仓目录（引擎与参数表所在；脚本的 --root）
 * @param {string} cfg.script      prop_watch.py 的绝对路径
 * @param {string} cfg.contentRoot 内容区目录（命题台账 / watch spec / prop_specs 所在；脚本的 --content-root）
 * @param {string[]} [cfg.python] 命令数组
 * @param {number} [cfg.timeoutMs]
 * @returns {object} 解析后的摘要
 * @throws {Error} 未配置 / 脚本不存在 / 内容区不存在 / 超时 / 非零退出码 / 输出不是合法 JSON
 */
export function runPropWatch(cfg) {
  if (!cfg || !cfg.root || !cfg.script || !cfg.contentRoot) {
    throw new Error(
      'prop-watch: 未配置 agint-cron.config.propWatch —— ' +
        '在 profile 的 cordis.patch.yml 里给 agint-cron 加 config.propWatch{root,script,contentRoot,python}',
    )
  }
  const root = resolve(String(cfg.root))
  const script = isAbsolute(String(cfg.script)) ? String(cfg.script) : resolve(root, String(cfg.script))
  const contentRoot = resolve(String(cfg.contentRoot))
  if (!existsSync(script)) {
    throw new Error(`prop-watch: 脚本不存在 ${script}`)
  }
  if (!existsSync(root)) {
    throw new Error(`prop-watch: 决策系统根目录不存在 ${root}`)
  }
  if (!existsSync(contentRoot)) {
    throw new Error(`prop-watch: 内容区目录不存在 ${contentRoot}`)
  }
  // 脚本的 content_root_for(root, None) 直接把 --root 当内容区。漏传 --content-root 时
  // spec 目录落到框架仓下 ⇒ 扫 0 条、退出码 0 ⇒ 「跑成功了但一条没扫」的假绿。
  // 这里在 spawn 前先验 spec 目录，把路径错与「真没有命题」分开（K134 同款纪律）。
  const specDir = resolve(contentRoot, SPEC_DIR_NAME)
  if (!existsSync(specDir)) {
    throw new Error(`prop-watch: 内容区里没有 ${SPEC_DIR_NAME}/ 目录 ${specDir} —— contentRoot 配错`)
  }

  const python = Array.isArray(cfg.python) && cfg.python.length ? cfg.python : DEFAULT_PYTHON
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : DEFAULT_TIMEOUT_MS

  const r = spawnSync(
    python[0],
    [...python.slice(1), script, '--root', root, '--content-root', contentRoot],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    },
  )

  if (r.error) {
    if (r.error.code === 'ETIMEDOUT') {
      throw new Error(`prop-watch: 脚本超时（${timeoutMs}ms）${script}`)
    }
    throw new Error(`prop-watch: 启动 Python 失败（${python.join(' ')}）：${r.error.message}`)
  }
  if (r.status !== 0) {
    const detail = String(r.stderr || '').trim().slice(-1500)
    throw new Error(`prop-watch: 脚本退出码 ${r.status}：${detail || '无 stderr'}`)
  }

  const stdout = String(r.stdout || '').trim()
  if (!stdout) {
    throw new Error('prop-watch: 脚本没有输出任何内容')
  }
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch (err) {
    throw new Error(`prop-watch: 脚本输出不是合法 JSON：${err.message}｜原文尾部 ${stdout.slice(-300)}`)
  }
  return {
    summary: parsed,
    propsScanned: Number(parsed?.props_scanned ?? 0),
    propsUpdated: Number(parsed?.props_updated ?? 0),
    newItems: Number(parsed?.new_items ?? 0),
    newEvidence: Number(parsed?.new_evidence ?? 0),
    judgmentsAppended: Number(parsed?.judgments_appended ?? 0),
    stdoutRaw: stdout,
  }
}

/**
 * 测试接缝：job 通过这个持有者调用执行体。
 *
 * 为什么不能直接改导出的函数：ES module 的命名导出是**只读**的
 * （`TypeError: Cannot assign to read only property`）。把执行体挂在对象上，
 * 测试才能替换 `propWatchRunner.run`。
 */
export const propWatchRunner = { run: runPropWatch }

/** 给人看的一行摘要。 */
export function summarizePropWatch(result) {
  const s = result?.summary ?? {}
  const failed = (s.details ?? []).filter((d) => d && d.ok === false)
  return (
    `命题 ${result.propsScanned} 条 · 更新 ${result.propsUpdated} 条 · ` +
    `新公告 ${result.newItems} · 新证据 ${result.newEvidence} · ` +
    `新判定行 ${result.judgmentsAppended}` +
    (failed.length ? ` · 失败 ${failed.length} 条` : '')
  )
}
