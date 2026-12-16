/**
 * arch-render.js 边标签布局回归钉。
 *
 * 2026-12-16 缺陷：「技能候选 → 观察/遵守率」「观察/遵守率 → 课程挑战」两条连线上的
 * 标签顶部被源节点矩形盖掉（节点组在边组之后绘制），首尾字看起来被切；断点边上
 * 17px 的「断」圆标又与标签同点叠压。
 *
 * 这里钉的是**几何判据**，不是像素快照：
 *  - 层间标签基线必须在源节点底边下方 ≥8px（8px 字号基线到字形顶约 8.7px）
 *  - 断点标签必须让到圆标右侧（x ≥ 圆标中心 + 半径 + 描边）
 *  - 圆标显隐必须与 kind 一致（实时切换时 applyModel 靠这个 style 切换）
 *  - 两套坐标必须写进 data-*，否则实时恢复后标签无法原地归位
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderSvg } from '../lib/arch-render.js';

const node = (id, y, x = 140) => ({
  id, name: id, code: 'x', value: 1, unit: 'u', sub: '', tone: 'ok', src: 's', detail: 'd',
  x, y, w: 483, h: 68, layer: 'L', deg: { i: 0, o: 0 },
});

function model(edges) {
  const a = node('a', 30), b = node('b', 118);
  a.layer = 'L0'; b.layer = 'L1';
  return {
    layers: [
      { key: 'L0', name: '上', hint: '', y: 30, nodes: ['a'] },
      { key: 'L1', name: '下', hint: '', y: 118, nodes: ['b'] },
    ],
    nodes: [a, b],
    edges,
    sparkSeries: {},
  };
}

/** 按边切块，避免一条正则吃掉整张图。 */
function edgeChunks(svg) {
  return svg.split('<g data-edge="').slice(1).map((s) => '<g data-edge="' + s);
}
/** 只取标签那一个 <text> 的属性，别被圆标的 x/y 抢走。 */
function labelTag(chunk) {
  const m = chunk.match(/<text class="elabel"[^>]*>/);
  assert.ok(m, '边缺 elabel');
  return m[0];
}
const attr = (tag, name) => {
  const m = tag.match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'));
  return m ? m[1] : null;
};

test('层间标签基线在源节点底边下方 ≥8px（不再被节点盖住）', () => {
  const svg = renderSvg(model([{ i: 0, from: 'a', to: 'b', kind: 'live', label: '无实验回流' }]));
  const tag = labelTag(edgeChunks(svg)[0]);
  const y = Number(attr(tag, 'data-ly-live'));
  assert.ok(y >= 98 + 8, 'live 标签基线应 ≥ 源节点底边 + 8px，实际 ' + y);
  assert.equal(Number(attr(tag, 'y')), y, '当前 y 必须等于 live 坐标');
  assert.equal(attr(tag, 'text-anchor'), 'middle');
});

test('断点标签让到「断」圆标右侧，且圆标按 kind 显隐', () => {
  const svg = renderSvg(model([
    { i: 0, from: 'a', to: 'b', kind: 'break', label: '观察阶段无数据' },
    { i: 1, from: 'a', to: 'b', kind: 'live', label: '挂载 host Service' },
  ]));
  const [brk, live] = edgeChunks(svg);
  const midX = 140 + 483 / 2;
  const badgeRight = midX + 8.5 + 0.7;
  const tag = labelTag(brk);
  const x = Number(attr(tag, 'data-lx-break'));
  assert.ok(x >= badgeRight + 1, 'break 标签起点应在圆标右缘之外，实际 ' + x + ' / 圆标右缘 ' + badgeRight.toFixed(1));
  assert.equal(Number(attr(tag, 'x')), x);
  assert.equal(attr(tag, 'text-anchor'), 'start');
  assert.match(brk, /data-f="breakmark" style="display:inline"/);
  assert.match(live, /data-f="breakmark" style="display:none"/);
  assert.equal(attr(labelTag(live), 'text-anchor'), 'middle');
});

test('三处坐标齐全：当前 / live / break 各一套', () => {
  for (const kind of ['live', 'break']) {
    const tag = labelTag(edgeChunks(renderSvg(model([{ i: 0, from: 'a', to: 'b', kind, label: 'x' }])))[0]);
    for (const k of ['x', 'y', 'data-lx-live', 'data-ly-live', 'data-lx-break', 'data-ly-break']) {
      assert.ok(attr(tag, k) !== null, kind + ' 缺属性 ' + k);
    }
  }
});

test('同层边走层带上方浅桥，标签不再落进节点行', () => {
  /* 同层边（L0 的 dsh 宿主 → 上游扰动）：两点同高，原「源底边 → 目标顶边」的曲线
     会退回节点行内部，标签只露出中间几字。修法 = 桥从两侧顶边出、控制点抬到层带上方，
     标签放在桥上方。这里把坐标钉死，退回旧路由/旧标签 y 都会红。 */
  const m = {
    layers: [{ key: 'L0', name: '宿主', hint: '', y: 30, nodes: ['a', 'b'] }],
    nodes: [node('a', 30, 140), node('b', 30, 647)],
    edges: [{ i: 0, from: 'a', to: 'b', kind: 'live', label: '发行记录抓取（cron）' }],
    sparkSeries: {},
  };
  const g = edgeChunks(renderSvg(m))[0];
  const d = g.match(/<path data-f="path" d="([^"]+)"/)[1];
  assert.equal(d, 'M381.5,30.0 C381.5,18.0 888.5,18.0 888.5,30.0', '同层边必须走层带上方的桥');
  const tag = labelTag(g);
  const y = Number(attr(tag, 'data-ly-live'));
  assert.ok(y <= 30 - 8, '同层标签基线应在节点行上方 ≥8px，实际 ' + y);
  assert.ok(y >= 9, '同层标签不得越出 viewBox 顶部，实际 ' + y);
  assert.equal(Number(attr(tag, 'x')), 635, '同层标签应水平居中于两节点中心');
  assert.equal(attr(tag, 'text-anchor'), 'middle');
});
