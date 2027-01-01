/**
 * 启动度量门禁（S0）：验证打点逻辑本身正确，并确认五处打点没有被后续改动悄悄删掉。
 * 前 8 条跑 perf.ts 的真实逻辑，后 6 条是对接线文件的静态断言。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendCappedLog,
  createPerfTrace,
  firstOutOfOrder,
  PERF_MAX_ENTRIES,
  PERF_STAGES,
} from '../src/desktop/perf.ts';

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

/* ── 逻辑：打点与间隔 ── */
const t0 = 1_000_000;
const trace = createPerfTrace(t0);
trace.mark('process-start', 'main', t0);
trace.mark('app-ready', 'main', t0 + 420);
trace.mark('window-created', 'main', t0 + 500);

check('mark 记录相对启动偏移与相对上一个点的间隔', () => {
  const list = trace.entries();
  assert.equal(list.length, 3);
  assert.equal(list[1].sinceStart, 420);
  assert.equal(list[1].gap, 420);
  assert.equal(list[2].sinceStart, 500);
  assert.equal(list[2].gap, 80);
});

check('同名同侧重复打点被吞掉，成为重复初始化的探针', () => {
  const before = trace.entries().length;
  const second = trace.mark('app-ready', 'main', t0 + 900);
  assert.equal(second, null);
  assert.equal(trace.entries().length, before);
});

check('同名但不同侧各自保留一条', () => {
  trace.mark('first-interactive', 'renderer', t0 + 1200);
  trace.mark('first-interactive', 'main', t0 + 1300);
  const hits = trace.entries().filter((entry) => entry.name === 'first-interactive');
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map((entry) => entry.side).sort(), ['main', 'renderer']);
});

check('空名字不打点，避免污染日志', () => {
  const before = trace.entries().length;
  assert.equal(trace.mark('   '), null);
  assert.equal(trace.entries().length, before);
});

check('环形缓冲按上限丢弃最早的点', () => {
  const small = createPerfTrace(t0, { max: 3 });
  for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) small.mark(name, 'main', t0 + index * 10);
  const names = small.entries().map((entry) => entry.name);
  assert.deepEqual(names, ['b', 'c', 'd']);
});

check('阶段顺序单调时 firstOutOfOrder 返回 null', () => {
  const ordered = createPerfTrace(t0);
  PERF_STAGES.forEach((name, index) => ordered.mark(name, 'main', t0 + index * 100));
  assert.equal(firstOutOfOrder(ordered.entries()), null);
});

check('实测启动序列被判为单调（window-loaded 在首帧之后是正常现象）', () => {
  // 2027-01-01 真机测得：同步脚本阻塞 load 事件，故 window-loaded 最晚
  const observed = [
    { name: 'process-start', side: 'main', at: 0, sinceStart: 0, gap: 0 },
    { name: 'app-ready', side: 'main', at: 271, sinceStart: 271, gap: 271 },
    { name: 'window-created', side: 'main', at: 407, sinceStart: 407, gap: 136 },
    { name: 'first-interactive', side: 'renderer', at: 6371, sinceStart: 6371, gap: 5964 },
    { name: 'canvas-first-frame', side: 'renderer', at: 6439, sinceStart: 6439, gap: 68 },
    { name: 'window-loaded', side: 'main', at: 6450, sinceStart: 6450, gap: 11 },
  ];
  assert.equal(firstOutOfOrder(observed), null);
  assert.ok(PERF_STAGES.indexOf('window-loaded') > PERF_STAGES.indexOf('canvas-first-frame'));
});

check('阶段顺序被颠倒时能定位到违规点', () => {
  const bad = createPerfTrace(t0);
  bad.mark('app-ready', 'main', t0 + 100);
  bad.mark('process-start', 'main', t0 + 200);
  const offender = firstOutOfOrder(bad.entries());
  assert.ok(offender);
  assert.equal(offender.name, 'process-start');
});

check('偏移倒退（时钟回拨或乱序上报）能被识别', () => {
  const entries = [
    { name: 'app-ready', side: 'main', at: 2_000, sinceStart: 500, gap: 500 },
    { name: 'window-created', side: 'main', at: 1_900, sinceStart: 400, gap: 0 },
  ];
  const offender = firstOutOfOrder(entries);
  assert.ok(offender);
  assert.equal(offender.name, 'window-created');
});

check('日志只保留最后 N 行，不会无限增长', () => {
  const existing = Array.from({ length: 5 }, (_, i) => `旧行${i}`).join('\n');
  const merged = appendCappedLog(existing, '新行A\n新行B', 4);
  const lines = merged.trim().split('\n');
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.slice(-2), ['新行A', '新行B']);
});

check('report 文本带阶段名与毫秒偏移', () => {
  const text = trace.report();
  assert.match(text, /process-start/);
  assert.match(text, /app-ready/);
  assert.match(text, /ms/);
});

check('日志上限常量为 200', () => assert.equal(PERF_MAX_ENTRIES, 200));

/* ── 静态：五处打点仍然接在真实启动路径上 ── */
const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const mainSrc = read('src/desktop/main.ts');
const studioSrc = read('src/desktop/renderer/studio.js');
const canvasSrc = read('src/desktop/renderer/canvas.js');
const preloadSrc = read('src/desktop/preload.ts');
const channelsSrc = read('src/desktop/bridge/channels.ts');

check('主进程四处打点齐全：process-start / app-ready / window-created / window-loaded', () => {
  for (const name of ['process-start', 'app-ready', 'window-created', 'window-loaded']) {
    assert.match(mainSrc, new RegExp(`perf\\.mark\\('${name}'\\)`), `缺少 ${name}`);
  }
});

check('主进程注册了渲染层打点通道，并在画布首帧时立刻落盘', () => {
  assert.match(mainSrc, /CH_IPC\.perfMark/);
  assert.match(mainSrc, /entry\.name === 'canvas-first-frame'.*flushPerfReport/s);
  assert.match(mainSrc, /appendCappedLog\(existing, block, PERF_MAX_ENTRIES\)/);
});

check('重复落盘会被去重（首帧与兜底超时不会写两段一样的内容）', () => {
  assert.match(mainSrc, /existing\.trim\(\)\.endsWith\(block\)/);
});

check('渲染层首屏可交互在双帧后打点（不是 DOMContentLoaded 就记）', () => {
  assert.match(studioSrc, /requestAnimationFrame\(\(\) => requestAnimationFrame\(\(\) => \{[\s\S]{0,120}first-interactive/);
});

check('画布首帧只打一次，有显式守卫', () => {
  assert.match(canvasSrc, /if \(!cv\.firstFrameMarked[\s\S]{0,200}canvas-first-frame/);
});

check('preload 暴露 perfMark，且通道名已登记', () => {
  assert.match(preloadSrc, /perfMark: \(name: string\) => ipcRenderer\.invoke\(CH_IPC\.perfMark/);
  assert.match(channelsSrc, /perfMark: 'perf:mark'/);
});

check('打点失败不影响启动（渲染层调用带 catch）', () => {
  const calls = studioSrc.match(/api\.perfMark\([^)]*\)\.catch\(/g) || [];
  assert.ok(calls.length >= 1, '首屏打点缺少 catch');
  assert.match(canvasSrc, /api\.perfMark\('canvas-first-frame'\)\.catch\(/);
});

/* ── 静态：UI 偏好已从 localStorage 迁走（file:// 下它会同步阻塞数秒） ── */
const assistantSrc = read('src/desktop/renderer/assistant.js');
const prefsSrc = read('src/desktop/renderer/prefs-renderer.js');
const htmlSrc = read('src/desktop/renderer/studio.html');

check('渲染层三个主脚本不再直接读写 localStorage', () => {
  for (const [name, src] of [['studio.js', studioSrc], ['canvas.js', canvasSrc], ['assistant.js', assistantSrc]]) {
    const hits = src.match(/localStorage\.(get|set|remove)Item\(/g) || [];
    assert.equal(hits.length, 0, `${name} 仍有 ${hits.length} 处 localStorage 调用`);
  }
});

// 迁移后基线：studio 4 + canvas 6 + assistant 4 = 14。
// 期望值写死而不是区间：有人多写或少写调用点时必须立刻红，避免偏好绕过 qfPrefs 直连 localStorage。
check('偏好走 window.qfPrefs，且调用点数量与迁移后基线一致（14 处）', () => {
  const total = [studioSrc, canvasSrc, assistantSrc]
    .map((src) => (src.match(/window\.qfPrefs\.(get|set)\(/g) || []).length)
    .reduce((sum, n) => sum + n, 0);
  assert.equal(total, 14);
});

check('prefs-renderer 优先用主进程快照，localStorage 仅作兜底', () => {
  assert.match(prefsSrc, /prefGet/);
  assert.match(prefsSrc, /window\.qfPrefs = \{/);
  assert.match(prefsSrc, /hasBridge \? bridge\.prefGet/);
});

check('preload 用一次性同步 IPC 取快照，写入异步送出', () => {
  assert.match(preloadSrc, /ipcRenderer\.sendSync\(CH_IPC\.prefsLoad\)/);
  assert.match(preloadSrc, /prefSet: \(key: string, value: string\)/);
  assert.match(preloadSrc, /ipcRenderer\.send\(CH_IPC\.prefsSave/);
});

check('主进程把偏好落在 userData/renderer-prefs.json，读写分离', () => {
  assert.match(mainSrc, /renderer-prefs\.json/);
  assert.match(mainSrc, /ipcMain\.on\(CH_IPC\.prefsLoad/);
  assert.match(mainSrc, /ipcMain\.on\(CH_IPC\.prefsSave/);
});

check('页面在业务脚本之前先加载度量与偏好两个引导脚本', () => {
  const perfAt = htmlSrc.indexOf('perf-renderer.js');
  const prefsAt = htmlSrc.indexOf('prefs-renderer.js');
  const studioAt = htmlSrc.indexOf('./studio.js');
  assert.ok(perfAt > 0 && prefsAt > perfAt, 'perf-renderer 必须先于 prefs-renderer');
  assert.ok(studioAt > prefsAt, '引导脚本必须先于 studio.js');
});

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exitCode = 1;
