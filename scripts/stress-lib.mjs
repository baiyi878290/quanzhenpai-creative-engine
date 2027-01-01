/**
 * 黑盒对标：LibTV Desktop vs 全帧引擎（只测量，不改被测系统）
 *
 * A. LibTV 基线
 *    - PowerShell（Start-Process + Stopwatch）量「进程出现 → 主窗口出现」，最多等 90 秒；
 *    - 静置 30 秒，每秒采样一次进程树 WorkingSet64 之和与 CPU 之和；
 *    - UI Automation 找主窗口里的导航/菜单类按钮，逐个 Invoke 并轮询「标题或 UIA 文本长度变化」计响应耗时（超时记 2000ms）；
 *      危险项（删除/退出/卸载/购买…）一律不点；拿不到可点控件（登录页等）就降级：uiClicks 留空、note 写原因、退出码仍为 0；
 *    - 用 UIA WindowPattern.Close 关闭，失败再发 WM_CLOSE（CloseMainWindow），不强杀；
 *    - 记录安装体积、可执行文件大小、版本目录名（安装目录下 v/ 里的目录名）。
 *
 * B. 全帧引擎同口径基线
 *    - 启动参数照搬 scripts/verify-assistant-latency.mjs 的 106-118 行，但不用临时 user-data-dir，只加 --remote-debugging-port；
 *    - 已有「全帧引擎」窗口就记录 variant=existing-instance 直接复用（不 spawn、结束也不关）；
 *    - 指标同口径：进程出现→窗口出现、30 秒采样、侧栏 [data-page] 点击到 .page.active 的耗时。
 *
 * 跑法：node scripts/stress-lib.mjs --run-id 20270101T1200-normal
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA_ROOT = 'F:\\mCodex Studio';
const STRESS_ROOT = path.join(DATA_ROOT, 'diagnostics', 'stress');
const LIBTV_INSTALL = 'D:\\Users\\Administrator\\AppData\\Local\\Programs\\LibTV Desktop';
const LIBTV_EXE = path.join(LIBTV_INSTALL, 'LibTV Desktop.exe');

const SAMPLE_SECONDS = 30;
const COLD_START_LIMIT_MS = 90000;
const CLICK_TIMEOUT_MS = 2000;
const NAV_PAGES = ['canvas', 'projects', 'board', 'timeline', 'settings'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pad2(value) {
  return String(value).padStart(2, '0');
}

function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}T${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

function parseArgs(argv) {
  const out = { runId: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-id') out.runId = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--run-id=')) out.runId = arg.slice('--run-id='.length);
  }
  return out;
}

/** PowerShell 单引号字符串（内部单引号双写） */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPs(script, { sta = false, timeout = 180000 } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  if (sta) args.push('-STA');
  args.push('-Command', script);
  try {
    return execFileSync('powershell', args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }).replace(/^\uFEFF/, '').trim();
  } catch (error) {
    const out = String(error.stdout || '').replace(/^\uFEFF/, '').trim();
    if (out) return out;
    throw error;
  }
}

function runPsJson(script, options) {
  const text = runPs(script, options);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/* ───────────────── 硬件 ───────────────── */

function readHardware() {
  const script = `
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$cs = Get-CimInstance Win32_ComputerSystem
$gpu = Get-CimInstance Win32_VideoController | Where-Object { $_.Name } | Select-Object -First 1
[pscustomobject]@{
  cpu = [string]$cpu.Name
  cores = $cpu.NumberOfCores
  threads = $cpu.NumberOfLogicalProcessors
  totalMemGB = [math]::Round([double]$cs.TotalPhysicalMemory / 1GB, 1)
  gpu = [string]$gpu.Name
} | ConvertTo-Json -Compress
`;
  const data = runPsJson(script) || {};
  return {
    cpu: String(data.cpu || '').trim(),
    cores: data.cores ?? null,
    threads: data.threads ?? null,
    totalMemGB: data.totalMemGB ?? null,
    gpu: String(data.gpu || '').trim(),
    os: `${os.type()} ${os.release()} (${os.arch()})`,
  };
}

/* ───────────────── 目录与体积 ───────────────── */

function dirSizeBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(target);
      else if (entry.isFile()) {
        try {
          total += fs.statSync(target).size;
        } catch {
          /* 读不到的文件跳过 */
        }
      }
    }
  }
  return total;
}

function fileSizeBytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function versionDirOf(installDir) {
  const vRoot = path.join(installDir, 'v');
  try {
    const entries = fs.readdirSync(vRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    if (entries.length) return entries[0].name;
  } catch {
    /* 没有 v/ 目录就退回落空 */
  }
  return '';
}

/* ───────────────── 进程树采样 ───────────────── */

function sampleScript(pid, seconds) {
  return `
$rootPid = ${pid}
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$out = New-Object System.Collections.ArrayList
for ($i = 0; $i -lt ${seconds}; $i++) {
  $procs = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, WorkingSetSize, KernelModeTime, UserModeTime
  $ids = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$ids.Add($rootPid)
  $added = $true
  while ($added) {
    $added = $false
    foreach ($p in $procs) {
      if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
        [void]$ids.Add([int]$p.ProcessId)
        $added = $true
      }
    }
  }
  $rss = 0
  $cpu = 0
  foreach ($p in $procs) {
    if ($ids.Contains([int]$p.ProcessId)) {
      $rss += [double]$p.WorkingSetSize
      $cpu += ([double]$p.KernelModeTime + [double]$p.UserModeTime) / 10000000
    }
  }
  [void]$out.Add([pscustomobject]@{
    t = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    rssMB = [math]::Round($rss / 1MB, 1)
    cpuSec = [math]::Round($cpu, 2)
  })
  Start-Sleep -Milliseconds 1000
}
@($out) | ConvertTo-Json -Compress
`;
}

function takeSamples(pid, seconds) {
  const data = runPsJson(sampleScript(pid, seconds), { timeout: (seconds + 30) * 1000 });
  const list = Array.isArray(data) ? data : data ? [data] : [];
  return list.map((item) => ({ t: Number(item.t) || 0, rssMB: Number(item.rssMB) || 0, cpuSec: Number(item.cpuSec) || 0 }));
}

/* ───────────────── A. LibTV ───────────────── */

function launchLibtv() {
  const script = `
$ErrorActionPreference = 'Stop'
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$proc = Start-Process -FilePath ${psQuote(LIBTV_EXE)} -PassThru
$title = ''
$targetPid = $proc.Id
while ($sw.Elapsed.TotalMilliseconds -lt ${COLD_START_LIMIT_MS}) {
  if ($proc.HasExited) { break }
  $proc.Refresh()
  if (-not [string]::IsNullOrWhiteSpace($proc.MainWindowTitle)) { $title = $proc.MainWindowTitle; break }
  Start-Sleep -Milliseconds 120
}
$elapsed = [math]::Round($sw.Elapsed.TotalMilliseconds)
if ([string]::IsNullOrWhiteSpace($title)) {
  # 启动器可能自己退出、窗口落在别的进程上：短兜底扫一次窗口标题
  $deadline = (Get-Date).AddSeconds(5)
  $cand = $null
  while (-not $cand -and (Get-Date) -lt $deadline) {
    $cand = Get-Process | Where-Object { -not [string]::IsNullOrWhiteSpace($_.MainWindowTitle) -and $_.MainWindowTitle -like '*LibTV*' } | Sort-Object Id | Select-Object -First 1
    if (-not $cand) { Start-Sleep -Milliseconds 200 }
  }
  if ($cand) {
    $targetPid = $cand.Id
    $title = $cand.MainWindowTitle
    $elapsed = [math]::Round($sw.Elapsed.TotalMilliseconds)
  }
}
[pscustomobject]@{ pid = $targetPid; ms = $elapsed; title = $title } | ConvertTo-Json -Compress
`;
  return runPsJson(script, { timeout: (COLD_START_LIMIT_MS + 30000) }) || {};
}

function uiaClickScript(pid) {
  return `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$targetPid = ${pid}
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $targetPid)
$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if (-not $win) {
  [pscustomobject]@{ ok = $false; reason = '未找到主窗口'; window = ''; clicks = @(); skipped = @() } | ConvertTo-Json -Depth 5 -Compress
  exit 0
}
function Get-Signature($element) {
  $title = ''
  try { $title = [string]$element.Current.Name } catch { }
  $len = 0
  $count = 0
  try {
    $nodes = $element.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($n in $nodes) {
      if ($count -ge 600) { break }
      try { $len += ([string]$n.Current.Name).Length } catch { }
      $count += 1
    }
  } catch { }
  return "$title|$count|$len"
}
$allow = '首页|主页|项目|素材|模板|工作台|文件|编辑|历史|任务|帮助|设置|账户|账号|我的|会员|导航|菜单|返回|刷新|搜索|导入|导出|新建|生成|记录|上传|下载|教程|更新|语言|通知|工具|作品|草稿'
$deny = '删除|退出|卸载|购买|支付|充值|注销|订阅|关闭|清空|重置|格式化|终止|升级|续费|取消'
$clicks = New-Object System.Collections.ArrayList
$skipped = New-Object System.Collections.ArrayList
$buttons = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)))
$picked = 0
foreach ($b in $buttons) {
  if ($picked -ge 5) { break }
  $label = ''
  try { $label = ([string]$b.Current.Name).Trim() } catch { }
  if ([string]::IsNullOrWhiteSpace($label)) { continue }
  if ($label -match $deny) { [void]$skipped.Add($label + '：危险项不点'); continue }
  if ($label -notmatch $allow) { continue }
  $pattern = $null
  if (-not $b.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { continue }
  $before = Get-Signature $win
  try { $pattern.Invoke() } catch { [void]$skipped.Add($label + '：Invoke 失败'); continue }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $changed = $false
  while ($sw.Elapsed.TotalMilliseconds -lt ${CLICK_TIMEOUT_MS}) {
    Start-Sleep -Milliseconds 100
    if ((Get-Signature $win) -ne $before) { $changed = $true; break }
  }
  [void]$clicks.Add([pscustomobject]@{ label = $label; ms = [math]::Round($sw.Elapsed.TotalMilliseconds); ok = $changed })
  $picked += 1
  Start-Sleep -Milliseconds 300
}
[pscustomobject]@{ ok = $true; reason = ''; window = ([string]$win.Current.Name); clicks = @($clicks); skipped = @($skipped) } | ConvertTo-Json -Depth 5 -Compress
`;
}

function closeLibtv(pid) {
  const script = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$targetPid = ${pid}
$method = ''
if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) {
  [pscustomobject]@{ closed = $true; method = 'already-exited'; stillRunning = $false } | ConvertTo-Json -Compress
  exit 0
}
try {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $targetPid)
  $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
  if ($win) {
    $pattern = $null
    if ($win.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$pattern)) {
      $pattern.Close()
      $method = 'uia-window-close'
    }
  }
} catch { }
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 250
  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }
}
if (Get-Process -Id $targetPid -ErrorAction SilentlyContinue) {
  try {
    $p2 = Get-Process -Id $targetPid
    [void]$p2.CloseMainWindow()
    if ([string]::IsNullOrWhiteSpace($method)) { $method = 'wm-close' } else { $method = $method + '+wm-close' }
  } catch { }
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 250
    if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }
  }
}
$alive = [bool](Get-Process -Id $targetPid -ErrorAction SilentlyContinue)
[pscustomobject]@{ closed = (-not $alive); method = $method; stillRunning = $alive } | ConvertTo-Json -Compress
`;
  return runPsJson(script, { sta: true, timeout: 60000 }) || { closed: false, method: '', stillRunning: true };
}

function measureLibtv() {
  const notes = [];
  const result = {
    installedMB: 0,
    exeMB: 0,
    versionDir: '',
    coldStartMs: null,
    samples: [],
    uiClicks: [],
    note: '',
  };

  if (!fs.existsSync(LIBTV_INSTALL)) {
    result.note = `未找到 LibTV 安装目录：${LIBTV_INSTALL}（已降级，只记录空基线）`;
    console.log(`  LibTV 未安装：${LIBTV_INSTALL}`);
    return result;
  }

  result.installedMB = Math.round((dirSizeBytes(LIBTV_INSTALL) / 1024 / 1024) * 10) / 10;
  result.exeMB = Math.round((fileSizeBytes(LIBTV_EXE) / 1024 / 1024) * 10) / 10;
  result.versionDir = versionDirOf(LIBTV_INSTALL);
  console.log(`  安装体积 ${result.installedMB}MB / 主程序 ${result.exeMB}MB / 版本目录 ${result.versionDir || '（无 v/ 目录）'}`);

  if (!fs.existsSync(LIBTV_EXE)) {
    result.note = `LibTV 主程序不存在：${LIBTV_EXE}（已降级）`;
    console.log(`  LibTV 主程序不存在，跳过启动测量`);
    return result;
  }

  const launched = launchLibtv();
  const pid = Number(launched.pid) || 0;
  const title = String(launched.title || '');
  let coldStartMs = Number(launched.ms) || 0;

  if (!pid) {
    result.note = 'LibTV 启动失败（Start-Process 没有返回进程号），已降级';
    console.log(`  ${result.note}`);
    return result;
  }
  if (!title || coldStartMs >= COLD_START_LIMIT_MS) {
    notes.push(`启动超时：${COLD_START_LIMIT_MS / 1000} 秒内没有等到主窗口标题`);
    coldStartMs = COLD_START_LIMIT_MS;
    console.log(`  启动超时（pid=${pid}）`);
  } else {
    console.log(`  冷启动（进程出现→窗口出现）${coldStartMs}ms，标题「${title}」`);
  }
  result.coldStartMs = coldStartMs;

  console.log(`  静置采样 ${SAMPLE_SECONDS} 秒 …`);
  result.samples = takeSamples(pid, SAMPLE_SECONDS);
  if (result.samples.length) {
    const peak = Math.max(...result.samples.map((item) => item.rssMB));
    const last = result.samples[result.samples.length - 1];
    console.log(`  采样 ${result.samples.length} 点：RSS 峰值 ${peak}MB，末点 ${last.rssMB}MB / CPU ${last.cpuSec}s`);
  } else {
    notes.push('进程树采样为空（进程可能已退出）');
  }

  console.log(`  UI Automation 试点导航类按钮 …`);
  let uia = null;
  try {
    uia = runPsJson(uiaClickScript(pid), { sta: true, timeout: 120000 });
  } catch (error) {
    notes.push(`UIA 探测失败：${error.message}`);
  }
  if (uia && uia.ok && Array.isArray(uia.clicks) && uia.clicks.length) {
    result.uiClicks = uia.clicks.map((item) => ({
      label: String(item.label || ''),
      ms: Number(item.ms) || 0,
      ok: Boolean(item.ok),
    }));
    for (const click of result.uiClicks) {
      console.log(`    「${click.label}」${click.ok ? `${click.ms}ms` : `>${CLICK_TIMEOUT_MS}ms（超时）`}`);
    }
  } else {
    const reason = (uia && uia.reason) || '主窗口里没有可安全点击的导航类按钮（可能停在登录页）';
    notes.push(`UI 点击已降级：${reason}`);
    console.log(`    UI 点击已降级：${reason}`);
  }

  const closed = closeLibtv(pid);
  if (!closed.closed) {
    notes.push(`LibTV 未在预期时间内退出（${closed.method || '未知方式'}），未强杀`);
    console.log(`  LibTV 未按预期退出（仍运行，未强杀）`);
  } else {
    console.log(`  已关闭 LibTV（${closed.method || 'window-close'}）`);
  }

  result.note = notes.length ? notes.join('；') : '正常：启动、采样、UI 点击、关闭全部完成';
  return result;
}

/* ───────────────── B. 全帧引擎 ───────────────── */

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function findQmframeInstances() {
  const script = `
$rows = Get-Process | Where-Object { -not [string]::IsNullOrWhiteSpace($_.MainWindowTitle) -and $_.MainWindowTitle -like '*全帧引擎*' } | ForEach-Object {
  $cmd = $null
  try { $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)").CommandLine } catch { }
  [pscustomobject]@{ id = $_.Id; title = $_.MainWindowTitle; cmd = $cmd }
}
@($rows) | ConvertTo-Json -Compress
`;
  const data = runPsJson(script, { timeout: 60000 });
  const list = Array.isArray(data) ? data : data ? [data] : [];
  return list.filter((item) => item && Number(item.id));
}

function cdpClient(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const callId = ++id;
    const timer = setTimeout(() => {
      pending.delete(callId);
      reject(new Error(`CDP ${method} 20 秒超时`));
    }, 20000);
    pending.set(callId, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

async function findStudioPage(debugPort) {
  try {
    const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1500) }).then((res) => res.json());
    return pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached')) || null;
  } catch {
    return null;
  }
}

async function navClicks(cdp) {
  const out = [];
  for (const page of NAV_PAGES) {
    const clicked = await cdp.evaluate(`(() => {
      const btn = document.querySelector('[data-page="${page}"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`).catch(() => false);
    if (!clicked) {
      out.push({ page, ms: CLICK_TIMEOUT_MS, ok: false, reason: '侧栏没有该入口' });
      console.log(`    「${page}」侧栏入口不存在，跳过`);
      continue;
    }
    const started = Date.now();
    let active = '';
    let ok = false;
    while (Date.now() - started < CLICK_TIMEOUT_MS) {
      active = await cdp.evaluate(`(() => { const el = document.querySelector('.page.active'); return el ? el.id : ''; })()`).catch(() => '');
      if (active === `page-${page}`) {
        ok = true;
        break;
      }
      await sleep(40);
    }
    const ms = Math.min(Date.now() - started, CLICK_TIMEOUT_MS);
    out.push({ page, ms, ok, active });
    console.log(`    「${page}」${ok ? `${ms}ms` : `>${CLICK_TIMEOUT_MS}ms（未切到 page-${page}，当前 ${active || '空'}）`}`);
    await sleep(250);
  }
  return out;
}

async function measureQmframe() {
  const result = { variant: 'spawned', coldStartMs: null, samples: [], navClicks: [], note: '' };
  const existing = findQmframeInstances();

  if (existing.length) {
    const instance = existing[0];
    result.variant = 'existing-instance';
    result.coldStartMs = null;
    console.log(`  发现已在运行的「全帧引擎」（pid=${instance.id}，标题「${instance.title}」），直接复用，不关闭`);
    result.samples = takeSamples(Number(instance.id), SAMPLE_SECONDS);
    if (result.samples.length) {
      const peak = Math.max(...result.samples.map((item) => item.rssMB));
      console.log(`  采样 ${result.samples.length} 点：RSS 峰值 ${peak}MB`);
    }
    const portMatch = String(instance.cmd || '').match(/--remote-debugging-port=(\d+)/);
    if (!portMatch) {
      result.note = '复用已有实例：它没有开 --remote-debugging-port，页面切换响应无法测量（冷启动也没有可测的起点）';
      console.log(`  ${result.note}`);
      return result;
    }
    const page = await findStudioPage(Number(portMatch[1]));
    if (!page) {
      result.note = `复用已有实例（端口 ${portMatch[1]}）：30 秒内没有可用的调试页面，页面切换未测`;
      console.log(`  ${result.note}`);
      return result;
    }
    const cdp = cdpClient(page.webSocketDebuggerUrl);
    try {
      await cdp.ready;
      await sleep(500);
      result.navClicks = await navClicks(cdp);
      result.note = '复用已有实例：冷启动记为 null（不是本轮拉起），页面切换走它的调试端口';
    } finally {
      try { cdp.close(); } catch { /* 已关闭 */ }
    }
    return result;
  }

  /* 没有实例：照 verify-assistant-latency.mjs 106-118 行的方式起，只是不隔离 user-data-dir */
  const debugPort = await freePort();
  const executable = process.env.VERIFY_EXE
    ? path.resolve(ROOT, process.env.VERIFY_EXE)
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];
  if (!fs.existsSync(executable)) {
    result.note = `找不到可执行文件：${executable}（全帧引擎基线未测）`;
    console.log(`  ${result.note}`);
    return result;
  }

  const startedAt = Date.now();
  const child = spawn(executable, [...appArgs, `--remote-debugging-port=${debugPort}`], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let appLog = '';
  if (child.stdout) child.stdout.on('data', (chunk) => { appLog += String(chunk); });
  if (child.stderr) child.stderr.on('data', (chunk) => { appLog += String(chunk); });

  const pid = child.pid;
  child.on('error', () => { /* 启动失败时由下面统一记录 */ });
  if (!pid) {
    result.note = `全帧引擎启动失败：${executable} 没有返回进程号（可能被单实例锁挡下）`;
    console.log(`  ${result.note}`);
    return result;
  }
  try {
    /* 单次 PowerShell 内部轮询，避免反复起进程把启动负载打歪；耗时按 spawn 返回后的墙钟算 */
    const coldProbe = runPsJson(`
$targetPid = ${pid}
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$title = ''
while ($sw.Elapsed.TotalMilliseconds -lt ${COLD_START_LIMIT_MS - 2000}) {
  $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
  if (-not $p) { break }
  if (-not [string]::IsNullOrWhiteSpace($p.MainWindowTitle)) { $title = [string]$p.MainWindowTitle; break }
  Start-Sleep -Milliseconds 150
}
[pscustomobject]@{ title = $title } | ConvertTo-Json -Compress
`, { timeout: COLD_START_LIMIT_MS + 20000 });
    const coldTitle = String(coldProbe?.title || '');
    const alive = child.exitCode === null;
    result.coldStartMs = coldTitle ? Date.now() - startedAt : alive ? COLD_START_LIMIT_MS : null;
    if (coldTitle) {
      console.log(`  冷启动（进程出现→窗口出现）${result.coldStartMs}ms，标题「${coldTitle}」`);
    } else if (alive) {
      result.note = `全帧引擎 ${COLD_START_LIMIT_MS / 1000} 秒内没有出现主窗口标题（冷启动记为超时）`;
      console.log(`  冷启动超时`);
    } else {
      result.note = '全帧引擎进程提前退出（可能被单实例锁挡下），冷启动未测';
      console.log(`  进程提前退出，冷启动未测`);
    }

    console.log(`  静置采样 ${SAMPLE_SECONDS} 秒 …`);
    result.samples = takeSamples(pid, SAMPLE_SECONDS);
    if (result.samples.length) {
      const peak = Math.max(...result.samples.map((item) => item.rssMB));
      const last = result.samples[result.samples.length - 1];
      console.log(`  采样 ${result.samples.length} 点：RSS 峰值 ${peak}MB，末点 ${last.rssMB}MB / CPU ${last.cpuSec}s`);
    }

    let page = null;
    for (let i = 0; i < 60; i += 1) {
      page = await findStudioPage(debugPort);
      if (page) break;
      await sleep(500);
    }
    if (!page) {
      result.note = [result.note, '没等到调试页面，页面切换响应未测'].filter(Boolean).join('；');
      console.log(`  没等到调试页面，页面切换未测`);
    } else {
      const cdp = cdpClient(page.webSocketDebuggerUrl);
      try {
        await cdp.ready;
        await sleep(800);
        console.log(`  页面切换（点击侧栏 [data-page]）…`);
        result.navClicks = await navClicks(cdp);
      } finally {
        try { cdp.close(); } catch { /* 已关闭 */ }
      }
    }
  } finally {
    /* 自己拉起的实例才关闭：先走窗口关闭，再兜底 kill */
    try {
      runPs(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow(); 'ok' } else { '' }`, { timeout: 30000 });
      await sleep(3000);
    } catch { /* 忽略 */ }
    if (child && child.exitCode === null && !child.killed) {
      try { child.kill(); } catch { /* 已退出 */ }
    }
    await sleep(300);
  }

  if (!result.note) {
    result.note = `本轮自拉起（调试端口 ${debugPort}），冷启动与页面切换均为实测；日志 ${appLog.length} 字符`;
  }
  return result;
}

/* ───────────────── 主流程 ───────────────── */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runId = args.runId || `${stamp()}-lib`;
  const runDir = path.join(STRESS_ROOT, runId);
  fs.mkdirSync(runDir, { recursive: true });

  console.log(`产物目录：${runDir}`);
  console.log(`\n[硬件] 读取 CPU / 内存 / GPU …`);
  const hardware = readHardware();
  console.log(`  ${hardware.cpu} / ${hardware.cores}C${hardware.threads}T / ${hardware.totalMemGB}GB / ${hardware.gpu}`);

  console.log(`\n[LibTV] 安装体积与冷启动 …`);
  const libtv = measureLibtv();

  console.log(`\n[全帧引擎] 同口径基线 …`);
  const qmframe = await measureQmframe();

  const raw = {
    runId,
    generatedAt: new Date().toISOString(),
    hardware,
    libtv,
    qmframe,
  };
  const outFile = path.join(runDir, 'raw-lib.json');
  fs.writeFileSync(outFile, JSON.stringify(raw, null, 2), 'utf8');

  console.log(`\n汇总`);
  console.log(`  LibTV     ：冷启动 ${libtv.coldStartMs === null ? '未测' : `${libtv.coldStartMs}ms`} · 采样 ${libtv.samples.length} 点 · UI 点击 ${libtv.uiClicks.length} 次`);
  console.log(`  全帧引擎  ：${qmframe.variant} · 冷启动 ${qmframe.coldStartMs === null ? '未测（复用实例）' : `${qmframe.coldStartMs}ms`} · 采样 ${qmframe.samples.length} 点 · 页面切换 ${qmframe.navClicks.length} 次`);
  if (libtv.note && !libtv.note.startsWith('正常')) console.log(`  LibTV 已降级：${libtv.note}`);
  if (qmframe.note) console.log(`  全帧引擎说明：${qmframe.note}`);
  console.log(`产物路径：${outFile}`);
}

main().catch((error) => {
  console.log(`脚本异常：${error?.stack || error?.message || String(error)}`);
  process.exitCode = 1;
});
