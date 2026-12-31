/**
 * 真实点击注入验证（记事本）
 *
 * 与 verify:desktop 不同，这里真的会按下鼠标、真的发键盘事件：
 *   1. 启动记事本 → 2. observe 拿到编辑区 elementId → 3. 真实点击该元素
 *   4. 真实输入标记文本 → 5. 读回文本校验（UIA gettext，失败则用剪贴板）
 *   6. 清空内容并正常关闭窗口（要保存则选「不保存」）
 *
 * 会短暂占用鼠标键盘与前台焦点，跑之前请勿操作电脑。
 * 用法：npm run verify:desktop-live
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopControl } from '../src/desktop/desktopControl.ts';

const root = path.resolve(import.meta.dirname, '..');
const MARK = `QFRAME-CLICK-${Date.now().toString(36).toUpperCase()}`;
// 只操作自己创建的实例：独占临时文件 + 标题校验，避免动到用户已经打开的记事本
const scratch = path.join(os.tmpdir(), `qframe-live-${Date.now().toString(36)}.txt`);
const scratchName = path.basename(scratch);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const control = new DesktopControl(path.join(root, 'scripts', 'desktop', 'desktop-control.ps1'), {
  mode: 'auto',
  hostPath: path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe'),
  pipeName: `qframe-live-${Date.now()}`,
  // 这条门禁要验证真实点击/键盘注入，显式开前台模式
  interactionMode: 'foreground',
});

/** 只认标题里带 scratchName 的窗口；找不到就返回 null，绝不复用其它记事本窗口 */
async function findScratchWindow(timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await control.run('window.list');
    const windows = Array.isArray(list.windows) ? list.windows : [];
    const hit = windows.find((item) => String(item.title).includes(scratchName));
    if (hit) return hit;
    await sleep(400);
  }
  return null;
}

/** 找可输入元素：优先 document/edit，找不到就退回窗口中心坐标 */
async function findEditable(hwnd) {
  const observed = await control.run('uia.observe', { hwnd, depth: 8, diff: false, maxNodes: 400 });
  const targets = Array.isArray(observed.targets) ? observed.targets : [];
  const editable = targets.find((item) => ['document', 'edit'].includes(String(item.role)));
  return { observed, editable, targets };
}

/** 读回文本：先试 UIA gettext，读不到再用全选复制的剪贴板内容 */
async function readText(hwnd, elementId) {
  if (elementId) {
    const viaUia = await control.run('uia.invoke', { hwnd, elementId, op: 'gettext' });
    if (viaUia.ok && String(viaUia.value || '').includes(MARK)) {
      return { text: String(viaUia.value), source: 'uia.gettext' };
    }
  }
  await control.runLocked('clipboard.write', { text: '__QFRAME_PROBE__' });
  await control.runLocked('input.hotkey', { keys: 'ctrl+a' });
  await control.runLocked('input.hotkey', { keys: 'ctrl+c' });
  await sleep(150);
  const pasted = await control.run('clipboard.read');
  return { text: String(pasted.text || ''), source: 'clipboard' };
}

try {
  fs.writeFileSync(scratch, '', 'utf8');
  const launched = await control.runLocked('app.launch', { path: 'notepad.exe', args: `"${scratch}"` });
  check('启动记事本（独占临时文件）', Boolean(launched.ok), launched.ok ? `pid ${launched.pid} → ${scratchName}` : String(launched.error));

  const window = await findScratchWindow();
  check('找到自己创建的记事本窗口', Boolean(window), window ? `${window.hwnd} ${window.title}` : `超时：没有标题包含 ${scratchName} 的窗口`);
  if (!window) throw new Error('没有找到独占实例，终止（不改动任何已有窗口）');

  const focused = await control.runLocked('window.focus', { hwnd: window.hwnd });
  check('窗口切到前台', Boolean(focused.ok), focused.ok ? 'ok' : String(focused.error));
  await sleep(500);

  const { observed, editable, targets } = await findEditable(window.hwnd);
  check('观察到记事本控件树', targets.length > 0, `节点 ${observed.count} / 目标 ${targets.length}`);
  check('定位到可输入元素', Boolean(editable),
    editable ? `${editable.role}「${editable.name}」${editable.x},${editable.y} ${editable.w}×${editable.h}` : '没有 document/edit 元素，退回坐标点击');

  // ---- 真实点击注入 ----
  const clicked = editable
    ? await control.runLocked('input.click', { hwnd: window.hwnd, elementId: editable.id })
    : await control.runLocked('input.click', { x: window.x + window.w / 2, y: window.y + window.h / 2 });
  check('真实鼠标点击已注入', Boolean(clicked.ok), clicked.ok ? `落点 ${clicked.x},${clicked.y}` : String(clicked.error));
  await sleep(250);

  // ---- 真实键盘注入 ----
  const typed = await control.runLocked('input.type', { hwnd: window.hwnd, ...(editable ? { elementId: editable.id } : {}), text: MARK });
  check('真实键盘输入已注入', Boolean(typed.ok), typed.ok ? `${typed.length} 字符` : String(typed.error));
  await sleep(400);

  const readBack = await readText(window.hwnd, editable?.id);
  check('记事本里读回输入的文本', readBack.text.includes(MARK), `来源 ${readBack.source}：「${readBack.text.trim().slice(0, 40)}」`);

  // ---- 清理：清空内容后关闭，避免留下未保存文档 ----
  await control.runLocked('input.hotkey', { keys: 'ctrl+a' });
  await control.runLocked('input.hotkey', { keys: 'delete' });
  await sleep(200);
  await control.runLocked('window.close', { hwnd: window.hwnd });
  await sleep(900);

  const lingering = await findScratchWindow(3000);
  if (lingering) {
    const dialog = await control.run('uia.observe', { hwnd: lingering.hwnd, depth: 6, diff: false });
    const buttons = (Array.isArray(dialog.targets) ? dialog.targets : []).filter((item) => item.role === 'button');
    const discard = buttons.find((item) => /不保存|Don'?t save|否/i.test(String(item.name)));
    if (discard) {
      await control.runLocked('uia.invoke', { hwnd: lingering.hwnd, elementId: discard.id, op: 'invoke' });
      await sleep(700);
    } else {
      console.log(`      对话框按钮：${buttons.map((item) => item.name).join(' / ') || '未读到按钮，请手动关闭记事本'}`);
    }
  }
  const after = await findScratchWindow(2500);
  check('验证后窗口已关闭', !after, after ? `仍存在：${after.title}` : 'ok');
} catch (err) {
  check('验证过程未异常', false, err instanceof Error ? err.message : String(err));
} finally {
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
  fs.rmSync(scratch, { force: true });
  control.dispose();
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('taskkill', ['/IM', 'QFrame.DesktopHost.exe', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 没有残留宿主时会非零退出，忽略 */
  }
}
