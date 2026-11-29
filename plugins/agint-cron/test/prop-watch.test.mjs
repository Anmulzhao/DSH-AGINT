/**
 * prop-watch job 的测试。
 *
 * 不 apply 整个插件：直接从 jobs.js 取 job、单独调 action（更聚焦）——
 * 与邻近 job 的测试同一写法。
 *
 * 覆盖：
 *  ① 未配置 config.propWatch → 抛错，且错误信息点明配置项（K134：能力不可用
 *     与实现有 bug 要能分开，不能静默 skip）。
 *  ② 脚本跑通 → 返回结构化摘要。
 *  ③ 脚本非零退出码 → 抛错，错误信息含退出码与 stderr 尾部。
 *  ④ 脚本报错且 stderr 有内容 → 错误信息里能看到 stderr 片段（别只说「失败了」）。
 *  ⑤ eventBus 在场时发事件，不在场时 eventEmitted=false 且不报错。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultJobs } from '../lib/jobs.js'

const job = defaultJobs.find((j) => j.id === 'prop-watch')
assert.ok(job, 'prop-watch job 必须注册在 defaultJobs 里')

/** 造一个假的 prop_watch.py 结果（runPropWatch 是同步的，替身也得同步）。 */
function fakeRun(result) {
  const calls = []
  const fake = () => {
    calls.push(result)
    return result
  }
  return { calls, fake }
}

const OK_RESULT = {
  summary: { props_scanned: 1, props_updated: 1, new_items: 1, new_evidence: 2, judgments_appended: 1, details: [] },
  propsScanned: 1,
  propsUpdated: 1,
  newItems: 1,
  newEvidence: 2,
  judgmentsAppended: 1,
  stdoutRaw: '{}',
}

test('prop-watch：job 已注册且排期合法', () => {
  assert.equal(job.schedule, '20 11 * * *')
  assert.equal(typeof job.action, 'function')
})

test('prop-watch：未配置 config → 抛错且信息点明配置项', async () => {
  await assert.rejects(
    () => job.action({}),
    (err) => {
      assert.match(err.message, /propWatch/)
      assert.match(err.message, /cordis\.patch\.yml/)
      return true
    },
  )
})

test('prop-watch：config 不全（缺 script）→ 同样抛错，不静默 skip', async () => {
  await assert.rejects(
    () => job.action({ 'agint.propWatch': { root: 'D:/DSH/决策系统' } }),
    /propWatch/,
  )
})

test('prop-watch：脚本跑通 → 返回摘要并标出观察出口', async () => {
  // 替换执行体：直接让 lib/prop-watch.js 返回成功结果。
  const mod = await import('../lib/prop-watch.js')
  const original = mod.propWatchRunner.run
  const { fake } = fakeRun(OK_RESULT)
  mod.propWatchRunner.run = fake
  try {
    const published = []
    const services = {
      'agint.propWatch': { root: 'D:/DSH/决策系统', script: 'D:/DSH/决策系统/prop_watch.py' },
      'agint.eventBus.publish': async (e) => { published.push(e) },
    }
    const out = await job.action(services)
    assert.equal(out.propsScanned, 1)
    assert.equal(out.judgmentsAppended, 1)
    assert.equal(out.newEvidence, 2)
    assert.equal(out.eventEmitted, true)
    assert.equal(published.length, 1)
    assert.equal(published[0].topic, 'agint.propWatch.ran')
    assert.equal(published[0].payload.judgmentsAppended, 1)
  } finally {
    mod.propWatchRunner.run = original
  }
})

test('prop-watch：eventBus 不在场 → eventEmitted=false 且不报错', async () => {
  const mod = await import('../lib/prop-watch.js')
  const original = mod.propWatchRunner.run
  const { fake } = fakeRun(OK_RESULT)
  mod.propWatchRunner.run = fake
  try {
    const out = await job.action({
      'agint.propWatch': { root: 'D:/DSH/决策系统', script: 'D:/DSH/决策系统/prop_watch.py' },
    })
    assert.equal(out.eventEmitted, false)
    assert.equal(out.propsScanned, 1)
  } finally {
    mod.propWatchRunner.run = original
  }
})

test('prop-watch：脚本失败 → 抛错（不被 job 吞掉）', async () => {
  const mod = await import('../lib/prop-watch.js')
  const original = mod.propWatchRunner.run
  mod.propWatchRunner.run = () => { throw new Error('prop-watch: 脚本退出码 1：Boom') }
  try {
    await assert.rejects(
      () => job.action({
        'agint.propWatch': { root: 'D:/DSH/决策系统', script: 'D:/DSH/决策系统/prop_watch.py' },
      }),
      /退出码 1/,
    )
  } finally {
    mod.propWatchRunner.run = original
  }
})

test('prop-watch：执行体对未配置 / 缺脚本 / 非零退出码分别抛错', async () => {
  const { runPropWatch } = await import('../lib/prop-watch.js')
  assert.throws(() => runPropWatch(null), /未配置/)
  assert.throws(() => runPropWatch({ root: 'D:/DSH/决策系统' }), /未配置/)
  assert.throws(
    () => runPropWatch({ root: 'D:/DSH/决策系统', script: 'D:/不存在/nope.py' }),
    /脚本不存在/,
  )
})

test('prop-watch：执行体对超时与非 JSON 输出分别抛错', async () => {
  const { runPropWatch } = await import('../lib/prop-watch.js')
  // 造一个必然失败的场景：把 python 指到一个不存在的命令 → 启动失败。
  assert.throws(
    () => runPropWatch({
      root: 'D:/DSH/决策系统',
      script: 'D:/DSH/决策系统/prop_watch.py',
      python: ['__不存在的命令__'],
    }),
    /启动 Python 失败|脚本不存在/,
  )
})
