import * as THREE from 'three';
import S from './state.js';
import { createRenderer, renderNow, invalidate, startLoop, disposeRenderer, snapView, renderCameraShot } from './render.js';
import { buildScene, cardWorldPosition, selectNode, paintDataset } from './scene.js';
import { bindControls, orbitBy, zoomBy, setView } from './controls.js';
import { setCameras, currentCamera, setCamera } from './cameras.js';
import { mountModels, modelOp, modelSummary } from './modeling.js';
import { clearSplat, loadSplat, mountSplat, splatState } from './splat.js';
import { playSequence } from './sequence.js';

const bound = new WeakSet();
let provider = null;

function defaultSize(node) {
  return { w: Number(node.w) || 300, h: Number(node.h) || 200 };
}

function stateOf() {
  return {
    open: S.open,
    firstFrame: S.firstFrame,
    frames: S.frames,
    yaw: Number(S.yaw.toFixed(2)),
    pitch: Number(S.pitch.toFixed(2)),
    dist: Number(S.dist.toFixed(3)),
    target: { x: Number(S.target.x.toFixed(3)), y: Number(S.target.y.toFixed(3)), z: Number(S.target.z.toFixed(3)) },
    nodeCount: S.nodes.length,
    cardCount: S.cards.length,
    cameraId: S.cameraId,
    cameraCount: S.camList.length,
    selectedId: S.selectedId,
    modelCount: S.open ? modelSummary().length : 0,
    // 建模层是 Session 级的：助手靠这里认领自己创建的物体 id
    models: S.open ? modelSummary() : [],
    // 高斯泼溅背景位：没有就是 active:false，不假装有
    splat: splatState(),
  };
}

/** openBox3D：重建场景并起渲染循环；已打开时先释放旧上下文 */
export function open(opts) {
  const canvas = opts && opts.canvas;
  if (!canvas) throw new Error('3D 视口缺失');
  const nodes = Array.isArray(opts.nodes) ? opts.nodes : [];
  close();
  createRenderer(canvas);
  S.open = true;
  S.yaw = S.yawT = 28;
  S.pitch = S.pitchT = 22;
  S.dist = S.distT = 2.2;
  S.target.set(0, 0, -0.04);
  S.targetT.copy(S.target);
  S.selectedId = '';
  S.isSpace = typeof opts.isSpace === 'function' ? opts.isSpace : () => false;
  buildScene(nodes, typeof opts.sizeOf === 'function' ? opts.sizeOf : defaultSize);
  setCameras(opts.cameras || [], opts.camNode || null, opts.activeCamera || '');
  // 建模层跨开关保留：重开视口后把已有物体挂回新场景
  mountModels();
  // 高斯泼溅背景同理：有就挂回，没有就静默跳过
  mountSplat();
  if (!bound.has(canvas)) {
    bindControls(canvas);
    bound.add(canvas);
  }
  renderNow();
  startLoop();
  return { ok: true, ...stateOf() };
}

export function close() {
  disposeRenderer();
  return { ok: true, open: false };
}

export function capture() {
  if (!S.open || !S.canvas) return { ok: false, error: '3D-BOX 未打开' };
  snapView();
  renderNow();
  const size = { w: S.canvas.width, h: S.canvas.height };
  if (size.w <= 2 || size.h <= 2) return { ok: false, error: `视口尺寸异常（${size.w}×${size.h}）`, size };
  try {
    return { ok: true, size, dataUrl: S.canvas.toDataURL('image/png') };
  } catch {
    return { ok: false, error: '当前上下文不允许读取像素' };
  }
}

export function reset() {
  setView(28, 22, 2.2);
  S.targetT.set(0, 0, -0.04);
  invalidate();
  return { ok: true, ...stateOf() };
}

/** 需要已打开场景的指令：关闭后 renderer/scene/camera 已释放，直接执行只会抛错 */
const SCENE_OPS = new Set([
  'orbit', 'zoom', 'pan', 'reset', 'camera.set', 'camera.shot', 'node.focus', 'rebuild', 'sequence.play',
  // 建模指令全部要求场景在场
  'prim.create', 'object.transform', 'object.duplicate', 'object.delete', 'object.group',
  'object.align', 'mesh.extrude', 'mesh.bevel', 'mesh.boolean', 'material.set',
  'texture.assign', 'model.add', 'model.remove', 'model.export',
  // 背景位同样需要场景在场
  'splat.load', 'splat.clear',
]);

/** 供 AI 侧使用的统一入口：op + params，返回可直接序列化的结果 */
export function dispatch(op, params) {
  const p = params || {};
  if (SCENE_OPS.has(op) && (!S.open || !S.camera)) {
    return { ok: false, error: '3D-BOX 未打开（先 op=open）' };
  }
  switch (op) {
    case 'open': {
      const src = provider ? provider() : null;
      if (!src) return { ok: false, error: '3D-BOX 还没有绑定画布数据' };
      try {
        return open(src);
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }
    case 'close':
      return close();
    case 'state':
      return { ok: true, ...stateOf() };
    case 'reset':
      return reset();
    case 'orbit': {
      // 允许 "30" 这类数字字符串（模型常这么传），但真不是数字时报错而不是静默不生效
      const num = (value) => (value === undefined || value === null || value === '' ? null : Number(value));
      const yaw = num(p.yaw);
      const pitch = num(p.pitch);
      if (yaw !== null && !Number.isFinite(yaw)) return { ok: false, error: `yaw 必须是数字（收到 ${JSON.stringify(p.yaw)}）` };
      if (pitch !== null && !Number.isFinite(pitch)) return { ok: false, error: `pitch 必须是数字（收到 ${JSON.stringify(p.pitch)}）` };
      if (yaw !== null || pitch !== null) {
        setView(yaw === null ? undefined : yaw, pitch === null ? undefined : pitch, undefined);
      }
      if (Number.isFinite(p.dx) || Number.isFinite(p.dy)) {
        orbitBy(Number(p.dx) || 0, Number(p.dy) || 0);
      }
      snapView();
      renderNow();
      return { ok: true, ...stateOf() };
    }
    case 'zoom':
      zoomBy(Number(p.factor) || 1, Number(p.dist));
      snapView();
      renderNow();
      return { ok: true, ...stateOf() };
    case 'pan': {
      // 像素增量夹在 ±4000：助手传错一个数量级也不至于把目标点甩到十万外，视角还能自己回来
      const clampPan = (value) => Math.max(-4000, Math.min(4000, Number(value) || 0));
      const k = S.dist * 0.0022;
      const right = new THREE.Vector3().setFromMatrixColumn(S.camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(S.camera.matrixWorld, 1);
      S.targetT.addScaledVector(right, -clampPan(p.dx) * k).addScaledVector(up, clampPan(p.dy) * k);
      snapView();
      renderNow();
      return { ok: true, ...stateOf() };
    }
    case 'camera.list':
      return { ok: true, cameras: S.camList.map((cam) => ({ id: cam.id, name: cam.name, focal: cam.focal, pitch: cam.pitch })) };
    case 'camera.set': {
      const result = setCamera(String(p.id || ''));
      invalidate();
      return { ...result, ...stateOf() };
    }
    case 'node.list':
      return {
        ok: true,
        nodes: S.cards.map(({ node, mesh }) => ({
          id: node.id,
          type: node.type,
          title: node.title || '',
          x: Number(mesh.position.x.toFixed(3)),
          y: Number(mesh.position.y.toFixed(3)),
          z: Number(mesh.position.z.toFixed(3)),
        })),
      };
    case 'node.focus': {
      const pos = cardWorldPosition(String(p.nodeId || ''));
      if (!pos) return { ok: false, error: `场景里没有节点 ${p.nodeId}` };
      S.targetT.copy(pos);
      S.distT = Math.max(0.6, Math.min(8, Number(p.dist) || Math.max(0.8, S.dist * 0.6)));
      selectNode(String(p.nodeId));
      snapView();
      invalidate();
      return { ok: true, ...stateOf() };
    }
    case 'capture':
      return capture();
    case 'camera.shot':
      // 单机位离屏出图：不改变当前视口相机与交互状态
      return renderCameraShot(p);
    case 'rebuild': {
      const src = provider ? provider() : null;
      if (!src) return { ok: false, error: '3D-BOX 还没有绑定画布数据' };
      buildScene(src.nodes, src.sizeOf || defaultSize);
      setCameras(src.cameras || [], src.camNode || null, src.activeCamera || '');
      invalidate();
      return { ok: true, ...stateOf() };
    }
    case 'sequence.play':
      return playSequence(p);

    case 'splat.load': {
      const result = loadSplat(p);
      if (result.ok) {
        invalidate();
        renderNow();
      }
      return result;
    }

    case 'splat.clear': {
      const result = clearSplat();
      invalidate();
      renderNow();
      return result;
    }

    default: {
      // 建模指令交给 modeling.js；不是建模指令才报未知
      const modeled = modelOp(op, p);
      if (modeled !== undefined) return modeled;
      return { ok: false, error: `未知的 3D 操作：${op}` };
    }
  }
}

export function debug() {
  const info = stateOf();
  let api = '';
  try {
    api = S.renderer && S.renderer.capabilities.isWebGL2 ? 'webgl2' : 'webgl';
  } catch {
    api = 'none';
  }
  return {
    ...info,
    renderer: api,
    bundle: 'three',
    // 卡片逐张自检：位置对但画不出来时，靠这里看材质与父级
    cards: S.cards.map(({ node, mesh }) => {
      const map = mesh.material ? mesh.material.map : null;
      return {
        id: node.id,
        visible: mesh.visible,
        parent: mesh.parent ? mesh.parent.name : '',
        position: { x: +mesh.position.x.toFixed(3), y: +mesh.position.y.toFixed(3), z: +mesh.position.z.toFixed(3) },
        scale: { x: +mesh.scale.x.toFixed(4), y: +mesh.scale.y.toFixed(4) },
        hasMap: Boolean(map),
        mapSize: map && map.image ? [map.image.width, map.image.height] : null,
        opacity: mesh.material ? mesh.material.opacity : -1,
        transparent: mesh.material ? mesh.material.transparent : false,
      };
    }),
  };
}

/** 画布侧把「当前节点/机位来源」注入进来，AI 打开时按最新画布重建 */
export function setProvider(fn) {
  provider = typeof fn === 'function' ? fn : null;
  return { ok: true };
}

export function attach(canvas) {
  S.canvas = canvas;
  paintDataset();
}

const QFrame3D = {
  open,
  close,
  capture,
  reset,
  dispatch,
  debug,
  setProvider,
  attach,
  setCamera: (id) => setCamera(id),
  /** 机位出图：等价于 dispatch('camera.shot')，画布侧直接调用 */
  shot: (spec) => renderCameraShot(spec),
  get state() {
    return stateOf();
  },
  get camera() {
    return currentCamera();
  },
};

if (typeof window !== 'undefined') window.QFrame3D = QFrame3D;

export default QFrame3D;
