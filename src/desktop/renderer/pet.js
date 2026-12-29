// 桌面精灵渲染层：状态动画 + 拖动 + 单击打招呼 + 双击开主窗 + 右键菜单
const sprite = document.getElementById('sprite');
const stage = document.getElementById('stage');
const fx = document.getElementById('fx');
const canvas = document.getElementById('anim');
const ctx = canvas.getContext('2d');
const api = window.studio && window.studio.pet;

// ── AI 动作帧（视频生成后经 video2pet.py 处理成 strip.webp + meta.json）──
const frameCache = new Map();
let framePlayer = null;

function stopFrames() {
  if (framePlayer && framePlayer.raf) cancelAnimationFrame(framePlayer.raf);
  framePlayer = null;
  canvas.hidden = true;
  sprite.style.visibility = 'visible';
}

/** 读取某状态的帧条；没有素材时返回 null，回落到程序化动作 */
async function loadFrames(state) {
  if (frameCache.has(state)) return frameCache.get(state);
  let asset = null;
  try {
    const res = await fetch(`./assets/pet/anim/${state}/meta.json`);
    if (res.ok) {
      const meta = await res.json();
      const strip = new Image();
      strip.src = `./assets/pet/anim/${state}/${meta.strip || 'strip.webp'}`;
      await strip.decode();
      asset = { strip, fps: meta.fps || 24, frames: meta.frames, canvas: meta.canvas || strip.height };
    }
  } catch {
    asset = null;
  }
  frameCache.set(state, asset);
  return asset;
}

/** 以 24fps 以上逐帧播放一次（loop 次数由状态定义），播放结束回待机 */
async function playFrames(state, loops) {
  const asset = await loadFrames(state);
  if (!asset || currentState !== state) return false;
  stopFrames();
  canvas.hidden = false;
  sprite.style.visibility = 'hidden';
  const step = 1000 / asset.fps;
  const total = asset.frames * loops;
  const start = performance.now();
  const draw = (frameIndex) => {
    const fw = asset.canvas;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(asset.strip, frameIndex * fw, 0, fw, fw, 0, 0, canvas.width, canvas.height);
  };
  const tick = (now) => {
    const index = Math.floor((now - start) / step);
    if (index >= total) {
      stopFrames();
      setState('idle');
      return;
    }
    draw(Math.min(index % asset.frames, asset.frames - 1));
    framePlayer = { raf: requestAnimationFrame(tick) };
  };
  draw(0);
  framePlayer = { raf: requestAnimationFrame(tick) };
  return true;
}

const BODY = document.body;
const SIZE_ASSET = { 64: 128, 128: 256, 256: 512, 512: 1024 };

/** 状态定义：动作时长（0 表示循环直到切换）、符号与浮层 */
const STATES = {
  idle: { hold: 0, symbols: [] },
  think: { hold: 4200, symbols: [{ glyph: '💭', pos: [78, 6] }, { glyph: '…', pos: [88, 18], delay: 400 }] },
  work: { hold: 5200, symbols: [{ glyph: '⌨️', pos: [80, 8] }, { glyph: '⚡', pos: [16, 12], delay: 500 }] },
  happy: { hold: 3600, symbols: [{ glyph: '💛', pos: [22, 8], float: true }, { glyph: '✨', pos: [76, 16], float: true, delay: 300 }] },
  angry: { hold: 3000, symbols: [{ glyph: '💢', pos: [80, 6] }] },
  sad: { hold: 4200, symbols: [{ glyph: '💧', pos: [26, 34], fall: true }, { glyph: '💧', pos: [70, 36], fall: true, delay: 450 }] },
  joy: { hold: 4000, symbols: [{ glyph: '🎵', pos: [20, 10], float: true }, { glyph: '🎶', pos: [78, 14], float: true, delay: 350 }] },
  celebrate: { hold: 2800, symbols: [{ glyph: '🎉', pos: [50, 20], burst: true }, { glyph: '🎊', pos: [70, 30], burst: true, delay: 120 }] },
  greet: { hold: 2600, symbols: [{ glyph: '👋', pos: [82, 24], float: true }] },
};

// 状态切换时额外叠加的一次性元素数量（庆祝撒花）
const BURST_COUNT = 10;

let currentState = 'idle';
let holdTimer = null;
let randomTimer = null;
let size = 256;
let dragging = false;
let dragMoved = false;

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

function clearFx() {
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

/** 切换状态：先清掉旧状态类并强制回流，再套新类，动画必然从头播放，不会从中途帧硬接 */
function setState(name) {
  if (!STATES[name]) return;
  currentState = name;
  clearFx();
  clearNodes();
  stopFrames();
  for (const key of Object.keys(STATES)) BODY.classList.remove(`st-${key}`);
  void BODY.offsetWidth; // 强制回流，动画从头播放
  BODY.classList.add(`st-${name}`);
  for (const spec of STATES[name].symbols) spawnSymbol(spec);
  if (name === 'celebrate') spawnBurst();

  // 有 AI 生成的动作帧时优先播放帧动画，没有则沿用程序化 transform
  void playFrames(name, STATES[name].loops || 1);

  const hold = STATES[name].hold;
  if (hold) {
    holdTimer = setTimeout(() => {
      // 播完回落到待机，之后再进入下一次随机情绪
      setState('idle');
      scheduleRandom();
    }, hold);
  } else {
    scheduleRandom();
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
}

// ── 交互 ──
sprite.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  dragging = true;
  dragMoved = false;
  sprite.classList.add('dragging');
  api?.dragStart();
});

window.addEventListener('mousemove', (event) => {
  if (dragging && (Math.abs(event.movementX) > 1 || Math.abs(event.movementY) > 1)) dragMoved = true;
});

window.addEventListener('mouseup', () => {
  if (!dragging) return;
  dragging = false;
  sprite.classList.remove('dragging');
  api?.dragEnd();
  // 没有拖动位移视为单击 → 打招呼
  if (!dragMoved) setState('greet');
});

window.addEventListener('blur', () => {
  if (!dragging) return;
  dragging = false;
  sprite.classList.remove('dragging');
  api?.dragEnd();
});

sprite.addEventListener('dblclick', () => api?.openMain());

window.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  api?.menu();
});

// 窗口不可见时暂停动画，重新可见时回到待机
document.addEventListener('visibilitychange', () => {
  const paused = document.hidden;
  BODY.classList.toggle('paused', paused);
  if (!paused && currentState !== 'idle') setState('idle');
});

applySize(256);
setState('idle');

// 自动化验证入口：与菜单/单击触发走同一状态机
window.__petDebug = { setState, getState: () => currentState };
