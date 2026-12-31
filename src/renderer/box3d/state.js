import * as THREE from 'three';

/**
 * 3D-BOX 渲染层共享状态。
 *
 * 坐标约定与旧实现一致：x 向右、y 向上（画布 y 取负）、z 为深度（图层越高越靠前）。
 * yaw/pitch/dist/target 是一等状态：交互、AI 指令、画布上每个可读的 dataset 都从这里取。
 */
const S = {
  open: false,
  canvas: null,
  renderer: null,
  scene: null,
  camera: null,

  yaw: 28,
  pitch: 22,
  dist: 2.2,
  yawT: 28,
  pitchT: 22,
  distT: 2.2,
  target: new THREE.Vector3(0, 0, -0.04),
  targetT: new THREE.Vector3(0, 0, -0.04),

  frames: 0,
  dirty: true,
  firstFrame: false,
  raf: 0,
  dead: false,

  // 上一次生效的视口尺寸与像素比：用于跳过无变化的 setSize（尺寸变了自己会重新量）
  lastW: 0,
  lastH: 0,
  lastDpr: 0,

  // 场景内容：由画布节点映射出的卡片，以及包围盒推导出的缩放系数
  nodes: [],
  sizeOf: (node) => ({ w: Number(node.w) || 300, h: Number(node.h) || 200 }),
  cards: [],
  scale: 1,
  center: { x: 0, y: 0 },

  // 选中与机位
  selectedId: '',
  camList: [],
  camNode: null,
  cameraId: '',
  frustum: null,

  // 右键 / 空格平移的语义由外层画布提供，避免两处各维护一个标志
  isSpace: () => false,
};

export default S;
