/**
 * 全崽门禁（纯 Node，不启动 Electron）
 *
 * 覆盖：设置导入与打码、补丁队列与 diff、写入包装、工作区、会话存储、agent 运行时。
 * 模型一律用 setLlmFetch 注入假实现，绝不联网，也不把 mock 结果当真实模型已验证。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setLlmFetch } from '../src/llm.ts';
import { Approval } from '../src/safety.ts';
import { PatchQueue, diffStat, unifiedDiff } from '../src/quanzai/patchQueue.ts';
import { applyEdit, withPatchQueue } from '../src/quanzai/patchTools.ts';
import { QzRuntime } from '../src/quanzai/runtime.ts';
import { QzSessionStore } from '../src/quanzai/sessions.ts';
import {
  DEFAULT_LLM,
  importLlmFromQuanFrame,
  maskKey,
  publicSettings,
  readQzSettings,
  writeQzSettings,
} from '../src/quanzai/settings.ts';
import { detectProject, readFileSafe, readTree, resolveIn } from '../src/quanzai/workspace.ts';
import { toolsFor } from '../src/tools/index.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-gate-'));
let seq = 0;

function fresh(name) {
  const dir = path.join(TMP, `${name}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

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

function ctxOf(root) {
  return { root, approval: new Approval('auto', async () => 'y'), readOnly: false, maxOutput: 24000 };
}

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const text of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function waitFor(predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`等待超时（${timeoutMs}ms）`));
      }
    }, 20);
  });
}

const realFetch = globalThis.fetch;

// ── settings ──
await check('settings：空目录回退默认值', () => {
  const s = readQzSettings(fresh('st'));
  assert.equal(s.llm.baseUrl, DEFAULT_LLM.baseUrl);
  assert.equal(s.llm.model, DEFAULT_LLM.model);
});

await check('settings：保存后能原样读回', () => {
  const dir = fresh('st');
  writeQzSettings(dir, { llm: { ...DEFAULT_LLM, baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-1234567890', model: 'deepseek-chat' } });
  const s = readQzSettings(dir);
  assert.equal(s.llm.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(s.llm.apiKey, 'sk-1234567890');
  assert.equal(s.llm.model, 'deepseek-chat');
});

await check('settings：原子写不留 .tmp 残留', () => {
  const dir = fresh('st');
  writeQzSettings(dir, { llm: DEFAULT_LLM });
  assert.equal(fs.existsSync(path.join(dir, 'settings.json.tmp')), false);
});

await check('settings：baseUrl 规范化（去尾斜杠与 /chat/completions）', () => {
  const dir = fresh('st');
  writeQzSettings(dir, { llm: { ...DEFAULT_LLM, baseUrl: 'https://x.dev/v1/chat/completions/' } });
  assert.equal(readQzSettings(dir).llm.baseUrl, 'https://x.dev/v1');
});

await check('settings：maskKey 只露头尾且不含原文中间段', () => {
  const masked = maskKey('sk-abcdefghijklmn');
  assert.equal(masked, 'sk-***klmn');
  assert.equal(masked.includes('abcdefghij'), false);
});

await check('settings：publicSettings 不把 apiKey 原文递给渲染层', () => {
  const pub = publicSettings({ llm: { ...DEFAULT_LLM, apiKey: 'sk-secret-value-1234' } });
  assert.equal(JSON.stringify(pub).includes('sk-secret-value-1234'), false);
  assert.equal(pub.hasKey, true);
  assert.equal(pub.apiKeyMasked, 'sk-***1234');
});

await check('settings：从全帧引擎导入 llm 成功', () => {
  const appData = fresh('appdata');
  fs.mkdirSync(path.join(appData, 'mCodex'), { recursive: true });
  fs.writeFileSync(
    path.join(appData, 'mCodex', 'settings.json'),
    JSON.stringify({ apiConfigs: { llm: { baseUrl: 'https://ark.cn/v1', apiKey: 'ark-key', model: 'doubao-pro' } } }),
  );
  const dir = fresh('st');
  const result = importLlmFromQuanFrame(appData, dir);
  assert.equal(result.ok, true);
  const s = readQzSettings(dir);
  assert.equal(s.llm.baseUrl, 'https://ark.cn/v1');
  assert.equal(s.llm.model, 'doubao-pro');
  assert.equal(s.importedFrom, 'mCodex');
});

await check('settings：已导入过不再覆盖用户后来的修改', () => {
  const appData = fresh('appdata');
  fs.mkdirSync(path.join(appData, 'mCodex'), { recursive: true });
  fs.writeFileSync(
    path.join(appData, 'mCodex', 'settings.json'),
    JSON.stringify({ apiConfigs: { llm: { baseUrl: 'https://old.dev/v1', apiKey: 'old' } } }),
  );
  const dir = fresh('st');
  importLlmFromQuanFrame(appData, dir);
  writeQzSettings(dir, { llm: { ...DEFAULT_LLM, apiKey: 'my-own-key', baseUrl: 'https://mine.dev/v1' } });
  const again = importLlmFromQuanFrame(appData, dir);
  assert.equal(again.ok, false);
  assert.equal(readQzSettings(dir).llm.apiKey, 'my-own-key');
});

// ── patchQueue / diff ──
await check('patchQueue：stageWrite 后磁盘内容不变', () => {
  const root = fresh('pq');
  fs.writeFileSync(path.join(root, 'a.txt'), 'old\n');
  const queue = new PatchQueue(root);
  queue.stageWrite(path.join(root, 'a.txt'), 'new\n');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'old\n');
  assert.equal(queue.size(), 1);
});

await check('patchQueue：新建文件标记 create，已有文件标记 update', () => {
  const root = fresh('pq');
  fs.writeFileSync(path.join(root, 'a.txt'), 'x\n');
  const queue = new PatchQueue(root);
  assert.equal(queue.stageWrite(path.join(root, 'a.txt'), 'y\n').kind, 'update');
  assert.equal(queue.stageWrite(path.join(root, 'n.txt'), 'z\n').kind, 'create');
});

await check('unifiedDiff：含文件头与 hunk 头', () => {
  const diff = unifiedDiff('src/a.ts', 'const a = 1;\n', 'const a = 2;\n');
  assert.ok(diff.includes('--- a/src/a.ts'), diff);
  assert.ok(diff.includes('+++ b/src/a.ts'), diff);
  assert.ok(/@@ -\d+,\d+ \+\d+,\d+ @@/.test(diff), diff);
  assert.ok(diff.includes('-const a = 1;'), diff);
  assert.ok(diff.includes('+const a = 2;'), diff);
});

await check('unifiedDiff：内容无变化时返回空串', () => {
  assert.equal(unifiedDiff('a.ts', 'same\n', 'same\n'), '');
});

await check('diffStat：增删行计数正确', () => {
  const stat = diffStat('--- a/x\n+++ b/x\n@@ -1,1 +1,2 @@\n-old\n+new\n+extra\n');
  assert.equal(stat.added, 2);
  assert.equal(stat.removed, 1);
});

await check('patchQueue：同文件二次暂存合并为一条且保留最初的 before', () => {
  const root = fresh('pq');
  fs.writeFileSync(path.join(root, 'a.txt'), 'v0\n');
  const queue = new PatchQueue(root);
  queue.stageWrite(path.join(root, 'a.txt'), 'v1\n');
  const merged = queue.stageWrite(path.join(root, 'a.txt'), 'v2\n');
  assert.equal(queue.size(), 1);
  assert.equal(merged.before, 'v0\n');
  assert.equal(merged.after, 'v2\n');
  assert.ok(merged.diff.includes('+v2'), merged.diff);
});

await check('patchQueue：越界路径直接抛错', () => {
  const root = fresh('pq');
  const queue = new PatchQueue(root);
  assert.throws(() => queue.stageWrite(path.join(root, '..', 'escape.txt'), 'x'), /越界/);
});

await check('patchQueue：accept 后落盘内容等于 after', () => {
  const root = fresh('pq');
  const queue = new PatchQueue(root);
  const entry = queue.stageWrite(path.join(root, 'n.txt'), 'hello\n');
  const result = queue.accept([entry.id]);
  assert.deepEqual(result.written, ['n.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'n.txt'), 'utf8'), 'hello\n');
  assert.equal(queue.size(), 0);
});

await check('patchQueue：reject 不写盘', () => {
  const root = fresh('pq');
  const queue = new PatchQueue(root);
  const entry = queue.stageWrite(path.join(root, 'n.txt'), 'nope\n');
  assert.equal(queue.reject([entry.id]), 1);
  assert.equal(fs.existsSync(path.join(root, 'n.txt')), false);
});

await check('patchQueue：接受不存在的补丁时回报 failed 而不是静默成功', () => {
  const root = fresh('pq');
  const queue = new PatchQueue(root);
  const result = queue.accept(['p999']);
  assert.equal(result.written.length, 0);
  assert.equal(result.failed.length, 1);
  assert.ok(result.failed[0].error.includes('不存在'));
});

await check('patchQueue：contentOf 优先返回队列里的最新内容', () => {
  const root = fresh('pq');
  fs.writeFileSync(path.join(root, 'a.txt'), 'disk\n');
  const queue = new PatchQueue(root);
  assert.equal(queue.contentOf(path.join(root, 'a.txt')), 'disk\n');
  queue.stageWrite(path.join(root, 'a.txt'), 'staged\n');
  assert.equal(queue.contentOf(path.join(root, 'a.txt')), 'staged\n');
});

// ── patchTools ──
await check('patchTools：包装后 write_file 的 schema 与原工具完全一致', () => {
  const root = fresh('pt');
  const originals = toolsFor(null);
  const wrapped = withPatchQueue(originals, new PatchQueue(root));
  const before = originals.find((t) => t.schema.function.name === 'write_file');
  const after = wrapped.find((t) => t.schema.function.name === 'write_file');
  assert.deepEqual(after.schema, before.schema);
});

await check('patchTools：非写入工具保持原引用（不额外包一层）', () => {
  const root = fresh('pt');
  const originals = toolsFor(null);
  const wrapped = withPatchQueue(originals, new PatchQueue(root));
  const before = originals.find((t) => t.schema.function.name === 'read_file');
  const after = wrapped.find((t) => t.schema.function.name === 'read_file');
  assert.equal(after, before);
});

await check('patchTools：write_file 执行后磁盘未变，回执写明「已暂存补丁」', async () => {
  const root = fresh('pt');
  fs.writeFileSync(path.join(root, 'a.txt'), 'old\n');
  const queue = new PatchQueue(root);
  const wrap = withPatchQueue(toolsFor(null), queue).find((t) => t.schema.function.name === 'write_file');
  const out = await wrap.run({ path: 'a.txt', content: 'new\n' }, ctxOf(root));
  assert.ok(out.includes('已暂存补丁'), out);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'old\n');
});

await check('patchTools：edit_file 基于队列内容做替换且不落盘', async () => {
  const root = fresh('pt');
  fs.writeFileSync(path.join(root, 'a.txt'), 'const a = 1;\n');
  const queue = new PatchQueue(root);
  const wrap = withPatchQueue(toolsFor(null), queue).find((t) => t.schema.function.name === 'edit_file');
  const out = await wrap.run({ path: 'a.txt', old_string: '1', new_string: '2' }, ctxOf(root));
  assert.ok(out.includes('已暂存补丁'), out);
  assert.equal(queue.list()[0].after, 'const a = 2;\n');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'const a = 1;\n');
});

await check('patchTools：edit_file 的 old_string 不唯一时拒绝写入', async () => {
  const root = fresh('pt');
  fs.writeFileSync(path.join(root, 'a.txt'), 'aa\naa\n');
  const queue = new PatchQueue(root);
  const wrap = withPatchQueue(toolsFor(null), queue).find((t) => t.schema.function.name === 'edit_file');
  const out = await wrap.run({ path: 'a.txt', old_string: 'aa', new_string: 'bb' }, ctxOf(root));
  assert.ok(out.includes('不唯一'), out);
  assert.equal(queue.size(), 0);
});

await check('patchTools：applyEdit 支持 replace_all', () => {
  const result = applyEdit('a\na\n', 'a', 'b', true);
  assert.equal(result.ok, true);
  assert.equal(result.content, 'b\nb\n');
});

// ── workspace ──
await check('workspace：文件树忽略 node_modules', () => {
  const root = fresh('ws');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'x');
  const names = readTree(root).map((n) => n.name);
  assert.ok(names.includes('src'), names.join(','));
  assert.equal(names.includes('node_modules'), false);
});

await check('workspace：大文件读取带截断标记', () => {
  const root = fresh('ws');
  fs.writeFileSync(path.join(root, 'big.txt'), 'a'.repeat(2000));
  const file = readFileSafe(root, 'big.txt', 100);
  assert.equal(file.truncated, true);
  assert.equal(file.content.length, 100);
});

await check('workspace：越界读写被拦住', () => {
  const root = fresh('ws');
  assert.throws(() => resolveIn(root, '../outside.txt'), /越界/);
  assert.throws(() => readFileSafe(root, '../outside.txt'), /越界/);
});

await check('workspace：识别 node 项目并给出验证命令', () => {
  const root = fresh('ws');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const project = detectProject(root);
  assert.ok(project.kinds.includes('node'), project.kinds.join(','));
  assert.equal(project.testCommand, 'npm test');
});

// ── sessions ──
await check('sessions：创建、列举、读取', () => {
  const store = new QzSessionStore(fresh('ss'));
  const created = store.create({ title: '第一个', workspace: '/tmp/x' });
  assert.equal(store.list().length, 1);
  assert.equal(store.get(created.id).title, '第一个');
  assert.equal(store.list()[0].messageCount, 0);
});

await check('sessions：追加消息、重命名、删除', () => {
  const store = new QzSessionStore(fresh('ss'));
  const created = store.create({});
  store.append(created.id, { role: 'user', text: '你好' });
  store.append(created.id, { role: 'assistant', text: '在' });
  assert.equal(store.get(created.id).messages.length, 2);
  assert.equal(store.rename(created.id, '改过名').title, '改过名');
  assert.equal(store.remove(created.id), true);
  assert.equal(store.list().length, 0);
});

await check('sessions：消息超过上限时只保留最近 400 条', () => {
  const store = new QzSessionStore(fresh('ss'));
  const created = store.create({});
  for (let i = 0; i < 405; i++) store.append(created.id, { role: 'user', text: `m${i}` });
  const messages = store.get(created.id).messages;
  assert.equal(messages.length, 400);
  assert.equal(messages[messages.length - 1].text, 'm404');
});

await check('sessions：写盘原子化，不留临时文件', () => {
  const dir = fresh('ss');
  const store = new QzSessionStore(dir);
  store.create({});
  const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

// ── runtime（mock 模型，不联网） ──
await check('runtime：流式 delta 有内容且 done.ok 为 true', async () => {
  const root = fresh('rt');
  fs.writeFileSync(path.join(root, 'a.ts'), 'const a = 1;\n');
  const sessions = new QzSessionStore(path.join(root, '.sessions'));
  const queue = new PatchQueue(root);
  const events = [];
  const runtime = new QzRuntime({ llm: { ...DEFAULT_LLM, apiKey: 'k' }, root, queue, sessions, emit: (e) => events.push(e) });
  setLlmFetch(async () => sseResponse(['你好', '，世界']));
  const session = sessions.create({ workspace: root });
  const { runId } = runtime.send(session.id, '打个招呼');
  await waitFor(() => events.some((e) => e.type === 'done' && e.runId === runId), 15000);
  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.ok(text.length > 0, '没有收到 delta 事件');
  const done = events.find((e) => e.type === 'done');
  assert.equal(done.ok, true);
  assert.ok(String(done.text).length > 0);
  assert.equal(sessions.get(session.id).messages.some((m) => m.role === 'assistant'), true);
});

await check('runtime：notice 事件里没有残留 ANSI 转义', async () => {
  const root = fresh('rt');
  const sessions = new QzSessionStore(path.join(root, '.sessions'));
  const queue = new PatchQueue(root);
  const events = [];
  const runtime = new QzRuntime({ llm: { ...DEFAULT_LLM, apiKey: 'k' }, root, queue, sessions, emit: (e) => events.push(e) });
  setLlmFetch(async () => sseResponse(['ok']));
  const session = sessions.create({ workspace: root });
  const { runId } = runtime.send(session.id, '再来一次');
  await waitFor(() => events.some((e) => e.type === 'done' && e.runId === runId), 15000);
  const notices = events.filter((e) => e.type === 'notice').map((e) => e.text);
  assert.equal(notices.some((t) => t.includes('\u001b[')), false);
});

await check('runtime：取消后 done.ok 为 false 且错误是原文', async () => {
  const root = fresh('rt');
  const sessions = new QzSessionStore(path.join(root, '.sessions'));
  const queue = new PatchQueue(root);
  const events = [];
  const runtime = new QzRuntime({ llm: { ...DEFAULT_LLM, apiKey: 'k' }, root, queue, sessions, emit: (e) => events.push(e) });
  setLlmFetch(async (_url, init) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 600);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        const err = new Error('模型请求已取消');
        err.name = 'AbortError';
        reject(err);
      });
    });
    return sseResponse(['太晚了']);
  });
  const session = sessions.create({ workspace: root });
  const { runId } = runtime.send(session.id, '慢一点');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(runtime.cancel(runId), true);
  await waitFor(() => events.some((e) => e.type === 'done' && e.runId === runId), 15000);
  const done = events.find((e) => e.type === 'done');
  assert.equal(done.ok, false);
  assert.ok(String(done.error).includes('取消'), `错误未透传原文：${done.error}`);
});

await check('runtime：模型返回 401 时错误里带真实状态码', async () => {
  const root = fresh('rt');
  const sessions = new QzSessionStore(path.join(root, '.sessions'));
  const queue = new PatchQueue(root);
  const events = [];
  const runtime = new QzRuntime({ llm: { ...DEFAULT_LLM, apiKey: 'k' }, root, queue, sessions, emit: (e) => events.push(e) });
  setLlmFetch(async () => new Response('{"error":"bad key"}', { status: 401, statusText: 'Unauthorized' }));
  const session = sessions.create({ workspace: root });
  const { runId } = runtime.send(session.id, '会失败');
  await waitFor(() => events.some((e) => e.type === 'done' && e.runId === runId), 15000);
  const done = events.find((e) => e.type === 'done');
  assert.equal(done.ok, false);
  assert.ok(String(done.error).includes('401'), `错误未带状态码：${done.error}`);
});

setLlmFetch(realFetch);
fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exit(1);
