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

/** 找到桌宠状态文件位置（dataDir 可能被用户改过，做几处候选探测） */
function findPetState() {
  const home = os.homedir();
  const candidates = [
    path.join(home, 'Documents', 'mCodex Studio', 'pet.json'),
    path.join(home, 'Documents', 'mCodex-Studio', 'pet.json'),
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

async function main() {
  checkAssets();

  const petState = findPetState();
  const backup = petState ? fs.readFileSync(petState, 'utf8') : null;

  const debugPort = await freePort();
  const profile = path.join(PROFILE, String(debugPort));
  const executable = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const child = spawn(executable, [ROOT, '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  let cdp;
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
      dblclick: /addEventListener\('dblclick'[\s\S]{0,160}api\?\.openMain\(\)/.test(petJs),
      dragGate: /Math\.abs\(dx\) \+ Math\.abs\(dy\) > 3/.test(petJs),
      nativeMenu: /Menu\.buildFromTemplate/.test(petTs) && /'pet:action'/.test(petTs),
      menuPause: /'pet:pause'/.test(petTs) && /'pet:resume'/.test(petTs),
    };
    check('右键菜单/拖动/双击/菜单期间暂停 接线完整', Object.values(wire).every(Boolean), JSON.stringify(wire));

    check('无渲染脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' | '));
  } finally {
    try { cdp?.close(); } catch { /* 忽略关闭异常 */ }
    child.kill();
    if (petState && backup !== null) {
      try { fs.writeFileSync(petState, backup, 'utf8'); } catch { /* 还原失败不阻塞 */ }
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
