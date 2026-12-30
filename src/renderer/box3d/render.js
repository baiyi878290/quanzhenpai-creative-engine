import * as THREE from 'three';
import S from './state.js';
import { syncCards, paintDataset } from './scene.js';
import { updateFrustum } from './cameras.js';

const DAMP = 0.24;
const SNAP = 0.0005;

function boxLines() {
  const x = 0.55;
  const y = 0.55;
  const z0 = -0.08;
  const z1 = 0.34;
  const corners = [
    [-x, -y, z0], [x, -y, z0], [x, y, z0], [-x, y, z0],
    [-x, -y, z1], [x, -y, z1], [x, y, z1], [-x, y, z1],
  ];
  const edges = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  const points = [];
  edges.forEach(([a, b]) => {
    points.push(new THREE.Vector3(...corners[a]), new THREE.Vector3(...corners[b]));
  });
  return new THREE.BufferGeometry().setFromPoints(points);
}

/** 建渲染器与场景；重复打开时先释放上一份，避免 WebGL 上下文泄漏 */
export function createRenderer(canvas) {
  S.canvas = canvas;
  S.dead = false;
  S.frames = 0;
  S.firstFrame = false;
  S.dirty = true;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
  renderer.setClearColor(0x07080a, 1);
  S.renderer = renderer;

  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1.6));
  const key = new THREE.DirectionalLight(0xffffff, 1.1);
  key.position.set(1.2, 1.8, 1.6);
  scene.add(key);
  const box = new THREE.LineSegments(boxLines(), new THREE.LineBasicMaterial({ color: 0x30343c }));
  box.name = 'box';
  scene.add(box);
  S.scene = scene;

  S.camera = new THREE.PerspectiveCamera(42, 1, 0.02, 60);
  S.frustum = new THREE.LineSegments(
    new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({ color: 0xedba54 }),
  );
  S.frustum.name = 'frustum';
  scene.add(S.frustum);
  return renderer;
}

function applyCamera() {
  const p = (S.pitch * Math.PI) / 180;
  const y = (S.yaw * Math.PI) / 180;
  S.camera.position.set(
    S.target.x + S.dist * Math.cos(p) * Math.sin(y),
    S.target.y + S.dist * Math.sin(p),
    S.target.z + S.dist * Math.cos(p) * Math.cos(y),
  );
  S.camera.lookAt(S.target);
}

/** 阻尼收敛：返回是否还在动（还在动就继续出帧） */
function damp() {
  let moving = false;
  const step = (cur, goal) => {
    const delta = goal - cur;
    if (Math.abs(delta) < SNAP) return goal;
    moving = true;
    return cur + delta * DAMP;
  };
  S.yaw = step(S.yaw, S.yawT);
  S.pitch = step(S.pitch, S.pitchT);
  S.dist = step(S.dist, S.distT);
  if (S.target.distanceTo(S.targetT) > SNAP) {
    S.target.lerp(S.targetT, DAMP);
    moving = true;
  } else {
    S.target.copy(S.targetT);
  }
  return moving;
}

export function renderNow() {
  if (!S.open || S.dead || !S.renderer) return;
  const canvas = S.canvas;
  // 视口祖先被隐藏时 clientWidth 为 0：此时按 1×1 出帧会把画布属性尺寸写坏，之后
  // 即使重新可见也读不到正确像素。所以量不到布局尺寸就沿用上一次的尺寸。
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  if (cw > 2 && ch > 2) {
    S.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    S.renderer.setSize(cw, ch, false);
    S.camera.aspect = cw / ch;
    S.camera.updateProjectionMatrix();
  }
  damp();
  applyCamera();
  syncCards();
  updateFrustum();
  S.renderer.render(S.scene, S.camera);
  S.frames += 1;
  S.firstFrame = true;
  S.dirty = false;
  paintDataset();
}

export function invalidate() {
  S.dirty = true;
  if (S.open && !S.dead) renderNow();
}

/** 绝对定位指令（AI 的 orbit/zoom/pan/focus）要给出确定结果，先收敛再出帧 */
export function snapView() {
  S.yaw = S.yawT;
  S.pitch = S.pitchT;
  S.dist = S.distT;
  S.target.copy(S.targetT);
}

export function startLoop() {
  const loop = () => {
    if (!S.open || S.dead) return;
    const moving = damp();
    if (S.dirty || moving) renderNow();
    S.raf = requestAnimationFrame(loop);
  };
  stopLoop();
  S.raf = requestAnimationFrame(loop);
}

export function stopLoop() {
  if (S.raf) cancelAnimationFrame(S.raf);
  S.raf = 0;
}

export function disposeRenderer() {
  stopLoop();
  S.dead = true;
  S.open = false;
  try {
    S.renderer.dispose();
  } catch {
    /* 上下文可能已丢失 */
  }
  S.renderer = null;
  S.scene = null;
  S.camera = null;
  S.cards = [];
}
