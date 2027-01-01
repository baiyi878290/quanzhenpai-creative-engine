/**
 * 专家团注入缓存门禁（S6 / C4）
 *
 * 10 条跑 injectCache.ts 的真实逻辑（命中、隔离、失效、LRU、统计），
 * 3 条静态断言 runtime 真的用上了它、键里带了包版本、模块本身不依赖 electron/fs。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InjectCache, packCacheKey } from '../src/desktop/assistant/injectCache.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

check('同会话同文本：第二次命中，判定函数只跑一次', () => {
  const cache = new InjectCache();
  let calls = 0;
  const build = () => { calls += 1; return { level: 2, block: '岗位块' }; };
  cache.route('s1', 'pack@1', '写一个分镜', build);
  const second = cache.route('s1', 'pack@1', '写一个分镜', build);
  assert.equal(calls, 1, '第二次不应重算');
  assert.equal(second.block, '岗位块');
  assert.deepEqual(cache.stats(), { hits: 1, misses: 1, entries: 1 });
});

check('不同会话不共享路由结果（避免把 A 会话的判定串给 B）', () => {
  const cache = new InjectCache();
  let calls = 0;
  const build = () => { calls += 1; return { level: 1 }; };
  cache.route('s1', 'pack@1', '同一句话', build);
  cache.route('s2', 'pack@1', '同一句话', build);
  assert.equal(calls, 2);
  assert.equal(cache.stats().hits, 0);
});

check('换包即失效：包键不同就不复用（版本/根目录变了不许串用）', () => {
  const cache = new InjectCache();
  let calls = 0;
  const build = () => { calls += 1; return { level: 3 }; };
  cache.route('s1', 'pack@1', '同一句话', build);
  cache.route('s1', 'pack@2', '同一句话', build);
  assert.equal(calls, 2);
});

check('岗位块按「包 + 层级 + 岗位」命中，与用户原话无关', () => {
  const cache = new InjectCache();
  let calls = 0;
  const build = () => { calls += 1; return '[岗位注入] 分镜师'; };
  const first = cache.block('pack@1', 2, 'storyboard-director', build);
  const second = cache.block('pack@1', 2, 'storyboard-director', build);
  assert.equal(calls, 1);
  assert.equal(first, second);
  cache.block('pack@1', 1, 'storyboard-director', build);
  assert.equal(calls, 2, '层级不同应另算');
});

check('知识库预读按 会话 + 包 + 文本 命中', () => {
  const cache = new InjectCache();
  let calls = 0;
  const build = () => { calls += 1; return '[知识库预读] xxx'; };
  cache.prefetch('s1', 'pack@1', '台词翻译', build);
  cache.prefetch('s1', 'pack@1', '台词翻译', build);
  cache.prefetch('s1', 'pack@1', '别的任务', build);
  assert.equal(calls, 2);
});

check('clearSession 只清该会话的路由/预读，不动岗位块与其它会话', () => {
  const cache = new InjectCache();
  cache.route('s1', 'pack@1', 'a', () => 1);
  cache.prefetch('s1', 'pack@1', 'a', () => 2);
  cache.route('s2', 'pack@1', 'a', () => 3);
  cache.block('pack@1', 1, 'director', () => 4);
  const removed = cache.clearSession('s1');
  assert.equal(removed, 2);
  assert.equal(cache.stats().entries, 2, 's2 的路由与岗位块应保留');
});

check('上限淘汰最久未用的键（先访问的先进垃圾箱）', () => {
  const cache = new InjectCache(2);
  cache.route('s1', 'pack@1', 'a', () => 'A');
  cache.route('s1', 'pack@1', 'b', () => 'B');
  // 访问一次 a，使其成为"最近使用"
  cache.route('s1', 'pack@1', 'a', () => 'A');
  cache.route('s1', 'pack@1', 'c', () => 'C');
  assert.equal(cache.stats().entries, 2);
  let rebuilt = 0;
  cache.route('s1', 'pack@1', 'a', () => { rebuilt += 1; return 'A'; });
  assert.equal(rebuilt, 0, 'a 刚被访问过，不该被淘汰');
  let bRebuilt = 0;
  cache.route('s1', 'pack@1', 'b', () => { bRebuilt += 1; return 'B'; });
  assert.equal(bRebuilt, 1, 'b 最久未用，应已被淘汰');
});

check('命中返回的是同一个值引用（大块文本不做无意义的复制）', () => {
  const cache = new InjectCache();
  const payload = { block: 'x'.repeat(1000) };
  const first = cache.route('s1', 'pack@1', 't', () => payload);
  const second = cache.route('s1', 'pack@1', 't', () => ({ block: 'other' }));
  assert.equal(second, first);
});

check('stats 与 clear 口径一致', () => {
  const cache = new InjectCache();
  cache.route('s1', 'pack@1', 'a', () => 1);
  cache.route('s1', 'pack@1', 'a', () => 1);
  assert.deepEqual(cache.stats(), { hits: 1, misses: 1, entries: 1 });
  cache.clear();
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, entries: 0 });
});

check('packCacheKey 带根目录与版本，空包给占位符', () => {
  assert.equal(packCacheKey({ root: 'D:/pack', version: '0.3.2' }), 'D:/pack@0.3.2');
  assert.equal(packCacheKey(null), '-');
  assert.notEqual(packCacheKey({ root: 'D:/pack', version: '1' }), packCacheKey({ root: 'D:/pack', version: '2' }));
});

check('runtime 真的在用缓存，并把命中数写进日志', () => {
  const runtime = read('src/desktop/assistant/runtime.ts');
  assert.match(runtime, /new InjectCache\(/);
  assert.match(runtime, /this\.injectCache\.prefetch\(/);
  assert.match(runtime, /this\.injectCache\.route\(/);
  assert.match(runtime, /注入缓存=\$\{cacheStats\.hits\}/);
});

check('injectCache.ts 是纯逻辑（不读盘、不依赖 electron）', () => {
  const src = read('src/desktop/assistant/injectCache.ts');
  assert.ok(!/node:fs|electron/.test(src), '不应读盘或依赖 electron');
  assert.ok(!/from '\.\.\//.test(src), '不应依赖上层模块');
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
