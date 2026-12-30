/**
 * 模型接入页结构验证
 *
 * 验证「模型接入」改造为两级结构后：
 * 1. 入口只呈现「对话模型 / 生成模型」两张类型卡；
 * 2. 进入子页后按类型过滤卡片，返回可回到类型选择；
 * 3. 原有的服务商预设、模型、Key、高级设置与底部保存按钮全部保留；
 * 4. 切换过程不产生渲染脚本异常。
 *
 * 用法：node scripts/verify-models.mjs
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-models-profile');
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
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
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 超时`)); }, 20000);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    errors,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate 失败');
      return response.result?.result?.value;
    },
  };
}

async function main() {
  const debugPort = await freePort();
  const profile = path.join(PROFILE, String(debugPort));
  const executable = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const child = spawn(executable, [
    ROOT,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: 'ignore', windowsHide: true });

  let cdp;
  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
        const page = pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached'));
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch { /* 等待启动 */ }
      await sleep(500);
    }
    if (!wsUrl) throw new Error('应用未能在 30 秒内启动');
    cdp = cdpClient(wsUrl);
    await cdp.ready;
    await sleep(1800);

    await cdp.evaluate(`(async () => { await openSettings(); switchSettingsPage('models'); return true; })()`);
    await sleep(600);

    const hub = await cdp.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('[data-models-enter]'));
      return {
        hubVisible: !document.getElementById('modelsHub').hidden,
        detailHidden: document.getElementById('modelsDetail').hidden,
        count: cards.length,
        titles: cards.map((el) => el.querySelector('b')?.textContent || ''),
        descs: cards.map((el) => el.querySelector('i')?.textContent || ''),
      };
    })()`);
    check('模型接入默认停在类型选择', hub.hubVisible && hub.detailHidden);
    check('类型选择只有两张卡', hub.count === 2, JSON.stringify(hub.titles));
    check('两张卡分别为对话模型与生成模型', hub.titles.join('/') === '对话模型/生成模型', hub.titles.join('/'));
    check('卡片描述与截图一致',
      hub.descs[0] === '用于 Agent 对话，支持 OpenAI、Anthropic 等兼容接口。'
      && hub.descs[1] === '用于图片、视频、语音和音乐生成。');

    const chatView = await cdp.evaluate(`(() => {
      document.querySelector('[data-models-enter="chat"]').click();
      const vis = (group) => !document.querySelector('[data-models-group="' + group + '"]').hidden;
      return {
        detailVisible: !document.getElementById('modelsDetail').hidden,
        hubHidden: document.getElementById('modelsHub').hidden,
        title: document.getElementById('modelsDetailTitle').textContent,
        chatFirstCardVisible: vis('chat'),
        genHidden: document.querySelector('[data-models-group="gen"]').hidden,
      };
    })()`);
    check('进入对话模型后展开详情', chatView.detailVisible && chatView.hubHidden);
    check('对话子页标题正确', chatView.title === '对话模型', chatView.title);
    check('对话子页只显示对话相关卡片', chatView.chatFirstCardVisible && chatView.genHidden);

    const back = await cdp.evaluate(`(() => {
      document.getElementById('modelsBack').click();
      return { hubVisible: !document.getElementById('modelsHub').hidden, detailHidden: document.getElementById('modelsDetail').hidden };
    })()`);
    check('返回可回到类型选择', back.hubVisible && back.detailHidden);

    const genView = await cdp.evaluate(`(async () => {
      document.querySelector('[data-models-enter="gen"]').click();
      await new Promise((r) => setTimeout(r, 120));
      const groups = Array.from(document.querySelectorAll('[data-models-group]'));
      return {
        title: document.getElementById('modelsDetailTitle').textContent,
        visible: groups.filter((el) => !el.hidden).map((el) => el.dataset.modelsGroup),
        hiddenChat: document.querySelector('[data-models-group="chat"]').hidden,
      };
    })()`);
    check('生成子页标题正确', genView.title === '生成模型', genView.title);
    check('生成子页只显示生成相关卡片', genView.hiddenChat && genView.visible.every((g) => g === 'gen'),
      `可见 ${genView.visible.length} 张`);

    const fields = await cdp.evaluate(`(() => {
      const ids = ['sChatPreset', 'sChatModel', 'sChatKey', 'sChatSaveTest', 'sImagePreset', 'sImageModel',
        'sImageKey', 'sImageSaveTest', 'sVideoPreset', 'sVideoModel', 'sVideoKey', 'sVideoSaveTest',
        'sSpeechVoice', 'sTtsPreset', 'sModelsAdvanced', 'sSave'];
      return { missing: ids.filter((id) => !document.getElementById(id)),
        presetOptions: document.getElementById('sChatPreset').options.length };
    })()`);
    check('原有配置控件无缺失', fields.missing.length === 0, fields.missing.join(',') || '全部存在');
    check('服务商预设已填充', fields.presetOptions > 1, `${fields.presetOptions} 个选项`);

    // 预设与卡片的联动仍生效：切服务商应带出模型建议
    const linkage = await cdp.evaluate(`(async () => {
      const sel = document.getElementById('sChatPreset');
      const target = Array.from(sel.options).find((o) => o.value && o.value !== sel.value);
      if (!target) return { ok: false, reason: '无可切换项' };
      sel.value = target.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      return { ok: true, model: document.getElementById('sChatModel').value,
        base: document.getElementById('sLlmBase').value };
    })()`);
    check('切换服务商仍自动带出模型/地址', linkage.ok && Boolean(linkage.model) && Boolean(linkage.base),
      linkage.ok ? `${linkage.model} @ ${linkage.base}` : linkage.reason);

    check('切换过程无渲染脚本异常', cdp.errors.length === 0, cdp.errors[0] || '');
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    child.kill();
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('失败项：' + results.filter((item) => !item.ok).map((item) => item.name).join('、'));
    process.exitCode = 1;
  }
}

await main();
