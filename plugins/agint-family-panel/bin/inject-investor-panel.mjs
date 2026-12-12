/**
 * inject-investor-panel.mjs —— 把危机决策看板注入家族面板「投资预设」子面板
 *
 * 为什么有这个文件
 * ----------------
 * 家族面板的「投资预设」子面板用 <iframe srcdoc=...> 内嵌危机看板快照。
 * srcdoc 是内联内容，规避了 http 页面 iframe file:// 的跨源/混合内容拦截
 * （与 eviz 的进化架构图同一手法，见 assets/panel-v2.html 的 AGINT-EVIZ 标记）。
 *
 * 本脚本把 crisis_board.html 全文做 HTML 实体转义后填进 panel-v2.html 的
 * <!-- AGINT-INV-PANEL-BEGIN --> / <!-- AGINT-INV-PANEL-END --> 标记之间。
 * 转义是机械的：浏览器解析 srcdoc 属性时会先做实体解码，再按 HTML 解析，
 * 因此脚本内的 <div>、JSON 里的字符都能原样还原。
 *
 * 口径：危机看板本身由决策系统的 build_board.mjs 生成（与 crisis_shadow_status
 * 同口径）。本脚本只做「烤进 srcdoc」这一步，不改任何数据、不写决策系统。
 *
 * 运行：node bin/inject-investor-panel.mjs [crisisBoardHtml] [panelV2Html]
 * 幂等：标记间内容每次整体替换，可重复运行。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// 机器私有路径不入库（AGENTS.md 红线）：默认值走 env 通道，未配则要求显式传参。
const DEFAULT_CRISIS = process.env.AGINT_CRISIS_BOARD || ''
const DEFAULT_PANEL = resolve(HERE, '..', 'assets', 'panel-v2.html')

const crisisInput = process.argv[2] || DEFAULT_CRISIS
if (!crisisInput) throw new Error('缺危机看板路径：传第一个参数，或设 AGINT_CRISIS_BOARD')
const crisisPath = resolve(crisisInput)
const panelPath = resolve(process.argv[3] || DEFAULT_PANEL)

if (!existsSync(crisisPath)) throw new Error(`缺危机看板文件：${crisisPath}`)
if (!existsSync(panelPath)) throw new Error(`缺家族面板文件：${panelPath}`)

/* HTML 实体转义（与 eviz srcdoc 同口径）：& < > " 四类 */
function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const crisisHtml = readFileSync(crisisPath, 'utf8')
const srcdoc = esc(crisisHtml)

const pane = [
  '  <div class="card panel" id="inv">',
  '    <h2>投资预设 · 危机决策看板 <span class="real">快照</span></h2>',
  '    <div class="cap">危机决策系统（研究层）的实盘放行看板，作为投资预设（<span class="mono">agint-investor</span>）的能力子面板内嵌。三闸门、档级分布、观察季、参数标定、影子运行，全部来自决策系统同口径快照。⛔ 只读、不写任何状态；编码回填与审批留在决策系统侧。本视图为注入时快照，要刷新数据需重跑 <span class="mono">build_board.mjs</span> 再运行本注入器。</div>',
  `    <iframe title="危机决策看板（投资预设子面板 · 只读快照）" srcdoc="${srcdoc}" style="width:100%;height:1180px;border:1px solid var(--line);border-radius:6px;background:#0e1216;display:block"></iframe>`,
  '  </div>',
].join('\n')

let panel = readFileSync(panelPath, 'utf8')

const BEGIN = '<!-- AGINT-INV-PANEL-BEGIN -->'
const END = '<!-- AGINT-INV-PANEL-END -->'
const re = new RegExp(
  BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?' + END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
)
if (!re.test(panel)) throw new Error(`panel-v2.html 里找不到 ${BEGIN} / ${END} 标记`)
panel = panel.replace(re, `${BEGIN}\n${pane}\n${END}`)

writeFileSync(panelPath, panel, 'utf8')

console.log(JSON.stringify({
  ok: true,
  panel: panelPath,
  crisis_bytes: crisisHtml.length,
  srcdoc_bytes: srcdoc.length,
  iframe_height: '1180px',
  note: '投资预设子面板已注入。数据为注入时快照，刷新需重跑 build_board.mjs + 本注入器，再按 mtime 重读资产。',
}, null, 2))
