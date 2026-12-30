import * as THREE from 'three';
import S from './state.js';
import { screenToNode, selectNode } from './scene.js';
import { invalidate } from './render.js';

const YAW_PER_PX = 0.35;
const PITCH_PER_PX = 0.28;
const PAN_K = 0.0022;

/** 交互层：阻尼环绕、右键/空格平移、滚轮缩放，单击拾取 */
export function bindControls(canvas) {
  let drag = null;
  let moved = 0;

  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  canvas.addEventListener('pointerdown', (event) => {
    const pan = event.button === 2 || S.isSpace();
    drag = { x: event.clientX, y: event.clientY, mode: pan ? 'pan' : 'orbit' };
    moved = 0;
    canvas.classList.toggle('panning', pan);
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      /* 合成事件没有真实 pointerId */
    }
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    moved += Math.abs(dx) + Math.abs(dy);
    if (drag.mode === 'pan') {
      const k = S.dist * PAN_K;
      const right = new THREE.Vector3().setFromMatrixColumn(S.camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(S.camera.matrixWorld, 1);
      S.targetT.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
    } else {
      S.yawT = ((S.yawT - dx * YAW_PER_PX + 180) % 360 + 360) % 360 - 180;
      S.pitchT = Math.max(-80, Math.min(80, S.pitchT + dy * PITCH_PER_PX));
    }
    drag = { x: event.clientX, y: event.clientY, mode: drag.mode };
    invalidate();
  });

  const end = (event) => {
    if (drag && drag.mode === 'orbit' && moved < 4 && event && event.clientX) {
      const id = screenToNode(canvas, event.clientX, event.clientY);
      if (id) selectNode(id);
      invalidate();
    }
    drag = null;
    canvas.classList.remove('panning');
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', () => {
    drag = null;
    canvas.classList.remove('panning');
  });
  canvas.addEventListener('pointerleave', () => {
    drag = null;
    canvas.classList.remove('panning');
  });

  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    S.distT = Math.max(0.6, Math.min(8, S.distT * Math.exp(event.deltaY * 0.0012)));
    invalidate();
  }, { passive: false });
}

export function orbitBy(dx, dy) {
  S.yawT = ((S.yawT - dx * YAW_PER_PX + 180) % 360 + 360) % 360 - 180;
  S.pitchT = Math.max(-80, Math.min(80, S.pitchT + dy * PITCH_PER_PX));
  invalidate();
}

export function zoomBy(factor, dist) {
  const next = Number.isFinite(dist) ? dist : S.distT * factor;
  S.distT = Math.max(0.6, Math.min(8, next));
  invalidate();
}

export function setView(yaw, pitch, dist) {
  if (Number.isFinite(yaw)) S.yawT = yaw;
  if (Number.isFinite(pitch)) S.pitchT = Math.max(-80, Math.min(80, pitch));
  if (Number.isFinite(dist)) S.distT = Math.max(0.6, Math.min(8, dist));
  invalidate();
}
