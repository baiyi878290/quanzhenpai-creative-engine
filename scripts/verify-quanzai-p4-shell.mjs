/**
 * 全崽 P4 外壳门禁（Electron + CDP + 本地市场服务，真机）
 *
 * 验证市场在真实窗口里的完整链路：
 *  - 设置抽屉里有市场区块，初始没有受信任发布者；
 *  - 拉取索引后能看到条目与「发布者未信任」；
 *  - 未信任时点安装被拒（并提示指纹），信任后同样的操作能装上；
 *  - 受信任列表真的落在 userData 里，插件真的进了插件目录。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'dist-quanzai', 'main.cjs');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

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

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function cdpClient(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const callId = ++id;
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(new Error(`CDP ${method} 超时`));
      }, 60000);
      pending.set(callId, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      ws.send(JSON.stringify({ id: callId, method, params }));
    });
  return {
    ready,
    send,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate 失败');
      return response.result?.result?.value;
    },
  };
}

async function waitForPage(port, matcher, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) }).then((res) => res.json());
      const page = pages.find((item) => matcher(item.url || ''));
      if (page) return page;
    } catch {
      /* 等启动 */
    }
    await sleep(400);
  }
  return null;
}

async function waitUntil(cdp, expression, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await cdp.evaluate(expression);
    if (predicate(last)) return last;
    await sleep(300);
  }
  return last;
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

async function main() {
  if (!fs.existsSync(ENTRY)) {
    console.log('FAIL 缺少 dist-quanzai/main.cjs，请先执行 npm run build:quanzai');
    process.exit(1);
  }
  if (!fs.existsSync(EXE)) {
    console.log('FAIL 找不到 electron 可执行文件');
    process.exit(1);
  }

  // 造一个市场：私钥现生成，公钥随索引发出去（模拟第三方发布者）
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const manifest = {
    schema: 'qz-plugin/1',
    id: 'p4-market-demo',
    name: 'P4 市场插件',
    version: '0.1.0',
    main: 'index.cjs',
    capabilities: { tools: [{ name: 'p4_hello', description: '示例工具', parameters: { type: 'object', properties: {} } }] },
    permissions: { fs: 'none', shell: false, net: [] },
  };
  const files = { 'plugin.json': `${JSON.stringify(manifest, null, 2)}\n`, 'index.cjs': 'exports.run = async () => "p4 ok";\n' };
  const canonical = (value) => {
    const walk = (input) => {
      if (Array.isArray(input)) return input.map(walk);
      if (input && typeof input === 'object') {
        const out = {};
        for (const key of Object.keys(input).sort()) {
          if (input[key] === undefined) continue;
          out[key] = walk(input[key]);
        }
        return out;
      }
      return input;
    };
    return JSON.stringify(walk(value));
  };
  const entry = {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: 'P4 门禁用示例插件',
    publisherKey: spki,
    files: Object.entries(files).map(([rel, content]) => ({ path: rel, sha256: sha256(content) })),
    signature: '',
  };
  const { signature: _ignored, ...unsigned } = entry;
  entry.signature = crypto.sign(null, Buffer.from(canonical(unsigned), 'utf8'), privateKey).toString('base64');

  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (url === '/market.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ schema: 'qz-market/1', updatedAt: new Date().toISOString(), baseUrl: `http://127.0.0.1:${port}/files`, entries: [entry] }));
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
  const indexUrl = `http://127.0.0.1:${port}/market.json`;

  const debugPort = await freePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p4-shell-'));
  const child = spawn(
    EXE,
    [ENTRY, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--remote-debugging-port=${debugPort}`],
    { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, QZ_USER_DATA: userData } },
  );

  let cdp;
  try {
    const page = await waitForPage(debugPort, (url) => url.includes('quanzai.html'));
    if (!page) throw new Error('编码窗口未在 30 秒内开放调试页面');
    cdp = cdpClient(page.webSocketDebuggerUrl);
    await cdp.ready;
    await sleep(1200);

    check('设置抽屉里有市场区块', await cdp.evaluate("Boolean(document.getElementById('qzMarketUrl') && document.getElementById('qzMarketFetch'))"));
    const trusted0 = await cdp.evaluate('window.quanzai.marketTrusted()');
    check('初始没有受信任的发布者', Array.isArray(trusted0?.keys) && trusted0.keys.length === 0, JSON.stringify(trusted0));

    // 拉取索引
    await cdp.evaluate("document.getElementById('qzSettingsBtn').click()");
    await sleep(500);
    await cdp.evaluate(`
      document.getElementById('qzMarketUrl').value = ${JSON.stringify(indexUrl)};
      document.getElementById('qzMarketFetch').click();
    `);
    const marketText = await waitUntil(
      cdp,
      "document.getElementById('qzMarketList').textContent",
      (text) => String(text).includes('P4 市场插件'),
      20000,
    );
    check('拉取后市场列表出现条目', String(marketText).includes('P4 市场插件'), String(marketText).slice(0, 160));
    check('未信任时标出「发布者未信任」', String(marketText).includes('发布者未信任'), String(marketText).slice(0, 160));

    // 未信任直接安装：必须被拒
    await cdp.evaluate("Array.from(document.querySelectorAll('#qzMarketList button')).find((b) => b.textContent === '安装').click()");
    const refused = await waitUntil(
      cdp,
      "document.getElementById('qzStatus').textContent",
      (text) => String(text).includes('未被信任') || String(text).includes('安装失败'),
      20000,
    );
    check('未信任时安装被拒，并提示指纹', String(refused).includes('未被信任') && String(refused).includes(keyFingerprintOf(spki)), String(refused).slice(0, 200));

    // 信任发布者后重新拉取
    await cdp.evaluate("Array.from(document.querySelectorAll('#qzMarketList button')).find((b) => b.textContent === '信任此发布者').click()");
    const trustedText = await waitUntil(
      cdp,
      "document.getElementById('qzMarketList').textContent",
      (text) => String(text).includes('发布者已信任'),
      20000,
    );
    check('信任后标签变为「发布者已信任」', String(trustedText).includes('发布者已信任'), String(trustedText).slice(0, 160));
    check('受信任列表落盘', fs.existsSync(path.join(userData, 'market-trusted.json')));

    // 再安装：应成功
    await cdp.evaluate("Array.from(document.querySelectorAll('#qzMarketList button')).find((b) => b.textContent === '安装').click()");
    const installed = await waitUntil(
      cdp,
      "document.getElementById('qzStatus').textContent",
      (text) => String(text).includes('已安装') || String(text).includes('安装失败'),
      30000,
    );
    check('信任后安装成功', String(installed).includes('已安装'), String(installed).slice(0, 200));
    check('插件文件真的落到了插件目录', fs.readFileSync(path.join(userData, 'plugins', 'p4-market-demo', 'index.cjs'), 'utf8').includes('p4 ok'));
    const pluginIds = await cdp.evaluate('window.quanzai.pluginsList().then((list) => list.map((item) => item.id))');
    check('插件列表里出现市场装的插件', Array.isArray(pluginIds) && pluginIds.includes('p4-market-demo'), JSON.stringify(pluginIds));

    try {
      await cdp.send('Browser.close');
    } catch {
      /* 连接已断开 */
    }
    for (let i = 0; i < 40 && child.exitCode === null; i += 1) await sleep(250);
    check('关闭后进程退出（不残留）', child.exitCode !== null, `exitCode=${child.exitCode}`);
  } finally {
    cdp?.close();
    if (child.exitCode === null) child.kill();
    await new Promise((resolve) => server.close(resolve));
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch {
      // 占用中交给系统
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

/** 与主进程同一口径的指纹（sha256(SPKI) 前 16 hex，4-4-4-4） */
function keyFingerprintOf(spkiBase64) {
  const hex = sha256(Buffer.from(spkiBase64, 'base64'));
  return hex.slice(0, 16).match(/.{4}/g).join('-');
}

main().catch((err) => {
  console.log(`FAIL P4 外壳门禁异常 → ${err && err.message ? err.message : err}`);
  console.log(`\nPASS ${pass} / FAIL ${fail + 1}`);
  process.exit(1);
});
