/**
 * 全崽 P4 门禁（纯 Node + 本地 HTTP 服务，不联网）
 *
 * 覆盖 P4 的「市场可浏览与安装；签名校验生效」：
 *  - 索引格式校验、规范化序列化（签名载荷稳定）；
 *  - 签名校验：条目被改一个字就验不过；
 *  - 发布者信任：未信任不装，信任后才装；
 *  - 逐文件下载 + sha256 校验：哈希不符时一个文件都不落盘；
 *  - 安装成功后插件真的出现在 PluginStore 里，临时目录不残留。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalJson,
  entryStatus,
  isValidPublicKey,
  keyFingerprint,
  parseIndex,
  sha256Hex,
  signedPayload,
  verifyEntrySignature,
} from '../src/quanzai/market/index.ts';
import { MarketClient } from '../src/quanzai/market/client.ts';
import { MarketStore } from '../src/quanzai/market/store.ts';
import { PluginStore } from '../src/quanzai/plugins/loader.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p4-gate-'));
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

// ── 造一对密钥与一个可被安装的插件包 ──
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

const PLUGIN_MANIFEST = {
  schema: 'qz-plugin/1',
  id: 'market-demo',
  name: '市场示例插件',
  version: '0.1.0',
  main: 'index.cjs',
  capabilities: { tools: [{ name: 'market_hello', description: '打个招呼', parameters: { type: 'object', properties: {} } }] },
  permissions: { fs: 'none', shell: false, net: [] },
};
const ENTRY_CODE = 'exports.run = async () => "市场插件已运行";\n';
const pluginFiles = {
  'plugin.json': `${JSON.stringify(PLUGIN_MANIFEST, null, 2)}\n`,
  'index.cjs': ENTRY_CODE,
};

function makeEntry(overrides = {}) {
  const files = Object.entries(pluginFiles).map(([rel, content]) => ({ path: rel, sha256: sha256Hex(content) }));
  const entry = {
    id: 'market-demo',
    name: '市场示例插件',
    version: '0.1.0',
    description: '用于 P4 门禁的示例',
    publisherKey: spki,
    files,
    signature: '',
    ...overrides,
  };
  entry.signature = crypto.sign(null, Buffer.from(signedPayload(entry), 'utf8'), privateKey).toString('base64');
  return entry;
}

/** 起一个只服务索引与文件的小服务，测真实的 HTTP 路径 */
async function serve(entry, files = pluginFiles) {
  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (url === '/market.json') {
      const index = {
        schema: 'qz-market/1',
        updatedAt: new Date().toISOString(),
        baseUrl: `http://127.0.0.1:${port}/files`,
        entries: [{ ...entry, files: entry.files.map((file) => ({ ...file })) }],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(index));
      return;
    }
    const rel = url.replace(/^\/files\//, '');
    if (files[rel] !== undefined) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(files[rel]);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, port, indexUrl: `http://127.0.0.1:${port}/market.json`, baseUrl: `http://127.0.0.1:${port}/files` };
}

function makeStore(entry) {
  const userData = tmpDir('userdata');
  const plugins = new PluginStore({ pluginsDir: path.join(userData, 'plugins'), stateFile: path.join(userData, 'state.json'), appVersion: '0.1.0' });
  const store = new MarketStore({ userDataDir: userData, plugins });
  return { userData, plugins, store };
}

// ═══ 1. 规范化序列化与哈希 ═══
console.log('\n── 规范化序列化 ──');

await check('规范化：键序不同的对象序列化结果一致', () => {
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.equal(canonicalJson({ nested: { x: 1, y: 2 } }), canonicalJson({ nested: { y: 2, x: 1 } }));
});

await check('规范化：数组保序（顺序是语义的一部分）', () => {
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
});

await check('规范化：undefined 字段被剔除，不产生键', () => {
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
});

await check('sha256：已知输入的哈希值正确', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

await check('公钥指纹：4-4-4-4 格式，且同一公钥稳定', () => {
  const a = keyFingerprint(spki);
  const b = keyFingerprint(spki);
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
});

await check('公钥校验：ed25519 SPKI 通过，垃圾串被拒', () => {
  assert.equal(isValidPublicKey(spki), true);
  assert.equal(isValidPublicKey('not-a-key'), false);
  assert.equal(isValidPublicKey(''), false);
});

// ═══ 2. 索引校验 ═══
console.log('\n── 索引校验 ──');

await check('索引：合法索引通过并解析出条目', () => {
  const parsed = parseIndex({
    schema: 'qz-market/1',
    updatedAt: '2027-01-01T00:00:00.000Z',
    baseUrl: 'http://127.0.0.1:1/files',
    entries: [makeEntry()],
  });
  assert.equal(parsed.ok, true, parsed.errors && parsed.errors.join('；'));
  assert.equal(parsed.index.entries.length, 1);
  assert.equal(parsed.index.entries[0].id, 'market-demo');
});

await check('索引：schema 错直接判坏', () => {
  const parsed = parseIndex({ schema: 'other/1', baseUrl: 'http://x/y', entries: [] });
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.join('；').includes('qz-market/1'), parsed.errors.join('；'));
});

await check('索引：清单里没有 plugin.json 时拒绝', () => {
  const entry = makeEntry();
  entry.files = entry.files.filter((file) => file.path !== 'plugin.json');
  const parsed = parseIndex({ schema: 'qz-market/1', baseUrl: 'http://x/y', entries: [entry] });
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.join('；').includes('plugin.json'), parsed.errors.join('；'));
});

await check('索引：文件路径越界被拒', () => {
  const entry = makeEntry();
  entry.files = [...entry.files, { path: '../evil.cjs', sha256: sha256Hex('x') }];
  const parsed = parseIndex({ schema: 'qz-market/1', baseUrl: 'http://x/y', entries: [entry] });
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.join('；').includes('路径非法'), parsed.errors.join('；'));
});

await check('索引：sha256 不是 64 位十六进制时拒绝', () => {
  const entry = makeEntry();
  entry.files = [{ path: 'plugin.json', sha256: 'abc' }];
  const parsed = parseIndex({ schema: 'qz-market/1', baseUrl: 'http://x/y', entries: [entry] });
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.join('；').includes('sha256'), parsed.errors.join('；'));
});

// ═══ 3. 签名校验 ═══
console.log('\n── 签名校验 ──');

await check('签名：有效条目验签通过', () => {
  assert.equal(verifyEntrySignature(makeEntry()).ok, true);
});

await check('签名：改插件名后验签失败（条目不可被篡改）', () => {
  const entry = makeEntry();
  entry.name = '被改过的名字';
  const result = verifyEntrySignature(entry);
  assert.equal(result.ok, false);
  assert.ok(result.reason.includes('签名'), result.reason);
});

await check('签名：偷偷换掉某个文件的哈希也会被验签拦住', () => {
  const entry = makeEntry();
  entry.files = entry.files.map((file) => (file.path === 'index.cjs' ? { ...file, sha256: sha256Hex('后门代码') } : file));
  assert.equal(verifyEntrySignature(entry).ok, false);
});

await check('签名：公钥不是 ed25519 时明确拒绝', () => {
  const entry = makeEntry({ publisherKey: 'bm90LWEta2V5' });
  const result = verifyEntrySignature(entry);
  assert.equal(result.ok, false);
  assert.ok(result.reason.includes('公钥'), result.reason);
});

await check('条目状态：未信任时报 trusted=false，且带指纹', () => {
  const status = entryStatus(makeEntry(), []);
  assert.equal(status.trusted, false);
  assert.equal(status.signatureOk, true);
  assert.equal(status.fingerprint, keyFingerprint(spki));
});

await check('条目状态：信任后 trusted=true', () => {
  const status = entryStatus(makeEntry(), [keyFingerprint(spki)]);
  assert.equal(status.trusted, true);
});

// ═══ 4. 真实 HTTP 拉取与下载 ═══
console.log('\n── HTTP 拉取与下载 ──');

const served = await serve(makeEntry());
try {
  await check('客户端：能拉取并解析真实索引', async () => {
    const result = await new MarketClient().fetchIndex(served.indexUrl);
    assert.equal(result.ok, true, result.errors && result.errors.join('；'));
    assert.equal(result.index.entries.length, 1);
    assert.equal(result.index.baseUrl, served.baseUrl);
  });

  await check('客户端：索引 404 时给出明确错误', async () => {
    const result = await new MarketClient().fetchIndex(`http://127.0.0.1:${served.port}/nope.json`);
    assert.equal(result.ok, false);
    assert.ok(result.errors.join('；').includes('404'), result.errors.join('；'));
  });

  await check('客户端：下载并通过哈希校验', async () => {
    const target = tmpDir('dl');
    const result = await new MarketClient().download(makeEntry(), served.baseUrl, target);
    assert.equal(result.ok, true, result.errors && result.errors.join('；'));
    assert.equal(fs.readFileSync(path.join(target, 'index.cjs'), 'utf8'), ENTRY_CODE);
  });

  await check('客户端：哈希不匹配时失败，且不落下被篡改的文件', async () => {
    const target = tmpDir('dl-bad');
    const entry = makeEntry();
    entry.files = entry.files.map((file) => (file.path === 'index.cjs' ? { ...file, sha256: sha256Hex('别的代码') } : file));
    const result = await new MarketClient().download(entry, served.baseUrl, target);
    assert.equal(result.ok, false);
    assert.ok(result.errors.join('；').includes('sha256'), result.errors.join('；'));
    assert.equal(fs.existsSync(path.join(target, 'index.cjs')), false, '校验不过的文件不该落盘');
  });

  await check('客户端：文件 404 时失败并说清是哪个文件', async () => {
    const target = tmpDir('dl-404');
    const entry = makeEntry();
    entry.files = [...entry.files, { path: 'missing.cjs', sha256: sha256Hex('x') }];
    const result = await new MarketClient().download(entry, served.baseUrl, target);
    assert.equal(result.ok, false);
    assert.ok(result.errors.join('；').includes('missing.cjs'), result.errors.join('；'));
  });

  // ═══ 5. 信任与安装 ═══
  console.log('\n── 信任与安装 ──');

  await check('信任：合法公钥加入受信任列表，重复信任幂等', () => {
    const { store } = makeStore();
    const first = store.trust(spki, '门禁发布者');
    assert.equal(first.ok, true);
    assert.equal(first.fingerprint, keyFingerprint(spki));
    store.trust(spki, '门禁发布者');
    assert.equal(store.readTrusted().length, 1);
  });

  await check('信任：非法公钥被拒', () => {
    const { store } = makeStore();
    const result = store.trust('bad-key');
    assert.equal(result.ok, false);
    assert.equal(store.readTrusted().length, 0);
  });

  await check('取消信任：能移除已信任的发布者', () => {
    const { store } = makeStore();
    store.trust(spki, 'x');
    const removed = store.untrust(keyFingerprint(spki));
    assert.equal(removed.removed, 1);
    assert.equal(store.readTrusted().length, 0);
  });

  await check('安装：发布者未被信任时拒绝，并提示指纹', async () => {
    const { store, plugins } = makeStore();
    const result = await store.install(makeEntry(), served.baseUrl);
    assert.equal(result.ok, false);
    assert.ok(result.errors.join('；').includes('未被信任'), result.errors.join('；'));
    assert.ok(result.errors.join('；').includes(keyFingerprint(spki)), result.errors.join('；'));
    assert.equal(plugins.list().length, 0);
  });

  await check('安装：签名被篡改时拒绝（即使发布者已信任）', async () => {
    const { store, plugins } = makeStore();
    store.trust(spki, 'x');
    const entry = makeEntry();
    entry.name = '改过的名字';
    const result = await store.install(entry, served.baseUrl);
    assert.equal(result.ok, false);
    assert.ok(result.errors.join('；').includes('签名'), result.errors.join('；'));
    assert.equal(plugins.list().length, 0);
  });

  await check('安装：信任后能装上，插件出现在列表里且文件正确', async () => {
    const { store, plugins, userData } = makeStore();
    store.trust(spki, '门禁发布者');
    const result = await store.install(makeEntry(), served.baseUrl);
    assert.equal(result.ok, true, result.errors.join('；'));
    const list = plugins.list();
    assert.equal(list.length, 1, JSON.stringify(list.map((item) => item.id)));
    assert.equal(list[0].id, 'market-demo');
    assert.equal(list[0].status, 'ok');
    assert.equal(fs.readFileSync(path.join(userData, 'plugins', 'market-demo', 'index.cjs'), 'utf8'), ENTRY_CODE);
  });

  await check('安装：临时目录不残留（失败的半截插件不会留在插件目录里）', async () => {
    const { store, userData } = makeStore();
    store.trust(spki, 'x');
    await store.install(makeEntry(), served.baseUrl);
    const leftovers = fs.readdirSync(path.join(userData, 'plugins')).filter((name) => name.startsWith('.market-tmp-'));
    assert.deepEqual(leftovers, []);
  });

  await check('安装：市场拉取结果里的条目状态可用于界面直接渲染', async () => {
    const { store } = makeStore();
    store.trust(spki, 'x');
    const result = await store.fetchIndex(served.indexUrl);
    assert.equal(result.ok, true, result.errors && result.errors.join('；'));
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].trusted, true);
    assert.equal(result.entries[0].signatureOk, true);
  });
} finally {
  await new Promise((resolve) => served.server.close(resolve));
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  // 清理失败不影响结论
}

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exit(1);
