/**
 * 桌面精灵验证：素材齐备、抠像透明、节奏与素材时长对齐、单击/双击判定、暂停。
 *
 * 用法：node scripts/verify-pet.mjs
 * 前置：先跑 node scripts/video2pet.mjs 生成 assets/pet/anim/**。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ANIM_DIR = path.join(ROOT, 'src/desktop/renderer/assets/pet/anim');
const PROFILE = path.join(ROOT, '.verify-pet-profile');
const STATES = ['think', 'work', 'happy', 'angry', 'sad', 'joy', 'celebrate', 'greet'];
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
    send,
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate 失败');
      return response.result?.result?.value;
    },
  };
}

/** 素材层断言：meta.json 与帧条齐备、帧数与时长相符 */
function checkAssets() {
  const missing = [];
  const broken = [];
  for (const state of STATES) {
    const metaPath = path.join(ANIM_DIR, state, 'meta.json');
    if (!fs.existsSync(metaPath)) { missing.push(state); continue; }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    for (const variant of meta.variants || []) {
      if (!(variant.frames > 0)) broken.push(`${state}/${variant.id} frames`);
      const expect = Math.round((variant.frames / variant.fps) * 1000);
      if (Math.abs(expect - variant.durationMs) > 60) broken.push(`${state}/${variant.id} duration`);
      if (!['0', '2'].includes(String(variant.fade))) broken.push(`${state}/${variant.id} fade`);
      for (const strip of variant.strips || []) {
        const file = path.join(ANIM_DIR, state, strip.file);
        if (!fs.existsSync(file) || fs.statSync(file).size < 1024) broken.push(`${state}/${strip.file}`);
      }
    }
  }
  check('8 个状态素材齐备', missing.length === 0, missing.length ? `缺 ${missing.join(',')}` : '');
  check('帧数与时长自洽、帧条非空', broken.length === 0, broken.join(' '));
  const bytes = STATES.reduce((sum, state) => {
    const dir = path.join(ANIM_DIR, state);
    if (!fs.existsSync(dir)) return sum;
    return sum + fs.readdirSync(dir).reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0);
  }, 0);
  check('素材总量 ≤ 8MB', bytes <= 8 * 1024 * 1024, `${(bytes / 1024 / 1024).toFixed(2)}MB`);
}

/** 数据目录候选：优先跟随用户设置的 data-dir.json 指针，再退回默认目录 */
function dataDirs() {
  const home = os.homedir();
  const dirs = [];
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  try {
    const pointer = JSON.parse(fs.readFileSync(path.join(appData, 'mCodex', 'data-dir.json'), 'utf8'));
    if (pointer && typeof pointer.dir === 'string' && path.isAbsolute(pointer.dir)) dirs.push(pointer.dir);
  } catch { /* 没有自定义数据目录 */ }
  dirs.push(path.join(home, 'Documents', 'mCodex Studio'), path.join(home, 'Documents', 'mCodex-Studio'));
  return dirs;
}

/** 找到数据目录下的文件（dataDir 可能被用户改过，做几处候选探测） */
function findDataFile(name) {
  return dataDirs().map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file)) || null;
}

async function main() {
  checkAssets();

  // 验证跑在真实数据目录里：pet.json 与 settings.json 都可能被断言改动，先备份、结束前还原
  const petState = findDataFile('pet.json');
  const petBackup = petState ? fs.readFileSync(petState, 'utf8') : null;
  const settingsFile = findDataFile('settings.json');
  const settingsBackup = settingsFile ? fs.readFileSync(settingsFile, 'utf8') : null;
  // 上一轮若把精灵关掉了，本次验证先临时打开（结束前整体还原），否则桌宠窗口根本不会创建
  if (settingsFile && settingsBackup !== null) {
    try {
      const parsed = JSON.parse(settingsBackup);
      if (!parsed.pet || parsed.pet.enabled !== true) {
        parsed.pet = { ...(parsed.pet || {}), enabled: true };
        fs.writeFileSync(settingsFile, JSON.stringify(parsed, null, 2), 'utf8');
      }
    } catch { /* 设置文件损坏时交给主进程兜底 */ }
  }

  const debugPort = await freePort();
  const profile = path.join(PROFILE, String(debugPort));
  const executable = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const child = spawn(executable, [ROOT, '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  let cdp;
  let studio;
  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('pet.html'));
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch { /* 等待启动 */ }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('桌宠窗口未在 30 秒内开放调试页面');
    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1200);

    // 主窗口另开一条 CDP：设置页 DOM 与「单击/双击 → 助手预填」只能在主窗口里取证
    const allPages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(2000) }).then((res) => res.json());
    const studioPage = allPages.find((item) => item.url.includes('studio.html'));
    if (!studioPage) throw new Error('主窗口未开放调试页面');
    studio = cdpClient(studioPage.webSocketDebuggerUrl);
    await studio.ready;

    const boot = await cdp.evaluate(`(() => ({
      state: window.__petDebug ? window.__petDebug.getState() : null,
      hasCanvas: Boolean(document.getElementById('anim')),
      width: window.innerWidth,
      debug: Boolean(window.__petDebug),
    }))()`);
    check('桌宠渲染层就绪', boot?.debug && boot?.hasCanvas, JSON.stringify(boot));

    // 逐状态：进入 → 采样画布透明度与角色覆盖率
    const samples = [];
    for (const state of STATES) {
      await cdp.evaluate(`window.__petDebug.setState(${JSON.stringify(state)}); true`);
      await sleep(600);
      const shot = await cdp.evaluate(`(() => {
        const c = document.getElementById('anim');
        if (c.hidden) return { hidden: true };
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        const at = (x, y) => d[(y * c.width + x) * 4 + 3];
        let solid = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 16) solid += 1;
        return {
          hidden: false,
          corners: [at(2, 2), at(c.width - 3, 2), at(2, c.height - 3), at(c.width - 3, c.height - 3)],
          cover: solid / (c.width * c.height),
        };
      })()`);
      samples.push({ state, ...shot });
    }
    const opaque = samples.filter((s) => s.hidden || s.corners?.some((a) => a > 16));
    check('各状态抠像透明（四角无底色残留）', opaque.length === 0, JSON.stringify(samples.map((s) => [s.state, s.corners])));
    const empty = samples.filter((s) => !s.hidden && s.cover < 0.04);
    check('各状态画布有角色内容', empty.length === 0, empty.map((s) => `${s.state}:${(s.cover * 100).toFixed(1)}%`).join(' '));

    // 帧率：work 连播 500ms 应推进约 12 帧
    await cdp.evaluate(`window.__petDebug.setState('work'); true`);
    await sleep(400);
    const f1 = await cdp.evaluate(`window.__petDebug.getFrame()`);
    await sleep(500);
    const f2 = await cdp.evaluate(`window.__petDebug.getFrame()`);
    check('帧率 24fps（500ms 内推进 11–13 帧）', f2 - f1 >= 11 && f2 - f1 <= 13, `${f1} → ${f2}`);

    // 节奏：greet 播放时长与素材时长 + 收尾一致
    await cdp.evaluate(`window.__petDebug.setState('idle'); true`);
    await sleep(200);
    const timing = await cdp.evaluate(`(async () => {
      await window.__petDebug.setState('greet');
      return window.__petDebug.getTiming();
    })()`);
    const startAt = Date.now();
    let fellBack = false;
    for (let i = 0; i < 70; i += 1) {
      await sleep(100);
      const state = await cdp.evaluate(`window.__petDebug.getState()`);
      if (state === 'idle') { fellBack = true; break; }
    }
    const elapsed = Date.now() - startAt;
    const expect = (timing?.durationMs || 0) + 140;
    check('greet 时长与素材一致（±300ms）', fellBack && Math.abs(elapsed - expect) <= 300, `实测 ${elapsed}ms / 期望 ${expect}ms`);

    // 单击：立即不应切 greet，220ms 后应切
    await cdp.evaluate(`(() => {
      const s = document.getElementById('sprite');
      s.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 120, screenY: 120 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, screenX: 120, screenY: 120 }));
      return true;
    })()`);
    await sleep(100);
    const clickEarly = await cdp.evaluate(`window.__petDebug.getState()`);
    await sleep(260);
    const clickLate = await cdp.evaluate(`window.__petDebug.getState()`);
    check('单击 220ms 后才触发打招呼', clickEarly !== 'greet' && clickLate === 'greet', `${clickEarly} → ${clickLate}`);

    // 双击：不残留 greeting
    await cdp.evaluate(`window.__petDebug.setState('idle'); true`);
    await sleep(150);
    await cdp.evaluate(`(() => {
      const s = document.getElementById('sprite');
      s.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 120, screenY: 120 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, screenX: 120, screenY: 120 }));
      s.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0 }));
      return true;
    })()`);
    await sleep(420);
    const afterDouble = await cdp.evaluate(`window.__petDebug.getState()`);
    check('双击不再残留打招呼状态', afterDouble !== 'greet', `state=${afterDouble}`);

    // 暂停：暂停 300ms 帧序号不前进
    await cdp.evaluate(`window.__petDebug.setState('work'); window.__petDebug.pause(); true`);
    await sleep(150);
    const p1 = await cdp.evaluate(`window.__petDebug.getFrame()`);
    await sleep(320);
    const p2 = await cdp.evaluate(`window.__petDebug.getFrame()`);
    await cdp.evaluate(`window.__petDebug.resume(); true`);
    await sleep(300);
    const p3 = await cdp.evaluate(`window.__petDebug.getFrame()`);
    check('暂停期间帧不前进、恢复后继续', p1 === p2 && p3 > p2, `${p1}/${p2}/${p3}`);

    // 四档尺寸：切换后画布仍要画出角色，不能因为缩放变成空白
    const sizeShots = [];
    for (const target of [64, 256, 512, 128]) {
      await cdp.evaluate(`window.studio.pet.resize(${target}); window.__petDebug.setState('think'); true`);
      let inner = 0;
      for (let i = 0; i < 20; i += 1) {
        await sleep(100);
        inner = await cdp.evaluate('window.innerWidth');
        if (inner === target) break;
      }
      const cover = await cdp.evaluate(`(() => {
        const c = document.getElementById('anim');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let solid = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 16) solid += 1;
        return Number((solid / (c.width * c.height)).toFixed(3));
      })()`);
      sizeShots.push([target, inner, cover]);
    }
    check('四档尺寸下窗口尺寸同步且都有画面', sizeShots.every(([target, inner, cover]) => inner === target && cover > 0.04), JSON.stringify(sizeShots));

    // 渲染占用：播放中 6s 内渲染进程 TaskDuration 占比
    await cdp.send('Performance.enable');
    const metric = async () => {
      const res = await cdp.send('Performance.getMetrics');
      const row = (res.result?.metrics || []).find((m) => m.name === 'TaskDuration');
      return row ? row.value : 0;
    };
    await cdp.evaluate(`window.__petDebug.setState('work'); true`);
    const t1 = await metric();
    await sleep(6000);
    const t2 = await metric();
    const cpuPct = ((t2 - t1) / 6) * 100;
    check('播放中渲染占用 < 30%', cpuPct < 30, `${cpuPct.toFixed(1)}%`);

    // 交互接线（静态）：透明置顶窗无法被系统截图/深链，右键菜单只能在真实屏幕上肉眼确认，
    // 这里断言渲染层与主进程的接线完整，配合上面的单击/双击运行时断言一起构成证据链。
    const petJs = fs.readFileSync(path.join(ROOT, 'src/desktop/renderer/pet.js'), 'utf8');
    const petTs = fs.readFileSync(path.join(ROOT, 'src/desktop/pet.ts'), 'utf8');
    const wire = {
      contextmenu: /addEventListener\('contextmenu'[\s\S]{0,160}api\?\.menu\(\)/.test(petJs),
      dblclick: /addEventListener\('dblclick'[\s\S]{0,220}api\.click\('double'\)/.test(petJs),
      singleClick: /api\.click\('single'\)/.test(petJs),
      dragGate: /Math\.abs\(dx\) \+ Math\.abs\(dy\) > 3/.test(petJs),
      nativeMenu: /Menu\.buildFromTemplate/.test(petTs) && /'pet:action'/.test(petTs),
      menuPause: /'pet:pause'/.test(petTs) && /'pet:resume'/.test(petTs),
      menuGate: /if \(!config\.contextMenu\) return;/.test(petTs),
      configIpc: /pet:config/.test(petTs) && /pet:click/.test(petTs) && /pet:reset-position/.test(petTs),
    };
    check('右键菜单/拖动/单击双击分发/菜单期间暂停 接线完整', Object.values(wire).every(Boolean), JSON.stringify(wire));

    // ── 设置模块：配置驱动（pet:config / 设置页 DOM / 显隐 / 尺寸 / 复位 / 对话入口 / 落盘）──
    const CONFIG_KEYS = ['enabled', 'size', 'alwaysOnTop', 'pauseWhenHidden', 'contextMenu', 'clickAction', 'dblclickAction', 'name', 'greeting'];
    const petConfig = await cdp.evaluate(`window.studio.pet.config()`);
    const configOk = Boolean(petConfig)
      && CONFIG_KEYS.every((key) => petConfig[key] !== undefined)
      && [64, 128, 256, 512].includes(petConfig.size)
      && ['greet', 'assistant', 'none'].includes(petConfig.clickAction)
      && ['float', 'main', 'assistant', 'none'].includes(petConfig.dblclickAction);
    check('pet:config 返回 9 个合法字段', configOk, JSON.stringify(petConfig));

    const dom = await studio.evaluate(`(() => {
      const page = document.querySelector('[data-settings-page="pet"]');
      const nav = document.querySelector('[data-settings-target="pet"]');
      const ids = ['sPetEnabled', 'sPetSize', 'sPetAlwaysOnTop', 'sPetPauseHidden', 'sPetContextMenu',
        'sPetClick', 'sPetDblclick', 'sPetName', 'sPetGreeting', 'sPetReset'];
      return {
        page: Boolean(page),
        nav: Boolean(nav),
        rows: page ? page.querySelectorAll('.settings-row').length : 0,
        ids: page ? ids.filter((id) => page.querySelector('#' + id)).length : 0,
      };
    })()`);
    check('设置页有「桌面精灵」分区与 10 行控件',
      dom && dom.page && dom.nav && dom.rows === 10 && dom.ids === 10, JSON.stringify(dom));

    /** 走设置页同一条保存链路写 pet 配置（主进程保存后立即应用） */
    const savePet = async (patch) => {
      const base = await cdp.evaluate(`window.studio.pet.config()`);
      const next = { ...base, ...patch };
      const res = await studio.evaluate(`window.studio.saveSettings({ pet: ${JSON.stringify(next)} })`);
      if (!res || res.ok === false) throw new Error('保存桌面精灵设置失败：' + JSON.stringify(res));
      return next;
    };

    await savePet({ enabled: false });
    await sleep(800);
    const hiddenState = await cdp.evaluate(`window.studio.pet.state()`);
    await savePet({ enabled: true });
    await sleep(1200);
    const shownState = await cdp.evaluate(`window.studio.pet.state()`);
    // 用主进程的窗口可见性取证：pet 窗口关掉了 backgroundThrottling，页面 visibilityState 不一定跟着变
    check('关闭「显示桌面精灵」后隐藏、重新打开后恢复',
      hiddenState.visible === false && shownState.visible === true,
      `隐藏=${JSON.stringify(hiddenState)} 恢复=${JSON.stringify(shownState)}`);

    await savePet({ size: 256 });
    let settingWidth = 0;
    for (let i = 0; i < 30; i += 1) {
      await sleep(100);
      settingWidth = await cdp.evaluate('window.innerWidth');
      if (settingWidth === 256) break;
    }
    const stateAfterSize = await cdp.evaluate(`window.studio.pet.state()`);
    check('设置页改尺寸到 256 立即生效', settingWidth === 256 && stateAfterSize.size === 256,
      `${settingWidth}/${JSON.stringify(stateAfterSize)}`);

    await cdp.evaluate(`window.studio.pet.resetPosition(); true`);
    await sleep(600);
    const pos = await cdp.evaluate(`({
      x: window.screenX, y: window.screenY,
      w: window.outerWidth, h: window.outerHeight,
      aw: window.screen.availWidth, ah: window.screen.availHeight,
    })`);
    const inWorkArea = pos && pos.x >= 0 && pos.y >= 0
      && pos.x + pos.w <= pos.aw && pos.y + pos.h <= pos.ah;
    check('「复位位置」把精灵放回主屏工作区', inWorkArea, JSON.stringify(pos));

    // 对话入口：双击行为切到「打开助手」，双击后主窗口收到预填并打开助手面板
    await savePet({ dblclickAction: 'assistant', greeting: '验证问候' });
    await studio.evaluate(`(() => {
      window.__petPrefill = null;
      window.studio.onAssistantPrefill((payload) => { window.__petPrefill = payload; });
      return true;
    })()`);
    await cdp.evaluate(`(() => {
      const sprite = document.getElementById('sprite');
      sprite.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 60, screenY: 60 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, screenX: 60, screenY: 60 }));
      sprite.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0 }));
      return true;
    })()`);
    await sleep(1200);
    const dialogue = await studio.evaluate(`({
      text: window.__petPrefill && window.__petPrefill.text,
      panel: document.getElementById('agentPanel').classList.contains('show'),
      value: document.getElementById('assistantInput').value,
    })`);
    check('双击精灵打开助手并预填问候语（不自动发送）',
      Boolean(dialogue) && dialogue.panel && dialogue.text === '验证问候' && dialogue.value === '验证问候',
      JSON.stringify(dialogue));

    // 双击行为 = 小助手窗口：应弹出独立的 detached 助手窗口，并带上问候语草稿
    await savePet({ dblclickAction: 'float' });
    await cdp.evaluate(`(() => {
      document.getElementById('sprite').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0 }));
      return true;
    })()`);
    let floatPage = null;
    for (let i = 0; i < 30; i += 1) {
      await sleep(300);
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        floatPage = pages.find((item) => item.url.includes('assistant=detached'));
        if (floatPage) break;
      } catch { /* 窗口还在加载 */ }
    }
    let floatDraft = '';
    if (floatPage) {
      const floatClient = cdpClient(floatPage.webSocketDebuggerUrl);
      await floatClient.ready;
      await sleep(900);
      floatDraft = await floatClient.evaluate(`document.getElementById('assistantInput') ? document.getElementById('assistantInput').value : ''`);
      floatClient.close();
    }
    check('双击精灵弹出独立小助手窗口并预填问候语', Boolean(floatPage) && floatDraft === '验证问候',
      `${floatPage ? '已弹出' : '未弹出'} / 草稿=${JSON.stringify(floatDraft)}`);

    // 落盘：设置写进 settings.json 的 pet 字段，重启后由 readSettings 读回
    await savePet({ name: '验证精灵', greeting: '设置页验证问候' });
    await sleep(300);
    const persistedFile = findDataFile('settings.json');
    const persisted = persistedFile ? JSON.parse(fs.readFileSync(persistedFile, 'utf8')) : null;
    check('设置写入 settings.json 的 pet 字段',
      Boolean(persisted && persisted.pet && persisted.pet.name === '验证精灵' && persisted.pet.greeting === '设置页验证问候'),
      persistedFile || '未找到 settings.json');

    check('无渲染脚本异常', cdp.errors.length === 0 && studio.errors.length === 0,
      cdp.errors.concat(studio.errors).slice(0, 2).join(' | '));
  } finally {
    try { cdp?.close(); } catch { /* 忽略关闭异常 */ }
    try { studio?.close(); } catch { /* 忽略关闭异常 */ }
    child.kill();
    if (petState && petBackup !== null) {
      try { fs.writeFileSync(petState, petBackup, 'utf8'); } catch { /* 还原失败不阻塞 */ }
    }
    if (settingsFile && settingsBackup !== null) {
      try { fs.writeFileSync(settingsFile, settingsBackup, 'utf8'); } catch { /* 还原失败不阻塞 */ }
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`验证异常：${error.message}`);
  process.exit(1);
});
