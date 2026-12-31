/**
 * 真 AI 超分：Real-ESRGAN (realesr-general-x4v3, ONNX) 分块推理，替换原插值放大的路径。
 *
 * 设计要点：
 *  - 分块（tile 带 overlap）推理，避免 1080p 整帧输入把显存/内存打满；
 *  - 模型固定 4×，需要 2× 时先 4× 再交给 ffmpeg 缩到目标尺寸（比直接 2× 质量更稳）；
 *  - 权重缺失或推理失败时由调用方回退到原有 lanczos 路径，绝不产出"假超分"。
 */
import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

type OrtModule = typeof import('onnxruntime-node');

/** 单块边长与重叠像素：256 块在 RTX 3060 上约 60ms，重叠 8 像素消除拼接缝 */
const TILE = 256;
const OVERLAP = 8;

let ortCache: OrtModule | null = null;
let sessionCache: { key: string; session: import('onnxruntime-node').InferenceSession; provider: string } | null = null;

/**
 * 原生模块加载器：CJS 打包环境用 require，ESM 环境（tsx / 单测）没有 require，
 * 退到 createRequire，避免「本机跑得通、测试环境一加载就崩」。
 */
const nodeRequire: NodeRequire = typeof require === 'function'
  ? require
  : (createRequire(path.join(process.cwd(), 'index.js')) as NodeRequire);

function ort(): OrtModule {
  if (!ortCache) ortCache = nodeRequire('onnxruntime-node') as OrtModule;
  return ortCache;
}

/** 候选模型路径，按优先级排列；暴露出来是为了在错误信息里直接告诉用户该放哪 */
export function upscaleModelCandidates(): string[] {
  const fileName = path.join('realesr-general-x4v3', 'model.onnx');
  const roots = [
    process.env.QUANFRAME_MODEL_DIR || '',
    'F:\\DevCache\\models',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'QuanFrame', 'models') : '',
  ].filter(Boolean);
  return roots.map((root) => path.join(root, fileName));
}

export function upscaleModelAvailable(): boolean {
  return upscaleModelCandidates().some((candidate) => fs.existsSync(candidate));
}

function resolveModel(): string {
  for (const candidate of upscaleModelCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `缺少 AI 超分权重：请把 realesr-general-x4v3.onnx 放到 ${upscaleModelCandidates()[1] || 'F:\\DevCache\\models\\realesr-general-x4v3\\model.onnx'}`,
  );
}

async function getSession(): Promise<{ session: import('onnxruntime-node').InferenceSession; provider: string }> {
  const modelPath = resolveModel();
  if (sessionCache && sessionCache.key === modelPath) return sessionCache;
  const mod = ort();
  for (const provider of ['dml', 'cpu']) {
    try {
      const session = await mod.InferenceSession.create(modelPath, { executionProviders: [provider], graphOptimizationLevel: 'all' });
      await session.run({ [session.inputNames[0]]: new mod.Tensor('float32', new Float32Array(3 * 64 * 64).fill(0.5), [1, 3, 64, 64]) });
      sessionCache = { key: modelPath, session, provider };
      return sessionCache;
    } catch {
      // 继续降级
    }
  }
  throw new Error('AI 超分模型加载失败（DirectML 与 CPU 均不可用）');
}

function probe(file: string): Promise<{ width: number; height: number; fps: number; duration: number }> {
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
          const width = Number(stream.width) || 0;
          const height = Number(stream.height) || 0;
          const [num, den] = String(stream.r_frame_rate || '25/1').split('/').map(Number);
          const fps = den ? num / den : 25;
          if (!width || !height) return reject(new Error('视频没有可用的画面尺寸'));
          resolve({
            width,
            height,
            fps: Number.isFinite(fps) && fps > 0 ? fps : 25,
            duration: Number(parsed.format?.duration) || 0,
          });
        } catch (parseError) {
          reject(new Error('解析视频信息失败：' + (parseError as Error).message));
        }
      },
    );
  });
}

/** 单帧分块 4× 放大：tile 之间重叠 OVERLAP，拼接时裁掉重叠区 */
async function upscaleFrame(
  session: import('onnxruntime-node').InferenceSession,
  rgb: Buffer,
  width: number,
  height: number,
): Promise<Buffer> {
  const scale = 4;
  const outW = width * scale;
  const outH = height * scale;
  const out = Buffer.alloc(outW * outH * 3);
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const step = TILE - OVERLAP * 2;

  for (let ty = 0; ty < height; ty += step) {
    const tileH = Math.min(TILE, height - ty);
    const startY = Math.max(0, Math.min(height - tileH, ty - OVERLAP));
    for (let tx = 0; tx < width; tx += step) {
      const tileW = Math.min(TILE, width - tx);
      const startX = Math.max(0, Math.min(width - tileW, tx - OVERLAP));
      const data = new Float32Array(3 * tileW * tileH);
      for (let y = 0; y < tileH; y += 1) {
        let offset = ((startY + y) * width + startX) * 3;
        for (let x = 0; x < tileW; x += 1) {
          const index = y * tileW + x;
          data[index] = rgb[offset] / 255;
          data[tileW * tileH + index] = rgb[offset + 1] / 255;
          data[2 * tileW * tileH + index] = rgb[offset + 2] / 255;
          offset += 3;
        }
      }
      const result = await session.run({ [inputName]: new (ort().Tensor)('float32', data, [1, 3, tileH, tileW]) });
      const pixels = result[outputName].data as Float32Array;
      const planeSize = tileW * scale * tileH * scale;
      for (let y = 0; y < tileH * scale; y += 1) {
        const globalY = startY * scale + y;
        if (globalY >= outH) break;
        for (let x = 0; x < tileW * scale; x += 1) {
          const globalX = startX * scale + x;
          if (globalX >= outW) continue;
          const src = y * tileW * scale + x;
          const dst = (globalY * outW + globalX) * 3;
          out[dst] = Math.max(0, Math.min(255, Math.round(pixels[src] * 255)));
          out[dst + 1] = Math.max(0, Math.min(255, Math.round(pixels[planeSize + src] * 255)));
          out[dst + 2] = Math.max(0, Math.min(255, Math.round(pixels[2 * planeSize + src] * 255)));
        }
      }
    }
  }
  return out;
}

function writeAsync(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = stream.write(chunk, (err) => (err ? reject(err) : undefined));
    if (ok) resolve();
    else stream.once('drain', () => resolve());
  });
}

/**
 * 视频 AI 超分：factor=4 输出 4 倍，factor=2 先 4× 再缩到 2 倍。
 * 音轨原样复制，编码用 libx264 crf16 保住超分细节。
 */
export async function upscaleVideo(
  input: string,
  output: string,
  factor: 2 | 4,
  onProgress?: (percent: number) => void,
): Promise<{ width: number; height: number; frames: number; provider: string; factor: number }> {
  if (!fs.existsSync(input)) throw new Error(`源视频不存在：${input}`);
  const { width, height, fps, duration } = await probe(input);
  // 静态图片同样能被 ffprobe 读出宽高，用时长把"不是视频"的输入挡在推理之前
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('输入不是可解码的视频（未读到时长，可能是静态图片或损坏文件）');
  }
  const { session, provider } = await getSession();
  const outW = width * factor;
  const outH = height * factor;
  const totalFrames = Math.max(1, Math.round(duration * fps));
  fs.mkdirSync(path.dirname(output), { recursive: true });

  // fps_mode=passthrough：屏幕录制类素材是变帧率，默认的帧率转换会按时间戳补帧，
  // 10 帧的片段会被解出 19 帧，既让耗时虚高，又让输出时长和画面帧数对不上
  const decoder = spawn('ffmpeg', ['-v', 'error', '-i', input, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const encodeArgs = [
    '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width * 4}x${height * 4}`, '-r', String(fps), '-i', 'pipe:0',
    '-i', input,
  ];
  if (factor === 2) encodeArgs.push('-vf', `scale=${outW}:${outH}:flags=lanczos`);
  encodeArgs.push(
    '-map', '0:v:0', '-map', '1:a?',
    '-c:v', 'libx264', '-crf', '16', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy', '-movflags', '+faststart', output,
  );
  const encoder = spawn('ffmpeg', encodeArgs, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });

  let stderr = '';
  decoder.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  encoder.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const frameBytes = width * height * 3;
  let buffer = Buffer.alloc(0);
  let frames = 0;
  try {
    for await (const chunk of decoder.stdout as AsyncIterable<Buffer>) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      while (buffer.length >= frameBytes) {
        const frame = Buffer.from(buffer.subarray(0, frameBytes));
        buffer = buffer.subarray(frameBytes);
        const scaled = await upscaleFrame(session, frame, width, height);
        await writeAsync(encoder.stdin, scaled);
        frames += 1;
        if (onProgress && frames % 2 === 0) onProgress(Math.min(99, Math.round((frames / totalFrames) * 100)));
      }
    }
    encoder.stdin.end();
    await new Promise<void>((resolve, reject) => {
      encoder.once('close', (code) => (code === 0 ? resolve() : reject(new Error('FFmpeg 合成失败：' + stderr.slice(-400)))));
      encoder.once('error', reject);
    });
    if (!fs.existsSync(output)) throw new Error('超分完成但没有产出文件');
    return { width: outW, height: outH, frames, provider, factor };
  } finally {
    try {
      decoder.kill();
    } catch {
      /* 已退出 */
    }
    try {
      encoder.stdin.destroy();
    } catch {
      /* 已关闭 */
    }
  }
}
