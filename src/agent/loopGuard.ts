/**
 * 工具调用循环防护：拦住"原地打转"的无效调用，直接省 token 省时间。
 *
 * 只管一件事——判断这次的工具调用**会不会得到和上一次一样的结果**。三类退化模式：
 *   1 同参重复  同一工具 + 完全相同的参数连续调用（读同一个文件、查同一个任务）
 *   2 乒乓循环  A-B-A-B 或 A-B-C-A-B-C 交替调用，两头都没进展
 *   3 轮询失控  进度/状态类工具被反复调用（同参重复属正常，只按次数封顶）
 *
 * 取舍（与"直接拦死"刻意不同）：
 * - **先警告后拦截**：第一次只把提醒塞回给模型，让它自己改道；同样的模式再出现才真拦。
 *   直接拦死会让模型不知道发生了什么，反而换着参数继续试。
 * - **拦截不抛错**：命中时返回一段说明当作工具输出回填，模型据此换方案或汇报卡点，
 *   而不是让整轮任务失败——用户要的是「别再烧钱」，不是「任务崩了」。
 * - **轮询工具豁免同参判定**：等成片、查进度这类调用本来就该同参重复，只按独立预算封顶。
 *
 * 状态按每次 runAgent 一份（构造即新建），不跨任务累积，避免上一轮的历史污染本轮判定。
 */
import crypto from 'node:crypto';

export type LoopAction = 'allow' | 'warn' | 'block';

export interface LoopVerdict {
  action: LoopAction;
  /** 判定依据，写进日志便于复盘为什么拦了这一调用 */
  reason: string;
  /** 命中时要回填给模型的话；allow 时为空串 */
  message: string;
}

export interface LoopGuardOptions {
  /** 同一 (工具, 参数) 的容忍次数，达到即拦 */
  maxIdenticalCalls: number;
  /** 滑动窗口长度，用于识别 A-B-A-B / A-B-C-A-B-C */
  pingPongWindow: number;
  /** 轮询类工具的调用预算 */
  pollToolBudget: number;
  /**
   * 一次运行里累计拦截达到这个次数时，由调用方提前结束本轮；**0 表示关闭**。
   * 默认关闭：防护只负责拦掉无效调用并把说明塞回给模型，任务成不成功交给模型自己收尾。
   */
  maxBlocksPerRun: number;
}

export const LOOP_GUARD_DEFAULTS: LoopGuardOptions = {
  maxIdenticalCalls: 3,
  pingPongWindow: 6,
  pollToolBudget: 8,
  maxBlocksPerRun: 0,
};

export interface LoopGuardStats {
  /** 警告次数（只提醒，不拦） */
  warns: number;
  /** 拦截次数 */
  blocks: number;
  /** 其中因同参重复拦下的 */
  identicalBlocks: number;
  /** 其中因循环模式拦下的 */
  cycleBlocks: number;
  /** 其中因轮询超预算拦下的 */
  pollBlocks: number;
}

/**
 * 轮询类工具：名字以这些词收尾的，同参重复是正常用法，只查次数不查重复。
 * 覆盖内置的成片/任务查询与小云雀 MCP 的 query-result 一类工具。
 */
const POLL_PATTERN = /(status|progress|poll|wait|query|result|pending|running)$/i;

/**
 * 参数里的字符串归一：空白压缩、反斜杠统一、去掉开头的 ./。
 * 不这么做的话 `{path:'a.ts'}` 与 `{path:'./a.ts'}` 会被当成两次不同调用，
 * 模型只要换个写法就能绕过重复检测。
 */
function normalizeArgString(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '');
}

/** 参数稳定序列化：键排序后再比，避免 {a,b} 与 {b,a} 被当成两次不同调用 */
function stableValue(value: unknown, depth = 0): string {
  if (depth > 8) return '"…"';
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(normalizeArgString(value));
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableValue(item, depth + 1)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const body = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableValue(record[key], depth + 1)}`)
    .join(',');
  return `{${body}}`;
}

/** 调用指纹：工具名 + 规范化参数，取哈希避免长参数占内存 */
export function callFingerprint(toolName: string, args: Record<string, unknown> | undefined): string {
  const raw = `${toolName}\u0000${stableValue(args ?? {})}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function isPollTool(toolName: string): boolean {
  return POLL_PATTERN.test(toolName || '');
}

export class LoopGuard {
  private readonly options: LoopGuardOptions;
  /** 指纹 → 已调用次数（非轮询工具） */
  private readonly calls = new Map<string, number>();
  /** 已经警告过的指纹 / 循环模式，保证同一件事只警告一次 */
  private readonly warned = new Set<string>();
  /** 轮询工具 → 已调用次数 */
  private readonly pollCounts = new Map<string, number>();
  /** 最近调用过的工具名序列，用于识别乒乓循环 */
  private readonly history: string[] = [];
  /** 本次运行的防护计数，随 runAgent 一起生灭 */
  private readonly statsData: LoopGuardStats = {
    warns: 0,
    blocks: 0,
    identicalBlocks: 0,
    cycleBlocks: 0,
    pollBlocks: 0,
  };

  constructor(options: Partial<LoopGuardOptions> = {}) {
    this.options = { ...LOOP_GUARD_DEFAULTS, ...options };
  }

  reset(): void {
    this.calls.clear();
    this.warned.clear();
    this.pollCounts.clear();
    this.history.length = 0;
    this.statsData.warns = 0;
    this.statsData.blocks = 0;
    this.statsData.identicalBlocks = 0;
    this.statsData.cycleBlocks = 0;
    this.statsData.pollBlocks = 0;
  }

  /** 本次运行的累计防护统计：上层据此记账，也用于判断模型是否已经卡死 */
  stats(): LoopGuardStats {
    return { ...this.statsData };
  }

  /**
   * 判定一次调用：allow 正常执行（可能出现 warning 级提醒），warn 执行但要提醒模型，
   * block 不执行、直接把 message 当工具结果回填。
   */
  check(toolName: string, args: Record<string, unknown> | undefined): LoopVerdict {
    const name = toolName || 'unknown';
    const poll = isPollTool(name);

    // 轮询类工具：同参重复属正常，只按调用次数封顶
    if (poll) {
      const used = (this.pollCounts.get(name) ?? 0) + 1;
      this.pollCounts.set(name, used);
      this.pushHistory(name);
      if (used > this.options.pollToolBudget) {
        this.statsData.blocks += 1;
        this.statsData.pollBlocks += 1;
        return {
          action: 'block',
          reason: `轮询工具 ${name} 已达 ${this.options.pollToolBudget} 次预算`,
          message: [
            `【已拦截】${name} 已连续调用 ${used} 次，超过单轮轮询预算（${this.options.pollToolBudget} 次）。`,
            '继续轮询不会更快出结果：请直接向用户说明当前进度与预计完成情况，或换一种方式确认状态。',
          ].join('\n'),
        };
      }
      return { action: 'allow', reason: '', message: '' };
    }

    const fingerprint = callFingerprint(name, args);
    const count = (this.calls.get(fingerprint) ?? 0) + 1;
    this.calls.set(fingerprint, count);
    this.pushHistory(name);

    if (count >= this.options.maxIdenticalCalls) {
      this.statsData.blocks += 1;
      this.statsData.identicalBlocks += 1;
      return {
        action: 'block',
        reason: `同参重复第 ${count} 次（上限 ${this.options.maxIdenticalCalls}）`,
        message: [
          `【已拦截】工具 ${name} 用完全相同的参数已经调用了 ${count} 次，结果不会变。`,
          `参数：${stableValue(args ?? {}).slice(0, 300)}`,
          '请不要再用同样的参数重试。可以从这几种做法里选一个：换参数或换工具、先读报错信息定位原因，或者直接向用户说明卡在哪一步。',
        ].join('\n'),
      };
    }

    const cycle = this.detectCycle();
    if (cycle) {
      const key = `cycle:${cycle}`;
      if (this.warned.has(key)) {
        this.statsData.blocks += 1;
        this.statsData.cycleBlocks += 1;
        return {
          action: 'block',
          reason: `循环调用模式 ${cycle} 再次出现`,
          message: [
            `【已拦截】检测到工具调用在原地循环（${cycle}），已经提醒过一次仍在重复。`,
            '这两步之间没有产生新信息。请停下来，先说明当前已知的事实与缺失的信息，再决定下一步。',
          ].join('\n'),
        };
      }
      this.warned.add(key);
      this.statsData.warns += 1;
      return {
        action: 'warn',
        reason: `检测到循环调用模式 ${cycle}`,
        message: [
          `【提醒】工具调用出现循环模式（${cycle}），两步之间没有新信息。`,
          '请确认这两步是否真的必要；如果只是为了换个说法重试，改为直接分析已有结果或向用户确认。',
        ].join('\n'),
      };
    }

    if (count === this.options.maxIdenticalCalls - 1 && !this.warned.has(fingerprint)) {
      this.warned.add(fingerprint);
      this.statsData.warns += 1;
      return {
        action: 'warn',
        reason: `同参重复第 ${count} 次，提醒模型改道`,
        message: [
          `【提醒】你刚刚用完全相同的参数调用了 ${name} ${count} 次，结果不会变。`,
          '下一次同样的调用会被拦下，请先想想是否该换参数、换工具，或者直接汇报当前结论。',
        ].join('\n'),
      };
    }

    return { action: 'allow', reason: '', message: '' };
  }

  private pushHistory(toolName: string): void {
    this.history.push(toolName);
    const limit = this.options.pingPongWindow * 2;
    if (this.history.length > limit) this.history.splice(0, this.history.length - limit);
  }

  /**
   * 识别交替循环：取窗口末尾，检查 A-B-A-B（周期 2）与 A-B-C-A-B-C（周期 3）。
   * 同一步连续重复不算循环（那是同参重复要管的事），因此要求周期内相邻项不同。
   */
  private detectCycle(): string {
    const tail = this.history;
    for (const period of [2, 3] as const) {
      const need = period * 2;
      if (tail.length < need) continue;
      const window = tail.slice(-need);
      const head = window.slice(0, period);
      const rest = window.slice(period);
      if (new Set(head).size !== head.length) continue;
      if (head.every((name, index) => name === rest[index])) return head.join('→');
    }
    return '';
  }
}
