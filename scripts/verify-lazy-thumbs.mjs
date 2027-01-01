/**
 * 缩略图懒加载门禁（S6 / B3）
 *
 * 7 条跑 lazy-thumbs.js 的真实逻辑（vm 里加载，与页面同一份代码）：
 * 视口外延后、进入视口才执行、无 IntersectionObserver 时直接加载、兜底定时器不会让图永久空白、
 * clear 后不再回调、统计口径。
 * 3 条静态断言：canvas.js 两处缩略图改走它、studio.html 加载顺序、模块不依赖画布状态。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererDir = path.join(root, 'src', 'desktop', 'renderer');
const src = fs.readFileSync(path.join(rendererDir, 'lazy-thumbs.js'), 'utf8');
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

function loadThumbs(options = {}) {
  const observers = [];
  const timers = [];
  class FakeIO {
    constructor(callback, opts) {
      this.callback = callback;
      this.opts = opts;
      this.targets = [];
      observers.push(this);
    }
    observe(el) { this.targets.push(el); }
    unobserve(el) { this.targets = this.targets.filter((item) => item !== el); }
    disconnect() { this.targets = []; }
  }
  const sandbox = { window: {}, console: { error: () => undefined } };
  if (options.withIO !== false) sandbox.IntersectionObserver = FakeIO;
  sandbox.setTimeout = (fn, ms) => {
    const timer = { fn, ms, cleared: false };
    timers.push(timer);
    return timer;
  };
  sandbox.clearTimeout = (timer) => { if (timer) timer.cleared = true; };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'lazy-thumbs.js' });
  return { qf: sandbox.window.qfThumbs, observers, timers };
}

const el = () => ({ src: '', tag: 'img' });

check('视口外的元素先不加载，只登记观察', () => {
  const { qf, observers } = loadThumbs();
  const img = el();
  let ran = 0;
  const deferred = qf.observe(img, () => { ran += 1; img.src = 'a.jpg'; });
  assert.equal(deferred, true);
  assert.equal(ran, 0, '未进入视口不应加载');
  assert.equal(observers[0].targets.length, 1);
  assert.equal(observers[0].opts.rootMargin, '300px');
});

check('进入视口后执行一次，并取消观察', () => {
  const { qf, observers } = loadThumbs();
  const img = el();
  qf.observe(img, () => { img.src = 'a.jpg'; });
  observers[0].callback([{ target: img, isIntersecting: true }]);
  assert.equal(img.src, 'a.jpg');
  assert.equal(observers[0].targets.length, 0, '加载后应取消观察');
  // 再回调一次不应重复加载
  img.src = '';
  observers[0].callback([{ target: img, isIntersecting: true }]);
  assert.equal(img.src, '');
});

check('没有 IntersectionObserver 时直接加载（功能优先，不因缺能力而空白）', () => {
  const { qf } = loadThumbs({ withIO: false });
  const img = el();
  const deferred = qf.setSrc(img, 'b.jpg');
  assert.equal(deferred, false);
  assert.equal(img.src, 'b.jpg');
});

check('兜底定时器触发加载：面板隐藏时也不会永久空白', () => {
  const { qf, timers } = loadThumbs();
  const img = el();
  qf.observe(img, () => { img.src = 'c.jpg'; });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 800);
  timers[0].fn();
  assert.equal(img.src, 'c.jpg');
});

check('clear 之后兜底定时器被清、观察被断开，不再回调已销毁节点', () => {
  const { qf, timers, observers } = loadThumbs();
  const img = el();
  qf.observe(img, () => { img.src = 'd.jpg'; });
  qf.clear();
  assert.equal(timers[0].cleared, true);
  assert.equal(observers[0].targets.length, 0);
  observers[0].callback([{ target: img, isIntersecting: true }]);
  assert.equal(img.src, '', 'clear 后不应再加载');
});

check('同一个回调重复登记只会加载一次', () => {
  const { qf, observers } = loadThumbs();
  const img = el();
  let ran = 0;
  qf.observe(img, () => { ran += 1; }, { timeout: 0 });
  qf.observe(img, () => { ran += 1; }, { timeout: 0 });
  observers[0].callback([{ target: img, isIntersecting: true }, { target: img, isIntersecting: true }]);
  assert.equal(ran, 1);
});

check('stats 反映实际加载与登记数', () => {
  const { qf, observers } = loadThumbs();
  const a = el();
  const b = el();
  qf.observe(a, () => undefined, { timeout: 0 });
  qf.observe(b, () => undefined, { timeout: 0 });
  // 展开成本地对象再比：vm 沙箱里的对象原型不同，直接 deepEqual 会假失败
  assert.deepEqual({ ...qf.stats() }, { loaded: 0, deferred: 2, timers: 0 });
  observers[0].callback([{ target: a, isIntersecting: true }]);
  assert.deepEqual({ ...qf.stats() }, { loaded: 1, deferred: 2, timers: 0 });
});

check('canvas.js 两处缩略图都改走懒加载（节点首帧 / 预设卡片）', () => {
  assert.match(canvasSrc, /const thumbLazy = window\.qfThumbs;/);
  assert.match(canvasSrc, /thumbLazy\.setSrc\(thumb, thumbSrc\)/);
  assert.match(canvasSrc, /thumbLazy\.observe\(thumb, load\)/);
  assert.ok(!/thumb\.src = thumbSrc;/.test(canvasSrc), '仍有直接赋 src 的旧路径');
});

check('studio.html 在 canvas.js 之前加载 lazy-thumbs.js', () => {
  const tag = htmlSrc.indexOf('./lazy-thumbs.js');
  const canvasTag = htmlSrc.indexOf('./canvas.js');
  assert.ok(tag > 0, '缺少 lazy-thumbs.js 的 script 标签');
  assert.ok(tag < canvasTag, 'lazy-thumbs.js 必须在 canvas.js 之前');
});

check('lazy-thumbs.js 不依赖画布状态（只认元素与回调）', () => {
  assert.match(src, /window\.qfThumbs = \{/);
  assert.ok(!/cv\./.test(src), '不应读画布状态');
  assert.ok(!/querySelector|innerHTML/.test(src), '不应操作画布 DOM 结构');
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
