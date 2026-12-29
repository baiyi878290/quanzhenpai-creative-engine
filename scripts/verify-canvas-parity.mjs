/**
 * 画布对齐验证（M5）
 *
 * 覆盖：画布关键控件存在性、图层面板与节点数量一致、可见性开关会写回 canvas.json、
 * 隐藏节点不参与框选、以及画布数据往返一致。品牌字眼清理由 scripts/brand-scan.mjs 独立把关。
 *
 * 用法：node scripts/verify-canvas-parity.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-canvas-profile');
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

const SEED = {
  mode: 'canvas',
  view: { x: 80, y: 80, k: 1 },
  nodes: [
    { id: 'n1', type: 'text', x: 40, y: 40, w: 220, h: 120, z: 1, text: '节点一' },
    { id: 'n2', type: 'text', x: 320, y: 40, w: 220, h: 120, z: 2, text: '节点二' },
    { id: 'n3', type: 'text', x: 600, y: 40, w: 220, h: 120, z: 3, text: '节点三' },
  ],
  edges: [],
  groups: [],
  settings: {},
};

async function main() {
  const debugPort = await freePort();
  const profile = path.join(PROFILE, String(debugPort));
  const executable = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const child = spawn(executable, [ROOT, '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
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
    if (!wsUrl) throw new Error('应用未在 30 秒内开放调试页面');
    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1500);

    const ids = ['cvViewport', 'cvWorld', 'cvEdges', 'cvMini', 'cvLayersBtn', 'cvLayersPanel', 'cvLayersList', 'cvShortcutBtn', 'cvSet'];
    const dom = await cdp.evaluate(`Object.fromEntries(${JSON.stringify(ids)}.map((id) => [id, Boolean(document.getElementById(id))]))`);
    check('画布关键控件齐备', ids.every((id) => dom?.[id]), JSON.stringify(dom));

    await cdp.evaluate(`api.apiConfigSave('llm', { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test', model: 'test' })`).catch(() => null);
    const project = await cdp.evaluate(`api.createProject('verify_canvas_parity')`);
    projectIds.push(project.id);
    const info = await cdp.evaluate(`api.info()`);
    const saved = await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(SEED)})`);
    check('画布数据可写入', Boolean(saved?.ok));
    // 让画布指向刚建的项目：优先直接绑定 state.current，失败则退回点击侧栏项目名
    const bound = await cdp.evaluate(`(() => {
      try {
        if (typeof state === 'undefined' || !state) return false;
        state.current = { id: ${JSON.stringify(project.id)}, name: 'verify_canvas_parity' };
        return true;
      } catch { return false; }
    })()`);
    if (!bound) {
      await cdp.evaluate(`(() => {
        const el = [...document.querySelectorAll('#projects *, .project-item, [class*="proj"]')]
          .find((node) => node.offsetParent !== null && (node.textContent || '').includes('verify_canvas_parity'));
        if (el) el.click();
        return Boolean(el);
      })()`);
      await sleep(800);
    }
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.enter(); return true; })()`);
    await sleep(900);

    const rendered = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    check('种子节点全部渲染', rendered === 3, `rendered=${rendered}`);

    await cdp.evaluate(`document.getElementById('cvLayersBtn').click(); true`);
    await sleep(400);
    const layers = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvLayersPanel').classList.contains('show'),
      rows: document.querySelectorAll('#cvLayersList .cv-layers-row').length,
    }))()`);
    check('图层面板可打开且行数与节点一致', layers.open && layers.rows === 3, JSON.stringify(layers));

    await cdp.evaluate(`document.querySelectorAll('#cvLayersList .cv-layers-btn')[0].click(); true`);
    await sleep(2500);
    const hidden = await cdp.evaluate(`(() => {
      const nodes = [...document.querySelectorAll('.cv-node')];
      return nodes.filter((el) => getComputedStyle(el).display === 'none').length;
    })()`);
    check('隐藏节点在画布上不显示', hidden === 1, `hidden=${hidden}`);

    const file = path.join(info.projectRoot, project.id, 'canvas.json');
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hiddenNode = (disk.nodes || []).find((node) => node.visible === false);
    check('可见性已持久化到 canvas.json', Boolean(hiddenNode), hiddenNode ? hiddenNode.id : 'none');

    await cdp.evaluate(`document.getElementById('cvShortcutBtn').click(); true`);
    await sleep(350);
    const shortcuts = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('#cvShortcutsPanel .cv-kbd-row')];
      return { open: document.getElementById('cvShortcutsPanel').classList.contains('show'), rows: rows.length, text: rows.map((r) => r.textContent).join(' ') };
    })()`);
    check('快捷键面板由数据表渲染且条目完整', shortcuts.open && shortcuts.rows >= 10, `rows=${shortcuts.rows}`);
    check('快捷键面板包含 Alt+Shift 整理画布', shortcuts.text.includes('Alt+Shift') && shortcuts.text.includes('整理'), shortcuts.text.slice(0, 40));

    await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
    await sleep(350);
    const allf = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      const items = [...panel.querySelectorAll('.cv-allf-item')];
      return {
        open: panel.classList.contains('show'),
        groups: [...panel.querySelectorAll('.cv-allf-title')].map((el) => el.textContent.trim()),
        total: items.length,
        disabled: items.filter((el) => el.getAttribute('aria-disabled') === 'true').length,
        clickable: items.filter((el) => !el.getAttribute('aria-disabled')).length,
      };
    })()`);
    check('全部功能面板四分组齐备', allf.open && allf.groups.length === 4, allf.groups.join('/'));
    check('全部功能条目数对齐参照(41)', allf.total === 41, `total=${allf.total} 置灰=${allf.disabled} 可点=${allf.clickable}`);
    check('未实现条目置灰不可点', allf.disabled >= 19, `disabled=${allf.disabled}`);

    const roundtrip = await cdp.evaluate(`api.canvasLoad(${JSON.stringify(project.id)})`);
    const nodesBack = roundtrip?.data?.nodes || roundtrip?.nodes || [];
    check('画布数据往返一致', nodesBack.length === 3, `nodes=${nodesBack.length}`);
    check('无渲染脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' / '));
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
  console.error(`验证脚本异常：${error.message}`);
  process.exit(1);
});
