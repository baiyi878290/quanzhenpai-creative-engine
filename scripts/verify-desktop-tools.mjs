/**
 * 原生桌面能力验证
 *
 * 验证内容：
 * 1. 默认开启，六项能力全部就绪；
 * 2. 四个原生工具进入助手工具表，关闭开关后退出、重开后恢复；
 * 3. 七项自检真实执行（截屏落盘、鼠标定位、键盘注入、窗口枚举、UIA 读树、剪贴板往返、并发锁）；
 * 4. 设置页「本机能力」渲染六张能力卡与 MCP 预设目录；
 * 5. 全程无渲染脚本异常。
 *
 * 用法：node scripts/verify-desktop-tools.mjs
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-desktop-profile');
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
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 超时`)); }, 60000);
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
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: 'ignore', windowsHide: true });

  let cdp;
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
    if (!wsUrl) throw new Error('应用未能在 30 秒内启动');
    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1800);

    const caps = await cdp.evaluate(`(async () => {
      const info = await api.info();
      const learn = await api.learn.stats();
      window.__caps = info.desktopCapabilities;
      return { caps: info.desktopCapabilities, tools: learn.agentTools || [] };
    })()`);
    check('本机能力默认开启', caps.caps.enabled === true && caps.caps.available === true);
    check('六项能力全部就绪', caps.caps.items.length === 6 && caps.caps.items.every((item) => item.ready),
      caps.caps.items.map((item) => `${item.name}:${item.ready ? 'ok' : 'x'}`).join(' '));
    const names = caps.tools || [];
    check('助手工具表含 desktop_screen', names.includes('desktop_screen'), `共 ${names.length} 个工具`);
    check('助手工具表含 desktop_input', names.includes('desktop_input'));
    check('助手工具表含 desktop_window', names.includes('desktop_window'));
    check('助手工具表含 desktop_uia', names.includes('desktop_uia'));

    const tests = {};
    for (const kind of ['screen', 'input', 'keyboard', 'window', 'uia', 'clipboard', 'lock']) {
      tests[kind] = await cdp.evaluate(`(async () => await api.desktop.selfTest('${kind}'))()`);
    }
    check('截屏自检通过', tests.screen.ok && tests.screen.ms < 6000, `${tests.screen.ms}ms ${tests.screen.detail}`);
    check('鼠标定位自检通过', tests.input.ok, `${tests.input.ms}ms ${tests.input.detail}`);
    check('键盘注入自检通过', tests.keyboard.ok, `${tests.keyboard.ms}ms ${tests.keyboard.detail}`);
    check('窗口枚举自检通过', tests.window.ok, `${tests.window.ms}ms ${tests.window.detail}`);
    check('UIA 自检返回结构结果', typeof tests.uia.ok === 'boolean' && tests.uia.ms < 8000,
      `${tests.uia.ms}ms ${tests.uia.detail}`);
    check('剪贴板往返自检通过', tests.clipboard.ok, `${tests.clipboard.ms}ms ${tests.clipboard.detail}`);
    check('并发锁自检通过（最大并发 1）', tests.lock.ok, `${tests.lock.ms}ms ${tests.lock.detail}`);

    const ui = await cdp.evaluate(`(async () => {
      await openSettings();
      switchSettingsPage('native');
      // 预设目录要跑 5 次 where 探测，等行数稳定下来再断言
      for (let i = 0; i < 20; i += 1) {
        if (document.querySelectorAll('#npCatalog .np-row').length > 0) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const cards = Array.from(document.querySelectorAll('#npGrid .np-card'));
      const rows = Array.from(document.querySelectorAll('#npCatalog .np-row'));
      return {
        cards: cards.length,
        readyCards: cards.filter((el) => el.dataset.ready === '1').length,
        toggle: document.getElementById('npEnabled').checked,
        rows: rows.length,
        rowNames: rows.map((el) => el.querySelector('.np-row-name')?.textContent || ''),
      };
    })()`);
    check('设置页渲染六张能力卡', ui.cards === 6, String(ui.cards));
    check('六张卡状态均为就绪', ui.readyCards === 6, String(ui.readyCards));
    check('总开关回显为开启', ui.toggle === true);
    check('MCP 预设目录已列出', ui.rows >= 5, ui.rowNames.join(' / '));

    const off = await cdp.evaluate(`(async () => {
      await toggleNativeEnabled(false);
      const info = await api.info();
      const learn = await api.learn.stats();
      return { tools: learn.agentTools || [], caps: info.desktopCapabilities };
    })()`);
    check('关闭开关后原生工具退出工具表',
      !off.tools.includes('desktop_input') && !off.tools.includes('desktop_screen'),
      `剩余 ${off.tools.length} 个工具`);
    check('关闭后能力状态变为未启用', off.caps.enabled === false && off.caps.items.every((item) => !item.ready));

    const on = await cdp.evaluate(`(async () => {
      await toggleNativeEnabled(true);
      const info = await api.info();
      const learn = await api.learn.stats();
      return { tools: learn.agentTools || [], caps: info.desktopCapabilities };
    })()`);
    check('重开开关后原生工具恢复',
      on.tools.includes('desktop_input') && on.tools.includes('desktop_uia') && on.caps.enabled === true,
      `共 ${on.tools.length} 个工具`);

    check('全程无渲染脚本异常', cdp.errors.length === 0, cdp.errors[0] || '');
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    child.kill();
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('失败项：' + results.filter((item) => !item.ok).map((item) => item.name).join('、'));
    process.exitCode = 1;
  }
}

await main();
