/**
 * 真机批量采样（误操作率 / 任务成功率 / computer_flow run 成功路径）
 *
 * 会真的移动鼠标、真的发键盘事件，跑之前请勿操作电脑。
 *
 * 三段：
 *   A. computer_flow run 成功路径：记事本 write_text / clear_document，资源管理器 new_folder / open_path
 *   B. 任务成功率：5 条流水线 × N 次（N 由 QFRAME_SAMPLE_N 控制，默认 20）
 *   C. 误操作率：20 个目标各点一次，命中判定＝点击后出现了该目标应有的可观测后果
 *      - 记事本 10 次：文档区不同位置单击 → 输入标记 → 标记出现在文档里（证明光标落在可输入区）
 *      - 资源管理器 10 次：双击自己建的子文件夹 → 窗口标题切成该文件夹名（证明点到了那一项）
 *
 * 安全约束（都来自上一次「误伤用户记事本」的教训）：
 *   1. 只用自建实例：记事本独占临时文件、资源管理器独占临时目录，标题里带本次 token；
 *   2. 每次动手前校验前台确实是自己的窗口，不是就跳过该次并计入失败；
 *   3. 收尾时若发现自己处于「用户已有实例的标签页」里，只关自己的标签（Ctrl+W），不关整个窗口。
 *
 * 用法：
 *   npm run verify:desktop-sample                 # 默认 20 次
 *   QFRAME_SAMPLE_N=1 npm run verify:desktop-sample   # 冒烟
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopControl } from '../src/desktop/desktopControl.ts';
import { AdapterRegistry } from '../src/desktop/adapters.ts';
import { createFlowTools } from '../src/tools/flow.ts';
import { DesktopPolicy } from '../src/desktop/desktopPolicy.ts';

const root = path.resolve(import.meta.dirname, '..');
const RUNS = Math.max(1, Number(process.env.QFRAME_SAMPLE_N ?? 20));
const CLICK_TRIALS = 20;
const token = Date.now().toString(36);
const baseDir = path.join(os.tmpdir(), `qframe-sample-${token}`);
const baseName = path.basename(baseDir);
const noteFile = path.join(baseDir, `sample-${token}.txt`);
const noteName = path.basename(noteFile);

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 确定性伪随机：同一台机器同一次运行可复现落点，避免「随机到边角」影响结论 */
let seed = Number.parseInt(token.slice(-4), 36) || 12345;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

const control = new DesktopControl(path.join(root, 'scripts', 'desktop', 'desktop-control.ps1'), {
  mode: 'auto',
  hostPath: path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe'),
  pipeName: `qframe-sample-${token}`,
  // 采样测的是真实点击与键盘注入，必须显式开前台模式（默认是后台静默）
  interactionMode: 'foreground',
});
const registry = new AdapterRegistry(path.join(root, 'adapters'));
registry.load();
const flow = createFlowTools(control, registry, { policy: new DesktopPolicy() })[0];
const runFlow = async (args) => String(await flow.run(args, {}));

async function windows() {
  const list = await control.run('window.list');
  return Array.isArray(list.windows) ? list.windows : [];
}
async function windowByTitle(processName, needle, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = (await windows()).find(
      (item) => String(item.process || '').toLowerCase().includes(processName) && String(item.title || '').includes(needle),
    );
    if (hit) return hit;
    await sleep(350);
  }
  return null;
}
async function windowById(hwnd) {
  return (await windows()).find((item) => Number(item.hwnd) === Number(hwnd)) ?? null;
}
async function foregroundHwnd() {
  const info = await control.run('sys.info');
  return Number(info.foreground?.hwnd ?? 0);
}
/** 前台被谁占了：采样失败时必须能说清楚，否则结论不可信 */
async function foregroundLabel() {
  const info = await control.run('sys.info');
  const foreground = info.foreground ?? {};
  return `${foreground.title || '无标题'}（${foreground.process || '未知进程'} ${foreground.hwnd ?? 0}）`;
}
/** 把目标窗口顶到前台并确认真的在前台：不确定就不动手 */
async function ensureForeground(hwnd) {
  for (let i = 0; i < 3; i += 1) {
    await control.runLocked('window.focus', { hwnd });
    await sleep(260);
    if ((await foregroundHwnd()) === Number(hwnd)) return true;
  }
  return false;
}
/** 读记事本文档文本（UIA gettext）；写入后可能有一小段渲染延迟，最多重试几轮 */
async function docText(hwnd, expectIncludes = '') {
  let last = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const found = await control.run('uia.find', { hwnd, type: 'document', depth: 8 });
    if (found.ok) {
      const read = await control.run('uia.invoke', { hwnd, elementId: found.id, op: 'gettext' });
      if (read.ok) {
        last = String(read.value ?? '');
        if (!expectIncludes || last.includes(expectIncludes)) return last;
      }
    }
    await sleep(200);
  }
  return last;
}
/** 资源管理器出错会弹模态框（class #32770），不关掉它后面的按键全被吃掉 */
async function dismissDialogs() {
  const dialogs = (await windows()).filter(
    (item) => String(item.process || '').toLowerCase().includes('explorer') && String(item.class || '') === '#32770',
  );
  for (const dialog of dialogs) {
    await control.runLocked('input.hotkey', { hwnd: dialog.hwnd, keys: 'enter' });
    await sleep(350);
  }
  return dialogs.length;
}
/** 清掉以前采样/诊断留下的临时窗口，避免它们抢焦点、污染窗口列表 */
async function cleanupStale(onlyToken) {
  const pattern = onlyToken ? new RegExp(`^(qframe-sample-${onlyToken}|probe-)`) : /^(qframe-sample-|probe-)/;
  let closed = 0;
  for (const win of await windows()) {
    const process = String(win.process || '').toLowerCase();
    const title = String(win.title || '');
    const staleExplorer = process.includes('explorer') && pattern.test(title);
    // 记事本实例用 sample-<token>.txt 命名；标题可能带 * 未保存标记，也可能是上次失败留下的恢复标签页
    const staleNotepad = process.includes('notepad') && /sample-[a-z0-9]+\.txt/i.test(title);
    if (!staleExplorer && !staleNotepad) continue;
    await control.runLocked('window.close', { hwnd: win.hwnd });
    closed += 1;
  }
  if (closed) {
    await sleep(700);
    console.log(`清理临时窗口 ${closed} 个`);
  }
}
async function clearDoc(hwnd) {
  await control.runLocked('input.hotkey', { keys: 'ctrl+a' });
  await control.runLocked('input.hotkey', { keys: 'delete' });
  await sleep(150);
}
/** 关掉自己开的实例；落在用户已有实例的标签页里时只关标签 */
async function closeInstance(win, launchedPid) {
  if (!win) return;
  const own = Number(win.pid) === Number(launchedPid);
  if (own) {
    await control.runLocked('window.close', { hwnd: win.hwnd });
  } else {
    // 可能是用户已有实例的标签页：确认前台是自己之后只关标签，抢不到前台就留着并示警
    const focused = await ensureForeground(win.hwnd);
    if (focused) await control.runLocked('input.hotkey', { hwnd: win.hwnd, keys: 'ctrl+w' });
    else console.log(`⚠ 抢不到前台，未关闭共享窗口 ${win.hwnd}「${win.title}」（请手动关闭该标签页）`);
  }
  await sleep(900);
  // 有未保存内容时会弹保存框：只对「不保存」按一次
  for (const title of ['记事本', 'Notepad', noteName]) {
    const dialog = await windowByTitle('notepad', title, 1500);
    if (!dialog || Number(dialog.hwnd) === Number(win.hwnd)) continue;
    const observed = await control.run('uia.observe', { hwnd: dialog.hwnd, depth: 6, diff: false });
    const buttons = (Array.isArray(observed.targets) ? observed.targets : []).filter((item) => item.role === 'button');
    const discard = buttons.find((item) => /不保存|Don'?t save|否/i.test(String(item.name)));
    if (discard) {
      await control.runLocked('uia.invoke', { hwnd: dialog.hwnd, elementId: discard.id, op: 'invoke' });
      await sleep(700);
    }
    break;
  }
}

let noteWin = null;
let notePid = 0;
let exploWin = null;
let exploPid = 0;
const pipelineStats = new Map();
const clickTrials = [];

try {
  // ── 准备隔离环境 ─────────────────────────────────────────
  await cleanupStale();
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(noteFile, '', 'utf8');
  for (const name of ['nav-a', 'nav-b', ...Array.from({ length: 10 }, (_, i) => `c-0${i}`)]) {
    fs.mkdirSync(path.join(baseDir, name), { recursive: true });
  }

  const noteLaunch = await control.runLocked('app.launch', { path: 'notepad.exe', args: `"${noteFile}"` });
  notePid = Number(noteLaunch.pid ?? 0);
  check('启动记事本独占实例', Boolean(noteLaunch.ok), noteLaunch.ok ? `pid ${notePid} → ${noteName}` : String(noteLaunch.error));
  noteWin = await windowByTitle('notepad', noteName, 15000);
  check('找到自己创建的记事本窗口', Boolean(noteWin), noteWin ? `${noteWin.hwnd} ${noteWin.title}` : `超时：没有标题包含 ${noteName} 的窗口`);
  if (!noteWin) throw new Error('没有找到独占记事本实例，终止（不改动任何已有窗口）');
  const noteFocused = await ensureForeground(noteWin.hwnd);
  check('记事本已在前台', noteFocused, noteFocused ? 'ok' : `前台是 ${await foregroundHwnd()}`);
  // 首次激活后编辑器布局要一点时间才稳定，抢在它之前点击会点空
  await sleep(900);

  const exploLaunch = await control.runLocked('app.launch', { path: 'explorer.exe', args: `"${baseDir}"` });
  exploPid = Number(exploLaunch.pid ?? 0);
  check('启动资源管理器独占目录', Boolean(exploLaunch.ok), exploLaunch.ok ? `pid ${exploPid} → ${baseName}` : String(exploLaunch.error));
  exploWin = await windowByTitle('explorer', baseName, 15000);
  check('找到自己打开的资源管理器窗口', Boolean(exploWin), exploWin ? `${exploWin.hwnd} ${exploWin.title}` : `超时：没有标题包含 ${baseName} 的 explorer 窗口`);
  if (!exploWin) throw new Error('没有找到独占资源管理器实例，终止');
  const exploFocused = await ensureForeground(exploWin.hwnd);
  check('资源管理器已在前台', exploFocused, exploFocused ? 'ok' : `前台是 ${await foregroundHwnd()}`);

  // ── A. computer_flow run 成功路径 ────────────────────────
  const markA = `QFRAME-FLOW-${token.toUpperCase()}`;
  const wrote = await runFlow({ op: 'run', adapter: 'notepad', action: 'write_text', params: { text: markA }, hwnd: noteWin.hwnd });
  check('flow run 记事本 write_text 走完全部步骤', wrote.includes('第 3/3 步 type ok'), wrote.split('\n').join(' | ').slice(0, 120));
  await sleep(300);
  const wroteText = await docText(noteWin.hwnd, markA);
  check('flow run 写入内容可读回', String(wroteText ?? '').includes(markA), `「${String(wroteText ?? '').trim().slice(0, 40)}」`);

  const cleared = await runFlow({ op: 'run', adapter: 'notepad', action: 'clear_document', hwnd: noteWin.hwnd });
  await sleep(200);
  const clearedText = await docText(noteWin.hwnd);
  check('flow run clear_document 清空文档', cleared.includes('第 2/2 步 key ok') && String(clearedText ?? '').trim() === '',
    `「${String(clearedText ?? '').trim().slice(0, 20)}」`);

  const folderA = `flow-new-${token}`;
  const madeFolder = await runFlow({ op: 'run', adapter: 'explorer', action: 'new_folder', params: { name: folderA }, hwnd: exploWin.hwnd });
  await sleep(400);
  await dismissDialogs();
  const madeOk = fs.existsSync(path.join(baseDir, folderA));
  check('flow run 资源管理器 new_folder 建成目录', madeOk, madeOk ? path.join(baseName, folderA) : madeFolder.split('\n').join(' | ').slice(0, 120));

  const navTarget = path.join(baseDir, 'nav-a');
  const navigated = await runFlow({ op: 'run', adapter: 'explorer', action: 'open_path', params: { path: navTarget }, hwnd: exploWin.hwnd });
  const navWin = await windowByTitle('explorer', 'nav-a', 5000);
  check('flow run 资源管理器 open_path 跳转成功', Boolean(navWin) && navigated.includes('已验证界面变化'),
    navWin ? `${navWin.title}${navigated.includes('已验证界面变化') ? '' : '（未判定为变化）'}` : navigated.split('\n').join(' | ').slice(0, 120));

  // 回到采样根目录，后面的流水线都在这里进行
  await runFlow({ op: 'run', adapter: 'explorer', action: 'open_path', params: { path: baseDir }, hwnd: exploWin.hwnd });
  await sleep(600);

  /** 资源管理器必须停在采样根目录：先清掉可能挡住按键的模态框，再把标题核对一遍 */
  async function explorerAtBase() {
    await dismissDialogs();
    let win = await windowById(exploWin.hwnd);
    if (!win || !String(win.title || '').includes(baseName)) {
      await runFlow({ op: 'run', adapter: 'explorer', action: 'open_path', params: { path: baseDir }, hwnd: exploWin.hwnd });
      await sleep(600);
      await dismissDialogs();
      win = await windowById(exploWin.hwnd);
    }
    if (!win || !String(win.title || '').includes(baseName)) return false;
    return ensureForeground(exploWin.hwnd);
  }

  // ── B. 任务成功率：5 条流水线 × RUNS ──────────────────────
  const pipelines = [
    {
      id: 'P1',
      title: '记事本写入短文本',
      async run(i) {
        const text = `P1-${i + 1}-${token}`;
        const log = await runFlow({ op: 'run', adapter: 'notepad', action: 'write_text', params: { text }, hwnd: noteWin.hwnd });
        const read = await docText(noteWin.hwnd, text);
        return { ok: log.includes('第 3/3 步 type ok') && String(read ?? '').includes(text), detail: log.includes('失败') ? log.split('\n').slice(-1)[0] : '' };
      },
    },
    {
      id: 'P2',
      title: '记事本清空文档',
      async run() {
        const log = await runFlow({ op: 'run', adapter: 'notepad', action: 'clear_document', hwnd: noteWin.hwnd });
        await sleep(150);
        const read = await docText(noteWin.hwnd);
        return { ok: log.includes('第 2/2 步 key ok') && String(read ?? '').trim() === '', detail: String(read ?? '').trim().slice(0, 20) };
      },
    },    {
      id: 'P3',
      title: '记事本写入中文长句',
      async run(i) {
        const text = `全帧引擎采样第${i + 1}轮：中文与标点，abc-${token}`;
        const log = await runFlow({ op: 'run', adapter: 'notepad', action: 'write_text', params: { text }, hwnd: noteWin.hwnd });
        const read = await docText(noteWin.hwnd, text);
        return { ok: log.includes('第 3/3 步 type ok') && String(read ?? '').includes(text), detail: log.includes('失败') ? log.split('\n').slice(-1)[0] : '' };
      },
    },
    {
      id: 'P4',
      title: '资源管理器新建文件夹',
      async run(i) {
        if (!(await explorerAtBase())) return { ok: false, detail: '不在采样根目录或未在前台' };
        const name = `p4-${i + 1}`;
        const log = await runFlow({ op: 'run', adapter: 'explorer', action: 'new_folder', params: { name }, hwnd: exploWin.hwnd });
        await sleep(400);
        return { ok: fs.existsSync(path.join(baseDir, name)), detail: log.split('\n').slice(-1)[0] };
      },
    },
    {
      id: 'P5',
      title: '资源管理器地址栏跳转',
      async run(i) {
        const target = i % 2 === 0 ? 'nav-a' : 'nav-b';
        const log = await runFlow({ op: 'run', adapter: 'explorer', action: 'open_path', params: { path: path.join(baseDir, target) }, hwnd: exploWin.hwnd });
        await sleep(500);
        const win = await windowById(exploWin.hwnd);
        const ok = Boolean(win && String(win.title || '').includes(target));
        const detail = ok ? String(win.title) : `${String(win?.title ?? '窗口丢失')}｜${log.split('\n').slice(-1)[0]}`;
        await runFlow({ op: 'run', adapter: 'explorer', action: 'open_path', params: { path: baseDir }, hwnd: exploWin.hwnd });
        await sleep(400);
        return { ok, detail };
      },
    },
  ];

  console.log(`\n── 任务成功率：${pipelines.length} 条流水线 × ${RUNS} 次 ──`);
  for (const pipeline of pipelines) {
    let ok = 0;
    const failures = [];
    const started = Date.now();
    for (let i = 0; i < RUNS; i += 1) {
      // 每次动手前都确认前台是自己的窗口、且没被模态框挡住
      const explorerPipeline = pipeline.id === 'P4' || pipeline.id === 'P5';
      let ready = explorerPipeline ? await explorerAtBase() : await ensureForeground(noteWin.hwnd);
      if (!ready) {
        // 可能是某个模态框挡着：清一次再试，仍然不行就记下「前台被谁占了」
        await dismissDialogs();
        ready = explorerPipeline ? await explorerAtBase() : await ensureForeground(noteWin.hwnd);
      }
      if (!ready) {
        failures.push(`第 ${i + 1} 次：前台被「${await foregroundLabel()}」占用`);
        continue;
      }
      let outcome;
      try {
        outcome = await pipeline.run(i);
      } catch (err) {
        outcome = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
      if (outcome.ok) ok += 1;
      else failures.push(`第 ${i + 1} 次：${outcome.detail || '未知原因'}`);
    }
    const ms = Date.now() - started;
    pipelineStats.set(pipeline.id, { title: pipeline.title, ok, total: RUNS, ms, failures });
    console.log(`${pipeline.id} ${pipeline.title.padEnd(12)} ${ok}/${RUNS}  平均 ${Math.round(ms / RUNS)}ms/次${failures.length ? `  失败样例：${failures[0]}` : ''}`);
  }

  // ── C. 误操作率：20 个目标 ──────────────────────────────
  console.log(`\n── 误操作率：${CLICK_TRIALS} 个目标（记事本 10 + 资源管理器 10）──`);
  for (let i = 0; i < 10; i += 1) {
    const label = `记事本文档区第 ${i + 1} 击`;
    if (!(await ensureForeground(noteWin.hwnd))) {
      clickTrials.push({ label, ok: false, detail: `前台被「${await foregroundLabel()}」占用` });
      continue;
    }
    const doc = await control.run('uia.find', { hwnd: noteWin.hwnd, type: 'document', depth: 8 });
    if (!doc.ok) {
      clickTrials.push({ label, ok: false, detail: '找不到文档区' });
      continue;
    }
    // 文档区内侧 20%~80% 的确定性落点，避开边界
    const px = Math.round(Number(doc.x) + Number(doc.w) * (0.2 + 0.6 * rand()));
    const py = Math.round(Number(doc.y) + Number(doc.h) * (0.2 + 0.6 * rand()));
    const clicked = await control.runLocked('input.click', { hwnd: noteWin.hwnd, x: px, y: py });
    await sleep(120);
    // 命中判定：光标真的落在可输入区 → 紧接着输入的标记会出现在文档里
    const marker = `C${i}${token.slice(0, 3)}`;
    const typed = await control.runLocked('input.type', { hwnd: noteWin.hwnd, text: marker });
    const read = await docText(noteWin.hwnd, marker);
    clickTrials.push({
      label,
      ok: Boolean(clicked.ok && typed.ok && String(read ?? '').includes(marker)),
      detail: `${px},${py}${String(read ?? '').includes(marker) ? '' : ' 标记未出现'}`,
    });
    await clearDoc(noteWin.hwnd);
  }

  for (let i = 0; i < 10; i += 1) {
    const name = `c-0${i}`;
    const label = `资源管理器双击 ${name}`;
    if (!(await explorerAtBase())) {
      const win = await windowById(exploWin.hwnd);
      clickTrials.push({ label, ok: false, detail: `窗口状态「${String(win?.title ?? '已关闭')}」，前台「${await foregroundLabel()}」` });
      continue;
    }
    let item = await control.run('uia.find', { hwnd: exploWin.hwnd, name, type: 'listitem', depth: 10 });
    if (!item.ok) item = await control.run('uia.find', { hwnd: exploWin.hwnd, name, depth: 10 });
    if (!item.ok) {
      clickTrials.push({ label, ok: false, detail: '列表里找不到该文件夹' });
      continue;
    }
    const clicked = await control.runLocked('input.click', { hwnd: exploWin.hwnd, elementId: item.id, count: 2 });
    await sleep(700);
    const after = await windowByTitle('explorer', name, 4000);
    clickTrials.push({ label, ok: Boolean(clicked.ok && after), detail: clicked.ok ? (after ? after.title : '标题未切换') : String(clicked.error) });
    await control.runLocked('input.hotkey', { hwnd: exploWin.hwnd, keys: 'alt+left' });
    await sleep(700);
  }

  const misses = clickTrials.filter((item) => !item.ok);
  console.log(`命中 ${clickTrials.length - misses.length}/${clickTrials.length}，误操作 ${misses.length} 次`);
  if (misses.length) console.log(`未命中：${misses.map((item) => `${item.label}（${item.detail}）`).join('；')}`);
} catch (err) {
  check('采样过程未异常', false, err instanceof Error ? err.message : String(err));
} finally {
  // ── 收尾 ────────────────────────────────────────────────
  // 每一步单独兜住：收尾里任何一步抛错都不能把「关窗口」跳过去，否则会留下实例
  try {
    if (noteWin) {
      await ensureForeground(noteWin.hwnd);
      await clearDoc(noteWin.hwnd);
    }
  } catch { /* 清空失败不影响关窗 */ }
  try {
    if (noteWin) await closeInstance(noteWin, notePid);
  } catch (err) {
    console.log(`⚠ 记事本实例可能未关闭：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    if (exploWin) await closeInstance(exploWin, exploPid);
  } catch (err) {
    console.log(`⚠ 资源管理器实例可能未关闭：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await cleanupStale(token);
  } catch { /* 收尾清理失败不影响结论 */ }

  const totalRuns = [...pipelineStats.values()].reduce((sum, item) => sum + item.total, 0);
  const totalOk = [...pipelineStats.values()].reduce((sum, item) => sum + item.ok, 0);
  const trialOk = clickTrials.filter((item) => item.ok).length;
  const successRate = totalRuns ? totalOk / totalRuns : 0;
  const missRate = clickTrials.length ? (clickTrials.length - trialOk) / clickTrials.length : 1;

  console.log('\n══ 采样汇总 ══');
  console.log(`A. computer_flow run 成功路径：${results.filter((item) => item.ok).length}/${results.length} 项断言通过`);
  console.log(`B. 任务成功率：${totalOk}/${totalRuns} = ${(successRate * 100).toFixed(1)}%（目标 ≥95%）`);
  for (const [id, stat] of pipelineStats) {
    console.log(`   ${id} ${stat.title}：${stat.ok}/${stat.total}，平均 ${Math.round(stat.ms / stat.total)}ms/次`);
  }
  console.log(`C. 误操作率：${(missRate * 100).toFixed(1)}%（${clickTrials.length - trialOk}/${clickTrials.length} 未命中，目标 <1%）`);

  const failedChecks = results.filter((item) => !item.ok);
  if (failedChecks.length) console.log(`\n失败断言：${failedChecks.map((item) => item.name).join('；')}`);
  if (failedChecks.length || successRate < 0.95 || missRate >= 0.01 || clickTrials.length < CLICK_TRIALS) {
    console.log('结论：未达到 DoD（需 A 全通过、成功率 ≥95%、误操作率 <1%）');
    process.exitCode = 1;
  } else {
    console.log('结论：达到 DoD');
  }

  fs.rmSync(baseDir, { recursive: true, force: true });
  control.dispose();
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('taskkill', ['/IM', 'QFrame.DesktopHost.exe', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 没有残留宿主时会非零退出，忽略 */
  }
}
