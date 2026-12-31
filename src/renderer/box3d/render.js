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
  // 新 renderer 的 buffer 还是默认尺寸，必须让下一帧重新量一次视口
  S.lastW = 0;
  S.lastH = 0;
  S.lastDpr = 0;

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
  // 尺寸与像素比未变时不重复 setSize：setSize 会触发 buffer 尺寸校验与投影矩阵重算，
  // 而拖拽/阻尼期间每帧都走这里，绝大多数帧的尺寸其实没变。
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cw > 2 && ch > 2) {
    if (cw !== S.lastW || ch !== S.lastH || dpr !== S.lastDpr) {
      S.renderer.setPixelRatio(dpr);
      S.renderer.setSize(cw, ch, false);
      S.camera.aspect = cw / ch;
      S.camera.updateProjectionMatrix();
      S.lastW = cw;
      S.lastH = ch;
      S.lastDpr = dpr;
    }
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

/**
 * 单机位出图：用临时相机把同一场景渲到离屏 RenderTarget，返回 PNG dataURL。
 * 与 renderNow 的区别：不依赖视口布局尺寸（视口隐藏也能出图），并按机位参数覆盖 FOV 与仰俯角。
 * 相机约定与 cameras.js 的视锥一致：36mm 画幅，垂直半角 12/focal。
 */
export function renderCameraShot(spec) {
  if (!S.open || S.dead || !S.renderer || !S.scene || !S.camera) {
    return { ok: false, error: '3D-BOX 未打开（先 op=open）' };
  }
  const p = spec || {};
  const width = Math.max(160, Math.min(2048, Math.round(Number(p.width) || 1280)));
  const height = Math.max(90, Math.min(2048, Math.round(Number(p.height) || Math.round((width * 9) / 16))));
  const focal = Math.max(8, Math.min(400, Number(p.focal) || 35));
  const pitch = Number.isFinite(Number(p.pitch)) ? Number(p.pitch) : S.pitch;
  const yaw = Number.isFinite(Number(p.yaw)) ? Number(p.yaw) : S.yaw;
  const dist = Math.max(0.4, Math.min(12, Number(p.dist) || S.dist));
  const fov = (2 * Math.atan(12 / focal) * 180) / Math.PI;

  // 辅助线（包围盒虚线、视锥）不属于画面内容，出图时隐藏
  const hidden = [];
  S.scene.traverse((obj) => {
    if ((obj.name === 'box' || obj.name === 'frustum') && obj.visible) {
      obj.visible = false;
      hidden.push(obj);
    }
  });

  const rt = new THREE.WebGLRenderTarget(width, height, { depthBuffer: true, stencilBuffer: false });
  const prevRatio = S.renderer.getPixelRatio();
  try {
    const shotCam = S.camera.clone();
    const rp = (pitch * Math.PI) / 180;
    const ry = (yaw * Math.PI) / 180;
    shotCam.fov = fov;
    shotCam.aspect = width / height;
    shotCam.position.set(
      S.target.x + dist * Math.cos(rp) * Math.sin(ry),
      S.target.y + dist * Math.sin(rp),
      S.target.z + dist * Math.cos(rp) * Math.cos(ry),
    );
    shotCam.lookAt(S.target);
    shotCam.updateProjectionMatrix();

    S.renderer.setPixelRatio(1);
    S.renderer.setRenderTarget(rt);
    S.renderer.render(S.scene, shotCam);

    const pixels = new Uint8Array(width * height * 4);
    S.renderer.readRenderTargetPixels(rt, 0, 0, width, height, pixels);

    // WebGL 像素原点在左下，需要垂直翻转后再写进 2D 画布
    const flat = document.createElement('canvas');
    flat.width = width;
    flat.height = height;
    const ctx = flat.getContext('2d');
    const image = ctx.createImageData(width, height);
    const rowBytes = width * 4;
    for (let y = 0; y < height; y += 1) {
      const from = (height - 1 - y) * rowBytes;
      image.data.set(pixels.subarray(from, from + rowBytes), y * rowBytes);
    }
    // 离屏结果带预乘 alpha，出图必须是实心画面
    for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
    ctx.putImageData(image, 0, 0);

    return {
      ok: true,
      width,
      height,
      focal,
      fov: Number(fov.toFixed(2)),
      pitch,
      yaw: Number(yaw.toFixed(2)),
      dist: Number(dist.toFixed(3)),
      dataUrl: flat.toDataURL('image/png'),
    };
  } catch (err) {
    return { ok: false, error: '离屏出图失败：' + (err && err.message ? err.message : String(err)) };
  } finally {
    try {
      S.renderer.setRenderTarget(null);
      S.renderer.setPixelRatio(prevRatio);
    } catch {
      /* 上下文可能已丢失 */
    }
    rt.dispose();
    hidden.forEach((obj) => {
      obj.visible = true;
    });
    // 视口尺寸可能被出图改过，恢复一帧
    renderNow();
  }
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
