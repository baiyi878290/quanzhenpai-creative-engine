/**
 * 视觉识别门禁（交付三）
 *
 * 真实 Electron + 真实 IPC + 真实 ffmpeg 抽帧，量五件事：
 *   1. 单图识别：对项目内真实素材跑一次 analyze，打印返回文本 / 耗时 / 模型名；
 *      本机没有视觉模型时必须如实打印 skipped 与原始错误，不许伪造结果；
 *   2. 视频理解：对真实成片按时间抽帧，断言帧数 ≥4、每帧有文案或明确失败原因；
 *   3. 越界拒绝：项目外路径（系统 hosts 文件）必须被挡；
 *   4. 越界帧数：frames>12 必须裁剪并给出 warning；
 *   5. 未配置文案：没有可用接口/Key 时错误必须指向「设置 → 模型接入」。
 *
 * 跑法：node scripts/verify-vision.mjs
 *   - 默认从 F:\mCodex Studio 里挑真实素材（只读），可用 VERIFY_VISION_DATA 改数据目录；
 *   - 用例 1/2/4 需要一条能返回图片描述的接口：默认用本地 mock 端点验证「协议 + 抽帧 + 缩图」链路，
 *     输出里会明确标 mock=true；用例 1 的真实配置结果单独打印并标注 skipped。
 *
 * 退出码：0 = 全部通过；1 = 有失败项。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const REAL_DATA = process.env.VERIFY_VISION_DATA || 'F:\\mCodex Studio';
const SAMPLE_PROJECT = '20261231-64f8d3';
const STRESS_ID = 'stress-vision';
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
    // 视觉请求最慢要等 120 秒超时，单条 CDP 给足 200 秒，否则会把「模型慢」误判成「脚本超时」
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error(`CDP ${method} 200秒超时`)); }, 200000);
    pending.set(callId, (message) => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
  return {
    ready,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.exception?.description || 'evaluate failed');
      return response.result?.result?.value;
    },
  };
}

/** 从 PNG 头里读宽高：用来验证「长边 ≤ maxSide」确实被 ffmpeg 缩过，而不是原图直传 */
function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function findSampleVideo() {
  const preferred = path.join(REAL_DATA, 'projects', SAMPLE_PROJECT, 'assets');
  const scan = (dir) => {
    try {
      return fs.readdirSync(dir).filter((name) => /\.(mp4|mov|mkv|webm)$/i.test(name)).map((name) => path.join(dir, name));
    } catch {
      return [];
    }
  };
  const hit = scan(preferred)[0];
  if (hit) return hit;
  try {
    for (const id of fs.readdirSync(path.join(REAL_DATA, 'projects'))) {
      const found = scan(path.join(REAL_DATA, 'projects', id, 'assets'))[0];
      if (found) return found;
    }
  } catch { /* 数据目录不存在时由上层报错 */ }
  return '';
}

/** 用 ffmpeg 从真实成片抽一张图当图片样本：不引入任何测试素材，样本本身就是用户真实画面 */
function extractSampleImage(video, out) {
  const args = ['-y', '-ss', '1', '-i', video, '-frames:v', '1', '-q:v', '2', out];
  const res = spawnSync('ffmpeg', args, { encoding: 'utf8', windowsHide: true });
  return res.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 1024;
}

async function launch({ dataDir, clearEnv = false }) {
  const debugPort = await freePort();
  const profile = path.join(os.tmpdir(), `mcodex-vision-profile-${debugPort}`);
  const executable = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, MCODEX_DATA_DIR: dataDir };
  if (clearEnv) {
    // 清掉所有可能顶替设置的接口变量，才能真的测到「未配置」分支
    for (const key of ['AGENT_API_KEY', 'AGENT_BASE_URL', 'AGENT_MODEL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']) env[key] = '';
  }
  const child = spawn(executable, [
    ROOT, '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
  let log = '';
  child.stdout?.on('data', (chunk) => { log += String(chunk); });
  child.stderr?.on('data', (chunk) => { log += String(chunk); });
  let wsUrl = '';
  for (let i = 0; i < 80; i += 1) {
    try {
      const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then((res) => res.json());
      const page = pages.find((item) => item.url.includes('studio.html') && !item.url.includes('assistant=detached'));
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch { /* 应用还在启动 */ }
    await sleep(500);
  }
  if (!wsUrl) {
    child.kill();
    throw new Error(`应用未在 40 秒内开放调试页面：${log.slice(-400)}`);
  }
  const cdp = cdpClient(wsUrl);
  await cdp.ready;
  for (let i = 0; i < 40; i += 1) {
    const ready = await cdp.evaluate('Boolean(window.studio && window.studio.vision)').catch(() => false);
    if (ready) break;
    await sleep(200);
  }
  return {
    cdp,
    log: () => log,
    close: async () => {
      cdp.close();
      child.kill();
      await sleep(300);
    },
  };
}

/** mock 视觉端点：只为验证协议链路（是否真的带 image_url、是否真的缩了图），输出里一律标 mock=true */
async function startMock() {
  const port = await freePort();
  const state = { calls: 0, imageCalls: 0, textCalls: 0, png: null, uriBytes: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += String(chunk); });
    req.on('end', () => {
      if (String(req.url || '').includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-vision' }] }));
        return;
      }
      if (!String(req.url || '').includes('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      state.calls += 1;
      let body = {};
      try { body = JSON.parse(raw); } catch { /* 非 JSON 直接当文本请求 */ }
      const content = body?.messages?.[0]?.content;
      let text = 'mock：画面中是一个浅色主体居中、背景偏暗的构图，未见明显人物。';
      if (Array.isArray(content)) {
        const image = content.find((part) => part && part.type === 'image_url');
        const url = image?.image_url?.url || '';
        if (url.startsWith('data:image/')) {
          state.imageCalls += 1;
          state.uriBytes = url.length;
          const base64 = url.slice(url.indexOf(',') + 1);
          state.png = pngSize(Buffer.from(base64, 'base64')) || state.png;
        }
      } else {
        state.textCalls += 1;
        text = '整体结论：mock 视频依次呈现同一主体的近景画面（mock 端点，非真实视觉模型）。\n时间轴要点：\n- 全段画面稳定。\n画面问题：未见明显问题。';
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { port, state, close: () => server.close() };
}

function writeSettings(dataDir, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
}

/** 准备一个真实项目结构：只复制素材，不碰用户项目内容 */
function seedProject(dataDir, id, { video, image }) {
  const assets = path.join(dataDir, 'projects', id, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'projects', id, 'project.json'), JSON.stringify({
    id, name: '视觉识别验证项目', mode: '国内流量剧', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8');
  const videoName = path.basename(video);
  fs.copyFileSync(video, path.join(assets, videoName));
  fs.copyFileSync(image, path.join(assets, 'sample.jpg'));
  return { assets, video: path.join(assets, videoName), image: path.join(assets, 'sample.jpg') };
}

async function main() {
  const video = findSampleVideo();
  if (!video) throw new Error(`在 ${REAL_DATA} 里找不到可用于验证的视频素材`);
  const image = path.join(os.tmpdir(), `mcodex-vision-sample-${Date.now()}.jpg`);
  if (!extractSampleImage(video, image)) throw new Error('ffmpeg 抽帧失败，无法准备图片样本（检查 ffmpeg 是否在 PATH）');
  console.log(`样本视频 ${video}`);
  console.log(`样本图片 ${image}（由该视频 1s 处抽帧得到）\n`);

  const tempRoot = path.join(os.tmpdir(), `mcodex-vision-data-${Date.now()}`);
  const seeded = seedProject(tempRoot, STRESS_ID, { video, image });

  /* ── 阶段 A：无任何接口配置 → 未配置文案 + 越界拒绝 ── */
  writeSettings(tempRoot, { chatProvider: 'cloud' });
  let app = await launch({ dataDir: tempRoot, clearEnv: true });
  try {
    const unconfigured = await app.cdp.evaluate(`window.studio.vision.analyze(${JSON.stringify({
      projectId: STRESS_ID, kind: 'image', file: seeded.image,
    })})`);
    console.log(`  未配置返回：${JSON.stringify(unconfigured)}`);
    check('5. 未配置时报错指向「设置 → 模型接入」',
      unconfigured && unconfigured.ok === false && /设置 → 模型接入/.test(unconfigured.error || ''),
      `error=${(unconfigured && unconfigured.error) || ''}`);
    console.log(`  skipped: 未配置视觉模型 · ${(unconfigured && unconfigured.error) || ''}`);

    const escaped = await app.cdp.evaluate(`window.studio.vision.analyze(${JSON.stringify({
      projectId: STRESS_ID, kind: 'image', file: 'C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts',
    })})`);
    console.log(`  越界返回：${JSON.stringify(escaped)}`);
    check('3. 项目外路径被拒绝',
      escaped && escaped.ok === false && /项目目录/.test(escaped.error || ''),
      `error=${(escaped && escaped.error) || ''}`);
  } finally {
    await app.close();
  }

  /* ── 阶段 B：指向本地 mock 视觉端点 → 图片链路 / 视频抽帧 / 帧数裁剪 ── */
  const mock = await startMock();
  writeSettings(tempRoot, {
    chatProvider: 'cloud',
    visionModel: 'mock-vision',
    apiConfigs: {
      llm: { baseUrl: `http://127.0.0.1:${mock.port}/v1`, path: '/chat/completions', model: 'mock-vision', apiKey: 'mock-key', enabled: true },
    },
  });
  app = await launch({ dataDir: tempRoot, clearEnv: true });
  try {
    const one = await app.cdp.evaluate(`window.studio.vision.analyze(${JSON.stringify({
      projectId: STRESS_ID, kind: 'image', file: seeded.image,
    })})`);
    console.log(`  单图返回：${JSON.stringify({ ok: one && one.ok, model: one && one.model, elapsedMs: one && one.elapsedMs, text: one && one.text, warnings: one && one.warnings })}`);
    check('1. 单图识别跑通（mock 端点，验证协议链路）',
      one && one.ok === true && Boolean(one.text) && one.model === 'mock-vision' && Number.isFinite(one.elapsedMs),
      `model=${one && one.model} elapsedMs=${one && one.elapsedMs}`);
    check('1b. 图片经 ffmpeg 缩到长边 ≤1280（校验 1280 默认值）',
      Boolean(mock.state.png) && Math.max(mock.state.png.width, mock.state.png.height) <= 1280,
      `实际 ${mock.state.png ? `${mock.state.png.width}x${mock.state.png.height}` : '未拿到 PNG'} · dataURI ${mock.state.uriBytes}B`);
    check('1c. 请求确实走 OpenAI 兼容 image_url + data URI',
      mock.state.imageCalls >= 1 && mock.state.uriBytes > 1000, `image_url 请求 ${mock.state.imageCalls} 次`);

    const vid = await app.cdp.evaluate(`window.studio.vision.analyze(${JSON.stringify({
      projectId: STRESS_ID, kind: 'video', file: seeded.video, frames: 4,
    })})`);
    const frames = (vid && vid.frames) || [];
    console.log(`  视频返回：${JSON.stringify({ ok: vid && vid.ok, frames: frames.length, elapsedMs: vid && vid.elapsedMs, warnings: vid && vid.warnings, text: vid && String(vid.text || '').slice(0, 160) })}`);
    check('2. 视频抽帧 ≥4 且每帧有文案或明确失败原因',
      vid && vid.ok === true && frames.length >= 4
        && frames.every((frame) => frame.text || (vid.warnings || []).some((w) => w.includes(String(frame.t)))),
      `frames=${frames.length} elapsedMs=${vid && vid.elapsedMs}`);

    const clamped = await app.cdp.evaluate(`window.studio.vision.analyze(${JSON.stringify({
      projectId: STRESS_ID, kind: 'video', file: seeded.video, frames: 99,
    })})`);
    const clampedFrames = (clamped && clamped.frames) || [];
    const clampWarning = (clamped && clamped.warnings) || [];
    console.log(`  超限返回：${JSON.stringify({ frames: clampedFrames.length, warnings: clampWarning })}`);
    check('4. frames>12 被裁剪到 12 以内并给出 warning',
      clamped && clamped.ok === true && clampedFrames.length <= 12 && clampedFrames.length >= 1
        && clampWarning.some((w) => /裁剪/.test(w)),
      `frames=${clampedFrames.length} warnings=${clampWarning.length}`);
  } finally {
    await app.close();
    mock.close();
  }

  /* ── 阶段 C：真实配置（真数据目录、真接口）→ 如实打印结果，不伪造 ── */
  const realId = `stress-vision-${Date.now().toString(36)}`;
  const realSeeded = seedProject(REAL_DATA, realId, { video, image });
  let realApp = null;
  try {
    realApp = await launch({ dataDir: REAL_DATA });
    const real = await realApp.cdp.evaluate(`window.studio.vision.analyze(${JSON.stringify({
      projectId: realId, kind: 'image', file: realSeeded.image,
    })})`);
    console.log('\n  真实配置单图结果：' + JSON.stringify(real));
    if (real && real.ok) {
      console.log(`  真实视觉：跑通 · 模型 ${real.model} · 耗时 ${real.elapsedMs}ms\n  文本：${String(real.text).slice(0, 300)}`);
      check('1-real. 真实配置下图片识别有输出', Boolean(real.text), `model=${real.model}`);

      /* 防幻觉对照：同一接口再喂一张 ffmpeg 生成的测试图卡（内容已知）。
         模型真能看到画面就会说出彩色条纹，看不到只能瞎猜——这是「视觉是否真的生效」唯一的硬证据。 */
      const testcard = path.join(realSeeded.assets, 'testcard.png');
      const made = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=960x540', '-frames:v', '1', testcard], { encoding: 'utf8', windowsHide: true });
      if (made.status === 0 && fs.existsSync(testcard)) {
        const probe = await realApp.cdp.evaluate(`window.studio.vision.analyze(${JSON.stringify({
          projectId: realId, kind: 'image', file: testcard, prompt: '这张图里是什么？只说看到的图形和颜色。',
        })})`);
        const text = String((probe && probe.text) || '');
        console.log(`  测试图卡结果：${text.slice(0, 220)}`);
        check('1-real-b. 测试图卡被正确识别（排除「模型靠猜」）',
          Boolean(probe && probe.ok) && /彩|色块|条纹|条带|渐变|测试|方格|图案|数字/.test(text),
          `elapsedMs=${probe && probe.elapsedMs}`);
      } else {
        console.log('  skipped: ffmpeg 生成测试图卡失败，跳过防幻觉对照');
      }
    } else {
      console.log(`  skipped: 未配置视觉模型（真实配置不可用）· ${(real && real.error) || '未知原因'}`);
      // 真实环境没有视觉模型不算失败项，但必须留下证据：这里只断言「给了明确原因」
      check('1-real. 真实配置不可用时给出可读原因（不计失败）',
        Boolean(real && real.error), `error=${(real && real.error) || ''}`);
    }
  } catch (err) {
    console.log(`  skipped: 真实配置验证未执行 · ${err.message}`);
  } finally {
    await realApp?.close();
    try {
      fs.rmSync(path.join(REAL_DATA, 'projects', realId), { recursive: true, force: true });
      console.log(`  已清理本次创建的临时项目 ${realId}（只删这一个目录）`);
    } catch { /* 清理失败不影响结论 */ }
  }

  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(image, { force: true });
  } catch { /* 临时目录清理失败不影响结论 */ }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    failed.forEach((item) => console.log(`  - ${item.name}：${item.detail}`));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('verify-vision 失败：' + (err && err.stack ? err.stack : String(err)));
  process.exitCode = 1;
});
