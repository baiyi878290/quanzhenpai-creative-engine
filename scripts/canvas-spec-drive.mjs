/**
 * 参照画布驱动（开发期工具）：进入新建画布 → 打开“添加节点”菜单 → 打印选项，
 * 可选地点击某个选项创建节点，供 canvas-spec-capture 采集节点级规格。
 *
 * 用法：
 *   node scripts/canvas-spec-drive.mjs --port=9333 --dump          只打印当前页面的按钮与菜单选项
 *   node scripts/canvas-spec-drive.mjs --port=9333 --new --dump    先点“新建画布”再打印
 *   node scripts/canvas-spec-drive.mjs --port=9333 --pick=文本     创建指定节点
 */
const args = Object.fromEntries(
  process.argv.slice(2).filter((item) => item.startsWith('--')).map((item) => {
    const [key, ...rest] = item.replace(/^--/, '').split('=');
    return [key, rest.length ? rest.join('=') : '1'];
  }),
);
const PORT = Number(args.port || 9333);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const callId = ++id;
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 超时`)); }, 20000);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    close: () => ws.close(),
    send,
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate 失败');
      return response.result?.result?.value;
    },
    click: async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
  };
}

const allElsHelper = `
  const allEls = () => {
    const out = []; const seen = new Set();
    const visit = (node) => {
      if (!node || out.length > 8000) return;
      for (const el of node.querySelectorAll('*')) {
        if (seen.has(el)) continue; seen.add(el); out.push(el);
        if (el.shadowRoot) visit(el.shadowRoot);
        if (el.tagName === 'IFRAME') { try { if (el.contentDocument) visit(el.contentDocument); } catch {} }
      }
    };
    visit(document); return out;
  };
`;

async function clickText(client, pattern, exact = false) {
  const box = await client.evaluate(`(() => {
    ${allElsHelper}
    const els = allEls().filter((el) => el.offsetParent !== null && ((el.textContent || '').trim() || el.getAttribute('aria-label') || el.getAttribute('title')));
    const matched = els.filter((node) => {
      const t = (node.textContent || '').trim();
      const meta = ((node.getAttribute('aria-label') || '') + ' ' + (node.getAttribute('title') || '')).trim();
      if (meta && new RegExp(${JSON.stringify(pattern)}).test(meta)) return true;
      return ${exact ? `t === ${JSON.stringify(pattern)}` : `new RegExp(${JSON.stringify(pattern)}).test(t) && t.length < 24`};
    }).sort((a, b) => (a.textContent || '').trim().length - (b.textContent || '').trim().length);
    const el = matched[0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.textContent || '').trim().slice(0, 30) };
  })()`);
  if (!box) return null;
  await client.click(box.x, box.y);
  return box;
}

async function main() {
  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(5000) }).then((res) => res.json());
  const isLocal = (url) => {
    if (/^devtools:/i.test(url)) return false;
    if (/^app:/i.test(url)) return true;
    try {
      const host = new URL(url).hostname;
      return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1';
    } catch { return false; }
  };
  const pages = list.filter((item) => item.type === 'page' && item.webSocketDebuggerUrl && isLocal(item.url));
  let client = null;
  let best = -1;
  for (const page of pages) {
    const probe = cdp(page.webSocketDebuggerUrl);
    try {
      await probe.ready;
      const score = await probe.evaluate(`document.querySelectorAll('[data-node-id],[class*="node"],[class*="canvas"]').length`);
      if (score > best) { best = score; if (client) client.close(); client = probe; } else probe.close();
    } catch { probe.close(); }
  }
  if (!client) throw new Error('未找到可调试的本地页面');
  await client.ready;

  if (args.new) {
    const hit = await clickText(client, '^新建画布$', true) || await clickText(client, '新建画布');
    console.log(hit ? `已点击新建画布（${hit.text}）` : '未找到「新建画布」');
    await sleep(4000);
  }

  if (args.esc) {
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(500);
  }

  if (args.coord) {
    const [x, y] = String(args.coord).split(',').map(Number);
    await client.click(x, y);
    console.log(`已点击坐标 ${x},${y}`);
    await sleep(2500);
  }

  if (args.find) {
    const hits = await client.evaluate(`(() => {
      ${allElsHelper}
      const out = [];
      for (const el of allEls()) {
        const attrs = [...el.attributes].map((a) => a.name + '=' + a.value).join(' ');
        const text = (el.textContent || '').trim().slice(0, 20);
        if (attrs.includes(${JSON.stringify(args.find)}) || text === ${JSON.stringify(args.find)}) {
          const r = el.getBoundingClientRect();
          out.push({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 60), attrs: attrs.slice(0, 180), text, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], visible: el.offsetParent !== null });
        }
        if (out.length >= 8) break;
      }
      return out;
    })()`);
    console.log(JSON.stringify(hits, null, 1));
  }

  if (args.click) {
    const hit = await clickText(client, `^${args.click}$`, true) || await clickText(client, args.click);
    console.log(hit ? `已点击「${hit.text}」` : `未找到「${args.click}」`);
    await sleep(4500);
  }

  const nodeCount = async () => client.evaluate(`document.querySelectorAll('[data-node-id]').length`);
  if (args.pick) {
    const add = await clickText(client, '^添加节点$', true) || await clickText(client, '添加节点');
    console.log(add ? `已点击添加节点（${add.text}）` : '未找到「添加节点」');
    await sleep(1200);
    if (args.dump) {
      const options = await client.evaluate(`(() => {
        ${allElsHelper}
        return [...new Set(allEls().filter((el) => el.offsetParent !== null && el.children.length === 0)
          .map((el) => (el.textContent || '').trim()).filter((t) => t && t.length <= 12))].slice(0, 60);
      })()`);
      console.log(`菜单选项：${options.join(' | ')}`);
    }
    const pick = await clickText(client, `^${args.pick}$`, true) || await clickText(client, args.pick);
    console.log(pick ? `已选择「${pick.text}」` : `未找到选项「${args.pick}」`);
    await sleep(2500);
    console.log(`节点数量=${await nodeCount()}`);
  }

  if (args.dump) {
    const labels = await client.evaluate(`(() => {
      ${allElsHelper}
      return [...new Set(allEls().filter((el) => el.offsetParent !== null && el.children.length === 0)
        .map((el) => (el.textContent || '').trim()).filter((t) => t && t.length <= 16))].slice(0, 90);
    })()`);
    console.log(`页面文本：${labels.join(' | ')}`);
    console.log(`节点数量=${await nodeCount()}`);
  }
  client.close();
}

main().catch((error) => { console.error(`驱动失败：${error.message}`); process.exit(1); });
