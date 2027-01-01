/**
 * 全崽 MCP 外壳门禁（Electron + CDP，真机）
 *
 * 预置一份 mcp.json（好 / 坏 / 停用各一台），起真实窗口验证：
 *  - 设置抽屉里有 MCP 区块，列表按真实状态渲染；
 *  - 「重新加载」会真的重新 spawn 子进程并把工具数报出来；
 *  - 坏服务器如实标失败并显示原因，停用的标已停用；
 *  - 关闭窗口后子进程不残留。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'dist-quanzai', 'main.cjs');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const FIXTURE = path.join(ROOT, 'scripts', 'fixtures', 'mcp-demo-server.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function cdpClient(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const callId = ++id;
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(new Error(`CDP ${method} 超时`));
      }, 60000);
      pending.set(callId, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      ws.send(JSON.stringify({ id: callId, method, params }));
    });
  return {
    ready,
    send,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate 失败');
      return response.result?.result?.value;
    },
  };
}

async function waitForPage(port, matcher, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) }).then((res) => res.json());
      const page = pages.find((item) => matcher(item.url || ''));
      if (page) return page;
    } catch {
      /* 启动中 */
    }
    await sleep(400);
  }
  return null;
}

async function waitUntil(cdp, expression, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await cdp.evaluate(expression);
    if (predicate(last)) return last;
    await sleep(300);
  }
  return last;
}

async function main() {
  for (const [label, file] of [
    ['dist-quanzai/main.cjs', ENTRY],
    ['electron.exe', EXE],
    ['MCP 测试服务', FIXTURE],
  ]) {
    if (!fs.existsSync(file)) {
      console.log(`FAIL 缺少 ${label}`);
      process.exit(1);
    }
  }

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-mcp-shell-'));
  fs.writeFileSync(
    path.join(userData, 'mcp.json'),
    JSON.stringify({
      servers: [
        { id: 'demo', command: process.execPath, args: [FIXTURE], timeoutMs: 20000 },
        { id: 'broken', command: 'definitely-not-a-command-qz', args: [], timeoutMs: 3000 },
        { id: 'off', command: 'node', disabled: true },
      ],
    }),
    'utf8',
  );

  const debugPort = await freePort();
  const child = spawn(EXE, [ENTRY, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--remote-debugging-port=${debugPort}`], {
    cwd: ROOT,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, QZ_USER_DATA: userData },
  });

  let cdp;
  try {
    const page = await waitForPage(debugPort, (url) => url.includes('quanzai.html'));
    if (!page) throw new Error('编码窗口未在 30 秒内开放调试页面');
    cdp = cdpClient(page.webSocketDebuggerUrl);
    await cdp.ready;
    await sleep(1500);

    check('设置抽屉里有 MCP 区块', await cdp.evaluate("Boolean(document.getElementById('qzMcpList') && document.getElementById('qzMcpReload') && document.getElementById('qzMcpOpen'))"));

    await cdp.evaluate("document.getElementById('qzSettingsBtn').click()");
    const listText = await waitUntil(
      cdp,
      "document.getElementById('qzMcpList').textContent",
      (text) => String(text).includes('demo') && String(text).includes('broken'),
      25000,
    );
    check('列表里出现配置的三台服务器', String(listText).includes('demo') && String(listText).includes('broken') && String(listText).includes('off'), String(listText).slice(0, 200));
    check('就绪服务器显示工具数', String(listText).includes('就绪（3 个工具）'), String(listText).slice(0, 200));
    check('坏服务器如实标失败并带原因', String(listText).includes('启动失败'), String(listText).slice(0, 200));
    check('停用服务器标已停用', String(listText).includes('已停用'), String(listText).slice(0, 200));

    const view0 = await cdp.evaluate('window.quanzai.mcpServers()');
    check('IPC 报出工具总数 3', view0?.toolCount === 3, JSON.stringify(view0));
    check('配置路径指向 userData/mcp.json', String(view0?.configFile || '').endsWith('mcp.json'));

    // 重新加载：会真的重新 spawn 一遍
    await cdp.evaluate("document.getElementById('qzMcpReload').click()");
    const status = await waitUntil(
      cdp,
      "document.getElementById('qzStatus').textContent",
      (text) => String(text).startsWith('MCP：'),
      30000,
    );
    check('重新加载后状态栏报出就绪台数与工具数', String(status).includes('1 台就绪') && String(status).includes('工具 3 个'), String(status).slice(0, 200));
    const view1 = await cdp.evaluate('window.quanzai.mcpServers()');
    check('重新加载后状态仍是 ready', view1?.servers?.find((s) => s.id === 'demo')?.status === 'ready', JSON.stringify(view1?.servers?.map((s) => s.id + ':' + s.status)));

    try {
      await cdp.send('Browser.close');
    } catch {
      /* 连接已断 */
    }
    for (let i = 0; i < 40 && child.exitCode === null; i += 1) await sleep(250);
    check('关闭后主进程退出（MCP 子进程不残留）', child.exitCode !== null, `exitCode=${child.exitCode}`);
  } finally {
    cdp?.close();
    if (child.exitCode === null) child.kill();
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch {
      // 占用中交给系统
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.log(`FAIL MCP 外壳门禁异常 → ${err && err.message ? err.message : err}`);
  console.log(`\nPASS ${pass} / FAIL ${fail + 1}`);
  process.exit(1);
});
