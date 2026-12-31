/**
 * 视频节点端到端验证脚本（CDP）
 * 用法：
 *   node scripts/verify-video-node.mjs                 # 开发态（node_modules/electron）
 *   VERIFY_EXE="release/mCodex 0.45.0.exe" node ...     # 打包版
 * 退出码 0 表示全部通过，1 表示有失败项。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
/** 测试专用 Chromium 配置目录，跑完即清理 */
const PROFILE_ROOT = path.join(ROOT, '.verify-profile');
const PORT = await freePort();
const DEBUG_PORT = await freePort();
const launched = [];
let cleanupState = null;
const results = [];
let mock = { polls: 0, mode: 'normal', failFirst: false, ark: null, kling: null, happy: null, tosPuts: 0, happyPolicies: 0, happyUploads: 0 };
let clipData = Buffer.alloc(0);
let server;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function launchApp() {
  const exe = process.env.VERIFY_EXE ? path.resolve(ROOT, process.env.VERIFY_EXE) : path.join(ROOT, 'node_modules/electron/dist/electron.exe');
  const appPath = process.env.VERIFY_APP ? path.resolve(ROOT, process.env.VERIFY_APP) : ROOT;
  const args = process.env.VERIFY_EXE ? [] : [appPath];
  // 窗口在后台时定时器会被节流，导致录制时长与播放推进断言不稳定
  args.push('--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows');
  // 独立 Chromium 配置目录：避免与已打开的正式实例争用同一 profile 锁导致页面起不来
  args.push(`--user-data-dir=${path.join(PROFILE_ROOT, String(DEBUG_PORT))}`);
  args.push(`--remote-debugging-port=${DEBUG_PORT}`);
  const child = spawn(exe, args, { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  launched.push(child);
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json());
      const page = list.find((item) => item.url.includes('studio.html'));
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* 等待应用启动 */
    }
    await sleep(500);
  }
  throw new Error('应用未在 30 秒内启动调试端口');
}

function cdpClient(url) {
  const ws = new WebSocket(url);
  let id = 1;
  const pending = new Map();
  const errors = [];
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push((msg.params.exceptionDetails.exception || {}).description || 'exception');
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const mid = id++;
      pending.set(mid, resolve);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.result && res.result.exceptionDetails) {
      throw new Error((res.result.exceptionDetails.exception || {}).description || 'evaluate 失败');
    }
    return res.result && res.result.result ? res.result.result.value : undefined;
  };
  return { ready, send, evaluate, errors, close: () => ws.close() };
}

function startMockServer() {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = req.url || '';
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const json = (payload, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      // 火山 TOS：SDK 直传本地参考视频
      if (req.method === 'PUT') {
        mock.tosPuts += 1;
        res.writeHead(200, { ETag: '"mock-etag"' });
        res.end();
        return;
      }
      // 百炼临时 OSS：上传策略 + multipart 上传
      if (req.method === 'GET' && url.startsWith('/api/v1/uploads')) {
        mock.happyPolicies += 1;
        json({
          data: {
            upload_host: `http://127.0.0.1:${PORT}/oss-upload`,
            upload_dir: 'mock-dir',
            oss_access_key_id: 'mock-ak',
            signature: 'mock-signature',
            policy: 'mock-policy',
            x_oss_object_acl: 'private',
            x_oss_forbid_overwrite: 'true',
          },
        });
        return;
      }
      if (req.method === 'POST' && url.startsWith('/oss-upload')) {
        mock.happyUploads += 1;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      // 可灵：建任务 + 轮询
      if (req.method === 'POST' && url.includes('/v1/videos/text2video')) {
        mock.kling = { body, headers: req.headers };
        json({ code: 0, data: { task_id: 'k1' } });
        return;
      }
      if (url.includes('/v1/videos/k1')) {
        json({ data: { task_status: 'succeed', task_result: { videos: [{ url: `http://127.0.0.1:${PORT}/video.mp4` }] } } });
        return;
      }
      // HappyWan：异步任务 + 轮询
      if (req.method === 'POST' && url.includes('/api/v1/services/aigc/video-generation/video-synthesis')) {
        mock.happy = { body, headers: req.headers };
        json({ output: { task_id: 'h1' } });
        return;
      }
      if (url.includes('/api/v1/tasks/h1')) {
        json({ output: { task_status: 'SUCCEEDED', video_url: `http://127.0.0.1:${PORT}/video.mp4` } });
        return;
      }
      // 火山方舟
      if (req.method === 'POST' && url.includes('/contents/generations/tasks')) {
        if (mock.failFirst) {
          mock.failFirst = false;
          json({ error: { message: 'mock 首次失败' } }, 500);
          return;
        }
        mock.ark = { body, headers: req.headers };
        json({ id: 'task-mock' });
        return;
      }
      if (url.includes('/contents/generations/tasks/task-mock')) {
        mock.polls += 1;
        if (mock.mode === 'cancel' || mock.polls < 2) {
          json({ status: 'running' });
          return;
        }
        json({ status: 'succeeded', content: { video_url: `http://127.0.0.1:${PORT}/video.mp4` } });
        return;
      }
      // 下载队列：普通文件带 Range 支持；慢速文件用于暂停/续传/取消
      if (url.startsWith('/download.bin') || url.startsWith('/download-slow.bin')) {
        const total = url.startsWith('/download-slow.bin') ? 262144 : 196608;
        const buf = Buffer.alloc(total, 7);
        const matched = /bytes=(\d+)-/.exec(req.headers.range || '');
        const start = matched ? Number(matched[1]) : 0;
        if (start > 0) {
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': String(total - start),
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${total - 1}/${total}`,
          });
          res.end(buf.subarray(start));
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(total),
          'accept-ranges': 'bytes',
        });
        if (!url.startsWith('/download-slow.bin')) {
          res.end(buf);
          return;
        }
        let offset = 0;
        const step = 8192;
        const tick = setInterval(() => {
          if (offset >= total) {
            clearInterval(tick);
            res.end();
            return;
          }
          res.write(buf.subarray(offset, offset + step));
          offset += step;
        }, 60);
        // 用响应关闭事件清理；IncomingMessage 的 close 在请求体读完时就会触发
        res.on('close', () => clearInterval(tick));
        return;
      }
      if (url.startsWith('/video.mp4')) {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(clipData);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
}

function projectDir(id) {
  return path.join(process.env.USERPROFILE || os.homedir(), 'Documents', 'mCodex Studio', 'projects', id);
}

async function main() {
  await startMockServer();
  process.env.MCODEX_DASHSCOPE_UPLOAD_URL = `http://127.0.0.1:${PORT}/api/v1/uploads`;
  const wsUrl = await launchApp();
  const cdp = cdpClient(wsUrl);
  await cdp.ready;
  await cdp.send('Page.enable');
  await sleep(2500);

  const created = await cdp.evaluate(`api.createProject('verify_video_${Date.now()}')`);
  const projectId = created && created.id;
  if (!projectId) throw new Error('创建临时项目失败');
  await cdp.evaluate(`(async () => {
    state.current = { id: ${JSON.stringify(projectId)}, name: 'verify' };
    go('canvas');
    await window.mcodexCanvas.reload();
    return true;
  })()`);
  await sleep(900);
  await cdp.evaluate(`document.getElementById('cvAddVideoGen').click()`);
  let nodeReady = false;
  for (let i = 0; i < 30; i += 1) {
    await sleep(500);
    nodeReady = await cdp.evaluate(`Boolean(document.querySelector('.cv-video-node'))`);
    if (nodeReady) break;
  }
  if (!nodeReady) throw new Error('视频节点未在 15 秒内就绪');
  const initialCanvasFile = path.join(projectDir(projectId), 'canvas.json');
  let canvasReady = false;
  for (let i = 0; i < 30; i += 1) {
    if (fs.existsSync(initialCanvasFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(initialCanvasFile, 'utf8'));
        canvasReady = (data.nodes || []).some((item) => item.type === 'video');
      } catch { /* 等待自动保存写完 */ }
    }
    if (canvasReady) break;
    await sleep(300);
  }
  if (!canvasReady) throw new Error('视频节点已显示但 canvas.json 未落盘');

  /* 用 FFmpeg 造固定 1 秒 webm，避免页面 MediaRecorder 在后台/驱动环境下产生空文件 */
  const dir = projectDir(projectId);
  const assets = path.join(dir, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const clipFile = path.join(assets, 'verify-clip.webm');
  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=30:duration=1',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', clipFile,
  ], { stdio: 'ignore' });
  clipData = fs.readFileSync(clipFile);
  check('造测试视频（1 秒 webm）', clipData.length > 2000, `${Math.round(clipData.length / 1024)}KB`);

  const canvasFile = path.join(dir, 'canvas.json');
  const applyNodeSrc = async (src) => {
    const data = JSON.parse(fs.readFileSync(canvasFile, 'utf8'));
    const node = (data.nodes || []).find((item) => item.type === 'video');
    if (!node) throw new Error('canvas.json 中没有视频节点');
    node.src = src;
    node.title = '验证视频';
    node.playback = { muted: true, loop: false, rate: 1, volume: 1 };
    fs.writeFileSync(canvasFile, JSON.stringify(data, null, 2), 'utf8');
    await cdp.evaluate(`window.mcodexCanvas.reload()`);
    await sleep(1400);
  };

  /* A. 播放器与控制条 */
  await applyNodeSrc(`file:///${clipFile.replace(/\\/g, '/')}`);
  const player = await cdp.evaluate(`(() => {
    const node = document.querySelector('.cv-video-node');
    const video = node && node.querySelector('video.cv-vid-media');
    return {
      hasBar: Boolean(node && node.querySelector('.cv-vid-bar')),
      controls: video ? video.controls : null,
      buttons: node ? node.querySelectorAll('.cv-vid-bar-btn').length : 0,
      duration: video && Number.isFinite(video.duration) ? Math.round(video.duration * 10) / 10 : 0,
      hasSrcClass: Boolean(node && node.classList.contains('has-src')),
    };
  })()`);
  check('控制条已渲染', player.hasBar);
  check('已移除原生 controls', player.controls === false);
  check('控制条按钮齐全（8 个按钮 + 进度条 + 时间码）', player.buttons === 8, `实际 ${player.buttons}`);
  check('读取到视频时长', player.duration >= 0.5 && player.duration <= 2, `${player.duration}s`);
  check('节点标记 has-src', player.hasSrcClass);

  const barParts = await cdp.evaluate(`(() => {
    const node = document.querySelector('.cv-video-node');
    return {
      seek: Boolean(node.querySelector('.cv-vid-seek input')),
      time: (node.querySelector('.cv-vid-time') || {}).textContent || '',
      volume: Boolean(node.querySelector('.cv-vid-vol')),
    };
  })()`);
  check('进度条 / 时间码 / 音量条存在', barParts.seek && /\d\d:\d\d/.test(barParts.time) && barParts.volume, barParts.time);

  const played = await cdp.evaluate(`(async () => {
    const video = document.querySelector('.cv-video-node video.cv-vid-media');
    await video.play();
    await new Promise((r) => setTimeout(r, 420));
    const t = video.currentTime;
    video.pause();
    return { t, paused: video.paused, overlayHidden: Boolean(document.querySelector('.cv-vid-play-overlay.hidden')) };
  })()`);
  check('播放可推进', played.t > 0.1, `currentTime=${played.t.toFixed(2)}`);
  check('暂停生效', played.paused);

  const seeked = await cdp.evaluate(`(() => {
    const input = document.querySelector('.cv-video-node .cv-vid-seek input');
    const video = document.querySelector('.cv-video-node video.cv-vid-media');
    input.value = '500';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return video.currentTime;
  })()`);
  check('进度条可 seek', seeked > 0.2, `currentTime=${Number(seeked).toFixed(2)}`);

  const stepped = await cdp.evaluate(`(() => {
    const video = document.querySelector('.cv-video-node video.cv-vid-media');
    const before = video.currentTime;
    document.querySelector('.cv-video-node [title="下一帧"]').click();
    return { before, after: video.currentTime };
  })()`);
  check('逐帧前进生效', stepped.after > stepped.before, `${stepped.before.toFixed(2)} → ${stepped.after.toFixed(2)}`);

  const rated = await cdp.evaluate(`(() => {
    const video = document.querySelector('.cv-video-node video.cv-vid-media');
    const btn = document.querySelector('.cv-video-node [title="播放速度"]');
    btn.click(); btn.click();
    return { rate: video.playbackRate, label: btn.textContent };
  })()`);
  check('倍速切换生效', rated.rate === 2, `rate=${rated.rate} label=${rated.label}`);

  const looped = await cdp.evaluate(`(() => {
    const video = document.querySelector('.cv-video-node video.cv-vid-media');
    document.querySelector('.cv-video-node [title="循环播放"]').click();
    return video.loop;
  })()`);
  check('循环开关生效', looped === true);

  /* B. 格式降级 / 文件缺失 */
  await applyNodeSrc(`file:///${path.join(assets, 'verify-clip.mkv').replace(/\\/g, '/')}`);
  const unsupported = await cdp.evaluate(`(() => {
    const card = document.querySelector('.cv-video-node .cv-vid-fallback');
    return { exists: Boolean(card), text: card ? card.textContent : '', buttons: card ? card.querySelectorAll('.cv-vid-fallback-btn').length : 0 };
  })()`);
  check('不支持的格式显示降级卡', unsupported.exists && /无法在应用内播放/.test(unsupported.text), unsupported.text.slice(0, 40));
  check('降级卡提供打开/定位按钮', unsupported.buttons === 2);

  await applyNodeSrc(`file:///${path.join(assets, 'not-exist.mp4').replace(/\\/g, '/')}`);
  await sleep(900);
  const missing = await cdp.evaluate(`(() => {
    const card = document.querySelector('.cv-video-node .cv-vid-fallback');
    return card ? card.textContent : '';
  })()`);
  check('文件缺失显示对应降级文案', /不存在或已移动/.test(missing), missing.slice(0, 40));

  /* C. 生成链路：进度事件 + 成功落盘 */
  await applyNodeSrc(`file:///${clipFile.replace(/\\/g, '/')}`);
  const ensureCard = async () => {
    await cdp.evaluate(`(() => {
      const node = document.querySelector('.cv-video-node');
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + 12, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await sleep(800);
  };
  await ensureCard();
  const backup = await cdp.evaluate(`api.apiConfigList()`);
  const backupSlots = {};
  ['video', 'videoKling', 'videoHappywan', 'mediaStorage'].forEach((slot) => {
    backupSlots[slot] = backup && backup.configs ? (backup.configs[slot] || null) : null;
  });
  cleanupState = { cdp, projectId, backupSlots };
  await cdp.evaluate(`api.apiConfigSave('video', ${JSON.stringify({
    baseUrl: `http://127.0.0.1:${PORT}`,
    apiKey: 'mock-key',
    model: 'mock-seedance',
  })})`);
  await cdp.evaluate(`(() => {
    window.__videoProgress = [];
    api.onVideoProgress((p) => window.__videoProgress.push(p));
    const prompt = document.querySelector('#cvVideoEditorCard .cv-vid-prompt');
    prompt.value = '验证进度流';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    return prompt.value;
  })()`);
  mock.mode = 'normal';
  mock.polls = 0;
  const beforeCount = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
  await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').click()`);
  let progressOk = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    const hasProgress = await cdp.evaluate(`(window.__videoProgress || []).length > 0`);
    if (hasProgress) progressOk = true;
    const done = await cdp.evaluate(`(window.__videoProgress || []).some((p) => p.stage === 'done')`);
    if (done) break;
  }
  const stages = await cdp.evaluate(`Array.from(new Set((window.__videoProgress || []).map((p) => p.stage)))`);
  check('收到生成进度事件', progressOk, stages.join('→'));
  check('进度包含 done 阶段', stages.includes('done'));
  check(
    '方舟请求已把画布 ID 映射为官方 2.5 Model ID',
    Boolean(mock.ark && mock.ark.body && mock.ark.body.model === 'doubao-seedance-2-5-260628'),
    mock.ark ? String(mock.ark.body && mock.ark.body.model) : '未收到请求',
  );
  const afterCount = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
  check('生成结果落成新节点', afterCount > beforeCount, `${beforeCount} → ${afterCount}`);

  /* D. 首次失败自动重试 */
  await ensureCard();
  await cdp.evaluate(`(() => {
    const prompt = document.querySelector('#cvVideoEditorCard .cv-vid-prompt');
    if (prompt) { prompt.value = '验证重试'; prompt.dispatchEvent(new Event('input', { bubbles: true })); }
    return true;
  })()`);
  mock.failFirst = true;
  mock.polls = 0;
  const beforeRetry = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
  await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').click()`);
  let retryOk = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    const count = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
    if (count > beforeRetry) {
      retryOk = true;
      break;
    }
  }
  check('首次失败后自动重试成功', retryOk);

  /* E. 取消生成 */
  await ensureCard();
  mock.mode = 'cancel';
  mock.polls = 0;
  await cdp.evaluate(`(() => {
    const prompt = document.querySelector('#cvVideoEditorCard .cv-vid-prompt');
    if (prompt) { prompt.value = '验证取消'; prompt.dispatchEvent(new Event('input', { bubbles: true })); }
    return true;
  })()`);
  await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').click()`);
  await sleep(6200);
  const runningLabel = await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').textContent`);
  await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').click()`);
  let canceledLabel = '';
  for (let i = 0; i < 24; i += 1) {
    await sleep(500);
    canceledLabel = await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').textContent`);
    if (canceledLabel.includes('⚡')) break;
  }
  const canceledStatus = await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-status-msg').textContent`);
  check('生成中按钮可取消', /生成中|下载中|取消/.test(runningLabel), runningLabel);
  check('取消后恢复可生成', canceledLabel.includes('⚡'), canceledLabel);
  check('取消有明确提示', /取消/.test(canceledStatus), canceledStatus);

  /* F. 常用四系：模型菜单 / 设置槽位 / 能力面板 */
  await ensureCard();
  const openModelMenu = async () => {
    const shown = await cdp.evaluate(`(() => {
      const pop = document.querySelector('#cvVideoEditorCard .cv-vid-model-pop');
      const open = pop && pop.classList.contains('show');
      if (open) pop.classList.remove('show');
      document.querySelector('#cvVideoEditorCard .cv-vid-model-btn').click();
      return true;
    })()`);
    await sleep(400);
    return shown;
  };
  const pickModel = async (keyword) => cdp.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('#cvVideoEditorCard .cv-vid-model-row'));
    const row = rows.find((item) => ((item.querySelector('.cv-vid-model-item') || {}).textContent || '').includes(${JSON.stringify(keyword)}));
    if (!row) return false;
    row.querySelector('.cv-img-choice').click();
    return true;
  })()`);
  const readCapPanel = async (index) => {
    await openModelMenu();
    const opened = await cdp.evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('#cvVideoEditorCard .cv-vid-model-row'));
      const row = rows[${index}];
      if (!row) return false;
      const btn = row.querySelector('.cv-vcap-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await sleep(320);
    const text = await cdp.evaluate(`(document.querySelector('#cvVideoEditorCard .cv-vcap.show') || {}).textContent || ''`);
    await cdp.evaluate(`(() => { const btn = document.querySelector('#cvVideoEditorCard .cv-vcap-close'); if (btn) btn.click(); return true; })()`);
    await sleep(150);
    return { text: String(text), opened };
  };

  await openModelMenu();
  const menuInfo = await cdp.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('#cvVideoEditorCard .cv-vid-model-row'));
    return {
      count: rows.length,
      names: rows.map((row) => ((row.querySelector('.cv-vid-model-item') || {}).textContent || '').replace('✓ ', '')),
      tags: Array.from(new Set(rows.map((row) => ((row.querySelector('.cv-vid-model-tag') || {}).textContent || '')))),
      icons: rows.filter((row) => row.querySelector('.cv-vcap-btn')).length,
      groups: Array.from(document.querySelectorAll('#cvVideoEditorCard .cv-vid-model-pop .cv-pop-group')).map((el) => el.textContent),
    };
  })()`);
  check('模型菜单只保留常用四系 8 个', menuInfo.count === 8, `${menuInfo.count}：${menuInfo.names.join('、')}`);
  check('菜单按服务商标注方舟/可灵/百炼', ['方舟', '可灵', '百炼'].every((tag) => menuInfo.tags.indexOf(tag) >= 0), menuInfo.tags.join('、'));
  check('每行都有能力对照入口', menuInfo.icons === 8, `实际 ${menuInfo.icons}`);
  await cdp.evaluate(`(() => { const pop = document.querySelector('#cvVideoEditorCard .cv-vid-model-pop'); if (pop) pop.classList.remove('show'); return true; })()`);

  const slotsNow = await cdp.evaluate(`api.apiConfigList()`);
  const klingSlot = slotsNow.configs ? slotsNow.configs.videoKling : null;
  const happySlot = slotsNow.configs ? slotsNow.configs.videoHappywan : null;
  check('设置里有可灵槽位且预填地址', Boolean(klingSlot && /klingai\.com/.test(klingSlot.baseUrl) && klingSlot.path === '/v1/videos/text2video'), klingSlot ? klingSlot.baseUrl : '缺槽位');
  check('设置里有 HappyWan 槽位且预填业务空间域名', Boolean(happySlot && /maas\.aliyuncs\.com/.test(happySlot.baseUrl) && /video-synthesis$/.test(happySlot.path)), happySlot ? happySlot.baseUrl : '缺槽位');

  const capSeedance = await readCapPanel(0);
  check('Seedance 能力面板含 4~30s 与 4K', capSeedance.opened && /4~30s/.test(capSeedance.text) && /4K/.test(capSeedance.text), capSeedance.text.slice(0, 40));
  const capKling = await readCapPanel(5);
  check('可灵能力面板含 3~45s 与 24fps', capKling.opened && /3~45s/.test(capKling.text) && /24fps/.test(capKling.text), capKling.text.slice(0, 40));
  const capHappy = await readCapPanel(6);
  check('HappyWan 能力面板含 45s、4K、业务空间', capHappy.opened && /45s/.test(capHappy.text) && /4K/.test(capHappy.text) && /业务空间/.test(capHappy.text), capHappy.text.slice(0, 40));

  /* G. 可灵 4.5 直连 mock */
  await ensureCard();
  await openModelMenu();
  const klingPicked = await pickModel('可灵');
  await sleep(400);
  await cdp.evaluate(`api.apiConfigSave('videoKling', ${JSON.stringify({
    baseUrl: `http://127.0.0.1:${PORT}`,
    apiKey: 'ak:sk',
    model: 'kling-v4-5',
  })})`);
  mock.kling = null;
  const beforeKling = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
  await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').click()`);
  let klingOk = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    const count = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
    if (count > beforeKling) {
      klingOk = true;
      break;
    }
  }
  check('选中可灵 4.5 并直连生成成功', klingPicked && klingOk);
  const klingBody = mock.kling ? mock.kling.body : null;
  const klingAuth = mock.kling ? String(mock.kling.headers.authorization || '') : '';
  check(
    '可灵请求符合官方协议（JWT + 字符串时长 + 比例 + pro）',
    Boolean(klingBody && klingBody.model_name === 'kling-v4-5' && klingBody.duration === '10'
      && klingBody.aspect_ratio === '16:9' && klingBody.mode === 'pro'
      && /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(klingAuth)),
    klingBody ? JSON.stringify(klingBody).slice(0, 120) : '未收到请求',
  );

  /* H. HappyWan 直连 mock */
  await ensureCard();
  await openModelMenu();
  const happyPicked = await pickModel('HappyWan');
  await sleep(400);
  await cdp.evaluate(`api.apiConfigSave('videoHappywan', ${JSON.stringify({
    baseUrl: `http://127.0.0.1:${PORT}`,
    apiKey: 'mock-key',
    model: 'happywan',
  })})`);
  mock.happy = null;
  const beforeHappy = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
  await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').click()`);
  let happyOk = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    const count = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
    if (count > beforeHappy) {
      happyOk = true;
      break;
    }
  }
  check('选中 HappyWan 并直连生成成功', happyPicked && happyOk);
  const happyBody = mock.happy ? mock.happy.body : null;
  const happyAsync = mock.happy ? String(mock.happy.headers['x-dashscope-async'] || '') : '';
  check(
    'HappyWan 请求符合官方协议（异步头 + parameters）',
    Boolean(happyBody && happyAsync === 'enable' && happyBody.model === 'happywan'
      && happyBody.parameters && happyBody.parameters.duration === 10
      && happyBody.parameters.ratio === '16:9' && happyBody.parameters.resolution === '1080P'
      && happyBody.input && typeof happyBody.input.prompt === 'string' && happyBody.input.prompt.length > 0),
    happyBody ? JSON.stringify(happyBody).slice(0, 140) : '未收到请求',
  );

  /* I. 参照画布式参数弹层与全模式协议 */
  mock.mode = 'normal';
  mock.polls = 0;
  const openParams = async () => {
    await cdp.evaluate(`(() => { const pop = document.querySelector('#cvVideoEditorCard .cv-vid-params-pop'); if (pop) pop.classList.remove('show'); document.querySelector('#cvVideoEditorCard .cv-vid-params-btn').click(); return true; })()`);
    await sleep(300);
  };
  const setParam = async (selector, value) => {
    await cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      if (el.type === 'range') {
        el.value = ${JSON.stringify(String(value))};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else el.click();
      return true;
    })()`);
    await sleep(180);
  };
  const runAndWait = async () => {
    const before = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
    await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-run').click()`);
    let ok = false;
    for (let i = 0; i < 60; i += 1) {
      await sleep(500);
      const count = await cdp.evaluate(`document.querySelectorAll('.cv-video-node').length`);
      if (count > before) { ok = true; break; }
    }
    if (!ok) {
      // 失败用例也要停止任务，避免影响后续断言
      await cdp.evaluate(`(() => { const btn = document.querySelector('#cvVideoEditorCard .cv-vid-run'); if (btn && btn.dataset.busy === '1') btn.click(); return true; })()`);
      await sleep(1000);
    }
    const status = await cdp.evaluate(`(document.querySelector('#cvVideoEditorCard .cv-vid-status-msg') || {}).textContent || ''`);
    return { ok, before, status: String(status) };
  };
  const chooseMode = async (name) => {
    await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-mode').click()`);
    await sleep(250);
    const picked = await cdp.evaluate(`(() => {
      const items = Array.from(document.querySelectorAll('#cvVideoEditorCard .cv-vid-mode-pop .cv-img-choice'));
      const item = items.find((el) => el.textContent.includes(${JSON.stringify(name)}));
      if (!item) return false;
      item.click();
      return true;
    })()`);
    await sleep(450);
    return picked;
  };
  const patchGenerator = async (patch) => {
    const data = JSON.parse(fs.readFileSync(canvasFile, 'utf8'));
    const node = (data.nodes || []).find((item) => item.type === 'video' && !item.src) || (data.nodes || []).find((item) => item.type === 'video');
    Object.assign(node, patch);
    fs.writeFileSync(canvasFile, JSON.stringify(data, null, 2), 'utf8');
    await cdp.evaluate(`window.mcodexCanvas.reload()`);
    await sleep(1200);
    await ensureCard();
  };

  await ensureCard();
  await openModelMenu();
  await pickModel('可灵');
  await sleep(400);
  await openParams();
  const klingOptions = await cdp.evaluate(`(() => {
    const card = document.querySelector('#cvVideoEditorCard');
    const slider = card.querySelector('.cv-vid-duration-range');
    const ratioChoice = card.querySelector('.cv-vid-ratio-choice');
    const ratioRect = ratioChoice.getBoundingClientRect();
    const hit = document.elementFromPoint(ratioRect.left + ratioRect.width / 2, ratioRect.top + ratioRect.height / 2);
    return {
      ratios: card.querySelectorAll('.cv-vid-ratio-choice').length,
      resolutions: Array.from(card.querySelectorAll('[data-resolution]')).map((el) => el.dataset.resolution),
      labels: Array.from(card.querySelectorAll('[data-resolution]')).map((el) => el.textContent),
      min: slider && slider.min, max: slider && slider.max,
      counts: Array.from(card.querySelectorAll('[data-count]')).map((el) => el.dataset.count),
      oldSelects: card.querySelectorAll('.cv-vid-ratio, .cv-vid-resolution, .cv-vid-duration, .cv-vid-count').length,
      open: card.querySelector('.cv-vid-params-pop').classList.contains('show'),
      height: Math.round(card.querySelector('.cv-vid-params-pop').getBoundingClientRect().height),
      interactive: Boolean(hit && ratioChoice.contains(hit)),
    };
  })()`);
  check('可灵参数弹层符合参照画布结构', klingOptions.ratios === 6 && klingOptions.min === '3' && klingOptions.max === '45'
    && klingOptions.resolutions.join(',') === '480P,1080P' && klingOptions.counts.join(',') === '1,2,4' && klingOptions.oldSelects === 0
    && klingOptions.open && klingOptions.height > 150 && klingOptions.interactive,
    JSON.stringify(klingOptions));
  if (process.env.VERIFY_SCREENSHOT) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.resolve(ROOT, process.env.VERIFY_SCREENSHOT), Buffer.from(shot.result.data, 'base64'));
  }
  check('可灵 480P 显示样片', klingOptions.labels.some((text) => text.includes('样片')));
  await cdp.evaluate(`document.querySelector('#cvVideoEditorCard .cv-vid-mode').click()`);
  const klingModes = await cdp.evaluate(`Array.from(document.querySelectorAll('#cvVideoEditorCard .cv-vid-mode-pop .cv-img-choice')).map((el) => el.textContent.replace('✓ ',''))`);
  check('可灵 4.5 只显示文生与图生', klingModes.length === 2 && klingModes.some((x) => x.includes('文生')) && klingModes.some((x) => x.includes('图生')), klingModes.join('、'));
  await openParams();
  await setParam('[data-ratio="21:9"]', '21:9');
  await setParam('[data-resolution="480P"]', '480P');
  await setParam('.cv-vid-duration-range', 45);
  mock.kling = null;
  const kling45 = await runAndWait();
  check('可灵 45s / 21:9 / 480P 真实提交', kling45.ok && mock.kling && mock.kling.body.duration === '45'
    && mock.kling.body.aspect_ratio === '21:9' && mock.kling.body.mode === 'std', kling45.status);

  await ensureCard();
  await openModelMenu();
  await pickModel('Seedance 2.6');
  await sleep(400);
  await openParams();
  const seed26Options = await cdp.evaluate(`(() => {
    const card = document.querySelector('#cvVideoEditorCard');
    const slider = card.querySelector('.cv-vid-duration-range');
    return { min: slider.min, max: slider.max, resolutions: Array.from(card.querySelectorAll('[data-resolution]')).map((el) => el.dataset.resolution) };
  })()`);
  check('Seedance 2.6 开放 4~30s 与 720P/1080P/4K', seed26Options.min === '4' && seed26Options.max === '30'
    && seed26Options.resolutions.join(',') === '720P,1080P,4K', JSON.stringify(seed26Options));
  await setParam('[data-resolution="4K"]', '4K');
  await setParam('.cv-vid-duration-range', 30);
  mock.ark = null;
  const seed26Run = await runAndWait();
  const seed26Text = mock.ark && mock.ark.body && mock.ark.body.content && mock.ark.body.content[0] && mock.ark.body.content[0].text;
  check('Seedance 2.6 4K / 30s 真实提交', seed26Run.ok && mock.ark.body.model === 'doubao-seedance-2-6-261215'
    && /--dur 30/.test(seed26Text || '') && /--resolution 4k/.test(seed26Text || ''), `${mock.ark && mock.ark.body && mock.ark.body.model} | ${seed26Run.status} | ${seed26Text || ''}`);

  await ensureCard();
  await openModelMenu();
  await pickModel('Seedance 2.5 Flash');
  await sleep(350);
  await openParams();
  const flashRes = await cdp.evaluate(`Array.from(document.querySelectorAll('#cvVideoEditorCard [data-resolution]')).map((el) => el.dataset.resolution)`);
  check('Seedance Flash 不含 4K 且含 480P', !flashRes.includes('4K') && flashRes.includes('480P'), flashRes.join(','));
  await ensureCard();
  await openModelMenu();
  await pickModel('HappyWan Prime');
  await sleep(350);
  await openParams();
  const primeOptions = await cdp.evaluate(`(() => { const c = document.querySelector('#cvVideoEditorCard'); return { res: Array.from(c.querySelectorAll('[data-resolution]')).map((el) => el.dataset.resolution), min: c.querySelector('.cv-vid-duration-range').min, max: c.querySelector('.cv-vid-duration-range').max }; })()`);
  check('HappyWan Prime 含 4K 且时长 2~45s', primeOptions.res.includes('4K') && primeOptions.min === '2' && primeOptions.max === '45');
  await ensureCard();
  await openModelMenu();
  await pickModel('HappyWan');
  await sleep(350);
  await openParams();
  const happyStandardRes = await cdp.evaluate(`Array.from(document.querySelectorAll('#cvVideoEditorCard [data-resolution]')).map((el) => el.dataset.resolution)`);
  check('HappyWan 标准版不含 4K', !happyStandardRes.includes('4K'), happyStandardRes.join(','));

  // 构造图片 / 视频 / 音频素材节点，并复制到测试项目 assets
  const sourceDir = path.join(dir, 'verify-source');
  fs.mkdirSync(sourceDir, { recursive: true });
  const sourcePaths = [path.join(sourceDir, 'reference.mp4'), path.join(sourceDir, 'reference.png'), path.join(sourceDir, 'reference.wav')];
  fs.writeFileSync(sourcePaths[0], clipData);
  fs.writeFileSync(sourcePaths[1], Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  fs.writeFileSync(sourcePaths[2], Buffer.from('UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=', 'base64'));
  const imported = await cdp.evaluate(`api.canvasAddPaths(${JSON.stringify(projectId)}, ${JSON.stringify(sourcePaths)})`);
  const byKind = {};
  (imported || []).forEach((item) => { byKind[item.kind] = item; });
  check('画布导入支持图片 / 视频 / 音频', Boolean(byKind.image && byKind.video && byKind.audio), Object.keys(byKind).join(','));
  const canvasData = JSON.parse(fs.readFileSync(canvasFile, 'utf8'));
  ['image', 'video', 'audio'].forEach((kind, index) => {
    canvasData.nodes.push({ id: `verify-ref-${kind}`, type: kind, title: `reference.${kind === 'image' ? 'png' : kind === 'video' ? 'mp4' : 'wav'}`, src: byKind[kind].path, x: 40 + index * 40, y: 420, w: 240 });
  });
  fs.writeFileSync(canvasFile, JSON.stringify(canvasData, null, 2), 'utf8');
  await cdp.evaluate(`window.mcodexCanvas.reload()`);
  await sleep(1200);
  await patchGenerator({ model: 'star-video2.5', mode: 'omni', ratio: '16:9', duration: 10, resolution: '1080P', count: 1, references: [], frameRefIds: [] });

  // 至少一次通过真实素材弹层选择图片
  await cdp.evaluate(`(() => { const btn = Array.from(document.querySelectorAll('#cvVideoEditorCard button')).find((el) => el.textContent.includes('画布素材')); if (btn) btn.click(); return Boolean(btn); })()`);
  await sleep(300);
  await cdp.evaluate(`(() => { const item = Array.from(document.querySelectorAll('#cvVideoEditorCard .cv-vid-media-pop .cv-img-choice')).find((el) => el.textContent.includes('reference.png')); if (item) item.click(); return Boolean(item); })()`);
  await sleep(300);
  const chips = await cdp.evaluate(`(document.querySelector('#cvVideoEditorCard .cv-vid-reference-bar') || {}).textContent || ''`);
  check('全能参考可通过画布素材弹层添加引用', /@image1/.test(chips), chips.slice(0, 80));

  const allReferences = [
    { kind: 'image', name: 'reference.png', nodeId: 'verify-ref-image' },
    { kind: 'video', name: 'reference.mp4', nodeId: 'verify-ref-video' },
    { kind: 'audio', name: 'reference.wav', nodeId: 'verify-ref-audio' },
  ];
  await patchGenerator({ mode: 'omni', references: allReferences });
  await cdp.evaluate(`api.apiConfigSave('mediaStorage', ${JSON.stringify({
    baseUrl: `http://127.0.0.1:${PORT}`, model: 'mock-bucket', apiKey: 'ak:sk',
    extra: '{"region":"cn-beijing","prefix":"mcodex/"}', enabled: true,
  })})`);
  mock.ark = null;
  mock.tosPuts = 0;
  const omniRun = await runAndWait();
  const omniContent = mock.ark && mock.ark.body ? mock.ark.body.content || [] : [];
  const omniVideo = omniContent.find((item) => item.role === 'reference_video');
  check('方舟全能参考提交图片 / 视频 / 音频', omniRun.ok && mock.ark.body.omni_reference_task_type === 'auto'
    && ['reference_image', 'reference_video', 'reference_audio'].every((role) => omniContent.some((item) => item.role === role)), omniRun.status);
  check('方舟本地视频经 TOS 上传并提交签名 URL', mock.tosPuts > 0 && omniVideo && /^http:\/\/(?:[a-z0-9-]+\.)?127\.0\.0\.1:\d+\//.test(omniVideo.video_url.url)
    && /X-Tos-Signature/i.test(omniVideo.video_url.url), omniVideo ? omniVideo.video_url.url.slice(0, 100) : '未收到视频 URL');

  await patchGenerator({ mode: 'edit', ratio: '16:9', duration: 10 });
  const editSummary = await cdp.evaluate(`(document.querySelector('#cvVideoEditorCard .cv-vid-params-btn') || {}).textContent || ''`);
  check('视频编辑自动锁自适应与智能时长', /自适应/.test(editSummary) && /智能/.test(editSummary), editSummary);
  mock.ark = null;
  const editRun = await runAndWait();
  const editText = mock.ark && mock.ark.body && mock.ark.body.content[0].text;
  check('方舟视频编辑任务协议正确', editRun.ok && mock.ark.body.omni_reference_task_type === 'edit'
    && /--ratio adaptive/.test(editText || '') && /--dur -1/.test(editText || ''), String(editText || editRun.status));

  await patchGenerator({ mode: 'extend', duration: 30, resolution: '4K' });
  mock.ark = null;
  const extendRun = await runAndWait();
  const extendText = mock.ark && mock.ark.body && mock.ark.body.content[0].text;
  check('方舟视频续写任务协议正确', extendRun.ok && mock.ark.body.omni_reference_task_type === 'extend'
    && /--ratio adaptive/.test(extendText || '') && /--dur 30/.test(extendText || '') && /--resolution 4k/.test(extendText || ''), String(extendText || extendRun.status));

  await patchGenerator({ model: 'happywan', mode: 'omni', ratio: '16:9', duration: 45, resolution: '1080P', references: allReferences, frameRefIds: [] });
  mock.happy = null;
  mock.happyPolicies = 0;
  mock.happyUploads = 0;
  const happyOmniRun = await runAndWait();
  const happyOmniMedia = mock.happy && mock.happy.body && mock.happy.body.input ? mock.happy.body.input.media || [] : [];
  const happyRefVideo = happyOmniMedia.find((item) => item.type === 'reference_video');
  check('HappyWan 全能参考与临时 OSS 上传正确', happyOmniRun.ok && mock.happyPolicies > 0 && mock.happyUploads > 0
    && mock.happy.body.parameters.reference_task_type === 'reference'
    && ['reference_image', 'reference_video', 'reference_audio'].every((type) => happyOmniMedia.some((item) => item.type === type))
    && happyRefVideo && /^oss:\/\/mock-dir\//.test(happyRefVideo.url), happyOmniRun.status);

  await patchGenerator({ mode: 'frames', references: [], frameRefIds: ['verify-ref-image', 'verify-ref-image'] });
  mock.happy = null;
  const happyFramesRun = await runAndWait();
  const happyFrameMedia = mock.happy && mock.happy.body && mock.happy.body.input ? mock.happy.body.input.media || [] : [];
  check('HappyWan 首尾帧使用官方 media.url 协议', happyFramesRun.ok
    && ['first_frame', 'last_frame'].every((type) => happyFrameMedia.some((item) => item.type === type && /^data:image\//.test(item.url)))
    && mock.happy.body.parameters.reference_task_type === 'auto', happyFramesRun.status);

  await patchGenerator({ mode: 'extend', references: allReferences, frameRefIds: [] });
  // 直接验证真实 IPC 规则，避免画布自动保存与失败状态重绘造成偶发空状态
  const invalidExtend = await cdp.evaluate(`api.videoGenerate(${JSON.stringify({
    id: projectId,
    nodeId: 'verify-happy-invalid-extend',
    provider: 'happywan',
    model: 'happywan',
    mode: 'extend',
    prompt: '验证续写素材限制',
    ratio: '16:9',
    duration: 45,
    resolution: '1080P',
    references: allReferences.map((item) => ({ ...item, path: byKind[item.kind].path })),
  })})`);
  const invalidExtendError = String((invalidExtend && (invalidExtend.error || invalidExtend.status)) || '');
  check('HappyWan 续写阻止混入图片 / 音频', invalidExtend && !invalidExtend.ok && /最多允许 0 项/.test(invalidExtendError), invalidExtendError);
  await patchGenerator({ mode: 'extend', references: [allReferences[1]], duration: 45 });
  mock.happy = null;
  const happyExtendRun = await runAndWait();
  check('HappyWan 视频续写协议正确', happyExtendRun.ok && mock.happy.body.parameters.reference_task_type === 'extend'
    && mock.happy.body.parameters.ratio === 'adaptive' && mock.happy.body.parameters.duration === 45
    && mock.happy.body.input.media.length === 1 && mock.happy.body.input.media[0].type === 'reference_video', happyExtendRun.status);

  /* 清理：恢复视频与素材存储槽位、删除临时项目 */
  for (const slot of ['video', 'videoKling', 'videoHappywan', 'mediaStorage']) {
    const saved = backupSlots[slot];
    if (saved && saved.baseUrl) {
      await cdp.evaluate(`api.apiConfigSave(${JSON.stringify(slot)}, ${JSON.stringify(saved)})`);
    } else {
      await cdp.evaluate(`api.apiConfigReset(${JSON.stringify(slot)})`);
    }
  }
  const restored = await cdp.evaluate(`api.apiConfigList()`);
  check(
    '视频与素材存储槽位已清掉 mock 地址',
    ['video', 'videoKling', 'videoHappywan', 'mediaStorage'].every((slot) => {
      const after = (restored.configs && restored.configs[slot]) || {};
      return !String(after.baseUrl || '').includes('127.0.0.1');
    }),
  );
  /* ── P1 命令安全链：提案 → 审批 → 执行 → 撤销 ── */
  const p1 = await cdp.evaluate(`(async () => {
    const api = window.studio.command;
    const out = {};
    const runOr = async (id) => {
      try { return await api.run(id); } catch (err) { return { ok: false, output: String(err && err.message || err) }; }
    };

    const pA = await api.propose('echo mcodex-p1-probe', undefined, '验证提案不自动执行');
    out.proposedStatus = pA.status;
    const early = await runOr(pA.id);
    out.unauthorizedOk = early.ok;
    out.unauthorizedMsg = String(early.output || '');

    await api.approve(pA.id, 'once');
    const ran = await runOr(pA.id);
    out.onceRanOk = ran.ok === true;
    out.onceOutput = String(ran.output || '');
    const againOnce = await runOr(pA.id);
    out.onceConsumed = againOnce.ok === false;

    const pB = await api.propose('echo mcodex-p1-exact');
    await api.approve(pB.id, 'exact');
    const pB2 = await api.propose('echo mcodex-p1-exact');
    const viaExact = await runOr(pB2.id);
    out.exactVia = viaExact.via || '';

    const mid = await api.list();
    out.approvalCount = (mid.approvals || []).length;
    const exactApproval = (mid.approvals || []).find((item) => item.scope === 'exact');
    if (exactApproval) await api.revoke(exactApproval.id);
    const pD = await api.propose('echo mcodex-p1-exact');
    const afterRevoke = await runOr(pD.id);
    out.revokedBlocks = afterRevoke.ok === false;

    const pE = await api.propose('echo mcodex-p1-reject');
    await api.reject(pE.id);
    const afterReject = await runOr(pE.id);
    out.rejectBlocks = afterReject.ok === false;

    const pF = await api.propose('rm -rf /tmp/mcodex-probe');
    out.riskOfDanger = pF.risk;

    // 同类授权放在最后：它会覆盖 echo 开头的一切命令，必须避免干扰前面的撤销/拒绝用例
    const pC = await api.propose('echo mcodex-p1-kind');
    await api.approve(pC.id, 'kind');
    const pC2 = await api.propose('echo mcodex-p1-kind-2');
    const viaKind = await runOr(pC2.id);
    out.kindVia = viaKind.via || '';

    await api.automation(true);
    const pG = await api.propose('echo mcodex-p1-auto');
    const auto = await runOr(pG.id);
    out.autoVia = auto.via || '';
    await api.automation(false);

    const finalState = await api.list();
    out.automationOff = finalState.automation === false;
    out.hasProposalArray = Array.isArray(finalState.proposals);

    // 清理本轮授权，保证下次运行从零开始（否则同类白名单会让后续断言失效）
    for (const item of finalState.approvals || []) await api.revoke(item.id);
    const cleared = await api.list();
    out.approvalsCleared = (cleared.approvals || []).length === 0;
    return out;
  })()`);

  check('P1 提案创建后不自动执行', p1 && p1.proposedStatus === 'pending' && p1.unauthorizedOk === false, String(p1 && p1.unauthorizedMsg).slice(0, 40));
  check('P1 批准一次后命令真正执行', Boolean(p1 && p1.onceRanOk && /mcodex-p1-probe/.test(p1.onceOutput)));
  check('P1 单次授权用后即焚', Boolean(p1 && p1.onceConsumed));
  check('P1 该命令白名单生效', Boolean(p1 && p1.exactVia === 'allowlist'), String(p1 && p1.exactVia));
  check('P1 同类白名单生效', Boolean(p1 && p1.kindVia === 'allowlist'), String(p1 && p1.kindVia));
  check('P1 撤销授权后立即失效', Boolean(p1 && p1.revokedBlocks));
  check('P1 拒绝的提案不可执行', Boolean(p1 && p1.rejectBlocks));
  check('P1 危险命令被标记', Boolean(p1 && p1.riskOfDanger === 'danger'), String(p1 && p1.riskOfDanger));
  check('P1 自动化档位可开关且复位', Boolean(p1 && p1.autoVia === 'auto' && p1.automationOff), String(p1 && p1.autoVia));
  check('P1 白名单可清理干净', Boolean(p1 && p1.approvalsCleared));

  const policyFile = path.join(os.homedir(), 'Documents', 'mCodex Studio', 'command-policy', 'proposals.json');
  const persisted = fs.existsSync(policyFile) ? JSON.parse(fs.readFileSync(policyFile, 'utf8')) : [];
  check('P1 提案已落盘', Array.isArray(persisted) && persisted.length >= 5, `${persisted.length} 条`);

  await cdp.evaluate(`(() => { const nav = [...document.querySelectorAll('.nav-item')].find((b) => b.dataset.page === 'commands'); if (nav) nav.click(); return true; })()`);
  await sleep(700);
  const cmdUi = await cdp.evaluate(`({ has: !!document.getElementById('page-commands'), items: document.querySelectorAll('#cmdHistory .cmd-item').length, automation: !!document.getElementById('cmdAutomation') })`);
  check('P1 命令审批面板已接入并渲染', Boolean(cmdUi && cmdUi.has && cmdUi.automation && cmdUi.items > 0), `历史 ${cmdUi && cmdUi.items} 条`);

  /* ── P2 常驻 MCP：启动 → 工具清单 → 调用 → 停用 → 重新启用 ── */
  const mcpFixture = path.join(ROOT, 'scripts', 'fixtures', 'mock-mcp-server.mjs');
  const mcpServerName = 'verify-mock-mcp';
  const p2 = await cdp.evaluate(`(async () => {
    const api = window.studio.mcp;
    const out = {};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const settle = async (id) => {
      for (let i = 0; i < 60; i += 1) {
        const item = (await api.list()).find((s) => s.id === id);
        if (item && item.status !== 'starting') return item;
        await wait(250);
      }
      return (await api.list()).find((s) => s.id === id) || null;
    };

    // 清掉上次运行的残留，保证从零开始
    for (const item of (await api.list()).filter((s) => s.name === ${JSON.stringify(mcpServerName)})) {
      await api.remove(item.id);
    }

    const cfg = await api.upsert({
      name: ${JSON.stringify(mcpServerName)},
      command: ${JSON.stringify(process.execPath)},
      args: ${JSON.stringify(`"${mcpFixture}"`)},
      enabled: false,
    });
    out.id = cfg.id;
    await api.toggle(cfg.id, true);
    const ready = await settle(cfg.id);
    out.status = ready && ready.status;
    out.error = ready && ready.error;
    out.toolCount = ready ? ready.tools.length : 0;
    out.toolNames = ready ? ready.tools.map((t) => t.name) : [];

    const echo = await api.call(cfg.id, 'echo', { text: 'mcodex-p2-probe' });
    out.callText = JSON.stringify(echo);
    const tools = await api.tools(cfg.id);
    out.channelTools = tools.length;

    const stopped = await api.toggle(cfg.id, false);
    out.stopStatus = stopped && stopped.status;
    out.stopTools = stopped ? stopped.tools.length : -1;

    await api.toggle(cfg.id, true);
    const again = await settle(cfg.id);
    out.restartStatus = again && again.status;
    out.restartTools = again ? again.tools.length : 0;
    return out;
  })()`);

  check('P2 服务启动后进入就绪', Boolean(p2 && p2.status === 'ready'), `${(p2 && p2.status) || ''} ${(p2 && p2.error) || ''}`.trim());
  check('P2 启动即拿到工具清单', Boolean(p2 && p2.toolCount >= 2 && p2.toolNames.includes('echo')), (p2 && p2.toolNames.join(',')) || '');
  check('P2 工具调用返回结果', Boolean(p2 && /mcodex-p2-probe/.test(p2.callText)));
  check('P2 停用后工具立即下线', Boolean(p2 && p2.stopStatus === 'stopped' && p2.stopTools === 0), `${p2 && p2.stopStatus}/${p2 && p2.stopTools}`);
  check('P2 重新启用后工具恢复', Boolean(p2 && p2.restartStatus === 'ready' && p2.restartTools >= 2), `${p2 && p2.restartStatus}/${p2 && p2.restartTools}`);

  const mcpConfigFile = path.join(os.homedir(), 'Documents', 'mCodex Studio', 'mcp', 'servers.json');
  const mcpSaved = fs.existsSync(mcpConfigFile) ? JSON.parse(fs.readFileSync(mcpConfigFile, 'utf8')) : [];
  check('P2 服务配置已落盘', Array.isArray(mcpSaved) && mcpSaved.some((item) => item.name === mcpServerName), `${mcpSaved.length} 条`);

  await cdp.evaluate(`(() => { const nav = [...document.querySelectorAll('.nav-item')].find((b) => b.dataset.page === 'mcp'); if (nav) nav.click(); return true; })()`);
  await sleep(700);
  const mcpUi = await cdp.evaluate(`({ has: !!document.getElementById('page-mcp'), items: document.querySelectorAll('#mcpList .cmd-item').length, tools: document.querySelectorAll('#mcpList .mcp-tool').length })`);
  check('P2 MCP 面板已接入并渲染', Boolean(mcpUi && mcpUi.has && mcpUi.items > 0), `服务 ${mcpUi && mcpUi.items} 个 / 工具 ${mcpUi && mcpUi.tools} 个`);

  // 清理：删除验证服务，避免下次运行从零开始时残留进程
  await cdp.evaluate(`(async () => { for (const item of (await window.studio.mcp.list()).filter((s) => s.name === ${JSON.stringify(mcpServerName)})) await window.studio.mcp.remove(item.id); return true; })()`);

  /* ── P3 目录授权：越界拒绝 → 授权放行 → 只读/读写 → 撤销 → 档位 ── */
  const p3Probe = path.join(os.tmpdir(), 'mcodex-p3-probe');
  fs.mkdirSync(p3Probe, { recursive: true });
  const p3 = await cdp.evaluate(`(async () => {
    const api = window.studio.files;
    const out = {};

    // 从零开始
    await api.mode('granted');
    await api.revokeAll();

    const probe = ${JSON.stringify(p3Probe)};
    const target = probe + '/note.txt';

    const before = await api.resolve(target, 'rw');
    out.blockedBefore = before.ok === false;

    const granted = await api.grant(probe, 'rw');
    out.grantedMode = granted && granted.mode;
    const afterGrant = await api.resolve(target, 'rw');
    out.allowedAfterGrant = afterGrant.ok === true;

    // 改成只读：读放行、写仍拒绝
    await api.grant(probe, 'ro');
    const roRead = await api.resolve(target, 'ro');
    const roWrite = await api.resolve(target, 'rw');
    out.roReadOk = roRead.ok === true;
    out.roWriteBlocked = roWrite.ok === false;

    // 撤销后立即失效
    const list = await api.policy();
    for (const item of list.grants || []) await api.revoke(item.id);
    const afterRevoke = await api.resolve(target, 'ro');
    out.blockedAfterRevoke = afterRevoke.ok === false;

    // 仅工作区档位：授权存在也失效
    const again = await api.grant(probe, 'rw');
    out.grantId = again.id;
    await api.mode('workspace-only');
    const wso = await api.resolve(target, 'rw');
    out.blockedByWorkspaceOnly = wso.ok === false;

    // 全部放行档位：未授权路径也放行
    await api.revokeAll();
    await api.mode('all');
    const anyPath = await api.resolve(${JSON.stringify(path.join(os.tmpdir(), 'mcodex-p3-ungranted'))}, 'rw');
    out.allowedByAllMode = anyPath.ok === true;

    // 复位到默认档位并清空
    await api.mode('granted');
    await api.revokeAll();
    const finalPolicy = await api.policy();
    out.finalMode = finalPolicy.mode;
    out.finalGrants = (finalPolicy.grants || []).length;
    return out;
  })()`);

  check('P3 未授权路径读取被拒', Boolean(p3 && p3.blockedBefore));
  check('P3 授权后越界访问放行', Boolean(p3 && p3.grantedMode === 'rw' && p3.allowedAfterGrant));
  check('P3 只读授权可读不可写', Boolean(p3 && p3.roReadOk && p3.roWriteBlocked), `读放行 ${p3 && p3.roReadOk} / 写拒绝 ${p3 && p3.roWriteBlocked}`);
  check('P3 撤销后立即失效', Boolean(p3 && p3.blockedAfterRevoke));
  check('P3 仅工作区档位下授权失效', Boolean(p3 && p3.blockedByWorkspaceOnly));
  check('P3 全部放行档位可越界', Boolean(p3 && p3.allowedByAllMode));
  check('P3 档位与授权复位干净', Boolean(p3 && p3.finalMode === 'granted' && p3.finalGrants === 0), `${p3 && p3.finalMode}/${p3 && p3.finalGrants}`);

  const grantsFile = path.join(os.homedir(), 'Documents', 'mCodex Studio', 'file-grants', 'grants.json');
  const grantsModeFile = path.join(os.homedir(), 'Documents', 'mCodex Studio', 'file-grants', 'settings.json');
  const grantsSaved = fs.existsSync(grantsFile) ? JSON.parse(fs.readFileSync(grantsFile, 'utf8')) : null;
  const grantsMode = fs.existsSync(grantsModeFile) ? JSON.parse(fs.readFileSync(grantsModeFile, 'utf8')) : null;
  check(
    'P3 授权与档位已落盘',
    Array.isArray(grantsSaved) && grantsSaved.length === 0 && grantsMode?.accessMode === 'granted',
    `${Array.isArray(grantsSaved) ? grantsSaved.length : 'null'} 条 / ${grantsMode?.accessMode}`,
  );

  await cdp.evaluate(`(() => { const nav = [...document.querySelectorAll('.nav-item')].find((b) => b.dataset.page === 'grants'); if (nav) nav.click(); return true; })()`);
  await sleep(700);
  const grantUi = await cdp.evaluate(`({ has: !!document.getElementById('page-grants'), mode: document.getElementById('grantMode') ? document.getElementById('grantMode').value : '', hint: !!document.getElementById('grantAdd') })`);
  check('P3 目录授权面板已接入并渲染', Boolean(grantUi && grantUi.has && grantUi.hint && grantUi.mode === 'granted'), `档位 ${grantUi && grantUi.mode}`);

  try {
    fs.rmSync(p3Probe, { recursive: true, force: true });
  } catch {
    /* 目录被占用时留待系统临时目录清理 */
  }

  /* ── P4 录屏：权限 → 屏幕源 → 分片归档 → 取消不留残片 ── */
  const captureTempDir = path.join(os.homedir(), 'Documents', 'mCodex Studio', 'capture-temp');
  const clipBase64 = clipData.toString('base64');
  const p4 = await cdp.evaluate(`(async () => {
    const api = window.studio.capture;
    const out = {};

    const perms = await api.permissions();
    out.perms = perms;

    let sources = [];
    try { sources = await api.sources(); } catch (err) { out.sourcesError = String(err && err.message || err); }
    out.sourceCount = sources.length;
    out.firstSource = sources.length ? sources[0].id : '';

    const bin = atob(${JSON.stringify(clipBase64)});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const half = Math.floor(bytes.length / 2);

    const saveSession = await api.begin(${JSON.stringify(projectId)}, { x: 0, y: 0, width: 160, height: 90 });
    out.saveSessionId = saveSession.id;
    const first = await api.chunk(saveSession.id, bytes.slice(0, half));
    const second = await api.chunk(saveSession.id, bytes.slice(half));
    out.chunkOk = Boolean(first.ok && second.ok);
    out.chunkBytes = second.bytes;
    const done = await api.finish(saveSession.id);
    out.finish = done;

    // 取消路径：写一个分片后取消，临时文件不应残留
    const cancelSession = await api.begin(${JSON.stringify(projectId)}, { x: 0, y: 0, width: 160, height: 90 });
    out.cancelSessionId = cancelSession.id;
    await api.chunk(cancelSession.id, bytes.slice(0, 256));
    out.cancelResult = await api.cancel(cancelSession.id);
    return out;
  })()`);

  const p4File = p4 && p4.finish && p4.finish.path ? p4.finish.path.replace(/^file:\/\/\//, '') : '';
  let p4Duration = 0;
  try {
    if (p4File && fs.existsSync(p4File)) {
      p4Duration = Number(
        execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p4File], { encoding: 'utf8' }).trim(),
      );
    }
  } catch {
    p4Duration = 0;
  }
  const p4TempLeft = Boolean(p4 && p4.saveSessionId && fs.existsSync(path.join(captureTempDir, `${p4.saveSessionId}.webm`)));
  const p4CancelTemp = Boolean(p4 && p4.cancelSessionId && fs.existsSync(path.join(captureTempDir, `${p4.cancelSessionId}.webm`)));

  check(
    'P4 设备权限状态可查询',
    Boolean(p4 && p4.perms && typeof p4.perms.screen === 'string' && typeof p4.perms.camera === 'string' && typeof p4.perms.microphone === 'string'),
    p4 && p4.perms ? `屏幕 ${p4.perms.screen} / 摄像头 ${p4.perms.camera} / 麦克风 ${p4.perms.microphone}` : '',
  );
  check('P4 屏幕源可枚举', Boolean(p4 && p4.sourceCount >= 1 && p4.firstSource), `${p4 && p4.sourceCount} 个 · ${(p4 && p4.firstSource) || ''}`);
  check('P4 分片按序落盘', Boolean(p4 && p4.chunkOk && p4.chunkBytes === clipData.length), `${p4 && p4.chunkBytes}/${clipData.length} 字节`);
  check('P4 录制归档到项目素材', Boolean(p4 && p4.finish && p4.finish.ok && p4File && fs.existsSync(p4File)), (p4 && p4.finish && p4.finish.name) || '');
  check('P4 归档文件可播放', p4Duration > 0.5 && p4Duration < 2.5, `${p4Duration.toFixed(2)}s`);
  check('P4 临时分片收尾清空', Boolean(p4 && !p4TempLeft));
  check('P4 取消录制不留残片', Boolean(p4 && p4.cancelResult && p4.cancelResult.ok && !p4CancelTemp));

  const capUi = await cdp.evaluate(`({ canvasBtn: !!document.getElementById('cvCapture'), overlay: !!document.getElementById('capOverlay'), bar: !!document.getElementById('capBar'), module: !!window.mcodexCapture })`);
  check('P4 录屏入口与控制条已接入', Boolean(capUi && capUi.canvasBtn && capUi.overlay && capUi.bar && capUi.module), JSON.stringify(capUi));

  /* ── P5 下载队列 + 本地诊断 ── */
  const dlBase = `http://127.0.0.1:${PORT}`;
  const dlFast = `verify-dl-${Date.now()}.bin`;
  const dlPaused = `verify-dl-pause-${Date.now()}.bin`;
  const dlCancelled = `verify-dl-cancel-${Date.now()}.bin`;
  const p5 = await cdp.evaluate(`(async () => {
    const api = window.studio.downloads;
    const diag = window.studio.diag;
    const out = { fastPercents: [], slowPercents: [] };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (id, done, bucket, limit = 120) => {
      for (let i = 0; i < limit; i += 1) {
        const item = (await api.list()).find((entry) => entry.id === id);
        if (item && item.percent) bucket.push(item.percent);
        if (item && done(item)) return item;
        await wait(100);
      }
      return (await api.list()).find((entry) => entry.id === id) || null;
    };

    // 1. 正常下载
    const fast = await api.enqueue(${JSON.stringify(`${dlBase}/download.bin`)}, ${JSON.stringify(dlFast)});
    out.fastId = fast.id;
    const fastDone = await until(fast.id, (item) => item.status === 'done' || item.status === 'error', out.fastPercents);
    out.fastStatus = fastDone && fastDone.status;
    out.fastBytes = fastDone && fastDone.bytes;
    out.fastTotal = fastDone && fastDone.total;

    // 2. 暂停 → 续传（Range）
    const paused = await api.enqueue(${JSON.stringify(`${dlBase}/download-slow.bin`)}, ${JSON.stringify(dlPaused)});
    out.pausedId = paused.id;
    const midway = await until(paused.id, (item) => item.bytes > 40000 || item.status === 'done', out.slowPercents);
    out.midBytes = midway && midway.bytes;
    await api.pause(paused.id);
    const held = (await api.list()).find((entry) => entry.id === paused.id);
    out.pausedStatus = held && held.status;
    const heldBytes = held ? held.bytes : 0;
    await wait(400);
    const stillHeld = (await api.list()).find((entry) => entry.id === paused.id);
    out.pauseStable = Boolean(stillHeld && stillHeld.bytes === heldBytes && stillHeld.status === 'paused');
    await api.resume(paused.id);
    const resumed = await until(paused.id, (item) => item.status === 'done' || item.status === 'error', out.slowPercents);
    out.resumedStatus = resumed && resumed.status;
    out.resumedBytes = resumed && resumed.bytes;
    out.resumedTotal = resumed && resumed.total;

    // 3. 取消清理
    const cancelled = await api.enqueue(${JSON.stringify(`${dlBase}/download-slow.bin`)}, ${JSON.stringify(dlCancelled)});
    out.cancelId = cancelled.id;
    await until(cancelled.id, (item) => item.bytes > 8000, out.fastPercents);
    await api.cancel(cancelled.id);
    const afterCancel = (await api.list()).find((entry) => entry.id === cancelled.id);
    out.cancelStatus = afterCancel && afterCancel.status;
    out.cancelBytes = afterCancel && afterCancel.bytes;

    // 4. 诊断
    const perf = await diag.perf();
    out.perf = { rss: perf.memory.rss, uptime: perf.uptimeSec, app: perf.runtime.app, cpus: perf.system.cpus };
    await diag.mark('P5 verify marker');
    const trace = await diag.trace(20);
    out.traceHasMark = trace.some((entry) => entry.kind === 'note' && /P5 verify marker/.test(entry.note || ''));
    const report = await diag.export();
    out.reportFile = report && report.file;
    out.reportEntries = report && report.entries;
    return out;
  })()`);

  const dlDir = path.join(os.homedir(), 'Documents', 'mCodex Studio', 'downloads');
  const dlFastFile = path.join(dlDir, dlFast);
  const dlPausedFile = path.join(dlDir, dlPaused);
  const dlCancelFile = path.join(dlDir, dlCancelled);
  const monotonic = (p5 && p5.slowPercents ? p5.slowPercents : []).every((value, index, list) => index === 0 || value >= list[index - 1]);

  check('P5 下载完成且大小一致', Boolean(p5 && p5.fastStatus === 'done' && p5.fastBytes === 196608 && fs.existsSync(dlFastFile) && fs.statSync(dlFastFile).size === 196608), `${p5 && p5.fastBytes}/${p5 && p5.fastTotal}`);
  check('P5 下载进度单调递增', Boolean(p5 && p5.slowPercents.length >= 3 && monotonic), `${p5 && p5.slowPercents.length} 个采样`);
  check('P5 暂停后字节数不再增长', Boolean(p5 && p5.pausedStatus === 'paused' && p5.pauseStable), `${p5 && p5.midBytes} 字节`);
  check('P5 断点续传完成且大小一致', Boolean(p5 && p5.resumedStatus === 'done' && p5.resumedBytes === 262144 && fs.existsSync(dlPausedFile) && fs.statSync(dlPausedFile).size === 262144), `${p5 && p5.resumedBytes}/${p5 && p5.resumedTotal}`);
  check('P5 取消后清理分片', Boolean(p5 && p5.cancelStatus === 'cancelled' && !fs.existsSync(`${dlCancelFile}.part`) && !fs.existsSync(dlCancelFile)));
  check('P5 性能快照有真实数据', Boolean(p5 && p5.perf && p5.perf.rss > 0 && p5.perf.uptime >= 0 && p5.perf.cpus > 0 && p5.perf.app), `RSS ${p5 && p5.perf ? p5.perf.rss : 0}MB / ${p5 && p5.perf ? p5.perf.uptime : 0}s`);
  check('P5 轨迹可记录并读回', Boolean(p5 && p5.traceHasMark));
  check('P5 诊断报告可导出', Boolean(p5 && p5.reportFile && fs.existsSync(p5.reportFile)), p5 && p5.reportFile ? path.basename(p5.reportFile) : '');

  await cdp.evaluate(`(() => { const nav = [...document.querySelectorAll('.nav-item')].find((b) => b.dataset.page === 'downloads'); if (nav) nav.click(); return true; })()`);
  await sleep(900);
  const dlUi = await cdp.evaluate(`({ has: !!document.getElementById('page-downloads'), items: document.querySelectorAll('#dlList .cmd-item').length, perf: document.querySelectorAll('#diagPerf .diag-kv').length, report: !!document.getElementById('diagExport') })`);
  check('P5 下载与诊断面板已接入并渲染', Boolean(dlUi && dlUi.has && dlUi.items > 0 && dlUi.perf >= 4), `下载 ${dlUi && dlUi.items} 条 / 状态 ${dlUi && dlUi.perf} 行`);

  for (const file of [dlFastFile, dlPausedFile, `${dlFastFile}.part`, `${dlPausedFile}.part`]) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已清理 */
    }
  }

  /* ── P6 收口：能力 / 缓存 / 导出状态 / 存储 / 通知 / 清理 ── */
  const p6 = await cdp.evaluate(`(async () => {
    const api = window.studio.local;
    const out = {};

    const caps = await api.capabilities();
    out.version = caps.version;
    out.localOnly = caps.features && caps.features.localOnly === true;
    out.notifySupported = caps.features && typeof caps.features.notifications === 'boolean';
    out.counts = caps.counts;
    out.platform = caps.runtime && caps.runtime.platform;

    await api.cacheSet('verify:key', { hello: 'p6' });
    const got = await api.cacheGet('verify:key');
    out.cacheHit = Boolean(got && got.value && got.value.hello === 'p6');
    const cleared = await api.cacheClear();
    out.cacheCleared = Boolean(cleared && cleared.cleared >= 1);
    out.cacheMiss = (await api.cacheGet('verify:key')) === null;

    const prog = await api.exportProgress();
    out.exportIdle = prog.running === false && prog.percent === 0;
    const idleCancel = await api.exportCancel();
    out.cancelIdle = idleCancel.ok === false;

    const storage = await api.storage();
    out.buckets = (storage.buckets || []).length;
    out.totalBytes = storage.totalBytes;

    const notify = await api.notify('mCodex 验证', 'P6 通知通道');
    out.notifyOk = typeof notify.ok === 'boolean';

    await window.studio.diag.mark('P6 verify marker');
    const logs = await api.clearLogs();
    out.logsRemoved = logs.removed;
    out.traceEmpty = (await window.studio.diag.trace(5)).length === 0;

    const session = await window.studio.capture.begin('', { x: 0, y: 0, width: 16, height: 16 });
    out.captureId = session.id;
    const temp = await api.clearTemp();
    out.tempRemoved = temp.removed;
    return out;
  })()`);

  const p6TempFile = p6 && p6.captureId ? path.join(os.homedir(), 'Documents', 'mCodex Studio', 'capture-temp', `${p6.captureId}.webm`) : '';

  // 版本号取自 package.json，避免每次升版本都要改门禁
  const appVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  check(
    'P6 能力清单完整',
    Boolean(p6 && p6.version === appVersion && p6.localOnly && p6.notifySupported && p6.counts && typeof p6.counts.mcpServers === 'number'),
    `${p6 && p6.version} · ${p6 && p6.platform}`,
  );
  check('P6 查询缓存读写清', Boolean(p6 && p6.cacheHit && p6.cacheCleared && p6.cacheMiss));
  check('P6 导出进度与取消可查', Boolean(p6 && p6.exportIdle && p6.cancelIdle));
  check('P6 存储统计分桶', Boolean(p6 && p6.buckets >= 5 && p6.totalBytes >= 0), `${p6 && p6.buckets} 桶 / ${p6 && p6.totalBytes} 字节`);
  check('P6 通知通道可调用', Boolean(p6 && p6.notifyOk));
  check('P6 清日志后轨迹归零', Boolean(p6 && p6.logsRemoved >= 1 && p6.traceEmpty), `${p6 && p6.logsRemoved} 个文件`);
  check('P6 清临时文件生效', Boolean(p6 && p6.tempRemoved >= 1 && p6TempFile && !fs.existsSync(p6TempFile)), `${p6 && p6.tempRemoved} 个`);

  const localUi = await cdp.evaluate(`({ rows: document.querySelectorAll('#localCaps .diag-kv').length, buttons: ['localClearCache','localClearLogs','localClearTemp','localNotify'].every((id) => !!document.getElementById(id)) })`);
  check('P6 本机能力面板已接入', Boolean(localUi && localUi.rows >= 4 && localUi.buttons), `${localUi && localUi.rows} 行`);

  /* ── 数据目录自定义 + 盘符可用容量推荐 ── */
  const dataDefaultRoot = path.join(os.homedir(), 'Documents', 'mCodex Studio');
  const dataCurrentInfo = await cdp.evaluate(`window.studio.dataRoot.info()`);
  const dataOldRoot = dataCurrentInfo.root;
  const dataTmp = path.join(os.tmpdir(), `mcodex-data-${Date.now()}`);
  const p7 = await cdp.evaluate(`(async () => {
    const api = window.studio.dataRoot;
    const out = {};

    const info = await api.info();
    out.root = info.root;
    out.defaultRoot = info.defaultRoot;
    out.isDefault = info.isDefault;
    out.pending0 = info.pending;
    out.freeBytes = info.freeBytes;

    const scan = await api.drives();
    out.drives = (scan.drives || []).map((d) => ({ root: d.root, free: d.freeBytes, target: d.target }));
    out.suggestion = scan.suggestion;
    out.recommended = scan.recommended && scan.recommended.dir;

    out.rejectSame = await api.apply(info.root, false);
    out.rejectDriveRoot = await api.apply((out.drives[0] && out.drives[0].root) || 'C:\\\\', false);

    out.apply = await api.apply(${JSON.stringify(dataTmp)}, true);
    const afterInfo = await api.info();
    out.pendingAfter = afterInfo.pending;
    out.rootAfter = afterInfo.root;

    out.reset = await api.reset(false);
    const finalInfo = await api.info();
    out.rootFinal = finalInfo.root;
    out.isDefaultFinal = finalInfo.isDefault;
    out.pendingFinal = finalInfo.pending;
    return out;
  })()`);

  const collectJson = (dir, suffix) => {
    const found = [];
    const walk = (target) => {
      let entries = [];
      try {
        entries = fs.readdirSync(target, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(target, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(suffix)) found.push(full);
      }
    };
    walk(dir);
    return found;
  };
  const copiedCanvas = collectJson(path.join(dataTmp, 'projects'), 'canvas.json');
  const oldRootSlash = dataOldRoot.replace(/\\/g, '/');
  const oldRootEscaped = dataOldRoot.replace(/\\/g, '\\\\');
  const staleRefs = copiedCanvas.filter((file) => {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      return raw.includes(oldRootSlash) || raw.includes(oldRootEscaped);
    } catch {
      return true;
    }
  });
  const pointerPath = path.join(PROFILE_ROOT, String(DEBUG_PORT), 'data-dir.json');

  check(
    'P7 数据目录信息可读',
    Boolean(p7 && p7.root === dataOldRoot && p7.defaultRoot === dataDefaultRoot && !p7.pending0 && p7.freeBytes > 0),
    `${p7 && p7.root} · ${Math.round((p7 && p7.freeBytes ? p7.freeBytes : 0) / 1024 ** 3)}GB 可用`,
  );
  check(
    'P7 扫描盘符给出建议',
    Boolean(p7 && p7.drives && p7.drives.length >= 1 && p7.recommended && /建议使用/.test(p7.suggestion || '')),
    `${p7 && p7.drives ? p7.drives.length : 0} 个盘符 · ${p7 && p7.recommended}`,
  );
  check(
    'P7 拒绝切换到当前目录',
    Boolean(p7 && p7.rejectSame && p7.rejectSame.ok === false && p7.rejectSame.error),
    p7 && p7.rejectSame ? p7.rejectSame.error : '',
  );
  check(
    'P7 拒绝使用盘符根目录',
    Boolean(p7 && p7.rejectDriveRoot && p7.rejectDriveRoot.ok === false && p7.rejectDriveRoot.error),
    p7 && p7.rejectDriveRoot ? p7.rejectDriveRoot.error : '',
  );
  check(
    'P7 迁移复制到新目录',
    Boolean(p7 && p7.apply && p7.apply.ok === true && p7.apply.files >= 1 && fs.existsSync(path.join(dataTmp, 'settings.json'))),
    `${p7 && p7.apply ? p7.apply.files : 0} 个文件 / ${p7 && p7.apply ? p7.apply.bytes : 0} 字节`,
  );
  check(
    'P7 新目录项目引用已改写',
    Boolean(copiedCanvas.length >= 1 && staleRefs.length === 0),
    `${copiedCanvas.length} 个画布 / 旧路径残留 ${staleRefs.length} 个`,
  );
  check('P7 旧目录保持完整', fs.existsSync(path.join(dataOldRoot, 'settings.json')));
  check(
    'P7 恢复默认并清空指针',
    Boolean(
      p7 && p7.reset && p7.reset.ok === true && p7.rootFinal === dataDefaultRoot &&
        p7.isDefaultFinal === true && !p7.pendingFinal && !fs.existsSync(pointerPath),
    ),
    p7 && p7.rootFinal ? p7.rootFinal : '',
  );

  const dataUi = await cdp.evaluate(`(async () => {
    const nav = [...document.querySelectorAll('.settings-nav-item')].find((b) => b.dataset.settingsTarget === 'storage');
    if (nav) nav.click();
    await new Promise((r) => setTimeout(r, 1200));
    return {
      path: (document.getElementById('sDataDir') || {}).textContent || '',
      drives: document.querySelectorAll('#sDataDrives .settings-drive').length,
      suggestion: (document.getElementById('sDataSuggestion') || {}).textContent || '',
      buttons: ['sDataChange', 'sDataDefault', 'sDataScan', 'sDataMigrate'].every((id) => !!document.getElementById(id)),
    };
  })()`);
  check(
    'P7 存储页数据目录面板已接入',
    Boolean(dataUi && dataUi.buttons && dataUi.drives >= 1 && /mCodex Studio/.test(dataUi.path)),
    `${dataUi && dataUi.drives} 个盘符行 · ${dataUi && dataUi.suggestion}`,
  );

  try {
    fs.rmSync(dataTmp, { recursive: true, force: true });
  } catch {
    /* 临时目录随系统清理 */
  }

  /* ── 专家包目录：合规校验 / 空目录复制迁移 ── */
  let packSource = await cdp.evaluate(`(async () => (await api.info()).packDir)()`);
  // 验证实例使用独立数据目录，默认专家包路径可能已迁移；指向当前实际存在的专家包
  if (!fs.existsSync(path.join(packSource || '', '.codebuddy-plugin', 'plugin.json'))) {
    const fallbackPack = process.env.MCODEX_PACK || 'F:\\quanzhenpai-studio';
    await cdp.evaluate(`api.saveSettings({ packDir: ${JSON.stringify(fallbackPack)} })`);
    packSource = fallbackPack;
  }
  const packTmp = path.join(os.tmpdir(), `mcodex-pack-${Date.now()}`);
  const packRes = await cdp.evaluate(`(async () => {
    const out = {};
    out.valid = await api.packApply(${JSON.stringify(packSource)}, false);
    out.invalid = await api.packApply('F:\\\\mCodex-Studio\\\\scripts', false);
    out.empty = await api.packApply(${JSON.stringify(packTmp)}, false);
    out.copied = await api.packApply(${JSON.stringify(packTmp)}, true);
    out.restored = await api.packApply(${JSON.stringify(packSource)}, false);
    out.ui = (() => {
      const btn = document.getElementById('sPackPick');
      return Boolean(btn && btn.closest('.settings-inline') && document.getElementById('sPack'));
    })();
    return out;
  })()`);
  const countPackMd = (dir) => {
    try {
      return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).length;
    } catch {
      return 0;
    }
  };
  check(
    'P8 合规专家包可直接切换',
    Boolean(packRes && packRes.valid && packRes.valid.ok && packRes.valid.roles > 0 && packRes.valid.knowledge > 0),
    `${packRes && packRes.valid ? packRes.valid.roles : 0} 角色 / ${packRes && packRes.valid ? packRes.valid.knowledge : 0} 知识库`,
  );
  check(
    'P8 非空非法目录被拒绝',
    Boolean(packRes && packRes.invalid && packRes.invalid.ok === false && packRes.invalid.code !== 'empty'),
    packRes && packRes.invalid ? packRes.invalid.error : '',
  );
  check('P8 空目录需确认才复制', Boolean(packRes && packRes.empty && packRes.empty.ok === false && packRes.empty.code === 'empty'));
  check(
    'P8 空目录可复制迁移',
    Boolean(
      packRes && packRes.copied && packRes.copied.ok && packRes.copied.copied === true && packRes.copied.files > 0 &&
        fs.existsSync(path.join(packTmp, '.codebuddy-plugin', 'plugin.json')) &&
        countPackMd(path.join(packTmp, 'references')) === countPackMd(path.join(packSource, 'references')),
    ),
    `${packRes && packRes.copied ? packRes.copied.files : 0} 个文件 / 知识库 ${countPackMd(path.join(packTmp, 'references'))} 个`,
  );
  check('P8 切回原专家包且按钮已接入', Boolean(packRes && packRes.restored && packRes.restored.ok && packRes.ui));
  try {
    fs.rmSync(packTmp, { recursive: true, force: true });
  } catch {
    /* 临时目录随系统清理 */
  }

  /* ── P9 一键成片：机检 / 协同作业 / 学习进化 ── */
  const dataRootNow = dataOldRoot;
  const runsPath = path.join(dataRootNow, 'experience', 'runs.jsonl');
  const runsBackup = fs.existsSync(runsPath) ? fs.readFileSync(runsPath, 'utf8') : null;
  const settingsPath = path.join(dataRootNow, 'settings.json');
  const settingsBackup = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const produceCreated = await cdp.evaluate(`api.createProject('verify_produce_${Date.now()}')`);
  const producePid = produceCreated && produceCreated.id;
  const produceDir = projectDir(producePid);
  const produceAssets = path.join(produceDir, 'assets');
  fs.mkdirSync(produceAssets, { recursive: true });
  const goodImg = path.join(produceAssets, 'good.png');
  const blackImg = path.join(produceAssets, 'black.png');
  // 正常图用 testsrc 保证细节；黑图加轻微噪声保证 >1KB 且仍被 blackdetect 判定
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=1', '-frames:v', '1', goodImg], { stdio: 'ignore' });
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=black:size=1280x720,noise=alls=2:allf=t', '-frames:v', '1', blackImg], { stdio: 'ignore' });
  const mkShot = (no, image) => ({ no, seconds: 2, scene: '验证场景', visual: `镜头 ${no}`, prompt: `测试提示词 ${no}`, dialogue: '', image });
  fs.writeFileSync(path.join(produceDir, 'script.md'), '# 验证剧本\n\n三个镜头的测试剧本。\n', 'utf8');
  fs.writeFileSync(
    path.join(produceDir, 'board.json'),
    JSON.stringify([mkShot(1, goodImg), mkShot(2, blackImg), mkShot(3, path.join(produceAssets, 'missing.png'))], null, 2),
    'utf8',
  );
  const qualityRes = await cdp.evaluate(`window.studio.produce.check(${JSON.stringify(producePid)})`);
  const qIssues = (qualityRes && qualityRes.report && qualityRes.report.issues) || [];
  check('P9 机检识别黑图', qIssues.some((i) => i.no === 2 && i.code === 'black'), JSON.stringify(qIssues.filter((i) => i.no === 2)));
  check('P9 机检识别缺图', qIssues.some((i) => i.no === 3 && i.code === 'missing'), JSON.stringify(qIssues.filter((i) => i.no === 3)));
  check('P9 正常镜头不误报', !qIssues.some((i) => i.no === 1), `镜 1 问题数 ${qIssues.filter((i) => i.no === 1).length}`);
  const qualityMd = path.join(produceDir, 'quality.md');
  check(
    'P9 质检报告落盘且含问题镜号',
    fs.existsSync(path.join(produceDir, 'quality.json')) && fs.existsSync(qualityMd) && fs.readFileSync(qualityMd, 'utf8').includes('镜 2'),
  );

  /* 全流程：换成 3 个合格镜头；LLM 临时指向不可达地址，角色阶段应降级 fallback */
  // 语言模型配置先备份再改：不能用「用户本机恰好没配 LLM」来制造降级，
  // 否则用户一配好真实模型（如 DeepSeek），这条断言就会因为真连上而误报
  const llmBackup = await cdp.evaluate(`api.apiConfigList().then((res) => (res && res.configs && res.configs.llm) || null)`).catch(() => null);
  await cdp.evaluate(`api.apiConfigSave('llm', { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'none', model: 'none' })`).catch(() => null);
  fs.writeFileSync(
    path.join(produceDir, 'board.json'),
    JSON.stringify([mkShot(1, goodImg), mkShot(2, goodImg), mkShot(3, goodImg)], null, 2),
    'utf8',
  );
  await cdp.evaluate(`api.saveSettings({ chatProvider: 'ollama', ollamaUrl: 'http://127.0.0.1:9' })`);
  await cdp.evaluate(`window.__pdStages = []; window.studio.produce.onProgress((p) => { window.__pdStages.push(p.stage); })`);
  const produceStart = await cdp.evaluate(`window.studio.produce.start({ projectId: ${JSON.stringify(producePid)}, instruction: '验证制片' })`);
  let produceStatus = null;
  for (let i = 0; i < 120; i += 1) {
    await sleep(1500);
    produceStatus = await cdp.evaluate(`window.studio.produce.status()`);
    if (produceStatus && produceStatus.status !== 'running') break;
  }
  const produceResult = produceStatus && produceStatus.result;
  check('P9 一键成片任务可启动', Boolean(produceStart && produceStart.ok), JSON.stringify(produceStart || {}));
  check(
    'P9 全流程导出 MP4 且时长有效',
    Boolean(
      produceStatus && produceStatus.status === 'done' && produceResult && produceResult.video &&
        fs.existsSync(produceResult.video) &&
        Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', produceResult.video], { encoding: 'utf8' }).trim()) > 0,
    ),
    produceStatus && produceStatus.error ? produceStatus.error : (produceResult && produceResult.video) || '',
  );
  const pdStages = await cdp.evaluate(`window.__pdStages`);
  check(
    'P9 进度事件覆盖完整链路',
    ['quality', 'timeline', 'export', 'done'].every((stage) => (pdStages || []).includes(stage)),
    (pdStages || []).filter((s) => s !== 'log').join('>'),
  );
  const produceState = JSON.parse(fs.readFileSync(path.join(produceDir, 'production.json'), 'utf8'));
  check(
    'P9 共享作业文件含产物指针与协同记录',
    Boolean(produceState.artifacts && produceState.artifacts.board && produceState.artifacts.video && Array.isArray(produceState.roles)),
  );
  const qualityRole = (produceState.roles || []).find((role) => role.stage === 'quality');
  check(
    'P9 无可用 LLM 时角色降级 fallback 且带召回字段',
    Boolean(qualityRole && qualityRole.mode === 'fallback' && typeof qualityRole.recalled === 'number'),
    qualityRole ? `${qualityRole.mode} · recalled=${qualityRole.recalled}` : '无评审角色记录',
  );
  const goldenFile = path.join(produceDir, 'golden', 'shots.jsonl');
  check(
    'P9 一次通过镜头沉淀黄金样本',
    fs.existsSync(goldenFile) && fs.readFileSync(goldenFile, 'utf8').split(/\r?\n/).filter((l) => l.trim()).length >= 3,
  );

  /* 取消：再次启动后立即取消 */
  await cdp.evaluate(`window.studio.produce.start({ projectId: ${JSON.stringify(producePid)} })`);
  await sleep(150);
  await cdp.evaluate(`window.studio.produce.cancel()`);
  let cancelStatus = null;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    cancelStatus = await cdp.evaluate(`window.studio.produce.status()`);
    if (cancelStatus && cancelStatus.status !== 'running') break;
  }
  check('P9 运行中可取消', Boolean(cancelStatus && cancelStatus.status === 'cancelled'), cancelStatus && cancelStatus.status);
  const actionsList = await cdp.evaluate(`api.appActions()`);
  check('P9 单镜重拍动作已注册', (actionsList || []).some((action) => action.id === 'board.shotImage'));

  /* 学习闭环：经验写入 / 召回 / 候选阈值 / 采纳前后可见性 */
  const runLines = fs.existsSync(runsPath) ? fs.readFileSync(runsPath, 'utf8').split(/\r?\n/).filter((l) => l.trim()) : [];
  const lastRun = runLines.length ? JSON.parse(runLines[runLines.length - 1]) : null;
  check(
    'P9 作业结束写入经验库',
    Boolean(lastRun && lastRun.roleId === 'production' && lastRun.metrics && lastRun.metrics.shots === 3 && typeof lastRun.metrics.firstPassRate === 'number'),
    lastRun ? `一次通过率 ${lastRun.metrics.firstPassRate}` : '无经验记录',
  );
  const appendRuns = (entries) => {
    fs.mkdirSync(path.dirname(runsPath), { recursive: true });
    fs.appendFileSync(runsPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  };
  const mkExp = (fix) => ({
    at: new Date().toISOString(), projectId: 'synthetic', roleId: 'production', tags: ['制片'],
    issues: ['black'], fixes: [fix], fixed: true, metrics: { shots: 1, firstPassRate: 0.5, retries: 1 },
  });
  appendRuns([mkExp('黑图时改为亮调场景描述')]);
  const statsAfterRecall = await cdp.evaluate(`window.studio.learn.stats()`);
  check('P9 相似经验可被召回', (statsAfterRecall.recallSample || '').includes('亮调场景'), statsAfterRecall.recallSample || '(空)');
  // 每轮使用独立修正标签，避免中断运行的残留经验影响「2 次 / 3 次」阈值断言
  const THRESHOLD_FIX = `fix-threshold-probe-${Date.now()}`;
  appendRuns([mkExp(THRESHOLD_FIX), mkExp(THRESHOLD_FIX)]);
  const candTwo = await cdp.evaluate(`window.studio.learn.candidates()`);
  const twoHit = (candTwo || []).filter((item) => (item.body || '').includes(THRESHOLD_FIX));
  appendRuns([mkExp(THRESHOLD_FIX)]);
  const candThree = await cdp.evaluate(`window.studio.learn.candidates()`);
  const threeHit = (candThree || []).filter((item) => (item.body || '').includes(THRESHOLD_FIX));
  check('P9 候选阈值：2 次不生成 3 次生成', twoHit.length === 0 && threeHit.length === 1, `2 次=${twoHit.length} / 3 次=${threeHit.length}`);
  let adoptOk = false;
  if (threeHit.length === 1) {
    const candidateId = threeHit[0].id;
    const before = await cdp.evaluate(`window.studio.learn.stats()`);
    await cdp.evaluate(`window.studio.learn.adopt(${JSON.stringify(candidateId)})`);
    const after = await cdp.evaluate(`window.studio.learn.stats()`);
    adoptOk = !(before.enabledSkills || []).includes(candidateId) && (after.enabledSkills || []).includes(candidateId);
    await cdp.evaluate(`window.studio.learn.dismiss(${JSON.stringify(candidateId)})`);
  }
  check('P9 候选采纳前不可见、采纳后常驻', adoptOk);
  check(
    'P9 学习统计返回作业数与通过率',
    typeof statsAfterRecall.runs === 'number' && statsAfterRecall.runs >= 1 && typeof statsAfterRecall.avgFirstPassRate === 'number',
    `runs=${statsAfterRecall.runs}`,
  );

  /* Skills 与常驻 MCP 同时注入 Agent 工具表 */
  const statsTools = await cdp.evaluate(`window.studio.learn.stats()`);
  const toolNames = statsTools.agentTools || [];
  check('P9 Agent 工具表含 Skills 工具', toolNames.includes('list_skills') && toolNames.includes('run_skill'));
  const mcpName = 'verify-produce-mcp';
  await cdp.evaluate(`(async () => { for (const item of (await window.studio.mcp.list()).filter((s) => s.name === ${JSON.stringify(mcpName)})) await window.studio.mcp.remove(item.id); return true; })()`);
  const mcpCfg = await cdp.evaluate(`window.studio.mcp.upsert({
    name: ${JSON.stringify(mcpName)},
    command: ${JSON.stringify(process.execPath)},
    args: ${JSON.stringify(`"${mcpFixture}"`)},
    enabled: false,
  })`);
  await cdp.evaluate(`window.studio.mcp.toggle(${JSON.stringify(mcpCfg.id)}, true)`);
  let mcpState = null;
  for (let i = 0; i < 60; i += 1) {
    const states = await cdp.evaluate(`window.studio.mcp.list()`);
    mcpState = (states || []).find((item) => item.id === mcpCfg.id) || null;
    if (mcpState && mcpState.status !== 'starting') break;
    await sleep(250);
  }
  const mcpReady = Boolean(mcpState && mcpState.status === 'ready');
  const statsWithMcp = await cdp.evaluate(`window.studio.learn.stats()`);
  const mcpToolNames = (statsWithMcp.agentTools || []).filter((name) => name.startsWith('mcp_'));
  check(
    'P9 常驻 MCP 工具与 Skills 同表注入',
    mcpReady && mcpToolNames.length >= 1 && (statsWithMcp.agentTools || []).includes('list_skills'),
    JSON.stringify({ status: mcpState && mcpState.status, error: mcpState && mcpState.error, tools: mcpToolNames }),
  );
  await cdp.evaluate(`(async () => { for (const item of (await window.studio.mcp.list()).filter((s) => s.name === ${JSON.stringify(mcpName)})) await window.studio.mcp.remove(item.id); return true; })()`);

  /* produce 页面与首页入口 */
  const produceUi = await cdp.evaluate(`(async () => {
    document.querySelector('[data-page="produce"]').click();
    await new Promise((r) => setTimeout(r, 800));
    return {
      stages: document.querySelectorAll('#pdStages .pd-stage').length,
      roles: !!document.getElementById('pdRoles'),
      shots: !!document.getElementById('pdShots'),
      learn: (document.getElementById('pdLearn') || {}).textContent || '',
      homeBtn: !!document.getElementById('homeProduce'),
      candList: !!document.getElementById('learnCandList'),
    };
  })()`);
  check(
    'P9 制片页阶段条/协同面板/学习成效已接入',
    Boolean(produceUi && produceUi.stages === 8 && produceUi.roles && produceUi.shots && produceUi.homeBtn && produceUi.candList && /累计作业/.test(produceUi.learn)),
    `阶段 ${produceUi && produceUi.stages} 个`,
  );

  /* ── P10 体验优化 ── */
  const missingUi = await cdp.evaluate(`(async () => {
    const img = document.createElement('img');
    img.src = 'file:///F:/__verify_missing_asset__.png';
    document.body.appendChild(img);
    await new Promise((r) => setTimeout(r, 500));
    const box = document.querySelector('.cv-media-missing');
    const text = box ? box.textContent : '';
    if (box) box.remove();
    img.remove();
    return text;
  })()`);
  check('P10 画布素材断链显示占位', /素材缺失/.test(missingUi || ''), missingUi || '');

  const capturePermUi = await cdp.evaluate(`(async () => {
    // open() 会等待用户完成整个选区流程；这里只打开界面并检查权限控件
    void window.mcodexCapture.open();
    await new Promise((r) => setTimeout(r, 800));
    const perms = await window.studio.capture.permissions();
    const allGranted = ['screen', 'camera', 'microphone'].every((k) => (perms[k] || '') === 'granted');
    const retry = !!document.getElementById('capPermRetry');
    const badges = document.querySelectorAll('#capPerms .cap-badge').length;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { allGranted, retry, badges };
  })()`);
  check(
    'P10 录屏权限徽标与重新检测入口',
    Boolean(capturePermUi && capturePermUi.badges >= 3 && (capturePermUi.allGranted ? !capturePermUi.retry : capturePermUi.retry)),
    `全部授权=${capturePermUi && capturePermUi.allGranted} · 重新检测按钮=${capturePermUi && capturePermUi.retry}`,
  );

  const dlError = await cdp.evaluate(`(async () => {
    const item = await window.studio.downloads.enqueue('http://127.0.0.1:${PORT}/__verify_404__.bin', 'verify-404.bin');
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const list = await window.studio.downloads.list();
      const found = list.find((d) => d.id === item.id);
      if (found && found.status === 'error') {
        return { id: item.id, error: found.error || '', status: found.status };
      }
    }
    return { id: item.id, status: 'timeout' };
  })()`);
  await cdp.evaluate(`go('downloads')`);
  await sleep(800);
  const dlErrorHtml = await cdp.evaluate(`(document.getElementById('dlList') || {}).innerHTML || ''`);
  check(
    'P10 下载失败显示原因与重试',
    dlError.status === 'error' && /失败原因/.test(dlErrorHtml) && /重试/.test(dlErrorHtml),
    dlError.error || dlError.status,
  );
  if (dlError.id) await cdp.evaluate(`window.studio.downloads.cancel(${JSON.stringify(dlError.id)})`);
  const comfyPick = await cdp.evaluate(`!!document.getElementById('sComfyDirPick')`);
  check('P10 ComfyUI 目录选择按钮已接入', comfyPick);

  /* 清理：恢复聊天配置、语言模型配置、经验库、测试项目 */
  await cdp.evaluate(`api.saveSettings({ chatProvider: ${JSON.stringify(settingsBackup.chatProvider)}, ollamaUrl: ${JSON.stringify(settingsBackup.ollamaUrl)} })`);
  if (llmBackup) {
    await cdp.evaluate(`api.apiConfigSave('llm', ${JSON.stringify(llmBackup)})`).catch(() => null);
  }
  if (runsBackup === null) {
    try { fs.rmSync(path.join(dataRootNow, 'experience'), { recursive: true, force: true }); } catch { /* 忽略 */ }
  } else {
    fs.writeFileSync(runsPath, runsBackup, 'utf8');
  }
  await cdp.evaluate(`api.deleteProject(${JSON.stringify(producePid)})`);

  await cdp.evaluate(`api.deleteProject(${JSON.stringify(projectId)})`);
  await cdp.evaluate(`(() => { const b = document.querySelector('nav .nav-item'); if (b) b.click(); return true; })()`);
  await sleep(600);
  check('无脚本异常', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' / '));
  cleanupState = null;
  cdp.close();
}

try {
  await main();
} catch (err) {
  check('脚本执行完成', false, err && err.message ? err.message : String(err));
} finally {
  if (cleanupState) {
    try {
      const { cdp, projectId, backupSlots } = cleanupState;
      for (const slot of ['video', 'videoKling', 'videoHappywan', 'mediaStorage']) {
        const saved = backupSlots[slot];
        if (saved && saved.baseUrl) await cdp.evaluate(`api.apiConfigSave(${JSON.stringify(slot)}, ${JSON.stringify(saved)})`);
        else await cdp.evaluate(`api.apiConfigReset(${JSON.stringify(slot)})`);
      }
      await cdp.evaluate(`api.deleteProject(${JSON.stringify(projectId)})`);
      cdp.close();
    } catch {
      /* 应用已退出时由下一次正式验证前的配置检查兜底 */
    }
    cleanupState = null;
  }
  if (server) server.close();
  for (const child of launched) {
    try {
      child.kill();
    } catch {
      /* 忽略退出失败 */
    }
  }
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? '，失败：' + failed.map((f) => f.name).join('、') : ''}`);
  await sleep(400);
  try {
    fs.rmSync(PROFILE_ROOT, { recursive: true, force: true });
  } catch {
    /* 配置目录可能仍被占用，留待下次覆盖 */
  }
  process.exit(failed.length ? 1 : 0);
}
