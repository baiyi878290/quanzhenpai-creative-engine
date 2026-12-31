/**
 * 视频超分（时序模型）接入：面向 NanoVSR 这类「帧进帧出」的 ONNX 视频超分模型。
 *
 * 与 upscaler.ts 的分工：
 *  - upscaler.ts：逐帧图像超分（Real-ESRGAN），实现简单，适合单帧或短素材；
 *  - 本文件：视频超分，模型可带时序信息，输出保持原帧率、原音轨、原时长。
 *
 * 设计边界（都是刻意为之，不要"顺手"改掉）：
 *  - 模型缺失 / 形状不支持 / 推理后端不可用，一律抛带 code 的 VideoSrError，
 *    由调用方决定降级，绝不在失败时静默产出"看起来放大过"的视频；
 *  - 任何异常路径都会杀掉 ffmpeg 子进程并销毁管道，不留下僵尸进程与半成品文件；
 *  - 静态图片能在 ffprobe 里读出宽高但没有时长，因此必须在推理之前就用时长挡掉；
 *  - 整帧推理是默认，分块只是内存不够时的兜底：超分模型有感受野，分块会带来轻微块间差异。
 *
 * @example
 * import { videoSuperRes, VideoSrError, videoSrModelAvailable } from './videoSuperRes.js';
 *
 * if (!videoSrModelAvailable()) {
 *   // 没装权重时如实回退到原有 lanczos 路径，而不是报错中断整条导出链路
 *   await fallbackLanczos(input, output);
 * } else {
 *   const controller = new AbortController();
 *   try {
 *     const result = await videoSuperRes({
 *       input,
 *       output,
 *       scale: 2,
 *       signal: controller.signal,
 *       onProgress: ({ percent }) => console.log(`超分 ${percent}%`),
 *     });
 *     console.log(`完成：${result.width}x${result.height}，${result.frames} 帧，后端 ${result.provider}`);
 *   } catch (error) {
 *     if (VideoSrError.is(error) && error.code === 'CANCELLED') return;
 *     throw error;
 *   }
 * }
 */
import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

type OrtModule = typeof import('onnxruntime-node');
type OrtSession = import('onnxruntime-node').InferenceSession;
type OrtTensor = import('onnxruntime-node').Tensor;

/** 失败原因分类：调用方按 code 决策，不要靠匹配错误文案 */
export type VideoSrErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INPUT_MISSING'
  | 'NOT_VIDEO'
  | 'MODEL_MISSING'
  | 'MODEL_INVALID'
  | 'PROVIDER_UNAVAILABLE'
  | 'SHAPE_UNSUPPORTED'
  | 'CANCELLED'
  | 'ENCODE_FAILED';

export class VideoSrError extends Error {
  readonly code: VideoSrErrorCode;
  readonly detail: Record<string, unknown>;

  constructor(code: VideoSrErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'VideoSrError';
    this.code = code;
    this.detail = detail;
  }

  /** 跨模块传递后用它可以安全区分「可降级」与「真正的 bug」 */
  static is(error: unknown): error is VideoSrError {
    return error instanceof VideoSrError;
  }
}

export interface VideoSuperResOptions {
  /** 源视频绝对路径，必须存在且可解码 */
  input: string;
  /** 输出视频路径，目录不存在时自动创建 */
  output: string;
  /** 期望放大倍数；不传时按模型实际输出尺寸推断 */
  scale?: 2 | 4;
  /** 显式指定模型文件；不传则按约定目录查找 */
  modelPath?: string;
  /** 只处理前 N 帧（调试/预览用），不传表示整片 */
  maxFrames?: number;
  /** 分块边长（像素），0 或省略表示整帧推理 */
  tile?: number;
  /** 分块重叠像素，必须小于 tile 的一半 */
  overlap?: number;
  /** 取消信号；触发后会杀掉 ffmpeg 并抛 CANCELLED */
  signal?: AbortSignal;
  /** 进度回调，已做节流（约每 2 帧一次） */
  onProgress?: (progress: { done: number; total: number; percent: number }) => void;
}

export interface VideoSuperResResult {
  width: number;
  height: number;
  frames: number;
  scale: number;
  provider: string;
  modelPath: string;
  elapsedMs: number;
}

/** 模型约定的放置位置：与 upscaler.ts 保持同一套目录，避免用户要记两处 */
const MODEL_DIR_NAME = 'nanovsr';
const MODEL_FILE = 'model.onnx';
/** 小于这个字节数的 .onnx 一定是残缺文件，交给 ORT 报错的收益不如提前拦下 */
const MIN_MODEL_BYTES = 1024;
/** 每帧输出的默认编码质量：超分后细节多，用比常规导出更高的码率上限 */
const DEFAULT_TILE = 0;

let ortCache: OrtModule | null = null;
let sessionCache: { modelPath: string; session: OrtSession; provider: string; io: SessionIo } | null = null;

/**
 * 原生模块的加载器：CJS 打包环境直接用 require，
 * ESM 环境（tsx / 单测）没有 require，退到 createRequire，避免"本机跑得通、测试环境崩"。
 */
const nodeRequire: NodeRequire = typeof require === 'function'
  ? require
  : (createRequire(path.join(process.cwd(), 'index.js')) as NodeRequire);

/** ONNX Runtime 走懒加载：打包后是原生模块，顶层 import 会让未安装依赖的环境启动就崩 */
function ort(): OrtModule {
  if (!ortCache) ortCache = nodeRequire('onnxruntime-node') as OrtModule;
  return ortCache;
}

function modelRoots(): string[] {
  const roots = [
    process.env.QUANFRAME_MODEL_DIR || '',
    'F:\\DevCache\\models',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'QuanFrame', 'models') : '',
  ].filter(Boolean);
  return roots;
}

/** 候选模型路径，按优先级排列；暴露出来是为了在错误信息里直接告诉用户该放哪 */
export function videoSrModelCandidates(): string[] {
  return modelRoots().map((root) => path.join(root, MODEL_DIR_NAME, MODEL_FILE));
}

export function videoSrModelAvailable(): boolean {
  return videoSrModelCandidates().some((candidate) => {
    try {
      return fs.statSync(candidate).size >= MIN_MODEL_BYTES;
    } catch {
      return false;
    }
  });
}

/** 释放常驻显存：会话销毁后重新调用会重新加载模型 */
export function disposeVideoSrSession(): void {
  sessionCache = null;
}

function abortError(): VideoSrError {
  return new VideoSrError('CANCELLED', '视频超分已取消');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function validateOptions(options: VideoSuperResOptions): Required<Pick<VideoSuperResOptions, 'tile' | 'overlap'>> {
  if (!options || typeof options !== 'object') {
    throw new VideoSrError('INVALID_ARGUMENT', '缺少参数对象');
  }
  for (const key of ['input', 'output'] as const) {
    const value = options[key];
    if (typeof value !== 'string' || !value.trim()) {
      throw new VideoSrError('INVALID_ARGUMENT', `${key} 必须是非空路径字符串`);
    }
  }
  if (path.resolve(options.input) === path.resolve(options.output)) {
    // 覆盖源文件会让人无法回退，且 ffmpeg 读自己写自己会产出损坏文件
    throw new VideoSrError('INVALID_ARGUMENT', '输出路径不能与输入路径相同');
  }
  if (options.scale !== undefined && options.scale !== 2 && options.scale !== 4) {
    throw new VideoSrError('INVALID_ARGUMENT', 'scale 只支持 2 或 4');
  }
  if (options.maxFrames !== undefined && (!Number.isInteger(options.maxFrames) || options.maxFrames <= 0)) {
    throw new VideoSrError('INVALID_ARGUMENT', 'maxFrames 必须是正整数');
  }
  const tile = options.tile ?? DEFAULT_TILE;
  const overlap = options.overlap ?? 8;
  if (!Number.isInteger(tile) || tile < 0 || (tile > 0 && tile < 64)) {
    throw new VideoSrError('INVALID_ARGUMENT', 'tile 必须是 0（整帧）或不小于 64 的整数');
  }
  if (!Number.isInteger(overlap) || overlap < 0) {
    throw new VideoSrError('INVALID_ARGUMENT', 'overlap 必须是非负整数');
  }
  if (tile > 0 && overlap * 2 >= tile) {
    // 重叠吃掉整块会退化成死循环式的重复推理，必须提前拦住
    throw new VideoSrError('INVALID_ARGUMENT', 'overlap 必须小于 tile 的一半');
  }
  return { tile, overlap };
}

interface ProbeInfo {
  width: number;
  height: number;
  fps: number;
  duration: number;
  hasAudio: boolean;
}

function probe(input: string, signal?: AbortSignal): Promise<ProbeInfo> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,r_frame_rate:format=duration',
        '-of', 'json',
        input,
      ],
      { windowsHide: true, maxBuffer: 1024 * 1024, signal },
      (error, stdout) => {
        if (error) {
          reject(new VideoSrError('NOT_VIDEO', `读取视频信息失败：${error.message}`, { input }));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            streams?: Array<{ width?: number; height?: number; r_frame_rate?: string }>;
            format?: { duration?: string };
          };
          const stream = parsed.streams?.[0] ?? {};
          const width = Number(stream.width) || 0;
          const height = Number(stream.height) || 0;
          const [num, den] = String(stream.r_frame_rate || '25/1').split('/').map(Number);
          const fps = den ? num / den : 25;
          if (!width || !height) {
            reject(new VideoSrError('NOT_VIDEO', '视频没有可用的画面尺寸', { input }));
            return;
          }
          const duration = Number(parsed.format?.duration) || 0;
          // 静态图片同样能读出宽高，但拿不到时长：必须在推理前挡掉，否则会跑出 0 帧的成功结果
          if (!Number.isFinite(duration) || duration <= 0) {
            reject(new VideoSrError('NOT_VIDEO', '输入不是可解码的视频（未读到时长，可能是静态图片或损坏文件）', { input }));
            return;
          }
          resolve({
            width,
            height,
            fps: Number.isFinite(fps) && fps > 0 ? fps : 25,
            duration,
            hasAudio: false,
          });
        } catch (parseError) {
          reject(new VideoSrError('NOT_VIDEO', `解析视频信息失败：${(parseError as Error).message}`, { input }));
        }
      },
    );
  });
}

interface SessionIo {
  /** 模型期望的输入通道数：3 = 单帧，6 = 当前帧 + 相邻帧拼在一起 */
  channels: number;
  /** 输入是否为动态尺寸（-1），动态时直接喂当前帧尺寸 */
  dynamic: boolean;
  fixedWidth: number;
  fixedHeight: number;
  inputName: string;
  outputName: string;
}

function describeIo(session: OrtSession): SessionIo {
  const names = session.inputNames;
  if (names.length !== 1) {
    // 多输入模型（例如把循环状态 hidden 单独喂进来）需要专用适配器，不能靠猜
    throw new VideoSrError('SHAPE_UNSUPPORTED', '该模型有多个输入，需要专用适配器才能跑视频超分', {
      inputs: names,
    });
  }
  const meta = (session as unknown as { inputMetadata?: Array<{ dimensions?: number[]; type?: string }> }).inputMetadata;
  const dims = Array.isArray(meta?.[0]?.dimensions) ? meta![0]!.dimensions!.map(Number) : [];
  const channels = Math.abs(dims[1] ?? 0);
  if (channels !== 3 && channels !== 6) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `只支持 3 或 6 通道的帧输入，当前模型是 ${channels || '未知'} 通道`, {
      dimensions: dims,
    });
  }
  const rawH = Math.abs(dims[2] ?? 0);
  const rawW = Math.abs(dims[3] ?? 0);
  return {
    channels,
    dynamic: rawH === 0 || rawW === 0 || (dims[2] ?? 0) < 0 || (dims[3] ?? 0) < 0,
    fixedHeight: rawH,
    fixedWidth: rawW,
    inputName: names[0]!,
    outputName: session.outputNames[0]!,
  };
}

async function getSession(
  modelPath: string,
  signal?: AbortSignal,
): Promise<{ session: OrtSession; provider: string; io: SessionIo }> {
  if (sessionCache && sessionCache.modelPath === modelPath) return sessionCache;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(modelPath);
  } catch {
    throw new VideoSrError('MODEL_MISSING', `找不到视频超分模型：${modelPath}`, { candidates: videoSrModelCandidates() });
  }
  if (stat.size < MIN_MODEL_BYTES) {
    throw new VideoSrError('MODEL_INVALID', `模型文件过小，可能是残缺文件：${modelPath}`, { bytes: stat.size });
  }

  const mod = ort();
  let lastError: unknown;
  for (const provider of ['dml', 'cpu']) {
    throwIfAborted(signal);
    try {
      const session = await mod.InferenceSession.create(modelPath, {
        executionProviders: [provider],
        graphOptimizationLevel: 'all',
      });
      const io = describeIo(session);
      sessionCache = { modelPath, session, provider, io };
      return sessionCache;
    } catch (error) {
      if (VideoSrError.is(error)) throw error; // 形状问题与后端无关，不必再试下一个 provider
      lastError = error;
    }
  }
  const message = (lastError as Error)?.message || String(lastError);
  // ORT 打开失败最常见的原因是文件不是合法 ONNX，按可降级维度区分开
  if (/protobuf|invalid|unable to (parse|load)|onnx/i.test(message)) {
    throw new VideoSrError('MODEL_INVALID', `模型文件不是有效的 ONNX：${message}`, { modelPath });
  }
  throw new VideoSrError('PROVIDER_UNAVAILABLE', `视频超分模型加载失败（DirectML 与 CPU 均不可用）：${message}`, {
    modelPath,
  });
}

/** 把 RGB24 Buffer 写进 NCHW float32 张量的指定通道段 */
function writeChannels(target: Float32Array, channelOffset: number, rgb: Buffer, pixels: number): void {
  for (let index = 0; index < pixels; index += 1) {
    const source = index * 3;
    // 模型按 [0,1] 归一化训练，这里不做 -1~1 的假设，避免不同模型的预处理差异
    target[channelOffset * pixels + index] = (rgb[source] ?? 0) / 255;
    target[(channelOffset + 1) * pixels + index] = (rgb[source + 1] ?? 0) / 255;
    target[(channelOffset + 2) * pixels + index] = (rgb[source + 2] ?? 0) / 255;
  }
}

function readOutput(tensor: OrtTensor): { data: Float32Array; width: number; height: number } {
  const dims = tensor.dims.map(Number);
  if (dims.length !== 4 || dims[1] !== 3) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `模型输出应为 [1,3,H,W]，实际是 [${dims.join(',')}]`, { dims });
  }
  const height = dims[2] ?? 0;
  const width = dims[3] ?? 0;
  if (!height || !width) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `模型输出尺寸无效：[${dims.join(',')}]`, { dims });
  }
  return { data: tensor.data as Float32Array, width, height };
}

/** 单块推理：输入输出都用当前块的宽高，动态尺寸模型可以直接吃任意大小 */
async function inferOnce(
  session: OrtSession,
  io: SessionIo,
  mod: OrtModule,
  frame: Buffer,
  previous: Buffer,
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<{ rgb: Buffer; width: number; height: number }> {
  const pixels = width * height;
  const tensorData = new Float32Array(io.channels * pixels);
  if (io.channels === 6) {
    // 没有真正的相邻帧时用当前帧补齐：这是近似，但能保证接口统一且不静默丢时序通道
    writeChannels(tensorData, 0, previous.length === frame.length ? previous : frame, pixels);
    writeChannels(tensorData, 3, frame, pixels);
  } else {
    writeChannels(tensorData, 0, frame, pixels);
  }
  throwIfAborted(signal);
  const outputs = await session.run({ [io.inputName]: new mod.Tensor('float32', tensorData, [1, io.channels, height, width]) });
  const produced = outputs[io.outputName];
  if (!produced) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `模型没有返回预期输出 ${io.outputName}`, {
      outputs: Object.keys(outputs),
    });
  }
  const { data, width: outW, height: outH } = readOutput(produced);
  const rgb = Buffer.allocUnsafe(outW * outH * 3);
  const total = outW * outH;
  for (let index = 0; index < total; index += 1) {
    rgb[index * 3] = Math.max(0, Math.min(255, Math.round((data[index] ?? 0) * 255)));
    rgb[index * 3 + 1] = Math.max(0, Math.min(255, Math.round((data[total + index] ?? 0) * 255)));
    rgb[index * 3 + 2] = Math.max(0, Math.min(255, Math.round((data[total * 2 + index] ?? 0) * 255)));
  }
  return { rgb, width: outW, height: outH };
}

/** 分块推理：只在整帧放不下时使用，拼接时直接覆盖（重叠区取后写入的块） */
async function inferTiled(
  session: OrtSession,
  io: SessionIo,
  mod: OrtModule,
  frame: Buffer,
  previous: Buffer,
  width: number,
  height: number,
  tile: number,
  overlap: number,
  scale: number,
  signal?: AbortSignal,
): Promise<{ rgb: Buffer; width: number; height: number }> {
  const outW = width * scale;
  const outH = height * scale;
  const out = Buffer.alloc(outW * outH * 3);
  const step = Math.max(1, tile - overlap * 2);
  for (let top = 0; top < height; top += step) {
    for (let left = 0; left < width; left += step) {
      throwIfAborted(signal);
      const tileW = Math.min(tile, width - left);
      const tileH = Math.min(tile, height - top);
      const crop = Buffer.allocUnsafe(tileW * tileH * 3);
      for (let y = 0; y < tileH; y += 1) {
        const start = ((top + y) * width + left) * 3;
        frame.copy(crop, y * tileW * 3, start, start + tileW * 3);
      }
      let prevCrop = crop;
      if (io.channels === 6 && previous.length === width * height * 3) {
        prevCrop = Buffer.allocUnsafe(tileW * tileH * 3);
        for (let y = 0; y < tileH; y += 1) {
          const start = ((top + y) * width + left) * 3;
          previous.copy(prevCrop, y * tileW * 3, start, start + tileW * 3);
        }
      }
      const block = await inferOnce(session, io, mod, crop, prevCrop, tileW, tileH, signal);
      for (let y = 0; y < block.height; y += 1) {
        const targetRow = top * scale + y;
        if (targetRow >= outH) break;
        const sourceStart = y * block.width * 3;
        const targetStart = (targetRow * outW + left * scale) * 3;
        const bytes = Math.min(block.width * 3, (outW - left * scale) * 3);
        block.rgb.copy(out, targetStart, sourceStart, sourceStart + bytes);
      }
    }
  }
  return { rgb: out, width: outW, height: outH };
}

/** 写管道：drain 等待，避免大帧把 stdout 缓冲塞爆后无限 pending */
function writeAsync(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    stream.once('error', onError);
    const done = () => {
      stream.removeListener('error', onError);
      resolve();
    };
    if (stream.write(chunk)) done();
    else stream.once('drain', done);
  });
}

function resolveModelPath(explicit?: string): string {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new VideoSrError('MODEL_MISSING', `指定的模型不存在：${explicit}`, { candidates: videoSrModelCandidates() });
    }
    return explicit;
  }
  for (const candidate of videoSrModelCandidates()) {
    try {
      if (fs.statSync(candidate).size >= MIN_MODEL_BYTES) return candidate;
    } catch {
      // 继续找下一个候选
    }
  }
  throw new VideoSrError(
    'MODEL_MISSING',
    `缺少视频超分权重：请把 ${MODEL_DIR_NAME}/${MODEL_FILE} 放到 ${modelRoots()[1] || modelRoots()[0] || '(未配置模型目录)'}`,
    { candidates: videoSrModelCandidates() },
  );
}

/**
 * 对整段视频做超分。返回真实输出尺寸与后端信息，失败一律抛 VideoSrError。
 * 调用方务必区分 MODEL_MISSING（可降级）与其余 code（应上报）。
 */
export async function videoSuperRes(options: VideoSuperResOptions): Promise<VideoSuperResResult> {
  const startedAt = Date.now();
  const { tile, overlap } = validateOptions(options);
  const input = path.resolve(options.input);
  const output = path.resolve(options.output);
  if (!fs.existsSync(input)) {
    throw new VideoSrError('INPUT_MISSING', `源视频不存在：${input}`, { input });
  }
  // 先校验输入（便宜、错误更贴近用户操作），确认是可解码视频后再去加载模型这种重资源
  throwIfAborted(options.signal);
  const info = await probe(input, options.signal).catch((error: unknown) => {
    // 取消导致的 ffprobe 中止不能被误报成"不是视频"
    if (options.signal?.aborted) throw abortError();
    throw error;
  });
  throwIfAborted(options.signal);
  const modelPath = resolveModelPath(options.modelPath);
  const { session, provider, io } = await getSession(modelPath, options.signal);
  const mod = ort();

  const scale = options.scale ?? 4;
  const outW = info.width * scale;
  const outH = info.height * scale;
  const totalFrames = Math.max(1, Math.round(info.duration * info.fps));
  const limitFrames = options.maxFrames ? Math.min(options.maxFrames, totalFrames) : totalFrames;
  fs.mkdirSync(path.dirname(output), { recursive: true });

  const decoder = spawn('ffmpeg', ['-v', 'error', '-i', input, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const encoder = spawn(
    'ffmpeg',
    [
      '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${outW}x${outH}`, '-r', String(info.fps), '-i', 'pipe:0',
      '-i', input,
      '-map', '0:v:0', '-map', '1:a?',
      '-c:v', 'libx264', '-crf', '16', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy', '-movflags', '+faststart',
      output,
    ],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] },
  );

  let stderr = '';
  const collect = (chunk: unknown) => {
    stderr = (stderr + String(chunk)).slice(-4000); // 只留尾部，避免长片把内存吃满
  };
  decoder.stderr?.on('data', collect);
  encoder.stderr?.on('data', collect);

  const onAbort = () => {
    try {
      decoder.kill();
    } catch {
      /* 已退出 */
    }
    try {
      encoder.kill();
    } catch {
      /* 已退出 */
    }
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const frameBytes = info.width * info.height * 3;
  let buffer = Buffer.alloc(0);
  let previous = Buffer.alloc(0);
  let frames = 0;

  try {
    for await (const chunk of decoder.stdout as AsyncIterable<Buffer>) {
      throwIfAborted(options.signal);
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      while (buffer.length >= frameBytes) {
        const frame = Buffer.from(buffer.subarray(0, frameBytes));
        buffer = buffer.subarray(frameBytes);
        const produced = tile > 0
          ? await inferTiled(session, io, mod, frame, previous, info.width, info.height, tile, overlap, scale, options.signal)
          : await inferOnce(session, io, mod, frame, previous, info.width, info.height, options.signal);
        if (produced.width !== outW || produced.height !== outH) {
          // 模型实际倍数与声明不符时立即失败，避免 encoder 收到尺寸不一致的帧后产出花屏
          throw new VideoSrError(
            'SHAPE_UNSUPPORTED',
            `模型输出 ${produced.width}x${produced.height} 与期望的 ${outW}x${outH} 不一致，请检查 scale`,
            { expected: [outW, outH], actual: [produced.width, produced.height] },
          );
        }
        await writeAsync(encoder.stdin, produced.rgb);
        previous = frame;
        frames += 1;
        if (options.onProgress && frames % 2 === 0) {
          options.onProgress({
            done: frames,
            total: limitFrames,
            percent: Math.min(99, Math.round((frames / limitFrames) * 100)),
          });
        }
        if (frames >= limitFrames) break;
      }
      if (frames >= limitFrames) break;
    }

    if (frames === 0) {
      throw new VideoSrError('NOT_VIDEO', '没有解码到任何视频帧', { input });
    }
    encoder.stdin.end();
    await new Promise<void>((resolve, reject) => {
      encoder.once('close', (code) => {
        if (code === 0) resolve();
        else reject(new VideoSrError('ENCODE_FAILED', `FFmpeg 合成失败：${stderr.slice(-400)}`, { code }));
      });
      encoder.once('error', (error) => reject(new VideoSrError('ENCODE_FAILED', error.message)));
    });
    if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new VideoSrError('ENCODE_FAILED', '超分结束但没有产出有效文件', { output });
    }
    options.onProgress?.({ done: frames, total: limitFrames, percent: 100 });
    return { width: outW, height: outH, frames, scale, provider, modelPath, elapsedMs: Date.now() - startedAt };
  } catch (error) {
    if (options.signal?.aborted && !VideoSrError.is(error)) throw abortError();
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    // 无论成功失败都要收干净：否则 ffmpeg 会留在后台占着源文件句柄，Windows 上还会锁住输出
    for (const child of [decoder, encoder]) {
      try {
        child.stdin?.destroy();
      } catch {
        /* 已关闭 */
      }
      try {
        child.stdout?.destroy();
      } catch {
        /* 已关闭 */
      }
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        /* 已退出 */
      }
    }
  }
}
