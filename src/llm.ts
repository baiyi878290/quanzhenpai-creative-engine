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

export interface ChatResult {
  text: string;
  toolCalls: ToolInvocation[];
  message: ChatMessage;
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

  const consumeData = (data: string): void => {
    if (data === '[DONE]') return;
    const chunk = JSON.parse(data) as {
      choices?: Array<{ delta?: StreamDelta; message?: StreamDelta }>;
    };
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
  return resultFromMessage(content || null, payloads.length > 0 ? payloads : undefined);
}

function isUnsupportedReasoningEffort(detail: string): boolean {
  return /reasoning[_\s-]*effort/i.test(detail)
    && /unknown|unsupported|unrecognized|unrecognised|not supported|does not support|invalid|不支持|未知|无法识别/i.test(detail);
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
  if (opts.onDelta) body.stream = true;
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
        return await parseEventStream(res, opts.onDelta, opts.signal);
      }

      const json = (await res.json()) as {
        choices?: Array<{
          message?: { content?: string | null; tool_calls?: ToolCallPayload[] };
        }>;
      };
      const msg = json.choices?.[0]?.message;
      if (!msg) throw new FatalLLMError('模型返回内容为空');
      if (msg.content && opts.onDelta) opts.onDelta(msg.content);
      return resultFromMessage(msg.content ?? null, msg.tool_calls);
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
