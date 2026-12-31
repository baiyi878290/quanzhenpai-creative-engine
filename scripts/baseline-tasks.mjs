/**
 * 阶段 0：任务级 token 基线（确定性口径）
 *
 * 采用 mock 接口 + 真实产线工具集，度量的是「上下文装配成本」：
 * 每轮 prompt 里到底塞了多少 token（系统前缀、工具 schema、仓库地图、工具输出、历史）。
 *
 * 为什么不用真实模型跑：任务级真实调用会产生费用，且代码类任务会写工作区；
 * mock 口径可完全复现（A 级），足以作为 D1/D2/D6 三项 P0 优化的验收基线。
 * 真实模型的端到端数字另列为「待授权采集」。
 *
 * 用法：npx tsx scripts/baseline-tasks.mjs [--out <目录>]
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setLlmFetch, estimateTokenCount } from '../src/llm.ts';
import { runAgent } from '../src/agent/agent.ts';
import { buildRepoMap } from '../src/context/repoMap.ts';
import { toolsFor } from '../src/tools/index.ts';
import { Approval } from '../src/safety.ts';

const OUT_DIR = (process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '')
  || 'C:\\Users\\Administrator\\Documents\\Trae-CN\\default\\.trae\\baseline';

const io = { isTTY: false, print: () => {}, ask: async () => 'y', close: () => {} };
const SSE_HEAD = { 'content-type': 'text/event-stream' };
const sse = (lines) => new Response(`${lines.map((line) => `data: ${line}`).join('\n\n')}\n\ndata: [DONE]\n\n`, { status: 200, headers: SSE_HEAD });
const textStreamWithUsage = (text, usage) => sse([
  JSON.stringify({ choices: [{ delta: { content: text } }] }),
  JSON.stringify({ choices: [], usage }),
]);
const toolCallStream = (id, name, args) => sse([
  JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] } }] }),
  JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
]);

function mockLlm(responses) {
  const requests = [];
  setLlmFetch(async (url, init) => {
    requests.push(JSON.parse(String(init?.body ?? '{}')));
    const next = responses.shift();
    if (!next) throw new Error(`mock 接口收到预期之外的请求：${url}`);
    return next();
  });
  return requests;
}

const cfgOf = (root) => ({
  apiKey: 'baseline-key',
  baseUrl: 'http://mock.test/v1',
  model: 'baseline-model',
  workspace: root,
  maxTurns: 6,
  concurrency: 1,
  approval: 'auto',
  maxOutput: 20000,
  temperature: 0.2,
  verifyCommand: null,
  repairRounds: 0,
});

/** 夹具工作区：文件大小固定，保证跨次运行可复现 */
function makeWorkRoot(base) {
  const root = path.join(base, 'work');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scene'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.ts'), Array.from({ length: 260 }, (_, i) => `export const v${i} = ${i}; // 行 ${i} 占位内容用于撑大读取体积`).join('\n'), 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'util.ts'), Array.from({ length: 120 }, (_, i) => `export function f${i}() { return ${i}; }`).join('\n'), 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'store.ts'), 'export const store = new Map();\nexport const stats = { reads: 0 };\n', 'utf8');
  fs.writeFileSync(path.join(root, 'scene', 'box3d.json'), JSON.stringify({ boxes: Array.from({ length: 200 }, (_, i) => ({ id: `box-${i}`, preset: 'studio', nodes: 12 })) }, null, 2), 'utf8');
  fs.writeFileSync(path.join(root, 'README.md'), '# 基线夹具\n\n用于任务级 token 基线采集。\n', 'utf8');
  return root;
}

const tasks = [];

/** 统一的单任务执行：两次接口往返（工具调用 + 收尾） */
async function runScenario({ id, name, root, tools, call, readOnly = false, extraTurns = 0 }) {
  const repoMap = buildRepoMap(root);
  const requests = mockLlm([
    () => toolCallStream(`call-${id}`, call.name, JSON.stringify(call.args)),
    ...Array.from({ length: extraTurns }, () => () => toolCallStream(`call-${id}-extra`, call.name, JSON.stringify(call.args))),
    () => textStreamWithUsage('已处理完成', { prompt_tokens: 0, completion_tokens: 12, total_tokens: 12 }),
  ]);
  const usages = [];
  const started = Date.now();
  const result = await runAgent({
    cfg: cfgOf(root),
    io,
    ctx: { root, approval: new Approval('auto'), readOnly, maxOutput: 20000 },
    tools,
    role: '基线采集',
    task: `基线任务 ${id}：${name}`,
    repoMap,
    verify: null,
    onUsage: (usage) => usages.push(usage),
  });
  const turns = requests.map((body) => {
    const promptChars = String(body.messages?.map((message) => String(message.content ?? '')).join('') ?? '').length;
    const schemaChars = String(JSON.stringify(body.tools ?? [])).length;
    const toolChars = String((body.messages ?? []).filter((message) => message.role === 'tool').map((message) => String(message.content ?? '')).join('')).length;
    return {
      promptTokens: estimateTokenCount(String(body.messages?.map((message) => String(message.content ?? '')).join('') ?? '')),
      toolSchemaTokens: estimateTokenCount(String(JSON.stringify(body.tools ?? []))),
      toolResultTokens: estimateTokenCount(String((body.messages ?? []).filter((message) => message.role === 'tool').map((message) => String(message.content ?? '')).join(''))),
      promptChars,
      schemaChars,
      toolChars,
    };
  });
  const systemTokens = estimateTokenCount(String(requests[0]?.messages?.[0]?.content ?? ''));
  const record = {
    id,
    name,
    readOnly,
    turns: turns.length,
    systemPromptTokens: systemTokens,
    repoMapTokens: estimateTokenCount(repoMap),
    toolSchemaTokens: turns[0]?.toolSchemaTokens ?? 0,
    firstPromptTokens: turns[0]?.promptTokens ?? 0,
    lastPromptTokens: turns[turns.length - 1]?.promptTokens ?? 0,
    toolResultTokens: turns[turns.length - 1]?.toolResultTokens ?? 0,
    externalized: turns[turns.length - 1]?.toolResultTokens < estimateTokenCount('x'.repeat(6000)),
    usage: result.usage ?? null,
    ms: Date.now() - started,
  };
  tasks.push(record);
  console.log(`${id}  ${name}  首轮 ${record.firstPromptTokens} tok / 末轮 ${record.lastPromptTokens} tok / 工具输出 ${record.toolResultTokens} tok`);
  return record;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-baseline-'));
const server = http.createServer((req, res) => {
  if (req.url === '/big') {
    const body = `<html><head><title>基线页面</title><script>1</script></head><body>${'<p>段落内容用于撑大页面体积，验证抓取截断行为。</p>'.repeat(900)}</body></html>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

try {
  const root = makeWorkRoot(tmp);
  const tools = [...toolsFor(null, { app: true })];

  await runScenario({ id: 'T1', name: '单文件读取（大文件）', root, tools, call: { name: 'read_file', args: { path: 'src/index.ts' } } });
  await runScenario({ id: 'T2', name: '跨文件搜索', root, tools, call: { name: 'search', args: { query: 'export' } } });
  await runScenario({ id: 'T3', name: '命令输出（大输出）', root, tools, call: { name: 'run_shell', args: { command: 'node -e "for(let i=0;i<900;i++)console.log(\'行\'+i)"' } } });
  await runScenario({ id: 'T4', name: '重复读取同一文件（去重基线）', root, tools, call: { name: 'read_file', args: { path: 'src/util.ts' } }, extraTurns: 1 });
  await runScenario({ id: 'T5', name: '场景文件读取（3D 盒集合）', root, tools, call: { name: 'read_file', args: { path: 'scene/box3d.json' } } });
  await runScenario({ id: 'T6', name: '工作台动作', root, tools, call: { name: 'studio_action', args: { action: 'project.list', payload: {} } } });
  await runScenario({ id: 'T7', name: '联网抓取（40KB 页面）', root, tools, call: { name: 'web_fetch', args: { url: `http://127.0.0.1:${port}/big` } } });
  await runScenario({ id: 'T8', name: '只读模式下的同任务', root, tools, call: { name: 'read_file', args: { path: 'src/index.ts' } }, readOnly: true });
  await runScenario({ id: 'T9', name: '联网检索', root, tools, call: { name: 'web_search', args: { query: 'Node.js fetch API', count: 3 } } });
  await runScenario({ id: 'T10', name: '目录枚举', root, tools, call: { name: 'list_dir', args: { path: '.' } } });

  const totals = {
    avgFirstPrompt: Math.round(tasks.reduce((sum, item) => sum + item.firstPromptTokens, 0) / tasks.length),
    avgToolResult: Math.round(tasks.reduce((sum, item) => sum + item.toolResultTokens, 0) / tasks.length),
    maxToolResult: Math.max(...tasks.map((item) => item.toolResultTokens)),
    systemPromptTokens: tasks[0].systemPromptTokens,
    repoMapTokens: tasks[0].repoMapTokens,
    toolSchemaTokens: tasks[0].toolSchemaTokens,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonFile = path.join(OUT_DIR, 'baseline-tasks.json');
  fs.writeFileSync(jsonFile, `${JSON.stringify({ at: new Date().toISOString(), mode: 'mock-deterministic', totals, tasks }, null, 2)}\n`, 'utf8');

  const lines = [
    '# 任务级 Token 基线（阶段 0 · 确定性口径）',
    '',
    `采集时间：${new Date().toISOString()}　口径：mock 接口 + 真实产线工具集（不消耗额度、不写工作区）`,
    '',
    '## 固定装配成本（每轮都会重复付出）',
    '',
    '| 项 | tokens |',
    '|---|---|',
    `| 系统提示词（含规则+工具清单+角色） | ${totals.systemPromptTokens} |`,
    `| 工具 schema（JSON） | ${totals.toolSchemaTokens} |`,
    `| repoMap（夹具工作区） | ${totals.repoMapTokens} |`,
    '',
    '## 任务表',
    '',
    '| 任务 | 名称 | 轮次 | 首轮 prompt | 末轮 prompt | 工具输出 | 只读 |',
    '|---|---|---|---|---|---|---|',
    ...tasks.map((item) => `| ${item.id} | ${item.name} | ${item.turns} | ${item.firstPromptTokens} | ${item.lastPromptTokens} | ${item.toolResultTokens} | ${item.readOnly ? '是' : '否'} |`),
    '',
    '## 汇总',
    '',
    '| 指标 | 值 |',
    '|---|---|',
    `| 首轮 prompt 均值 | ${totals.avgFirstPrompt} tokens |`,
    `| 工具输出均值 | ${totals.avgToolResult} tokens |`,
    `| 工具输出峰值 | ${totals.maxToolResult} tokens |`,
    '',
    '## 待授权采集',
    '',
    '- 真实模型端到端（含 completion 与真实 cached 命中）：需配置对话模型并授权产生调用费用',
    '- 子 Agent 编排（D3）与历史压缩（D4）的实际路径：需经 AssistantRuntime 编排流程，另建脚本',
    '',
  ];
  const mdFile = path.join(OUT_DIR, 'baseline-tasks.md');
  fs.writeFileSync(mdFile, lines.join('\n'), 'utf8');
  console.log(`\n系统提示词 ${totals.systemPromptTokens} tok / 工具 schema ${totals.toolSchemaTokens} tok / repoMap ${totals.repoMapTokens} tok`);
  console.log(`首轮均值 ${totals.avgFirstPrompt} tok / 工具输出均值 ${totals.avgToolResult} tok / 峰值 ${totals.maxToolResult} tok`);
  console.log(`输出：${jsonFile}`);
  console.log(`输出：${mdFile}`);
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
