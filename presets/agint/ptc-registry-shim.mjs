/**
 * PTC 注册表 shim —— 让「智进」的 tool-registry-ptc 与宿主自己的 ptc-runtime-node 同源。
 *
 * ## 为什么需要这个文件（2026-12-31 切 PTC 实测撞到的硬伤）
 *
 * dsh 0.4.1 的 PTC 在宿主进程内跨包传一个类实例：
 *   - 注册表（dsh-tool-registry-ptc）把对象型工具结果包成
 *     `new PtcInspectableValue(value, text)` 交给运行时；
 *   - 运行时（dsh-ptc-runtime-node 的 invokeBinding）用
 *     `resolved instanceof PtcInspectableValue` 判断要不要拆包 —— 拆不开就
 *     snapshot 失败，抛 `binding resolution must be lossless JSON`。
 *
 * 本机 AGINT 有两份 @deepseek-ai 内核副本（同版本 0.4.1-alpha.1、代码逐字节相同）：
 *   - 宿主：`<安装目录>/resources/app.asar/dsh/node_modules`（base 层 ptc-runtime-node 从这里加载）
 *   - AGINT：`$DSH_HOME/.agint-deps/kernel-<ver>/node_modules`（preset 裸包名从这里解析）
 * Node 的类身份按「模块文件路径」算 ⇒ 两份副本的 PtcInspectableValue 是两个不同的类
 * ⇒ 跨副本 instanceof 恒 false ⇒ 智进 PTC 会话里每次 tools.xxx() 都炸。
 *
 * 解法：preset 这一行不再写裸包名，改挂本 shim；shim 在运行时定位宿主 app.asar 里的
 * 同版注册表并原样转发导出。这样注册表与宿主的 ptc-runtime-node 来自同一棵树、
 * 同一个 dsh-ptc-runtime 模块实例，instanceof 成立；不碰 base 行、不碰官方 preset、
 * 不修改任何内核副本。
 *
 * 定位宿主 dsh 根的顺序（任一命中即可）：
 *   ① 环境变量 AGINT_HOST_DSH_ROOT
 *   ② process.resourcesPath（Electron 主进程）
 *   ③ process.argv 里出现过的 app.asar 路径（宿主启动参数自带）
 *   ④ <exe 目录>/resources/app.asar/dsh
 * 全部失败 → 退回裸包名导入（旧行为：preset 仍能挂载，但 PTC 绑定调用会报错）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PKG = '@deepseek-ai/dsh-tool-registry-ptc';

/** 按可靠性顺序列出候选宿主 dsh 根。 */
function hostDshCandidates() {
  const out = [];
  const env = process.env.AGINT_HOST_DSH_ROOT;
  if (env) out.push(env);
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    out.push(join(process.resourcesPath, 'app.asar', 'dsh'));
  }
  for (const arg of process.argv) {
    if (typeof arg !== 'string') continue;
    const m = /^(.*?app\.asar)[\\/]dsh([\\/]|$)/i.exec(arg);
    if (m) out.push(join(m[1], 'dsh'));
    else if (/[\\/]app\.asar[\\/]?$/i.test(arg)) out.push(join(arg, 'dsh'));
  }
  if (process.execPath) {
    out.push(join(dirname(process.execPath), 'resources', 'app.asar', 'dsh'));
  }
  return [...new Set(out)];
}

/** 找到宿主 app.asar 里的注册表入口文件；找不到返回 null。 */
function hostRegistryEntry() {
  for (const dshRoot of hostDshCandidates()) {
    const pkgDir = join(dshRoot, 'node_modules', ...PKG.split('/'));
    try {
      if (!existsSync(join(pkgDir, 'package.json'))) continue;
      const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
      const main = typeof pkg.main === 'string' && pkg.main ? pkg.main : 'lib/index.js';
      const entry = join(pkgDir, main);
      if (existsSync(entry)) return entry;
    } catch { /* 试下一个候选 */ }
  }
  return null;
}

async function loadRegistry() {
  const entry = hostRegistryEntry();
  if (entry) {
    try {
      const mod = await import(pathToFileURL(entry).href);
      if (mod && typeof mod.apply === 'function') return mod;
    } catch (error) {
      // 宿主树里的注册表加载失败 → 退回裸包名，至少让 preset 不因本文件挂不上。
      console.warn('[agint-ptc-registry-shim] host registry import failed:',
        error && error.message ? error.message : String(error));
    }
  }
  return import(PKG);
}

const mod = await loadRegistry();

// 导出面与 @deepseek-ai/dsh-tool-registry-ptc 0.4.1 的 index.js 保持一致（cordis 函数插件契约）。
export const name = mod.name;
export const inject = mod.inject;
export const Config = mod.Config;
export const apply = mod.apply;
export const PtcToolRegistry = mod.PtcToolRegistry;
export const jsonSchemaToTs = mod.jsonSchemaToTs;
export const renderToolsSdk = mod.renderToolsSdk;
export const CodeResetFailedError = mod.CodeResetFailedError;
export const CodeRunFailedError = mod.CodeRunFailedError;
