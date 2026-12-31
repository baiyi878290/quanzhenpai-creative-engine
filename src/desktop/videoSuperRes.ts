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
  /** 模型档位：quality（窗口模型，画质优先）/ high-res（循环状态，分辨率优先）；默认 quality */
  tier?: VideoSrTier;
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

/**
 * 模型档位：
 *  - quality：15 帧窗口模型（画质优先；1080p 会超出内存上限被拦）
 *  - high-res：循环状态单向模型（分辨率优先，内存低一个量级，可跑 1080p）
 */
export type VideoSrTier = 'quality' | 'high-res';
const MODEL_DIR_BY_TIER: Record<VideoSrTier, string> = {
  quality: 'nanovsr',
  'high-res': 'nanovsr-oneway',
};
const MODEL_FILE = 'model.onnx';
/** 小于这个字节数的 .onnx 一定是残缺文件，交给 ORT 报错的收益不如提前拦下 */
const MIN_MODEL_BYTES = 1024;
/**
 * 画质档模型一次吃满的时序窗口帧数（nanovsr 的输入是 [1,15,3,H,W]）。
 * 上层选档时按它预估内存，避免先加载模型再被额度拦下。
 */
const QUALITY_WINDOW = 15;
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
export function videoSrModelCandidates(tier: VideoSrTier = 'quality'): string[] {
  return modelRoots().map((root) => path.join(root, MODEL_DIR_BY_TIER[tier], MODEL_FILE));
}

export function videoSrModelAvailable(tier: VideoSrTier = 'quality'): boolean {
  return videoSrModelCandidates(tier).some((candidate) => {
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
  /** 4 = 单帧 [1,C,H,W]；5 = 时序窗口 [1,T,C,H,W] */
  rank: 4 | 5;
  /** rank 5 时一次需要凑齐的帧数；rank 4 恒为 1 */
  window: number;
  /** rank 4：3 = 单帧，6 = 当前帧 + 相邻帧拼接；rank 5 固定 3 */
  channels: number;
  /** >0 表示模型带循环状态（NanoVSR oneway：state [1,C,H,W] 帧间传递），必须逐帧串行推理 */
  stateChannels: number;
  /** 循环状态的输入/输出名，stateChannels 为 0 时不存在 */
  stateInputName?: string;
  stateOutputName?: string;
  /** 输入是否为动态尺寸（-1 / 符号 dim），动态时直接喂当前帧尺寸 */
  dynamic: boolean;
  inputName: string;
  outputName: string;
}

/** 单次推理的输入字节上限：超过这个量就大概率 OOM，宁可提前报错也不要让进程被杀 */
const MAX_INPUT_BYTES = 1_200_000_000;

/**
 * 预估「画质优先档」能否处理给定尺寸的输入（4× 输出、3 通道 float32、一次吃满 QUALITY_WINDOW 帧）。
 *
 * 只用于上层选档：分辨率不高时优先用时序窗口模型，塞不下再退到循环状态档。
 * 真正的兜底始终是 videoSuperRes 内部对输出张量的守卫——这里预估失准（例如换了权重）
 * 只会让上层多降一次档，不会放过一次 OOM。
 */
export function videoSrQualityFits(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  const outW = Math.round(width * 4);
  const outH = Math.round(height * 4);
  return QUALITY_WINDOW * 3 * outW * outH * 4 <= MAX_INPUT_BYTES;
}

/** 一次推理的 float32 张量大小：窗口模型按「窗口 × 3 通道」，循环状态模型额外算上 state */
function batchBytes(io: SessionIo, width: number, height: number): number {
  const frames = io.rank === 5 ? io.window : 1;
  const image = frames * 3 * width * height * 4;
  const state = io.stateChannels > 0 ? io.stateChannels * width * height * 4 : 0;
  return image + state;
}

function describeIo(session: OrtSession): SessionIo {
  const names = session.inputNames;
  // onnxruntime-node 的元数据字段名是 shape，且符号维度是字符串（"batch" / "height"）；
  // 不同版本也有叫 dimensions 的，两种都兼容，解析不出的维度一律当作动态。
  const meta = (session as unknown as {
    inputMetadata?: Array<{ shape?: Array<number | string>; dimensions?: Array<number | string> }>;
  }).inputMetadata;
  const shapeOf = (index: number): number[] => {
    const raw = Array.isArray(meta?.[index]?.shape)
      ? meta![index]!.shape!
      : Array.isArray(meta?.[index]?.dimensions)
        ? meta![index]!.dimensions!
        : [];
    return raw.map((value) => {
      const parsed = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    });
  };

  if (names.length === 2) {
    // 循环状态模型（NanoVSR oneway）：lr [1,3,H,W] + state [1,C,H,W] → sr + new_state
    const lr = shapeOf(0);
    const state = shapeOf(1);
    const stateChannels = Math.abs(state[1] ?? 0);
    if (lr.length !== 4 || Math.abs(lr[1] ?? 0) !== 3) {
      throw new VideoSrError('SHAPE_UNSUPPORTED', `循环状态模型的图像输入应为 [1,3,H,W]，实际是 [${lr.join(',')}]`, {
        dimensions: lr,
      });
    }
    if (state.length !== 4 || stateChannels < 1 || stateChannels > 256) {
      throw new VideoSrError('SHAPE_UNSUPPORTED', `循环状态通道数 ${stateChannels || '未知'} 不受支持（要求 1~256）`, {
        dimensions: state,
      });
    }
    return {
      rank: 4,
      window: 1,
      channels: 3,
      stateChannels,
      stateInputName: names[1]!,
      stateOutputName: session.outputNames[1] ?? '',
      dynamic: lr.some((value) => value === 0),
      inputName: names[0]!,
      outputName: session.outputNames[0]!,
    };
  }

  if (names.length !== 1) {
    // 其它多输入形态（多尺度、光流分支等）需要专用适配器，不能靠猜
    throw new VideoSrError('SHAPE_UNSUPPORTED', '该模型有多个输入且不是「图像 + 循环状态」形态，需要专用适配器', {
      inputs: names,
    });
  }

  const dims = shapeOf(0);
  const dynamic = dims.some((value) => value === 0);
  const base = { dynamic, inputName: names[0]!, outputName: session.outputNames[0]!, stateChannels: 0 };

  if (dims.length === 4) {
    const channels = Math.abs(dims[1] ?? 0);
    if (channels !== 3 && channels !== 6) {
      throw new VideoSrError('SHAPE_UNSUPPORTED', `只支持 3 或 6 通道的帧输入，当前模型是 ${channels || '未知'} 通道`, {
        dimensions: dims,
      });
    }
    return { ...base, rank: 4, window: 1, channels };
  }

  if (dims.length === 5) {
    // 时序窗口模型（例如 NanoVSR：[1,15,3,H,W]，一次出 15 帧）
    const window = Math.abs(dims[1] ?? 0);
    const channels = Math.abs(dims[2] ?? 0);
    if (channels !== 3) {
      throw new VideoSrError('SHAPE_UNSUPPORTED', `时序模型只支持 3 通道输入，当前是 ${channels || '未知'} 通道`, {
        dimensions: dims,
      });
    }
    if (!Number.isInteger(window) || window < 2 || window > 120) {
      throw new VideoSrError('SHAPE_UNSUPPORTED', `时序窗口 ${window || '未知'} 帧不受支持（要求 2~120 且为固定值）`, {
        dimensions: dims,
      });
    }
    return { ...base, rank: 5, window, channels: 3 };
  }

  throw new VideoSrError('SHAPE_UNSUPPORTED', `只支持 4 或 5 维输入，当前模型是 ${dims.length} 维`, { dimensions: dims });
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
  return { rgb: planesToRgb(data, 0, outW * outH), width: outW, height: outH };
}

/** 把 [3,H,W] 的 float32 平面转成 RGB24 */
function planesToRgb(source: Float32Array, offset: number, plane: number): Buffer {
  const rgb = Buffer.allocUnsafe(plane * 3);
  for (let pixel = 0; pixel < plane; pixel += 1) {
    rgb[pixel * 3] = Math.max(0, Math.min(255, Math.round((source[offset + pixel] ?? 0) * 255)));
    rgb[pixel * 3 + 1] = Math.max(0, Math.min(255, Math.round((source[offset + plane + pixel] ?? 0) * 255)));
    rgb[pixel * 3 + 2] = Math.max(0, Math.min(255, Math.round((source[offset + plane * 2 + pixel] ?? 0) * 255)));
  }
  return rgb;
}

/**
 * 循环状态模型（NanoVSR oneway）逐帧推理：lr + state → sr + new_state。
 * state 必须按帧序串行传递，不能并行，否则时序信息就断了。
 */
async function inferRecurrent(
  session: OrtSession,
  io: SessionIo,
  mod: OrtModule,
  frame: Buffer,
  width: number,
  height: number,
  signal?: AbortSignal,
  state?: Float32Array,
): Promise<{ rgb: Buffer; width: number; height: number; state: Float32Array }> {
  const pixels = width * height;
  const expected = io.stateChannels * pixels;
  const image = new Float32Array(3 * pixels);
  writeChannels(image, 0, frame, pixels);
  // 首帧用全 0 状态；尺寸不符（理论上不会发生）时重建，避免把错误长度的状态喂进模型
  const memory = state && state.length === expected ? state : new Float32Array(expected);
  throwIfAborted(signal);
  const outputs = await session.run({
    [io.inputName]: new mod.Tensor('float32', image, [1, 3, height, width]),
    [io.stateInputName!]: new mod.Tensor('float32', memory, [1, io.stateChannels, height, width]),
  });
  const produced = outputs[io.outputName];
  if (!produced) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `模型没有返回预期输出 ${io.outputName}`, { outputs: Object.keys(outputs) });
  }
  const { data, width: outW, height: outH } = readOutput(produced);
  const next = io.stateOutputName ? outputs[io.stateOutputName]?.data : undefined;
  return {
    rgb: planesToRgb(data, 0, outW * outH),
    width: outW,
    height: outH,
    state: next instanceof Float32Array ? next : memory,
  };
}

/** 窗口式（5D）与单帧式（4D）统一的批量推理入口：返回与输入等量的输出帧 */
async function inferBatch(
  session: OrtSession,
  io: SessionIo,
  mod: OrtModule,
  frames: Buffer[],
  width: number,
  height: number,
  signal?: AbortSignal,
  state?: Float32Array,
): Promise<{ frames: Buffer[]; width: number; height: number; state?: Float32Array }> {
  const pixels = width * height;
  const channels = io.rank === 5 ? io.window * 3 : io.channels;
  const bytes = channels * pixels * 4;
  if (bytes > MAX_INPUT_BYTES) {
    // 提前失败，不让 Node 因为一次分配上 GB 的内存被系统直接杀掉
    throw new VideoSrError(
      'SHAPE_UNSUPPORTED',
      `模型输入需要 ${Math.round(bytes / 1048576)}MB，超过安全上限 ${Math.round(MAX_INPUT_BYTES / 1048576)}MB，请降低分辨率`,
      { width, height, channels },
    );
  }
  if (io.rank === 4) {
    const only = frames[0];
    if (!only) throw new VideoSrError('INVALID_ARGUMENT', '内部错误：4 维模型没有收到帧');
    if (io.stateChannels > 0) {
      const produced = await inferRecurrent(session, io, mod, only, width, height, signal, state);
      return { frames: [produced.rgb], width: produced.width, height: produced.height, state: produced.state };
    }
    const produced = await inferOnce(session, io, mod, only, only, width, height, signal);
    return { frames: [produced.rgb], width: produced.width, height: produced.height };
  }

  const data = new Float32Array(channels * pixels);
  for (let index = 0; index < io.window; index += 1) {
    // 补齐帧来自调用方，这里只负责按窗口顺序摆放
    writeChannels(data, index * 3, frames[index] ?? frames[frames.length - 1]!, pixels);
  }
  throwIfAborted(signal);
  const outputs = await session.run({
    [io.inputName]: new mod.Tensor('float32', data, [1, io.window, 3, height, width]),
  });
  const produced = outputs[io.outputName];
  if (!produced) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `模型没有返回预期输出 ${io.outputName}`, {
      outputs: Object.keys(outputs),
    });
  }
  const dims = produced.dims.map(Number);
  if (dims.length !== 5 || dims[1] !== io.window || dims[2] !== 3) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `时序模型输出应为 [1,${io.window},3,H,W]，实际是 [${dims.join(',')}]`, { dims });
  }
  const outH = dims[3] ?? 0;
  const outW = dims[4] ?? 0;
  if (!outH || !outW) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `时序模型输出尺寸无效：[${dims.join(',')}]`, { dims });
  }
  const plane = outW * outH;
  const source = produced.data as Float32Array;
  const out: Buffer[] = [];
  for (let index = 0; index < io.window; index += 1) {
    const base = index * 3 * plane;
    const rgb = Buffer.allocUnsafe(plane * 3);
    for (let pixel = 0; pixel < plane; pixel += 1) {
      rgb[pixel * 3] = Math.max(0, Math.min(255, Math.round((source[base + pixel] ?? 0) * 255)));
      rgb[pixel * 3 + 1] = Math.max(0, Math.min(255, Math.round((source[base + plane + pixel] ?? 0) * 255)));
      rgb[pixel * 3 + 2] = Math.max(0, Math.min(255, Math.round((source[base + plane * 2 + pixel] ?? 0) * 255)));
    }
    out.push(rgb);
  }
  return { frames: out, width: outW, height: outH };
}

/** 用极小尺寸跑一次，得到模型真实放大倍数；不传 scale 时以它为准 */
async function detectScale(
  session: OrtSession,
  io: SessionIo,
  mod: OrtModule,
  signal?: AbortSignal,
): Promise<number> {
  const size = 64;
  const dummy = Buffer.alloc(size * size * 3, 128);
  const batch = Array.from({ length: io.window }, () => dummy);
  const produced = await inferBatch(session, io, mod, batch, size, size, signal);
  const ratio = produced.width / size;
  if (!Number.isInteger(ratio) || ratio < 1 || ratio > 8) {
    throw new VideoSrError('SHAPE_UNSUPPORTED', `模型输出倍率 ${ratio} 不受支持（1~8 的整数）`, { ratio });
  }
  return ratio;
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

function resolveModelPath(explicit: string | undefined, tier: VideoSrTier): string {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new VideoSrError('MODEL_MISSING', `指定的模型不存在：${explicit}`, { candidates: videoSrModelCandidates(tier) });
    }
    return explicit;
  }
  for (const candidate of videoSrModelCandidates(tier)) {
    try {
      if (fs.statSync(candidate).size >= MIN_MODEL_BYTES) return candidate;
    } catch {
      // 继续找下一个候选
    }
  }
  throw new VideoSrError(
    'MODEL_MISSING',
    `缺少视频超分权重（${tier} 档）：请把 ${MODEL_DIR_BY_TIER[tier]}/${MODEL_FILE} 放到 ${modelRoots()[1] || modelRoots()[0] || '(未配置模型目录)'}`,
    { candidates: videoSrModelCandidates(tier) },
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
  const modelPath = resolveModelPath(options.modelPath, options.tier ?? 'quality');
  const { session, provider, io } = await getSession(modelPath, options.signal);
  const mod = ort();

  if (tile > 0 && io.rank === 5) {
    // 时序窗口模型一旦分块，窗口内的帧就凑不齐，时序信息会断，宁可不支持也不要跑出错结果
    throw new VideoSrError('SHAPE_UNSUPPORTED', '时序窗口模型不支持分块推理，请用整帧模式（tile=0）');
  }
  // 不传 scale 时按模型真实输出比例推断，避免把 2× 模型当 4× 用导致尺寸不一致或花屏
  const scale = options.scale ?? await detectScale(session, io, mod, options.signal);
  const outW = info.width * scale;
  const outH = info.height * scale;
  // 窗口模型的输出张量同样驻留内存：15 帧 1080p 的 4× 输出会接近 6GB，
  // 必须在启动 ffmpeg 之前拦住，否则进程会被系统直接杀掉（表现为"导出无故消失"）。
  // 循环状态只存在于输入分辨率，输出侧的 state 不占 4× 空间，这里精确计算避免误伤高分辨率档
  const outputBytes = (io.rank === 5 ? io.window : 1) * 3 * outW * outH * 4
    + (io.stateChannels > 0 ? io.stateChannels * info.width * info.height * 4 : 0);
  if (outputBytes > MAX_INPUT_BYTES) {
    throw new VideoSrError(
      'SHAPE_UNSUPPORTED',
      `模型输出需要约 ${Math.round(outputBytes / 1048576)}MB（${info.width}x${info.height} → ${outW}x${outH}，${io.rank === 5 ? `${io.window} 帧窗口` : '单帧'}），` +
        `超过安全上限 ${Math.round(MAX_INPUT_BYTES / 1048576)}MB。请降低分辨率，或改用单向/单帧模型`,
      { width: info.width, height: info.height, outW, outH, window: io.window },
    );
  }
  const totalFrames = Math.max(1, Math.round(info.duration * info.fps));
  const limitFrames = options.maxFrames ? Math.min(options.maxFrames, totalFrames) : totalFrames;
  fs.mkdirSync(path.dirname(output), { recursive: true });

  // fps_mode=passthrough：屏幕录制类素材是变帧率，默认的帧率转换会按时间戳补帧，
  // 会让「输出帧数 == 源帧数」的承诺失效（10 帧解出 19 帧），并拖长时长
  const decoder = spawn('ffmpeg', ['-v', 'error', '-i', input, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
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
      // 只处理部分帧（maxFrames）时必须按视频实际时长裁掉音轨，
      // 否则容器时长会由完整音轨决定，产出一个「0.5 秒画面 + 42 秒声音」的坏文件
      '-t', (limitFrames / info.fps).toFixed(3),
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
  const batchSize = io.rank === 5 ? io.window : 1;
  let buffer = Buffer.alloc(0);
  let previous = Buffer.alloc(0);
  let pending: Buffer[] = [];
  let frames = 0;
  /** 循环状态模型的帧间状态，首帧为全 0 */
  let recurrent: Float32Array | undefined;

  const report = (): void => {
    if (!options.onProgress || frames % 2 !== 0) return;
    options.onProgress({ done: frames, total: limitFrames, percent: Math.min(99, Math.round((frames / limitFrames) * 100)) });
  };

  /** 写帧前统一校验尺寸：encoder 的 -s 是启动时固定的，尺寸不符会直接花屏 */
  const pushFrames = async (list: Buffer[], width: number, height: number): Promise<void> => {
    if (width !== outW || height !== outH) {
      throw new VideoSrError(
        'SHAPE_UNSUPPORTED',
        `模型输出 ${width}x${height} 与期望的 ${outW}x${outH} 不一致，请检查 scale`,
        { expected: [outW, outH], actual: [width, height] },
      );
    }
    for (const rgb of list) {
      if (frames >= limitFrames) return;
      await writeAsync(encoder.stdin, rgb);
      frames += 1;
      report();
    }
  };

  const runBatch = async (batch: Buffer[]): Promise<void> => {
    if (tile > 0) {
      const one = await inferTiled(session, io, mod, batch[0]!, previous, info.width, info.height, tile, overlap, scale, options.signal);
      await pushFrames([one.rgb], one.width, one.height);
      return;
    }
    const produced = await inferBatch(session, io, mod, batch, info.width, info.height, options.signal, recurrent);
    // 循环状态必须回填，否则下一帧就退回「首帧全 0 状态」，时序一致性直接丢失
    recurrent = produced.state ?? recurrent;
    await pushFrames(produced.frames, produced.width, produced.height);
  };

  try {
    for await (const chunk of decoder.stdout as AsyncIterable<Buffer>) {
      throwIfAborted(options.signal);
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      while (buffer.length >= frameBytes) {
        const frame = Buffer.from(buffer.subarray(0, frameBytes));
        buffer = buffer.subarray(frameBytes);
        pending.push(frame);
        if (pending.length >= batchSize) {
          await runBatch(pending);
          pending = [];
        }
        previous = frame;
        if (frames >= limitFrames) break;
      }
      if (frames >= limitFrames) break;
    }

    // 片尾不足一个窗口时用最后一帧补齐输入，但只写出真实存在的帧数，避免时长被拉长
    if (pending.length > 0 && frames < limitFrames) {
      const valid = pending.length;
      const padded = [...pending];
      const tail = pending[pending.length - 1]!;
      while (padded.length < batchSize) padded.push(tail);
      if (tile > 0) {
        const one = await inferTiled(session, io, mod, padded[0]!, previous, info.width, info.height, tile, overlap, scale, options.signal);
        await pushFrames([one.rgb], one.width, one.height);
      } else {
        const produced = await inferBatch(session, io, mod, padded, info.width, info.height, options.signal, recurrent);
        recurrent = produced.state ?? recurrent;
        await pushFrames(produced.frames.slice(0, valid), produced.width, produced.height);
      }
      pending = [];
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
