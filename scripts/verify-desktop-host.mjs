/**
 * 桌面控制双通道门禁（P0）
 *
 * 覆盖：
 *  1. 宿主通道时延（sys.info P50 ≤ 30ms，对照 PowerShell 通道的冷启动）
 *  2. 两条通道结果一致（同一动作，windows 数量与字段结构对齐）
 *  3. 写动作串行（并发 5 个写操作，实际最大并发必须为 1）
 *  4. 能力回退（UIA 动作在宿主上不支持 → 自动落到 PowerShell 并成功）
 *
 * 用法：npm run verify:desktop
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopControl } from '../src/desktop/desktopControl.ts';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts', 'desktop', 'desktop-control.ps1');
const hostPath = path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pct = (list, p) => {
  const sorted = [...list].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2));
};

async function bench(control, action, rounds) {
  const times = [];
  for (let i = 0; i < rounds; i += 1) {
    const started = process.hrtime.bigint();
    const result = await control.run(action, {});
    times.push(Number(process.hrtime.bigint() - started) / 1e6);
    if (!result.ok) return { failed: result.error ?? '动作失败', times };
  }
  return { times, p50: pct(times, 50), p95: pct(times, 95) };
}

check('宿主可执行文件存在', fs.existsSync(hostPath), hostPath);

// 这两个门面测的是「通道本身」，必须显式用前台模式：默认已改为后台静默
const pipeControl = new DesktopControl(script, { mode: 'pipe', hostPath, pipeName: `qframe-gate-${Date.now()}`, interactionMode: 'foreground' });
const psControl = new DesktopControl(script, { mode: 'powershell', interactionMode: 'foreground' });

try {
  const caps = await pipeControl.capabilities();
  check('宿主返回能力清单', caps.platform === 'win32' && caps.uia === true, JSON.stringify(caps));

  const pipeInfo = await bench(pipeControl, 'sys.info', 100);
  check('宿主通道 sys.info 全部成功', !pipeInfo.failed, pipeInfo.failed ?? `${pipeInfo.times.length} 次`);
  check('宿主通道 P50 ≤ 30ms', pipeInfo.p50 <= 30, `P50 ${pipeInfo.p50}ms / P95 ${pipeInfo.p95}ms`);

  const psInfo = await bench(psControl, 'sys.info', 10);
  check('PowerShell 通道仍可用（兜底）', !psInfo.failed, psInfo.failed ?? '');
  if (!pipeInfo.failed && !psInfo.failed) {
    check('宿主较 PowerShell 提速 ≥5 倍', psInfo.p50 / Math.max(pipeInfo.p50, 0.01) >= 5,
      `${psInfo.p50}ms → ${pipeInfo.p50}ms（${(psInfo.p50 / Math.max(pipeInfo.p50, 0.01)).toFixed(0)}×）`);
  }

  // 结果一致性：字段结构与数量级必须对齐，否则回退会改变模型看到的东西
  const pipeWindows = await pipeControl.run('window.list');
  const psWindows = await psControl.run('window.list');
  const pipeCount = Array.isArray(pipeWindows.windows) ? pipeWindows.windows.length : -1;
  const psCount = Array.isArray(psWindows.windows) ? psWindows.windows.length : -1;
  check('两通道 window.list 结果同量级', pipeWindows.ok && psWindows.ok && Math.abs(pipeCount - psCount) <= 2,
    `宿主 ${pipeCount} / PowerShell ${psCount}`);
  const sample = (pipeWindows.windows ?? [])[0] ?? {};
  check('窗口字段结构一致', ['hwnd', 'title', 'pid', 'x', 'y', 'w', 'h'].every((key) => key in sample), Object.keys(sample).join(','));

  // 写动作串行：系统只有一个光标，并发写必须排队
  pipeControl.resetConcurrency();
  await Promise.all(Array.from({ length: 5 }, () => pipeControl.runLocked('sys.info').then(() => sleep(40))));
  const stats = pipeControl.stats();
  check('写动作串行（最大并发 1）', stats.maxConcurrent === 1, `maxConcurrent=${stats.maxConcurrent}`);
  check('stats 报出当前通道', stats.backend === 'pipe', stats.backend);

  // UIA 已迁入宿主（P1）：观察 → 语义定位 → 增量 diff
  check('宿主声明 UIA 能力', caps.uia === true, `uia=${String(caps.uia)}`);
  const observed = await pipeControl.run('uia.observe', { depth: 4, diff: true });
  const targets = Array.isArray(observed.targets) ? observed.targets : [];
  check('uia.observe 返回语义树与可定位目标', Boolean(observed.ok) && Number(observed.count) > 0 && targets.length > 0,
    `节点 ${String(observed.count)} / 目标 ${targets.length}`);
  check('首轮观察标记为首次（不发增量）', observed.diff?.first === true, JSON.stringify(observed.diff));
  const second = await pipeControl.run('uia.observe', { depth: 4, diff: true });
  check('二次观察返回增量而非全量', second.diff?.first === false && Array.isArray(second.diff?.changed), JSON.stringify(second.diff));

  // 语义定位：拿到的元素坐标必须落在窗口矩形内（不做任何输入注入）
  const windowTarget = (pipeWindows.windows ?? []).find((item) => item.title);
  if (windowTarget) {
    const found = await pipeControl.run('uia.find', { hwnd: windowTarget.hwnd, name: String(windowTarget.title).slice(0, 24), depth: 3 });
    const inside = found.ok && found.x >= windowTarget.x - 2 && found.y >= windowTarget.y - 2
      && found.x + found.w <= windowTarget.x + windowTarget.w + 2 && found.y + found.h <= windowTarget.y + windowTarget.h + 2;
    check('uia.find 定位到的元素在窗口矩形内', inside,
      found.ok ? `元素 ${found.x},${found.y} ${found.w}×${found.h} / 窗口 ${windowTarget.x},${windowTarget.y} ${windowTarget.w}×${windowTarget.h}` : String(found.error));

    // 语义点击解析（dryRun，不移动光标、不真正点击）：坐标必须落在元素中心附近
    const resolved = await pipeControl.run('input.click', { elementId: found.id, hwnd: windowTarget.hwnd, dryRun: true });
    const centerX = found.x + found.w / 2;
    const centerY = found.y + found.h / 2;
    check('按 elementId 解析出的点击坐标在元素中心', Boolean(resolved.ok) && Math.abs(resolved.x - centerX) <= 2 && Math.abs(resolved.y - centerY) <= 2,
      resolved.ok ? `解析 ${resolved.x},${resolved.y} / 中心 ${centerX},${centerY}` : String(resolved.error));
  } else {
    console.log('SKIP  没有窗口，跳过语义定位检查');
  }

  // 新工具面：语义三件套必须存在，且只读路径能跑通
  const { createComputerTools } = await import('../src/tools/computer.ts');
  const computerTools = createComputerTools(pipeControl);
  check('语义工具面包含 observe/act/app', computerTools.map((tool) => tool.schema.function.name).join(',') === 'computer_observe,computer_act,computer_app',
    computerTools.map((tool) => tool.schema.function.name).join(','));
  const observeTool = computerTools.find((tool) => tool.schema.function.name === 'computer_observe');
  const observable = await observeTool.run({ depth: 3, diff: false }, {});
  check('computer_observe 输出可读语义树', typeof observable === 'string' && observable.includes('节点') && !observable.startsWith('失败'),
    String(observable).split('\n')[0].slice(0, 60));
  const appTool = computerTools.find((tool) => tool.schema.function.name === 'computer_app');
  const listed = await appTool.run({ op: 'list' }, {});
  check('computer_app list 返回窗口清单', typeof listed === 'string' && /^\d+/.test(listed.trim()), String(listed).split('\n')[0].slice(0, 50));

  // UIA 动作不再触发跨通道回退（宿主自己就能做）
  if (windowTarget) {
    const tree = await pipeControl.run('uia.tree', { hwnd: windowTarget.hwnd, depth: 1 });
    check('UIA 动作由宿主直接完成', Boolean(tree.ok) && Number(tree.count) >= 0 && pipeControl.stats().backend === 'pipe',
      `节点 ${String(tree.count)}`);
  }

  // 宿主缺失时必须仍可用（纯 PowerShell 兜底）
  const missing = new DesktopControl(script, { mode: 'auto', hostPath: path.join(root, 'resources', 'native', '__missing__.exe') });
  const fallbackInfo = await missing.run('sys.info');
  check('宿主缺失时自动回落 PowerShell', Boolean(fallbackInfo.ok) && missing.backendName === 'powershell', missing.backendName);
  missing.dispose();
} finally {
  pipeControl.dispose();
  psControl.dispose();
  // 宿主是外部进程，dispose 只断开管道，这里确认没有残留
  await sleep(200);
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log(`失败项：${failed.map((item) => item.name).join('；')}`);
  process.exitCode = 1;
}

// 关掉仍存活的宿主进程，避免门禁留下后台进程
try {
  const { execFileSync } = await import('node:child_process');
  execFileSync('taskkill', ['/IM', 'QFrame.DesktopHost.exe', '/F'], { stdio: 'ignore', windowsHide: true });
} catch {
  // 没有残留进程时会非零退出，忽略
}
void os;
