/**
 * check-inject-declarations 的判据测试（正负对照成对，防「改判据 = 放水」）。
 *
 *  ① 真实仓库跑门禁 → EXIT 0（台账当前一致）。
 *  ② manifest.inject 与 lib.inject 不一致 → EXIT 1，报出插件名。
 *  ③ manifest 或 lib 里出现裸 'timer' → EXIT 1（0.4.0 起只许 std:timer）。
 *  ④ 注释里写故意错误的示例不算违规（去注释后才判）。
 *  ⑤ 旧式顶层 cordis（无 spec）也能比对。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const GATE = resolve(HERE, 'check-inject-declarations.mjs')

function runGate(pluginsDir) {
  const args = [GATE, ...(pluginsDir ? ['--plugins-dir', pluginsDir] : [])]
  try {
    const out = execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { code: 0, out }
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

function fixture(name, manifestObj, libSrc) {
  const dir = mkdtempSync(join(tmpdir(), 'inject-gate-'))
  const pdir = join(dir, 'plugins', name)
  mkdirSync(join(pdir, 'lib'), { recursive: true })
  writeFileSync(join(pdir, 'manifest.json'), JSON.stringify(manifestObj, null, 2))
  writeFileSync(join(pdir, 'lib', 'index.js'), libSrc)
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const okManifest = (inject, extra = {}) => ({
  name: 'x', version: '1.0.0',
  spec: { cordis: { inject, ...extra } },
})

test('真实仓库：门禁 EXIT 0', () => {
  const r = runGate(null)
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /0 failure\(s\)/)
})

test('负例：manifest.inject 与 lib 导出 inject 不一致 → EXIT 1', () => {
  const f = fixture('p1', okManifest(['storageDomain']),
    "const inject = ['storageDomain', 'agint.eventBus.subscribe'];\nexport { inject };\n")
  try {
    const r = runGate(f.dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /p1: manifest\.inject=\["storageDomain"\] ≠ lib\.inject/)
  } finally { f.cleanup() }
})

test('负例：manifest 缺 cordis.inject 字段 → EXIT 1', () => {
  const f = fixture('p2', { name: 'x', version: '1.0.0' }, "const inject = ['storageDomain'];\nexport { inject };\n")
  try {
    const r = runGate(f.dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /p2: manifest 缺 cordis\.inject/)
  } finally { f.cleanup() }
})

test('负例：manifest 或 lib 的 inject 里出现裸 timer → EXIT 1', () => {
  const f = fixture('p3', okManifest(['std:timer']), "const inject = ['timer'];\nexport { inject };\n")
  try {
    const r = runGate(f.dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /裸 'timer'/)
  } finally { f.cleanup() }
})

test('负例：manifest.optionalInject 里出现裸 timer → EXIT 1', () => {
  const f = fixture('p4', okManifest(['std:timer'], { optionalInject: ['timer'] }),
    "const inject = ['std:timer'];\nexport { inject };\n")
  try {
    const r = runGate(f.dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /optionalInject 含裸 'timer'/)
  } finally { f.cleanup() }
})

test('正例：旧式顶层 cordis 形状 + 注释里的错误示例不算违规', () => {
  const f = fixture('p5',
    { name: 'x', version: '1.0.0', cordis: { inject: ['storageDomain'] } },
    "// const inject = ['timer'];\n/* inject: ['timer'] */\nconst inject = ['storageDomain'];\nexport { inject };\n")
  try {
    const r = runGate(f.dir)
    assert.equal(r.code, 0, r.out)
  } finally { f.cleanup() }
})
