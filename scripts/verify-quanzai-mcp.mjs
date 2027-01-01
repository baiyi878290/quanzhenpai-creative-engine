/**
 * 全崽 P3 MCP 客户端门禁
 *
 * 分四段：
 *  A. 协议边界（内存传输）：握手、通知、坏 JSON、未知 id、错误码、超时、对端退出
 *  B. 工具映射：命名规范化、schema 兜底、撞名跳过、失败文本
 *  C. 配置校验：坏条目跳过而不是整体失败
 *  D. 真实 stdio：spawn scripts/fixtures/mcp-demo-server.mjs 跑完整链路 + McpStore
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../src/quanzai/mcp/client.ts';
import { createMemoryTransport } from '../src/quanzai/mcp/transport.ts';
import { mcpTools, toolNameFor } from '../src/quanzai/mcp/tools.ts';
import { McpStore, validateMcpConfig } from '../src/quanzai/mcp/store.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'scripts', 'fixtures', 'mcp-demo-server.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
  }
}

/** 起一个内存传输的客户端，并自动应答握手 */
function memoryClient(opts = {}) {
  const transport = createMemoryTransport();
  const client = new McpClient({ id: 'demo', transport, ...opts });
  return { client, transport };
}

function answerInitialize(transport, id, extra = {}) {
  transport.pushToClient(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mem', version: '1' }, ...extra },
    }),
  );
}

async function sectionA() {
  // 1. 握手参数
  {
    const { client, transport } = memoryClient();
    const started = client.start();
    await sleep(10);
    const frame = JSON.parse(transport.sent()[0]);
    check('握手用 initialize 并声明协议版本', frame.method === 'initialize' && frame.params.protocolVersion === '2024-11-05');
    check('握手带上 clientInfo 与 tools 能力', frame.params.clientInfo.name === 'quanzai' && frame.params.capabilities.tools !== undefined);
    answerInitialize(transport, frame.id);
    const result = await started;
    check('握手成功后返回 serverInfo', result.ok === true && result.serverInfo.name === 'mem', JSON.stringify(result));
  }

  // 2. 握手后必须发 notifications/initialized，且不带 id
  {
    const { client, transport } = memoryClient();
    const started = client.start();
    await sleep(10);
    answerInitialize(transport, JSON.parse(transport.sent()[0]).id);
    await started;
    const notice = JSON.parse(transport.sent()[1]);
    check('握手后发 notifications/initialized', notice.method === 'notifications/initialized' && notice.id === undefined);
  }

  // 3. tools/list 解析 + inputSchema 兜底
  {
    const { client, transport } = memoryClient();
    const started = client.start();
    await sleep(5);
    answerInitialize(transport, JSON.parse(transport.sent()[0]).id);
    await started;
    const listing = client.listTools();
    await sleep(5);
    const listFrame = JSON.parse(transport.sent()[transport.sent().length - 1]);
    transport.pushToClient(
      JSON.stringify({
        jsonrpc: '2.0',
        id: listFrame.id,
        result: { tools: [{ name: 'a_tool', description: 'd', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } }, { name: 'no_schema' }] },
      }),
    );
    const listed = await listing;
    check('tools/list 解析出工具与描述', listed.ok && listed.tools.length === 2 && listed.tools[0].description === 'd');
    check('缺 inputSchema 时兜底成空对象 schema', listed.tools[1].inputSchema.type === 'object');
  }

  // 4. 坏 JSON 与未知 id 不炸
  {
    const { client, transport } = memoryClient();
    const started = client.start();
    await sleep(5);
    transport.pushToClient('这不是 JSON');
    transport.pushToClient(JSON.stringify({ jsonrpc: '2.0', id: 9999, result: { ok: 1 } }));
    answerInitialize(transport, JSON.parse(transport.sent()[0]).id);
    const result = await started;
    check('非 JSON 行与未知 id 被忽略且不影响握手', result.ok === true);
  }

  // 5. JSON-RPC error 原文透传
  {
    const { client, transport } = memoryClient();
    const started = client.start();
    await sleep(5);
    const id = JSON.parse(transport.sent()[0]).id;
    transport.pushToClient(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: '内部错误' } }));
    const result = await started;
    check('握手失败时带回错误原文与 code', result.ok === false && result.error.includes('内部错误') && result.error.includes('-32603'), result.error);
  }

  // 6. 超时
  {
    const { client } = memoryClient({ timeoutMs: 80 });
    const started = await client.start();
    check('对端不响应时报超时（不吊死）', started.ok === false && started.error.includes('超时'), started.error);
  }

  // 7. 对端退出后请求立刻失败
  {
    const { client, transport } = memoryClient();
    const started = client.start();
    await sleep(5);
    answerInitialize(transport, JSON.parse(transport.sent()[0]).id);
    await started;
    transport.exit(1, 'boom');
    const called = await client.callTool('x', {});
    check('对端退出后未完成请求直接失败并带 stderr', called.ok === false && called.text.includes('已退出') && called.text.includes('boom'), called.text);
  }

  // 8. callTool 拼接文本 / isError / 非文本内容
  {
    const { client, transport } = memoryClient();
    const started = client.start();
    await sleep(5);
    answerInitialize(transport, JSON.parse(transport.sent()[0]).id);
    await started;

    const okCall = client.callTool('echo', { text: 'hi' });
    await sleep(5);
    transport.pushToClient(
      JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(transport.sent()[transport.sent().length - 1]).id, result: { content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] } }),
    );
    const okResult = await okCall;
    check('callTool 把多段文本拼起来', okResult.ok && okResult.text === '第一段\n第二段', okResult.text);

    const errCall = client.callTool('fail', {});
    await sleep(5);
    transport.pushToClient(
      JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(transport.sent()[transport.sent().length - 1]).id, result: { content: [{ type: 'text', text: '坏了' }], isError: true } }),
    );
    const errResult = await errCall;
    check('isError 时 ok=false 但保留文本', errResult.ok === false && errResult.isError === true && errResult.text === '坏了');

    const imgCall = client.callTool('img', {});
    await sleep(5);
    transport.pushToClient(
      JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(transport.sent()[transport.sent().length - 1]).id, result: { content: [{ type: 'image', data: 'x' }] } }),
    );
    const imgResult = await imgCall;
    check('非文本内容给出省略提示', imgResult.ok && imgResult.text.includes('内容已省略'), imgResult.text);
  }
}

async function sectionB() {
  check('工具名规范化为 mcp_<server>_<tool>', toolNameFor('demo-server', 'Read.File') === 'mcp_demo_server_read_file', toolNameFor('demo-server', 'Read.File'));
  check('工具名截断到 64 字符以内', toolNameFor('srv'.repeat(10), 't'.repeat(50)).length <= 64);

  const calls = [];
  const fakeClient = {
    callTool: async (name, args) => {
      calls.push({ name, args });
      return name === 'bad' ? { ok: false, text: '工具炸了', isError: true } : { ok: true, text: `ok:${name}`, isError: false };
    },
  };
  const { tools, skipped } = mcpTools(
    [
      {
        id: 'demo',
        client: fakeClient,
        tools: [
          { name: 'good', description: '好工具', inputSchema: { type: 'object', properties: {} } },
          { name: 'bad', description: '', inputSchema: { type: 'object', properties: {} } },
          { name: 'read', description: '与内置撞名', inputSchema: { type: 'object', properties: {} } },
        ],
      },
    ],
    { reservedNames: new Set(['mcp_demo_read']) },
  );

  check('映射出工具并按前缀命名', tools.length === 2 && tools[0].schema.function.name === 'mcp_demo_good', tools.map((t) => t.schema.function.name).join(','));
  check('描述带上服务器来源', tools[0].schema.function.description.includes('[MCP demo]'));
  check('与保留名撞名的工具被跳过并记录', skipped.length === 1 && skipped[0].includes('read'), skipped.join(';'));
  const text = await tools[0].run({}, { root: null });
  check('run 走 MCP callTool 并返回文本', text === 'ok:good' && calls[0].name === 'good', text);
  check('工具自身失败以文本返回不抛异常', (await tools[1].run({}, { root: null })).includes('MCP 工具失败（demo/bad）'));
}

function sectionC() {
  const good = validateMcpConfig({
    servers: [
      { id: 'a', command: 'node', args: ['x.js'], env: { K: 'V' }, timeoutMs: 5000 },
      { id: 'b', command: 'npx', disabled: true },
    ],
  });
  check('合法配置解析出两台服务器', good.servers.length === 2 && good.errors.length === 0, good.errors.join(';'));
  check('enabled 服务器的参数完整', good.servers[0].args[0] === 'x.js' && good.servers[0].env.K === 'V' && good.servers[0].timeoutMs === 5000);
  check('disabled 被保留', good.servers[1].disabled === true && good.servers[1].args.length === 0);

  const bad = validateMcpConfig({
    servers: [
      { id: 'Bad Id', command: 'node' },
      { id: 'a', command: '' },
      { id: 'ok', command: 'node', args: [1, 2] },
      { id: 'env', command: 'node', env: { K: 1 } },
      { id: 'timeout', command: 'node', timeoutMs: -1 },
      { id: 'dup', command: 'node' },
      { id: 'dup', command: 'node' },
    ],
  });
  check('坏条目逐条跳过并给原因', bad.servers.length === 1 && bad.errors.length === 6, `${bad.servers.length} / ${bad.errors.join(';')}`);
  check('id 非法被拒', bad.errors.some((e) => e.includes('小写字母')));
  check('重复 id 被拒', bad.errors.some((e) => e.includes('重复')));
  check('args 非字符串数组被拒', bad.errors.some((e) => e.includes('args')));
  check('env 非字符串被拒', bad.errors.some((e) => e.includes('env')));
  check('timeoutMs 非正数被拒', bad.errors.some((e) => e.includes('timeoutMs')));

  check('servers 不是数组时整体报错', validateMcpConfig({ servers: {} }).errors.length === 1);
  check('完全不是对象时报错', validateMcpConfig(null).errors.length === 1);
}

async function sectionD() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-mcp-'));
  try {
    // 真实 stdio 链路
    const client = new McpClient({ id: 'demo', command: process.execPath, args: [FIXTURE], timeoutMs: 15000 });
    const started = await client.start();
    check('真实 stdio 握手成功', started.ok === true && started.serverInfo.name === 'demo-mcp', JSON.stringify(started));
    const listed = await client.listTools();
    check('真实 stdio 列出 3 个工具', listed.ok === true && listed.tools.length === 3, JSON.stringify(listed).slice(0, 200));
    check('缺 schema 的工具被兜底', listed.tools[2].name === 'no-schema' && listed.tools[2].inputSchema.type === 'object');

    const echo = await client.callTool('echo_text', { text: '你好 MCP' });
    check('真实调用返回文本', echo.ok === true && echo.text === '你好 MCP', echo.text);

    const failed = await client.callTool('fail_tool', {});
    check('真实 isError 被标记', failed.ok === false && failed.isError === true && failed.text === '故意失败', failed.text);

    const unknown = await client.callTool('不存在', {});
    check('未知工具带回 JSON-RPC 错误原文', unknown.ok === false && unknown.text.includes('未知工具'), unknown.text);

    client.close();
    await sleep(400);
    const afterClose = await client.callTool('echo_text', { text: 'x' });
    check('关闭后调用直接失败（不再写管道）', afterClose.ok === false, afterClose.text);

    // McpStore：一台好、一台命令不存在、一台停用
    const configFile = path.join(tmp, 'mcp.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        servers: [
          { id: 'demo', command: process.execPath, args: [FIXTURE], timeoutMs: 15000 },
          { id: 'broken', command: 'definitely-not-a-command-qz', args: [], timeoutMs: 3000 },
          { id: 'off', command: 'node', disabled: true },
        ],
      }),
      'utf8',
    );
    const store = new McpStore({ configFile, clientVersion: '0.1.0' });
    const result = await store.reload(new Set(['builtin_read']));
    const byId = Object.fromEntries(result.servers.map((s) => [s.id, s]));
    check('好服务器就绪', byId.demo?.status === 'ready' && byId.demo.tools.length === 3, JSON.stringify(byId.demo));
    check('坏服务器标 error 且带原文', byId.broken?.status === 'error' && String(byId.broken.error).length > 0, String(byId.broken?.error));
    check('停用服务器不启动', byId.off?.status === 'stopped' && byId.off.tools.length === 0);
    check('坏服务器不影响好服务器的工具', store.tools().length === 3 && store.tools().every((t) => t.schema.function.name.startsWith('mcp_demo_')), store.tools().map((t) => t.schema.function.name).join(','));
    check('工具可以被真正调用（走 store 装配的实例）', (await store.tools()[0].run({ text: 'store' }, { root: null })) === 'store');

    // reload 幂等：再来一次不会重复堆积
    await store.reload();
    check('重复 reload 不重复堆工具', store.tools().length === 3, String(store.tools().length));
    store.dispose();
    await sleep(400);
    check('dispose 后不再有工具', store.tools().length === 0);

    // ensureConfig 写模板
    const fresh = path.join(tmp, 'nested', 'mcp.json');
    const store2 = new McpStore({ configFile: fresh });
    store2.ensureConfig();
    const written = JSON.parse(fs.readFileSync(fresh, 'utf8'));
    check('ensureConfig 写出可读模板', Array.isArray(written.servers) && written.servers[0].disabled === true);

    // 不是 JSON 的配置
    const brokenFile = path.join(tmp, 'broken.json');
    fs.writeFileSync(brokenFile, '{ not json', 'utf8');
    const store3 = new McpStore({ configFile: brokenFile });
    const brokenResult = await store3.reload();
    check('配置不是 JSON 时报原始错误且不崩', brokenResult.errors.some((e) => e.includes('不是合法 JSON')), brokenResult.errors.join(';'));
  } finally {
    await sleep(200);
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // 占用中留给系统清理
    }
  }
}

await sectionA();
await sectionB();
sectionC();
await sectionD();

console.log(`\nPASS ${pass} / FAIL ${fail}`);
process.exit(fail > 0 ? 1 : 0);
