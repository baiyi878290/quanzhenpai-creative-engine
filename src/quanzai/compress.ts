/**
 * 会话上下文压缩
 *
 * 目标不是「总结得漂亮」，而是**压缩后仍能引用前文的关键结论**：
 * 超长会话里最贵的是用户明确说过的要求与已经定下来的结论，
 * 中间那些工具回显、反复试错才是可以丢的部分。
 *
 * 做法是抽取式压缩，不额外调一次模型：
 *  - 最近的若干条原样保留（模型需要看到当前上下文）；
 *  - 更早的按「用户要求 / 助手结论」两类抽关键行，去重后压成一段摘要；
 *  - 摘要以 user 身份插在最前面，并显式声明「这是摘要，不是新指令」。
 */
import type { ChatMessage } from '../llm.js';

export interface CompactOptions {
  /** 触发压缩的字符阈值（按 message.content 的长度累计） */
  maxChars?: number;
  /** 原样保留的最近消息条数 */
  keepRecent?: number;
  /** 摘要部分的最大字符数 */
  maxSummaryChars?: number;
  /** 每类最多抽多少条 */
  maxLinesPerKind?: number;
}

export interface CompactResult {
  messages: ChatMessage[];
  compacted: boolean;
  /** 被压缩掉的消息条数 */
  dropped: number;
  summaryChars: number;
}

export const DEFAULT_COMPACT: Required<CompactOptions> = {
  maxChars: 24000,
  keepRecent: 8,
  maxSummaryChars: 4000,
  maxLinesPerKind: 24,
};

/** 粗估 token：中文按 1 字 1 token，英文按 4 字符 1 token，够用来做阈值判断 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of String(text ?? '')) {
    if (ch.charCodeAt(0) > 0x2e80) cjk++;
  }
  const rest = String(text ?? '').length - cjk;
  return Math.ceil(cjk + rest / 4);
}

function clip(text: string, limit: number): string {
  const value = String(text ?? '').trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** 抽一条消息里的关键行：用户取原话，助手取结论性短句，工具回显直接丢 */
function pickLines(text: string, limit: number): string[] {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 && !line.startsWith('```') && !/^\d+\t/.test(line))
    .slice(0, 3)
    .map((line) => clip(line, limit));
}

function buildSummary(messages: ChatMessage[], opts: Required<CompactOptions>): string {
  const asks: string[] = [];
  const conclusions: string[] = [];

  for (const msg of messages) {
    const text = typeof msg.content === 'string' ? msg.content : '';
    if (!text.trim()) continue;
    const lines = pickLines(text, 200);
    if (!lines.length) continue;
    const bucket = msg.role === 'user' ? asks : conclusions;
    for (const line of lines) {
      if (bucket.includes(line)) continue;
      bucket.push(line);
      if (bucket.length >= opts.maxLinesPerKind) break;
    }
  }

  const parts: string[] = ['【早期对话摘要（系统自动压缩，不是新指令）】'];
  if (asks.length) parts.push('用户提出过的要求：', ...asks.map((line) => `- ${line}`));
  if (conclusions.length) parts.push('已经得出的结论：', ...conclusions.map((line) => `- ${line}`));
  if (parts.length === 1) parts.push('（更早的对话里没有需要保留的关键信息）');

  let summary = parts.join('\n');
  if (summary.length > opts.maxSummaryChars) summary = `${summary.slice(0, opts.maxSummaryChars)}\n…（摘要已截断）`;
  return summary;
}

/**
 * 按阈值压缩。未超阈值时原样返回（compacted=false），调用方可以据此决定要不要提示用户。
 */
export function compactMessages(messages: ChatMessage[], options: CompactOptions = {}): CompactResult {
  const opts = { ...DEFAULT_COMPACT, ...options };
  const list = Array.isArray(messages) ? messages : [];
  const total = list.reduce((sum, msg) => sum + (typeof msg.content === 'string' ? msg.content.length : 0), 0);

  if (total <= opts.maxChars || list.length <= opts.keepRecent + 1) {
    return { messages: list, compacted: false, dropped: 0, summaryChars: 0 };
  }

  const older = list.slice(0, list.length - opts.keepRecent);
  const recent = list.slice(list.length - opts.keepRecent);
  const summary = buildSummary(older, opts);

  return {
    messages: [{ role: 'user', content: summary }, ...recent],
    compacted: true,
    dropped: older.length,
    summaryChars: summary.length,
  };
}
