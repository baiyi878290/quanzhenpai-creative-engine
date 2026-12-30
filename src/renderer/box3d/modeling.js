/**
 * 3D-BOX 参数化建模层
 *
 * 只做「场景里的物体」：基础体、变换、复制/删除/打组/对齐、挤出/倒角、布尔、
 * 材质与贴图、导出 GLB。模型包（model.add/list）与云端生成（gen3d.*）不在这一层。
 *
 * 坐标沿用画布空间盒的归一化尺度（盒子约 ±0.55），size 用 {x,y,z} 包围盒尺寸：
 * box 用三轴；plane 只用 x/y；sphere 的 x 为直径；cylinder/cone 的 x 为底面直径、y 为高；
 * torus 的 x 为外径、y 决定管径。
 *
 * 物体登记在模块内的 registry 里，关窗不清空：重新打开视口时把网格挂回新的场景组，
 * 避免「关一次窗就白做」。
 */
import * as THREE from 'three';
import { ADDITION, Brush, Evaluator, INTERSECTION, SUBTRACTION } from 'three-bvh-csg';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import S from './state.js';
import { invalidate, renderNow } from './render.js';

const DEFAULT_SIZE = { x: 0.3, y: 0.3, z: 0.3 };
const MAX_OBJECTS = 120;
const BOOLEAN_OPS = { union: ADDITION, subtract: SUBTRACTION, intersect: INTERSECTION };

/** id → { id, kind, mesh }；mesh 可能是 Mesh，也可能是 group 用的 Group */
const registry = new Map();
let group = null;
let seq = 0;

function nextId(kind) {
  seq += 1;
  return `${kind}-${seq}`;
}

function sizeOf(size) {
  const raw = size && typeof size === 'object' ? size : {};
  const clamp = (value, fallback) => Math.min(4, Math.max(0.01, Number(value) || fallback));
  return { x: clamp(raw.x, DEFAULT_SIZE.x), y: clamp(raw.y, DEFAULT_SIZE.y), z: clamp(raw.z, DEFAULT_SIZE.z) };
}

function buildGeometry(kind, size) {
  switch (kind) {
    case 'box':
      return new THREE.BoxGeometry(size.x, size.y, size.z);
    case 'plane':
      return new THREE.PlaneGeometry(size.x, size.y);
    case 'sphere':
      return new THREE.SphereGeometry(size.x / 2, 32, 16);
    case 'cylinder':
      return new THREE.CylinderGeometry(size.x / 2, size.x / 2, size.y, 24);
    case 'cone':
      return new THREE.ConeGeometry(size.x / 2, size.y, 24);
    case 'torus':
      return new THREE.TorusGeometry(size.x / 2, Math.max(0.005, size.y / 8), 16, 32);
    default:
      return null;
  }
}

/** 场景里的模型组：只挂用户物体，画布卡片重建时不受影响 */
function ensureGroup() {
  if (!S.scene) return null;
  const existing = S.scene.getObjectByName('models');
  group = existing || group || new THREE.Group();
  group.name = 'models';
  if (group.parent !== S.scene) {
    if (group.parent) group.parent.remove(group);
    S.scene.add(group);
  }
  return group;
}

/** 打开视口后把已有网格挂回新场景；关窗不销毁，物体留在 registry 里 */
export function mountModels() {
  const host = ensureGroup();
  if (!host) return;
  registry.forEach((entry) => {
    if (entry.mesh.parent !== host) host.add(entry.mesh);
  });
}

function resolve(id) {
  const entry = registry.get(String(id || ''));
  return entry ? entry.mesh : null;
}

function toVector(value, fallback) {
  if (Array.isArray(value) && value.length >= 3) {
    return new THREE.Vector3(Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0);
  }
  if (value && typeof value === 'object') {
    return new THREE.Vector3(Number(value.x) || 0, Number(value.y) || 0, Number(value.z) || 0);
  }
  return fallback || null;
}

function shapeFromFootprint(mesh) {
  S.scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(mesh);
  const width = Math.max(0.01, box.max.x - box.min.x);
  const height = Math.max(0.01, box.max.y - box.min.y);
  const shape = new THREE.Shape();
  shape.moveTo(-width / 2, -height / 2);
  shape.lineTo(width / 2, -height / 2);
  shape.lineTo(width / 2, height / 2);
  shape.lineTo(-width / 2, height / 2);
  shape.closePath();
  return shape;
}

function replaceGeometry(mesh, geometry) {
  mesh.geometry.dispose();
  mesh.geometry = geometry;
}

function needsOutline(kind) {
  return kind === 'box' || kind === 'plane';
}

/** 物体摘要：助手与门禁都靠它认人 */
export function modelSummary() {
  return [...registry.values()].map(({ id, kind, mesh }) => {
    const material = mesh.material && !Array.isArray(mesh.material) ? mesh.material : null;
    let size = { x: 0, y: 0, z: 0 };
    let vertices = 0;
    try {
      const box = new THREE.Box3().setFromObject(mesh);
      size = {
        x: Number((box.max.x - box.min.x).toFixed(3)),
        y: Number((box.max.y - box.min.y).toFixed(3)),
        z: Number((box.max.z - box.min.z).toFixed(3)),
      };
      mesh.traverse((node) => {
        if (node.isMesh && node.geometry && node.geometry.attributes.position) {
          vertices += node.geometry.attributes.position.count;
        }
      });
    } catch {
      /* 场景未就绪时保持 0，不影响其它字段 */
    }
    return {
      id,
      kind,
      position: { x: Number(mesh.position.x.toFixed(3)), y: Number(mesh.position.y.toFixed(3)), z: Number(mesh.position.z.toFixed(3)) },
      color: material && material.color ? `#${material.color.getHexString()}` : '',
      size,
      vertices,
      children: kind === 'group' ? mesh.children.length : 0,
    };
  });
}

function finish(result) {
  invalidate();
  renderNow();
  return { ...result, modelCount: registry.size };
}

function createPrim(p) {
  const kind = String(p.kind || 'box');
  if (registry.size >= MAX_OBJECTS) return { ok: false, error: `模型数量已达上限 ${MAX_OBJECTS}，先删掉不用的` };
  const size = sizeOf(p.size);
  const geometry = buildGeometry(kind, size);
  if (!geometry) return { ok: false, error: `不支持的基础体：${kind}（可用 box / plane / sphere / cylinder / cone / torus）` };
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(String(p.color || '#c8b27a')),
    roughness: 0.55,
    metalness: 0.1,
  });
  const mesh = new THREE.Mesh(geometry, material);
  const id = nextId(kind);
  mesh.name = id;
  mesh.userData.modelId = id;
  const position = toVector(p.position, new THREE.Vector3(0, 0, 0));
  mesh.position.copy(position);
  const host = ensureGroup();
  if (!host) return { ok: false, error: '3D-BOX 未打开' };
  host.add(mesh);
  registry.set(id, { id, kind, mesh });
  return finish({ ok: true, id, kind, size });
}

function transform(p) {
  const mesh = resolve(p.id);
  if (!mesh) return { ok: false, error: `场景里没有模型 ${p.id}` };
  const position = toVector(p.position, null);
  if (position) mesh.position.copy(position);
  const rotation = toVector(p.rotation, null);
  if (rotation) {
    // 角度值，助手不用记弧度
    mesh.rotation.set(
      THREE.MathUtils.degToRad(rotation.x),
      THREE.MathUtils.degToRad(rotation.y),
      THREE.MathUtils.degToRad(rotation.z),
    );
  }
  const rawScale = p.scale;
  if (Array.isArray(rawScale)) {
    mesh.scale.set(Number(rawScale[0]) || 1, Number(rawScale[1]) || 1, Number(rawScale[2]) || 1);
  } else if (rawScale && typeof rawScale === 'object') {
    mesh.scale.set(Number(rawScale.x) || 1, Number(rawScale.y) || 1, Number(rawScale.z) || 1);
  } else if (Number.isFinite(Number(rawScale))) {
    mesh.scale.setScalar(Math.max(0.01, Number(rawScale)));
  }
  return finish({ ok: true, id: String(p.id) });
}

function duplicate(p) {
  const entry = registry.get(String(p.id || ''));
  if (!entry) return { ok: false, error: `场景里没有模型 ${p.id}` };
  if (registry.size >= MAX_OBJECTS) return { ok: false, error: `模型数量已达上限 ${MAX_OBJECTS}` };
  const clone = entry.mesh.clone(true);
  const id = nextId(entry.kind);
  clone.name = id;
  clone.userData.modelId = id;
  clone.position.x += 0.02;
  clone.position.y -= 0.02;
  const host = ensureGroup();
  if (!host) return { ok: false, error: '3D-BOX 未打开' };
  host.add(clone);
  registry.set(id, { id, kind: entry.kind, mesh: clone });
  return finish({ ok: true, id, from: String(p.id) });
}

function remove(p) {
  const id = String(p.id || '');
  const entry = registry.get(id);
  if (!entry) return { ok: false, error: `场景里没有模型 ${id}` };
  const drop = (target) => {
    if (target.parent) target.parent.remove(target);
    target.traverse((node) => {
      if (node.isMesh) {
        node.geometry.dispose();
        if (Array.isArray(node.material)) node.material.forEach((item) => item.dispose());
        else if (node.material) node.material.dispose();
      }
    });
  };
  // 删组要连带摘掉组里已登记的对象；这里按「登记节点是否真的在待删节点里」判断，
  // 不能信 userData.modelId——导入的 GLB 会把导出时的旧 id 带在 extras 里
  const dropped = new Set([id]);
  registry.forEach((other) => {
    if (other.id === id) return;
    let node = other.mesh;
    while (node) {
      if (node === entry.mesh) {
        dropped.add(other.id);
        return;
      }
      node = node.parent;
    }
  });
  drop(entry.mesh);
  dropped.forEach((key) => registry.delete(key));
  return finish({ ok: true, id, removed: [...dropped] });
}

function groupObjects(p) {
  const ids = Array.isArray(p.ids) ? p.ids.map(String) : [];
  const meshes = ids.map((id) => registry.get(id)).filter((entry) => entry && entry.kind !== 'group');
  if (meshes.length < 2) return { ok: false, error: '打组至少需要 2 个存在的对象 id' };
  const host = ensureGroup();
  if (!host) return { ok: false, error: '3D-BOX 未打开' };
  const node = new THREE.Group();
  const id = nextId('group');
  node.name = id;
  node.userData.modelId = id;
  host.add(node);
  meshes.forEach((entry) => node.add(entry.mesh));
  registry.set(id, { id, kind: 'group', mesh: node });
  return finish({ ok: true, id, ids: meshes.map((entry) => entry.id) });
}

function align(p) {
  const ids = Array.isArray(p.ids) ? p.ids.map(String) : [];
  const meshes = ids.map((id) => registry.get(id)).filter(Boolean);
  if (meshes.length < 2) return { ok: false, error: '对齐至少需要 2 个存在的对象 id' };
  const mode = ['min', 'center', 'max'].includes(String(p.mode)) ? String(p.mode) : 'center';
  const axis = ['x', 'y', 'z'].includes(String(p.axis)) ? String(p.axis) : 'y';
  S.scene.updateMatrixWorld(true);
  const boundOf = (mesh) => new THREE.Box3().setFromObject(mesh);
  const pick = (box) => (mode === 'min' ? box.min[axis] : mode === 'max' ? box.max[axis] : (box.min[axis] + box.max[axis]) / 2);
  // 以第一个为基准，逐个把目标面对齐过去
  const anchor = pick(boundOf(meshes[0].mesh));
  meshes.slice(1).forEach((entry) => {
    const delta = anchor - pick(boundOf(entry.mesh));
    entry.mesh.position[axis] += delta;
    entry.mesh.updateMatrixWorld(true);
  });
  return finish({ ok: true, axis, mode, ids: meshes.map((entry) => entry.id) });
}

function extrude(p) {
  const entry = registry.get(String(p.id || ''));
  if (!entry) return { ok: false, error: `场景里没有模型 ${p.id}` };
  if (!needsOutline(entry.kind)) {
    return { ok: false, error: `mesh.extrude 只支持带 XY 轮廓的基础体（box / plane），${entry.kind} 请用 object.transform 缩放` };
  }
  const depth = Math.min(4, Math.max(0.005, Number(p.depth) || 0.1));
  const geometry = new THREE.ExtrudeGeometry(shapeFromFootprint(entry.mesh), { depth, bevelEnabled: false, steps: 1 });
  geometry.translate(0, 0, -depth / 2);
  replaceGeometry(entry.mesh, geometry);
  return finish({ ok: true, id: entry.id, depth });
}

function bevel(p) {
  const entry = registry.get(String(p.id || ''));
  if (!entry) return { ok: false, error: `场景里没有模型 ${p.id}` };
  if (!needsOutline(entry.kind)) {
    return { ok: false, error: `mesh.bevel 只支持带 XY 轮廓的基础体（box / plane），${entry.kind} 不适用` };
  }
  const amount = Math.min(0.5, Math.max(0.001, Number(p.amount) || 0.02));
  const box = new THREE.Box3().setFromObject(entry.mesh);
  const depth = Math.max(0.02, box.max.z - box.min.z);
  const geometry = new THREE.ExtrudeGeometry(shapeFromFootprint(entry.mesh), {
    depth,
    bevelEnabled: true,
    bevelSize: amount,
    bevelThickness: amount,
    bevelSegments: 2,
    steps: 1,
  });
  geometry.translate(0, 0, -depth / 2);
  replaceGeometry(entry.mesh, geometry);
  return finish({ ok: true, id: entry.id, amount });
}

function boolean(p) {
  const op = String(p.op || 'subtract');
  const operation = BOOLEAN_OPS[op];
  if (!operation) return { ok: false, error: '布尔运算只支持 union / subtract / intersect' };
  const a = registry.get(String(p.a || ''));
  const b = registry.get(String(p.b || ''));
  if (!a || !b) return { ok: false, error: `布尔运算需要两个存在的对象（a=${p.a} b=${p.b}）` };
  if (a.id === b.id) return { ok: false, error: '布尔运算的两个对象不能相同' };
  if (!a.mesh.isMesh || !b.mesh.isMesh) return { ok: false, error: '布尔运算只接受网格对象，组请先拆开' };
  S.scene.updateMatrixWorld(true);
  try {
    const brushA = new Brush(a.mesh.geometry.clone().applyMatrix4(a.mesh.matrixWorld));
    const brushB = new Brush(b.mesh.geometry.clone().applyMatrix4(b.mesh.matrixWorld));
    brushA.updateMatrixWorld();
    brushB.updateMatrixWorld();
    const evaluator = new Evaluator();
    evaluator.attributes = ['position', 'normal'];
    const merged = evaluator.evaluate(brushA, brushB, operation);
    const id = nextId(op);
    const mesh = new THREE.Mesh(merged.geometry, a.mesh.material);
    mesh.name = id;
    mesh.userData.modelId = id;
    const host = ensureGroup();
    host.add(mesh);
    registry.set(id, { id, kind: op, mesh });
    // 参与运算的两个对象已经被合成一个，从场景与登记里去掉
    [a, b].forEach((entry) => {
      if (entry.mesh.parent) entry.mesh.parent.remove(entry.mesh);
      entry.mesh.geometry.dispose();
      registry.delete(entry.id);
    });
    return finish({ ok: true, id, op, merged: [a.id, b.id], vertices: mesh.geometry.attributes.position.count });
  } catch (err) {
    return { ok: false, error: `布尔运算失败：${(err && err.message) || String(err)}` };
  }
}

/** 合法 CSS 颜色才认，避免 new THREE.Color('乱码') 静默退化成白色把材质改坏 */
function parseColor(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) return null;
  if (typeof CSS !== 'undefined' && CSS.supports && !CSS.supports('color', text)) return null;
  try {
    return new THREE.Color(text);
  } catch {
    return null;
  }
}

function setMaterial(p) {
  const entry = registry.get(String(p.id || ''));
  if (!entry) return { ok: false, error: `场景里没有模型 ${p.id}` };
  const material = entry.mesh.material;
  if (!material || Array.isArray(material)) return { ok: false, error: '该对象没有可改的材质' };
  if (p.color !== undefined) {
    const next = parseColor(p.color);
    if (!next) return { ok: false, error: `颜色不是合法的 CSS 颜色：${String(p.color)}` };
    material.color = next;
  }
  if (Number.isFinite(Number(p.roughness))) material.roughness = Math.min(1, Math.max(0, Number(p.roughness)));
  if (Number.isFinite(Number(p.metalness))) material.metalness = Math.min(1, Math.max(0, Number(p.metalness)));
  if (p.emissive !== undefined) {
    const next = parseColor(p.emissive);
    if (!next) return { ok: false, error: `自发光颜色不是合法的 CSS 颜色：${String(p.emissive)}` };
    material.emissive = next;
  }
  if (Number.isFinite(Number(p.opacity))) {
    material.opacity = Math.min(1, Math.max(0, Number(p.opacity)));
    material.transparent = material.opacity < 1;
  }
  material.needsUpdate = true;
  return finish({ ok: true, id: entry.id, color: `#${material.color.getHexString()}` });
}

function assignTexture(p) {
  const entry = registry.get(String(p.id || ''));
  if (!entry) return { ok: false, error: `场景里没有模型 ${p.id}` };
  const asset = String(p.asset || '');
  if (!asset) return { ok: false, error: '缺少贴图地址 asset' };
  const material = entry.mesh.material;
  if (!material || Array.isArray(material)) return { ok: false, error: '该对象没有可贴图的材质' };
  const loader = new THREE.TextureLoader();
  // 贴图异步加载：先报「开始加载」，加载完再出帧，避免把未完成的图说成已生效
  loader.load(
    asset,
    (texture) => {
      texture.colorSpace = THREE.SRGBColorSpace;
      if (material.map) material.map.dispose();
      material.map = texture;
      material.color.set('#ffffff');
      material.needsUpdate = true;
      invalidate();
      renderNow();
    },
    undefined,
    () => {
      entry.mesh.userData.textureError = `贴图加载失败：${asset}`;
    },
  );
  return finish({ ok: true, id: entry.id, asset, pending: true, message: '贴图开始加载，加载完成后自动出帧' });
}

/* ── 模型库：model.list / model.add / model.remove ───────────────────── */

function decodeBase64(text) {
  const binary = atob(String(text || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 模型索引：查询不需要场景，关着视口也能查 */
async function listLibrary(p) {
  const api = window.studio && window.studio.box3d;
  if (!api || typeof api.models !== 'function') {
    return { ok: false, error: '当前环境没有接入模型库（3D 预览不在桌面端内运行）' };
  }
  const index = await api.models(String(p.query || ''));
  return { ...index, query: String(p.query || '') };
}

/** 从模型库加载 GLB 进场景：按最大边长归一到目标尺寸，包围盒中心落在 position 上 */
async function addFromLibrary(p) {
  const api = window.studio && window.studio.box3d;
  if (!api || typeof api.readModel !== 'function') {
    return { ok: false, error: '当前环境没有接入模型库（3D 预览不在桌面端内运行）' };
  }
  const modelId = String(p.id || '');
  if (!modelId) return { ok: false, error: '缺少模型 id（先用 model.list 查可用 id）' };
  if (registry.size >= MAX_OBJECTS) return { ok: false, error: `模型数量已达上限 ${MAX_OBJECTS}` };
  const payload = await api.readModel(modelId);
  if (!payload || !payload.ok || !payload.base64) {
    return { ok: false, error: (payload && payload.error) || `读不到模型 ${modelId}` };
  }
  const bytes = decodeBase64(payload.base64);
  const loader = new GLTFLoader();
  const gltf = await new Promise((resolvePromise, rejectPromise) => {
    loader.parse(bytes.buffer, '', resolvePromise,
      (err) => rejectPromise(err instanceof Error ? err : new Error(String(err))));
  }).catch((err) => ({ error: (err && err.message) || String(err) }));
  if (gltf.error) return { ok: false, error: `GLB 解析失败：${gltf.error}` };
  const inner = gltf.scene || (gltf.scenes && gltf.scenes[0]);
  if (!inner) return { ok: false, error: 'GLB 里没有可用节点' };
  // 不同来源的模型尺度差异极大，统一按最大边长缩放到目标尺寸
  const target = Math.min(4, Math.max(0.02, Number(p.scale) || 0.3));
  const box = new THREE.Box3().setFromObject(inner);
  const extent = Math.max(box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z, 0.0001);
  const ratio = target / extent;
  inner.scale.multiplyScalar(ratio);
  // 包围盒中心挪到原点，再由外层 wrapper 摆到指定位置
  const center = box.getCenter(new THREE.Vector3()).multiplyScalar(ratio);
  inner.position.sub(center);
  const id = nextId('model');
  const wrapper = new THREE.Group();
  wrapper.name = id;
  wrapper.userData.modelId = id;
  wrapper.add(inner);
  wrapper.position.set(Number(p.x) || 0, Number(p.y) || 0, Number(p.z) || 0);
  wrapper.rotation.y = THREE.MathUtils.degToRad(Number(p.rotY) || 0);
  const host = ensureGroup();
  if (!host) return { ok: false, error: '3D-BOX 未打开' };
  host.add(wrapper);
  registry.set(id, { id, kind: 'model', mesh: wrapper });
  return finish({ ok: true, id, from: modelId, name: payload.name, bytes: payload.bytes, scale: target });
}

/** 模型库对象的移除：与 object.delete 同一条实现，只是参数名按方案叫 objectId */
function removeFromLibrary(p) {
  return remove({ id: p.objectId || p.id });
}

function toBase64(bytes) {  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function exportGlb(p) {
  const entry = registry.get(String(p.id || ''));
  if (!entry) return { ok: false, error: `场景里没有模型 ${p.id}` };
  const api = window.studio && window.studio.box3d;
  if (!api || typeof api.saveModel !== 'function') {
    return { ok: false, error: '当前环境没有接入模型落盘（3D 预览不在桌面端内运行）' };
  }
  const buffer = await new Promise((resolvePromise, rejectPromise) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      entry.mesh,
      (result) => {
        if (result instanceof ArrayBuffer) resolvePromise(result);
        else rejectPromise(new Error('导出结果不是二进制 GLB'));
      },
      (err) => rejectPromise(err instanceof Error ? err : new Error(String(err))),
      { binary: true },
    );
  }).catch((err) => ({ error: (err && err.message) || String(err) }));
  if (buffer && buffer.error) return { ok: false, error: `GLB 导出失败：${buffer.error}` };
  const saved = await api.saveModel(String(p.name || entry.id), toBase64(new Uint8Array(buffer)));
  return { ok: Boolean(saved && saved.ok), id: entry.id, file: saved && saved.file, bytes: saved && saved.bytes };
}

const HANDLERS = {
  'prim.create': createPrim,
  'object.transform': transform,
  'object.duplicate': duplicate,
  'object.delete': remove,
  'object.group': groupObjects,
  'object.align': align,
  'mesh.extrude': extrude,
  'mesh.bevel': bevel,
  'mesh.boolean': boolean,
  'material.set': setMaterial,
  'texture.assign': assignTexture,
  'model.list': listLibrary,
  'model.add': addFromLibrary,
  'model.remove': removeFromLibrary,
  'model.export': exportGlb,
};

export const MODEL_OPS = Object.keys(HANDLERS);

/** 建模指令入口；不是建模指令时返回 undefined，交给 index.js 报「未知操作」 */
export function modelOp(op, params) {
  const handler = HANDLERS[op];
  if (!handler) return undefined;
  // 模型索引只读磁盘清单，不需要场景在场
  if (op !== 'model.list' && (!S.open || !S.scene)) return { ok: false, error: '3D-BOX 未打开（先 op=open）' };
  try {
    return handler(params || {});
  } catch (err) {
    return { ok: false, error: `${op} 失败：${(err && err.message) || String(err)}` };
  }
}
