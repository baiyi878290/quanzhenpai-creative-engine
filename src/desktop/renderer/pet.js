// 桌面精灵渲染层：素材帧播放 + 拖动 + 单击打招呼 + 双击开主窗 + 右键菜单
const sprite = document.getElementById('sprite');
const stage = document.getElementById('stage');
const fx = document.getElementById('fx');
const canvas = document.getElementById('anim');
const ctx = canvas.getContext('2d');
const api = window.studio && window.studio.pet;

// ── 素材帧（scripts/video2pet.mjs 生成的透明 webp 帧条 + meta.json）──
const assetCache = new Map();
let runner = null;      // 当前播放会话：{ raf, asset, variant, elapsed, paused, step }
let lastPick = new Map(); // 状态 → 上次用的变体，避免连续两次同段

/** 载入某状态的全部变体；没有素材时返回 null，调用方回落到程序化动作 */
async function loadState(state) {
  if (assetCache.has(state)) return assetCache.get(state);
  let asset = null;
  try {
    const res = await fetch(`./assets/pet/anim/${state}/meta.json`);
    if (res.ok) {
      const meta = await res.json();
      const imgSize = meta.canvas || 256;
      const variants = [];
      for (const variant of meta.variants || []) {
        const images = [];
        for (const strip of variant.strips || []) {
          const img = new Image();
          img.src = `./assets/pet/anim/${state}/${strip.file}`;
          await img.decode();
          images.push({ img, start: strip.start, count: strip.count });
        }
        if (images.length) variants.push({ ...variant, images, imgSize });
      }
      if (variants.length) asset = { canvas: imgSize, variants };
    }
  } catch {
    asset = null;
  }
  assetCache.set(state, asset);
  return asset;
}

function pickVariant(state, asset) {
  if (asset.variants.length === 1) return asset.variants[0];
  const previous = lastPick.get(state);
  const pool = asset.variants.filter((v) => v.id !== previous);
  const chosen = pool[Math.floor(Math.random() * pool.length)] || asset.variants[0];
  lastPick.set(state, chosen.id);
  return chosen;
}

function frameImage(variant, index) {
  for (let i = variant.images.length - 1; i >= 0; i -= 1) {
    const strip = variant.images[i];
    if (index >= strip.start) return { img: strip.img, offset: index - strip.start };
  }
  return null;
}

/** 画第 index 帧；fade > 0 时把末几帧与首帧做交叉淡化，消除循环接缝 */
function drawFrame(variant, index) {
  const size = variant.imgSize || 256;
  const target = frameImage(variant, index);
  if (!target) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.globalAlpha = 1;
  ctx.drawImage(target.img, target.offset * size, 0, size, size, 0, 0, canvas.width, canvas.height);
  const fade = variant.fade || 0;
  if (fade > 0 && index >= variant.frames - fade) {
    const head = frameImage(variant, 0);
    if (head) {
      const t = (index - (variant.frames - fade)) / fade;
      ctx.globalAlpha = Math.min(1, (t + 1) / (fade + 1)) * 0.6;
      ctx.drawImage(head.img, head.offset * size, 0, size, size, 0, 0, canvas.width, canvas.height);
      ctx.globalAlpha = 1;
    }
  }
}

function stopRunner() {
  if (runner && runner.raf) cancelAnimationFrame(runner.raf);
  runner = null;
}

/** 帧层淡出、立绘淡入，避免真动画与静图之间硬切 */
let hideTimer = null;
function showClipLayer(show) {
  clearTimeout(hideTimer);
  if (show) {
    canvas.hidden = false;
    requestAnimationFrame(() => {
      canvas.style.opacity = '1';
      sprite.style.opacity = '0';
    });
    return;
  }
  canvas.style.opacity = '0';
  sprite.style.opacity = '1';
  hideTimer = setTimeout(() => { canvas.hidden = true; }, 140);
}

/** 播放一次该状态的素材；返回 false 表示没有素材（调用方走 CSS 动画） */
async function playClip(state) {
  const asset = await loadState(state);
  if (!asset || currentState !== state) return false;
  if (runner) stopRunner();
  const tail = (STATES[state] && STATES[state].tail) || 0;
  const variant = pickVariant(state, asset);
  const step = 1000 / (variant.fps || 24);
  showClipLayer(true);
  runner = { asset, variant, elapsed: 0, paused: pausedFlag, step, last: performance.now(), raf: 0 };
  drawFrame(variant, 0);
  const tick = (now) => {
    if (!runner) return;
    if (runner.paused) {
      runner.last = now;
      runner.raf = requestAnimationFrame(tick);
      return;
    }
    runner.elapsed += now - runner.last;
    runner.last = now;
    const index = Math.floor(runner.elapsed / step);
    if (index >= variant.frames) {
      stopRunner();
      // 播完后留尾，让最后一帧被看清，再统一回待机
      holdTimer = setTimeout(finishState, tail);
      return;
    }
    drawFrame(variant, index);
    runner.raf = requestAnimationFrame(tick);
  };
  runner.raf = requestAnimationFrame(tick);
  return true;
}

let pausedFlag = false;
function setPaused(paused) {
  pausedFlag = paused;
  if (runner) {
    runner.paused = paused;
    runner.last = performance.now();
  }
}

const BODY = document.body;
const SIZE_ASSET = { 64: 128, 128: 256, 256: 512, 512: 1024 };

/**
 * 状态定义：clip 状态优先播素材帧，时长由 meta 推导；css 兜底时长写在 hold。
 * tail 为动作结束后的收尾留白，避免最后一帧一闪而过。
 */
const STATES = {
  idle: { mode: 'css', symbols: [] },
  think: { mode: 'clip', hold: 4200, tail: 140, symbols: [{ glyph: '💭', pos: [78, 6] }, { glyph: '…', pos: [88, 18], delay: 400 }] },
  work: { mode: 'clip', hold: 4200, tail: 140, symbols: [{ glyph: '⌨️', pos: [80, 8] }, { glyph: '⚡', pos: [16, 12], delay: 500 }] },
  happy: { mode: 'clip', hold: 3540, tail: 140, symbols: [{ glyph: '💛', pos: [22, 8], float: true }, { glyph: '✨', pos: [76, 16], float: true, delay: 300 }] },
  angry: { mode: 'clip', hold: 2500, tail: 140, symbols: [{ glyph: '💢', pos: [80, 6] }] },
  sad: { mode: 'clip', hold: 4180, tail: 140, symbols: [{ glyph: '💧', pos: [26, 34], fall: true }, { glyph: '💧', pos: [70, 36], fall: true, delay: 450 }] },
  joy: { mode: 'clip', hold: 4180, tail: 140, symbols: [{ glyph: '🎵', pos: [20, 10], float: true }, { glyph: '🎶', pos: [78, 14], float: true, delay: 350 }] },
  celebrate: { mode: 'clip', hold: 2180, tail: 160, burst: true, symbols: [{ glyph: '🎉', pos: [50, 20], burst: true }, { glyph: '🎊', pos: [70, 30], burst: true, delay: 120 }] },
  greet: { mode: 'clip', hold: 4180, tail: 140, symbols: [{ glyph: '👋', pos: [82, 24], float: true }] },
};

// 状态切换时额外叠加的一次性元素数量（庆祝撒花）
const BURST_COUNT = 10;

let currentState = 'idle';
let holdTimer = null;
let randomTimer = null;
let size = 256;
let dragging = false;
let dragMoved = false;
let pressOrigin = null;
let dragArmed = false;
let clickTimer = null;
/** 主进程下发的配置缓存：渲染层只用 pauseWhenHidden，其余行为由主进程决定 */
let petConfig = { pauseWhenHidden: true, contextMenu: true, size: 0 };

function applySize(next) {
  if (!next || !SIZE_ASSET[next]) return;
  size = next;
  sprite.src = `./assets/pet/quanquan-pet-idle-${SIZE_ASSET[next]}.png`;
  // 符号尺寸随窗口等比缩放，64px 时也不至于糊成一团
  document.documentElement.style.setProperty('--sym', `${Math.max(9, Math.round(next / 7))}px`);
}

function clearNodes() {
  for (const node of Array.from(fx.children)) node.remove();
}

function clearTimers() {
  clearTimeout(holdTimer);
  holdTimer = null;
}

function spawnSymbol(spec) {
  const node = document.createElement('div');
  node.className = `sym ${spec.bubble ? 'bubble' : ''}`;
  node.textContent = spec.glyph;
  node.style.left = `${spec.pos[0]}%`;
  node.style.top = `${spec.pos[1]}%`;
  if (spec.delay) node.style.animationDelay = `${spec.delay}ms`;
  if (spec.float) node.classList.add('float');
  if (spec.fall) node.classList.add('fall');
  if (spec.burst) node.classList.add('burst');
  fx.appendChild(node);
  requestAnimationFrame(() => node.classList.add('on'));
  const life = spec.burst ? 1600 : spec.float || spec.fall ? 1800 : 0;
  if (life) setTimeout(() => node.remove(), life);
  return node;
}

function spawnBurst() {
  const glyphs = ['🎉', '🎊', '✨', '⭐', '💫'];
  for (let i = 0; i < BURST_COUNT; i += 1) {
    const node = document.createElement('div');
    node.className = 'sym burst on';
    node.textContent = glyphs[i % glyphs.length];
    const dx = (Math.random() * 2 - 1) * 42;
    const dy = -Math.random() * 46 - 6;
    node.style.setProperty('--dx', `${dx}%`);
    node.style.setProperty('--dy', `${dy}%`);
    node.style.setProperty('--rot', `${(Math.random() * 2 - 1) * 90}deg`);
    node.style.left = '50%';
    node.style.top = '58%';
    node.style.animationDelay = `${i * 70}ms`;
    fx.appendChild(node);
    setTimeout(() => node.remove(), 2200);
  }
}

/** 动作播完（或 CSS 兜底计时到）后统一回待机，只有这一个出口 */
function finishState() {
  clearTimers();
  setState('idle');
}

/** 切换状态：先清旧状态类并强制回流，再套新类，程序化动画必然从头播放 */
async function setState(name) {
  if (!STATES[name]) return;
  currentState = name;
  clearTimers();
  clearNodes();
  stopRunner();
  for (const key of Object.keys(STATES)) BODY.classList.remove(`st-${key}`);
  void BODY.offsetWidth; // 强制回流，动画从头播放
  BODY.classList.add(`st-${name}`);
  const def = STATES[name];
  for (const spec of def.symbols) spawnSymbol(spec);
  if (def.burst) spawnBurst();

  if (name === 'idle') {
    showClipLayer(false);
    scheduleRandom();
    return;
  }
  const played = def.mode === 'clip' ? await playClip(name) : false;
  if (!played) {
    // 素材缺失时回落到程序化动作，用配置时长兜底
    showClipLayer(false);
    holdTimer = setTimeout(finishState, def.hold || 3000);
  }
}

/** 待机时低频随机播一个状态（45–90s），避免持续占用 CPU */
function scheduleRandom() {
  clearTimeout(randomTimer);
  randomTimer = setTimeout(() => {
    if (currentState !== 'idle' || BODY.classList.contains('paused')) return scheduleRandom();
    const pool = ['think', 'work', 'happy', 'joy', 'greet', 'sad', 'angry'];
    setState(pool[Math.floor(Math.random() * pool.length)]);
  }, 45000 + Math.random() * 45000);
}

if (api) {
  void api.state().then((state) => applySize(state && state.size));
  api.onSize(applySize);
  api.onAction((name) => setState(name));
  if (api.onPause) api.onPause(() => setPaused(true));
  if (api.onResume) api.onResume(() => setPaused(false));
  if (api.onSay) api.onSay((text) => say(text));
  // 配置以主进程 settings.json 为唯一来源：渲染层只读缓存，不自行决定行为
  const useConfig = (config) => {
    if (!config || typeof config !== 'object') return;
    petConfig = { ...petConfig, ...config };
    if (config.size) applySize(config.size);
  };
  if (api.onConfig) api.onConfig(useConfig);
  if (api.config) void api.config().then(useConfig);
}

// ── 问候气泡：静态立绘上方短暂显示一行动作说明 ──
let bubbleTimer = null;
function say(text) {
  const bubble = document.getElementById('bubble');
  if (!bubble || !text || size < 128) return; // 64px 窗口放不下气泡，直接不显示
  bubble.textContent = text;
  bubble.hidden = false;
  requestAnimationFrame(() => bubble.classList.add('on'));
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => {
    bubble.classList.remove('on');
    bubbleTimer = setTimeout(() => { bubble.hidden = true; }, 220);
  }, 2600);
}

// ── 交互 ──
sprite.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  dragging = true;
  dragMoved = false;
  dragArmed = false;
  pressOrigin = { x: event.screenX, y: event.screenY };
});

window.addEventListener('mousemove', (event) => {
  if (!dragging) return;
  const dx = event.screenX - (pressOrigin ? pressOrigin.x : event.screenX);
  const dy = event.screenY - (pressOrigin ? pressOrigin.y : event.screenY);
  if (!dragArmed && Math.abs(dx) + Math.abs(dy) > 3) {
    // 超过 3px 才算拖动，避免单击时窗口被挪 1px
    dragArmed = true;
    dragMoved = true;
    sprite.classList.add('dragging');
    api?.dragStart();
  }
});

window.addEventListener('mouseup', () => {
  if (!dragging) return;
  dragging = false;
  sprite.classList.remove('dragging');
  if (dragArmed) {
    api?.dragEnd();
    dragArmed = false;
    return;
  }
  // 没有拖动位移视为单击；延迟 220ms 判定，给双击留出窗口
  if (clickTimer) clearTimeout(clickTimer);
  clickTimer = setTimeout(() => {
    clickTimer = null;
    if (dragMoved) return;
    // 单击行为（打招呼 / 打开助手 / 无动作）由主进程按配置分发
    if (api?.click) api.click('single');
    else setState('greet');
  }, 220);
});

window.addEventListener('blur', () => {
  if (!dragging) return;
  dragging = false;
  sprite.classList.remove('dragging');
  if (dragArmed) api?.dragEnd();
  dragArmed = false;
});

sprite.addEventListener('dblclick', () => {
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
  }
  if (api?.click) api.click('double');
  else api?.openMain();
});

window.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  api?.menu();
});

// 窗口不可见时暂停动画（可在设置里关闭），重新可见时回到待机
document.addEventListener('visibilitychange', () => {
  const paused = petConfig.pauseWhenHidden !== false && document.hidden;
  BODY.classList.toggle('paused', paused);
  setPaused(paused);
  if (!paused && currentState !== 'idle') setState('idle');
});

applySize(256);
setState('idle');

// 自动化验证入口：与菜单/单击触发走同一状态机
window.__petDebug = {
  setState,
  getState: () => currentState,
  getFrame: () => (runner ? Math.floor(runner.elapsed / runner.step) : -1),
  pause: () => setPaused(true),
  resume: () => setPaused(false),
  getTiming: () => (runner
    ? {
      fps: runner.variant.fps,
      frames: runner.variant.frames,
      durationMs: runner.variant.durationMs,
      fade: runner.variant.fade || 0,
      paused: runner.paused,
    }
    : null),
  getAssetStates: async (names) => {
    const out = {};
    for (const name of names) {
      const asset = await loadState(name);
      out[name] = asset ? asset.variants.map((v) => ({ id: v.id, frames: v.frames, durationMs: v.durationMs })) : null;
    }
    return out;
  },
};
