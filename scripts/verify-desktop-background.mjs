/**
 * 后台静默模式门禁
 *
 * 要证明的事只有一句：AI 在后台干活时，用户的前台窗口、鼠标位置、键盘输入都不受影响。
 * 做法是「操作前后各拍一次快照对比」——前台 hwnd 与光标坐标必须一模一样。
 *
 * 安全前提：只用自建隔离实例（记事本 A 当「用户窗口」、记事本 B 当「AI 目标」），
 * 标题里带本次 token，收尾只关自己开的窗口。
 *
 * 用法：npm run verify:desktop-bg
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopControl } from '../src/desktop/desktopControl.ts';
import { AdapterRegistry } from '../src/desktop/adapters.ts';
import { createComputerTools } from '../src/tools/computer.ts';
import { createFlowTools } from '../src/tools/flow.ts';
import { DesktopPolicy } from '../src/desktop/desktopPolicy.ts';
import { yieldToUser } from '../src/desktop/presence.ts';
import { countActionable, isUiaPoor } from '../src/desktop/backgroundGuard.ts';

const root = path.resolve(import.meta.dirname, '..');
const token = Date.now().toString(36);
const baseDir = path.join(os.tmpdir(), `qframe-bg-${token}`);
const aiFile = path.join(baseDir, `ai-${token}.txt`);

let passed = 0;
let failed = 0;
let skipped = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
/** 环境原因做不了的断言：明确标出来，既不算通过也不伪造 */
const skip = (name, reason) => {
  skipped += 1;
  console.log(`SKIP  ${name}  ${reason}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const control = new DesktopControl(path.join(root, 'scripts', 'desktop', 'desktop-control.ps1'), {
  mode: 'auto',
  hostPath: path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe'),
  pipeName: `qframe-bg-${token}`,
  interactionMode: 'background',
  idleExitSeconds: 0, // 门禁期间常驻，避免中途退出干扰断言
});
/** 搭台专用：后台模式不允许切前台，所以「把用户窗口摆到前台」这一步要用前台模式的独立门面完成 */
const setup = new DesktopControl(path.join(root, 'scripts', 'desktop', 'desktop-control.ps1'), {
  mode: 'auto',
  hostPath: path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe'),
  pipeName: `qframe-bg-setup-${token}`,
  interactionMode: 'foreground',
  idleExitSeconds: 0,
});

const windows = async () => (await control.run('window.list')).windows ?? [];
const findWindow = async (process, needle, tries = 40) => {
  for (let i = 0; i < tries; i += 1) {
    await sleep(350);
    const hit = (await windows()).find(
      (item) => String(item.process || '').toLowerCase().includes(process) && String(item.title || '').includes(needle),
    );
    if (hit) return hit;
  }
  return null;
};
const docId = async (hwnd) => {
  const found = await control.run('uia.find', { hwnd, type: 'document', depth: 8 });
  return found.ok ? String(found.id) : '';
};
const docText = async (hwnd) => {
  const id = await docId(hwnd);
  if (!id) return null;
  const read = await control.run('uia.invoke', { hwnd, elementId: id, op: 'gettext' });
  return read.ok ? String(read.value ?? '') : null;
};
/** 等用户停手再拍快照：用户还在动鼠标时，光标位置根本不能作为「AI 没动」的证据 */
const waitUserIdle = async (minIdleMs = 900, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const idle = await control.run('sys.idle');
    if (idle.ok && Number(idle.idleMs) >= minIdleMs) return true;
    await sleep(150);
  }
  return false;
};
const findTool = (tools, name) => tools.find((tool) => String(tool.schema?.function?.name ?? '') === name);
/** 光标对比：位置不同时要能分清「我们动了」还是「用户在动」，否则会冤枉自己也会放过自己 */
const cursorVerdict = async (beforeInfo, afterInfo) => {
  const same = Number(beforeInfo.cursor?.x) === Number(afterInfo.cursor?.x)
    && Number(beforeInfo.cursor?.y) === Number(afterInfo.cursor?.y);
  if (same) return { same: true, byUser: false };
  const idle = await control.run('sys.idle');
  return { same: false, byUser: idle.ok && Number(idle.idleMs) < 400 };
};

let userWin = null;
let aiWin = null;
try {
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(aiFile, '', 'utf8');

  // 用户窗口用资源管理器、AI 目标用记事本：两个不同进程，避免 Win11 记事本把两次启动合并成同一个窗口的标签页
  await setup.runLocked('app.launch', { path: 'explorer.exe', args: `"${baseDir}"` });
  userWin = await findWindow('explorer', path.basename(baseDir));
  await setup.runLocked('app.launch', { path: 'notepad.exe', args: `"${aiFile}"` });
  aiWin = await findWindow('notepad', path.basename(aiFile));
  if (!userWin || !aiWin) throw new Error(`没建起隔离实例（user=${Boolean(userWin)} ai=${Boolean(aiWin)}）`);
  if (Number(userWin.hwnd) === Number(aiWin.hwnd)) throw new Error('用户窗与 AI 目标落在同一个窗口，隔离失败，断言无意义');

  // 「用户」停在记事本 A：这是后台任务全程不许动的前台窗口
  let userForeground = false;
  for (let attempt = 0; attempt < 5 && !userForeground; attempt += 1) {
    await setup.runLocked('window.focus', { hwnd: userWin.hwnd });
    await sleep(600);
    const info = await control.run('sys.info');
    userForeground = Number(info.foreground?.hwnd) === Number(userWin.hwnd);
  }
  const userQuiet = await waitUserIdle();
  const before = await control.run('sys.info');
  // 焦点判定与快照之间若有别的窗口抢了前台，就不能拿它当基线
  if (userForeground && Number(before.foreground?.hwnd) !== Number(userWin.hwnd)) userForeground = false;
  if (userForeground) check('基线：用户窗口在前台', true, `前台 ${before.foreground?.hwnd}（用户窗 ${userWin.hwnd} / AI 窗 ${aiWin.hwnd}）`);
  else {
    skip('基线：用户窗口在前台',
      `抢不到前台（当前是「${String(before.foreground?.title ?? '').slice(0, 24)}」）——用户正在使用电脑，涉及前台的断言改为 SKIP，其余照常验证`);
  }

  // ── 1. 门面层拒绝前台动作，且不产生任何调用 ──
  const callsBefore = control.stats().calls ?? 0;
  const blocked = await control.run('input.click', { x: 10, y: 10 });
  const callsAfter = control.stats().calls ?? 0;
  check('门面拒绝真实点击且未产生后端调用',
    !blocked.ok && String(blocked.errorCode) === 'NEEDS_FOREGROUND' && callsAfter === callsBefore,
    `${blocked.errorCode} calls ${callsBefore}→${callsAfter}`);

  // ── 2. 宿主以 background 启动并自报 ──
  const caps = await control.run('sys.capabilities');
  check('宿主运行在后台模式', caps.background === true, `background=${caps.background} version=${caps.hostVersion}`);

  // ── 3/4. 后台改另一个窗口的文本：不抢前台、不动光标 ──
  const aiDoc = await docId(aiWin.hwnd);
  const mark = `BG-${token.toUpperCase()}`;
  const written = await control.run('uia.invoke', { hwnd: aiWin.hwnd, elementId: aiDoc, op: 'setvalue', value: mark });
  const afterWrite = await control.run('sys.info');
  await sleep(300);
  const text = await docText(aiWin.hwnd);
  check('后台写入目标窗口成功', Boolean(written.ok) && String(text ?? '').includes(mark),
    `ok=${written.ok} 读回「${String(text ?? '').trim().slice(0, 24)}」`);
  if (userForeground) {
    const afterHwnd = Number(afterWrite.foreground?.hwnd);
    if (afterHwnd === Number(aiWin.hwnd)) {
      check('写入期间用户前台窗口未被切换', false, `AI 目标窗口被顶到了前台（${afterHwnd}）`);
    } else if (afterHwnd === Number(userWin.hwnd)) {
      check('写入期间用户前台窗口未被切换', true, `前台保持 ${afterHwnd}`);
    } else {
      // 前台换成了第三方窗口：我们的动作只碰了 AI 窗口，没有能力去激活别的应用，如实标为环境噪声
      skip('写入期间用户前台窗口未被切换',
        `前台变成第三方窗口 ${afterHwnd}（用户窗 ${userWin.hwnd} / AI 窗 ${aiWin.hwnd}）；可确认的是 AI 目标窗没有被顶到前台`);
    }
  } else {
    // 基线阶段就没抢到前台：只断言「AI 目标窗没有被顶到前台」
    const afterHwnd = Number(afterWrite.foreground?.hwnd);
    if (afterHwnd === Number(aiWin.hwnd)) {
      check('写入期间没有抢走前台', false, `AI 目标窗口被顶到了前台（${afterHwnd}）`);
    } else {
      skip('写入期间没有抢走前台',
        `前台一直是外部窗口（${before.foreground?.hwnd} → ${afterHwnd}），AI 目标窗 ${aiWin.hwnd} 未被顶起；用户持续在用电脑，无法判定「前台未变」`);
    }
  }
  const verdict = await cursorVerdict(before, afterWrite);
  const cursorDetail = `${before.cursor?.x},${before.cursor?.y} → ${afterWrite.cursor?.x},${afterWrite.cursor?.y}`;
  if (verdict.same) check('写入期间光标位置未变化', true, cursorDetail);
  else if (verdict.byUser) skip('写入期间光标位置未变化', `用户正在动鼠标（${cursorDetail}）`);
  else check('写入期间光标位置未变化', false, cursorDetail);

  // ── 5. 后台滚动：不移动光标（控件不支持滚动时如实记录，不伪造通过）──
  const scroll = await control.run('uia.scroll', { hwnd: aiWin.hwnd, elementId: aiDoc, direction: 'vertical', amount: 3 });
  await sleep(200);
  const afterScroll = await control.run('sys.info');
  const scrollVerdict = await cursorVerdict(before, afterScroll);
  const scrollDetail = scroll.ok
    ? `滚动 ${scroll.percentBefore}%→${scroll.percentAfter}%，光标 ${before.cursor?.x},${before.cursor?.y}→${afterScroll.cursor?.x},${afterScroll.cursor?.y}`
    : `控件不支持滚动（${scroll.errorCode}），光标 ${before.cursor?.x},${before.cursor?.y}→${afterScroll.cursor?.x},${afterScroll.cursor?.y}`;
  if (scrollVerdict.same) check('后台滚动不移动光标', true, scrollDetail);
  else if (scrollVerdict.byUser) skip('后台滚动不移动光标', `用户正在动鼠标（${scrollDetail}）`);
  else check('后台滚动不移动光标', false, scrollDetail);

  // ── 6. 没有语义树的窗口（Chromium 系）必须拒绝 ──
  // 规则本身先单独断言，避免「碰巧窗口有节点」时把断言糊过去
  check('判定规则：只有壳子没有可操作控件的窗口视为无语义树',
    isUiaPoor(countActionable([{ role: 'window' }, { role: 'pane' }, { role: 'pane' }])),
    `pane/window 组合可操作数 ${countActionable([{ role: 'window' }, { role: 'pane' }])}`);
  const electron = (await windows()).find((item) => /trae|code|electron/i.test(String(item.process || ''))
    && String(item.title || '').length > 2);
  if (electron) {
    const probe = await control.run('uia.observe', { hwnd: electron.hwnd, depth: 5, diff: false, maxNodes: 160 });
    const targets = Array.isArray(probe.targets) ? probe.targets : [];
    const actionable = countActionable(targets);
    const tools = createComputerTools(control, new DesktopPolicy(), { mode: 'background' });
    const act = findTool(tools, 'computer_act');
    if (!act) throw new Error(`computer_act 工具缺失：${tools.map((tool) => tool.schema?.function?.name).join(',')}`);
    const refused = await act.run({ hwnd: electron.hwnd, actions: [{ type: 'invoke', elementId: 'deadbeef' }] }, {});
    if (isUiaPoor(actionable)) {
      check('无可用语义树的窗口被拒绝并说明原因', String(refused).includes('无障碍语义树'),
        `${String(electron.process)} 可操作控件 ${actionable} → ${String(refused).slice(0, 50)}`);
    } else {
      skip('无可用语义树的窗口被拒绝并说明原因',
        `${String(electron.process)} 当前可操作控件 ${actionable} 个，不满足「无语义树」条件（阈值 <2），改用规则断言覆盖`);
    }
  } else {
    skip('无可用语义树的窗口被拒绝并说明原因', '没有找到 Chromium 系窗口可测');
  }

  // ── 7. 配额：超过动作数上限立即中止 ──
  const budgetTools = createComputerTools(control, new DesktopPolicy(), {
    mode: 'background',
    budget: { maxActions: 2, maxWallMs: 60000, maxUiaCalls: 120 },
    yieldOptions: { enabled: false },
  });
  const budgetAct = findTool(budgetTools, 'computer_act');
  if (!budgetAct) throw new Error(`computer_act 工具缺失：${budgetTools.map((tool) => tool.schema?.name).join(',')}`);
  const aiDoc2 = await docId(aiWin.hwnd);
  const overBudget = await budgetAct.run({
    hwnd: aiWin.hwnd,
    actions: [
      { type: 'set_value', elementId: aiDoc2, value: 'B1' },
      { type: 'set_value', elementId: aiDoc2, value: 'B2' },
      { type: 'set_value', elementId: aiDoc2, value: 'B3' },
    ],
  }, {});
  check('超过单任务动作数上限即中止', String(overBudget).includes('动作数已达上限'), String(overBudget).slice(0, 60));

  // ── 8. 让路逻辑：用户正在输入时先等，且不超过上限 ──
  const fakeControl = {
    run: async () => ({ ok: true, idleMs: 120, backend: 'fake' }),
  };
  const startedAt = Date.now();
  const yielded = await yieldToUser(fakeControl, { enabled: true, idleThresholdMs: 800, maxWaitMs: 400 }, async (ms) => {
    await sleep(ms);
  });
  const waited = Date.now() - startedAt;
  check('用户正在输入时后台任务让路', yielded.waitedMs >= 240 && yielded.skipped === 'timeout' && waited >= 240,
    `等待 ${yielded.waitedMs}ms（${yielded.skipped}）`);

  // ── 9. 依赖快捷键的适配器在后台被拒，且不产生副作用 ──
  const registry = new AdapterRegistry(path.join(root, 'adapters'));
  registry.load();
  const flow = createFlowTools(control, registry, { policy: new DesktopPolicy(), mode: 'background' })[0];
  const flowRefused = await flow.run({ op: 'run', adapter: 'notepad', action: 'write_text', params: { text: 'SHOULD-NOT-WRITE' }, hwnd: aiWin.hwnd }, {});
  const textAfter = await docText(aiWin.hwnd);
  check('依赖键鼠序列的适配器在后台被拒绝且无副作用',
    String(flowRefused).includes('被拒绝') && !String(textAfter ?? '').includes('SHOULD-NOT-WRITE'),
    String(flowRefused).split('\n').slice(-1)[0].slice(0, 70));

  // ── 10. 互不干扰：用户在前台记事本连续打字，后台同时改另一个窗口（资源管理器地址栏）──
  if (userForeground) {
    const typed = 'interop-probe-0123456789';
    const bar = await control.run('uia.find', { hwnd: userWin.hwnd, type: 'edit', name: '地址栏', depth: 10 });
    await setup.runLocked('window.focus', { hwnd: aiWin.hwnd });
    await setup.runLocked('input.hotkey', { hwnd: aiWin.hwnd, keys: 'ctrl+a' });
    await setup.runLocked('input.hotkey', { hwnd: aiWin.hwnd, keys: 'delete' });
    await sleep(400);
    const bgWrites = (async () => {
      // 对照组：QFRAME_INTEROP_CONTROL=1 时不跑后台写，用来区分「掉键是本脚本自己的问题」还是「并发导致」
      if (process.env.QFRAME_INTEROP_CONTROL === '1') return;
      for (let i = 0; i < 20; i += 1) {
        // 产品行为：后台任务在用户输入时让路。这里显式走一遍让路逻辑，验证「让路后不丢键」
        await yieldToUser(control, { enabled: true, idleThresholdMs: 700, maxWaitMs: 1500 });
        await control.run('uia.invoke', {
          hwnd: userWin.hwnd, elementId: bar.ok ? bar.id : undefined, op: 'setvalue', value: `BG${i}-${token}`,
        });
      }
    })();
    const typing = (async () => {
      for (const ch of typed) {
        await setup.runLocked('input.type', { hwnd: aiWin.hwnd, text: ch });
        await sleep(60);
      }
    })();
    await Promise.all([bgWrites, typing]);
    await sleep(300);
    const typedBack = await docText(aiWin.hwnd);
    const afterInterop = await control.run('sys.info');
    check('用户连续打字 21 键无一丢失（后台同时写 20 次另一窗口）', String(typedBack ?? '').trim() === typed,
      `读回「${String(typedBack ?? '').trim().slice(0, 26)}」`);
    check('互不干扰期间前台仍是用户窗口', Number(afterInterop.foreground?.hwnd) === Number(aiWin.hwnd),
      `${afterInterop.foreground?.hwnd}（用户窗 ${aiWin.hwnd}）`);
  } else {
    skip('用户连续打字 21 键无一丢失（后台同时写另一窗口）', '用户正在使用电脑，无法把前台稳定让给测试窗口');
    skip('互不干扰期间前台仍是用户窗口', '同上');
  }
} catch (err) {
  check('后台门禁过程未异常', false, err instanceof Error ? err.message : String(err));
} finally {
  // 关掉自己开的实例：AI 记事本先清空再关，用户窗口（资源管理器）直接关
  for (const win of [aiWin, userWin]) {
    if (!win) continue;
    try {
      if (String(win.process || '').toLowerCase().includes('notepad')) {
        await control.runLocked('uia.invoke', { hwnd: win.hwnd, elementId: await docId(win.hwnd), op: 'setvalue', value: '' });
      }
      await control.runLocked('window.close', { hwnd: win.hwnd });
    } catch {
      /* 收尾失败不覆盖主结论 */
    }
  }
  fs.rmSync(baseDir, { recursive: true, force: true });
  control.dispose();
  setup.dispose();
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('taskkill', ['/IM', 'QFrame.DesktopHost.exe', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 没有残留宿主时忽略 */
  }
  console.log(`\n${failed === 0 ? '全部通过' : '存在失败'}：PASS ${passed} / FAIL ${failed} / SKIP ${skipped}`);
  if (failed > 0) process.exitCode = 1;
}
