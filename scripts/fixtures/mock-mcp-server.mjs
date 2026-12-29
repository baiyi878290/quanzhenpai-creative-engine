/**
 * 验证用的最小 MCP 服务（stdio，换行分隔 JSON-RPC 2.0）
 * 只实现验证链路需要的三个方法：initialize / tools/list / tools/call。
 * 用法：node scripts/fixtures/mock-mcp-server.mjs
 */
import readline from 'node:readline';

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'echo',
    description: '原样回显文本',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text'],
    },
  },
  {
    name: 'add',
    description: '两个数字相加',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
  },
];

const send = (payload) => {
  process.stdout.write(JSON.stringify(payload) + '\n');
};

const onCall = (name, args) => {
  if (name === 'echo') return { content: [{ type: 'text', text: String(args.text ?? '') }] };
  if (name === 'add') return { content: [{ type: 'text', text: String(Number(args.a ?? 0) + Number(args.b ?? 0)) }] };
  return null;
};

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  // 通知没有 id，不需要回复
  if (msg.id === undefined || msg.id === null) return;

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp', version: '0.0.1' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    return;
  }
  if (msg.method === 'tools/call') {
    const params = msg.params || {};
    const result = onCall(params.name, params.arguments || {});
    if (result) send({ jsonrpc: '2.0', id: msg.id, result });
    else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `未知工具：${params.name}` } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `未知方法：${msg.method}` } });
});

rl.on('close', () => process.exit(0));
