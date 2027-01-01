/**
 * 长任务进度门禁（S6 / C5）
 *
 * 12 条跑 taskProgress.ts 的真实逻辑：同键复用、阶段与百分比、null 不伪造、完成/失败、
 * 保留条数、排序、广播回调、快照隔离。
 * 4 条静态断言：主进程广播到窗口、通道与 preload、渲染层只画一处、两处真实接线。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskProgress } from '../src/desktop/taskProgress.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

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

check('start 登记进行中任务，默认 percent 为 null（不伪造进度）', () => {
  const hub = new TaskProgress();
  const task = hub.start('pack:models', '安装能力包');
  const snapshot = hub.get('pack:models');
  assert.equal(snapshot.state, 'running');
  assert.equal(snapshot.percent, null);
  assert.equal(snapshot.title, '安装能力包');
  task.update({ phase: '下载中' });
  assert.equal(hub.get('pack:models').phase, '下载中');
});

check('同一个键重复 start 复用同一条，不会刷出多行', () => {
  const hub = new TaskProgress();
  hub.start('k', '任务');
  hub.start('k', '任务');
  assert.equal(hub.list().length, 1);
  assert.equal(hub.runningCount(), 1);
});

check('百分比夹到 0–100 并取整', () => {
  const hub = new TaskProgress();
  const task = hub.start('k', '任务');
  task.update({ percent: 150 });
  assert.equal(hub.get('k').percent, 100);
  task.update({ percent: -20 });
  assert.equal(hub.get('k').percent, 0);
  task.update({ percent: 33.6 });
  assert.equal(hub.get('k').percent, 34);
  task.update({ percent: null });
  assert.equal(hub.get('k').percent, null, '显式 null 应恢复不确定态');
});

check('done 收尾：state=done、percent=100、记录结束时间', () => {
  const hub = new TaskProgress({ now: () => 1000 });
  const task = hub.start('k', '任务');
  task.done('已解压 431MB');
  const snapshot = hub.get('k');
  assert.equal(snapshot.state, 'done');
  assert.equal(snapshot.percent, 100);
  assert.equal(snapshot.detail, '已解压 431MB');
  assert.equal(snapshot.endedAt, 1000);
});

check('fail 记录错误原文，不再接受后续更新', () => {
  const hub = new TaskProgress();
  const task = hub.start('k', '任务');
  task.fail('解压失败：tar exit 2');
  assert.equal(hub.get('k').state, 'error');
  assert.match(hub.get('k').detail, /tar exit 2/);
  task.update({ percent: 50 });
  assert.equal(hub.get('k').percent, null, '失败后不应再被更新');
});

check('进行中的任务排在最前，已完成按结束时间倒序', () => {
  let clock = 0;
  const hub = new TaskProgress({ now: () => (clock += 100) });
  const a = hub.start('a', 'A');
  a.done();
  const b = hub.start('b', 'B');
  b.done();
  hub.start('c', 'C');
  assert.deepEqual(hub.list().map((task) => task.key), ['c', 'b', 'a']);
});

check('保留条数：只留最近 N 条已完成，进行中的全留', () => {
  let clock = 0;
  const hub = new TaskProgress({ now: () => (clock += 10), keepFinished: 2 });
  ['a', 'b', 'c', 'd'].forEach((key) => hub.start(key, key).done());
  hub.start('running', '还在跑');
  const keys = hub.list().map((task) => task.key);
  assert.ok(keys.includes('running'));
  assert.equal(keys.filter((key) => key !== 'running').length, 2, `实际 ${keys.join(',')}`);
});

check('onChange 每次状态变化都广播，且给的是快照', () => {
  const seen = [];
  const hub = new TaskProgress({ onChange: (tasks) => seen.push(tasks) });
  const task = hub.start('k', '任务');
  task.update({ phase: '解压中' });
  task.done();
  assert.ok(seen.length >= 3, `实际 ${seen.length} 次`);
  seen.at(-1)[0].title = '被篡改';
  assert.equal(hub.get('k').title, '任务');
});

check('失败后允许重新 start 重新跑（重试不卡在 error）', () => {
  const hub = new TaskProgress();
  hub.start('k', '任务').fail('第一次失败');
  const again = hub.start('k', '任务');
  assert.equal(hub.get('k').state, 'running');
  again.done();
  assert.equal(hub.get('k').state, 'done');
});

check('runningCount 反映进行中数量', () => {
  const hub = new TaskProgress();
  hub.start('a', 'A');
  hub.start('b', 'B');
  hub.start('b', 'B');
  assert.equal(hub.runningCount(), 2);
  hub.start('a', 'A').done();
  assert.equal(hub.runningCount(), 1);
});

check('空标题回退到键名（不会出现空白行）', () => {
  const hub = new TaskProgress();
  hub.start('share:p1', '');
  assert.equal(hub.get('share:p1').title, 'share:p1');
});

check('主进程把进度广播到所有窗口，并暴露列表接口', () => {
  const main = read('src/desktop/main.ts');
  assert.match(main, /new TaskProgress\(/);
  assert.match(main, /BrowserWindow\.getAllWindows\(\)\.forEach\(\(win\) => \{/);
  assert.match(main, /win\.webContents\.send\(CH_IPC\.progressUpdate, tasks\)/);
  assert.match(main, /ipcMain\.handle\(CH_IPC\.progressList/);
});

check('通道与 preload 暴露 progressUpdate / progressList / onProgress', () => {
  const channels = read('src/desktop/bridge/channels.ts');
  assert.ok(channels.includes("progressUpdate: 'progress:update'"));
  assert.ok(channels.includes("progressList: 'progress:list'"));
  const preload = read('src/desktop/preload.ts');
  assert.match(preload, /progressList: \(\) => ipcRenderer\.invoke\(CH_IPC\.progressList\)/);
  assert.match(preload, /onProgress: /);
});

check('渲染层只画一处进度区，且不确定进度不画假百分比', () => {
  const html = read('src/desktop/renderer/studio.html');
  assert.match(html, /id="taskProgress"/);
  const js = read('src/desktop/renderer/studio.js');
  assert.match(js, /function paintTaskProgress/);
  assert.match(js, /api\.onProgress\(paintTaskProgress\)/);
  assert.match(js, /percent === null \? '100%'/, '不确定进度要画成整条淡色，而不是 0% 或假数字');
});

check('两处真实接线：能力包安装与分享包导出都有阶段进度', () => {
  const main = read('src/desktop/main.ts');
  assert.match(main, /taskProgress\.start\(`pack:\$\{pack\.id\}`/);
  assert.match(main, /phase: '下载中'/);
  assert.match(main, /phase: '解压中'/);
  assert.match(main, /taskProgress\.start\(`share:\$\{id\}`/);
  assert.match(main, /task\.fail\(download\.error \|\| '下载失败'\)/);
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
