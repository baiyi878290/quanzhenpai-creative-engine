window.__qfPerf && window.__qfPerf.mark('start:timeline');
/* ── 多轨时间线（NLE）：V1/V2 画面 + A1/A2/A3 声音 ── */
const TL_TRACKS = [
  { id: 'V1', kind: 'video', label: 'V1 画面', hint: '主画面' },
  { id: 'V2', kind: 'video', label: 'V2 叠加', hint: '字幕/贴图' },
  { id: 'S1', kind: 'text', label: 'S1 字幕', hint: '字幕条' },
  { id: 'A1', kind: 'audio', label: 'A1 对白', hint: '配音' },
  { id: 'A2', kind: 'audio', label: 'A2 音乐', hint: 'BGM' },
  { id: 'A3', kind: 'audio', label: 'A3 环境', hint: '氛围' },
];

const tl = {
  projectId: null,
  data: null,
  zoom: 36,
  playhead: 0,
  selected: null,
  playing: false,
  raf: 0,
  lastTs: 0,
  saveTimer: null,
  proxy: false,
  lip: null,
};

function tlEmptyData() {
  return {
    version: 'otio-lite-1',
    fps: 24,
    size: '3840x2160',
    audioLayout: 'stereo',
    reservedLayout: '5.1',
    tracks: TL_TRACKS.map((item) => ({ id: item.id, kind: item.kind, clips: [] })),
  };
}

function tlNormalize(raw) {
  const data = raw && typeof raw === 'object' ? raw : tlEmptyData();
  if (!Array.isArray(data.tracks)) data.tracks = [];
  for (const def of TL_TRACKS) {
    let track = data.tracks.find((item) => item && item.id === def.id);
    if (!track) {
      track = { id: def.id, kind: def.kind, clips: [] };
      data.tracks.push(track);
    }
    if (!Array.isArray(track.clips)) track.clips = [];
    track.clips = track.clips
      .filter((clip) => clip && typeof clip === 'object')
      .map((clip) => ({
        name: String(clip.name || clip.shot || '片段'),
        path: String(clip.path || ''),
        proxy: String(clip.proxy || ''),
        kind: String(clip.kind || (def.kind === 'audio' ? 'audio' : def.kind === 'text' ? 'text' : 'image')),
        start: Math.max(0, Number(clip.start) || 0),
        duration: Math.max(0.2, Number(clip.duration) || (def.kind === 'audio' ? 5 : 2)),
        volume: Number(clip.volume) || 1,
        transition:
          clip.transition && typeof clip.transition === 'object'
            ? {
                type: String(clip.transition.type || 'dissolve'),
                duration: Math.max(0.1, Number(clip.transition.duration) || 0.5),
              }
            : undefined,
      }));
  }
  data.fps = Number(data.fps) || 24;
  data.size = String(data.size || '3840x2160');
  data.proxy = Boolean(data.proxy);
  return data;
}

function tlTrack(id) {
  return tl.data ? tl.data.tracks.find((item) => item.id === id) : null;
}

function tlDuration() {
  let end = 0;
  for (const track of (tl.data && tl.data.tracks) || []) {
    for (const clip of track.clips) end = Math.max(end, clip.start + clip.duration);
  }
  return Math.ceil(end * 10) / 10;
}

function tlFmt(sec) {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
}

function tlLocalPath(src) {
  if (!src) return '';
  if (!src.startsWith('file:///')) return src;
  return decodeURIComponent(src.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
}

function tlLog(text) {
  const box = $('tlLog');
  if (!box) return;
  box.classList.add('show');
  box.textContent += text.endsWith('\n') ? text : text + '\n';
  box.scrollTop = box.scrollHeight;
}

async function tlEnsure() {
  if (!state.current) {
    tl.data = null;
    tl.projectId = null;
    return;
  }
  if (tl.projectId === state.current.id && tl.data) return;
  let parsed = null;
  try {
    const raw = await api.readText(state.current.id, 'timeline.json');
    parsed = raw ? JSON.parse(raw) : null;
  } catch (err) {
    parsed = null;
  }
  tl.data = tlNormalize(parsed);
  tl.projectId = state.current.id;
  tl.proxy = Boolean(tl.data.proxy);
  tl.playhead = 0;
  tl.selected = null;
  const sizeSel = $('tlSize');
  if (sizeSel && [...sizeSel.options].some((opt) => opt.value === tl.data.size)) sizeSel.value = tl.data.size;
  tlSyncPreview();
}

function tlSave(force) {
  if (!state.current || !tl.data) return;
  const run = async () => {
    try {
      await api.writeText(state.current.id, 'timeline.json', JSON.stringify(tl.data, null, 2));
    } catch (err) {
      toast('时间线保存失败');
    }
  };
  clearTimeout(tl.saveTimer);
  if (force) return run();
  tl.saveTimer = setTimeout(run, 500);
}

/* ── 渲染 ── */

/**
 * 空态用 qfUi 的工厂渲染：插画与「标题 + 说明」层级和其它页一致，不再是一行灰字。
 * 只在文案变化时重建——时间线重绘很频繁，每次拆 DOM 会白白丢掉焦点与过渡。
 */
function tlPaintHint(visible, title, desc) {
  const host = $('tlHint');
  if (!host) return;
  host.style.display = visible ? 'block' : 'none';
  if (!visible) return;
  const key = `${title}|${desc}`;
  if (host.dataset.hintKey === key) return;
  host.dataset.hintKey = key;
  host.textContent = '';
  const factory = window.qfUi;
  if (factory && typeof factory.empty === 'function') {
    host.appendChild(factory.empty({ illu: 'empty-timeline', cls: 'is-flat', title, desc }));
    return;
  }
  const line = document.createElement('div');
  line.textContent = title;
  host.appendChild(line);
}

function tlPaint() {
  const rows = $('tlRows');
  if (!rows) return;
  rows.innerHTML = '';
  if (!state.current || !tl.data) {
    $('tlMeta').textContent = '先在「项目」里打开项目';
    tlPaintHint(true, '先打开项目，再把素材加到 V1', '在「项目」页打开或新建项目后，时间线才能落素材');
    $('tlRuler').innerHTML = '';
    tlDrawPlayhead();
    tlSyncInspector();
    return;
  }
  const duration = tlDuration();
  const span = Math.max(10, duration);
  const width = Math.max(760, span * tl.zoom + 240);
  $('tlMeta').textContent = `${state.current.name} · ${duration.toFixed(1)} 秒 · ${tl.data.size} · ${tl.data.fps}fps`;
  const empty = tl.data.tracks.every((track) => !track.clips.length);
  tlPaintHint(empty, '点右上「＋ 素材」加入画面/声音，或「按分镜重排」自动铺', 'V1 主画面、S2 叠加、S1 字幕与 A1–A3 声音按轨道分工');
  const proxyBtn = $('tlProxy');
  if (proxyBtn) {
    proxyBtn.textContent = tl.proxy ? '代理预览：开' : '代理预览：关';
    proxyBtn.classList.toggle('on', tl.proxy);
  }

  const ruler = $('tlRuler');
  ruler.innerHTML = '';
  ruler.style.width = width + 'px';
  const step = tl.zoom >= 56 ? 1 : tl.zoom >= 28 ? 2 : tl.zoom >= 14 ? 5 : 10;
  for (let t = 0; t <= span + step; t += step) {
    const tick = document.createElement('div');
    tick.className = 'tl-tick';
    tick.style.left = t * tl.zoom + 'px';
    tick.textContent = t + 's';
    ruler.appendChild(tick);
  }

  TL_TRACKS.forEach((def) => {
    const track = tlTrack(def.id) || { id: def.id, kind: def.kind, clips: [] };
    const row = document.createElement('div');
    row.className = 'tl-row';
    const head = document.createElement('div');
    head.className = 'tl-head';
    head.innerHTML = `<span>${def.label}</span><span class="k">${def.hint}</span>`;
    const lane = document.createElement('div');
    lane.className = 'tl-lane';
    lane.style.width = width + 'px';
    lane.dataset.track = def.id;
    lane.addEventListener('mousedown', (event) => {
      if (event.target !== lane) return;
      tlSetPlayhead((event.clientX - lane.getBoundingClientRect().left) / tl.zoom);
    });

    track.clips.forEach((clip, index) => {
      const el = document.createElement('div');
      el.className =
        'tl-clip' + (clip.kind === 'audio' ? ' audio' : clip.kind === 'text' ? ' text' : '');
      el.dataset.track = def.id;
      el.dataset.index = String(index);
      const name = document.createElement('span');
      name.className = 'cn';
      name.textContent = clip.name || '片段';
      const dur = document.createElement('span');
      dur.className = 'cd';
      dur.textContent =
        clip.kind === 'text'
          ? `${clip.duration.toFixed(1)}s`
          : `${clip.transition ? '◧ ' : ''}${clip.start.toFixed(1)}s · ${clip.duration.toFixed(1)}s`;
      if (clip.transition) el.classList.add('has-tr');
      const handle = document.createElement('div');
      handle.className = 'h';
      el.append(name, dur, handle);
      tlPlaceClip(el, clip);
      el.addEventListener('mousedown', (event) => tlStartDrag(event, el, clip, def.id, index));
      el.addEventListener('dblclick', (event) => {
        event.stopPropagation();
        tlSetPlayhead(clip.start);
      });
      lane.appendChild(el);
    });

    row.append(head, lane);
    rows.appendChild(row);
  });

  tlPaintSelection();
  tlDrawPlayhead();
  tlSyncPreview();
}

function tlPlaceClip(el, clip) {
  el.style.left = clip.start * tl.zoom + 'px';
  el.style.width = Math.max(14, clip.duration * tl.zoom) + 'px';
  const dur = el.querySelector('.cd');
  if (dur) {
    dur.textContent =
      clip.kind === 'text'
        ? `${clip.duration.toFixed(1)}s`
        : `${clip.transition ? '◧ ' : ''}${clip.start.toFixed(1)}s · ${clip.duration.toFixed(1)}s`;
  }
}

function tlStartDrag(event, el, clip, trackId, index) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  tl.selected = { trackId, index };
  tlPaintSelection();
  const resize = event.target.classList.contains('h');
  const x0 = event.clientX;
  const start0 = clip.start;
  const dur0 = clip.duration;
  const move = (e) => {
    const delta = (e.clientX - x0) / tl.zoom;
    if (resize) {
      clip.duration = Math.max(0.2, Math.round((dur0 + delta) * 10) / 10);
    } else {
      clip.start = Math.max(0, Math.round((start0 + delta) * 10) / 10);
    }
    tlPlaceClip(el, clip);
    tlSyncInspector();
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    tlSave(false);
    tlPaint();
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

function tlPaintSelection() {
  document.querySelectorAll('.tl-clip').forEach((el) => {
    const on =
      tl.selected &&
      el.dataset.track === tl.selected.trackId &&
      Number(el.dataset.index) === tl.selected.index;
    el.classList.toggle('sel', Boolean(on));
  });
  tlSyncInspector();
  tlLoadLip();
}

function tlCurrentClip() {
  if (!tl.selected) return null;
  const track = tlTrack(tl.selected.trackId);
  if (!track) return null;
  return track.clips[tl.selected.index] || null;
}

function tlSyncInspector() {
  const clip = tlCurrentClip();
  $('tlSelName').textContent = clip ? clip.name : '未选中';
  $('tlSelStart').value = clip ? clip.start : '';
  $('tlSelDur').value = clip ? clip.duration : '';
  $('tlSelVol').value = clip ? clip.volume : '';
  const text = $('tlSelText');
  if (text) text.value = clip && clip.kind === 'text' ? clip.name : '';
}

function tlDrawPlayhead() {
  const line = $('tlPh');
  if (!line) return;
  if (!state.current || !tl.data) {
    line.style.display = 'none';
    $('tlTime').textContent = '00:00.0';
    return;
  }
  line.style.display = 'block';
  line.style.left = 96 + tl.playhead * tl.zoom + 'px';
  $('tlTime').textContent = `${tlFmt(tl.playhead)} / ${tlFmt(tlDuration())}`;
}

function tlSetPlayhead(seconds) {
  if (!tl.data) return;
  tl.playhead = Math.min(tlDuration(), Math.max(0, Math.round(seconds * 10) / 10));
  tlDrawPlayhead();
  tlSyncPreview();
}

function tlActiveClip() {
  for (const id of ['V2', 'V1']) {
    const track = tlTrack(id);
    if (!track) continue;
    const hit = track.clips.find(
      (clip) => clip.path && tl.playhead >= clip.start && tl.playhead < clip.start + clip.duration,
    );
    if (hit) return hit;
  }
  return null;
}

function tlSubtitleAt(seconds) {
  const track = tlTrack('S1');
  if (!track) return '';
  const hit = track.clips.find(
    (clip) => clip.name.trim() && seconds >= clip.start && seconds < clip.start + clip.duration,
  );
  return hit ? hit.name.trim() : '';
}

function tlPreviewSrc(clip) {
  return tl.proxy && clip.proxy ? clip.proxy : clip.path;
}

function tlSyncPreview() {
  const still = $('tlStill');
  const video = $('tlVideo');
  if (!still || !video) return;
  const sub = $('tlSub');
  if (sub) {
    const text = tlSubtitleAt(tl.playhead);
    sub.textContent = text;
    sub.style.display = text ? 'block' : 'none';
  }
  const clip = tlActiveClip();
  if (!clip) {
    still.style.display = 'none';
    video.style.display = 'none';
    video.pause();
    return;
  }
  const src = tlPreviewSrc(clip);
  if (clip.kind === 'video') {
    still.style.display = 'none';
    video.style.display = 'block';
    if (video.dataset.src !== src) {
      video.src = src;
      video.dataset.src = src;
    }
    const local = tl.playhead - clip.start;
    if (Math.abs((video.currentTime || 0) - local) > 0.25) video.currentTime = Math.max(0, local);
  } else {
    video.style.display = 'none';
    video.pause();
    still.style.display = 'block';
    if (still.dataset.src !== src) {
      still.src = src;
      still.dataset.src = src;
    }
  }
}

/* ── 播放 ── */
function tlPlayToggle() {
  if (tl.playing) {
    tlStop();
    return;
  }
  if (!state.current || !tl.data) return toast('先打开项目');
  if (!tlDuration()) return toast('时间线还是空的');
  tl.playing = true;
  tl.lastTs = performance.now();
  $('tlPlay').textContent = '⏸ 暂停';
  const step = (ts) => {
    if (!tl.playing) return;
    const dt = (ts - tl.lastTs) / 1000;
    tl.lastTs = ts;
    tl.playhead = Math.min(tlDuration(), tl.playhead + dt);
    tlSyncPreview();
    tlDrawPlayhead();
    if (tl.playhead >= tlDuration()) {
      tlStop();
      return;
    }
    tl.raf = requestAnimationFrame(step);
  };
  tl.raf = requestAnimationFrame(step);
}

function tlStop() {
  tl.playing = false;
  cancelAnimationFrame(tl.raf);
  const btn = $('tlPlay');
  if (btn) btn.textContent = '▶ 播放';
}

/* ── 素材与片段操作 ── */
function tlProbe(url, isAudio) {
  return new Promise((resolve) => {
    const el = document.createElement(isAudio ? 'audio' : 'video');
    el.preload = 'metadata';
    el.onloadedmetadata = () => resolve(Number(el.duration) || 0);
    el.onerror = () => resolve(0);
    el.src = url;
  });
}

async function tlAddMedia() {
  if (!state.current) return toast('先打开项目');
  const pick = await api.pickMedia('av');
  if (!pick) return;
  const list = await api.canvasAddPaths(state.current.id, [pick.path]);
  if (!list || !list.length) return toast('导入失败');
  const item = list[0];
  const isAudio = /\.(mp3|wav|m4a|aac|flac|ogg)$/i.test(item.name);
  const isVideo = /\.(mp4|mov|webm|mkv)$/i.test(item.name);
  const trackId = isAudio ? 'A1' : 'V1';
  const track = tlTrack(trackId);
  if (!track) return;
  const start = track.clips.reduce((end, clip) => Math.max(end, clip.start + clip.duration), 0);
  const clip = {
    name: item.name,
    path: item.path,
    kind: isAudio ? 'audio' : isVideo ? 'video' : 'image',
    start: Math.round(start * 10) / 10,
    duration: isAudio || isVideo ? 5 : 2,
    volume: 1,
  };
  track.clips.push(clip);
  tl.selected = { trackId, index: track.clips.length - 1 };
  await tlSave(true);
  tlPaint();
  if (isAudio || isVideo) {
    const real = await tlProbe(item.path, isAudio);
    if (real > 0) {
      clip.duration = Math.round(real * 10) / 10;
      await tlSave(true);
      tlPaint();
    }
  }
  toast(`已加入 ${trackId}：${item.name}`);
}

async function tlFromBoard() {
  if (!state.current) return toast('先打开项目');
  const res = await api.appRun('timeline.build', {
    projectId: state.current.id,
    fps: (tl.data && tl.data.fps) || 24,
    size: (tl.data && tl.data.size) || '3840x2160',
  });
  tlLog(`▶ timeline.build → ${res.ok ? res.summary : res.error || res.summary}`);
  if (!res.ok) return toast('生成失败：' + (res.error || ''));
  tl.projectId = null;
  await tlEnsure();
  tlPaint();
  toast(res.summary);
}

function tlApplyInspector() {
  const clip = tlCurrentClip();
  if (!clip) return toast('先在轨道上点一个片段');
  const start = Number($('tlSelStart').value);
  const duration = Number($('tlSelDur').value);
  const volume = Number($('tlSelVol').value);
  if (Number.isFinite(start)) clip.start = Math.max(0, Math.round(start * 10) / 10);
  if (Number.isFinite(duration)) clip.duration = Math.max(0.2, Math.round(duration * 10) / 10);
  if (Number.isFinite(volume)) clip.volume = Math.min(2, Math.max(0, volume));
  if (clip.kind === 'text') clip.name = $('tlSelText').value.trim() || '字幕';
  tlSave(false);
  tlPaint();
  toast('已更新片段');
}

function tlDuplicateClip() {
  const clip = tlCurrentClip();
  if (!clip || !tl.selected) return toast('先选一个片段');
  const track = tlTrack(tl.selected.trackId);
  if (!track) return;
  const copy = { ...clip, start: Math.round((clip.start + clip.duration) * 10) / 10 };
  track.clips.splice(tl.selected.index + 1, 0, copy);
  tl.selected = { trackId: tl.selected.trackId, index: tl.selected.index + 1 };
  tlSave(true);
  tlPaint();
}

function tlDeleteClip() {
  const clip = tlCurrentClip();
  if (!clip || !tl.selected) return toast('先选一个片段');
  const track = tlTrack(tl.selected.trackId);
  if (!track) return;
  track.clips.splice(tl.selected.index, 1);
  tl.selected = null;
  tlSave(true);
  tlPaint();
  toast('片段已删除');
}

/* ── 转场：把后一个片段向左挪出重叠区，导出时用 xfade 合成 ── */
const TL_TRANSITIONS = { dissolve: '叠化', fadeblack: '黑场', wipeleft: '左擦', wiperight: '右擦' };

function tlSortedV1() {
  const track = tlTrack('V1');
  return track ? [...track.clips].sort((a, b) => a.start - b.start) : [];
}

function tlAddTransition() {
  if (!state.current || !tl.data) return toast('先打开项目');
  const track = tlTrack('V1');
  if (!track) return;
  if (!tl.selected || tl.selected.trackId !== 'V1') return toast('先选 V1 上的片段');
  const clip = track.clips[tl.selected.index];
  if (!clip) return;
  const sorted = tlSortedV1();
  const index = sorted.indexOf(clip);
  if (index <= 0) return toast('第一个镜头前面没有画面可衔接');
  const prev = sorted[index - 1];
  const type = $('tlTrans').value || 'dissolve';
  const room = clip.start - prev.start - 0.2;
  const duration = Math.round(Math.min(0.5, room) * 10) / 10;
  if (duration < 0.1) return toast('两个镜头贴太紧，先把后一个片段往右挪一点');
  clip.transition = { type, duration };
  for (let i = index; i < sorted.length; i++) {
    sorted[i].start = Math.max(0, Math.round((sorted[i].start - duration) * 10) / 10);
  }
  tlSave(true);
  tlPaint();
  toast(`已加${TL_TRANSITIONS[type] || type}转场 ${duration}s`);
}

function tlRemoveTransition() {
  if (!state.current || !tl.data) return toast('先打开项目');
  const track = tlTrack('V1');
  if (!track) return;
  if (!tl.selected || tl.selected.trackId !== 'V1') return toast('先选 V1 上的片段');
  const clip = track.clips[tl.selected.index];
  if (!clip || !clip.transition) return toast('这个片段没有转场');
  const duration = Number(clip.transition.duration) || 0;
  const sorted = tlSortedV1();
  const index = sorted.indexOf(clip);
  for (let i = index; i < sorted.length; i++) {
    sorted[i].start = Math.max(0, Math.round((sorted[i].start + duration) * 10) / 10);
  }
  delete clip.transition;
  tlSave(true);
  tlPaint();
  toast('转场已去掉');
}

/* ── 代理预览 ── */
async function tlEnsureProxies() {
  if (!state.current || !tl.data) return;
  const videos = [];
  for (const track of tl.data.tracks) {
    for (const clip of track.clips) {
      if (clip.kind === 'video' && clip.path && !clip.proxy) videos.push(clip);
    }
  }
  if (!videos.length) return;
  let done = 0;
  for (const clip of videos) {
    tlLog(`生成代理：${clip.name} …`);
    const res = await api.proxyEnsure(state.current.id, tlLocalPath(clip.path), 540);
    if (res && res.ok) {
      clip.proxy = res.path;
      done++;
      tlLog(`代理就绪：${clip.name}`);
    } else {
      tlLog(`代理失败：${clip.name} ${res && res.error ? res.error : ''}`);
    }
  }
  if (done) {
    await tlSave(true);
    tlPaint();
    toast(`代理就绪 ${done} 个`);
  }
}

async function tlToggleProxy() {
  if (!state.current || !tl.data) return toast('先打开项目');
  tl.proxy = !tl.proxy;
  tl.data.proxy = tl.proxy;
  await tlSave(true);
  tlPaint();
  if (tl.proxy) await tlEnsureProxies();
}

/* ── 字幕轨 ── */
function tlAddSubtitle() {
  if (!state.current || !tl.data) return toast('先打开项目');
  const track = tlTrack('S1');
  if (!track) return;
  const clip = {
    name: '新字幕',
    path: '',
    proxy: '',
    kind: 'text',
    start: Math.round(tl.playhead * 10) / 10,
    duration: 2,
    volume: 1,
  };
  track.clips.push(clip);
  tl.selected = { trackId: 'S1', index: track.clips.length - 1 };
  tlSave(true);
  tlPaint();
  $('tlSelText').focus();
  $('tlSelText').select();
}

function tlSrtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rest = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rest).padStart(3, '0')}`;
}

/** 把 S1 字幕写成 subs.srt，返回本机路径供导出烧录 */
async function tlWriteSrt() {
  const track = tlTrack('S1');
  const subs = (track ? track.clips : [])
    .filter((clip) => clip.name.trim())
    .sort((a, b) => a.start - b.start);
  if (!subs.length) return '';
  const body = subs
    .map((clip, index) => `${index + 1}\n${tlSrtTime(clip.start)} --> ${tlSrtTime(clip.start + clip.duration)}\n${clip.name.trim()}\n`)
    .join('\n');
  await api.writeText(state.current.id, 'subs.srt', body);
  const info = await api.getProject(state.current.id);
  return info && info.dir ? `${info.dir}\\subs.srt` : '';
}

/* ── 口型对齐：按音频能量生成逐帧关键帧（帧基与时间线 fps 一致） ── */
async function tlLoadLip() {
  const info = $('tlLipInfo');
  if (!info) return;
  const clip = tlCurrentClip();
  if (!clip || clip.kind !== 'audio' || !clip.path) {
    tl.lip = null;
    info.textContent = '选中配音后生成';
    return;
  }
  try {
    const raw = await api.readText(state.current.id, 'lipsync.json');
    const doc = raw ? JSON.parse(raw) : null;
    tl.lip = doc && Array.isArray(doc.frames) && doc.frames.length ? { doc, index: 0 } : null;
  } catch (err) {
    tl.lip = null;
  }
  info.textContent = tl.lip ? `${tl.lip.doc.frames.length} 帧 · ${tl.lip.doc.fps || 24}fps` : '未生成';
}

async function tlBuildLip() {
  const clip = tlCurrentClip();
  if (!state.current || !clip || clip.kind !== 'audio' || !clip.path) {
    return toast('先在 A1/A2/A3 上选一段配音');
  }
  tlLog('按音频能量生成口型关键帧…');
  const res = await api.lipBuild({
    id: state.current.id,
    file: tlLocalPath(clip.path),
    start: clip.start,
    fps: Number(tl.data.fps) || 24,
    maxSeconds: Math.max(1, Math.ceil(clip.duration)),
  });
  if (!res || !res.ok) return toast('生成失败：' + ((res && res.error) || ''));
  tl.lip = { doc: { fps: res.fps, frames: res.data }, index: 0 };
  tlLog(`口型关键帧 ${res.frames} 帧 @ ${res.fps}fps`);
  tlLipShow();
  toast(`口型关键帧已生成（${res.frames} 帧）`);
}

function tlLipShow() {
  if (!tl.lip) return;
  const frame = tl.lip.doc.frames[tl.lip.index];
  if (!frame) return;
  $('tlLipShape').value = frame.shape;
  $('tlLipInfo').textContent = `帧 ${frame.frame} · ${frame.time.toFixed(2)}s · ${frame.shape}`;
  const clip = tlCurrentClip();
  if (clip) tlSetPlayhead(clip.start + frame.time);
}

function tlLipStep(delta) {
  if (!tl.lip) return toast('先点「生成」');
  const frames = tl.lip.doc.frames;
  tl.lip.index = Math.min(frames.length - 1, Math.max(0, tl.lip.index + delta));
  tlLipShow();
}

async function tlLipApply() {
  if (!tl.lip) return toast('先点「生成」');
  const frame = tl.lip.doc.frames[tl.lip.index];
  if (!frame) return;
  frame.shape = $('tlLipShape').value;
  await api.writeText(state.current.id, 'lipsync.json', JSON.stringify(tl.lip.doc, null, 2));
  tlLog(`口型帧 ${frame.frame} 改为 ${frame.shape}`);
  toast('关键帧已保存');
}

async function tlExport() {
  if (!state.current || !tl.data) return toast('先打开项目');
  const v1 = (tlTrack('V1') ? tlTrack('V1').clips : []).filter((clip) => clip.path).sort((a, b) => a.start - b.start);
  if (!v1.length) return toast('V1 上没有可导出的素材');
  const items = v1.map((clip) => ({
    path: tlLocalPath(clip.path),
    kind: clip.kind === 'video' ? 'video' : 'image',
    duration: clip.duration,
    start: 0,
    at: clip.start,
    xfade: clip.transition ? { type: clip.transition.type, duration: clip.transition.duration } : undefined,
  }));
  const audios = [];
  for (const id of ['A1', 'A2', 'A3']) {
    const track = tlTrack(id);
    if (!track) continue;
    for (const clip of track.clips) {
      if (!clip.path) continue;
      audios.push({
        path: tlLocalPath(clip.path),
        volume: clip.volume == null ? 1 : clip.volume,
        start: clip.start,
        duration: clip.duration,
      });
    }
  }
  const size = $('tlSize').value || tl.data.size;
  const fps = Number(tl.data.fps) || 24;
  const subtitle = await tlWriteSrt();
  tlLog(
    `开始导出：${items.length} 段画面 / ${audios.length} 条音频${subtitle ? ' / 字幕已生成' : ''} · ${size} ${fps}fps`,
  );
  const res = await api.exportCanvas({
    id: state.current.id,
    items,
    size,
    fps,
    audios,
    subtitle: subtitle || undefined,
    fade: true,
  });
  if (res.ok) {
    tlLog('完成：' + res.path);
    toast('成片已导出');
    api.assetsReveal(res.path);
  } else {
    tlLog('失败：' + res.error);
    toast('导出失败：' + res.error);
  }
}

/** 导出剪映草稿：工程里所有轨道写成 draft_content.json，可直接拖进剪映草稿目录 */
async function tlExportDraft() {
  if (!state.current || !tl.data) return toast('先打开项目');
  const [w, h] = String($('tlSize').value || tl.data.size || '1920x1080')
    .split('x')
    .map((n) => parseInt(n, 10) || 0);
  const videos = tlSortedV1()
    .filter((clip) => clip.path)
    .map((clip) => ({
      path: tlLocalPath(clip.path),
      kind: clip.kind === 'video' ? 'video' : 'image',
      start: clip.start,
      duration: clip.duration,
      name: clip.name,
    }));
  const audios = [];
  for (const id of ['A1', 'A2', 'A3']) {
    const track = tlTrack(id);
    if (!track) continue;
    for (const clip of track.clips) {
      if (!clip.path) continue;
      audios.push({
        path: tlLocalPath(clip.path),
        start: clip.start,
        duration: clip.duration,
        volume: clip.volume == null ? 1 : clip.volume,
        name: clip.name,
      });
    }
  }
  const texts = (tlTrack('S1') ? tlTrack('S1').clips : [])
    .filter((clip) => clip.name.trim())
    .map((clip) => ({ text: clip.name.trim(), start: clip.start, duration: clip.duration }));
  if (!videos.length && !audios.length && !texts.length) return toast('时间线是空的');
  const res = await api.draftJianying({
    id: state.current.id,
    name: state.current.name,
    width: w || 1920,
    height: h || 1080,
    fps: Number(tl.data.fps) || 24,
    videos,
    audios,
    texts,
  });
  if (res && res.ok) {
    tlLog(`剪映草稿已生成（${res.tracks} 条轨道）：${res.path}`);
    toast('剪映草稿已导出');
    api.open('path', res.path);
  } else {
    tlLog('草稿导出失败：' + (res && res.error ? res.error : '未知错误'));
    toast('草稿导出失败');
  }
}

async function renderTimeline() {
  await tlEnsure();
  tlPaint();
}

/* ── 事件 ── */
$('tlAddMedia').onclick = tlAddMedia;
$('tlAddSub').onclick = tlAddSubtitle;
$('tlProxy').onclick = tlToggleProxy;
$('tlTransAdd').onclick = tlAddTransition;
$('tlTransDel').onclick = tlRemoveTransition;
$('tlDraft').onclick = tlExportDraft;
$('tlLipBuild').onclick = tlBuildLip;
$('tlLipPrev').onclick = () => tlLipStep(-1);
$('tlLipNext').onclick = () => tlLipStep(1);
$('tlLipApply').onclick = tlLipApply;
$('tlFromBoard').onclick = tlFromBoard;
$('tlSave').onclick = () => {
  tlSave(true);
  toast('时间线已保存');
};
$('tlExport').onclick = tlExport;
$('tlPlay').onclick = tlPlayToggle;
$('tlStop').onclick = () => {
  tlStop();
  tlSetPlayhead(0);
};
$('tlSelApply').onclick = tlApplyInspector;
$('tlSelDup').onclick = tlDuplicateClip;
$('tlSelDel').onclick = tlDeleteClip;
$('tlZoomIn').onclick = () => {
  tl.zoom = Math.min(120, tl.zoom + 12);
  tlPaint();
};
$('tlZoomOut').onclick = () => {
  tl.zoom = Math.max(10, tl.zoom - 12);
  tlPaint();
};
$('tlSize').onchange = () => {
  if (!tl.data) return;
  tl.data.size = $('tlSize').value;
  tlSave(true);
  tlPaint();
};
$('tlRuler').addEventListener('mousedown', (event) => {
  const rect = $('tlRuler').getBoundingClientRect();
  tlSetPlayhead((event.clientX - rect.left) / tl.zoom);
});
document.addEventListener('keydown', (event) => {
  if (!$('page-timeline').classList.contains('active')) return;
  const tag = (event.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (tlCurrentClip()) {
      event.preventDefault();
      tlDeleteClip();
    }
  }
  if (event.key === ' ') {
    event.preventDefault();
    tlPlayToggle();
  }
});
window.__qfPerf && window.__qfPerf.mark('end:timeline');
