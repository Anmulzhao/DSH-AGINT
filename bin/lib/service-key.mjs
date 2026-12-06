/**
 * bin/lib/service-key.mjs
 *
 * 判一串字面量「像不像文件名」，用来把文件名从服务键扫描里摘出去。
 *
 * 缘起（2026-12-06）：`plugins/agint-cron/lib/agents-rule-audit.js:350` 写了
 * `join(home, 'storages', 'agint.json')`。check-wiring 的「任意 agint.* 字面量」
 * 扫到 `'agint.json'`，把它当成一次服务取用，查 F 就报 `MISSING agint.json`
 * —— 一个存储文件名被当成没注册的命名空间，误报。
 *
 * 判据：**服务键不会以文件扩展名结尾**。cordis 的 service store 按确切键名查，
 * 键名是 `agint.cron.jobs` 这种点分标识，不是路径。
 * 见过反例就改这里，不要在各脚本里各写一份正则。
 */

/** 文件扩展名清单（只收录本仓真实出现过或大概率出现的；未知扩展名宁可漏判也不误摘）。 */
const FILE_EXT = /\.(?:json|jsonl|ndjson|md|markdown|js|mjs|cjs|jsx|ts|tsx|yml|yaml|toml|ini|conf|cfg|txt|log|html?|css|scss|less|csv|tsv|png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|tar|sh|bash|ps1|cmd|bat|db|sqlite3?|lock|bak|tmp)$/i;

/**
 * 这串是否看着像文件名（含扩展名）。
 *
 * @param {string} name 候选字面量
 * @returns {boolean} true = 是文件名，不该当服务键
 */
export function looksLikeFileName(name) {
  return typeof name === 'string' && FILE_EXT.test(name.trim());
}