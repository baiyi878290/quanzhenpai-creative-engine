/**
 * Silero VAD（ONNX 版）——让普通用户机器也能用上真语音检测
 *
 * 为什么要这一版：原来的 silero 走 Python，用户得自己 `pip install silero-vad torch`，
 * 那是 2GB 级别的依赖，实际只有开发机装了；发行版用户只能拿到 ffmpeg 的 silencedetect
 * 兜底（只看音量、不看语音特征，长静音里模型幻觉出来的台词它分不出来）。
 *
 * 这里改成：仓库自带 silero_vad.onnx（MIT，2.2MB，`assets/silero-vad/`）+ 复用项目已有的
 * ONNX Runtime（内置 onnxruntime-web / wasm，零原生依赖，不依赖「AI 推理运行时」能力包），
 * 全程不碰 Python，音频解码走 ffmpeg 输出裸 PCM 管道，不落临时文件。
 *
 * 输入 512 样本/窗口（16kHz = 32ms），循环状态在窗口之间传递，得到逐窗语音概率，
 * 再按阈值/最短静音/最短语音/前后留白还原成语音区间。
 *
 * 本模块不依赖 Electron：模型路径、运行时加载器、PCM 读取器都可注入，门禁可全假。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const WINDOW = 512;
export const SAMPLE_RATE = 16000;
/** 16k 下 silero v5 要求每步带上一次音频的最后 64 个样本作为上文 */
export const CONTEXT = 64;
export const VAD_ONNX_MODEL = 'silero_vad.onnx';
/** 2 小时音频 ≈ 230MB PCM；再长就不适合整段读进内存，如实拒绝而不是把主进程撑爆 */
const MAX_PCM_BYTES = 230 * 1024 * 1024;
const MAX_SECONDS = MAX_PCM_BYTES / (SAMPLE_RATE * 2);

export interface OrtTensorLike {
  data: Float32Array | BigInt64Array | number[];
  dims: readonly number[];
  type: string;
}

export interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
}

export interface OrtLike {
  InferenceSession: { create(modelPath: string, options?: Record<string, unknown>): Promise<OrtSessionLike> };
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => unknown;
}

export interface PcmRead {
  ok: boolean;
  pcm?: Buffer;
  error?: string;
}

export interface VadOnnxDeps {
  /** 模型路径；默认 resources/models/silero_vad.onnx → assets/models/silero_vad.onnx */
  modelPath?: string;
  /** ONNX Runtime 加载器；默认动态 import('onnxruntime-node')，失败即视为缺少能力包。
   *  返回 unknown：不同版 onnxruntime-node 的 Tensor 泛型太宽，这里只按用到的契约收窄 */
  loadOrt?: () => unknown | Promise<unknown>;
  /** 音频 → 16k 单声道 PCM；默认用 ffmpeg 管道 */
  readPcm?: (file: string, timeoutMs: number) => Promise<PcmRead>;
}

export interface SpeechRange {
  start: number;
  end: number;
}

export interface OnnxVadOptions {
  /** 语音概率阈值，默认 0.5 */
  threshold?: number;
  /** 低于这个长度的静音不切断，默认 0.35s */
  minSilence?: number;
  /** 短于这个长度的语音段丢弃，默认 0.25s */
  minSpeech?: number;
  /** 语音段前后各留白，默认 0.03s */
  pad?: number;
  timeoutMs?: number;
}

export interface OnnxVadResult {
  ok: boolean;
  speech: SpeechRange[];
  duration: number;
  error?: { code: string; hint: string };
}

export type OrtRuntimeKind = 'wasm' | 'native' | 'none';

let deps: VadOnnxDeps = {};
let ortRuntime: OrtRuntimeKind = 'none';
let statusCache: { ok: boolean; reason: string } | null = null;
let ortCache: OrtLike | null = null;
let sessionCache: { modelPath: string; session: OrtSessionLike } | null = null;

export function configureVadOnnx(next: VadOnnxDeps): void {
  deps = { ...deps, ...next };
  statusCache = null;
  sessionCache = null;
}

export function resetVadOnnx(): void {
  deps = {};
  statusCache = null;
  ortCache = null;
  ortRuntime = 'none';
  sessionCache = null;
}

export const VAD_ONNX_RUNTIME_HINT =
  '内置语音检测运行时（wasm）加载失败：安装包可能不完整（缺 resources/ort-wasm）；切点会退回 ffmpeg 静音检测（精度较低）';

/** 模型候选路径：发行版在 resources/silero-vad，开发态在仓库 assets/silero-vad */
export function modelCandidates(): string[] {
  const list: string[] = [];
  if (deps.modelPath) list.push(deps.modelPath);
  const resources = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (resources) list.push(path.join(resources, 'silero-vad', VAD_ONNX_MODEL));
  list.push(path.join(process.cwd(), 'assets', 'silero-vad', VAD_ONNX_MODEL));
  list.push(path.join(process.cwd(), '..', 'assets', 'silero-vad', VAD_ONNX_MODEL));
  return Array.from(new Set(list));
}

/** 内置 wasm 运行时目录：发行版在 resources/ort-wasm，开发态在 node_modules */
export function wasmDirCandidates(): string[] {
  const list: string[] = [];
  const resources = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (resources) list.push(path.join(resources, 'ort-wasm'));
  list.push(path.join(process.cwd(), 'node_modules', 'onnxruntime-web', 'dist'));
  list.push(path.join(process.cwd(), '..', 'node_modules', 'onnxruntime-web', 'dist'));
  return Array.from(new Set(list));
}

export function pickWasmDir(exists: (file: string) => boolean = fs.existsSync): string | null {
  for (const dir of wasmDirCandidates()) {
    if (exists(path.join(dir, 'ort-wasm-simd-threaded.wasm'))) return dir;
  }
  return null;
}

export function pickModelPath(exists: (file: string) => boolean = fs.existsSync): string | null {
  for (const file of modelCandidates()) {
    if (exists(file)) return file;
  }
  return null;
}

/**
 * 默认运行时：内置 onnxruntime-web（wasm）。
 *
 * 为什么不用 onnxruntime-node：它是原生二进制，要解包 asar、依赖 VC++ 运行库，
 * 每次升级 Electron 都得重建，出问题时还分不清是环境还是代码——普通用户机器上最难排查的正是这类。
 * wasm 版多花约 2.7 倍时间（13.6s 素材 154ms vs 57ms，仍是 90× 以上实时），
 * 换来的是零原生依赖、跨平台同一份产物，实测两边语音段逐段完全一致。
 *
 * 两个 Windows 上必须注意的点：
 *   ① wasmPaths 必须给 file:// URL，给绝对路径会报 ERR_UNSUPPORTED_ESM_URL_SCHEME；
 *   ② file:// 下没有 COOP/COEP 头，多线程 wasm 起不来，只能单线程(numThreads=1)。
 */
async function loadRuntime(): Promise<OrtLike> {
  if (deps.loadOrt) {
    ortCache = (await deps.loadOrt()) as OrtLike;
    return ortCache;
  }
  const dir = pickWasmDir();
  if (!dir) {
    throw new Error(`缺少内置推理运行时文件（ort-wasm），寻找位置：${wasmDirCandidates().join(' | ')}`);
  }
  const entry = path.join(dir, 'ort.node.min.mjs');
  if (!fs.existsSync(entry)) {
    throw new Error(`内置推理运行时缺少入口文件：${entry}`);
  }
  const mod = (await import(pathToFileURL(entry).href)) as unknown as OrtLike & {
    env?: { wasm?: { numThreads?: number; wasmPaths?: string } };
  };
  if (mod.env && mod.env.wasm) {
    mod.env.wasm.numThreads = 1;
    mod.env.wasm.wasmPaths = pathToFileURL(dir.endsWith(path.sep) ? dir : dir + path.sep).href;
  }
  ortCache = mod;
  ortRuntime = 'wasm';
  return ortCache;
}

/** 运行时 + 模型是否都就绪；原因写成用户能看懂的一句话 */
export async function onnxStatus(): Promise<{ ok: boolean; reason: string; modelPath: string; runtime: OrtRuntimeKind }> {
  const model = pickModelPath();
  if (!model) {
    statusCache = { ok: false, reason: `缺少内置语音检测模型（${VAD_ONNX_MODEL}），安装包可能不完整` };
    return { ...statusCache, modelPath: '', runtime: 'none' };
  }
  if (statusCache) return { ...statusCache, modelPath: model, runtime: ortRuntime };
  try {
    await loadRuntime();
    statusCache = { ok: true, reason: `silero VAD（内置 ONNX / ${ortRuntime}）可用` };
  } catch (err) {
    const detail = (err as Error).message || String(err);
    statusCache = {
      ok: false,
      reason: `${VAD_ONNX_RUNTIME_HINT}（原始信息：${detail.slice(0, 120)}）`,
    };
  }
  return { ...statusCache, modelPath: model, runtime: ortRuntime };
}

async function getSession(modelPath: string): Promise<OrtSessionLike> {
  if (sessionCache && sessionCache.modelPath === modelPath) return sessionCache.session;
  const ort = await loadRuntime();
  const session = await ort.InferenceSession.create(modelPath, { intraOpNumThreads: 1, interOpNumThreads: 1 });
  for (const name of ['input', 'state', 'sr']) {
    if (!session.inputNames.includes(name)) {
      throw new Error(`模型输入不匹配：缺少 ${name}（实际 ${session.inputNames.join(',')}）`);
    }
  }
  sessionCache = { modelPath, session };
  return session;
}

/** ffmpeg → 16k 单声道 s16le 裸 PCM（管道，不落盘；超长直接拒绝） */
export function readPcmViaFfmpeg(file: string, timeoutMs: number): Promise<PcmRead> {
  return new Promise((resolve) => {
    const child = spawn(
      'ffmpeg',
      ['-hide_banner', '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', '-'],
      { windowsHide: true },
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    let settled = false;
    const finish = (payload: PcmRead): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      finish({ ok: false, error: `ffmpeg 解码超时（${timeoutMs}ms）` });
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_PCM_BYTES) {
        try { child.kill() } catch { /* 已退出 */ }
        finish({ ok: false, error: `音频超过 ${Math.round(MAX_SECONDS / 60)} 分钟，整段读入内存不合适，请先切短再检测` });
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-2000);
    });
    child.on('error', (err) => finish({ ok: false, error: `无法启动 ffmpeg：${err.message}` }));
    child.on('close', (code) => {
      if (code !== 0) {
        finish({ ok: false, error: `音频解码失败：${stderr.slice(-300) || `ffmpeg 退出码 ${code}`}` });
        return;
      }
      const pcm = Buffer.concat(chunks);
      finish(pcm.length ? { ok: true, pcm } : { ok: false, error: '解码结果是空音频' });
    });
  });
}

/**
 * 逐窗推理：返回每个窗口的语音概率。
 *
 * 注意 silero v5 的 ONNX 约定（官方 OnnxWrapper 里写死的）：每步喂进去的不是 512 个样本，
 * 而是「上一次音频的尾巴 64 个样本 + 本次 512 个样本」= 576，状态张量另走 state/stateN。
 * 少拼这 64 个上文时模型不报错、照样出概率，但概率全是 0.02~0.03（实测最大 0.029），
 * 表现就是「整段都判成静音」——所以这里必须严格按官方约定拼。
 */
export async function computeProbs(
  session: OrtSessionLike,
  ort: OrtLike,
  pcm: Buffer,
): Promise<{ probs: Float32Array; samples: number }> {
  const samples = Math.floor(pcm.length / 2);
  const windows = Math.max(1, Math.ceil(samples / WINDOW));
  const probs = new Float32Array(windows);
  // 结合上下文：context + 当前窗口
  const feed = new Float32Array(CONTEXT + WINDOW);
  let context = new Float32Array(CONTEXT);
  let state = new Float32Array(2 * 1 * 128);
  const srTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);

  for (let index = 0; index < windows; index += 1) {
    feed.fill(0);
    feed.set(context, 0);
    const offset = index * WINDOW;
    const count = Math.min(WINDOW, samples - offset);
    for (let i = 0; i < count; i += 1) {
      // s16le → [-1,1)
      feed[CONTEXT + i] = pcm.readInt16LE((offset + i) * 2) / 32768;
    }
    const feeds: Record<string, unknown> = {
      input: new ort.Tensor('float32', feed, [1, CONTEXT + WINDOW]),
      state: new ort.Tensor('float32', state, [2, 1, 128]),
      sr: srTensor,
    };
    const out = await session.run(feeds);
    const output = out.output;
    probs[index] = output && output.data ? Number(output.data[0]) : 0;
    const next = out.stateN;
    if (next && next.data) state = Float32Array.from(next.data as ArrayLike<number>);
    // 下一轮的上文 = 本窗口最后 64 个样本
    context = feed.slice(WINDOW, WINDOW + CONTEXT);
  }

  return { probs, samples };
}

/**
 * 概率序列 → 语音区间（纯函数，门禁直接断言）。
 * 规则与 silero 官方 get_speech_timestamps 对齐：阈值 → 合并短静音 → 丢短语音 → 前后留白 → 裁剪合并。
 */
export function probsToSpeech(
  probs: ArrayLike<number>,
  totalSeconds: number,
  options: OnnxVadOptions = {},
): SpeechRange[] {
  const windowSec = WINDOW / SAMPLE_RATE;
  const threshold = Math.min(0.95, Math.max(0.05, options.threshold ?? 0.5));
  const minSilence = Math.max(0.05, options.minSilence ?? 0.35);
  const minSpeech = Math.max(0, options.minSpeech ?? 0.25);
  const pad = Math.max(0, options.pad ?? 0.03);

  // ① 先按阈值切出原始语音块
  const raw: SpeechRange[] = [];
  let open = -1;
  for (let i = 0; i < probs.length; i += 1) {
    const on = Number(probs[i]) >= threshold;
    if (on && open < 0) open = i;
    if (!on && open >= 0) {
      raw.push({ start: open * windowSec, end: i * windowSec });
      open = -1;
    }
  }
  if (open >= 0) raw.push({ start: open * windowSec, end: probs.length * windowSec });
  if (!raw.length) return [];

  // ② 间隔太短的相邻块合并（换气不切两段）
  const merged: SpeechRange[] = [];
  for (const item of raw) {
    const last = merged[merged.length - 1];
    if (last && item.start - last.end < minSilence) last.end = item.end;
    else merged.push({ ...item });
  }

  // ③ 丢掉过短的块（咔哒声/噪声）
  const kept = merged.filter((item) => item.end - item.start >= minSpeech);

  // ④ 前后留白 + 裁剪到素材范围，再合并接上的
  const out: SpeechRange[] = [];
  for (const item of kept) {
    const start = Math.max(0, item.start - pad);
    const end = Math.min(totalSeconds > 0 ? totalSeconds : item.end, item.end + pad);
    if (end <= start) continue;
    const last = out[out.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

const fail = (code: string, hint: string): OnnxVadResult => ({ ok: false, speech: [], duration: 0, error: { code, hint } });

/** 检测语音区间：模型/运行时任一缺失都如实报错，由上层决定是否回落 */
export async function detectSpeechOnnx(file: string, options: OnnxVadOptions = {}): Promise<OnnxVadResult> {
  const status = await onnxStatus();
  if (!status.ok) {
    const code = status.modelPath ? 'vad_onnx_runtime_missing' : 'vad_onnx_model_missing';
    return fail(code, status.reason);
  }
  const timeoutMs = Math.min(600_000, Math.max(30_000, options.timeoutMs ?? 240_000));

  let session: OrtSessionLike;
  let ort: OrtLike;
  try {
    ort = await loadRuntime();
    session = await getSession(status.modelPath);
  } catch (err) {
    return fail('vad_onnx_runtime_missing', `ONNX 运行时或模型加载失败：${(err as Error).message.slice(0, 200)}`);
  }

  const reader = deps.readPcm ?? readPcmViaFfmpeg;
  const pcm = await reader(file, timeoutMs);
  if (!pcm.ok || !pcm.pcm) return fail('vad_decode_failed', pcm.error || '音频解码失败');

  try {
    const { probs, samples } = await computeProbs(session, ort, pcm.pcm);
    const duration = samples / SAMPLE_RATE;
    // 整段静音是合法结果：ok=true + 空区间，由上层决定怎么提示（不当成失败）
    return { ok: true, speech: probsToSpeech(probs, duration, options), duration };
  } catch (err) {
    return fail('vad_onnx_failed', `silero ONNX 推理失败：${(err as Error).message.slice(0, 200)}`);
  }
}
