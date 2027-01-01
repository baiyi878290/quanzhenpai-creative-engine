/**
 * 全崽 P3 外壳门禁（Electron + CDP，真机）
 *
 * 验证 P3 在真实窗口里的落地：
 *  - 设置抽屉里的角色模型与通知开关，保存后真的进了 settings.json；
 *  - 未配置模型时勾「编排」发送，如实报错而不是假装跑过；
 *  - 外部改文件后文件树自动刷新，编辑器会提示「已在外部被修改」；
 *  - 插件命令按钮只把提示词填进输入框，不自动发送。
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
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p3-shell-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p3-ws-'));
  fs.writeFileSync(path.join(project, 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n', 'utf8');

  // 带命令的插件源目录
  const pluginSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p3-plugin-'));
  fs.writeFileSync(
    path.join(pluginSrc, 'plugin.json'),
    `${JSON.stringify(
      {
        schema: 'qz-plugin/1',
        id: 'p3-cmd-demo',
        name: 'P3 命令示例',
        version: '0.1.0',
        capabilities: { commands: [{ id: 'audit', title: '安全自查', prompt: '请按安全风险把当前改动过一遍' }] },
        permissions: { fs: 'none', shell: false, net: [] },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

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

    // 1) 设置抽屉：角色模型三个输入 + 通知开关
    check('设置抽屉有规划/编码/审查三个模型输入', await cdp.evaluate("['qzRolePlan','qzRoleCode','qzRoleReview'].every((id) => Boolean(document.getElementById(id)))"));
    await cdp.evaluate("document.getElementById('qzSettingsBtn').click()");
    await sleep(700);
    check('通知开关默认是关的', (await cdp.evaluate("document.getElementById('qzNotify').checked")) === false);
    const notifyState = await cdp.evaluate('window.quanzai.notifyState()');
    check('通知能力查询返回 supported 与 enabled', typeof notifyState?.supported === 'boolean' && notifyState?.enabled === false, JSON.stringify(notifyState));

    // 2) 保存角色模型 + 通知开关，确认真的落盘
    await cdp.evaluate(`
      document.getElementById('qzRolePlan').value = 'planner-x';
      document.getElementById('qzRoleCode').value = 'coder-x';
      document.getElementById('qzRoleReview').value = 'reviewer-x';
      document.getElementById('qzNotify').checked = true;
      document.getElementById('qzSettingsSave').click();
    `);
    const saved = await waitUntil(
      cdp,
      'window.quanzai.settingsGet()',
      (settings) => settings && settings.roles && settings.roles.plan === 'planner-x',
      15000,
    );
    check('角色模型保存后能读回三项', saved?.roles?.plan === 'planner-x' && saved?.roles?.code === 'coder-x' && saved?.roles?.review === 'reviewer-x', JSON.stringify(saved?.roles));
    check('通知开关保存后为开', saved?.notify === true, String(saved?.notify));
    const rawSettings = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    check('settings.json 里真的有 roles 与 notify 字段', rawSettings.roles?.review === 'reviewer-x' && rawSettings.notify === true, JSON.stringify(rawSettings.roles));
    await cdp.evaluate("document.getElementById('qzSettingsClose').click()");

    // 3) 先打开工作区（发送前必须先有工作区，否则报的是另一句错），再验证编排与报错
    await cdp.evaluate(`window.quanzai.workspaceOpen(${JSON.stringify(project)})`);
    await sleep(800);
    check('树里能看到真实文件', (await cdp.evaluate("document.querySelectorAll('#qzTree .qz-node').length")) >= 1);
    check('对话区有「编排」勾选框', (await cdp.evaluate("Boolean(document.getElementById('qzOrchestrate'))")) === true);
    await cdp.evaluate(`
      document.getElementById('qzOrchestrate').checked = true;
      document.getElementById('qzInput').value = '给 math.ts 加个乘法函数';
      document.getElementById('qzSend').click();
    `);
    const sendError = await waitUntil(
      cdp,
      "document.getElementById('qzStatus').textContent + '|' + document.getElementById('qzMessages').textContent",
      (text) => String(text).includes('还没有配置模型'),
      20000,
    );
    check('未配置模型时勾编排发送如实报错', String(sendError).includes('还没有配置模型'), String(sendError).slice(0, 160));
    check('编排失败没有伪造阶段事件', (await cdp.evaluate("document.querySelectorAll('.qz-stage').length")) === 0);

    // 4) 文件监听：外部写文件后树自动刷新（此时工作区已在第 3 步打开）
    fs.writeFileSync(path.join(project, 'brand-new.ts'), 'export const fresh = true;\n', 'utf8');
    const treeText = await waitUntil(
      cdp,
      "document.getElementById('qzTree').textContent",
      (text) => String(text).includes('brand-new.ts'),
      12000,
    );
    check('外部新增文件后树自动刷新（文件监听生效）', String(treeText).includes('brand-new.ts'), String(treeText).slice(0, 160));

    // 5) 正在编辑的文件被外部改动时给出提示
    await cdp.evaluate("document.querySelector('#qzTree [data-rel=\"math.ts\"]').click()");
    await waitUntil(cdp, "document.getElementById('qzEditorPath').textContent", (text) => String(text).includes('math.ts'), 15000);
    fs.writeFileSync(path.join(project, 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b; // 外部改动\n}\n', 'utf8');
    const editorHint = await waitUntil(
      cdp,
      "document.getElementById('qzEditorMode').textContent",
      (text) => String(text).includes('外部'),
      12000,
    );
    check('外部改动后编辑器如实提示会覆盖外部改动', String(editorHint).includes('外部'), String(editorHint));

    // 6) 插件命令：只填不发
    const installed = await cdp.evaluate(`window.quanzai.pluginsInstall(${JSON.stringify(pluginSrc)})`);
    check('带命令的插件能装上', installed?.ok === true, JSON.stringify(installed?.errors || installed));
    await cdp.evaluate("document.getElementById('qzSettingsBtn').click()");
    await sleep(900);
    const cmdButtons = await cdp.evaluate("Array.from(document.querySelectorAll('#qzPlugins .qz-plugin-cmds button')).map((b) => b.textContent)");
    check('设置抽屉里出现插件命令按钮', Array.isArray(cmdButtons) && cmdButtons.includes('安全自查'), JSON.stringify(cmdButtons));
    const before = await cdp.evaluate("document.getElementById('qzMessages').children.length");
    await cdp.evaluate("document.querySelector('#qzPlugins .qz-plugin-cmds button').click()");
    await sleep(400);
    const filled = await cdp.evaluate("document.getElementById('qzInput').value");
    const after = await cdp.evaluate("document.getElementById('qzMessages').children.length");
    check('点插件命令只把提示词填进输入框', filled === '请按安全风险把当前改动过一遍', String(filled));
    check('点插件命令不会自动发送（消息条数不变）', before === after, `${before} → ${after}`);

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
        // Chromium 缓存或刚监听过的目录可能仍被占用，交给系统
      }
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.log(`FAIL P3 外壳门禁异常 → ${err && err.message ? err.message : err}`);
  console.log(`\nPASS ${pass} / FAIL ${fail + 1}`);
  process.exit(1);
});
