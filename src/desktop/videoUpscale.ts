/**
 * 视频超分的分档调度：按输入分辨率在两条引擎之间选路。
 *
 * 分档依据（1080p、4× 输出、DirectML 实测）：
 *  - NanoVSR（时序模型）帧间稳定，但推理慢：1080p 约 6.2 秒/帧，584 帧整片接近 1 小时；
 *  - Real-ESRGAN（逐帧分块）快得多：1080p 约 2.0 秒/帧，代价是逐帧独立、快速运动画面会闪烁；
 *  - NanoVSR 画质档一次吃 15 帧窗口，1080p 的输出张量约 5.7GB，直接超出安全上限跑不起来。
 * 结论：低分辨率（短边 ≤ 720）用时序模型换画质，高分辨率用逐帧模型保可用性。
 *
 * 设计边界：
 *  - 选路只看输入尺寸与倍率，不看体积和时长，同一素材永远走同一条链路（便于排查与复现）；
 *  - 倍率 2× 一律走逐帧链路：时序模型固定 4× 输出，没有降采样能力；
 *  - 权重缺失时在同分辨率内降级到另一条引擎，两条都缺才上抛 MODEL_MISSING 交给调用方回退插值；
 *  - 时序模型因内存额度被拒（SHAPE_UNSUPPORTED）时降级重跑一次逐帧链路，其余错误一律如实上抛，
 *    绝不在失败后悄悄产出"看起来放大过"的视频。
 *
 * @example
 * import { upscaleVideoAuto, chooseUpscaleRoute } from './videoUpscale.js';
 *
 * // 只想知道会走哪条链路（纯函数，不碰磁盘）
 * chooseUpscaleRoute(1280, 720, 4); // 'nanovsr-highres'
 *
 * const result = await upscaleVideoAuto({
 *   input: 'D:/in.mp4',
 *   output: 'D:/out.mp4',
 *   factor: 4,
 *   onProgress: (percent) => console.log(`超分 ${percent}%`),
 * });
 * console.log(`${result.route} / ${result.provider} → ${result.width}x${result.height}`);
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { upscaleVideo, upscaleModelAvailable, upscaleModelCandidates } from './upscaler.js';
import { VideoSrError, videoSrModelAvailable, videoSrModelCandidates, videoSrQualityFits, videoSuperRes } from './videoSuperRes.js';
import type { VideoSrTier } from './videoSuperRes.js';

/** 分档阈值（按短边）：不超过 720 视为低分辨率，交给时序模型 */
export const NANO_VSR_MAX_SHORT_SIDE = 720;

/** 实际走到的链路，返回给调用方做展示与排障 */
export type UpscaleRoute = 'nanovsr-quality' | 'nanovsr-highres' | 'realesrgan';

export interface AutoUpscaleOptions {
  /** 源视频绝对路径，必须存在且可解码 */
  input: string;
  /** 输出路径，目录不存在时自动创建 */
  output: string;
  /** 放大倍数：2 只支持逐帧链路，4 按时序/逐帧分档 */
  factor: 2 | 4;
  /** 进度回调（0-99），已由底层节流 */
  onProgress?: (percent: number) => void;
}

export interface AutoUpscaleResult {
  route: UpscaleRoute;
  provider: string;
  /** 真实输出尺寸；factor 为模型实际倍率，与请求值不一致时以它为准 */
  width: number;
  height: number;
  frames: number;
  factor: number;
}

/**
 * 选路：纯函数，不读写磁盘，便于单测与排障。
 *
 * @param width 源视频画面宽
 * @param height 源视频画面高
 * @param factor 期望倍数
 * @returns 目标链路
 * @throws VideoSrError INVALID_ARGUMENT 尺寸无效时
 */
export function chooseUpscaleRoute(width: number, height: number, factor: 2 | 4): UpscaleRoute {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new VideoSrError('INVALID_ARGUMENT', '画面尺寸无效，无法选择超分档位', { width, height });
  }
  // 时序模型固定 4× 输出，要 2× 只能走「先 4× 再缩」的逐帧链路
  if (factor === 2) return 'realesrgan';
  const shortSide = Math.min(width, height);
  if (shortSide > NANO_VSR_MAX_SHORT_SIDE) return 'realesrgan';
  // 同是 NanoVSR：窗口模型画质更好，但塞不下 15 帧输出时退到循环状态档（oneway）
  return videoSrQualityFits(width, height) ? 'nanovsr-quality' : 'nanovsr-highres';
}

function nanoTierOf(route: UpscaleRoute): VideoSrTier {
  return route === 'nanovsr-quality' ? 'quality' : 'high-res';
}

/** 只读宽高的探测：选路必须在加载模型之前完成，所以不能复用两个引擎各自的完整 probe */
function probeSize(file: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file],
      { windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(new VideoSrError('NOT_VIDEO', `读取视频信息失败：${error.message}`, { input: file }));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number }> };
          const width = Number(parsed.streams?.[0]?.width) || 0;
          const height = Number(parsed.streams?.[0]?.height) || 0;
          if (!width || !height) {
            reject(new VideoSrError('NOT_VIDEO', '视频没有可用的画面尺寸', { input: file }));
            return;
          }
          resolve({ width, height });
        } catch (parseError) {
          reject(new VideoSrError('NOT_VIDEO', `解析视频信息失败：${(parseError as Error).message}`, { input: file }));
        }
      },
    );
  });
}

function validate(options: AutoUpscaleOptions): void {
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
    throw new VideoSrError('INVALID_ARGUMENT', '输出路径不能与输入路径相同');
  }
  if (options.factor !== 2 && options.factor !== 4) {
    throw new VideoSrError('INVALID_ARGUMENT', 'factor 只支持 2 或 4');
  }
}

/** 两条引擎都缺权重时的统一提示：直接列出该放的位置，避免用户去翻文档 */
function missingWeightError(): VideoSrError {
  const nano = videoSrModelCandidates('quality')[0] || 'models/nanovsr/model.onnx';
  const real = upscaleModelCandidates()[0] || 'models/realesr-general-x4v3/model.onnx';
  return new VideoSrError('MODEL_MISSING', `缺少 AI 超分权重：NanoVSR 需放在 ${nano}，Real-ESRGAN 需放在 ${real}`, { nano, real });
}

/**
 * 视频超分统一入口：按分档规则选路并执行。
 *
 * 失败策略：
 *  - 权重缺失 → MODEL_MISSING（调用方可据此回退插值放大）
 *  - 其余失败原样上抛，不做静默降级，避免产出"假超分"
 *
 * @throws VideoSrError INVALID_ARGUMENT / INPUT_MISSING / NOT_VIDEO / MODEL_MISSING / SHAPE_UNSUPPORTED
 */
export async function upscaleVideoAuto(options: AutoUpscaleOptions): Promise<AutoUpscaleResult> {
  validate(options);
  const input = path.resolve(options.input);
  const output = path.resolve(options.output);
  if (!fs.existsSync(input)) {
    throw new VideoSrError('INPUT_MISSING', `源视频不存在：${input}`, { input });
  }
  const { width, height } = await probeSize(input);
  let route = chooseUpscaleRoute(width, height, options.factor);

  // 权重缺失时先在「同分辨率最优」的基础上退让一档，而不是直接掉到插值
  if (route === 'realesrgan') {
    if (!upscaleModelAvailable()) {
      if (videoSrModelAvailable('high-res')) route = 'nanovsr-highres';
      else throw missingWeightError();
    }
  } else if (!videoSrModelAvailable(nanoTierOf(route))) {
    // 画质档缺失时同族的循环状态档仍可用（画质略降，分辨率档位不变）；
    // 反向不成立：oneway 缺失时不能退到画质档，它在 720p 就会超出内存额度
    if (route === 'nanovsr-quality' && videoSrModelAvailable('high-res')) route = 'nanovsr-highres';
    else if (upscaleModelAvailable()) route = 'realesrgan';
    else throw missingWeightError();
  }

  const onProgress = options.onProgress;
  if (route === 'realesrgan') {
    const result = await upscaleVideo(input, output, options.factor, (percent) => onProgress?.(percent));
    return {
      route,
      provider: result.provider,
      width: result.width,
      height: result.height,
      frames: result.frames,
      factor: result.factor,
    };
  }

  try {
    // 不传 scale，交给模型自报真实倍率：写死 4 会在换权重后算出错误尺寸
    const result = await videoSuperRes({
      input,
      output,
      tier: nanoTierOf(route),
      onProgress: (progress) => onProgress?.(progress.percent),
    });
    return {
      route,
      provider: result.provider,
      width: result.width,
      height: result.height,
      frames: result.frames,
      factor: result.scale,
    };
  } catch (error) {
    // 预估能塞下、真实模型窗口更大（例如换了权重）时会以 SHAPE_UNSUPPORTED 拒绝；
    // 这种场景退回逐帧链路重跑一次，其它错误（取消、损坏、编码失败）不重试
    const overBudget = VideoSrError.is(error) && error.code === 'SHAPE_UNSUPPORTED';
    if (!overBudget || !upscaleModelAvailable()) throw error;
    const result = await upscaleVideo(input, output, options.factor, (percent) => onProgress?.(percent));
    return {
      route: 'realesrgan',
      provider: result.provider,
      width: result.width,
      height: result.height,
      frames: result.frames,
      factor: result.factor,
    };
  }
}
