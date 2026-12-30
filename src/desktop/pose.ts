/**
 * 深度动作捕捉（本地段）：DWPose 逐帧提取骨架并落盘 skeleton.json。
 *
 * 两级管线（与官方 DWPose 一致）：
 *  1) YOLOX-L 检测人物框（640×640，解码 80/40/20 三个 stride + NMS）；
 *  2) 按人物框裁剪并缩放到 288×384 送入 DWPose，SimCC 头输出 simcc_x/simcc_y，
 *     对每条坐标轴取 argmax 后再除以 split_ratio=2 得到关键点像素坐标。
 * 输出 133 个全身关键点（含面部与双手），坐标系为原始帧像素。
 *
 * 本段只做"提取与落盘"，不下发到视频服务商：是否驱动生成取决于下游是否支持 reference video。
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

type OrtModule = typeof import('onnxruntime-node');

const DET_SIZE = 640;
const DET_STRIDES = [8, 16, 32];
const POSE_W = 288;
const POSE_H = 384;
const SPLIT_RATIO = 2;
const KPTS = 133;
/** 人物检测阈值与 NMS IoU 阈值 */
const DET_SCORE = 0.55;
const NMS_IOU = 0.5;
/** 只保留与最高分相近的框，过滤背景误检（同帧最高分 × 0.6） */
const REL_SCORE = 0.75;
/** 单帧最多保留的检测人数，避免舞台场景爆量拖慢速度 */
const MAX_PERSONS = 5;

let ortCache: OrtModule | null = null;
let detCache: { session: import('onnxruntime-node').InferenceSession; provider: string } | null = null;
let poseCache: { session: import('onnxruntime-node').InferenceSession; provider: string } | null = null;

function ort(): OrtModule {
  if (!ortCache) ortCache = require('onnxruntime-node') as OrtModule;
  return ortCache;
}

function modelDir(): string {
  const roots = [
    process.env.QUANFRAME_MODEL_DIR || '',
    'F:\\DevCache\\models',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'QuanFrame', 'models') : '',
  ].filter(Boolean);
  for (const root of roots) {
    const dir = path.join(root, 'dwpose');
    if (fs.existsSync(path.join(dir, 'yolox_l.onnx')) && fs.existsSync(path.join(dir, 'dw-ll_ucoco_384.onnx'))) return dir;
  }
  throw new Error('缺少 DWPose 权重：请把 yolox_l.onnx 与 dw-ll_ucoco_384.onnx 放到 F:\\DevCache\\models\\dwpose\\（hf-mirror.com/yzd-v/DWPose）');
}

async function loadSession(file: string, cache: 'det' | 'pose') {
  const existing = cache === 'det' ? detCache : poseCache;
  if (existing) return existing;
  const mod = ort();
  for (const provider of ['dml', 'cpu']) {
    try {
      const session = await mod.InferenceSession.create(file, { executionProviders: [provider], graphOptimizationLevel: 'all' });
      const entry = { session, provider };
      if (cache === 'det') detCache = entry;
      else poseCache = entry;
      return entry;
    } catch {
      // 降级
    }
  }
  throw new Error(`DWPose 子模型加载失败：${path.basename(file)}`);
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
}

/** 整帧缩放到 640×640（拉伸，YOLOX 常规做法）。注意：该导出的检测模型要 0..255 原始像素，不做归一化 */
function frameToDetInput(rgb: Buffer, width: number, height: number): Float32Array {
  const data = new Float32Array(3 * DET_SIZE * DET_SIZE);
  for (let ty = 0; ty < DET_SIZE; ty += 1) {
    const sy = Math.min(height - 1, Math.floor((ty * height) / DET_SIZE));
    for (let tx = 0; tx < DET_SIZE; tx += 1) {
      const sx = Math.min(width - 1, Math.floor((tx * width) / DET_SIZE));
      const src = (sy * width + sx) * 3;
      const index = ty * DET_SIZE + tx;
      data[index] = rgb[src];
      data[DET_SIZE * DET_SIZE + index] = rgb[src + 1];
      data[2 * DET_SIZE * DET_SIZE + index] = rgb[src + 2];
    }
  }
  return data;
}

function iou(a: Box, b: Box): number {
  const ax2 = a.x + a.w;
  const ay2 = a.y + a.h;
  const bx2 = b.x + b.w;
  const by2 = b.y + b.h;
  const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(ay2, by2) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** 包含度：较小的框被较大框覆盖的比例，用于压制同一人身上的"半身""局部"重复框 */
function containment(a: Box, b: Box): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const small = Math.min(a.w * a.h, b.w * b.h);
  return small > 0 ? inter / small : 0;
}

/** 解码 YOLOX 原始头输出 [1,8400,85]：cx/cy 为格内偏移（0..1），w/h 为 exp 后乘 stride */
function decodeDetections(out: Float32Array, width: number, height: number): Box[] {
  const boxes: Box[] = [];
  let index = 0;
  for (const stride of DET_STRIDES) {
    const grid = DET_SIZE / stride;
    for (let gy = 0; gy < grid; gy += 1) {
      for (let gx = 0; gx < grid; gx += 1) {
        const base = index * 85;
        const obj = out[base + 4];
        // DWPose 导出的 YOLOX 头：obj 已过 sigmoid，取值 (0,1)；obj 退化时退回 person 类分数
        const clsScore = out[base + 5];
        const score = obj > 1e-4 ? obj * clsScore : clsScore;
        if (score < DET_SCORE) {
          index += 1;
          continue;
        }
        const cx = (out[base] + gx) * stride;
        const cy = (out[base + 1] + gy) * stride;
        const bw = Math.exp(out[base + 2]) * stride;
        const bh = Math.exp(out[base + 3]) * stride;
        // 检测坐标基于 640×640，需要还原到原帧像素
        const sx = width / DET_SIZE;
        const sy = height / DET_SIZE;
        boxes.push({
          x: (cx - bw / 2) * sx,
          y: (cy - bh / 2) * sy,
          w: bw * sx,
          h: bh * sy,
          score,
        });
        index += 1;
      }
    }
  }
  boxes.sort((a, b) => b.score - a.score);
  const kept: Box[] = [];
  const floor = (boxes[0]?.score || 0) * REL_SCORE;
  for (const box of boxes) {
    if (kept.length >= MAX_PERSONS) break;
    if (box.score < floor) break;
    if (kept.every((item) => iou(item, box) < NMS_IOU && containment(item, box) < 0.7)) kept.push(box);
  }
  return kept;
}

/** 按人物框裁剪 + 缩放到 288×384（与 DWPose 训练口径一致，宽高直接拉伸） */
function cropToPoseInput(rgb: Buffer, width: number, height: number, box: Box): { data: Float32Array } {
  const data = new Float32Array(3 * POSE_H * POSE_W);
  for (let ty = 0; ty < POSE_H; ty += 1) {
    const sy = Math.max(0, Math.min(height - 1, Math.round(box.y + (ty * box.h) / POSE_H)));
    for (let tx = 0; tx < POSE_W; tx += 1) {
      const sx = Math.max(0, Math.min(width - 1, Math.round(box.x + (tx * box.w) / POSE_W)));
      const src = (sy * width + sx) * 3;
      const index = ty * POSE_W + tx;
      data[index] = rgb[src] / 255;
      data[POSE_H * POSE_W + index] = rgb[src + 1] / 255;
      data[2 * POSE_H * POSE_W + index] = rgb[src + 2] / 255;
    }
  }
  return { data };
}

/** SimCC 解码：每条轴取 argmax，除以 split_ratio 得到输入图坐标，再映射回原帧 */
function decodeKeypoints(simccX: Float32Array, simccY: Float32Array, box: Box): number[][] {
  const points: number[][] = [];
  for (let k = 0; k < KPTS; k += 1) {
    const rowX = k * (POSE_W * SPLIT_RATIO);
    const rowY = k * (POSE_H * SPLIT_RATIO);
    let bestX = 0;
    let bestXV = -Infinity;
    for (let x = 0; x < POSE_W * SPLIT_RATIO; x += 1) {
      const value = simccX[rowX + x];
      if (value > bestXV) {
        bestXV = value;
        bestX = x;
      }
    }
    let bestY = 0;
    let bestYV = -Infinity;
    for (let y = 0; y < POSE_H * SPLIT_RATIO; y += 1) {
      const value = simccY[rowY + y];
      if (value > bestYV) {
        bestYV = value;
        bestY = y;
      }
    }
    const px = bestX / SPLIT_RATIO;
    const py = bestY / SPLIT_RATIO;
    points.push([
      Number((box.x + (px / POSE_W) * box.w).toFixed(2)),
      Number((box.y + (py / POSE_H) * box.h).toFixed(2)),
      Number(Math.min(bestXV, bestYV).toFixed(4)),
    ]);
  }
  return points;
}

function probeVideo(file: string): Promise<{ width: number; height: number; fps: number; duration: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate:format=duration', '-of', 'json', file],
      { windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(new Error('读取视频信息失败：' + err.message));
        try {
          const parsed = JSON.parse(stdout);
          const stream = parsed.streams?.[0] || {};
          const [num, den] = String(stream.r_frame_rate || '25/1').split('/').map(Number);
          resolve({
            width: Number(stream.width) || 0,
            height: Number(stream.height) || 0,
            fps: den ? num / den : 25,
            duration: Number(parsed.format?.duration) || 0,
          });
        } catch (parseError) {
          reject(new Error('解析视频信息失败：' + (parseError as Error).message));
        }
      },
    );
  });
}

export interface SkeletonResult {
  jsonPath: string;
  frames: number;
  persons: number;
  keypointCount: number;
  provider: string;
}

/**
 * 逐帧提取骨架并写入 skeleton.json。
 * 结构：{ source, width, height, fps, keypointCount, frames:[{ index, time, persons:[{bbox,score,keypoints:[[x,y,score]...]} ] }] }
 */
export async function extractSkeleton(
  input: string,
  outputDir: string,
  onProgress?: (percent: number) => void,
): Promise<SkeletonResult> {
  if (!fs.existsSync(input)) throw new Error(`源视频不存在：${input}`);
  const dir = modelDir();
  const det = await loadSession(path.join(dir, 'yolox_l.onnx'), 'det');
  const pose = await loadSession(path.join(dir, 'dw-ll_ucoco_384.onnx'), 'pose');
  const { width, height, fps, duration } = await probeVideo(input);
  if (!width || !height) throw new Error('视频没有可用的画面尺寸');
  const totalFrames = Math.max(1, Math.round(duration * fps));
  fs.mkdirSync(outputDir, { recursive: true });

  const decoder = spawn('ffmpeg', ['-v', 'error', '-i', input, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  decoder.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const frameBytes = width * height * 3;
  let buffer = Buffer.alloc(0);
  let index = 0;
  let personTotal = 0;
  const frames: Array<{ index: number; time: number; persons: Array<{ bbox: number[]; score: number; keypoints: number[][] }> }> = [];

  try {
    for await (const chunk of decoder.stdout as AsyncIterable<Buffer>) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      while (buffer.length >= frameBytes) {
        const frame = buffer.subarray(0, frameBytes);
        buffer = buffer.subarray(frameBytes);

        const detTensor = new (ort().Tensor)('float32', frameToDetInput(frame, width, height), [1, 3, DET_SIZE, DET_SIZE]);
        const detOut = await det.session.run({ [det.session.inputNames[0]]: detTensor });
        const boxes = decodeDetections(detOut[det.session.outputNames[0]].data as Float32Array, width, height);

        const persons: Array<{ bbox: number[]; score: number; keypoints: number[][] }> = [];
        for (const box of boxes) {
          const { data } = cropToPoseInput(frame, width, height, box);
          const poseOut = await pose.session.run({ [pose.session.inputNames[0]]: new (ort().Tensor)('float32', data, [1, 3, POSE_H, POSE_W]) });
          const simccX = poseOut['simcc_x'].data as Float32Array;
          const simccY = poseOut['simcc_y'].data as Float32Array;
          persons.push({
            bbox: [Number(box.x.toFixed(1)), Number(box.y.toFixed(1)), Number(box.w.toFixed(1)), Number(box.h.toFixed(1))],
            score: Number(box.score.toFixed(4)),
            keypoints: decodeKeypoints(simccX, simccY, box),
          });
        }
        personTotal += persons.length;
        frames.push({ index, time: Number((index / fps).toFixed(3)), persons });
        index += 1;
        if (onProgress && index % 3 === 0) onProgress(Math.min(99, Math.round((index / totalFrames) * 100)));
      }
    }
  } finally {
    try {
      decoder.kill();
    } catch {
      /* 已退出 */
    }
  }
  if (!index) throw new Error('视频里没有可处理的帧：' + stderr.slice(-200));

  const jsonPath = path.join(outputDir, `skeleton-${Date.now()}.json`);
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({ source: path.basename(input), width, height, fps: Number(fps.toFixed(3)), keypointCount: KPTS, provider: det.provider, frames }, null, 0),
    'utf8',
  );
  return { jsonPath, frames: index, persons: personTotal, keypointCount: KPTS, provider: det.provider };
}
