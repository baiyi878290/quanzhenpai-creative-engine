/**
 * 3D-BOX 高斯泼溅背景位
 *
 * 只做背景：把 `.splat`（antimatter15 格式，32 字节/点）或 3DGS 的 `.ply`
 * （binary_little_endian，含 f_dc_0..2 / opacity / scale_0..2 / rot_0..3）解析成点云，
 * 用加色柔边点精灵铺在空间盒后面。
 *
 * 这是**近似渲染**，不是研究级实现：不做球谐高阶、不做按深度的泼溅排序，
 * 只保留「颜色 + 半透明柔边 + 尺寸随距离衰减」。作为背景足够，匹配不到成片像素级还原。
 *
 * 没有泼溅文件时静默跳过：不建对象、不进 state，也不报错打扰用户。
 */
import * as THREE from 'three';
import S from './state.js';

const SH_C0 = 0.28209479177387814;

let points = null;
let meta = { count: 0, format: '', name: '' };

const sigmoid = (x) => 1 / (1 + Math.exp(-x));

/** .splat：position 3×f32、scale 3×f32、color 4×u8、rotation 4×u8，共 32 字节 */
function parseSplat(buffer) {
  if (buffer.byteLength % 32 !== 0) throw new Error(`.splat 长度 ${buffer.byteLength} 不是 32 的倍数`);
  const count = buffer.byteLength / 32;
  const view = new DataView(buffer);
  const out = { count, position: new Float32Array(count * 3), size: new Float32Array(count), color: new Float32Array(count * 3), alpha: new Float32Array(count) };
  for (let i = 0; i < count; i += 1) {
    const base = i * 32;
    out.position[i * 3] = view.getFloat32(base, true);
    out.position[i * 3 + 1] = view.getFloat32(base + 4, true);
    out.position[i * 3 + 2] = view.getFloat32(base + 8, true);
    const sx = Math.exp(view.getFloat32(base + 12, true));
    const sy = Math.exp(view.getFloat32(base + 16, true));
    const sz = Math.exp(view.getFloat32(base + 20, true));
    out.size[i] = (sx + sy + sz) / 3;
    out.color[i * 3] = view.getUint8(base + 24) / 255;
    out.color[i * 3 + 1] = view.getUint8(base + 25) / 255;
    out.color[i * 3 + 2] = view.getUint8(base + 26) / 255;
    out.alpha[i] = view.getUint8(base + 27) / 255;
  }
  return out;
}

/** 3DGS 的 .ply：只认 binary_little_endian，属性按表头偏移读取 */
function parsePly(buffer) {
  const bytes = new Uint8Array(buffer);
  const headerLimit = Math.min(bytes.length, 1 << 16);
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, headerLimit));
  const end = text.indexOf('end_header');
  if (end < 0) throw new Error('PLY 缺少 end_header');
  const header = text.slice(0, end).split(/\r?\n/);
  if (!header.some((line) => /format\s+binary_little_endian/i.test(line))) {
    throw new Error('只支持 binary_little_endian 的 PLY（3DGS 常见格式）');
  }
  const props = [];
  let count = 0;
  let inVertex = false;
  for (const line of header) {
    const item = line.trim();
    if (/^element\s+vertex\s+/i.test(item)) {
      count = Number(item.split(/\s+/)[2]) || 0;
      inVertex = true;
      continue;
    }
    if (/^element\s+/i.test(item)) {
      inVertex = false;
      continue;
    }
    if (inVertex && /^property\s+/i.test(item)) props.push(item.split(/\s+/).pop());
  }
  if (!count) throw new Error('PLY 里没有顶点');
  const index = (name) => props.indexOf(name);
  const need = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2'];
  const missing = need.filter((name) => index(name) < 0);
  if (missing.length) throw new Error(`PLY 缺少高斯泼溅属性：${missing.join(', ')}（这是普通网格 PLY？）`);
  const stride = props.length * 4;
  const start = text.indexOf('end_header') + 'end_header'.length + 1;
  if (start + count * stride > bytes.length) throw new Error('PLY 数据长度不足，文件可能被截断');
  const view = new DataView(buffer);

  const out = { count, position: new Float32Array(count * 3), size: new Float32Array(count), color: new Float32Array(count * 3), alpha: new Float32Array(count) };
  const at = (i, name) => view.getFloat32(start + i * stride + index(name) * 4, true);
  for (let i = 0; i < count; i += 1) {
    out.position[i * 3] = at(i, 'x');
    out.position[i * 3 + 1] = at(i, 'y');
    out.position[i * 3 + 2] = at(i, 'z');
    const sx = Math.exp(at(i, 'scale_0'));
    const sy = Math.exp(at(i, 'scale_1'));
    const sz = Math.exp(at(i, 'scale_2'));
    out.size[i] = (sx + sy + sz) / 3;
    out.color[i * 3] = Math.min(1, Math.max(0, 0.5 + SH_C0 * at(i, 'f_dc_0')));
    out.color[i * 3 + 1] = Math.min(1, Math.max(0, 0.5 + SH_C0 * at(i, 'f_dc_1')));
    out.color[i * 3 + 2] = Math.min(1, Math.max(0, 0.5 + SH_C0 * at(i, 'f_dc_2')));
    out.alpha[i] = sigmoid(at(i, 'opacity'));
  }
  return out;
}

function material() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
    uniforms: { uScale: { value: 1 } },
    vertexShader: `
      attribute float aSize;
      attribute float aAlpha;
      attribute vec3 aColor;
      uniform float uScale;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vColor = aColor;
        vAlpha = aAlpha;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = max(1.0, aSize * uScale * (900.0 / max(0.05, -mv.z)));
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - vec2(0.5);
        float r = length(d);
        if (r > 0.5) discard;
        gl_FragColor = vec4(vColor, vAlpha * smoothstep(0.5, 0.12, r));
      }
    `,
  });
}

function build(data, scale) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
  geometry.setAttribute('aSize', new THREE.BufferAttribute(data.size, 1));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(data.color, 3));
  geometry.setAttribute('aAlpha', new THREE.BufferAttribute(data.alpha, 1));
  const mesh = new THREE.Points(geometry, material());
  mesh.material.uniforms.uScale.value = Math.min(20, Math.max(0.05, Number(scale) || 1));
  mesh.name = 'splat';
  // 背景层：先画、接受卡片遮挡，不写深度
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;
  return mesh;
}

function decode(base64) {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** 打开视口后把已有背景挂回新场景；关窗不清数据，重开还能用 */
export function mountSplat() {
  if (!points || !S.scene) return;
  if (points.parent !== S.scene) S.scene.add(points);
}

export function splatState() {
  if (!points) return { active: false, count: 0, format: '', name: '' };
  return { active: true, ...meta };
}

/** 加载：只接受字节（base64），本地路径与远端 URL 都由主进程读好后传字节 */
export function loadSplat(p) {
  const name = String(p.name || '');
  const format = String(p.format || (name.toLowerCase().endsWith('.ply') ? 'ply' : 'splat'));
  if (!p.base64) return { ok: false, error: '缺少 base64 字节（主进程未读到文件？）' };
  const buffer = decode(String(p.base64));
  const data = format === 'ply' ? parsePly(buffer) : parseSplat(buffer);
  if (!data.count) return { ok: false, error: '泼溅文件里没有点' };
  if (points) clearSplat();
  points = build(data, p.scale);
  meta = { count: data.count, format, name };
  if (!S.scene) return { ok: false, error: '3D-BOX 未打开' };
  S.scene.add(points);
  return { ok: true, count: data.count, format, name };
}

export function clearSplat() {
  if (!points) return { ok: true, cleared: false };
  if (points.parent) points.parent.remove(points);
  points.geometry.dispose();
  points.material.dispose();
  points = null;
  meta = { count: 0, format: '', name: '' };
  return { ok: true, cleared: true };
}
