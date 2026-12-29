/**
 * 离线可用性验证（M4）
 *
 * 用 Chromium 的域名解析拦截把外网全部置为不可达，验证：
 * 1. 应用仍能正常启动并进入画布；
 * 2. 依赖生成后端的条目不会静默失败，而是给出明确的配置提示；
 * 3. 断网状态下画布操作不产生未捕获异常。
 *
 * 用法：node scripts/verify-offline.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-offline-profile');
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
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
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 超时`)); }, 20000);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    errors,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate 失败');
      return response.result?.result?.value;
    },
  };
}

async function main() {
  const debugPort = await freePort();
  const profile = path.join(PROFILE, String(debugPort));
  const executable = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const child = spawn(executable, [
    ROOT,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: 'ignore', windowsHide: true });

  let cdp;
  const projectIds = [];
  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached'));
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch { /* 等待启动 */ }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('断网状态下应用未能在 30 秒内启动');
    check('断网仍能启动应用', true);

    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1800);

    check('断网下 preload 桥接可用', await cdp.evaluate('Boolean(window.studio && window.studio.assistant)'));
    check('断网下画布控件就绪', await cdp.evaluate('Boolean(document.getElementById("cvViewport") && document.getElementById("cvAllFunc"))'));

    const project = await cdp.evaluate(`api.createProject('verify_offline')`);
    projectIds.push(project.id);
    await cdp.evaluate(`(() => {
      try {
        if (typeof state === 'undefined' || !state) return false;
        state.current = { id: ${JSON.stringify(project.id)}, name: 'verify_offline' };
        return true;
      } catch { return false; }
    })()`);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.enter(); return true; })()`);
    await sleep(700);
    check('断网下可进入画布', await cdp.evaluate('Boolean(document.getElementById("cvWorld"))'));

    // 依赖生成后端的条目：断网时必须是明确提示，而不是静默失败或长时间挂起
    const toast = await cdp.evaluate(`(async () => {
      document.getElementById('cvAllFunc').click();
      await new Promise((r) => setTimeout(r, 400));
      const item = [...document.querySelectorAll('#cvAllFeaturesPanel .cv-allf-item')]
        .find((el) => (el.textContent || '').trim() === '智能续写');
      if (!item) return { found: false, text: '' };
      item.click();
      await new Promise((r) => setTimeout(r, 600));
      return { found: true, text: (document.getElementById('toast')?.textContent || '').trim() };
    })()`);
    check('需后端条目可被点击并有明确提示', toast.found && /配置|接口|后端|Key/i.test(toast.text), toast.text.slice(0, 40));
    check('断网启动无未捕获异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' / '));
  } finally {
    if (cdp) {
      await cdp.evaluate(`(async () => {
        for (const id of ${JSON.stringify(projectIds)}) { try { await api.deleteProject(id); } catch {} }
        return true;
      })()`).catch(() => {});
      cdp.close();
    }
    try { child.kill(); } catch { /* 忽略 */ }
    await sleep(400);
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 留待下次 */ }
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`离线验证异常：${error.message}`);
  process.exit(1);
});
