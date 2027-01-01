/**
 * 全崽 P2 外壳门禁（Electron + CDP，真机）
 *
 * 验证编辑器 / 符号搜索 / 补全在真实窗口里的链路：
 *  - 点文件进编辑器，内容与磁盘一致；
 *  - 符号搜索能定位到文件与行；
 *  - 编辑后「存入补丁」只入队、不改盘，接受后才落盘；
 *  - 没配置模型时请求补全如实报错（按钮与 Ctrl+Enter 两条路径）；
 *  - 越界路径的入队请求被拒绝。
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
      /* 等启动 */
    }
    await sleep(400);
  }
  return null;
}

async function waitUntil(cdp, expression, predicate, timeoutMs = 20000) {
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
  if (!fs.existsSync(ENTRY)) {
    console.log('FAIL 缺少 dist-quanzai/main.cjs，请先执行 npm run build:quanzai');
    process.exit(1);
  }
  if (!fs.existsSync(EXE)) {
    console.log('FAIL 找不到 electron 可执行文件');
    process.exit(1);
  }

  const debugPort = await freePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p2-shell-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p2-ws-'));

  const mathFile = 'math.ts';
  const originalMath = 'export function add(a: number, b: number) {\n  return a + b;\n}\n';
  fs.writeFileSync(path.join(project, mathFile), originalMath, 'utf8');
  fs.writeFileSync(
    path.join(project, 'legacy.ts'),
    'export class LegacyRunner {\n  run() {\n    return 1;\n  }\n}\n',
    'utf8',
  );

  // 待安装的插件源目录（模拟用户在本地写好的插件）
  const pluginSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p2-plugin-'));
  fs.writeFileSync(
    path.join(pluginSrc, 'plugin.json'),
    `${JSON.stringify(
      {
        schema: 'qz-plugin/1',
        id: 'p2-shell-demo',
        name: 'P2 门禁示例插件',
        version: '0.1.0',
        main: 'index.cjs',
        capabilities: {
          tools: [{ name: 'p2_demo', description: '门禁用示例工具', parameters: { type: 'object', properties: {}, required: [] } }],
        },
        permissions: { fs: 'none', shell: false, net: [] },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(pluginSrc, 'index.cjs'), 'exports.run = async () => "ok";\n', 'utf8');

  const child = spawn(
    EXE,
    [ENTRY, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--remote-debugging-port=${debugPort}`],
    { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, QZ_USER_DATA: userData } },
  );

  let cdp;
  try {
    const page = await waitForPage(debugPort, (url) => url.includes('quanzai.html'));
    if (!page) throw new Error('编码窗口未在 30 秒内开放调试页面');
    cdp = cdpClient(page.webSocketDebuggerUrl);
    await cdp.ready;
    await sleep(1200);

    check('左栏有符号搜索框', (await cdp.evaluate("Boolean(document.getElementById('qzSymbolInput'))")) === true);
    check('编辑器默认隐藏（不抢对话空间）', (await cdp.evaluate("document.getElementById('qzEditor').classList.contains('qz-hidden')")) === true);

    await cdp.evaluate(`window.quanzai.workspaceOpen(${JSON.stringify(project)})`);
    await cdp.evaluate("document.getElementById('qzRefreshTree').click()");
    await sleep(600);

    // 1) 点文件 → 编辑器
    const treeHasFile = await cdp.evaluate(`Boolean(document.querySelector('#qzTree [data-rel="${mathFile}"]'))`);
    check('文件树里能看到真实文件', treeHasFile === true);
    await cdp.evaluate(`document.querySelector('#qzTree [data-rel="${mathFile}"]').click()`);
    const opened = await waitUntil(
      cdp,
      "(() => ({ hidden: document.getElementById('qzEditor').classList.contains('qz-hidden'), path: document.getElementById('qzEditorPath').textContent, value: document.getElementById('qzEditorArea').value }))()",
      (state) => state && state.hidden === false,
      15000,
    );
    check('点文件后编辑器打开', opened && opened.hidden === false);
    check('编辑器内容与磁盘一致', opened && opened.value === originalMath, JSON.stringify(opened && opened.value));
    check('编辑器打开时对话区让位', (await cdp.evaluate("document.getElementById('qzMessages').classList.contains('qz-hidden')")) === true);

    // 2) 符号搜索
    await cdp.evaluate(`
      var input = document.getElementById('qzSymbolInput');
      input.value = 'Legacy';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    const symbolText = await waitUntil(
      cdp,
      "document.getElementById('qzSymbolList').textContent",
      (text) => String(text).includes('Legacy'),
      15000,
    );
    check('符号搜索能找到 LegacyRunner', String(symbolText).includes('LegacyRunner'), String(symbolText));
    check('符号结果带文件与行号', String(symbolText).includes('legacy.ts:1'), String(symbolText));

    await cdp.evaluate("document.querySelector('#qzSymbolList .qz-symbol').click()");
    const jumped = await waitUntil(
      cdp,
      "(() => ({ path: document.getElementById('qzEditorPath').textContent, caret: document.getElementById('qzEditorArea').selectionStart }))()",
      (state) => state && state.path.includes('legacy.ts'),
      15000,
    );
    check('点符号结果跳到目标文件', jumped && jumped.path.includes('legacy.ts'), JSON.stringify(jumped));
    check('光标定位到定义所在行', jumped && jumped.caret === 0, JSON.stringify(jumped));

    // 3) 编辑 + 存入补丁（只入队）
    await cdp.evaluate(`
      document.querySelector('#qzTree [data-rel="${mathFile}"]').click();
    `);
    await waitUntil(cdp, "document.getElementById('qzEditorPath').textContent", (text) => String(text).includes('math.ts'), 15000);
    const edited = 'export function add(a: number, b: number) {\n  return a + b + 0;\n}\n';
    await cdp.evaluate(`
      document.getElementById('qzEditorArea').value = ${JSON.stringify(edited)};
      document.getElementById('qzStage').click();
    `);
    const patchCount = await waitUntil(
      cdp,
      "document.getElementById('qzPatchCount').textContent",
      (text) => String(text) === '1',
      15000,
    );
    check('存入补丁后右栏补丁数变为 1', String(patchCount) === '1', String(patchCount));
    check('暂存阶段磁盘没有被改动', fs.readFileSync(path.join(project, mathFile), 'utf8') === originalMath);
    check('补丁卡显示为「修改」而不是新建', (await cdp.evaluate("document.querySelector('#qzPatches').textContent")).includes('修改'));

    // 4) 接受后才落盘
    await cdp.evaluate("document.getElementById('qzAcceptAll').click()");
    const applied = await waitUntil(
      cdp,
      "document.getElementById('qzPatchCount').textContent",
      (text) => String(text) === '0',
      15000,
    );
    check('接受后补丁清空', String(applied) === '0', String(applied));
    check('接受后磁盘内容变为编辑后的内容', fs.readFileSync(path.join(project, mathFile), 'utf8') === edited);

    // 5) 没配置模型时补全如实报错（按钮路径）
    await cdp.evaluate("document.getElementById('qzComplete').click()");
    const completeMsg = await waitUntil(
      cdp,
      "document.getElementById('qzStatus').textContent + '|' + document.getElementById('qzMessages').textContent",
      (text) => String(text).includes('还没有配置模型'),
      20000,
    );
    check('未配置模型时点「补全」如实报错', String(completeMsg).includes('还没有配置模型'), String(completeMsg).slice(0, 160));
    check('没有伪造补全预览', (await cdp.evaluate("document.getElementById('qzPreview').classList.contains('qz-hidden')")) === true);

    // 6) 键盘路径（Ctrl+Enter）同样如实报错
    await cdp.evaluate(`
      var area = document.getElementById('qzEditorArea');
      area.focus();
      area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    `);
    await sleep(1200);
    check(
      'Ctrl+Enter 触发的是同一条补全链路',
      String(await cdp.evaluate("document.getElementById('qzStatus').textContent")).includes('还没有配置模型') ||
        String(await cdp.evaluate("document.getElementById('qzMessages').textContent")).includes('还没有配置模型'),
    );

    // 7) 越界路径的入队请求被拒
    const escape = await cdp.evaluate(
      "window.quanzai.fileStage('../escape.ts', 'x').then(() => 'ok').catch((err) => String(err && err.message ? err.message : err))",
    );
    check('越界路径入队被拒绝', /工作区|越界|outside|inside/i.test(String(escape)), String(escape).slice(0, 160));

    // 8) 返回对话
    await cdp.evaluate("document.getElementById('qzEditorClose').click()");
    await sleep(300);
    check('返回对话后编辑器收起、对话复原', (await cdp.evaluate("document.getElementById('qzEditor').classList.contains('qz-hidden')")) === true &&
      (await cdp.evaluate("document.getElementById('qzMessages').classList.contains('qz-hidden')")) === false);

    // 9) 插件本地安装：走真实 IPC（对话框路径不自动化，用目录直装同一条 store 逻辑）
    const installed = await cdp.evaluate(`window.quanzai.pluginsInstall(${JSON.stringify(pluginSrc)})`);
    check('本地安装插件成功', installed?.ok === true, JSON.stringify(installed?.errors || installed));
    const pluginIds = await cdp.evaluate('window.quanzai.pluginsList().then((list) => list.map((item) => item.id))');
    check('插件列表里出现刚装的插件', Array.isArray(pluginIds) && pluginIds.includes('p2-shell-demo'), JSON.stringify(pluginIds));
    check('设置抽屉里有「从本地安装」入口', (await cdp.evaluate("Boolean(document.getElementById('qzPluginsInstall'))")) === true);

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
    for (const dir of [userData, project, pluginSrc]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Chromium 缓存可能仍被占用，交给系统
      }
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.log(`FAIL P2 外壳门禁异常 → ${err && err.message ? err.message : err}`);
  console.log(`\nPASS ${pass} / FAIL ${fail + 1}`);
  process.exit(1);
});
