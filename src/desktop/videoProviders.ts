import crypto from 'node:crypto';
import fs from 'node:fs';
import type { VideoGenerationMode } from './presets/canvasCatalog.js';

/** 视频服务商标识：火山方舟 / 可灵 / 阿里云百炼 HappyWan */
export type VideoProviderId = 'ark' | 'kling' | 'happywan';

export interface VideoProviderConfig {
  provider: VideoProviderId;
  baseUrl: string;
  path: string;
  apiKey: string;
  model: string;
  headers?: string;
}

export interface VideoProviderRequest {
  prompt: string;
  ratio: string;
  duration: number;
  resolution: string;
  model: string;
  mode: VideoGenerationMode;
  /** 首帧（data URL） */
  imageData?: string;
  /** 尾帧（data URL） */
  lastFrameData?: string;
  /** 全模态参考素材：source 为 data:、https:、asset:// 或 oss:// */
  referenceMedia?: { kind: 'image' | 'video' | 'audio'; source: string }[];
  /** 镜头控制：仅当前服务商开放该参数时才会被画布下发（目前只有可灵） */
  camera?: { type: string; strength?: number };
}

export type VideoStage = 'queued' | 'running' | 'downloading' | 'done';

export interface VideoProviderHooks {
  onStage(stage: VideoStage, percent: number, elapsed: number, taskId?: string): void;
  isAborted(): boolean;
}

export interface VideoProviderResult {
  taskId: string;
  size: number;
  elapsedMs: number;
}

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

const POLL_MS = 5000;
const TIMEOUT_MS = 10 * 60 * 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 解析附加请求头（JSON 文本），非法时忽略 */
function extraHeaders(cfg: VideoProviderConfig): Record<string, string> {
  const text = String(cfg.headers || '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) out[key] = String(value);
    return out;
  } catch {
    return {};
  }
}

/** 可灵鉴权：AccessKey:Secret 现签 JWT；不含冒号则视为现成 token */
function klingToken(key: string): string {
  const text = String(key || '').trim();
  if (!text.includes(':')) return text;
  const [accessKey, secretKey] = text.split(':');
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: accessKey, exp: now + 1800, nbf: now - 5 })}`;
  const signature = crypto.createHmac('sha256', secretKey).update(data).digest('base64url');
  return `${data}.${signature}`;
}

/** 4K 仅 happywan-prime 支持，前置拦截避免无谓请求 */
function assertHappywanResolution(model: string, resolution: string) {
  if (String(resolution).toUpperCase() === '4K' && !/prime/i.test(model)) {
    throw new Error('4K 仅 happywan-prime 支持，标准版请选择 480P/720P/1080P');
  }
}

async function download(url: string, outFile: string, fetchImpl: FetchImpl): Promise<number> {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`视频下载失败（${res.status}）`);
  const buffer = Buffer.from(new Uint8Array(await res.arrayBuffer()));
  fs.writeFileSync(outFile, buffer);
  return buffer.length;
}

/** 三家共用的下载收尾：下载 → 落盘 → 完成进度 */
async function finishVideo(
  url: string,
  outFile: string,
  fetchImpl: FetchImpl,
  hooks: VideoProviderHooks,
  startedAt: number,
  taskId: string,
): Promise<VideoProviderResult> {
  hooks.onStage('downloading', 93, Math.round((Date.now() - startedAt) / 1000), taskId);
  const size = await download(url, outFile, fetchImpl);
  const elapsedMs = Date.now() - startedAt;
  hooks.onStage('done', 100, Math.round(elapsedMs / 1000), taskId);
  return { taskId, size, elapsedMs };
}

/** 轮询直到满足条件；统一处理取消与超时 */
async function poll<T>(
  hooks: VideoProviderHooks,
  startedAt: number,
  taskId: string,
  step: () => Promise<{ done: boolean; failed?: string; value?: T }>,
): Promise<T> {
  while (Date.now() - startedAt < TIMEOUT_MS) {
    await sleep(POLL_MS);
    if (hooks.isAborted()) throw Object.assign(new Error('已取消'), { canceled: true });
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    hooks.onStage('running', Math.min(90, 6 + Math.round((elapsed / 600) * 84)), elapsed, taskId);
    const result = await step();
    if (result.failed) throw new Error(result.failed);
    if (result.done) return result.value as T;
  }
  throw new Error('视频生成超时（10 分钟）');
}

/* ── 火山方舟 Seedance ── */
/** 画布目录 ID → 方舟官方 Model ID（官方文档已公布；draft 沿用 2.5 正式模型，仅作预览档） */
const ARK_MODEL_MAP: Record<string, string> = {
  'star-video2.5': 'doubao-seedance-2-5-260628',
  'star-video2.5-draft': 'doubao-seedance-2-5-260628',
  'star-video2.5-flash': 'doubao-seedance-2-5-flash-261115',
  'star-video2.6': 'doubao-seedance-2-6-261215',
  'star-video2.6-flash': 'doubao-seedance-2-6-flash-261215',
};

/** 画布 ID 映射为官方 Model ID；用户直接填 doubao-/ep- 等官方值时原样使用 */
function resolveArkModel(model: string): string {
  const value = String(model || '').trim();
  return ARK_MODEL_MAP[value] || value;
}

async function runArk(
  cfg: VideoProviderConfig,
  req: VideoProviderRequest,
  hooks: VideoProviderHooks,
  outFile: string,
  fetchImpl: FetchImpl,
  startedAt: number,
): Promise<VideoProviderResult> {
  const base = cfg.baseUrl.replace(/\/$/, '');
  const path = cfg.path || '/contents/generations/tasks';
  const model = resolveArkModel(req.model);
  const mode = req.mode || 'text';
  const text = `${req.prompt} --ratio ${req.ratio} --dur ${req.duration} --resolution ${String(req.resolution).toLowerCase()}`;
  const content: Array<Record<string, unknown>> = [{ type: 'text', text }];
  if (mode === 'image' || mode === 'frames') {
    if (req.imageData) content.push({ type: 'image_url', image_url: { url: req.imageData }, role: 'first_frame' });
    if (mode === 'frames' && req.lastFrameData) {
      content.push({ type: 'image_url', image_url: { url: req.lastFrameData }, role: 'last_frame' });
    }
  }
  if (mode === 'omni' || mode === 'reference' || mode === 'edit' || mode === 'extend') {
    for (const media of req.referenceMedia || []) {
      const field = `${media.kind}_url`;
      content.push({ type: field, [field]: { url: media.source }, role: `reference_${media.kind}` });
    }
  }
  const headers = { 'content-type': 'application/json', Authorization: `Bearer ${cfg.apiKey}`, ...extraHeaders(cfg) };
  const body: Record<string, unknown> = { model, content };
  if (mode === 'omni' || mode === 'reference') body.omni_reference_task_type = 'auto';
  if (mode === 'edit' || mode === 'extend') body.omni_reference_task_type = mode;

  const create = await fetchImpl(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const created = (await create.json()) as { id?: string; error?: { message?: string } };
  if (!create.ok || !created.id) {
    throw new Error(`任务创建失败（${create.status}）：${created.error?.message || JSON.stringify(created).slice(0, 200)}`);
  }
  hooks.onStage('queued', 2, 0, created.id);
  const taskId = created.id;
  const url = await poll<string>(hooks, startedAt, taskId, async () => {
    const res = await fetchImpl(`${base}${path}/${taskId}`, { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
    const task = (await res.json()) as { status?: string; content?: { video_url?: string }; error?: { message?: string } };
    if (task.status === 'failed') return { done: false, failed: '视频生成失败：' + (task.error?.message || '未知原因') };
    if (task.status === 'succeeded') {
      if (!task.content?.video_url) return { done: false, failed: '任务成功但没有返回视频地址' };
      return { done: true, value: task.content.video_url };
    }
    return { done: false };
  });
  return finishVideo(url, outFile, fetchImpl, hooks, startedAt, taskId);
}

/* ── 可灵 Kling 4.5 ── */
/** 镜头运动 → 可灵 camera_control 的轴向与方向（幅度由 strength 决定） */
const KLING_CAMERA_AXIS: Record<string, { pan?: number; tilt?: number; zoom?: number; roll?: number }> = {
  push_in: { zoom: 1 },
  pull_out: { zoom: -1 },
  zoom_in: { zoom: 1 },
  zoom_out: { zoom: -1 },
  pan_left: { pan: -1 },
  pan_right: { pan: 1 },
  tilt_up: { tilt: -1 },
  tilt_down: { tilt: 1 },
  orbit_left: { pan: -1, roll: -1 },
  orbit_right: { pan: 1, roll: 1 },
};

/** 当前直连服务商是否开放镜头控制参数：画布侧按同一份名单决定是否下发 */
export const CAMERA_SUPPORTED_PROVIDERS: Readonly<Record<string, boolean>> = { kling: true, ark: false, happywan: false };

function klingCameraControl(camera?: { type?: string; strength?: number }) {
  const axis = KLING_CAMERA_AXIS[String(camera?.type || '')];
  if (!axis) return null;
  const level = Math.max(1, Math.min(10, Math.round(Number(camera?.strength) || 5)));
  const config: Record<string, number> = {};
  Object.entries(axis).forEach(([key, dir]) => {
    config[key] = (dir as number) * level;
  });
  return { type: 'simple', config };
}

async function runKling(
  cfg: VideoProviderConfig,
  req: VideoProviderRequest,
  hooks: VideoProviderHooks,
  outFile: string,
  fetchImpl: FetchImpl,
  startedAt: number,
): Promise<VideoProviderResult> {
  const base = cfg.baseUrl.replace(/\/$/, '');
  const model = req.model;
  if (req.mode !== 'text' && req.mode !== 'image') throw new Error('可灵 4.5 不支持该生成模式');
  const hasImage = req.mode === 'image' && Boolean(req.imageData);
  const path = (cfg.path || '/v1/videos/text2video').replace('text2video', hasImage ? 'image2video' : 'text2video');
  const headers = { 'content-type': 'application/json', Authorization: `Bearer ${klingToken(cfg.apiKey)}`, ...extraHeaders(cfg) };
  const body: Record<string, unknown> = {
    model_name: model,
    prompt: req.prompt,
    duration: String(req.duration),
    aspect_ratio: req.ratio,
    mode: String(req.resolution).toUpperCase() === '480P' ? 'std' : 'pro',
  };
  if (hasImage) body.image = String(req.imageData).replace(/^data:image\/\w+;base64,/, '');
  // 镜头控制：可灵直连的 simple 模式，config 用 -10..10 的整数表达方向与幅度
  const cameraControl = klingCameraControl(req.camera);
  if (cameraControl) body.camera_control = cameraControl;

  const create = await fetchImpl(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const created = (await create.json()) as { code?: number; message?: string; data?: { task_id?: string } };
  const taskId = created.data?.task_id;
  if (!create.ok || !taskId) {
    throw new Error(`任务创建失败（${create.status}）：${created.message || JSON.stringify(created).slice(0, 200)}`);
  }
  hooks.onStage('queued', 2, 0, taskId);
  const url = await poll<string>(hooks, startedAt, taskId, async () => {
    const res = await fetchImpl(`${base}/v1/videos/${taskId}`, { headers: { Authorization: `Bearer ${klingToken(cfg.apiKey)}` } });
    const task = (await res.json()) as {
      data?: { task_status?: string; task_status_msg?: string; task_result?: { videos?: Array<{ url?: string }> } };
    };
    const status = String(task.data?.task_status || '');
    if (status === 'failed') return { done: false, failed: '视频生成失败：' + (task.data?.task_status_msg || '未知原因') };
    if (status === 'succeed') {
      const link = task.data?.task_result?.videos?.[0]?.url;
      if (!link) return { done: false, failed: '任务成功但没有返回视频地址' };
      return { done: true, value: link };
    }
    return { done: false };
  });
  return finishVideo(url, outFile, fetchImpl, hooks, startedAt, taskId);
}

/* ── 阿里云百炼 HappyWan ── */
async function runHappywan(
  cfg: VideoProviderConfig,
  req: VideoProviderRequest,
  hooks: VideoProviderHooks,
  outFile: string,
  fetchImpl: FetchImpl,
  startedAt: number,
): Promise<VideoProviderResult> {
  const base = cfg.baseUrl.replace(/\/$/, '');
  const model = req.model;
  assertHappywanResolution(model, req.resolution);
  const path = cfg.path || '/api/v1/services/aigc/video-generation/video-synthesis';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    Authorization: `Bearer ${cfg.apiKey}`,
    'X-DashScope-Async': 'enable',
    ...extraHeaders(cfg),
  };
  const media: Array<Record<string, unknown>> = [];
  const mode = req.mode || 'text';
  if (mode === 'image' || mode === 'frames') {
    if (req.imageData) media.push({ type: 'first_frame', url: req.imageData });
    if (mode === 'frames' && req.lastFrameData) media.push({ type: 'last_frame', url: req.lastFrameData });
  }
  if (mode === 'omni' || mode === 'reference' || mode === 'edit' || mode === 'extend') {
    for (const item of req.referenceMedia || []) media.push({ type: `reference_${item.kind}`, url: item.source });
  }
  const referenceTaskType = mode === 'edit' || mode === 'extend'
    ? mode
    : (mode === 'omni' || mode === 'reference' ? 'reference' : 'auto');
  const body = {
    model,
    input: { prompt: req.prompt, ...(media.length ? { media } : {}) },
    parameters: {
      duration: req.duration,
      ratio: req.ratio,
      resolution: String(req.resolution).toUpperCase(),
      audio: true,
      prompt_extend: true,
      reference_task_type: referenceTaskType,
    },
  };

  const create = await fetchImpl(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const created = (await create.json()) as { output?: { task_id?: string }; message?: string; code?: string };
  const taskId = created.output?.task_id;
  if (!create.ok || !taskId) {
    throw new Error(`任务创建失败（${create.status}）：${created.message || JSON.stringify(created).slice(0, 200)}`);
  }
  hooks.onStage('queued', 2, 0, taskId);
  const url = await poll<string>(hooks, startedAt, taskId, async () => {
    const res = await fetchImpl(`${base}/api/v1/tasks/${taskId}`, { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
    const task = (await res.json()) as {
      output?: { task_status?: string; video_url?: string; message?: string };
    };
    const status = String(task.output?.task_status || '');
    if (status === 'FAILED' || status === 'CANCELED') {
      return { done: false, failed: '视频生成失败：' + (task.output?.message || status) };
    }
    if (status === 'SUCCEEDED') {
      if (!task.output?.video_url) return { done: false, failed: '任务成功但没有返回视频地址' };
      return { done: true, value: task.output.video_url };
    }
    return { done: false };
  });
  return finishVideo(url, outFile, fetchImpl, hooks, startedAt, taskId);
}

/** 统一入口：按服务商分派 */
export async function runVideoProvider(
  cfg: VideoProviderConfig,
  req: VideoProviderRequest,
  hooks: VideoProviderHooks,
  outFile: string,
  fetchImpl: FetchImpl = fetch,
): Promise<VideoProviderResult> {
  const base = String(cfg.baseUrl || '').trim().replace(/\/$/, '');
  if (!base) throw new Error('未配置接口地址，请到 设置 → 模型接入 填写');
  if (base.includes('{')) throw new Error('接口地址含占位符，请替换 {WorkspaceId} 等变量后重试');
  if (!String(cfg.apiKey || '').trim()) throw new Error('未配置 API Key，请到 设置 → 模型接入 填写');
  const startedAt = Date.now();
  // 模型回退只在这里处理一次，适配器统一使用归一化后的 req.model
  const request = { ...req, model: String(req.model || cfg.model || '').trim() };
  if (cfg.provider === 'kling') return runKling(cfg, request, hooks, outFile, fetchImpl, startedAt);
  if (cfg.provider === 'happywan') return runHappywan(cfg, request, hooks, outFile, fetchImpl, startedAt);
  return runArk(cfg, request, hooks, outFile, fetchImpl, startedAt);
}
