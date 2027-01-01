/**
 * 画布交互帧门禁（S3 / B1）
 *
 * 前 6 条跑 frame-batch.js 的真实逻辑（在 vm 里加载，和页面里跑的是同一份代码）：
 * 验证「同 key 一帧一次」「跨 key 保序」「帧内再调度推到下一帧」「任务抛错不拖垮同帧其他任务」，
 * 并用 2 秒、120Hz 指针事件的合成事件流统计合并率。
 *
 * 后 8 条是对 canvas.js / studio.html 接线的静态断言：确认拖拽、缩放、平移真的走了合并器，
 * 而不是又退回「每个事件整层重建」。
 *
 * 诚实边界：本脚本量的是「事件 → 重活执行次数」的合并率，不是 GPU 帧率。
 * 真实平均帧间隔/长帧次数必须在真机窗口里测（渲染进程有 GPU 与合成器，Node 里没有），
 * 因此这里不打印任何 FPS 数字，避免把合成数据当成成绩。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererDir = path.join(root, 'src', 'desktop', 'renderer');
const batchSrc = fs.readFileSync(path.join(rendererDir, 'frame-batch.js'), 'utf8');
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

/** 在 vm 沙箱里加载帧合并器：requestAnimationFrame 换成可手动驱动的队列 */
function loadScheduler() {
  const frames = [];
  const errors = [];
  const sandbox = {
    window: {},
    requestAnimationFrame: (fn) => {
      frames.push(fn);
      return frames.length;
    },
    console: { error: (...args) => errors.push(args), log: () => undefined },
  };
  vm.createContext(sandbox);
  vm.runInContext(batchSrc, sandbox, { filename: 'frame-batch.js' });
  /** 驱动一帧：把当前挂起的回调全部执行（模拟浏览器每帧一次） */
  const runFrame = () => {
    const batch = frames.splice(0, frames.length);
    batch.forEach((fn) => fn());
  };
  return { qf: sandbox.window.qfFrame, frames, runFrame, errors };
}

function region(src, startMark, endMark) {
  const a = src.indexOf(startMark);
  const b = a < 0 ? -1 : src.indexOf(endMark, a + startMark.length);
  if (a < 0 || b < 0) throw new Error(`找不到区域：${startMark} → ${endMark}`);
  return src.slice(a, b);
}

/* ── 逻辑：合并器本身 ── */

check('同一帧内同 key 多次调度只执行一次，且只挂一个 rAF', () => {
  const { qf, frames, runFrame } = loadScheduler();
  let runs = 0;
  qf.schedule('drag', () => { runs += 1; });
  qf.schedule('drag', () => { runs += 1; });
  qf.schedule('drag', () => { runs += 1; });
  assert.equal(frames.length, 1, '重复调度不应重复挂 rAF');
  assert.equal(runs, 0, '未到帧不该执行');
  runFrame();
  assert.equal(runs, 1, '一帧只应执行一次');
  assert.equal(qf.busy(), false, '执行完应清空队列');
  assert.equal(frames.length, 0, '执行完不应再挂 rAF');
});

check('跨 key 各自执行，顺序按首次调度，同 key 保留最后一次', () => {
  const { qf, runFrame } = loadScheduler();
  const order = [];
  qf.schedule('drag', () => order.push('drag#1'));
  qf.schedule('view', () => order.push('view'));
  qf.schedule('drag', () => order.push('drag#2'));
  // pending() 返回的是 vm 沙箱里的数组，展开成本地数组再比，避免原型不同导致的假失败
  assert.deepEqual([...qf.pending()], ['drag', 'view']);
  runFrame();
  assert.deepEqual(order, ['drag#2', 'view']);
});

check('帧任务内部再调度属于下一帧，不会被本帧重复执行', () => {
  const { qf, runFrame } = loadScheduler();
  const hits = [];
  qf.schedule('outer', () => {
    hits.push('outer');
    qf.schedule('inner', () => hits.push('inner'));
  });
  runFrame();
  assert.deepEqual(hits, ['outer']);
  assert.deepEqual([...qf.pending()], ['inner']);
  runFrame();
  assert.deepEqual(hits, ['outer', 'inner']);
});

check('单个任务抛错不拖垮同帧其他任务，且错误被记录', () => {
  const { qf, runFrame, errors } = loadScheduler();
  let survivor = false;
  qf.schedule('boom', () => { throw new Error('帧任务炸了'); });
  qf.schedule('ok', () => { survivor = true; });
  runFrame();
  assert.equal(survivor, true);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][1] && errors[0][1].message), /帧任务炸了/);
});

check('非函数任务被忽略，不会污染队列', () => {
  const { qf, runFrame, frames } = loadScheduler();
  qf.schedule('bad', null);
  qf.schedule('bad2', 42);
  assert.equal(qf.busy(), false);
  assert.equal(frames.length, 0);
  runFrame();
});

check('2 秒拖拽的合并率：120Hz 指针事件下重活从 240 次降到 120 次', () => {
  const { qf, runFrame } = loadScheduler();
  const FPS = 60;
  const SECONDS = 2;
  const FRAMES = FPS * SECONDS;
  let heavy = 0;
  let events = 0;
  // 第一组：触控板级 120Hz 指针事件（每帧 2 个）
  for (let frame = 0; frame < FRAMES; frame += 1) {
    for (let i = 0; i < 2; i += 1) {
      events += 1;
      qf.schedule('drag', () => { heavy += 1; });
    }
    runFrame();
  }
  assert.equal(heavy, FRAMES, '合并后每帧应恰好执行一次重活');
  assert.equal(events, 240);
  console.log(`     120Hz 事件：${SECONDS}s 内 ${events} 次事件 → ${heavy} 次重活（削减 ${((1 - heavy / events) * 100).toFixed(1)}%）`);

  // 第二组：高频设备 1000Hz（每帧约 16 个事件），验证合并不随事件数劣化
  let heavy2 = 0;
  let events2 = 0;
  for (let frame = 0; frame < FRAMES; frame += 1) {
    for (let i = 0; i < 16; i += 1) {
      events2 += 1;
      qf.schedule('drag', () => { heavy2 += 1; });
    }
    runFrame();
  }
  assert.equal(heavy2, FRAMES, '高频设备下每帧仍然只执行一次');
  console.log(`     1000Hz 事件：${SECONDS}s 内 ${events2} 次事件 → ${heavy2} 次重活（削减 ${((1 - heavy2 / events2) * 100).toFixed(1)}%）`);
});

/* ── 静态：接线是否真的用上了合并器 ── */

check('studio.html 在 canvas.js 之前加载 frame-batch.js（CSP 下只能走外部脚本）', () => {
  const batchTag = htmlSrc.indexOf('./frame-batch.js');
  const canvasTag = htmlSrc.indexOf('./canvas.js');
  assert.ok(batchTag > 0, '缺少 frame-batch.js 的 script 标签');
  assert.ok(canvasTag > 0, '缺少 canvas.js 的 script 标签');
  assert.ok(batchTag < canvasTag, 'frame-batch.js 必须在 canvas.js 之前加载');
  assert.ok(!/<script>[^<]*qfFrame/.test(htmlSrc), '不应出现内联脚本（会被 CSP 拒绝）');
});

check('applyView 只同步画 transform，小地图与选框条合并到帧尾', () => {
  const body = region(canvasSrc, 'function applyView(', '/* ── 小地图 ──');
  assert.match(body, /paintViewTransform\(\)/, 'applyView 应同步绘制变换');
  assert.match(body, /frameBatch\.schedule\('view', paintViewOverlays\)/, '重活应交给帧合并器');
  assert.ok(!/drawMini\(\)/.test(body), 'applyView 内不应同步重绘小地图');
  assert.ok(!/updateSelbar\(\)/.test(body), 'applyView 内不应同步刷新选框条');
});

check('视图变换只有一处写入点（拖拽/缩放不会各自改 style.transform）', () => {
  const hits = canvasSrc.match(/wd\(\)\.style\.transform/g) || [];
  assert.equal(hits.length, 1, `style.transform 应集中在 paintViewTransform，实际 ${hits.length} 处`);
  const body = region(canvasSrc, 'function paintViewTransform(', 'function paintViewOverlays(');
  assert.match(body, /style\.transform/);
});

check('节点拖拽：每帧只重建一次连线/分组/参考线，且松手前落地最后一帧', () => {
  const body = region(canvasSrc, 'function startDrag(', 'function startResize(');
  assert.match(body, /frameBatch\.schedule\('drag', paintDragFrame\)/, 'move 应调度帧任务');
  assert.match(body, /function paintDragFrame\(\)/, '缺少帧任务函数');
  const heavyCalls = body.match(/drawEdges\(\)/g) || [];
  assert.equal(heavyCalls.length, 1, `drawEdges 应只在帧任务里出现，实际 ${heavyCalls.length} 处`);
  assert.equal((body.match(/drawGroups\(\)/g) || []).length, 1, 'drawGroups 应只在帧任务里出现');
  assert.equal((body.match(/positionEditorCards\(\)/g) || []).length, 1, 'positionEditorCards 应只在帧任务里出现');
  assert.match(body, /frameBatch\.flush\(\)/, '松手时应先落地待执行帧');
  // 节点元素按 id 缓存，避免每个事件做 N 次属性选择器查询
  assert.match(body, /const elementOf = \(id\) =>/, '拖拽应缓存节点元素引用');
});

check('节点缩放：强制布局的 offsetWidth 与连线重建都合到帧尾', () => {
  const body = region(canvasSrc, 'function startResize(', '/* ── 视图交互 ──');
  assert.match(body, /frameBatch\.schedule\('resize', paintResizeFrame\)/, 'move 应调度帧任务');
  assert.match(body, /function paintResizeFrame\(\)/, '缺少帧任务函数');
  const moveBody = region(body, 'const move = (e) =>', 'function paintResizeFrame(');
  assert.ok(!/el\.offsetWidth/.test(moveBody), 'move 内不应同步量 offsetWidth（会强制布局）');
  assert.equal((body.match(/el\.offsetWidth/g) || []).length, 2, 'offsetWidth 只应出现在帧任务与收尾各一次');
  assert.match(body, /frameBatch\.flush\(\)/, '松手时应先落地待执行帧');
});

check('平移与缩放仍走 applyView（不绕过合并器）', () => {
  const pan = region(canvasSrc, "view.addEventListener('mousedown'", "view.addEventListener('wheel'");
  assert.match(pan, /applyView\(\)/, '平移应调用 applyView');
  const wheel = region(canvasSrc, "view.addEventListener('wheel'", "view.addEventListener('dblclick'");
  assert.match(wheel, /applyView\(\)/, '滚轮平移应调用 applyView');
  assert.match(wheel, /zoomAt\(/, 'Ctrl+滚轮应走 zoomAt');
  const zoom = region(canvasSrc, 'function zoomAt(', '/* ── 历史 ──');
  assert.match(zoom, /applyView\(\)/, 'zoomAt 应调用 applyView');
});

check('连线重建用节点索引，不再每条边 find 一次', () => {
  const body = region(canvasSrc, 'function drawEdges(', 'function startConnect(');
  assert.match(body, /const byId = new Map\(cv\.nodes\.map\(\(n\) => \[n\.id, n\]\)\);/, '缺少节点索引');
  assert.ok(!/cv\.nodes\.find\(\(n\) => n\.id === edge\.from\)/.test(body), '仍存在按边线性查找起点');
  assert.ok(!/cv\.nodes\.find\(\(n\) => n\.id === edge\.to\)/.test(body), '仍存在按边线性查找终点');
});

check('frame-batch.js 是纯调度器（不碰 DOM、不依赖 canvas）', () => {
  assert.match(batchSrc, /window\.qfFrame = \{/);
  assert.match(batchSrc, /requestAnimationFrame/);
  assert.ok(!/document\./.test(batchSrc), '调度器不应操作 DOM');
  assert.ok(!/querySelector|createElement|innerHTML/.test(batchSrc), '调度器不应做渲染');
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
