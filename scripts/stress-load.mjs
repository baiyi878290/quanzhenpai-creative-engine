/**
 * 技术实现视角压力测试 B1–B6（只测量、不改被测系统）
 *
 * 用真实数据目录（**不传 --user-data-dir**）拉起全帧引擎，才能看到
 * F:\mCodex Studio\projects 下的 stress-* 合成项目；起法与 scripts/stress-ui.mjs 完全一致
 * （同一套 spawn 参数与 cdpClient 写法，只多 --remote-debugging-port 与两个渲染节流开关）。
 * 已有「全帧引擎」窗口实例时直接报错退出，不复用也不关别人的窗口。
 *
 * B1 画布渲染分级：stress-normal / peak / extreme 各点一次项目卡，
 *   计时到画布 .cv-node 数达标（10 / 200 / 1000，上限 20 秒）→ 再等两帧记首帧完成，
 *   随后在 #cvViewport 上派发 60 次 Ctrl+Wheel(deltaY:+100)（间隔 16ms），用 rAF 计数器算 FPS，
 *   并记该阶段结束时的进程树 RSS。
 * B2 数据处理：打开三档项目的分镜页，计时到表格行数达标（行选择器运行时探，探不到用
 *   「meta 文本里的镜头数」兜底）；打开 extreme 剧本页计时到 textarea 出现内容；
 *   打开资产页计时到列表条目数达标（extreme 200 个）。
 * B3 媒体处理并发：优先本机 ffmpeg（其次应用目录里的 ffmpeg*.exe）在 runDir 合成
 *   stress-30s.mp4（1280x720 / 30 秒 / testsrc + 正弦音轨），并发梯度 1/2/4/8 各发 16 个
 *   audioWaveform 任务，记成功失败、总耗时、吞吐（任务/分钟）、期间进程树 CPU 与 RSS 峰值。
 *   注意：主进程 projectSource() 只接受「项目目录内」的文件，所以合成好的视频会再复制一份
 *   到 stress-peak 项目目录下给桥用，跑完删掉这份副本（不动项目本身）。
 * B4 导出队列：用 studio.exportProject(id)（CH_IPC.studioProjectExport → 导出队列），
 *   并发梯度 1/4/12 发起 stress-peak 导出，单任务上限 90 秒，记完成率与最长等待；
 *   导出产物是本轮新建的 <项目名>_<时间戳>.zip，跑完按返回路径逐个清掉。
 * B5 助手运行时并发：本地 mock SSE（240 片 / 每片 15ms，与 verify-assistant-latency.mjs 同参），
 *   并发 1/2/4 创建对应数量会话并同时发送，用 assistant.onRun 抓每个会话的首 token 与整轮耗时，
 *   结束后删除这些会话并还原 llm 配置。
 * B6 长稳混合负载：持续 --long-ms（默认 10 分钟）循环「切页 → 画布缩放 → 开/关助手面板」，
 *   每 1 秒采样一次进程树 RSS/CPU，结束后用最小二乘算 RSS 斜率（MB/分钟），
 *   统计渲染层异常条数与进程是否消失（崩溃）。
 *
 * 跑法：
 *   node scripts/stress-load.mjs --dry-run
 *   node scripts/stress-load.mjs --only b1,b2
 *   node scripts/stress-load.mjs --run-id 20270101T1200-load --long-ms 600000
 *
 * 产物：F:\mCodex Studio\diagnostics\stress\<runId>\raw-load.json
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA_ROOT = 'F:\\mCodex Studio';
const PROJECTS_ROOT = path.join(DATA_ROOT, 'projects');
const STRESS_ROOT = path.join(DATA_ROOT, 'diagnostics', 'stress');
const APP_TITLE = '全帧引擎';

/** 三档合成项目：与 scripts/stress-gen-project.mjs 的 SCALES 一致 */
const SCALES = [
  { key: 'normal', id: 'stress-normal', name: '压测·常规', nodes: 10, shots: 8, assets: 5 },
  { key: 'peak', id: 'stress-peak', name: '压测·峰值', nodes: 200, shots: 100, assets: 50 },
  { key: 'extreme', id: 'stress-extreme', name: '压测·极限', nodes: 1000, shots: 1000, assets: 200 },
];
/** extreme 的素材数（B2 资产页达标线） */
const EXTREME_ASSETS = 200;

/** B6 循环里轮换的页面（都会走真实 go() 分支） */
const CHURN_PAGES = ['canvas', 'projects', 'board', 'script', 'timeline', 'projects'];

/** 单次切页硬超时（与 stress-ui 同口径） */
const SWITCH_TIMEOUT_MS = 2500;
/** 打开画布项目后等节点数的上限 */
const NODE_WAIT_MS = 20000;
/** B1 缩放次数与间隔 */
const ZOOM_TIMES = 60;
const ZOOM_GAP_MS = 16;

const CHUNKS = 240;
const CHUNK_INTERVAL_MS = 15;

/** 机械判定阈值（产物里原样落盘，报告脚本按这几个键判定） */
const THRESHOLDS = {
  firstFrameExtremeMs: 3000,
  fpsGood: 30,
  mediaFailRatePct: 2,
  rssSlopeMBPerMin: 2,
};

const B3_LEVELS = [1, 2, 4, 8];
const B3_TASKS_PER_LEVEL = 16;
const B4_LEVELS = [1, 4, 12];
const B5_LEVELS = [1, 2, 4];
/** 单次导出任务上限 */
const EXPORT_TASK_TIMEOUT_MS = 90000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pad2(value) {
  return String(value).padStart(2, '0');
}

function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}T${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

const ALL_ITEMS = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];

function parseArgs(argv) {
  const out = { runId: '', only: [...ALL_ITEMS], longMs: 600000, dryRun: false };
  const take = (arg, name) => (arg.startsWith(`--${name}=`) ? arg.slice(name.length + 3) : null);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-id') out.runId = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--run-id=')) out.runId = take(arg, 'run-id');
    else if (arg === '--only') out.only = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--only=')) out.only = take(arg, 'only');
    else if (arg === '--long-ms') out.longMs = Number(argv[i + 1]), (i += 1);
    else if (arg.startsWith('--long-ms=')) out.longMs = Number(take(arg, 'long-ms'));
    else if (arg === '--dry-run') out.dryRun = true;
  }
  if (typeof out.only === 'string') {
    const picked = out.only.split(',').map((item) => item.trim().toLowerCase()).filter((item) => ALL_ITEMS.includes(item));
    out.only = picked.length ? [...new Set(picked)] : [...ALL_ITEMS];
  }
  if (!Number.isFinite(out.longMs) || out.longMs < 5000) out.longMs = 600000;
  return out;
}

/* ───────────────── 统计 ───────────────── */

/** 最小二乘斜率（points: [{ x, y }]） */
function slope(points) {
  const list = points.filter((item) => Number.isFinite(item.x) && Number.isFinite(item.y));
  if (list.length < 2) return null;
  const n = list.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const item of list) {
    sx += item.x;
    sy += item.y;
    sxx += item.x * item.x;
    sxy += item.x * item.y;
  }
  const denom = n * sxx - sx * sx;
  if (!denom) return null;
  return (n * sxy - sx * sy) / denom;
}

function round(value, digits = 0) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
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

function processAlive(pid) {
  if (!pid) return false;
  try {
    const data = runPsJson(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; @([pscustomobject]@{ alive = [bool]$p }) | ConvertTo-Json -Compress`, { timeout: 30000 });
    return Boolean(data && data.alive);
  } catch {
    return false;
  }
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

/** 与 stress-ui.mjs 的 cdpClient 一致，只把超时做成可传参（长序列一帧一帧量） */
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

/* ───────────────── 助手 mock SSE（同 verify-assistant-latency.mjs） ───────────────── */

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
  const flag = path.join(os.tmpdir(), `stress-load-sample-${process.pid}-${Date.now()}.stop`);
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
  child.on('error', () => { /* 采样失败不影响主流程 */ });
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

/** 窗口内的 RSS 峰值与 CPU 峰值（CPU 按相邻样本的增量折算成「单核百分比等价」） */
function windowStats(samples, fromWall, toWall) {
  const inside = samples.filter((item) => item.wall >= fromWall && item.wall <= toWall);
  const deltas = [];
  for (let i = 1; i < samples.length; i += 1) {
    const dw = (samples[i].wall - samples[i - 1].wall) / 1000;
    if (dw <= 0) continue;
    const dc = samples[i].cpuSec - samples[i - 1].cpuSec;
    if (dc < 0) continue;
    deltas.push({ wall: samples[i].wall, pct: (dc / dw) * 100 });
  }
  const inWindow = deltas.filter((item) => item.wall >= fromWall && item.wall <= toWall);
  let cpuPeakPct = null;
  let cpuSource = '';
  if (inWindow.length) {
    cpuPeakPct = Math.round(Math.max(...inWindow.map((item) => item.pct)));
    cpuSource = 'window';
  } else if (deltas.length) {
    const center = (fromWall + toWall) / 2;
    const nearest = deltas.reduce((best, item) => (Math.abs(item.wall - center) < Math.abs(best.wall - center) ? item : best), deltas[0]);
    cpuPeakPct = Math.round(nearest.pct);
    cpuSource = 'nearest';
  }
  return {
    rssPeakMB: inside.length ? round(Math.max(...inside.map((item) => item.rssMB)), 1) : null,
    cpuPeakPct,
    cpuSource,
    sampleCount: inside.length,
  };
}

/** 距指定时刻最近的 RSS（阶段结束时的内存占用） */
function rssAt(samples, wall) {
  if (!samples.length) return null;
  const nearest = samples.reduce((best, item) => (Math.abs(item.wall - wall) < Math.abs(best.wall - wall) ? item : best), samples[0]);
  return round(nearest.rssMB, 1);
}

/* ───────────────── 页面内埋点（一次注入，后续只调方法） ───────────────── */

const PAGE_HELPERS = `(() => {
  const NAV = ${JSON.stringify(CHURN_PAGES)};
  const SWITCH_TIMEOUT = ${SWITCH_TIMEOUT_MS};
  const NODE_WAIT = ${NODE_WAIT_MS};
  const S = (window.__load = window.__load || {});
  S.nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(true)));
  S.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  S.activePage = () => {
    const el = document.querySelector('.page.active');
    return el ? String(el.id || '').replace(/^page-/, '') : '';
  };

  /* 目标页在折叠分组里就先点开分组 */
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

  /* 一次完整切页：点入口 → 轮询 .page.active 命中 → 再等两帧 */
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
      await S.sleep(30);
    }
    if (!hit) return { page: page, ok: false, ms: Math.round(performance.now() - t0), active: S.activePage(), reason: '未切到 ' + want };
    await S.nextFrame();
    await S.nextFrame();
    return { page: page, ok: true, ms: Math.round(performance.now() - t0) };
  };

  S.cardTexts = () => [...document.querySelectorAll('#projGrid .proj')].map((el) => (el.textContent || '').trim().slice(0, 60));

  /* 切到项目页 → 找文本含 matcher 的卡片 → 点开 */
  S.clickProjectCard = async (matchers) => {
    const moved = await S.switchPage('projects');
    if (!moved.ok) return { ok: false, reason: '切不到项目页：' + (moved.reason || moved.skipped || '未知') };
    const deadline = performance.now() + 10000;
    let cards = [];
    while (performance.now() < deadline) {
      cards = [...document.querySelectorAll('#projGrid .proj')];
      if (cards.length) break;
      await S.sleep(100);
    }
    if (!cards.length) return { ok: false, reason: '项目页没有卡片（可能首次启动还没建项目）', cards: [] };
    const texts = cards.map((el) => (el.textContent || '').trim());
    let target = null;
    let matched = '';
    for (const matcher of matchers) {
      const needle = String(matcher).toLowerCase();
      const found = cards.find((el, index) => texts[index].toLowerCase().includes(needle)) || null;
      if (found) { target = found; matched = String(matcher); break; }
    }
    if (!target) return { ok: false, reason: '没有文本含 ' + matchers.join(' / ') + ' 的项目卡', cards: texts.slice(0, 8) };
    const label = (target.textContent || '').trim().slice(0, 40);
    const t0 = performance.now();
    target.click();
    return { ok: true, card: label, matched: matched, t0: t0 };
  };

  /* 只打开项目（不等画布）：以 #edTitle 出现项目名作为打开成功判据 */
  S.openProjectOnly = async (matchers) => {
    const clicked = await S.clickProjectCard(matchers);
    if (!clicked.ok) return clicked;
    const needle = String(clicked.matched).toLowerCase();
    let opened = false;
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const title = (document.getElementById('edTitle') || {}).textContent || '';
      if (title.toLowerCase().includes(needle)) { opened = true; break; }
      await S.sleep(50);
    }
    return {
      ok: opened,
      card: clicked.card,
      ms: Math.round(performance.now() - clicked.t0),
      reason: opened ? '' : '15 秒内 #edTitle 没有出现项目名',
    };
  };

  /* B1：点开项目 → 等 .cv-node 数达标 → 再等两帧记首帧 */
  S.openProjectCanvas = async (matchers, expected) => {
    /* 卡片进入会恢复到该项目上次停留的视图，先把它钉在 canvas，保证量的是画布首帧 */
    try {
      if (window.qfPrefs && typeof window.qfPrefs.set === 'function') {
        window.qfPrefs.set('mcodex.project.view.' + String(matchers[0]), 'canvas');
      }
    } catch (err) { /* 偏好写不进去就靠下面的兜底切页 */ }
    const clicked = await S.clickProjectCard(matchers);
    if (!clicked.ok) return { ok: false, nodes: 0, ms: 0, firstFrameMs: 0, reason: clicked.reason, cards: clicked.cards || [] };
    const goal = Math.max(1, Number(expected) || 1);
    let nodes = 0;
    let openMs = 0;
    let kickedNav = false;
    let kickedEnter = false;
    let lastCount = -1;
    let lastChangeAt = performance.now();
    while (performance.now() - clicked.t0 < NODE_WAIT) {
      nodes = document.querySelectorAll('.cv-node').length;
      if (nodes !== lastCount) { lastCount = nodes; lastChangeAt = performance.now(); }
      if (nodes >= goal) { openMs = Math.round(performance.now() - clicked.t0); break; }
      const page = S.activePage();
      if (!kickedNav && page !== 'canvas' && performance.now() - clicked.t0 > 900) {
        kickedNav = true;
        const item = document.querySelector('.nav-item[data-page="canvas"]');
        if (item) item.click();
      }
      if (!kickedEnter && page === 'canvas' && performance.now() - clicked.t0 > 2000 && window.mcodexCanvas) {
        kickedEnter = true;
        try { await window.mcodexCanvas.enter(); } catch (err) { /* 兜底调用失败就继续等 */ }
      }
      /* 兜底：节点数非 0 且稳定 1.2 秒，说明画布已经画完（可能被节点上限截断） */
      if (nodes > 0 && performance.now() - lastChangeAt > 1200) { openMs = Math.round(performance.now() - clicked.t0); break; }
      await S.sleep(50);
    }
    if (!openMs) {
      nodes = document.querySelectorAll('.cv-node').length;
      openMs = Math.round(performance.now() - clicked.t0);
    }
    await S.nextFrame();
    await S.nextFrame();
    return {
      ok: nodes >= goal,
      nodes: nodes,
      ms: openMs,
      firstFrameMs: Math.round(performance.now() - clicked.t0),
      card: clicked.card,
      reason: nodes >= goal ? '' : '节点数 ' + nodes + ' 未达 ' + goal,
    };
  };

  S.cvViewport = () => document.getElementById('cvViewport');

  /* B1：Ctrl+滚轮才是缩放（canvas.js bindViewport），deltaY:+100 固定方向 */
  S.zoomOnce = (deltaY) => {
    const vp = S.cvViewport();
    if (!vp) return false;
    const box = vp.getBoundingClientRect();
    vp.dispatchEvent(new WheelEvent('wheel', {
      deltaY: Number(deltaY) || 100,
      deltaX: 0,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      clientX: box.left + box.width / 2,
      clientY: box.top + box.height / 2,
    }));
    return true;
  };

  /* B1：连发 count 次缩放（间隔 gapMs），整段用 rAF 计数器算 FPS */
  S.zoomBurst = async (count, gapMs) => {
    if (!S.cvViewport()) return { zoomed: 0, frames: 0, spanMs: 0, fps: 0, reason: '#cvViewport 不存在' };
    S.startRafCounter();
    const t0 = performance.now();
    let zoomed = 0;
    for (let i = 0; i < count; i += 1) {
      if (S.zoomOnce(100)) zoomed += 1;
      await S.sleep(gapMs);
    }
    const spanMs = performance.now() - t0;
    const frames = S.stopRafCounter();
    return {
      zoomed: zoomed,
      frames: frames,
      spanMs: Math.round(spanMs),
      fps: spanMs > 0 ? Math.round((frames / (spanMs / 1000)) * 10) / 10 : 0,
      reason: '',
    };
  };

  /* B2：分镜行选择器运行时探：优先 [data-shot-no]，其次表格行 */
  S.boardRowSelector = () => {
    if (document.querySelector('[data-shot-no]')) return '[data-shot-no]';
    if (document.querySelector('#boardTable tbody tr')) return '#boardTable tbody tr';
    return '';
  };

  /* B2：点分镜导航 → 计时到行数达标（行选择器探不到时用 meta 文本里的镜头数兜底） */
  S.measureBoard = async (expected, timeoutMs) => {
    const table = document.getElementById('boardTable');
    if (table) table.innerHTML = '';
    const limit = Math.max(1000, Number(timeoutMs) || 60000);
    const gate = S.expandFor('board');
    if (!gate.ok) return { ok: false, ms: 0, rows: 0, selector: '', note: gate.reason };
    const item = document.querySelector('.nav-item[data-page="board"]');
    if (!item) return { ok: false, ms: 0, rows: 0, selector: '', note: '侧栏没有 board 入口' };
    const goal = Math.max(1, Number(expected) || 1);
    const t0 = performance.now();
    item.click();
    let rows = 0;
    let metaShots = 0;
    let done = 0;
    while (performance.now() - t0 < limit) {
      const el = document.getElementById('boardTable');
      rows = el ? el.querySelectorAll('tbody tr').length : 0;
      const meta = (document.getElementById('boardMeta') || {}).textContent || '';
      const hit = /([0-9]+)[ ]*个镜头/.exec(meta);
      metaShots = hit ? Number(hit[1]) : 0;
      if (rows >= goal || metaShots >= goal) { done = performance.now() - t0; break; }
      await S.sleep(30);
    }
    if (!done) done = performance.now() - t0;
    const selector = S.boardRowSelector();
    let note = '';
    if (rows < goal && metaShots >= goal) note = '行选择器只数到 ' + rows + ' 行，按 meta 文本「' + metaShots + ' 个镜头」判定达标';
    else if (rows < goal) note = '超时：只渲染出 ' + rows + ' 行 / meta ' + metaShots + ' 个镜头';
    return { ok: rows >= goal || metaShots >= goal, ms: Math.round(done), rows: rows, metaShots: metaShots, selector: selector || '#boardTable tbody tr', note: note };
  };

  /* B2：点剧本导航 → 计时到 textarea 出现内容 */
  S.measureScript = async (timeoutMs) => {
    const ta = document.getElementById('scriptText');
    if (!ta) return { ok: false, ms: 0, chars: 0, kb: 0, note: '找不到 #scriptText' };
    ta.value = '';
    const limit = Math.max(1000, Number(timeoutMs) || 60000);
    const gate = S.expandFor('script');
    if (!gate.ok) return { ok: false, ms: 0, chars: 0, kb: 0, note: gate.reason };
    const item = document.querySelector('.nav-item[data-page="script"]');
    if (!item) return { ok: false, ms: 0, chars: 0, kb: 0, note: '侧栏没有 script 入口' };
    const t0 = performance.now();
    item.click();
    let text = '';
    while (performance.now() - t0 < limit) {
      text = ta.value || '';
      if (text.length) break;
      await S.sleep(30);
    }
    const ms = Math.round(performance.now() - t0);
    let bytes = 0;
    try { bytes = new Blob([text]).size; } catch (err) { bytes = text.length; }
    return {
      ok: text.length > 0,
      ms: ms,
      chars: text.length,
      kb: Math.round((bytes / 1024) * 10) / 10,
      note: text.length ? '' : '超时：textarea 仍是空的（可能项目没打开或 script.md 不存在）',
    };
  };

  /* B2：点资产导航 → 计时到列表条目数达标 */
  S.measureAssets = async (expected, timeoutMs) => {
    const box = document.getElementById('assetList');
    if (box) box.innerHTML = '';
    const limit = Math.max(1000, Number(timeoutMs) || 90000);
    const gate = S.expandFor('assets');
    if (!gate.ok) return { ok: false, ms: 0, rows: 0, note: gate.reason };
    const item = document.querySelector('.nav-item[data-page="assets"]');
    if (!item) return { ok: false, ms: 0, rows: 0, note: '侧栏没有 assets 入口' };
    const goal = Math.max(1, Number(expected) || 1);
    const t0 = performance.now();
    item.click();
    let rows = 0;
    while (performance.now() - t0 < limit) {
      const el = document.getElementById('assetList');
      rows = el ? el.querySelectorAll('tbody tr').length : 0;
      if (rows >= goal) break;
      await S.sleep(50);
    }
    const ms = Math.round(performance.now() - t0);
    const count = (document.getElementById('assetCount') || {}).textContent || '';
    return { ok: rows >= goal, ms: ms, rows: rows, countText: count, note: rows >= goal ? '' : '超时：只渲染出 ' + rows + ' 行（' + count + '）' };
  };

  /* 通用：给 Promise 套上限，避免一个卡住的 IPC 把整轮拖死 */
  const withTimeout = (promise, ms, fallback) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); resolve({ ok: false, error: String((error && error.message) || error) }); },
    );
  });
  S.withTimeout = withTimeout;

  /* B3：并发梯度跑同一个媒体任务（默认 audioWaveform），共 total 个，n 个一批 */
  S.mediaWave = async (req, n, total, timeoutMs) => {
    const api = window.studio;
    if (!api || typeof api.audioWaveform !== 'function') return { ok: false, reason: 'window.studio.audioWaveform 不可用', tasks: [], spanMs: 0 };
    const count = Math.max(1, Number(total) || 1);
    const wide = Math.max(1, Number(n) || 1);
    const limit = Math.max(5000, Number(timeoutMs) || 120000);
    const tasks = new Array(count);
    let next = 0;
    const t0 = performance.now();
    const one = async (index) => {
      const started = performance.now();
      const res = await withTimeout(api.audioWaveform(req), limit, { ok: false, error: '单任务超时', timeout: true });
      const ok = Boolean(res && res.ok !== false && !res.timeout);
      tasks[index] = {
        ms: Math.round(performance.now() - started),
        ok: ok,
        error: ok ? '' : String((res && res.error) || '未知错误'),
      };
    };
    const worker = async () => {
      while (next < count) {
        const index = next;
        next += 1;
        await one(index);
      }
    };
    await Promise.all(Array.from({ length: wide }, () => worker()));
    return { ok: true, tasks: tasks, spanMs: Math.round(performance.now() - t0), reason: '' };
  };

  /* B4：并发梯度跑导出任务，单任务上限 timeoutMs */
  S.exportWave = async (projectId, n, total, timeoutMs) => {
    const api = window.studio;
    if (!api || typeof api.exportProject !== 'function') return { ok: false, reason: 'window.studio.exportProject 不可用', tasks: [], spanMs: 0 };
    const count = Math.max(1, Number(total) || 1);
    const wide = Math.max(1, Number(n) || 1);
    const limit = Math.max(5000, Number(timeoutMs) || 90000);
    const tasks = new Array(count);
    let next = 0;
    const t0 = performance.now();
    const one = async (index) => {
      const started = performance.now();
      const res = await withTimeout(api.exportProject(projectId), limit, { ok: false, error: '单任务超时', timeout: true });
      const ok = Boolean(res && res.ok !== false && !res.timeout);
      tasks[index] = {
        ms: Math.round(performance.now() - started),
        ok: ok,
        timeout: Boolean(res && res.timeout),
        path: (res && res.path) || '',
        error: ok ? '' : String((res && res.error) || '未知错误'),
      };
    };
    const worker = async () => {
      while (next < count) {
        const index = next;
        next += 1;
        await one(index);
      }
    };
    await Promise.all(Array.from({ length: wide }, () => worker()));
    return { ok: true, tasks: tasks, spanMs: Math.round(performance.now() - t0), reason: '' };
  };

  /* B5：助手运行事件埋点（首 token / 整轮） */
  S.b5 = { runs: {}, starts: {}, off: null };
  S.b5.ensure = () => {
    if (S.b5.off) return true;
    const a = window.studio && window.studio.assistant;
    if (!a || typeof a.onRun !== 'function') return false;
    S.b5.off = a.onRun((payload) => {
      const ev = payload || {};
      const sid = ev.sessionId;
      if (!sid) return;
      const rec = S.b5.runs[sid] || (S.b5.runs[sid] = { ttfb: 0, done: 0, status: '' });
      if ((ev.type === 'message.delta' || ev.type === 'delta') && !rec.ttfb) rec.ttfb = performance.now();
      if (['run.finished', 'run.completed', 'run.failed', 'cancelled', 'error'].indexOf(ev.type) >= 0) {
        if (!rec.done) rec.done = performance.now();
        rec.status = ev.status || ev.type;
      }
    });
    return true;
  };

  /* B5：一档并发：建 n 个会话 → 同时发同一句话 → 等每个会话首 token 与收尾 */
  S.runAssistantWave = async (n, text, timeoutMs) => {
    if (!S.b5.ensure()) return { ok: false, reason: '助手 onRun 桥不可用', sessions: [] };
    const a = window.studio.assistant;
    const count = Math.max(1, Number(n) || 1);
    const limit = Math.max(5000, Number(timeoutMs) || 60000);
    const list = [];
    for (let i = 0; i < count; i += 1) {
      try {
        const created = await a.create({ title: '压测·并发 ' + (i + 1) + ' 号' });
        if (!created || !created.id) {
          list.push({ id: '', ttfbMs: 0, totalMs: 0, ok: false, note: 'create 没有返回会话 id' });
          continue;
        }
        S.b5.runs[created.id] = { ttfb: 0, done: 0, status: '' };
        S.b5.starts[created.id] = performance.now();
        list.push({ id: created.id, ttfbMs: 0, totalMs: 0, ok: false, note: '' });
      } catch (err) {
        list.push({ id: '', ttfbMs: 0, totalMs: 0, ok: false, note: '创建会话失败：' + String((err && err.message) || err) });
      }
    }
    const waiters = list.filter((item) => item.id).map((item) => (async () => {
      const sid = item.id;
      const t0 = S.b5.starts[sid];
      let sent = null;
      try {
        sent = await withTimeout(a.send({ sessionId: sid, text: text, model: 'auto', thinking: 'default', permission: 'manual' }), limit + 10000, { ok: false, error: 'send 超时' });
      } catch (err) {
        item.note = '发送抛错：' + String((err && err.message) || err);
        return;
      }
      if (!sent || sent.ok === false) {
        item.note = '发送失败：' + String((sent && sent.error) || '未知');
        return;
      }
      const deadline = performance.now() + limit;
      while (performance.now() < deadline) {
        const rec = S.b5.runs[sid];
        if (rec && rec.done) break;
        await S.sleep(40);
      }
      const rec = S.b5.runs[sid] || { ttfb: 0, done: 0 };
      item.ttfbMs = rec.ttfb ? Math.round(rec.ttfb - t0) : 0;
      item.totalMs = rec.done ? Math.round(rec.done - t0) : 0;
      item.ok = Boolean(rec.ttfb && rec.done);
      if (!item.ok && !item.note) item.note = rec.ttfb ? '整轮未在 ' + Math.round(limit / 1000) + ' 秒内结束' : '没有收到任何增量';
    })());
    await Promise.all(waiters);
    return { ok: true, sessions: list, reason: '' };
  };

  /* B5：收尾删除本轮会话 */
  S.removeSessions = async (ids) => {
    const a = window.studio && window.studio.assistant;
    const out = [];
    if (!a) return out;
    for (const id of ids || []) {
      let ok = false;
      try { await a.cancel(id); } catch (err) { /* 已结束 */ }
      try { const res = await a.remove(id); ok = Boolean(res && res.ok !== false); } catch (err) { ok = false; }
      out.push({ id: id, ok: ok });
    }
    return out;
  };

  /* B6：一次混合负载（切页 + 画布缩放 + 开/关助手面板） */
  S.churnOnce = async (index) => {
    // NAV 是注入脚本内的局部常量，不在 S 命名空间上，误写成 S.NAV 会导致每次循环都抛
    // TypeError: Cannot read properties of undefined (reading 'length')，B6 会因此整段失效
    const page = NAV[Math.abs(Number(index) || 0) % NAV.length];
    const t0 = performance.now();
    const switched = await S.switchPage(page);
    const zoomed = S.zoomOnce(100);
    const panel = document.getElementById('agentPanel');
    const wasOpen = Boolean(panel && panel.classList.contains('show'));
    const btn = document.getElementById(wasOpen ? 'assistantClose' : 'fabAgent');
    if (btn) btn.click();
    await S.nextFrame();
    const panelNow = document.getElementById('agentPanel');
    const isOpen = Boolean(panelNow && panelNow.classList.contains('show'));
    return {
      page: page,
      ok: Boolean(switched.ok && zoomed && isOpen !== wasOpen),
      zoomed: zoomed,
      panelToggled: isOpen !== wasOpen,
      ms: Math.round(performance.now() - t0),
      reason: switched.ok ? (zoomed ? '' : '#cvViewport 不存在') : (switched.reason || switched.skipped || '切页失败'),
    };
  };

  S.closeAssistantPanel = () => {
    const panel = document.getElementById('agentPanel');
    if (panel && panel.classList.contains('show')) {
      const btn = document.getElementById('assistantClose');
      if (btn) btn.click();
    }
    return !(panel && panel.classList.contains('show'));
  };

  return true;
})()`;

/* ───────────────── 媒体：找 ffmpeg 并合成测试视频 ───────────────── */

/** 仓库里找自带 ffmpeg*.exe（限定深度，避免把 node_modules 全走一遍） */
function findBundledFfmpeg() {
  const queue = [{ dir: ROOT, depth: 0 }];
  let visited = 0;
  while (queue.length && visited < 4000) {
    const { dir, depth } = queue.shift();
    if (depth > 5) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git') continue;
        queue.push({ dir: full, depth: depth + 1 });
      } else if (/^ffmpeg.*\.exe$/i.test(entry.name)) {
        return full;
      }
    }
  }
  return '';
}

/** 优先本机 ffmpeg，其次应用目录自带的可执行文件 */
function findFfmpeg() {
  try {
    const out = execFileSync('where', ['ffmpeg'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    const first = String(out).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0];
    if (first && fs.existsSync(first)) return first;
  } catch { /* PATH 里没有 */ }
  try {
    const probe = spawnSync('ffmpeg', ['-version'], { windowsHide: true, timeout: 20000 });
    if (probe.status === 0) return 'ffmpeg';
  } catch { /* 直接调用也不行 */ }
  const bundled = findBundledFfmpeg();
  return bundled && fs.existsSync(bundled) ? bundled : '';
}

/** 合成 30 秒 1280x720 testsrc + 正弦音轨 */
function buildTestMedia(ffmpeg, outFile) {
  const args = [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    '-shortest',
    outFile,
  ];
  const res = spawnSync(ffmpeg, args, { encoding: 'utf8', windowsHide: true, timeout: 180000, maxBuffer: 32 * 1024 * 1024 });
  if (res.status !== 0 || !fs.existsSync(outFile)) {
    const tail = String(res.stderr || '').trim().split(/\r?\n/).slice(-3).join(' | ');
    throw new Error(`ffmpeg 合成失败（退出码 ${res.status}）${tail ? `：${tail}` : ''}`);
  }
  return fs.statSync(outFile).size;
}

/* ───────────────── B1 画布渲染分级 ───────────────── */

async function runB1(cdp, ctx) {
  const result = { levels: [] };
  console.log(`  三档各开一次画布：点项目卡 → 等 .cv-node 数达标 → 再等两帧 → ${ZOOM_TIMES} 次 Ctrl+滚轮缩放`);
  for (const scale of SCALES) {
    const item = { scale: scale.key, expectedNodes: scale.nodes, actualNodes: 0, openMs: 0, firstFrameMs: 0, fps: 0, rssMB: 0, ok: false, note: '' };
    try {
      const opened = await cdp.evaluate(`__load.openProjectCanvas(${JSON.stringify([scale.id, scale.name])}, ${scale.nodes})`, NODE_WAIT_MS + 20000);
      if (!opened || typeof opened !== 'object') throw new Error('页面没有返回打开结果');
      item.actualNodes = Number(opened.nodes) || 0;
      item.openMs = Number(opened.ms) || 0;
      item.firstFrameMs = Number(opened.firstFrameMs) || 0;
      item.ok = Boolean(opened.ok);
      if (!opened.ok) item.note = String(opened.reason || '节点数未达标');
      if (item.actualNodes && item.actualNodes < scale.nodes) {
        item.note = [item.note, `期望 ${scale.nodes} 个节点，实际渲染 ${item.actualNodes} 个`].filter(Boolean).join('；');
      }
      const zoom = await cdp.evaluate(`__load.zoomBurst(${ZOOM_TIMES}, ${ZOOM_GAP_MS})`, 120000);
      if (zoom && zoom.reason) {
        item.note = [item.note, `缩放未测：${zoom.reason}`].filter(Boolean).join('；');
      } else if (zoom) {
        item.fps = Number(zoom.fps) || 0;
        if (!zoom.zoomed) item.note = [item.note, '缩放事件没有派发成功'].filter(Boolean).join('；');
        if (item.fps > 0 && item.fps < THRESHOLDS.fpsGood) item.note = [item.note, `FPS ${item.fps} 低于 ${THRESHOLDS.fpsGood}`].filter(Boolean).join('；');
      }
      item.rssMB = rssAt(ctx.samples, Date.now()) ?? 0;
      console.log(`    ${scale.key}：节点 ${item.actualNodes}/${scale.nodes} · 开放 ${item.openMs}ms · 首帧 ${item.firstFrameMs}ms · ${item.fps} FPS · RSS ${item.rssMB}MB`);
    } catch (error) {
      item.note = [item.note, `测量失败：${error.message || error}`].filter(Boolean).join('；');
      console.log(`    ${scale.key} 测量失败：${error.message || error}`);
    }
    result.levels.push(item);
  }
  return result;
}

/* ───────────────── B2 数据处理 ───────────────── */

async function runB2(cdp, ctx) {
  const result = { board: [], script: [], assets: [] };
  console.log(`  分镜页：分别打开三档项目，计时到行数达标`);
  for (const scale of SCALES) {
    const entry = { shots: scale.shots, renderMs: 0, ok: false, note: '' };
    try {
      const opened = await cdp.evaluate(`__load.openProjectOnly(${JSON.stringify([scale.id, scale.name])})`, 40000);
      if (!opened || !opened.ok) {
        entry.note = `打不开 ${scale.id}：${(opened && opened.reason) || '未知'}${opened && opened.cards && opened.cards.length ? `（现有卡片：${opened.cards.join(' / ')}）` : ''}`;
      } else {
        const res = await cdp.evaluate(`__load.measureBoard(${scale.shots}, 60000)`, 90000);
        entry.renderMs = Number(res && res.ms) || 0;
        entry.ok = Boolean(res && res.ok);
        entry.note = [res && res.note, res && res.selector ? `行选择器 ${res.selector}` : '', res && res.rows !== undefined ? `实际 ${res.rows} 行` : '']
          .filter(Boolean).join('；');
        console.log(`    ${scale.key}：${entry.ok ? '达标' : '未达标'} · ${entry.renderMs}ms · ${res && res.rows} 行（${res && res.metaShots} 个镜头）`);
      }
    } catch (error) {
      entry.note = [entry.note, `测量失败：${error.message || error}`].filter(Boolean).join('；');
    }
    result.board.push(entry);
  }

  console.log(`  剧本页：打开 stress-extreme，计时到 textarea 出现内容`);
  try {
    const extreme = SCALES[SCALES.length - 1];
    const opened = await cdp.evaluate(`__load.openProjectOnly(${JSON.stringify([extreme.id, extreme.name])})`, 40000);
    if (!opened || !opened.ok) {
      result.script.push({ kb: 0, loadMs: 0, note: `打不开 ${extreme.id}：${(opened && opened.reason) || '未知'}` });
    } else {
      const res = await cdp.evaluate('__load.measureScript(60000)', 90000);
      result.script.push({
        kb: Number(res && res.kb) || 0,
        loadMs: Number(res && res.ms) || 0,
        note: [res && res.note, res && res.chars ? `${res.chars} 字` : ''].filter(Boolean).join('；'),
      });
      console.log(`    剧本 ${res && res.kb}KB · ${res && res.ms}ms（${res && res.chars} 字）`);
    }
  } catch (error) {
    result.script.push({ kb: 0, loadMs: 0, note: `测量失败：${error.message || error}` });
  }

  console.log(`  资产页：计时到列表条目数达标（${EXTREME_ASSETS} 个）`);
  try {
    const res = await cdp.evaluate(`__load.measureAssets(${EXTREME_ASSETS}, 120000)`, 150000);
    result.assets.push({
      files: Number(res && res.rows) || 0,
      renderMs: Number(res && res.ms) || 0,
      note: [res && res.note, res && res.countText ? `页面统计：${res.countText}` : '', res && res.rows > EXTREME_ASSETS ? '（含其它项目的素材）' : '']
        .filter(Boolean).join('；'),
    });
    console.log(`    资产 ${res && res.rows} 条 · ${res && res.ms}ms（${res && res.countText}）`);
  } catch (error) {
    result.assets.push({ files: 0, renderMs: 0, note: `测量失败：${error.message || error}` });
  }
  return result;
}

/* ───────────────── B3 媒体处理并发 ───────────────── */

async function runB3(cdp, ctx) {
  const result = { concurrency: [], note: '' };
  const notes = [];
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    result.note = '本机 PATH 与应用目录都没有 ffmpeg，无法合成 30 秒测试视频，B3 整项跳过';
    console.log(`    ${result.note}`);
    return result;
  }
  console.log(`    ffmpeg：${ffmpeg}`);

  const mediaFile = path.join(ctx.runDir, 'stress-30s.mp4');
  try {
    const bytes = buildTestMedia(ffmpeg, mediaFile);
    console.log(`    已合成 ${mediaFile}（${(bytes / 1024 / 1024).toFixed(2)}MB，1280x720 / 30 秒）`);
  } catch (error) {
    result.note = `合成测试视频失败，B3 整项跳过：${error.message || error}`;
    console.log(`    ${result.note}`);
    return result;
  }

  /* 主进程 projectSource() 只接受项目目录内的文件，所以复制一份进 stress-peak 给桥用 */
  const projectId = 'stress-peak';
  const inProject = path.join(PROJECTS_ROOT, projectId, 'stress-30s.mp4');
  let mediaPath = inProject;
  try {
    fs.mkdirSync(path.dirname(inProject), { recursive: true });
    fs.copyFileSync(mediaFile, inProject);
    ctx.cleanupFiles.push(inProject);
  } catch (error) {
    mediaPath = mediaFile;
    notes.push(`无法把测试视频复制进 ${projectId}（${error.message || error}），改用 runDir 路径，桥可能拒绝`);
  }

  const req = { id: projectId, file: mediaPath, peaks: 800 };
  let probe;
  try {
    probe = await cdp.evaluate(`(async () => {
      const s = window.studio;
      if (!s || typeof s.audioWaveform !== 'function') return { ok: false, error: 'window.studio.audioWaveform 不可用' };
      const res = await s.audioWaveform(${JSON.stringify(req)});
      return { ok: Boolean(res && res.ok !== false), error: String((res && res.error) || '') };
    })()`, 180000);
  } catch (error) {
    probe = { ok: false, error: `探测调用失败：${error.message || error}` };
  }
  if (!probe || !probe.ok) {
    result.note = `audioWaveform 桥不可用（${(probe && probe.error) || '未知'}），B3 整项跳过`;
    console.log(`    ${result.note}`);
    return result;
  }
  console.log(`    桥可用：audioWaveform 单发通过，开始并发梯度 ${B3_LEVELS.join(' / ')}（每档 ${B3_TASKS_PER_LEVEL} 个任务）`);

  for (const n of B3_LEVELS) {
    const entry = {
      n,
      tasks: B3_TASKS_PER_LEVEL,
      ok: 0,
      failed: 0,
      failRatePct: 0,
      totalMs: 0,
      throughputPerMin: 0,
      cpuPeakPct: null,
      rssPeakMB: null,
      note: '',
    };
    const from = Date.now();
    try {
      const wave = await cdp.evaluate(`__load.mediaWave(${JSON.stringify(req)}, ${n}, ${B3_TASKS_PER_LEVEL}, 120000)`, 900000);
      const to = Date.now();
      if (!wave || !wave.ok) {
        entry.note = String((wave && wave.reason) || '页面没有返回结果');
      } else {
        const tasks = Array.isArray(wave.tasks) ? wave.tasks : [];
        entry.ok = tasks.filter((item) => item.ok).length;
        entry.failed = tasks.length - entry.ok;
        entry.failRatePct = tasks.length ? round((entry.failed / tasks.length) * 100, 2) : 0;
        entry.totalMs = Number(wave.spanMs) || 0;
        entry.throughputPerMin = entry.totalMs > 0 ? round((tasks.length / (entry.totalMs / 60000)), 1) : 0;
        const bad = tasks.filter((item) => !item.ok).slice(0, 2).map((item) => item.error).filter(Boolean);
        if (bad.length) entry.note = `失败样本：${bad.join(' / ')}`;
      }
      const stats = windowStats(ctx.samples, from, to);
      entry.cpuPeakPct = stats.cpuPeakPct;
      entry.rssPeakMB = stats.rssPeakMB;
      if (stats.cpuSource === 'nearest') entry.note = [entry.note, 'CPU 峰值取最近一次采样区间（窗口内采样点不足）'].filter(Boolean).join('；');
    } catch (error) {
      entry.note = [entry.note, `测量失败：${error.message || error}`].filter(Boolean).join('；');
    }
    console.log(`    并发 ${n}：成功 ${entry.ok} / 失败 ${entry.failed}（${entry.failRatePct}%）· ${entry.totalMs}ms · ${entry.throughputPerMin} 任务/分钟 · CPU ${entry.cpuPeakPct}% · RSS ${entry.rssPeakMB}MB`);
    result.concurrency.push(entry);
    if (n !== B3_LEVELS[B3_LEVELS.length - 1]) await sleep(5000);
  }
  result.note = notes.length
    ? notes.join('；')
    : `测试视频 ${mediaFile}；主进程只接受项目目录内的源文件，实际调用用 ${inProject}（跑完已删这份副本）`;
  return result;
}

/* ───────────────── B4 导出队列 ───────────────── */

async function runB4(cdp, ctx) {
  const result = { concurrency: [], note: '' };
  const notes = [];
  const projectId = 'stress-peak';
  let probe;
  try {
    probe = await cdp.evaluate(`(() => {
      const s = window.studio;
      if (!s) return { ok: false, error: 'window.studio 不存在' };
      if (typeof s.exportProject !== 'function') return { ok: false, error: 'window.studio.exportProject 不可用' };
      return { ok: true, error: '' };
    })()`);
  } catch (error) {
    probe = { ok: false, error: `探测失败：${error.message || error}` };
  }
  if (!probe || !probe.ok) {
    result.note = `找不到可用的导出桥（${(probe && probe.error) || '未知'}），B4 整项跳过`;
    console.log(`    ${result.note}`);
    return result;
  }
  console.log(`    导出桥：studio.exportProject(id) → 导出队列；并发梯度 ${B4_LEVELS.join(' / ')}（单任务上限 ${EXPORT_TASK_TIMEOUT_MS / 1000}s）`);

  for (const n of B4_LEVELS) {
    const total = Math.max(4, n);
    const entry = {
      n,
      tasks: total,
      ok: 0,
      failed: 0,
      timeout: 0,
      completionRatePct: 0,
      totalMs: 0,
      maxWaitMs: 0,
      note: '',
    };
    try {
      const wave = await cdp.evaluate(
        `__load.exportWave(${JSON.stringify(projectId)}, ${n}, ${total}, ${EXPORT_TASK_TIMEOUT_MS})`,
        EXPORT_TASK_TIMEOUT_MS * total + 60000,
      );
      if (!wave || !wave.ok) {
        entry.note = String((wave && wave.reason) || '页面没有返回结果');
      } else {
        const tasks = Array.isArray(wave.tasks) ? wave.tasks : [];
        entry.ok = tasks.filter((item) => item.ok).length;
        entry.failed = tasks.length - entry.ok;
        entry.timeout = tasks.filter((item) => item.timeout).length;
        entry.completionRatePct = tasks.length ? round((entry.ok / tasks.length) * 100, 2) : 0;
        entry.totalMs = Number(wave.spanMs) || 0;
        entry.maxWaitMs = tasks.length ? Math.max(...tasks.map((item) => Number(item.ms) || 0)) : 0;
        for (const item of tasks) if (item.ok && item.path) ctx.cleanupFiles.push(String(item.path));
        const bad = tasks.filter((item) => !item.ok).slice(0, 2).map((item) => item.error).filter(Boolean);
        if (bad.length) entry.note = `失败样本：${bad.join(' / ')}`;
        if (entry.ok < tasks.length) entry.note = [entry.note, `未全部完成（失败 ${entry.failed}，其中超时 ${entry.timeout}）`].filter(Boolean).join('；');
      }
      if (entry.totalMs > 0 && entry.maxWaitMs >= entry.totalMs * 0.8) {
        entry.note = [entry.note, '导出走串行队列，后入队的任务等待时间接近整段耗时'].filter(Boolean).join('；');
      }
    } catch (error) {
      entry.note = [entry.note, `测量失败：${error.message || error}`].filter(Boolean).join('；');
    }
    console.log(`    并发 ${n}：完成 ${entry.ok}/${entry.tasks}（${entry.completionRatePct}%）· 最长等待 ${entry.maxWaitMs}ms · 超时 ${entry.timeout}`);
    result.concurrency.push(entry);
    if (n !== B4_LEVELS[B4_LEVELS.length - 1]) await sleep(3000);
  }
  result.note = notes.length ? notes.join('；') : '导出产物为本轮新建的 zip，已在收尾时按返回路径清理';
  return result;
}

/* ───────────────── B5 助手运行时并发 ───────────────── */

/** 覆盖 llm 配置指向本地 mock；拿不到原配置就不覆盖（避免弄脏用户真实设置） */
async function pointLlmToMock(cdp, modelPort) {
  let original = null;
  try {
    const list = await cdp.evaluate('window.studio.apiConfigList()');
    original = list && list.configs && list.configs.llm ? list.configs.llm : null;
  } catch (error) {
    return { ok: false, reason: `读不到原 llm 配置：${error.message || error}`, original: null };
  }
  if (!original) return { ok: false, reason: '读不到原 llm 配置（configs.llm 为空）', original: null };
  const saved = await cdp.evaluate(`window.studio.apiConfigSave('llm', ${JSON.stringify({
    baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    path: '/chat/completions',
    model: 'stress-load',
    apiKey: 'stress-load-key',
    enabled: true,
  })})`);
  if (!saved || saved.ok === false) return { ok: false, reason: `覆盖 llm 配置失败：${(saved && saved.error) || '未知'}`, original };
  return { ok: true, reason: '', original };
}

async function restoreLlm(cdp, original) {
  if (!original) return '';
  try {
    const res = await cdp.evaluate(`window.studio.apiConfigSave('llm', ${JSON.stringify(original)})`);
    return res && res.ok === false ? `还原 llm 配置失败：${res.error || '未知'}` : '';
  } catch (error) {
    return `还原 llm 配置失败：${error.message || error}`;
  }
}

async function runB5(cdp, ctx) {
  const result = { levels: [], note: '' };
  const notes = [];
  let originalLlm = null;
  const pointed = await pointLlmToMock(cdp, ctx.modelPort);
  originalLlm = pointed.original;
  if (!pointed.ok) {
    result.note = `助手并发未启动：${pointed.reason}`;
    console.log(`    ${result.note}`);
    return result;
  }
  console.log(`    助手并发梯度 ${B5_LEVELS.join(' / ')}（mock SSE ${CHUNKS} 片 × ${CHUNK_INTERVAL_MS}ms）`);
  try {
    for (const n of B5_LEVELS) {
      const entry = { n, sessions: [] };
      try {
        const wave = await cdp.evaluate(
          `__load.runAssistantWave(${n}, ${JSON.stringify('并发压测：只用一句话回答，不要调用任何工具。')}, 60000)`,
          n * 30000 + 120000,
        );
        if (!wave || !wave.ok) {
          entry.sessions.push({ ttfbMs: 0, totalMs: 0, ok: false, note: String((wave && wave.reason) || '页面没有返回结果') });
        } else {
          for (const item of wave.sessions || []) {
            entry.sessions.push({ ttfbMs: Number(item.ttfbMs) || 0, totalMs: Number(item.totalMs) || 0, ok: Boolean(item.ok), note: String(item.note || '') });
          }
          const ids = (wave.sessions || []).map((item) => item.id).filter(Boolean);
          ctx.assistantSessions.push(...ids);
          try {
            const removed = await cdp.evaluate(`__load.removeSessions(${JSON.stringify(ids)})`, 60000);
            const failed = (removed || []).filter((item) => !item.ok).length;
            if (failed) notes.push(`并发 ${n}：${failed} 个会话删除失败`);
            ctx.assistantSessions = ctx.assistantSessions.filter((id) => !ids.includes(id));
          } catch (error) {
            notes.push(`并发 ${n}：删除会话失败（${error.message || error}）`);
          }
        }
      } catch (error) {
        entry.sessions.push({ ttfbMs: 0, totalMs: 0, ok: false, note: `测量失败：${error.message || error}` });
      }
      const okCount = entry.sessions.filter((item) => item.ok).length;
      const ttfb = entry.sessions.map((item) => item.ttfbMs).filter((value) => value > 0);
      console.log(`    并发 ${n}：成功 ${okCount}/${entry.sessions.length} · 首 token ${ttfb.length ? `${Math.min(...ttfb)}–${Math.max(...ttfb)}ms` : '无'}`);
      result.levels.push(entry);
      if (n !== B5_LEVELS[B5_LEVELS.length - 1]) await sleep(1500);
    }
    if (!ctx.mock.state.requests) notes.push('mock 模型一次请求都没收到（助手没有真的走流式）');
    else notes.push(`mock 模型共收到 ${ctx.mock.state.requests} 次请求`);
  } finally {
    const restoreNote = await restoreLlm(cdp, originalLlm);
    if (restoreNote) notes.push(restoreNote);
  }
  result.note = notes.join('；');
  return result;
}

/* ───────────────── B6 长稳混合负载 ───────────────── */

async function runB6(cdp, ctx, durationMs) {
  const result = { durationMs, samples: [], slopeMBPerMin: 0, exceptions: [], crashed: false };
  const errorStart = cdp.errors.length;
  const fromWall = Date.now();

  /* 先确保画布上有节点（#cvViewport 存在），否则缩放这一环会一直空转 */
  const peak = SCALES[1];
  try {
    const opened = await cdp.evaluate(`__load.openProjectCanvas(${JSON.stringify([peak.id, peak.name])}, ${peak.nodes})`, NODE_WAIT_MS + 20000);
    if (!opened || !opened.ok) console.log(`    打开 ${peak.id} 未达标：${(opened && opened.reason) || '未知'}（缩放仍会派发，可能因 #cvViewport 不存在而落空）`);
    else console.log(`    已打开 ${peak.id}（${opened.nodes} 个节点），开始循环 ${Math.round(durationMs / 1000)} 秒`);
  } catch (error) {
    console.log(`    打开 ${peak.id} 失败：${error.message || error}（继续跑循环）`);
  }

  const started = Date.now();
  let index = 0;
  let failures = 0;
  let consecutiveErrors = 0;
  let lastReason = '';
  while (Date.now() - started < durationMs) {
    try {
      const tick = await cdp.evaluate(`__load.churnOnce(${index})`, 30000);
      if (!tick || !tick.ok) {
        failures += 1;
        if (tick && tick.reason) lastReason = String(tick.reason);
      }
      consecutiveErrors = 0;
    } catch (error) {
      failures += 1;
      consecutiveErrors += 1;
      lastReason = `渲染层无响应：${error.message || error}`;
      if (consecutiveErrors >= 5) {
        result.crashed = true;
        break;
      }
    }
    index += 1;
    await sleep(220);
  }
  await sleep(1200);

  const toWall = Date.now();
  const inWindow = ctx.samples.filter((item) => item.wall >= fromWall && item.wall <= toWall);
  const base = inWindow.length ? inWindow[0].wall : fromWall;
  result.samples = inWindow.map((item) => ({
    t: round((item.wall - base) / 1000, 1),
    rssMB: round(item.rssMB, 1),
    cpuSec: round(item.cpuSec, 2),
  }));
  result.slopeMBPerMin = round(
    slope(result.samples.map((item) => ({ x: item.t / 60, y: item.rssMB }))) ?? 0,
    3,
  );
  result.exceptions = cdp.errors.slice(errorStart).slice(0, 20);
  result.crashed = result.crashed || Boolean(ctx.child && ctx.child.exitCode !== null) || !processAlive(ctx.appPid);
  console.log(`    循环 ${index} 轮（失败 ${failures} 轮${lastReason ? `，最近原因：${lastReason}` : ''}）· 采样 ${result.samples.length} 点 · RSS 斜率 ${result.slopeMBPerMin} MB/分钟 · 异常 ${result.exceptions.length} 条 · ${result.crashed ? '进程消失' : '进程存活'}`);
  return result;
}

/* ───────────────── 主流程 ───────────────── */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runId = args.runId || `${stamp()}-load`;
  const runDir = path.join(STRESS_ROOT, runId);
  const outFile = path.join(runDir, 'raw-load.json');
  const executable = process.env.VERIFY_EXE
    ? path.resolve(ROOT, process.env.VERIFY_EXE)
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];

  console.log(`运行 ID：${runId}`);
  console.log(`产物文件：${outFile}`);
  console.log(`被测应用：${executable}`);
  console.log(`数据目录：真实数据目录（不传 --user-data-dir，才能看到 ${PROJECTS_ROOT} 下的 stress-* 项目）`);
  console.log(`测试项：${args.only.join(' / ')}`);
  console.log(`B6 时长：${Math.round(args.longMs / 1000)} 秒`);
  console.log(`阈值：extreme 首帧 ≤ ${THRESHOLDS.firstFrameExtremeMs}ms · FPS ≥ ${THRESHOLDS.fpsGood} · 8 并发媒体失败率 ≤ ${THRESHOLDS.mediaFailRatePct}% · RSS 斜率 ≤ ${THRESHOLDS.rssSlopeMBPerMin} MB/分钟`);

  if (args.dryRun) {
    console.log(`\n[演练] --dry-run：不启动应用、不写盘、不读硬件、不合成视频`);
    console.log(`  将执行：`);
    console.log(`   0) 检查是否已有「${APP_TITLE}」窗口实例（有就报错退出，不复用、不结束别人的实例）`);
    if (args.only.includes('b1')) console.log(`   1) B1 画布渲染分级：${SCALES.map((s) => `${s.key}(${s.nodes} 节点)`).join(' / ')}，各等 ≤${NODE_WAIT_MS / 1000}s + 2 帧，再 ${ZOOM_TIMES} 次 Ctrl+滚轮缩放（间隔 ${ZOOM_GAP_MS}ms）算 FPS，记阶段结束 RSS`);
    if (args.only.includes('b2')) console.log(`   2) B2 数据处理：分镜页 ${SCALES.map((s) => `${s.key}(${s.shots} 镜)`).join(' / ')} + extreme 剧本页 + 资产页（${EXTREME_ASSETS} 个）`);
    if (args.only.includes('b3')) console.log(`   3) B3 媒体并发：ffmpeg 合成 ${path.join(runDir, 'stress-30s.mp4')}（1280x720 / 30s / testsrc + 正弦音轨）→ 复制一份到 ${path.join(PROJECTS_ROOT, 'stress-peak', 'stress-30s.mp4')} 给 audioWaveform 用 → 并发 ${B3_LEVELS.join('/')} 各 ${B3_TASKS_PER_LEVEL} 个任务，档间冷却 5 秒`);
    if (args.only.includes('b4')) console.log(`   4) B4 导出队列：studio.exportProject('stress-peak') 并发 ${B4_LEVELS.join('/')}，单任务上限 ${EXPORT_TASK_TIMEOUT_MS / 1000}s，收尾按返回路径清理 zip`);
    if (args.only.includes('b5')) console.log(`   5) B5 助手并发：llm 指向本地 mock（${CHUNKS} 片 × ${CHUNK_INTERVAL_MS}ms），并发 ${B5_LEVELS.join('/')} 建会话同时发送，跑完删除会话并还原 llm 配置`);
    if (args.only.includes('b6')) console.log(`   6) B6 长稳混合：${Math.round(args.longMs / 1000)} 秒循环「切页 → 画布缩放 → 开/关助手面板」，每秒采样进程树，算 RSS 斜率`);
    console.log(`   7) 收尾：切回 home、删除本轮助手会话、只关本轮拉起的实例（CloseMainWindow → 失败再 Stop-Process）；不删任何项目`);
    console.log(`  将写入：${outFile}`);
    console.log(`\n[演练] 结束，未启动应用`);
    return;
  }

  if (!fs.existsSync(executable)) throw new Error(`找不到可执行文件：${executable}`);

  /* 已有实例：报错退出，不复用也不结束别人的窗口 */
  const existing = findAppInstances();
  if (existing.length) {
    console.log(`\n已存在「${APP_TITLE}」实例（pid=${existing.map((item) => item.id).join(',')}，标题「${existing[0].title}」）。`);
    console.log(`本轮要求独占真实数据目录做压力测试，请先关闭该应用再重跑。`);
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
  child.on('error', () => { /* 启动失败由下面的等待逻辑兜住 */ });
  const appPid = child.pid;

  const samples = [];
  const notes = [];
  const ctx = {
    runDir,
    appPid,
    child,
    samples,
    mock,
    modelPort,
    assistantSessions: [],
    cleanupFiles: [],
  };
  let sampler = null;
  let cdp = null;

  const b1 = { levels: [] };
  const b2 = { board: [], script: [], assets: [] };
  const b3 = { concurrency: [], note: '' };
  const b4 = { concurrency: [], note: '' };
  const b5 = { levels: [], note: '' };
  const b6 = { durationMs: args.longMs, samples: [], slopeMBPerMin: 0, exceptions: [], crashed: false };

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

    if (appPid) {
      sampler = startSampler(appPid, (item) => samples.push(item));
      console.log(`  进程树采样已启动（1 秒一次，pid=${appPid}）`);
    } else {
      notes.push('拿不到应用主进程 pid，进程树采样未启动（RSS/CPU 相关字段会是空值）');
    }

    if (args.only.includes('b1')) {
      console.log(`\n[B1] 画布渲染分级`);
      try {
        Object.assign(b1, await runB1(cdp, ctx));
      } catch (error) {
        notes.push(`B1 中止：${error.message || error}`);
      }
    }
    if (args.only.includes('b2')) {
      console.log(`\n[B2] 数据处理`);
      try {
        Object.assign(b2, await runB2(cdp, ctx));
      } catch (error) {
        notes.push(`B2 中止：${error.message || error}`);
      }
    }
    if (args.only.includes('b3')) {
      console.log(`\n[B3] 媒体处理并发`);
      try {
        Object.assign(b3, await runB3(cdp, ctx));
      } catch (error) {
        notes.push(`B3 中止：${error.message || error}`);
      }
    }
    if (args.only.includes('b4')) {
      console.log(`\n[B4] 导出队列`);
      try {
        Object.assign(b4, await runB4(cdp, ctx));
      } catch (error) {
        notes.push(`B4 中止：${error.message || error}`);
      }
    }
    if (args.only.includes('b5')) {
      console.log(`\n[B5] 助手运行时并发`);
      try {
        Object.assign(b5, await runB5(cdp, ctx));
      } catch (error) {
        notes.push(`B5 中止：${error.message || error}`);
      }
    }
    if (args.only.includes('b6')) {
      console.log(`\n[B6] 长稳混合负载（${Math.round(args.longMs / 1000)} 秒）`);
      try {
        Object.assign(b6, await runB6(cdp, ctx, args.longMs));
      } catch (error) {
        notes.push(`B6 中止：${error.message || error}`);
      }
    }
  } catch (error) {
    notes.push(`脚本中止：${error?.stack || error?.message || String(error)}`);
    console.log(`\n脚本中止：${error?.stack || error?.message || String(error)}`);
  } finally {
    /* 恢复现场：关助手面板 → 删本轮会话 → 切回 home */
    if (cdp) {
      try { await cdp.evaluate('__load.closeAssistantPanel()', 8000); } catch { /* 渲染层可能已无响应 */ }
      if (ctx.assistantSessions.length) {
        try {
          await cdp.evaluate(`__load.removeSessions(${JSON.stringify(ctx.assistantSessions)})`, 60000);
        } catch { /* 删不掉就留着 */ }
      }
      try {
        const home = await cdp.evaluate(`__load.switchPage('home')`, 8000);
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

    /* 清理本轮自己造出来的文件：导出 zip 与复制进项目目录的测试视频（不动项目本身） */
    for (const file of ctx.cleanupFiles) {
      try {
        fs.rmSync(file, { force: true });
      } catch { /* 被占用就留着 */ }
    }
  }

  /* 判定只做机械判定；缺失项给 null，不算失败 */
  const extremeLevel = b1.levels.find((item) => Number(item.expectedNodes) === 1000);
  const level8 = b3.concurrency.find((item) => Number(item.n) === 8);
  const b1Pass = extremeLevel && extremeLevel.firstFrameMs > 0 && extremeLevel.fps > 0
    ? extremeLevel.firstFrameMs <= THRESHOLDS.firstFrameExtremeMs && extremeLevel.fps >= THRESHOLDS.fpsGood
    : null;
  const b3Pass = level8 && level8.totalMs > 0 ? level8.failRatePct <= THRESHOLDS.mediaFailRatePct : null;
  const b6Pass = b6.samples.length
    ? b6.crashed === false && b6.slopeMBPerMin <= THRESHOLDS.rssSlopeMBPerMin
    : null;

  const raw = {
    runId,
    generatedAt: new Date().toISOString(),
    appPid: appPid || 0,
    hardware,
    b1,
    b2,
    b3,
    b4,
    b5,
    b6,
    thresholds: THRESHOLDS,
    verdict: { b1Pass: b1Pass, b3Pass: b3Pass, b6Pass: b6Pass },
  };
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(raw, null, 2), 'utf8');

  const fmt = (value) => (value === null ? '未测' : value ? '通过' : '未通过');
  console.log(`\n汇总`);
  for (const item of b1.levels) {
    console.log(`  B1 ${item.scale}：节点 ${item.actualNodes}/${item.expectedNodes} · 开放 ${item.openMs}ms · 首帧 ${item.firstFrameMs}ms · ${item.fps} FPS · RSS ${item.rssMB}MB${item.ok ? '' : '（未达标）'}`);
  }
  for (const item of b2.board) console.log(`  B2 分镜 ${item.shots} 镜：${item.renderMs}ms${item.ok ? '' : '（未达标）'}`);
  for (const item of b2.script) console.log(`  B2 剧本 ${item.kb}KB：${item.loadMs}ms`);
  for (const item of b2.assets) console.log(`  B2 资产 ${item.files} 个：${item.renderMs}ms`);
  for (const item of b3.concurrency) console.log(`  B3 并发 ${item.n}：成功 ${item.ok}/${item.tasks} · ${item.totalMs}ms · ${item.throughputPerMin} 任务/分钟 · CPU ${item.cpuPeakPct}% · RSS ${item.rssPeakMB}MB`);
  for (const item of b4.concurrency) console.log(`  B4 并发 ${item.n}：完成率 ${item.completionRatePct}% · 最长等待 ${item.maxWaitMs}ms · 超时 ${item.timeout}`);
  for (const item of b5.levels) {
    const okCount = item.sessions.filter((row) => row.ok).length;
    console.log(`  B5 并发 ${item.n}：成功 ${okCount}/${item.sessions.length}`);
  }
  console.log(`  B6：${Math.round(b6.durationMs / 1000)} 秒 · 采样 ${b6.samples.length} 点 · RSS 斜率 ${b6.slopeMBPerMin} MB/分钟 · 异常 ${b6.exceptions.length} 条 · ${b6.crashed ? '进程消失' : '进程存活'}`);
  console.log(`  判定：B1 ${fmt(b1Pass)} · B3 ${fmt(b3Pass)} · B6 ${fmt(b6Pass)}`);
  if (b3.note) console.log(`  B3 说明：${b3.note}`);
  if (b4.note) console.log(`  B4 说明：${b4.note}`);
  if (b5.note) console.log(`  B5 说明：${b5.note}`);
  for (const note of notes) console.log(`  说明：${note}`);
  if (appLog) console.log(`  应用日志 ${appLog.length} 字符（仅记录长度，内容不入产物）`);
  console.log(`产物路径：${outFile}`);
}

main().catch((error) => {
  console.log(`脚本异常：${error?.stack || error?.message || String(error)}`);
  process.exitCode = 1;
});
