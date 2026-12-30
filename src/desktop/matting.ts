/**
 * 发丝级视频抠像：RMBG-1.4 (ONNX) 逐帧推理 + FFmpeg 流式合成带 Alpha 的 ProRes 4444。
 *
 * 为什么不用色键：色键只能处理纯色背景，发丝/半透明边缘会整块抠掉。
 * 这里用分割模型出逐像素 alpha，保留半透明过渡，输出 4:4:4 带 Alpha 的母版画面。
 *
 * 权重不随安装包分发：按 QUANFRAME_MODEL_DIR → F:\DevCache\models → userData/models 依次查找。
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 模型输入边长（RMBG-1.4 固定 1024） */
const NET = 1024;

type OrtModule = typeof import('onnxruntime-node');

export interface MatteResult {
  width: number;
  height: number;
  fps: number;
  frames: number;
  provider: string;
}

let ortCache: OrtModule | null = null;
let sessionCache: { key: string; session: import('onnxruntime-node').InferenceSession; provider: string } | null = null;

function ort(): OrtModule {
  if (!ortCache) ortCache = require('onnxruntime-node') as OrtModule;
  return ortCache;
}

function modelCandidates(): string[] {
  const fileName = path.join('rmbg-1.4', 'model.onnx');
  const roots = [
    process.env.QUANFRAME_MODEL_DIR || '',
    'F:\\DevCache\\models',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'QuanFrame', 'models') : '',
  ].filter(Boolean);
  return roots.map((root) => path.join(root, fileName));
}

/** 找不到权重时给出可执行指引，而不是让推理直接崩 */
function resolveModel(): string {
  for (const candidate of modelCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `缺少发丝级抠像权重：请把 RMBG-1.4 的 onnx/model.onnx 放到 ${modelCandidates()[1] || 'F:\\DevCache\\models\\rmbg-1.4\\model.onnx'}（可用 hf-mirror.com 下载）`,
  );
}

async function getSession(): Promise<{ session: import('onnxruntime-node').InferenceSession; provider: string }> {
  const modelPath = resolveModel();
  if (sessionCache && sessionCache.key === modelPath) return sessionCache;
  const mod = ort();
  // 有显卡时优先 DirectML（RTX 3060 上 1024² 约 130ms/帧；纯 CPU 约 2.8s/帧）
  for (const provider of ['dml', 'cpu']) {
    try {
      const session = await mod.InferenceSession.create(modelPath, { executionProviders: [provider], graphOptimizationLevel: 'all' });
      sessionCache = { key: modelPath, session, provider };
      return sessionCache;
    } catch {
      // 该 provider 不可用时继续降级
    }
  }
  throw new Error('发丝级抠像模型加载失败（DirectML 与 CPU 均不可用）');
}

function probe(file: string): Promise<{ width: number; height: number; fps: number; duration: number }> {  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate:format=duration', '-of', 'json', file],
      { windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(new Error('读取视频信息失败：' + err.message));
        try {
          const parsed = JSON.parse(stdout);
          const stream = parsed.streams?.[0] || {};
          const width = Number(stream.width) || 0;
          const height = Number(stream.height) || 0;
          const duration = Number(parsed.format?.duration) || 0;
          const [num, den] = String(stream.r_frame_rate || '25/1').split('/').map(Number);
          const fps = den ? num / den : 25;
          if (!width || !height) return reject(new Error('视频没有可用的画面尺寸'));
          resolve({ width, height, fps: Number.isFinite(fps) && fps > 0 ? fps : 25, duration });
        } catch (parseError) {
          reject(new Error('解析视频信息失败：' + (parseError as Error).message));
        }
      },
    );
  });
}

/** RGBA 帧按面积平均缩到 1024×1024，输出归一化 CHW（mean 0.5 / std 1.0） */
function frameToInput(frame: Buffer, width: number, height: number): Float32Array {
  const out = new Float32Array(3 * NET * NET);
  const sx = width / NET;
  const sy = height / NET;
  for (let ty = 0; ty < NET; ty += 1) {
    const y0 = Math.floor(ty * sy);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((ty + 1) * sy)));
    for (let tx = 0; tx < NET; tx += 1) {
      const x0 = Math.floor(tx * sx);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((tx + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        let offset = (y * width + x0) * 4;
        for (let x = x0; x < x1; x += 1) {
          r += frame[offset];
          g += frame[offset + 1];
          b += frame[offset + 2];
          offset += 4;
          count += 1;
        }
      }
      const index = ty * NET + tx;
      out[index] = (r / count / 255 - 0.5) / 1.0;
      out[NET * NET + index] = (g / count / 255 - 0.5) / 1.0;
      out[2 * NET * NET + index] = (b / count / 255 - 0.5) / 1.0;
    }
  }
  return out;
}

function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

/** 把 1024² 的 alpha 双线性放大到原尺寸，写进帧的 alpha 通道 */
function applyMask(frame: Buffer, logits: Float32Array, width: number, height: number): void {
  const sx = NET / width;
  const sy = NET / height;
  for (let y = 0; y < height; y += 1) {
    const fy = Math.min(NET - 1, y * sy);
    const y0 = Math.floor(fy);
    const y1 = Math.min(NET - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < width; x += 1) {
      const fx = Math.min(NET - 1, x * sx);
      const x0 = Math.floor(fx);
      const x1 = Math.min(NET - 1, x0 + 1);
      const wx = fx - x0;
      const v00 = logits[y0 * NET + x0];
      const v01 = logits[y0 * NET + x1];
      const v10 = logits[y1 * NET + x0];
      const v11 = logits[y1 * NET + x1];
      const top = v00 * (1 - wx) + v01 * wx;
      const bottom = v10 * (1 - wx) + v11 * wx;
      const alpha = sigmoid(top * (1 - wy) + bottom * wy);
      frame[(y * width + x) * 4 + 3] = Math.max(0, Math.min(255, Math.round(alpha * 255)));
    }
  }
}

function writeAsync(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = stream.write(chunk, (err) => (err ? reject(err) : undefined));
    if (ok) resolve();
    else stream.once('drain', () => resolve());
  });
}

/**
 * 逐帧抠像并合成带 Alpha 的 ProRes 4444（MOV）。
 * 音轨直接从原片复制，不做重编码。
 */
export async function matteVideo(input: string, output: string, onProgress?: (percent: number) => void): Promise<MatteResult> {
  if (!fs.existsSync(input)) throw new Error(`源视频不存在：${input}`);
  const { width, height, fps, duration } = await probe(input);
  // 静态图片也能被 ffprobe 读出宽高，必须用时长把"不是视频"的输入挡在推理之前
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('输入不是可解码的视频（未读到时长，可能是静态图片或损坏文件）');
  }
  const { session, provider } = await getSession();
  const frameBytes = width * height * 4;
  const totalFrames = Math.max(1, Math.round(duration * fps));
  fs.mkdirSync(path.dirname(output), { recursive: true });

  const decoder = spawn('ffmpeg', ['-v', 'error', '-i', input, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const encoder = spawn(
    'ffmpeg',
    [
      '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
      '-i', input,
      '-map', '0:v:0', '-map', '1:a?',
      '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le',
      '-c:a', 'copy', '-movflags', '+faststart',
      output,
    ],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] },
  );

  let stderr = '';
  decoder.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  encoder.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  let buffer = Buffer.alloc(0);
  let frames = 0;

  try {
    for await (const chunk of decoder.stdout as AsyncIterable<Buffer>) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      while (buffer.length >= frameBytes) {
        const frame = Buffer.from(buffer.subarray(0, frameBytes));
        buffer = buffer.subarray(frameBytes);
        const tensor = new (ort().Tensor)('float32', frameToInput(frame, width, height), [1, 3, NET, NET]);
        const result = await session.run({ [inputName]: tensor });
        applyMask(frame, result[outputName].data as Float32Array, width, height);
        await writeAsync(encoder.stdin, frame);
        frames += 1;
        if (onProgress && frames % 3 === 0) onProgress(Math.min(99, Math.round((frames / totalFrames) * 100)));
      }
    }
    encoder.stdin.end();
    await new Promise<void>((resolve, reject) => {
      encoder.once('close', (code) => (code === 0 ? resolve() : reject(new Error('FFmpeg 合成失败：' + stderr.slice(-400)))));
      encoder.once('error', reject);
    });
    if (!fs.existsSync(output)) throw new Error('抠像完成但没有产出文件');
    return { width, height, fps: Number(fps.toFixed(3)), frames, provider };
  } finally {
    try {
      decoder.kill();
    } catch {
      /* 进程可能已退出 */
    }
    try {
      encoder.stdin.destroy();
    } catch {
      /* 已关闭 */
    }
  }
}
