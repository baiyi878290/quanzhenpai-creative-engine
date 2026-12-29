import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { runAgent, type AgentEvent } from '../src/agent/agent.js';
import type { Config } from '../src/config.js';
import { chat, setLlmFetch, type ChatMessage, type ToolSchema } from '../src/llm.js';
import { Approval } from '../src/safety.js';
import type { AgentTool, ToolContext } from '../src/tools/types.js';
import type { IO } from '../src/tui.js';

const baseConfig: Config = {
  apiKey: 'test-key',
  baseUrl: 'http://model.test/v1',
  model: 'test-model',
  workspace: process.cwd(),
  maxTurns: 4,
  concurrency: 1,
  approval: 'auto',
  maxOutput: 8000,
  temperature: 0.2,
  verifyCommand: null,
  repairRounds: 2,
};

const messages: ChatMessage[] = [{ role: 'user', content: '你好' }];

function config(overrides: Partial<Config> = {}): Config {
  return { ...baseConfig, ...overrides };
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): void {
  setLlmFetch(handler as typeof fetch);
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completion(content: string, toolCalls?: unknown[]): Response {
  return jsonResponse({
    choices: [{ message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }],
  });
}

function sse(parts: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function event(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

const done = 'data: [DONE]\n\n';

function schema(name: string): ToolSchema {
  return {
    type: 'function',
    function: { name, description: name, parameters: { type: 'object', properties: {} } },
  };
}

function io(): IO {
  return { isTTY: false, ask: async () => '', print: () => {}, close: () => {} };
}

function context(root = process.cwd()): ToolContext {
  return { root, approval: new Approval('auto', async () => 'y'), readOnly: false, maxOutput: 8000 };
}

afterEach(() => setLlmFetch(fetch));

test('chat 合并 SSE 文本 delta，并保留原始前四参数调用方式', async () => {
  let requestBody: Record<string, unknown> | undefined;
  const first = event({ content: '你好' });
  mockFetch(async (_url, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sse([first.slice(0, 19), first.slice(19) + event({ content: '，世界' }), done]);
  });

  const deltas: string[] = [];
  const result = await chat(config(), messages, [], 'test-model', {
    onDelta: (text) => deltas.push(text),
  });

  assert.equal(requestBody?.stream, true);
  assert.deepEqual(deltas, ['你好', '，世界']);
  assert.equal(result.text, '你好，世界');
  assert.equal(result.message.content, '你好，世界');
  assert.deepEqual(result.toolCalls, []);
});

test('chat 按 index 合并跨 SSE 分片的 tool_calls', async () => {
  mockFetch(async () =>
    sse([
      event({
        tool_calls: [
          { index: 0, id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"pa' } },
        ],
      }),
      event({ tool_calls: [{ index: 0, function: { arguments: 'th":"src"}' } }] }),
      done,
    ]),
  );

  const result = await chat(config(), messages, [schema('read_file')], 'test-model', { onDelta: () => {} });

  assert.deepEqual(result.toolCalls, [{ id: 'call-1', name: 'read_file', args: { path: 'src' } }]);
  assert.equal(result.message.tool_calls?.[0].function.arguments, '{"path":"src"}');
});

test('chat 保留网络错误重试，成功后可解析非流式 JSON', async () => {
  let calls = 0;
  mockFetch(async () => {
    calls++;
    if (calls === 1) throw new Error('temporary network failure');
    return completion('恢复成功');
  });

  const result = await chat(config(), messages);

  assert.equal(calls, 2);
  assert.equal(result.text, '恢复成功');
});

test('chat abort 时不重试', async () => {
  const controller = new AbortController();
  let calls = 0;
  mockFetch(async (_url, init) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    });
  });

  const pending = chat(config(), messages, [], 'test-model', { signal: controller.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();

  await assert.rejects(pending, (error: Error) => error.name === 'AbortError');
  assert.equal(calls, 1);
});

test('chat 在 SSE 读取中 abort 时取消 reader', { timeout: 500 }, async () => {
  const controller = new AbortController();
  let readerCancelled = false;
  mockFetch(async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(encoder.encode(event({ content: '第一个 token' })));
        },
        cancel() {
          readerCancelled = true;
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  });

  const pending = chat(config(), messages, [], 'test-model', {
    signal: controller.signal,
    onDelta: () => controller.abort(),
  });

  await assert.rejects(pending, (error: Error) => error.name === 'AbortError');
  assert.equal(readerCancelled, true);
});

test('reasoning_effort 不受支持时仅移除参数重试一次并通知', async () => {
  const bodies: Record<string, unknown>[] = [];
  const notices: string[] = [];
  mockFetch(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (bodies.length === 1) {
      return jsonResponse({ error: { message: "Unsupported parameter: 'reasoning_effort'" } }, 400);
    }
    return completion('降级成功');
  });

  const result = await chat(config(), messages, [], 'test-model', {
    reasoningEffort: 'high',
    onNotice: (text) => notices.push(text),
  });

  assert.equal(result.text, '降级成功');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal('reasoning_effort' in bodies[1], false);
  assert.deepEqual(notices, ['当前接口不支持思考强度参数，已按轮次档位运行']);
});

test('其它 400 即使带 reasoning_effort 也不重试', async () => {
  let calls = 0;
  mockFetch(async () => {
    calls++;
    return jsonResponse({ error: { message: 'messages are invalid' } }, 400);
  });

  await assert.rejects(
    chat(config(), messages, [], 'test-model', { reasoningEffort: 'high' }),
    /HTTP 400/,
  );
  assert.equal(calls, 1);
});

test('runAgent 插入历史并发出 delta、notice 和工具结构化事件', async () => {
  const bodies: Array<{ messages: ChatMessage[]; reasoning_effort?: string }> = [];
  mockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: ChatMessage[]; reasoning_effort?: string };
    bodies.push(body);
    if (bodies.length === 1) {
      return jsonResponse({ error: { message: 'Unknown parameter reasoning_effort' } }, 400);
    }
    if (bodies.length === 2) {
      return sse([
        event({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"value":"a"}' } }] }),
        done,
      ]);
    }
    return sse([event({ content: '完成' }), done]);
  });

  const events: AgentEvent[] = [];
  let toolSignal: AbortSignal | undefined;
  const controller = new AbortController();
  const tool: AgentTool = {
    schema: schema('lookup'),
    run: async (args, ctx) => {
      toolSignal = ctx.signal;
      return `result:${args.value}`;
    },
  };
  const history: ChatMessage[] = [
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: '旧回答' },
  ];

  const result = await runAgent({
    cfg: config({ reasoningEffort: 'low' }),
    io: io(),
    ctx: context(),
    tools: [tool],
    role: '测试助手',
    task: '当前任务',
    repoMap: '',
    verify: null,
    history,
    signal: controller.signal,
    onEvent: (item) => events.push(item),
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, '完成');
  assert.equal(toolSignal, controller.signal);
  assert.deepEqual(bodies[2].messages.slice(1, 4), [
    history[0],
    history[1],
    { role: 'user', content: '当前任务' },
  ]);
  assert.equal(bodies[0].reasoning_effort, 'low');
  assert.equal('reasoning_effort' in bodies[1], false);
  assert.ok(events.some((item) => item.type === 'delta' && item.text === '完成'));
  assert.ok(events.some((item) => item.type === 'notice' && item.level === 'warning'));

  const started = events.find((item) => item.type === 'tool.started');
  assert.ok(started?.type === 'tool.started');
  assert.equal(started.callId, 'call-1');
  assert.equal(started.name, 'lookup');
  assert.deepEqual(started.args, { value: 'a' });
  assert.ok(started.at);

  const finished = events.find((item) => item.type === 'tool.finished');
  assert.ok(finished?.type === 'tool.finished');
  assert.equal(finished.callId, 'call-1');
  assert.equal(finished.ok, true);
  assert.equal(finished.output, 'result:a');
  assert.equal(typeof finished.durationMs, 'number');
  assert.ok(finished.at);
});

test('runAgent 在当前工具返回后取消，不启动后续工具', async () => {
  mockFetch(async () =>
    sse([
      event({
        tool_calls: [
          { index: 0, id: 'call-1', type: 'function', function: { name: 'first', arguments: '{}' } },
          { index: 1, id: 'call-2', type: 'function', function: { name: 'second', arguments: '{}' } },
        ],
      }),
      done,
    ]),
  );

  const controller = new AbortController();
  let releaseFirst!: () => void;
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  const firstCanFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const calls: string[] = [];
  const tools: AgentTool[] = ['first', 'second'].map((name) => ({
    schema: schema(name),
    run: async () => {
      calls.push(name);
      if (name === 'first') {
        markFirstStarted();
        await firstCanFinish;
      }
      return `${name}:done`;
    },
  }));
  const events: AgentEvent[] = [];

  const pending = runAgent({
    cfg: config(),
    io: io(),
    ctx: context(),
    tools,
    role: '测试助手',
    task: '执行两个工具',
    repoMap: '',
    verify: null,
    signal: controller.signal,
    onEvent: (item) => events.push(item),
  });
  await firstStarted;
  controller.abort();
  releaseFirst();
  const result = await pending;

  assert.equal(result.cancelled, true);
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ['first']);
  assert.equal(events.filter((item) => item.type === 'tool.started').length, 1);
  assert.equal(events.filter((item) => item.type === 'tool.finished').length, 1);
});
