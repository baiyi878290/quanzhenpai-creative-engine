/**
 * 创意灵感入口门禁（P1 + P2 验收）
 *
 * 真实 Electron + 真实 IPC + 本地 mock SSE（严格 JSON 分片推送），量六件事：
 *   a) 三处入口（首页 / 创作编辑器 / 空画布）都存在，且挂的是同一个输入行节点；
 *   b) 空输入时 4 个示例可点、点一下填入并聚焦；
 *   c) 发一句话后 8 秒内出现 3 张方向卡（mock 返回严格 JSON）；
 *   d)「再改一句」把该方向的 logline 回填到输入框；
 *   e)「换一批」会真的重发一次模型请求；
 *   f) 未配置模型时主按钮置灰并显示「未配置模型 · 去配置」。
 *
 * 关于 f：本机 .env / 已有配置可能让 hasKey 为真，那样天然测不到门控分支；
 * 这时会临时把 state.info.hasKey 置假跑一次（只改渲染层快照，不动配置与 IPC），
 * 并在输出里注明「模拟」，跑完立刻还原。
 *
 * 跑法：node scripts/verify-inspire-flow.mjs
 * 退出码：0 = 全部通过；1 = 有失败项。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-inspire-profile');
const WAIT_CARDS_MS = 8000;
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

/** mock 返回的方向：字段严格按 schema，这样渲染层走的是「结构化卡片」而不是降级路径 */
const DIRECTIONS = [
  {
    title: '悬疑 · 90 秒',
    logline: '两个陌生人交换的其实不是秘密',
    beats: ['夜班店员一直盯着门口', '打烊前十分钟停电', '秘密留在收银台上'],
    output: '剧本 + 6 镜分镜',
  },
  {
    title: '荒诞喜剧 · 60 秒',
    logline: '同一段对话被三方各自误读',
    beats: ['外卖员听错门牌号', '三个人各讲一套版本', '监控录像成了唯一证人'],
    output: '剧本 + 8 镜分镜',
  },
  {
    title: '温柔治愈 · 120 秒',
    logline: '交换的不是秘密而是没说完的遗憾',
    beats: ['便利店最后一次营业', '两个人带来同一张旧照片', '灯灭之后才说出口'],
    output: '剧本 + 5 镜分镜',
  },
];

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
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 20秒超时`)); }, 20000);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    errors,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

/** mock 模型：立刻回 200，然后把一段严格 JSON 按 40 字切片推下去（覆盖流式解析路径） */
/** 降级路径用的纯文本回复：模型没按 schema 说话时必须还能出卡，不能卡在「生成中」 */
const TEXT_REPLY = [
  '荒诞喜剧 · 60 秒',
  '外卖员把最后一单送到了三年前的地址，收件人竟然是他自己。',
  '',
  '悬疑 · 90 秒',
  '便利店的监控每天多出十分钟没人记得的录像。',
  '',
  '温柔治愈 · 120 秒',
  '旧收音机每天播报第二天的天气，只有奶奶当真。',
].join('\n');

/**
 * 三件套用的 mock 回复（P3）。
 * 为什么按提示语分流：剧本段与分镜段走的是同一条助手会话，同一个
 * /chat/completions 端点，只能靠请求正文里的「只输出剧本正文 / 只输出 JSON 数组」区分；
 * 方向卡的提示语是「只输出 JSON，不要解释」，与分镜段不同，不会被误判。
 */
const SCRIPT_REPLY = [
  '场景 1 · 夜 · 便利店',
  '人物：夜班店员、两个躲雨的陌生人。',
  '雨砸在卷帘门上。两个陌生人隔着货架站着，谁也没先开口。',
  '陌生人甲：我要说的这事，出了这个门就不认了。',
  '灯忽然灭了一瞬，收银台上的小票被风翻了一页。',
  '',
  '场景 2 · 夜 · 收银台',
  '停电后只剩应急灯。两人把秘密写在同张小票背面，写完各自折好。',
  '陌生人乙：等来电了，我们就当没见过。',
  '灯亮起来，收银台上只剩一张被撕成两半的小票。',
].join('\n');

const BOARD_REPLY = JSON.stringify([
  { no: 1, scene: 'S01', shotSize: '特写', camera: '固定机位', seconds: 3, visual: '夜雨打在卷帘门上，水痕顺着缝隙往下淌。', dialogue: '', prompt: '特写+雨打卷帘门+夜+冷调+固定机位' },
  { no: 2, scene: 'S01', shotSize: '中景', camera: '缓慢横移', seconds: 2.5, visual: '便利店门被推开，两个湿透的陌生人站在门口。', dialogue: '陌生人甲：借个地方躲一下。', prompt: '中景+两人进门+便利店暖光+横移' },
  { no: 3, scene: 'S01', shotSize: '近景', camera: '手持', seconds: 3, visual: '两人隔着货架对视，谁也不说话。', dialogue: '', prompt: '近景+隔货架对视+货架逆光+手持轻晃' },
  { no: 4, scene: 'S01', shotSize: '特写', camera: '固定机位', seconds: 2, visual: '应急灯亮起，小票被风翻了一页。', dialogue: '陌生人甲：出了这个门就不认了。', prompt: '特写+小票+应急灯+暗部压深' },
  { no: 5, scene: 'S02', shotSize: '中景', camera: '缓推', seconds: 3.5, visual: '两人在收银台前写同一张小票。', dialogue: '', prompt: '中景+两人写字+收银台+缓推' },
  { no: 6, scene: 'S02', shotSize: '远景', camera: '固定机位', seconds: 3, visual: '灯亮，收银台上只剩撕成两半的小票。', dialogue: '陌生人乙：当没见过。', prompt: '远景+空收银台+撕开小票+冷白' },
]);

/** 把一段文本切成流式分片：既要走流式解析路径，也别把单次请求拖太久 */
function chunkText(text, size) {
  const parts = [];
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  return parts;
}

async function startMock(port) {
  const state = { requests: 0, urls: [], boardFail: 0, scriptRequests: 0, boardRequests: 0 };
  const body = JSON.stringify({ directions: DIRECTIONS });
  const parts = chunkText(body, 40);
  const textParts = chunkText(TEXT_REPLY, 30);
  const scriptParts = chunkText(SCRIPT_REPLY, 40);
  const boardParts = chunkText(BOARD_REPLY, 40);
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += String(chunk); });
    req.on('end', () => {
      const url = String(req.url || '');
      state.urls.push(`${req.method} ${url}`);
      if (url.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'inspire-test' }] }));
        return;
      }
      if (!url.includes('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      state.requests += 1;
      /* 只看「最后一条用户消息」：剧本与分镜走同一条助手会话，
         第二个请求的 body 里带着剧本段的提示语与正文，拿整个 body 做 includes
         会把分镜请求误判成剧本请求（第一次跑就是这么翻车的）。 */
      let lastUser = raw;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.messages)) {
          const users = parsed.messages.filter((item) => item && item.role === 'user');
          if (users.length) lastUser = String(users[users.length - 1].content || '');
        }
      } catch { /* 不是 JSON body 就用整段 */ }
      const isBoard = lastUser.includes('只输出 JSON 数组');
      const isScript = !isBoard && lastUser.includes('只输出剧本正文');
      if (isScript) state.scriptRequests += 1;
      if (isBoard) {
        state.boardRequests += 1;
        // 注入「分镜段失败」：只让分镜这一段失败，剧本与画布必须保留下来
        if (state.boardFail > 0) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock 分镜段失败' } }));
          return;
        }
      }
      // 请求正文里带「降级测试」时改回一段纯文本，用来验证解析失败也不卡死
      const streamParts = raw.includes('降级测试')
        ? textParts
        : isScript ? scriptParts : isBoard ? boardParts : parts;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      let index = 0;
      const timer = setInterval(() => {
        if (index >= streamParts.length) {
          clearInterval(timer);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: streamParts[index] } }] })}\n\n`);
        index += 1;
      }, 20);
      res.on('close', () => clearInterval(timer));
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, state };
}

/** 页面内小工具：切页与轮询等待，避免每一步都在 Node 里写 setTimeout 循环 */const PAGE_HELPERS = `(() => {
  const S = (window.__inspireVerify = window.__inspireVerify || {});
  S.activePage = () => { const el = document.querySelector('.page.active'); return el ? el.id : ''; };
  S.switchPage = async (page) => {
    const item = document.querySelector('.nav-item[data-page="' + page + '"]');
    if (!item) return { ok: false, reason: '侧栏没有 data-page=' + page };
    const set = item.closest('.nav-set[data-set]');
    if (set && set.classList.contains('is-collapsed')) {
      const label = document.querySelector('.nav-group[data-collapsible="' + set.dataset.set + '"]');
      if (label) label.click();
    }
    item.click();
    const want = 'page-' + page;
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline) {
      const active = document.querySelector('.page.active');
      if (active && active.id === want) return { ok: true };
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    return { ok: false, reason: '未切到 ' + want, active: S.activePage() };
  };
  S.waitFor = async (fn, timeoutMs) => {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      try { if (fn()) return true; } catch (err) { /* 元素还没出现 */ }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return false;
  };
  // 点击数计：只数真实 click 事件（脚本里 el.click() 也会派发 click，所以量到的是「用户要做的点击动作」）
  S.resetClicks = () => {
    if (!S.meterInstalled) {
      S.meterInstalled = true;
      S.clickCount = 0;
      document.addEventListener('click', () => { S.clickCount += 1; }, true);
    }
    S.clickCount = 0;
    return true;
  };
  // 计数器与取值函数分开命名：同名会把数字覆盖成函数（上一版就踩过）
  S.clicks = () => S.clickCount || 0;
})();`;

/* 三件套要跑两次模型调用，单次 evaluate 等不了（CDP 单条 20 秒超时），
   所以在 Node 侧轮询：每次只问一次状态，总时长由这里控制 */
async function waitRunStatus(cdp, want, totalMs = 90000) {
  const deadline = Date.now() + totalMs;
  while (Date.now() < deadline) {
    const status = await cdp.evaluate(`window.qfInspire.getRun().status`).catch(() => '');
    if (status === want) return true;
    await sleep(400);
  }
  return false;
}

async function waitStepStatus(cdp, key, want, totalMs = 90000) {
  const deadline = Date.now() + totalMs;
  while (Date.now() < deadline) {
    const status = await cdp.evaluate(
      `(window.qfInspire.getRun().steps.find((step) => step.key === ${JSON.stringify(key)}) || {}).status`,
    ).catch(() => '');
    if (status === want) return true;
    await sleep(400);
  }
  return false;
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
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let appLog = '';
  if (child.stdout) child.stdout.on('data', (chunk) => { appLog += String(chunk); });
  if (child.stderr) child.stderr.on('data', (chunk) => { appLog += String(chunk); });

  let cdp;
  /** 真实 settings.json 里原有的对话接口配置：跑完要原样写回 */
  let originalLlm = null;
  let llmTouched = false;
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
    // 入口节点由启动流程渲染，等它真的出现再断言，避免把「还没挂」判成「没挂」
    for (let i = 0; i < 40; i += 1) {
      const ready = await cdp.evaluate('Boolean(state.info) && Boolean(document.getElementById("inspireGo"))').catch(() => false);
      if (ready) break;
      await sleep(200);
    }

    /* 先把「未配置模型」这条测掉：新 profile 也可能因为仓库根的 .env 而 hasKey 为真，
       所以先看真实值；真配了就用渲染层快照临时置假（不动配置、不动 IPC），跑完还原。 */
    const gate = await cdp.evaluate(`(() => {
      const before = state.info ? state.info.hasKey : null;
      const simulated = before !== false;
      if (simulated) state.info = Object.assign({}, state.info, { hasKey: false });
      syncInspireBar();
      const go = document.getElementById('inspireGo');
      const note = document.getElementById('inspireNote');
      const out = {
        simulated,
        gated: Boolean(go) && go.getAttribute('aria-disabled') === 'true' && go.classList.contains('is-gated'),
        noteText: note ? note.textContent : '',
        noteVisible: Boolean(note) && !note.hidden,
      };
      if (simulated) state.info = Object.assign({}, state.info, { hasKey: before });
      syncInspireBar();
      return out;
    })()`);
    check('未配置模型时主按钮置灰并提示「未配置模型 · 去配置」',
      gate && gate.gated && gate.noteVisible && /未配置模型/.test(gate.noteText || ''),
      `${gate && gate.simulated ? '本机已配置模型，本次用渲染层快照模拟未配置' : '本机未配置模型，真实态'} · ${JSON.stringify(gate)}`);

    /* 配好 mock 接口后重载一次，让 state.info.hasKey 与真实启动路径一致。
       数据目录是全机共用的 settings.json，所以先记下原配置，跑完原样写回。 */
    const originalLlmConfig = await cdp.evaluate(`api.apiConfigList().then((data) => (data && data.configs && data.configs.llm) || null)`);
    originalLlm = originalLlmConfig;
    llmTouched = true;
    await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify({ enabled: true, baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'inspire-test-key', model: 'inspire-test' })})`);
    await cdp.evaluate('location.reload(); true');
    await sleep(2400);
    await cdp.evaluate(PAGE_HELPERS);
    await cdp.evaluate(`__inspireVerify.waitFor(() => Boolean(document.getElementById('inspireInput')), 8000)`);

    /* (a) 三处入口：同一节点被搬到不同宿主 */
    const home = await cdp.evaluate(`(() => {
      const bar = document.getElementById('inspireBar');
      const host = document.getElementById('inspireHome');
      if (bar) window.__inspireNode = bar;
      return {
        mounted: Boolean(bar) && Boolean(host) && host.contains(bar),
        input: Boolean(document.getElementById('inspireInput')),
        selects: document.querySelectorAll('#inspireBar select').length,
        active: document.querySelector('.page.active') ? document.querySelector('.page.active').id : '',
      };
    })()`);
    check('首页入口存在（#inspireHome 内是统一输入行）',
      home && home.mounted && home.input && home.selects === 2, JSON.stringify(home));

    await cdp.evaluate(`__inspireVerify.switchPage('editor')`);
    const editor = await cdp.evaluate(`(() => {
      const bar = document.getElementById('inspireBar');
      const host = document.getElementById('inspireEditor');
      const task = document.getElementById('edTask');
      return {
        mounted: Boolean(bar) && Boolean(host) && host.contains(bar),
        sameNode: Boolean(bar) && bar === window.__inspireNode,
        input: Boolean(document.getElementById('inspireInput')),
        // 入口必须在 #edTask 之上（文档序在前），原有输入框语义不变
        aboveTask: Boolean(bar) && Boolean(task) && (bar.compareDocumentPosition(task) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        active: document.querySelector('.page.active') ? document.querySelector('.page.active').id : '',
      };
    })()`);
    check('创作编辑器入口是同一个输入行（同一节点，#edTask 之上）',
      editor && editor.mounted && editor.sameNode && editor.input && editor.aboveTask, JSON.stringify(editor));

    await cdp.evaluate(`__inspireVerify.switchPage('canvas')`);
    const entryReady = await cdp.evaluate(`__inspireVerify.waitFor(() => {
      const btn = document.getElementById('cvInspireEntry');
      return Boolean(btn) && Boolean(document.getElementById('cvInspireHost'));
    }, 6000)`);
    const canvas = await cdp.evaluate(`(() => {
      const btn = document.getElementById('cvInspireEntry');
      if (btn) btn.click();
      const bar = document.getElementById('inspireBar');
      const host = document.getElementById('cvInspireHost');
      return {
        mounted: Boolean(bar) && Boolean(host) && host.contains(bar),
        sameNode: Boolean(bar) && bar === window.__inspireNode,
        input: Boolean(document.getElementById('inspireInput')),
        active: document.querySelector('.page.active') ? document.querySelector('.page.active').id : '',
      };
    })()`);
    check('空画布入口点开后是同一个输入行（同一节点）',
      entryReady && canvas && canvas.mounted && canvas.sameNode && canvas.input, `${JSON.stringify(canvas)} entry=${entryReady}`);

    /* (b) 空输入时 4 个示例可点填入 */
    await cdp.evaluate(`__inspireVerify.switchPage('home')`);
    const examples = await cdp.evaluate(`(() => {
      const chips = [...document.querySelectorAll('#inspireExamples .inspire-chip')];
      const first = chips[0];
      const label = first ? first.textContent : '';
      if (first) first.click();
      const input = document.getElementById('inspireInput');
      return {
        count: chips.length,
        label,
        value: input ? input.value : '',
        focused: Boolean(input) && document.activeElement === input,
        filled: Boolean(input) && input.value === label && label.length > 0,
      };
    })()`);
    check('空输入展示 4 个示例，点一下填入并聚焦',
      examples && examples.count === 4 && examples.filled && examples.focused, JSON.stringify(examples));

    /* (c) 发一句话后 8 秒内出现 3 张方向卡 */
    // 提示语不能踩到助手的「自动升级为编排」判定：编排要求项目工作区，在首页/空画布上会被直接拒绝
    const promptText = await cdp.evaluate(`inspirePrompt('雨夜便利店，两个陌生人交换秘密', 0)`);
    const ACTION_WORDS = ['建', '创建', '新增', '添加', '改', '修改', '重构', '删除', '移除', '写', '补',
      '接入', '对接', '生成', '迁移', '部署', '测试', '验证', '优化', '修复', '替换'];
    const MULTI_HINT = /(分几步|拆一下|拆成|一起做|顺便|逐个|依次|先.*再.*最后)/;
    const hits = ACTION_WORDS.filter((word) => promptText.includes(word)).length;
    const upgraded = /^\s*\/(agent|super)\b/i.test(promptText) || /^\s*\/plan\b/i.test(promptText)
      || (MULTI_HINT.test(promptText) && hits >= 1) || (promptText.length >= 24 && hits >= 2);
    check('方向提示语不会触发助手自动编排（编排需要项目工作区）', !upgraded,
      `hits=${hits} multi=${MULTI_HINT.test(promptText)} len=${promptText.length}`);
    // 命中助手的动作解析就不会走对话模型，方向卡永远拿不到 JSON
    const HERMES_HINTS = /(叠化|转场|黑场|擦除|擦拭|字幕|移动|移到|挪到|拖到|时长|改成|调整为|拆分镜|拆镜头|切分镜|分镜脚本|生图|出图|出画面|时间线|重排|铺轨|导出|成片|渲染|项目列表|列出项目|有哪些项目|我的项目|新建项目|建个项目|创建项目)/;
    check('方向提示语不会命中助手的动作解析（否则不走对话模型）', !HERMES_HINTS.test(promptText),
      `hit=${(promptText.match(HERMES_HINTS) || [''])[0]}`);

    const sentAt = Date.now();
    await cdp.evaluate(`document.getElementById('inspireGo').click(); true`);
    const cardsReady = await cdp.evaluate(`__inspireVerify.waitFor(() => document.querySelectorAll('.inspire-card').length >= 3, ${WAIT_CARDS_MS})`);
    const cards = await cdp.evaluate(`(() => {
      const list = [...document.querySelectorAll('.inspire-card')];
      return {
        count: list.length,
        titles: list.map((el) => (el.querySelector('.inspire-card-title') || {}).textContent || ''),
        beats: list.map((el) => el.querySelectorAll('.inspire-beats li').length),
        degraded: list.some((el) => el.classList.contains('is-degraded')),
        hasPick: Boolean(list[0] && list[0].querySelector('[data-act="pick"]')),
      };
    })()`);
    const elapsed = Date.now() - sentAt;
    // 失败时把模块状态一起打出来：省得为了「为什么没出卡」再手工复跑一次
    const debug = await cdp.evaluate(`(() => {
      const s = window.qfInspire.getState();
      const box = document.getElementById('inspireCards');
      return {
        status: s.status, error: s.error, batch: s.batch, sessionId: s.sessionId,
        bufferLen: s.buffer.length, buffer: s.buffer.slice(0, 160),
        hasKey: state.info ? state.info.hasKey : null,
        baseUrl: state.info ? state.info.baseUrl : null,
        cardsText: (box ? box.textContent : '').slice(0, 160),
      };
    })()`).catch(() => null);
    check('发一句话后 8 秒内出现 3 张方向卡（mock 严格 JSON）',
      cardsReady && cards.count === 3 && cards.beats.every((n) => n === 3) && !cards.degraded && cards.hasPick,
      `${elapsed}ms · urls=${JSON.stringify(mock.state.urls)} · ${JSON.stringify(cards)} · ${JSON.stringify(debug)}`);

    /* (d)「再改一句」把 logline 回填输入框 */
    const refine = await cdp.evaluate(`(() => {
      const card = document.querySelector('.inspire-card');
      if (!card) return { want: '', value: '', focused: false, missing: true };
      const logline = card.querySelector('.inspire-card-logline');
      const want = logline ? logline.textContent : '';
      const btn = card.querySelector('[data-act="refine"]');
      if (btn) btn.click();
      const input = document.getElementById('inspireInput');
      return { want, value: input ? input.value : '', focused: Boolean(input) && document.activeElement === input };
    })()`);
    check('「再改一句」把该方向的 logline 回填到输入框并聚焦',
      refine && refine.want && refine.value === refine.want && refine.focused, JSON.stringify(refine));

    /* (e)「换一批」真的重发一次请求 */
    const beforeReroll = mock.state.requests;
    const rerollClicked = await cdp.evaluate(`(() => {
      const area = document.querySelector('.inspire-foot');
      if (!area) return false;
      const btn = [...area.querySelectorAll('button')].find((el) => el.textContent.trim() === '换一批');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    let afterReroll = beforeReroll;
    for (let i = 0; i < 80; i += 1) {
      afterReroll = mock.state.requests;
      if (afterReroll > beforeReroll) break;
      await sleep(100);
    }
    check('「换一批」会重发模型请求', rerollClicked && afterReroll > beforeReroll,
      `requests ${beforeReroll} → ${afterReroll}`);
    const rerolled = await cdp.evaluate(`__inspireVerify.waitFor(() => document.querySelectorAll('.inspire-card').length >= 3, ${WAIT_CARDS_MS})`);
    check('换一批之后卡片仍然可用', Boolean(rerolled), `cards=${await cdp.evaluate(`document.querySelectorAll('.inspire-card').length`)}`);

    /* 额外：模型不按 schema 说话时必须降级成纯文本卡 + 「直接生成」，不能卡在「生成中」 */
    await cdp.evaluate(`(() => {
      const input = document.getElementById('inspireInput');
      input.value = '降级测试：雨夜便利店';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      return true;
    })()`);
    await cdp.evaluate(`document.getElementById('inspireGo').click(); true`);
    const degradedReady = await cdp.evaluate(`__inspireVerify.waitFor(() => document.querySelectorAll('.inspire-card.is-degraded').length >= 3, ${WAIT_CARDS_MS})`);
    const degraded = await cdp.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.inspire-card.is-degraded')];
      const foot = document.querySelector('.inspire-foot');
      const direct = foot ? [...foot.querySelectorAll('button')].some((el) => el.textContent.trim() === '直接生成') : false;
      const first = cards[0] ? cards[0].querySelector('.inspire-card-title') : null;
      return {
        count: cards.length,
        direct,
        title: first ? first.textContent : '',
        loading: document.querySelectorAll('.ui-loading').length,
      };
    })()`);
    check('解析失败降级为纯文本卡 + 「直接生成」（不卡死）',
      degradedReady && degraded.count === 3 && degraded.direct && degraded.loading === 0, JSON.stringify(degraded));

    /* ══ P3：选中即产出三件套（g / h / i / k）══════════════════════════
       项目名由「想法前 12 字」决定，所以测试想法带 stress- 前缀：
       跑完会在数据目录落一个 stress-* 项目，不碰用户已有项目。 */
    await cdp.evaluate(`__inspireVerify.switchPage('home')`);
    const STRESS_IDEA = 'stress-灵感三件套 雨夜便利店两个陌生人交换秘密';
    await cdp.evaluate(`(() => {
      const input = document.getElementById('inspireInput');
      input.value = ${JSON.stringify(STRESS_IDEA)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      inspire.text = input.value;
      return true;
    })()`);
    // 三件套的提示语必须避开助手的动作解析与自动编排，否则请求根本到不了对话模型（详见 studio.js 注释）
    const pipePrompts = await cdp.evaluate(`(() => {
      const dir = {
        title: ${JSON.stringify(DIRECTIONS[0].title)},
        logline: ${JSON.stringify(DIRECTIONS[0].logline)},
        beats: ${JSON.stringify(DIRECTIONS[0].beats)},
        idea: ${JSON.stringify(STRESS_IDEA)},
        style: '自动',
        duration: '自动',
      };
      return { script: inspireScriptPrompt(dir), board: inspireBoardPrompt('场景 1 · 夜 · 便利店\\n人物：两人。\\n雨砸在卷帘门上。') };
    })()`);
    const promptHits = (text) => ACTION_WORDS.filter((word) => String(text || '').includes(word)).length;
    const promptUpgraded = (text) => /\/(agent|super)\b/i.test(text)
      || (MULTI_HINT.test(text) && promptHits(text) >= 1) || (String(text || '').length >= 24 && promptHits(text) >= 2);
    check('三件套提示语不会触发助手动作解析/自动编排',
      !HERMES_HINTS.test(pipePrompts.script) && !HERMES_HINTS.test(pipePrompts.board)
        && !promptUpgraded(pipePrompts.script) && !promptUpgraded(pipePrompts.board),
      `script: hermes=${(pipePrompts.script.match(HERMES_HINTS) || [''])[0]} hits=${promptHits(pipePrompts.script)} upgraded=${promptUpgraded(pipePrompts.script)} · `
        + `board: hermes=${(pipePrompts.board.match(HERMES_HINTS) || [''])[0]} hits=${promptHits(pipePrompts.board)} upgraded=${promptUpgraded(pipePrompts.board)}`);
    // 从「入口」开始计点击数：输入是键盘动作，不计 click
    await cdp.evaluate(`__inspireVerify.resetClicks()`);
    await cdp.evaluate(`document.getElementById('inspireGo').click(); true`); // 点击 1
    const cardsForPipe = await cdp.evaluate(`__inspireVerify.waitFor(() => document.querySelectorAll('.inspire-card [data-act="pick"]').length >= 3, ${WAIT_CARDS_MS})`);
    const pickedOnce = await cdp.evaluate(`(() => {
      const btn = document.querySelector('.inspire-card [data-act="pick"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`); // 点击 2
    const pipelineDone = await waitRunStatus(cdp, 'done', 90000);
    const pipeState = await cdp.evaluate(`(() => {
      const run = window.qfInspire.getRun();
      const box = document.getElementById('inspireResult');
      const progress = document.getElementById('inspireProgress');
      return {
        run,
        resultText: box ? box.textContent : '',
        progressVisible: Boolean(progress) && !progress.hidden,
        steps: run.steps,
      };
    })()`);
    const projectId = (pipeState && pipeState.run && pipeState.run.projectId) || '';
    const projectRoot = await cdp.evaluate(`state.info && state.info.projectRoot ? state.info.projectRoot : ''`);
    const projectDir = projectId && projectRoot ? path.join(projectRoot, projectId) : '';
    const readProjectFile = (name) => {
      if (!projectDir) return '';
      try { return fs.readFileSync(path.join(projectDir, name), 'utf8'); } catch { return ''; }
    };
    const scriptRaw = readProjectFile('script.md');
    const boardRaw = readProjectFile('board.json');
    const canvasRaw = readProjectFile('canvas.json');
    let boardRows = [];
    try { const parsed = JSON.parse(boardRaw); if (Array.isArray(parsed)) boardRows = parsed; } catch { /* 断言里会体现 */ }
    check('g) 选中后项目目录里 script.md / board.json / canvas.json 都已落盘且非空',
      Boolean(projectId) && scriptRaw.trim().length > 0 && boardRows.length > 0 && canvasRaw.trim().length > 0,
      `dir=${projectDir} script=${scriptRaw.length}B board=${boardRows.length}镜 canvas=${canvasRaw.length}B 进度=${JSON.stringify(pipeState && pipeState.steps)}`);

    let canvasData = {};
    try { canvasData = JSON.parse(canvasRaw) || {}; } catch { canvasData = {}; }
    const canvasNodes = Array.isArray(canvasData.nodes) ? canvasData.nodes : [];
    const canvasEdges = Array.isArray(canvasData.edges) ? canvasData.edges : [];
    const xs = canvasNodes.map((node) => Number(node.x) || 0);
    const ascending = xs.length > 1 && xs.every((x, index) => index === 0 || x > xs[index - 1]);
    const fieldsOk = canvasNodes.length >= 3 && canvasNodes.every((node) => node.id && node.type
      && Number.isFinite(Number(node.x)) && Number.isFinite(Number(node.y))
      && Number(node.w) > 0 && Number(node.h) > 0);
    check('h) canvas.json 新增 ≥3 个节点且形成链（edges 或 x 单调递增）',
      fieldsOk && (canvasEdges.length >= 2 || ascending),
      `nodes=${canvasNodes.length} edges=${canvasEdges.length} types=${canvasNodes.map((node) => node.type).join(',')} ascending=${ascending}`);

    const resultShots = Number(((pipeState && pipeState.resultText || '').match(/已生成\s*(\d+)\s*镜/) || [])[1] || 0);
    check('i) 结果条的 N 与 board.json 的真实镜数一致',
      pipelineDone && resultShots > 0 && resultShots === boardRows.length,
      `结果条=${resultShots} board=${boardRows.length} 文本=${(pipeState && pipeState.resultText || '').slice(0, 80)}`);

    /* k) 点击数：输入（键盘，不计）→ 生成方向 1 → 选这个 2 → 打开画布 3 */
    const canvasOpened = await cdp.evaluate(`(() => {
      const btn = document.querySelector('.inspire-result-act[data-act="open-canvas"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`); // 点击 3
    await sleep(900);
    const clickState = await cdp.evaluate(`(() => ({
      clicks: window.__inspireVerify.clicks(),
      page: document.querySelector('.page.active') ? document.querySelector('.page.active').id : '',
      nodes: document.querySelectorAll('#cvWorld .cv-node').length,
    }))()`);
    check('k) 从入口到三件套完成（含打开画布）点击数 ≤4',
      cardsForPipe && pickedOnce && pipelineDone && canvasOpened && clickState
        && clickState.clicks <= 4 && clickState.page === 'page-canvas' && clickState.nodes >= 3,
      `clicks=${clickState && clickState.clicks} page=${clickState && clickState.page} 画布节点=${clickState && clickState.nodes}`);

    /* j) 分镜段失败：mock 对分镜请求返回 500，验证「已完成段保留 + 失败段可重试 + 重试成功」 */
    mock.state.boardFail = 1;
    await cdp.evaluate(`__inspireVerify.switchPage('home')`);
    await cdp.evaluate(`(() => {
      const input = document.getElementById('inspireInput');
      input.value = 'stress-分镜失败 老式电梯停在陌生楼层';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      inspire.text = input.value;
      return true;
    })()`);
    await cdp.evaluate(`document.getElementById('inspireGo').click(); true`);
    await cdp.evaluate(`__inspireVerify.waitFor(() => document.querySelectorAll('.inspire-card [data-act="pick"]').length >= 1, ${WAIT_CARDS_MS})`);
    await cdp.evaluate(`(() => { const btn = document.querySelector('.inspire-card [data-act="pick"]'); if (btn) btn.click(); return true; })()`);
    const failRunDone = await waitRunStatus(cdp, 'done', 90000);
    const failState = await cdp.evaluate(`(() => {
      const run = window.qfInspire.getRun();
      const row = document.querySelector('.inspire-step[data-step="board"]');
      return {
        steps: run.steps,
        boardStatus: row ? row.dataset.status : '',
        hasRetry: Boolean(row && row.querySelector('[data-act="retry"]')),
        reason: row && row.querySelector('.inspire-step-error') ? row.querySelector('.inspire-step-error').textContent : '',
      };
    })()`);
    // 重试前先记下已完成段的产出：重试只该补分镜，不该把剧本再写一遍
    const scriptBeforeRetry = readProjectFile('script.md');
    mock.state.boardFail = 0;
    const retryClicked = await cdp.evaluate(`(() => {
      const btn = document.querySelector('.inspire-step[data-step="board"] [data-act="retry"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const retryDone = await waitStepStatus(cdp, 'board', 'done', 90000);
    const afterRetry = await cdp.evaluate(`(() => {
      const run = window.qfInspire.getRun();
      const box = document.getElementById('inspireResult');
      return { steps: run.steps, shots: run.shots, resultText: box ? box.textContent : '' };
    })()`);
    const boardAfterRetry = (() => {
      try { const parsed = JSON.parse(readProjectFile('board.json')); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
    })();
    const stepOf = (list, key) => (list || []).find((step) => step.key === key) || {};
    check('j) 分镜段失败时保留已完成段、失败段可重试、重试后成功',
      failRunDone && retryClicked && retryDone
        && stepOf(failState && failState.steps, 'script').status === 'done'
        && stepOf(failState && failState.steps, 'canvas').status === 'done'
        && stepOf(failState && failState.steps, 'board').status === 'failed'
        && Boolean(failState && failState.hasRetry)
        && scriptBeforeRetry === readProjectFile('script.md')
        && stepOf(afterRetry && afterRetry.steps, 'board').status === 'done'
        && boardAfterRetry.length > 0
        && Number(afterRetry && afterRetry.shots) === boardAfterRetry.length,
      `失败态=${JSON.stringify((failState || {}).steps)} 原因=${(failState || {}).reason || ''} `
        + `重试后=${JSON.stringify((afterRetry || {}).steps)} board=${boardAfterRetry.length} 剧本未重写=${scriptBeforeRetry === readProjectFile('script.md')}`);

    check('无渲染脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' / '));
  } finally {
    // 还原真实 settings.json 里的对话接口配置：本机数据目录是全机共用的，不能留给 mock。
    // 原来若已指向本机回环（上一次验证脚本留下的死端口），就顺手停用该槽位，回落到 .env。
    if (cdp && llmTouched) {
      const restore = originalLlm && /^https?:\/\/(127\.0\.0\.1|localhost)\b/i.test(originalLlm.baseUrl || '')
        ? { ...originalLlm, enabled: false, baseUrl: '', apiKey: '', model: '' }
        : originalLlm;
      if (restore) {
        try {
          await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify(restore)})`);
        } catch { /* 应用可能已退出 */ }
      }
    }
    try { cdp?.close(); } catch { /* 已关闭 */ }
    mock.server.close();
    if (child && !child.killed) child.kill();
    await sleep(300);
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
  if (failed.length) {
    process.exitCode = 1;
    // 失败时把应用日志尾巴打出来，省得再手工复跑一次
    if (appLog) console.log(`\n应用输出（末尾 1200 字）：\n${appLog.slice(-1200)}`);
  }
}

main().catch((error) => {
  check('验证脚本执行完成', false, error?.stack || error?.message || String(error));
  console.log(`\n${results.length - 1}/${results.length} 通过（脚本异常中止）`);
  process.exitCode = 1;
});
