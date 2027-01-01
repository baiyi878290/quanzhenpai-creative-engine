/**
 * 门禁用 MCP 服务器：最小 stdio JSON-RPC 实现
 * 支持 initialize / notifications/initialized / tools/list / tools/call
 */
import readline from 'node:readline';

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

const TOOLS = [
  {
    name: 'echo_text',
    description: '把 text 原样回显',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'fail_tool',
    description: '总是失败',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'no-schema',
    description: '没有 inputSchema 的工具（用来验证兜底）',
  },
];

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message.method === 'notifications/initialized') return;

  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'demo-mcp', version: '1.0.0' },
      },
    });
    return;
  }

  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
    return;
  }

  if (message.method === 'tools/call') {
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    if (name === 'echo_text') {
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: String(args.text ?? '') }] } });
      return;
    }
    if (name === 'fail_tool') {
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: '故意失败' }], isError: true } });
      return;
    }
    if (name === 'no-schema') {
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'image', data: 'xxx' }] } });
      return;
    }
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `未知工具：${name}` } });
    return;
  }

  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `未知方法：${message.method}` } });
});
