/** 参照画布对等 AI 助手端到端验证：真实 Electron IPC + 渲染层 + 本地模型 SSE。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-assistant-profile');
const OUTPUT_DIR = process.env.VERIFY_OUTPUT_DIR || 'C:\\Users\\Administrator\\Documents\\Trae-CN\\default';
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
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const callId = ++id;
    const timer = setTimeout(() => {
      pending.delete(callId);
      reject(new Error(`CDP ${method} 20秒超时`));
    }, 20000);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    errors,
    send,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

const PLAN_DOC = [
  '## 仓库研究',
  '已阅读 runtime.ts 与 plan.ts，确认事件与落盘方式。',
  '## 涉及文件与模块',
  '- src/desktop/assistant/plan.ts',
  '## 实施步骤',
  '1. 接入 /plan 分支',
  '## 依赖与注意事项',
  '复用现有 store 与审批。',
  '## 验证',
  'node -e "process.exit(0)"',
  '## 风险',
  '写入越界已由路径校验拦截。',
].join('\n');

const MARKDOWN_SAMPLE = [
  '我先核对当前的实际状态，再说明当前流程。',
  '',
  '## 一、骨架：D-2 → D9 十二道门',
  '',
  '| 门 | 时机 | 判断要点 |',
  '| --- | --- | --- |',
  '| D-2 调性门 | 读完剧本 | 背景、尺度、平台三项落定 |',
  '| D0 立项门 | 收到剧本的第一个动作 | qc_assert.py 拿到，尺度三问 |',
  '| D1 分镜门 | 分镜表核对时 | 0 致命；台词与剧本逐字一致 |',
  '',
  '两条硬原则：**D0 和 D4 是唯一两道「花了钱就晚了」的门**，必须零容错。',
  '',
  '## 二、上游机制',
  '',
  '1. 台词文本 → 剧本，不可变',
  '2. 空间坐标 → 轴线、机位、景别',
  '   - 越轴：轴线两侧不能跳',
  '',
  '> 提示词措辞要全站同一口径。',
  '',
  '---',
  '',
  '字段 `scene_id` 必须唯一。',
].join('\n');

function startMock(port) {
  const state = { requests: [], reasoningRejects: 0, planMode: 'full' };
  // 与真实服务商一致：最后一个 chunk 只带 usage（stream_options.include_usage）
  const MOCK_USAGE = { prompt_tokens: 12000, completion_tokens: 40, total_tokens: 12040, prompt_tokens_details: { cached_tokens: 9000 } };
  const sse = (res, parts, toolCall = null) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (toolCall) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.arguments } }] } }] })}\n\n`);
    } else {
      for (const text of parts) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [], usage: MOCK_USAGE })}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = req.url || '';
      if (url === '/browser') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>mCodex 安全浏览器测试</body></html>');
        return;
      }
      if (url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'assistant-test' }, { id: 'vision-test' }] }));
        return;
      }
      if (url !== '/v1/chat/completions') {
        res.writeHead(404); res.end(); return;
      }
      const body = JSON.parse(raw || '{}');
      state.requests.push(body);
      if (body.reasoning_effort) {
        state.reasoningRejects += 1;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unsupported parameter: reasoning_effort' } }));
        return;
      }
      const messages = body.messages || [];
      // 助手的记忆召回会把跨会话记忆拼在用户原话之后，匹配关键词时只看本轮原话
      const lastUser = String([...messages].reverse().find((item) => item.role === 'user')?.content || '')
        .split('\n\n[记忆召回]')[0]
        .trim();
      if (process.env.VERIFY_MOCK_TRACE) console.log('[mock]', JSON.stringify({ n: messages.length, lastUser: String(lastUser).slice(0, 40) }));
      if (lastUser.includes('「计划模式」')) {
        if (lastUser.includes('上一次输出缺少')) { sse(res, [PLAN_DOC]); return; }
        if (state.planMode === 'incomplete') { sse(res, ['## 仓库研究\n只读了部分代码。']); return; }
        if (state.planMode === 'noplan') { sse(res, ['[[NO-PLAN]]\n这是一个解释性回答。']); return; }
        sse(res, [PLAN_DOC]); return;
      }
      if (lastUser.includes('用户已批准下列计划')) {
        if (messages.some((item) => item.role === 'tool')) { sse(res, ['计划执行完成']); return; }
        sse(res, [], { id: 'call-plan-write', name: 'write_file', arguments: JSON.stringify({ path: 'plan-executed.txt', content: 'plan-ok\n' }) });
        return;
      }
      if (lastUser.includes('任务规划器')) {
        if (lastUser.includes('上一版拆解不合格')) { sse(res, ['{"subtasks":[{"title":"修正后拆解","instruction":"按修改意见重新拆解并落地"}]}']); return; }
        sse(res, [JSON.stringify({ subtasks: [
          { title: '拆解结构', instruction: '整理现有页面结构并列出要改的文件' },
          { title: '落地实现', instruction: '按上一步的清单完成改动' },
        ] })]);
        return;
      }
      if (lastUser.includes('多步编排执行者')) {
        sse(res, ['本步完成', '：ok']);
        return;
      }
      if (messages.some((item) => item.role === 'tool')) {
        sse(res, ['工具执行完成']); return;
      }
      if (lastUser.includes('工具执行测试')) {
        sse(res, [], { id: 'call-list-dir', name: 'list_dir', arguments: '{"path":"."}' }); return;
      }
      if (lastUser.includes('审批测试')) {
        sse(res, [], { id: 'call-write-file', name: 'write_file', arguments: '{"path":"assistant-approval.txt","content":"console.log(\\"assistant-ok\\");\\n"}' }); return;
      }
      if (lastUser.includes('取消测试')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let count = 0;
        const timer = setInterval(() => {
          count += 1;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `分片${count}` } }] })}\n\n`);
          if (count >= 200) { clearInterval(timer); res.end('data: [DONE]\n\n'); }
        }, 30);
        res.on('close', () => clearInterval(timer));
        return;
      }
      if (lastUser.includes('代号是什么')) { sse(res, ['代号是', '蓝鲸']); return; }
      if (lastUser.includes('排版样例')) { sse(res, [MARKDOWN_SAMPLE]); return; }
      if (lastUser.includes('工作台动作测试')) { sse(res, [], { id: 'call-studio', name: 'studio_action', arguments: JSON.stringify({ action: 'project.list', params: {} }) }); return; }
      if (lastUser.includes('记住代号蓝鲸')) { sse(res, ['已记住', '蓝鲸']); return; }
      if (lastUser.includes('XSS测试')) { sse(res, ['<strong>安全</strong><script>window.__xss=1<\/script><img src="x" onerror="window.__xss=1">']); return; }
      sse(res, ['你好，', 'mCodex']);
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, state })));
}

async function main() {
  const debugPort = await freePort();
  const modelPort = await freePort();
  const mock = await startMock(modelPort);
  const profile = path.join(PROFILE, String(debugPort));
  const executable = process.env.VERIFY_EXE ? path.resolve(ROOT, process.env.VERIFY_EXE) : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgs = process.env.VERIFY_APP ? [path.resolve(ROOT, process.env.VERIFY_APP)] : process.env.VERIFY_EXE ? [] : [ROOT];
  const child = spawn(executable, [
    ...appArgs, '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: process.env.VERIFY_EXE || process.env.VERIFY_APP ? ['ignore', 'pipe', 'pipe'] : 'ignore', windowsHide: true });
  if (child.stdout) child.stdout.on('data', (chunk) => console.error(`[app] ${chunk}`));
  if (child.stderr) child.stderr.on('data', (chunk) => console.error(`[app:err] ${chunk}`));
  let cdp;
  let floatingCdp;
  const sessionIds = [];
  const projectIds = [];
  let oldClipboard = '';
  let approvalFile = '';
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

    check('Assistant preload API 已注册', await cdp.evaluate(`Boolean(window.studio && window.studio.assistant)`));
    const expectedIds = [
      'assistantNew', 'assistantBrowser', 'assistantSettings', 'assistantFloat', 'assistantClose',
      'assistantHistory', 'assistantMessages', 'assistantInput', 'assistantSend', 'assistantAttach',
      'assistantModel', 'assistantThinking', 'assistantPermission', 'assistantContext', 'assistantChips',
    ];
    const dom = await cdp.evaluate(`Object.fromEntries(${JSON.stringify(expectedIds)}.map((id) => [id, Boolean(document.getElementById(id))]))`);
    for (const id of expectedIds) check(`参照画布控件 ${id}`, Boolean(dom && dom[id]));
    check('@引用与历史侧栏基线', await cdp.evaluate(`Boolean(document.getElementById('assistantMention') && document.getElementById('assistantHistoryPanel'))`));

    await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify({ enabled: true, baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'assistant-test-key', model: 'assistant-test' })})`);
    const session = await cdp.evaluate(`api.assistant.create({ title: '助手端到端验证' })`);
    sessionIds.push(session.id);
    await cdp.evaluate(`location.reload(); true`);
    await sleep(2200);
    await cdp.evaluate(`window.__assistantEvents = []; window.__assistantOff = api.assistant.onRun((payload) => window.__assistantEvents.push(payload)); true`);

    const waitMessage = async (runId) => {
      for (let i = 0; i < 150; i += 1) {
        const data = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
        const message = data.messages.find((item) => item.runId === runId && item.role === 'assistant');
        if (message && message.status !== 'running') return { session: data, message };
        await sleep(100);
      }
      throw new Error(`运行 ${runId} 未在15秒内结束`);
    };
    const sendAndWait = async (text, extra = {}) => {
      const started = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, text, model: 'auto', thinking: 'default', permission: 'manual', ...extra })})`);
      if (!started || !started.ok) throw new Error(started?.error || '发送失败');
      return waitMessage(started.runId);
    };

    const basic = await sendAndWait('普通问答测试');
    check('真实IPC流式问答', basic.message.status === 'done' && basic.message.content === '你好，mCodex',
      JSON.stringify({ content: basic.message.content, status: basic.message.status, runId: basic.message.runId, users: basic.session.messages.filter((item) => item.role === 'user').map((item) => item.content) }));
    const deltaCount = await cdp.evaluate(`window.__assistantEvents.filter((item) => item.type === 'message.delta').length`);
    check('SSE delta 到达渲染层', deltaCount >= 2, `delta=${deltaCount}`);
    // 流式增量被合并到时间窗后渲染，界面文本仍必须是完整的两片内容
    await sleep(140);
    const streamText = await cdp.evaluate(`document.getElementById('assistantMessages')?.textContent || ''`);
    check('流式合并后界面文本完整', streamText.includes('你好，mCodex'), streamText.slice(0, 80));

    await sendAndWait('记住代号蓝鲸');
    const context = await sendAndWait('代号是什么');
    check('多轮历史理解', context.message.content === '代号是蓝鲸', context.message.content);
    check('历史请求包含前轮内容', mock.state.requests.at(-1).messages.some((item) => item.content.startsWith('记住代号蓝鲸')));

    const toolRun = await sendAndWait('工具执行测试');
    const toolEvents = toolRun.message.events.filter((item) => item.type.startsWith('tool.'));
    check('真实只读工具执行', toolRun.message.content === '工具执行完成' && toolEvents.length >= 2, toolRun.message.content);
    check('工具事件含参数输出耗时', toolEvents.some((item) => item.type === 'tool.started' && item.name === 'list_dir')
      && toolEvents.some((item) => item.type === 'tool.finished' && typeof item.durationMs === 'number' && item.output.length > 0));
    await sleep(250);
    const execution = await cdp.evaluate(`(() => { const roots = [...document.querySelectorAll('.assistant-execution')]; const root = roots.find((el) => el.textContent.includes('列目录')) || roots.at(-1); if (!root) return { text: '', titles: [], nested: 0 }; root.querySelectorAll('details').forEach((el) => { el.open = true; }); return { text: root.textContent, titles: [...root.querySelectorAll('.assistant-tool-title')].map((el) => ({ text: el.textContent, hint: el.title })), nested: root.querySelectorAll('details').length + (root.tagName === 'DETAILS' ? 1 : 0) }; })()`);
    check('执行过程两级折叠与输出/耗时',
      execution.text.includes('查看执行过程') && execution.text.includes('已执行 · 列目录')
      && execution.text.includes('耗时') && execution.text.includes('输出') && execution.nested >= 2,
      JSON.stringify(execution.titles));
    check('执行卡片标题用中文而不是英文工具名',
      execution.titles.length > 0 && execution.titles.every((item) => !/list_dir|read_file|studio_action|run_shell/.test(item.text))
      && execution.titles.some((item) => item.text === '已执行 · 列目录' && /list_dir/.test(item.hint)),
      JSON.stringify(execution.titles));

    // studio_action 的卡片标题要显示中文动作名，而不是 project.list 这样的英文 id
    await sendAndWait('工作台动作测试', { permission: 'auto' });
    await sleep(250);
    const studioCard = await cdp.evaluate(`(() => {
      const root = [...document.querySelectorAll('.assistant-execution')].at(-1);
      if (!root) return null;
      const el = root.querySelector('.assistant-tool-title');
      return el ? { text: el.textContent, hint: el.title } : null;
    })()`);
    check('工作台动作卡片显示中文动作名',
      Boolean(studioCard && studioCard.text === '已执行 · 工作台 · 查项目列表' && /project\.list/.test(studioCard.hint)),
      JSON.stringify(studioCard));

    oldClipboard = await cdp.evaluate(`navigator.clipboard ? navigator.clipboard.readText().catch(() => '') : ''`);    await cdp.evaluate(`document.querySelector('[data-copy-message]')?.click()`);
    await sleep(100);
    const copied = await cdp.evaluate(`navigator.clipboard ? navigator.clipboard.readText().catch(() => '') : ''`);
    const copyButton = await cdp.evaluate(`document.querySelector('[data-copy-message]')?.textContent || ''`);
    check('消息复制', copied.length > 0 || copyButton.includes('已复制'), copied ? `chars=${copied.length}` : copyButton);

    // 浏览器剪贴板被权限拒绝（无用户手势）时必须回退主进程写入，按钮仍要真正生效
    const copyFallback = await cdp.evaluate(`(async () => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: async () => { throw new Error('NotAllowedError'); },
      });
      let rejected = false;
      try { await navigator.clipboard.writeText('probe'); } catch { rejected = true; }
      document.querySelector('[data-copy-message]')?.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const label = document.querySelector('[data-copy-message]')?.textContent || '';
      delete navigator.clipboard.writeText;
      return { rejected, label, restored: typeof navigator.clipboard.writeText === 'function' };
    })()`);
    check('浏览器剪贴板被拒时回退主进程写入',
      copyFallback.rejected && copyFallback.restored && copyFallback.label === '已复制',
      JSON.stringify(copyFallback));

    const contextBar = await cdp.evaluate(`document.getElementById('assistantContext')?.textContent || ''`);
    check('上下文条展示接口真实 token 与百分比',
      /上次 [\d,]+ tokens/.test(contextBar) && !contextBar.includes('（估算）') && contextBar.includes('上下文 10%'),
      contextBar);

    // ── 长文排版：表格 / 标题 / 嵌套列表 / 引用 / 分隔线 ──
    await sendAndWait('排版样例', { permission: 'auto' });
    await sleep(200);
    const layout = await cdp.evaluate(`(() => {
      const body = [...document.querySelectorAll('.assistant-markdown')].at(-1);
      if (!body) return null;
      const style = (el) => el ? getComputedStyle(el) : null;
      const table = body.querySelector('table');
      const th = body.querySelector('th');
      const td = body.querySelector('td');
      const h2 = body.querySelector('h2');
      const p = body.querySelectorAll('p')[1];
      const li = body.querySelector('li');
      const quote = body.querySelector('blockquote');
      const hr = body.querySelector('hr');
      const nested = body.querySelector('ol ul');
      const px = (value) => Math.round(parseFloat(value) || 0);
      return {
        hasTable: Boolean(table),
        tableFontSize: table ? px(style(table).fontSize) : 0,
        tableOverflow: table ? style(table).overflowX : '',
        thBg: th ? style(th).backgroundColor : '',
        thNowrap: th ? style(th).whiteSpace : '',
        tdPadding: td ? px(style(td).paddingTop) : 0,
        h2Border: h2 ? px(style(h2).borderBottomWidth) : 0,
        h2FontSize: h2 ? px(style(h2).fontSize) : 0,
        pMargin: p ? px(style(p).marginTop) : 0,
        liMargin: li ? px(style(li).marginTop) : 0,
        markdownLineHeight: Math.round(parseFloat(style(body).lineHeight) * 100) / 100,
        nestedIndent: nested ? px(style(nested).paddingLeft) : 0,
        quoteBg: quote ? style(quote).backgroundColor : '',
        hrWidth: hr ? px(style(hr).borderTopWidth) : 0,
      };
    })()`);
    check('长文表格采用紧凑排版且表头可辨',
      Boolean(layout && layout.hasTable && layout.tableFontSize <= 11 && layout.thNowrap === 'nowrap'
        && layout.thBg !== 'rgba(0, 0, 0, 0)' && layout.thBg !== 'transparent' && layout.tdPadding >= 4
        && layout.tableOverflow === 'auto'),
      JSON.stringify(layout));
    check('标题与段落有明确层级间距',
      Boolean(layout && layout.h2Border >= 1 && layout.h2FontSize > layout.tableFontSize
        && layout.pMargin >= 6 && layout.liMargin >= 2 && layout.markdownLineHeight >= 1.75
        && layout.nestedIndent > 0 && layout.hrWidth >= 1),
      JSON.stringify(layout));

    await cdp.evaluate(`document.getElementById('agentPanel')?.classList.add('show'); true`);
    await sleep(260);
    const box = await cdp.evaluate(`(() => {
      const el = [...document.querySelectorAll('.assistant-markdown')].at(-1);
      if (!el) return null;
      el.scrollIntoView({ block: 'start' });
      const r = el.getBoundingClientRect();
      return { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: r.width + 16, height: r.height + 16 };
    })()`);
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: { ...box, width: Math.min(box.width, 900), height: Math.min(box.height, 1200), scale: 1 },
    });
    const shotFile = path.join(OUTPUT_DIR, 'assistant-markdown.png');
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.writeFileSync(shotFile, Buffer.from(shot.result.data, 'base64'));
    check('排版截图已生成', Boolean(box && box.width > 120) && fs.statSync(shotFile).size > 10000, `${shotFile} ${JSON.stringify(box)}`);
    await cdp.evaluate(`navigator.clipboard ? navigator.clipboard.writeText(${JSON.stringify(oldClipboard)}).catch(() => null) : null`);

    await cdp.evaluate(`(() => { const input = document.getElementById('assistantInput'); input.value = '@'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(300);
    check('@引用动态补全', await cdp.evaluate(`!document.getElementById('assistantMention').hidden && document.getElementById('assistantMention').children.length > 0`));
    await cdp.evaluate(`document.getElementById('assistantInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

    const project = await cdp.evaluate(`api.createProject('verify_assistant_attachment')`);
    projectIds.push(project.id);
    const info = await cdp.evaluate(`api.info()`);
    const source = path.join(info.projectRoot, project.id, 'project.json');
    const picked = await cdp.evaluate(`api.assistant.pick(${JSON.stringify({ sessionId: session.id, kind: 'asset', paths: [source] })})`);
    check('素材附件真实复制与只读授权', Boolean(picked.attachments?.[0]?.path && fs.existsSync(picked.attachments[0].path)));

    approvalFile = path.join(info.projectRoot, 'assistant-approval.txt');
    await cdp.evaluate(`window.__assistantAsks = []; window.__assistantAskOff = api.assistant.onAsk((payload) => { window.__assistantAsks.push(payload); setTimeout(() => api.assistant.answer(payload.id, 'y'), 0); }); true`);
    const approval = await sendAndWait('审批测试');
    const asks = await cdp.evaluate(`window.__assistantAsks`);
    await cdp.evaluate(`window.__assistantAskOff && window.__assistantAskOff(); true`);
    check('写文件审批携带session/run并真实落盘', approval.message.status === 'done' && asks.length === 1
      && asks[0].sessionId === session.id && asks[0].runId === approval.message.runId && fs.existsSync(approvalFile), JSON.stringify(asks));

    // ── /plan 计划模式 ──
    const planProject = await cdp.evaluate(`api.createProject('verify_plan_mode')`);
    projectIds.push(planProject.id);
    const planRoot = path.join(info.projectRoot, planProject.id);
    const planDocsDir = path.join(planRoot, '.trae', 'documents');
    const listPlans = () => (fs.existsSync(planDocsDir) ? fs.readdirSync(planDocsDir).filter((name) => name.endsWith('_plan.md')) : []);
    await cdp.evaluate(`window.__planAnswers = []; window.__planAutoAnswer = 'y';
      window.__planAskOff = api.assistant.onAsk((payload) => {
        window.__planAnswers.push({ id: payload.id, kind: payload.kind, planPath: payload.planPath });
        if (payload.kind === 'plan-approval' && window.__planAutoAnswer !== null) {
          setTimeout(() => api.assistant.answer(payload.id, window.__planAutoAnswer), 0);
        }
      }); true`);

    const planRun = await sendAndWait('/plan 把计划模式集成到助手', { projectId: planProject.id, permission: 'auto' });
    const planFiles = listPlans();
    check('计划文档落盘到项目 .trae/documents', planFiles.length === 1, planFiles.join(','));
    const planBody = planFiles.length ? fs.readFileSync(path.join(planDocsDir, planFiles[0]), 'utf8') : '';
    check('计划包含固定六段', ['仓库研究', '涉及文件与模块', '实施步骤', '依赖与注意事项', '验证', '风险']
      .every((section) => planBody.includes(`## ${section}`)), planBody.slice(0, 40));
    const planMsg = planRun.message;
    const planOrder = planMsg.events.map((event) => event.type + (event.decision ? `:${event.decision}` : '') + (event.name ? `:${event.name}` : ''));
    check('计划卡与阶段事件完整', Boolean(planMsg.plan?.path) && planMsg.plan.phase === 'done'
      && planOrder.includes('plan.created') && planOrder.includes('plan.approval:approve'), planOrder.slice(0, 8).join(' | '));
    const approveIndex = planOrder.findIndex((item) => item === 'plan.approval:approve');
    const writeIndex = planOrder.findIndex((item) => item.startsWith('tool.started:write_file'));
    check('批准事件先于执行写入', approveIndex >= 0 && writeIndex > approveIndex);
    check('批准后真实执行并落盘', planMsg.status === 'done' && fs.existsSync(path.join(planRoot, 'plan-executed.txt')));
    const planAnswers = await cdp.evaluate(`window.__planAnswers`);
    check('批准闸门带 kind 与计划路径', planAnswers.some((item) => item.kind === 'plan-approval' && item.planPath === planMsg.plan?.path));

    const planRead = await cdp.evaluate(`api.assistant.planRead(${JSON.stringify(session.id)}, ${JSON.stringify(planMsg.id)})`);
    check('计划预览可读取正文', planRead.exists === true && planRead.content.includes('## 实施步骤'));
    const planReadTraversal = await cdp.evaluate(`api.assistant.planRead(${JSON.stringify(session.id)}, ${JSON.stringify(session.id)}).then(() => 'ok').catch((error) => String(error))`);
    check('计划预览拒绝非计划消息', planReadTraversal !== 'ok');

    await cdp.evaluate(`window.__planAutoAnswer = 'n'; true`);
    const denyRun = await sendAndWait('/plan 拒绝分支验证', { projectId: planProject.id, permission: 'auto' });
    check('拒绝后不进入执行', denyRun.message.status === 'done'
      && denyRun.message.events.some((event) => event.type === 'plan.approval' && event.decision === 'deny')
      && !denyRun.message.events.some((event) => event.type === 'tool.started' && event.name === 'write_file'));

    await cdp.evaluate(`window.__planAutoAnswer = null; true`);
    const cancelPlan = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, projectId: planProject.id, text: '/plan 取消分支验证', model: 'auto', thinking: 'default', permission: 'auto' })})`);
    let planCreatedSeen = false;
    for (let i = 0; i < 100; i += 1) {
      const data = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
      const message = data.messages.find((item) => item.runId === cancelPlan.runId && item.role === 'assistant');
      if (message?.events?.some((event) => event.type === 'plan.created')) { planCreatedSeen = true; break; }
      await sleep(80);
    }
    await cdp.evaluate(`api.assistant.cancel(${JSON.stringify(session.id)})`);
    const cancelledPlan = await waitMessage(cancelPlan.runId);
    check('批准等待中可取消', planCreatedSeen && cancelledPlan.message.status === 'cancelled' && cancelledPlan.message.plan?.phase === 'cancelled');

    await cdp.evaluate(`window.__planAutoAnswer = 'y'; true`);
    const plansBeforeSkip = listPlans().length;
    mock.state.planMode = 'noplan';
    const skipRun = await sendAndWait('/plan 解释一下计划模式', { projectId: planProject.id, permission: 'auto' });
    check('非编辑请求不生成计划', skipRun.message.status === 'done' && listPlans().length === plansBeforeSkip
      && skipRun.message.events.some((event) => event.type === 'plan.skipped')
      && !skipRun.message.content.includes('[[NO-PLAN]]'));

    mock.state.planMode = 'incomplete';
    const repairRun = await sendAndWait('/plan 缺段修复验证', { projectId: planProject.id, permission: 'auto' });
    check('计划缺段自动补全一次', repairRun.message.status === 'done'
      && repairRun.message.events.some((event) => event.type === 'plan.stage' && String(event.text).includes('补全')));
    mock.state.planMode = 'full';

    // ── /agent 全崽编排 ──
    await cdp.evaluate(`window.__agentAnswers = []; window.__agentAutoAnswer = 'y';
      window.__agentAskOff = api.assistant.onAsk((payload) => {
        if (payload.kind !== 'agent-plan-approval') return;
        window.__agentAnswers.push({ id: payload.id, kind: payload.kind, sessionId: payload.sessionId });
        if (window.__agentAutoAnswer !== null) setTimeout(() => api.assistant.answer(payload.id, window.__agentAutoAnswer), 0);
      }); true`);

    const agentUsage = await sendAndWait('/agent', { projectId: planProject.id });
    check('/agent 空任务给出用法', agentUsage.message.status === 'done' && agentUsage.message.content.includes('用法：/agent'), agentUsage.message.content.slice(0, 30));

    const agentRun = await sendAndWait('/agent 编排验证：先拆结构再落地', { projectId: planProject.id, permission: 'manual' });
    const agentMsg = agentRun.message;
    const agentSteps = agentMsg.agent?.steps || [];
    check('编排拆解为多步并随消息持久化', agentMsg.agent?.phase === 'done' && agentSteps.length === 2
      && agentSteps[0].title === '拆解结构' && agentSteps[1].title === '落地实现', JSON.stringify(agentSteps.map((step) => `${step.index}:${step.title}:${step.status}`)));
    check('每步都有摘要与耗时', agentSteps.every((step) => step.status === 'done'
      && typeof step.durationMs === 'number' && step.durationMs >= 0 && Boolean(step.summary)), JSON.stringify(agentSteps.map((step) => step.summary)));

    const agentOrder = agentMsg.events.filter((event) => event.type.startsWith('agent.'))
      .map((event) => `${event.type}${event.stepId ? `:${event.stepId}:${event.status}` : ''}`);
    check('编排事件顺序为计划→逐步执行→结束', agentOrder[0] === 'agent.plan'
      && agentOrder.slice(1, 5).join('|') === 'agent.step:step-1:running|agent.step:step-1:done|agent.step:step-2:running|agent.step:step-2:done'
      && agentOrder.at(-1) === 'agent.done', agentOrder.join(' | '));
    check('严格串行：同一时刻只有一个步骤运行', (() => {
      let running = 0;
      let peak = 0;
      for (const event of agentMsg.events) {
        if (event.type !== 'agent.step') continue;
        if (event.status === 'running') { running += 1; peak = Math.max(peak, running); }
        if (event.status === 'done' || event.status === 'failed') running -= 1;
      }
      return peak === 1 && running === 0;
    })());
    check('批准闸门使用编排专用 kind', (await cdp.evaluate(`window.__agentAnswers`)).some((item) => item.kind === 'agent-plan-approval' && item.sessionId === session.id));

    const agentRead = await cdp.evaluate(`api.assistant.agentRead(${JSON.stringify(session.id)}, ${JSON.stringify(agentMsg.id)})`);
    check('编排记录可回看', agentRead.agent?.phase === 'done' && agentRead.agent?.steps?.length === 2);
    await sleep(250);
    const agentCard = await cdp.evaluate(`(() => {
      const card = document.querySelector('.assistant-agent');
      if (!card) return { text: '', steps: 0, badge: '' };
      return {
        text: card.textContent,
        steps: card.querySelectorAll('.assistant-agent-step').length,
        doneMarks: card.querySelectorAll('.assistant-agent-mark.done').length,
        badge: card.querySelector('.assistant-agent-badge')?.textContent || '',
      };
    })()`);
    check('渲染层编排卡显示步骤与完成态', agentCard.steps === 2 && agentCard.doneMarks === 2
      && agentCard.text.includes('拆解结构') && agentCard.badge.includes('已完成'), JSON.stringify(agentCard));
    const agentReadInvalid = await cdp.evaluate(`api.assistant.agentRead(${JSON.stringify(session.id)}, ${JSON.stringify(basic.message.id)}).then(() => 'ok').catch((error) => String(error))`);
    check('无编排记录的消息拒绝读取', agentReadInvalid !== 'ok');

    await cdp.evaluate(`window.__agentAutoAnswer = 'n'; true`);
    const agentDeny = await sendAndWait('/agent 拒绝分支验证：先拆结构再落地', { projectId: planProject.id, permission: 'auto' });
    check('拒绝后不执行任何步骤', agentDeny.message.status === 'cancelled' && agentDeny.message.agent?.phase === 'cancelled'
      && !agentDeny.message.events.some((event) => event.type === 'agent.step'), agentDeny.message.content.slice(0, 20));

    await cdp.evaluate(`window.__agentAutoAnswer = null; true`);
    const agentCancel = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, projectId: planProject.id, text: '/agent 取消分支验证：先拆结构再落地', model: 'auto', thinking: 'default', permission: 'auto' })})`);
    for (let i = 0; i < 100; i += 1) {
      const data = await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`);
      const message = data.messages.find((item) => item.runId === agentCancel.runId && item.role === 'assistant');
      if (message?.events?.some((event) => event.type === 'agent.plan')) break;
      await sleep(80);
    }
    await cdp.evaluate(`api.assistant.cancel(${JSON.stringify(session.id)})`);
    const cancelledAgent = await waitMessage(agentCancel.runId);
    check('等待批准时可取消编排', cancelledAgent.message.status === 'cancelled' && cancelledAgent.message.agent?.phase === 'cancelled'
      && !cancelledAgent.message.events.some((event) => event.type === 'agent.step'));

    await cdp.evaluate(`window.__agentAutoAnswer = null; true`);
    const buttonRun = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, projectId: planProject.id, text: '/agent 卡片批准验证：先拆结构再落地', model: 'auto', thinking: 'default', permission: 'auto' })})`);
    let approveClicked = false;
    for (let i = 0; i < 150; i += 1) {
      approveClicked = await cdp.evaluate(`(() => { const btn = document.querySelector('[data-agent-approve]'); if (!btn || btn.disabled) return false; btn.click(); return true; })()`);
      if (approveClicked) break;
      await sleep(80);
    }
    const buttonDone = await waitMessage(buttonRun.runId);
    check('编排卡按钮可批准并跑完各步', approveClicked && buttonDone.message.status === 'done'
      && buttonDone.message.agent?.steps?.every((step) => step.status === 'done'), `clicked=${approveClicked}`);

    await cdp.evaluate(`window.__agentAutoAnswer = 'y'; true`);
    const autoRun = await sendAndWait('把首页和详情页一起做，顺便补上设置页的暗色主题', { projectId: planProject.id, permission: 'auto' });
    check('普通对话自动升级为编排', Boolean(autoRun.message.agent) && autoRun.message.agent.steps.length === 2
      && autoRun.message.events.some((event) => event.type === 'notice' && event.text.includes('编排模式')));
    await cdp.evaluate(`window.__agentAskOff && window.__agentAskOff(); window.__agentAutoAnswer = null; true`);

    const models = await cdp.evaluate(`api.assistant.models()`);
    check('在线模型目录与自动模式', models.offline === false && models.models.some((item) => item.id === 'assistant-test') && models.models.some((item) => item.id === 'auto'));
    await cdp.evaluate(`api.assistant.settingsSave({ panelWidth: 487, permission: 'full' })`);
    const fullSettings = await cdp.evaluate(`api.assistant.settingsGet()`);
    check('设置与完全访问持久化', fullSettings.panelWidth === 487 && fullSettings.permission === 'full');
    await cdp.evaluate(`api.assistant.settingsSave({ permission: 'manual' })`);

    await cdp.evaluate(`api.assistant.settingsSave({ thinking: 'high' })`);
    const reasoning = await sendAndWait('思考参数测试', { thinking: 'high' });
    check('思考强度不支持时明确降级', mock.state.reasoningRejects >= 1 && reasoning.message.events.some((item) => item.type === 'notice' && item.text.includes('不支持思考强度')),
      JSON.stringify({ rejects: mock.state.reasoningRejects, notices: reasoning.message.events.filter((item) => item.type === 'notice').map((item) => item.text) }));

    const plugins = await cdp.evaluate(`api.assistant.plugins()`);
    // 「操作电脑」由原生本机能力直接点亮，其余未配置项仍必须是待添加
    check('十三类插件状态与未配置提示', plugins.length === 13 && plugins.every((item) => ['ready', 'needs-setup', 'unavailable'].includes(item.state))
      && plugins.find((item) => item.id === 'computer-use')?.state === 'ready'
      && plugins.filter((item) => item.id !== 'comfyui' && item.id !== 'computer-use').every((item) => item.state === 'needs-setup'));

    const browser = await cdp.evaluate(`api.assistant.browser({ visible: true, url: ${JSON.stringify(`http://127.0.0.1:${modelPort}/browser`)} })`);
    check('受限浏览器显示', browser.visible && browser.url.includes('/browser'));
    await cdp.evaluate(`api.assistant.browser({ visible: false })`);
    const unsafe = await cdp.evaluate(`api.assistant.browser({ visible: true, url: 'file:///C:/Windows/System32/drivers/etc/hosts' }).then(() => 'allowed').catch((error) => String(error))`);
    check('浏览器拒绝file协议', unsafe.includes('仅支持 HTTP/HTTPS'));
    await cdp.evaluate(`api.assistant.browser({ visible: false }).catch(() => null)`);

    const floated = await cdp.evaluate(`api.assistant.float(${JSON.stringify(session.id)})`);
    check('独立浮窗创建', floated.ok === true);
    await sleep(700);
    const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((res) => res.json());
    const floatingPage = pages.find((item) => item.url.includes('assistant=detached'));
    check('浮窗加载同一会话', Boolean(floatingPage && floatingPage.url.includes(encodeURIComponent(session.id))));
    if (floatingPage) {
      floatingCdp = cdpClient(floatingPage.webSocketDebuggerUrl);
      await floatingCdp.ready;
      await sleep(500);
      check('detached模式仅显示助手', await floatingCdp.evaluate(`document.body.classList.contains('assistant-detached') && Boolean(document.getElementById('agentPanel'))`));
      floatingCdp.close(); floatingCdp = null;
      await cdp.evaluate(`api.assistant.float(${JSON.stringify(session.id)})`);
    }

    const xss = await sendAndWait('XSS测试');
    await sleep(250);
    const xssDom = await cdp.evaluate(`(() => { const messages = [...document.querySelectorAll('.assistant-message')]; const target = messages.find((el) => el.textContent.includes('安全')); return target ? { html: target.innerHTML, xss: Boolean(window.__xss) } : { html: '', xss: Boolean(window.__xss) }; })()`);
    check('Markdown保留安全格式并清除脚本', xssDom.html.includes('<strong>安全</strong>') && !xssDom.html.includes('<script') && !xssDom.html.includes('onerror') && !xssDom.xss && xss.message.status === 'done');

    const cancelStart = await cdp.evaluate(`api.assistant.send(${JSON.stringify({ sessionId: session.id, text: '取消测试', model: 'auto', thinking: 'default', permission: 'manual' })})`);
    await sleep(150);
    await cdp.evaluate(`api.assistant.cancel(${JSON.stringify(session.id)})`);
    const cancelled = await waitMessage(cancelStart.runId);
    check('流式取消与状态持久化', cancelled.message.status === 'cancelled');

    const second = await cdp.evaluate(`api.assistant.create({ title: '待删除验证会话' })`);
    sessionIds.push(second.id);
    await cdp.evaluate(`api.assistant.rename(${JSON.stringify(second.id)}, '已重命名验证')`);
    const searched = await cdp.evaluate(`api.assistant.list('已重命名')`);
    check('历史搜索与重命名', searched.length === 1 && searched[0].id === second.id);
    await cdp.evaluate(`api.assistant.remove(${JSON.stringify(second.id)})`);
    check('历史删除不影响其它会话', (await cdp.evaluate(`api.assistant.get(${JSON.stringify(session.id)})`)).id === session.id);
    check('无渲染脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' / '));
  } finally {
    if (floatingCdp) floatingCdp.close();
    if (cdp) {
      await cdp.evaluate(`(async () => {
        try { window.__assistantOff && window.__assistantOff(); } catch {}
        try { window.__planAskOff && window.__planAskOff(); } catch {}
        try { window.__agentAskOff && window.__agentAskOff(); } catch {}
        for (const id of ${JSON.stringify(sessionIds)}) { try { await api.assistant.remove(id); } catch {} }
        for (const id of ${JSON.stringify(projectIds)}) { try { await api.deleteProject(id); } catch {} }
        try { await api.apiConfigReset('llm'); } catch {}
        try { await api.assistant.browser({ visible: false }); } catch {}
        return true;
      })()`).catch(() => {});
      cdp.close();
    }
    try { child.kill(); } catch { /* 忽略退出失败 */ }
    await sleep(400);
    mock.server.close();
    if (approvalFile) { try { fs.rmSync(approvalFile, { force: true }); } catch { /* 忽略清理失败 */ } }
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 留待下次清理 */ }
  }
}

try {
  await main();
} catch (error) {
  check('验证脚本执行完成', false, error?.stack || error?.message || String(error));
}
const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
process.exit(failed.length ? 1 : 0);
