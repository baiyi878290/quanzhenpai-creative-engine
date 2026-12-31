/**
 * MCP 常驻会话与外部 CLI 的集成验证。
 *
 * 为什么自带夹具：不依赖外网与第三方 server，用最小 stdio MCP 实现即可覆盖
 * 握手 / tools/list / tools/call，还能顺带验证 Windows 下 .cmd 包装这条曾经必挂的路径。
 *
 * 运行：npx tsx scripts/verify-mcp-cli.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` :: ${detail}`}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-mcp-'));
const serverPath = path.join(tmp, 'fixture-server.mjs');
const cmdPath = path.join(tmp, 'fixture-mcp.cmd');

// 最小 stdio MCP server：只实现验证需要的三个方法
fs.writeFileSync(serverPath, `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0.0.1' } } });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'echo back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } });
    return;
  }
  if (msg.method === 'tools/call') {
    const text = (msg.params && msg.params.arguments && msg.params.arguments.text) || '';
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + text }] } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`, 'utf8');
// .cmd 夹具：模拟 npx / 全局 CLI 在 Windows 上的真实形态
fs.writeFileSync(cmdPath, `@echo off\r\nnode "${serverPath}"\r\n`, 'utf8');

const mcp = await import('file:///F:/mCodex-Studio/src/desktop/mcpSession.ts');
const cli = await import('file:///F:/mCodex-Studio/src/desktop/cliInstaller.ts');

const isWin = process.platform === 'win32';

// ── 1. Windows 命令解析 ──
const cmdSpec = mcp.resolveSpawnSpec(cmdPath, ['a b', 'c']);
check('Windows 下 .cmd 被包装成 cmd.exe /c',
  !isWin || (/cmd\.exe$/i.test(cmdSpec.file) && cmdSpec.args.includes('/c')),
  JSON.stringify(cmdSpec));
const exeSpec = mcp.resolveSpawnSpec('node', ['-v']);
check('非壳命令保持原样直连', exeSpec.file === 'node' && exeSpec.args.length === 1, JSON.stringify(exeSpec));

const manager = new mcp.McpSessionManager(path.join(tmp, 'mcp-data'));
const waitReady = async (id, timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = manager.listStates().find((item) => item.id === id);
    if (state && (state.status === 'ready' || state.status === 'error')) return state;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return manager.listStates().find((item) => item.id === id) || null;
};

try {
  // ── 2. 诊断接口：直接 node 启动 ──
  const direct = await manager.testConnection({ command: process.execPath, args: serverPath });
  check('testConnection 对 node 直启夹具握手成功', direct.ok && (direct.tools || []).includes('echo'),
    JSON.stringify(direct).slice(0, 200));

  // ── 3. 诊断接口：.cmd 启动（修复前必 ENOENT）──
  const viaCmd = await manager.testConnection({ command: cmdPath });
  check('testConnection 经 .cmd 包装也能握手（Windows 修复）', viaCmd.ok && (viaCmd.tools || []).includes('echo'),
    JSON.stringify(viaCmd).slice(0, 240));

  // ── 4. 常驻会话 + 工具调用全链路 ──
  const config = manager.upsert({ name: 'fixture', command: process.execPath, args: serverPath, enabled: true });
  // upsert 只落配置，常驻会话要显式 start（应用启动时由 startEnabled 统一拉起）
  await manager.start(config.id);
  const ready = await waitReady(config.id);
  check('常驻会话进入 ready', Boolean(ready) && ready.status === 'ready', JSON.stringify(ready).slice(0, 200));
  check('工具清单含 echo', manager.tools(config.id).some((tool) => tool.name === 'echo'),
    JSON.stringify(manager.tools(config.id).map((tool) => tool.name)));
  let called = null;
  let callError = '';
  try {
    called = await manager.callTool(config.id, 'echo', { text: 'hi' });
  } catch (error) {
    callError = String((error && error.message) || error);
  }
  check('callTool 返回夹具结果', JSON.stringify(called || {}).includes('echo:hi'), callError || JSON.stringify(called).slice(0, 200));

  // ── 5. 失败路径：错误信息要能看出原因 ──
  const missing = await manager.testConnection({ command: 'definitely-not-a-real-cmd-xyz' });
  check('命令不存在时返回可读错误', !missing.ok && Boolean(missing.error) && missing.error.length > 0,
    JSON.stringify(missing).slice(0, 200));

  // ── 6. CLI 侧：状态与白名单 ──
  const status = await cli.cliStatus();
  check('cliStatus 返回结构化状态', typeof status.found === 'boolean' && ['path', 'npx'].includes(status.via),
    JSON.stringify(status));
  const blocked = await cli.runCli('-rf /', { command: 'rm' });
  check('白名单外命令被拒绝执行', blocked.code === -1 && /白名单/.test(blocked.stderr), JSON.stringify(blocked).slice(0, 160));

  // ── 7. 已安装原生二进制时，跑真实只读命令（查余额）；未安装则跳过而不是误报失败 ──
  if (status.found) {
    const version = await cli.runCli('--version', { timeoutMs: 30000 });
    check('真实 CLI 版本可读', version.code === 0 && /\d+\.\d+\.\d+/.test(version.stdout), version.stdout.slice(0, 80));
    const credits = await cli.runCli('get-credit-balance', { timeoutMs: 60000 });
    check('真实命令 get-credit-balance 返回余额',
      credits.code === 0 && /total_remain_amount/.test(credits.stdout), JSON.stringify(credits).slice(0, 200));
  } else {
    console.log('SKIP 未检测到小云雀 CLI，跳过真实命令用例');
  }
} finally {
  manager.shutdownAll();
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join(' / ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
