/**
 * check-tool-schemas 的判据测试。
 *
 * 由来：2026-12-13 上下文瘦身把 cron_event_trigger_status 整块注释掉后，门禁仍把
 * 注释里的 `oneOf` 报成 invalid（1 invalid）。根因 = `schema: {` 的**起点**没看
 * 注释状态（原实现只在括号配对时跳过注释）。
 *
 * 三条判据（正负对照成对，防「改判据 = 放水」）：
 *  ① 代码态的非法 schema 仍报 invalid —— 防线没被削弱。
 *  ② 同样内容写进注释里不报 —— 假阳性消掉。
 *  ③ 合法 schema 不报 —— 不误伤。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const GATE = resolve(HERE, 'check-tool-schemas.mjs')

/** 跑一次门禁，返回 { code, out }（stderr 也并进来，失败信息在 stderr）。 */
function runGate(pluginsDir) {
  try {
    const out = execFileSync(process.execPath, [GATE, '--plugins-dir', pluginsDir], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { code: 0, out }
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

/** 造一个只含一个 tools.js 的 plugins 目录。 */
function makePluginsDir(body) {
  const dir = mkdtempSync(join(tmpdir(), 'tool-schemas-'))
  mkdirSync(join(dir, 'agint-probe'), { recursive: true })
  writeFileSync(join(dir, 'agint-probe', 'tools.js'), body, 'utf8')
  return dir
}

// 负向对照用的非法形状：顶层节点带 required ⇒ dsh-tools 的 value schema DSL 拒绝它
// （实测报错 "schema.required is not supported by the value schema DSL"）。
// ⛔ 别换成「看起来非法但其实能过」的形状 —— 2026-12-13 第一版就踩了这个坑：
//    抄仓库注释块里的 oneOf 结构当负控，门禁 exit=0，负控根本没咬住。
const BAD_SCHEMA = `{ required: true, oneOf: [{ type: 'string' }, { type: 'null' }] }`

test('check-tool-schemas：代码态的非法 schema 仍报 invalid（负向对照）', () => {
  const dir = makePluginsDir(`
export function probe(ctx) {
  ctx.tools.register(defineTool({
    name: 'probe_bad',
    parameters: {},
    output: { schema: ${BAD_SCHEMA} },
  }))
}
`)
  try {
    const { code, out } = runGate(dir)
    assert.equal(code, 1, `门禁必须 FAIL，实际 exit=${code}\n${out}`)
    assert.match(out, /unsupported JSON schema/)
    assert.match(out, /1 invalid/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check-tool-schemas：注释里的非法 schema 不报（假阳性已消）', () => {
  const dir = makePluginsDir(`
export function probe(ctx) {
  // [2026-12-13 上下文瘦身] 摘除 probe_bad；恢复 = 取消本段注释
  // ctx.tools.register(defineTool({
  //   name: 'probe_bad',
  //   parameters: {},
  //   output: { schema: ${BAD_SCHEMA} },
  // }))
}
`)
  try {
    const { code, out } = runGate(dir)
    assert.equal(code, 0, `注释里的 schema 不该报，实际 exit=${code}\n${out}`)
    assert.match(out, /0 invalid/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check-tool-schemas：合法 schema 不报（不误伤）', () => {
  const dir = makePluginsDir(`
export function probe(ctx) {
  ctx.tools.register(defineTool({
    name: 'probe_ok',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { required: true, type: 'boolean' },
          // 可选字段：不写 required（写成 false 会被 DSL 拒 —— "must be true when present"）
          note: { type: 'string' },
        },
      },
    },
  }))
}
`)
  try {
    const { code, out } = runGate(dir)
    assert.equal(code, 0, `合法 schema 不该报，实际 exit=${code}\n${out}`)
    assert.match(out, /0 invalid/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check-tool-schemas：真实仓库仍全绿（改判据没放水）', () => {
  const { code, out } = runGate(resolve(HERE, '..', 'plugins'))
  assert.equal(code, 0, `仓库门禁必须 PASS，实际 exit=${code}\n${out}`)
  assert.match(out, /0 invalid/)
})
