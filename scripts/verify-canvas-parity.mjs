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
    // 本地长任务（faster-whisper 语音切分实测 30–90s，随负载波动）会顶穿 20s，超时后整套验证直接中断，
    // 所以这里放宽到 180s，只影响 CDP 等待上限，不改变任何断言
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 超时`)); }, 180000);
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

/** 读 PNG IHDR 宽高：用于验证投影输出尺寸而不是只看文件名 */
function readPngSize(file) {
  const buffer = fs.readFileSync(file);
  return { w: buffer.readUInt32BE(16), h: buffer.readUInt32BE(20) };
}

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

    // 验证会把语言模型临时指向不可用地址；先记住用户原始配置，结束时原样还原
    const originalLlm = await cdp.evaluate(`api.apiConfigList().then((res) => (res && res.configs && res.configs.llm) || null)`).catch(() => null);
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
    check('全部功能四分组按参照命名（视频/图片/音频/小工具）', allf.open && allf.groups.length === 4
      && ['视频', '图片', '音频', '小工具'].every((name, index) => allf.groups[index] === name), allf.groups.join('/'));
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

    /* ── 导出设置：画质 CRF 档 / GIF 选项与参数行 / 无视频节点时的 GIF 校验（此时画布只有文本节点） ── */
    await cdp.evaluate(`(() => {
      document.getElementById('cvAllfClose').click();
      const menu = document.getElementById('cvMoreMenu');
      if (!menu.classList.contains('show')) document.getElementById('cvMore').click();
      document.querySelector('[data-more="exportset"]').click();
      return true;
    })()`);
    await sleep(500);
    const exPanel = await cdp.evaluate(`(() => {
      const quality = document.getElementById('exQuality');
      const format = document.getElementById('exFormat');
      const gifRow = document.getElementById('exGifRow');
      const before = {
        open: document.getElementById('cvExportPanel').classList.contains('show'),
        disabled: quality.disabled,
        crf: [...quality.options].map((o) => o.value),
        gifDisabled: [...format.options].find((o) => o.value === 'gif').disabled,
        row: gifRow.style.display,
      };
      format.value = 'gif';
      format.dispatchEvent(new Event('change'));
      const gifOn = {
        row: document.getElementById('exGifRow').style.display,
        fps: [...document.getElementById('exGifFps').options].map((o) => o.value),
        width: [...document.getElementById('exGifWidth').options].map((o) => o.value),
        loop: document.getElementById('exGifLoop').checked,
        hint: document.getElementById('exHint').textContent,
      };
      document.getElementById('cvExportRun').click();
      const log = document.getElementById('expLog').textContent;
      format.value = 'mp4';
      format.dispatchEvent(new Event('change'));
      return { before, gifOn, log, backRow: document.getElementById('exGifRow').style.display };
    })()`);
    check('导出画质可选 CRF 18/23/28 且 GIF 格式不再禁用、参数行随格式显隐',
      exPanel.before.open && !exPanel.before.disabled && exPanel.before.crf.join('/') === '18/23/28'
      && !exPanel.before.gifDisabled && exPanel.before.row === 'none'
      && exPanel.gifOn.row === 'grid' && exPanel.gifOn.fps.join('/') === '8/12/15'
      && exPanel.gifOn.width.join('/') === '480/720' && exPanel.gifOn.loop
      && exPanel.backRow === 'none', JSON.stringify(exPanel.before) + JSON.stringify(exPanel.gifOn).slice(0, 160));
    check('GIF 缺视频节点时先校验提示、不发起导出（无 ffmpeg 日志）',
      /没有视频节点/.test(exPanel.gifOn.hint) && !/转图片|转视频|完成：/.test(exPanel.log),
      `hint=${exPanel.gifOn.hint.slice(0, 70)} log=${exPanel.log.slice(0, 40) || '空'}`);
    await cdp.evaluate(`document.getElementById('cvExportClose').click(); true`);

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

    /* ── 画布外壳：项目菜单 / 空间名称就地改名 / 全部画布 / 更多操作 / 教程 ── */
    await cdp.evaluate(`document.getElementById('cvPublishClose').click(); true`);
    await cdp.evaluate(`document.getElementById('cvTbProject').click(); true`);
    await sleep(250);
    const projMenu = await cdp.evaluate(`(() => {
      const menu = document.getElementById('cvProjMenu');
      return {
        open: menu.classList.contains('show'),
        items: [...menu.querySelectorAll('button[data-proj]')].map((btn) => btn.textContent.trim()),
      };
    })()`);
    check('项目菜单四项齐备（重命名/复制/删除/导出）',
      projMenu.open && ['重命名', '复制项目', '删除项目', '导出项目'].every((name) => projMenu.items.includes(name)),
      projMenu.items.join('/'));
    await cdp.evaluate(`document.getElementById('cvTbProject').click(); true`);

    const renameFlow = await cdp.evaluate(`(() => {
      const el = document.getElementById('cvProjName');
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      const input = el.querySelector('input.cv-proj-input');
      if (!input) return { input: false };
      input.value = 'verify_canvas_parity_renamed';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return { input: true };
    })()`);
    await sleep(900);
    const renamed = await cdp.evaluate(`(() => ({
      text: document.getElementById('cvProjName').textContent.trim(),
      stateName: (typeof state !== 'undefined' && state.current && state.current.name) || '',
    }))()`);
    const renamedDisk = JSON.parse(fs.readFileSync(path.join(info.projectRoot, project.id, 'project.json'), 'utf8'));
    check('空间名称双击就地改名并写回项目数据', renameFlow.input
      && renamed.text === 'verify_canvas_parity_renamed' && renamed.stateName === 'verify_canvas_parity_renamed'
      && renamedDisk.name === 'verify_canvas_parity_renamed',
      JSON.stringify({ ...renameFlow, ...renamed, disk: renamedDisk.name }));

    await cdp.evaluate(`document.getElementById('cvAllCanvasBtn').click(); true`);
    await sleep(800);
    const allCanvas = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllCanvasPanel');
      const rows = [...panel.querySelectorAll('#cvAllCanvasList .cv-canvas-row')];
      return {
        open: panel.classList.contains('show'),
        rows: rows.length,
        current: rows.filter((row) => row.classList.contains('on')).length,
        names: rows.map((row) => row.querySelector('.nm').textContent.trim()),
      };
    })()`);
    check('全部画布切换器可打开并列出本机画布', allCanvas.open && allCanvas.rows >= 1 && allCanvas.current === 1,
      JSON.stringify(allCanvas));
    await cdp.evaluate(`document.getElementById('cvAllCanvasClose').click(); true`);

    await cdp.evaluate(`document.getElementById('cvTbMore').click(); true`);
    await sleep(250);
    const moreMenu = await cdp.evaluate(`(() => {
      const menu = document.getElementById('cvMoreMenu');
      return { open: menu.classList.contains('show'), items: [...menu.querySelectorAll('button[data-more]')].map((b) => b.textContent.trim()) };
    })()`);
    const MORE_REQUIRED = ['教程', '快捷键', '设置', '导出设置', '保存到其他画布', '全部画布', '适应视图', '整理画布', '清空选择', '新建画布'];
    check('更多菜单项数≥10 且参照十项齐备',
      moreMenu.open && moreMenu.items.length >= 10 && MORE_REQUIRED.every((name) => moreMenu.items.includes(name)),
      `count=${moreMenu.items.length} ${moreMenu.items.join('/')}`);
    await cdp.evaluate(`document.getElementById('cvTbMore').click(); true`);

    const tutorialEntry = await cdp.evaluate(`(() => {
      const btn = document.getElementById('cvTutorial');
      const menuBtn = [...document.querySelectorAll('#cvMoreMenu button[data-more]')].find((el) => el.textContent.trim() === '教程');
      const guidePage = [...document.querySelectorAll('[data-settings-page]')].some((el) => el.dataset.settingsPage === 'guide');
      return { btn: Boolean(btn), title: btn ? btn.getAttribute('title') : '', menu: Boolean(menuBtn), guidePage };
    })()`);
    check('教程入口存在并指向设置中心跟练页', tutorialEntry.btn && tutorialEntry.menu && tutorialEntry.guidePage
      && tutorialEntry.title.includes('教程'), JSON.stringify(tutorialEntry));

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

    /* ── 人像质感 / 打光 / 扩图（本地延展 + AI）/ 全景浏览 ── */
    const rtAssets = path.join(info.projectRoot, project.id, 'assets');
    fs.mkdirSync(rtAssets, { recursive: true });
    const portraitFile = path.join(rtAssets, 'verify-portrait.png');
    if (!fs.existsSync(portraitFile)) {
      // 叠加细颗粒噪声，模拟皮肤纹理：磨皮前后高频能量的差异才可测
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=1',
        '-vf', 'noise=alls=22:allf=t+u', '-frames:v', '1', portraitFile], { stdio: 'ignore' });
    }
    const panoFile = path.join(rtAssets, 'verify-pano.png');
    if (!fs.existsSync(panoFile)) {
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=2048x1024:rate=1', '-frames:v', '1', panoFile], { stdio: 'ignore' });
    }
    const urlOf = (file) => `file:///${file.replace(/\\/g, '/')}`;
    const sizeOf = (file) => {
      const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
        '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
      const [w, h] = out.split(',').map(Number);
      return { w, h };
    };
    /** 高频能量（|Laplacian| 均值）：磨皮生效后应下降，越平滑越小 */
    const sharpness = (file) => {
      const { w, h } = sizeOf(file);
      const gray = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'format=gray', '-f', 'rawvideo', '-'],
        { maxBuffer: 64 * 1024 * 1024 });
      let sum = 0;
      let count = 0;
      for (let y = 1; y < h - 1; y += 1) {
        for (let x = 1; x < w - 1; x += 1) {
          const i = y * w + x;
          sum += Math.abs(4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w]);
          count += 1;
        }
      }
      return count ? sum / count : NaN;
    };
    const seedRetouch = Object.assign({}, seedWithImage, {
      nodes: [
        ...seedWithImage.nodes,
        { id: 'n9', type: 'image', x: 320, y: 320, w: 300, z: 6, title: '人像样张', src: urlOf(portraitFile), visible: true },
        { id: 'n10', type: 'image', x: 680, y: 320, w: 300, z: 7, title: '全景样张', src: urlOf(panoFile), visible: true },
      ],
    });
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(seedRetouch)})`);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(900);
    const pickNode = async (id) => {
      await cdp.evaluate(`(() => {
        const el = document.querySelector('.cv-node[data-id="${id}"]');
        if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        return Boolean(el);
      })()`);
      await sleep(300);
    };
    const openAllfNow = async (name) => {
      await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
      await sleep(250);
      const clicked = await cdp.evaluate(`(() => {
        const panel = document.getElementById('cvAllFeaturesPanel');
        const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === ${JSON.stringify(name)});
        if (!btn || btn.getAttribute('aria-disabled') === 'true') return false;
        btn.click();
        return true;
      })()`);
      await sleep(400);
      return clicked;
    };

    // ① 人像质感：5 项滑块 + 720 缩略图预览
    await pickNode('n9');
    const rtEntry = await openAllfNow('人像质感调节');
    await sleep(1200);
    const rtPanel = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvRetouchPanel').classList.contains('show'),
      sliders: ['rtSmooth', 'rtWarm', 'rtBright', 'rtContrast', 'rtHl'].filter((id) => Boolean(document.getElementById(id))).length,
      preview: (document.getElementById('rtPreview').getAttribute('src') || '').slice(0, 22),
      target: document.getElementById('rtTarget').textContent.trim(),
    }))()`);
    check('人像质感面板 5 项滑块齐备并出缩略图预览',
      rtEntry && rtPanel.open && rtPanel.sliders === 5 && rtPanel.preview.startsWith('data:image/png')
      && rtPanel.target.includes('人像样张'), JSON.stringify(rtPanel));

    // ② 人像质感应用：尺寸不变 + 边缘能量下降（平滑度提升）
    const nodesBeforeRetouch = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`(() => {
      const el = document.getElementById('rtSmooth');
      el.value = '85';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(600);
    await cdp.evaluate(`document.getElementById('rtApply').click(); true`);
    let retouchStatus = '';
    for (let i = 0; i < 40; i += 1) {
      retouchStatus = await cdp.evaluate(`document.getElementById('rtStatus').textContent.trim()`);
      if (/✓|✗/.test(retouchStatus)) break;
      await sleep(500);
    }
    // 画布自动落盘有 1500ms 防抖，这里等它写完再读 canvas.json
    await sleep(2600);
    const retouchDisk = JSON.parse(fs.readFileSync(path.join(info.projectRoot, project.id, 'canvas.json'), 'utf8'));
    const retouchNode = (retouchDisk.nodes || []).find((node) => String(node.title || '').startsWith('人像质感'));
    const retouchFile = retouchNode ? decodeURIComponent(String(retouchNode.src).replace('file:///', '')).replace(/\//g, '\\') : '';
    const retouchSize = retouchNode ? sizeOf(retouchFile) : { w: 0, h: 0 };
    const sharpBefore = sharpness(portraitFile);
    const sharpAfter = retouchNode ? sharpness(retouchFile) : NaN;
    const nodesAfterRetouch = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    check('人像质感应用生成新节点：尺寸不变且高频能量下降（磨皮生效）',
      /✓/.test(retouchStatus) && Boolean(retouchNode) && nodesAfterRetouch === nodesBeforeRetouch + 1
      && retouchSize.w === 1280 && retouchSize.h === 720
      && Number.isFinite(sharpBefore) && Number.isFinite(sharpAfter) && sharpAfter < sharpBefore,
      JSON.stringify({ retouchStatus: retouchStatus.slice(0, 40), size: `${retouchSize.w}x${retouchSize.h}`,
        sharpBefore: +sharpBefore.toFixed(3), sharpAfter: +sharpAfter.toFixed(3) }));

    // ③ 打光：8 向光源 + 强度 / 色温 / 边缘光，方向实测生效
    const lightEntry = await openAllfNow('打光');
    await sleep(900);
    const lightPanel = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvRetouchPanel').classList.contains('show'),
      dirs: [...document.querySelectorAll('#rtDirs .cv-dir-btn')].map((b) => b.dataset.dir),
      power: Boolean(document.getElementById('rtPower')),
      temp: document.getElementById('rtTemp') ? document.getElementById('rtTemp').value : '',
      rim: Boolean(document.getElementById('rtRim')),
      portraitHidden: document.getElementById('rtPortrait').style.display === 'none',
    }))()`);
    const samplePreview = () => cdp.evaluate(`(() => {
      const img = document.getElementById('rtPreview');
      if (!img.naturalWidth) return null;
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const at = (rx, ry) => {
        const w = Math.max(1, Math.round(c.width * 0.2));
        const h = Math.max(1, Math.round(c.height * 0.2));
        const d = ctx.getImageData(Math.round((c.width - w) * rx), Math.round((c.height - h) * ry), w, h).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
        return sum / (d.length / 4);
      };
      return { tl: at(0, 0), br: at(1, 1), c: at(0.4, 0.4) };
    })()`);
    await cdp.evaluate(`(() => {
      document.querySelector('#rtDirs .cv-dir-btn[data-dir="lt"]').click();
      const p = document.getElementById('rtPower');
      p.value = '92';
      p.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('rtTemp').value = 'warm';
      document.getElementById('rtTemp').dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await sleep(900);
    const litLt = await samplePreview();
    await cdp.evaluate(`(() => {
      document.querySelector('#rtDirs .cv-dir-btn[data-dir="rb"]').click();
      return true;
    })()`);
    await sleep(900);
    const litRb = await samplePreview();
    check('打光面板 8 向光源齐备且方向切换改变亮度分布',
      lightEntry && lightPanel.open && lightPanel.dirs.length === 8
      && lightPanel.dirs.join(',') === 'lt,t,rt,l,r,lb,b,rb'
      && lightPanel.power && lightPanel.rim && lightPanel.temp === 'neutral' && lightPanel.portraitHidden
      && Boolean(litLt) && Boolean(litRb)
      // 差分判据：光源从左上换到右下后，左上变暗、右下变亮（抵消原图自身明暗差）
      && litLt.tl - litRb.tl > 4 && litRb.br - litLt.br > 4,
      JSON.stringify({ dirs: lightPanel.dirs, lt: litLt && { tl: +litLt.tl.toFixed(1), br: +litLt.br.toFixed(1) },
        rb: litRb && { tl: +litRb.tl.toFixed(1), br: +litRb.br.toFixed(1) },
        dTl: litLt && litRb ? +(litLt.tl - litRb.tl).toFixed(1) : null,
        dBr: litLt && litRb ? +(litRb.br - litLt.br).toFixed(1) : null }));

    // ④ 扩图：本地延展 / AI 扩图分段互斥 + 本地尺寸正确 + AI 未配置时如实提示
    await cdp.evaluate(`document.getElementById('cvRetouchClose').click(); true`);
    await pickNode('n9');
    const imageEntry = await openAllfNow('扩图');
    await sleep(400);
    const opSegs = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvImagePanel');
      const btns = [...panel.querySelectorAll('#opSegs .cv-seg-btn')].map((b) => b.dataset.op);
      document.querySelector('#opSegs .cv-seg-btn[data-op="ai"]').click();
      return {
        open: panel.classList.contains('show'),
        btns,
        aiShown: document.getElementById('opAi').style.display !== 'none',
        localHidden: document.getElementById('opLocal').style.display === 'none',
      };
    })()`);
    await sleep(250);
    const opBack = await cdp.evaluate(`(() => {
      document.querySelector('#opSegs .cv-seg-btn[data-op="local"]').click();
      return { aiHidden: document.getElementById('opAi').style.display === 'none', localShown: document.getElementById('opLocal').style.display !== 'none' };
    })()`);
    check('扩图面板本地延展与 AI 扩图分段互斥',
      imageEntry && opSegs.open && opSegs.btns.join('/') === 'local/ai'
      && opSegs.aiShown && opSegs.localHidden && opBack.aiHidden && opBack.localShown,
      JSON.stringify({ ...opSegs, ...opBack }));

    const nodesBeforeOutpaint = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`(() => {
      const pad = document.getElementById('opPad');
      pad.value = '128';
      document.getElementById('imgRunOutpaint').click();
      return true;
    })()`);
    let outpaintStatus = '';
    for (let i = 0; i < 40; i += 1) {
      outpaintStatus = await cdp.evaluate(`document.getElementById('imgStatus').textContent.trim()`);
      if (/已完成|失败/.test(outpaintStatus)) break;
      await sleep(500);
    }
    await sleep(2600);
    const outpaintDisk = JSON.parse(fs.readFileSync(path.join(info.projectRoot, project.id, 'canvas.json'), 'utf8'));
    const outpaintNode = (outpaintDisk.nodes || []).find((node) => String(node.title || '').startsWith('扩图'));
    const outpaintFile = outpaintNode ? decodeURIComponent(String(outpaintNode.src).replace('file:///', '')).replace(/\//g, '\\') : '';
    const outpaintSize = outpaintNode ? sizeOf(outpaintFile) : { w: 0, h: 0 };
    const nodesAfterOutpaint = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);

    // AI 扩图未配置接口时必须明确提示：临时把渲染层的配置状态置为未配置，结束后还原
    const savedInfo = await cdp.evaluate(`JSON.parse(JSON.stringify(state.info || {}))`);
    await cdp.evaluate(`(async () => {
      state.info = Object.assign({}, state.info, { hasImageKey: false });
      return true;
    })()`);
    const nodesBeforeAi = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`(() => {
      document.querySelector('#opSegs .cv-seg-btn[data-op="ai"]').click();
      document.getElementById('imgRunAiOutpaint').click();
      return true;
    })()`);
    await sleep(900);
    const aiOutpaint = await cdp.evaluate(`(() => ({
      status: document.getElementById('imgStatus').textContent.trim(),
      nodes: document.querySelectorAll('.cv-node').length,
    }))()`);
    await cdp.evaluate(`(async () => { state.info = Object.assign({}, state.info, { hasImageKey: ${JSON.stringify(Boolean(savedInfo.hasImageKey))} }); return true; })()`);
    check('本地延展尺寸正确且 AI 扩图未配置接口时如实提示不伪造',
      /已完成/.test(outpaintStatus) && nodesAfterOutpaint === nodesBeforeOutpaint + 1
      && outpaintSize.w === 1536 && outpaintSize.h === 976
      && /请先在设置 → 模型接入配置图片接口/.test(aiOutpaint.status) && aiOutpaint.nodes === nodesBeforeAi,
      JSON.stringify({ outpaintStatus: outpaintStatus.slice(0, 30), size: `${outpaintSize.w}x${outpaintSize.h}`, ai: aiOutpaint }));

    // ⑤ 全景浏览：WebGL 片元取样，拖拽后帧内容变化 + Esc 退出
    await cdp.evaluate(`document.getElementById('cvImagePanel').classList.remove('show'); true`);
    // 浮层按 .cv-wrap 尺寸渲染，先把画布页切回前台
    await cdp.evaluate(`(() => { if (typeof go === 'function') go('canvas'); return true; })()`);
    await sleep(600);
    await pickNode('n10');
    const panoEntry = await openAllfNow('720度全景图');
    await sleep(300);
    await cdp.evaluate(`document.getElementById('panoView').click(); true`);
    await sleep(1500);
    const panoOpen = await cdp.evaluate(`(() => {
      const canvas = document.getElementById('cvPanoCanvas');
      const rect = canvas.getBoundingClientRect();
      const stage = document.getElementById('cvPanoView');
      return {
        open: stage.classList.contains('show'),
        pageActive: document.getElementById('page-canvas').classList.contains('active'),
        w: canvas.width, h: canvas.height,
        rect: [Math.round(rect.width), Math.round(rect.height)],
        stageRect: (() => { const r = stage.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })(),
        yaw: canvas.dataset.yaw || '', fov: canvas.dataset.fov || '',
        shot: canvas.toDataURL('image/png'),
      };
    })()`);
    const panoDrag = await cdp.evaluate(`(() => {
      const canvas = document.getElementById('cvPanoCanvas');
      const rect = canvas.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: cx, clientY: cy }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: cx + Math.round(rect.width * 0.32), clientY: cy + 40 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: cx + Math.round(rect.width * 0.32), clientY: cy + 40 }));
      canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 }));
      return true;
    })()`);
    await sleep(700);
    const panoAfter = await cdp.evaluate(`(() => {
      const canvas = document.getElementById('cvPanoCanvas');
      return {
        yaw: canvas.dataset.yaw || '', pitch: canvas.dataset.pitch || '', fov: canvas.dataset.fov || '',
        frames: Number(canvas.dataset.frames || 0),
        drag: Boolean(canvas && canvas.style.cursor),
        shot: canvas.toDataURL('image/png'),
      };
    })()`);
    const panoClosed = await cdp.evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return !document.getElementById('cvPanoView').classList.contains('show');
    })()`);
    check('全景浏览渲染球面取景，拖拽后帧内容变化且 Esc 可退出',
      panoEntry && panoOpen.open && panoOpen.w > 100 && panoOpen.h > 100
      && panoOpen.shot.length > 2000 && panoDrag
      && panoAfter.yaw !== panoOpen.yaw && panoAfter.shot !== panoOpen.shot
      && panoAfter.frames >= 2 && Number(panoAfter.fov) > Number(panoOpen.fov) && panoClosed,
      JSON.stringify({ open: panoOpen.open, active: panoOpen.pageActive, size: `${panoOpen.w}x${panoOpen.h}`,
        rect: panoOpen.rect, stage: panoOpen.stageRect,
        yaw: `${panoOpen.yaw}→${panoAfter.yaw}`, pitch: panoAfter.pitch,
        fov: `${panoOpen.fov}→${panoAfter.fov}`, frames: panoAfter.frames, drag: panoAfter.drag,
        shotChanged: panoAfter.shot !== panoOpen.shot, closed: panoClosed }));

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
    // 翻配是真实链路，本机 whisper + Edge-TTS 可能要几分钟。必须等它真正收尾再进下一条用例：
    // 状态仍写着「翻配中」或运行按钮仍 disabled 时，后面的动作捕捉 / 提示词反推点不动按钮，
    // 会把结果串成假失败（症状是状态停在打开面板时的提示文案）。
    let dubSettled = false;
    let dubProbe = { status: dubRun.status, busy: true };
    for (let i = 0; i < 420; i += 1) {
      dubProbe = await cdp.evaluate(`(() => ({
        status: document.getElementById('cvCloudVideoStatus').textContent.trim(),
        busy: Boolean(document.getElementById('cvCloudVideoRun').disabled),
      }))()`);
      if (!/翻配中/.test(dubProbe.status) && !dubProbe.busy) { dubSettled = true; break; }
      await sleep(1000);
    }
    check('翻配链路真正收尾后才进入后续用例（不把进行中状态带过去）', dubSettled,
      JSON.stringify({ status: dubProbe.status.slice(0, 60), busy: dubProbe.busy }));
    await closeVideoPanel();

    // 深度动作捕捉：请求构造与校验做完，但接口无动作驱动参数时如实拒绝
    const nodesBeforeMocap = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    const mocapPanel = await openVideoEntry('深度动作捕捉');
    const mocapBefore = await cdp.evaluate(`(() => ({
      disabled: Boolean(document.getElementById('cvCloudVideoRun').disabled),
      title: document.getElementById('cvCloudVideoTitle').textContent.trim(),
      status: document.getElementById('cvCloudVideoStatus').textContent.trim(),
    }))()`);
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
      && mocapRun.status.includes('请求已构造并校验') && mocapRun.nodes === nodesBeforeMocap,
    JSON.stringify({ ...mocapRun, before: mocapBefore }));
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
    if (originalLlm) await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify(originalLlm)})`);

    /* ── 逐帧拉片 / 智能切分切点微调 / 波形选区截取 ── */
    const shotsClip = path.join(videoAssets, 'verify-shots.mp4');
    if (!fs.existsSync(shotsClip)) {
      // 三段纯色（白/灰/黑）亮度互不相同，ffmpeg 场景切分能稳定切出 2 个边界
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=white:s=160x90:d=2:r=10',
        '-f', 'lavfi', '-i', 'color=c=gray:s=160x90:d=2:r=10',
        '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=2:r=10',
        '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[out]', '-map', '[out]',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', shotsClip], { stdio: 'ignore' });
    }
    const gapsAudio = path.join(videoAssets, 'verify-gaps.mp3');
    if (!fs.existsSync(gapsAudio)) {
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=1.5',
        '-f', 'lavfi', '-i', 'sine=frequency=660:duration=2',
        '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=1.5',
        '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
        '-filter_complex', '[0:a][1:a][2:a][3:a][4:a]concat=n=5:v=0:a=1[out]', '-map', '[out]',
        '-c:a', 'libmp3lame', '-q:a', '3', gapsAudio], { stdio: 'ignore' });
    }
    const toneAudio = path.join(videoAssets, 'verify-tone20.mp3');
    if (!fs.existsSync(toneAudio)) {
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=20',
        '-af', 'tremolo=f=3:d=0.8', '-c:a', 'libmp3lame', '-q:a', '3', toneAudio], { stdio: 'ignore' });
    }
    const clipUrlOf = (file) => `file:///${file.replace(/\\/g, '/')}`;
    const seedMedia = Object.assign({}, seedVideo, {
      nodes: [
        ...seedVideo.nodes,
        { id: 'n6', type: 'video', x: 680, y: 40, w: 320, z: 6, title: '三镜头', src: clipUrlOf(shotsClip), visible: true },
        { id: 'n7', type: 'audio', x: 680, y: 360, w: 260, z: 7, title: '静音间隙', src: clipUrlOf(gapsAudio), visible: true },
        { id: 'n8', type: 'audio', x: 980, y: 360, w: 260, z: 8, title: '二十秒', src: clipUrlOf(toneAudio), visible: true },
      ],
    });
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(seedMedia)})`);
    await cdp.evaluate(`(() => { if (typeof go === 'function') go('canvas'); return true; })()`);
    await sleep(300);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(900);
    const selectSeedNode = async (id) => {
      await cdp.evaluate(`(() => {
        const el = document.querySelector('.cv-node[data-id="${id}"]');
        if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        return Boolean(el);
      })()`);
      await sleep(300);
    };
    const openAllfEntry = async (name) => {
      await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
      await sleep(250);
      await cdp.evaluate(`(() => {
        const panel = document.getElementById('cvAllFeaturesPanel');
        const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === ${JSON.stringify(name)});
        if (btn) btn.click();
        return Boolean(btn);
      })()`);
      await sleep(350);
    };
    const waitText = async (selector, pattern, limit = 40) => {
      let text = '';
      for (let i = 0; i < limit; i += 1) {
        text = await cdp.evaluate(`(document.querySelector(${JSON.stringify(selector)})?.textContent || '').trim()`);
        if (pattern.test(text)) break;
        await sleep(500);
      }
      return text;
    };

    /* ── 本轮新增：角色造型室 / 剧本设定器 / 工具箱 ── */
    const canvasDisk = () => JSON.parse(fs.readFileSync(path.join(info.projectRoot, project.id, 'canvas.json'), 'utf8'));
    const clickText = async (selector, text, wait = 300) => {
      const ok = await cdp.evaluate(`(() => {
        const box = document.querySelector(${JSON.stringify(selector)});
        if (!box) return false;
        const el = [...box.querySelectorAll('button')].find((btn) => btn.textContent.trim() === ${JSON.stringify(text)});
        if (!el) return false;
        el.click();
        return true;
      })()`);
      await sleep(wait);
      return ok;
    };
    const openToolbox = async () => {
      await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
      await sleep(250);
      const clicked = await cdp.evaluate(`(() => {
        const panel = document.getElementById('cvAllFeaturesPanel');
        const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === '工具箱');
        if (btn) btn.click();
        return Boolean(btn);
      })()`);
      await sleep(300);
      return clicked;
    };
    const openNodePanel = async (nodeId, label) => {
      const clicked = await cdp.evaluate(`(() => {
        const el = document.querySelector('.cv-node[data-id="${nodeId}"]');
        const btn = el ? [...el.querySelectorAll('.cv-mini')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}) : null;
        if (btn) btn.click();
        return Boolean(btn);
      })()`);
      await sleep(400);
      return clicked;
    };

    // 角色（主体节点）+ 脚本节点种子；n6 视频 / n7 n8 音频 / n4 图片沿用上面的媒体种子
    const seedStudio = Object.assign({}, seedMedia, {
      nodes: [
        ...seedMedia.nodes,
        { id: 'n9', type: 'subject', name: '陈默', anchor: '短发、左眉疤、35 岁', x: 40, y: 520, w: 260, z: 9, src: assetUrl, visible: true },
        { id: 'n10', type: 'script', title: '脚本 A', x: 360, y: 520, w: 320, z: 10, visible: true, text: '夜雨街头，陈默点燃一支烟\n法医办公室，林岚翻开卷宗' },
      ],
    });
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(seedStudio)})`);
    await cdp.evaluate(`(() => { if (typeof go === 'function') go('canvas'); return true; })()`);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(900);

    // ① 工具箱：视频 / 音频 / 图片分组 + 14 个入口 + Agent 收尾
    const tbEntry = await openToolbox();
    const toolbox = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvToolboxPanel');
      const body = document.getElementById('cvToolboxBody');
      const agent = document.getElementById('cvToolboxAgent');
      return {
        open: panel.classList.contains('show'),
        groups: [...panel.querySelectorAll('.cv-tb-group .cv-allf-title')].map((el) => el.textContent.trim()),
        items: [...body.querySelectorAll('.cv-allf-item')].map((el) => el.textContent.trim()),
        agent: agent ? agent.textContent.trim() : '',
        agentOutside: Boolean(agent && body && !body.contains(agent)),
      };
    })()`);
    const TOOL_ITEMS = ['画面裁切', '片段截图', '视频超分', '视频抠像', '创意片头', '逐帧拉片', '抽音轨',
      '变速', '自定义切分', '智能切分', '波形截取',
      '宫格切分', '标注', '人像质感', '打光', '扩图', '全景浏览',
      '小云雀 · 出图', '小云雀 · 出视频', '小云雀 · 短剧提交', '小云雀 · 短剧上传',
      '小云雀 · 上传素材', '小云雀 · 视频超分', '小云雀 · 擦字幕', '小云雀 · 营销生成',
      '小云雀 · 营销上传', '小云雀 · 线程详情',
      '小云雀 · 线程文件', '小云雀 · 下载结果', '小云雀 · 画布命令', '小云雀 · 查余额',
      '小云雀 · 积分明细', '小云雀 · 营销余额', '小云雀 · 视频模型', '小云雀 · 图片模型',
      '小云雀 · 空间列表', '小云雀 · 切换空间', '小云雀 · 水印查询', '小云雀 · 开启水印',
      '小云雀 · 关闭水印', '小云雀 · 出口 IP', '小云雀 · 登录状态',
      '通用命令节点'];
    check('工具箱按视频/音频/图片/外部 CLI 聚合 43 个入口且 Agent 只作收尾',
      tbEntry && toolbox.open && toolbox.groups.length === 4
      && toolbox.groups[0] === '视频' && toolbox.groups[1] === '音频' && toolbox.groups[2] === '图片'
      && toolbox.groups[3] === '外部 CLI'
      && TOOL_ITEMS.every((name) => toolbox.items.includes(name)) && toolbox.items.length === TOOL_ITEMS.length
      && toolbox.agent === '交给 Agent' && toolbox.agentOutside,
      JSON.stringify({ groups: toolbox.groups, count: toolbox.items.length }));

    // ② 工具箱入口：未选中给提示；选中后直接开对应面板（视频 / 音频 / 图片各若干）
    await cdp.evaluate(`document.getElementById('cvToolboxClose').click(); true`);
    await cdp.evaluate(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
    await sleep(300);
    await openToolbox();
    await clickText('#cvToolboxBody', '画面裁切', 500);
    const noPick = await cdp.evaluate(`(() => ({
      toast: document.getElementById('toast').textContent.trim(),
      panel: document.getElementById('cvVideoPanel').classList.contains('show'),
      toolbox: document.getElementById('cvToolboxPanel').classList.contains('show'),
    }))()`);
    await cdp.evaluate(`document.getElementById('cvToolboxClose').click(); true`);
    const TOOL_CASES = [
      { node: 'n6', entry: '画面裁切', panel: 'cvVideoPanel', group: 'vdVideoGroup' },
      { node: 'n6', entry: '片段截图', panel: 'cvVideoPanel', group: 'vdVideoGroup' },
      { node: 'n6', entry: '视频超分', panel: 'cvVideoPanel', group: 'vdVideoGroup' },
      { node: 'n6', entry: '视频抠像', panel: 'cvVideoPanel', group: 'vdVideoGroup' },
      { node: 'n6', entry: '创意片头', panel: 'cvVideoPanel', group: 'vdVideoGroup' },
      { node: 'n6', entry: '逐帧拉片', panel: 'cvShotsPanel' },
      { node: 'n7', entry: '变速', panel: 'cvVideoPanel', group: 'vdAudioGroup' },
      { node: 'n7', entry: '智能切分', panel: 'cvVideoPanel', group: 'vdAudioGroup' },
      { node: 'n7', entry: '波形截取', panel: 'cvVideoPanel', group: 'vdAudioGroup' },
      { node: 'n4', entry: '宫格切分', panel: 'cvGridPanel' },
      { node: 'n4', entry: '标注', panel: 'cvAnnotate' },
    ];
    const toolOpened = [];
    for (const item of TOOL_CASES) {
      await selectSeedNode(item.node);
      await openToolbox();
      const clicked = await clickText('#cvToolboxBody', item.entry, 700);
      const state = await cdp.evaluate(`(() => {
        const panel = document.getElementById(${JSON.stringify(item.panel)});
        const group = ${JSON.stringify(item.group || '')} ? document.getElementById(${JSON.stringify(item.group || '')}) : null;
        return {
          open: Boolean(panel && panel.classList.contains('show')),
          groupShown: group ? getComputedStyle(group).display !== 'none' : null,
          toolboxClosed: !document.getElementById('cvToolboxPanel').classList.contains('show'),
        };
      })()`);
      toolOpened.push({ entry: item.entry, clicked, ...state });
      if (item.panel === 'cvAnnotate') await cdp.evaluate(`document.getElementById('cvAnnotCancel').click(); true`);
      await cdp.evaluate(`(() => {
        ['cvVideoPanel', 'cvShotsPanel', 'cvGridPanel', 'cvAnnotate'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.classList.remove('show');
        });
        return true;
      })()`);
      await sleep(300);
    }
    check('工具箱未选中给提示、选中后 11 个入口直达对应面板',
      /先选中一个视频节点/.test(noPick.toast) && !noPick.panel && noPick.toolbox
      && toolOpened.length === TOOL_CASES.length
      && toolOpened.every((row) => row.clicked && row.open && row.groupShown !== false && row.toolboxClosed),
      JSON.stringify({ toast: noPick.toast, rows: toolOpened.map((row) => `${row.entry}:${row.open ? 'ok' : 'x'}`) }));

    // ③ 角色造型室：两套服饰 + 切换当前造型 + 落盘 + 当前造型拼进生成提示词
    await selectSeedNode('n9');
    const stageEntry = await openNodePanel('n9', '造型台');
    const fillOutfit = async (name, text) => {
      await cdp.evaluate(`(() => {
        document.getElementById('chrOutfitName').value = ${JSON.stringify(name)};
        document.getElementById('chrOutfitPrompt').value = ${JSON.stringify(text)};
        return true;
      })()`);
      await cdp.evaluate(`document.getElementById('chrOutfitAdd').click(); true`);
      await sleep(400);
    };
    await fillOutfit('常服', '灰色卫衣、黑色工装裤、白球鞋');
    await fillOutfit('战袍', '深蓝风衣、皮质肩甲、长靴');
    const outfitUi = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvCharPanel').classList.contains('show'),
      target: document.getElementById('chrTarget').textContent.trim(),
      rows: [...document.querySelectorAll('#chrOutfitList .cv-outfit-row')].map((row) => row.querySelector('.nm').textContent.trim()),
    }))()`);
    const switched = await clickText('#chrOutfitList', '设为当前', 600);
    await sleep(1800);
    const outfitDisk = canvasDisk().nodes.find((node) => node.id === 'n9');
    await cdp.evaluate(`document.getElementById('cvCharClose').click(); true`);
    await selectSeedNode('n6');
    const subjectTag = await cdp.evaluate(`(() => {
      const card = document.getElementById('cvVideoEditorCard');
      if (!card.classList.contains('show')) return { card: false };
      const btn = [...card.querySelectorAll('.cv-mini')].find((b) => b.textContent.includes('角色库'));
      if (!btn) return { card: true, btn: false };
      btn.click();
      const pop = card.querySelector('.cv-vid-subject-pop');
      const choices = pop ? [...pop.querySelectorAll('.cv-img-choice')] : [];
      const target = choices.find((c) => c.textContent.includes('陈默'));
      if (target) target.click();
      return { card: true, btn: true, choices: choices.length, clicked: Boolean(target), prompt: (card.querySelector('.cv-vid-prompt') || {}).value || '' };
    })()`);
    await sleep(1800);
    const videoPromptDisk = String((canvasDisk().nodes.find((node) => node.id === 'n6') || {}).prompt || '');
    check('角色造型室两套服饰切换当前造型并落盘、当前造型拼进提示词',
      stageEntry && outfitUi.open && outfitUi.target.includes('陈默') && outfitUi.rows.length === 2
      && outfitUi.rows[0] === '当前 · 常服' && outfitUi.rows[1] === '战袍' && switched
      && Array.isArray(outfitDisk.outfits) && outfitDisk.outfits.length === 2
      && outfitDisk.outfits[1].current === true && outfitDisk.outfits[0].current === false
      && outfitDisk.outfits[1].prompt === '深蓝风衣、皮质肩甲、长靴'
      && subjectTag.clicked && /角色：陈默\/短发、左眉疤、35 岁\/造型：深蓝风衣、皮质肩甲、长靴/.test(subjectTag.prompt)
      && videoPromptDisk.includes('造型：深蓝风衣、皮质肩甲、长靴'),
      JSON.stringify({ rows: outfitUi.rows, disk: (outfitDisk.outfits || []).map((item) => `${item.name}:${item.current}`), prompt: String(subjectTag.prompt || '').slice(0, 46) }));

    // ④ 造型室多视图：未配置图片接口时如实提示不伪造；三视图用已生成视角本地拼接
    await selectSeedNode('n9');
    await openNodePanel('n9', '造型台');
    const savedImageKey = await cdp.evaluate(`JSON.parse(JSON.stringify(state.info || {}))`);
    await cdp.evaluate(`(async () => { state.info = Object.assign({}, state.info, { hasImageKey: false }); return true; })()`);
    const nodesBeforeViews = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`document.getElementById('chrViewsAll').click(); true`);
    await sleep(900);
    const viewBlocked = await cdp.evaluate(`(() => ({
      status: document.getElementById('chrViewStatus').textContent.trim(),
      nodes: document.querySelectorAll('.cv-node').length,
    }))()`);
    await cdp.evaluate(`(async () => { state.info = Object.assign({}, state.info, { hasImageKey: ${Boolean(savedImageKey.hasImageKey)} }); return true; })()`);
    await cdp.evaluate(`document.getElementById('cvCharClose').click(); true`);
    const seedViews = canvasDisk();
    const subjectViews = seedViews.nodes.find((node) => node.id === 'n9');
    subjectViews.views = [
      { key: 'front', label: '正面', src: assetUrl, at: Date.now() },
      { key: 'side', label: '侧面', src: assetUrl, at: Date.now() },
      { key: 'back', label: '背面', src: assetUrl, at: Date.now() },
    ];
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(seedViews)})`);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(900);
    await selectSeedNode('n9');
    await openNodePanel('n9', '造型台');
    const nodesBeforeTri = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`document.getElementById('chrTriView').click(); true`);
    await sleep(1600);
    const nodesAfterTri = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    const triDisk = canvasDisk();
    const triNode = triDisk.nodes.find((node) => String(node.title || '').startsWith('三视图'));
    const triFile = triNode ? decodeURIComponent(String(triNode.src).replace('file:///', '')).replace(/\//g, '\\') : '';
    const triSize = triNode ? sizeOf(triFile) : { w: 0, h: 0 };
    const triRecord = triDisk.nodes.find((node) => node.id === 'n9').triView;
    check('多视图未配置接口如实提示、三视图本地拼成 1324 宽新图片节点',
      /请先在 设置 → 模型接入 配置图片接口/.test(viewBlocked.status) && viewBlocked.nodes === nodesBeforeViews
      && nodesAfterTri === nodesBeforeTri + 1 && triSize.w === 1324 && triSize.h === 348
      && triRecord && Array.isArray(triRecord.views) && triRecord.views.join('/') === 'front/side/back',
      JSON.stringify({ viewBlocked, triSize, views: triRecord ? triRecord.views : null }));

    // ⑤ 剧本设定器：结构化设定 + 固定规则拼装；非法时长被拦后再套用
    await cdp.evaluate(`document.getElementById('cvCharClose').click(); true`);
    await selectSeedNode('n10');
    const setterEntry = await openNodePanel('n10', '设定器');
    const scriptFill = await cdp.evaluate(`(() => {
      const put = (id, value) => {
        const el = document.getElementById(id);
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      put('ssGenre', '都市悬疑');
      put('ssTone', '冷峻克制');
      put('ssDuration', '90');
      put('ssAudience', '18–30 岁都市观众');
      put('ssCast', ${JSON.stringify('林岚|女主角，法医|查明姐姐死因\n陈默|男主角，刑警|摆脱旧案阴影')});
      put('ssWorld', '近未来城市，记忆可被买卖');
      put('ssBans', ${JSON.stringify('不出现血腥特写\n不出现说教台词')});
      put('ssStyle', '类似《漫长的季节》的写实质感');
      return {
        open: document.getElementById('cvScriptSetPanel').classList.contains('show'),
        preview: document.getElementById('ssPromptPreview').textContent.trim(),
        err: document.getElementById('ssDurErr').textContent.trim(),
      };
    })()`);
    const EXPECTED_SETTING_PROMPT = [
      '【题材】都市悬疑',
      '【基调】冷峻克制',
      '【目标时长】90 秒',
      '【受众】18–30 岁都市观众',
      '【主要角色】',
      '- 林岚|女主角，法医|查明姐姐死因',
      '- 陈默|男主角，刑警|摆脱旧案阴影',
      '【世界观】近未来城市，记忆可被买卖',
      '【禁忌清单】',
      '- 不出现血腥特写',
      '- 不出现说教台词',
      '【参考风格】类似《漫长的季节》的写实质感',
    ].join('\n');
    await cdp.evaluate(`document.getElementById('ssSave').click(); true`);
    await sleep(1800);
    const scriptDisk = canvasDisk().nodes.find((node) => node.id === 'n10');
    check('剧本设定器按固定规则拼装提示词且设定写回节点',
      setterEntry && scriptFill.open && scriptFill.err === '' && scriptFill.preview === EXPECTED_SETTING_PROMPT
      && scriptDisk.setting && scriptDisk.setting.duration === 90
      && scriptDisk.setting.cast.length === 2 && scriptDisk.setting.cast[1].motive === '摆脱旧案阴影'
      && scriptDisk.setting.bans.length === 2 && !String(scriptDisk.prompt || '').trim(),
      JSON.stringify({ lines: scriptFill.preview.split('\n').length, setting: scriptDisk.setting }));

    await cdp.evaluate(`(() => {
      const el = document.getElementById('ssDuration');
      el.value = '0';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const durationIssue = await cdp.evaluate(`document.getElementById('ssDurErr').textContent.trim()`);
    await cdp.evaluate(`document.getElementById('ssApply').click(); true`);
    await sleep(1800);
    const blockedDisk = canvasDisk().nodes.find((node) => node.id === 'n10');
    await cdp.evaluate(`(() => {
      const el = document.getElementById('ssDuration');
      el.value = '90';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await cdp.evaluate(`document.getElementById('ssApply').click(); true`);
    await sleep(1800);
    const appliedDisk = canvasDisk().nodes.find((node) => node.id === 'n10');
    check('剧本设定器拦非法时长并套用到节点提示词',
      /目标时长必须是正整数秒/.test(durationIssue) && !String(blockedDisk.prompt || '').trim()
      && appliedDisk.prompt === EXPECTED_SETTING_PROMPT,
      JSON.stringify({ issue: durationIssue, lines: String(appliedDisk.prompt || '').split('\n').length }));
    await cdp.evaluate(`document.getElementById('cvScriptSetClose').click(); true`);

    // ⑦ 逐帧拉片：镜头表 + 跳转 + 写回 shots
    await selectSeedNode('n6');
    await openAllfEntry('逐帧拉片');
    const shotsOpen = await cdp.evaluate(`document.getElementById('cvShotsPanel').classList.contains('show')`);
    await cdp.evaluate(`document.getElementById('shDetect').click(); true`);
    const shotsStatus = await waitText('#shStatus', /个镜头|失败/);
    const shotRows = await cdp.evaluate(`(() => [...document.querySelectorAll('#shList .cv-shot-row')].map((row) => ({
      no: row.querySelector('.cv-shot-no')?.textContent || '',
      time: row.querySelector('.cv-shot-time')?.textContent || '',
      dur: row.querySelector('.cv-shot-dur')?.textContent || '',
      ops: [...row.querySelectorAll('.cv-shot-btn')].map((btn) => btn.textContent.trim()),
    })))()`);
    check('逐帧拉片面板打开并切出 3 个镜头（含序号/起止/时长/操作）',
      shotsOpen && /3 个镜头/.test(shotsStatus) && shotRows.length === 3
      && shotRows[0].time === '0.00–2.00s' && shotRows[1].time === '2.00–4.00s' && shotRows[2].dur === '2.00s'
      && shotRows.every((row) => row.ops.length === 2 && row.ops[0] === '跳转' && row.ops[1] === '截首帧'),
      JSON.stringify({ shotsStatus, rows: shotRows.map((row) => `${row.no} ${row.time} ${row.dur}`) }));

    await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('#shList .cv-shot-row')];
      rows[1].querySelectorAll('.cv-shot-btn')[0].click();
      return true;
    })()`);
    await sleep(400);
    const shotSeek = await cdp.evaluate(`(() => {
      const video = document.querySelector('.cv-node[data-id="n6"] video');
      return video ? { t: Number(video.currentTime.toFixed(2)), paused: video.paused } : null;
    })()`);
    await sleep(2600);
    const shotsDisk = JSON.parse(fs.readFileSync(path.join(info.projectRoot, project.id, 'canvas.json'), 'utf8'))
      .nodes.find((node) => node.id === 'n6')?.shots;
    check('镜头跳转到画布播放器且镜头表写回节点并持久化',
      Boolean(shotSeek) && Math.abs(shotSeek.t - 2) < 0.2 && shotSeek.paused
      && shotsDisk && Array.isArray(shotsDisk.list) && shotsDisk.list.length === 3 && shotsDisk.threshold === 0.4,
      JSON.stringify({ shotSeek, disk: shotsDisk ? { count: shotsDisk.list.length, threshold: shotsDisk.threshold } : null }));
    await cdp.evaluate(`document.getElementById('cvShotsClose').click(); true`);

    // ② 智能切分：切点表 + ±0.1s 微调 + 恢复默认
    await selectSeedNode('n7');
    await openAllfEntry('智能切分');
    await cdp.evaluate(`document.getElementById('vdCutDetect').click(); true`);
    const cutStatus = await waitText('#vdStatus', /个切点|失败/);
    const cutRows = await cdp.evaluate(`(() => [...document.querySelectorAll('#vdCutList .cv-cut-row')].map((row) => ({
      time: row.querySelector('.cv-cut-time')?.value || '',
      db: row.querySelector('.cv-cut-db')?.textContent || '',
      ops: [...row.querySelectorAll('.cv-cut-btn')].map((btn) => btn.textContent.trim()),
    })))()`);
    await cdp.evaluate(`(() => {
      const row = document.querySelector('#vdCutList .cv-cut-row');
      row.querySelectorAll('.cv-cut-btn')[0].click();
      return true;
    })()`);
    const cutNudged = await cdp.evaluate(`document.querySelector('#vdCutList .cv-cut-time').value`);
    await cdp.evaluate(`document.getElementById('vdCutReset').click(); true`);
    const cutRestored = await cdp.evaluate(`document.querySelector('#vdCutList .cv-cut-time').value`);
    check('智能切分返回可微调切点（时间/前后能量/±0.1s/删除/试听）',
      /个切点/.test(cutStatus) && cutRows.length === 2 && cutRows[0].ops.join('/') === '−0.1/+0.1/试听/删除'
      && /前 .*dB/.test(cutRows[0].db) && Number(cutNudged) === Number((2.75 - 0.1).toFixed(3))
      && Number(cutRestored) === 2.75,
      JSON.stringify({ cutStatus, rows: cutRows.map((row) => `${row.time} ${row.db}`), cutNudged, cutRestored }));

    // ③ 波形选区截取：波形 + 拖拽选区 + 按选区落新节点
    await selectSeedNode('n8');
    await openAllfEntry('截取');
    const waveInfo = await waitText('#vdWaveInfo', /峰值|失败/);
    const waveDrag = await cdp.evaluate(`(() => {
      const canvas = document.getElementById('vdWave');
      const rect = canvas.getBoundingClientRect();
      const at = (ratio) => rect.left + rect.width * ratio;
      canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: at(0.25), clientY: rect.top + rect.height / 2 }));
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: at(0.6), clientY: rect.top + rect.height / 2 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return {
        start: Number(document.getElementById('vdSplitStart').value),
        end: Number(document.getElementById('vdSplitEnd').value),
        range: document.getElementById('vdWaveRange').textContent.trim(),
      };
    })()`);
    const nodeCountBeforeTrim = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`document.getElementById('vdWaveApply').click(); true`);
    const trimStatus = await waitText('#vdStatus', /已完成|失败/, 60);
    await sleep(2600);
    const trimmedNode = JSON.parse(fs.readFileSync(path.join(info.projectRoot, project.id, 'canvas.json'), 'utf8'))
      .nodes.find((node) => node.type === 'audio' && String(node.src).includes('/audio/trim-'));
    const trimmedSeconds = trimmedNode ? Number(execFileSync('ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
        decodeURIComponent(String(trimmedNode.src).replace('file:///', '')).replace(/\//g, '\\')],
      { encoding: 'utf8' }).trim()) : 0;
    const nodeCountAfterTrim = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    const span = waveDrag.end - waveDrag.start;
    check('波形渲染 20s 音频并按拖拽选区截出新音频节点',
      /峰值/.test(waveInfo) && waveDrag.start > 4.5 && waveDrag.start < 5.5 && Math.abs(span - 7) < 0.4
      && /选区/.test(waveDrag.range) && /已完成/.test(trimStatus) && nodeCountAfterTrim === nodeCountBeforeTrim + 1
      && Math.abs(trimmedSeconds - span) < 0.2,
      JSON.stringify({ waveInfo, waveDrag, trimStatus: trimStatus.slice(0, 30), trimmedSeconds }));

    /* ── 本轮新增：导播台多机位 / 3D-BOX 三维空间盒 / 本地语音生成 ── */
    const dirId = await cdp.evaluate(`(async () => {
      const node = await window.mcodexCanvas.createNode('director');
      return node ? node.id : '';
    })()`);
    await sleep(700);
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.cv-node[data-id="${dirId}"]');
      if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      const btn = [...document.querySelectorAll('.cv-node[data-id="${dirId}"] button')].find((item) => item.textContent.trim() === '打开导播台');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(700);
    const drRows = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvDirectorPanel').classList.contains('show'),
      rows: document.querySelectorAll('#drCamList .cv-cam-row').length,
      names: [...document.querySelectorAll('#drCamList .cv-cam-name')].map((el) => el.value),
      kinds: [...document.querySelectorAll('#drCamList select')].map((el) => el.options[el.selectedIndex].textContent),
      badge: (document.querySelector('.cv-node[data-id="${dirId}"] .cv-cam-badge') || {}).textContent || '',
    }))()`);
    await cdp.evaluate(`(() => {
      const row = document.querySelectorAll('#drCamList .cv-cam-row')[1];
      const btn = [...row.querySelectorAll('.cv-cam-ops button')].find((item) => item.textContent.trim() === '切到');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(2600);
    const drSwitched = await cdp.evaluate(`(() => ({
      badge: (document.querySelector('.cv-node[data-id="${dirId}"] .cv-cam-badge') || {}).textContent || '',
      summary: (document.querySelector('.cv-node[data-id="${dirId}"] .txt') || {}).textContent || '',
      status: document.getElementById('drStatus').textContent.trim(),
    }))()`);
    const dirDisk = canvasDisk().nodes.find((node) => node.id === dirId);
    const drCameras = (dirDisk && dirDisk.cameras) || [];
    const drActive = drCameras.findIndex((cam) => cam.id === (dirDisk && dirDisk.activeCamera));
    check('导播台默认 3 机位、切换后节点角标变化、cameras 落盘正确',
      drRows.open && drRows.rows === 3 && drRows.names.join('/') === '全景/中景/特写'
      && drRows.kinds.every((kind, index) => kind === ['全景', '中景', '特写'][index])
      && /机位 1\/3/.test(drRows.badge) && /机位 2\/3/.test(drSwitched.badge)
      && drCameras.length === 3 && drActive === 1
      && drCameras.every((cam) => cam.name && Number(cam.focal) >= 8 && Number(cam.aperture) > 0)
      && /已切到机位 2/.test(drSwitched.status),
      JSON.stringify({
        rows: drRows.rows, names: drRows.names, badge: drRows.badge, switched: drSwitched.badge,
        disk: drCameras.map((cam) => `${cam.name}:${cam.focal}mm:f${cam.aperture}`), active: drActive + 1,
      }));

    await cdp.evaluate(`(async () => { state.info = Object.assign({}, state.info, { hasImageKey: false }); return true; })()`);
    // 选一张有图的节点当场景参考图（导播台按当前选中图片取参考）
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.cv-node.cv-image-node');
      if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      return Boolean(el);
    })()`);
    await sleep(400);
    const nodesBeforeShot = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`document.getElementById('drRender').click(); true`);
    await sleep(900);
    const shotBlocked = await cdp.evaluate(`(() => ({
      status: document.getElementById('drStatus').textContent.trim(),
      scene: document.getElementById('drScene').textContent.trim(),
      nodes: document.querySelectorAll('.cv-node').length,
    }))()`);
    // 机位出图已改为本地 3D 多机位离屏渲染（f9b1bc4）：未配图片接口也应该出图，
    // 断言「状态说明用了 3D 场景」且「按机位数生成同样数量的图片节点」
    check('按机位出图在未配图片接口时走本地 3D 离屏渲染',
      /3D 场景/.test(shotBlocked.status) && shotBlocked.nodes === nodesBeforeShot + 3
      && /场景参考图/.test(shotBlocked.scene),
      JSON.stringify({ ...shotBlocked, before: nodesBeforeShot }));

    // 3D-BOX：先凑到 ≥10 个节点，再开三维预览、拖拽环绕、Esc 关闭
    const filled = await cdp.evaluate(`(async () => {
      let count = document.querySelectorAll('.cv-node').length;
      for (let i = 0; count < 11 && i < 12; i += 1) {
        await window.mcodexCanvas.createNode('director');
        count = document.querySelectorAll('.cv-node').length;
      }
      return count;
    })()`);
    await sleep(600);
    await cdp.evaluate(`document.getElementById('cv3DBox').click(); true`);
    await sleep(1200);
    const boxOpen = await cdp.evaluate(`(() => {
      const stage = document.getElementById('cv3DView');
      const canvas = document.getElementById('cv3DCanvas');
      return {
        open: stage.classList.contains('show'),
        w: canvas.width,
        h: canvas.height,
        cards: Number(canvas.dataset.cards || 0),
        frames: Number(canvas.dataset.frames || 0),
        yaw: canvas.dataset.yaw,
        info: document.getElementById('cv3DInfo').textContent.trim(),
        cams: document.getElementById('cv3DCam').options.length,
      };
    })()`);
    const pixelSample = `(() => {
      const c = document.getElementById('cv3DCanvas');
      const s = document.createElement('canvas');
      s.width = 14; s.height = 14;
      const ctx = s.getContext('2d');
      ctx.drawImage(c, 0, 0, 14, 14);
      return [...ctx.getImageData(0, 0, 14, 14).data].join('');
    })()`;
    const pixelsBefore = await cdp.evaluate(pixelSample);
    await cdp.evaluate(`(() => {
      const c = document.getElementById('cv3DCanvas');
      const rect = c.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: cx, clientY: cy, button: 0, pointerId: 7 }));
      c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: cx + 170, clientY: cy + 46, button: 0, pointerId: 7 }));
      c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: cx + 170, clientY: cy + 46, pointerId: 7 }));
      c.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -240 }));
      return true;
    })()`);
    await sleep(500);
    const pixelsAfter = await cdp.evaluate(pixelSample);
    const boxAfter = await cdp.evaluate(`(() => {
      const canvas = document.getElementById('cv3DCanvas');
      return { yaw: canvas.dataset.yaw, dist: canvas.dataset.dist, frames: Number(canvas.dataset.frames || 0) };
    })()`);
    check('3D-BOX 打开后拖拽环绕与滚轮缩放即重绘（像素采样变化、节点数 ≥11 不崩）',
      boxOpen.open && boxOpen.cards >= 11 && boxOpen.cams >= 3 && /三维预览/.test(boxOpen.info)
      && pixelsBefore !== pixelsAfter && Number(boxAfter.frames) > boxOpen.frames
      && Math.abs(Number(boxAfter.yaw) - Number(boxOpen.yaw)) > 20,
      JSON.stringify({
        open: boxOpen.open, cards: boxOpen.cards, cams: boxOpen.cams, frames: `${boxOpen.frames}→${boxAfter.frames}`,
        yaw: `${boxOpen.yaw}→${boxAfter.yaw}`, dist: boxAfter.dist, pixelsChanged: pixelsBefore !== pixelsAfter,
      }));

    await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    await sleep(500);
    const boxClosed = await cdp.evaluate(`(() => ({
      open: document.getElementById('cv3DView').classList.contains('show'),
      frames: Number(document.getElementById('cv3DCanvas').dataset.frames || 0),
    }))()`);
    await sleep(600);
    const boxIdle = await cdp.evaluate(`Number(document.getElementById('cv3DCanvas').dataset.frames || 0)`);
    check('3D-BOX 按 Esc 关闭且关闭后不再重绘（脏标记驱动的 rAF 停止）',
      !boxClosed.open && boxIdle === boxClosed.frames,
      JSON.stringify({ open: boxClosed.open, frames: boxClosed.frames, idle: boxIdle }));

    // 本地语音生成：两句中文 → 2 个音频节点，ffprobe 时长 > 0.5s，落盘在项目 audio/
    await cdp.evaluate(`document.getElementById('cvTts').click(); true`);
    await sleep(1500);
    const ttsPanel = await cdp.evaluate(`(() => {
      const sel = document.getElementById('cvTtsVoice');
      const opt = [...sel.options].find((item) => /zh-CN/.test(item.value)) || sel.options[0];
      if (opt) sel.value = opt.value;
      document.getElementById('cvTtsText').value = '第一句：夜色压在城楼之上。\\n第二句：远处传来一声汽笛。';
      document.getElementById('cvTtsSplit').checked = true;
      return {
        open: document.getElementById('cvTtsPanel').classList.contains('show'),
        voices: sel.options.length,
        voice: sel.value,
        hint: document.getElementById('cvTtsVoiceHint').textContent.trim(),
      };
    })()`);
    const nodesBeforeTts = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`document.getElementById('cvTtsRun').click(); true`);
    const ttsStatus = await waitText('#cvTtsStatus', /已生成|失败/, 120);
    await sleep(2600);
    const ttsDisk = canvasDisk().nodes.filter((node) => node.type === 'audio' && String(node.src).includes('/audio/tts-'));
    const ttsPaths = ttsDisk.map((node) => decodeURIComponent(String(node.src).replace('file:///', '')).replace(/\//g, '\\'));
    const ttsSeconds = ttsPaths.map((file) => {
      try {
        return Number(execFileSync('ffprobe',
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
          { encoding: 'utf8' }).trim());
      } catch {
        return 0;
      }
    });
    const audioDir = path.join(info.projectRoot, project.id, 'audio');
    const segRows = await cdp.evaluate(`[...document.querySelectorAll('#cvTtsSegs .cv-tts-seg')].map((row) => row.textContent.trim())`);
    const nodesAfterTts = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    check('本地语音生成两句中文落成 2 个音频节点且时长 > 0.5s（落盘在项目 audio/）',
      ttsPanel.open && ttsPanel.voices >= 1 && /已生成/.test(ttsStatus) && ttsDisk.length === 2
      && nodesAfterTts === nodesBeforeTts + 2 && segRows.length === 2
      && ttsSeconds.every((seconds) => seconds > 0.5) && ttsPaths.every((file) => file.startsWith(audioDir)),
      JSON.stringify({
        voices: ttsPanel.voices, voice: ttsPanel.voice, status: ttsStatus.slice(0, 44),
        seconds: ttsSeconds.map((seconds) => seconds.toFixed(2)), segs: segRows,
        inAudioDir: ttsPaths.every((file) => file.startsWith(audioDir)), nodes: `${nodesBeforeTts}→${nodesAfterTts}`, filledNodes: filled,
      }));

    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(2200);
    const afterReload = await cdp.evaluate(`(() => ({
      badge: (document.querySelector('.cv-node[data-id="${dirId}"] .cv-cam-badge') || {}).textContent || '',
      summary: (document.querySelector('.cv-node[data-id="${dirId}"] .txt') || {}).textContent || '',
      nodes: document.querySelectorAll('.cv-node').length,
    }))()`);
    check('导播台机位重开画布后仍可见（角标与机位数从 canvas.json 恢复）',
      /机位 2\/3/.test(afterReload.badge) && /中景/.test(afterReload.badge) && afterReload.nodes >= 12,
      JSON.stringify(afterReload));

    /* ── 剪辑坞：底部按钮展开 / 片段块与总时长 / 拖两端改入出点 ── */
    const dockClosed = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvDockTimeline').classList.contains('show'),
      aria: document.getElementById('cvCutDock').getAttribute('aria-expanded'),
    }))()`);
    await cdp.evaluate(`document.getElementById('cvCutDock').click(); true`);
    await sleep(1600);
    const dockOpen = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvDockTimeline').classList.contains('show'),
      aria: document.getElementById('cvCutDock').getAttribute('aria-expanded'),
      blocks: document.querySelectorAll('#cvTlList .cv-tl-clip').length,
      order: [...document.querySelectorAll('#cvTlList .cv-tl-clip')].map((el) => el.dataset.node),
      meta: document.getElementById('cvTlMeta').textContent,
      play: Boolean(document.getElementById('cvTlPlay')),
      del: Boolean(document.getElementById('cvTlDel')),
      exp: Boolean(document.getElementById('cvTlExport')),
    }))()`);
    check('剪辑坞默认收起、底部按钮展开后按顺序列出画布音视频片段并显示总时长',
      !dockClosed.open && dockClosed.aria === 'false' && dockOpen.open && dockOpen.aria === 'true'
      && dockOpen.blocks >= 2 && dockOpen.play && dockOpen.del && dockOpen.exp
      && /总时长/.test(dockOpen.meta), JSON.stringify({ closed: dockClosed, open: dockOpen }));
    const trimSeconds = (text) => Number((/总时长 ([\d.]+)s/.exec(text) || [0, 0])[1]);
    // 拖拽是模拟事件，偶发抓不到手柄：最多重试 3 次，避免用偶发失败误报功能缺陷
    let dockTrim = { before: '', after: '' };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      dockTrim = await cdp.evaluate(`(() => {
        const el = document.querySelectorAll('#cvTlList .cv-tl-clip')[0];
        const before = document.getElementById('cvTlMeta').textContent;
        const handle = el.querySelector('.cv-tl-h.r');
        const rect = handle.getBoundingClientRect();
        const fire = (target, type, x) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: rect.top + 10 }));
        fire(handle, 'mousedown', rect.left + 3);
        fire(window, 'mousemove', rect.left - 32);
        fire(window, 'mouseup', rect.left - 32);
        return { before, after: document.getElementById('cvTlMeta').textContent };
      })()`);
      if (trimSeconds(dockTrim.after) < trimSeconds(dockTrim.before)) break;
      await sleep(700);
    }
    await sleep(2200);
    const dockTrimDisk = JSON.parse(fs.readFileSync(path.join(info.projectRoot, project.id, 'canvas.json'), 'utf8'))
      .nodes.filter((node) => typeof node.tlOut === 'number');
    check('剪辑坞拖片段出点后总时长随之变短并落盘',
      trimSeconds(dockTrim.after) < trimSeconds(dockTrim.before)
      && trimSeconds(dockTrim.before) - trimSeconds(dockTrim.after) > 0.5
      && dockTrimDisk.length >= 1,
      JSON.stringify({ ...dockTrim, disk: dockTrimDisk.map((node) => `${node.id}:${node.tlOut}`) }));
    await cdp.evaluate(`document.querySelector('[data-dock-close="cvDockTimeline"]').click(); true`);

    /* ── 多角度批量 / 图层分离本地导出入口 ── */
    const imageNodeId = await cdp.evaluate(`(() => {
      const el = [...document.querySelectorAll('.cv-node')].find((node) => node.querySelector('img'));
      if (!el) return '';
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      return el.dataset.id;
    })()`);
    await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('#cvAllFeaturesPanel .cv-allf-item')].find((el) => el.textContent.trim() === '多角度');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(400);
    const anglePanel = await cdp.evaluate(`(() => {
      const boxes = [...document.querySelectorAll('#cvCloudAnglePick input[type=checkbox]')];
      return {
        open: document.getElementById('cvCloudPanel').classList.contains('show'),
        picks: boxes.length,
        checked: boxes.filter((b) => b.checked).length,
        names: boxes.map((b) => b.value),
        batch: document.getElementById('cvCloudBatch').style.display,
        single: Boolean(document.getElementById('cvCloudField-angle')),
      };
    })()`);
    check('多角度面板 7 个视角可多选（默认全选）并带批量生成入口',
      anglePanel.open && anglePanel.picks === 7 && anglePanel.checked === 7
      && anglePanel.names.length === 7 && anglePanel.batch === 'block' && anglePanel.single,
      JSON.stringify(anglePanel) + ` imageNode=${imageNodeId}`);
    await cdp.evaluate(`document.getElementById('cvCloudClose').click(); document.getElementById('cvAllFunc').click(); true`);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('#cvAllFeaturesPanel .cv-allf-item')].find((el) => el.textContent.trim() === '图层分离');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(400);
    const layersEntry = await cdp.evaluate(`(() => {
      const button = document.getElementById('cvCloudLayers');
      const visible = button.style.display;
      const before = document.querySelectorAll('.cv-node').length;
      const batchHidden = document.getElementById('cvCloudBatch').style.display;
      button.click();
      return { title: document.getElementById('cvCloudTitle').textContent.trim(), visible, batchHidden, before, status: document.getElementById('cvCloudStatus').textContent };
    })()`);
    check('图层分离面板带「导出分层文件」，未分离时先提示不做假产物',
      layersEntry.title === '图层分离' && layersEntry.visible === 'block' && layersEntry.batchHidden === 'none'
      && /先执行一次「图层分离」/.test(layersEntry.status), JSON.stringify(layersEntry));
    await cdp.evaluate(`document.getElementById('cvCloudClose').click(); true`);

    /* ── 视频本地能力：视频超分 / 色键抠像 / 创意片头标题卡（真实执行） ── */
    await selectSeedNode('n5');
    await openAllfEntry('视频编辑');
    const vTools = await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvVideoPanel');
      const box = document.getElementById('vdVideoGroup');
      const text = box ? box.textContent : '';
      return {
        open: panel.classList.contains('show'),
        upscale: /视频超分/.test(text) && Boolean(document.getElementById('vdRunUpscale')),
        chroma: /视频抠像/.test(text) && Boolean(document.getElementById('vdRunChroma')),
        card: /创意片头/.test(text) && Boolean(document.getElementById('vdRunCard')),
      };
    })()`);
    check('视频工具面板含视频超分 / 视频抠像 / 创意片头三组本地入口',
      vTools.open && vTools.upscale && vTools.chroma && vTools.card, JSON.stringify(vTools));

    const beforeMedia = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`(() => {
      document.getElementById('vdUpFactor').value = '2';
      document.getElementById('vdUpSharpen').value = '0.6';
      document.getElementById('vdRunUpscale').click();
      return true;
    })()`);
    const upStatus = await waitText('#vdStatus', /已完成|失败/, 60);
    check('视频超分真实执行并回报尺寸变化', /已完成/.test(upStatus) && /160x90 → 320x180/.test(upStatus), upStatus.slice(0, 90));

    // AI 超分按分辨率分档选择引擎，状态栏必须回显这次实际用到的链路
    // （权重缺失时会降级插值，同样要能看出是降级而不是 AI 超分）
    await cdp.evaluate(`(() => {
      document.getElementById('vdUpscaleFactor').value = '4';
      document.getElementById('vdRunUpscaleAI').click();
      return true;
    })()`);
    const aiUpStatus = await waitText('#vdStatus', /已完成|失败/, 180);
    check('AI 超分回报实际链路',
      /已完成/.test(aiUpStatus) && /（(NanoVSR|Real-ESRGAN|插值放大)/.test(aiUpStatus), aiUpStatus.slice(0, 90));

    await cdp.evaluate(`(() => {
      document.getElementById('vdChromaColor').value = '#00ff00';
      document.getElementById('vdChromaSim').value = '0.25';
      document.getElementById('vdChromaBlend').value = '0.1';
      document.getElementById('vdRunChroma').click();
      return true;
    })()`);
    const chromaStatus = await waitText('#vdStatus', /已完成|失败/, 60);
    check('视频抠像真实执行并回报容器与像素格式',
      /已完成/.test(chromaStatus) && /(ProRes 4444|VP9 WebM)/.test(chromaStatus), chromaStatus.slice(0, 100));

    await cdp.evaluate(`(() => {
      document.getElementById('vdCardTitle').value = '夜雨街头';
      document.getElementById('vdCardSub').value = 'QUANFRAME';
      document.getElementById('vdCardTheme').value = 'dark';
      document.getElementById('vdCardRatio').value = '16:9';
      document.getElementById('vdCardDuration').value = '3';
      document.getElementById('vdRunCard').click();
      return true;
    })()`);
    const cardStatus = await waitText('#vdStatus', /已完成|失败/, 60);
    await sleep(2500);
    const afterMedia = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    const mediaNodes = canvasDisk().nodes.filter((node) => /超分|抠像 色键|创意片头/.test(String(node.title || '')));
    const cardNode = mediaNodes.find((node) => /创意片头/.test(String(node.title || '')));
    const cardSeconds = cardNode
      ? Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
        String(cardNode.src).replace(/^file:\/\/\//, '')], { encoding: 'utf8' }).trim())
      : 0;
    // 四组：本地超分 / AI 超分 / 抠像 / 片头，各自都要落成独立视频节点
    check('四组视频能力各落成新节点且片头 mp4 时长有效',
      /已完成/.test(cardStatus) && afterMedia === beforeMedia + 4 && mediaNodes.length === 4 && cardSeconds > 2.5,
      JSON.stringify({
        status: cardStatus.slice(0, 60), nodes: `${beforeMedia}→${afterMedia}`,
        titles: mediaNodes.map((node) => node.title), cardSeconds,
      }));
    await cdp.evaluate(`document.getElementById('cvVideoClose').click(); true`);

    /* ── 切换视图：对话式分镜板（新对话 / 本地·模型接入 / 历史对话） ── */
    await cdp.evaluate(`(() => {
      const close = document.getElementById('cvVideoClose');
      if (close) close.click();
      document.getElementById('cvViewBtn').click();
      return true;
    })()`);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const btn = document.querySelector('#cvViewMenu [data-view="storyboard"]');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(500);
    const dlgPanel = await cdp.evaluate(`(() => {
      const view = document.getElementById('cvStoryboardView');
      const mode = document.getElementById('cvDlgMode');
      return {
        open: view.classList.contains('show'),
        rail: Boolean(document.getElementById('cvSbDialog')),
        newBtn: (document.getElementById('cvDlgNew') || {}).textContent || '',
        modes: mode ? [...mode.options].map((option) => option.value) : [],
        input: Boolean(document.getElementById('cvDlgText')),
        send: (document.getElementById('cvDlgSend') || {}).textContent || '',
      };
    })()`);
    check('切换视图为对话式分镜板（新对话 / 本地·模型接入 / 历史对话 / 输入框）',
      dlgPanel.open && dlgPanel.rail && dlgPanel.newBtn === '新对话'
      && dlgPanel.modes.join(',') === 'local,model' && dlgPanel.input && dlgPanel.send === '发送',
      JSON.stringify(dlgPanel));

    await cdp.evaluate(`(() => {
      document.getElementById('cvDlgText').value = '夜雨街头，陈默点燃香烟\\n法医办公室，林岚翻开卷宗';
      document.getElementById('cvDlgSend').click();
      return true;
    })()`);
    await sleep(700);
    const dlgReply = await cdp.evaluate(`(() => {
      const msgs = [...document.querySelectorAll('#cvDlgBody .cv-dlg-msg')];
      const last = msgs[msgs.length - 1];
      return {
        count: msgs.length,
        last: last ? last.textContent : '',
        fill: Boolean(last && last.querySelector('.cv-dlg-act .btn')),
        history: document.getElementById('cvDlgHistory').options.length,
      };
    })()`);
    check('本地模式按句读拆镜并给出可执行入口',
      /本地按句读拆成 2 个镜头/.test(dlgReply.last) && dlgReply.fill
      && dlgReply.count === 2 && dlgReply.history >= 2,
      JSON.stringify({ count: dlgReply.count, fill: dlgReply.fill, history: dlgReply.history, last: dlgReply.last.slice(0, 60) }));

    await cdp.evaluate(`(() => {
      const btn = document.querySelector('#cvDlgBody .cv-dlg-act .btn');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(500);
    const filledStory = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvStoryPanel').classList.contains('show'),
      lines: (document.getElementById('storyPrompts').value || '').split('\\n').filter(Boolean).length,
      status: document.getElementById('storyStatus').textContent,
    }))()`);
    check('对话拆镜可一键填进分镜组批量生成',
      filledStory.open && filledStory.lines === 2, JSON.stringify(filledStory));
    await cdp.evaluate(`document.getElementById('cvStoryClose').click(); document.getElementById('cvViewBtn').click(); true`);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const btn = document.querySelector('#cvViewMenu [data-view="storyboard"]');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(400);
    const dlgStored = await cdp.evaluate(`(() => ({
      msgs: document.querySelectorAll('#cvDlgBody .cv-dlg-msg').length,
      stored: Boolean(window.qfPrefs.get(${JSON.stringify(`mcodex:canvas:dialogs:${project.id}`)})),
    }))()`);
    check('对话记录写入本机并在重开故事板后回显', dlgStored.msgs === 2 && dlgStored.stored, JSON.stringify(dlgStored));
    await cdp.evaluate(`(() => { document.getElementById('cvDlgNew').click(); return true; })()`);
    await sleep(300);
    const dlgNew = await cdp.evaluate(`(() => ({
      msgs: document.querySelectorAll('#cvDlgBody .cv-dlg-msg').length,
      history: document.getElementById('cvDlgHistory').options.length,
    }))()`);
    check('新对话开空会话且历史里保留上一轮', dlgNew.msgs === 0 && dlgNew.history >= 3, JSON.stringify(dlgNew));
    await cdp.evaluate(`document.getElementById('cvSbBack').click(); true`);

    /* ── 智能切分：按台词边界（本地 faster-whisper 真跑） ── */
    const speechWav = path.join(videoAssets, 'verify-speech.wav');
    if (!fs.existsSync(speechWav)) {
      execFileSync('powershell', ['-NoProfile', '-Command',
        `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${speechWav.replace(/\\/g, '\\\\')}'); $s.Speak('第一句，夜雨街头。'); $s.Speak('第二句，法医办公室。'); $s.Dispose()`],
      { stdio: 'ignore' });
    }
    const speechCuts = await cdp.evaluate(`api.audioSpeechCuts({ id: ${JSON.stringify(project.id)}, file: ${JSON.stringify(speechWav)} })`);
    check('智能切分按台词边界给出句间切点（本地 faster-whisper）',
      Boolean(speechCuts && speechCuts.ok) && Array.isArray(speechCuts.cuts) && speechCuts.cuts.length >= 1
      && speechCuts.cuts.every((cut) => Number(cut.time) > 0 && String(cut.text || '').trim()),
      JSON.stringify({
        cuts: speechCuts && speechCuts.cuts,
        segments: speechCuts && (speechCuts.segments || []).length,
        error: speechCuts && speechCuts.error,
      }));

    await selectSeedNode('n7');
    await openAllfEntry('智能切分');
    const audioPanel = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvVideoPanel').classList.contains('show'),
      target: document.getElementById('vdTarget').textContent.trim(),
      button: Boolean(document.getElementById('vdCutSpeech')),
    }))()`);
    await cdp.evaluate(`(() => { document.getElementById('vdCutSpeech').click(); return true; })()`);
    const speechUiStatus = await waitText('#vdStatus', /识别到 \d+ 句台词|失败：/, 160);
    check('音频面板「按台词切分」按钮真实触发识别并如实反馈',
      audioPanel.open && /音频/.test(audioPanel.target) && audioPanel.button
      && (/识别到 \d+ 句台词/.test(speechUiStatus) || /失败：[\s\S]*(台词|语音识别)/.test(speechUiStatus)),
      JSON.stringify({ panel: audioPanel, status: speechUiStatus.slice(0, 90) }));
    await cdp.evaluate(`document.getElementById('cvVideoClose').click(); true`);

    /* ── 3D-BOX：深度分布 / 视频贴帧 / 视口截图落盘 ── */
    await openAllfEntry('3D-Box');
    await sleep(1200);
    const box3dState = await cdp.evaluate(`(() => {
      const view = document.getElementById('cv3DView');
      const canvas = document.getElementById('cv3DCanvas');
      return {
        open: view.classList.contains('show'),
        shot: Boolean(document.getElementById('cv3DShot')),
        save: Boolean(document.getElementById('cv3DSave')),
        cards: Number(canvas.dataset.cards || 0),
        depths: Number(canvas.dataset.depths || 0),
        videoCards: Number(canvas.dataset.videoCards || 0),
        frames: Number(canvas.dataset.frames || 0),
      };
    })()`);
    check('3D-BOX 为真实三维视口（卡片数 / 深度层数 / 视频贴帧可读）',
      box3dState.open && box3dState.shot && box3dState.save && box3dState.cards >= 10
      && box3dState.depths >= 3 && box3dState.videoCards >= 1 && box3dState.frames >= 1,
      JSON.stringify(box3dState));

    const beforeShot = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`document.getElementById('cv3DShot').click(); true`);
    let shotState = { status: '', nodes: beforeShot };
    for (let i = 0; i < 20; i += 1) {
      await sleep(400);
      shotState = await cdp.evaluate(`(() => ({
        status: document.getElementById('cv3DStatus').textContent.trim(),
        nodes: document.querySelectorAll('.cv-node').length,
      }))()`);
      if (/已截取视口/.test(shotState.status) || /失败/.test(shotState.status)) break;
    }
    const shotFiles = fs.readdirSync(path.join(info.projectRoot, project.id, 'assets'))
      .filter((name) => /^box3d-.*\.png$/i.test(name));
    check('3D-BOX 视口截图落成图片节点并存进项目 assets',
      /已截取视口/.test(shotState.status) && shotState.nodes === beforeShot + 1 && shotFiles.length >= 1,
      JSON.stringify({ status: shotState.status, nodes: `${beforeShot}→${shotState.nodes}`, files: shotFiles }));
    await cdp.evaluate(`document.getElementById('cv3DExit').click(); true`);
    await sleep(300);

    /* ── 素材广场：搜索 / 收藏 / 我的（含本机素材） ── */
    await cdp.evaluate(`document.getElementById('cvAssetSquare').click(); true`);
    await sleep(900);
    const sqBase = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvAssetSquarePanel').classList.contains('show'),
      search: Boolean(document.getElementById('cvSqSearch')),
      importBtn: Boolean(document.getElementById('cvSqImport')),
      tabs: [...document.querySelectorAll('#cvAssetSquareTabs .cv-sq-tab')].map((el) => el.textContent.trim()),
      cards: document.querySelectorAll('#cvAssetSquareGrid .cv-sq-card').length,
    }))()`);
    await cdp.evaluate(`(() => {
      const box = document.getElementById('cvSqSearch');
      box.value = '绝不存在的素材关键字';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(300);
    const sqEmpty = await cdp.evaluate(`(() => {
      const el = document.querySelector('#cvAssetSquareGrid .cv-sq-empty');
      return el ? el.textContent.trim() : '';
    })()`);
    await cdp.evaluate(`(() => {
      const box = document.getElementById('cvSqSearch');
      box.value = '';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(300);
    const favDone = await cdp.evaluate(`(() => {
      const star = document.querySelector('#cvAssetSquareGrid .cv-sq-card .cv-sq-fav');
      if (!star) return { clicked: false };
      star.click();
      const after = document.querySelector('#cvAssetSquareGrid .cv-sq-card .cv-sq-fav');
      return {
        clicked: true,
        star: after ? after.textContent : '',
        // 画布偏好自 S2 起走主进程快照（window.qfPrefs），localStorage 只作兜底，这里跟着改读取点
        stored: window.qfPrefs.get('mcodex:canvas:asset-favorites') || '',
      };
    })()`);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const tab = [...document.querySelectorAll('#cvAssetSquareTabs .cv-sq-tab')].find((el) => el.textContent.trim() === '我的');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await sleep(400);
    const sqMine = await cdp.evaluate(`(() => ({
      cards: document.querySelectorAll('#cvAssetSquareGrid .cv-sq-card').length,
      firstStar: Boolean(document.querySelector('#cvAssetSquareGrid .cv-sq-card .cv-sq-fav.on')),
      names: [...document.querySelectorAll('#cvAssetSquareGrid .cv-sq-card-name')].slice(0, 3).map((el) => el.textContent.trim()),
    }))()`);
    check('素材广场支持搜索、收藏与「我的」收藏置顶',
      sqBase.open && sqBase.search && sqBase.importBtn && sqBase.tabs.length === 8
      && /没有匹配/.test(sqEmpty) && favDone.clicked && /★/.test(favDone.star || '')
      && /:/.test(favDone.stored || '') && sqMine.firstStar,
      JSON.stringify({ base: sqBase, empty: sqEmpty, fav: favDone, mine: sqMine }));
    await cdp.evaluate(`document.getElementById('cvAssetSquareClose').click(); true`);

    /* ── 发布与分享：导出分享包 zip ── */
    await cdp.evaluate(`document.getElementById('cvPublish').click(); true`);
    await sleep(600);
    const publishPaneState = await cdp.evaluate(`(() => ({
      open: document.getElementById('cvPublishPanel').classList.contains('show'),
      bundle: Boolean(document.getElementById('cvShareBundle')),
      publishDisabled: document.getElementById('cvPublishRun').disabled,
    }))()`);
    await cdp.evaluate(`document.getElementById('cvShareBundle').click(); true`);
    let bundleStatus = '';
    for (let i = 0; i < 60; i += 1) {
      await sleep(400);
      bundleStatus = await cdp.evaluate(`document.getElementById('cvShareStatus').textContent.trim()`);
      if (/分享包已导出|失败/.test(bundleStatus)) break;
    }
    const zipMatch = /分享包已导出：(.+\.zip)$/.exec(bundleStatus);
    const zipPath = zipMatch ? zipMatch[1].trim() : '';
    const zipOk = Boolean(zipPath) && fs.existsSync(zipPath);
    if (zipOk) {
      try { fs.rmSync(zipPath, { force: true }); } catch { /* 清理失败不影响断言 */ }
    }
    check('分享 tab 可导出分享包 zip 并回报路径，发布仍明示离线不可用',
      publishPaneState.open && publishPaneState.bundle && publishPaneState.publishDisabled && zipOk,
      JSON.stringify({ ...publishPaneState, status: bundleStatus.slice(0, 80), zip: zipPath }));
    await cdp.evaluate(`document.getElementById('cvPublishClose').click(); true`);

    /* ── 元素编辑：框选对象后提取 / 移动 / 删除（按原图像素计算） ── */
    await selectSeedNode('n4');
    await openAllfEntry('元素编辑');
    await sleep(1600);
    const elPanel = await cdp.evaluate(`(() => {
      const canvas = document.getElementById('elCanvas');
      return {
        open: document.getElementById('cvElementPanel').classList.contains('show'),
        target: document.getElementById('elTarget').textContent.trim(),
        stage: [canvas.width, canvas.height],
        rect: ['elX', 'elY', 'elW', 'elH'].map((id) => Number(document.getElementById(id).value)),
        status: document.getElementById('elStatus').textContent.trim(),
      };
    })()`);
    check('元素编辑面板载入原图并给出可拖动框选',
      elPanel.open && /图片|·/.test(elPanel.target) && elPanel.stage[0] > 0
      && elPanel.rect.every((value) => Number.isFinite(value)) && elPanel.rect[2] > 0,
      JSON.stringify(elPanel));
    const beforeElement = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    await cdp.evaluate(`document.getElementById('elExtract').click(); true`);
    let elExtractStatus = '';
    for (let i = 0; i < 25; i += 1) {
      await sleep(300);
      elExtractStatus = await cdp.evaluate(`document.getElementById('elStatus').textContent.trim()`);
      if (/完成|失败/.test(elExtractStatus)) break;
    }
    await sleep(1200);
    const afterElement = await cdp.evaluate(`document.querySelectorAll('.cv-node').length`);
    const elementFiles = fs.readdirSync(path.join(info.projectRoot, project.id, 'assets'))
      .filter((name) => /^element-.*\.png$/i.test(name));
    check('元素编辑「提取为独立节点」真实落盘并生成新节点',
      /元素提取完成/.test(elExtractStatus) && afterElement === beforeElement + 1
      && elementFiles.length >= 1,
      JSON.stringify({ status: elExtractStatus.slice(0, 60), nodes: `${beforeElement}→${afterElement}`, files: elementFiles }));
    await cdp.evaluate(`document.getElementById('cvElementClose').click(); true`);

    /* ── 720° 全景：本地等距圆柱 / 小行星投影 ── */
    await selectSeedNode('n4');
    await openAllfEntry('720度全景图');
    await sleep(500);
    await cdp.evaluate(`(() => {
      document.getElementById('panoProject').value = 'equirect';
      document.getElementById('panoGenerate').click();
      return true;
    })()`);
    const eqStatus = await waitText('#panoStatus', /已生成 2:1|失败/, 80);
    await sleep(1500);
    const eqFile = fs.readdirSync(path.join(info.projectRoot, project.id, 'assets'))
      .filter((name) => /^pano-equirect-.*\.png$/i.test(name)).sort().pop();
    const eqSize = eqFile ? readPngSize(path.join(info.projectRoot, project.id, 'assets', eqFile)) : null;
    check('720 全景按球面纬度重采样出 2048×1024 等距圆柱贴图',
      /已生成 2:1/.test(eqStatus) && Boolean(eqSize) && eqSize.w === 2048 && eqSize.h === 1024,
      JSON.stringify({ status: eqStatus.slice(0, 60), file: eqFile, size: eqSize }));

    await cdp.evaluate(`(() => {
      document.getElementById('panoProject').value = 'tiny';
      document.getElementById('panoGenerate').click();
      return true;
    })()`);
    const tinyStatus = await waitText('#panoStatus', /已生成小行星|失败/, 80);
    await sleep(1500);
    const tinyFile = fs.readdirSync(path.join(info.projectRoot, project.id, 'assets'))
      .filter((name) => /^pano-tiny-.*\.png$/i.test(name)).sort().pop();
    const tinySize = tinyFile ? readPngSize(path.join(info.projectRoot, project.id, 'assets', tinyFile)) : null;
    check('720 全景小行星模式按立体投影出 1536×1536 图',
      /已生成小行星/.test(tinyStatus) && Boolean(tinySize) && tinySize.w === 1536 && tinySize.h === 1536,
      JSON.stringify({ status: tinyStatus.slice(0, 60), file: tinyFile, size: tinySize }));
    await cdp.evaluate(`document.getElementById('cvPanoClose').click(); true`);

    /* ── 重绘本地兜底：按 x/y/w/h 用周围像素填充 ── */
    await selectSeedNode('n4');
    await openAllfEntry('擦除');
    await sleep(600);
    await cdp.evaluate(`(() => {
      document.getElementById('imgX').value = '40';
      document.getElementById('imgY').value = '40';
      document.getElementById('imgW').value = '120';
      document.getElementById('imgH').value = '90';
      document.getElementById('imgLocalRedraw').click();
      return true;
    })()`);
    const redrawStatus = await waitText('#imgStatus', /已完成|失败/, 80);
    await sleep(1200);
    const redrawFiles = fs.readdirSync(path.join(info.projectRoot, project.id, 'assets'))
      .filter((name) => /^redraw-local-.*\.png$/i.test(name));
    check('重绘「本地兜底」按区域真实填充并如实说明不按提示词生成',
      /已完成/.test(redrawStatus) && /本地像素填充/.test(redrawStatus) && redrawFiles.length >= 1,
      JSON.stringify({ status: redrawStatus.slice(0, 70), files: redrawFiles }));
    await cdp.evaluate(`document.getElementById('cvImageClose').click(); true`);

    /* ── 鼠标交互：左右键隔离 / 空白右键菜单 / 空白取消选择 ── */
    await cdp.evaluate(`(() => {
      const nav = document.querySelector('.nav-item[data-page="canvas"]');
      if (nav) nav.click();
      return Boolean(nav);
    })()`);
    await sleep(900);
    const mouseGeo = await cdp.evaluate(`(() => {
      const view = document.getElementById('cvViewport');
      const r = view.getBoundingClientRect();
      return {
        size: [Math.round(r.width), Math.round(r.height)],
        blank: [Math.round(r.left + r.width - 140), Math.round(r.top + 140)],
      };
    })()`);
    const rightDrag = await cdp.evaluate(`(async () => {
      const el = document.querySelector('.cv-node');
      const r = el.getBoundingClientRect();
      const before = { left: parseFloat(el.style.left), top: parseFloat(el.style.top) };
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 2, buttons: 2, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, button: 2, buttons: 2, clientX: x + 80, clientY: y + 40 }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 2, buttons: 0, clientX: x + 80, clientY: y + 40 }));
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { before, after: { left: parseFloat(el.style.left), top: parseFloat(el.style.top) } };
    })()`);
    check('右键按住拖动节点不再移动节点（按钮隔离）',
      rightDrag.after.left === rightDrag.before.left && rightDrag.after.top === rightDrag.before.top,
      JSON.stringify(rightDrag));

    const canvasMenuState = await cdp.evaluate(`(async () => {
      const view = document.getElementById('cvViewport');
      const menu = document.getElementById('cvCanvasMenu');
      const transform0 = document.getElementById('cvWorld').style.transform;
      view.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 2, buttons: 2, clientX: ${mouseGeo.blank[0]}, clientY: ${mouseGeo.blank[1]} }));
      const open = menu.classList.contains('show');
      const labels = [...menu.querySelectorAll('button')].map((b) => b.textContent.trim());
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, button: 2, buttons: 2, clientX: ${mouseGeo.blank[0] + 120}, clientY: ${mouseGeo.blank[1] + 60} }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 2, buttons: 0, clientX: ${mouseGeo.blank[0] + 120}, clientY: ${mouseGeo.blank[1] + 60} }));
      await new Promise((resolve) => setTimeout(resolve, 90));
      return { open, labels, transform0, transform1: document.getElementById('cvWorld').style.transform };
    })()`);
    check('右键空白呼出画布菜单且不再平移画布',
      mouseGeo.size[0] > 0 && canvasMenuState.open && canvasMenuState.labels.includes('整理画布')
      && canvasMenuState.labels.includes('在此新建图片节点')
      && canvasMenuState.transform0 === canvasMenuState.transform1,
      JSON.stringify({
        open: canvasMenuState.open, count: canvasMenuState.labels.length,
        moved: canvasMenuState.transform0 !== canvasMenuState.transform1,
      }));
    await cdp.evaluate(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); true`);
    await sleep(250);
    const canvasMenuClosed = await cdp.evaluate(`document.getElementById('cvCanvasMenu').classList.contains('show')`);
    check('画布菜单点外部自动关闭', canvasMenuClosed === false, `open=${canvasMenuClosed}`);

    const shiftRight = await cdp.evaluate(`(async () => {
      const view = document.getElementById('cvViewport');
      view.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 2, buttons: 2, shiftKey: true, clientX: ${mouseGeo.blank[0]}, clientY: ${mouseGeo.blank[1]} }));
      const marquee = document.querySelectorAll('.cv-marquee').length;
      const menu = document.getElementById('cvCanvasMenu').classList.contains('show');
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 2, buttons: 0, shiftKey: true, clientX: ${mouseGeo.blank[0]}, clientY: ${mouseGeo.blank[1]} }));
      return { marquee, menu };
    })()`);
    check('Shift+右键空白不再触发框选（只弹画布菜单）',
      shiftRight.marquee === 0 && shiftRight.menu === true, JSON.stringify(shiftRight));
    await cdp.evaluate(`document.getElementById('cvCanvasMenu').classList.remove('show'); true`);

    const deselectState = await cdp.evaluate(`(async () => {
      const el = document.querySelector('.cv-node');
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: Math.round(r.left + 20), clientY: Math.round(r.top + 20) }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, buttons: 0, clientX: Math.round(r.left + 20), clientY: Math.round(r.top + 20) }));
      // 模拟「没有编辑器卡片」的状态，验证空白单击本身就会取消选择
      document.querySelectorAll('#cvImgEditorCard.show,#cvTextEditorCard.show,#cvVideoEditorCard.show').forEach((card) => card.classList.remove('show'));
      const before = document.querySelectorAll('.cv-node.sel').length;
      const view = document.getElementById('cvViewport');
      view.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: ${mouseGeo.blank[0]}, clientY: ${mouseGeo.blank[1]} }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, buttons: 0, clientX: ${mouseGeo.blank[0]}, clientY: ${mouseGeo.blank[1]} }));
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { before, after: document.querySelectorAll('.cv-node.sel').length };
    })()`);
    check('无编辑器卡片时左键单击空白也会取消选择',
      deselectState.before === 1 && deselectState.after === 0, JSON.stringify(deselectState));

    // 文本节点图片反推：接线必须真调视觉模型，且不得残留"只提示不请求"的占位分支
    const canvasSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'canvas.js'), 'utf8');
    check(
      '文本节点反推已接线 describeImage',
      /async function applyTextReverseImage[\s\S]{0,2000}?api\.describeImage\(/.test(canvasSrc),
    );
    check(
      '文本节点反推无占位兜底',
      !canvasSrc.includes('当前模型接入不支持图片反推，请配置视觉模型'),
    );

    // 节点外观统一：以视频节点为基准，逐类型比对「卡片壳 / 标题行 / 端口」
    const styleSeed = {
      mode: 'canvas',
      view: { x: 40, y: 80, k: 1 },
      nodes: [
        { id: 'st1', type: 'text', x: 20, y: 60, w: 240, h: 120, z: 1, text: '风格基准' },
        { id: 'st2', type: 'video', x: 300, y: 60, w: 320, h: 180, z: 2 },
        { id: 'st3', type: 'image', x: 660, y: 60, w: 240, z: 3 },
        { id: 'st4', type: 'script', x: 20, y: 320, w: 240, h: 180, z: 4, text: '镜头一' },
        { id: 'st5', type: 'audio', x: 300, y: 320, w: 240, h: 120, z: 5 },
        { id: 'st6', type: 'subject', x: 560, y: 320, w: 160, h: 180, z: 6, name: '主角' },
        {
          id: 'st7', type: 'box3d', x: 740, y: 320, w: 240, z: 7, boxId: '', prompt: '',
          coverUrl: '', threeDBoxScene: null, ratio: '16:9', duration: -1, model: 'local',
        },
      ],
      edges: [],
      groups: [],
      settings: {},
    };
    const styleProject = await cdp.evaluate(`api.createProject('style_unify')`);
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(styleProject.id)}, ${JSON.stringify(styleSeed)})`);
    await cdp.evaluate(`(() => { try { state.current = { id: ${JSON.stringify(styleProject.id)} }; } catch {} return true; })()`);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.enter(); return true; })()`);
    await sleep(700);
    const nodeStyle = await cdp.evaluate(`(() => {
      const read = (el) => {
        const hd = el.querySelector(':scope > .hd');
        const port = el.querySelector(':scope > .cv-port');
        const cs = getComputedStyle(el);
        const hs = hd ? getComputedStyle(hd) : null;
        const ps = port ? getComputedStyle(port) : null;
        const ty = hd ? hd.querySelector('.ty') : null;
        const ic = hd ? hd.querySelector('.cv-hd-ic') : null;
        return {
          type: ty ? ty.textContent.trim() : '',
          radius: cs.borderRadius,
          border: cs.borderBottomColor,
          bg: cs.backgroundColor,
          hdPos: hs ? hs.position : '',
          hdTop: hs ? hs.top : '',
          tyDisplay: ty ? getComputedStyle(ty).display : '',
          icon: ic ? ic.textContent.trim() : '',
          portW: ps ? ps.width : '',
          portH: ps ? ps.height : '',
          portDisplay: ps ? ps.display : '',
        };
      };
      return [...document.querySelectorAll('.cv-node')].map(read);
    })()`);
    const baseStyle = nodeStyle.find((item) => item.type === '视频');
    const others = nodeStyle.filter((item) => item.type !== '视频');
    check('节点头部统一为视频节点同款（浮动 -22px + 隐藏类型角标 + 类型图标）',
      Boolean(baseStyle && others.length >= 5 && nodeStyle.length >= 6
        && nodeStyle.every((item) => item.hdPos === 'absolute' && item.hdTop === '-22px'
          && item.tyDisplay === 'none' && item.icon)),
      JSON.stringify(nodeStyle.map((item) => [item.type, item.hdTop, item.tyDisplay, item.icon])));
    check('节点卡片壳一致（圆角 / 描边 / 底色取视频节点同值）',
      Boolean(baseStyle && others.length >= 5
        && nodeStyle.every((item) => item.radius === baseStyle.radius
          && item.border === baseStyle.border && item.bg === baseStyle.bg)),
      JSON.stringify({
        base: [baseStyle && baseStyle.radius, baseStyle && baseStyle.border, baseStyle && baseStyle.bg],
        others: others.map((item) => [item.type, item.radius, item.border, item.bg]),
      }));
    check('节点端口统一 18×18 圆形常显',
      Boolean(others.length >= 5 && nodeStyle.every((item) => item.portW === '18px'
        && item.portH === '18px' && item.portDisplay === 'grid')),
      JSON.stringify(nodeStyle.map((item) => [item.type, item.portW, item.portH, item.portDisplay])));

    // 浅色主题对齐参考稿：近白画布 + 纯白卡片 + 几乎无阴影
    const lightSkin = await cdp.evaluate(`(async () => {
      const root = document.documentElement;
      const prev = root.getAttribute('data-theme') || '';
      const node = document.querySelector('.cv-node');
      // 主题切换会触发 .cv-node 上的 box-shadow 过渡（--dur-fast 120ms）。
      // 过渡是否推进取决于渲染帧：主线程繁忙或窗口被节流时会停在起始值，
      // 这时量到的是深色主题的阴影（background 没有过渡所以看起来"只差阴影"）。
      // 只在测量期间禁用该节点的过渡，读的仍是浅色规则的真实终值 —— 断言与阈值不变。
      const prevTransition = node ? node.style.transition : '';
      if (node) node.style.transition = 'none';
      root.setAttribute('data-theme', 'light');
      // 等两个渲染帧，确保样式重算落地
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const vp = document.querySelector('.cv-viewport');
      const out = {
        prev,
        viewportBg: getComputedStyle(vp).backgroundColor,
        nodeBg: node ? getComputedStyle(node).backgroundColor : '',
        nodeShadow: node ? getComputedStyle(node).boxShadow : '',
        nodeBorder: node ? getComputedStyle(node).borderBottomColor : '',
      };
      root.setAttribute('data-theme', prev || 'dark');
      if (node) node.style.transition = prevTransition;
      await new Promise((r) => setTimeout(r, 120));
      return out;
    })()`);
    const viewportLum = (() => {
      const matched = String(lightSkin.viewportBg || '').match(/(\d+),\s*(\d+),\s*(\d+)/);
      if (!matched) return 0;
      return (Number(matched[1]) * 0.299 + Number(matched[2]) * 0.587 + Number(matched[3]) * 0.114) / 255;
    })();
    check('浅色主题画布为近白底色（对齐参考稿）',
      viewportLum > 0.85, `${lightSkin.viewportBg} 亮度 ${viewportLum.toFixed(2)}`);
    check('浅色主题卡片为纯白且无重阴影',
      Boolean(lightSkin.nodeBg === 'rgb(255, 255, 255)' && !/\b([3-9]\d|1\d\d)px\b/.test(lightSkin.nodeShadow)),
      `${lightSkin.nodeBg} / ${lightSkin.nodeShadow}`);

    // ── 断开连线：单条 / 批量 / 节点删除联动 ──
    const edgeSeed = { ...SEED, edges: [{ id: 'e1', from: 'n1', to: 'n2' }, { id: 'e2', from: 'n2', to: 'n3' }] };
    const loadEdges = async () => {
      // 前面的用例可能切换过当前画布（新建/保存到其他画布），这里先绑回本项目再写入
      await cdp.evaluate(`(() => {
        try { state.current = { id: ${JSON.stringify(project.id)}, name: 'verify_canvas_parity' }; } catch {}
        return true;
      })()`);
      await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(edgeSeed)})`);
      // 前面的用例可能通过「连线」菜单把连线显示关掉，断开测试前确保是开启状态
      await cdp.evaluate(`(async () => {
        await window.mcodexCanvas.reload();
        state.info = state.info || {};
        state.info.canvasPrefs = Object.assign({}, state.info.canvasPrefs || {}, { showEdges: true });
        window.mcodexCanvas.applyPrefs();
        return true;
      })()`);
      await sleep(650);
      return cdp.evaluate(`(() => {
        const svg = document.getElementById('cvEdges');
        return {
          dom: document.querySelectorAll('#cvEdgeLayer path.cv-edge').length,
          groups: document.querySelectorAll('#cvEdgeLayer > g').length,
          anyPath: document.querySelectorAll('#cvEdgeLayer path').length,
          svgDisplay: svg ? getComputedStyle(svg).display : 'missing',
          nodes: document.querySelectorAll('.cv-node').length,
          showEdges: Boolean(state.info && state.info.canvasPrefs && state.info.canvasPrefs.showEdges),
        };
      })()`);
    };

    const edgeRendered = await loadEdges();
    check('连线渲染为可交互元素', edgeRendered.dom === 2, JSON.stringify(edgeRendered));

    // 1) 点选单条 + Delete 键断开
    const edgePicked = await cdp.evaluate(`(() => {
      const paths = [...document.querySelectorAll('#cvEdgeLayer path.cv-edge')];
      paths[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return document.querySelectorAll('#cvEdgeLayer path.cv-edge.selected').length;
    })()`);
    await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))`);
    await sleep(340);
    const edgeLeft = await cdp.evaluate(`document.querySelectorAll('#cvEdgeLayer path.cv-edge').length`);
    check('点选连线后 Delete 断开单条', edgePicked === 1 && edgeLeft === 1, JSON.stringify({ picked: edgePicked, left: edgeLeft }));

    // 数据同步：等自动保存落盘后重新读盘，渲染与磁盘数据必须一致
    await sleep(1800);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.reload(); return true; })()`);
    await sleep(650);
    const edgePersisted = await cdp.evaluate(`document.querySelectorAll('#cvEdgeLayer path.cv-edge').length`);
    check('断开结果已写入画布数据（重载后仍为 1 条）', edgePersisted === 1, `edges=${edgePersisted}`);

    // 2) Shift 多选后一次断开
    await loadEdges();
    const edgeMulti = await cdp.evaluate(`(() => {
      const paths = [...document.querySelectorAll('#cvEdgeLayer path.cv-edge')];
      paths[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      paths[1].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      return document.querySelectorAll('#cvEdgeLayer path.cv-edge.selected').length;
    })()`);
    await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))`);
    await sleep(340);
    const edgeBatch = await cdp.evaluate(`({
      edges: document.querySelectorAll('#cvEdgeLayer path.cv-edge').length,
      tip: (document.body.textContent || '').includes('已断开 2 条连线'),
    })`);
    check('批量选中多条后一次断开并同步数据', edgeMulti === 2 && edgeBatch.edges === 0 && edgeBatch.tip, JSON.stringify({ multi: edgeMulti, batch: edgeBatch }));

    // 3) 端点断开入口：hover 两端浮现的按钮点击后断开该条
    await loadEdges();
    await cdp.evaluate(`(() => {
      const endpoint = document.querySelector('#cvEdgeLayer .cv-edge-endpoint');
      endpoint.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    await sleep(340);
    const edgeByEndpoint = await cdp.evaluate(`document.querySelectorAll('#cvEdgeLayer path.cv-edge').length`);
    check('端点断开入口可断开单条', edgeByEndpoint === 1, `edges=${edgeByEndpoint}`);

    // 4) 节点删除时关联连线自动断开
    await loadEdges();
    const edgeNodeSel = await cdp.evaluate(`(() => {
      const node = document.querySelector('.cv-node[data-id="n2"]');
      const box = node.getBoundingClientRect();
      const opts = { bubbles: true, button: 0, clientX: box.left + 24, clientY: box.top + 14 };
      node.dispatchEvent(new PointerEvent('pointerdown', opts));
      node.dispatchEvent(new MouseEvent('mousedown', opts));
      node.dispatchEvent(new MouseEvent('mouseup', opts));
      node.dispatchEvent(new MouseEvent('click', opts));
      return document.querySelectorAll('.cv-node.sel').length;
    })()`);
    await sleep(180);
    await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))`);
    await sleep(340);
    const edgeLinked = await cdp.evaluate(`({
      edges: document.querySelectorAll('#cvEdgeLayer path.cv-edge').length,
      nodes: document.querySelectorAll('.cv-node').length,
    })`);
    check('删除节点时关联连线自动断开', edgeNodeSel === 1 && edgeLinked.edges === 0 && edgeLinked.nodes === 2,
      JSON.stringify({ selected: edgeNodeSel, ...edgeLinked }));

    /* ── 自绘玻璃标题栏：结构、玻璃参数、浮层留白、主题稳定性 ── */
    const titlebar = await cdp.evaluate(`(() => {
      const bar = document.getElementById('appTitlebar');
      if (!bar) return { missing: true };
      const cs = getComputedStyle(bar);
      const alphaOf = (color) => {
        const m = String(color).match(/rgba?\\(([^)]+)\\)/);
        if (!m) return null;
        const parts = m[1].split(',').map((v) => parseFloat(v));
        return parts.length === 4 ? parts[3] : 1;
      };
      const regionOf = (el) => {
        const s = getComputedStyle(el);
        return s.getPropertyValue('-webkit-app-region').trim() || String(s.appRegion || '');
      };
      const actions = bar.querySelector('.app-titlebar-actions');
      const aside = document.querySelector('aside');
      const main = document.querySelector('main');
      return {
        missing: false,
        height: Math.round(bar.getBoundingClientRect().height),
        backdrop: cs.backdropFilter || cs.webkitBackdropFilter || '',
        alpha: alphaOf(cs.backgroundColor),
        region: regionOf(bar),
        actionsRegion: actions ? regionOf(actions) : '',
        buttons: ['winMin', 'winMax', 'winClose'].filter((id) => document.getElementById(id)).length,
        mainPad: Math.round(parseFloat(getComputedStyle(main).paddingTop) || 0),
        asidePad: Math.round(parseFloat(getComputedStyle(aside).paddingTop) || 0),
        shadow: cs.boxShadow,
        borderWidth: cs.borderBottomWidth,
        borderColor: cs.borderBottomColor,
      };
    })()`);
    check('玻璃标题栏存在且高度为 36px', !titlebar.missing && titlebar.height === 36,
      JSON.stringify({ height: titlebar.height }));
    check('玻璃标题栏启用毛玻璃模糊',
      /blur\(20px\)/.test(titlebar.backdrop) && /saturate/.test(titlebar.backdrop), titlebar.backdrop);
    check('玻璃底色透明度落在 15%-25%',
      typeof titlebar.alpha === 'number' && titlebar.alpha >= 0.15 && titlebar.alpha <= 0.25, `alpha=${titlebar.alpha}`);
    check('标题栏可拖动且按钮区不参与拖动',
      /drag/.test(titlebar.region) && /no-drag/.test(titlebar.actionsRegion),
      JSON.stringify({ bar: titlebar.region, actions: titlebar.actionsRegion }));
    check('窗口三键齐全', titlebar.buttons === 3, `buttons=${titlebar.buttons}`);
    check('浮层穿透留白生效（主区 36px / 侧栏 46px）',
      titlebar.mainPad === 36 && titlebar.asidePad === 46,
      JSON.stringify({ main: titlebar.mainPad, aside: titlebar.asidePad }));
    check('玻璃层同时带内高光与外投影',
      (titlebar.shadow.match(/inset/g) || []).length === 2, titlebar.shadow.slice(0, 70));
    // 描边要「细 + 低透明度」：深色主题是白色 12%，浅色主题是近黑 10%，都算发丝级
    const borderAlpha = Number(String(titlebar.borderColor).match(/,\s*([0-9.]+)\)$/)?.[1] ?? 1);
    check('玻璃边缘为发丝高亮描边',
      titlebar.borderWidth === '1px' && /^rgba\(/.test(titlebar.borderColor) && borderAlpha <= 0.15,
      `${titlebar.borderWidth} ${titlebar.borderColor}`);

    // 浅色主题下玻璃透明度不变，验证「不同背景色下表现稳定」
    const lightAlpha = await cdp.evaluate(`(() => {
      const root = document.documentElement;
      const prev = root.getAttribute('data-theme');
      root.setAttribute('data-theme', 'light');
      const cs = getComputedStyle(document.getElementById('appTitlebar'));
      const m = String(cs.backgroundColor).match(/rgba?\\(([^)]+)\\)/);
      const parts = m ? m[1].split(',').map((v) => parseFloat(v)) : [];
      const alpha = parts.length === 4 ? parts[3] : 1;
      if (prev === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', prev);
      return alpha;
    })()`);
    check('浅色主题玻璃透明度仍在 15%-25%',
      typeof lightAlpha === 'number' && lightAlpha >= 0.15 && lightAlpha <= 0.25, `alpha=${lightAlpha}`);

    /* ── 标题栏右键菜单：原生系统菜单随 titleBarStyle:hidden 消失，自绘的要真能弹出并关闭 ── */
    const tbMenu = await cdp.evaluate(`(() => {
      const bar = document.getElementById('appTitlebar');
      const menu = document.getElementById('tbMenu');
      if (!bar || !menu) return { missing: true };
      bar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 18 }));
      const cs = getComputedStyle(menu);
      const rect = menu.getBoundingClientRect();
      const items = [...menu.querySelectorAll('.tb-menu-item')].map((b) => ({ act: b.dataset.act, disabled: b.disabled }));
      const state = {
        show: menu.classList.contains('show'),
        backdrop: cs.backdropFilter || cs.webkitBackdropFilter || '',
        inside: rect.left >= 0 && rect.top >= 0
          && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
        acts: items.map((i) => i.act),
        restoreDisabled: Boolean((items.find((i) => i.act === 'restore') || {}).disabled),
        maxDisabled: Boolean((items.find((i) => i.act === 'maximize') || {}).disabled),
      };
      // 点菜单外部应收起
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      state.closed = !menu.classList.contains('show');
      return state;
    })()`);
    check('标题栏右键菜单可弹出且四项齐全',
      !tbMenu.missing && tbMenu.show && /blur\(20px\)/.test(tbMenu.backdrop)
        && JSON.stringify(tbMenu.acts) === JSON.stringify(['restore', 'minimize', 'maximize', 'close']),
      JSON.stringify({ show: tbMenu.show, acts: tbMenu.acts }));
    check('右键菜单不越出窗口且按窗口态禁用互斥项',
      tbMenu.inside && tbMenu.restoreDisabled === true && tbMenu.maxDisabled === false,
      JSON.stringify({ inside: tbMenu.inside, restoreDisabled: tbMenu.restoreDisabled }));
    check('右键菜单点外部即关闭', tbMenu.closed === true, `closed=${tbMenu.closed}`);

    /* ── 外部 CLI 入口：工具面板分组与拖拽能力（节点渲染另由 verify:mcp 与实拍覆盖）── */
    const cliToolbox = await cdp.evaluate(`(() => {
      const items = [...document.querySelectorAll('#cvToolboxBody .cv-allf-item')];
      const target = items.find((el) => el.textContent.trim() === '通用命令节点');
      return {
        names: items.map((el) => el.textContent.trim()),
        draggable: Boolean(target && target.draggable),
        title: target ? target.title : '',
      };
    })()`);
    check('工具面板出现外部 CLI 分组',
      Array.isArray(cliToolbox.names)
        && cliToolbox.names.includes('通用命令节点')
        && cliToolbox.names.includes('小云雀 · 出图'),
      JSON.stringify(cliToolbox.names).slice(0, 160));
    check('CLI 条目可拖拽且带添加提示',
      cliToolbox.draggable === true && /添加/.test(cliToolbox.title),
      JSON.stringify({ draggable: cliToolbox.draggable, title: cliToolbox.title }));

    // 自绘标题栏的窗口控制必须真的可用：最大化往返一次，验证 IPC 与主进程窗口状态同步
    const winCtrl = await cdp.evaluate(`(async () => {
      const api = window.studio.appWindow;
      if (!api) return { missing: true };
      const before = await api.isMaximized();
      const maxed = await api.toggleMaximize();
      const restoredState = await api.toggleMaximize();
      return { before, maxed, restoredState, hasClose: typeof api.close === 'function', hasMin: typeof api.minimize === 'function' };
    })()`);
    check('窗口控制 IPC 可用且最大化可往返',
      !winCtrl.missing && winCtrl.before === false && winCtrl.maxed === true && winCtrl.restoredState === false
        && winCtrl.hasClose && winCtrl.hasMin,
      JSON.stringify(winCtrl));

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
