/**
 * 助手时延门禁（C6 / S4 验收）
 *
 * 真实 Electron + 真实 IPC + 本地 mock SSE（240 个分片、每片 15ms，约 3.6 秒），量三件事：
 *   1. 首 token 到达渲染层的时延；
 *   2. 首屏出现流式文本（纯文本增量写入）的时延；
 *   3. 流式期间的长任务（>120ms 的 long task）数量与最长耗时。
 *
 * 同时断言 C1 的渲染契约：流式期间气泡带 `is-streaming`（纯文本，不做每帧 markdown 重解析），
 * 结束后该标记消失且内容变成 markdown 结构（说明收尾做了完整渲染）。
 *
 * 诚实边界：这是本机实测时延，不是云端服务商时延；阈值按本机基线给出，
 * 换机器/换模型时这些数字会变，门禁只保证"不比基线明显退化"。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-assistant-latency-profile');
const CHUNKS = 240;
const INTERVAL_MS = 15;
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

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
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const callId = ++id;
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 20秒超时`)); }, 20000);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    errors,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

/** mock 模型：立刻回 200，然后按固定节奏推 240 个分片（含换行，覆盖纯文本换行渲染） */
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
      }, INTERVAL_MS);
      res.on('close', () => clearInterval(timer));
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, state };
}

async function main() {
  const debugPort = await freePort();
  const modelPort = await freePort();
  const mock = await startMock(modelPort);
  const profile = path.join(PROFILE, String(debugPort));
  const executable = process.env.VERIFY_EXE
    ? path.resolve(ROOT, process.env.VERIFY_EXE)
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];
  const child = spawn(executable, [
    ...appArgs, '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  // 主进程把「本轮场景 / 工具数」打在 stdout，这里收起来用于核对 C3 的裁剪是否真的生效
  let appLog = '';
  if (child.stdout) child.stdout.on('data', (chunk) => { appLog += String(chunk); });
  if (child.stderr) child.stderr.on('data', (chunk) => { appLog += String(chunk); });

  let cdp;
  const sessionIds = [];
  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached'));
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch { /* 等待应用启动 */ }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('应用未在30秒内开放调试页面');
    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1800);

    await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify({ enabled: true, baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'latency-test-key', model: 'latency-test' })})`);
    const session = await cdp.evaluate(`api.assistant.create({ title: '助手时延基线' })`);
    sessionIds.push(session.id);
    await cdp.evaluate('location.reload(); true');
    await sleep(2200);

    /* 埋点：全部在页面里做，避免跨进程取样把 IPC 开销算成渲染开销 */
    await cdp.evaluate(`(() => {
      window.__lat = { t0: 0, firstDelta: 0, firstStream: 0, done: 0, longtasks: [] };
      window.__latOff = api.assistant.onRun((payload) => {
        const ev = payload.event || (payload.data && payload.data.event) || payload;
        if (!ev || !ev.type) return;
        if ((ev.type === 'delta' || ev.type === 'message.delta') && !window.__lat.firstDelta) {
          window.__lat.firstDelta = performance.now();
        }
        if (['run.finished','run.completed','run.failed','done','error','cancelled'].includes(ev.type) && !window.__lat.done) {
          window.__lat.done = performance.now();
        }
      });
      window.__latWatch = setInterval(() => {
        if (!window.__lat.firstStream && document.querySelector('.assistant-markdown.is-streaming')) {
          window.__lat.firstStream = performance.now();
        }
      }, 20);
      try {
        window.__latObserver = new PerformanceObserver((list) => {
          list.getEntries().forEach((entry) => window.__lat.longtasks.push(Math.round(entry.duration)));
        });
        window.__latObserver.observe({ type: 'longtask', buffered: false });
      } catch (err) { window.__latObserver = null; }
      return true;
    })()`);

    const started = await cdp.evaluate(`(() => { window.__lat.t0 = performance.now(); return api.assistant.send(${JSON.stringify({ sessionId: session.id, text: '普通问答测试', model: 'auto', thinking: 'default', permission: 'manual' })}); })()`);
    if (!started || !started.ok) throw new Error(started?.error || '发送失败');

    let finished = null;
    for (let i = 0; i < 400; i += 1) {
      const data = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
      const message = data.messages.find((item) => item.runId === started.runId && item.role === 'assistant');
      if (message && message.status !== 'running') { finished = message; break; }
      await sleep(50);
    }
    if (!finished) throw new Error('这一轮未在 20 秒内结束');
    await sleep(300);

    const lat = await cdp.evaluate('window.__lat');
    const dom = await cdp.evaluate(`(() => {
      clearInterval(window.__latWatch);
      if (window.__latObserver) window.__latObserver.disconnect();
      const hosts = [...document.querySelectorAll('.assistant-markdown')];
      const last = hosts.at(-1);
      return {
        streaming: hosts.filter((el) => el.classList.contains('is-streaming')).length,
        paragraphs: last ? last.querySelectorAll('p').length : 0,
        text: last ? last.textContent.slice(-40) : '',
      };
    })()`);

    const firstDeltaMs = Math.round(lat.firstDelta - lat.t0);
    const firstStreamMs = Math.round(lat.firstStream - lat.t0);
    const totalMs = Math.round((lat.done || 0) - lat.t0);
    const longTasks = lat.longtasks || [];
    const worst = longTasks.length ? Math.max(...longTasks) : 0;

    console.log(`     基线：首 token ${firstDeltaMs}ms / 首屏纯文本 ${firstStreamMs}ms / 整轮 ${totalMs}ms / 长任务 ${longTasks.length} 个（最长 ${worst}ms）`);

    check('mock 收到一次模型请求', mock.state.requests >= 1, `requests=${mock.state.requests}`);
    check('首 token 时延 ≤ 1500ms', firstDeltaMs > 0 && firstDeltaMs <= 1500, `${firstDeltaMs}ms`);
    check('首屏出现流式文本 ≤ 2500ms', firstStreamMs > 0 && firstStreamMs <= 2500, `${firstStreamMs}ms`);
    check('整轮时延 ≤ 12000ms（mock 自身耗时约 3.6s）', totalMs > 0 && totalMs <= 12000, `${totalMs}ms`);
    check('流式期间没有 >300ms 的长任务', worst <= 300, `longtasks=${JSON.stringify(longTasks)}`);
    check('流式期间长任务不超过 4 个', longTasks.length <= 4, `count=${longTasks.length}`);
    check('流式期间气泡走纯文本增量（带 is-streaming）', firstStreamMs > 0, `firstStream=${firstStreamMs}ms`);
    check('结束后 is-streaming 标记已摘掉', dom.streaming === 0, JSON.stringify({ streaming: dom.streaming }));
    check('结束后内容为 markdown 结构（收尾做了完整渲染）', dom.paragraphs >= 1, `p=${dom.paragraphs}`);
    check('最终内容完整到最后一个分片', finished.content.includes(`第${CHUNKS}段`), `len=${finished.content.length}`);

    /* C3：场景化工具白名单——再发一句创作语汇，核对主进程日志里的场景与工具数 */
    const sceneLine = /\[assistant\] 场景=(\w+)（[^\n]*?工具=(\d+)/;
    const chatHit = appLog.match(new RegExp(`\\[assistant\\] 场景=chat（[^\\n]*?工具=(\\d+)`));
    const chatTools = chatHit ? Number(chatHit[1]) : 0;
    await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, text: '分镜怎么设计更稳', model: 'auto', thinking: 'default', permission: 'auto' })})`);
    let createTools = 0;
    for (let i = 0; i < 150; i += 1) {
      const match = appLog.match(new RegExp(`\\[assistant\\] 场景=create（[^\\n]*?工具=(\\d+)`));
      if (match) { createTools = Number(match[1]); break; }
      await sleep(100);
    }
    check('主进程日志记录了本轮场景（可核对为什么这么裁）',
      Boolean(appLog.match(sceneLine)) && /场景=chat（/.test(appLog) && createTools > 0,
      `chat=${chatTools} create=${createTools}`);
    check('创作场景比问答场景多挂工具（工作台动作只在创作/控制场景出现）',
      chatTools > 0 && createTools > chatTools, `chat=${chatTools} create=${createTools}`);

    check('无渲染脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' / '));
  } finally {
    try { cdp?.close(); } catch { /* 已关闭 */ }
    mock.server.close();
    if (child && !child.killed) child.kill();
    await sleep(300);
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  check('验证脚本执行完成', false, error?.stack || error?.message || String(error));
  console.log(`\n${results.length - 1}/${results.length} 通过（脚本异常中止）`);
  process.exitCode = 1;
});
