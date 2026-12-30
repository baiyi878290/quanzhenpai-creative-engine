/**
 * MCP 预设目录验证
 *
 * 检查：
 * 1. 预设目录条目齐全且字段完整；
 * 2. 桌面控制类预设标注了外部运行时依赖与联网要求；
 * 3. 一键添加后进入 MCP 列表，重复添加幂等；
 * 4. 删除后从列表消失；
 * 5. 全程无渲染脚本异常。
 *
 * 为了不在门禁里联网拉取依赖，添加的是一条本地回声服务，不触碰真实预设运行时。
 *
 * 用法：node scripts/verify-mcp-catalog.mjs
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-mcp-profile');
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
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 超时`)); }, 40000);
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
    await sleep(1600);

    const catalog = await cdp.evaluate(`(async () => await api.mcp.catalog())()`);
    check('预设目录不少于 5 条', catalog.length >= 5, `${catalog.length} 条`);
    check('每条都带名称/命令/说明/来源', catalog.every((item) => item.name && item.command && item.description && item.source));
    const winmcp = catalog.find((item) => item.id === 'mcp-windows');
    check('桌面控制预设标注 uvx/python 依赖且需联网',
      Boolean(winmcp) && winmcp.requires.includes('uvx') && winmcp.requires.includes('python') && winmcp.offline === false,
      winmcp ? winmcp.requires.join(',') : '未找到 windows-mcp');
    check('可用性字段为布尔值', catalog.every((item) => typeof item.available === 'boolean'),
      catalog.map((item) => `${item.id}:${item.available}`).join(' '));

    const added = await cdp.evaluate(`(async () => {
      await api.mcp.upsert({ id: 'verify-echo', name: '门禁回声', command: 'cmd', args: '/c echo ok', enabled: false });
      const list = await api.mcp.list();
      return list.map((item) => ({ id: item.id, name: item.name }));
    })()`);
    check('一键添加后进入 MCP 列表', added.some((item) => item.id === 'verify-echo'), `列表 ${added.length} 条`);

    const again = await cdp.evaluate(`(async () => {
      await api.mcp.upsert({ id: 'verify-echo', name: '门禁回声', command: 'cmd', args: '/c echo ok', enabled: false });
      const list = await api.mcp.list();
      return list.filter((item) => item.id === 'verify-echo').length;
    })()`);
    check('重复添加不产生重复条目', again === 1, `${again} 条`);

    const removed = await cdp.evaluate(`(async () => {
      await api.mcp.remove('verify-echo');
      const list = await api.mcp.list();
      return list.filter((item) => item.id === 'verify-echo').length;
    })()`);
    check('删除后从列表消失', removed === 0);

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
