/**
 * 压测报告聚合：读 raw-lib / raw-ui / raw-load，算出 summary.json 与 report.md（只读 raw，不启动应用、不跑压测）
 *
 * 报告里的每一个数字都由脚本从 raw 现场计算，raw 里没有的一律写「未采集」并说明原因；
 * 为什么这么严格要求：报告是门禁证据，手抄或硬编码的数值无法复核，回归时就失去了意义。
 *
 * 用法：
 *   node scripts/stress-report.mjs --run-id 20270101T1200-normal
 *   node scripts/stress-report.mjs --dir "F:\mCodex Studio\diagnostics\stress\20270101T1200-normal"
 *   node scripts/stress-report.mjs                     # 不给参数取 diagnostics\stress 下最新的一轮
 *
 * 产物：<runDir>\summary.json 与 <runDir>\report.md
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const STRESS_ROOT = process.env.STRESS_ROOT || 'F:\\mCodex Studio\\diagnostics\\stress';
const RAW_FILES = [
  { key: 'lib', file: 'raw-lib.json', label: 'LibTV 与全帧引擎基线' },
  { key: 'ui', file: 'raw-ui.json', label: '用户操作维度 A2–A4' },
  { key: 'load', file: 'raw-load.json', label: '技术实现维度 B1–B6' },
];

/* ───────────────── 参数与文件 ───────────────── */

function parseArgs(argv) {
  const out = { runId: '', dir: '' };
  const take = (arg, name) => (arg.startsWith(`--${name}=`) ? arg.slice(name.length + 3) : null);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-id') out.runId = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--run-id=')) out.runId = take(arg, 'run-id');
    else if (arg === '--dir') out.dir = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--dir=')) out.dir = take(arg, 'dir');
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function listRunDirs() {
  try {
    return fs
      .readdirSync(STRESS_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function resolveRunDir(args) {
  if (args.dir) return path.resolve(args.dir);
  if (args.runId) return path.join(STRESS_ROOT, args.runId);
  for (const name of listRunDirs().reverse()) {
    const dir = path.join(STRESS_ROOT, name);
    if (RAW_FILES.some((item) => fs.existsSync(path.join(dir, item.file)))) return dir;
  }
  return '';
}

/* ───────────────── 数值工具 ───────────────── */

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 同一含义在产物里可能有多个键名（脚本迭代过），按顺序取第一个有值的 */
function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  return null;
}

function round(value, digits = 1) {
  const n = num(value);
  if (n === null) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function median(values) {
  const list = values.map(Number).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : round((list[mid - 1] + list[mid]) / 2, 1);
}

function percentile(values, q) {
  const list = values.map(Number).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const pos = (list.length - 1) * q;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  return round(low === high ? list[low] : list[low] + (list[high] - list[low]) * (pos - low), 1);
}

/* ───────────────── 展示工具 ───────────────── */

const MISSING = '未采集';

function fmtNum(value, unit = '', digits = 1) {
  const n = num(value);
  if (n === null) return MISSING;
  const text = digits === 0 ? String(Math.round(n)) : n.toFixed(digits);
  return unit ? `${text} ${unit}` : text;
}

function fmtPct(value) {
  const n = num(value);
  return n === null ? MISSING : `${round(n, 1)}%`;
}

function fmtBool(value) {
  if (value === null || value === undefined) return '未判定';
  return value ? '通过' : '未通过';
}

function fmtTime(iso) {
  const text = String(iso || '');
  if (!text) return MISSING;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

/** 等宽字体对齐要按显示宽度算：CJK 与全角标点占两列 */
function dispWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    width += wide ? 2 : 1;
  }
  return width;
}

function cell(value) {
  return String(value === null || value === undefined ? '' : value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function mdTable(headers, rows) {
  const head = headers.map(cell);
  const body = rows.map((row) => headers.map((_, index) => cell(row[index])));
  const widths = head.map((item, index) => Math.max(dispWidth(item), ...body.map((row) => dispWidth(row[index]))));
  const render = (row) => `| ${row.map((item, index) => item + ' '.repeat(Math.max(0, widths[index] - dispWidth(item)))).join(' | ')} |`;
  const split = `| ${widths.map((width) => '-'.repeat(Math.max(3, width))).join(' | ')} |`;
  return [render(head), split, ...body.map(render)].join('\n');
}

/* ───────────────── 静置采样换算 ───────────────── */

function idleStats(samples) {
  const list = (Array.isArray(samples) ? samples : [])
    .map((item) => ({ t: num(item && item.t), rssMB: num(item && item.rssMB), cpuSec: num(item && item.cpuSec) }))
    .filter((item) => item.rssMB !== null);
  if (!list.length) {
    return { count: 0, seconds: null, rssFirst: null, rssPeak: null, rssLast: null, rssDelta: null,
      cpuFirst: null, cpuLast: null, cpuDelta: null, cpuAvgPct: null };
  }
  const rss = list.map((item) => item.rssMB);
  const cpuFirst = list[0].cpuSec;
  const cpuLast = list[list.length - 1].cpuSec;
  const withT = list.filter((item) => item.t !== null);
  const seconds = withT.length > 1 ? round(withT[withT.length - 1].t - withT[0].t, 1) : round(list.length - 1, 1);
  const cpuDelta = cpuFirst !== null && cpuLast !== null ? round(cpuLast - cpuFirst, 2) : null;
  return {
    count: list.length,
    seconds,
    rssFirst: round(rss[0], 1),
    rssPeak: round(Math.max(...rss), 1),
    rssLast: round(rss[rss.length - 1], 1),
    rssDelta: round(rss[rss.length - 1] - rss[0], 1),
    cpuFirst: round(cpuFirst, 2),
    cpuLast: round(cpuLast, 2),
    cpuDelta,
    cpuAvgPct: cpuDelta !== null && seconds > 0 ? round((cpuDelta / seconds) * 100, 1) : null,
  };
}

/* ───────────────── raw-lib：LibTV 与全帧引擎基线 ───────────────── */

function libMetrics(raw) {
  const libtv = (raw && raw.libtv) || null;
  const qmframe = (raw && raw.qmframe) || null;
  const libClicks = ((libtv && libtv.uiClicks) || []).map((item) => ({
    label: String((item && item.label) || ''),
    ms: num(item && item.ms),
    ok: item && item.ok === true,
  }));
  const navClicks = ((qmframe && qmframe.navClicks) || []).map((item) => ({
    page: String((item && item.page) || ''),
    ms: num(item && item.ms),
    ok: item ? item.ok !== false : false,
  }));
  return {
    present: Boolean(raw),
    libtv: libtv
      ? {
          installedMB: num(libtv.installedMB),
          exeMB: num(libtv.exeMB),
          versionDir: String(libtv.versionDir || ''),
          coldStartMs: num(libtv.coldStartMs),
          idle: idleStats(libtv.samples),
          clicks: libClicks,
          clickMedianMs: median(libClicks.map((item) => item.ms)),
          note: String(libtv.note || ''),
        }
      : null,
    qmframe: qmframe
      ? {
          variant: String(qmframe.variant || ''),
          coldStartMs: num(qmframe.coldStartMs),
          idle: idleStats(qmframe.samples),
          navClicks,
          navMedianMs: median(navClicks.map((item) => item.ms)),
          note: String(qmframe.note || ''),
        }
      : null,
    hardware: (raw && raw.hardware) || null,
    generatedAt: String((raw && raw.generatedAt) || ''),
  };
}

/* ───────────────── raw-ui：A2–A4 ───────────────── */

function slowPages(a2) {
  const samples = ((a2 && a2.samples) || []).filter((item) => item && item.page);
  const groups = new Map();
  for (const item of samples) {
    const page = String(item.page);
    if (!groups.has(page)) groups.set(page, []);
    const ms = num(item.ms);
    if (ms !== null) groups.get(page).push(ms);
  }
  return [...groups].map(([page, values]) => ({
    page,
    count: values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    max: values.length ? round(Math.max(...values), 0) : null,
  })).sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0));
}

function uiMetrics(raw) {
  const a2 = (raw && raw.a2) || null;
  const a3 = (raw && raw.a3) || null;
  const a4 = (raw && raw.a4) || null;
  const samples = Array.isArray(raw && raw.samples) ? raw.samples : [];
  const rss = samples.map((item) => num(item && item.rssMB)).filter((value) => value !== null);
  return {
    present: Boolean(raw),
    appPid: num(raw && raw.appPid),
    hardware: (raw && raw.hardware) || null,
    generatedAt: String((raw && raw.generatedAt) || ''),
    a2: a2
      ? {
          total: num(a2.total),
          ok: num(a2.ok),
          failed: num(a2.failed),
          p50: num(a2.p50),
          p95: num(a2.p95),
          p99: num(a2.p99),
          max: num(a2.max),
          sampleCount: Array.isArray(a2.samples) ? a2.samples.length : 0,
          skipped: Array.isArray(a2.skipped) ? a2.skipped : [],
          pages: slowPages(a2),
        }
      : null,
    a3: a3
      ? {
          nodes: num(a3.nodes),
          zoom: { p50: num(a3.zoom && a3.zoom.p50), p95: num(a3.zoom && a3.zoom.p95), max: num(a3.zoom && a3.zoom.max), fps: num(a3.zoom && a3.zoom.fps) },
          pan: { p50: num(a3.pan && a3.pan.p50), p95: num(a3.pan && a3.pan.p95), max: num(a3.pan && a3.pan.max), fps: num(a3.pan && a3.pan.fps) },
          note: String(a3.note || ''),
        }
      : null,
    a4: a4
      ? {
          nav: {
            total: num(a4.nav && a4.nav.total),
            failed: num(a4.nav && a4.nav.failed),
            p50: num(a4.nav && a4.nav.p50),
            p95: num(a4.nav && a4.nav.p95),
            max: num(a4.nav && a4.nav.max),
          },
          degradationX: num(a4.degradationX),
          exceptions: Array.isArray(a4.exceptions) ? a4.exceptions : [],
          note: String(a4.note || ''),
        }
      : null,
    sampleCount: samples.length,
    pageOrder: [...new Set(samples.map((item) => String((item && item.page) || '')).filter(Boolean))],
    rssPeakMB: rss.length ? round(Math.max(...rss), 1) : null,
    thresholds: (raw && raw.thresholds) || null,
    verdict: (raw && raw.verdict) || null,
  };
}

/* ───────────────── raw-load：B1–B6 ───────────────── */

function normalizeB3(item) {
  const tasks = num(pick(item, 'tasks', 'total')) ?? 0;
  const ok = num(item && item.ok) ?? 0;
  const failed = num(item && item.failed) ?? Math.max(0, tasks - ok);
  const totalMs = num(pick(item, 'totalMs', 'spanMs'));
  const failRatePct = num(pick(item, 'failRatePct')) ?? (tasks ? round((failed / tasks) * 100, 2) : null);
  const throughput = num(pick(item, 'throughputPerMin')) ?? (totalMs ? round(tasks / (totalMs / 60000), 1) : null);
  return {
    n: num(item && item.n),
    tasks,
    ok,
    failed,
    failRatePct,
    totalMs,
    throughputPerMin: throughput,
    cpuPeakPct: num(pick(item, 'cpuPeakPct', 'cpuPeak')),
    rssPeakMB: num(pick(item, 'rssPeakMB', 'rssPeakMb')),
    note: String((item && item.note) || ''),
  };
}

function normalizeB4(item) {
  const total = num(pick(item, 'total', 'tasks'));
  const done = num(pick(item, 'done', 'ok'));
  const failed = num(pick(item, 'failed'));
  const completion = num(pick(item, 'completionRatePct'))
    ?? (total && done !== null ? round((done / total) * 100, 1) : null);
  return {
    n: num(item && item.n),
    total,
    done,
    failed,
    completionRatePct: completion,
    maxWaitMs: num(item && item.maxWaitMs),
    timeout: num(item && item.timeout),
    totalMs: num(item && item.totalMs),
    note: String((item && item.note) || ''),
  };
}

function normalizeB5(item) {
  const sessions = (Array.isArray(item && item.sessions) ? item.sessions : []).map((row) => ({
    ttfbMs: num(row && row.ttfbMs),
    totalMs: num(row && row.totalMs),
    ok: row ? row.ok === true : false,
    note: String((row && row.note) || ''),
  }));
  const okList = sessions.filter((row) => row.ok);
  return {
    n: num(item && item.n),
    sessions,
    okCount: okList.length,
    ttfbP50: median(okList.map((row) => row.ttfbMs)),
    ttfbP95: percentile(okList.map((row) => row.ttfbMs), 0.95),
    totalP50: median(okList.map((row) => row.totalMs)),
    totalP95: percentile(okList.map((row) => row.totalMs), 0.95),
  };
}

function loadMetrics(raw) {
  const b1 = (raw && raw.b1) || null;
  const b2 = (raw && raw.b2) || null;
  const b3 = (raw && raw.b3) || null;
  const b4 = (raw && raw.b4) || null;
  const b5 = (raw && raw.b5) || null;
  const b6 = (raw && raw.b6) || null;
  const levels = ((b1 && b1.levels) || []).map((item) => ({
    scale: String(pick(item, 'scale') || ''),
    expectedNodes: num(pick(item, 'expectedNodes')),
    actualNodes: num(pick(item, 'actualNodes')),
    openMs: num(item && item.openMs),
    firstFrameMs: num(item && item.firstFrameMs),
    fps: num(item && item.fps),
    rssMB: num(item && item.rssMB),
    ok: item ? item.ok === true : null,
    note: String((item && item.note) || ''),
  }));
  const extremeLevel = levels.find((item) => item.scale === 'extreme')
    || levels.find((item) => item.expectedNodes === 1000)
    || levels[levels.length - 1]
    || null;
  return {
    present: Boolean(raw),
    appPid: num(raw && raw.appPid),
    hardware: (raw && raw.hardware) || null,
    generatedAt: String((raw && raw.generatedAt) || ''),
    b1: b1 ? { levels, extremeLevel } : null,
    b2: b2
      ? {
          board: (b2.board || []).map((item) => ({ shots: num(item && item.shots), renderMs: num(item && item.renderMs), ok: item ? item.ok === true : null, note: String((item && item.note) || '') })),
          script: (b2.script || []).map((item) => ({ kb: num(item && item.kb), loadMs: num(item && item.loadMs), note: String((item && item.note) || '') })),
          assets: (b2.assets || []).map((item) => ({ files: num(item && item.files), renderMs: num(item && item.renderMs), note: String((item && item.note) || '') })),
        }
      : null,
    b3: b3 ? { concurrency: (b3.concurrency || []).map(normalizeB3), note: String(b3.note || '') } : null,
    b4: b4 ? { concurrency: (b4.concurrency || []).map(normalizeB4), note: String(b4.note || '') } : null,
    b5: b5 ? { levels: (b5.levels || []).map(normalizeB5), note: String(b5.note || '') } : null,
    b6: b6
      ? {
          durationMs: num(b6.durationMs),
          sampleCount: Array.isArray(b6.samples) ? b6.samples.length : 0,
          slopeMBPerMin: num(b6.slopeMBPerMin),
          exceptions: Array.isArray(b6.exceptions) ? b6.exceptions : [],
          crashed: b6.crashed === true,
          idle: idleStats(b6.samples),
        }
      : null,
    thresholds: (raw && raw.thresholds) || null,
    verdict: (raw && raw.verdict) || null,
  };
}

/* ───────────────── 报告章节：1 测试概况 / 2 LibTV 基线 ───────────────── */

function sectionOverview(ctx) {
  const lines = ['## 1. 测试概况', ''];
  const hardware = ctx.ui.hardware || ctx.load.hardware || ctx.lib.hardware || null;
  const rows = [
    ['runId', ctx.runId || MISSING],
    ['被测版本', ctx.appVersion ? `${ctx.appVersion}（F:\\mCodex-Studio\\package.json）` : `${MISSING}（读不到 package.json 的 version）`],
    ['产物目录', ctx.runDir],
    ['raw-lib 生成时间', fmtTime(ctx.lib.generatedAt)],
    ['raw-ui 生成时间', fmtTime(ctx.ui.generatedAt)],
    ['raw-load 生成时间', fmtTime(ctx.load.generatedAt)],
    ['报告生成时间', fmtTime(new Date().toISOString())],
    ['CPU', hardware && hardware.cpu ? String(hardware.cpu) : MISSING],
    ['核心 / 线程', hardware ? `${num(hardware.cores) ?? MISSING} C / ${num(hardware.threads) ?? MISSING} T` : MISSING],
    ['内存', hardware ? fmtNum(pick(hardware, 'totalMemGB', 'memGB'), 'GB') : MISSING],
    ['GPU', hardware && hardware.gpu ? String(hardware.gpu) : MISSING],
    ['被测进程 pid', ctx.ui.appPid !== null ? `ui ${ctx.ui.appPid} / load ${ctx.load.appPid !== null ? ctx.load.appPid : MISSING}` : MISSING],
  ];
  lines.push(mdTable(['项目', '值'], rows), '');

  const sourceRows = RAW_FILES.map((item) => {
    const hit = ctx.sources.find((entry) => entry.key === item.key);
    return [
      item.file,
      item.label,
      hit && hit.exists ? '已采集' : MISSING,
      hit && hit.exists ? fmtNum(hit.bytes, 'B', 0) : '—',
      hit && hit.exists ? fmtTime(hit.mtime) : '—',
      hit && hit.exists ? hit.counts : (hit ? hit.reason : '未知'),
    ];
  });
  lines.push('**数据来源与条数（可追溯性）**', '');
  lines.push(mdTable(['文件', '内容', '状态', '字节', '修改时间', '主要记录条数'], sourceRows), '');
  for (const hit of ctx.sources) {
    if (!hit.exists) lines.push(`> ${hit.file} 缺失：${hit.reason}；报告跳过依赖它的章节，其余内容照常产出。`, '');
  }
  return lines.join('\n');
}

function sectionLibtv(ctx) {
  const lines = ['## 2. 对标基准（LibTV）', ''];
  const libtv = ctx.lib.libtv;
  if (!libtv) {
    lines.push(`raw-lib.json ${ctx.lib.present ? '里没有 libtv 段' : '未采集'}，LibTV 基线整节${MISSING}。`, '');
    return lines.join('\n');
  }
  lines.push(mdTable(['指标', '数值', '说明'], [
    ['安装体积', fmtNum(libtv.installedMB, 'MB'), '安装目录全量递归求和'],
    ['主程序大小', fmtNum(libtv.exeMB, 'MB'), 'LibTV Desktop.exe 单文件'],
    ['版本目录', libtv.versionDir || MISSING, '安装目录 v/ 下的子目录名'],
    ['冷启动', fmtNum(libtv.coldStartMs, 'ms', 0), '进程出现 → 主窗口标题出现'],
    ['静置采样', fmtNum(libtv.idle.count, '点', 0), libtv.idle.seconds !== null ? `覆盖 ${fmtNum(libtv.idle.seconds, '秒')}` : '采样时间戳缺失'],
    ['静置 RSS 峰值', fmtNum(libtv.idle.rssPeak, 'MB'), libtv.idle.rssDelta !== null ? `首点 ${fmtNum(libtv.idle.rssFirst, 'MB')} → 末点 ${fmtNum(libtv.idle.rssLast, 'MB')}（${libtv.idle.rssDelta >= 0 ? '+' : ''}${fmtNum(libtv.idle.rssDelta, 'MB')}）` : `${MISSING}：采样为空`],
    ['静置 CPU 累计', fmtNum(libtv.idle.cpuDelta, '秒'), libtv.idle.cpuAvgPct !== null ? `÷ ${fmtNum(libtv.idle.seconds, '秒')} 墙钟 = 平均 ${fmtPct(libtv.idle.cpuAvgPct)}（进程树各进程累加，可超 100%）` : `${MISSING}：采样为空`],
  ]), '');

  lines.push('**UI 点击响应**', '');
  if (libtv.clicks.length) {
    lines.push(mdTable(['控件标签', '耗时', '是否触发界面变化'], libtv.clicks.map((item) => [
      item.label || MISSING,
      fmtNum(item.ms, 'ms', 0),
      item.ok ? '是' : '否（轮询超时）',
    ])), '');
    lines.push(`点击中位数：${fmtNum(libtv.clickMedianMs, 'ms', 0)}（${libtv.clicks.length} 次样本）。`, '');
  } else {
    lines.push(`UI 点击${MISSING}：raw 里 uiClicks 为空。`, '');
  }
  if (libtv.note) lines.push(`**降级说明**：${libtv.note}`, '');
  return lines.join('\n');
}

/* ───────────────── 报告章节：3 用户操作维度 / 4 技术实现维度 ───────────────── */

function sectionUserView(ctx) {
  const lines = ['## 3. 用户操作维度（A2–A4）', ''];
  if (!ctx.ui.present) {
    lines.push(`raw-ui.json 未采集，A2–A4 整节${MISSING}。`, '');
    return lines.join('\n');
  }
  const a2 = ctx.ui.a2;
  const a3 = ctx.ui.a3;
  const a4 = ctx.ui.a4;

  lines.push('### A2 高频切页延迟分布', '');
  if (a2) {
    lines.push(mdTable(['统计量', '数值'], [
      ['有效样本', `${fmtNum(a2.total, '次', 0)}（样本明细 ${fmtNum(a2.sampleCount, '条', 0)}）`],
      ['成功 / 失败', `${fmtNum(a2.ok, '次', 0)} / ${fmtNum(a2.failed, '次', 0)}`],
      ['P50', fmtNum(a2.p50, 'ms', 0)],
      ['P95', fmtNum(a2.p95, 'ms', 0)],
      ['P99', fmtNum(a2.p99, 'ms', 0)],
      ['max', fmtNum(a2.max, 'ms', 0)],
    ]), '');
    const slow = a2.pages.slice(0, 5);
    if (slow.length) {
      lines.push('**慢页 Top5（按 P95 降序）**', '');
      lines.push(mdTable(['页面', '样本数', 'P50', 'P95', 'max'], slow.map((item) => [
        item.page,
        fmtNum(item.count, '次', 0),
        fmtNum(item.p50, 'ms', 0),
        fmtNum(item.p95, 'ms', 0),
        fmtNum(item.max, 'ms', 0),
      ])), '');
    } else {
      lines.push(`慢页排序${MISSING}：a2.samples 为空。`, '');
    }
    if (a2.skipped.length) {
      lines.push(`跳过项（${a2.skipped.length}）：${a2.skipped.map((item) => (typeof item === 'string' ? item : `${item.page || '?'}（${item.reason || '未说明'}）`)).join('；')}`, '');
    }
  } else {
    lines.push(`a2 段${MISSING}。`, '');
  }

  lines.push('### A3 画布缩放 / 平移', '');
  if (a3) {
    lines.push(mdTable(['操作', 'P50', 'P95', 'max', 'FPS'], [
      ['缩放', fmtNum(a3.zoom.p50, 'ms'), fmtNum(a3.zoom.p95, 'ms'), fmtNum(a3.zoom.max, 'ms'), fmtNum(a3.zoom.fps, 'fps')],
      ['平移', fmtNum(a3.pan.p50, 'ms'), fmtNum(a3.pan.p95, 'ms'), fmtNum(a3.pan.max, 'ms'), fmtNum(a3.pan.fps, 'fps')],
    ]), '');
    lines.push(`画布节点数：${fmtNum(a3.nodes, '个', 0)}。`, '');
    if (a3.note) lines.push(`说明：${a3.note}`, '');
  } else {
    lines.push(`a3 段${MISSING}。`, '');
  }

  lines.push('### A4 多任务并行劣化', '');
  if (a4) {
    lines.push(mdTable(['指标', '数值', '说明'], [
      ['并行切页次数', fmtNum(a4.nav.total, '次', 0), '与 A2 同口径的完整切页'],
      ['并行失败次数', fmtNum(a4.nav.failed, '次', 0), '超过单次失败阈值或未切到目标页'],
      ['并行 P50', fmtNum(a4.nav.p50, 'ms', 0), `A2 P50 为 ${fmtNum(a2 && a2.p50, 'ms', 0)}`],
      ['并行 P95', fmtNum(a4.nav.p95, 'ms', 0), '—'],
      ['并行 max', fmtNum(a4.nav.max, 'ms', 0), '—'],
      ['劣化倍数', a4.degradationX === null ? MISSING : `${fmtNum(a4.degradationX, '×', 2)}`, '并行 P50 ÷ A2 P50'],
      ['渲染层异常', fmtNum(a4.exceptions.length, '条', 0), a4.exceptions.length ? '见下方清单' : '无'],
    ]), '');
    if (a4.exceptions.length) {
      lines.push('异常清单（前 5 条）：', '');
      for (const item of a4.exceptions.slice(0, 5)) lines.push(`- ${String(item).slice(0, 300)}`);
      lines.push('');
    }
    if (a4.note) lines.push(`说明：${a4.note}`, '');
  } else {
    lines.push(`a4 段${MISSING}。`, '');
  }
  return lines.join('\n');
}

function sectionTechView(ctx) {
  const lines = ['## 4. 技术实现维度（B1–B6）', ''];
  if (!ctx.load.present) {
    lines.push(`raw-load.json 未采集，B1–B6 整节${MISSING}。`, '');
    return lines.join('\n');
  }
  const { b1, b2, b3, b4, b5, b6 } = ctx.load;

  lines.push('### B1 画布规模梯度', '');
  if (b1 && b1.levels.length) {
    lines.push(mdTable(['档位', '期望节点', '实际节点', '打开耗时', '首帧', 'FPS', 'RSS', '达标'], b1.levels.map((item) => [
      item.scale || '?',
      fmtNum(item.expectedNodes, '个', 0),
      fmtNum(item.actualNodes, '个', 0),
      fmtNum(item.openMs, 'ms', 0),
      fmtNum(item.firstFrameMs, 'ms', 0),
      fmtNum(item.fps, 'fps'),
      fmtNum(item.rssMB, 'MB'),
      item.ok === null ? '未判定' : item.ok ? '是' : '否',
    ])), '');
    for (const item of b1.levels) if (item.note) lines.push(`- ${item.scale || '?'} 说明：${item.note}`);
    if (b1.levels.some((item) => item.note)) lines.push('');
  } else {
    lines.push(`b1.levels ${MISSING}。`, '');
  }

  lines.push('### B2 分镜 / 剧本 / 素材渲染', '');
  if (b2 && (b2.board.length || b2.script.length || b2.assets.length)) {
    if (b2.board.length) {
      lines.push('**分镜表**', '', mdTable(['镜头数', '渲染耗时', '达标', '说明'], b2.board.map((item) => [
        fmtNum(item.shots, '镜', 0),
        fmtNum(item.renderMs, 'ms', 0),
        item.ok === null ? '未判定' : item.ok ? '是' : '否',
        item.note || '—',
      ])), '');
    }
    if (b2.script.length) {
      lines.push('**剧本文本**', '', mdTable(['体积', '加载耗时'], b2.script.map((item) => [
        fmtNum(item.kb, 'KB'),
        fmtNum(item.loadMs, 'ms', 0),
      ])), '');
    }
    if (b2.assets.length) {
      lines.push('**素材图墙**', '', mdTable(['文件数', '渲染耗时', '说明'], b2.assets.map((item) => [
        fmtNum(item.files, '个', 0),
        fmtNum(item.renderMs, 'ms', 0),
        item.note || '—',
      ])), '');
    }
  } else {
    lines.push(`b2 三段${MISSING}。`, '');
  }

  lines.push('### B3 并发梯度吞吐', '');
  if (b3 && b3.concurrency.length) {
    lines.push(mdTable(['并发', '任务数', '成功', '失败', '失败率', '总耗时', '吞吐', 'CPU 峰值', 'RSS 峰值'], b3.concurrency.map((item) => [
      fmtNum(item.n, '', 0),
      fmtNum(item.tasks, '个', 0),
      fmtNum(item.ok, '个', 0),
      fmtNum(item.failed, '个', 0),
      fmtPct(item.failRatePct),
      fmtNum(item.totalMs, 'ms', 0),
      item.throughputPerMin === null ? MISSING : `${fmtNum(item.throughputPerMin, '', 1)} 任务/分钟`,
      fmtPct(item.cpuPeakPct),
      fmtNum(item.rssPeakMB, 'MB'),
    ])), '');
    if (b3.note) lines.push(`说明：${b3.note}`, '');
  } else {
    lines.push(`b3.concurrency ${MISSING}${b3 && b3.note ? `（${b3.note}）` : ''}。`, '');
  }

  lines.push('### B4 导出队列', '');
  if (b4 && b4.concurrency.length) {
    lines.push(mdTable(['并发', '任务数', '完成', '失败', '超时', '完成率', '最长等待', '总耗时'], b4.concurrency.map((item) => [
      fmtNum(item.n, '', 0),
      fmtNum(item.total, '个', 0),
      fmtNum(item.done, '个', 0),
      fmtNum(item.failed, '个', 0),
      fmtNum(item.timeout, '个', 0),
      fmtPct(item.completionRatePct),
      fmtNum(item.maxWaitMs, 'ms', 0),
      fmtNum(item.totalMs, 'ms', 0),
    ])), '');
    if (b4.note) lines.push(`说明：${b4.note}`, '');
  } else {
    lines.push(`b4.concurrency ${MISSING}${b4 && b4.note ? `（${b4.note}）` : ''}。`, '');
  }

  lines.push('### B5 助手并发', '');
  if (b5 && b5.levels.length) {
    lines.push(mdTable(['并发', '会话数', '成功', 'TTFB P50', 'TTFB P95', '总时长 P50', '总时长 P95'], b5.levels.map((item) => [
      fmtNum(item.n, '', 0),
      fmtNum(item.sessions.length, '个', 0),
      fmtNum(item.okCount, '个', 0),
      fmtNum(item.ttfbP50, 'ms', 0),
      fmtNum(item.ttfbP95, 'ms', 0),
      fmtNum(item.totalP50, 'ms', 0),
      fmtNum(item.totalP95, 'ms', 0),
    ])), '');
    if (b5.note) lines.push(`说明：${b5.note}`, '');
  } else {
    lines.push(`b5.levels ${MISSING}${b5 && b5.note ? `（${b5.note}）` : ''}。`, '');
  }

  lines.push('### B6 长稳', '');
  if (b6) {
    lines.push(mdTable(['指标', '数值', '说明'], [
      ['时长', fmtNum(b6.durationMs === null ? null : b6.durationMs / 1000, '秒', 0), '本轮长稳设计时长'],
      ['采样点数', fmtNum(b6.sampleCount, '点', 0), b6.idle.seconds !== null ? `覆盖 ${fmtNum(b6.idle.seconds, '秒')}` : '采样时间戳缺失'],
      ['RSS 斜率', fmtNum(b6.slopeMBPerMin, 'MB/分钟', 2), b6.idle.rssPeak !== null ? `RSS 峰值 ${fmtNum(b6.idle.rssPeak, 'MB')}、末点 ${fmtNum(b6.idle.rssLast, 'MB')}` : `${MISSING}：采样为空`],
      ['未捕获异常', fmtNum(b6.exceptions.length, '条', 0), b6.exceptions.length ? '见下方清单' : '无'],
      ['进程是否消失', b6.crashed ? '是（崩溃）' : '否（存活）', '长稳期间是否掉进程'],
    ]), '');
    if (b6.exceptions.length) {
      lines.push('异常清单（前 5 条）：', '');
      for (const item of b6.exceptions.slice(0, 5)) lines.push(`- ${String(item).slice(0, 300)}`);
      lines.push('');
    }
  } else {
    lines.push(`b6 段${MISSING}。`, '');
  }
  return lines.join('\n');
}

/* ───────────────── 报告章节：5 同口径对比 / 6 能力对标 ───────────────── */

function sectionCompare(ctx) {
  const lines = ['## 5. 与 LibTV 的同口径对比', ''];
  lines.push('> 本项为黑盒外部测量，非内部架构对比：只比双方都被同一个脚本测到的三项，数值受机器负载、安装形态与登录状态影响。', '');
  const libtv = ctx.lib.libtv;
  const qm = ctx.lib.qmframe;
  const reason = !ctx.lib.present
    ? 'raw-lib.json 未采集'
    : !libtv
      ? 'raw-lib.json 没有 libtv 段'
      : libtv.note || 'LibTV 侧三项指标都没有采到数值';

  const rows = [
    { name: '冷启动', unit: 'ms', digits: 0, lib: libtv ? libtv.coldStartMs : null, qm: qm ? qm.coldStartMs : null, libNote: '进程出现 → 主窗口标题出现' },
    { name: '静置 RSS 峰值', unit: 'MB', digits: 1, lib: libtv ? libtv.idle.rssPeak : null, qm: qm ? qm.idle.rssPeak : null, libNote: '静置采样窗口内进程树 WorkingSet 之和峰值' },
    { name: 'UI 响应中位数', unit: 'ms', digits: 0, lib: libtv ? libtv.clickMedianMs : null, qm: qm ? qm.navMedianMs : null, libNote: 'LibTV：UIA 点击控件；全帧：侧栏页面切换' },
  ];
  const libAny = rows.some((row) => row.lib !== null);
  if (!libAny) {
    lines.push(mdTable(['对比项', '状态'], rows.map((row) => [row.name, MISSING])), '');
    lines.push(`LibTV 侧整体${MISSING}，对比表不给结论。原因：${reason}。`, '');
    return lines.join('\n');
  }

  const tableRows = rows.map((row) => {
    if (row.lib === null || row.qm === null) {
      const why = row.lib === null ? `LibTV 侧${MISSING}` : `全帧侧${MISSING}`;
      return [row.name, fmtNum(row.lib, row.unit, row.digits), fmtNum(row.qm, row.unit, row.digits), '—', '—', why];
    }
    const diff = round(row.qm - row.lib, row.digits === 0 ? 0 : 1);
    const rel = row.lib !== 0 ? round(((row.qm - row.lib) / row.lib) * 100, 1) : null;
    return [
      row.name,
      fmtNum(row.lib, row.unit, row.digits),
      fmtNum(row.qm, row.unit, row.digits),
      diff === null ? MISSING : `${diff > 0 ? '+' : ''}${fmtNum(diff, row.unit, row.digits)}`,
      rel === null ? MISSING : `${rel > 0 ? '+' : ''}${round(rel, 1)}%`,
      rel === null ? 'LibTV 侧为 0，相对差无意义' : rel <= 0 ? '全帧更优（差值为负）' : '全帧更高',
    ];
  });
  lines.push(mdTable(['对比项', 'LibTV', '全帧引擎', '绝对差', '相对差', '备注'], tableRows), '');
  for (const row of rows) lines.push(`- ${row.name} 口径：${row.libNote}`);
  lines.push('');
  if (ctx.ui.a2) {
    lines.push(`补充（非同口径，仅供参照）：raw-ui 的 A2 切页 ${fmtNum(ctx.ui.a2.total, '次', 0)} 样本，P50 ${fmtNum(ctx.ui.a2.p50, 'ms', 0)}、P95 ${fmtNum(ctx.ui.a2.p95, 'ms', 0)}；LibTV 只有单次点击序列，无法给出同规模分布。`, '');
  }
  if (libtv && libtv.note) lines.push(`LibTV 降级说明：${libtv.note}`, '');
  return lines.join('\n');
}

function sectionCapability(ctx) {
  const lines = ['## 6. 能力对标表', ''];
  const ui = ctx.ui;
  const load = ctx.load;
  const pages = ui.a2 ? (ui.pageOrder.length ? ui.pageOrder : ui.a2.pages.map((item) => item.page)) : [];
  const nodes = ui.a3 ? ui.a3.nodes : null;
  const libLabels = ctx.lib.libtv ? ctx.lib.libtv.clicks.map((item) => item.label).filter(Boolean) : [];

  const qframeRows = [
    ['本地画布节点编辑', nodes !== null ? `有（实测打开 ${fmtNum(nodes, '个', 0)} 节点的画布）` : '未验证', '未观测到画布交互（只测到导航按钮点击）', 'raw-ui.json a3.nodes'],
    ['多页面工作区', pages.length ? `有（实测可切 ${pages.length} 个页面：${pages.join('/')}）` : '未验证', '未观测到同规模的页面集合', 'raw-ui.json a2.samples 的 page 集合'],
    ['画布缩放/平移性能实测', ui.a3 && ui.a3.zoom.fps !== null ? `有（缩放 ${fmtNum(ui.a3.zoom.fps, 'fps')} / 平移 ${fmtNum(ui.a3.pan.fps, 'fps')}）` : '未验证', '未验证', 'raw-ui.json a3.zoom / a3.pan'],
    ['分镜/剧本/素材渲染', load.b2 && (load.b2.board.length || load.b2.script.length || load.b2.assets.length) ? '有（B2 三段均有记录）' : '未验证', '未验证', 'raw-load.json b2'],
    ['批量媒体任务并发', load.b3 && load.b3.concurrency.length ? `有（并发梯度 ${load.b3.concurrency.map((item) => item.n).join('/')}）` : '未验证', '未验证', 'raw-load.json b3'],
    ['导出队列', load.b4 && load.b4.concurrency.length ? `有（并发梯度 ${load.b4.concurrency.map((item) => item.n).join('/')}）` : '未验证', '未验证', 'raw-load.json b4'],
    ['助手流式并发', load.b5 && load.b5.levels.length ? `有（并发 ${load.b5.levels.map((item) => item.n).join('/')}）` : '未验证', '未验证', 'raw-load.json b5'],
    ['MCP 常驻', '未验证（本轮压测未覆盖 MCP 面）', '未验证', '本轮无采集项'],
    ['目录授权', '未验证（本轮未做文件授权校验）', '未验证', '本轮无采集项'],
    ['剪贴板/复制粘贴', '未验证', '未验证', '本轮无采集项'],
  ];
  lines.push('**全帧引擎侧可见能力**', '');
  lines.push(mdTable(['能力项', '全帧引擎', 'LibTV', '证据'], qframeRows), '');

  const libRows = [
    ['内置导航按钮可被 UI Automation 点击', '未验证', libLabels.length ? `有（实测 ${libLabels.length} 个：${libLabels.join('、')}）` : '未采集（uiClicks 为空）', 'raw-lib.json libtv.uiClicks'],
    ['独立安装目录与版本目录', load.b1 ? '有（本轮测的是源码/Electron 目录，安装形态未测）' : '未验证', ctx.lib.libtv && ctx.lib.libtv.versionDir ? `有（版本目录 ${ctx.lib.libtv.versionDir}）` : '未采集', 'raw-lib.json libtv.versionDir'],
    ['登录/账号入口', '未验证', libLabels.some((label) => /登录|账号|账户|会员/.test(label)) ? '有（点击序列里出现账号类控件）' : '未验证', 'raw-lib.json libtv.uiClicks 的标签'],
  ];
  lines.push('**LibTV 侧可见能力**', '');
  lines.push(mdTable(['能力项', '全帧引擎', 'LibTV', '证据'], libRows), '');
  lines.push('> 「未验证」表示本轮 raw 没有对应采集项，不代表对方没有该能力；需要下结论请补测对应指标。', '');
  return lines.join('\n');
}

/* ───────────────── 报告章节：7 结论 / 8 优化建议 ───────────────── */

function buildChecks(ctx) {
  const checks = [];
  const { ui, load } = ctx;
  const ut = ui.thresholds || {};
  const lt = load.thresholds || {};
  const uv = ui.verdict || {};
  const lv = load.verdict || {};

  if (ui.present && ui.a2) {
    checks.push({
      item: 'A2 高频切页',
      threshold: `P95 ≤ ${fmtNum(ut.interactionP95Ms, 'ms', 0)} 且失败 0 次（单次 ≤ ${fmtNum(ut.interactionFailMs, 'ms', 0)}）`,
      actual: `P95 ${fmtNum(ui.a2.p95, 'ms', 0)}、P99 ${fmtNum(ui.a2.p99, 'ms', 0)}、失败 ${fmtNum(ui.a2.failed, '次', 0)}/${fmtNum(ui.a2.total, '次', 0)}`,
      verdict: uv.a2Pass === undefined ? null : uv.a2Pass,
      source: 'raw-ui.json thresholds/verdict',
    });
  } else {
    checks.push({ item: 'A2 高频切页', threshold: MISSING, actual: MISSING, verdict: null, source: 'raw-ui.json 未采集' });
  }
  if (ui.present && ui.a3) {
    checks.push({
      item: 'A3 画布连续操作',
      threshold: `缩放 FPS ≥ ${fmtNum(ut.fpsGood, 'fps')}`,
      actual: `缩放 ${fmtNum(ui.a3.zoom.fps, 'fps')}（P95 ${fmtNum(ui.a3.zoom.p95, 'ms')}）、平移 ${fmtNum(ui.a3.pan.fps, 'fps')}`,
      verdict: uv.a3Pass === undefined ? null : uv.a3Pass,
      source: 'raw-ui.json thresholds/verdict',
    });
  } else {
    checks.push({ item: 'A3 画布连续操作', threshold: MISSING, actual: MISSING, verdict: null, source: 'raw-ui.json 未采集' });
  }
  if (ui.present && ui.a4) {
    checks.push({
      item: 'A4 多任务并行',
      threshold: '并行失败 0 次且劣化 ≤ 2×（脚本内置常量，未落在 raw.thresholds）',
      actual: `失败 ${fmtNum(ui.a4.nav.failed, '次', 0)}/${fmtNum(ui.a4.nav.total, '次', 0)}、劣化 ${fmtNum(ui.a4.degradationX, '×', 2)}`,
      verdict: uv.a4Pass === undefined ? null : uv.a4Pass,
      source: 'raw-ui.json verdict',
    });
  } else {
    checks.push({ item: 'A4 多任务并行', threshold: MISSING, actual: MISSING, verdict: null, source: 'raw-ui.json 未采集' });
  }

  const extreme = load.b1 ? load.b1.extremeLevel : null;
  if (load.present && extreme) {
    checks.push({
      item: 'B1 极限画布首帧',
      threshold: `首帧 ≤ ${fmtNum(lt.firstFrameExtremeMs, 'ms', 0)} 且 FPS ≥ ${fmtNum(lt.fpsGood, 'fps')}`,
      actual: `${extreme.scale} 档首帧 ${fmtNum(extreme.firstFrameMs, 'ms', 0)}、FPS ${fmtNum(extreme.fps, 'fps')}`,
      verdict: lv.b1Pass === undefined ? null : lv.b1Pass,
      source: 'raw-load.json thresholds/verdict',
    });
  } else {
    checks.push({ item: 'B1 极限画布首帧', threshold: MISSING, actual: MISSING, verdict: null, source: 'raw-load.json 未采集' });
  }
  const b3Top = load.b3 && load.b3.concurrency.length ? load.b3.concurrency[load.b3.concurrency.length - 1] : null;
  if (load.present && b3Top) {
    checks.push({
      item: `B3 并发失败率（${b3Top.n} 并发）`,
      threshold: `失败率 ≤ ${fmtPct(lt.mediaFailRatePct)}`,
      actual: `失败率 ${fmtPct(b3Top.failRatePct)}、吞吐 ${b3Top.throughputPerMin === null ? MISSING : `${b3Top.throughputPerMin} 任务/分钟`}`,
      verdict: lv.b3Pass === undefined ? null : lv.b3Pass,
      source: 'raw-load.json thresholds/verdict',
    });
  } else {
    checks.push({ item: 'B3 并发失败率', threshold: MISSING, actual: MISSING, verdict: null, source: 'raw-load.json 未采集' });
  }
  if (load.present && load.b6) {
    checks.push({
      item: 'B6 长稳 RSS 斜率',
      threshold: `斜率 ≤ ${fmtNum(lt.rssSlopeMBPerMin, 'MB/分钟', 2)} 且进程不消失`,
      actual: `斜率 ${fmtNum(load.b6.slopeMBPerMin, 'MB/分钟', 2)}、异常 ${fmtNum(load.b6.exceptions.length, '条', 0)}、${load.b6.crashed ? '进程消失' : '进程存活'}`,
      verdict: lv.b6Pass === undefined ? null : lv.b6Pass,
      source: 'raw-load.json thresholds/verdict',
    });
  } else {
    checks.push({ item: 'B6 长稳 RSS 斜率', threshold: MISSING, actual: MISSING, verdict: null, source: 'raw-load.json 未采集' });
  }
  return checks;
}

function sectionConclusion(ctx) {
  const lines = ['## 7. 结论', ''];
  const checks = ctx.checks;
  lines.push(mdTable(['维度', '阈值', '实测', '判定'], checks.map((item) => [
    item.item,
    item.threshold,
    item.actual,
    fmtBool(item.verdict),
  ])), '');
  const pass = checks.filter((item) => item.verdict === true).length;
  const fail = checks.filter((item) => item.verdict === false).length;
  const unknown = checks.filter((item) => item.verdict === null || item.verdict === undefined).length;
  let sentence;
  if (fail > 0) sentence = `**是否达标：未达标**——${fail} 项未通过（${checks.filter((item) => item.verdict === false).map((item) => item.item).join('、')}），通过 ${pass} 项、未测 ${unknown} 项。`;
  else if (pass === 0) sentence = `**是否达标：无法判定**——${unknown} 项全部因 raw 缺失未测，本轮没有任何可判定的阈值项。`;
  else if (unknown > 0) sentence = `**是否达标：部分未测**——已测 ${pass} 项全部通过，另有 ${unknown} 项因 raw 缺失无法判定。`;
  else sentence = `**是否达标：达标**——${pass} 项全部通过。`;
  lines.push(sentence, '');
  lines.push(`> 判定口径：布尔值直接取各 raw 的 verdict 字段，阈值取各 raw 的 thresholds 字段；null 表示该 raw 缺这项测量，按未测处理而不是失败。`, '');
  return lines.join('\n');
}

function buildSuggestions(ctx) {
  const out = [];
  const ut = ctx.ui.thresholds || {};
  const lt = ctx.load.thresholds || {};
  const libtv = ctx.lib.libtv;
  const qm = ctx.lib.qmframe;
  const ui = ctx.ui;
  const load = ctx.load;

  const extreme = load.b1 ? load.b1.extremeLevel : null;
  if (extreme && extreme.fps !== null && num(lt.fpsGood) && extreme.fps < num(lt.fpsGood)) {
    out.push({
      tier: 2,
      score: num(lt.fpsGood) / Math.max(extreme.fps, 0.1),
      text: `画布渲染是首要瓶颈：B1 ${extreme.scale} 档（${fmtNum(extreme.expectedNodes, '个', 0)} 节点）FPS ${fmtNum(extreme.fps, 'fps')} 低于阈值 ${fmtNum(lt.fpsGood, 'fps')}，同档首帧 ${fmtNum(extreme.firstFrameMs, 'ms', 0)}（来源 raw-load.json b1.levels）。先做视口裁剪 + 静态层缓存，比提高节点上限更划算。`,
    });
  }
  if (extreme && extreme.firstFrameMs !== null && num(lt.firstFrameExtremeMs) && extreme.firstFrameMs > num(lt.firstFrameExtremeMs)) {
    out.push({
      tier: 2,
      score: extreme.firstFrameMs / num(lt.firstFrameExtremeMs),
      text: `打开大画布的等待超阈值：B1 ${extreme.scale} 档首帧 ${fmtNum(extreme.firstFrameMs, 'ms', 0)}（阈值 ${fmtNum(lt.firstFrameExtremeMs, 'ms', 0)}），打开耗时 ${fmtNum(extreme.openMs, 'ms', 0)}（来源 raw-load.json b1.levels）。建议先渲染骨架屏 + 分批挂载节点，把可交互时间与全量渲染解耦。`,
    });
  }

  if (ui.a2 && ui.a2.failed > 0) {
    out.push({
      tier: 1,
      score: num(ui.a2.failed) || 0,
      text: `切页有硬失败：A2 失败 ${fmtNum(ui.a2.failed, '次', 0)}/${fmtNum(ui.a2.total, '次', 0)}，P95 ${fmtNum(ui.a2.p95, 'ms', 0)}（阈值 ${fmtNum(ut.interactionP95Ms, 'ms', 0)}）（来源 raw-ui.json a2）。失败=渲染层没在超时内切到目标页，属功能性缺陷，优先级高于纯耗时优化。`,
    });
  }
  if (ui.a2 && num(ut.interactionP95Ms) && num(ui.a2.p95) && ui.a2.p95 > num(ut.interactionP95Ms)) {
    const worst = ui.a2.pages[0];
    out.push({
      tier: 2,
      score: ui.a2.p95 / num(ut.interactionP95Ms),
      text: `切页 P95 超阈值：${fmtNum(ui.a2.p95, 'ms', 0)} > ${fmtNum(ut.interactionP95Ms, 'ms', 0)}，P99 ${fmtNum(ui.a2.p99, 'ms', 0)}${worst ? `；最慢页 ${worst.page}（P95 ${fmtNum(worst.p95, 'ms', 0)}、max ${fmtNum(worst.max, 'ms', 0)}）` : ''}（来源 raw-ui.json a2.samples）。按页面定位到具体首屏渲染路径再优化，不要全局调参。`,
    });
  } else if (ui.a2 && ui.a2.pages.length && num(ui.a2.p50) && num(ui.a2.pages[0].p95) && ui.a2.pages[0].p95 > num(ui.a2.p50) * 1.5) {
    const worst = ui.a2.pages[0];
    out.push({
      tier: 4,
      score: ui.a2.pages[0].p95 / num(ui.a2.p50),
      text: `存在明显慢页：${worst.page} P95 ${fmtNum(worst.p95, 'ms', 0)} 是全轮 P50（${fmtNum(ui.a2.p50, 'ms', 0)}）的 ${fmtNum(num(worst.p95) / num(ui.a2.p50), '×', 2)}（来源 raw-ui.json a2.samples 分组）。慢页单独做懒加载/缓存就能拉低 P95。`,
    });
  }

  if (ui.a3 && num(ut.fpsGood)) {
    const badFps = [
      { name: '缩放', fps: ui.a3.zoom.fps, p95: ui.a3.zoom.p95 },
      { name: '平移', fps: ui.a3.pan.fps, p95: ui.a3.pan.p95 },
    ].filter((item) => item.fps !== null && item.fps < num(ut.fpsGood));
    if (badFps.length) {
      const top = badFps.sort((a, b) => a.fps - b.fps)[0];
      out.push({
        tier: 2,
        score: num(ut.fpsGood) / Math.max(top.fps, 0.1),
        text: `画布交互掉帧：A3 ${top.name} ${fmtNum(top.fps, 'fps')} 低于 ${fmtNum(ut.fpsGood, 'fps')}，单次耗时 P95 ${fmtNum(top.p95, 'ms')}，节点 ${fmtNum(ui.a3.nodes, '个', 0)}（来源 raw-ui.json a3）。把缩放/平移期的重绘收敛到 transform 合成层，可先解决掉帧再谈节点数。`,
      });
    }
  }

  if (ui.a4 && num(ui.a4.degradationX) && ui.a4.degradationX > 2) {
    out.push({
      tier: 2,
      score: ui.a4.degradationX / 2,
      text: `并行任务互相拖慢：A4 劣化 ${fmtNum(ui.a4.degradationX, '×', 2)}（A2 P50 ${fmtNum(ui.a2 && ui.a2.p50, 'ms', 0)} → 并行 P50 ${fmtNum(ui.a4.nav.p50, 'ms', 0)}），并行失败 ${fmtNum(ui.a4.nav.failed, '次', 0)}（来源 raw-ui.json a4）。助手流式渲染与画布重绘抢主线程，建议把流式增量渲染按帧合并。`,
    });
  }

  if (ui.a4 && num(ui.a4.nav.failed) > 0) {
    out.push({
      tier: 1,
      score: ui.a4.nav.failed,
      text: `并行期间切页失败：A4 失败 ${fmtNum(ui.a4.nav.failed, '次', 0)}/${fmtNum(ui.a4.nav.total, '次', 0)}，劣化 ${fmtNum(ui.a4.degradationX, '×', 2)}、最长 ${fmtNum(ui.a4.nav.max, 'ms', 0)}（来源 raw-ui.json a4）。这是用户能直接感知的功能性失败，先查并行时的事件循环阻塞点。`,
    });
  }

  const b3Top = load.b3 && load.b3.concurrency.length ? load.b3.concurrency[load.b3.concurrency.length - 1] : null;
  if (b3Top && num(b3Top.failRatePct) !== null && num(lt.mediaFailRatePct) && b3Top.failRatePct > num(lt.mediaFailRatePct)) {
    out.push({
      tier: 2,
      score: b3Top.failRatePct / num(lt.mediaFailRatePct),
      text: `高并发媒体任务失败率超阈值：B3 ${b3Top.n} 并发失败率 ${fmtPct(b3Top.failRatePct)}（阈值 ${fmtPct(lt.mediaFailRatePct)}），吞吐 ${b3Top.throughputPerMin === null ? MISSING : `${b3Top.throughputPerMin} 任务/分钟`}、CPU 峰值 ${fmtPct(b3Top.cpuPeakPct)}（来源 raw-load.json b3）。加队列上限与失败重试，比加并发更能稳住失败率。`,
    });
  }

  if (load.b6 && num(load.b6.slopeMBPerMin) !== null && num(lt.rssSlopeMBPerMin) && load.b6.slopeMBPerMin > num(lt.rssSlopeMBPerMin)) {
    out.push({
      tier: 2,
      score: load.b6.slopeMBPerMin / num(lt.rssSlopeMBPerMin),
      text: `长稳存在内存增长：B6 RSS 斜率 ${fmtNum(load.b6.slopeMBPerMin, 'MB/分钟', 2)} 高于阈值 ${fmtNum(lt.rssSlopeMBPerMin, 'MB/分钟', 2)}，${fmtNum(load.b6.durationMs === null ? null : load.b6.durationMs / 1000, '秒', 0)} 内采样 ${fmtNum(load.b6.sampleCount, '点', 0)}（来源 raw-load.json b6）。按斜率折算 1 小时增量约 ${fmtNum(num(load.b6.slopeMBPerMin) * 60, 'MB')}，优先查长驻缓存与任务句柄释放。`,
    });
  }

  if (libtv && qm) {
    if (libtv.coldStartMs !== null && qm.coldStartMs !== null && qm.coldStartMs > libtv.coldStartMs) {
      out.push({
        tier: 3,
        score: qm.coldStartMs / Math.max(libtv.coldStartMs, 1),
        text: `冷启动落后对标：全帧 ${fmtNum(qm.coldStartMs, 'ms', 0)} vs LibTV ${fmtNum(libtv.coldStartMs, 'ms', 0)}（${round((qm.coldStartMs / libtv.coldStartMs - 1) * 100, 1)}%，来源 raw-lib.json）。这是黑盒外部测量，只能说明启动路径更重，建议按主窗口可见前的同步工作逐项计时再拆。`,
      });
    }
    if (libtv.idle.rssPeak !== null && qm.idle.rssPeak !== null && qm.idle.rssPeak > libtv.idle.rssPeak * 1.15) {
      out.push({
        tier: 3,
        score: qm.idle.rssPeak / libtv.idle.rssPeak,
        text: `静置内存明显高于对标：全帧峰值 ${fmtNum(qm.idle.rssPeak, 'MB')} vs LibTV ${fmtNum(libtv.idle.rssPeak, 'MB')}（+${round((qm.idle.rssPeak / libtv.idle.rssPeak - 1) * 100, 1)}%，来源 raw-lib.json 两侧 samples 峰值）。静置即高说明常驻模块多，先查渲染进程与预加载缓存。`,
      });
    }
    if (libtv.clickMedianMs !== null && qm.navMedianMs !== null && qm.navMedianMs > libtv.clickMedianMs) {
      out.push({
        tier: 3,
        score: qm.navMedianMs / Math.max(libtv.clickMedianMs, 1),
        text: `页面切换中位数落后对标：全帧 ${fmtNum(qm.navMedianMs, 'ms', 0)} vs LibTV ${fmtNum(libtv.clickMedianMs, 'ms', 0)}（${round((qm.navMedianMs / libtv.clickMedianMs - 1) * 100, 1)}%，来源 raw-lib.json navClicks/uiClicks）。注意两侧控件不同（页面切换 vs 按钮点击），这条只能作方向参考。`,
      });
    }
  }

  if (load.b2 && load.b2.board.length) {
    const worst = load.b2.board
      .filter((item) => num(item.shots) && num(item.renderMs))
      .map((item) => ({ ...item, perShot: item.renderMs / item.shots }))
      .sort((a, b) => b.perShot - a.perShot)[0];
    if (worst && worst.perShot > 1) {
      out.push({
        tier: 4,
        score: worst.perShot,
        text: `分镜表渲染偏慢：${fmtNum(worst.shots, '镜', 0)} 渲染 ${fmtNum(worst.renderMs, 'ms', 0)}，合 ${fmtNum(worst.perShot, 'ms/镜', 2)}（来源 raw-load.json b2.board）。分镜墙改虚拟滚动 + 缩略图懒加载，收益与镜头数线性相关。`,
      });
    }
  }

  if (load.b4 && load.b4.concurrency.some((item) => num(item.completionRatePct) !== null && item.completionRatePct < 100)) {
    const worst = load.b4.concurrency.filter((item) => num(item.completionRatePct) !== null).sort((a, b) => a.completionRatePct - b.completionRatePct)[0];
    out.push({
      tier: 1,
      score: 100 - (num(worst.completionRatePct) || 0),
      text: `导出队列有任务没完成：B4 ${worst.n} 并发完成率 ${fmtPct(worst.completionRatePct)}、最长等待 ${fmtNum(worst.maxWaitMs, 'ms', 0)}、超时 ${fmtNum(worst.timeout, '个', 0)}（来源 raw-load.json b4）。先定队列并发上限与超时提示，避免用户看到"卡住"。`,
    });
  }

  if (load.b5 && load.b5.levels.some((item) => item.okCount < item.sessions.length)) {
    const worst = load.b5.levels.filter((item) => item.okCount < item.sessions.length)[0];
    out.push({
      tier: 1,
      score: worst.sessions.length - worst.okCount,
      text: `助手并发有会话失败：B5 ${worst.n} 并发仅 ${fmtNum(worst.okCount, '个', 0)}/${fmtNum(worst.sessions.length, '个', 0)} 成功，TTFB P95 ${fmtNum(worst.ttfbP95, 'ms', 0)}（来源 raw-load.json b5）。并发时首字节掉队通常是单通道串行，建议按会话隔离流。`,
    });
  }

  return out.sort((a, b) => a.tier - b.tier || b.score - a.score).slice(0, 8);
}

function sectionSuggestions(ctx) {
  const lines = ['## 8. 优化建议', ''];
  const suggestions = ctx.suggestions;
  if (!suggestions.length) {
    const noRaw = !ctx.ui.present && !ctx.load.present && !ctx.lib.present;
    lines.push(noRaw ? '三类 raw 都没有采集到，无法生成有证据支撑的建议；先补齐压测产物再出结论。' : '本轮数据未出现偏离阈值或明显落后对标的指标，无可绑定证据的优化项。', '');
    return lines.join('\n');
  }
  lines.push('排序规则（性价比）：① 功能性缺陷（切页失败、会话失败、导出未完成、崩溃）→ ② 硬阈值未达（同级按超出阈值的倍数降序）→ ③ 落后对标（按落后百分比降序）→ ④ 无阈值的效率改进（按单位成本降序）。每条都绑定具体指标与数值，未出现在建议里的项说明本轮证据不足。', '');
  suggestions.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.text}`);
  });
  lines.push('');
  return lines.join('\n');
}

/* ───────────────── 历史趋势 ───────────────── */

function buildHistory(ctx) {
  const rows = [];
  for (const name of listRunDirs()) {
    const dir = path.join(STRESS_ROOT, name);
    const uiRaw = readJson(path.join(dir, 'raw-ui.json'));
    const loadRaw = readJson(path.join(dir, 'raw-load.json'));
    const current = path.resolve(dir) === path.resolve(ctx.runDir);
    if (!uiRaw && !loadRaw && !current) continue;
    const ui = uiMetrics(uiRaw);
    const load = loadMetrics(loadRaw);
    const extreme = load.b1 ? load.b1.extremeLevel : null;
    const raws = [];
    if (uiRaw) raws.push('ui');
    if (loadRaw) raws.push('load');
    if (fs.existsSync(path.join(dir, 'raw-lib.json'))) raws.push('lib');
    rows.push({
      runId: name,
      current,
      a2P95Ms: ui.a2 ? ui.a2.p95 : null,
      extremeFirstFrameMs: extreme ? extreme.firstFrameMs : null,
      extremeFps: extreme ? extreme.fps : null,
      b6SlopeMBPerMin: load.b6 ? load.b6.slopeMBPerMin : null,
      raws,
    });
  }
  return rows;
}

function sectionHistory(ctx) {
  const lines = ['## 历史趋势（diagnostics\\stress 下各轮）', ''];
  const history = ctx.history;
  if (!history.length) {
    lines.push(`${MISSING}：${STRESS_ROOT} 下没有可用轮次。`, '');
    return lines.join('\n');
  }
  if (history.length <= 1) {
    lines.push('只有本轮的 raw，暂无可对比的历史轮次；后续每跑一轮会自动加到这张表里。', '');
    return lines.join('\n');
  }
  lines.push(mdTable(
    ['runId', 'A2 P95', 'extreme 首帧', 'extreme FPS', 'B6 RSS 斜率', '已有 raw'],
    history.map((row) => [
      `${row.runId}${row.current ? '（本轮）' : ''}`,
      fmtNum(row.a2P95Ms, 'ms', 0),
      fmtNum(row.extremeFirstFrameMs, 'ms', 0),
      fmtNum(row.extremeFps, 'fps'),
      fmtNum(row.b6SlopeMBPerMin, 'MB/分钟', 2),
      row.raws.length ? row.raws.join(' + ') : '无 raw',
    ]),
  ), '');
  lines.push('> 同一台机器、同一套脚本之间可比；换机器或换数据目录后数值不可直接对齐。', '');
  return lines.join('\n');
}

/* ───────────────── summary.json ───────────────── */

function buildSummary(ctx) {
  const ui = ctx.ui;
  const load = ctx.load;
  const libtv = ctx.lib.libtv;
  const qm = ctx.lib.qmframe;
  const extreme = load.b1 ? load.b1.extremeLevel : null;
  const metrics = {
    libtvInstalledMB: libtv ? libtv.installedMB : null,
    libtvExeMB: libtv ? libtv.exeMB : null,
    libtvColdStartMs: libtv ? libtv.coldStartMs : null,
    libtvIdleRssPeakMB: libtv ? libtv.idle.rssPeak : null,
    libtvIdleRssDeltaMB: libtv ? libtv.idle.rssDelta : null,
    libtvIdleCpuDeltaSec: libtv ? libtv.idle.cpuDelta : null,
    libtvIdleCpuAvgPct: libtv ? libtv.idle.cpuAvgPct : null,
    libtvClickMedianMs: libtv ? libtv.clickMedianMs : null,
    libtvClickCount: libtv ? libtv.clicks.length : null,
    qmColdStartMs: qm ? qm.coldStartMs : null,
    qmIdleRssPeakMB: qm ? qm.idle.rssPeak : null,
    qmIdleRssDeltaMB: qm ? qm.idle.rssDelta : null,
    qmIdleCpuDeltaSec: qm ? qm.idle.cpuDelta : null,
    qmNavClickMedianMs: qm ? qm.navMedianMs : null,
    a2Total: ui.a2 ? ui.a2.total : null,
    a2Ok: ui.a2 ? ui.a2.ok : null,
    a2Failed: ui.a2 ? ui.a2.failed : null,
    a2P50Ms: ui.a2 ? ui.a2.p50 : null,
    a2P95Ms: ui.a2 ? ui.a2.p95 : null,
    a2P99Ms: ui.a2 ? ui.a2.p99 : null,
    a2MaxMs: ui.a2 ? ui.a2.max : null,
    a3Nodes: ui.a3 ? ui.a3.nodes : null,
    a3ZoomP50Ms: ui.a3 ? ui.a3.zoom.p50 : null,
    a3ZoomP95Ms: ui.a3 ? ui.a3.zoom.p95 : null,
    a3ZoomMaxMs: ui.a3 ? ui.a3.zoom.max : null,
    a3ZoomFps: ui.a3 ? ui.a3.zoom.fps : null,
    a3PanP50Ms: ui.a3 ? ui.a3.pan.p50 : null,
    a3PanP95Ms: ui.a3 ? ui.a3.pan.p95 : null,
    a3PanFps: ui.a3 ? ui.a3.pan.fps : null,
    a4NavTotal: ui.a4 ? ui.a4.nav.total : null,
    a4NavFailed: ui.a4 ? ui.a4.nav.failed : null,
    a4NavP50Ms: ui.a4 ? ui.a4.nav.p50 : null,
    a4NavP95Ms: ui.a4 ? ui.a4.nav.p95 : null,
    a4DegradationX: ui.a4 ? ui.a4.degradationX : null,
    a4ExceptionCount: ui.a4 ? ui.a4.exceptions.length : null,
    uiPeakRssMB: ui.rssPeakMB,
    b1ExtremeNodes: extreme ? extreme.actualNodes : null,
    b1ExtremeOpenMs: extreme ? extreme.openMs : null,
    b1ExtremeFirstFrameMs: extreme ? extreme.firstFrameMs : null,
    b1ExtremeFps: extreme ? extreme.fps : null,
    b1ExtremeRssMB: extreme ? extreme.rssMB : null,
    b3MaxConcurrency: load.b3 && load.b3.concurrency.length ? load.b3.concurrency[load.b3.concurrency.length - 1].n : null,
    b3MaxFailRatePct: load.b3 && load.b3.concurrency.length ? load.b3.concurrency[load.b3.concurrency.length - 1].failRatePct : null,
    b3MaxThroughputPerMin: load.b3 && load.b3.concurrency.length ? load.b3.concurrency[load.b3.concurrency.length - 1].throughputPerMin : null,
    b4MinCompletionRatePct: load.b4 && load.b4.concurrency.length
      ? Math.min(...load.b4.concurrency.map((item) => (item.completionRatePct === null ? 100 : item.completionRatePct)))
      : null,
    b5MaxConcurrency: load.b5 && load.b5.levels.length ? load.b5.levels[load.b5.levels.length - 1].n : null,
    b5MaxTtfbP95Ms: load.b5 && load.b5.levels.length ? load.b5.levels[load.b5.levels.length - 1].ttfbP95 : null,
    b6DurationMs: load.b6 ? load.b6.durationMs : null,
    b6SlopeMBPerMin: load.b6 ? load.b6.slopeMBPerMin : null,
    b6Crashed: load.b6 ? load.b6.crashed : null,
    b6ExceptionCount: load.b6 ? load.b6.exceptions.length : null,
  };
  const verdict = {
    ...(ui.verdict || {}),
    ...(load.verdict || {}),
  };
  return {
    runId: ctx.runId,
    runDir: ctx.runDir,
    appVersion: ctx.appVersion,
    generatedAt: new Date().toISOString(),
    hardware: ctx.hardware,
    sources: Object.fromEntries(ctx.sources.map((item) => [item.key, {
      file: item.file,
      present: item.exists,
      bytes: item.bytes,
      generatedAt: item.generatedAt || '',
      counts: item.counts,
    }])),
    metrics,
    series: {
      b1: load.b1 ? load.b1.levels : [],
      b2Board: load.b2 ? load.b2.board : [],
      b2Script: load.b2 ? load.b2.script : [],
      b2Assets: load.b2 ? load.b2.assets : [],
      b3: load.b3 ? load.b3.concurrency : [],
      b4: load.b4 ? load.b4.concurrency : [],
      b5: load.b5
        ? load.b5.levels.map((item) => ({ n: item.n, sessions: item.sessions.length, okCount: item.okCount, ttfbP50: item.ttfbP50, ttfbP95: item.ttfbP95, totalP50: item.totalP50, totalP95: item.totalP95 }))
        : [],
      a2Pages: ui.a2 ? ui.a2.pages : [],
    },
    thresholds: { ui: ui.thresholds || {}, load: load.thresholds || {} },
    verdict,
    checks: ctx.checks,
    history: ctx.history,
  };
}

/* ───────────────── 采集来源与主流程 ───────────────── */

function listLength(value) {
  return Array.isArray(value) ? value.length : 0;
}

function describeCounts(key, raw) {
  if (!raw) return '—';
  if (key === 'lib') {
    const libtv = raw.libtv || {};
    const qm = raw.qmframe || {};
    return [
      `libtv.samples ${listLength(libtv.samples)} 点`,
      `libtv.uiClicks ${listLength(libtv.uiClicks)} 条`,
      `qmframe.samples ${listLength(qm.samples)} 点`,
      `qmframe.navClicks ${listLength(qm.navClicks)} 条`,
    ].join(' / ');
  }
  if (key === 'ui') {
    const a2 = raw.a2 || {};
    const a3 = raw.a3 || {};
    const a4 = raw.a4 || {};
    return [
      `a2.samples ${listLength(a2.samples)} 条`,
      `a3 缩放样本 ${a3.zoom ? '有' : '无'}`,
      `a4.exceptions ${listLength(a4.exceptions)} 条`,
      `进程树采样 ${listLength(raw.samples)} 点`,
    ].join(' / ');
  }
  const b1 = raw.b1 || {};
  const b2 = raw.b2 || {};
  const b3 = raw.b3 || {};
  const b4 = raw.b4 || {};
  const b5 = raw.b5 || {};
  const b6 = raw.b6 || {};
  return [
    `b1 ${listLength(b1.levels)} 档`,
    `b2 分镜 ${listLength(b2.board)} / 剧本 ${listLength(b2.script)} / 素材 ${listLength(b2.assets)}`,
    `b3 ${listLength(b3.concurrency)} 档`,
    `b4 ${listLength(b4.concurrency)} 档`,
    `b5 ${listLength(b5.levels)} 档`,
    `b6.samples ${listLength(b6.samples)} 点`,
  ].join(' / ');
}

function collectSources(runDir) {
  const raws = {};
  const sources = [];
  for (const item of RAW_FILES) {
    const file = path.join(runDir, item.file);
    const exists = fs.existsSync(file);
    if (!exists) {
      sources.push({ key: item.key, file: item.file, exists: false, reason: '目录里没有这个文件', bytes: null, mtime: '', counts: '—', generatedAt: '' });
      raws[item.key] = null;
      continue;
    }
    const stat = fs.statSync(file);
    const raw = readJson(file);
    if (!raw) {
      sources.push({ key: item.key, file: item.file, exists: false, reason: '文件存在但不是合法 JSON', bytes: stat.size, mtime: stat.mtime.toISOString(), counts: '—', generatedAt: '' });
      raws[item.key] = null;
      continue;
    }
    sources.push({
      key: item.key,
      file: item.file,
      exists: true,
      reason: '',
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      counts: describeCounts(item.key, raw),
      generatedAt: String(raw.generatedAt || ''),
    });
    raws[item.key] = raw;
  }
  return { raws, sources };
}

function readAppVersion() {
  const pkg = readJson(path.join(ROOT, 'package.json'));
  return pkg && pkg.version ? String(pkg.version) : '';
}

function usage() {
  return [
    '用法：',
    '  node scripts/stress-report.mjs --run-id <id>          # 取 ' + STRESS_ROOT + '\\<id>',
    '  node scripts/stress-report.mjs --dir <绝对路径>        # 直接指向某轮产物目录',
    '  node scripts/stress-report.mjs                        # 不给参数取最新一轮',
  ].join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const runDir = resolveRunDir(args);
  if (!runDir) {
    console.log(`找不到可用的压测产物目录：${STRESS_ROOT} 下没有任何 raw-*.json。`);
    console.log(usage());
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) {
    console.log(`目录不存在或不是目录：${runDir}`);
    console.log(usage());
    process.exitCode = 2;
    return;
  }

  const { raws, sources } = collectSources(runDir);
  const lib = libMetrics(raws.lib);
  const ui = uiMetrics(raws.ui);
  const load = loadMetrics(raws.load);
  const runIdFromRaw = String((raws.ui && raws.ui.runId) || (raws.load && raws.load.runId) || (raws.lib && raws.lib.runId) || '');
  const ctx = {
    runDir,
    runId: runIdFromRaw || path.basename(runDir),
    appVersion: readAppVersion(),
    sources,
    lib,
    ui,
    load,
    hardware: ui.hardware || load.hardware || lib.hardware || null,
  };
  ctx.checks = buildChecks(ctx);
  ctx.history = buildHistory(ctx);
  ctx.suggestions = buildSuggestions(ctx);

  const missing = sources.filter((item) => !item.exists);
  const report = [
    `# 全帧引擎压力测试报告（${ctx.runId}）`,
    '',
    `> 被测版本 ${ctx.appVersion || MISSING} · 报告由 scripts/stress-report.mjs 从 raw 现场计算生成 · 原始数据目录 \`${runDir}\``,
    missing.length ? `> 本轮缺 ${missing.map((item) => item.file).join('、')}，相关章节标注「${MISSING}」。` : `> 三类 raw 齐全：raw-lib.json / raw-ui.json / raw-load.json。`,
    '',
    sectionOverview(ctx),
    sectionLibtv(ctx),
    sectionUserView(ctx),
    sectionTechView(ctx),
    sectionCompare(ctx),
    sectionCapability(ctx),
    sectionConclusion(ctx),
    sectionSuggestions(ctx),
    sectionHistory(ctx),
  ].join('\n');

  const summary = buildSummary(ctx);
  const reportFile = path.join(runDir, 'report.md');
  const summaryFile = path.join(runDir, 'summary.json');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(reportFile, report.endsWith('\n') ? report : `${report}\n`, 'utf8');
  fs.writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  const passed = ctx.checks.filter((item) => item.verdict === true).length;
  const failed = ctx.checks.filter((item) => item.verdict === false).length;
  const unknown = ctx.checks.filter((item) => item.verdict === null || item.verdict === undefined).length;
  console.log(`runId：${ctx.runId}`);
  console.log(`数据来源：${sources.map((item) => `${item.file}${item.exists ? '' : '（缺失）'}`).join(' / ')}`);
  console.log(`判定：通过 ${passed} · 未通过 ${failed} · 未测 ${unknown}`);
  console.log(`建议条数：${ctx.suggestions.length}`);
  console.log(`report.md：${reportFile}`);
  console.log(`summary.json：${summaryFile}`);
}

main();






