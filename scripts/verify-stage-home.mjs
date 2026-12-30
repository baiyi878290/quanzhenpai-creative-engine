/**
 * 3D 舞台首页（stage-home）功能验证：只验真实运行时行为，不验外观。
 *
 * 覆盖：
 * 1. 页面在 Electron + preload 下真实启动，box3d 运行时加载成功；
 * 2. 起点模板是真实 3D 场景（卡片节点数 + 几何体数量都对得上），不是占位图；
 * 3. 「开始」把自然语言真实转换成 3D 操作并改变场景，且项目落库、计数同步；
 * 4. 空描述 / 无法解析的描述必须给出可读提示且**不写项目**（不假装成功）；
 * 5. @ 引用主体后，主体真的进入场景几何体；
 * 6. 语音输入通道 stage:asr 真实走到主进程，空数据与小数据都必须返回可读错误；
 * 7. 全程无未捕获异常。
 *
 * 用法：node scripts/verify-stage-home.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = path.join(ROOT, '.verify-stage-profile');
const PORT = 9591;
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const chrome = [
  path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
  path.join(ROOT, 'node_modules', '.bin', 'electron.cmd'),
  'electron',
].find((p) => p === 'electron' || fs.existsSync(p));

const child = spawn(chrome, ['.', '--stage-home', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
  cwd: ROOT,
  stdio: 'pipe',
  windowsHide: true,
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' },
});
child.stderr.on('data', () => {});
child.stdout.on('data', () => {});

let ws = null;
let msgId = 0;
const pending = new Map();
const pageErrors = [];

async function connect() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && /stage-home/.test(t.url));
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', reject, { once: true });
        });
        ws.addEventListener('message', (event) => {
          const msg = JSON.parse(event.data);
          if (msg.id && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
            return;
          }
          if (msg.method === 'Runtime.exceptionThrown') {
            pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
          }
          if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
            pageErrors.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
          }
        });
        send('Runtime.enable', {});
        return true;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  return false;
}

function send(method, params) {
  const id = (msgId += 1);
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve) => pending.set(id, resolve));
}

/** 在页面里执行表达式（支持 await），返回真实值 */
async function evaluate(expression) {
  const res = await send('Runtime.evaluate', {
    expression: `(async () => { ${expression} })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.text);
  return res.result?.result?.value;
}

try {
  const ok = await connect();
  if (!ok) throw new Error(`无法连接到 stage-home 页面（端口 ${PORT}）`);
  // 等首个模板载入完成
  for (let i = 0; i < 30; i += 1) {
    const ready = await evaluate('return Boolean(window.QFrame3D && window.QFrame3D.debug().nodeCount > 0);');
    if (ready) break;
    await sleep(400);
  }

  const boot = await evaluate(`return {
    has3d: Boolean(window.QFrame3D),
    nodes: window.QFrame3D ? window.QFrame3D.debug().nodeCount : -1,
    models: window.QFrame3D ? window.QFrame3D.debug().modelCount : -1,
    cards: document.querySelectorAll('#stage-cards .card').length,
    tplLabel: document.getElementById('allTemplates').textContent,
    status: document.getElementById('stage-status').textContent
  };`);
  check('页面加载后 3D 运行时可用', boot.has3d === true);
  check('首屏模板是真实 3D 场景（4 个卡片节点 + ≥1 个几何体）', boot.nodes === 4 && boot.models >= 1, `nodes=${boot.nodes} models=${boot.models}`);
  check('起点模板数量与界面文案一致（不虚构 165）', boot.cards === 7 && /内置模板 7/.test(boot.tplLabel), `${boot.cards} 张 / ${boot.tplLabel}`);

  // 切换模板必须真的换场景
  const switched = await evaluate(`
    document.querySelectorAll('#stage-cards .card')[3].click();
    await new Promise((r) => setTimeout(r, 400));
    const d = window.QFrame3D.debug();
    return { nodes: d.nodeCount, models: d.modelCount, status: document.getElementById('stage-status').textContent };
  `);
  check('切换起点模板后场景真实重建', switched.nodes === 4 && switched.models >= 1 && /东京/.test(switched.status), `${switched.status}`);

  // 空描述：必须提示且不落项目
  const empty = await evaluate(`
    localStorage.removeItem('quanframe.stage.projects');
    location.reload = () => {};
    const p = document.getElementById('stage-prompt');
    p.textContent = '';
    document.getElementById('stage-start').click();
    await new Promise((r) => setTimeout(r, 200));
    return {
      tone: document.getElementById('stage-status').dataset.tone,
      text: document.getElementById('stage-status').textContent,
      projects: JSON.parse(localStorage.getItem('quanframe.stage.projects') || '[]').length
    };
  `);
  check('空描述点开始：提示可读且不创建项目', empty.tone === 'warn' && empty.projects === 0, `${empty.text}`);

  // 无法解析的描述：明确告警，不写项目
  const nonsense = await evaluate(`
    const p = document.getElementById('stage-prompt');
    p.textContent = '随便摆弄一下';
    document.getElementById('stage-start').click();
    await new Promise((r) => setTimeout(r, 200));
    return {
      tone: document.getElementById('stage-status').dataset.tone,
      text: document.getElementById('stage-status').textContent,
      projects: JSON.parse(localStorage.getItem('quanframe.stage.projects') || '[]').length
    };
  `);
  check('无法解析的描述：给出可执行建议且不写项目', nonsense.tone === 'warn' && nonsense.projects === 0, `${nonsense.text.slice(0, 60)}`);

  // 正常描述：真执行 op、真落库、计数同步
  const built = await evaluate(`
    const p = document.getElementById('stage-prompt');
    p.textContent = '为我的短片搭建海边古镇主街，两侧小店，加一个码头，远处有海岸水面';
    document.getElementById('stage-start').click();
    await new Promise((r) => setTimeout(r, 600));
    const d = window.QFrame3D.debug();
    return {
      models: d.modelCount,
      status: document.getElementById('stage-status').textContent,
      projects: JSON.parse(localStorage.getItem('quanframe.stage.projects') || '[]'),
      label: document.getElementById('allProjects').textContent,
      chips: document.querySelectorAll('#stage-projects .proj').length
    };
  `);
  // 1 地面 + 海 + 主街 + 2 小店 + 码头 = 6
  check('「开始」真实生成 6 个几何体（地面/海/主街/2 小店/码头）', built.models === 6, `models=${built.models} status=${built.status.slice(0, 40)}`);
  check('项目真实落库并同步计数', built.projects.length === 1 && /全部项目 1/.test(built.label) && built.chips === 1, `${built.label}`);

  // @ 引用主体 → 主体进入场景
  const bound = await evaluate(`
    const p = document.getElementById('stage-prompt');
    p.focus();
    p.textContent = '@';
    p.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const menuOpen = document.getElementById('stage-subjects').dataset.open;
    document.querySelector('#stage-subjects button').click();
    p.textContent = '给码头加一座灯塔';
    document.getElementById('stage-start').click();
    await new Promise((r) => setTimeout(r, 600));
    const d = window.QFrame3D.debug();
    return { menuOpen, chips: document.querySelectorAll('#stage-chips .chip').length, models: d.modelCount,
      kinds: (d.models || []).map((m) => m.kind),
      status: document.getElementById('stage-status').textContent };
  `);
  check('输入 @ 弹出主体菜单，选择后生成引用 chip', bound.menuOpen === '1' && bound.chips === 1, `chip=${bound.chips}`);
  check('被引用主体在「开始」后真实进入场景', bound.models >= 3 && bound.kinds.includes('cylinder'), `models=${bound.models} kinds=${bound.kinds.join(',')}`);

  // 语音通道：空数据与小数据都必须返回可读错误
  const asr = await evaluate(`
    const bridge = window.studio || window.api;
    const out = { hasApi: Boolean(bridge && typeof bridge.stageAsr === 'function') };
    const a = await bridge.stageAsr({ audio: '' });
    out.emptyOk = a.ok; out.emptyErr = a.error || '';
    const tiny = btoa(String.fromCharCode(...new Uint8Array(1024)));
    const b = await bridge.stageAsr({ audio: tiny, mime: 'audio/webm' });
    out.tinyOk = b.ok; out.tinyErr = b.error || '';
    return out;
  `);
  check('语音通道已通过 preload 暴露', asr.hasApi === true);
  check('空录音数据被主进程拒绝且错误可读', asr.emptyOk === false && /没有收到录音数据/.test(asr.emptyErr), asr.emptyErr);
  check('过短录音被主进程拒绝且错误可读', asr.tinyOk === false && asr.tinyErr.length > 0, asr.tinyErr.slice(0, 50));

  check('全程无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
} catch (err) {
  check('验证脚本未抛异常', false, err && err.message ? err.message : String(err));
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  child.kill();
  await sleep(600);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
