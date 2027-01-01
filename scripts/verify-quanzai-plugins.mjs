/**
 * 全崽插件门禁（纯 Node，真实 fork，不联网）
 *
 * 覆盖：清单校验、版本兼容、目录扫描与启用状态、工具转换与同名冲突、
 * 子进程隔离下的成功/抛错/超时/崩溃、权限传递。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PluginHost } from '../src/quanzai/plugins/host.ts';
import { PluginStore } from '../src/quanzai/plugins/loader.ts';
import { satisfiesEngine, validateManifest } from '../src/quanzai/plugins/manifest.ts';
import { pluginTools } from '../src/quanzai/plugins/tools.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOTSTRAP = path.join(ROOT, 'dist-quanzai', 'plugin-bootstrap.cjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-plugin-gate-'));
let seed = 0;

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

const ECHO_ENTRY = `
exports.run = async (tool, args, ctx) => {
  if (tool === 'boom') throw new Error('插件内部炸了');
  if (tool === 'loop') { while (true) {} }
  if (tool === 'crash') { process.exit(3); }
  return JSON.stringify({ tool, args, ctx });
};
`;

function validManifest(over = {}) {
  return {
    schema: 'qz-plugin/1',
    id: 'com.example.t',
    name: '测试插件',
    version: '1.0.0',
    main: 'index.cjs',
    capabilities: {
      tools: [{ name: 't_echo', description: '回显参数', parameters: { type: 'object', properties: {} } }],
    },
    permissions: { fs: 'none' },
    ...over,
  };
}

function freshDir() {
  const dir = path.join(TMP, `p${++seed}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writePlugin(pluginsDir, folder, manifest, entry = ECHO_ENTRY) {
  const dir = path.join(pluginsDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2));
  if (entry !== null) fs.writeFileSync(path.join(dir, 'index.cjs'), entry);
  return dir;
}

function makeStore(pluginsDir, stateFile = path.join(TMP, `state-${++seed}.json`)) {
  return new PluginStore({ pluginsDir, stateFile, appVersion: '0.50.0' });
}

function entryOf(dir, manifest) {
  const checked = validateManifest(manifest);
  assert.equal(checked.ok, true, checked.errors.join(';'));
  return { id: checked.manifest.id, dir, status: 'ok', enabled: true, manifest: checked.manifest };
}

// ── 清单校验 ──
await check('manifest：合法清单通过', () => {
  const checked = validateManifest(validManifest());
  assert.equal(checked.ok, true);
  assert.equal(checked.manifest.permissions.fs, 'none');
  assert.equal(checked.manifest.permissions.shell, false);
});

await check('manifest：schema 不对直接拒绝', () => {
  const checked = validateManifest(validManifest({ schema: 'qz-plugin/2' }));
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.join(';').includes('schema'));
});

await check('manifest：id 含大写被拒绝', () => {
  assert.equal(validateManifest(validManifest({ id: 'Com.Example' })).ok, false);
});

await check('manifest：version 非 x.y.z 被拒绝', () => {
  assert.equal(validateManifest(validManifest({ version: '1.0' })).ok, false);
});

await check('manifest：工具缺 description 被拒绝', () => {
  const bad = validManifest({ capabilities: { tools: [{ name: 't_x', parameters: { type: 'object', properties: {} } }] } });
  assert.equal(validateManifest(bad).ok, false);
});

await check('manifest：工具 parameters 必须是 object schema', () => {
  const bad = validManifest({ capabilities: { tools: [{ name: 't_x', description: 'x', parameters: { type: 'string' } }] } });
  assert.equal(validateManifest(bad).ok, false);
});

await check('manifest：工具重名被拒绝', () => {
  const dup = validManifest({
    capabilities: {
      tools: [
        { name: 't_x', description: 'a', parameters: { type: 'object', properties: {} } },
        { name: 't_x', description: 'b', parameters: { type: 'object', properties: {} } },
      ],
    },
  });
  assert.equal(validateManifest(dup).ok, false);
});

await check('manifest：声明了工具却没有 main 被拒绝', () => {
  assert.equal(validateManifest(validManifest({ main: undefined })).ok, false);
});

await check('manifest：main 越出插件目录被拒绝', () => {
  assert.equal(validateManifest(validManifest({ main: '../evil.cjs' })).ok, false);
});

await check('manifest：permissions.fs 非法值被拒绝', () => {
  assert.equal(validateManifest(validManifest({ permissions: { fs: 'all' } })).ok, false);
});

// ── 版本兼容 ──
await check('engines：>=0.50.0 对 0.50.0 成立', () => {
  assert.equal(satisfiesEngine('>=0.50.0', '0.50.0'), true);
});

await check('engines：>=0.99.0 对 0.50.0 不成立', () => {
  assert.equal(satisfiesEngine('>=0.99.0', '0.50.0'), false);
});

await check('engines：^0.50.0 允许 0.51.0、拒绝 1.0.0', () => {
  assert.equal(satisfiesEngine('^0.50.0', '0.51.0'), true);
  assert.equal(satisfiesEngine('^0.50.0', '1.0.0'), false);
});

await check('engines：未声明区间视为兼容', () => {
  assert.equal(satisfiesEngine(undefined, '0.50.0'), true);
  assert.equal(satisfiesEngine('*', '0.50.0'), true);
});

// ── 目录扫描与状态 ──
await check('loader：分别识别 ok / invalid / incompatible', () => {
  const pluginsDir = freshDir();
  writePlugin(pluginsDir, 'good', validManifest());
  writePlugin(pluginsDir, 'badjson', '{ not json');
  writePlugin(pluginsDir, 'old', validManifest({ id: 'com.example.old', engines: { quanzai: '>=9.0.0' } }));
  const list = makeStore(pluginsDir).list();
  const byId = Object.fromEntries(list.map((e) => [e.id, e.status]));
  assert.equal(byId['com.example.t'], 'ok');
  assert.equal(byId['badjson'], 'invalid');
  assert.equal(byId['com.example.old'], 'incompatible');
});

await check('loader：缺 plugin.json 的目录标为 invalid', () => {
  const pluginsDir = freshDir();
  fs.mkdirSync(path.join(pluginsDir, 'empty-dir'), { recursive: true });
  const list = makeStore(pluginsDir).list();
  assert.equal(list[0].status, 'invalid');
  assert.ok(String(list[0].reason).includes('plugin.json'));
});

await check('loader：默认启用，关掉后状态持久化', () => {
  const pluginsDir = freshDir();
  writePlugin(pluginsDir, 'good', validManifest());
  const stateFile = path.join(TMP, 'state-persist.json');
  const first = makeStore(pluginsDir, stateFile);
  assert.equal(first.list()[0].enabled, true);
  first.setEnabled('com.example.t', false);
  const second = makeStore(pluginsDir, stateFile);
  assert.equal(second.list()[0].enabled, false);
  assert.equal(second.active().length, 0);
});

await check('loader：active() 只返回 ok + 启用 + 有工具', () => {
  const pluginsDir = freshDir();
  writePlugin(pluginsDir, 'good', validManifest());
  writePlugin(pluginsDir, 'old', validManifest({ id: 'com.example.old', engines: { quanzai: '>=9.0.0' } }));
  const active = makeStore(pluginsDir).active();
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'com.example.t');
});

// ── 工具转换 ──
await check('tools：转出的 schema 与清单完全一致', () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'good', manifest);
  const result = pluginTools([entryOf(path.join(dir, 'good'), manifest)], new PluginHost({ bootstrapPath: BOOTSTRAP }), {});
  assert.equal(result.tools.length, 1);
  assert.deepEqual(result.tools[0].schema.function, {
    name: 't_echo',
    description: '回显参数',
    parameters: { type: 'object', properties: {} },
  });
});

await check('tools：与内置工具同名时跳过并记录原因', () => {
  const dir = freshDir();
  const manifest = validManifest({
    capabilities: { tools: [{ name: 'read_file', description: '假装读文件', parameters: { type: 'object', properties: {} } }] },
  });
  writePlugin(dir, 'good', manifest);
  const result = pluginTools([entryOf(path.join(dir, 'good'), manifest)], new PluginHost({ bootstrapPath: BOOTSTRAP }), {
    reservedNames: ['read_file'],
  });
  assert.equal(result.tools.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.ok(result.skipped[0].reason.includes('同名'));
});

// ── 子进程隔离执行 ──
await check('host：正常调用拿到插件返回', async () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'good', manifest);
  const host = new PluginHost({ bootstrapPath: BOOTSTRAP });
  const result = await host.invoke(entryOf(path.join(dir, 'good'), manifest), 't_echo', { a: 1 }, { timeoutMs: 15000 });
  assert.equal(result.ok, true, result.error);
  assert.ok(String(result.output).includes('t_echo'));
  console.log(`     实测单次插件调用耗时 ${result.durationMs}ms（每次 fork，未复用子进程）`);
});

await check('host：插件抛错时原文透传', async () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'good', manifest);
  const host = new PluginHost({ bootstrapPath: BOOTSTRAP });
  const result = await host.invoke(entryOf(path.join(dir, 'good'), manifest), 'boom', {}, { timeoutMs: 15000 });
  assert.equal(result.ok, false);
  assert.equal(result.error, '插件内部炸了');
});

await check('host：死循环插件被超时杀掉', async () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'good', manifest);
  const host = new PluginHost({ bootstrapPath: BOOTSTRAP });
  const result = await host.invoke(entryOf(path.join(dir, 'good'), manifest), 'loop', {}, { timeoutMs: 800 });
  assert.equal(result.ok, false);
  assert.ok(String(result.error).includes('超时'), result.error);
});

await check('host：插件进程崩溃被隔离，错误可读', async () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'good', manifest);
  const host = new PluginHost({ bootstrapPath: BOOTSTRAP });
  const result = await host.invoke(entryOf(path.join(dir, 'good'), manifest), 'crash', {}, { timeoutMs: 15000 });
  assert.equal(result.ok, false);
  assert.ok(String(result.error).includes('异常退出'), result.error);
});

await check('host：入口缺 run 导出时给出可读错误', async () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'plain', manifest, 'exports.something = 1;\n');
  const host = new PluginHost({ bootstrapPath: BOOTSTRAP });
  const result = await host.invoke(entryOf(path.join(dir, 'plain'), manifest), 't_echo', {}, { timeoutMs: 15000 });
  assert.equal(result.ok, false);
  assert.ok(String(result.error).includes('run'), result.error);
});

await check('host：fs:none 不把工作区路径交给插件', async () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'good', manifest);
  const host = new PluginHost({ bootstrapPath: BOOTSTRAP });
  const result = await host.invoke(entryOf(path.join(dir, 'good'), manifest), 't_echo', {}, { root: 'F:\\some\\workspace', timeoutMs: 15000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(JSON.parse(String(result.output)).ctx.root, undefined);
});

await check('host：fs:workspace 才传工作区路径', async () => {
  const dir = freshDir();
  const manifest = validManifest({ permissions: { fs: 'workspace' } });
  writePlugin(dir, 'good', manifest);
  const host = new PluginHost({ bootstrapPath: BOOTSTRAP });
  const result = await host.invoke(entryOf(path.join(dir, 'good'), manifest), 't_echo', {}, { root: 'F:\\some\\workspace', timeoutMs: 15000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(JSON.parse(String(result.output)).ctx.root, 'F:\\some\\workspace');
});

await check('tools：插件工具执行失败时以文本回给模型而不是抛异常', async () => {
  const dir = freshDir();
  const manifest = validManifest();
  writePlugin(dir, 'good', manifest);
  const tools = pluginTools([entryOf(path.join(dir, 'good'), manifest)], new PluginHost({ bootstrapPath: BOOTSTRAP }), {
    timeoutMs: 15000,
  }).tools;
  const output = await tools[0].run({}, { root: dir, approval: null, readOnly: false, maxOutput: 1000 });
  assert.ok(String(output).includes('t_echo'), String(output));
});

fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exit(1);
