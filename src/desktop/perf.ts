/**
 * 启动度量：把「进程启动 → 应用就绪 → 窗口加载 → 首屏可交互 → 画布首帧」打成一串时间点。
 *
 * 设计约束（刻意保持简单）：
 * - 纯逻辑、不依赖 electron，便于门禁直接在 Node 里跑真实分支；
 * - 同名同侧只记第一次：重复初始化会让同名点出现两次，这里直接吞掉第二次，
 *   顺手成为「有没有重复初始化」的探针；
 * - 环形缓冲上限 200 条，超出丢最早的，避免长跑进程里日志无限涨。
 */

export type PerfSide = 'main' | 'renderer';

export interface PerfEntry {
  name: string;
  side: PerfSide;
  /** 绝对时间戳（ms） */
  at: number;
  /** 相对进程启动的偏移（ms） */
  sinceStart: number;
  /** 相对上一个打点的间隔（ms），第一个点为 0 */
  gap: number;
}

export const PERF_MAX_ENTRIES = 200;

/**
 * 关键阶段的真实顺序（2027-01-01 实测校准，不是想当然）：
 * 渲染层的同步脚本会阻塞 load 事件，所以 window-loaded(6450ms) 晚于
 * first-interactive(6371ms) 与 canvas-first-frame(6439ms)。
 * 顺序表按实测排列，门禁才对真实数据判定为「单调」，否则会把正常启动误报成乱序。
 */
export const PERF_STAGES = [
  'process-start',
  'app-ready',
  'window-created',
  'first-interactive',
  'canvas-first-frame',
  'window-loaded',
] as const;

export interface PerfTrace {
  mark: (name: string, side?: PerfSide, at?: number) => PerfEntry | null;
  entries: () => PerfEntry[];
  report: () => string;
  has: (name: string) => boolean;
}

export function createPerfTrace(startAt: number, options: { max?: number } = {}): PerfTrace {
  const max = options.max && options.max > 0 ? options.max : PERF_MAX_ENTRIES;
  const items: PerfEntry[] = [];

  function mark(name: string, side: PerfSide = 'main', at: number = Date.now()): PerfEntry | null {
    const label = String(name || '').trim();
    if (!label) return null;
    // 同名同侧只保留第一次，重复打点说明有重复初始化
    if (items.some((item) => item.name === label && item.side === side)) return null;
    const previous = items[items.length - 1];
    const entry: PerfEntry = {
      name: label,
      side,
      at,
      sinceStart: Math.max(0, at - startAt),
      gap: previous ? Math.max(0, at - previous.at) : 0,
    };
    items.push(entry);
    while (items.length > max) items.shift();
    return entry;
  }

  function report(): string {
    if (!items.length) return '启动度量：无打点';
    const lines = items.map((item) => {
      const offset = String(Math.round(item.sinceStart)).padStart(6, ' ');
      const gap = item.gap ? `+${Math.round(item.gap)}ms` : '';
      return `${offset}ms  ${item.name}${item.side === 'renderer' ? '（渲染层）' : ''}${gap ? '  ' + gap : ''}`;
    });
    return ['启动度量（相对进程启动偏移）：', ...lines].join('\n');
  }

  return {
    mark,
    entries: () => items.slice(),
    report,
    has: (name) => items.some((item) => item.name === name),
  };
}

/** 阶段顺序是否单调（同名不重复，偏移不倒退）；返回第一个违规点，便于门禁断言 */
export function firstOutOfOrder(entries: PerfEntry[], stages: readonly string[] = PERF_STAGES): PerfEntry | null {
  let lastIndex = -1;
  let lastOffset = -1;
  for (const entry of entries) {
    if (entry.sinceStart < lastOffset) return entry;
    lastOffset = entry.sinceStart;
    const index = stages.indexOf(entry.name);
    if (index < 0) continue;
    if (index < lastIndex) return entry;
    lastIndex = index;
  }
  return null;
}

/** 把新报告追加到已有日志尾部，只保留最后 max 行，避免 perf.log 无限增长 */
export function appendCappedLog(existing: string, incoming: string, max = PERF_MAX_ENTRIES): string {
  const lines = `${existing || ''}\n${incoming || ''}`
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return lines.slice(-max).join('\n') + '\n';
}
