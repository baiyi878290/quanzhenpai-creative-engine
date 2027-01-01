/**
 * 画布节点系统门禁（A 组）
 *
 * 真机窗口 + 独立 user-data-dir（不碰真实数据目录）拉起「全帧引擎」，用 CDP 驱动画布页，断言：
 *   (a) 10 类节点都能从「全部功能」面板创建
 *   (b) 三处入口（全部功能 / 画布空白右键菜单 / 添加节点菜单）的清单数量与顺序一致
 *   (c) 对齐 6 种 + 分布 2 种对多个节点生效，并且进了撤销栈（Ctrl+Z 能回到对齐前）
 *   (d) Ctrl+K 能定位到指定节点：结果选中、节点居中、带 1.2 秒高亮类
 *   (e) 空画布显示 3 张起步卡片，创建 1 个节点后立刻消失
 *   (f) 选中 2 个以上节点后，节点右键菜单里出现对齐 6 项 + 分布 2 项，能执行并进撤销栈
 *   (g) 只选中 1 个节点时，这 8 项全部置灰并给出 title 说明（点了也不会改坐标）
 *
 * 为什么不用静态断言：这五项都是「DOM 生成 + 事件接线」的活，
 * 只有真跑一遍才能证明三处清单是同一份数据、快捷键真的挂在画布页上。
 *
 * 跑法：node scripts/verify-canvas-nodes.mjs
 * 退出码：0 = 全部通过；1 = 有断言失败
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const APP_TITLE = '全帧引擎';
const PROFILE_ROOT = path.join(os.tmpdir(), 'mcodex-verify-canvas-nodes');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ───────────────── 进程 / 端口 ───────────────── */

function runPs(script, { timeout = 30000 } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
  try {
    return execFileSync('powershell', args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
      .replace(/^\uFEFF/, '')
      .trim();
  } catch {
    return '';
  }
}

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
  let id = 0;
  const ready = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const callId = ++id;
    const timer = setTimeout(() => {
      pending.delete(callId);
      reject(new Error(`CDP ${method} ${Math.round(timeoutMs / 1000)}秒超时`));
    }, timeoutMs);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    close: () => ws.close(),
    evaluate: async (expression, timeoutMs = 60000) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
      if (response.result?.exceptionDetails) {
        throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      }
      return response.result?.result?.value;
    },
  };
}

/* ───────────────── 页面内埋点 ───────────────── */

const PAGE_HELPERS = `(() => {
  const S = (window.__cvVerify = window.__cvVerify || {});
  S.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  S.nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(true)));

  /** 节点几何：left/top 是节点数据里的世界坐标，宽高来自实测 */
  S.nodes = () => [...document.querySelectorAll('.cv-node')].map((el) => ({
    id: el.dataset.id,
    x: parseFloat(el.style.left) || 0,
    y: parseFloat(el.style.top) || 0,
    w: el.offsetWidth || 0,
    h: el.offsetHeight || 0,
  }));

  /** 节点类型走助手公开接口 listReferences（返回 type 字段），不读内部闭包 */
  S.types = async () => {
    const list = await window.mcodexCanvas.listReferences();
    return list.map((item) => item.type);
  };

  /** 从「全部功能」面板点一个节点类型 */
  S.createFromAllf = async (type) => {
    const open = document.getElementById('cvAllFunc');
    if (!open) return { ok: false, reason: '没有 #cvAllFunc 按钮' };
    open.click();
    // 面板内容要等 canvas/uiData.js 注入完成才渲染，这里轮询而不是死等一个固定毫秒数
    let btn = null;
    for (let i = 0; i < 40; i += 1) {
      btn = document.querySelector('#cvAllfNodes [data-node-type="' + type + '"]');
      if (btn) break;
      await S.sleep(100);
    }
    if (!btn) return { ok: false, reason: '全部功能面板没有 ' + type + ' 入口' };
    btn.click();
    await S.sleep(240);
    return { ok: true };
  };

  /** 只检查入口是否存在（不点击：导入类会拉起系统文件对话框） */
  S.hasAllfEntry = async (type) => {
    document.getElementById('cvAllFunc').click();
    for (let i = 0; i < 40; i += 1) {
      if (document.querySelector('#cvAllfNodes [data-node-type="' + type + '"]')) return true;
      await S.sleep(100);
    }
    return false;
  };

  /** 读三处清单（全部功能面板要先打开才有 DOM） */
  S.readLists = async () => {
    document.getElementById('cvAllFunc').click();
    for (let i = 0; i < 40; i += 1) {
      if (document.querySelector('#cvAllfNodes [data-node-type]')) break;
      await S.sleep(100);
    }
    const read = (sel) => [...document.querySelectorAll(sel + ' [data-node-type]')].map((b) => b.dataset.nodeType);
    const out = {
      allf: read('#cvAllfNodes'),
      canvas: read('#cvCanvasNew'),
      add: read('#cvAddNodes'),
    };
    document.getElementById('cvAllfClose').click();
    await S.sleep(80);
    return out;
  };

  /** 空白处右键：mousedown(button=2) 落在 #cvViewport 上才会开画布菜单 */
  S.openCanvasMenu = () => {
    const vp = document.getElementById('cvViewport');
    const box = vp.getBoundingClientRect();
    vp.dispatchEvent(new MouseEvent('mousedown', {
      button: 2, buttons: 2, clientX: box.left + 10, clientY: box.bottom - 10, bubbles: true, cancelable: true,
    }));
    return document.getElementById('cvCanvasMenu').classList.contains('show');
  };

  S.align = (id) => {
    if (!S.openCanvasMenu()) return { ok: false, reason: '画布右键菜单没打开' };
    const btn = document.querySelector('#cvCanvasAlign [data-align-act="' + id + '"]');
    if (!btn) return { ok: false, reason: '菜单里没有对齐项 ' + id };
    const disabled = btn.disabled;
    if (disabled) return { ok: false, reason: '对齐项 ' + id + ' 处于禁用态（选中数不足或节点被锁定）' };
    btn.click();
    return { ok: true };
  };

  /** 节点右键菜单：对着第 index 个节点派发 contextmenu（节点自己绑了监听，走的就是真实入口） */
  S.openNodeMenu = (index) => {
    const el = [...document.querySelectorAll('.cv-node')][index || 0];
    if (!el) return { ok: false, reason: '画布上没有节点' };
    const box = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: box.left + 12, clientY: box.top + 10,
    }));
    const menu = document.getElementById('cvMenu');
    return { ok: menu.classList.contains('show'), id: el.dataset.id };
  };

  /** 只选中一个节点：mousedown 走节点自己的选择逻辑（不带 Ctrl / Shift） */
  S.selectOne = (index) => {
    const el = [...document.querySelectorAll('.cv-node')][index || 0];
    if (!el) return false;
    const box = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('mousedown', {
      button: 0, buttons: 1, bubbles: true, cancelable: true,
      clientX: box.left + 8, clientY: box.top + 8,
    }));
    document.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
    return true;
  };

  /** 读节点右键菜单里的对齐 / 分布两组 */
  S.nodeMenuAlign = () => {
    const read = (sel) => [...document.querySelectorAll(sel + ' [data-align-act]')].map((btn) => ({
      act: btn.dataset.alignAct,
      label: btn.textContent,
      disabled: btn.disabled,
      title: btn.title,
    }));
    return { align: read('#cvNodeAlign'), dist: read('#cvNodeDist'), open: document.getElementById('cvMenu').classList.contains('show') };
  };

  S.key = (target, init) => {
    const el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, init)));
    return true;
  };

  S.selectAll = () => S.key(document, { key: 'a', ctrlKey: true });
  S.undo = () => S.key(document, { key: 'z', ctrlKey: true });
  return true;
})()`;

/* ───────────────── 断言收集 ───────────────── */

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` → ${detail}` : ''}`);
}

async function main() {
  const executable = process.env.VERIFY_EXE
    ? path.resolve(ROOT, process.env.VERIFY_EXE)
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];
  if (!fs.existsSync(executable)) throw new Error(`找不到可执行文件：${executable}`);

  const debugPort = await freePort();
  const profile = path.join(PROFILE_ROOT, String(debugPort));
  fs.mkdirSync(profile, { recursive: true });

  console.log('画布节点系统门禁（A 组）');
  console.log(`  被测应用：${executable}`);
  console.log(`  独立数据目录：${profile}`);
  console.log(`  调试端口：${debugPort}`);

  const child = spawn(executable, [
    ...appArgs,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let appLog = '';
  if (child.stdout) child.stdout.on('data', (chunk) => { appLog += String(chunk); });
  if (child.stderr) child.stderr.on('data', (chunk) => { appLog += String(chunk); });
  const appPid = child.pid;

  let cdp = null;
  try {
    let wsUrl = '';
    for (let i = 0; i < 80; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached'));
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch { /* 应用还在启动 */ }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('应用未在 40 秒内开放调试页面');
    cdp = cdpClient(wsUrl);
    await cdp.ready;
    let ready = false;
    for (let i = 0; i < 50; i += 1) {
      ready = await cdp.evaluate('!!document.querySelector("#page-canvas")').catch(() => false);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('30 秒内画布页没出现');
    await sleep(1200);
    await cdp.evaluate(PAGE_HELPERS);

    /* 打开一个独立项目并进画布 */
    const created = await cdp.evaluate(`window.studio.createProject('画布节点门禁 ${new Date().toISOString().slice(11, 19)}')`);
    if (!created || !created.id) throw new Error('创建项目失败');
    await cdp.evaluate(`window.mcodexAssistantHost.openPage('canvas', { projectId: ${JSON.stringify(created.id)} })`);
    await sleep(1500);
    const onCanvas = await cdp.evaluate('!!document.querySelector("#page-canvas.active")');
    if (!onCanvas) throw new Error('没进到画布页');

    /* 导入类节点（图片 / 视频 / 音频）走的是系统文件对话框：自动化环境里既不能选文件也不能取消，
       contextBridge 暴露的 window.studio 又是只读的（实测改不动 canvasImport），所以这 3 类只断言入口在，
       并在输出里写明原因，不假装它们被点过。 */
    const stub = await cdp.evaluate(`(() => {
      try { window.studio.canvasImport = () => Promise.resolve([]); } catch (err) { return false; }
      return true;
    })()`);
    if (!stub) console.log('  提示：window.studio 只读，导入类 3 项只断言入口存在（系统文件对话框无法自动化）');

    /* ── (a) 10 类节点都能从「全部功能」创建 ── */
    const EXPECT = [
      ['text', 'text'], ['script', 'script'], ['director', 'director'], ['box3d', 'box3d'],
      ['imageGen', 'image'], ['image', 'image'], ['video', 'video'], ['audio', 'audio'],
      ['subject', 'subject'], ['table', 'table'],
    ];
    const missing = [];
    const createdTypes = [];
    for (const [type, expect] of EXPECT) {
      const isImport = type === 'image' || type === 'video' || type === 'audio';
      if (isImport) {
        const hasEntry = await cdp.evaluate(`__cvVerify.hasAllfEntry(${JSON.stringify(type)})`);
        if (!hasEntry) missing.push(`${type}(入口缺失)`);
        else createdTypes.push(`${type}:入口(系统对话框)`);
        continue;
      }
      const res = await cdp.evaluate(`(async () => {
        const before = await __cvVerify.types();
        const made = await __cvVerify.createFromAllf('${type}');
        if (!made.ok) return { ok: false, reason: made.reason };
        const after = await __cvVerify.types();
        return { ok: after.length > before.length && after.includes('${expect}'), before: before.length, after: after.length };
      })()`);
      if (!res || !res.ok) missing.push(`${type}(${(res && res.reason) || `${res && res.before}→${res && res.after} 没建出 ${expect}`})`);
      else createdTypes.push(`${type}:节点`);
    }
    check('(a) 10 类节点都能从「全部功能」创建', missing.length === 0,
      missing.length ? `缺：${missing.join(' / ')}` : `7 类建出节点 + 3 类导入入口（${createdTypes.join(' ')})`);

    /* ── (b) 三处入口清单一致（数量与顺序） ── */
    const lists = await cdp.evaluate('__cvVerify.readLists()');
    const same = lists
      && lists.allf.length === 10
      && lists.allf.join(',') === lists.canvas.join(',')
      && lists.allf.join(',') === lists.add.join(',');
    check('(b) 三处入口清单一致', same, same ? lists.allf.join(',') : JSON.stringify(lists));

    /* ── (c) 对齐 6 种 + 分布 2 种：每种都验不变量，最后验撤销栈 ── */
    const alignReport = await cdp.evaluate(`(async () => {
      await __cvVerify.selectAll();
      await __cvVerify.sleep(150);
      if (__cvVerify.nodes().length < 3) return { ok: false, reason: '画布节点少于 3 个：' + __cvVerify.nodes().length };
      const out = { ok: true, count: __cvVerify.nodes().length, steps: [] };
      const uniq = (rows, fn) => new Set(rows.map((n) => Math.round(fn(n)))).size;
      // 每种动作的不变量：对齐看同一个边界值是否收敛成一个，分布看相邻间隙是否一致
      const INVARIANT = {
        left: (rows) => uniq(rows, (n) => n.x) === 1,
        hcenter: (rows) => uniq(rows, (n) => n.x + n.w / 2) === 1,
        right: (rows) => uniq(rows, (n) => n.x + n.w) === 1,
        top: (rows) => uniq(rows, (n) => n.y) === 1,
        vcenter: (rows) => uniq(rows, (n) => n.y + n.h / 2) === 1,
        bottom: (rows) => uniq(rows, (n) => n.y + n.h) === 1,
        hdist: (rows) => {
          const sorted = rows.slice().sort((a, b) => a.x - b.x);
          const gaps = [];
          for (let i = 1; i < sorted.length; i += 1) gaps.push(Math.round(sorted[i].x - (sorted[i - 1].x + sorted[i - 1].w)));
          return gaps.length >= 2 && Math.max(...gaps) - Math.min(...gaps) <= 2;
        },
        vdist: (rows) => {
          const sorted = rows.slice().sort((a, b) => a.y - b.y);
          const gaps = [];
          for (let i = 1; i < sorted.length; i += 1) gaps.push(Math.round(sorted[i].y - (sorted[i - 1].y + sorted[i - 1].h)));
          return gaps.length >= 2 && Math.max(...gaps) - Math.min(...gaps) <= 2;
        },
      };
      for (const id of ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom', 'hdist', 'vdist']) {
        await __cvVerify.selectAll();
        await __cvVerify.sleep(60);
        const res = __cvVerify.align(id);
        await __cvVerify.sleep(170);
        const rows = __cvVerify.nodes();
        out.steps.push({ id, ok: res.ok && INVARIANT[id](rows), detail: res.ok ? '' : res.reason });
      }
      // 撤销栈：先记一次 y，再做一次会改 y 的对齐，撤销后应回到同一批 y
      await __cvVerify.selectAll();
      await __cvVerify.sleep(60);
      const preY = __cvVerify.nodes().map((n) => Math.round(n.y)).sort((a, b) => a - b).join(',');
      __cvVerify.align('top');
      await __cvVerify.sleep(200);
      const midY = __cvVerify.nodes().map((n) => Math.round(n.y)).sort((a, b) => a - b).join(',');
      __cvVerify.undo();
      await __cvVerify.sleep(260);
      const postY = __cvVerify.nodes().map((n) => Math.round(n.y)).sort((a, b) => a - b).join(',');
      out.steps.push({ id: 'undo', ok: midY !== preY && postY === preY, detail: postY === preY ? '' : ('撤销后 ' + postY + ' ≠ 对齐前 ' + preY) });
      return out;
    })()`);
    const alignOk = alignReport && alignReport.ok && alignReport.steps.every((step) => step.ok);
    check('(c) 对齐 / 分布生效并写入撤销栈', alignOk,
      alignReport && alignReport.ok
        ? `${alignReport.count} 个节点 · ${alignReport.steps.map((s) => `${s.id}${s.ok ? '✓' : '✗'}`).join(' ')}`
        : (alignReport && alignReport.reason) || '未执行');

    /* ── (d) Ctrl+K 定位节点 ── */
    const locate = await cdp.evaluate(`(async () => {
      // 用「表格」这个唯一的类型关键字定位：文案命中类型标签，结果是确定的那个节点
      const target = (await window.mcodexCanvas.listReferences()).find((n) => n.type === 'table');
      if (!target) return { ok: false, reason: '画布上没有表格节点可定位' };
      __cvVerify.key(document, { key: 'k', ctrlKey: true });
      await __cvVerify.sleep(220);
      const panel = document.getElementById('cvLocate');
      if (!panel || !panel.classList.contains('show')) return { ok: false, reason: 'Ctrl+K 没打开定位浮层' };
      const input = document.getElementById('cvLocateInput');
      input.value = '表格';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await __cvVerify.sleep(150);
      const rows = document.querySelectorAll('#cvLocateList .cvl-row').length;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await __cvVerify.sleep(320);
      const sel = document.querySelector('.cv-node.sel');
      const box = document.getElementById('cvViewport').getBoundingClientRect();
      const el = sel ? sel.getBoundingClientRect() : null;
      const dx = el ? Math.abs((el.left + el.width / 2) - (box.left + box.width / 2)) : 9999;
      const dy = el ? Math.abs((el.top + el.height / 2) - (box.top + box.height / 2)) : 9999;
      return {
        ok: rows > 0 && !!sel && sel.dataset.id === target.id && sel.classList.contains('cv-node--flash') && dx < 90 && dy < 90,
        rows, selected: sel ? sel.dataset.id : '', target: target.id,
        flash: sel ? sel.classList.contains('cv-node--flash') : false,
        offset: [Math.round(dx), Math.round(dy)],
        closed: !panel.classList.contains('show'),
      };
    })()`);
    check('(d) Ctrl+K 定位到指定节点', locate && locate.ok,
      locate ? `命中 ${locate.rows} 条 · 选中=${locate.selected === locate.target} · 高亮=${locate.flash} · 偏移 ${locate.offset ? locate.offset.join(',') : '?'}px · 关闭=${locate.closed}` : '未执行');

    /* ── (e) 空画布 3 张起步卡片 ── */
    const empty = await cdp.evaluate(`(async () => {
      const meta = await window.studio.createProject('空画布门禁 ' + Date.now().toString(36));
      await window.mcodexAssistantHost.openPage('canvas', { projectId: meta.id });
      await __cvVerify.sleep(1400);
      const host = document.getElementById('cvEmptyCards');
      const shown = host.classList.contains('show');
      const cards = host.querySelectorAll('.empty').length;
      const labels = [...host.querySelectorAll('.ui-empty-title')].map((el) => el.textContent);
      __cvVerify.key(document, { key: '1' });
      await __cvVerify.sleep(400);
      const after = document.querySelectorAll('.cv-node').length;
      const hidden = !document.getElementById('cvEmptyCards').classList.contains('show');
      return { ok: shown && cards === 3 && hidden && after === 1, shown, cards, labels, after, hidden };
    })()`);
    check('(e) 空画布 3 张起步卡片，创建 1 个后消失', empty && empty.ok,
      empty ? `显示=${empty.shown} 卡片=${empty.cards} 节点=${empty.after} 隐藏=${empty.hidden} ${(empty.labels || []).join('/')}` : '未执行');

    /* ── (f) 节点右键菜单里的对齐 6 项 + 分布 2 项：能看见、能点、进撤销栈 ──
       以前这一组只长在画布空白菜单里，选中节点右键是 16 项、没有对齐——功能等于不可用。 */
    const nodeMenuAlign = await cdp.evaluate(`(async () => {
      await __cvVerify.createFromAllf('script');
      await __cvVerify.createFromAllf('director');
      await __cvVerify.selectAll();
      await __cvVerify.sleep(120);
      if (__cvVerify.nodes().length < 3) return { ok: false, reason: '节点少于 3 个：' + __cvVerify.nodes().length };
      const opened = __cvVerify.openNodeMenu(0);
      if (!opened.ok) return { ok: false, reason: '节点右键菜单没打开' };
      const menu = __cvVerify.nodeMenuAlign();
      const before = __cvVerify.nodes().map((n) => Math.round(n.x)).sort((a, b) => a - b).join(',');
      document.querySelector('#cvNodeAlign [data-align-act="left"]').click();
      await __cvVerify.sleep(220);
      const rows = __cvVerify.nodes();
      const aligned = new Set(rows.map((n) => Math.round(n.x))).size === 1;
      __cvVerify.undo();
      await __cvVerify.sleep(280);
      const restored = __cvVerify.nodes().map((n) => Math.round(n.x)).sort((a, b) => a - b).join(',') === before;
      return {
        ok: menu.align.length === 6 && menu.dist.length === 2
          && [...menu.align, ...menu.dist].every((item) => !item.disabled)
          && aligned && restored,
        align: menu.align.map((item) => item.label).join('/'),
        dist: menu.dist.map((item) => item.label).join('/'),
        enabled: [...menu.align, ...menu.dist].filter((item) => !item.disabled).length,
        nodes: rows.length,
        aligned, restored,
      };
    })()`);
    check('(f) 节点右键菜单有对齐 6 项 + 分布 2 项且能执行', nodeMenuAlign && nodeMenuAlign.ok,
      nodeMenuAlign && nodeMenuAlign.ok
        ? `节点 ${nodeMenuAlign.nodes} 个 · 对齐 ${nodeMenuAlign.align} · 分布 ${nodeMenuAlign.dist} · 可点 ${nodeMenuAlign.enabled}/8 · 左对齐收敛=${nodeMenuAlign.aligned} 撤销复原=${nodeMenuAlign.restored}`
        : JSON.stringify(nodeMenuAlign));

    /* ── (g) 只选中 1 个时对齐 / 分布全部置灰，并给出 title 说明 ── */
    const grayed = await cdp.evaluate(`(async () => {
      __cvVerify.selectOne(0);
      await __cvVerify.sleep(150);
      const sel = document.querySelectorAll('.cv-node.sel').length;
      const opened = __cvVerify.openNodeMenu(0);
      if (!opened.ok) return { ok: false, reason: '节点右键菜单没打开' };
      const menu = __cvVerify.nodeMenuAlign();
      const before = __cvVerify.nodes().map((n) => Math.round(n.x)).sort((a, b) => a - b).join(',');
      document.querySelector('#cvNodeAlign [data-align-act="left"]').click();
      await __cvVerify.sleep(180);
      const after = __cvVerify.nodes().map((n) => Math.round(n.x)).sort((a, b) => a - b).join(',');
      const all = [...menu.align, ...menu.dist];
      return {
        ok: sel === 1 && all.length === 8 && all.every((item) => item.disabled)
          && all.every((item) => /选中/.test(item.title)) && before === after,
        sel, items: all.length,
        disabled: all.filter((item) => item.disabled).length,
        title: all[0] ? all[0].title : '',
        changed: before !== after,
      };
    })()`);
    check('(g) 只选 1 个节点时对齐 / 分布置灰并给 title', grayed && grayed.ok,
      grayed && grayed.ok
        ? `选中 ${grayed.sel} 个 · 置灰 ${grayed.disabled}/${grayed.items} · title「${grayed.title}」· 点击无效（位置未变）`
        : JSON.stringify(grayed));
  } catch (error) {
    console.log(`\n脚本中止：${error?.stack || error?.message || String(error)}`);
    if (appLog.trim()) console.log(`\n应用输出（末尾 1200 字）：\n${appLog.slice(-1200)}`);
    results.push({ name: '脚本执行', ok: false, detail: error?.message || String(error) });
  } finally {
    if (cdp) { try { cdp.close(); } catch { /* 已关闭 */ } }
    if (appPid) {
      runPs(`$p = Get-Process -Id ${appPid} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow(); 'close-requested' } else { 'exited' }`);
      await sleep(2500);
      runPs(`$p = Get-Process -Id ${appPid} -ErrorAction SilentlyContinue; if ($p) { Stop-Process -Id ${appPid} -Force; 'stopped' } else { 'exited' }`);
    }
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败 ${failed.length} 项` : ''}`);
  process.exitCode = failed.length ? 1 : 0;
}

main();
