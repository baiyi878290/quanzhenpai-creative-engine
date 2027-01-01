/**
 * 助手 C 组 UX 门禁（CDP + mock SSE）
 *
 * 覆盖六件事，每件都对着渲染层真实 DOM 断言，不看源码：
 *   a) 输入框上方常驻提示行存在，点 @ / 点 / 都能弹出对应补全层
 *   b) 空会话有 3 个示例问题，点一下填进输入框
 *   c) 一次失败运行后出现「继续 / 重试 / 复制错误」，继续会追加「继续完成上一步任务」
 *   d) 工具调用是可折叠行，折叠头有参数摘要与耗时，展开能看到输出
 *   e) 会话可就地重命名，且能按标题与首条消息搜索到
 *   f) 200 条消息的会话滚动 fps ≥ 50（读 window.__qfFrameStats()）
 *   g) 点「新建会话」（真实鼠标连点两次）后消息清空、滚动位置归零、空态给出 3 张示例卡片且点卡能填框聚焦
 *   h) 设置 16 个页面的生效方式说明按本页最严格项计算，并列出本页其它生效方式（如「另含 1 项需重启」）
 *
 * mock 只做三件事：正常回答、按需回工具调用、对「触发失败」直接 500。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-assistant-ux-profile');
const LONG_ID = 'verify-ux-long';
const LONG_TITLE = '长会话性能验证';
const LONG_COUNT = 200;
const FPS_TARGET = 50;
// 同一台机器上 verify 脚本共享同一个数据目录，标题/首句用时间戳保证断言只命中本次会话
const STAMP = String(Date.now()).slice(-6);
const FAILURE_TEXT = `触发失败 ${STAMP}`;
const RENAMED_TITLE = `UX 已改名会话 ${STAMP}`;
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function cdpClient(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  const errors = [];
  let id = 0;
  const ready = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description || 'renderer exception');
    }
  };
  const send = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const callId = ++id;
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} ${Math.round(timeoutMs / 1000)}秒超时`)); }, timeoutMs);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    errors,
    send,
    close: () => ws.close(),
    evaluate: async (expression, timeoutMs = 20000) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

function startMock(port) {
  const state = { requests: 0 };
  const sse = (res, parts, toolCall = null) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (toolCall) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.arguments } }] } }] })}\n\n`);
    } else {
      for (const text of parts) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = req.url || '';
      if (url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'ux-test' }] }));
        return;
      }
      if (url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      state.requests += 1;
      const body = JSON.parse(raw || '{}');
      const messages = body.messages || [];
      const lastUser = String([...messages].reverse().find((item) => item.role === 'user')?.content || '')
        .split('\n\n[记忆召回]')[0]
        .trim();
      if (lastUser.includes('触发失败')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock 故意失败：上游接口不可用' } }));
        return;
      }
      if (messages.some((item) => item.role === 'tool')) {
        sse(res, ['工具执行完成']);
        return;
      }
      if (lastUser.includes('工具链测试')) {
        sse(res, [], { id: 'call-ux-list', name: 'list_dir', arguments: '{"path":"."}' });
        return;
      }
      if (lastUser.includes('出图能力测试')) {
        sse(res, [], { id: 'call-ux-images', name: 'studio_action', arguments: JSON.stringify({ action: 'board.images', params: {} }) });
        return;
      }
      sse(res, ['收到', '。']);
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, state })));
}

/** 200 条消息的长会话：直接写 store 的会话文件，比跑 200 轮真实对话快两个数量级 */
function longSession(id) {
  const now = Date.now();
  const messages = [];
  for (let index = 0; index < LONG_COUNT; index += 1) {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    const at = new Date(now - (LONG_COUNT - index) * 1000).toISOString();
    messages.push({
      id: `${id}-m${index}`,
      role,
      content: role === 'user'
        ? `第 ${index + 1} 条测试消息：核对镜头语言与节奏。`
        : `第 ${index + 1} 条回复：**已核对**，这段可以保留。\n\n- 要点一\n- 要点二`,
      status: 'done',
      createdAt: at,
      attachments: [],
      events: [],
    });
  }
  return {
    id,
    title: LONG_TITLE,
    createdAt: new Date(now - LONG_COUNT * 1000).toISOString(),
    updatedAt: new Date(now).toISOString(),
    summary: '',
    messages,
  };
}

async function main() {
  const debugPort = await freePort();
  const modelPort = await freePort();
  const mock = await startMock(modelPort);
  const profile = path.join(PROFILE, String(debugPort));
  const executable = process.env.VERIFY_EXE
    ? path.resolve(ROOT, process.env.VERIFY_EXE)
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];
  const child = spawn(executable, [
    ...appArgs, '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: 'ignore', windowsHide: true });

  let cdp;
  const sessionIds = [];
  let dataDir = '';
  let longFile = '';
  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached'));
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch { /* 等待应用启动 */ }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('应用未在30秒内开放调试页面');
    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1800);

    await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify({ enabled: true, baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'ux-test-key', model: 'ux-test' })})`);
    const session = await cdp.evaluate(`api.assistant.create({ title: 'UX 空态会话' })`);
    sessionIds.push(session.id);
    await cdp.evaluate(`location.reload(); true`);
    await sleep(2400);
    // 面板必须真的展开：虚拟滚动与帧率都以真实视口高度为前提
    await cdp.evaluate(`window.mcodexAssistant.toggle(true); true`);
    await sleep(400);

    /* ── a) 提示行与 @ / 弹层 ── */
    const hint = await cdp.evaluate(`(() => {
      const row = document.getElementById('assistantHintRow');
      return row ? { text: row.textContent.replace(/\\s+/g, ' ').trim(), chips: row.querySelectorAll('[data-hint-action]').length } : null;
    })()`);
    check('输入框上方有常驻提示行',
      Boolean(hint && hint.chips === 2 && hint.text.includes('@') && hint.text.includes('/') && hint.text.includes('Ctrl+Enter')),
      JSON.stringify(hint));
    const mentionOpen = await cdp.evaluate(`(async () => {
      document.querySelector('[data-hint-action="mention"]').click();
      await new Promise((r) => setTimeout(r, 320));
      const menu = document.getElementById('assistantMention');
      return { hidden: menu.hidden, items: menu.children.length, value: document.getElementById('assistantInput').value };
    })()`);
    check('点 @ 打开引用弹层', mentionOpen.hidden === false && mentionOpen.items > 0 && mentionOpen.value.includes('@'), JSON.stringify(mentionOpen));
    await cdp.evaluate(`document.getElementById('assistantInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    const commandOpen = await cdp.evaluate(`(async () => {
      document.getElementById('assistantInput').value = '';
      document.querySelector('[data-hint-action="command"]').click();
      await new Promise((r) => setTimeout(r, 120));
      const menu = document.getElementById('assistantMention');
      return { hidden: menu.hidden, items: menu.children.length, text: menu.textContent.slice(0, 40) };
    })()`);
    check('点 / 打开命令弹层', commandOpen.hidden === false && commandOpen.items > 0 && commandOpen.text.includes('/plan'), JSON.stringify(commandOpen));
    await cdp.evaluate(`document.getElementById('assistantInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.getElementById('assistantInput').value = ''; true`);
    // Esc 会冒泡到 studio.js 的全局面板栈把助手面板收起（既定行为），这里重新展开再测示例卡片
    await cdp.evaluate(`window.mcodexAssistant.toggle(true); true`);
    await sleep(350);

    /* ── b) 空态示例问题 ── */
    const examples = await cdp.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.assistant-example')];
      return { count: cards.length, texts: cards.map((el) => el.textContent), capability: Boolean(document.getElementById('assistantCapability')) };
    })()`);
    check('空态有 3 个示例问题', examples.count === 3, JSON.stringify(examples.texts));
    check('空态上方有能力自检卡', examples.capability);
    // 用真实鼠标事件点卡片：脚本 .click() 不会走浏览器的聚焦流程，测不出「点完就能直接打字」
    const cardBox = await cdp.evaluate(`(() => {
      const card = document.querySelector('.assistant-example');
      const rect = card.getBoundingClientRect();
      return { text: card.textContent, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width };
    })()`);
    check('示例卡片在可视区域内（面板已展开）', cardBox.width > 60, JSON.stringify(cardBox));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cardBox.x, y: cardBox.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cardBox.x, y: cardBox.y, button: 'left', clickCount: 1 });
    await sleep(220);
    const filled = await cdp.evaluate(`(() => {
      const input = document.getElementById('assistantInput');
      return { value: input.value, focused: document.activeElement === input, active: document.activeElement && (document.activeElement.id || document.activeElement.tagName) };
    })()`);
    check('点示例卡片填入输入框并聚焦', Boolean(filled.value) && filled.value === cardBox.text && filled.focused, JSON.stringify({ ...filled, text: cardBox.text }));

    /* ── c) 失败可续 ── */
    const started = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, text: FAILURE_TEXT, model: 'auto', thinking: 'default', permission: 'manual' })})`);
    if (!started || !started.ok) throw new Error(started?.error || '发送失败');
    for (let i = 0; i < 200; i += 1) {
      const data = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
      const message = data.messages.find((item) => item.runId === started.runId && item.role === 'assistant');
      if (message && message.status !== 'running') break;
      await sleep(80);
    }
    await sleep(300);
    const failure = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.assistant-failure')];
      const row = rows.at(-1);
      return row ? { buttons: [...row.querySelectorAll('[data-failure-action]')].map((el) => el.textContent), hint: row.textContent } : null;
    })()`);
    check('失败消息下出现「继续 / 重试 / 复制错误」', Boolean(failure)
      && failure.buttons.join(',') === '继续,重试,复制错误', JSON.stringify(failure && failure.buttons));
    const copied = await cdp.evaluate(`(async () => {
      const row = [...document.querySelectorAll('.assistant-failure')].at(-1);
      row.querySelector('[data-failure-action="copy"]').click();
      await new Promise((r) => setTimeout(r, 320));
      const toast = document.getElementById('toast');
      let clip = '';
      try { clip = await navigator.clipboard.readText(); } catch { clip = ''; }
      return { label: toast.textContent, kind: toast.dataset.kind, clip: clip.slice(0, 40) };
    })()`);
    check('复制错误写入剪贴板并提示', copied.label === '已复制' && copied.kind === 'ok', JSON.stringify(copied));
    const resumed = await cdp.evaluate(`(async () => {
      const row = [...document.querySelectorAll('.assistant-failure')].at(-1);
      row.querySelector('[data-failure-action="continue"]').click();
      await new Promise((r) => setTimeout(r, 900));
      return true;
    })()`);
    await sleep(1200);
    const continued = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
    check('「继续」在同会话追加继续消息并重跑', resumed === true
      && continued.messages.some((item) => item.role === 'user' && item.content === '继续完成上一步任务'),
    JSON.stringify(continued.messages.filter((item) => item.role === 'user').map((item) => item.content)));

    /* ── d) 工具链可见 ── */
    const toolStarted = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, text: '工具链测试', model: 'auto', thinking: 'default', permission: 'auto' })})`);
    if (!toolStarted || !toolStarted.ok) throw new Error(toolStarted?.error || '工具发送失败');
    for (let i = 0; i < 200; i += 1) {
      const data = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
      const message = data.messages.find((item) => item.runId === toolStarted.runId && item.role === 'assistant');
      if (message && message.status !== 'running') break;
      await sleep(80);
    }
    await sleep(350);
    const toolRow = await cdp.evaluate(`(() => {
      const details = [...document.querySelectorAll('.assistant-tool-call')].at(-1);
      if (!details) return null;
      const head = details.querySelector('summary');
      const before = { open: details.open, head: head.textContent.replace(/\\s+/g, ' ').trim(), args: details.querySelector('.assistant-tool-args')?.textContent || '' };
      head.click();
      return { ...before, afterOpen: details.open, detail: details.querySelector('.assistant-tool-detail')?.textContent || '' };
    })()`);
    check('工具调用是折叠行且折叠头带参数摘要与耗时',
      Boolean(toolRow) && toolRow.open === false && toolRow.args.length > 0
        && toolRow.head.includes('耗时') && toolRow.head.includes('列目录'),
      JSON.stringify(toolRow && { open: toolRow.open, head: toolRow.head.slice(0, 80), args: toolRow.args }));
    check('展开后能看到输出内容', Boolean(toolRow) && toolRow.afterOpen === true && toolRow.detail.includes('输出'), JSON.stringify(toolRow && toolRow.detail.slice(0, 40)));
    // 折叠状态在会话内记忆：触发一次整体重建后仍应保持展开
    await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, text: '工具链测试', model: 'auto', thinking: 'default', permission: 'auto' })}); true`);
    await sleep(700);
    const remembered = await cdp.evaluate(`(() => {
      const list = [...document.querySelectorAll('.assistant-tool-call')];
      return { total: list.length, open: list.filter((el) => el.open).length };
    })()`);
    check('折叠状态在会话内被记住（重建后仍展开）', remembered.total >= 1 && remembered.open >= 1, JSON.stringify(remembered));

    /* ── C2 工具层能力拦截：没配图像接口时，出图动作必须在执行前就被挡下 ──
       本机已配置图像接口时**不发**这次请求：真去出图会花钱，也只该验「不误杀」。 */
    const imageReady = await cdp.evaluate(`(async () => {
      const info = await api.info();
      const list = await api.apiConfigList();
      const slot = (list.configs || {}).image || {};
      return { hasImageKey: Boolean(info.hasImageKey), slot: Boolean(String(slot.apiKey || '').trim()) };
    })()`);
    if (!imageReady.hasImageKey && !imageReady.slot) {
      const imageRun = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, text: '出图能力测试', model: 'auto', thinking: 'default', permission: 'auto' })})`);
      if (!imageRun || !imageRun.ok) throw new Error(imageRun?.error || '出图测试发送失败');
      let imageMessage = null;
      for (let i = 0; i < 200; i += 1) {
        const data = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
        const message = data.messages.find((item) => item.runId === imageRun.runId && item.role === 'assistant');
        if (message && message.status !== 'running') { imageMessage = message; break; }
        await sleep(80);
      }
      const imageTool = (imageMessage?.events || []).find((event) => event.type === 'tool.finished' && event.callId === 'call-ux-images');
      check('未配图像接口时出图动作被挡在执行前',
        Boolean(imageTool) && imageTool.ok === false && imageTool.output.includes('未配置图像接口'),
        JSON.stringify(imageTool && { ok: imageTool.ok, output: imageTool.output.slice(0, 60) }));
      await sleep(250);
      const failedRow = await cdp.evaluate(`(() => {
        const row = document.querySelector('.assistant-tool-call.failed');
        return row ? { error: row.querySelector('.assistant-tool-error')?.textContent || '' } : null;
      })()`);
      check('失败工具行标红并在折叠头给出错误首行',
        Boolean(failedRow) && /未配置图像接口/.test(failedRow.error), JSON.stringify(failedRow && failedRow.error));
    } else {
      check('未配图像接口时出图动作被挡在执行前', true, '本机已配置图像接口，按「宁可放过不可误杀」不拦，跳过该断言');
    }

    /* ── e) 会话重命名与搜索 ── */
    const renamed = await cdp.evaluate(`(async () => {
      document.getElementById('assistantHistory').click();
      await new Promise((r) => setTimeout(r, 500));
      const rename = document.querySelector('[data-history-action="rename"]');
      if (!rename) return { ok: false, reason: 'no-rename' };
      rename.click();
      await new Promise((r) => setTimeout(r, 150));
      const field = document.querySelector('[data-rename-input]');
      if (!field) return { ok: false, reason: 'no-input' };
      field.value = ${JSON.stringify(RENAMED_TITLE)};
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const titles = [...document.querySelectorAll('.assistant-history-title')].map((el) => el.textContent);
      return { ok: titles.includes(${JSON.stringify(RENAMED_TITLE)}), titles: titles.slice(0, 4), inputLeft: Boolean(document.querySelector('[data-rename-input]')) };
    })()`);
    check('会话可就地重命名（Enter 保存）', renamed.ok === true && renamed.inputLeft === false, JSON.stringify(renamed));

    const byTitle = await cdp.evaluate(`(async () => {
      const search = document.getElementById('assistantSearch');
      search.value = ${JSON.stringify(STAMP)};
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      return [...document.querySelectorAll('.assistant-history-item')].length;
    })()`);
    check('按标题搜索命中', byTitle === 1, `items=${byTitle}`);
    const byFirst = await cdp.evaluate(`(async () => {
      const search = document.getElementById('assistantSearch');
      search.value = ${JSON.stringify(FAILURE_TEXT)};
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      return [...document.querySelectorAll('.assistant-history-item')].length;
    })()`);
    check('按首条消息搜索命中', byFirst === 1, `items=${byFirst}`);

    const twoStep = await cdp.evaluate(`(async () => {
      const search = document.getElementById('assistantSearch');
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      const button = [...document.querySelectorAll('[data-history-action="delete"]')].at(-1);
      const id = button.dataset.sessionId;
      const labelBefore = button.textContent;
      button.click();
      await new Promise((r) => setTimeout(r, 250));
      const again = document.querySelector('[data-history-action="delete"][data-session-id="' + id + '"]');
      return { id, labelBefore, labelAfter: again ? again.textContent : '缺失', stillThere: Boolean(again) };
    })()`);
    check('删除改为二次点击确认（不弹窗）', twoStep.labelBefore === '删除' && twoStep.labelAfter === '再点一次删除' && twoStep.stillThere, JSON.stringify(twoStep));
    await cdp.evaluate(`document.getElementById('assistantHistory').click(); true`);

    /* ── f) 200 条消息的长会话滚动帧率 ── */
    dataDir = await cdp.evaluate(`api.info().then((info) => info.dataDir)`);
    const sessionsDir = path.join(dataDir, 'assistant', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    longFile = path.join(sessionsDir, `${LONG_ID}.json`);
    fs.writeFileSync(longFile, JSON.stringify(longSession(LONG_ID), null, 2), 'utf8');
    await cdp.evaluate(`api.assistant.settingsSave({ activeSessionId: ${JSON.stringify(LONG_ID)} })`);
    await cdp.evaluate(`location.reload(); true`);
    await sleep(2600);
    await cdp.evaluate(`window.mcodexAssistant.toggle(true); true`);
    await sleep(600);
    const virtual = await cdp.evaluate(`(() => {
      const box = document.getElementById('assistantMessages');
      return {
        rendered: box.querySelectorAll('.assistant-message').length,
        pads: box.querySelectorAll('.assistant-vpad').length,
        height: box.scrollHeight,
        viewport: box.clientHeight,
      };
    })()`);
    check('长会话只渲染视口附近的消息（其余等高占位）',
      virtual.rendered > 0 && virtual.rendered <= 40 && virtual.pads === 2 && virtual.height > virtual.viewport * 3,
      JSON.stringify(virtual));

    // 60 帧滚动在低配 / 有其它窗口抢渲染时会明显超过默认的 20 秒传输超时，
    // 这是传输等待而不是断言：帧率门槛仍由下面 __qfFrameStats 的 fps 判定
    await cdp.evaluate(`(async () => {
      const box = document.getElementById('assistantMessages');
      const step = Math.max(160, Math.round(box.clientHeight * 0.9));
      for (let i = 0; i < 60; i += 1) {
        box.scrollTop += step;
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) box.scrollTop = 0;
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 12));
      }
      return true;
    })()`, 90000);
    await sleep(200);
    const stats = await cdp.evaluate(`window.__qfFrameStats ? window.__qfFrameStats() : null`);
    check(`200 条消息滚动 fps ≥ ${FPS_TARGET}`, Boolean(stats) && stats.fps >= FPS_TARGET,
      stats ? `fps=${stats.fps} p95=${stats.frameP95}ms dropped=${stats.dropped}` : '没有帧统计探针');

    /* ── g) 新建会话必须真的换到空会话 ──
       当前激活的是 200 条消息的长会话，正好能验「旧消息清空 + 滚动位置不残留 + 3 张示例卡片」。
       用真实鼠标连点两次：脚本 .click() 不经过浏览器命中测试，测不出按钮被遮住或丢了监听的情况。 */
    const spot = await cdp.evaluate(`(() => {
      const box = document.getElementById('assistantMessages');
      box.scrollTop = Math.round(box.scrollHeight / 2);
      const rect = document.getElementById('assistantNew').getBoundingClientRect();
      return {
        messages: box.querySelectorAll('.assistant-message').length,
        scrollTop: box.scrollTop,
        title: document.getElementById('assistantSessionTitle').textContent,
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
      };
    })()`);
    for (let i = 0; i < 2; i += 1) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: spot.x, y: spot.y, button: 'left', clickCount: i + 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: spot.x, y: spot.y, button: 'left', clickCount: i + 1 });
      await sleep(220);
    }
    await sleep(1200);
    const fresh = await cdp.evaluate(`(() => {
      const box = document.getElementById('assistantMessages');
      const cards = [...box.querySelectorAll('.assistant-example')];
      const card = cards[0];
      if (card) card.click();
      const input = document.getElementById('assistantInput');
      return {
        messages: box.querySelectorAll('.assistant-message').length,
        cards: cards.length,
        texts: cards.map((el) => el.textContent),
        empty: Boolean(box.querySelector('.assistant-empty')),
        scrollTop: box.scrollTop,
        title: document.getElementById('assistantSessionTitle').textContent,
        filled: card ? input.value === card.dataset.example && document.activeElement === input : false,
        value: input.value.slice(0, 30),
      };
    })()`);
    check('点「新建会话」后列表清空并出现 3 张示例卡片',
      spot.messages > 0 && fresh.messages === 0 && fresh.cards === 3 && fresh.empty && fresh.scrollTop === 0 && fresh.filled,
      JSON.stringify({ 旧会话: `${spot.messages} 条/${spot.title}/scrollTop=${spot.scrollTop}`, 新会话: `${fresh.messages} 条/${fresh.title}/scrollTop=${fresh.scrollTop}`, 示例卡: fresh.texts, 点卡填框并聚焦: fresh.filled }));

    /* ── h) 设置页生效方式说明要按本页实际项算，并列出其它生效方式 ──
       16 个页面逐页点一遍读文案：只写「立即生效」就是答错，外部条件页更不能写成立即生效。 */
    const effectRows = await cdp.evaluate(`(async () => {
      await window.mcodexAssistantHost.openPage('settings', { page: 'general' });
      await new Promise((resolve) => setTimeout(resolve, 700));
      const pages = [...document.querySelectorAll('[data-settings-page]')].map((el) => el.dataset.settingsPage);
      const out = [];
      for (const page of pages) {
        const nav = document.querySelector('[data-settings-target="' + page + '"]');
        if (nav) nav.click();
        await new Promise((resolve) => setTimeout(resolve, 70));
        const node = document.querySelector('[data-settings-page="' + page + '"] [data-settings-effect]');
        out.push({
          page,
          effect: node ? node.dataset.effect : '',
          text: node ? node.textContent.replace(/\\s+/g, ' ').trim() : '',
          extras: node ? [...node.querySelectorAll('.settings-effect-extra')].map((el) => el.textContent.trim()) : [],
        });
      }
      document.getElementById('modal').classList.remove('show');
      return out;
    })()`);
    const effectOf = (page) => effectRows.find((row) => row.page === page) || { effect: '', text: '', extras: [] };
    const badEffect = effectRows.filter((row) => !['instant', 'restart', 'external'].includes(row.effect) || !row.text);
    const wantExternal = ['network', 'comfy', 'native', 'pet', 'models'];
    const wrongExternal = wantExternal.filter((page) => effectOf(page).effect !== 'external' || !/需外部条件/.test(effectOf(page).text));
    const wantInstant = ['general', 'appearance', 'account', 'storage', 'memory', 'assets', 'presets', 'guide', 'updates', 'packs'];
    const wrongInstant = wantInstant.filter((page) => effectOf(page).effect !== 'instant' || !/立即生效/.test(effectOf(page).text));
    check('设置 16 页的生效说明都按本页最严格项计算',
      effectRows.length === 16 && badEffect.length === 0 && wrongExternal.length === 0 && wrongInstant.length === 0,
      JSON.stringify({ 页数: effectRows.length, 缺等级: badEffect.map((row) => row.page), 外部条件页不正确: wrongExternal, 立即生效页不正确: wrongInstant }));
    const advanced = effectOf('advanced');
    check('advanced 页同时标出「需重启」的硬件加速',
      advanced.effect === 'external' && /需外部条件/.test(advanced.text) && /需重启/.test(advanced.text) && advanced.extras.length >= 1,
      `effect=${advanced.effect} 文案「${advanced.text.slice(0, 60)}」补注 ${JSON.stringify(advanced.extras)}`);
    const listed = effectRows.filter((row) => row.extras.length > 0);
    check('同一页含多种生效方式时把其它方式一起列出',
      listed.length >= 1 && listed.every((row) => row.extras.every((text) => /^· 另含 \d+ 项/.test(text))),
      listed.map((row) => `${row.page}: ${row.extras.join(' ')}`).join(' | ') || '没有任何一页列出其它生效方式');

    check('无渲染脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' / '));
  } finally {
    if (cdp) {
      await cdp.evaluate(`(async () => {
        try { await api.assistant.settingsSave({ activeSessionId: '' }); } catch {}
        for (const id of ${JSON.stringify(sessionIds)}) { try { await api.assistant.remove(id); } catch {} }
        try { await api.apiConfigReset('llm'); } catch {}
        return true;
      })()`).catch(() => {});
      cdp.close();
    }
    if (longFile) { try { fs.rmSync(longFile, { force: true }); } catch { /* 忽略清理失败 */ } }
    try { child.kill(); } catch { /* 忽略退出失败 */ }
    await sleep(400);
    mock.server.close();
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 留待下次清理 */ }
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  check('验证脚本执行完成', false, error?.stack || error?.message || String(error));
  console.log(`\n${results.length - 1}/${results.length} 通过（脚本异常中止）`);
  process.exitCode = 1;
});
