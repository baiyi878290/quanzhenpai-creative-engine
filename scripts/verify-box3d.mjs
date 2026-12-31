/**
 * 3D-BOX（three.js）渲染层验证
 *
 * 覆盖重构后的渲染层与对外 ops：
 * 1. bundle 载入、首帧就绪、视口有真实布局尺寸、卡片/深度/视频贴帧可读；
 * 2. 阻尼环绕 / 滚轮缩放 / 平移三种交互真的改视角并出帧；
 * 3. AI 侧 dispatch 的 state/orbit/zoom/pan/node.list/node.focus/camera.list/capture 全通，
 *    capture 的输出尺寸必须等于画布尺寸（不接受 1×1 空图），camera.set 要真的换机位并重画视锥；
 * 4. 关闭后停止出帧；
 * 5. 双向通道：preload 四方法、渲染层串行桥、未开窗自动打开、模型索引与 GLB 落盘、
 *    未知 id 回传被忽略；
 * 6. 助手工具注入：本机能力开关下工具表含 box3d、关掉即退出、工具暴露的 op 渲染层全实现；
 * 7. 参数化建模：基础体、变换、三物体边界对齐、挤出/倒角、布尔差集、材质改色（字段 + 像素均值）、
 *    GLB 导出（>10KB）、打组与删除；
 * 8. 模型库与云建模：model.list/add/remove、模型包 GLB 结构自洽与抽样加载、
 *    gen3d 未配置拒绝与 mock 全链路、高斯泼溅背景位两种格式；
 * 9. 3D-BOX 节点与多盒管理：卡片元素与三条建议词、建议词写入 prompt、
 *    创作条控件（上传 / 画布参考 / 展开 / 模型 / 画幅 / 时长 / 生成）、画幅切换后封面按 9:16 裁切、
 *    生成按描述真跑一段本地预演运镜并写进 threeDBoxScene、
 *    空集合自动建盒并写回 boxId、组集合下拉 / 创建 / 全部列表 / 删除 / 切换落盘、
 *    删除被引用盒与 boxId 失效时的统一提示；全程无渲染脚本异常。
 *
 * 用法：node scripts/verify-box3d.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-box3d-profile');
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const SEED = {
  mode: 'canvas',
  view: { x: 80, y: 80, k: 1 },
  nodes: [
    { id: 'b1', type: 'text', x: 40, y: 40, w: 220, h: 120, z: 1, text: '三号机位准备' },
    { id: 'b2', type: 'text', x: 320, y: 40, w: 220, h: 120, z: 2, text: '夜雨街头' },
    { id: 'b3', type: 'text', x: 600, y: 40, w: 220, h: 120, z: 3, text: '陈默点燃香烟' },
    { id: 'b4', type: 'text', x: 40, y: 240, w: 220, h: 120, z: 4, text: '法医办公室' },
    { id: 'b5', type: 'text', x: 320, y: 240, w: 220, h: 120, z: 5, text: '林岚翻开卷宗' },
    { id: 'b6', type: 'text', x: 600, y: 240, w: 220, h: 120, z: 6, text: '收工' },
    // 导演台节点：camera.set 要有真实机位可切，否则「切机位」只能验报错分支
    {
      id: 'dir1', type: 'director', x: 640, y: 430, w: 260, h: 180, z: 0,
      cameras: [
        { id: 'cam1', name: '机位一', yaw: 20, pitch: 10, dist: 2, focal: 32 },
        { id: 'cam2', name: '机位二', yaw: 80, pitch: 20, dist: 1.5, focal: 50 },
      ],
    },
  ],
  edges: [],
  groups: [],
  settings: {},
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

async function main() {
  const debugPort = await freePort();
  const profile = path.join(PROFILE, String(debugPort));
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
  const projects = [];
  /** 3D-BOX 集合文件：门禁改造过就还原，测试不在数据目录留痕 */
  let boxesFile = '';
  let boxesBackup = null;
  let boxesTouched = false;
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

    check('box3d.bundle.js 已载入（window.QFrame3D 存在）',
      Boolean(await cdp.evaluate(`Boolean(window.QFrame3D && window.QFrame3D.dispatch)`)));

    // 打开前必须是关着的：这条能拦住「模块加载就自动开窗」这类副作用
    const initial = await cdp.evaluate(`(() => ({
      open: window.QFrame3D.state.open,
      view: document.getElementById('cv3DView').classList.contains('show'),
      bridge: Boolean(window.mcodexBox3D),
    }))()`);
    check('打开前 3D-BOX 处于关闭态',
      initial.open === false && initial.view === false, JSON.stringify(initial));

    const project = await cdp.evaluate(`api.createProject('verify_box3d')`);
    projects.push(project.id);
    await cdp.evaluate(`api.canvasSave(${JSON.stringify(project.id)}, ${JSON.stringify(SEED)})`);
    await cdp.evaluate(`(() => {
      try { state.current = { id: ${JSON.stringify(project.id)}, name: 'verify_box3d' }; } catch {}
      return true;
    })()`);
    // 3D 视口是浮层内的 WebGL 画布：必须真的停在画布页，祖先链路才有布局尺寸，
    // 否则 clientWidth 为 0，截图只会得到 1×1（这不是渲染层的正常输入）
    await cdp.evaluate(`(() => { go('canvas'); return true; })()`);
    await sleep(400);
    await cdp.evaluate(`(async () => { await window.mcodexCanvas.enter(); return true; })()`);
    await sleep(900);

    // 走与用户一致的入口：全部功能 → 3D-Box
    await cdp.evaluate(`document.getElementById('cvAllFunc').click(); true`);
    await sleep(250);
    await cdp.evaluate(`(() => {
      const panel = document.getElementById('cvAllFeaturesPanel');
      const btn = [...panel.querySelectorAll('.cv-allf-item')].find((el) => el.textContent.trim() === '3D-Box');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await sleep(1200);

    const opened = await cdp.evaluate(`(() => {
      const view = document.getElementById('cv3DView');
      const canvas = document.getElementById('cv3DCanvas');
      const rect = canvas.getBoundingClientRect();
      return {
        open: view.classList.contains('show'),
        page: document.getElementById('page-canvas').classList.contains('active'),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        cards: Number(canvas.dataset.cards || 0),
        depths: Number(canvas.dataset.depths || 0),
        frames: Number(canvas.dataset.frames || 0),
        state: window.QFrame3D.debug(),
      };
    })()`);
    check('打开 3D-BOX 后视口可见且出首帧',
      opened.open && opened.frames >= 1 && opened.state.firstFrame,
      JSON.stringify({ frames: opened.frames, renderer: opened.state.renderer }));
    check('三维视口有真实布局尺寸（不是 0×0 的空渲染）', opened.w > 200 && opened.h > 100,
      JSON.stringify({ page: opened.page, viewport: `${opened.w}×${opened.h}` }));
    check('卡片数与可见节点数一致', opened.cards === SEED.nodes.length, `${opened.cards} 张`);

    // 卡片必须真的画出来：曾经因为 canvas 量到的尺寸是 0，卡片被缩放到 0，只剩线框
    const cardPixels = await cdp.evaluate(`(async () => {
      const shot = await window.QFrame3D.capture();
      const img = new Image();
      img.src = shot.dataUrl;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let bright = 0;
      let mid = 0;
      for (let i = 0; i < data.length; i += 4) {
        const sum = data[i] + data[i + 1] + data[i + 2];
        if (sum > 300) bright += 1;
        else if (sum > 60) mid += 1;
      }
      return { bright, mid, scales: window.QFrame3D.debug().cards.map((item) => item.scale.x) };
    })()`);
    check('卡片在视口里真的可见（不是只剩线框）',
      Boolean(cardPixels.bright > 50 && cardPixels.mid > 5000 && cardPixels.scales.every((value) => value > 0.01)),
      JSON.stringify(cardPixels));
    // 机位出图：同一场景按不同焦段离屏渲染，必须产出真实 PNG 且互不相同
    const camShots = await cdp.evaluate(`(() => {
      const q = window.QFrame3D;
      const wide = q.dispatch('camera.shot', { focal: 24, pitch: 0, width: 640, height: 360 });
      const tele = q.dispatch('camera.shot', { focal: 85, pitch: 30, width: 640, height: 360 });
      const isPng = (shot) => Boolean(shot && shot.ok && /^data:image\\/png;base64,/.test(shot.dataUrl || ''));
      return {
        wideOk: isPng(wide),
        teleOk: isPng(tele),
        fovWide: wide && wide.fov,
        fovTele: tele && tele.fov,
        differ: Boolean(wide && tele && wide.dataUrl !== tele.dataUrl),
        size: wide ? wide.width + 'x' + wide.height : '',
        error: (wide && wide.error) || (tele && tele.error) || '',
      };
    })()`);
    check('机位出图返回真实 PNG', camShots.wideOk && camShots.teleOk, `${camShots.size} ${camShots.error}`);
    check('不同焦段 / 仰俯角出图互不相同（真多机位）',
      Boolean(camShots.differ && camShots.fovWide > camShots.fovTele),
      `fov ${camShots.fovWide}° → ${camShots.fovTele}°`);

    check('深度层数按节点 z 分层', opened.depths === new Set(SEED.nodes.map((n) => n.z % 12)).size, `${opened.depths} 层`);
    check('渲染器为 WebGL（three.js 接管）', /^webgl/.test(opened.state.renderer || ''), opened.state.renderer);

    // 交互：拖拽环绕 / 滚轮缩放 / 右键平移
    const drag = await cdp.evaluate(`(async () => {
      const canvas = document.getElementById('cv3DCanvas');
      const rect = canvas.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const before = { yaw: window.QFrame3D.state.yaw, frames: window.QFrame3D.state.frames };
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x + 60, clientY: y + 12, button: 0, pointerId: 1 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x + 60, clientY: y + 12, button: 0, pointerId: 1 }));
      await new Promise((r) => setTimeout(r, 420));
      return { before, after: { yaw: window.QFrame3D.state.yaw, frames: window.QFrame3D.state.frames } };
    })()`);
    check('拖拽环绕改变 yaw 并继续出帧',
      Math.abs(drag.after.yaw - drag.before.yaw) > 0.5 && drag.after.frames > drag.before.frames,
      JSON.stringify(drag));

    const zoom = await cdp.evaluate(`(async () => {
      const canvas = document.getElementById('cv3DCanvas');
      const before = window.QFrame3D.state.dist;
      canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 240, cancelable: true }));
      await new Promise((r) => setTimeout(r, 420));
      return { before, after: window.QFrame3D.state.dist };
    })()`);
    check('滚轮缩放改变 distance', zoom.after > zoom.before, JSON.stringify(zoom));

    const pan = await cdp.evaluate(`(async () => {
      const canvas = document.getElementById('cv3DCanvas');
      const rect = canvas.getBoundingClientRect();
      const before = JSON.stringify(window.QFrame3D.state.target);
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + 40, clientY: rect.top + 40, button: 2, pointerId: 2 }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: rect.left + 120, clientY: rect.top + 80, button: 2, pointerId: 2 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: rect.left + 120, clientY: rect.top + 80, button: 2, pointerId: 2 }));
      await new Promise((r) => setTimeout(r, 420));
      return { before, after: JSON.stringify(window.QFrame3D.state.target) };
    })()`);
    check('右键拖拽平移改变 target', pan.before !== pan.after, `${pan.before} → ${pan.after}`);

    // AI 语义：同样的能力走 dispatch 也必须通
    const ops = await cdp.evaluate(`(async () => {
      const q = window.QFrame3D;
      const s0 = q.dispatch('state');
      const orbited = q.dispatch('orbit', { yaw: 60, pitch: 30 });
      const zoomed = q.dispatch('zoom', { dist: 99 });
      const panned = q.dispatch('pan', { dx: 30, dy: 10 });
      const listed = q.dispatch('node.list');
      const focused = q.dispatch('node.focus', { nodeId: 'b3' });
      const cams = q.dispatch('camera.list');
      const shot = q.dispatch('capture');
      // 截图失败时要把「画布属性尺寸 / 布局尺寸 / 视口显隐」一并带回，便于定位是谁把尺寸压成了 1
      const canvas = document.getElementById('cv3DCanvas');
      const rect = canvas.getBoundingClientRect();
      const dims = {
        attr: { w: canvas.width, h: canvas.height },
        client: { w: canvas.clientWidth, h: canvas.clientHeight },
        rect: { w: Math.round(rect.width), h: Math.round(rect.height) },
        view: document.getElementById('cv3DView').classList.contains('show'),
        dpr: window.devicePixelRatio,
      };
      return { s0, orbited, zoomed, panned, listed, focused, cams, dims, shot: { ok: shot.ok, len: (shot.dataUrl || '').length, size: shot.size, error: shot.error } };
    })()`);
    check('dispatch state 返回完整视角字段',
      ops.s0.ok && typeof ops.s0.yaw === 'number' && typeof ops.s0.dist === 'number',
      JSON.stringify({ yaw: ops.s0.yaw, dist: ops.s0.dist }));
    check('dispatch orbit 直接改视角', ops.orbited.ok && ops.orbited.yaw === 60, `yaw=${ops.orbited.yaw}`);
    check('dispatch zoom 夹在 0.6–8', ops.zoomed.ok && ops.zoomed.dist <= 8 && ops.zoomed.dist >= 0.6, `dist=${ops.zoomed.dist}`);
    check('dispatch pan 改变目标点', ops.panned.ok && typeof ops.panned.target.x === 'number', JSON.stringify(ops.panned.target));
    check('dispatch node.list 与场景卡片一致', ops.listed.ok && ops.listed.nodes.length === SEED.nodes.length, `${ops.listed.nodes?.length}`);
    check('dispatch node.focus 收敛到目标节点', ops.focused.ok && ops.focused.target.z !== null, JSON.stringify(ops.focused.target));
    check('dispatch camera.list 结构合法', ops.cams.ok && Array.isArray(ops.cams.cameras), `${ops.cams.cameras?.length} 个机位`);
    check('dispatch capture 出 PNG 且尺寸等于画布',
      ops.shot.ok && ops.shot.len > 5000
        // 截图尺寸必须等于画布属性尺寸（1×1 空图在这里过不去），且画布本身有真实布局尺寸
        && ops.shot.size.w === ops.dims.attr.w && ops.shot.size.h === ops.dims.attr.h
        && ops.dims.attr.w >= 200 && ops.dims.attr.h >= 100
        && Math.abs(ops.dims.attr.w - ops.dims.client.w) <= 2
        && Math.abs(ops.dims.attr.h - ops.dims.client.h) <= 2,
      JSON.stringify({ shot: ops.shot.size, attr: ops.dims.attr, client: ops.dims.client }));

    // 真实机位切换：切到导演台里的第二个机位，机位号要落到渲染态，视锥（像素）也要跟着变
    const camSwitch = await cdp.evaluate(`(async () => {
      const q = window.QFrame3D;
      const frame = async () => {
        const shot = q.capture();
        const img = new Image();
        img.src = shot.dataUrl;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      };
      const list = q.dispatch('camera.list');
      const ids = (list.cameras || []).map((cam) => cam.id);
      if (ids.length < 2) return { ids, applied: { ok: false, error: '机位不足两个' } };
      const before = await frame();
      const applied = q.dispatch('camera.set', { id: ids[1] });
      const after = await frame();
      let diff = 0;
      for (let i = 0; i < before.length; i += 4) {
        if (Math.abs(before[i] - after[i]) > 8 || Math.abs(before[i + 1] - after[i + 1]) > 8) diff += 1;
      }
      const rejected = q.dispatch('camera.set', { id: 'no-such-cam' });
      return {
        ids,
        applied,
        cameraId: q.state.cameraId,
        diff,
        rejected: { ok: rejected.ok, error: rejected.error },
      };
    })()`);
    check('dispatch camera.set 切到真实机位并重画视锥',
      Boolean(camSwitch.ids.length >= 2 && camSwitch.applied.ok
        && camSwitch.cameraId === camSwitch.ids[1]
        && camSwitch.diff > 0
        && camSwitch.rejected.ok === false && /没有机位/.test(String(camSwitch.rejected.error || ''))),
      JSON.stringify(camSwitch));

    // 关闭后必须停止出帧
    const closed = await cdp.evaluate(`(async () => {
      const before = window.QFrame3D.state.frames;
      document.getElementById('cv3DExit').click();
      await new Promise((r) => setTimeout(r, 600));
      const after = window.QFrame3D.debug();
      await new Promise((r) => setTimeout(r, 600));
      return {
        shown: document.getElementById('cv3DView').classList.contains('show'),
        before,
        after: after.frames,
        later: window.QFrame3D.debug().frames,
        open: after.open,
      };
    })()`);
    check('关闭后视口隐藏且停止出帧',
      !closed.shown && !closed.open && closed.after === closed.later,
      JSON.stringify(closed));

    /* ── 双向通道：preload 暴露 / 渲染层串行桥 / 主进程模型索引与落盘 ── */
    const surface = await cdp.evaluate(`(() => {
      const api = window.studio && window.studio.box3d;
      const bridge = window.mcodexBox3D;
      return {
        preload: Boolean(api && ['onRequest', 'reply', 'models', 'saveModel'].every((key) => typeof api[key] === 'function')),
        bridge: Boolean(bridge && typeof bridge.handle === 'function'),
        ready: Boolean(bridge && bridge.ready()),
      };
    })()`);
    check('preload 暴露 box3d 四方法', surface.preload, JSON.stringify(surface));
    check('渲染层桥已载入并识别到渲染层', surface.bridge && surface.ready, JSON.stringify(surface));

    // 模型包装没装看磁盘清单，不看臆测：装了要报 installed 且数量够，没装要如实说明
    const packManifestPath = path.join(ROOT, 'assets', 'models', 'manifest.json');
    const packManifest = fs.existsSync(packManifestPath) ? JSON.parse(fs.readFileSync(packManifestPath, 'utf8')) : null;
    const modelsEmpty = await cdp.evaluate(`api.box3d.models()`);
    check('模型索引如实反映磁盘状态',
      Boolean(modelsEmpty && modelsEmpty.ok === true && modelsEmpty.installed === Boolean(packManifest)
        && (packManifest
          ? modelsEmpty.total >= packManifest.models.length
          : modelsEmpty.total === 0 && /尚未安装/.test(String(modelsEmpty.note || '')))),
      JSON.stringify({ installed: modelsEmpty?.installed, total: modelsEmpty?.total, pack: packManifest ? packManifest.models.length : 0 }));

    const badModel = await cdp.evaluate(`(async () => {
      try {
        await api.box3d.saveModel('verify-bad', btoa('not-a-glb'));
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    })()`);
    check('非 GLB 内容拒绝落盘且原文透传', badModel.ok === false && /GLB/.test(badModel.error), JSON.stringify(badModel));

    // 12 字节最小 GLB 头：magic 'glTF' + version 2 + 总长度 12，用于验证落盘链路而不写入真实模型
    const glbBase64 = await cdp.evaluate(`(() => {
      const bytes = new Uint8Array(12);
      bytes.set([0x67, 0x6c, 0x54, 0x46], 0);
      const view = new DataView(bytes.buffer);
      view.setUint32(4, 2, true);
      view.setUint32(8, 12, true);
      let bin = '';
      bytes.forEach((value) => { bin += String.fromCharCode(value); });
      return btoa(bin);
    })()`);
    const savedModel = await cdp.evaluate(`api.box3d.saveModel('verify-box3d', ${JSON.stringify(glbBase64)})`);
    const savedFile = savedModel && savedModel.file ? savedModel.file : '';
    check('合法 GLB 落盘到用户模型目录',
      Boolean(savedModel && savedModel.ok && savedModel.bytes === 12 && savedFile && fs.existsSync(savedFile)),
      JSON.stringify({ file: savedFile, bytes: savedModel?.bytes }));

    const modelsAfter = await cdp.evaluate(`api.box3d.models('verify-box3d')`);
    check('模型索引能列出刚落盘的 GLB',
      Boolean(modelsAfter && modelsAfter.ok && modelsAfter.count === 1
        && modelsAfter.models && modelsAfter.models[0].source === 'user'),
      JSON.stringify({ count: modelsAfter?.count, name: modelsAfter?.models?.[0]?.name }));
    // 门禁自己写进去的模型必须删掉，否则下次跑会多出一条
    if (savedFile) fs.unlinkSync(savedFile);

    // 自动打开 + 串行：先关窗，再并发发三条绝对指令，结果必须按提交顺序生效
    const serial = await cdp.evaluate(`(async () => {
      const bridge = window.mcodexBox3D;
      const closedNow = await bridge.handle({ id: 9001, op: 'close' });
      const [orbit, zoom, pan] = await Promise.all([
        bridge.handle({ id: 9002, op: 'orbit', params: { yaw: 41, pitch: 12 } }),
        bridge.handle({ id: 9003, op: 'zoom', params: { dist: 2.5 } }),
        bridge.handle({ id: 9004, op: 'pan', params: { dx: 10, dy: 5 } }),
      ]);
      return {
        closed: closedNow,
        orbit,
        zoom,
        pan,
        open: document.getElementById('cv3DView').classList.contains('show'),
        stats: bridge.stats(),
        state: window.QFrame3D.state,
      };
    })()`);
    check('close 指令关掉浮层', serial.closed.ok === true && serial.closed.open === false, JSON.stringify(serial.closed));
    check('未开窗时指令自动打开（回传 autoOpened）',
      serial.orbit.ok === true && serial.orbit.autoOpened === true && serial.open,
      JSON.stringify({ autoOpened: serial.orbit.autoOpened, open: serial.open }));
    check('并发指令按提交顺序生效',
      Boolean(serial.zoom.ok && serial.pan.ok && serial.state.yaw === 41
        && Math.abs(serial.state.dist - 2.5) < 0.001 && serial.stats.running === 0 && serial.stats.queued === 0),
      JSON.stringify({ yaw: serial.state.yaw, dist: serial.state.dist, stats: serial.stats }));

    const junkReply = await cdp.evaluate(`(async () => {
      try {
        await window.studio.box3d.reply(987654, { ok: true });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    })()`);
    check('未知 id 回传被忽略且不抛错', junkReply.ok === true, JSON.stringify(junkReply));

    /* ── 助手工具注入：工具表可见 / 跟本机能力开关 / op 与渲染层一一对应 ── */
    const tools = await cdp.evaluate(`(async () => {
      const initial = Boolean((await api.desktop.capabilities()).enabled);
      await api.desktop.setEnabled(true);
      const on = (await api.learn.stats()).agentTools || [];
      await api.desktop.setEnabled(false);
      const off = (await api.learn.stats()).agentTools || [];
      await api.desktop.setEnabled(initial);
      const restored = (await api.learn.stats()).agentTools || [];
      return {
        initial,
        on: on.includes('box3d'),
        model: on.includes('box3d_model'),
        off: off.includes('box3d'),
        modelOff: off.includes('box3d_model'),
        restored: restored.includes('box3d'),
        modelRestored: restored.includes('box3d_model'),
      };
    })()`);
    check('本机能力开启时工具表含 box3d 与 box3d_model',
      tools.on && tools.model, JSON.stringify(tools));
    check('关闭本机能力后两个工具退出工具表，重新开启能恢复',
      !(tools.off || tools.modelOff) && tools.restored && tools.modelRestored, JSON.stringify(tools));

    // 工具声明的 op 必须都在渲染层实现，否则助手会拿到「未知的 3D 操作」
    const DECLARED_OPS = ['open', 'state', 'camera.list', 'node.list', 'orbit', 'zoom', 'pan',
      'node.focus', 'camera.set', 'rebuild', 'capture', 'reset', 'close'];
    const opProbe = await cdp.evaluate(`(() => {
      const samples = {
        orbit: { yaw: 30 }, zoom: { dist: 2 }, pan: { dx: 6, dy: 4 },
        'camera.set': { id: 'not-exist' }, 'node.focus': { nodeId: 'b1' },
      };
      const out = {};
      for (const op of ${JSON.stringify(DECLARED_OPS)}) {
        const result = window.QFrame3D.dispatch(op, samples[op] || {});
        out[op] = { ok: Boolean(result && result.ok), error: String((result && result.error) || '') };
      }
      return out;
    })()`);
    const unknownOps = DECLARED_OPS.filter((op) => (opProbe[op]?.error || '').includes('未知的 3D 操作'));
    check('工具暴露的 op 渲染层全部实现', unknownOps.length === 0,
      unknownOps.length ? `未实现：${unknownOps.join('/')}` : `${DECLARED_OPS.length} 个 op 全部有实现`);
    check('工具会真的调到的视角/定位指令可执行',
      ['orbit', 'zoom', 'pan', 'node.focus', 'capture'].every((op) => opProbe[op]?.ok),
      JSON.stringify(Object.fromEntries(['orbit', 'zoom', 'pan', 'node.focus'].map((op) => [op, opProbe[op]]))));
    // 探针最后一条是 close，此时相机与场景已释放：视角指令必须如实报错，不能解引用空相机
    const closedGuard = await cdp.evaluate(`(() => {
      const result = window.QFrame3D.dispatch('pan', { dx: 10, dy: 10 });
      return { ok: Boolean(result && result.ok), error: String((result && result.error) || '') };
    })()`);
    check('关闭态视角指令如实报未打开而不是崩溃',
      closedGuard.ok === false && /未打开/.test(closedGuard.error), JSON.stringify(closedGuard));

    /* ── 参数化建模：基础体 / 变换 / 对齐 / 挤出倒角 / 布尔 / 材质 / 导出 / 删除 ── */
    const model = await cdp.evaluate(`(async () => {
      const bridge = window.mcodexBox3D;
      const call = (op, params) => bridge.handle({ id: 0, op, params });
      const steps = {};
      steps.box1 = await call('prim.create', { kind: 'box', size: { x: 0.3, y: 0.2, z: 0.2 }, position: { x: -0.08, y: 0, z: 0 } });
      steps.box2 = await call('prim.create', {
        kind: 'box', size: { x: 0.2, y: 0.2, z: 0.2 }, position: { x: 0.04, y: 0.25, z: 0 }, color: '#c8b27a',
      });
      steps.created = await call('state', {});
      // 第三个盒子高度不同，才能区分「按中心对齐」和「按边界对齐」
      steps.box3 = await call('prim.create', { kind: 'box', size: { x: 0.2, y: 0.5, z: 0.2 }, position: { x: 0.32, y: -0.3, z: 0 } });
      steps.moved = await call('object.transform', { id: steps.box1.id, position: { x: -0.08, y: -0.02, z: 0 } });
      steps.aligned = await call('object.align', { ids: [steps.box1.id, steps.box2.id, steps.box3.id], axis: 'y', mode: 'center' });
      steps.afterAlign = await call('state', {});
      steps.alignedMax = await call('object.align', { ids: [steps.box1.id, steps.box2.id, steps.box3.id], axis: 'y', mode: 'max' });
      steps.afterAlignMax = await call('state', {});
      steps.extruded = await call('mesh.extrude', { id: steps.box1.id, depth: 0.24 });
      steps.afterExtrude = await call('state', {});
      steps.beveled = await call('mesh.bevel', { id: steps.box1.id, amount: 0.02 });
      steps.afterBevel = await call('state', {});
      steps.painted = await call('material.set', { id: steps.box2.id, color: '#3fa9f5' });
      steps.merged = await call('mesh.boolean', { a: steps.box2.id, b: steps.box1.id, op: 'subtract' });
      steps.afterMerge = await call('state', {});
      steps.exported = await call('model.export', { id: steps.merged.id, name: 'verify-box3d-model' });
      // 单盒 GLB 只有 2KB 出头，导出这条要用球体这类顶点多的对象才验得到 10KB 门槛
      steps.sphere = await call('prim.create', { kind: 'sphere', size: { x: 0.4, y: 0.4, z: 0.4 }, position: { x: -0.35, y: 0.3, z: 0.05 } });
      steps.exportedBig = await call('model.export', { id: steps.sphere.id, name: 'verify-box3d-sphere' });
      steps.copy = await call('object.duplicate', { id: steps.merged.id });
      steps.grouped = await call('object.group', { ids: [steps.merged.id, steps.copy.id] });
      steps.afterGroup = await call('state', {});
      steps.deleted = await call('object.delete', { id: steps.grouped.id });
      // 剩下的球体与第三个盒子也要清掉，否则「delete 清空场景」这条断不了
      steps.deletedSphere = await call('object.delete', { id: steps.sphere.id });
      steps.deletedBox3 = await call('object.delete', { id: steps.box3.id });
      steps.final = await call('state', {});
      return steps;
    })()`);

    const byId = (snapshot, id) => (snapshot && snapshot.models ? snapshot.models.find((item) => item.id === id) : null);
    check('基础体创建后可被 state 认领',
      Boolean(model.box1?.ok && model.box2?.ok && model.created.modelCount === 2),
      JSON.stringify({ box1: model.box1?.id, box2: model.box2?.id, count: model.created?.modelCount }));
    const movedBox = byId(model.afterExtrude, model.box1.id);
    check('object.transform 写入生效',
      Boolean(model.moved?.ok && movedBox && Math.abs(movedBox.position.x + 0.08) < 0.001),
      JSON.stringify({ moved: model.moved?.ok, position: movedBox?.position }));
    const centerY = (item) => item && item.position.y;
    const topY = (item) => (item ? item.position.y + item.size.y / 2 : NaN);
    const alignedBox = byId(model.afterAlign, model.box2.id);
    const alignedBox3 = byId(model.afterAlign, model.box3.id);
    const maxBox = byId(model.afterAlignMax, model.box1.id);
    const maxBox2 = byId(model.afterAlignMax, model.box2.id);
    const maxBox3 = byId(model.afterAlignMax, model.box3.id);
    check('object.align 三个物体边界对齐（先中心后上沿）',
      Boolean(model.aligned?.ok && movedBox && alignedBox && alignedBox3
        && Math.abs(centerY(alignedBox) - centerY(movedBox)) < 0.002
        && Math.abs(centerY(alignedBox3) - centerY(movedBox)) < 0.002
        // 高度不同的第三件按中心对齐后上沿必然错开，按上沿对齐后必须重合
        && Math.abs((alignedBox3.position.y + alignedBox3.size.y / 2) - (movedBox.position.y + movedBox.size.y / 2)) > 0.1
        && model.alignedMax?.ok
        && Math.abs(topY(maxBox2) - topY(maxBox)) < 0.002
        && Math.abs(topY(maxBox3) - topY(maxBox)) < 0.002
        && Math.abs(centerY(maxBox3) - centerY(maxBox)) > 0.1),
      JSON.stringify({
        center: [centerY(movedBox), centerY(alignedBox), centerY(alignedBox3)],
        top: [topY(maxBox), topY(maxBox2), topY(maxBox3)],
      }));
    const extrudedBox = byId(model.afterExtrude, model.box1.id);
    check('mesh.extrude 深度生效', Boolean(model.extruded?.ok && Math.abs((extrudedBox?.size.z ?? 0) - 0.24) < 0.01),
      JSON.stringify({ size: extrudedBox?.size }));
    const bevelBox = byId(model.afterBevel, model.box1.id);
    check('mesh.bevel 改变了拓扑', Boolean(model.beveled?.ok && bevelBox && extrudedBox
      && bevelBox.vertices !== extrudedBox.vertices),
      JSON.stringify({ before: extrudedBox?.vertices, after: bevelBox?.vertices }));
    check('material.set 改色生效', Boolean(model.painted?.ok && model.painted.color === '#3fa9f5'),
      JSON.stringify({ color: model.painted?.color }));
    check('mesh.boolean 合并成一个对象',
      Boolean(model.merged?.ok && model.merged.vertices > 0
        && model.afterMerge.modelCount === model.afterAlignMax.modelCount - 1),
      JSON.stringify({ id: model.merged?.id, vertices: model.merged?.vertices, count: model.afterMerge?.modelCount }));
    check('model.export 产出 GLB 并落盘',
      Boolean(model.exported?.ok && model.exported.file && fs.existsSync(model.exported.file)
        && fs.statSync(model.exported.file).size > 12),
      JSON.stringify({ file: model.exported?.file, bytes: model.exported?.bytes }));
    // 方案要求导出物 >10KB：单盒 GLB 天然只有 2KB 出头，改用球体来验门槛
    const bigFile = model.exportedBig && model.exportedBig.file;
    const bigBytes = bigFile && fs.existsSync(bigFile) ? fs.statSync(bigFile).size : 0;
    check('model.export 导出物超过 10KB（球体）',
      Boolean(model.exportedBig?.ok && bigBytes > 10240),
      JSON.stringify({ file: bigFile, bytes: bigBytes }));
    if (bigFile && fs.existsSync(bigFile)) fs.unlinkSync(bigFile);
    // 差集：包围盒与顶点数都必须跟被减对象不同，否则只是「换了个 id 的同一个盒子」
    const subtractSource = byId(model.afterBevel, model.box2.id);
    const mergedBox = byId(model.afterMerge, model.merged?.id);
    check('mesh.boolean 差集后顶点数与包围盒都变了',
      Boolean(model.merged?.ok && subtractSource && mergedBox
        && mergedBox.vertices !== subtractSource.vertices
        && Math.abs(mergedBox.size.x - subtractSource.size.x) > 0.01),
      JSON.stringify({ source: { v: subtractSource?.vertices, size: subtractSource?.size }, merged: { v: mergedBox?.vertices, size: mergedBox?.size } }));
    if (model.exported && model.exported.file) fs.unlinkSync(model.exported.file);
    check('object.group 把两个对象收进一个组', Boolean(model.grouped?.ok
      && (byId(model.afterGroup, model.grouped.id)?.children ?? 0) === 2),
      JSON.stringify({ group: model.grouped?.id, children: byId(model.afterGroup, model.grouped.id)?.children }));
    check('object.delete 清空场景', Boolean(model.deleted?.ok && model.final.modelCount === 0),
      JSON.stringify({ count: model.final?.modelCount }));

    /* ── 材质改色：不看字段，直接比像素均值（方案㉑） ── */
    const pixel = await cdp.evaluate(`(async () => {
      const q = window.QFrame3D;
      const call = (op, params) => window.mcodexBox3D.handle({ id: 0, op, params });
      // 先把视角归零，保证白色盒子稳定落在视口正中，避免上一次交互留下的目标点把它推出取景框
      q.dispatch('reset');
      const box = await call('prim.create', {
        kind: 'box', size: { x: 0.6, y: 0.5, z: 0.3 }, position: { x: 0, y: 0, z: 0.3 }, color: '#ffffff',
      });
      q.dispatch('orbit', { yaw: 0, pitch: 0, dist: 1.6 });
      const mean = async () => {
        const shot = await q.capture();
        const img = new Image();
        img.src = shot.dataUrl;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        // 只取中心 30% 区域：避开工具栏、线框与底边信息栏
        const w = Math.floor(canvas.width * 0.3);
        const h = Math.floor(canvas.height * 0.3);
        const data = ctx.getImageData(Math.floor(canvas.width * 0.35), Math.floor(canvas.height * 0.35), w, h).data;
        let r = 0; let g = 0; let b = 0; let n = 0;
        for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1; }
        return { r: +(r / n).toFixed(1), g: +(g / n).toFixed(1), b: +(b / n).toFixed(1) };
      };
      const before = await mean();
      const painted = await call('material.set', { id: box.id, color: '#ff2020' });
      const after = await mean();
      const removed = await call('object.delete', { id: box.id });
      return { before, after, painted, removed };
    })()`);
    check('material.set 改色后像素均值真的变化',
      Boolean(pixel.painted?.ok && pixel.removed?.ok
        && (pixel.after.g + pixel.after.b) < (pixel.before.g + pixel.before.b) - 6),
      JSON.stringify(pixel));

    /* ── 模型库：model.list / model.add / model.remove（用导出的真实 GLB 走一遍） ── */
    const library = await cdp.evaluate(`(async () => {
      const bridge = window.mcodexBox3D;
      const call = (op, params) => bridge.handle({ id: 0, op, params });
      const steps = {};
      steps.empty = await call('model.list', {});
      steps.box = await call('prim.create', { kind: 'box', size: { x: 0.2, y: 0.2, z: 0.2 } });
      steps.exported = await call('model.export', { id: steps.box.id, name: 'verify-library' });
      steps.indexed = await call('model.list', { query: 'verify-library' });
      return steps;
    })()`);
    // 模型包是否装了要看磁盘，不看臆测：清单在就应当 installed，数量至少等于清单条数
    check('model.list 与磁盘模型包一致',
      Boolean(library.empty?.ok && library.empty.installed === Boolean(packManifest)
        && library.empty.total >= (packManifest ? packManifest.models.length : 0)),
      JSON.stringify({ installed: library.empty?.installed, total: library.empty?.total, pack: packManifest ? packManifest.models.length : 0 }));

    const modelId = library.indexed && library.indexed.models ? library.indexed.models[0]?.id : '';
    check('model.list 能检索到刚导出的用户模型',
      Boolean(library.indexed?.ok && library.indexed.count === 1 && modelId.startsWith('user:')),
      JSON.stringify({ count: library.indexed?.count, id: modelId }));

    const added = await cdp.evaluate(`(async () => {
      const bridge = window.mcodexBox3D;
      const call = (op, params) => bridge.handle({ id: 0, op, params });
      const before = await call('state', {});
      const add = await call('model.add', { id: ${JSON.stringify(modelId)}, x: 0.1, y: 0.1, z: 0, scale: 0.4 });
      const after = await call('state', {});
      const missing = await call('model.add', { id: 'user:not-exist.glb' });
      const removed = await call('model.remove', { objectId: add.id });
      const final = await call('state', {});
      return {
        add, missing, removed,
        beforeCount: before.modelCount,
        afterCount: after.modelCount,
        finalCount: final.modelCount,
        addedSize: after.models.find((item) => item.id === add.id)?.size || null,
      };
    })()`);
    check('model.add 把 GLB 加进场景并归一化尺寸',
      Boolean(added.add?.ok && added.afterCount === added.beforeCount + 1
        && Math.abs((added.addedSize?.x ?? 0) - 0.4) < 0.03),
      JSON.stringify({ id: added.add?.id, count: added.afterCount, size: added.addedSize }));
    check('未知模型 id 如实报错', Boolean(added.missing?.ok === false && /没有 id/.test(String(added.missing.error || ''))),
      JSON.stringify({ error: added.missing?.error }));
    check('model.remove 把对象移出场景',
      Boolean(added.removed?.ok && added.finalCount === added.beforeCount),
      JSON.stringify({ count: added.finalCount }));
    if (library.exported && library.exported.file) fs.unlinkSync(library.exported.file);

    // 模型包 GLB 必须真的能被 GLTFLoader 解析——这是对抓取脚本打出来的单文件 GLB 的验收
    if (packManifest) {
      // 先做磁盘侧结构校验：头、总长度、JSON chunk 必须自洽，能便宜地拦住截断与错拼
      const broken = [];
      for (const entry of packManifest.models) {
        const file = path.join(ROOT, 'assets', 'models', entry.file);
        if (!fs.existsSync(file)) {
          broken.push(`${entry.id}:缺文件`);
          continue;
        }
        const buffer = fs.readFileSync(file);
        if (buffer.length < 20 || buffer.readUInt32LE(0) !== 0x46546c67 || buffer.readUInt32LE(4) !== 2
          || buffer.readUInt32LE(8) !== buffer.length) {
          broken.push(`${entry.id}:头/长度`);
          continue;
        }
        try {
          JSON.parse(buffer.subarray(20, 20 + buffer.readUInt32LE(12)).toString('utf8'));
        } catch {
          broken.push(`${entry.id}:JSON`);
        }
      }
      check('模型包 GLB 结构完整', broken.length === 0,
        broken.slice(0, 4).join(', ') || `${packManifest.models.length} 个全部自洽`);

      const entries = packManifest.models;
      const packIds = [entries[0].id, entries[Math.floor(entries.length / 2)].id, entries[entries.length - 1].id];
      const packed = await cdp.evaluate(`(async () => {
        const bridge = window.mcodexBox3D;
        const call = (op, params) => bridge.handle({ id: 0, op, params });
        const out = [];
        for (const id of ${JSON.stringify(packIds)}) {
          const before = await call('state', {});
          const add = await call('model.add', { id });
          const after = await call('state', {});
          const added = after.models.find((item) => item.id === add.id) || null;
          if (add.ok) await call('model.remove', { objectId: add.id });
          out.push({ id, add, before: before.modelCount, count: after.modelCount, vertices: added ? added.vertices : 0 });
        }
        return out;
      })()`);
      const badPack = packed.filter((item) => !item.add?.ok || item.vertices <= 0 || item.count !== item.before + 1);
      check('模型包 GLB 可加载进场景（抽样 3 个）', badPack.length === 0,
        badPack.length
          ? badPack.map((item) => `${item.id}:${item.add?.error || '顶点为 0'}`).join(' | ')
          : packed.map((item) => `${item.id}=${item.vertices}顶点`).join(' '));
    }

    /* ── 云建模 gen3d：未配置如实报错 + mock provider 跑通 create→status→place ── */
    if (packManifest) {
      const sampleGlb = fs.readFileSync(path.join(ROOT, 'assets', 'models', packManifest.models[0].file));
      let polls = 0;
      const mockTripo = http.createServer((req, res) => {
        const send = (body, type = 'application/json') => {
          res.writeHead(200, { 'content-type': type });
          res.end(body);
        };
        if (req.method === 'POST' && req.url === '/task') {
          req.resume();
          send(JSON.stringify({ code: 0, data: { task_id: 'mock-task' } }));
          return;
        }
        if (req.url === '/task/mock-task') {
          polls += 1;
          send(JSON.stringify(polls < 2
            ? { code: 0, data: { status: 'running', progress: 40 } }
            : { code: 0, data: { status: 'success', output: { pbr_model: { url: `http://127.0.0.1:${mockPort}/model.glb` } } } }));
          return;
        }
        if (req.url === '/model.glb') {
          res.writeHead(200, { 'content-type': 'model/gltf-binary' });
          res.end(sampleGlb);
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
      const mockPort = await freePort();
      await new Promise((resolve) => mockTripo.listen(mockPort, '127.0.0.1', resolve));
      try {
        const setup = await cdp.evaluate(`(async () => {
          const api3d = (op, params) => api.box3d.gen3d(op, params);
          const before = await api3d('status');
          const blocked = await api3d('create', { provider: 'tripo', mode: 'text', prompt: '一把木椅' });
          const comfy = await api3d('create', { provider: 'comfy', mode: 'text', prompt: '一把木椅' });
          const saved = await api3d('config', { provider: 'tripo', key: 'sk-test-1234567890', baseUrl: 'http://127.0.0.1:${mockPort}' });
          return { before, blocked, comfy, saved };
        })()`);
        const tripoBefore = (setup.before.providers || []).find((item) => item.provider === 'tripo');
        check('gen3d 未配置时状态如实说明',
          Boolean(setup.before.ok && tripoBefore && tripoBefore.configured === false && /未配置/.test(tripoBefore.note)),
          JSON.stringify({ configured: tripoBefore?.configured, note: tripoBefore?.note }));
        check('gen3d 未配置 Key 时创建被明确拒绝',
          Boolean(setup.blocked.ok === false && /未配置 Tripo 的 Key/.test(String(setup.blocked.error || ''))),
          JSON.stringify({ error: setup.blocked?.error }));
        check('gen3d ComfyUI 未配置工作流时创建被明确拒绝',
          Boolean(setup.comfy.ok === false && /ComfyUI/.test(String(setup.comfy.error || ''))),
          JSON.stringify({ error: setup.comfy?.error }));
        const masked = (setup.saved.providers || []).find((item) => item.provider === 'tripo');
        check('gen3d 配置后 Key 只回脱敏串',
          Boolean(setup.saved.ok && masked?.configured === true && masked?.key?.includes('····')
            && !JSON.stringify(setup.saved).includes('sk-test-1234567890')),
          JSON.stringify({ key: masked?.key }));

        const created = await cdp.evaluate(`(async () => {
          const api3d = (op, params) => api.box3d.gen3d(op, params);
          const before = await api3d('status');
          const create = await api3d('create', { provider: 'tripo', mode: 'text', prompt: '一把木椅' });
          return { create, before };
        })()`);
        check('gen3d.create 返回任务 id',
          Boolean(created.create?.ok && String(created.create.jobId || '').startsWith('g')),
          JSON.stringify(created.create));

        let final = null;
        for (let i = 0; i < 12; i += 1) {
          await sleep(1200);
          final = await cdp.evaluate(`api.box3d.gen3d('status', { jobId: ${JSON.stringify(created.create.jobId)} })`);
          if (final && final.state !== 'running') break;
        }
        check('gen3d 轮询到 done 并落盘',
          Boolean(final && final.state === 'done' && final.file && final.progress === 100),
          JSON.stringify({ state: final?.state, file: final?.file, error: final?.error }));

        const placed = await cdp.evaluate(`(async () => {
          const api3d = (op, params) => api.box3d.gen3d(op, params);
          const before = await window.mcodexBox3D.handle({ id: 0, op: 'state', params: {} });
          const place = await api3d('place', { jobId: ${JSON.stringify(created.create.jobId)} });
          const after = await window.mcodexBox3D.handle({ id: 0, op: 'state', params: {} });
          const added = after.models.find((item) => item.id === place.id) || null;
          return { place, beforeCount: before.modelCount, afterCount: after.modelCount, added };
        })()`);
        check('gen3d.place 把生成结果加进场景',
          Boolean(placed.place?.ok && placed.afterCount === placed.beforeCount + 1 && (placed.added?.vertices ?? 0) > 0),
          JSON.stringify({ id: placed.place?.id, count: placed.afterCount, vertices: placed.added?.vertices, error: placed.place?.error }));
      } finally {
        mockTripo.close();
      }
    }

    /* ── 运镜 sequence.play：三关键帧必须走到末帧并精确停下 ── */
    const sequence = await cdp.evaluate(`(async () => {
      const before = window.QFrame3D.state;
      const played = await window.QFrame3D.dispatch('sequence.play', {
        keyframes: [
          { yaw: 20, pitch: 15, dist: 2.4, duration: 0 },
          { yaw: 120, pitch: 35, dist: 1.6, duration: 220 },
          { yaw: 300, pitch: -10, dist: 3.1, target: { x: 0.1, y: -0.05, z: 0 }, duration: 220 },
        ],
      });
      const after = window.QFrame3D.state;
      return { played, beforeFrames: before.frames, after, before };
    })()`);
    check('sequence.play 三关键帧走到末帧并精确停住',
      Boolean(sequence.played?.ok && sequence.played.finished === true
        && Math.abs(sequence.after.yaw - 300) < 0.01
        && Math.abs(sequence.after.pitch + 10) < 0.01
        && Math.abs(sequence.after.dist - 3.1) < 0.01
        && sequence.after.frames > sequence.beforeFrames),
      JSON.stringify({ played: sequence.played && { ms: sequence.played.ms, yaw: sequence.played.yaw }, after: { yaw: sequence.after.yaw, pitch: sequence.after.pitch, dist: sequence.after.dist, frames: sequence.after.frames } }));
    const tooLong = await cdp.evaluate(`window.QFrame3D.dispatch('sequence.play', { keyframes: [{ yaw: 0 }, { yaw: 90, duration: 9000 }] })`);
    check('sequence.play 拒绝超过 7 秒的运镜', Boolean(tooLong?.ok === false && /上限/.test(String(tooLong.error || ''))),
      JSON.stringify({ error: tooLong && tooLong.error }));

    /* ── 高斯泼溅背景位：.splat 与 3DGS .ply 两种格式各解析一次，再清掉 ── */
    const splatBytes = Buffer.alloc(32 * 3);
    for (let i = 0; i < 3; i += 1) {
      const base = i * 32;
      splatBytes.writeFloatLE(0.1 * i, base);
      splatBytes.writeFloatLE(-0.05 * i, base + 4);
      splatBytes.writeFloatLE(0, base + 8);
      splatBytes.writeFloatLE(Math.log(0.02), base + 12);
      splatBytes.writeFloatLE(Math.log(0.02), base + 16);
      splatBytes.writeFloatLE(Math.log(0.02), base + 20);
      splatBytes.writeUInt8(200, base + 24);
      splatBytes.writeUInt8(120 + i * 20, base + 25);
      splatBytes.writeUInt8(60, base + 26);
      splatBytes.writeUInt8(230, base + 27);
    }
    const plyProps = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
    const plyHeader = ['ply', 'format binary_little_endian 1.0', 'element vertex 2',
      ...plyProps.map((name) => `property float ${name}`), 'end_header', ''].join('\n');
    const plyStride = plyProps.length * 4;
    const plyBytes = Buffer.alloc(Buffer.byteLength(plyHeader, 'latin1') + 2 * plyStride);
    plyBytes.write(plyHeader, 0, 'latin1');
    let cursorPly = Buffer.byteLength(plyHeader, 'latin1');
    for (let i = 0; i < 2; i += 1) {
      for (const name of plyProps) {
        const value = name === 'scale_0' || name === 'scale_1' || name === 'scale_2' ? -4 : (name === 'x' ? i * 0.1 : 0);
        plyBytes.writeFloatLE(value, cursorPly);
        cursorPly += 4;
      }
    }
    const splatRun = await cdp.evaluate(`(async () => {
      const bridge = window.mcodexBox3D;
      const call = (op, params) => bridge.handle({ id: 0, op, params });
      const before = await call('state', {});
      const dot = await call('splat.load', { base64: ${JSON.stringify(splatBytes.toString('base64'))}, format: 'splat', name: 'verify.splat' });
      const afterDot = await call('state', {});
      const ply = await call('splat.load', { base64: ${JSON.stringify(plyBytes.toString('base64'))}, format: 'ply', name: 'verify.ply' });
      const afterPly = await call('state', {});
      const cleared = await call('splat.clear', {});
      const afterClear = await call('state', {});
      const bad = await call('splat.load', { base64: 'AAAA', format: 'splat' });
      return {
        before: before.splat, dot, afterDot: afterDot.splat,
        ply, afterPly: afterPly.splat,
        cleared, afterClear: afterClear.splat, bad,
      };
    })()`);
    check('背景位初始为空且不伪造',
      Boolean(splatRun.before && splatRun.before.active === false && splatRun.before.count === 0),
      JSON.stringify(splatRun.before));
    check('.splat 背景可解析并挂上',
      Boolean(splatRun.dot?.ok && splatRun.afterDot?.active === true && splatRun.afterDot?.count === 3),
      JSON.stringify({ count: splatRun.afterDot?.count, format: splatRun.afterDot?.format, error: splatRun.dot?.error }));
    check('3DGS .ply 背景可解析并替换旧背景',
      Boolean(splatRun.ply?.ok && splatRun.afterPly?.count === 2 && splatRun.afterPly?.format === 'ply'),
      JSON.stringify({ count: splatRun.afterPly?.count, format: splatRun.afterPly?.format, error: splatRun.ply?.error }));
    check('splat.clear 清掉背景',
      Boolean(splatRun.cleared?.ok && splatRun.afterClear?.active === false && splatRun.afterClear?.count === 0),
      JSON.stringify(splatRun.afterClear));
    check('坏泼溅文件如实报错', Boolean(splatRun.bad?.ok === false && /不是 32 的倍数/.test(String(splatRun.bad.error || ''))),
      JSON.stringify({ error: splatRun.bad?.error }));

    /* ── 3D-BOX 节点与多盒管理：卡片 / 建议词 / 集合下拉 / 增删切换 / 失效引用 ── */
    // 集合落在 dataDir/box3d/boxes.json：先留一份原件，门禁结束原样写回，不污染用户数据
    boxesFile = path.join(dataDir, 'box3d', 'boxes.json');
    boxesBackup = fs.existsSync(boxesFile) ? fs.readFileSync(boxesFile) : null;
    boxesTouched = true;
    const boxesOnDisk = () => {
      if (!fs.existsSync(boxesFile)) return { version: 1, activeId: '', boxes: [] };
      return JSON.parse(fs.readFileSync(boxesFile, 'utf8'));
    };
    // 上一组用例把浮层留在了打开态：先关掉，从「未开窗 + 空集合」的干净前提开始
    await cdp.evaluate(`(() => { window.mcodexCanvas.close3D(); return true; })()`);
    await sleep(400);

    // box.* 是「工具声明 + 主进程处理器」两段：任一段缺项，助手都会拿到未知操作
    const toolSource = fs.readFileSync(path.join(ROOT, 'src', 'tools', 'box3d.ts'), 'utf8');
    const BOX_OPS = ['box.list', 'box.create', 'box.set', 'box.rename', 'box.remove'];
    const declaredBoxOps = BOX_OPS.filter((op) => toolSource.includes("'" + op + "'"));
    check('box.* 集合 op 在 box3d 工具声明里齐全',
      declaredBoxOps.length === BOX_OPS.length, `${declaredBoxOps.length}/${BOX_OPS.length}`);

    const boxSurface = await cdp.evaluate(`(async () => {
      const api3d = window.studio && window.studio.box3d ? window.studio.box3d.box : null;
      const methods = api3d ? ['list', 'create', 'rename', 'remove', 'setActive'].filter((key) => typeof api3d[key] === 'function') : [];
      if (methods.length !== 5) return { methods };
      const empty = await api3d.list();
      const made = await api3d.create('verify-toolbox');
      const renamed = await api3d.rename(made.box.id, 'verify-toolbox-renamed');
      const renamedName = ((await api3d.list()).boxes.find((box) => box.id === made.box.id) || {}).name || '';
      const activated = await api3d.setActive(made.box.id);
      const removed = await api3d.remove(made.box.id);
      const after = await api3d.list();
      const bogus = await api3d.setActive('box-not-exist');
      return {
        methods, empty, made, renamed, renamedName, activated, removed,
        count: (after.boxes || []).length,
        activeId: after.activeId,
        bogus: { ok: bogus.ok, error: bogus.error },
      };
    })()`);
    check('box.* 集合 op 主进程处理器全部可达（建/改名/切/删/列）',
      Boolean(boxSurface.methods.length === 5 && boxSurface.empty?.ok === true && boxSurface.made?.ok
        && boxSurface.renamed?.ok && boxSurface.renamedName === 'verify-toolbox-renamed'
        && boxSurface.activated?.ok && boxSurface.removed?.ok
        && boxSurface.count === 0 && boxSurface.activeId === ''
        && boxSurface.bogus.ok === false && /没有找到 3D-BOX/.test(String(boxSurface.bogus.error || ''))),
      JSON.stringify({ methods: boxSurface.methods, made: boxSurface.made?.box?.name, renamed: boxSurface.renamedName, left: boxSurface.count, bogus: boxSurface.bogus }));

    const nodeCard = await cdp.evaluate(`(() => {
      // 走用户同一条入口：双击画布空白呼出「添加节点」，再点 3D-BOX
      const view = document.getElementById('cvViewport');
      const rect = view.getBoundingClientRect();
      view.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
      const menu = document.getElementById('cvAddMenu');
      const entry = menu.querySelector('button[data-add="box3d"]');
      const menuOpen = menu.classList.contains('show');
      const label = entry ? entry.textContent.trim() : '';
      if (entry) entry.click();
      const box = document.querySelector('.cv-node .cv-box3d');
      if (!box) return { menuOpen, label, found: false };
      const card = box.closest('.cv-node');
      const open = box.querySelector('.cv-box3d-open');
      const title = box.querySelector('.cv-text-try-title');
      const tries = [...box.querySelectorAll('.cv-text-try')].map((el) => el.textContent.trim());
      // 端口挂在节点卡片上（不在节点正文里）：一进一出两个 cv-port
      const ports = card ? [...card.querySelectorAll('.cv-port')].map((el) => el.className) : [];
      return {
        menuOpen, label, found: true,
        nodeId: card ? card.dataset.id : '',
        type: card ? card.querySelector('.hd .ty').textContent.trim() : '',
        svg: Boolean(box.querySelector('.cv-box3d-art svg')),
        headIcon: Boolean(box.closest('.cv-node').querySelector('.hd .cv-hd-ic')?.textContent.trim()),
        headText: (() => { const el = box.closest('.cv-node').querySelector('.hd .nm'); return el ? el.textContent.trim() : ''; })(),
        openText: open ? open.textContent.trim() : '',
        tryTitle: title ? title.textContent.trim() : '',
        tries,
        textarea: Boolean(box.querySelector('textarea.cv-box3d-prompt')),
        compose: Boolean(box.querySelector('.cv-box3d-compose')),
        chips: [...box.querySelectorAll('.cv-box3d-compose .cv-box3d-chip')].map((el) => el.textContent.trim()),
        placeholder: (() => { const ta = box.querySelector('textarea.cv-box3d-prompt'); return ta ? ta.placeholder : ''; })(),
        model: (() => {
          const sel = box.querySelector('select.cv-box3d-model');
          return sel ? [...sel.options].filter((opt) => !opt.disabled).map((opt) => opt.textContent.trim()) : [];
        })(),
        cloudOptions: (() => {
          const sel = box.querySelector('select.cv-box3d-model');
          return sel ? [...sel.options].filter((opt) => opt.value.startsWith('cloud:')).map((opt) => opt.textContent.trim()) : [];
        })(),
        runText: (() => { const el = box.querySelector('.cv-box3d-run'); return el ? el.textContent.trim() : ''; })(),
        ports: ports.length,
        portsIn: ports.filter((name) => /(^|\\s)in(\\s|$)/.test(name)).length,
        portsOut: ports.filter((name) => /(^|\\s)out(\\s|$)/.test(name)).length,
      };
    })()`);
    check('添加节点菜单可创建 3D-BOX 节点',
      Boolean(nodeCard.menuOpen && nodeCard.label === '3D-BOX' && nodeCard.found && nodeCard.type === '3D-BOX'),
      JSON.stringify({ menu: nodeCard.menuOpen, label: nodeCard.label, type: nodeCard.type, id: nodeCard.nodeId }));
    check('3D-BOX 节点卡片元素齐全（图标 / 主按钮 / 尝试标题 / 建议 / 输入框 / 0 入 1 出端口）',
      Boolean(nodeCard.svg && nodeCard.openText === '打开 3D-BOX' && nodeCard.tryTitle === '尝试:'
        && nodeCard.tries.length === 3 && nodeCard.textarea
        && nodeCard.ports === 1 && nodeCard.portsIn === 0 && nodeCard.portsOut === 1),
      JSON.stringify({ svg: nodeCard.svg, open: nodeCard.openText, title: nodeCard.tryTitle, tries: nodeCard.tries.length, ports: `${nodeCard.portsIn}in/${nodeCard.portsOut}out` }));

    check('3D-BOX 节点卡片带节点名标题行（展开图标 + 3D-BOX）',
      Boolean(nodeCard.headIcon && nodeCard.headText === '3D-BOX'),
      JSON.stringify({ icon: nodeCard.headIcon, text: nodeCard.headText }));
    const SUGGESTIONS = ['预演一段城市街头的警匪追车戏', '环绕香水瓶运镜，预演产品广告', '用多个镜头预演古装庭院对峙戏'];
    check('3D-BOX 节点三条建议词逐字一致',
      JSON.stringify(nodeCard.tries) === JSON.stringify(SUGGESTIONS), nodeCard.tries.join(' / '));

    // 创作条：参照画布 3D-BOX 卡片的整条控件（上传 / 画布参考 / 展开 / 描述 / 模型 / 画幅 / 时长 / 生成）
    check('3D-BOX 卡片创作条控件齐全',
      Boolean(nodeCard.compose
        && nodeCard.chips.includes('＋ 上传')
        && nodeCard.chips.some((text) => text.startsWith('▧ 画布参考'))
        && nodeCard.chips.includes('⤢')
        && nodeCard.placeholder === '自由描述想要的场景或影片内容...'
        && nodeCard.model.includes('本地 3D-BOX 预演')
        && nodeCard.cloudOptions.length >= 1
        && nodeCard.cloudOptions.every((text) => /^云端 · /.test(text))
        && nodeCard.chips.includes('▭ 16:9')
        && nodeCard.chips.includes('自动时长 ⌄')
        && nodeCard.runText === '⚡ 生成'),
      JSON.stringify({ chips: nodeCard.chips, placeholder: nodeCard.placeholder, model: nodeCard.model, run: nodeCard.runText }));

    const composeToggle = await cdp.evaluate(`(() => {
      const box = document.querySelector('.cv-node .cv-box3d');
      const chip = (text) => [...box.querySelectorAll('.cv-box3d-chip')].find((el) => el.textContent.trim() === text);
      const ratio = chip('▭ 16:9');
      if (ratio) ratio.click();
      const duration = chip('自动时长 ⌄');
      if (duration) duration.click();
      const expand = chip('⤢');
      if (expand) expand.click();
      return {
        chips: [...box.querySelectorAll('.cv-box3d-chip')].map((el) => el.textContent.trim()),
        expanded: box.querySelector('.cv-box3d-compose').classList.contains('expanded'),
      };
    })()`);
    check('画幅 / 时长可切换，展开按钮真的撑开输入框',
      Boolean(composeToggle.chips.includes('▭ 9:16') && composeToggle.chips.includes('3 秒 ⌄') && composeToggle.expanded),
      JSON.stringify(composeToggle));

    const emptyRun = await cdp.evaluate(`(() => {
      const btn = document.querySelector('.cv-node .cv-box3d .cv-box3d-run');
      if (btn) btn.click();
      return {
        toast: document.getElementById('toast').textContent.trim(),
        open: document.getElementById('cv3DView').classList.contains('show'),
      };
    })()`);
    check('描述为空时点生成只提示，不打开视口',
      Boolean(emptyRun.toast === '先描述要预演的场景或影片内容' && emptyRun.open === false),
      JSON.stringify(emptyRun));

    // 小地图避让：把卡片移到小地图上方，小地图必须整体收成 ▦ 小按钮，卡片按钮才点得到
    const miniFold = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(nodeCard.nodeId)};
      const pick = () => document.querySelector('.cv-node[data-id="' + id + '"]');
      const miniEl = document.getElementById('cvMini');
      const press = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true }));
      const wait = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const read = () => {
        const canvas = document.getElementById('cvMiniCanvas');
        const fold = document.getElementById('cvMiniFold');
        const rect = miniEl.getBoundingClientRect();
        return {
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          folded: miniEl.classList.contains('cv-mini-folded'),
          canvasShown: getComputedStyle(canvas).display !== 'none',
          foldShown: getComputedStyle(fold).display !== 'none',
          foldPointer: getComputedStyle(fold).pointerEvents,
        };
      };
      const target = miniEl.getBoundingClientRect();
      // 上一步「空描述点生成」会把焦点留在输入框里，方向键会被输入框吃掉：
      // 先失焦并选中卡片，再模拟用户用 Shift+方向键搬动节点
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      const first = pick();
      if (first) {
        first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        first.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      }
      await wait();
      let moves = 0;
      for (let i = 0; i < 400; i += 1) {
        const card = pick();
        if (!card) break;
        const rect = card.getBoundingClientRect();
        const needRight = rect.right < target.left + 24;
        const needDown = rect.bottom < target.top + 24;
        if (!needRight && !needDown) break;
        if (needRight) press('ArrowRight');
        if (needDown) press('ArrowDown');
        await wait();
        moves += 1;
      }
      // 收起是 160ms 过渡：等它跑完再量尺寸
      await new Promise((r) => setTimeout(r, 320));
      const card = pick();
      const rect = card ? card.getBoundingClientRect() : { right: 0, bottom: 0 };
      const folded = {
        moves,
        overlap: rect.right > target.left && rect.bottom > target.top && rect.left < target.right && rect.top < target.bottom,
        ...read(),
      };
      // 点 ▦ 手动展开：本次遮挡期间不再自动收起
      document.getElementById('cvMiniFold').click();
      await new Promise((r) => setTimeout(r, 320));
      const expanded = read();
      // 再点 ✕ 收回
      document.getElementById('cvMiniClose').click();
      await new Promise((r) => setTimeout(r, 220));
      for (let i = 0; i < moves; i += 1) {
        press('ArrowLeft');
        press('ArrowUp');
        await wait();
      }
      await new Promise((r) => setTimeout(r, 320));
      return { folded, expanded, back: read() };
    })()`);
    check('卡片压住小地图时整体收成 ▦ 小按钮',
      Boolean(miniFold.folded.overlap && miniFold.folded.folded && miniFold.folded.w <= 34
        && !miniFold.folded.canvasShown && miniFold.folded.foldShown),
      JSON.stringify(miniFold.folded));
    check('点 ▦ 手动展开后不再被自动收起',
      Boolean(!miniFold.expanded.folded && miniFold.expanded.w >= 180 && miniFold.expanded.canvasShown),
      JSON.stringify(miniFold.expanded));
    check('卡片移开后小地图恢复完整展开态',
      Boolean(!miniFold.back.folded && miniFold.back.w >= 180 && miniFold.back.canvasShown),
      JSON.stringify(miniFold.back));

    const SUGGEST = SUGGESTIONS[1];
    const suggestion = await cdp.evaluate(`(() => {
      const box = document.querySelector('.cv-node .cv-box3d');
      const btn = [...box.querySelectorAll('.cv-text-try')].find((el) => el.textContent.trim() === ${JSON.stringify(SUGGEST)});
      if (btn) btn.click();
      const ta = box.querySelector('textarea.cv-box3d-prompt');
      return { clicked: Boolean(btn), value: ta ? ta.value : '', toast: document.getElementById('toast').textContent.trim() };
    })()`);
    check('点建议按钮把文案写进节点 prompt 并提示已填入建议描述',
      Boolean(suggestion.clicked && suggestion.value === SUGGEST && suggestion.toast === '已填入建议描述'),
      JSON.stringify({ value: suggestion.value, toast: suggestion.toast }));

    // 自动保存有节流：读回磁盘才说明文案真的写进了节点数据，而不只是改了 textarea
    await sleep(2400);
    const nodeSaved = await cdp.evaluate(`(async () => {
      const data = await api.canvasLoad(${JSON.stringify(project.id)});
      const nodes = (data && (data.data?.nodes || data.nodes)) || [];
      return nodes.find((item) => item.id === ${JSON.stringify(nodeCard.nodeId)}) || null;
    })()`);
    check('建议词与空 boxId 随自动保存落盘',
      Boolean(nodeSaved && nodeSaved.type === 'box3d' && nodeSaved.prompt === SUGGEST && nodeSaved.boxId === ''),
      JSON.stringify({ type: nodeSaved?.type, prompt: nodeSaved?.prompt, boxId: nodeSaved?.boxId }));
    check('节点带 coverUrl 与 threeDBoxScene 字段（LibTV 同名字段）',
      Boolean(nodeSaved && 'coverUrl' in nodeSaved && 'threeDBoxScene' in nodeSaved
        && nodeSaved.coverUrl === '' && nodeSaved.threeDBoxScene === null),
      JSON.stringify({ coverUrl: nodeSaved?.coverUrl, scene: nodeSaved?.threeDBoxScene }));

    // 云端 3D 模型接口：未配置的服务商要能在节点里选到，点生成如实报缺什么
    const cloudRun = await cdp.evaluate(`(async () => {
      const call = window.studio.box3d.gen3d;
      const status = await call('status', {});
      const providers = (status && status.providers) || [];
      const idle = providers.find((item) => !item.configured);
      if (!idle) return { skipped: true, providers: providers.map((item) => item.provider) };
      const box = document.querySelector('.cv-node .cv-box3d');
      const sel = box.querySelector('select.cv-box3d-model');
      const run = box.querySelector('.cv-box3d-run');
      sel.value = 'cloud:' + idle.provider;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const openedBefore = document.getElementById('cv3DView').classList.contains('show');
      run.click();
      let toastText = '';
      for (let i = 0; i < 80; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        toastText = document.getElementById('toast').textContent.trim();
        if (/未配置|被拒绝|失败/.test(toastText)) break;
      }
      const result = {
        provider: idle.provider,
        note: idle.note || '',
        toast: toastText,
        status: document.getElementById('cv3DStatus').textContent.trim(),
        openedViewport: openedBefore || document.getElementById('cv3DView').classList.contains('show'),
        selected: sel.value,
      };
      // 复位成本地，后面的本地预演断言才不会被云端分支截走
      sel.value = 'local';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return result;
    })()`);
    check('云端 3D 未配置时点生成如实报缺什么，且不打开视口',
      Boolean(!cloudRun.skipped && /未配置/.test(cloudRun.toast || '')
        && !cloudRun.openedViewport && cloudRun.selected === 'cloud:' + cloudRun.provider),
      JSON.stringify(cloudRun));

    // 设置 → 模型接入 → 3D 生成（云端）：四个服务商与保存入口，保存后 Key 只回脱敏串
    const gen3dUi = await cdp.evaluate(`(async () => {
      const call = window.studio.box3d.gen3d;
      const sel = document.getElementById('sGen3dProvider');
      const key = document.getElementById('sGen3dKey');
      const save = document.getElementById('sGen3dSave');
      const status = document.getElementById('sGen3dStatus');
      if (!sel || !key || !save || !status) return { missing: true };
      const options = [...sel.options].map((opt) => opt.textContent.trim());
      sel.value = 'runway';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      key.value = 'sk-verify-gen3d';
      save.click();
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        if (/已保存/.test(status.textContent)) break;
      }
      const after = await call('status', {});
      const saved = ((after && after.providers) || []).find((item) => item.provider === 'runway') || {};
      return {
        options,
        status: status.textContent.trim(),
        configured: Boolean(saved.configured),
        key: saved.key || '',
      };
    })()`);
    check('设置 → 模型接入 有「3D 生成（云端）」四个服务商与保存入口',
      Boolean(!gen3dUi.missing && gen3dUi.options.length === 4
        && gen3dUi.options.includes('Tripo') && gen3dUi.options.includes('ComfyUI（本地）')),
      JSON.stringify(gen3dUi.options || gen3dUi));
    check('保存云端 3D 接口后写盘且 Key 只回脱敏串',
      Boolean(gen3dUi.configured && /····/.test(gen3dUi.key || '') && /已保存/.test(gen3dUi.status || '')),
      JSON.stringify({ key: gen3dUi.key, status: gen3dUi.status }));

    // 集合为空时从卡片入口打开：必须自动建盒并写回节点，而不是只在内存里开个窗
    const autoBox = await cdp.evaluate(`(async () => {
      const open = document.querySelector('.cv-node .cv-box3d .cv-box3d-open');
      if (open) open.click();
      await new Promise((r) => setTimeout(r, 1800));
      const list = await window.studio.box3d.box.list();
      const sel = document.getElementById('cv3DBoxSel');
      const first = (list.boxes || [])[0] || {};
      return {
        shown: document.getElementById('cv3DView').classList.contains('show'),
        info: document.getElementById('cv3DInfo').textContent.trim(),
        count: (list.boxes || []).length,
        boxId: first.id || '',
        name: first.name || '',
        activeId: list.activeId,
        options: sel ? [...sel.options].map((opt) => opt.textContent.trim()) : [],
        selValue: sel ? sel.value : '',
        selDisabled: sel ? sel.disabled : true,
      };
    })()`);
    check('空集合从节点卡片打开会自动建盒并设为当前',
      Boolean(autoBox.shown && autoBox.count === 1 && autoBox.boxId && autoBox.activeId === autoBox.boxId
        && autoBox.selValue === autoBox.boxId && autoBox.selDisabled === false && autoBox.options.length === 1),
      JSON.stringify({ count: autoBox.count, active: autoBox.activeId, options: autoBox.options }));
    check('信息栏前缀标明打开来源 3D-BOX',
      Boolean(autoBox.name && autoBox.info.startsWith('打开来源 3D-BOX：' + autoBox.name)),
      autoBox.info.slice(0, 40));

    await sleep(2400);
    const nodeBound = await cdp.evaluate(`(async () => {
      const data = await api.canvasLoad(${JSON.stringify(project.id)});
      const nodes = (data && (data.data?.nodes || data.nodes)) || [];
      return nodes.find((item) => item.id === ${JSON.stringify(nodeCard.nodeId)}) || null;
    })()`);
    check('自动建盒后节点 boxId 写回并落盘',
      Boolean(nodeBound && nodeBound.boxId === autoBox.boxId),
      JSON.stringify({ boxId: nodeBound?.boxId, box: autoBox.boxId }));
    check('打开 3D-BOX 后节点 threeDBoxScene 写入盒信息',
      Boolean(nodeBound && nodeBound.threeDBoxScene
        && nodeBound.threeDBoxScene.boxId === autoBox.boxId
        && nodeBound.threeDBoxScene.name === autoBox.name
        && typeof nodeBound.threeDBoxScene.updatedAt === 'number'),
      JSON.stringify(nodeBound?.threeDBoxScene || null));

    const cover = await cdp.evaluate(`(async () => {
      const shot = document.getElementById('cv3DShot');
      if (shot) shot.click();
      const measure = async (src) => {
        const img = new Image();
        img.src = src;
        try { await img.decode(); } catch { return { w: 0, h: 0 }; }
        return { w: img.width, h: img.height };
      };
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        const data = await api.canvasLoad(${JSON.stringify(project.id)});
        const nodes = (data && (data.data?.nodes || data.nodes)) || [];
        const found = nodes.find((item) => item.id === ${JSON.stringify(nodeCard.nodeId)});
        if (found && found.coverUrl) {
          return {
            coverUrl: found.coverUrl,
            status: document.getElementById('cv3DStatus').textContent.trim(),
            size: await measure(found.coverUrl),
          };
        }
      }
      return { coverUrl: '', status: document.getElementById('cv3DStatus').textContent.trim(), size: { w: 0, h: 0 } };
    })()`);
    check('导出视口后节点 coverUrl 写入封面',
      Boolean(cover.coverUrl), JSON.stringify({ url: cover.coverUrl }).slice(0, 160));
    // 画幅不是装饰字段：9:16 导出的封面必须是 720×1280
    check('封面按画幅 9:16 裁切为 720×1280',
      Boolean(cover.size && cover.size.w === 720 && cover.size.h === 1280),
      JSON.stringify(cover.size));

    // 有描述时点「生成」：走本地预演（真跑一段环绕运镜），不伪造云端产物
    const previewRun = await cdp.evaluate(`(async () => {
      const btn = document.querySelector('.cv-node .cv-box3d .cv-box3d-run');
      if (btn) btn.click();
      const status = () => document.getElementById('cv3DStatus').textContent.trim();
      for (let i = 0; i < 80; i += 1) {
        await new Promise((r) => setTimeout(r, 200));
        const text = status();
        if (text.startsWith('预演完成') || text.startsWith('预演未完成')) break;
      }
      return { status: status(), frames: window.QFrame3D.debug().frames };
    })()`);
    check('有描述时点生成会真跑一段本地预演运镜',
      Boolean(previewRun.status.startsWith('预演完成') && previewRun.frames > 0),
      JSON.stringify(previewRun));

    await sleep(2400);
    const sceneRound = await cdp.evaluate(`(async () => {
      const data = await api.canvasLoad(${JSON.stringify(project.id)});
      const nodes = (data && (data.data?.nodes || data.nodes)) || [];
      return nodes.find((item) => item.id === ${JSON.stringify(nodeCard.nodeId)}) || null;
    })()`);
    check('画幅 / 时长 / 模型随预演写进 threeDBoxScene 快照',
      Boolean(sceneRound && sceneRound.threeDBoxScene
        && sceneRound.threeDBoxScene.ratio === '9:16'
        && sceneRound.threeDBoxScene.duration === 3
        && sceneRound.threeDBoxScene.model === 'local'
        && sceneRound.threeDBoxScene.prompt === SUGGEST),
      JSON.stringify(sceneRound?.threeDBoxScene || null).slice(0, 200));

    const chrome = await cdp.evaluate(`(() => {
      const byId = (id) => document.getElementById(id);
      const text = (id) => { const el = byId(id); return el ? el.textContent.trim() : ''; };
      const list = byId('cv3DBoxList');
      return {
        sel: Boolean(byId('cv3DBoxSel')),
        create: text('cv3DBoxCreate'),
        all: text('cv3DBoxAll'),
        del: text('cv3DBoxDelete'),
        exit: text('cv3DExit'),
        list: Boolean(list),
        listHidden: Boolean(list && list.hidden),
      };
    })()`);
    check('浮层多盒控件齐全（下拉 / 创建 / 全部 / 删除 / 列表容器 / 退出文案）',
      Boolean(chrome.sel && chrome.create === '创建新 3D-BOX' && chrome.all === '查看全部 3D-BOX'
        && chrome.del === '删除当前 3D-BOX' && chrome.exit === '退出 3D-BOX'
        && chrome.list && chrome.listHidden),
      JSON.stringify(chrome));

    const madeBox = await cdp.evaluate(`(async () => {
      document.getElementById('cv3DBoxCreate').click();
      await new Promise((r) => setTimeout(r, 1800));
      document.getElementById('cv3DBoxAll').click();
      await new Promise((r) => setTimeout(r, 700));
      const list = await window.studio.box3d.box.list();
      const sel = document.getElementById('cv3DBoxSel');
      const rows = [...document.querySelectorAll('#cv3DBoxList .cv-3d-box-row')];
      const note = document.querySelector('#cv3DBoxList .cv-3d-box-note');
      return {
        count: (list.boxes || []).length,
        activeId: list.activeId,
        ids: (list.boxes || []).map((box) => box.id),
        options: sel ? [...sel.options].map((opt) => opt.textContent.trim()) : [],
        selValue: sel ? sel.value : '',
        rows: rows.length,
        rowIds: rows.map((row) => row.dataset.boxId),
        onRows: rows.filter((row) => row.classList.contains('on')).map((row) => row.dataset.boxId),
        panelShown: !document.getElementById('cv3DBoxList').hidden,
        note: note ? note.textContent.trim() : '',
        shown: document.getElementById('cv3DView').classList.contains('show'),
      };
    })()`);
    const diskAfterCreate = boxesOnDisk();
    check('创建新 3D-BOX 后下拉与全部列表同步到两盒',
      Boolean(madeBox.count === 2 && madeBox.options.length === 2 && madeBox.rows === 2
        && madeBox.ids.includes(madeBox.selValue) && madeBox.selValue === madeBox.activeId
        && madeBox.rowIds.includes(madeBox.activeId)
        && madeBox.onRows.length === 1 && madeBox.onRows[0] === madeBox.activeId
        && madeBox.panelShown && /^2 个/.test(madeBox.note) && madeBox.shown),
      JSON.stringify({ count: madeBox.count, options: madeBox.options, rows: madeBox.rows, note: madeBox.note }));
    check('创建后新盒立即落盘为当前盒',
      Boolean(diskAfterCreate && diskAfterCreate.activeId === madeBox.activeId
        && (diskAfterCreate.boxes || []).length === 2),
      JSON.stringify({ activeId: diskAfterCreate?.activeId, boxes: (diskAfterCreate?.boxes || []).length }));

    const switchedBox = await cdp.evaluate(`(async () => {
      const before = await window.studio.box3d.box.list();
      // 切回第一个盒子（节点引用的那个）：下拉改值即走用户同一条 onchange
      const target = before.boxes[0].id;
      const sel = document.getElementById('cv3DBoxSel');
      sel.value = target;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 1800));
      const after = await window.studio.box3d.box.list();
      const rows = [...document.querySelectorAll('#cv3DBoxList .cv-3d-box-row')];
      return {
        target,
        activeId: after.activeId,
        selValue: sel.value,
        onRows: rows.filter((row) => row.classList.contains('on')).map((row) => row.dataset.boxId),
        shown: document.getElementById('cv3DView').classList.contains('show'),
      };
    })()`);
    const diskAfterSwitch = boxesOnDisk();
    check('切换 3D-BOX 后当前盒、下拉与落盘 activeId 一致',
      Boolean(switchedBox.target === autoBox.boxId && switchedBox.activeId === switchedBox.target
        && switchedBox.selValue === switchedBox.target
        && switchedBox.onRows.length === 1 && switchedBox.onRows[0] === switchedBox.target
        && switchedBox.shown
        && diskAfterSwitch && diskAfterSwitch.activeId === switchedBox.target),
      JSON.stringify({ target: switchedBox.target, active: switchedBox.activeId, disk: diskAfterSwitch?.activeId }));

    // 列表行尾的删除按钮：删掉没有节点引用的那个盒子
    const delFree = await cdp.evaluate(`(async () => {
      const rows = [...document.querySelectorAll('#cv3DBoxList .cv-3d-box-row')];
      const row = rows.find((item) => item.dataset.boxId !== ${JSON.stringify(autoBox.boxId)});
      if (!row) return { found: false };
      const targetId = row.dataset.boxId;
      row.querySelector('.cv-3d-box-del').click();
      await new Promise((r) => setTimeout(r, 500));
      const msgShown = document.getElementById('cvConfirmPanel').classList.contains('show');
      const msg = document.getElementById('cvConfirmMsg').textContent.trim();
      document.getElementById('cvConfirmOk').click();
      await new Promise((r) => setTimeout(r, 1800));
      const after = await window.studio.box3d.box.list();
      const sel = document.getElementById('cv3DBoxSel');
      return {
        found: true, targetId, msg, msgShown,
        count: (after.boxes || []).length,
        activeId: after.activeId,
        toast: document.getElementById('toast').textContent.trim(),
        options: sel ? [...sel.options].map((opt) => opt.textContent.trim()) : [],
      };
    })()`);
    const diskAfterFree = boxesOnDisk();
    check('删除无引用 3D-BOX 成功并回退到剩余盒',
      Boolean(delFree.found && delFree.targetId !== autoBox.boxId && delFree.msgShown
        // 无引用时确认文案里不该出现「N 个节点引用它」
        && !delFree.msg.includes('个节点引用它') && delFree.count === 1
        && delFree.activeId === autoBox.boxId && delFree.options.length === 1
        && delFree.toast.startsWith('已删除')
        && diskAfterFree && (diskAfterFree.boxes || []).length === 1
        && diskAfterFree.activeId === autoBox.boxId),
      JSON.stringify({ toast: delFree.toast, msg: delFree.msg, count: delFree.count, active: delFree.activeId, expect: autoBox.boxId }));

    const delUsed = await cdp.evaluate(`(async () => {
      document.getElementById('cv3DBoxDelete').click();
      await new Promise((r) => setTimeout(r, 500));
      const msgShown = document.getElementById('cvConfirmPanel').classList.contains('show');
      const msg = document.getElementById('cvConfirmMsg').textContent.trim();
      document.getElementById('cvConfirmOk').click();
      await new Promise((r) => setTimeout(r, 1800));
      const after = await window.studio.box3d.box.list();
      const sel = document.getElementById('cv3DBoxSel');
      return {
        msg, msgShown,
        count: (after.boxes || []).length,
        activeId: after.activeId,
        toast: document.getElementById('toast').textContent.trim(),
        options: sel ? [...sel.options].map((opt) => opt.textContent.trim()) : [],
      };
    })()`);
    check('删除被引用 3D-BOX 时二次确认并提示资源交接信息缺失',
      Boolean(delUsed.msgShown && /1 个节点引用它/.test(delUsed.msg)
        && delUsed.count === 0 && delUsed.activeId === ''
        && delUsed.toast === '资源交接信息缺失或已过期，请返回 3D-BOX 重新导出'
        && delUsed.options.length === 1 && delUsed.options[0] === '暂无 3D-BOX'),
      JSON.stringify({ msg: delUsed.msg, toast: delUsed.toast, count: delUsed.count, options: delUsed.options }));

    // 节点 boxId 指向已删除的盒子：只提示、不静默新建，也不假装打开
    const stale = await cdp.evaluate(`(async () => {
      window.mcodexCanvas.close3D();
      await new Promise((r) => setTimeout(r, 500));
      const closed = !document.getElementById('cv3DView').classList.contains('show');
      document.getElementById('toast').textContent = '';
      const open = document.querySelector('.cv-node .cv-box3d .cv-box3d-open');
      if (open) open.click();
      await new Promise((r) => setTimeout(r, 1800));
      const after = await window.studio.box3d.box.list();
      return {
        closed,
        toast: document.getElementById('toast').textContent.trim(),
        count: (after.boxes || []).length,
        shown: document.getElementById('cv3DView').classList.contains('show'),
      };
    })()`);
    const diskAfterStale = boxesOnDisk();
    check('节点 boxId 失效时提示资源交接缺失且不静默新建',
      Boolean(stale.closed && stale.toast === '资源交接信息缺失或已过期，请返回 3D-BOX 重新导出'
        && stale.count === 0 && !stale.shown
        && diskAfterStale && (diskAfterStale.boxes || []).length === 0),
      JSON.stringify({ closed: stale.closed, toast: stale.toast, count: stale.count, shown: stale.shown }));

    check('全程无渲染脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' | '));
  } finally {
    try { for (const id of projects) await cdp?.evaluate(`api.deleteProject(${JSON.stringify(id)})`); } catch { /* 清理失败不掩盖结果 */ }
    try {
      // 还原 3D-BOX 集合：有原件写回原件，本来没有就清掉门禁生成的，用户数据不留痕
      if (boxesTouched && boxesFile) {
        if (boxesBackup) fs.writeFileSync(boxesFile, boxesBackup);
        else if (fs.existsSync(boxesFile)) fs.unlinkSync(boxesFile);
      }
    } catch { /* 还原失败不掩盖结果 */ }
    try { cdp?.close(); } catch { /* 已关闭 */ }
    child.kill();
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('验证失败：', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
