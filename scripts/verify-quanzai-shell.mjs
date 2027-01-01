/**
 * 全崽外壳门禁（Electron + CDP）
 *
 * 验证窗口真的能起来、CSP 没有内联脚本、preload 白名单正确、
 * 关键控件齐备、设置能落盘并打码、无工作区时发送会如实报错、关闭后进程会退出。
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
      }, 30000);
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

async function main() {
  if (!fs.existsSync(ENTRY)) {
    console.log('FAIL 缺少 dist-quanzai/main.cjs，请先执行 npm run build:quanzai');
    process.exit(1);
  }
  if (!fs.existsSync(EXE)) {
    console.log('FAIL 找不到 electron 可执行文件');
    process.exit(1);
  }

  const debugPort = await freePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-shell-'));
  // 预置一个最小插件：验证「装进去就能在设置页看到并可启停」这条真实链路
  const demoPlugin = path.join(userData, 'plugins', 'hello-qz');
  fs.mkdirSync(demoPlugin, { recursive: true });
  fs.writeFileSync(
    path.join(demoPlugin, 'plugin.json'),
    JSON.stringify(
      {
        schema: 'qz-plugin/1',
        id: 'com.quanzai.hello',
        name: '示例插件 Hello',
        version: '0.1.0',
        main: 'index.cjs',
        capabilities: {
          tools: [{ name: 'hello_world', description: '打招呼', parameters: { type: 'object', properties: {} } }],
        },
        permissions: { fs: 'none' },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(demoPlugin, 'index.cjs'), "exports.run = async function (tool, args) { return 'hi ' + JSON.stringify(args); };\n");
  const child = spawn(
    EXE,
    [ENTRY, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--remote-debugging-port=${debugPort}`],
    { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, QZ_USER_DATA: userData } },
  );

  let cdp;
  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('quanzai.html'));
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        /* 等待启动 */
      }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('全崽未在 30 秒内开放调试页面');

    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1200);

    const title = await cdp.evaluate('document.title');
    check('窗口标题是「全崽」', title === '全崽', `实测 ${title}`);

    const dcl = await cdp.evaluate(
      `(() => { const n = performance.getEntriesByType('navigation')[0]; return n ? Math.round(n.domContentLoadedEventEnd) : -1; })()`,
    );
    check('首屏 DOMContentLoaded 在 3000ms 内', typeof dcl === 'number' && dcl >= 0 && dcl < 3000, `实测 ${dcl}ms`);

    const ids = ['qzInput', 'qzSend', 'qzStop', 'qzOpen', 'qzSettingsBtn', 'qzTree', 'qzPatches', 'qzPatchCount', 'qzMessages'];
    const dom = await cdp.evaluate(`Object.fromEntries(${JSON.stringify(ids)}.map((id) => [id, Boolean(document.getElementById(id))]))`);
    check('关键控件齐备', ids.every((id) => dom?.[id]), JSON.stringify(dom));

    const inline = await cdp.evaluate("document.querySelectorAll('script:not([src])').length");
    check('页面没有内联脚本（CSP 要求）', inline === 0, `内联脚本 ${inline} 个`);

    const csp = await cdp.evaluate("document.querySelector('meta[http-equiv=\"Content-Security-Policy\"]')?.content || ''");
    check('CSP 声明 script-src 只允许 self', String(csp).includes("script-src 'self'"), csp);

    const bridge = await cdp.evaluate(
      `(() => { const q = window.quanzai || {}; return { chatSend: typeof q.chatSend, chatCancel: typeof q.chatCancel, patchAccept: typeof q.patchAccept, settingsSave: typeof q.settingsSave, onRunEvent: typeof q.onRunEvent, ipc: typeof q.ipcRenderer }; })()`,
    );
    check(
      'preload 暴露了必需方法',
      ['chatSend', 'chatCancel', 'patchAccept', 'settingsSave', 'onRunEvent'].every((key) => bridge?.[key] === 'function'),
      JSON.stringify(bridge),
    );
    check('preload 没有泄漏 ipcRenderer', bridge?.ipc === 'undefined', JSON.stringify(bridge));

    const emptyHint = await cdp.evaluate("document.getElementById('qzMessages')?.textContent || ''");
    check('未配置模型时给出可执行提示', String(emptyHint).includes('设置'), emptyHint.slice(0, 60));

    await cdp.evaluate("document.getElementById('qzSettingsBtn').click()");
    await sleep(700);
    const drawerOpen = await cdp.evaluate("!document.getElementById('qzSettings').classList.contains('qz-hidden')");
    check('点「设置」能打开抽屉', drawerOpen === true);

    const pluginText = await cdp.evaluate("document.getElementById('qzPlugins')?.textContent || ''");
    check('设置页能列出已安装插件', String(pluginText).includes('示例插件'), String(pluginText).slice(0, 80));
    const pluginCount = await cdp.evaluate("window.quanzai.pluginsList().then((list) => list.length)");
    check('pluginsList 能读到已安装插件', pluginCount === 1, String(pluginCount));
    const toggled = await cdp.evaluate(
      "window.quanzai.pluginsToggle('com.quanzai.hello', false).then((list) => list[0] && list[0].enabled)",
    );
    check('停用插件后状态变为 false', toggled === false, String(toggled));

    await cdp.evaluate(`
      document.getElementById('qzBaseUrl').value = 'https://api.example.com/v1';
      document.getElementById('qzApiKey').value = 'sk-test-abcd1234';
      document.getElementById('qzModel').value = 'test-model';
      document.getElementById('qzSettingsSave').click();
    `);
    await sleep(700);
    const placeholder = await cdp.evaluate("document.getElementById('qzApiKey').placeholder || ''");
    const hint = await cdp.evaluate("document.getElementById('qzSettingsHint')?.textContent || ''");
    check('保存后 API Key 以打码形式回显', String(placeholder).includes('***'), `placeholder=${placeholder} hint=${hint}`);
    const leaked = await cdp.evaluate("document.body.innerHTML.includes('sk-test-abcd1234')");
    check('页面 DOM 里不残留 API Key 原文', leaked === false, String(leaked));

    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    check('设置真的落到了独立 userData', saved?.llm?.model === 'test-model', JSON.stringify(saved?.llm?.model));
    check('独立 userData 目录生效', fs.existsSync(path.join(userData, 'settings.json')), userData);

    await cdp.evaluate("document.getElementById('qzSettingsClose').click()");
    await cdp.evaluate(`
      document.getElementById('qzInput').value = '帮我改个文件';
      document.getElementById('qzSend').click();
    `);
    await sleep(800);
    const afterSend = await cdp.evaluate("document.getElementById('qzMessages')?.textContent || ''");
    check('未打开工作区就发送会如实报错', String(afterSend).includes('工作区'), String(afterSend).slice(-80));

    // 进程退出会直接断开 CDP，这里等不到回包属预期，不能当成失败
    try {
      await cdp.send('Browser.close');
    } catch {
      /* 连接已断开 */
    }
    for (let i = 0; i < 40 && child.exitCode === null; i += 1) await sleep(250);
    check('关闭后进程退出（不残留）', child.exitCode !== null, `exitCode=${child.exitCode}`);
  } finally {
    cdp?.close();
    if (child.exitCode === null) child.kill();
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch {
      // 进程刚退出时 Chromium 缓存文件可能仍被占用，清不掉就留给系统，不影响门禁结论
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.log(`FAIL 外壳门禁异常 → ${err && err.message ? err.message : err}`);
  console.log(`\nPASS ${pass} / FAIL ${fail + 1}`);
  process.exit(1);
});
