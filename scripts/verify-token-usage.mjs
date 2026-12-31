/**
 * token 采集与省 token 改造的端到端验证（Node 层，不启 Electron）。
 * 覆盖：真实 usage（含前缀缓存命中）/ 无 usage 的估算兜底 / 工具输出外置 /
 *      系统提示词稳定前缀 / repoMap 缓存 / 运行时 metrics 与真实 contextPercent。
 * 用 tsx 运行：npm run verify:tokens
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setLlmFetch, estimateTokenCount } from '../src/llm.ts';
import { runAgent } from '../src/agent/agent.ts';
import { buildRepoMap } from '../src/context/repoMap.ts';
import { toolsFor } from '../src/tools/index.ts';
import { box3dTool } from '../src/tools/box3d.ts';
import { STUDIO_ACTION_LABELS } from '../src/tools/studio.ts';
import { Approval } from '../src/safety.ts';
import { AssistantStore } from '../src/desktop/assistant/store.ts';
import { AssistantRuntime } from '../src/desktop/assistant/runtime.ts';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SSE_HEAD = { 'content-type': 'text/event-stream' };
function sse(lines) {
  return new Response(`${lines.map((line) => `data: ${line}`).join('\n\n')}\n\ndata: [DONE]\n\n`, { status: 200, headers: SSE_HEAD });
}
function textStream(text) {
  return sse([JSON.stringify({ choices: [{ delta: { content: text } }] })]);
}
/** 最后一个 chunk 带 usage（OpenAI stream_options.include_usage 的标准形态） */
function textStreamWithUsage(text, usage) {
  return sse([
    JSON.stringify({ choices: [{ delta: { content: text } }] }),
    JSON.stringify({ choices: [], usage }),
  ]);
}
function toolCallStream(id, name, args) {
  return sse([
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] } }] }),
    JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
  ]);
}

/** 按顺序消费的 mock 接口，同时记录每次请求体 */
function mockLlm(responses) {
  const requests = [];
  setLlmFetch(async (url, init) => {
    requests.push(JSON.parse(String(init?.body ?? '{}')));
    const next = responses.shift();
    if (!next) throw new Error(`mock 接口收到了预期之外的请求：${url}`);
    return typeof next === 'function' ? next() : next;
  });
  return requests;
}

const cfgOf = (root, extra = {}) => ({
  apiKey: 'test-key',
  baseUrl: 'http://mock.test/v1',
  model: 'test-model',
  workspace: root,
  maxTurns: 4,
  concurrency: 1,
  approval: 'auto',
  maxOutput: 20000,
  temperature: 0.2,
  verifyCommand: null,
  repairRounds: 0,
  ...extra,
});

const io = { isTTY: false, print: () => {}, ask: async () => 'y', close: () => {} };

function bigTool(size) {
  return {
    schema: {
      type: 'function',
      function: { name: 'big_output', description: '返回一大段文本，用来验证工具输出外置', parameters: { type: 'object', properties: {} } },
    },
    risk: () => null,
    run: async () => 'A'.repeat(size),
  };
}

async function section(name) {
  console.log(`\n=== ${name} ===`);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-token-verify-'));
let measured = {};

try {
  // ---------- 1. 真实 usage（带前缀缓存） ----------
  await section('1. 接口返回真实 usage');
  mockLlm([
    () => textStreamWithUsage('好', {
      prompt_tokens: 1234,
      completion_tokens: 56,
      total_tokens: 1290,
      prompt_tokens_details: { cached_tokens: 1024 },
    }),
  ]);
  {
    const { chat } = await import('../src/llm.ts');
    const result = await chat(cfgOf(tmpRoot), [{ role: 'user', content: '只回一个字' }], [], 'test-model', { onDelta: () => {} });
    check('流式 usage 被采集', result.usage?.prompt === 1234 && result.usage?.completion === 56 && result.usage?.total === 1290, JSON.stringify(result.usage));
    check('前缀缓存命中数被采集', result.usage?.cached === 1024, `cached=${result.usage?.cached}`);
    check('真实 usage 不标记为估算', !result.usage?.estimated);
  }

  // ---------- 2. 接口不回 usage 时的估算兜底 ----------
  await section('2. 无 usage 时按字符估算兜底');
  mockLlm([() => textStream('这是估算兜底')]);
  {
    const { chat } = await import('../src/llm.ts');
    const result = await chat(cfgOf(tmpRoot), [{ role: 'user', content: '请回答中文内容' }], [], 'test-model', { onDelta: () => {} });
    const usage = result.usage ?? {};
    check('流式缺 usage 时仍在累加用量', usage.total > 0, JSON.stringify(usage));
    check('估算值被明确标记 estimated', usage.estimated === true);
    check('估算口径为 prompt+completion', usage.prompt > 0 && usage.completion > 0 && usage.total === usage.prompt + usage.completion);
  }

  // ---------- 3. 非流式 usage ----------
  await section('3. 非流式响应 usage');
  mockLlm([
    () => new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '好的' } }],
      usage: { prompt_tokens: 777, completion_tokens: 7, total_tokens: 784 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  ]);
  {
    const { chat } = await import('../src/llm.ts');
    const result = await chat(cfgOf(tmpRoot), [{ role: 'user', content: '非流式' }], [], 'test-model', {});
    check('非流式 usage 被采集', result.usage?.total === 784 && !result.usage?.estimated, JSON.stringify(result.usage));
  }

  // ---------- 4. 工具输出外置 + 用量累加 + 稳定前缀 ----------
  await section('4. Agent 工具输出外置与用量累加');
  const projectRoot = path.resolve(import.meta.dirname, '..');
  const workRoot = path.join(tmpRoot, 'work');
  fs.mkdirSync(path.join(workRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workRoot, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(workRoot, 'README.md'), '# demo\n', 'utf8');

  // 用真实产线工具集（app + box3d）+ 一个会吐大输出的测试工具，保证测到的前缀长度有代表性
  const realTools = [...toolsFor(null, { app: true }), box3dTool, bigTool(8000)];
  const projectRepoMap = buildRepoMap(projectRoot);
  const requests = mockLlm([
    () => toolCallStream('call-1', 'big_output', '{}'),
    () => textStreamWithUsage('已完成', { prompt_tokens: 900, completion_tokens: 10, total_tokens: 910 }),
  ]);
  const usages = [];
  const agentResult = await runAgent({
    cfg: cfgOf(workRoot),
    io,
    ctx: { root: workRoot, approval: new Approval('auto'), readOnly: false, maxOutput: 20000 },
    tools: realTools,
    role: '测试助理',
    task: '调用 big_output 然后把结论告诉我',
    repoMap: projectRepoMap,
    verify: null,
    onUsage: (usage) => usages.push(usage),
  });

  const toolMessage = (requests[1]?.messages ?? []).find((message) => message.role === 'tool');
  const toolContent = String(toolMessage?.content ?? '');
  check('工具大输出被外置（不整段进上下文）', toolContent.startsWith('【输出已外置】'), toolContent.slice(0, 40));
  check('外置后仍保留头部线索', toolContent.includes('A'.repeat(50)));
  const externalized = toolContent.match(/\.trae\/tool-output\/([\w.-]+\.txt)/);
  const externalPath = externalized ? path.join(workRoot, '.trae', 'tool-output', externalized[1]) : '';
  check('外置文件真实落盘且内容完整', Boolean(externalPath) && fs.existsSync(externalPath) && fs.statSync(externalPath).size === 8000, externalPath);
  check('外置后单轮上下文显著变小', toolContent.length < 1600, `${toolContent.length} 字符`);

  check('onUsage 每回合都已回调', usages.length === 2, `回合数=${usages.length}`);
  // 第 1 回合 mock 未给 usage（走估算），第 2 回合是真实值，累加后应等于两者之和
  const turn1Prompt = estimateTokenCount(JSON.stringify({ messages: requests[0]?.messages, tools: requests[0]?.tools }));
  const expectPrompt = turn1Prompt + 900;
  const expectTotal = expectPrompt + 10;
  check(
    'Agent 汇总 usage 为各回合之和',
    agentResult.usage?.prompt === expectPrompt && agentResult.usage?.completion === 10 && agentResult.usage?.total === expectTotal,
    JSON.stringify(agentResult.usage),
  );
  check('个别回合缺失 usage 时整体标记为估算', agentResult.usage?.estimated === true);

  const firstPrompt = String(requests[0]?.messages?.[0]?.content ?? '');
  const secondPrompt = String(requests[1]?.messages?.[0]?.content ?? '');
  const mark = '—— 本次会话 ——';
  const staticPrefix = firstPrompt.split(mark)[0];
  check('系统提示词存在稳定前缀分界', firstPrompt.includes(mark) && staticPrefix.length > 500, `${staticPrefix.length} 字符`);
  check('静态前缀不含工作区路径等动态内容', !staticPrefix.includes(workRoot) && !staticPrefix.includes('README.md'));
  check('动态内容（角色/根目录/仓库地图）位于末尾', firstPrompt.split(mark)[1]?.includes(workRoot) && firstPrompt.trimEnd().endsWith(projectRepoMap.trimEnd()));
  check('逐轮系统提示词前缀保持一致', staticPrefix === secondPrompt.split(mark)[0]);

  const prefixTokens = estimateTokenCount(staticPrefix);
  const promptTokens = estimateTokenCount(firstPrompt);
  const toolSchemaTokens = estimateTokenCount(JSON.stringify(realTools.map((tool) => tool.schema)));
  measured = { prefixTokens, promptTokens, toolSchemaTokens, toolCount: realTools.length };

  const studioSchema = realTools.find((tool) => tool.schema.function.name === 'studio_action');
  const studioDesc = String(studioSchema?.schema.function.description || '');
  check('工作台动作为用户侧准备了中文业务名',
    studioDesc.includes('project.list（查项目列表') && studioDesc.includes('export.video（导出成片）')
    && studioDesc.includes('用中文名说明'),
    studioDesc.slice(0, 60));
  // 工具清单只留一句用途（详述在 schema 里），避免同一份说明在提示词里再抄一遍
  const studioLine = firstPrompt.split('\n').find((line) => line.startsWith('- studio_action:')) ?? '';
  const briefLines = firstPrompt.split('\n').filter((line) => /^- [\w.]+: /.test(line));
  check('工具清单只保留一句用途（完整说明仍在 schema）',
    studioLine.length > 0 && studioLine.length <= 70 && studioDesc.length > 200,
    `${studioLine.length} 字符 / schema ${studioDesc.length} 字符`);
  check('清单条数与工具数一致且都很短',
    briefLines.length === realTools.length && briefLines.every((line) => line.length <= 70),
    `清单 ${briefLines.length} 条 / 工具 ${realTools.length} 个`);
  check('系统提示词要求面向用户用中文业务名', firstPrompt.includes('面向用户的文字用简体中文'));
  const approvalText = studioSchema?.risk?.({ action: 'project.create' }) || '';
  check('动作审批文案用中文名而不是英文 id', approvalText.includes('新建项目') && !approvalText.includes('project.create'), approvalText);

  // 渲染层执行卡片有一份独立的动作中文名映射，必须与后端保持一致，避免两边漂移
  const rendererSource = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'desktop', 'renderer', 'assistant.js'), 'utf8');
  const rendererLabels = {};
  for (const match of rendererSource.matchAll(/'([\w.]+\.[\w.]+|[\w.]+)':\s*'([^']+)'/g)) {
    if (match[1] in STUDIO_ACTION_LABELS) rendererLabels[match[1]] = match[2];
  }
  const drift = Object.keys(STUDIO_ACTION_LABELS).filter((key) => rendererLabels[key] !== STUDIO_ACTION_LABELS[key]);
  check('执行卡片的中文动作名与后端映射一致',
    drift.length === 0 && Object.keys(rendererLabels).length === Object.keys(STUDIO_ACTION_LABELS).length,
    drift.length ? `不一致：${drift.join(',')}` : `${Object.keys(rendererLabels).length} 个动作一致`);

  // ---------- 5. repoMap 缓存 ----------
  await section('5. repoMap 缓存');
  const mapA = buildRepoMap(workRoot);
  fs.writeFileSync(path.join(workRoot, 'src', 'added-later.ts'), 'export const b = 2;\n', 'utf8');
  const mapB = buildRepoMap(workRoot);
  check('TTL 内复用同一次构建结果', mapA === mapB);
  check('缓存期间新增文件不会改变输出（说明确实没重扫）', !mapB.includes('added-later.ts'));
  check('仓库地图含目录与文件且受上限约束', mapA.includes('src/index.ts') && mapA.length > 0);
  const otherRoot = path.join(tmpRoot, 'other');
  fs.mkdirSync(otherRoot, { recursive: true });
  check('不同工作区各自独立缓存', buildRepoMap(otherRoot) === '(空仓库)' || !buildRepoMap(otherRoot).includes('src/index.ts'));

  // ---------- 6. 运行时：metrics token 字段 + 真实 contextPercent ----------
  await section('6. 运行时用量记账与上下文百分比');
  const runtimeRoot = path.join(tmpRoot, 'runtime');
  fs.mkdirSync(runtimeRoot, { recursive: true });
  const store = new AssistantStore(runtimeRoot);
  const session = store.create({ projectId: 'project-usage' });
  const finished = [];
  mockLlm([
    () => textStreamWithUsage('这是回答', {
      prompt_tokens: 4321,
      completion_tokens: 21,
      total_tokens: 4342,
      prompt_tokens_details: { cached_tokens: 4000 },
    }),
  ]);
  const runtime = new AssistantRuntime({
    store,
    bus: { run: async () => ({ ok: true }) },
    hermes: { parse: () => null },
    projectsRoot: path.join(runtimeRoot, 'projects'),
    config: () => cfgOf(runtimeRoot),
    pack: () => null,
    skills: () => ({ list: () => [], enabledText: () => '' }),
    nativeTools: () => [],
    mcpTools: () => [],
    actionHost: () => ({}),
    commandPolicy: { automation: () => false },
    applyPermission: () => {},
    integrations: () => [],
    mcpServers: () => [],
    pluginStatuses: () => [],
    runIntegration: async () => ({ ok: true }),
    ask: async () => 'y',
    onRun: (payload) => finished.push(payload),
    onChanged: () => {},
  });

  const started = runtime.send({ sessionId: session.id, text: '统计一下这次用量', model: 'auto' });
  check('运行已启动', started.ok === true, started.error ?? '');
  let message = null;
  for (let index = 0; index < 100 && !message; index += 1) {
    await sleep(30);
    const found = store.get(session.id)?.messages.find((item) => item.id === started.messageId);
    if (found && found.status !== 'running') message = found;
  }
  check('消息结束并持久化本次用量', Boolean(message) && message.usage?.total === 4342, JSON.stringify(message?.usage));
  check('持久化的用量含缓存命中数', message?.usage?.cached === 4000);

  const metricsFile = path.join(runtimeRoot, 'assistant', 'metrics.jsonl');
  const metrics = fs.existsSync(metricsFile)
    ? fs.readFileSync(metricsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).pop()
    : {};
  check('metrics 写入 token 字段', metrics.tokensTotal === 4342 && metrics.tokensPrompt === 4321 && metrics.tokensCompletion === 21, JSON.stringify(metrics));
  check('metrics 标记为真实用量而非估算', metrics.tokensEstimated === false);
  check('metrics 记录缓存命中 token', metrics.tokensCached === 4000);

  const budget = store.getSettings().contextBudget;
  const expectedPercent = Math.min(100, Math.round((4321 / Math.max(1, budget)) * 100));
  check('contextPercent 采用接口真实 token 口径', runtime.contextPercent(session.id) === expectedPercent, `实测 ${runtime.contextPercent(session.id)}% / 期望 ${expectedPercent}%`);

  const estimatePercent = Math.min(100, Math.round(((Math.ceil(Buffer.byteLength('这是回答', 'utf8') / 4) + 0) / budget) * 100));
  check('真实口径与纯字符估算不同（确实用上了实测值）', runtime.contextPercent(session.id) > estimatePercent);
  check('run.finished 事件带上本次用量', finished.some((item) => item.type === 'run.finished' && item.usage?.total === 4342));

  // ---------- 7. P0 三项改造：输出分档 / 只读外置 / 仓库地图指纹 ----------
  await section('7. P0 改造：输出分档、只读外置、仓库地图按需注入');

  /** 造一个指定工具名与输出大小的测试工具，用来验证分档阈值 */
  const namedTool = (name, size, tail = '') => ({
    schema: { type: 'function', function: { name, description: `${name} 测试用`, parameters: { type: 'object', properties: {} } } },
    risk: () => null,
    run: async () => 'A'.repeat(Math.max(0, size - tail.length)) + tail,
  });

  const tierCases = [
    { name: 'run_shell', size: 3000, tail: '\nFAIL 测试未通过', externalized: true },
    { name: 'web_search', size: 2500, tail: '', externalized: true },
    { name: 'read_file', size: 4500, tail: '', externalized: true },
    { name: 'list_dir', size: 1200, tail: '', externalized: false },
  ];
  for (const item of tierCases) {
    const tierRoot = path.join(tmpRoot, `tier-${item.name}`);
    fs.mkdirSync(tierRoot, { recursive: true });
    const requestsTier = mockLlm([
      () => toolCallStream(`call-${item.name}`, item.name, '{}'),
      () => textStream('ok'),
    ]);
    await runAgent({
      cfg: cfgOf(tierRoot),
      io,
      ctx: { root: tierRoot, approval: new Approval('auto'), readOnly: false, maxOutput: 20000 },
      tools: [namedTool(item.name, item.size, item.tail)],
      role: '分档测试',
      task: `调用 ${item.name}`,
      repoMap: '',
      verify: null,
    });
    const content = String((requestsTier[1]?.messages ?? []).find((message) => message.role === 'tool')?.content ?? '');
    const isExternalized = content.startsWith('【输出已外置】');
    check(`${item.name} 输出按分档策略处理`, isExternalized === item.externalized,
      `${item.size} 字符 → ${isExternalized ? '外置' : '内联'} ${content.length} 字符`);
    if (item.name === 'run_shell') {
      check('命令输出外置后仍保留尾部报错', content.includes('FAIL 测试未通过') && content.includes('中间省略'));
    }
    if (item.name === 'list_dir') {
      check('小输出不被外置（避免无意义落盘）', content.length === item.size);
    }
  }

  // 只读模式：以前直接跳外置，现在照常外置且不写用户文件
  const roRoot = path.join(tmpRoot, 'readonly-root');
  fs.mkdirSync(roRoot, { recursive: true });
  const roRequests = mockLlm([
    () => toolCallStream('call-ro', 'big_output', '{}'),
    () => textStream('只读完成'),
  ]);
  await runAgent({
    cfg: cfgOf(roRoot),
    io,
    ctx: { root: roRoot, approval: new Approval('auto'), readOnly: true, maxOutput: 20000 },
    tools: [bigTool(8000)],
    role: '只读测试',
    task: '调用 big_output 汇报结论',
    repoMap: '',
    verify: null,
  });
  const roContent = String((roRequests[1]?.messages ?? []).find((message) => message.role === 'tool')?.content ?? '');
  const roMatch = roContent.match(/\.trae\/tool-output\/([\w.-]+\.txt)/);
  check('只读模式的大输出同样外置', roContent.startsWith('【输出已外置】'), roContent.slice(0, 40));
  check('只读外置文件落在工作区 .trae 内且可读', Boolean(roMatch) && fs.existsSync(path.join(roRoot, '.trae', 'tool-output', roMatch[1])));
  check('只读外置不写用户文件（目录内无新增用户文件）',
    fs.readdirSync(roRoot).filter((name) => !name.startsWith('.')).length === 0,
    fs.readdirSync(roRoot).join(','));
  check('只读外置的上下文开销与可写模式同一量级', roContent.length < 1600, `${roContent.length} 字符`);

  // 仓库地图按需注入：同一会话第二次只给指纹摘要
  // 用独立项目目录，避免撞上前面几次对空目录的 20 秒构建缓存
  const mapWorkspace = path.join(runtimeRoot, 'projects', 'project-map');
  fs.mkdirSync(mapWorkspace, { recursive: true });
  fs.writeFileSync(path.join(mapWorkspace, 'README.md'), '# 地图测试\n', 'utf8');
  const mapSession = store.create({ projectId: 'project-map' });
  const mapRequests = mockLlm([() => textStream('第一轮回答'), () => textStream('第二轮回答')]);
  for (const text of ['第一轮问题', '第二轮问题']) {
    const started = runtime.send({ sessionId: mapSession.id, text, model: 'auto' });
    let done = null;
    for (let index = 0; index < 100 && !done; index += 1) {
      await sleep(30);
      const found = store.get(mapSession.id)?.messages.find((item) => item.id === started.messageId);
      if (found && found.status !== 'running') done = found;
    }
  }
  const systemOf = (body) => String((body?.messages ?? [])[0]?.content ?? '');
  check('仓库地图首轮全量注入', systemOf(mapRequests[0]).includes('仓库结构（可能被截断）') && !systemOf(mapRequests[0]).includes('仓库结构未变化'));
  const secondSystem = systemOf(mapRequests[1]);
  check('仓库地图次轮改为指纹摘要', secondSystem.includes('仓库结构未变化（指纹'),
    `首轮 → 次轮 system ${systemOf(mapRequests[0]).length} → ${secondSystem.length} 字符`);


  // ---------- 8. P1：历史预算 / 结构化摘要 / 重复读取去重 / 归因 ----------
  await section('8. P1 改造：历史预算、结构化摘要、重复读取去重、用量归因');

  // D9：同一次运行里重复读同一份未变化的文件 → 第二次只回「未变化」
  const dedupRequests = mockLlm([
    () => toolCallStream('c-1', 'read_file', JSON.stringify({ path: 'src/index.ts' })),
    () => toolCallStream('c-2', 'read_file', JSON.stringify({ path: 'src/index.ts' })),
    () => textStream('读完了'),
  ]);
  await runAgent({
    cfg: cfgOf(workRoot),
    io,
    ctx: { root: workRoot, approval: new Approval('auto'), readOnly: false, maxOutput: 20000 },
    tools: toolsFor(null, { app: true }),
    role: '去重测试',
    task: '读两次 src/index.ts',
    repoMap: '',
    verify: null,
  });
  const dedupToolMessages = (dedupRequests[2]?.messages ?? []).filter((message) => message.role === 'tool').map((message) => String(message.content));
  check('重复读取未变化文件时不再回灌全文', dedupToolMessages[1]?.startsWith('【未变化】'), dedupToolMessages[1]?.slice(0, 40));
  check('首次读取仍返回真实内容', dedupToolMessages[0]?.includes('export const a = 1'));

  // D4：历史按 token 预算裁剪，旧消息进结构化摘要，约束单独成块
  const histRoot = path.join(tmpRoot, 'history');
  const histStore = new AssistantStore(histRoot);
  const histSession = histStore.create({ projectId: 'p1' });
  histStore.saveSettings({ contextBudget: 4000, compactThreshold: 0.8, recentMessages: 12 });
  histStore.appendMessage(histSession.id, { role: 'user', content: '注意：不要修改 package.json 里的版本号。' });
  for (let index = 0; index < 11; index += 1) {
    histStore.appendMessage(histSession.id, {
      role: index % 2 === 0 ? 'assistant' : 'user',
      content: `第 ${index} 段历史：${'这里是很长的历史讨论内容。'.repeat(120)}`,
    });
  }
  const histRuntime = new AssistantRuntime({
    store: histStore,
    bus: { run: async () => ({ ok: true }) },
    hermes: { parse: () => null },
    projectsRoot: path.join(histRoot, 'projects'),
    config: () => cfgOf(histRoot),
    pack: () => null,
    skills: () => ({ list: () => [], enabledText: () => '' }),
    nativeTools: () => [],
    mcpTools: () => [],
    actionHost: () => ({}),
    commandPolicy: { automation: () => false },
    applyPermission: () => {},
    integrations: () => [],
    mcpServers: () => [],
    pluginStatuses: () => [],
    runIntegration: async () => ({ ok: true }),
    ask: async () => 'y',
    onRun: () => {},
    onChanged: () => {},
  });
  const histRequests = mockLlm([() => textStreamWithUsage('好的', {
    prompt_tokens: 3800, completion_tokens: 10, total_tokens: 3810, prompt_tokens_details: { cached_tokens: 2400 },
  })]);
  const histStarted = histRuntime.send({ sessionId: histSession.id, projectId: 'p1', text: '继续', model: 'auto' });
  for (let index = 0; index < 100; index += 1) {
    await sleep(30);
    const found = histStore.get(histSession.id)?.messages.find((item) => item.id === histStarted.messageId);
    if (found && found.status !== 'running') break;
  }
  const histSystem = String((histRequests[0]?.messages ?? [])[0]?.content ?? '');
  const histMessages = histRequests[0]?.messages ?? [];
  const histSummary = histStore.get(histSession.id)?.summary ?? '';
  check('历史超出 token 预算时生成结构化摘要', histMessages.some((message) => String(message.content).startsWith('历史对话摘要：')), `${histMessages.length} 条消息`);
  check('摘要里保留不可遗忘约束', histSummary.includes('【不可遗忘约束】') && histSummary.includes('不要修改 package.json'), histSummary.slice(0, 60));
  check('原话窗口按 token 预算裁剪（不再固定 12 条）', histMessages.length <= 6, `${histMessages.length} 条`);
  check('系统提示词不含被裁掉的旧消息全文', !histSystem.includes('这里是很长的历史讨论内容'.repeat(3)));

  // D5/D8：metrics 记录缓存命中率与按工具归因
  const histMetricsFile = path.join(histRoot, 'assistant', 'metrics.jsonl');
  const histMetrics = fs.existsSync(histMetricsFile)
    ? fs.readFileSync(histMetricsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).pop()
    : {};
  check('metrics 记录缓存命中率', histMetrics.tokensCachedRate === 0.632 || histMetrics.tokensCachedRate > 0.6, String(histMetrics.tokensCachedRate));
  check('metrics 记录按工具归因字段', Array.isArray(histMetrics.toolTokensTop) && typeof histMetrics.toolTokensTotal === 'number');


  await section('9. 优化前后每轮 token 对比（实测）');
  const bigOld = Math.ceil(8000 / 4);
  const bigNew = estimateTokenCount(toolContent);
  const rows = [
    ['工具大输出（8000 字符）', `${bigOld} tok/轮`, `${bigNew} tok/轮`, `省 ${bigOld - bigNew} tok（${Math.round((1 - bigNew / bigOld) * 100)}%）`],
    ['工具 JSON 定义（真实产线集）', `${measured.toolSchemaTokens} tok`, `${measured.toolSchemaTokens} tok`, `共 ${measured.toolCount} 个工具，未做任何压缩`],
    ['系统提示词静态前缀', '曾把角色/根目录放在首行', `${prefixTokens} tok 完全静态`, '跨工作区/跨角色都能命中前缀缓存'],
    ['系统提示词动态尾部', '与静态内容交错', `${promptTokens - prefixTokens} tok 集中到末尾`, '仓库地图变化不再作废前面的前缀'],
    ['本轮请求 prompt 合计', '同量（未删减任何上下文）', `${promptTokens} tok（估算口径）`, '接口返回 usage 时以真实值为准'],
    ['token 采集', '无（usage 被丢弃）', 'prompt/completion/total/cached', 'metrics.jsonl 与消息均可追溯'],
  ];
  printTable(rows);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

function printTable(rows) {
  const header = ['项目', '优化前', '优化后', '收益'];
  const all = [header, ...rows];
  const width = header.map((_, column) => Math.max(...all.map((row) => displayWidth(row[column]))));
  const line = (row) => row.map((cell, column) => cell + ' '.repeat(Math.max(0, width[column] - displayWidth(cell)))).join('  ');
  console.log(line(header));
  console.log(width.map((value) => '-'.repeat(value)).join('  '));
  for (const row of rows) console.log(line(row));
}

/** 中文字符按 2 列计算，保证表格对齐 */
function displayWidth(text) {
  let width = 0;
  for (const char of String(text)) width += /[\u4e00-\u9fa5\uff00-\uffef]/.test(char) ? 2 : 1;
  return width;
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  for (const item of failed) console.log(`失败：${item.name} ${item.detail}`);
  process.exitCode = 1;
}
