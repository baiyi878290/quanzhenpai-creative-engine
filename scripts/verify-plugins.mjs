/**
 * 常驻插件清单验证
 *
 * 覆盖「扩展接入 → AI 助手插件」这一块：
 * 1. 清单顺序、描述、图标与截图一致；
 * 2. 状态只来自主进程判定，未配置不伪造 ready；
 * 3. 本机工具探测可用，小云雀路径可解析；
 * 4. 卡片渲染（图标 SVG / 状态按钮 / 点击跳转）正常；
 * 5. 全程无渲染脚本异常。
 *
 * 用法：node scripts/verify-plugins.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-plugins-profile');
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

/** 与截图一致的先后顺序：截图八项 → 本机三件 → 既有桌面软件 */
const EXPECT_SCREENSHOT = [
  'computer-use', 'baidu-netdisk', 'computer-blender', 'comfyui',
  'feishu', 'github', 'notion', 'opencli',
];
const EXPECT_LOCAL = ['xiaoyunque', 'libtv', 'tapnow'];
const EXPECT_KEEP = ['computer-davinci', 'computer-ae'];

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
  // 数据根目录也隔离：插件清单读的是 integrations，不能写到用户的真实数据目录
  const dataDir = path.join(PROFILE, `data-${debugPort}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const executable = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const child = spawn(executable, [
    ROOT,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, MCODEX_DATA_DIR: dataDir } });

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

    const data = await cdp.evaluate(`(async () => {
      const [info, items] = await Promise.all([api.info(), api.integrationsList()]);
      return { plugins: info.assistantPlugins || [], integrations: items || [] };
    })()`);
    const plugins = data.plugins || [];
    const ids = plugins.map((item) => item.id);

    check('清单共 13 项', plugins.length === 13, `${plugins.length} 项`);
    check('前 8 项与截图层级一致', ids.slice(0, 8).join(',') === EXPECT_SCREENSHOT.join(','), ids.slice(0, 8).join(','));
    check('第 9–11 项为本机三件', ids.slice(8, 11).join(',') === EXPECT_LOCAL.join(','), ids.slice(8, 11).join(','));
    check('末尾保留 DaVinci / AE', ids.slice(11).join(',') === EXPECT_KEEP.join(','), ids.slice(11).join(','));

    const noText = plugins.filter((item) => !String(item.description || '').trim() || !String(item.icon || '').trim());
    check('每项都有描述与图标', noText.length === 0, noText.map((item) => item.id).join(',') || '全部齐全');

    const legal = new Set(['ready', 'needs-setup', 'unavailable']);
    const badState = plugins.filter((item) => !legal.has(item.state));
    check('状态取值合法', badState.length === 0, badState.map((item) => item.id).join(',') || '全部合法');

    // 不伪造就绪：ready 的项必须在 integrations 里有同 id 且确实填了地址/命令
    const fakeReady = plugins.filter((item) => {
      if (item.state !== 'ready' || item.id === 'comfyui' || item.id === 'computer-use') return false;
      const hit = (data.integrations || []).find((it) => it.id === item.id);
      if (!hit) return true;
      return hit.type === 'http' ? !String(hit.url || '').trim() : !String(hit.command || '').trim();
    });
    check('就绪状态均有真实配置', fakeReady.length === 0, fakeReady.map((item) => item.id).join(',') || '无伪造');

    const computer = plugins.find((item) => item.id === 'computer-use');
    check('操作电脑由原生能力直接点亮', computer?.state === 'ready' && String(computer.detail || '').includes('原生'),
      computer ? `${computer.state} ${computer.detail}` : '未找到');

    const unconfigured = plugins.filter((item) => item.id !== 'comfyui' && item.id !== 'computer-use'
      && !(data.integrations || []).some((it) => it.id === item.id));
    check('未配置项显示为待添加', unconfigured.every((item) => item.state === 'needs-setup'),
      `${unconfigured.length} 项待添加`);

    const probes = await cdp.evaluate('(async () => await api.detectLocalTools())()');
    const probeList = Array.isArray(probes) ? probes : [];
    check('本机探测返回三个工具', probeList.length === 3, probeList.map((p) => p.id).join(','));
    const xyq = probeList.find((p) => p.id === 'xiaoyunque');
    check('小云雀路径可解析', Boolean(xyq && xyq.path), xyq ? xyq.path : '未探测到');

    await cdp.evaluate(`(() => { go('integrations'); return true; })()`);
    await sleep(900);

    const cards = await cdp.evaluate(`(() => {
      const nodes = Array.from(document.querySelectorAll('#igPluginsGrid .ig-plugin'));
      return nodes.map((el) => ({
        id: el.dataset.plugin,
        state: el.dataset.state,
        label: el.querySelector('.ig-plugin-state')?.textContent || '',
        svg: Boolean(el.querySelector('.ig-plugin-ico svg')),
        name: el.querySelector('.ig-plugin-name span')?.textContent || '',
        desc: el.querySelector('.ig-plugin-desc')?.textContent || '',
      }));
    })()`);
    check('扩展接入页渲染 13 张卡', cards.length === 13, `${cards.length} 张`);
    check('卡片顺序与清单一致', cards.map((c) => c.id).join(',') === ids.join(','), cards.map((c) => c.id).join(','));
    check('状态按钮文案合法', cards.every((c) => ['使用', '添加', '不可用'].includes(c.label)),
      Array.from(new Set(cards.map((c) => c.label))).join('/'));
    check('图标全部渲染为 SVG', cards.every((c) => c.svg));

    // 点「添加」应落到扩展接入页并建出同 id 条目，便于继续填命令；验证后还原，避免污染真实配置
    const target = cards.find((c) => c.label === '添加' && c.id === 'computer-blender') || cards.find((c) => c.label === '添加');
    const clicked = target
      ? await cdp.evaluate(`(async () => {
          const before = (state.integrations || []).slice();
          document.querySelector('#igPluginsGrid .ig-plugin[data-plugin="${target.id}"] .ig-plugin-state').click();
          await new Promise((r) => setTimeout(r, 700));
          const result = {
            active: document.getElementById('page-integrations').classList.contains('active'),
            created: (state.integrations || []).some((it) => it.id === '${target.id}'),
          };
          state.integrations = before;
          await api.integrationsSave(before);
          renderIntegrations();
          return result;
        })()`)
      : { active: false, created: false };
    check('点「添加」打开扩展接入并建出条目', clicked.active && clicked.created, target ? target.id : '无可点项');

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
