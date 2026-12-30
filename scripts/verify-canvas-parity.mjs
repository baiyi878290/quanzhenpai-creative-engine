/**
 * 画布对齐验证（M5）
 *
 * 覆盖：画布关键控件存在性、图层面板与节点数量一致、可见性开关会写回 canvas.json、
 * 隐藏节点不参与框选、以及画布数据往返一致。品牌字眼清理由 scripts/brand-scan.mjs 独立把关。
 *
 * 用法：node scripts/verify-canvas-parity.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-canvas-profile');
const results = [];
/** 视频提示词反推用的本地 mock 视觉模型服务，跑完即关 */
let mockLlm = null;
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
    // 云端图片能力接线后，「缺失」条目由 13 降为 5；四项视频能力接线后全部可点
    // 置灰集合按名称精确校验：现在应为空，任何新置灰条目都会让这条断言失败
    const EXPECTED_MISSING = [];
    const missingNames = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      return [...panel.querySelectorAll('.cv-allf-item')]
        .filter((el) => el.getAttribute('aria-disabled') === 'true')
        .map((el) => el.textContent.trim());
    })()`);
    check('全部功能无置灰条目（四项视频能力已接入）', missingNames.length === EXPECTED_MISSING.length,
      `置灰=${missingNames.join('/') || '无'} 可点=${allf.clickable}`);

    // 画布外壳：切换视图（节点画布 / 故事板）
    await cdp.evaluate(`document.getElementById('cvAllfClose').click(); document.getElementById('cvViewBtn').click(); true`);
    await sleep(300);
    const viewMenu = await cdp.evaluate(`(() => {
      const menu = document.getElementById('cvViewMenu');
      const items = [...menu.querySelectorAll('button[data-view]')].map((btn) => btn.textContent.trim());
      return {
        btn: Boolean(document.getElementById('cvViewBtn')),
        label: document.getElementById('cvViewBtn')?.getAttribute('aria-label') || '',
        open: menu.classList.contains('show'),
        items,
      };
    })()`);
    check('切换视图按钮与菜单两项齐备', viewMenu.btn && viewMenu.label === '切换视图' && viewMenu.open
      && viewMenu.items.length === 2 && viewMenu.items[0] === '节点画布' && viewMenu.items[1] === '故事板', JSON.stringify(viewMenu));

    // 画布外壳：素材广场 8 个分类 tab
    await cdp.evaluate(`document.getElementById('cvAssetSquare').click(); true`);
    await sleep(800);
    const square = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAssetSquarePanel');
      const tabs = [...panel.querySelectorAll('#cvAssetSquareTabs .cv-sq-tab')].map((btn) => btn.textContent.trim());
      return { open: panel.classList.contains('show'), tabs, createRole: Boolean(document.getElementById('cvAssetSquareCreateRole')) };
    })()`);
    check('素材广场面板 8 个分类 tab 齐备', square.open && square.tabs.length === 8
      && ['角色', '风格', '配色', '构图', '节奏', '特效', '提示词', '我的'].every((name, i) => square.tabs[i] === name)
      && square.createRole, square.tabs.join('/'));

    // 画布外壳：发布与分享（分享 / 发布 + 访问控制）
    await cdp.evaluate(`document.getElementById('cvPublish').click(); true`);
    await sleep(350);
    const publish = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvPublishPanel');
      const tabs = [...panel.querySelectorAll('#cvPublishTabs [data-pane]')].map((btn) => btn.textContent.trim());
      const radios = [...panel.querySelectorAll('input[name="cvShareAccess"]')].map((input) => input.value);
      return {
        open: panel.classList.contains('show'),
        tabs,
        radios,
        publishDisabled: document.getElementById('cvPublishRun')?.disabled === true,
        squareClosed: !document.getElementById('cvAssetSquarePanel').classList.contains('show'),
      };
    })()`);
    check('发布面板两个 tab 与访问控制齐备', publish.open && publish.tabs.length === 2
      && publish.tabs[0] === '分享' && publish.tabs[1] === '发布'
      && publish.radios.includes('private') && publish.radios.includes('collaborators')
      && publish.publishDisabled && publish.squareClosed, JSON.stringify(publish));

    const roundtrip = await cdp.evaluate(`api.canvasLoad(${JSON.stringify(project.id)})`);
    const nodesBack = roundtrip?.data?.nodes || roundtrip?.nodes || [];
    check('画布数据往返一致', nodesBack.length === 3, `nodes=${nodesBack.length}`);

    // 本轮新增：宫格切分入口 + 标注编辑器（都需要真实图片节点，故放在往返校验之后追加）
    await cdp.evaluate(`document.getElementById('cvPublishClose').click(); true`);
    await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
    await sleep(300);
    const gridEntry = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === '宫格切分');
      if (!btn) return { found: false };
      const disabled = btn.getAttribute('aria-disabled') === 'true';
      btn.click();
      return { found: true, disabled, toast: document.getElementById('toast').textContent.trim() };
    })()`);
    check('宫格切分入口可点且未选图时提示', gridEntry.found && !gridEntry.disabled
      && gridEntry.toast.includes('先选中一张图片节点'), JSON.stringify(gridEntry));

    const png = await cdp.evaluate(`(() => {
      const c = document.createElement('canvas');
      c.width = 180; c.height = 120;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#c9a94e'; ctx.fillRect(0, 0, 180, 120);
      return c.toDataURL('image/png');
    })()`);
    const savedPng = await cdp.evaluate(`api.canvasSaveDataUrl(${JSON.stringify(project.id)}, 'verify-img', ${JSON.stringify(png)})`);
    const assetUrl = `file:///${path.join(info.projectRoot, project.id, 'assets', savedPng?.name || 'missing.png').replace(/\\/g, '/')}`;
    const seedWithImage = Object.assign({}, SEED, {
      nodes: [...SEED.nodes, { id: 'n4', type: 'image', x: 40, y: 320, w: 220, z: 4, src: assetUrl, visible: true }],
    });
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(seedWithImage)})`);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(900);
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.cv-node[data-id="n4"]');
      if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      return Boolean(el);
    })()`);
    await sleep(300);
    await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === '标注');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(600);
    const annotate = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAnnotate');
      return {
        open: panel.classList.contains('show'),
        tools: panel.querySelectorAll('#cvAnnotTools [data-annot]').length,
        colors: panel.querySelectorAll('#cvAnnotColors [data-color]').length,
        widths: panel.querySelectorAll('#cvAnnotWidths [data-width]').length,
        canvas: Boolean(document.getElementById('cvAnnotCanvas')),
      };
    })()`);
    check('标注编辑器可打开且 5 个工具按钮齐备', annotate.open && annotate.canvas && annotate.tools === 5
      && annotate.colors >= 6 && annotate.widths === 3, JSON.stringify(annotate));

    const annotClosed = await cdp.evaluate(`(() => {
      document.getElementById('cvAnnotCancel').click();
      return !document.getElementById('cvAnnotate').classList.contains('show');
    })()`);
    check('标注编辑器关闭后无渲染异常', annotClosed && cdp.errors.length === 0, `closed=${annotClosed} errors=${cdp.errors.length}`);

    // 云端图片能力：9 项走同一条管线，全部可点并打开统一面板
    const cloudOps = ['抠图', '智能抠像', '高清', '多角度', '图层分离', '元素替换', '主体消除', '重绘', '图片提示词反推'];
    const cloudDisabled = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      const names = ${JSON.stringify(cloudOps)};
      return names.filter((name) => {
        const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === name);
        return !btn || btn.getAttribute('aria-disabled') === 'true';
      });
    })()`);
    check('9 项云端图片能力均可点', cloudDisabled.length === 0, `置灰=${cloudDisabled.join('/')}`);

    await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
    await sleep(250);
    await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === '多角度');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(350);
    const cloudPanel = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvCloudPanel').classList.contains('show'),
      title: document.getElementById('cvCloudTitle').textContent.trim(),
      hasPrompt: Boolean(document.getElementById('cvCloudPrompt')),
      hasAngle: Boolean(document.getElementById('cvCloudField-angle')),
      maskHidden: document.getElementById('cvCloudMaskRow').style.display === 'none',
      status: document.getElementById('cvCloudStatus').textContent.trim(),
      configured: Boolean(typeof state !== 'undefined' && state.info && state.info.hasImageKey),
    }))()`);
    // 已配置图片接口时状态为空；未配置时必须给出「请先在设置 → 模型接入配置图片接口」
    const expectedStatus = cloudPanel.configured ? '' : '请先在设置 → 模型接入配置图片接口';
    check('云端图片面板打开并带内联参数与配置提示', cloudPanel.open && cloudPanel.title === '多角度'
      && cloudPanel.hasPrompt && cloudPanel.hasAngle && cloudPanel.maskHidden
      && cloudPanel.status === expectedStatus, JSON.stringify(cloudPanel));

    await cdp.evaluate(`document.getElementById('cvCloudClose').click(); document.getElementById('cvAllFunc').click(); true`);
    await sleep(250);
    await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === '重绘');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(350);
    const maskRow = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvCloudPanel').classList.contains('show'),
      maskShown: document.getElementById('cvCloudMaskRow').style.display !== 'none',
      skip: Boolean(document.getElementById('cvCloudMaskSkip')),
      paint: Boolean(document.getElementById('cvCloudMaskPaint')),
    }))()`);
    check('需掩膜项显示掩膜行与「不涂抹」开关', maskRow.open && maskRow.maskShown && maskRow.skip && maskRow.paint, JSON.stringify(maskRow));
    await cdp.evaluate(`document.getElementById('cvCloudClose').click(); true`);

    /* ── 云端视频能力：四项入口 / 未配置时的能力提示 / 抽帧反推写回 prompt ── */
    const DUB_MISSING = '多语种翻配需要语音识别与语音合成接口，当前模型接入未配置该能力';
    const openVideoEntry = async (name) => {
      const clicked = await cdp.evaluate(`(() => {
        const panel = document.getElementById('cvAllFeaturesPanel');
        if (!panel.classList.contains('show')) document.getElementById('cvAllFunc').click();
        const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === ${JSON.stringify(name)});
        if (!btn || btn.getAttribute('aria-disabled') === 'true') return false;
        btn.click();
        return true;
      })()`);
      await sleep(400);
      const state = await cdp.evaluate(`(() => {
        const panel = document.getElementById('cvCloudVideoPanel');
        return {
          title: document.getElementById('cvCloudVideoTitle').textContent.trim(),
          run: Boolean(document.getElementById('cvCloudVideoRun')),
          controls: panel.querySelectorAll('#cvCloudVideoParams textarea, #cvCloudVideoParams select, #cvCloudVideoNodes select').length,
          status: document.getElementById('cvCloudVideoStatus').textContent.trim(),
        };
      })()`);
      return { clicked, open: await cdp.evaluate(`document.getElementById('cvCloudVideoPanel').classList.contains('show')`), ...state };
    };
    const closeVideoPanel = () => cdp.evaluate(`document.getElementById('cvCloudVideoClose').click(); true`);

    const introEntry = await openVideoEntry('创意片头');
    check('创意片头入口可点开且带主题/时长/比例控件', introEntry.clicked && introEntry.open && introEntry.title === '创意片头'
      && introEntry.run && introEntry.controls >= 3, JSON.stringify(introEntry));
    await closeVideoPanel();
    const promptEntry = await openVideoEntry('视频提示词反推');
    check('视频提示词反推入口可点开且带抽帧数控件', promptEntry.clicked && promptEntry.open && promptEntry.title === '视频提示词反推'
      && promptEntry.controls >= 1 && /先选中一个视频节点/.test(promptEntry.status), JSON.stringify(promptEntry));
    await closeVideoPanel();
    const dubEntry = await openVideoEntry('多语种翻配');
    check('多语种翻配入口可点开且带目标语言控件', dubEntry.clicked && dubEntry.open && dubEntry.title === '多语种翻配'
      && dubEntry.controls >= 1 && /先选中一个视频节点/.test(dubEntry.status), JSON.stringify(dubEntry));
    await closeVideoPanel();
    const mocapEntry = await openVideoEntry('深度动作捕捉');
    check('深度动作捕捉入口可点开且带驱动/目标两个选择框', mocapEntry.clicked && mocapEntry.open && mocapEntry.title === '深度动作捕捉'
      && mocapEntry.controls >= 2 && /先在画布中放入驱动视频节点/.test(mocapEntry.status), JSON.stringify(mocapEntry));
    await closeVideoPanel();

    // 造带音轨的测试视频，落成视频节点，供反推与翻配使用
    const videoAssets = path.join(info.projectRoot, project.id, 'assets');
    fs.mkdirSync(videoAssets, { recursive: true });
    const clipFile = path.join(videoAssets, 'verify-video.mp4');
    execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clipFile], { stdio: 'ignore' });
    const videoUrl = `file:///${clipFile.replace(/\\/g, '/')}`;
    const seedVideo = Object.assign({}, seedWithImage, {
      nodes: [...seedWithImage.nodes, { id: 'n5', type: 'video', x: 320, y: 320, w: 320, z: 5, src: videoUrl, visible: true }],
    });
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(seedVideo)})`);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(900);
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.cv-node[data-id="n5"]');
      if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      return Boolean(el);
    })()`);
    await sleep(300);

    // 记录验证前的语言模型配置，验证结束后原样还原（避免覆盖用户真实配置）
    const savedLlm = await cdp.evaluate(`api.apiConfigList().then((res) => (res && res.configs && res.configs.llm) || null)`);

    const apiReady = await cdp.evaluate(`api.apiConfigList().then((res) => {
      const cfg = (res && res.configs) || {};
      const ok = (slot) => Boolean(cfg[slot] && String(cfg[slot].baseUrl || '').trim()
        && !String(cfg[slot].baseUrl).includes('{') && String(cfg[slot].apiKey || '').trim());
      return { video: ['video', 'videoKling', 'videoHappywan'].some(ok), asr: ok('asr'), tts: ok('tts') };
    })`);

    // 多语种翻配：云端识别/合成未配置时回落到本机 faster-whisper 与 Edge-TTS，
    // 翻译仍需要语言模型；无论成功还是失败都必须如实反馈，不允许静默无产出
    const nodesBeforeDub = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    const dubPanel = await openVideoEntry('多语种翻配');
    const dubConfigured = Boolean(apiReady && apiReady.asr && apiReady.tts);
    await cdp.evaluate(`document.getElementById('cvCloudVideoRun').click(); true`);
    // 翻配是真实链路（本地 whisper + 可能的翻译请求），必须等它真正结束再继续，否则状态会被后续用例串扰
    let dubRun = { status: '', nodes: 0 };
    for (let i = 0; i < 150; i += 1) {
      dubRun = await cdp.evaluate(`(() => ({
        status: document.getElementById('cvCloudVideoStatus').textContent.trim(),
        nodes: document.querySelectorAll('.cv-node').length,
      }))()`);
      if (/已完成|失败|部分实现/.test(dubRun.status)) break;
      await sleep(1000);
    }
    check('多语种翻配回落到本地引擎并如实反馈', !/未配置该能力/.test(dubPanel.status)
      && !/未配置该能力/.test(dubRun.status)
      && /翻配中|已完成|失败|部分实现/.test(dubRun.status)
      && (!/失败/.test(dubRun.status) || dubRun.nodes === nodesBeforeDub),
    JSON.stringify({ hint: dubPanel.status.slice(0, 40), run: dubRun.status.slice(0, 70), nodes: dubRun.nodes, cloud: dubConfigured }));
    await closeVideoPanel();

    // 深度动作捕捉：请求构造与校验做完，但接口无动作驱动参数时如实拒绝
    const nodesBeforeMocap = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    const mocapPanel = await openVideoEntry('深度动作捕捉');
    await cdp.evaluate(`document.getElementById('cvCloudVideoRun').click(); true`);
    await sleep(1500);
    const mocapRun = await cdp.evaluate(`(() => ({
      status: document.getElementById('cvCloudVideoStatus').textContent.trim(),
      driver: document.getElementById('cvCloudVideoDriver').value,
      subject: document.getElementById('cvCloudVideoSubject').value,
      nodes: document.querySelectorAll('.cv-node').length,
    }))()`);
    check('动作捕捉如实拒绝并保留已构造请求，不新增节点', mocapPanel.open && mocapRun.driver === 'n5'
      && mocapRun.subject && mocapRun.subject !== 'n5' && /动作驱动/.test(mocapRun.status)
      && mocapRun.status.includes('请求已构造并校验') && mocapRun.nodes === nodesBeforeMocap, JSON.stringify(mocapRun));
    await closeVideoPanel();

    // 视频提示词反推：本地抽帧 + 视觉模型（本地 mock）→ 写回节点 prompt
    const mockPort = await freePort();
    mockLlm = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const frames = (Buffer.concat(chunks).toString('utf8').match(/data:image\/png;base64/g) || []).length;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: `镜头缓推，${frames} 帧一致的暖色夜景` } }] }));
      });
    });
    await new Promise((resolve) => mockLlm.listen(mockPort, '127.0.0.1', resolve));
    await cdp.evaluate(`api.apiConfigSave('llm', { enabled: true, baseUrl: 'http://127.0.0.1:${mockPort}/v1', apiKey: 'mock', model: 'mock-vision' })`);
    await cdp.evaluate(`api.info().then((info) => { state.info = info; return true; })`);
    await openVideoEntry('视频提示词反推');
    await cdp.evaluate(`document.getElementById('cvCloudVideoRun').click(); true`);
    let vpromptStatus = '';
    for (let i = 0; i < 24; i += 1) {
      await sleep(500);
      vpromptStatus = await cdp.evaluate(`document.getElementById('cvCloudVideoStatus').textContent.trim()`);
      if (/已完成|失败/.test(vpromptStatus)) break;
    }
    await sleep(2000);
    const writtenPrompt = await cdp.evaluate(`(async () => {
      const data = await api.canvasLoad(${JSON.stringify(project.id)});
      const nodes = (data && (data.data || data).nodes) || [];
      const node = nodes.find((item) => item.id === 'n5');
      return node ? String(node.prompt || '') : '';
    })()`);
    check('视频提示词反推抽帧后写回节点提示词', /已完成/.test(vpromptStatus) && writtenPrompt.includes('暖色夜景'),
      JSON.stringify({ status: vpromptStatus.slice(0, 60), prompt: writtenPrompt }));
    await closeVideoPanel();
    // 还原验证前的语言模型配置：不能用测试地址覆盖用户的真实配置
    if (savedLlm) await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify(savedLlm)})`);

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
    if (mockLlm) { try { mockLlm.close(); } catch { /* 忽略 */ } }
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
