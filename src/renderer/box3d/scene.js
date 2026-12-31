import * as THREE from 'three';
import S from './state.js';

const CARD_TYPE_COLOR = {
  text: '#8ab4f8',
  image: '#7ddba6',
  video: '#e2bf76',
  audio: '#c9a94e',
  director: '#f0a29c',
  note: '#9a9a9a',
};

const imageCache = new Map();
const videoCache = new Map();
const labelCache = new Map();

/** 尺寸兜底：外来的 sizeOf 可能给 0（画布隐藏时量不到），0 尺寸的卡片等于不可见 */
function safeSize(size) {
  const w = Number(size && size.w);
  const h = Number(size && size.h);
  return { w: w > 0 ? w : 260, h: h > 0 ? h : 160 };
}

function labelTexture(node, size) {
  const key = [node.id, node.type, node.title, size.w, size.h].join('|');
  if (labelCache.has(key)) return labelCache.get(key);
  const ratio = Math.max(0.45, Math.min(2.4, size.w / Math.max(1, size.h)));
  const W = 512;
  const H = Math.round(W / ratio);
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = Math.max(96, Math.min(1024, H));
  const ctx = cv.getContext('2d');
  const accent = CARD_TYPE_COLOR[node.type] || '#9aa0aa';
  ctx.fillStyle = '#141418';
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, cv.width - 6, cv.height - 6);
  ctx.globalAlpha = 1;
  ctx.fillStyle = accent;
  ctx.fillRect(20, 20, 6, cv.height - 40);
  ctx.fillStyle = '#e8e8ec';
  ctx.font = '600 30px "Microsoft YaHei","PingFang SC",sans-serif';
  const title = String(node.title || node.type || '节点');
  const max = Math.floor((cv.width - 70) / 30);
  ctx.fillText(title.length > max ? title.slice(0, max - 1) + '…' : title, 44, 56);
  ctx.fillStyle = '#8b8b93';
  ctx.font = '22px "Microsoft YaHei",sans-serif';
  ctx.fillText(String(node.type || ''), 44, cv.height - 26);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  labelCache.set(key, tex);
  return tex;
}

function imageTexture(src) {
  if (imageCache.has(src)) return imageCache.get(src);
  const tex = new THREE.TextureLoader().load(src, undefined, undefined, () => {
    // 图片读不到时退回标签卡，不让整块场景报错
    imageCache.delete(src);
  });
  tex.colorSpace = THREE.SRGBColorSpace;
  imageCache.set(src, tex);
  return tex;
}

function videoTexture(src) {
  if (videoCache.has(src)) return videoCache.get(src);
  const el = document.createElement('video');
  el.src = src;
  el.muted = true;
  el.loop = true;
  el.playsInline = true;
  el.crossOrigin = 'anonymous';
  el.play().catch(() => {});
  const tex = new THREE.VideoTexture(el);
  tex.colorSpace = THREE.SRGBColorSpace;
  videoCache.set(src, tex);
  return tex;
}

function cardTexture(node, size) {
  if (node.type === 'image' && node.src) return imageTexture(node.src);
  if (node.type === 'video' && node.src) return videoTexture(node.src);
  return labelTexture(node, size);
}

function disposeCard(entry) {
  entry.mesh.geometry.dispose();
  // 贴图按节点/地址缓存复用，重建场景时不释放，避免下次打开拿到已释放的纹理
  entry.mesh.material.dispose();
  if (entry.outline) {
    entry.outline.geometry.dispose();
    entry.outline.material.dispose();
  }
}

/** 由可见节点重建卡片与包围盒；打开 3D-BOX 或节点增删时调用 */
export function buildScene(nodes, sizeOf) {
  S.nodes = nodes;
  S.sizeOf = sizeOf;
  S.cards.forEach(disposeCard);
  const group = S.scene.getObjectByName('cards');
  if (group) S.scene.remove(group);
  const cards = new THREE.Group();
  cards.name = 'cards';

  const bounds = nodes.reduce((acc, node) => {
    const size = safeSize(sizeOf(node));
    acc.minX = Math.min(acc.minX, node.x);
    acc.minY = Math.min(acc.minY, node.y);
    acc.maxX = Math.max(acc.maxX, node.x + size.w);
    acc.maxY = Math.max(acc.maxY, node.y + size.h);
    return acc;
  }, { minX: 0, minY: 0, maxX: 1, maxY: 1 });

  S.center = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 };
  S.scale = 1 / Math.max(Math.max(1, bounds.maxX - bounds.minX), Math.max(1, bounds.maxY - bounds.minY), 1);

  S.cards = nodes.map((node) => {
    const size = safeSize(sizeOf(node));
    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshBasicMaterial({ map: cardTexture(node, size), transparent: true, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = node.id;
    mesh.userData.nodeId = node.id;
    mesh.scale.set(size.w * S.scale, size.h * S.scale, 1);
    const outlineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-0.5, -0.5, 0), new THREE.Vector3(0.5, -0.5, 0),
      new THREE.Vector3(0.5, 0.5, 0), new THREE.Vector3(-0.5, 0.5, 0), new THREE.Vector3(-0.5, -0.5, 0),
    ]);
    const outline = new THREE.Line(outlineGeo, new THREE.LineBasicMaterial({ color: 0xc9a94e }));
    outline.scale.set(1.04, 1.04, 1);
    outline.visible = false;
    mesh.add(outline);
    cards.add(mesh);
    return { node, mesh, outline };
  });

  S.scene.add(cards);
  syncCards();
  return { count: S.cards.length };
}

/** 节点坐标变动时只更新变换，不重建纹理 */
export function syncCards() {
  if (!S.scene) return;
  S.cards.forEach(({ node, mesh, outline }) => {
    const size = safeSize(S.sizeOf(node));
    const depth = ((Number(node.z) || 1) % 12) * 0.02 - 0.12;
    mesh.position.set(
      (node.x + size.w / 2 - S.center.x) * S.scale,
      -(node.y + size.h / 2 - S.center.y) * S.scale,
      depth,
    );
    mesh.scale.set(size.w * S.scale, size.h * S.scale, 1);
    outline.visible = node.id === S.selectedId;
  });
}

export function selectNode(id) {
  S.selectedId = S.selectedId === id ? '' : id;
  syncCards();
  return S.selectedId;
}

export function screenToNode(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const pointer = new THREE.Vector2(
    ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
    -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1,
  );
  const ray = new THREE.Raycaster();
  ray.setFromCamera(pointer, S.camera);
  const hits = ray.intersectObjects(S.cards.map((entry) => entry.mesh), false);
  return hits.length ? hits[0].object.userData.nodeId : '';
}

export function cardWorldPosition(nodeId) {
  const entry = S.cards.find((item) => item.node.id === nodeId);
  return entry ? entry.mesh.position.clone() : null;
}

/** 给验证脚本与界面读的自检数据，字段与旧实现保持一致 */
export function paintDataset() {
  const canvas = S.canvas;
  if (!canvas) return;
  // 值没变就不写：dataset 赋值会触发 DOM 属性写与样式重算，而静止时大部分字段每帧都是同一个值
  const data = canvas.dataset;
  const set = (key, value) => {
    if (data[key] !== value) data[key] = value;
  };
  set('yaw', S.yaw.toFixed(1));
  set('pitch', S.pitch.toFixed(1));
  set('dist', S.dist.toFixed(2));
  set('cards', String(S.cards.length));
  set('frames', String(S.frames));
  set('depths', String(new Set(S.nodes.map((item) => ((Number(item.z) || 1) % 12))).size));
  set('videoCards', String(S.nodes.filter((item) => item.type === 'video' && item.src).length));
}
