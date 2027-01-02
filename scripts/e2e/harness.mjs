/**
 * E2E 门禁的启动与连接基座（卡片 7）
 *
 * 做法：用 playwright-core 以 CDP 方式附加到 Electron（不下载浏览器，复用应用自己的 Chromium）。
 * 隔离：
 *   - `--user-data-dir` 指向临时目录 → 不碰真实用户配置（main.ts 见到该参数就不覆盖 userData）
 *   - `MCODEX_DATA_DIR` 指向临时目录 → 项目/设置都落在临时数据根，不污染 Documents
 * 退出：先断开 CDP，再结束主进程；Electron 的渲染/GPU 子进程随 Chromium 的 job object 一起退出。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 找一个空闲端口给 --remote-debugging-port 用 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function electronExecutable() {
  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (!fs.existsSync(exe)) throw new Error(`找不到 Electron 可执行文件：${exe}（先执行 npm install）`);
  return exe;
}

async function waitForDebugPort(port, timeoutMs, getLog) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
      if (res.ok) return await res.json();
    } catch {
      // 还没起来，继续等
    }
    await sleep(200);
  }
  throw new Error(`等待调试端口 ${port} 超时（${timeoutMs}ms）\n应用日志：\n${getLog().slice(-1500)}`);
}

/**
 * 启动被测应用并连上它的 studio 页面。
 * @returns {{ browser, page, child, port, temp, log, close }}
 */
export async function launchApp(options = {}) {
  const main = path.join(ROOT, 'dist-desktop', 'main.cjs');
  if (!fs.existsSync(main)) throw new Error('dist-desktop/main.cjs 不存在，请先执行 npm run build:app');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-e2e-'));
  const userDataDir = path.join(temp, 'user-data');
  const dataDir = path.join(temp, 'data');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const port = await freePort();
  const child = spawn(
    electronExecutable(),
    [
      ROOT,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      // 后台时不节流定时器：否则等 UI 状态会莫名超时
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      ...(options.args || []),
    ],
    {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, MCODEX_DATA_DIR: dataDir, ...(options.env || {}) },
    },
  );

  let log = '';
  const push = (chunk) => {
    log += chunk.toString('utf8');
    if (log.length > 20000) log = log.slice(-12000);
  };
  child.stdout?.on('data', push);
  child.stderr?.on('data', push);

  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));

  const { chromium } = await import('playwright-core');
  await waitForDebugPort(port, options.bootTimeoutMs ?? 60000, () => log);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);

  const context = browser.contexts()[0];
  if (!context) throw new Error('CDP 已连接但没有拿到浏览器上下文');

  // 首屏可能先出窗口再出页面，轮询到 studio.html 为止
  const deadline = Date.now() + (options.pageTimeoutMs ?? 60000);
  let page = null;
  while (Date.now() < deadline && !page) {
    page = context.pages().find((item) => item.url().includes('studio.html') && !item.url().includes('assistant=detached')) || null;
    if (!page) await sleep(250);
  }
  if (!page) throw new Error(`没找到 studio 页面（已开页面：${context.pages().map((item) => item.url()).join(', ')}）`);

  await page.waitForLoadState('domcontentloaded').catch(() => {});
  // 侧栏出现即视为首屏就绪
  await page.waitForSelector('.nav-item[data-page="home"]', { timeout: options.readyTimeoutMs ?? 60000 });

  const close = async () => {
    try { await browser.close(); } catch { /* 连接可能已断 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    await Promise.race([exited, sleep(6000)]);
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  };

  return { browser, page, context, child, port, temp, dataDir, getLog: () => log, close };
}

/** 极简断言器：收集每条链路的通过/失败，最后统一给退出码 */
export function createReporter() {
  const results = [];
  const started = Date.now();
  return {
    results,
    async run(name, fn) {
      const at = Date.now();
      try {
        const detail = await fn();
        results.push({ name, ok: true, detail: detail || '', ms: Date.now() - at });
        console.log(`PASS  ${name}${detail ? `  ${detail}` : ''}  ${Date.now() - at}ms`);
      } catch (err) {
        results.push({ name, ok: false, detail: err.message, ms: Date.now() - at });
        console.log(`FAIL  ${name}  ${err.message}  ${Date.now() - at}ms`);
      }
    },
    summary() {
      const passed = results.filter((item) => item.ok).length;
      console.log('');
      console.log(`${passed}/${results.length} 通过，总耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
      if (passed !== results.length) {
        console.log(`失败项：${results.filter((item) => !item.ok).map((item) => `${item.name}（${item.detail}）`).join(' / ')}`);
        process.exitCode = 1;
      }
      return passed === results.length;
    },
  };
}
