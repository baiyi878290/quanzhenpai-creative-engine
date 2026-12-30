import * as THREE from 'three';
import S from './state.js';

const UP = new THREE.Vector3(0, 1, 0);

export function setCameras(camList, camNode, activeId) {
  S.camList = Array.isArray(camList) ? camList : [];
  S.camNode = camNode || null;
  S.cameraId = activeId || (S.camList[0] ? S.camList[0].id : '');
  updateFrustum();
}

export function currentCamera() {
  return S.camList.find((cam) => cam.id === S.cameraId) || S.camList[0] || null;
}

export function setCamera(id) {
  const cam = S.camList.find((item) => item.id === id);
  if (!cam) return { ok: false, error: `没有机位 ${id}` };
  S.cameraId = cam.id;
  updateFrustum();
  return { ok: true, camera: { id: cam.id, name: cam.name, focal: cam.focal } };
}

/** 视锥：机位在导演台节点上方，按焦段算 FOV、按仰俯角改视轴，画出四棱锥 */
export function updateFrustum() {
  if (!S.frustum) return;
  const cam = currentCamera();
  const node = S.camNode;
  if (!cam || !node) {
    S.frustum.visible = false;
    return;
  }
  const size = S.sizeOf(node);
  const nx = (node.x + size.w / 2 - S.center.x) * S.scale;
  const ny = -(node.y + Math.min(120, size.h) / 2 - S.center.y) * S.scale;
  const apex = new THREE.Vector3(nx * 0.55, ny * 0.55, 0.3);
  const aim = new THREE.Vector3(0, 0, 0);

  const axis = aim.clone().sub(apex);
  const reach = axis.length() || 0.5;
  axis.normalize();
  const right = new THREE.Vector3().crossVectors(axis, UP).normalize();
  const up = new THREE.Vector3().crossVectors(right, axis).normalize();
  const tilt = ((Number(cam.pitch) || 0) * Math.PI) / 180;
  axis.multiplyScalar(Math.cos(tilt)).addScaledVector(up, Math.sin(tilt)).normalize();

  const focal = Number(cam.focal) || 35;
  const halfW = reach * Math.tan(Math.atan(18 / focal));
  const halfH = halfW * (9 / 16);
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => apex.clone()
    .addScaledVector(axis, reach)
    .addScaledVector(right, halfW * u)
    .addScaledVector(up, halfH * v));

  const points = [];
  corners.forEach((corner) => points.push(apex.clone(), corner));
  for (let i = 0; i < 4; i += 1) points.push(corners[i].clone(), corners[(i + 1) % 4].clone());
  points.push(apex.clone(), aim.clone());

  S.frustum.geometry.dispose();
  S.frustum.geometry = new THREE.BufferGeometry().setFromPoints(points);
  S.frustum.visible = true;
  S.frustum.userData.cameraId = cam.id;
}
