/**
 * 缩略图管线基准（卡片 6 验收 / 压力测试）
 *
 * 同一批 4K 图片，跑三种配置，比较耗时与内存峰值：
 *   A 现状模拟：不缓存，每次请求都重新缩放，并发不设上限（32）——对应改造前「渲染层逐张要原图/主进程反复重算」
 *   B 新管线冷缓存：并发 4，全部重算并落盘
 *   C 新管线热缓存：同一批图再取一遍，全部命中（此时 ffmpeg 一次都不该跑）
 *
 * 每个阶段在独立子进程里跑，峰值 RSS 才是各阶段自己的，不会互相污染。
 * 跑法：npm run bench:thumb [-- --count=500 --concurrency=4]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const out = {};
  for (const item of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(item);
    if (!m) continue;
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

const fmtMb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;

/** 带并发上限的执行器 + 峰值 RSS 采样 */
function createMeter(concurrency) {
  const meter = { active: 0, maxActive: 0, calls: 0, failures: 0, peakRss: process.memoryUsage().rss };
  const timer = setInterval(() => {
    meter.peakRss = Math.max(meter.peakRss, process.memoryUsage().rss);
  }, 25);
  const queue = [];
  const next = () => {
    const item = queue.shift();
    if (!item) return;
    meter.active += 1;
    meter.maxActive = Math.max(meter.maxActive, meter.active);
    item()
      .catch(() => { meter.failures += 1; })
      .finally(() => {
        meter.active -= 1;
        next();
      });
  };
  return {
    meter,
    stop() { clearInterval(timer); },
    run(task) {
      return new Promise((resolve, reject) => {
        queue.push(() => task().then(resolve, reject));
        if (meter.active < concurrency) next();
      });
    },
  };
}

/** 真实 ffmpeg：只保留最后几行日志，避免 500 次 stderr 把内存撑起来 */
function ffmpegRunner(meter) {
  return (argv, timeoutMs) => new Promise((resolve) => {
    meter.calls += 1;
    const child = spawn('ffmpeg', argv, { windowsHide: true });
    const logs = [];
    const push = (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          logs.push(line.trim());
          if (logs.length > 8) logs.shift();
        }
      }
    };
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } }, timeoutMs || 120000);
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, logs, error: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, logs }); });
  });
}

async function runPhase(opts) {
  const { phase, dir, count, maxEdge, concurrency } = opts;
  const { configureThumbs, ensureThumbs, thumbStats, resetThumbs } = await import('../src/desktop/thumbCache.ts');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.jpg')).sort().slice(0, count);
  const width = phase === 'A' ? Math.min(32, count) : concurrency;
  const m = createMeter(width);
  const runner = ffmpegRunner(m.meter);
  const started = Date.now();
  let outputBytes = 0;
  let hits = 0;
  let computed = 0;
  let failures = 0;

  if (phase === 'A') {
    const outDir = path.join(dir, '..', `bench-out-a-${Date.now()}`);
    fs.mkdirSync(outDir, { recursive: true });
    await Promise.all(files.map((name) => m.run(async () => {
      const res = await runner(
        ['-y', '-hide_banner', '-i', path.join(dir, name), '-vf', `scale='min(iw,${maxEdge})':-2:flags=lanczos`,
          '-frames:v', '1', '-q:v', '4', '-f', 'image2', path.join(outDir, `${name}`)],
        120000,
      );
      if (!res.ok) { failures += 1; return; }
      outputBytes += fs.statSync(path.join(outDir, name)).size;
    })));
    fs.rmSync(outDir, { recursive: true, force: true });
  } else {
    resetThumbs();
    configureThumbs({
      cacheDir: path.join(dir, '..', 'cache'),
      concurrency,
      maxEdge,
      quality: 4,
      maxBytes: 4 * 1024 * 1024 * 1024,
      ffmpeg: async (argv, timeoutMs) => {
        const res = await m.run(() => runner(argv, timeoutMs));
        return res;
      },
    });
    const results = await ensureThumbs(files.map((name) => ({ file: path.join(dir, name), maxEdge })));
    for (const item of results) {
      if (!item.ok) { failures += 1; continue; }
      if (item.cached) hits += 1; else computed += 1;
      outputBytes += item.bytes || 0;
    }
    const stats = thumbStats();
    hits = Math.max(hits, stats.hits);
  }

  const elapsed = Date.now() - started;
  m.stop();
  m.meter.peakRss = Math.max(m.meter.peakRss, process.memoryUsage().rss);
  return {
    phase,
    elapsed,
    peakRss: m.meter.peakRss,
    calls: m.meter.calls,
    maxActive: m.meter.maxActive,
    hits,
    computed,
    failures,
    outputBytes,
    count: files.length,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const count = Number(args.count || 500);
  const maxEdge = Number(args.maxEdge || 640);
  const concurrency = Number(args.concurrency || 4);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-thumb-bench-'));
  const dir = path.join(root, 'src');
  fs.mkdirSync(dir, { recursive: true });

  // 造一张真 4K 图当种子，再复制成 count 份（内容相同、路径不同，缓存键仍各自独立）
  const seed = path.join(root, 'seed.jpg');
  console.log(`准备素材：生成 4K 种子图并复制 ${count} 份…`);
  const gen = spawn('ffmpeg', [
    '-y', '-hide_banner', '-f', 'lavfi',
    '-i', 'gradients=size=3840x2160:c0=0x1e3a5f:c1=0xd97757:type=linear',
    '-frames:v', '1', '-q:v', '5', seed,
  ], { windowsHide: true });
  const genCode = await new Promise((resolve) => gen.on('close', resolve));
  if (genCode !== 0 || !fs.existsSync(seed)) {
    console.error('无法生成 4K 种子图，请确认 ffmpeg 可用');
    process.exit(1);
  }
  const seedBytes = fs.statSync(seed).size;
  for (let i = 0; i < count; i += 1) {
    fs.copyFileSync(seed, path.join(dir, `img-${String(i).padStart(4, '0')}.jpg`));
  }
  console.log(`素材就绪：${count} 张 4K 图，单张 ${fmtMb(seedBytes)}，合计 ${fmtMb(seedBytes * count)}`);
  console.log('');

  const rows = [];
  for (const phase of ['A', 'B', 'C']) {
    const payload = JSON.stringify({ phase, dir, count, maxEdge, concurrency });
    const child = spawn(process.execPath, ['--import', 'tsx', SELF, `--phase-json=${payload}`], {
      windowsHide: true,
      env: { ...process.env, QF_BENCH_PHASE: '1' },
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    const code = await new Promise((resolve) => child.on('close', resolve));
    const line = stdout.split('\n').reverse().find((item) => item.startsWith('RESULT '));
    if (code !== 0 || !line) {
      console.error(`阶段 ${phase} 失败（退出码 ${code}）：${stdout.slice(-400)}`);
      process.exit(1);
    }
    const row = JSON.parse(line.slice('RESULT '.length));
    rows.push(row);
    console.log(`阶段 ${phase} 完成：${row.elapsed}ms 峰值 RSS ${fmtMb(row.peakRss)} ffmpeg ${row.calls} 次`);
  }

  const label = { A: 'A 现状模拟（无缓存，并发 32）', B: 'B 新管线（冷缓存，并发 4）', C: 'C 新管线（热缓存）' };
  console.log('');
  console.log('| 配置 | 张数 | 耗时 | 平均单张 | 节点峰值 RSS | ffmpeg 峰值并发 | ffmpeg 调用 | 命中 | 重算 | 产出 |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of rows) {
    console.log(
      `| ${label[row.phase]} | ${row.count} | ${row.elapsed}ms | ${(row.elapsed / row.count).toFixed(1)}ms | ` +
      `${fmtMb(row.peakRss)} | ${row.maxActive} | ${row.calls} | ${row.hits} | ${row.computed} | ${fmtMb(row.outputBytes)} |`,
    );
  }

  const a = rows.find((row) => row.phase === 'A');
  const b = rows.find((row) => row.phase === 'B');
  const c = rows.find((row) => row.phase === 'C');
  const ratio = (x, y, digits = 0) => (y > 0 ? (x / y).toFixed(digits) : '∞');
  console.log('');
  console.log(`热缓存相对现状：耗时 ${ratio(a.elapsed, c.elapsed)}× 更快，ffmpeg 进程峰值并发 ${a.maxActive} → ${c.maxActive}`);
  console.log(`冷缓存相对现状：耗时 ${ratio(b.elapsed, a.elapsed, 1)}×（并发 ${a.maxActive} → ${b.maxActive}，用时间换内存）`);
  console.log('说明：4K 解码的内存主要在 ffmpeg 子进程里，节点 RSS 反映不到；');
  console.log('      「ffmpeg 峰值并发」才是主进程承压的直接指标——旧路径一屏几十张就同时拉起几十个解码进程。');
  if (c.calls !== 0) console.log(`注意：热缓存阶段仍调用了 ffmpeg ${c.calls} 次，缓存没有完全生效`);

  if (!args.keep) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  } else {
    console.log(`保留素材目录：${root}`);
  }
}

const argv = process.argv.slice(2);
const phaseJson = argv.find((item) => item.startsWith('--phase-json='));
if (phaseJson) {
  const opts = JSON.parse(phaseJson.slice('--phase-json='.length));
  const result = await runPhase(opts);
  process.stdout.write('RESULT ' + JSON.stringify(result) + '\n');
} else {
  await main();
}
