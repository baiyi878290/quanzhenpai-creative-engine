/**
 * 参照画布规格采集（开发期工具，不进入产品包）
 *
 * 用途：把已登录的本机参照客户端作为“行为与视觉规格来源”，采集画布可见控件、
 * 计算样式、CSS 变量、快捷键文案、存储键名与 DOM 轮廓，输出到 .trae/spec/canvas-reference/。
 *
 * 约束：
 * - 只读观察，不注入任何鉴权逻辑，不下载素材二进制；
 * - 默认丢弃所有 URL / 令牌类字段，输出前再做品牌词脱敏（词表由命令行传入，脚本内不写死品牌名）；
 * - 长文本截断，避免把对方文案整段抄入仓库。
 *
 * 用法：
 *   node scripts/canvas-spec-capture.mjs --port=9333 --out=.trae/spec/canvas-reference --scrub=tokenA,tokenB
 */
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).filter((item) => item.startsWith('--')).map((item) => {
    const [key, ...rest] = item.replace(/^--/, '').split('=');
    return [key, rest.join('=')];
  }),
);

const PORT = Number(args.port || 9333);
const OUT = path.resolve(args.out || '.trae/spec/canvas-reference');
const SCRUB = (args.scrub || '').split(',').map((item) => item.trim()).filter(Boolean);
const MAX_TEXT = 300;
const ENTER = args.enter === '1' || args.enter === 'true';

/** 在页面里点击第一个匹配文案的按钮/卡片，用于从工作台进入画布编辑器 */
async function enterEditor(client) {
  const patterns = ['新建画布', '继续创作', '创建画布', '导入本地'];
  for (const pattern of patterns) {
    const box = await client.evaluate(`(() => {
      const re = new RegExp(${JSON.stringify(pattern)});
      const list = [...document.querySelectorAll('button,[role="button"],[class*="project"],[class*="Project"],[class*="create"]')];
      const el = list.find((node) => node.offsetParent !== null && re.test(node.textContent || ''));
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`);
    if (!box) continue;
    await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    // 等待编辑器出现：节点类元素数量明显增加
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      const ready = await client.evaluate(`document.querySelectorAll('[data-node-id],[class*="node"],[class*="Node"]').length > 12`);
      if (ready) return pattern;
    }
  }
  return null;
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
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
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (response.result?.exceptionDetails) {
        throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate 失败');
      }
      return response.result?.result?.value;
    },
  };
}

/** 采集表达式：全部在页面内完成，返回值必须可 JSON 序列化 */
function collector() {
  const LIMIT = 400;
  const text = (value, max = 300) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };

  // 画布可能渲染在同源 iframe 或 shadow root 中：做深度遍历
  const allEls = (root = document) => {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || out.length > 8000) return;
      for (const el of node.querySelectorAll('*')) {
        if (seen.has(el)) continue;
        seen.add(el);
        out.push(el);
        if (el.shadowRoot) visit(el.shadowRoot);
        if (el.tagName === 'IFRAME') {
          try { if (el.contentDocument) visit(el.contentDocument); } catch { /* 跨域忽略 */ }
        }
      }
    };
    visit(root);
    return out;
  };
  const elements = allEls();

  const controls = [];
  const selector = 'button, [role="button"], input, select, textarea, a, [data-tool], [class*="tool"], [class*="btn"]';
  for (const el of elements) {
    if (controls.length >= LIMIT) break;
    if (!el.matches(selector)) continue;
    if (!visible(el)) continue;
    controls.push({
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      label: text(el.getAttribute('aria-label'), 80),
      title: text(el.getAttribute('title'), 80),
      placeholder: text(el.getAttribute('placeholder'), 80),
      text: text(el.textContent, 120),
      type: el.getAttribute('type') || '',
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      classes: text(el.className, 160),
      rect: rect(el),
    });
  }

  const rootStyle = getComputedStyle(document.documentElement);
  const rootVars = {};
  for (const name of Array.from(rootStyle)) {
    if (name.startsWith('--') && Object.keys(rootVars).length < 200) rootVars[name] = text(rootStyle.getPropertyValue(name), 60);
  }

  const styleProps = ['color', 'background-color', 'border-color', 'border-width', 'border-radius',
    'font-size', 'font-weight', 'line-height', 'box-shadow', 'padding', 'gap', 'opacity', 'transition'];
  const containers = [];
  const seen = new Set();
  for (const el of elements) {
    if (containers.length >= 24) break;
    if (!/canvas|Canvas/.test(`${el.className || ''} ${el.id || ''}`)) continue;
    if (!visible(el)) continue;
    const key = `${el.tagName}.${el.className}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const style = getComputedStyle(el);
    const picked = {};
    for (const prop of styleProps) picked[prop] = text(style.getPropertyValue(prop), 60);
    containers.push({ tag: el.tagName.toLowerCase(), classes: text(el.className, 160), rect: rect(el), style: picked });
  }

  const shortcutTexts = [];
  const combos = new Set();
  for (const el of elements) {
    if (shortcutTexts.length >= 4) break;
    const content = el.textContent || '';
    if (content.length > 6000) continue;
    if (/快捷键|shortcut/i.test(content) && el.children.length < 200) shortcutTexts.push(text(content, 1200));
  }
  for (const el of elements) {
    if (combos.size >= 80) break;
    const t = el.children.length === 0 ? (el.textContent || '') : '';
    for (const m of t.matchAll(/((?:Ctrl|Alt|Shift|Cmd|⌘|Command)\s*[\+＋]?\s*[A-Za-z0-9]|F\d{1,2}|Space|Esc(?:ape)?|Delete|Backspace)/g)) {
      combos.add(text(m[0], 24));
    }
  }

  const outline = [];
  const walk = (el, depth) => {
    if (depth > 4 || outline.length >= 300) return;
    outline.push({
      depth,
      tag: el.tagName.toLowerCase(),
      id: text(el.id, 60),
      classes: text(el.className, 140),
      children: el.children.length,
    });
    for (const child of el.children) walk(child, depth + 1);
  };
  for (const child of document.body.children) walk(child, 0);

  const storage = {
    local: Object.keys(localStorage).slice(0, 120),
    session: Object.keys(sessionStorage).slice(0, 120),
  };
  const version = document.querySelector('meta[name="version"]')?.content || '';

  return {
    title: text(document.title, 120),
    urlPath: location.pathname.slice(0, 160),
    viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio },
    version,
    controls,
    rootVars,
    containers,
    shortcutTexts,
    combos: [...combos],
    outline,
    storage,
  };
}

function scrub(value) {
  if (typeof value === 'string') {
    let next = value;
    for (const token of SCRUB) {
      if (!token) continue;
      next = next.split(new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')).join('参照');
    }
    return next.replace(/https?:\/\/[^\s"']+/gi, '[url]').slice(0, MAX_TEXT);
  }
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrub(item);
    return out;
  }
  return value;
}

async function main() {
  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(5000) }).then((res) => res.json());
  // 只考虑本机页面：app:// 协议、loopback 或 *.localhost；排除外链 iframe 与 devtools
  const isLocalPage = (url) => {
    if (/^devtools:/i.test(url)) return false;
    if (/^app:/i.test(url)) return true;
    try {
      const host = new URL(url).hostname;
      return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1';
    } catch {
      return false;
    }
  };
  const candidates = list.filter((item) => item.type === 'page' && item.webSocketDebuggerUrl && isLocalPage(item.url));
  if (!candidates.length) throw new Error(`未找到本地可调试页面（端口 ${PORT}），请确认已带 --remote-debugging-port 启动`);

  let page = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const probe = cdp(candidate.webSocketDebuggerUrl);
    try {
      await probe.ready;
      // 用页面内的画布/节点特征打分，选中真正承载画布的页面（外壳页通常只有少量按钮）
      const signal = await probe.evaluate(`({
        w: window.innerWidth,
        h: window.innerHeight,
        canvas: document.querySelectorAll('canvas').length,
        nodeLike: document.querySelectorAll('[data-node-id],[class*="node"],[class*="Node"],[class*="canvas"],[class*="Canvas"]').length,
        buttons: document.querySelectorAll('button,[role="button"]').length,
        svg: document.querySelectorAll('svg').length,
      })`);
      const score = (signal?.nodeLike || 0) * 10 + (signal?.canvas || 0) * 6 + (signal?.buttons || 0) * 2 + (signal?.svg || 0);
      if (score > bestScore) { bestScore = score; page = candidate; }
    } catch {
      /* 跳过不可用页面 */
    } finally {
      probe.close();
    }
  }
  page = page || candidates[0];
  if (!page) throw new Error('所有候选页面均不可用');

  const client = cdp(page.webSocketDebuggerUrl);
  await client.ready;
  if (ENTER) {
    const entered = await enterEditor(client);
    console.log(entered ? `已进入编辑器（命中「${entered}」）` : '未找到进入编辑器的入口，按当前页面采集');
  }
  const raw = await client.evaluate(`(${collector.toString()})()`);
  client.close();

  const spec = scrub(raw);
  fs.mkdirSync(OUT, { recursive: true });
  const files = {
    'meta.json': {
      capturedAt: new Date().toISOString(),
      viewport: spec.viewport,
      version: spec.version,
      viewportPath: spec.urlPath,
      target: '参照画布',
    },
    'controls.json': spec.controls,
    'styles.json': { rootVars: spec.rootVars, containers: spec.containers },
    'shortcuts.json': { texts: spec.shortcutTexts, combos: spec.combos },
    'storage.json': spec.storage,
    'dom.json': { title: '参照画布', outline: spec.outline },
  };
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(OUT, name), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  }
  console.log(`已写出 ${Object.keys(files).length} 个规格文件到 ${OUT}`);
  console.log(`控件 ${spec.controls.length} 个 / CSS 变量 ${Object.keys(spec.rootVars).length} 个 / 容器 ${spec.containers.length} 个 / 键位线索 ${spec.combos.length} 条`);
}

main().catch((error) => {
  console.error(`采集失败：${error.message}`);
  process.exitCode = 1;
});
