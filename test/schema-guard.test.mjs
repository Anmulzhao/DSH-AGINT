// K19 全仓 schema 护栏（仓库级）
//
// 规则一（K19）：dsh loader 用 ajv 严格模式校验工具参数 schema，任何 `type: "object"`
// 必须显式声明 `additionalProperties: true | false`，否则**整条 preset 拒绝挂载**，
// UI 冒泡成 "agentPresets/list failed: Failed to fetch"（用户被挡在门外）。
//
// 规则二（K20，2026-09-10 翻车后补）：值 schema DSL 里 `required` **只要出现就
// 必须是 true**。`@deepseek-ai/dsh-tools/lib/index.js` 的编译期检查：
//   if (Object.hasOwn(task.property, "required") && task.property.required !== true)
//     authorError(`${task.path}.required must be true when present`);
// 而 `defineTool()` 内部就会调用编译（parameterSchemaSpecToJsonSchema / 
// valueSchemaSpecToJsonSchema），所以写 `required: false` 会在 **preset 加载时**
// 直接抛错 → 整条 preset 挂掉，表现与 K19 一模一样（新建会话发不了消息）。
// 可选参数的正确写法是**干脆不写 required**。
//
// 2026-09-09 首次翻车：agint-skill-autocreate v0.3.0 的 `autocreate_modify`
// 参数 `skillDraft` 漏写 → agint preset 起不来。当时护栏只装在那一个插件的
// test/ 里，其余 20+ 插件照旧裸奔。这份是把它提到仓库级的版本：
// 自动发现 plugins/**/lib/**/*.js 全部源文件，一次跑完。
//
// 扫描方法（零依赖，仓库无 node_modules 也能 node --test）：
//   1. 先把字符串字面量与注释「掩码」成等长空格（保留换行以维持行号），
//      这样花括号计数不会被 `'{'`、`// }` 之类的内容带偏；
//   2. 在掩码后的源码里找每处 `type: 'object'`；
//   3. 向前找最近的 `{`，再向后做 brace-balance 找到配对的 `}`；
//   4. 取原文切片，断言其中包含 `additionalProperties: true|false`。
// 比「只匹配 `{ type: 'object'` 开头」的旧版更稳——字段顺序任意也能抓到。
//
// 需要放行某处（例如它不是工具参数、只是内部元数据）时，在该 object 所在行
// 或紧邻上一行加：`/* schema-guard: ignore */`。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SCAN = join(REPO_ROOT, 'plugins');
// 允许外部指定扫描根：bin/plugin-check.sh 会传 K19_SCAN_ROOT=$DSH_PLUGINS_ROOT，
// 这样宿主运行副本（真正被 dsh 加载的那份）也能被同一套护栏扫到。
const SCAN_ROOT = process.env.K19_SCAN_ROOT
  ? resolve(process.env.K19_SCAN_ROOT)
  : DEFAULT_SCAN;
const IS_REPO_SCAN = SCAN_ROOT === DEFAULT_SCAN;

// ---------- 目标发现 ----------

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.isFile() && /\.m?js$/.test(entry.name)) out.push(p);
  }
  return out;
}

// 只扫 lib/ 下的源文件：工具 schema 定义处。
// test/、scripts/、示例目录不扫（那里的 object 字面量不是工具参数）。
function collectTargets() {
  return walk(SCAN_ROOT)
    .filter((p) => p.split(sep).includes('lib'))
    .sort();
}

// ---------- 掩码：把字符串和注释替换成空格，保留换行 ----------

function maskLiterals(src) {
  let out = '';
  let inStr = null;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    const push = (ch) => { out += ch === '\n' ? '\n' : ' '; };

    if (inLine) {
      push(c);
      if (c === '\n') inLine = false;
      continue;
    }
    if (inBlock) {
      push(c);
      if (c === '*' && n === '/') { out += ' '; i++; inBlock = false; }
      continue;
    }
    if (inStr) {
      push(c);
      if (c === '\\') { out += ' '; i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '/' && n === '/') { inLine = true; out += '  '; i++; continue; }
    if (c === '/' && n === '*') { inBlock = true; out += '  '; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { inStr = c; out += ' '; continue; }
    out += c;
  }
  return out;
}

// ---------- 核心扫描 ----------

function findObjectSchemasMissingAdditionalProps(src) {
  const masked = maskLiterals(src);
  // 注意：正则跑在**原文**上。掩码会连 `'object'` 这个字面量一起抹成空格，
  // 所以不能在掩码里找关键词；但掩码与原文等长，索引一一对应，
  // 拿原文匹配到的位置去掩码里做括号运算即可。
  const re = /type\s*:\s*['"]object['"]/g;
  const issues = [];
  let m;

  while ((m = re.exec(src)) !== null) {
    // 掩码后若连 `type` 关键字都没了，说明这处位于字符串或注释里 —— 不算 schema。
    // 只校验关键字本身：m[0] 里的 `'object'` 是字符串字面量，掩码后必然是空格，
    // 不能拿整个 m[0] 去比。
    if (masked.slice(m.index, m.index + 4) !== 'type') continue;
    const hitIdx = m.index;

    // 向前找所属对象字面量的起始 `{`
    let start = -1;
    for (let i = hitIdx; i >= 0; i--) {
      const c = masked[i];
      if (c === '}') break;              // 先撞上闭合，说明不在同一个对象里
      if (c === '{') { start = i; break; }
    }
    if (start < 0) continue;

    // 向后 brace-balance 找配对的 `}`
    let depth = 0;
    let end = -1;
    for (let i = start; i < masked.length; i++) {
      if (masked[i] === '{') depth++;
      else if (masked[i] === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) continue;

    const body = src.slice(start, end + 1);
    // 键存在即放行：值可以是 true/false，也可以是变量（如 `additionalProperties: addl`，
    // 由上游计算得出）。静态分析判定不了运行时值，作者写了这个键就说明他知道约束。
    if (/\badditionalProperties\s*:/.test(body)) continue;

    // 显式放行标记（本行或紧邻上一行）
    const lineStart = src.lastIndexOf('\n', start) + 1;
    const prevLineStart = src.lastIndexOf('\n', lineStart - 2) + 1;
    const ctx = src.slice(prevLineStart, end + 1);
    if (/schema-guard:\s*ignore/.test(ctx)) continue;

    const lineNo = src.slice(0, start).split('\n').length;
    issues.push({ line: lineNo, preview: body.slice(0, 140).replace(/\s+/g, ' ') });
  }
  return issues;
}

// ---------- 测试 ----------

test('K19 全仓护栏：所有 type:"object" schema 必须显式 additionalProperties', () => {
  const targets = collectTargets();
  assert.ok(targets.length > 0, 'plugins/ 下没扫到任何 lib/*.js，发现逻辑可能坏了');

  const report = [];
  for (const file of targets) {
    const src = readFileSync(file, 'utf8');
    for (const issue of findObjectSchemasMissingAdditionalProps(src)) {
      report.push(`${relative(REPO_ROOT, file)}:${issue.line}\n    ${issue.preview}`);
    }
  }

  assert.deepEqual(
    report,
    [],
    `\n发现 ${report.length} 处 object schema 未声明 additionalProperties：\n\n  ` +
      report.join('\n  ') +
      '\n\n修复：给对象 schema 加 `additionalProperties: true`（自由形状）或 `false`' +
      '（封闭形状，已枚举全部 properties）。\n' +
      '原因：dsh loader 用 ajv 严格模式校验，缺这个字段会让**整个 preset 挂载失败**，' +
      'UI 只报 "Failed to fetch"，排查成本极高。\n' +
      '确属误报（非工具参数）时，在该处加 `/* schema-guard: ignore */`。\n',
  );
});

test('K19 护栏覆盖面自检：确实扫到了全仓 lib（防止发现逻辑坏掉变成空转）', (t) => {
  // 扫宿主运行副本时插件数量不定，覆盖面断言只在默认仓内扫描下生效
  if (!IS_REPO_SCAN) return t.skip('K19_SCAN_ROOT 外部模式，跳过覆盖面断言');

  const targets = collectTargets().map((p) => relative(REPO_ROOT, p).split(sep).join('/'));
  assert.ok(
    targets.length >= 20,
    `只扫到 ${targets.length} 个 lib 源文件，护栏可能在空转：${targets.join(', ')}`,
  );
  // 2026-09-09 事故原点，必须被覆盖
  assert.ok(
    targets.includes('plugins/agint-skill-autocreate/lib/tools.js'),
    'agint-skill-autocreate/lib/tools.js 未进入扫描范围',
  );
});

// ---------- K20：`required` 出现时必须为 true ----------

function findRequiredFalse(src) {
  // 跑在掩码后源码上：注释/字符串里的 "required: false" 字样不算违规
  const masked = maskLiterals(src);
  const re = /required\s*:\s*false/g;
  const hits = [];
  let m;
  while ((m = re.exec(masked)) !== null) {
    hits.push(masked.slice(0, m.index).split('\n').length);
  }
  return hits;
}

test('K20 护栏：工具 schema 里不得出现 required:false（出现即必须是 true）', () => {
  // 只扫工具定义文件：其它 lib 里的 required:false 是普通配置对象，与 dsh schema DSL 无关
  const targets = collectTargets().filter((p) => p.endsWith(`${sep}tools.js`));
  assert.ok(targets.length > 0, '没扫到任何 lib/tools.js，发现逻辑可能坏了');

  const report = [];
  for (const file of targets) {
    const src = readFileSync(file, 'utf8');
    for (const line of findRequiredFalse(src)) {
      report.push(`${relative(REPO_ROOT, file)}:${line}`);
    }
  }

  assert.deepEqual(
    report,
    [],
    `\n发现 ${report.length} 处 required:false：\n\n  ` + report.join('\n  ') +
      '\n\n修复：把 `required: false` 整个删掉——值 schema DSL 中，不写 required 就是可选。\n' +
      '原因：dsh-tools 编译期断言 `required must be true when present`，而 defineTool()\n' +
      '在 preset 加载时就会编译，抛错会让**整条 preset 挂载失败**（新建会话发不了消息）。\n',
  );
});

test('K20 护栏自检：扫描器能识别正确/错误两种写法', () => {
  const bad = "parameters: { a: { type: 'string', required: false } }";
  const badNoSpace = "parameters: { a: { type: 'string', required:false } }";
  const good = "parameters: { a: { type: 'string' }, b: { type: 'boolean', required: true } }";
  const inComment = "// 不要写 required: false\nconst x = 1;";
  const inString = "const s = 'required: false 是禁止的';";

  assert.equal(findRequiredFalse(bad).length, 1, 'required: false 应被抓到');
  assert.equal(findRequiredFalse(badNoSpace).length, 1, '无空格写法也应被抓到');
  assert.equal(findRequiredFalse(good).length, 0, '不写或写 true 不应报错');
  assert.equal(findRequiredFalse(inComment).length, 0, '注释里不应误报');
  assert.equal(findRequiredFalse(inString).length, 0, '字符串里不应误报');
});

test('K19 护栏自检：扫描器能识别正确/错误两种写法', () => {
  const bad = "const t = { name: 'x', parameters: { foo: { type: 'object' } } };";
  const good = "const t = { parameters: { foo: { type: 'object', additionalProperties: true } } };";
  const reordered = "const t = { properties: { a: 1 }, type: 'object', additionalProperties: false };";
  const ignored = "/* schema-guard: ignore */\nconst t = { type: 'object' };";
  const withVar = "const addl = true;\nconst t = { type: 'object', properties: p, additionalProperties: addl };";
  const inString = "const s = 'type: \\'object\\' is fine';";
  const inComment = "// { type: 'object' }\nconst x = 1;";

  assert.equal(findObjectSchemasMissingAdditionalProps(bad).length, 1, '漏写应被抓到');
  assert.equal(findObjectSchemasMissingAdditionalProps(good).length, 0, '声明了不应报错');
  assert.equal(findObjectSchemasMissingAdditionalProps(reordered).length, 0, '字段顺序无关');
  assert.equal(findObjectSchemasMissingAdditionalProps(ignored).length, 0, 'ignore 标记应放行');
  assert.equal(findObjectSchemasMissingAdditionalProps(withVar).length, 0, '变量值应放行');
  assert.equal(findObjectSchemasMissingAdditionalProps(inString).length, 0, '字符串内不应误报');
  assert.equal(findObjectSchemasMissingAdditionalProps(inComment).length, 0, '注释内不应误报');
});

// ---------- K21（2026-10-21 撤除）----------------------
//
// **K21 是基于错误前提的护栏，已撤除。** 它的前提写在原注释里：
//   「DSH loader 对 output.schema 走 assertSupportedJsonSchema() 直通校验，
//     不经过 valueSchemaSpecToJsonSchema() 编译器 —— 所以 raw 形态是硬要求。」
//
// **这个前提是错的。** dsh 0.2.1-rc.2 源码级证据
// （app.asar → dsh-tools/lib/types/json-schema.js）：
//
//   function defineTool(options) {
//     const parameters = parameterSchemaSpecToJsonSchema(options.parameters);
//     const outputSchema = valueSchemaSpecToJsonSchema(options.output.schema);  // ← 编译器在前
//     ...
//   }
//   function valueSchemaSpecToJsonSchema(spec) {
//     const schema = compileValueSchema(spec, "schema");
//     assertSupportedJsonSchema(schema);                                       // ← 断言在后
//     return schema;
//   }
//
// 编译器的 `allowRequired` 决定哪里能写 `required`：
//   - `allowRequired: true`  → `properties.X` 这一层（**作者侧 DSL**：`required: true`）
//   - `allowRequired: false` → output.schema 的根、`array` 的 `items`、`oneOf` 的分支
//
// 也就是说：**作者侧写 `properties.X.required: true` 是对的** —— 编译器把它收成
// 父对象的 `required: ["X"]`；反过来在根层写 `required: [...]` 才是 author error。
//
// 实测（2026-10-21）：把 10 个插件文件（agint-cron / agint-dream / agint-evolve /
// agint-mascot / agint-memory / agint-metrics / agint-quality-eval / agint-rules /
// agint-search-tools / agint-wiki）用**宿主真正在跑的 dsh-tools 0.2.1-rc.2**
// 跑一遍 defineTool，27/27 全部编译通过，0 抛错。
// （清单里的 agint-search-tools 已于 2026-12-08 撤除；此处保留当时的取样记录，不做追溯修改。）
// 编译产物实测（cron_list）：
//   作者侧 `jobs: { required: true, type: 'array', items: {…} }`
//   → 产物 `properties.jobs` 无 required，父对象 `required: ["jobs"]`；
//     `items` 那一层 `required: ["id","name","schedule","description","running"]`；
//     `oneOf` 属性（lastRunAt / nextRunAt / lastOk / lastError / lastResultSummary）
//     全部没有 required 同级。
//
// 结论：**K21 报的 331 处全是误报，代码是对的。** 它按正则扫源码里的
// `required: true`，而那正是**唯一正确**的作者侧写法。
//
// **接替者**：`test/tool-output-schema.test.mjs` —— 直接用宿主在跑的那份
// dsh-tools 真编译一遍每个插件的 output.schema（编译不过就抛），并独立断言
// 编译产物的形状。它还带防空转自测：作者侧真写错时必须抛错。
//
// 旧护栏留下的**真**教训（保留在此，别再丢）：
//   ① 作者侧 `required` 只能是 `true`；写数组会报「required must be true when present」。
//   ② 根层 / `items` / `oneOf` 分支不能带 `required`。
//   ③ `oneOf` 与 `type` 不能同时声明。
//   ④ object 型 schema 必须显式写 `additionalProperties: true|false`。
//   ⑤ 判据要取自 dsh 自己的实现（编译器 + 断言），不要用正则复述规则 ——
//      复述错了就会造出 331 处假警报，然后有人去「修」本来正确的代码。
