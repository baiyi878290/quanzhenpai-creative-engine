/**
 * 导出队列门禁（S5 / D3）
 *
 * 前 11 条跑 exportJobs.ts 的真实逻辑，重点覆盖验收要求的「队列失败重试」：
 * 自动重试 1 次、取消不重试、两次都失败后停在队列里可手动重试或跳过、串行不并发。
 * 后 4 条是静态断言：三类导出都真的走了同一个队列，取消不会被误当成可重试失败。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExportQueue } from '../src/desktop/exportJobs.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function main() {
  await check('串行执行：三个任务按入队顺序跑，任意时刻只有一个在跑', async () => {
    const queue = new ExportQueue({ maxAttempts: 1 });
    const order = [];
    let running = 0;
    let peak = 0;
    const task = (name) => async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(name);
      running -= 1;
      return { ok: true, path: `${name}.mp4` };
    };
    const all = [
      queue.run('video', '成片', task('video')),
      queue.run('frame', '抽帧', task('frame')),
      queue.run('share', '分享包', task('share')),
    ];
    const results = await Promise.all(all);
    assert.deepEqual(order, ['video', 'frame', 'share']);
    assert.equal(peak, 1, '串行队列不应并发');
    assert.ok(results.every((item) => item.ok));
    assert.deepEqual(queue.list().map((job) => job.status), ['done', 'done', 'done']);
  });

  await check('失败自动重试 1 次：第二次成功则最终算成功，attempts=2', async () => {
    const queue = new ExportQueue({ maxAttempts: 2 });
    let calls = 0;
    const result = await queue.run('frame', '抽帧', async () => {
      calls += 1;
      return calls === 1 ? { ok: false, error: '临时占用' } : { ok: true, path: 'a.png' };
    });
    assert.equal(calls, 2);
    assert.equal(result.ok, true);
    const job = queue.list()[0];
    assert.equal(job.status, 'done');
    assert.equal(job.attempts, 2);
    assert.equal(job.resultPath, 'a.png');
  });

  await check('两次都失败：停在 error，等人工处理，错误取最后一次', async () => {
    const queue = new ExportQueue({ maxAttempts: 2 });
    let calls = 0;
    const result = await queue.run('video', '成片', async () => {
      calls += 1;
      return { ok: false, error: `第 ${calls} 次失败` };
    });
    assert.equal(calls, 2);
    assert.equal(result.ok, false);
    const job = queue.list()[0];
    assert.equal(job.status, 'error');
    assert.equal(job.attempts, 2);
    assert.match(job.error, /第 2 次失败/);
  });

  await check('取消这类明确失败不重试（retryable:false）', async () => {
    const queue = new ExportQueue({ maxAttempts: 2 });
    let calls = 0;
    await queue.run('video', '成片', async () => {
      calls += 1;
      return { ok: false, error: '已取消导出', retryable: false };
    });
    assert.equal(calls, 1, '取消不应再跑一遍');
    assert.equal(queue.list()[0].status, 'error');
  });

  await check('任务抛异常被收成失败，不会把队列打挂', async () => {
    const queue = new ExportQueue({ maxAttempts: 1 });
    const result = await queue.run('share', '分享包', async () => { throw new Error('磁盘写满'); });
    assert.equal(result.ok, false);
    assert.match(result.error, /磁盘写满/);
    const after = await queue.run('share', '第二个', async () => ({ ok: true }));
    assert.equal(after.ok, true, '前一个任务炸了，后面还要能继续跑');
  });

  await check('失败任务可手动重试：重新排队并跑通后转 done', async () => {
    const queue = new ExportQueue({ maxAttempts: 1 });
    let mode = 'fail';
    await queue.run('frame', '抽帧', async () => (mode === 'fail' ? { ok: false, error: 'ffmpeg 忙' } : { ok: true, path: 'b.png' }));
    const failed = queue.list()[0];
    assert.equal(failed.status, 'error');
    mode = 'ok';
    assert.equal(queue.retry(failed.id), true);
    for (let i = 0; i < 50; i += 1) {
      if (queue.list()[0].status === 'done') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(queue.list()[0].status, 'done');
    assert.equal(queue.list()[0].resultPath, 'b.png');
  });

  await check('跳过失败任务：状态转 skipped 并解开它的等待方', async () => {
    const queue = new ExportQueue({ maxAttempts: 1 });
    const gate = deferred();
    const pending = queue.run('video', '成片', async () => {
      await gate.promise;
      return { ok: false, error: '渲染失败' };
    });
    gate.resolve();
    await pending;
    const job = queue.list()[0];
    assert.equal(job.status, 'error');
    assert.equal(queue.skip(job.id), true);
    assert.equal(queue.list()[0].status, 'skipped');
    assert.equal(queue.retry(job.id), false, '跳过的任务不再允许重试');
  });

  await check('只有失败任务能重试/跳过，进行中或已完成一律返回 false', async () => {
    const queue = new ExportQueue({ maxAttempts: 1 });
    await queue.run('frame', '抽帧', async () => ({ ok: true }));
    const done = queue.list()[0];
    assert.equal(queue.retry(done.id), false);
    assert.equal(queue.skip(done.id), false);
    assert.equal(queue.retry('不存在'), false);
  });

  await check('queuedCount 反映排队数（串行期间后面的任务处于排队）', async () => {
    const queue = new ExportQueue({ maxAttempts: 1 });
    const gate = deferred();
    const first = queue.run('video', '成片', async () => {
      await gate.promise;
      return { ok: true };
    });
    const second = queue.run('frame', '抽帧', async () => ({ ok: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(queue.queuedCount(), 1, '第二个任务应在排队');
    gate.resolve();
    await Promise.all([first, second]);
    assert.equal(queue.queuedCount(), 0);
  });

  await check('历史条数受 keep 限制，不会无限增长', async () => {
    const queue = new ExportQueue({ maxAttempts: 1, keep: 3 });
    for (let i = 0; i < 6; i += 1) {
      await queue.run('frame', `抽帧 ${i}`, async () => ({ ok: true }));
    }
    assert.ok(queue.list().length <= 3, `实际 ${queue.list().length} 条`);
  });

  await check('onChange 在状态变化时被通知，且给出的是快照（改不动内部状态）', async () => {
    const snapshots = [];
    const queue = new ExportQueue({ maxAttempts: 1, onChange: (jobs) => snapshots.push(jobs) });
    await queue.run('share', '分享包', async () => ({ ok: true }));
    assert.ok(snapshots.length >= 2, '至少应有入队与完成两次通知');
    const last = snapshots.at(-1);
    last[0].status = '篡改';
    assert.equal(queue.list()[0].status, 'done');
  });

  await check('三类导出都走同一个队列（runExportJob）', () => {
    const main = read('src/desktop/main.ts');
    assert.match(main, /new ExportQueue\(/);
    assert.match(main, /runExportJob\(event, 'video'/);
    assert.match(main, /runExportJob\(event, 'frame'/);
    assert.match(main, /runExportJob\(event, 'share'/);
    assert.match(main, /exportJobs\.run\(kind, title/, '队列实例要真的被调用，不能只是摆设');
  });

  await check('取消不会被当成可重试失败', () => {
    const main = read('src/desktop/main.ts');
    assert.match(main, /\/已取消\/\.test\(String\(out\.error \|\| ''\)\)/, '缺少取消判定');
    assert.match(main, /retryable: false/);
  });

  await check('导出队列通道与 preload 暴露齐全', () => {
    const channels = read('src/desktop/bridge/channels.ts');
    for (const line of ["exportsList: 'exports:list'", "exportsRetry: 'exports:retry'", "exportsSkip: 'exports:skip'"]) {
      assert.ok(channels.includes(line), `缺少通道 ${line}`);
    }
    const preload = read('src/desktop/preload.ts');
    for (const name of ['exportsList', 'exportsRetry', 'exportsSkip']) {
      assert.match(preload, new RegExp(`${name}: `), `preload 未暴露 ${name}`);
    }
  });

  await check('导出面板有队列状态位与手动重试/跳过入口', () => {
    const html = read('src/desktop/renderer/studio.html');
    assert.match(html, /id="cvQueueStatus"/);
    assert.match(html, /id="cvQueueRefresh"/);
    const js = read('src/desktop/renderer/studio.js');
    assert.match(js, /async function paintExportQueue/);
    assert.match(js, /exportsRetry/);
    assert.match(js, /exportsSkip/);
  });

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
  if (fail) process.exit(1);
}

main();
