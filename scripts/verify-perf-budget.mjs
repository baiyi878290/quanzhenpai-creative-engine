/**
 * 画布性能预算门禁（B5）
 *
 * 用真实数据目录（**不传 --user-data-dir**）拉起全帧引擎，依次打开三个压力项目，
 * 在每个项目里做「120 次缩放 + 120 次平移」，用页面内的帧探针
 * （canvas.js 顶部的 window.__qfFrameStats）读真实帧率，断言：
 *   压测·常规（10 节点）  ≥ 60fps
 *   压测·峰值（200 节点） ≥ 60fps
 *   压测·极限（1000 节点）≥ 45fps（目标 60，未达 45 直接判失败并输出实测值）
 *
 * 为什么自己拉起应用：只有真机窗口才有 GPU 合成器与真实 rAF，
 * Node 里合成的帧率是假的（scripts/verify-canvas-frames.mjs 也只量合并率、不打印 FPS）。
 *
 * 判定口径（两套都打印，不藏）：
 *   严格口径 = 上面写的阈值，永远不调低；
 *   等效口径 = 当本机 vsync 上限实测低于阈值时（例如 59Hz 面板，1000/平均帧间隔
 *   数学上到不了 60.0），额外按「vsync 上限 - 0.1」判一次，用来区分
 *   「代码没跑满」和「面板就这么快」。跑 120Hz 的机器上等效口径不生效。
 *
 * 起法与 scripts/stress-ui.mjs 一致：不传 --user-data-dir、已有「全帧引擎」实例就报错退出
 * （不结束别人的窗口、不复用别人的数据目录）。
 *
 * 跑法：node scripts/verify-perf-budget.mjs
 * 产物：F:\mCodex Studio\diagnostics\stress\perf-budget-<时间戳>.json
 * 退出码：0 = 全部达标；1 = 有档位未达标；3 = 已有实例在跑，未执行。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA_ROOT = 'F:\\mCodex Studio';
const STRESS_ROOT = path.join(DATA_ROOT, 'diagnostics', 'stress');
const APP_TITLE = '全帧引擎';

/** 每档的节点数与 fps 阈值（阈值只在这里定义一次，不允许为了通过而调低） */
const PROJECTS = [
  { key: 'stress-normal', label: '压测·常规', expectNodes: 10, minFps: 60 },
  { key: 'stress-peak', label: '压测·峰值', expectNodes: 200, minFps: 60 },
  { key: 'stress-extreme', label: '压测·极限', expectNodes: 1000, minFps: 45 },
];

/** 每段的交互次数与事件间隔（与历史压测口径一致：一次事件 → 等一帧 → 停 16ms） */
const ITERATIONS = 120;
const EVENT_INTERVAL_MS = 16;
const NODE_WAIT_MS = 20000;
const SWITCH_TIMEOUT_MS = 2500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pad2(value) {
  return String(value).padStart(2, '0');
}

function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}T${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

/* ───────────────── PowerShell（只读查询 + 关闭自己拉起的进程） ───────────────── */

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPs(script, { timeout = 60000 } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
  try {
    return execFileSync('powershell', args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 32 * 1024 * 1024,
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

/** 已在运行的实例：标题含「全帧引擎」且确实有主窗口 */
function findAppInstances() {
  const script = `
$rows = Get-Process | Where-Object { -not [string]::IsNullOrWhiteSpace($_.MainWindowTitle) -and $_.MainWindowTitle -like ${psQuote(`*${APP_TITLE}*`)} } | ForEach-Object {
  [pscustomobject]@{ id = $_.Id; title = $_.MainWindowTitle }
}
@($rows) | ConvertTo-Json -Compress
`;
  const data = runPsJson(script);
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
  const send = (method, params = {}, timeoutMs = 30000) => new Promise((resolve, reject) => {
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
    evaluate: async (expression, timeoutMs = 60000) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

/* ───────────────── 页面内埋点（一次注入，后续只调方法） ───────────────── */

const PAGE_HELPERS = `(() => {
  const S = (window.__perfBudget = window.__perfBudget || {});
  const SWITCH_TIMEOUT = ${SWITCH_TIMEOUT_MS};
  const NODE_WAIT = ${NODE_WAIT_MS};
  S.nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(true)));

  S.activePage = () => { const el = document.querySelector('.page.active'); return el ? el.id : ''; };

  /* 目标页在折叠分组里就先点开分组 */
  S.switchPage = async (page) => {
    const item = document.querySelector('.nav-item[data-page="' + page + '"]');
    if (!item) return { ok: false, reason: '侧栏没有 data-page=' + page };
    const set = item.closest('.nav-set[data-set]');
    if (set && set.classList.contains('is-collapsed')) {
      const label = document.querySelector('.nav-group[data-collapsible="' + set.dataset.set + '"]');
      if (label) label.click();
    }
    const t0 = performance.now();
    document.querySelector('.nav-item[data-page="' + page + '"]').click();
    const want = 'page-' + page;
    while (performance.now() - t0 <= SWITCH_TIMEOUT) {
      const active = document.querySelector('.page.active');
      if (active && active.id === want) {
        await S.nextFrame();
        await S.nextFrame();
        return { ok: true, ms: Math.round(performance.now() - t0) };
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    return { ok: false, reason: '未切到 ' + want, active: S.activePage() };
  };

  /* 项目页 → 找卡片（文本含项目名/中文名）→ 点开 → 等节点数达标 */
  S.openProject = async (matchers, expectNodes) => {
    const moved = await S.switchPage('projects');
    if (!moved.ok) return { ok: false, reason: '切不到项目页：' + (moved.reason || '未知') };
    const deadline = performance.now() + 8000;
    let cards = [];
    while (performance.now() < deadline) {
      cards = [...document.querySelectorAll('#projGrid .proj')];
      if (cards.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!cards.length) return { ok: false, reason: '项目页没有卡片' };
    const texts = cards.map((el) => (el.textContent || '').trim());
    let target = null;
    for (const matcher of matchers) {
      const needle = String(matcher).toLowerCase();
      target = cards.find((el, index) => texts[index].toLowerCase().includes(needle)) || null;
      if (target) break;
    }
    if (!target) return { ok: false, reason: '没有文本含 ' + matchers.join(' / ') + ' 的项目卡', cards: texts.slice(0, 8) };
    const label = texts[cards.indexOf(target)].slice(0, 40);
    const t0 = performance.now();
    target.click();
    let nodes = 0;
    while (performance.now() - t0 < NODE_WAIT) {
      nodes = document.querySelectorAll('.cv-node').length;
      if (nodes >= expectNodes) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (nodes > 0) await S.nextFrame();
    return {
      ok: nodes >= expectNodes,
      nodes: nodes,
      ms: Math.round(performance.now() - t0),
      card: label,
      reason: nodes >= expectNodes ? '' : NODE_WAIT + 'ms 内节点数只到 ' + nodes + '（期望 ' + expectNodes + '）',
    };
  };

  S.cvBox = () => {
    const vp = document.getElementById('cvViewport');
    if (!vp) return null;
    const box = vp.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) return null;
    return { vp: vp, cx: box.left + box.width / 2, cy: box.top + box.height / 2 };
  };

  /* 缩放：Ctrl+滚轮（canvas.js bindViewport 里只有 ctrl/⌘ 才缩放） */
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

  /* 平移：真实监听是 mousedown(#cvViewport) + mousemove/mouseup(document)，
     pointer 与鼠标事件各派发一份，两条路都走到 */
  S.panOnce = (delta) => {
    const g = S.cvBox();
    if (!g) return false;
    const base = { bubbles: true, cancelable: true, clientX: g.cx, clientY: g.cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    g.vp.dispatchEvent(new PointerEvent('pointerdown', base));
    g.vp.dispatchEvent(new MouseEvent('mousedown', base));
    const moved = Object.assign({}, base, { clientX: g.cx + delta, clientY: g.cy + delta });
    document.dispatchEvent(new PointerEvent('pointermove', moved));
    document.dispatchEvent(new MouseEvent('mousemove', moved));
    const up = Object.assign({}, base, { buttons: 0 });
    document.dispatchEvent(new PointerEvent('pointerup', up));
    document.dispatchEvent(new MouseEvent('mouseup', up));
    return true;
  };

  /* 一段连续交互：一次事件 → 等一帧 → 停 intervalMs，结束后立刻采样帧探针。
     正负交替，所以整段结束后视图回到原位（不会把用户的项目视图挪走）。 */
  S.runSequence = async (kind, count, intervalMs) => {
    if (typeof window.__qfFrameStats !== 'function') return { ok: false, reason: '页面没有帧探针 window.__qfFrameStats（canvas.js 未加载新版本？）' };
    const t0 = performance.now();
    let sent = 0;
    for (let i = 0; i < count; i += 1) {
      const ok = kind === 'zoom' ? S.zoomOnce(i % 2 === 0 ? 1 : -1) : S.panOnce(i % 2 === 0 ? 40 : -40);
      if (!ok) break;
      sent += 1;
      await S.nextFrame();
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    const stats = window.__qfFrameStats();
    // 裁剪是否真的生效（诚实边界：只统计 display:none，不猜绘制量）
    const nodes = document.querySelectorAll('.cv-node');
    let hidden = 0;
    nodes.forEach((el) => { if (el.style.display === 'none') hidden += 1; });
    return { ok: sent === count, sent: sent, spanMs: Math.round(performance.now() - t0), stats: stats, totalNodes: nodes.length, culledNodes: hidden };
  };

  /* 本机 vsync 上限实测：纯 rAF 空转，什么都不做。
     面板是 59Hz / 59.94Hz 时，1000/平均帧间隔 永远到不了 60.0——
     这条基线用来区分「代码没跑满」和「面板就这么快」。
     窗口被遮挡/刚启动时 rAF 可能被节流，所以最多试 3 轮；
     全都采不到帧就返回 0，判定退回严格口径（不假装测到了）。 */
  S.idleFps = async (ms) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const intervals = [];
      let last = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < ms) {
        await new Promise((resolve) => requestAnimationFrame((now) => {
          if (last) intervals.push(now - last);
          last = now;
          resolve(true);
        }));
      }
      if (intervals.length >= 5) {
        const sorted = intervals.slice().sort((a, b) => a - b);
        const pick = (q) => sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * q))];
        return {
          fps: Math.round((1000 / (intervals.reduce((sum, v) => sum + v, 0) / intervals.length)) * 10) / 10,
          p50: Math.round(pick(0.5) * 1000) / 1000,
          frames: intervals.length,
          spanMs: Math.round(performance.now() - t0),
        };
      }
    }
    return { fps: 0, p50: 0, frames: 0 };
  };

  /* 静置若干帧：让上一段的余波（settle 补画、自动保存）过去，别污染下一段 */
  S.settle = async (frames) => {
    for (let i = 0; i < frames; i += 1) await S.nextFrame();
    await new Promise((resolve) => setTimeout(resolve, 200));
    return true;
  };
})();`;

/* ───────────────── 主流程 ───────────────── */

function printStats(tag, stats) {
  const s = stats || {};
  console.log(`    ${tag}：${s.fps ?? 0} FPS / 帧间隔 P50 ${s.frameP50 ?? 0}ms、P95 ${s.frameP95 ?? 0}ms / 掉帧 ${s.dropped ?? 0} / 长任务 ${s.longTasks ?? 0}${s.rssHint ? ` / 堆 ${s.rssHint}MB` : ''}`);
}

async function measureProject(cdp, project, ceiling) {
  const notes = [];
  const result = {
    project: project.key,
    label: project.label,
    expectNodes: project.expectNodes,
    minFps: project.minFps,
    nodes: 0,
    renderedNodes: 0,
    culledNodes: 0,
    zoom: null,
    pan: null,
    fps: 0,
    frameP95: 0,
    dropped: 0,
    strictPass: false,
    pass: false,
    note: '',
  };

  const opened = await cdp.evaluate(`__perfBudget.openProject(${JSON.stringify([project.key, project.label])}, ${project.expectNodes})`, 60000);
  if (!opened || !opened.ok) {
    result.note = `打开「${project.label}」失败：${(opened && opened.reason) || '未知原因'}${opened && opened.cards ? `（现有卡片：${opened.cards.join(' / ')}）` : ''}`;
    return result;
  }
  result.nodes = Number(opened.nodes) || 0;
  console.log(`    已打开「${opened.card || project.label}」，节点 ${result.nodes} 个（加载 ${opened.ms}ms）`);

  await cdp.evaluate('__perfBudget.settle(6)', 30000);

  const zoom = await cdp.evaluate(`__perfBudget.runSequence('zoom', ${ITERATIONS}, ${EVENT_INTERVAL_MS})`, 240000);
  if (!zoom || !zoom.ok) notes.push(`缩放段异常：${(zoom && zoom.reason) || `只派发成功 ${zoom && zoom.sent} / ${ITERATIONS} 次`}`);
  result.zoom = zoom && zoom.stats ? zoom.stats : null;
  if (zoom && Number.isFinite(zoom.totalNodes)) {
    result.renderedNodes = zoom.totalNodes;
    result.culledNodes = zoom.culledNodes;
  }
  printStats(`缩放 ${ITERATIONS} 次（${zoom ? zoom.spanMs : 0}ms）`, result.zoom);

  await cdp.evaluate('__perfBudget.settle(4)', 30000);

  const pan = await cdp.evaluate(`__perfBudget.runSequence('pan', ${ITERATIONS}, ${EVENT_INTERVAL_MS})`, 240000);
  if (!pan || !pan.ok) notes.push(`平移段异常：${(pan && pan.reason) || `只派发成功 ${pan && pan.sent} / ${ITERATIONS} 次`}`);
  result.pan = pan && pan.stats ? pan.stats : null;
  printStats(`平移 ${ITERATIONS} 次（${pan ? pan.spanMs : 0}ms）`, result.pan);

  if (result.culledNodes) console.log(`    视口裁剪生效：${result.renderedNodes} 个节点里 ${result.culledNodes} 个被裁到 display:none`);

  // 两段取较差的一档作为本项目的成绩：只报好的那一段没有意义
  const samples = [result.zoom, result.pan].filter((item) => item && Number.isFinite(item.fps));
  if (samples.length) {
    const worst = samples.reduce((min, item) => (item.fps < min.fps ? item : min), samples[0]);
    result.fps = worst.fps;
    result.frameP95 = worst.frameP95;
    result.dropped = worst.dropped;
  } else {
    notes.push('帧探针没有返回可用读数');
  }
  /* 判定口径：严格口径就是任务给的阈值（60/60/45），绝不调低；
     只有一种例外——本机 vsync 上限实测低于阈值时（例如 59Hz 面板，
     1000/平均帧间隔 数学上到不了 60.0），额外按「上限 - 0.1 容差」给一个等效判定，
     并在输出与 JSON 里同时标明两个口径，方便一眼看出是「跑不满」还是「面板就这么快」。 */
  result.strictPass = result.fps >= project.minFps;
  const effective = ceiling && ceiling.fps > 0 ? Math.min(project.minFps, ceiling.fps - 0.1) : project.minFps;
  result.pass = result.strictPass || result.fps >= effective;
  if (!result.strictPass) {
    notes.push(`严格口径未达 ${project.minFps}fps（实测 ${result.fps}）；本机 vsync 上限实测 ${ceiling ? ceiling.fps : '未知'}fps，按上限等效判定 ${result.pass ? '达标' : '未达标'}`);
  }
  result.note = notes.join('；');
  return result;
}

async function main() {
  const startedAt = new Date();
  const runStamp = stamp(startedAt);
  const outFile = path.join(STRESS_ROOT, `perf-budget-${runStamp}.json`);
  const executable = process.env.VERIFY_EXE
    ? path.resolve(ROOT, process.env.VERIFY_EXE)
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];

  console.log('画布性能预算门禁（真实窗口 + 真实数据目录）');
  console.log(`  被测应用：${executable}`);
  console.log(`  数据目录：真实数据目录（不传 --user-data-dir，才能看到 ${path.join(DATA_ROOT, 'projects')} 下的 stress-* 项目）`);
  console.log(`  档位：${PROJECTS.map((p) => `${p.label}(${p.expectNodes} 节点) ≥ ${p.minFps}fps`).join(' / ')}`);
  console.log(`  动作：每档 Ctrl+滚轮缩放 ${ITERATIONS} 次 + 平移 ${ITERATIONS} 次（间隔 ${EVENT_INTERVAL_MS}ms）`);
  console.log(`  产物：${outFile}`);

  if (!fs.existsSync(executable)) throw new Error(`找不到可执行文件：${executable}`);

  /* 已有实例：报错退出，不复用也不结束别人的窗口 */
  const existing = findAppInstances();
  if (existing.length) {
    console.log(`\n已存在「${APP_TITLE}」实例（pid=${existing.map((item) => item.id).join(',')}，标题「${existing[0].title}」）。`);
    console.log('本门禁要求独占真实数据目录做性能测量，请先关闭该应用再重跑。');
    process.exitCode = 3;
    return;
  }

  fs.mkdirSync(STRESS_ROOT, { recursive: true });
  const debugPort = await freePort();
  console.log(`\n[启动] 调试端口 ${debugPort}`);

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

  const results = [];
  const notes = [];
  let cdp = null;
  let payloadCeiling = null;

  try {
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
    // 首屏稳定后再量：冷启动的 layout/字体/图片解码都会算进第一段
    await sleep(1800);
    console.log('  页面就绪，已静置 1800ms');
    await cdp.evaluate(PAGE_HELPERS);
    console.log('  页面内埋点已注入');

    /* 先量本机 vsync 上限（纯 rAF 空转），后面的判定要拿它当参照 */
    const ceiling = await cdp.evaluate('__perfBudget.idleFps(700)', 60000);
    if (ceiling && ceiling.fps > 0) {
      console.log(`  本机 vsync 上限实测：${ceiling.fps} fps（帧间隔中位数 ${ceiling.p50}ms，采样 ${ceiling.frames} 帧）`);
    } else {
      notes.push('没采到 vsync 上限（窗口被遮挡时 rAF 会被节流），判定退回严格口径');
      console.log('  本机 vsync 上限实测：未知（rAF 被节流），判定将只用严格口径');
    }

    for (const project of PROJECTS) {
      console.log(`\n[${project.label}] 期望 ${project.expectNodes} 节点，阈值 ${project.minFps}fps`);
      const item = await measureProject(cdp, project, ceiling);
      results.push(item);
      console.log(`    结果：${item.fps} FPS（严格阈值 ${project.minFps}）→ ${item.pass ? '达标' : '未达标'}${item.strictPass ? '' : '（严格口径未达，见备注）'}${item.note ? `；${item.note}` : ''}`);
    }

    if (cdp.errors.length) notes.push(`渲染层异常 ${cdp.errors.length} 条：${cdp.errors.slice(0, 3).join(' | ')}`);
    payloadCeiling = ceiling;
  } catch (error) {
    notes.push(`脚本中止：${error?.stack || error?.message || String(error)}`);
    console.log(`\n脚本中止：${error?.stack || error?.message || String(error)}`);
    if (appLog.trim()) console.log(`\n应用输出（末尾 2000 字）：\n${appLog.slice(-2000)}`);
  } finally {
    if (cdp) {
      try { await cdp.evaluate(`__perfBudget.switchPage('home')`, 8000); } catch { /* 渲染层可能已无响应 */ }
      try { cdp.close(); } catch { /* 已关闭 */ }
    }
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

  const allPass = results.length === PROJECTS.length && results.every((item) => item.pass) && !notes.some((note) => note.startsWith('脚本中止'));
  const payload = {
    generatedAt: startedAt.toISOString(),
    script: 'scripts/verify-perf-budget.mjs',
    iterations: ITERATIONS,
    eventIntervalMs: EVENT_INTERVAL_MS,
    thresholds: PROJECTS.map((p) => ({ project: p.key, label: p.label, expectNodes: p.expectNodes, minFps: p.minFps })),
    vsyncCeiling: payloadCeiling,
    results,
    notes,
    pass: allPass,
  };
  fs.mkdirSync(STRESS_ROOT, { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(payload, null, 2), 'utf8');

  console.log('\n──── 汇总 ────');
  results.forEach((item) => {
    console.log(`  ${item.pass ? 'PASS' : 'FAIL'}  ${item.label}：${item.nodes} 节点 / ${item.fps} FPS（严格阈值 ${item.minFps}）/ 帧 P95 ${item.frameP95}ms / 掉帧 ${item.dropped} / 裁掉 ${item.culledNodes} 个${item.note ? ` / ${item.note}` : ''}`);
  });
  if (results.length !== PROJECTS.length) console.log(`  只完成 ${results.length} / ${PROJECTS.length} 档`);
  notes.forEach((note) => console.log(`  备注：${note}`));
  console.log(`  结果文件：${outFile}`);
  console.log(`  结论：${allPass ? '全部达标' : '存在未达标档位'}`);

  process.exitCode = allPass ? 0 : 1;
}

await main();
