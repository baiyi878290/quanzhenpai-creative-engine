/**
 * 录屏：框选屏幕区域 → 采集 → 分片落盘 → 交给画布生成素材节点
 *
 * 数据流：getUserMedia 桌面流 → canvas 按选区裁剪 → captureStream → MediaRecorder
 *        → 每秒一个 WebM 分片经 IPC 追加写入主进程临时文件
 *        → 停止时归档进项目 assets，取消时删除临时文件
 */
(() => {
  const api = window.studio;
  if (!api || !api.capture) return;

  const $ = (id) => document.getElementById(id);
  const MIN_SIZE = 12;
  let bound = false;
  /** 选区阶段上下文 */
  let pick = null;
  /** 录制阶段上下文 */
  let live = null;

  function fmtTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  function setTip(text) {
    const tip = $('capTip');
    if (tip) tip.textContent = text || '';
  }

  function showBadges(perms) {
    const host = $('capPerms');
    if (!host) return;
    const label = { screen: '屏幕', camera: '摄像头', microphone: '麦克风' };
    const text = { granted: '已授权', denied: '已拒绝', restricted: '受限', 'not-determined': '待确认' };
    host.innerHTML = Object.keys(label)
      .map((kind) => {
        const status = (perms && perms[kind]) || 'unknown';
        const cls = status === 'granted' ? ' ok' : status === 'denied' || status === 'restricted' ? ' warn' : '';
        return `<span class="cap-badge${cls}">${label[kind]} ${text[status] || '未知'}</span>`;
      })
      .join('');
    /* 权限未授予时给出明确指引与重新检测入口，避免用户卡在「已拒绝」无从下手 */
    const needs = Object.keys(label).some((kind) => ((perms && perms[kind]) || '') !== 'granted');
    if (needs) {
      const btn = document.createElement('button');
      btn.className = 'btn cap-perm-retry';
      btn.id = 'capPermRetry';
      btn.textContent = '重新检测';
      btn.onclick = async () => {
        try {
          showBadges(await api.capture.permissions());
        } catch {
          setTip('权限查询失败，请重试');
        }
      };
      host.appendChild(btn);
      setTip('权限未授予时，请在 Windows 设置 → 隐私和安全性 → 摄像头 / 麦克风 中允许桌面应用访问，然后点「重新检测」');
    }
  }

  function showOverlay() {
    setTip('');
    $('capOverlay').classList.remove('hide');
  }

  function hideOverlay() {
    $('capOverlay').classList.add('hide');
    const stage = $('capStage');
    if (stage) stage.innerHTML = '';
  }

  async function flashError(message) {
    showOverlay();
    setTip(message);
    const overlay = $('capOverlay');
    setTimeout(() => {
      if (overlay && !overlay.classList.contains('hide') && !pick && !live) hideOverlay();
    }, 3600);
  }

  function showBar() {
    $('capBar').classList.remove('hide');
    $('capTime').textContent = '00:00';
  }

  function hideBar() {
    $('capBar').classList.add('hide');
  }

  /* ── 选区阶段 ── */

  function renderStage() {
    const stage = $('capStage');
    if (!stage || !pick) return;
    const source = pick.sources[pick.index];
    stage.innerHTML = '';
    if (source.thumbnail) {
      const img = document.createElement('img');
      img.src = source.thumbnail;
      img.alt = source.name;
      stage.appendChild(img);
    } else {
      // 拿不到缩略图时，用固定画布兜底：仍可用整屏录制
      const img = document.createElement('img');
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="960" height="540" fill="#111"/><text x="480" y="270" fill="#8a8a8a" font-size="20" text-anchor="middle">系统未提供屏幕预览，Enter 直接整屏录制</text></svg>',
      );
      stage.appendChild(img);
    }
    setTip(`${source.name}${pick.sources.length > 1 ? ` · 第 ${pick.index + 1}/${pick.sources.length} 个屏幕` : ''}`);
  }

  function stagePoint(event) {
    const img = $('capStage') && $('capStage').querySelector('img');
    if (!img) return null;
    const box = img.getBoundingClientRect();
    return {
      x: Math.min(Math.max(event.clientX - box.left, 0), box.width),
      y: Math.min(Math.max(event.clientY - box.top, 0), box.height),
      w: box.width,
      h: box.height,
    };
  }

  function dragRect(from, to) {
    const stage = $('capStage');
    if (!stage) return;
    let el = stage.querySelector('.cap-rect');
    if (!el) {
      el = document.createElement('div');
      el.className = 'cap-rect';
      stage.appendChild(el);
    }
    const left = Math.min(from.x, to.x);
    const top = Math.min(from.y, to.y);
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el.style.width = Math.abs(to.x - from.x) + 'px';
    el.style.height = Math.abs(to.y - from.y) + 'px';
  }

  function bindOnce() {
    if (bound) return;
    bound = true;

    const stage = $('capStage');
    let drag = null;

    stage.addEventListener('mousedown', (event) => {
      if (!pick) return;
      event.preventDefault();
      const point = stagePoint(event);
      if (!point) return;
      drag = point;
      dragRect(drag, drag);
    });

    window.addEventListener('mousemove', (event) => {
      if (!drag) return;
      const point = stagePoint(event);
      if (point) dragRect(drag, point);
    });

    window.addEventListener('mouseup', (event) => {
      if (!drag) return;
      const start = drag;
      drag = null;
      const point = stagePoint(event);
      if (!point) return;
      const width = Math.abs(point.x - start.x);
      const height = Math.abs(point.y - start.y);
      if (width < MIN_SIZE || height < MIN_SIZE) {
        const rect = $('capStage').querySelector('.cap-rect');
        if (rect) rect.remove();
        setTip(`选区太小（至少 ${MIN_SIZE}px），请重新框选`);
        return;
      }
      const norm = {
        x: Math.min(start.x, point.x) / point.w,
        y: Math.min(start.y, point.y) / point.h,
        width: width / point.w,
        height: height / point.h,
      };
      void confirmRegion(norm);
    });

    window.addEventListener('keydown', (event) => {
      if (!pick) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        const ctx = pick;
        pick = null;
        hideOverlay();
        ctx.resolve(null);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (pick.sources.length > 1) {
          // 多屏时 Enter 切换下一个屏幕，Shift+Enter 才整屏录制当前屏
          if (event.shiftKey) void confirmRegion({ x: 0, y: 0, width: 1, height: 1 });
          else {
            pick.index = (pick.index + 1) % pick.sources.length;
            renderStage();
          }
        } else {
          void confirmRegion({ x: 0, y: 0, width: 1, height: 1 });
        }
      }
    });

    $('capStop').addEventListener('click', () => void settle('save'));
    $('capCancel').addEventListener('click', () => void settle('cancel'));

    for (const [id, kind] of [['capAskCamera', 'camera'], ['capAskMic', 'microphone']]) {
      $(id).addEventListener('click', async () => {
        try {
          const res = await api.capture.request(kind);
          setTip(res && res.note ? res.note : `权限状态：${(res && res.status) || 'unknown'}`);
          showBadges(await api.capture.permissions());
        } catch (err) {
          setTip('查询权限失败：' + ((err && err.message) || err));
        }
      });
    }
  }

  async function confirmRegion(norm) {
    const ctx = pick;
    if (!ctx) return;
    pick = null;
    hideOverlay();
    try {
      const output = await runRecording(ctx.sources[ctx.index].id, norm, ctx.projectId);
      ctx.resolve(output);
    } catch (err) {
      await flashError('启动录制失败：' + ((err && err.message) || err));
      ctx.resolve(null);
    }
  }

  /* ── 录制阶段 ── */

  function runRecording(sourceId, norm, projectId) {
    return new Promise(async (resolve) => {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: sourceId,
              maxFrameRate: 30,
            },
          },
        });
      } catch (err) {
        resolve(null);
        await flashError('无法取得屏幕画面：' + ((err && err.message) || err));
        return;
      }

      const video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      try {
        await video.play();
      } catch {
        /* 静音播放失败不阻塞取帧 */
      }

      const vw = video.videoWidth || 1280;
      const vh = video.videoHeight || 720;
      let sw = Math.round(norm.width * vw);
      let sh = Math.round(norm.height * vh);
      sw -= sw % 2;
      sh -= sh % 2;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(2, sw);
      canvas.height = Math.max(2, sh);
      const ctx2d = canvas.getContext('2d', { alpha: false });

      const sx = Math.round(norm.x * vw);
      const sy = Math.round(norm.y * vh);
      const drawFrame = () => {
        if (!live) return;
        try {
          ctx2d.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        } catch {
          /* 单帧失败跳过 */
        }
        live.raf = requestAnimationFrame(drawFrame);
      };

      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
          ? 'video/webm;codecs=vp8'
          : 'video/webm';

      let session;
      try {
        session = await api.capture.begin(projectId, { x: sx, y: sy, width: canvas.width, height: canvas.height });
      } catch (err) {
        stream.getTracks().forEach((track) => track.stop());
        resolve(null);
        await flashError('创建采集会话失败：' + ((err && err.message) || err));
        return;
      }

      const outStream = canvas.captureStream(30);
      const recorder = new MediaRecorder(outStream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
      recorder.ondataavailable = async (event) => {
        if (!event.data || !event.data.size) return;
        try {
          const buffer = await event.data.arrayBuffer();
          await api.capture.chunk(session.id, new Uint8Array(buffer));
        } catch {
          /* 单个分片失败由收尾阶段的空文件判定兜底 */
        }
      };

      live = {
        resolve,
        recorder,
        sessionId: session.id,
        stream,
        outStream,
        canvas,
        raf: 0,
        timer: 0,
        startedAt: Date.now(),
        stopped: false,
      };

      // 结束回调挂在 recorder 上，settle 只负责触发
      recorder.addEventListener('stop', () => {
        const current = live;
        if (!current) return;
        const finishAt = Date.now();
        hideBar();
        // 给最后一个分片留出 IPC 落地时间
        setTimeout(async () => {
          const result = await api.capture.finish(current.sessionId);
          if (result && result.ok) {
            resolve({ name: result.name, path: result.path, bytes: result.bytes, durationMs: finishAt - current.startedAt });
          } else {
            resolve(null);
            await flashError('保存录屏失败：' + ((result && result.error) || '未知错误'));
          }
        }, 150);
      });

      drawFrame();
      recorder.start(1000);
      showBar();
      live.timer = setInterval(() => {
        const time = $('capTime');
        if (time) time.textContent = fmtTime(Date.now() - live.startedAt);
      }, 200);
    });
  }

  async function settle(mode) {
    const current = live;
    if (!current || current.stopped) return;
    current.stopped = true;
    clearInterval(current.timer);
    cancelAnimationFrame(current.raf);
    try {
      current.stream.getTracks().forEach((track) => track.stop());
      if (current.outStream) current.outStream.getTracks().forEach((track) => track.stop());
    } catch {
      /* 轨道已关闭 */
    }

    if (mode === 'cancel') {
      // 先清空 live，再停录制器：stop 回调看到 live 为空即跳过归档
      live = null;
      hideBar();
      try {
        if (current.recorder.state !== 'inactive') current.recorder.stop();
      } catch {
        /* 已停止 */
      }
      try {
        await api.capture.cancel(current.sessionId);
      } catch {
        /* 忽略取消失败 */
      }
      current.resolve(null);
      return;
    }

    // 保存：先停录制器，等 stop 事件里的收尾逻辑归档
    try {
      if (current.recorder.state !== 'inactive') current.recorder.stop();
    } catch {
      /* 已停止 */
    }
    // 归档完成后清空 live（stop 回调里用的是闭包里的 current）
    setTimeout(() => {
      if (live === current) live = null;
    }, 600);
  }

  /* ── 对外入口 ── */

  async function open(projectId) {
    if (live) return null;
    bindOnce();

    let perms = {};
    try {
      perms = await api.capture.permissions();
    } catch {
      /* 权限查询失败不阻塞录制 */
    }
    showBadges(perms);

    let sources = [];
    try {
      sources = await api.capture.sources();
    } catch (err) {
      await flashError('无法枚举屏幕：' + ((err && err.message) || err));
      return null;
    }
    if (!sources.length) {
      await flashError('没有可用的屏幕源，请检查系统屏幕录制权限');
      return null;
    }

    showOverlay();
    return new Promise((resolve) => {
      pick = { projectId: projectId || '', sources, index: 0, resolve };
      renderStage();
    });
  }

  window.mcodexCapture = { open };
  window.__qfPerf && window.__qfPerf.mark('end:capture');
})();
