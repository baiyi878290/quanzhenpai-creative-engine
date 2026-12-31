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

const pipeControl = new DesktopControl(script, { mode: 'pipe', hostPath, pipeName: `qframe-gate-${Date.now()}` });
const psControl = new DesktopControl(script, { mode: 'powershell' });

try {
  const caps = await pipeControl.capabilities();
  check('宿主返回能力清单', caps.platform === 'win32' && caps.uia === false, JSON.stringify(caps));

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

  // UIA 尚未迁入宿主：必须自动回退到 PowerShell，而不是直接失败
  const target = (pipeWindows.windows ?? []).find((item) => item.title);
  if (target?.hwnd) {
    const tree = await pipeControl.run('uia.tree', { hwnd: target.hwnd, depth: 1 });
    check('宿主不支持的动作自动回退 PowerShell', Boolean(tree.ok) && Number(tree.count) >= 0,
      tree.ok ? `节点 ${String(tree.count)}` : String(tree.error));
  } else {
    console.log('SKIP  没有可用窗口，跳过 UIA 回退检查');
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
