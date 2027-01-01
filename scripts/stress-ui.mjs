/**
 * 用户操作视角压力测试 A2–A4（黑盒，只测量、不改被测系统）
 *
 * 用真实数据目录（**不传 --user-data-dir**）拉起全帧引擎，这样才能看到
 * F:\mCodex Studio\projects 下的 stress-* 合成项目；起法与
 * scripts/verify-assistant-latency.mjs 106-118 行一致，只多两个渲染节流开关。
 *
 * A2 高频切页：home/canvas/projects/script/board/timeline/audio/usage 循环 cycles 轮，
 *   每次「点侧栏 → .page.active 命中 → 再等两帧」记耗时；折叠分组先点开；
 *   超过 interactionFailMs 记失败，轮询上限 2000ms 视为硬超时。
 * A3 画布连续操作：打开 stress-extreme（1000 节点），
 *   缩放 = 在 #cvViewport 上派发 wheel（Ctrl+滚轮才是缩放，deltaY 交替 ±100）；
 *   平移 = pointerdown → pointermove(±40px) → pointerup（画布实际监听的是鼠标事件，
 *   所以同时派发等价的 mousedown/mousemove/mouseup，保证走进真实平移分支）；
 *   每次记「派发 → 下一帧完成」耗时，rAF 计数器统计两段期间的 FPS。
 * A4 多任务并行：画布持续缩放（rAF 循环、60ms 一次）+ 助手本地 mock SSE 流式
 *   （240 片 / 每片 15ms）+ 后台每 150ms 切页；每 500ms 记一次完整切页耗时作劣化样本，
 *   与 A2 的 P50 比出劣化倍数。
 *
 * 全程每 1 秒用 PowerShell 采样应用进程树（主进程 + 所有子进程）的 WorkingSet 之和（MB）
 * 与 CPU 之和（秒），落在 samples 里并按阶段标注 a2/a3/a4。
 *
 * 跑法：
 *   node scripts/stress-ui.mjs --dry-run
 *   node scripts/stress-ui.mjs --run-id 20270101T1200-ui
 *   node scripts/stress-ui.mjs --a2-cycles 200 --a3-iterations 100 --a4-ms 20000
 *
 * 产物：F:\mCodex Studio\diagnostics\stress\<runId>\raw-ui.json
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA_ROOT = 'F:\\mCodex Studio';
const STRESS_ROOT = path.join(DATA_ROOT, 'diagnostics', 'stress');
const APP_TITLE = '全帧引擎';

/** 切页序列（顺序即用户视角的常用路径） */
const NAV_PAGES = ['home', 'canvas', 'projects', 'script', 'board', 'timeline', 'audio', 'usage'];
/** A2 单次切页的硬超时：轮询到这个时间还没切到目标页就判失败 */
const SWITCH_TIMEOUT_MS = 2000;
/** A3 打开画布项目的节点等待上限 */
const NODE_WAIT_MS = 15000;
const CHUNKS = 240;
const CHUNK_INTERVAL_MS = 15;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pad2(value) {
  return String(value).padStart(2, '0');
}

function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}T${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

function parseArgs(argv) {
  const out = { runId: '', a2Cycles: 200, a3Iterations: 100, a4Ms: 20000, dryRun: false };
  const take = (arg, name) => arg.startsWith(`--${name}=`) ? arg.slice(name.length + 3) : null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-id') out.runId = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--run-id=')) out.runId = take(arg, 'run-id');
    else if (arg === '--a2-cycles') out.a2Cycles = Number(argv[i + 1]), (i += 1);
    else if (arg.startsWith('--a2-cycles=')) out.a2Cycles = Number(take(arg, 'a2-cycles'));
    else if (arg === '--a3-iterations') out.a3Iterations = Number(argv[i + 1]), (i += 1);
    else if (arg.startsWith('--a3-iterations=')) out.a3Iterations = Number(take(arg, 'a3-iterations'));
    else if (arg === '--a4-ms') out.a4Ms = Number(argv[i + 1]), (i += 1);
    else if (arg.startsWith('--a4-ms=')) out.a4Ms = Number(take(arg, 'a4-ms'));
    else if (arg === '--dry-run') out.dryRun = true;
  }
  if (!Number.isFinite(out.a2Cycles) || out.a2Cycles < 1) out.a2Cycles = 200;
  if (!Number.isFinite(out.a3Iterations) || out.a3Iterations < 1) out.a3Iterations = 100;
  if (!Number.isFinite(out.a4Ms) || out.a4Ms < 1000) out.a4Ms = 20000;
  return out;
}

/* ───────────────── 统计 ───────────────── */

function percentile(list, q) {
  const values = list.map(Number).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!values.length) return 0;
  if (values.length === 1) return values[0];
  const pos = (values.length - 1) * q;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  if (low === high) return values[low];
  return values[low] + (values[high] - values[low]) * (pos - low);
}

function summarize(list) {
  const values = list.map(Number).filter((value) => Number.isFinite(value));
  if (!values.length) return { p50: 0, p95: 0, p99: 0, max: 0 };
  return {
    p50: Math.round(percentile(values, 0.5)),
    p95: Math.round(percentile(values, 0.95)),
    p99: Math.round(percentile(values, 0.99)),
    max: Math.round(Math.max(...values)),
  };
}

/* ───────────────── PowerShell ───────────────── */

/** PowerShell 单引号字符串（内部单引号双写） */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPs(script, { timeout = 120000 } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
  try {
    return execFileSync('powershell', args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }).replace(/^\uFEFF/, '').trim();
  } catch (error) {
    const out = String(error.stdout || '').replace(/^\uFEFF/, '').trim();
    if (out) return out;
    throw error;
  }
}

function runPsJson(script, options) {
  const text = runPs(script, options);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/* ───────────────── 硬件与实例检查 ───────────────── */

function readHardware() {
  const script = `
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$cs = Get-CimInstance Win32_ComputerSystem
$gpu = Get-CimInstance Win32_VideoController | Where-Object { $_.Name } | Select-Object -First 1
[pscustomobject]@{
  cpu = [string]$cpu.Name
  cores = $cpu.NumberOfCores
  threads = $cpu.NumberOfLogicalProcessors
  totalMemGB = [math]::Round([double]$cs.TotalPhysicalMemory / 1GB, 1)
  gpu = [string]$gpu.Name
} | ConvertTo-Json -Compress
`;
  const data = runPsJson(script) || {};
  return {
    cpu: String(data.cpu || '').trim(),
    cores: data.cores ?? null,
    threads: data.threads ?? null,
    totalMemGB: data.totalMemGB ?? null,
    gpu: String(data.gpu || '').trim(),
    os: `${os.type()} ${os.release()} (${os.arch()})`,
  };
}

/** 已在运行的实例：标题含「全帧引擎」且确实有主窗口 */
function findAppInstances() {
  const script = `
$rows = Get-Process | Where-Object { -not [string]::IsNullOrWhiteSpace($_.MainWindowTitle) -and $_.MainWindowTitle -like ${psQuote(`*${APP_TITLE}*`)} } | ForEach-Object {
  [pscustomobject]@{ id = $_.Id; title = $_.MainWindowTitle }
}
@($rows) | ConvertTo-Json -Compress
`;
  const data = runPsJson(script, { timeout: 60000 });
  const list = Array.isArray(data) ? data : data ? [data] : [];
  return list.filter((item) => item && Number(item.id));
}

/* ───────────────── 端口 / CDP ───────────────── */

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * 与 verify-assistant-latency.mjs 42-73 行一致，只把超时做成可传参：
 * 一帧一帧量长序列时（A2 一整轮、A3 一百次缩放）默认 20 秒会误判为超时。
 */
function cdpClient(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  const errors = [];
  let id = 0;
  const ready = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description || 'renderer exception');
    }
  };
  const send = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const callId = ++id;
    const timer = setTimeout(() => {
      pending.delete(callId);
      reject(new Error(`CDP ${method} ${Math.round(timeoutMs / 1000)}秒超时`));
    }, timeoutMs);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    errors,
    close: () => ws.close(),
    evaluate: async (expression, timeoutMs = 20000) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

/* ───────────────── 助手 mock SSE（照搬 verify-assistant-latency.mjs 76-100 行） ───────────────── */

async function startMock(port) {
  const state = { requests: 0 };
  const parts = Array.from({ length: CHUNKS }, (_, index) => `第${index + 1}段：镜头语言要克制。\n`);
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (!String(req.url || '').includes('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      state.requests += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      let index = 0;
      const timer = setInterval(() => {
        if (index >= parts.length) {
          clearInterval(timer);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: parts[index] } }] })}\n\n`);
        index += 1;
      }, CHUNK_INTERVAL_MS);
      res.on('close', () => clearInterval(timer));
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, state };
}

/* ───────────────── 进程树采样（长驻 PowerShell，每秒一行） ───────────────── */

function startSampler(appPid, onSample) {
  const flag = path.join(os.tmpdir(), `stress-ui-sample-${process.pid}-${Date.now()}.stop`);
  const script = `
$rootPid = ${appPid}
$flag = ${psQuote(flag)}
while (-not (Test-Path -LiteralPath $flag)) {
  $procs = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, WorkingSetSize, KernelModeTime, UserModeTime
  $ids = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$ids.Add($rootPid)
  $added = $true
  while ($added) {
    $added = $false
    foreach ($p in $procs) {
      if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
        [void]$ids.Add([int]$p.ProcessId)
        $added = $true
      }
    }
  }
  $rss = 0
  $cpu = 0
  foreach ($p in $procs) {
    if ($ids.Contains([int]$p.ProcessId)) {
      $rss += [double]$p.WorkingSetSize
      $cpu += ([double]$p.KernelModeTime + [double]$p.UserModeTime) / 10000000
    }
  }
  $line = '{"wall":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ',"rssMB":' + [math]::Round($rss / 1MB, 1) + ',"cpuSec":' + [math]::Round($cpu, 2) + '}'
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 1000
}
`;
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.on('error', () => { /* 采样失败不影响主流程，samples 会空着 */ });
  let buffer = '';
  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line.startsWith('{')) continue;
        try {
          const item = JSON.parse(line);
          onSample({ wall: Number(item.wall) || Date.now(), rssMB: Number(item.rssMB) || 0, cpuSec: Number(item.cpuSec) || 0 });
        } catch { /* 半行或乱码跳过 */ }
      }
    });
  }
  if (child.stderr) child.stderr.on('data', () => {});
  return {
    async stop() {
      try { fs.writeFileSync(flag, 'stop', 'utf8'); } catch { /* 写不了就靠 kill */ }
      await sleep(1500);
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* 已退出 */ }
      }
      try { fs.rmSync(flag, { force: true }); } catch { /* 临时标记文件，删不掉也无害 */ }
    },
  };
}

/* ───────────────── 页面内埋点（一次注入，后续只调方法） ───────────────── */

const PAGE_HELPERS = `(() => {
  const NAV = ${JSON.stringify(NAV_PAGES)};
  const SWITCH_TIMEOUT = ${SWITCH_TIMEOUT_MS};
  const NODE_WAIT = ${NODE_WAIT_MS};
  const S = (window.__stress = window.__stress || {});
  S.NAV = NAV;
  S.nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(true)));

  /* rAF 帧计数器：量 FPS 用 */
  S.raf = { frames: 0, on: false };
  S.startRafCounter = () => {
    S.raf.frames = 0;
    if (S.raf.on) return true;
    S.raf.on = true;
    const tick = () => {
      if (!S.raf.on) return;
      S.raf.frames += 1;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return true;
  };
  S.stopRafCounter = () => { S.raf.on = false; return S.raf.frames; };

  S.activePage = () => { const el = document.querySelector('.page.active'); return el ? el.id : ''; };

  /* 目标页在折叠分组里就先点开分组；找不到入口返回 skipped 原因 */
  S.expandFor = (page) => {
    const item = document.querySelector('.nav-item[data-page="' + page + '"]');
    if (!item) return { ok: false, reason: '侧栏没有 data-page=' + page };
    const set = item.closest('.nav-set[data-set]');
    if (set && set.classList.contains('is-collapsed')) {
      const label = document.querySelector('.nav-group[data-collapsible="' + set.dataset.set + '"]');
      if (!label) return { ok: false, reason: '分组 ' + set.dataset.set + ' 已折叠且找不到折叠标签' };
      label.click();
      return { ok: true, expanded: true };
    }
    return { ok: true, expanded: false };
  };

  /* 一次完整切页：点入口 → 轮询 .page.active 命中 → 再等两帧（用户真正看到画面） */
  S.switchPage = async (page) => {
    const gate = S.expandFor(page);
    if (!gate.ok) return { page: page, ok: false, ms: 0, skipped: gate.reason };
    const item = document.querySelector('.nav-item[data-page="' + page + '"]');
    if (!item) return { page: page, ok: false, ms: 0, skipped: '侧栏没有 data-page=' + page };
    const t0 = performance.now();
    item.click();
    const want = 'page-' + page;
    let hit = false;
    while (performance.now() - t0 <= SWITCH_TIMEOUT) {
      const active = document.querySelector('.page.active');
      if (active && active.id === want) { hit = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    if (!hit) {
      return { page: page, ok: false, ms: Math.round(performance.now() - t0), active: S.activePage(), reason: '未切到 ' + want };
    }
    await S.nextFrame();
    await S.nextFrame();
    return { page: page, ok: true, ms: Math.round(performance.now() - t0), expanded: gate.expanded };
  };

  S.projectCards = () => [...document.querySelectorAll('#projGrid .proj')].map((el) => (el.textContent || '').trim().slice(0, 48));

  /* 切到项目页 → 找卡片 → 点开 → 等 .cv-node 出现 */
  S.openProjectCard = async (matchers) => {
    const moved = await S.switchPage('projects');
    if (!moved.ok) return { ok: false, reason: '切不到项目页：' + (moved.reason || moved.skipped || '未知') };
    const deadline = performance.now() + 5000;
    let cards = [];
    while (performance.now() < deadline) {
      cards = [...document.querySelectorAll('#projGrid .proj')];
      if (cards.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!cards.length) return { ok: false, reason: '项目页没有卡片（可能是首次启动还没建项目）', cards: [] };
    const texts = cards.map((el) => (el.textContent || '').trim());
    let target = null;
    for (const matcher of matchers) {
      const needle = String(matcher).toLowerCase();
      target = cards.find((el, index) => texts[index].toLowerCase().includes(needle)) || null;
      if (target) break;
    }
    if (!target) return { ok: false, reason: '没有文本含 ' + matchers.join(' / ') + ' 的项目卡', cards: texts.slice(0, 8) };
    const label = (target.textContent || '').trim().slice(0, 40);
    const t0 = performance.now();
    target.click();
    let nodes = 0;
    let kicked = false;
    while (performance.now() - t0 < NODE_WAIT) {
      nodes = document.querySelectorAll('.cv-node').length;
      if (nodes > 0) break;
      if (!kicked && performance.now() - t0 > 3000 && window.mcodexCanvas) {
        kicked = true;
        try { await window.mcodexCanvas.enter(); } catch (err) { /* 兜底调用失败就继续等 */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (nodes > 0) await S.nextFrame();
    return {
      ok: nodes > 0,
      nodes: nodes,
      ms: Math.round(performance.now() - t0),
      card: label,
      reason: nodes > 0 ? '' : NODE_WAIT + 'ms 内画布没有出现 .cv-node',
    };
  };

  S.cvBox = () => {
    const vp = document.getElementById('cvViewport');
    if (!vp) return null;
    const box = vp.getBoundingClientRect();
    return { vp: vp, cx: box.left + box.width / 2, cy: box.top + box.height / 2, w: box.width, h: box.height };
  };

  /* 画布：Ctrl+滚轮才是缩放（canvas.js bindViewport），普通滚轮是平移 */
  S.zoomOnce = (direction) => {
    const g = S.cvBox();
    if (!g) return false;
    g.vp.dispatchEvent(new WheelEvent('wheel', {
      deltaY: direction > 0 ? 100 : -100,
      deltaX: 0,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      clientX: g.cx,
      clientY: g.cy,
    }));
    return true;
  };

  /* 画布：平移。真实监听是 mousedown(#cvViewport) + mousemove/mouseup(document)，
     所以按用户视角派发 pointer 序列的同时补一份等价的鼠标事件，两条路都走到 */
  S.panOnce = (dx) => {
    const g = S.cvBox();
    if (!g) return false;
    const base = { bubbles: true, cancelable: true, clientX: g.cx, clientY: g.cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    g.vp.dispatchEvent(new PointerEvent('pointerdown', base));
    g.vp.dispatchEvent(new MouseEvent('mousedown', base));
    const moved = Object.assign({}, base, { clientX: g.cx + dx, clientY: g.cy + dx });
    document.dispatchEvent(new PointerEvent('pointermove', moved));
    document.dispatchEvent(new MouseEvent('mousemove', moved));
    const up = Object.assign({}, base, { buttons: 0 });
    document.dispatchEvent(new PointerEvent('pointerup', up));
    document.dispatchEvent(new MouseEvent('mouseup', up));
    return true;
  };

  /* 100 次「派发 → 下一帧完成」+ 整段 FPS */
  S.measureSequence = async (kind, count) => {
    const samples = [];
    S.startRafCounter();
    const t0 = performance.now();
    for (let i = 0; i < count; i += 1) {
      const started = performance.now();
      const ok = kind === 'zoom' ? S.zoomOnce(i % 2 === 0 ? 1 : -1) : S.panOnce(i % 2 === 0 ? 40 : -40);
      if (!ok) break;
      await S.nextFrame();
      samples.push(Math.round((performance.now() - started) * 10) / 10);
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    const spanMs = performance.now() - t0;
    const frames = S.stopRafCounter();
    return {
      samples: samples,
      frames: frames,
      spanMs: Math.round(spanMs),
      fps: spanMs > 0 ? Math.round((frames / (spanMs / 1000)) * 10) / 10 : 0,
    };
  };

  /* A4 ①：rAF 循环里的持续缩放，60ms 一次 */
  S.startZoomLoop = (intervalMs) => {
    if (S.zoomLoopOn) return false;
    S.zoomLoopOn = true;
    S.zoomLoopFrames = 0;
    S.zoomLoopZoomed = 0;
    let last = 0;
    let direction = 1;
    const tick = (now) => {
      if (!S.zoomLoopOn) return;
      S.zoomLoopFrames += 1;
      if (now - last >= intervalMs) {
        last = now;
        if (S.zoomOnce(direction)) {
          S.zoomLoopZoomed += 1;
          direction = -direction;
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return true;
  };
  S.stopZoomLoop = () => {
    S.zoomLoopOn = false;
    return { frames: S.zoomLoopFrames || 0, zoomed: S.zoomLoopZoomed || 0 };
  };

  /* A4 ③：后台连续切页，每 intervalMs 一轮 */
  S.startNavLoop = (intervalMs) => {
    if (S.navLoopOn) return false;
    S.navLoopOn = true;
    S.navSamples = [];
    let index = 0;
    (async () => {
      while (S.navLoopOn) {
        const page = NAV[index % NAV.length];
        index += 1;
        const result = await S.switchPage(page);
        S.navSamples.push({
          page: result.page,
          ms: result.ms,
          ok: Boolean(result.ok),
          skipped: result.skipped || '',
          t: Math.round(performance.now()),
        });
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    })();
    return true;
  };
  S.stopNavLoop = () => { S.navLoopOn = false; return true; };
  S.getNavSamples = () => S.navSamples || [];

  /* A4 劣化样本：每 500ms 取最近一次完整切页的耗时 */
  S.startDegradeSampler = () => {
    if (S.degradeTimer) return false;
    S.degradeSamples = [];
    S.degradeTimer = setInterval(() => {
      const list = S.navSamples || [];
      const last = list[list.length - 1];
      S.degradeSamples.push({ t: Math.round(performance.now()), ms: last ? last.ms : null });
    }, 500);
    return true;
  };
  S.stopDegradeSampler = () => {
    if (S.degradeTimer) { clearInterval(S.degradeTimer); S.degradeTimer = null; }
    return true;
  };
  S.getDegradeSamples = () => S.degradeSamples || [];
  return true;
})()`;

/* ───────────────── A2 ───────────────── */

async function runA2(cdp, cycles, thresholds) {
  const result = { total: 0, ok: 0, failed: 0, p50: 0, p95: 0, p99: 0, max: 0, skipped: [], samples: [] };
  const skippedSeen = new Map();
  const roundFailures = [];
  const slow = [];
  console.log(`  序列 ${NAV_PAGES.join(' → ')}，共 ${cycles} 轮（${cycles * NAV_PAGES.length} 次切页）`);
  for (let round = 0; round < cycles; round += 1) {
    let batch;
    try {
      batch = await cdp.evaluate(`(async () => {
        const out = [];
        for (const page of __stress.NAV) out.push(await __stress.switchPage(page));
        return out;
      })()`, 60000);
    } catch (error) {
      /* 整轮拿不到结果：这一轮的 8 次都算失败（渲染层卡死不能被当成通过） */
      roundFailures.push({ page: '*', reason: `第 ${round + 1} 轮切页时渲染层无响应：${error.message || error}` });
      result.total += NAV_PAGES.length;
      result.failed += NAV_PAGES.length;
      console.log(`    第 ${round + 1} 轮失败：${error.message || error}`);
      continue;
    }
    if (!Array.isArray(batch)) {
      roundFailures.push({ page: '*', reason: `第 ${round + 1} 轮没有拿到切页结果` });
      result.total += NAV_PAGES.length;
      result.failed += NAV_PAGES.length;
      continue;
    }
    for (const item of batch) {
      if (item.skipped) {
        if (!skippedSeen.has(item.page)) skippedSeen.set(item.page, item.skipped);
        continue;
      }
      result.total += 1;
      const ms = Number(item.ms) || 0;
      // 失败口径：命中失败，或耗时超过 interactionFailMs
      const passed = Boolean(item.ok) && ms <= thresholds.interactionFailMs;
      if (passed) result.ok += 1;
      else {
        result.failed += 1;
        if (slow.length < 8) slow.push(`${item.page}${item.ok ? ` ${ms}ms` : ` 未切换（${item.reason || item.active || '未知'}）`}`);
      }
      result.samples.push({ page: item.page, ms, ok: passed });
    }
    if ((round + 1) % 20 === 0 || round === cycles - 1) {
      const stat = summarize(result.samples.map((item) => item.ms));
      console.log(`    第 ${round + 1}/${cycles} 轮：已测 ${result.total} 次，P50 ${stat.p50}ms / P95 ${stat.p95}ms / 失败 ${result.failed}`);
    }
  }
  result.skipped = [...[...skippedSeen].map(([page, reason]) => ({ page, reason })), ...roundFailures];
  const stat = summarize(result.samples.map((item) => item.ms));
  result.p50 = stat.p50;
  result.p95 = stat.p95;
  result.p99 = stat.p99;
  result.max = stat.max;
  if (slow.length) console.log(`    异常样本：${slow.join(' | ')}`);
  if (result.skipped.length) console.log(`    跳过：${result.skipped.map((item) => `${item.page}（${item.reason}）`).join('；')}`);
  return result;
}

/* ───────────────── A3 ───────────────── */

async function runA3(cdp, iterations) {
  const result = {
    nodes: 0,
    zoom: { p50: 0, p95: 0, max: 0, fps: 0 },
    pan: { p50: 0, p95: 0, max: 0, fps: 0 },
    note: '',
  };
  const notes = [];
  let opened;
  try {
    opened = await cdp.evaluate(`__stress.openProjectCard(${JSON.stringify(['stress-extreme', '压测·极限', '极限'])})`, 40000);
  } catch (error) {
    result.note = `打开 stress-extreme 时渲染层报错：${error.message || error}`;
    console.log(`    ${result.note}`);
    return result;
  }
  if (!opened || !opened.ok) {
    result.note = `打开 stress-extreme 失败：${(opened && opened.reason) || '未知原因'}${opened && opened.cards && opened.cards.length ? `（现有卡片：${opened.cards.join(' / ')}）` : ''}`;
    console.log(`    ${result.note}`);
    return result;
  }
  result.nodes = Number(opened.nodes) || 0;
  console.log(`    已打开「${opened.card}」，画布节点 ${result.nodes} 个（加载 ${opened.ms}ms）`);
  if (result.nodes < 1000) notes.push(`期望 1000 个节点，实测 ${result.nodes} 个（可能被画布节点上限或项目数据截断）`);

  let zoom = null;
  try {
    zoom = await cdp.evaluate(`__stress.measureSequence('zoom', ${iterations})`, 180000);
  } catch (error) {
    notes.push(`缩放测量失败：${error.message || error}`);
  }
  if (!zoom || !Array.isArray(zoom.samples) || !zoom.samples.length) {
    notes.push('缩放没有采到样本（#cvViewport 不存在或事件被丢弃）');
  } else {
    const stat = summarize(zoom.samples);
    result.zoom = { p50: stat.p50, p95: stat.p95, max: stat.max, fps: Number(zoom.fps) || 0 };
    console.log(`    缩放 ${zoom.samples.length} 次：P50 ${stat.p50}ms / P95 ${stat.p95}ms / 最长 ${stat.max}ms / ${result.zoom.fps} FPS`);
  }

  let pan = null;
  try {
    pan = await cdp.evaluate(`__stress.measureSequence('pan', ${iterations})`, 180000);
  } catch (error) {
    notes.push(`平移测量失败：${error.message || error}`);
  }
  if (!pan || !Array.isArray(pan.samples) || !pan.samples.length) {
    notes.push('平移没有采到样本（#cvViewport 不存在或事件被丢弃）');
  } else {
    const stat = summarize(pan.samples);
    result.pan = { p50: stat.p50, p95: stat.p95, max: stat.max, fps: Number(pan.fps) || 0 };
    console.log(`    平移 ${pan.samples.length} 次：P50 ${stat.p50}ms / P95 ${stat.p95}ms / 最长 ${stat.max}ms / ${result.pan.fps} FPS`);
  }

  result.note = notes.join('；');
  return result;
}

/* ───────────────── A4 ───────────────── */

/** 覆盖 llm 配置指向本地 mock；拿不到原配置就不覆盖（避免弄脏用户真实设置） */
async function pointLlmToMock(cdp, modelPort) {
  let original = null;
  try {
    const list = await cdp.evaluate('api.apiConfigList()');
    original = list && list.configs && list.configs.llm ? list.configs.llm : null;
  } catch (error) {
    return { ok: false, reason: `读不到原 llm 配置：${error.message || error}`, original: null };
  }
  if (!original) return { ok: false, reason: '读不到原 llm 配置（configs.llm 为空）', original: null };
  const saved = await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify({
    baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    path: '/chat/completions',
    model: 'stress-ui',
    apiKey: 'stress-ui-key',
    enabled: true,
  })})`);
  if (!saved || saved.ok === false) return { ok: false, reason: `覆盖 llm 配置失败：${(saved && saved.error) || '未知'}`, original };
  return { ok: true, reason: '', original };
}

async function restoreLlm(cdp, original) {
  if (!original) return '';
  try {
    const res = await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify(original)})`);
    return res && res.ok === false ? `还原 llm 配置失败：${res.error || '未知'}` : '';
  } catch (error) {
    return `还原 llm 配置失败：${error.message || error}`;
  }
}

async function runA4(cdp, { ms, a2P50, modelPort, thresholds }) {
  const result = {
    nav: { total: 0, failed: 0, p50: 0, p95: 0, max: 0 },
    degradationX: 0,
    exceptions: [],
    note: '',
  };
  const notes = [];
  const errorStart = cdp.errors.length;
  let originalLlm = null;
  let sessionId = '';

  console.log(`  并行：画布持续缩放（rAF 60ms 一次）+ 助手 mock 流式（${CHUNKS} 片 × ${CHUNK_INTERVAL_MS}ms）+ 后台每 150ms 切页，持续 ${ms}ms`);

  /* 助手：先把 llm 指向本地 mock，再开一轮会话 */
  const pointed = await pointLlmToMock(cdp, modelPort);
  originalLlm = pointed.original;
  if (!pointed.ok) {
    notes.push(`助手并行未启动：${pointed.reason}`);
    console.log(`    助手并行未启动：${pointed.reason}`);
  } else {
    try {
      const session = await cdp.evaluate(`api.assistant.create(${JSON.stringify({ title: '压测·多任务并行' })})`);
      sessionId = (session && session.id) || '';
      if (!sessionId) throw new Error('create 没有返回会话 id');
      const started = await cdp.evaluate(`api.assistant.send(${JSON.stringify({
        sessionId,
        text: '并行压测：只用一句话回答，不要调用任何工具。',
        model: 'auto',
        thinking: 'default',
        permission: 'manual',
      })})`);
      if (!started || started.ok === false) throw new Error((started && started.error) || 'send 失败');
      console.log(`    助手会话 ${sessionId} 已发起流式`);
    } catch (error) {
      notes.push(`助手并行未启动：${error.message || error}`);
      console.log(`    助手并行未启动：${error.message || error}`);
    }
  }

  let zoomStat = { frames: 0, zoomed: 0 };
  try {
    try {
      await cdp.evaluate('__stress.startZoomLoop(60)');
      await cdp.evaluate('__stress.startNavLoop(150)');
      await cdp.evaluate('__stress.startDegradeSampler()');
    } catch (error) {
      notes.push(`并行循环启动失败：${error.message || error}`);
    }

    await sleep(ms);

    /* 收尾：停循环 → 等在飞的那次切页落地 → 取样本 */
    try {
      zoomStat = (await cdp.evaluate('__stress.stopZoomLoop()')) || zoomStat;
      await cdp.evaluate('__stress.stopNavLoop()');
      await cdp.evaluate('__stress.stopDegradeSampler()');
    } catch (error) {
      notes.push(`停止并行循环失败：${error.message || error}`);
    }
    await sleep(Math.max(SWITCH_TIMEOUT_MS + 700, 2700));

    let navSamples = [];
    let degradeSamples = [];
    try {
      navSamples = (await cdp.evaluate('__stress.getNavSamples()')) || [];
      degradeSamples = (await cdp.evaluate('__stress.getDegradeSamples()')) || [];
    } catch (error) {
      notes.push(`读取并行样本失败：${error.message || error}`);
    }

    const valid = navSamples.filter((item) => !item.skipped);
    const skipped = navSamples.filter((item) => item.skipped);
    const failedList = valid.filter((item) => !item.ok || (Number(item.ms) || 0) > thresholds.interactionFailMs);
    const stat = summarize(valid.filter((item) => item.ok).map((item) => item.ms));
    result.nav = {
      total: valid.length,
      failed: failedList.length,
      p50: stat.p50,
      p95: stat.p95,
      max: valid.length ? Math.round(Math.max(...valid.map((item) => Number(item.ms) || 0))) : 0,
    };
    if (skipped.length) notes.push(`切页跳过 ${skipped.length} 次（${[...new Set(skipped.map((item) => item.skipped))].join('；')}）`);

    const degradeMs = degradeSamples.map((item) => Number(item.ms)).filter((value) => Number.isFinite(value));
    const degradeP50 = Math.round(percentile(degradeMs, 0.5));
    if (a2P50 > 0 && degradeMs.length) {
      result.degradationX = Math.round((degradeP50 / a2P50) * 100) / 100;
    } else {
      result.degradationX = 0;
      notes.push(a2P50 > 0 ? '劣化样本为空，劣化倍数记 0' : 'A2 的 P50 为 0，无法计算劣化倍数');
    }

    result.exceptions = cdp.errors.slice(errorStart, errorStart + 20);
    if (!zoomStat.zoomed) notes.push('并行期间画布缩放没有成功派发（画布页可能不在前台或 #cvViewport 不存在）');
    console.log(`    并行切页 ${result.nav.total} 次：失败 ${result.nav.failed} 次 / P50 ${result.nav.p50}ms / P95 ${result.nav.p95}ms / 最长 ${result.nav.max}ms`);
    console.log(`    缩放派发 ${zoomStat.zoomed || 0} 次（rAF ${zoomStat.frames || 0} 帧）；劣化样本 ${degradeMs.length} 个，P50 ${degradeP50}ms，倍数 ${result.degradationX}×`);
    if (result.exceptions.length) console.log(`    渲染层异常 ${result.exceptions.length} 条`);
  } finally {
    /* 恢复现场：兜底停循环 → 清掉本轮会话 → 还原 llm 配置（无论中途是否出错都要做） */
    try { await cdp.evaluate('__stress.stopZoomLoop()'); } catch { /* 渲染层可能已无响应 */ }
    try { await cdp.evaluate('__stress.stopNavLoop()'); } catch { /* 同上 */ }
    try { await cdp.evaluate('__stress.stopDegradeSampler()'); } catch { /* 同上 */ }
    if (sessionId) {
      try { await cdp.evaluate(`api.assistant.cancel(${JSON.stringify(sessionId)})`); } catch { /* 已经结束 */ }
      await sleep(300);
      try { await cdp.evaluate(`api.assistant.remove(${JSON.stringify(sessionId)})`); } catch { /* 删不掉就留着 */ }
    }
    const restoreNote = await restoreLlm(cdp, originalLlm);
    if (restoreNote) notes.push(restoreNote);
  }

  result.note = notes.join('；');
  return result;
}

/* ───────────────── 主流程 ───────────────── */

const THRESHOLDS = { interactionP95Ms: 200, interactionFailMs: 1000, fpsGood: 30 };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runId = args.runId || `${stamp()}-ui`;
  const runDir = path.join(STRESS_ROOT, runId);
  const outFile = path.join(runDir, 'raw-ui.json');
  const executable = process.env.VERIFY_EXE
    ? path.resolve(ROOT, process.env.VERIFY_EXE)
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];

  console.log(`运行 ID：${runId}`);
  console.log(`产物文件：${outFile}`);
  console.log(`被测应用：${executable}`);
  console.log(`可执行参数：${[...appArgs, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--remote-debugging-port=<空闲端口>'].join(' ')}`);
  console.log(`数据目录：真实数据目录（不传 --user-data-dir，才能看到 ${path.join(DATA_ROOT, 'projects')} 下的 stress-* 项目）`);
  console.log(`A2：${NAV_PAGES.join(' → ')} × ${args.a2Cycles} 轮`);
  console.log(`A3：stress-extreme 画布，缩放/平移各 ${args.a3Iterations} 次`);
  console.log(`A4：并行 ${args.a4Ms}ms（缩放 rAF 60ms + 助手 mock 流式 + 每 150ms 切页）`);
  console.log(`阈值：切页 P95 ≤ ${THRESHOLDS.interactionP95Ms}ms、单次 ≤ ${THRESHOLDS.interactionFailMs}ms、FPS ≥ ${THRESHOLDS.fpsGood}`);

  if (args.dryRun) {
    console.log(`\n[演练] --dry-run：不启动应用、不写盘、不读硬件`);
    console.log(`  将执行：`);
    console.log(`   1) 检查是否已有「${APP_TITLE}」窗口实例（有就报错退出，不复用、不结束别人的实例）`);
    console.log(`   2) 读取硬件信息（CPU / 内存 / GPU）`);
    console.log(`   3) 以真实数据目录 + --remote-debugging-port 拉起应用，等 .page 就绪并静置 1800ms`);
    console.log(`   4) 启动每秒一次的 PowerShell 进程树采样（WorkingSet 之和 / CPU 之和）`);
    console.log(`   5) A2 高频切页 ${args.a2Cycles * NAV_PAGES.length} 次，记 P50/P95/P99/最长`);
    console.log(`   6) A3 打开 stress-extreme（1000 节点），缩放 ${args.a3Iterations} 次 + 平移 ${args.a3Iterations} 次，记耗时与 FPS`);
    console.log(`   7) A4 并行 ${args.a4Ms}ms（画布缩放 + 助手 mock SSE 流式 + 后台切页），记劣化倍数`);
    console.log(`   8) 恢复现场：切回 home、还原 llm 配置、删除本轮助手会话`);
    console.log(`   9) 关闭本轮自己拉起的实例（CloseMainWindow，失败再 Stop-Process）`);
    console.log(`  将写入：${outFile}`);
    console.log(`  项目不会被删除；别人开的窗口不会被关闭。`);
    console.log(`\n[演练] 结束，未启动应用`);
    return;
  }

  if (!fs.existsSync(executable)) {
    throw new Error(`找不到可执行文件：${executable}`);
  }

  /* 已有实例：报错退出，不复用也不结束别人的窗口 */
  const existing = findAppInstances();
  if (existing.length) {
    console.log(`\n已存在「${APP_TITLE}」实例（pid=${existing.map((item) => item.id).join(',')}，标题「${existing[0].title}」）。`);
    console.log(`本轮要求独占真实数据目录做交互压测，请主代理先关闭该应用再重跑。`);
    process.exitCode = 3;
    return;
  }

  fs.mkdirSync(runDir, { recursive: true });
  console.log(`\n[硬件] 读取 CPU / 内存 / GPU …`);
  let hardware = {};
  try {
    hardware = readHardware();
    console.log(`  ${hardware.cpu} / ${hardware.cores}C${hardware.threads}T / ${hardware.totalMemGB}GB / ${hardware.gpu}`);
  } catch (error) {
    console.log(`  硬件读取失败：${error.message || error}（继续）`);
  }

  const debugPort = await freePort();
  const modelPort = await freePort();
  const mock = await startMock(modelPort);
  console.log(`\n[启动] 调试端口 ${debugPort} / mock 模型端口 ${modelPort}`);

  const child = spawn(executable, [
    ...appArgs,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let appLog = '';
  if (child.stdout) child.stdout.on('data', (chunk) => { appLog += String(chunk); });
  if (child.stderr) child.stderr.on('data', (chunk) => { appLog += String(chunk); });
  child.on('error', () => { /* 启动失败由下面等待逻辑兜住 */ });
  const appPid = child.pid;

  const phaseMarks = [];
  const rawSamples = [];
  let sampler = null;
  let cdp = null;
  const a2 = { total: 0, ok: 0, failed: 0, p50: 0, p95: 0, p99: 0, max: 0, skipped: [], samples: [] };
  const a3 = { nodes: 0, zoom: { p50: 0, p95: 0, max: 0, fps: 0 }, pan: { p50: 0, p95: 0, max: 0, fps: 0 }, note: '' };
  const a4 = { nav: { total: 0, failed: 0, p50: 0, p95: 0, max: 0 }, degradationX: 0, exceptions: [], note: '' };
  const notes = [];
  const phaseOf = (wall) => {
    let phase = '';
    for (const mark of phaseMarks) if (wall >= mark.at) phase = mark.phase;
    return phase;
  };

  try {
    /* 等调试页面出现 */
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached'));
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch { /* 应用还在启动 */ }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('应用未在 30 秒内开放调试页面');

    cdp = cdpClient(wsUrl);
    await cdp.ready;
    /* 页面就绪判据：.page 存在，再静置 1800ms 让首屏稳定 */
    let pageReady = false;
    for (let i = 0; i < 40; i += 1) {
      pageReady = await cdp.evaluate('!!document.querySelector(".page")').catch(() => false);
      if (pageReady) break;
      await sleep(300);
    }
    if (!pageReady) throw new Error('30 秒内页面没有出现 .page 节点');
    await sleep(1800);
    console.log(`  页面就绪（.page 存在），已静置 1800ms`);

    await cdp.evaluate(PAGE_HELPERS);
    console.log(`  页面内埋点已注入`);

    /* A2 */
    phaseMarks.push({ phase: 'a2', at: Date.now() });
    if (appPid) {
      sampler = startSampler(appPid, (item) => rawSamples.push(item));
      console.log(`\n  进程树采样已启动（1 秒一次，pid=${appPid}）`);
    } else {
      notes.push('拿不到应用主进程 pid，进程树采样未启动');
    }

    console.log(`\n[A2] 高频切页`);
    Object.assign(a2, await runA2(cdp, args.a2Cycles, THRESHOLDS));

    /* A3 */
    phaseMarks.push({ phase: 'a3', at: Date.now() });
    console.log(`\n[A3] 画布连续操作`);
    Object.assign(a3, await runA3(cdp, args.a3Iterations));

    /* A4 */
    phaseMarks.push({ phase: 'a4', at: Date.now() });
    console.log(`\n[A4] 多任务并行`);
    Object.assign(a4, await runA4(cdp, {
      ms: args.a4Ms,
      a2P50: a2.p50,
      modelPort,
      thresholds: THRESHOLDS,
    }));
    if (mock.state.requests === 0 && !a4.note.includes('助手')) {
      a4.note = [a4.note, 'mock 模型一次请求都没收到（助手没有真的走流式）'].filter(Boolean).join('；');
    } else if (mock.state.requests > 0) {
      console.log(`    mock 模型收到 ${mock.state.requests} 次请求（助手确实走了流式）`);
    }
  } catch (error) {
    notes.push(`脚本在 ${phaseOf(Date.now()) || '准备'} 阶段中止：${error?.stack || error?.message || String(error)}`);
    console.log(`\n脚本中止：${error?.stack || error?.message || String(error)}`);
  } finally {
    /* 恢复现场：切回 home（不删项目、不动别人的窗口） */
    if (cdp) {
      try {
        const home = await cdp.evaluate(`__stress.switchPage('home')`, 8000);
        console.log(`\n[收尾] ${home && home.ok ? '已切回 home' : '切回 home 未成功'}`);
      } catch {
        console.log(`\n[收尾] 切回 home 失败（渲染层可能已无响应）`);
      }
      try { cdp.close(); } catch { /* 已关闭 */ }
    }
    if (sampler) await sampler.stop();
    try { mock.server.close(); } catch { /* 已关闭 */ }

    /* 只关本轮自己拉起的实例：先窗口关闭，失败再 Stop-Process */
    if (appPid) {
      try {
        runPs(`
$p = Get-Process -Id ${appPid} -ErrorAction SilentlyContinue
if ($p) { [void]$p.CloseMainWindow(); 'close-requested' } else { 'already-exited' }
`, { timeout: 30000 });
        await sleep(3000);
        runPs(`
$p = Get-Process -Id ${appPid} -ErrorAction SilentlyContinue
if ($p) { Stop-Process -Id ${appPid} -Force; 'stopped' } else { 'exited' }
`, { timeout: 30000 });
      } catch (error) {
        notes.push(`关闭本轮实例失败：${error.message || error}`);
      }
      if (child.exitCode === null && !child.killed) {
        try { child.kill(); } catch { /* 已退出 */ }
      }
    }
  }

  /* 采样换算：t 为起始点起的秒，phase 按墙钟落在哪个阶段 */
  const firstWall = rawSamples.length ? rawSamples[0].wall : 0;
  const samples = rawSamples.map((item) => ({
    t: Math.round(((item.wall - firstWall) / 1000) * 10) / 10,
    phase: phaseOf(item.wall),
    rssMB: Math.round(item.rssMB * 10) / 10,
    cpuSec: Math.round(item.cpuSec * 100) / 100,
  }));

  /* 判定只做机械判定：A2 看 P95 与失败数；A3 看缩放段 FPS（平移段 FPS 记在产物里供参考）；A4 看失败数与劣化倍数 */
  const verdict = {
    a2Pass: a2.p95 <= THRESHOLDS.interactionP95Ms && a2.failed === 0,
    a3Pass: a3.zoom.fps >= THRESHOLDS.fpsGood,
    a4Pass: a4.nav.failed === 0 && a4.degradationX <= 2,
  };

  const raw = {
    runId,
    generatedAt: new Date().toISOString(),
    appPid: appPid || 0,
    hardware,
    a2,
    a3,
    a4: {
      nav: a4.nav,
      degradationX: a4.degradationX,
      exceptions: a4.exceptions,
      note: a4.note,
    },
    samples,
    thresholds: THRESHOLDS,
    verdict,
  };
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(raw, null, 2), 'utf8');

  console.log(`\n汇总`);
  console.log(`  A2 切页 ${a2.total} 次：成功 ${a2.ok} / 失败 ${a2.failed} / P50 ${a2.p50}ms / P95 ${a2.p95}ms / P99 ${a2.p99}ms / 最长 ${a2.max}ms`);
  console.log(`  A3 节点 ${a3.nodes}：缩放 P50 ${a3.zoom.p50}ms / ${a3.zoom.fps} FPS；平移 P50 ${a3.pan.p50}ms / ${a3.pan.fps} FPS`);
  console.log(`  A4 并行切页 ${a4.nav.total} 次：失败 ${a4.nav.failed} / 最长 ${a4.nav.max}ms / 劣化 ${a4.degradationX}× / 渲染层异常 ${a4.exceptions.length} 条`);
  console.log(`  进程树采样 ${samples.length} 点（a2 ${samples.filter((item) => item.phase === 'a2').length} / a3 ${samples.filter((item) => item.phase === 'a3').length} / a4 ${samples.filter((item) => item.phase === 'a4').length}）`);
  if (samples.length) {
    console.log(`    RSS 峰值 ${Math.max(...samples.map((item) => item.rssMB))}MB，CPU 末值 ${samples[samples.length - 1].cpuSec}s`);
  }
  console.log(`  判定：A2 ${verdict.a2Pass ? '通过' : '未通过'} · A3 ${verdict.a3Pass ? '通过' : '未通过'} · A4 ${verdict.a4Pass ? '通过' : '未通过'}`);
  if (a3.note) console.log(`  A3 说明：${a3.note}`);
  if (a4.note) console.log(`  A4 说明：${a4.note}`);
  for (const note of notes) console.log(`  说明：${note}`);
  if (appLog) console.log(`  应用日志 ${appLog.length} 字符（仅记录长度，内容不入产物）`);
  console.log(`产物路径：${outFile}`);
}

main().catch((error) => {
  console.log(`脚本异常：${error?.stack || error?.message || String(error)}`);
  process.exitCode = 1;
});
