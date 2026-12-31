import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setLlmFetch } from '../src/llm.js';
import { AssistantRuntime, type AssistantRuntimeDeps } from '../src/desktop/assistant/runtime.js';
import { AssistantStore } from '../src/desktop/assistant/store.js';
import type { ActionBus, ActionHost } from '../src/desktop/actions.js';
import type { HermesRuntime } from '../src/desktop/hermes.js';
import type { SkillLibrary } from '../src/desktop/skills.js';
import type { CommandPolicy } from '../src/desktop/commandPolicy.js';
import type { Config } from '../src/config.js';
import { integrationAgentTools, pluginStatuses } from '../src/desktop/assistant/plugins.js';

const originalFetch = globalThis.fetch;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stream(parts: string[]): Response {
  const body = `${parts.map((text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeHarness(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-assistant-runtime-'));
  t.after(() => {
    setLlmFetch(originalFetch);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new AssistantStore(root);
  const session = store.create({ projectId: 'project-a' });
  const published: Record<string, unknown>[] = [];
  const config: Config = {
    apiKey: 'test-key', baseUrl: 'http://model.test/v1', model: 'test-model', workspace: root,
    maxTurns: 5, concurrency: 1, approval: 'ask', maxOutput: 4000, temperature: 0.2,
    verifyCommand: null, repairRounds: 0,
  };
  const deps: AssistantRuntimeDeps = {
    store,
    bus: { run: async () => ({ ok: true, summary: '工作台动作完成' }) } as unknown as ActionBus,
    hermes: { parse: () => null } as unknown as HermesRuntime,
    projectsRoot: path.join(root, 'projects'),
    config: () => ({ ...config }),
    pack: () => null,
    skills: () => ({ list: () => [], enabledText: () => '' }) as unknown as SkillLibrary,
    nativeTools: () => [],
    mcpTools: () => [],
    actionHost: () => ({}) as ActionHost,
    commandPolicy: { automation: () => false } as unknown as CommandPolicy,
    applyPermission: () => {},
    integrations: () => [],
    mcpServers: () => [],
    pluginStatuses: () => [],
    runIntegration: async () => ({ ok: true }),
    ask: async () => 'y',
    onRun: (payload) => published.push(payload),
    onChanged: () => {},
  };
  const runtime = new AssistantRuntime(deps);
  return { root, store, session, deps, runtime, published };
}

async function waitMessage(store: AssistantStore, sessionId: string, messageId: string) {
  for (let i = 0; i < 100; i += 1) {
    const message = store.get(sessionId)?.messages.find((item) => item.id === messageId);
    if (message && message.status !== 'running') return message;
    await sleep(20);
  }
  throw new Error('助手消息未在2秒内结束');
}

test('普通问答产生真实delta事件、持久消息和本地指标', async (t) => {
  const { store, session, runtime, published } = makeHarness(t);
  setLlmFetch(async () => stream(['蓝', '鲸']));
  const started = runtime.send({ sessionId: session.id, text: '回答两个字', model: 'auto' });
  assert.equal(started.ok, true);
  const message = await waitMessage(store, session.id, started.messageId!);
  assert.equal(message.status, 'done');
  assert.equal(message.content, '蓝鲸');
  assert.ok(published.filter((item) => item.type === 'message.delta').length >= 2);
  assert.equal(published.at(-1)?.type, 'run.finished');
  const metrics = fs.readFileSync(path.join(store.root, 'assistant', 'metrics.jsonl'), 'utf8').trim();
  assert.match(metrics, /"status":"done"/);
});

test('多轮请求携带持久历史且项目上下文写入本轮引用文件', async (t) => {
  const { store, session, runtime } = makeHarness(t);
  const bodies: string[] = [];
  setLlmFetch(async (_url, init) => {
    bodies.push(String(init?.body));
    return stream(['已记住蓝鲸']);
  });
  const first = runtime.send({ sessionId: session.id, text: '记住代号蓝鲸' });
  await waitMessage(store, session.id, first.messageId!);
  const second = runtime.send({ sessionId: session.id, text: '代号是什么？', attachments: [{ id: 'n1', kind: 'node', name: '第2镜', nodeId: 'shot-2' }] });
  await waitMessage(store, session.id, second.messageId!);
  assert.equal(bodies.length, 2);
  assert.match(bodies[1], /记住代号蓝鲸/);
  assert.match(bodies[1], /已记住蓝鲸/);
  assert.match(bodies[1], /shot-2/);
  // 引用清单放在 .trae 下（点目录不进仓库地图，否则每轮新增文件都会让地图指纹变化）
  const context = fs.readdirSync(path.join(store.root, 'projects', 'project-a', '.trae')).find((name) => name.startsWith('assistant-context-'));
  assert.ok(context);
});

test('有效Hermes命令直接执行并产生同一执行事件，不调用模型', async (t) => {
  const { store, session, deps, runtime } = makeHarness(t);
  let modelCalled = false;
  setLlmFetch(async () => { modelCalled = true; return stream(['不应调用']); });
  deps.hermes = {
    parse: () => ({ action: 'timeline.addTransition', args: { shot: 2, type: 'dissolve' }, name: '添加转场' }),
    dispatch: async () => ({
      ok: true, action: 'timeline.addTransition', args: { shot: 2 }, ms: 3,
      result: { ok: true, summary: '已给第2镜加叠化' },
    }),
  } as unknown as HermesRuntime;
  const started = runtime.send({ sessionId: session.id, text: '给第2镜加叠化' });
  const message = await waitMessage(store, session.id, started.messageId!);
  assert.equal(message.content, '已给第2镜加叠化');
  assert.equal(message.events[0]?.type, 'tool.started');
  assert.equal(message.events[1]?.type, 'tool.finished');
  assert.equal(modelCalled, false);
});

test('流式运行可取消且状态持久化为cancelled', async (t) => {
  const { store, session, runtime } = makeHarness(t);
  setLlmFetch(async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  }));
  const started = runtime.send({ sessionId: session.id, text: '持续输出' });
  await sleep(30);
  assert.equal(runtime.cancel(session.id).ok, true);
  const message = await waitMessage(store, session.id, started.messageId!);
  assert.equal(message.status, 'cancelled');
  assert.equal(runtime.status(session.id).running, false);
});

test('上下文超过预算后生成摘要并仅保留配置的最近消息', async (t) => {
  const { store, session, runtime } = makeHarness(t);
  store.saveSettings({ contextBudget: 20, compactThreshold: 0.8, recentMessages: 2 });
  store.appendMessage(session.id, { role: 'user', content: '旧问题一：需要被压缩的长文本长文本长文本' });
  store.appendMessage(session.id, { role: 'assistant', content: '旧回答一：长文本长文本长文本' });
  store.appendMessage(session.id, { role: 'user', content: '最近问题二' });
  let requestBody = '';
  setLlmFetch(async (_url, init) => { requestBody = String(init?.body); return stream(['完成']); });
  const started = runtime.send({ sessionId: session.id, text: '最新问题三' });
  await waitMessage(store, session.id, started.messageId!);
  assert.ok(store.get(session.id)?.summary.includes('旧问题一'));
  assert.match(requestBody, /历史对话摘要/);
  assert.match(requestBody, /最近问题二/);
});

test('插件状态区分MCP就绪、集成配置和未配置ComfyUI', () => {
  const statuses = pluginStatuses({
    // 集成条目必须填了 URL 才算就绪，占位条目不注入工具
    integrations: [{ id: 'github', type: 'http', url: 'https://api.github.com' }],
    mcpServers: [{ id: 'mcp-blender', name: 'computer-blender', status: 'ready' }],
    comfyUrl: '',
  });
  assert.equal(statuses.find((item) => item.id === 'computer-blender')?.state, 'ready');
  assert.equal(statuses.find((item) => item.id === 'github')?.state, 'ready');
  assert.equal(statuses.find((item) => item.id === 'notion')?.state, 'needs-setup');
  assert.equal(statuses.find((item) => item.id === 'comfyui')?.state, 'needs-setup');
});

test('只有被选择且已配置的集成才注入插件工具并真实调用', async () => {
  const statuses = pluginStatuses({
    integrations: [{ id: 'github', type: 'http', url: 'https://api.github.com' }, { id: 'notion', type: 'http' }],
    mcpServers: [],
  });
  const calls: string[] = [];
  const tools = integrationAgentTools(['github'], statuses, async (id, payload) => {
    calls.push(`${id}:${payload}`);
    return { ok: true, output: '仓库列表' };
  });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].schema.function.name, 'integration_github');
  const output = await tools[0].run({ payload: '列出仓库' }, {} as never);
  assert.match(output, /仓库列表/);
  assert.deepEqual(calls, ['github:列出仓库']);
});
