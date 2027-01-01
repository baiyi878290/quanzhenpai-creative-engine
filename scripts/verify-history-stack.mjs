/**
 * 撤销栈门禁（S6 / B4）
 *
 * 前 10 条在 vm 里跑 history-stack.js 的真实逻辑（与页面同一份代码）：
 * 条数上限、体积上限、去重、撤销分支丢弃、端点保护。
 * 后 3 条是静态断言：canvas.js 真的换用了它，没有继续用「数组 shift 60 条」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererDir = path.join(root, 'src', 'desktop', 'renderer');
const stackSrc = fs.readFileSync(path.join(rendererDir, 'history-stack.js'), 'utf8');
const canvasSrc = fs.readFileSync(path.join(rendererDir, 'canvas.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(rendererDir, 'studio.html'), 'utf8');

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

function loadHistory() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(stackSrc, sandbox, { filename: 'history-stack.js' });
  return sandbox.window.qfHistory;
}

const snap = (label) => JSON.stringify({ label });

check('内容与当前相同时不占条目（拖拽结束常见"位置没变"）', () => {
  const h = loadHistory();
  const stack = h.create();
  assert.equal(h.push(stack, snap('a')), true);
  assert.equal(h.push(stack, snap('a')), false);
  assert.equal(h.stats(stack).entries, 1);
  assert.equal(h.stats(stack).bytes, snap('a').length * 2);
});

check('push 之后 current 是最后一条，undo/redo 顺序正确', () => {
  const h = loadHistory();
  const stack = h.create();
  h.push(stack, snap('a'));
  h.push(stack, snap('b'));
  assert.equal(h.current(stack), snap('b'));
  assert.equal(h.undo(stack), snap('a'));
  assert.equal(h.redo(stack), snap('b'));
});

check('端点保护：撤销到底、重做到顶都返回 null 而不是抛错或越界', () => {
  const h = loadHistory();
  const stack = h.create();
  h.push(stack, snap('only'));
  assert.equal(h.canUndo(stack), false);
  assert.equal(h.undo(stack), null);
  assert.equal(h.redo(stack), null);
  assert.equal(h.current(stack), snap('only'));
});

check('撤销后再产生新操作：重做分支被丢弃且字节同步回收', () => {
  const h = loadHistory();
  const stack = h.create();
  h.push(stack, snap('a'));
  h.push(stack, snap('b'));
  h.push(stack, snap('c'));
  const before = h.stats(stack).bytes;
  h.undo(stack);
  const afterUndo = h.stats(stack).bytes;
  assert.equal(afterUndo, before, '撤销本身不该改内存占用');
  h.push(stack, snap('d'));
  const stats = h.stats(stack);
  assert.equal(stats.entries, 3, 'a / b / d');
  assert.equal(h.canRedo(stack), false, 'c 的重做分支应被丢掉');
  assert.equal(h.current(stack), snap('d'));
  assert.ok(stats.bytes < before + snap('d').length * 2);
});

check('条数上限：超过后丢最旧的一条，index 同步左移', () => {
  const h = loadHistory();
  const stack = h.create({ maxEntries: 3 });
  ['a', 'b', 'c', 'd'].forEach((label) => h.push(stack, snap(label)));
  const stats = h.stats(stack);
  assert.equal(stats.entries, 3);
  assert.equal(stats.dropped, 1);
  assert.equal(h.current(stack), snap('d'));
  assert.equal(h.undo(stack), snap('c'));
  assert.equal(h.undo(stack), snap('b'));
  assert.equal(h.undo(stack), null, 'a 已被丢弃，撤销应到底');
});

check('体积上限：大快照只保留最近几条，总字节不超上限', () => {
  const h = loadHistory();
  const stack = h.create({ maxBytes: 64 * 1024, maxEntries: 40 });
  const big = 'x'.repeat(10 * 1024); // 20KB/条
  for (let i = 0; i < 10; i += 1) h.push(stack, `${big}${i}`);
  const stats = h.stats(stack);
  assert.ok(stats.bytes <= stack.maxBytes, `实际 ${stats.bytes} 字节`);
  assert.ok(stats.entries <= 4, `实际 ${stats.entries} 条`);
  assert.ok(stats.dropped > 0, '应有丢弃记录');
});

check('永远保留当前条目：体积上限再小也不会把正在看的状态删掉', () => {
  const h = loadHistory();
  const stack = h.create({ maxBytes: 64 * 1024, maxEntries: 2 });
  const huge = 'y'.repeat(200 * 1024); // 单条就超上限
  h.push(stack, `${huge}-1`);
  h.push(stack, `${huge}-2`);
  assert.equal(h.stats(stack).entries, 1, '只应剩当前一条');
  assert.equal(h.current(stack), `${huge}-2`);
  assert.equal(h.stats(stack).index, 0);
});

check('reset 回到单帧，bytes 与丢弃计数归零', () => {
  const h = loadHistory();
  const stack = h.create({ maxEntries: 2 });
  ['a', 'b', 'c'].forEach((label) => h.push(stack, snap(label)));
  h.reset(stack, snap('fresh'));
  const stats = h.stats(stack);
  assert.equal(stats.entries, 1);
  assert.equal(stats.index, 0);
  assert.equal(stats.dropped, 0);
  assert.equal(stats.bytes, snap('fresh').length * 2);
  assert.equal(h.current(stack), snap('fresh'));
});

check('非法快照（空串/非字符串）被忽略，不会把栈写坏', () => {
  const h = loadHistory();
  const stack = h.create();
  assert.equal(h.push(stack, ''), false);
  assert.equal(h.push(stack, null), false);
  assert.equal(h.push(stack, 42), false);
  assert.equal(h.stats(stack).entries, 0);
  assert.equal(h.current(stack), null);
});

check('stats / sizeOf 口径一致（字节按 UTF-16 字符数 ×2 估算）', () => {
  const h = loadHistory();
  const stack = h.create();
  h.push(stack, snap('abc'));
  assert.equal(h.sizeOf(snap('abc')), snap('abc').length * 2);
  assert.equal(h.stats(stack).bytes, h.sizeOf(snap('abc')));
});

check('studio.html 在 canvas.js 之前加载 history-stack.js', () => {
  const stackTag = htmlSrc.indexOf('./history-stack.js');
  const canvasTag = htmlSrc.indexOf('./canvas.js');
  assert.ok(stackTag > 0, '缺少 history-stack.js 的 script 标签');
  assert.ok(stackTag < canvasTag, 'history-stack.js 必须在 canvas.js 之前');
});

check('canvas.js 已换用撤销栈：不再有 hIndex 与"60 条 shift"', () => {
  assert.ok(!/cv\.hIndex/.test(canvasSrc), '仍残留 cv.hIndex');
  assert.ok(!/history\.push\(snap\)/.test(canvasSrc), '仍在自己 push 数组');
  assert.ok(!/cv\.history\.length > 60/.test(canvasSrc), '仍是只限条数的旧逻辑');
  assert.match(canvasSrc, /const historyStack = window\.qfHistory;/);
  assert.match(canvasSrc, /historyStack\.push\(cv\.history, snapshot\(\)\)/);
  assert.match(canvasSrc, /historyStack\.undo\(cv\.history\)/);
  assert.match(canvasSrc, /historyStack\.redo\(cv\.history\)/);
  assert.match(canvasSrc, /historyStack\.reset\(cv\.history, snapshot\(\)\)/);
});

check('history-stack.js 是纯数据结构（不碰 DOM、不依赖画布）', () => {
  assert.match(stackSrc, /window\.qfHistory = \{/);
  assert.ok(!/document\./.test(stackSrc), '不应操作 DOM');
  assert.ok(!/querySelector|createElement|innerHTML/.test(stackSrc), '不应做渲染');
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
