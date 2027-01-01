/**
 * 行内补全
 *
 * 两条路径，按能力的真实情况自动选，不假装：
 * 1. FIM（fill-in-the-middle）：直接打 `POST {baseUrl}/completions`，把光标前后分别当 prompt/suffix；
 * 2. 上下文补全：模型不支持 FIM 时，改用 chat 接口，让它只输出「该插入的那段代码」。
 *
 * 探测结果会被调用方持久化（FimState），下次直接走已确认可用的路径，不再白打一次 404。
 * 所有返回文本都要过 sanitizeCompletion：模型爱输出围栏、爱把光标前的最后一行再抄一遍，
 * 不清洗就会把重复代码插进用户文件里。
 */
import type { Config } from '../config.js';
import { chat, type ChatMessage } from '../llm.js';

export interface FimState {
  /** null 表示还没探测过 */
  supported: boolean | null;
  checkedAt: string;
  reason: string;
}

export interface CompleterLlm {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
}

export interface CompleteInput {
  relPath: string;
  prefix: string;
  suffix: string;
}

export interface CompleteOutcome {
  ok: boolean;
  /** 清洗后的待插入文本；ok=false 时为空串 */
  text: string;
  mode: 'fim' | 'chat';
  /** 给界面看的说明（降级原因、无补全等），正常直出时为 null */
  note: string | null;
  durationMs: number;
  probe: FimState;
  error?: string;
}

export interface CompleterOptions {
  llm: CompleterLlm;
  probe?: FimState | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

let completeFetch: typeof fetch = fetch;

/** 门禁可注入假 fetch，避免测试联网 */
export function setCompleteFetch(impl: typeof fetch): void {
  completeFetch = impl;
}

export const NO_PROBE: FimState = { supported: null, checkedAt: '', reason: '尚未探测' };

const FIM_UNSUPPORTED_STATUS = new Set([400, 404, 405, 422, 501]);
const MAX_COMPLETION = 1200;

function systemPromptFor(): string {
  return [
    '你是行内代码补全引擎，只输出「应该插入到光标处」的那段代码。',
    '要求：不要解释、不要重复光标前已有的内容、不要输出 Markdown 围栏；',
    '如果不需要任何补全，输出空字符串。',
  ].join(' ');
}

/** 降级路径的提示词：把光标前后显式标出来，模型才知道从哪里接 */
export function buildChatPrompt(input: CompleteInput): string {
  const prefixTail = input.prefix.slice(-2000);
  const suffixHead = input.suffix.slice(0, 800);
  return [
    `文件：${input.relPath}`,
    '光标前的代码：',
    '```',
    prefixTail,
    '```',
    '光标后的代码：',
    '```',
    suffixHead,
    '```',
    '请只输出要插入在两者之间的代码，不要重复已有的行。',
  ].join('\n');
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[\w+-]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed);
  if (fenced) return fenced[1];
  if (trimmed.startsWith('```') || trimmed.endsWith('```')) {
    return trimmed.replace(/^```[\w+-]*\r?\n?/, '').replace(/\r?\n?```$/, '');
  }
  // 没有围栏时必须保留原有缩进，否则插进文件里的代码会丢缩进
  return text.replace(/\r\n/g, '\n');
}

/**
 * 清洗补全文本。三件事：去围栏与特殊标记、去和光标前后重复的行、去掉纯空白结果。
 */
export function sanitizeCompletion(raw: string, input: CompleteInput): string {
  let text = String(raw ?? '');
  if (!text.trim()) return '';
  text = text.replace(/<\|[^|]*\|>/g, '');
  text = stripFences(text);

  const prefixLines = input.prefix.split(/\r?\n/);
  const lastPrefixLine = (prefixLines[prefixLines.length - 1] ?? '').trim();
  if (lastPrefixLine.length >= 4) {
    const lines = text.split(/\r?\n/);
    if ((lines[0] ?? '').trim() === lastPrefixLine) {
      lines.shift();
      text = lines.join('\n');
    }
  }

  // 光标后的内容被模型又输出了一遍：按「后缀块」整体比对，从最长的匹配开始剥
  const suffixLines = input.suffix.split(/\r?\n/);
  const suffixBlock = suffixLines.map((line) => line.trim()).filter(Boolean).slice(0, 3);
  if (suffixBlock.length) {
    const lines = text.split(/\r?\n/);
    for (let take = Math.min(3, suffixBlock.length); take >= 1; take--) {
      const tail = lines.slice(-take);
      if (tail.length < take) continue;
      const same = tail.every((line, i) => line.trim() === suffixBlock[i]);
      // 单字符的行（例如一个 `}`）不足以证明重复，避免把正常代码剥掉
      if (same && tail.some((line) => line.trim().length >= 4)) {
        text = lines.slice(0, lines.length - take).join('\n');
        break;
      }
    }
  }

  text = text.replace(/[ \t]+$/gm, '');
  if (!text.trim()) return '';
  return text.length > MAX_COMPLETION ? text.slice(0, MAX_COMPLETION) : text;
}

/**
 * 降级路径专用：chat 接口回来的文本首行缩进经常被服务端 trim 掉，
 * 这里按光标所在行的缩进补回去，否则插进文件里的代码会贴边。
 */
export function alignIndent(text: string, prefix: string): string {
  if (!text) return text;
  const lineStart = prefix.lastIndexOf('\n') + 1;
  const currentLine = prefix.slice(lineStart);
  const indent = /^[ \t]*/.exec(currentLine)?.[0] ?? '';
  if (!indent) return text;
  const lines = text.split('\n');
  if (!lines[0] || /^[ \t]/.test(lines[0])) return text;
  lines[0] = indent + lines[0];
  return lines.join('\n');
}

function toConfig(llm: CompleterLlm): Config {
  return {
    apiKey: llm.apiKey,
    baseUrl: llm.baseUrl,
    model: llm.model,
    workspace: '',
    maxTurns: 1,
    concurrency: 1,
    approval: 'auto',
    maxOutput: 512,
    temperature: 0.1,
    verifyCommand: null,
    repairRounds: 0,
  };
}

export class Completer {
  constructor(private readonly opts: CompleterOptions) {}

  private probe(): FimState {
    return this.opts.probe ?? NO_PROBE;
  }

  private signal(): AbortSignal | undefined {
    const timeout = this.opts.timeoutMs ?? 20000;
    const timer = AbortSignal.timeout(timeout);
    if (!this.opts.signal) return timer;
    return AbortSignal.any([this.opts.signal, timer]);
  }

  async run(input: CompleteInput): Promise<CompleteOutcome> {
    const startedAt = Date.now();
    const probe = this.probe();

    if (probe.supported === false) {
      return this.viaChat(input, startedAt, probe, `当前模型不支持 FIM（${probe.reason}），已降级为上下文补全`);
    }

    try {
      const text = await this.viaFim(input);
      return {
        ok: Boolean(text),
        text,
        mode: 'fim',
        note: text ? null : '模型没有给出补全内容',
        durationMs: Date.now() - startedAt,
        probe: { supported: true, checkedAt: new Date().toISOString(), reason: 'FIM 可用' },
      };
    } catch (err) {
      const error = err as Error & { status?: number };
      const status = error.status ?? 0;
      if (status && FIM_UNSUPPORTED_STATUS.has(status)) {
        return this.viaChat(
          input,
          startedAt,
          { supported: false, checkedAt: new Date().toISOString(), reason: `HTTP ${status}` },
          `当前模型不支持 FIM（HTTP ${status}），已降级为上下文补全`,
        );
      }
      return {
        ok: false,
        text: '',
        mode: 'fim',
        note: null,
        durationMs: Date.now() - startedAt,
        probe,
        error: error.message || '补全请求失败',
      };
    }
  }

  private async viaFim(input: CompleteInput): Promise<string> {
    const { llm } = this.opts;
    const url = `${llm.baseUrl.replace(/\/+$/, '')}/completions`;
    const res = await completeFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llm.apiKey}` },
      body: JSON.stringify({
        model: llm.model,
        prompt: input.prefix.slice(-4000),
        suffix: input.suffix.slice(0, 2000),
        max_tokens: 160,
        temperature: 0.1,
        stream: false,
      }),
      signal: this.signal(),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const error = new Error(`HTTP ${res.status}${body ? ` ${body.slice(0, 120)}` : ''}`) as Error & { status?: number };
      error.status = res.status;
      throw error;
    }

    const data = (await res.json()) as { choices?: Array<{ text?: string }> };
    const raw = data.choices?.[0]?.text ?? '';
    return sanitizeCompletion(raw, input);
  }

  private async viaChat(input: CompleteInput, startedAt: number, probe: FimState, note: string): Promise<CompleteOutcome> {
    const { llm } = this.opts;
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPromptFor() },
      { role: 'user', content: buildChatPrompt(input) },
    ];
    try {
      const result = await chat(toConfig(llm), messages, [], llm.model, { signal: this.signal() });
      const text = alignIndent(sanitizeCompletion(result.text ?? '', input), input.prefix);
      return {
        ok: Boolean(text),
        text,
        mode: 'chat',
        note: text ? note : `${note}；模型没有给出补全内容`,
        durationMs: Date.now() - startedAt,
        probe,
      };
    } catch (err) {
      return {
        ok: false,
        text: '',
        mode: 'chat',
        note,
        durationMs: Date.now() - startedAt,
        probe,
        error: (err as Error).message || '补全请求失败',
      };
    }
  }
}
