/**
 * 连线脏区化门禁（S6 / B2）
 *
 * 这段逻辑跑在画布里（依赖真实 SVG 与事件），无法在 Node 里做等价渲染，
 * 所以这里守的是**可检查的契约**：
 *   1. drawEdges 内不再整层清空重建；
 *   2. 几何签名包含两端坐标与选中态（漏一个就会出现"拖了不动/选中不高亮"）；
 *   3. 只有签名变化才改属性，只有边真的消失才 remove；
 *   4. 层级元素被换掉时必须整体作废缓存（否则旧 group 悬空，连线直接消失）；
 *   5. 事件监听只在 createEdgeGroup 里挂（重复挂会导致一次点击触发多次断开）。
 * 行为正确性由 verify:canvas（真机 Electron，含端点断开/删除节点断线/连线选中）兜底。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'src', 'desktop', 'renderer', 'canvas.js'), 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

function region(startMark, endMark) {
  const a = src.indexOf(startMark);
  const b = a < 0 ? -1 : src.indexOf(endMark, a + startMark.length);
  if (a < 0 || b < 0) throw new Error(`找不到区域：${startMark} → ${endMark}`);
  return src.slice(a, b);
}

const drawEdgesBody = region('function drawEdges() {', 'function startConnect(');
const signatureBody = region('function edgeSignature(', 'function clearEdgeGroups(');
const updateBody = region('function updateEdgeGroup(', 'function createEdgeGroup(');
const createBody = region('function createEdgeGroup(', 'function drawEdges()');

check('drawEdges 不再整层清空重建（innerHTML / replaceChildren 都没有）', () => {
  assert.ok(!/innerHTML\s*=\s*''/.test(drawEdgesBody), '仍在清空整层');
  assert.ok(!/replaceChildren\(\)/.test(drawEdgesBody), '仍在整层替换');
  assert.match(drawEdgesBody, /const existing = edgeGroups\.get\(edge\.id\)/, '应按边 id 取缓存');
});

check('几何签名包含两端坐标与选中态', () => {
  assert.match(signatureBody, /Math\.round\(start\.x\)/, '缺起点 x');
  assert.match(signatureBody, /Math\.round\(end\.y\)/, '缺终点 y');
  assert.match(signatureBody, /selected \? 1 : 0/, '缺选中态（选中变化就不会重画）');
});

check('签名没变就不碰 DOM（改属性只在变化分支里）', () => {
  assert.match(updateBody, /if \(entry\.sig === sig\) return false;/, '缺少"没变就跳过"的短路');
  const afterGuard = updateBody.slice(updateBody.indexOf('if (entry.sig === sig) return false;'));
  assert.match(afterGuard, /setAttribute\('d'/, '路径更新应在短路之后');
});

check('路径、端点、中点断开按钮三处几何都随签名更新', () => {
  assert.match(updateBody, /entry\.path\.setAttribute\('d', curve\(start, end\)\)/);
  assert.match(updateBody, /entry\.ends\[0\]\.setAttribute\('transform'/);
  assert.match(updateBody, /entry\.ends\[1\]\.setAttribute\('transform'/);
  assert.match(updateBody, /entry\.kill\.setAttribute\('transform'/);
});

check('只有边真的消失才 remove，其余复用节点', () => {
  assert.match(drawEdgesBody, /alive\.add\(edge\.id\)/);
  assert.match(drawEdgesBody, /\[\.\.\.edgeGroups\.keys\(\)\]\.forEach\(\(id\) => \{/);
  assert.match(drawEdgesBody, /if \(alive\.has\(id\)\) return;/);
  assert.match(drawEdgesBody, /entry\.group\.remove\(\)/);
});

check('层级元素被换掉时整体作废缓存（避免旧 group 悬空）', () => {
  assert.match(drawEdgesBody, /if \(edgeLayerEl !== g\) \{/, '缺少层级变化检测');
  assert.match(drawEdgesBody, /edgeGroups\.clear\(\);\s*\n\s*edgeLayerEl = g;/, '层级变化时应清缓存');
});

check('隐藏连线时清空缓存，不留残影', () => {
  assert.match(drawEdgesBody, /if \(!canvasPrefs\(\)\.showEdges \|\| ensureSettings\(\)\.edges === 'hidden'\) \{\s*\n\s*clearEdgeGroups\(\);/);
});

check('事件监听只在创建时挂一次（避免一次点击触发多次断开）', () => {
  const createAdds = (createBody.match(/addEventListener/g) || []).length;
  const updateAdds = (updateBody.match(/addEventListener/g) || []).length;
  assert.ok(createAdds >= 4, `创建应挂 4 类监听，实际 ${createAdds}`);
  assert.equal(updateAdds, 0, '更新路径里不应再挂监听');
  assert.ok(!/addEventListener/.test(drawEdgesBody), 'drawEdges 里不应挂监听');
});

check('缓存以边 id 为键，断开后不残留', () => {
  assert.match(drawEdgesBody, /edgeGroups\.set\(edge\.id, createEdgeGroup/);
  assert.match(drawEdgesBody, /edgeGroups\.delete\(id\)/);
  assert.match(src, /const edgeGroups = new Map\(\);/, '缺少模块级缓存');
});

check('分组框同样脏区化：不清层、按分组 id 缓存、签名没变不动 style', () => {
  const groupsBody = region('/* ── 分组框脏区化（B2 续） ──', 'function pruneGroups()');
  assert.ok(!/innerHTML\s*=\s*''/.test(groupsBody), '分组层仍在整层清空');
  assert.match(groupsBody, /const groupFrames = new Map\(\);/, '缺少分组缓存');
  assert.match(groupsBody, /if \(existing\.sig === sig\) return;/, '缺少"没变就跳过"');
  assert.match(groupsBody, /const sig = `\$\{left\},\$\{top\},\$\{width\},\$\{height\}`/, '签名应含位置与尺寸');
  assert.match(groupsBody, /if \(groupLayerEl !== layer\) \{/, '缺少层级变化检测');
  assert.match(groupsBody, /\[\.\.\.groupFrames\.keys\(\)\]\.forEach\(\(gid\) => \{/, '缺少消失分组的清理');
  assert.match(groupsBody, /if \(alive\.has\(gid\)\) return;/, '清理前应先判断是否还活着');
});

check('分组签名取整（亚像素抖动不该触发重排）', () => {
  const groupsBody = region('/* ── 分组框脏区化（B2 续） ──', 'function pruneGroups()');
  assert.match(groupsBody, /const left = Math\.round\(box\.minX - 10\);/, '取整缺失会导致每帧都改 style');
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
