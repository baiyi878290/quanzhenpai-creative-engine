/**
 * 全崽 P2 门禁（纯 Node，不起窗口）
 *
 * 覆盖 P2 四个工作包里的三个可离线验证的部分：
 *  - 符号索引：按语言抽定义、行号正确、搜索排序、目录跳过、缓存生效；
 *  - 行内补全：FIM 直出 / 模型不支持时降级为上下文补全 / 探测结果缓存 / 文本清洗；
 *  - 设置持久化：补全探测结果能落盘、坏值回退。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setLlmFetch } from '../src/llm.ts';
import { Completer, NO_PROBE, buildChatPrompt, sanitizeCompletion, setCompleteFetch } from '../src/quanzai/complete.ts';
import { PatchQueue } from '../src/quanzai/patchQueue.ts';
import { PluginStore } from '../src/quanzai/plugins/loader.ts';
import { readQzSettings, writeQzSettings } from '../src/quanzai/settings.ts';
import { SymbolStore, buildSymbolIndex, extractSymbols, searchSymbols } from '../src/quanzai/symbols.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p2-gate-'));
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

function tmpDir(tag = 'd') {
  const dir = path.join(TMP, `${tag}${++seed}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function write(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

const names = (entries) => entries.map((entry) => `${entry.kind}:${entry.name}@${entry.line}`);

// ═══ 1. 符号索引 ═══
console.log('\n── 符号索引 ──');

await check('TypeScript：抽出函数 / 类 / 接口 / 类型 / 常量 / 箭头函数', () => {
  const text = [
    'import x from "y";',
    'export function alpha() {}',
    'export const beta = 1;',
    'export const gamma = () => 1;',
    'export const delta = async (a) => a;',
    'export class Epsilon {}',
    'export interface Zeta {',
    'export type Eta = string;',
    'export enum Theta { A }',
    'const inner = 2;',
  ].join('\n');
  const found = names(extractSymbols('a.ts', text));
  assert.ok(found.includes('function:alpha@2'), found.join(','));
  assert.ok(found.includes('const:beta@3'), found.join(','));
  assert.ok(found.includes('function:gamma@4'), found.join(','));
  assert.ok(found.includes('function:delta@5'), found.join(','));
  assert.ok(found.includes('class:Epsilon@6'), found.join(','));
  assert.ok(found.includes('interface:Zeta@7'), found.join(','));
  assert.ok(found.includes('type:Eta@8'), found.join(','));
  assert.ok(found.includes('enum:Theta@9'), found.join(','));
  assert.ok(found.includes('const:inner@10'), found.join(','));
});

await check('Python：def / class / 模块级常量', () => {
  const found = names(extractSymbols('a.py', 'import os\n\nasync def fetch():\n    pass\n\nclass Client:\n    pass\nMAX_SIZE = 3\n'));
  assert.ok(found.includes('function:fetch@3'), found.join(','));
  assert.ok(found.includes('class:Client@6'), found.join(','));
  assert.ok(found.includes('const:MAX_SIZE@8'), found.join(','));
});

await check('Go：func（含方法接收者）/ type struct / interface', () => {
  const text = 'package m\n\nfunc Run() {}\nfunc (s *Svc) Do() {}\ntype Item struct {\ntype Reader interface {\ntype ID string\n';
  const found = names(extractSymbols('a.go', text));
  assert.ok(found.includes('function:Run@3'), found.join(','));
  assert.ok(found.includes('function:Do@4'), found.join(','));
  assert.ok(found.includes('struct:Item@5'), found.join(','));
  assert.ok(found.includes('interface:Reader@6'), found.join(','));
  assert.ok(found.includes('type:ID@7'), found.join(','));
});

await check('Rust：fn / struct / enum / trait', () => {
  const text = 'pub fn run() {}\nasync fn later() {}\npub struct Foo;\npub enum Kind {}\npub trait Doer {}\n';
  const found = names(extractSymbols('a.rs', text));
  assert.ok(found.includes('function:run@1'), found.join(','));
  assert.ok(found.includes('function:later@2'), found.join(','));
  assert.ok(found.includes('struct:Foo@3'), found.join(','));
  assert.ok(found.includes('enum:Kind@4'), found.join(','));
  assert.ok(found.includes('trait:Doer@5'), found.join(','));
});

await check('Java / Kotlin：class / interface / fun', () => {
  const java = names(extractSymbols('A.java', 'public class A {\n  public void go() {\n}\nprivate interface B {}\n'));
  assert.ok(java.includes('class:A@1'), java.join(','));
  assert.ok(java.some((item) => item.startsWith('function:go@2')), java.join(','));
  const kotlin = names(extractSymbols('A.kt', 'class K\nfun hello() {}\nsuspend fun later() {}\n'));
  assert.ok(kotlin.includes('class:K@1'), kotlin.join(','));
  assert.ok(kotlin.includes('function:hello@2'), kotlin.join(','));
  assert.ok(kotlin.includes('function:later@3'), kotlin.join(','));
});

await check('C# / PHP / Ruby：class / interface / function / def', () => {
  const cs = names(extractSymbols('A.cs', 'public sealed class C {\npublic interface I {}\npublic enum E {}\n'));
  assert.ok(cs.includes('class:C@1'), cs.join(','));
  assert.ok(cs.includes('interface:I@2'), cs.join(','));
  const php = names(extractSymbols('a.php', '<?php\nfinal class P {\npublic function run() {\n'));
  assert.ok(php.includes('class:P@2'), php.join(','));
  assert.ok(php.includes('function:run@3'), php.join(','));
  const rb = names(extractSymbols('a.rb', 'module M\n  class C\n  def go?\n'));
  assert.ok(rb.includes('module:M@1'), rb.join(','));
  assert.ok(rb.includes('class:C@2'), rb.join(','));
  assert.ok(rb.includes('function:go?@3'), rb.join(','));
});

await check('Elixir / Swift / Dart / Scala / C：至少各抽出一条', () => {
  assert.ok(names(extractSymbols('a.ex', 'defmodule M do\ndef run do\n')).some((item) => item.startsWith('module:M@1')));
  assert.ok(names(extractSymbols('a.swift', 'struct S {\nfunc go() {\n')).includes('struct:S@1'));
  assert.ok(names(extractSymbols('a.dart', 'class D {\nvoid run() {\n')).includes('class:D@1'));
  assert.ok(names(extractSymbols('a.scala', 'object O {\ndef go() {\n')).includes('module:O@1'));
  assert.ok(names(extractSymbols('a.c', 'struct Item {\nint main(void) {\n')).some((item) => item.startsWith('function:main@2')));
});

await check('注释与字符串里的「定义」不会被当成定义', () => {
  const text = ['// function fake() {}', '# function fake2() {}', '/* class Fake {} */', 'function real() {}'].join('\n');
  const found = names(extractSymbols('a.ts', text));
  assert.equal(found.length, 1, found.join(','));
  assert.ok(found[0].startsWith('function:real@4'), found.join(','));
});

await check('行号是 1 基，与 read_file 的显示口径一致', () => {
  const found = extractSymbols('a.ts', 'a\nb\nfunction third() {}\n');
  assert.equal(found[0].line, 3);
});

await check('不认识的扩展名返回空数组，不硬猜', () => {
  assert.deepEqual(extractSymbols('a.txt', 'function x() {}'), []);
  assert.deepEqual(extractSymbols('a.md', 'class X'), []);
});

await check('建索引：跳过 node_modules / dist / .git，收进真实源码', () => {
  const root = tmpDir('idx');
  write(root, 'src/a.ts', 'export function real() {}\n');
  write(root, 'node_modules/x/index.ts', 'export function fake() {}\n');
  write(root, 'dist/out.ts', 'export function built() {}\n');
  write(root, '.git/hook.ts', 'export function hooks() {}\n');
  const index = buildSymbolIndex(root);
  const found = index.entries.map((entry) => entry.name);
  assert.ok(found.includes('real'), found.join(','));
  assert.equal(found.includes('fake'), false, '不该收 node_modules');
  assert.equal(found.includes('built'), false, '不该收 dist');
  assert.equal(found.includes('hooks'), false, '不该收 .git');
  assert.ok(index.files >= 1);
});

await check('搜索：完全同名排在前缀命中前，前缀命中排在子串前', () => {
  const index = {
    entries: [
      { name: 'loadAll', kind: 'function', relPath: 'b.ts', line: 9 },
      { name: 'load', kind: 'function', relPath: 'a.ts', line: 3 },
      { name: 'reload', kind: 'function', relPath: 'c.ts', line: 7 },
    ],
    files: 3,
    truncated: false,
    builtAt: Date.now(),
  };
  const hits = searchSymbols(index, 'load');
  assert.deepEqual(hits.map((hit) => hit.name), ['load', 'loadAll', 'reload']);
});

await check('搜索：空查询不返回任何东西，limit 生硬截断', () => {
  const index = {
    entries: Array.from({ length: 10 }, (_, i) => ({ name: `fn${i}`, kind: 'function', relPath: `f${i}.ts`, line: 1 })),
    files: 10,
    truncated: false,
    builtAt: Date.now(),
  };
  assert.deepEqual(searchSymbols(index, '   '), []);
  assert.equal(searchSymbols(index, 'fn', 3).length, 3);
});

await check('SymbolStore：同一工作区第二次搜索走缓存（不重建索引）', () => {
  const root = tmpDir('cache');
  write(root, 'a.ts', 'export function one() {}\n');
  const store = new SymbolStore(root);
  const first = store.get();
  const second = store.get();
  assert.equal(first.builtAt, second.builtAt, '没有改文件却重建了索引');
  const third = store.get(true);
  assert.ok(third.builtAt >= first.builtAt);
});

await check('SymbolStore：文件变化后指纹变化会重建', async () => {
  const root = tmpDir('cache2');
  write(root, 'a.ts', 'export function one() {}\n');
  const store = new SymbolStore(root);
  const first = store.get();
  await new Promise((resolve) => setTimeout(resolve, 8));
  fs.writeFileSync(path.join(root, 'b.ts'), 'export function two() {}\n', 'utf8');
  const second = store.get();
  assert.ok(second.builtAt > first.builtAt, '新增文件后没有重建索引');
  assert.ok(second.entries.some((entry) => entry.name === 'two'));
});

// ═══ 2. 补全文本清洗 ═══
console.log('\n── 补全文本清洗 ──');

const input = { relPath: 'a.ts', prefix: 'const a = 1;\nfunction add(x, y) {', suffix: '\n}\nconst b = 2;' };

await check('清洗：剥掉 Markdown 围栏', () => {
  const text = sanitizeCompletion('```ts\n  return x + y;\n```', input);
  assert.equal(text, '  return x + y;');
});

await check('清洗：去掉 FIM 特殊标记', () => {
  assert.equal(sanitizeCompletion('<|fim_middle|>return 1;<|endoftext|>', input), 'return 1;');
});

await check('清洗：模型把光标前最后一行又抄一遍时去掉重复', () => {
  const text = sanitizeCompletion('function add(x, y) {\n  return x + y;', input);
  assert.equal(text, '  return x + y;', text);
});

await check('清洗：尾部与光标后内容重复时去掉重复', () => {
  const text = sanitizeCompletion('  return x + y;\n}\nconst b = 2;', input);
  assert.equal(text, '  return x + y;', text);
});

await check('清洗：纯空白结果视为没有补全', () => {
  assert.equal(sanitizeCompletion('   \n\t\n', input), '');
  assert.equal(sanitizeCompletion('```\n```', input), '');
});

await check('清洗：超长补全被截断到 1200 字符', () => {
  const text = sanitizeCompletion('x'.repeat(3000), input);
  assert.equal(text.length, 1200);
});

await check('降级提示词：把光标前后都标出来，并要求只输出插入内容', () => {
  const prompt = buildChatPrompt(input);
  assert.ok(prompt.includes('const a = 1;'), prompt);
  assert.ok(prompt.includes('const b = 2;'), prompt);
  assert.ok(prompt.includes('光标前'), prompt);
  assert.ok(prompt.includes('只输出'), prompt);
});

// ═══ 3. 补全：FIM 与降级 ═══
console.log('\n── 补全：FIM 与降级 ──');

const LLM = { baseUrl: 'https://fake.local/v1', apiKey: 'sk-test', model: 'fake-model', temperature: 0.2 };

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** 记录调用次数，方便断言「已探测不支持后不再打 FIM」 */
function fimFetch(status) {
  const calls = { count: 0, urls: [] };
  const impl = async (url) => {
    calls.count++;
    calls.urls.push(String(url));
    if (status === 200) return jsonResponse(200, { choices: [{ text: '  return x + y;' }] });
    return jsonResponse(status, { error: 'not supported' });
  };
  return { impl, calls };
}

function chatFetch(reply) {
  const calls = { count: 0 };
  const impl = async () => {
    calls.count++;
    return jsonResponse(200, { choices: [{ message: { role: 'assistant', content: reply } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  };
  return { impl, calls };
}

await check('FIM 可用：走 /completions 直出，探测结果记为 supported', async () => {
  const fim = fimFetch(200);
  setCompleteFetch(fim.impl);
  const completer = new Completer({ llm: LLM, probe: NO_PROBE });
  const outcome = await completer.run(input);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.mode, 'fim');
  assert.equal(outcome.text, '  return x + y;');
  assert.equal(outcome.note, null);
  assert.equal(outcome.probe.supported, true);
  assert.equal(fim.calls.urls[0], 'https://fake.local/v1/completions');
});

await check('FIM 返回 404：自动降级为上下文补全，并在 note 里说清原因', async () => {
  const fim = fimFetch(404);
  const chatStub = chatFetch('  return x + y;');
  setCompleteFetch(fim.impl);
  setLlmFetch(chatStub.impl);
  const outcome = await new Completer({ llm: LLM, probe: NO_PROBE }).run(input);
  assert.equal(outcome.mode, 'chat');
  assert.equal(outcome.ok, true);
  // chat 接口会把首行缩进 trim 掉，降级路径按光标行缩进对齐（此处光标行无缩进）
  assert.equal(outcome.text, 'return x + y;');
  assert.ok(outcome.note.includes('不支持 FIM'), outcome.note);
  assert.equal(outcome.probe.supported, false);
  assert.equal(chatStub.calls.count, 1);
});

await check('降级补全：按光标所在行的缩进对齐，插进去不会贴边', async () => {
  setCompleteFetch(fimFetch(404).impl);
  setLlmFetch(chatFetch('return x + y;').impl);
  const indented = { relPath: 'a.ts', prefix: 'function add(x, y) {\n    ', suffix: '\n}' };
  const outcome = await new Completer({ llm: LLM, probe: NO_PROBE }).run(indented);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.text, '    return x + y;');
});

await check('已确认不支持：不再白打一次 FIM 请求，直接走上下文补全', async () => {
  const fim = fimFetch(200);
  const chatStub = chatFetch('  return 1;');
  setCompleteFetch(fim.impl);
  setLlmFetch(chatStub.impl);
  const probe = { supported: false, checkedAt: '2027-01-01T00:00:00.000Z', reason: 'HTTP 404' };
  const outcome = await new Completer({ llm: LLM, probe }).run(input);
  assert.equal(fim.calls.count, 0, '不该再请求 FIM');
  assert.equal(outcome.mode, 'chat');
  assert.ok(outcome.note.includes('HTTP 404'), outcome.note);
});

await check('FIM 401：不误判为「不支持」，报错原文透出', async () => {
  setCompleteFetch(fimFetch(401).impl);
  const outcome = await new Completer({ llm: LLM, probe: NO_PROBE }).run(input);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.mode, 'fim');
  assert.ok(String(outcome.error).includes('401'), outcome.error);
  assert.equal(outcome.probe.supported, null, '认证失败不能记成不支持 FIM');
});

await check('降级路径也失败时：ok=false 且带原文，不返回半截内容', async () => {
  setCompleteFetch(fimFetch(404).impl);
  setLlmFetch(async () => jsonResponse(500, { error: 'boom' }));
  const outcome = await new Completer({ llm: LLM, probe: NO_PROBE }).run(input);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.text, '');
  assert.ok(outcome.error && outcome.error.length > 0, '没有带错误原文');
});

await check('模型返回空补全：ok=false 并给出说明，不插入空串', async () => {
  setCompleteFetch(async () => jsonResponse(200, { choices: [{ text: '   ' }] }));
  const outcome = await new Completer({ llm: LLM, probe: NO_PROBE }).run(input);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.text, '');
  assert.ok(String(outcome.note).includes('没有给出补全'), outcome.note);
});

// ═══ 4. 设置持久化 ═══
console.log('\n── 设置持久化 ──');

await check('设置：没写过时 completion 是「尚未探测」', () => {
  const dir = tmpDir('set1');
  const settings = readQzSettings(dir);
  assert.equal(settings.completion.fimSupported, null);
  assert.equal(settings.completion.reason, '尚未探测');
});

await check('设置：写过的探测结果会落盘并可读回', () => {
  const dir = tmpDir('set2');
  writeQzSettings(dir, { completion: { fimSupported: false, checkedAt: '2027-01-01T00:00:00.000Z', reason: 'HTTP 404' } });
  const settings = readQzSettings(dir);
  assert.equal(settings.completion.fimSupported, false);
  assert.equal(settings.completion.reason, 'HTTP 404');
});

await check('设置：坏值（字符串 / 缺失）回退为 null，不让界面以为探测过', () => {
  const dir = tmpDir('set3');
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ llm: {}, completion: { fimSupported: 'yes', checkedAt: 1, reason: '' } }),
    'utf8',
  );
  const settings = readQzSettings(dir);
  assert.equal(settings.completion.fimSupported, null);
  assert.equal(settings.completion.checkedAt, '');
  assert.equal(settings.completion.reason, '尚未探测');
});

await check('设置：只改 llm 时不会把补全探测结果抹掉', () => {
  const dir = tmpDir('set4');
  writeQzSettings(dir, { completion: { fimSupported: true, checkedAt: '2027-01-01T00:00:00.000Z', reason: 'FIM 可用' } });
  writeQzSettings(dir, { llm: { model: 'another-model' } });
  assert.equal(readQzSettings(dir).completion.fimSupported, true);
});

// ═══ 5. 编辑器入队的安全边界 ═══
console.log('\n── 编辑器入队 ──');

await check('入队：编辑器保存走 stageWrite，越界路径被拦下', () => {
  const root = tmpDir('stage');
  write(root, 'a.ts', 'old\n');
  const queue = new PatchQueue(root);
  const abs = queue.resolveTarget('a.ts');
  const entry = queue.stageWrite(abs, 'new\n');
  assert.equal(entry.kind, 'update');
  assert.equal(entry.after, 'new\n');
  assert.equal(fs.readFileSync(path.join(root, 'a.ts'), 'utf8'), 'old\n', '暂存阶段不该碰磁盘');
  assert.throws(() => queue.resolveTarget('../escape.ts'), /工作区|越界|outside/i);
});

// ═══ 6. 插件本地安装（P2 本地市场）═══
console.log('\n── 插件本地安装 ──');

function writePlugin(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.cjs'), 'exports.run = async () => "ok";\n', 'utf8');
}

function makeStore() {
  const base = tmpDir('plugins');
  return new PluginStore({ pluginsDir: path.join(base, 'plugins'), stateFile: path.join(base, 'state.json'), appVersion: '0.1.0' });
}

const GOOD_PLUGIN = {
  schema: 'qz-plugin/1',
  id: 'hello-qz',
  name: 'Hello 全崽',
  version: '0.1.0',
  main: 'index.cjs',
  capabilities: { tools: [{ name: 'hello_world', description: '打个招呼', parameters: { type: 'object', properties: {}, required: [] } }] },
  permissions: { fs: 'none', shell: false, net: [] },
};

await check('安装：合法目录被复制进插件目录并可列出', () => {
  const store = makeStore();
  const src = path.join(TMP, 'src-plugin-ok');
  writePlugin(src, GOOD_PLUGIN);
  const result = store.installFrom(src);
  assert.equal(result.ok, true, result.errors.join('；'));
  assert.equal(result.id, 'hello-qz');
  const installed = store.list().find((entry) => entry.id === 'hello-qz');
  assert.ok(installed, '装完没出现在列表里');
  assert.equal(installed.status, 'ok');
  assert.equal(fs.existsSync(path.join(store.dir, 'hello-qz', 'index.cjs')), true);
  assert.equal(store.active().length, 1);
});

await check('安装：清单不合法时一个字节都不复制', () => {
  const store = makeStore();
  const src = path.join(TMP, 'src-plugin-bad');
  writePlugin(src, { ...GOOD_PLUGIN, id: 'Hello', schema: 'wrong/1' });
  const result = store.installFrom(src);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length >= 2, result.errors.join('；'));
  assert.equal(fs.existsSync(path.join(store.dir, 'Hello')), false);
  assert.equal(fs.existsSync(path.join(store.dir, 'hello-qz')), false);
});

await check('安装：声明了工具但没写 main 会被拒（与文档口径一致）', () => {
  const store = makeStore();
  const src = path.join(TMP, 'src-plugin-nomain');
  const manifest = { ...GOOD_PLUGIN, id: 'no-main' };
  delete manifest.main;
  writePlugin(src, manifest);
  const result = store.installFrom(src);
  assert.equal(result.ok, false);
  assert.ok(result.errors.join('；').includes('main'), result.errors.join('；'));
});

await check('安装：重名默认不覆盖，显式 overwrite 才覆盖', () => {
  const store = makeStore();
  const first = path.join(TMP, 'src-plugin-v1');
  writePlugin(first, GOOD_PLUGIN);
  assert.equal(store.installFrom(first).ok, true);

  const second = path.join(TMP, 'src-plugin-v2');
  writePlugin(second, { ...GOOD_PLUGIN, version: '0.2.0' });
  const refused = store.installFrom(second);
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.join('；').includes('已存在'), refused.errors.join('；'));

  const overwritten = store.installFrom(second, { overwrite: true });
  assert.equal(overwritten.ok, true, overwritten.errors.join('；'));
  assert.equal(store.list().find((entry) => entry.id === 'hello-qz').manifest.version, '0.2.0');
});

await check('安装：版本不兼容的插件会被标成 incompatible 而不是静默消失', () => {
  const store = makeStore();
  const src = path.join(TMP, 'src-plugin-engine');
  writePlugin(src, { ...GOOD_PLUGIN, id: 'needs-new-engine', engines: { quanzai: '>=9.0.0' } });
  const result = store.installFrom(src);
  assert.equal(result.ok, true, result.errors.join('；'));
  const entry = store.list().find((item) => item.id === 'needs-new-engine');
  assert.equal(entry.status, 'incompatible');
  assert.ok(String(entry.reason).includes('9.0.0'), entry.reason);
});

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  // 清理失败不影响结论
}

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exit(1);
