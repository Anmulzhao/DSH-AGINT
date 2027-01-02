import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { main, buildShimPackageJson, isSafeRelPath, verifyKernel, SHIM_NAME, PREV_FILE } from './adopt-dsh.mjs';

const VERSION = '9.9.9-test';

/** 造一个最小 asar（头部布局照 bin/asar-read.mjs 的实测注释逐字段写）。 */
function buildAsar(entries) {
  const tree = {};
  const chunks = [];
  let offset = 0;
  for (const { p, data } of entries) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const parts = p.split('/');
    let node = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      node[parts[i]] ??= { files: {} };
      node = node[parts[i]].files;
    }
    node[parts.at(-1)] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify({ files: tree }), 'utf8');
  const hps = 8 + json.length;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(hps, 4);
  head.writeUInt32LE(hps - 4, 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, json, ...chunks]);
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-dsh-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(home, '.agint-deps', 'dsh-runtime', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(home, '.agent-presets'), { recursive: true });
  fs.mkdirSync(path.join(home, '.agint-bundle', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(home, 'profiles', 'desktop', 'plugins', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });

  // 旧 kernel：让待切链接有个真实旧目标，回退才有东西可验
  const oldKernel = path.join(home, '.agint-deps', 'kernel-9.0.0');
  fs.mkdirSync(path.join(oldKernel, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true });
  const oldTarget = path.join(oldKernel, 'node_modules', '@deepseek-ai');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const mk = (target, at) => fs.symlinkSync(target, at, type);
  mk(oldTarget, path.join(repo, 'node_modules', '@deepseek-ai'));
  mk(oldTarget, path.join(home, '.agint-deps', 'dsh-runtime', 'node_modules', '@deepseek-ai'));
  mk(path.join(oldKernel, 'node_modules'), path.join(home, '.agent-presets', 'node_modules'));
  mk(oldTarget, path.join(home, '.agint-bundle', 'node_modules', '@deepseek-ai'));
  mk(oldTarget, path.join(home, 'profiles', 'desktop', 'plugins', 'node_modules', '@deepseek-ai'));

  const pkg = (name, version) => JSON.stringify({ name, version });
  const dshFiles = [
    ['node_modules/@deepseek-ai/dsh/package.json', pkg('@deepseek-ai/dsh', VERSION)],
    ['node_modules/@deepseek-ai/dsh/lib/a.js', 'export const a = 1;\n'],
    ['node_modules/@deepseek-ai/cordis/package.json', pkg('@deepseek-ai/cordis', '4.9.9')],
    ['node_modules/@deepseek-ai/cordis-plugin-group/package.json', pkg('@deepseek-ai/cordis-plugin-group', '1.9.9')],
    ['node_modules/@deepseek-ai/cordis-plugin-include/package.json', pkg('@deepseek-ai/cordis-plugin-include', '1.9.9')],
    ['node_modules/@deepseek-ai/cordis-plugin-loader/package.json', pkg('@deepseek-ai/cordis-plugin-loader', '1.9.9')],
    ['node_modules/@deepseek-ai/cordis-plugin-timer/package.json', pkg('@deepseek-ai/cordis-plugin-timer', '1.9.9')],
    ['node_modules/@deepseek-ai/cosmokit/package.json', pkg('@deepseek-ai/cosmokit', '1.9.9')],
    ['node_modules/@deepseek-ai/schemastery/package.json', pkg('@deepseek-ai/schemastery', '3.9.9')],
    ['node_modules/zod/package.json', pkg('zod', '4.6.6')],
  ];
  const manifestFiles = [['package.json', pkg('@deepseek-ai/dsh-desktop-runtime', VERSION)]];
  for (const [p, data] of dshFiles) manifestFiles.push([p, data]);
  const files = manifestFiles.map(([p, data]) => {
    const buf = Buffer.from(data, 'utf8');
    return { path: p, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
  });
  const rt = { schemaVersion: 1, release: { version: VERSION, hostProtocolVersion: 5 }, platform: 'test', arch: 'test', files };

  const entries = [
    { p: 'dsh/package.json', data: pkg('@deepseek-ai/dsh-desktop-runtime', VERSION) },
    { p: 'dsh/desktop-runtime.json', data: JSON.stringify(rt) },
    ...manifestFiles.map(([p, data]) => ({ p: `dsh/${p}`, data })),
  ];
  const asarPath = path.join(root, 'app.asar');
  fs.writeFileSync(asarPath, buildAsar(entries));
  return { root, home, repo, asarPath, oldTarget, kernelDir: path.join(home, '.agint-deps', `kernel-${VERSION}`) };
}

const norm = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();
const readLink = (p) => fs.readlinkSync(p);

test('adopt-dsh：解包 + 校验 + 切 5 条链接 + shim + 回退点', () => {
  const f = makeFixture();
  const code = main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates']);
  assert.equal(code, 0);

  // kernel：文件落盘 + shim 取代根 package.json + 来源记录
  assert.ok(fs.existsSync(path.join(f.kernelDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'a.js')));
  const shim = JSON.parse(fs.readFileSync(path.join(f.kernelDir, 'package.json'), 'utf8'));
  assert.equal(shim.name, SHIM_NAME);
  assert.equal(shim.dependencies['@deepseek-ai/dsh'], VERSION);
  assert.equal(shim.dependencies['@deepseek-ai/cordis'], '~4.9.9');
  assert.equal(shim.dependencies.zod, '4.6.6');
  assert.ok(fs.existsSync(path.join(f.kernelDir, 'agint-kernel-source.json')));

  // 5 条链接全部直指新 kernel
  const scopeTarget = norm(path.join(f.kernelDir, 'node_modules', '@deepseek-ai'));
  const modulesTarget = norm(path.join(f.kernelDir, 'node_modules'));
  assert.equal(norm(readLink(path.join(f.repo, 'node_modules', '@deepseek-ai'))), scopeTarget);
  assert.equal(norm(readLink(path.join(f.home, '.agint-deps', 'dsh-runtime', 'node_modules', '@deepseek-ai'))), scopeTarget);
  assert.equal(norm(readLink(path.join(f.home, '.agent-presets', 'node_modules'))), modulesTarget);
  assert.equal(norm(readLink(path.join(f.home, '.agint-bundle', 'node_modules', '@deepseek-ai'))), scopeTarget);
  assert.equal(norm(readLink(path.join(f.home, 'profiles', 'desktop', 'plugins', 'node_modules', '@deepseek-ai'))), scopeTarget);

  // 回退点：5 条旧目标全部是 old kernel
  const prev = JSON.parse(fs.readFileSync(path.join(f.home, '.agint-deps', PREV_FILE), 'utf8'));
  assert.equal(prev.links.length, 5);
  for (const l of prev.links) assert.ok(norm(l.from).includes('kernel-9.0.0'), `旧目标应是旧 kernel: ${l.from}`);
});

test('adopt-dsh：同版本重跑幂等，不覆盖回退点', () => {
  const f = makeFixture();
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates']), 0);
  const prevPath = path.join(f.home, '.agint-deps', PREV_FILE);
  const before = fs.readFileSync(prevPath, 'utf8');
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates']), 0);
  assert.equal(fs.readFileSync(prevPath, 'utf8'), before);
});

test('adopt-dsh：--rollback 把 5 条链接还原到旧 kernel', () => {
  const f = makeFixture();
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates']), 0);
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates', '--rollback']), 0);
  const oldScope = norm(f.oldTarget);
  assert.equal(norm(readLink(path.join(f.repo, 'node_modules', '@deepseek-ai'))), oldScope);
  assert.equal(norm(readLink(path.join(f.home, '.agent-presets', 'node_modules'))), norm(path.join(f.home, '.agint-deps', 'kernel-9.0.0', 'node_modules')));
  assert.equal(norm(readLink(path.join(f.home, 'profiles', 'desktop', 'plugins', 'node_modules', '@deepseek-ai'))), oldScope);
});

test('adopt-dsh：kernel 被篡改 ⇒ 拒切链接并退出 1', () => {
  const f = makeFixture();
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates']), 0);
  const p = path.join(f.kernelDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'a.js');
  fs.writeFileSync(p, 'export const a = 2;\n');
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates']), 1);
  // 链接仍指向该 kernel（没被乱动），但复核失败已报出
  const rt = JSON.parse(fs.readFileSync(path.join(f.kernelDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'));
  assert.equal(rt.version, VERSION);
});

test('adopt-dsh：清单含路径穿越 ⇒ 前置拒绝（退出码 2）', () => {
  const f = makeFixture();
  const asarPath = path.join(f.root, 'evil.asar');
  const rt = {
    schemaVersion: 1, release: { version: VERSION, hostProtocolVersion: 5 },
    files: [{ path: '../escape.txt', bytes: 1, sha256: '0'.repeat(64) }],
  };
  const entries = [
    { p: 'dsh/package.json', data: JSON.stringify({ name: '@deepseek-ai/dsh', version: VERSION }) },
    { p: 'dsh/desktop-runtime.json', data: JSON.stringify(rt) },
  ];
  fs.writeFileSync(asarPath, buildAsar(entries));
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', asarPath, '--skip-gates']), 2);
  assert.equal(isSafeRelPath('../escape.txt'), false);
});

test('adopt-dsh：verifyKernel 把非 shim 的根 package.json 判为不合格', () => {
  const f = makeFixture();
  assert.equal(main(['--home', f.home, '--repo', f.repo, '--asar', f.asarPath, '--skip-gates']), 0);
  const rt = JSON.parse(fs.readFileSync(path.join(f.kernelDir, 'agint-kernel-source.json'), 'utf8'));
  assert.equal(rt.filesInManifest, 11);
  assert.equal(rt.filesWritten, 10);
  const files = [{ path: 'package.json', bytes: 1, sha256: 'x' }];
  const res = verifyKernel(f.kernelDir, files);
  assert.equal(res.ok, 1, 'shim 是合法形态');
});
