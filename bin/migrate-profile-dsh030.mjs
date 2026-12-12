#!/usr/bin/env node
/**
 * profile 跨 dsh 大版本迁移助手（dry-run 默认）
 *
 * 背景：dsh 0.3.0-rc.1 从 dsh 依赖里拿掉了 7 个 experimental bundle，
 * 且 profile 里若仍声明它们，启动只打一行 `skipping profile bundle`、
 * 功能静默消失。手改 20+ 行 bundles 容易改错一个名字，而改错的症状
 * 与「没改」完全一样（都是静默）。
 *
 * 判据（从上到下）：
 *   1. 目标 dsh 包树里有这个包  -> 保留，不 pin（由 dsh 带版本）
 *   2. npm 上有该包的目标版本    -> 保留，并在 dependencies 里 pin（进 profile）
 *   3. 都没有                    -> 从 bundles 移除，报告「该版无对应包」
 *
 * 用法：
 *   node bin/migrate-profile-dsh030.mjs --profile desktop --kernel <kernel 树根>
 *   node bin/migrate-profile-dsh030.mjs --profile desktop --kernel <...> --apply
 *
 * ⛔ 默认只打印，不写盘；--apply 才写，且先备份 <profile>/package.json.bak-<ts>。
 * ⛔ 只改 bundles 数组与 dependencies 里本工具新增的 pin，不动其他键。
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const APPLY = args.includes('--apply');
const PROFILE = opt('profile', 'desktop');
const KERNEL = opt('kernel') || path.join(process.env.DSH_HOME || '', '.agint-deps/kernel-0.3.0');

const DSH_HOME = process.env.DSH_HOME;
if (!DSH_HOME) {
  console.error('缺 DSH_HOME。例：DSH_HOME=D:/DSH/AGINT-date node bin/migrate-profile-dsh030.mjs --profile desktop');
  process.exit(2);
}
const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
const profilePkg = path.join(profileDir, 'package.json');
if (!fs.existsSync(profilePkg)) {
  console.error(`找不到 profile：${profilePkg}`);
  process.exit(2);
}

const kernelScope = path.join(KERNEL, 'node_modules', '@deepseek-ai');
if (!fs.existsSync(kernelScope)) {
  console.error(`找不到目标 dsh 包树：${kernelScope}\n先用 npm i 铺好该版本 kernel。`);
  process.exit(2);
}

const kernelPkgs = new Set(fs.readdirSync(kernelScope).filter((d) =>
  fs.existsSync(path.join(kernelScope, d, 'package.json'))));

/** 目标版本 = 该 kernel 里 @deepseek-ai/dsh 的 version（用于查 npm 上的对应版本） */
const kernelDshVersion = JSON.parse(
  fs.readFileSync(path.join(kernelScope, 'dsh', 'package.json'), 'utf8')).version;

const pkg = JSON.parse(fs.readFileSync(profilePkg, 'utf8'));
const bundles = pkg?.dsh?.profile?.bundles ?? [];

const keep = [];
const pin = [];
const drop = [];

for (const b of bundles) {
  const bare = b.replace(/^@deepseek-ai\//, '');
  if (kernelPkgs.has(bare)) { keep.push(b); continue; }

  // 非 @deepseek-ai 包（自研 bundle / 第三方）不在这里判，原样保留
  if (!b.startsWith('@deepseek-ai/')) { keep.push(b); continue; }

  // 查 registry 有没有该版本。⛔ 不走 `npm view`：Windows 下 execFileSync 对
  // npm.cmd 必须带 shell（触发 DEP0190），去掉 shell 又直接 EINVAL/ENOENT ⇒
  // 判定会静默翻成「不存在该版本」，把可用 bundle 误删。直接查 registry 最稳。
  let hasVersion = false;
  try {
    const res = await fetch(`https://registry.npmjs.org/${b.replace('/', '%2F')}`,
      { headers: { accept: 'application/vnd.npm.install-v1+json' } });
    if (res.ok) {
      const meta = await res.json();
      hasVersion = Boolean(meta?.versions?.[kernelDshVersion]);
    }
  } catch { hasVersion = false; }

  if (hasVersion) pin.push(b); else drop.push(b);
}

console.log(`profile: ${PROFILE}`);
console.log(`目标 dsh: ${kernelDshVersion}（kernel 内包 ${kernelPkgs.size} 个）`);
console.log(`bundles 共 ${bundles.length} 条 -> 保留 ${keep.length} / 需 pin ${pin.length} / 需移除 ${drop.length}\n`);

if (pin.length) {
  console.log('【需在 dependencies 里 pin（该包不再由 dsh 带，但该版本仍发布）】');
  for (const p of pin) console.log(`  + ${p}@${kernelDshVersion}`);
  console.log('');
}
if (drop.length) {
  console.log('【需从 bundles 移除（该版本不存在此包，留着只会静默 skipping）】');
  for (const d of drop) console.log(`  - ${d}`);
  console.log('');
}
if (!pin.length && !drop.length) {
  console.log('✅ profile 已与目标 dsh 版本对齐，无需改动');
  process.exit(0);
}

if (!APPLY) {
  console.log('（dry-run）加 --apply 写盘。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backup = `${profilePkg}.bak-${stamp}`;
fs.copyFileSync(profilePkg, backup);

pkg.dsh.profile.bundles = [...keep, ...pin];
pkg.dependencies = pkg.dependencies ?? {};
for (const p of pin) pkg.dependencies[p] = kernelDshVersion;
fs.writeFileSync(profilePkg, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

console.log(`已写入 ${profilePkg}`);
console.log(`备份 ${backup}`);
console.log('下一步：在 profile 目录跑 `dsh plugin --profile ' + PROFILE + ' install` 落 node_modules，再重启。');
