import type { Config, ReasoningEffort } from './config.js';

export interface ToolCallPayload {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCallPayload[];
  tool_call_id?: string;
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolInvocation {
  id: string;
  name: string;
  args: Record<string, any>;
}

export interface TokenUsage {
  prompt: number;
  completion: number;
  total: number;
  /** 接口未返回 usage 时用字符估算，避免把估算值当计费口径 */
  estimated?: boolean;
  /** 命中前缀缓存的输入 token（服务商返回才有） */
  cached?: number;
}

export interface ChatResult {
  text: string;
  toolCalls: ToolInvocation[];
  message: ChatMessage;
  usage?: TokenUsage;
}

export interface ChatOptions {
  onDelta?: (text: string) => void;
  signal?: AbortSignal;
  reasoningEffort?: ReasoningEffort;
  onNotice?: (text: string) => void;
}

class FatalLLMError extends Error {}

let llmFetch: typeof fetch = fetch;

export function setLlmFetch(fetchImpl: typeof fetch): void {
  llmFetch = fetchImpl;
}

function abortError(): Error {
  const error = new Error('模型请求已取消');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError');
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) {
    reject(abortError());
    return;
  }
  const onAbort = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    reject(abortError());
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

function parseArgs(raw: string): Record<string, any> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

interface StreamDelta {
  content?: string | null;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    type?: 'function';
    function?: { name?: string; arguments?: string };
  }>;
}

/** 粗略 token 估算：中文按 1.6 字符/token，其它按 4 字符/token（仅用于接口不返回 usage 时的兜底） */
export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  return Math.ceil(cjk / 1.6 + (text.length - cjk) / 4);
}

function usageFromApi(raw: any): TokenUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0);
  const completion = Number(raw.completion_tokens ?? raw.output_tokens ?? 0);
  const total = Number(raw.total_tokens ?? prompt + completion);
  if (!prompt && !completion && !total) return null;
  const cached = Number(raw.prompt_tokens_details?.cached_tokens ?? raw.cached_tokens ?? 0);
  return cached > 0 ? { prompt, completion, total, cached } : { prompt, completion, total };
}

function resultFromMessage(
  content: string | null,
  payloads: ToolCallPayload[] | undefined,
): ChatResult {
  const toolCalls: ToolInvocation[] = (payloads ?? []).map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    args: parseArgs(tc.function.arguments),
  }));
  return {
    text: (content ?? '').trim(),
    toolCalls,
    message: { role: 'assistant', content, tool_calls: payloads },
  };
}

async function parseEventStream(
  res: Response,
  onDelta?: (text: string) => void,
  signal?: AbortSignal,
): Promise<ChatResult> {
  if (!res.body) throw new FatalLLMError('模型流式返回内容为空');
  throwIfAborted(signal);
  const reader = res.body.getReader();
  const onAbort = () => {
    void reader.cancel(abortError()).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  const parts = new Map<number, ToolCallPayload>();
  let buffer = '';
  let dataLines: string[] = [];
  let content = '';
  let receivedChoice = false;
  let usage: TokenUsage | null = null;

  const consumeData = (data: string): void => {
    if (data === '[DONE]') return;
    const chunk = JSON.parse(data) as {
      choices?: Array<{ delta?: StreamDelta; message?: StreamDelta }>;
      usage?: Record<string, unknown>;
    };
    // 部分服务商把 usage 放在最后一个 chunk（choices 为空），必须单独接住
    const seen = usageFromApi(chunk.usage);
    if (seen) usage = seen;
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? choice.message;
      if (!delta) continue;
      receivedChoice = true;
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
        throwIfAborted(signal);
      }
      for (let position = 0; position < (delta.tool_calls?.length ?? 0); position++) {
        const incoming = delta.tool_calls![position];
        const index = incoming.index ?? position;
        const current = parts.get(index) ?? {
          id: '',
          type: 'function' as const,
          function: { name: '', arguments: '' },
        };
        if (incoming.id) current.id += incoming.id;
        if (incoming.function?.name) current.function.name += incoming.function.name;
        if (incoming.function?.arguments) current.function.arguments += incoming.function.arguments;
        parts.set(index, current);
      }
    }
  };

  const consumeLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      if (dataLines.length > 0) {
        consumeData(dataLines.join('\n'));
        dataLines = [];
      }
      return;
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer) consumeLine(buffer);
    consumeLine('');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  throwIfAborted(signal);
  if (!receivedChoice) throw new FatalLLMError('模型返回内容为空');
  const payloads = [...parts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, payload]) => payload);
  return { ...resultFromMessage(content || null, payloads.length > 0 ? payloads : undefined), ...(usage ? { usage } : {}) };
}

function isUnsupportedReasoningEffort(detail: string): boolean {
  return /reasoning[_\s-]*effort/i.test(detail)
    && /unknown|unsupported|unrecognized|unrecognised|not supported|does not support|invalid|不支持|未知|无法识别/i.test(detail);
}

/** 接口没回 usage 时的兜底估算：把请求体里的 messages/tools 与输出文本按字符折算 */
function estimateUsage(body: Record<string, unknown>, output: string): TokenUsage {
  const input = JSON.stringify({ messages: body.messages, tools: body.tools });
  const prompt = estimateTokenCount(input);
  const completion = estimateTokenCount(output);
  return { prompt, completion, total: prompt + completion, estimated: true };
}

/**
 * 调用 OpenAI 兼容的 /chat/completions 接口。
 * 只有网络错误、429、5xx 会重试，4xx 直接抛错（避免无意义等待）。
 */
export async function chat(
  cfg: Config,
  messages: ChatMessage[],
  tools: ToolSchema[] = [],
  model: string = cfg.model,
  opts: ChatOptions = {},
): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: cfg.temperature,
  };
  if (opts.onDelta) {
    body.stream = true;
    // 流式默认不回 usage；显式要求，服务商不支持时会被忽略（不影响其它字段）
    body.stream_options = { include_usage: true };
  }
  const reasoningEffort = opts.reasoningEffort ?? cfg.reasoningEffort;
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let lastError: unknown;
  let attempt = 1;
  let reasoningDowngraded = false;

  while (attempt <= 3) {
    try {
      throwIfAborted(opts.signal);
      const res = await llmFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      });

      if (!res.ok) {
        const detail = (await res.text()).slice(0, 500);
        if (
          res.status === 400
          && body.reasoning_effort !== undefined
          && !reasoningDowngraded
          && isUnsupportedReasoningEffort(detail)
        ) {
          delete body.reasoning_effort;
          reasoningDowngraded = true;
          opts.onNotice?.('当前接口不支持思考强度参数，已按轮次档位运行');
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          lastError = new Error(`HTTP ${res.status}: ${detail}`);
          if (attempt === 3) break;
          await sleep(700 * attempt, opts.signal);
          attempt++;
          continue;
        }
        throw new FatalLLMError(`模型请求失败 HTTP ${res.status}: ${detail}`);
      }

      if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        const streamed = await parseEventStream(res, opts.onDelta, opts.signal);
        return streamed.usage ? streamed : { ...streamed, usage: estimateUsage(body, streamed.text) };
      }

      const json = (await res.json()) as {
        choices?: Array<{
          message?: { content?: string | null; tool_calls?: ToolCallPayload[] };
        }>;
        usage?: Record<string, unknown>;
      };
      const msg = json.choices?.[0]?.message;
      if (!msg) throw new FatalLLMError('模型返回内容为空');
      if (msg.content && opts.onDelta) opts.onDelta(msg.content);
      const parsed = resultFromMessage(msg.content ?? null, msg.tool_calls);
      const realUsage = usageFromApi(json.usage);
      return { ...parsed, usage: realUsage ?? estimateUsage(body, parsed.text) };
    } catch (err) {
      if (isAbort(err, opts.signal)) throw abortError();
      if (err instanceof FatalLLMError) throw err;
      lastError = err;
      if (attempt === 3) break;
      await sleep(700 * attempt, opts.signal);
      attempt++;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
