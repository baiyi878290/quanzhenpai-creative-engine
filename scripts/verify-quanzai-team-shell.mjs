/**
 * 团队工作台外壳门禁（Electron + CDP，真机）
 *
 * 从编码窗口点「团队」打开第二个窗口，然后在团队窗口里逐区域验证：
 * 三栏布局与像素、CSP 与 preload 白名单、数据渲染、导航/弹层/Tab/筛选/开关的交互、
 * 关掉工具条提示、落盘、最大化与关闭后不残留。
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

async function listPages(port) {
  return fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) }).then((res) => res.json());
}

async function waitForPage(port, matcher, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const page = (await listPages(port)).find((item) => matcher(item.url || ''));
      if (page) return page;
    } catch {
      /* 等窗口起来 */
    }
    await sleep(400);
  }
  return null;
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
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-team-shell-'));
  const stateFile = path.join(userData, 'team.json');
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));

  const child = spawn(
    EXE,
    [ENTRY, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--remote-debugging-port=${debugPort}`],
    { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, QZ_USER_DATA: userData } },
  );

  let mainCdp;
  let teamCdp;
  try {
    const mainPage = await waitForPage(debugPort, (url) => url.includes('quanzai.html'));
    if (!mainPage) throw new Error('编码窗口未在 30 秒内开放调试页面');
    mainCdp = cdpClient(mainPage.webSocketDebuggerUrl);
    await mainCdp.ready;
    await sleep(1000);

    check('编码窗口正常加载', (await mainCdp.evaluate('document.title')) === '全崽');
    check('编码窗口顶部有「团队」入口', (await mainCdp.evaluate("Boolean(document.getElementById('qzTeam'))")) === true);

    await mainCdp.evaluate("document.getElementById('qzTeam').click()");

    const teamPage = await waitForPage(debugPort, (url) => url.includes('team.html'), 20000);
    check('点「团队」打开了第二个窗口', Boolean(teamPage), '没等到 team.html');
    if (!teamPage) throw new Error('团队窗口没有打开，后续无法验证');

    teamCdp = cdpClient(teamPage.webSocketDebuggerUrl);
    await teamCdp.ready;
    await sleep(1200);

    // ── 结构 ──
    check('团队窗口标题是 AgentTeam', (await teamCdp.evaluate('document.title')) === 'AgentTeam');

    const dcl = await teamCdp.evaluate(
      `(() => { const n = performance.getEntriesByType('navigation')[0]; return n ? Math.round(n.domContentLoadedEventEnd) : -1; })()`,
    );
    check('团队页首屏 DOMContentLoaded 在 3000ms 内', typeof dcl === 'number' && dcl >= 0 && dcl < 3000, `实测 ${dcl}ms`);

    const cols = await teamCdp.evaluate(
      `(() => { const pick = (sel) => { const n = document.querySelector(sel); return n ? Math.round(n.getBoundingClientRect().width) : -1; }; return { left: pick('.t-left'), center: pick('.t-center'), right: pick('.t-right'), bar: Math.round(document.querySelector('.t-titlebar').getBoundingClientRect().height) }; })()`,
    );
    check('三栏宽度为 240 / 内容区 / 320', cols.left === 240 && cols.center >= 600 && cols.right === 320, JSON.stringify(cols));
    check('自绘顶栏高 44px', cols.bar === 44, JSON.stringify(cols));

    const ids = ['tWinMin', 'tWinMax', 'tWinClose', 'tNav', 'tMessages', 'tComposer', 'tPanel', 'tTabs', 'tSend', 'tInput', 'tAddAgent', 'tRepoCard'];
    const dom = await teamCdp.evaluate(`Object.fromEntries(${JSON.stringify(ids)}.map((id) => [id, Boolean(document.getElementById(id))]))`);
    check('关键控件齐备', ids.every((id) => dom?.[id]), JSON.stringify(dom));

    check('页面没有内联脚本（CSP 要求）', (await teamCdp.evaluate("document.querySelectorAll('script:not([src])').length")) === 0);
    const csp = await teamCdp.evaluate("document.querySelector('meta[http-equiv=\"Content-Security-Policy\"]')?.content || ''");
    check('CSP 声明 script-src 只允许 self', String(csp).includes("script-src 'self'"), csp);

    const bridge = await teamCdp.evaluate(
      `(() => { const q = window.quanzai || {}; return { teamState: typeof q.teamState, teamChat: typeof q.teamChat, winMinimize: typeof q.winMinimize, onTeamEvent: typeof q.onTeamEvent, ipc: typeof q.ipcRenderer }; })()`,
    );
    check(
      'preload 暴露了团队与窗口控制方法',
      ['teamState', 'teamChat', 'winMinimize', 'onTeamEvent'].every((key) => bridge?.[key] === 'function'),
      JSON.stringify(bridge),
    );
    check('preload 没有泄漏 ipcRenderer', bridge?.ipc === 'undefined', JSON.stringify(bridge));

    // ── 数据渲染 ──
    check('左栏品牌显示团队名', (await teamCdp.evaluate("document.getElementById('tBrandName').textContent")) === '白的团队');
    const identity = await teamCdp.evaluate(
      "[document.getElementById('tOwner').textContent, document.getElementById('tPlan').textContent].join('|')",
    );
    check('左下角显示 owner 与 plan', identity === '白一|Pro+', identity);

    const welcome = await teamCdp.evaluate("document.getElementById('tMessages').textContent");
    check('中栏渲染了两条开场白', String(welcome).includes('欢迎来到白的团队') && String(welcome).includes('AI 团队'), String(welcome).slice(0, 60));

    check('引导卡片默认可见', (await teamCdp.evaluate("document.getElementById('tRepoCard').classList.contains('is-hidden')")) === false);

    const rightText = await teamCdp.evaluate("document.querySelector('.t-team-card').textContent");
    check('右栏团队卡片显示团队名与 IM 入口', String(rightText).includes('白的团队') && String(rightText).includes('IM'), String(rightText));
    check('未配置模型时在线点为灰', (await teamCdp.evaluate("document.getElementById('tOnlineDot').classList.contains('is-off')")) === true);

    const tabCount = await teamCdp.evaluate("document.querySelectorAll('#tTabs .t-tab').length");
    const activeTab = await teamCdp.evaluate("document.querySelector('#tTabs .t-tab.is-active')?.getAttribute('data-tab')");
    check('右栏四个 Tab 且默认选中工作详情', tabCount === 4 && activeTab === 'work', `count=${tabCount} active=${activeTab}`);

    // ── 新建 Agent ──
    await teamCdp.evaluate("document.getElementById('tAddAgent').click()");
    await sleep(300);
    check('点「＋」弹出新建 Agent 浮层', (await teamCdp.evaluate("!document.getElementById('tDialog').classList.contains('is-hidden')")) === true);
    await teamCdp.evaluate(`
      document.getElementById('tDialogInput').value = '前端工程师';
      document.getElementById('tDialogOk').click();
    `);
    await sleep(600);
    const teamBody = await teamCdp.evaluate("document.getElementById('tTeamBody').textContent");
    check('左栏出现新建的 Agent', String(teamBody).includes('前端工程师'), String(teamBody).slice(0, 60));
    check('新建后空态消失', (await teamCdp.evaluate("document.getElementById('tTeamEmpty').classList.contains('is-hidden')")) === true);
    check('新 Agent 落到 team.json', readState().members.length === 2 && readState().members[1].name === '前端工程师', JSON.stringify(readState().members));
    const persisted = await teamCdp.evaluate('window.quanzai.teamState().then((s) => s.members.length)');
    check('重新读 state 也能拿到新成员（真的落盘）', persisted === 2, String(persisted));

    // ── 任务总览 ──
    await teamCdp.evaluate("document.querySelector('.t-nav-item[data-view=\"tasks\"]').click()");
    await sleep(300);
    check('点「任务总览」切到列表视图', (await teamCdp.evaluate("document.querySelector('#tView .t-view-title')?.textContent")) === '任务总览');
    check('切视图后输入条隐藏', (await teamCdp.evaluate("document.getElementById('tComposer').classList.contains('is-hidden')")) === true);

    await teamCdp.evaluate("document.querySelector('#tView .t-btn').click()");
    await sleep(300);
    await teamCdp.evaluate(`
      document.getElementById('tDialogInput').value = '把首页改成深色';
      document.getElementById('tDialogOk').click();
    `);
    await sleep(600);
    const taskText = await teamCdp.evaluate("document.getElementById('tView').textContent");
    check('新增任务后列表里能看到', String(taskText).includes('把首页改成深色'), String(taskText).slice(0, 60));
    check('任务落到 team.json', readState().tasks[0]?.title === '把首页改成深色', JSON.stringify(readState().tasks));

    await teamCdp.evaluate("document.querySelector('#tView .t-row .t-status').click()");
    await sleep(600);
    check('点状态把任务切到「进行中」并落盘', readState().tasks[0]?.status === 'doing', JSON.stringify(readState().tasks[0]));

    // ── 产物空间 ──
    await teamCdp.evaluate("document.querySelector('.t-nav-item[data-view=\"artifacts\"]').click()");
    await sleep(300);
    await teamCdp.evaluate("document.querySelector('#tView .t-btn').click()");
    await sleep(300);
    await teamCdp.evaluate(`
      document.getElementById('tDialogInput').value = '接口说明.md';
      document.getElementById('tDialogOk').click();
    `);
    await sleep(600);
    check('登记产物后出现在产物空间', String(await teamCdp.evaluate("document.getElementById('tView').textContent")).includes('接口说明.md'));
    check('产物落到 team.json', readState().artifacts[0]?.name === '接口说明.md', JSON.stringify(readState().artifacts));

    // ── Agent Flow ──
    await teamCdp.evaluate("document.querySelector('.t-nav-item[data-view=\"flow\"]').click()");
    await sleep(300);
    const flowText = await teamCdp.evaluate("document.getElementById('tView').textContent");
    check(
      'Agent Flow 展示 owner → 团队助理 → 新 Agent',
      String(flowText).includes('白一') && String(flowText).includes('团队助理') && String(flowText).includes('前端工程师'),
      String(flowText).slice(0, 80),
    );

    // ── 回到对话 ──
    await teamCdp.evaluate("document.getElementById('tPinnedAssistant').click()");
    await sleep(300);
    check('点置顶团队助理回到对话', (await teamCdp.evaluate("!document.getElementById('tMessages').classList.contains('is-hidden')")) === true);

    // ── 右栏 Tab ──
    await teamCdp.evaluate("document.querySelector('.t-tab[data-tab=\"spec\"]').click()");
    await sleep(300);
    await teamCdp.evaluate(`
      document.querySelector('#tPanel .t-textarea').value = '所有产出先给结论，再给依据';
      document.querySelector('#tPanel .t-btn').click();
    `);
    await sleep(600);
    check('团队规范能保存并落盘', readState().spec === '所有产出先给结论，再给依据', JSON.stringify(readState().spec));

    await teamCdp.evaluate("document.querySelector('.t-tab[data-tab=\"capability\"]').click()");
    await sleep(300);
    await teamCdp.evaluate(`
      document.getElementById('tCapTemp').value = '0.7';
      document.getElementById('tCapModel').value = 'team-model';
      document.querySelector('#tPanel .t-btn').click();
    `);
    await sleep(600);
    const cap = readState().capability;
    check('能力配置能保存温度与模型名', cap.temperature === 0.7 && cap.model === 'team-model', JSON.stringify(cap));

    const switchBefore = await teamCdp.evaluate("document.querySelectorAll('#tPanel .t-switch.is-on').length");
    await teamCdp.evaluate("document.querySelectorAll('#tPanel .t-switch')[0].click()");
    await sleep(300);
    const switchAfter = await teamCdp.evaluate("document.querySelectorAll('#tPanel .t-switch.is-on').length");
    check('能力开关点击后即时切换态（草稿不丢）', switchAfter === switchBefore + 1, `${switchBefore} -> ${switchAfter}`);

    await teamCdp.evaluate("document.querySelector('.t-tab[data-tab=\"computer\"]').click()");
    await sleep(300);
    const computerText = await teamCdp.evaluate("document.getElementById('tPanel').textContent");
    check('「电脑」Tab 显示本机环境信息', String(computerText).includes('数据目录') && String(computerText).includes(userData), String(computerText).slice(0, 80));

    // ── 筛选 / IM ──
    check('筛选默认「由我发起 / Auto」', (await teamCdp.evaluate("document.getElementById('tFilterSourceLabel').textContent + '/' + document.getElementById('tFilterModeLabel').textContent")) === '由我发起/Auto');
    await teamCdp.evaluate("document.getElementById('tFilterSource').click()");
    await sleep(500);
    check('点来源筛选切到「全部成员」并落盘', readState().filter.source === '全部成员', JSON.stringify(readState().filter));

    await teamCdp.evaluate("document.getElementById('tIm').click()");
    await sleep(500);
    check('点 IM 按钮切到已连接并落盘', readState().im.connected === true, JSON.stringify(readState().im));

    // ── 占位功能如实提示 ──
    await teamCdp.evaluate("document.getElementById('tPlus').click()");
    await sleep(200);
    check('附件按钮如实提示不支持', String(await teamCdp.evaluate("document.querySelector('.t-toast')?.textContent || ''")).includes('附件'));
    await teamCdp.evaluate("document.getElementById('tMic').click()");
    await sleep(200);
    check('语音按钮如实提示不支持', String(await teamCdp.evaluate("document.querySelector('.t-toast')?.textContent || ''")).includes('语音'));

    // ── 对话 ──
    await teamCdp.evaluate("document.getElementById('tSend').click()");
    await sleep(300);
    check('空消息点发送会先提示', String(await teamCdp.evaluate("document.querySelector('.t-toast')?.textContent || ''")).includes('先说一句'));

    await teamCdp.evaluate(`
      document.getElementById('tInput').value = '帮我组一支前端团队';
      document.getElementById('tSend').click();
    `);
    await sleep(900);
    const sendToast = String(await teamCdp.evaluate("document.querySelector('.t-toast')?.textContent || ''"));
    check('未配置模型时发送如实报错（不伪造回答）', sendToast.includes('还没有配置模型'), sendToast);

    // ── 跳过引导卡片 ──
    await teamCdp.evaluate("document.getElementById('tSkipRepo').click()");
    await sleep(600);
    check('点「跳过」后引导卡片消失', (await teamCdp.evaluate("document.getElementById('tRepoCard').classList.contains('is-hidden')")) === true);
    check('跳过状态落盘', readState().repoCardSkipped === true, JSON.stringify(readState().repoCardSkipped));

    // ── 窗口控制 ──
    const max = await teamCdp.evaluate('window.quanzai.winMaximize()');
    await sleep(400);
    check('最大化按钮生效', max?.ok === true && max?.maximized === true, JSON.stringify(max));
    await teamCdp.evaluate('window.quanzai.winMaximize()');
    await sleep(400);

    await teamCdp.evaluate("document.getElementById('tWinMin').click()");
    await sleep(600);
    check('最小化后页面仍然响应', (await teamCdp.evaluate("document.querySelectorAll('.t-tab').length")) === 4);

    await teamCdp.evaluate("document.getElementById('tWinClose').click()");
    const gone = await waitForPage(debugPort, (url) => url.includes('team.html'), 8000);
    check('关闭按钮关掉团队窗口', gone === null);
    check('关掉团队窗口不影响编码窗口', (await mainCdp.evaluate('document.title')) === '全崽');

    // 进程退出会直接断开 CDP，等不到回包属预期
    try {
      await mainCdp.send('Browser.close');
    } catch {
      /* 连接已断开 */
    }
    for (let i = 0; i < 40 && child.exitCode === null; i += 1) await sleep(250);
    check('关闭后进程退出（不残留）', child.exitCode !== null, `exitCode=${child.exitCode}`);
  } finally {
    teamCdp?.close();
    mainCdp?.close();
    if (child.exitCode === null) child.kill();
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch {
      // 进程刚退出时 Chromium 缓存可能仍被占用，清不掉就交给系统，不影响结论
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.log(`FAIL 团队外壳门禁异常 → ${err && err.message ? err.message : err}`);
  console.log(`\nPASS ${pass} / FAIL ${fail + 1}`);
  process.exit(1);
});
