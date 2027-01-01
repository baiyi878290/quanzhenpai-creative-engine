/**
 * 全崽 P1 外壳门禁（Electron + CDP，真机）
 *
 * 验证 P1 在真实窗口里的落地：
 *  - 顶部「验证」按钮存在，无工作区时如实拒绝；
 *  - 绑定工作区后能读到真实文件树与探测结果；
 *  - 点「验证」真跑 npm test：通过时给通过，失败时把原文回灌模型；
 *  - 未配置模型时回灌不会伪造回答，而是如实报错。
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

/** 轮询页面里的表达式直到满足条件，返回最后一次的值 */
async function waitUntil(cdp, expression, predicate, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await cdp.evaluate(expression);
    if (predicate(last)) return last;
    await sleep(400);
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
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p1-shell-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p1-ws-'));

  // 一个真实的 node 项目：先让它通过，再改坏，验证两条路径
  const writeProject = (script) => {
    fs.writeFileSync(
      path.join(project, 'package.json'),
      `${JSON.stringify({ name: 'qz-p1-demo', version: '1.0.0', scripts: { test: script } }, null, 2)}\n`,
      'utf8',
    );
  };
  writeProject('node ok.js');
  fs.writeFileSync(path.join(project, 'ok.js'), 'console.log("p1 ok");\n', 'utf8');
  fs.writeFileSync(path.join(project, 'fail.js'), 'console.error("AssertionError: 期望 2 实际 3");\nprocess.exit(3);\n', 'utf8');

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

    check('编码窗口顶部有「验证」按钮', (await cdp.evaluate("Boolean(document.getElementById('qzVerify'))")) === true);

    // 1) 没有工作区时点验证：必须如实拒绝，不能假装跑过
    await cdp.evaluate("document.getElementById('qzVerify').click()");
    await sleep(800);
    const noWorkspace = await cdp.evaluate("document.getElementById('qzMessages').textContent");
    check('没有工作区时点「验证」如实报错', String(noWorkspace).includes('还没有打开工作区'), String(noWorkspace).slice(0, 120));

    // 2) 绑定工作区（按路径打开），看探测结果与真实文件树
    const opened = await cdp.evaluate(`window.quanzai.workspaceOpen(${JSON.stringify(project)})`);
    check('按路径打开工作区成功', Boolean(opened && opened.root), JSON.stringify(opened && opened.root));
    check('语言探测识别出 node 项目', Array.isArray(opened?.kinds) && opened.kinds.includes('node'), JSON.stringify(opened?.kinds));
    check('探测到验证命令 npm test', opened?.testCommand === 'npm test', String(opened?.testCommand));

    const tree = await cdp.evaluate("window.quanzai.workspaceTree('.').then((list) => list.map((n) => n.name))");
    check('能读到真实文件树（含 package.json）', Array.isArray(tree) && tree.includes('package.json'), JSON.stringify(tree));

    // 3) 通过路径：点「验证」应显示通过
    await cdp.evaluate("document.getElementById('qzVerify').click()");
    const statusOk = await waitUntil(
      cdp,
      "document.getElementById('qzStatus').textContent || ''",
      (text) => String(text).includes('验证通过') || String(text).includes('验证失败'),
      90000,
    );
    check('点「验证」真跑 npm test 并通过', String(statusOk).includes('验证通过'), String(statusOk));
    const passNotice = await cdp.evaluate("document.getElementById('qzMessages').textContent");
    check('页面记录了「验证通过：npm test」', String(passNotice).includes('验证通过：npm test'), String(passNotice).slice(-160));

    // 4) 自定义命令也应生效
    const custom = await cdp.evaluate("window.quanzai.verifyRun({ command: 'node ok.js' })");
    check('自定义验证命令可用', custom?.ran === true && custom?.ok === true, JSON.stringify(custom && { ran: custom.ran, ok: custom.ok, code: custom.code }));

    // 5) 失败路径：把测试改坏，验证失败 + 原文回灌
    writeProject('node fail.js');
    await sleep(300);
    const failing = await cdp.evaluate('window.quanzai.verifyRun({})');
    check('测试失败时返回 ok=false 且带退出码', failing?.ran === true && failing?.ok === false && failing?.code === 3, JSON.stringify(failing && { ok: failing.ok, code: failing.code }));
    check('失败输出原文保留（AssertionError）', String(failing?.output || '').includes('AssertionError'), String(failing?.output || '').slice(0, 200));
    check('带回可直接回灌的修复提示词', String(failing?.repairPrompt || '').includes('验证命令'), String(failing?.repairPrompt || '').slice(0, 120));

    // 6) 界面点「验证」走完整链路：失败 → 回灌 → 没有模型就如实报错
    await cdp.evaluate("document.getElementById('qzVerify').click()");
    const afterFail = await waitUntil(
      cdp,
      "document.getElementById('qzMessages').textContent || ''",
      // 首屏那条「还没有配置模型」提示会早就在页面上，所以必须等「没有通过」出现才算回灌完成
      (text) => String(text).includes('没有通过') && String(text).includes('还没有配置模型'),
      120000,
    );
    check('界面失败后把原文回灌成新一轮消息', String(afterFail).includes('没有通过'), String(afterFail).slice(-240));
    check('未配置模型时回灌如实报错，不伪造回答', String(afterFail).includes('还没有配置模型'), String(afterFail).slice(-160));

    // 进程退出会直接断开 CDP，等不到回包属预期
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
    for (const dir of [userData, project]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Chromium 缓存或 npm 写过的文件可能仍被占用，交给系统清理
      }
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.log(`FAIL P1 外壳门禁异常 → ${err && err.message ? err.message : err}`);
  console.log(`\nPASS ${pass} / FAIL ${fail + 1}`);
  process.exit(1);
});
