/**
 * 云端 / 本地 3D 生成（gen3d）
 *
 * 四条路：Tripo、Hyper3D Rodin（fal 队列）、Runway、本地 ComfyUI（Hunyuan3D 2.1 工作流）。
 * 统一抽象成任务：create → 后台轮询 → status → place（把 GLB 落进用户模型库并加进场景）。
 *
 * 配置存 dataDir()/gen3d.json（{tripo:{key,baseUrl}, rodin:{...}, runway:{...}, comfy:{...}}），
 * 与 settings.json 分开：这份配置里有密钥，读写都只在本模块，对外一律脱敏。
 * 未配置的 provider 在 create 时明确报「未配置 X 的 Key」，不伪造可用。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface Gen3dProviderConfig {
  key?: string;
  baseUrl?: string;
  /** ComfyUI 专用：工作流 JSON 的绝对路径 */
  workflow?: string;
}

export type Gen3dConfig = Record<string, Gen3dProviderConfig>;

interface Job {
  id: string;
  provider: string;
  mode: string;
  state: 'running' | 'done' | 'failed';
  progress: number;
  remoteId: string;
  /** 轮询用的地址（各家的状态接口不统一，创建时记下来最省事） */
  pollUrl: string;
  responseUrl: string;
  file: string;
  error: string;
  createdAt: number;
  startedAt: number;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_BASE: Record<string, string> = {
  tripo: 'https://api.tripo3d.ai/v2/openapi',
  rodin: 'https://queue.fal.run/fal-ai/hyper3d/rodin',
  runway: 'https://api.dev.runwayml.com/v1',
  comfy: 'http://127.0.0.1:8188',
};

const LABEL: Record<string, string> = {
  tripo: 'Tripo',
  rodin: 'Hyper3D Rodin',
  runway: 'Runway',
  comfy: 'ComfyUI',
};

/** 任务最长挂 10 分钟，超时如实失败，不无限轮询 */
const JOB_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 1500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return `${key.slice(0, 2)}····`;
  return `${key.slice(0, 4)}····${key.slice(-4)}`;
}

async function httpJson(url: string, init: RequestInit & { timeout?: number } = {}): Promise<any> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(init.timeout || 60000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status} ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`返回不是 JSON：${text.slice(0, 120)}`);
  }
}

async function httpBytes(url: string, timeout = 120000): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`下载模型失败 ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

export interface Gen3dDeps {
  /** 用户模型目录（与 box3d 的 user: 前缀同源） */
  modelDir: () => string;
  /** 把刚落盘的 GLB 加进 3D 场景 */
  addToScene: (fileName: string) => Promise<{ ok: boolean; [key: string]: unknown }>;
}

export class Gen3dService {
  private jobs = new Map<string, Job>();
  private seq = 0;

  constructor(private deps: Gen3dDeps) {}

  private configFile(): string {
    return path.join(path.dirname(this.deps.modelDir()), 'gen3d.json');
  }

  private readConfig(): Gen3dConfig {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configFile(), 'utf8')) as Gen3dConfig;
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  private baseOf(config: Gen3dConfig, provider: string): string {
    return String(config[provider]?.baseUrl || DEFAULT_BASE[provider] || '').replace(/\/+$/, '');
  }

  /** 配置写入：只收 key / baseUrl / workflow，返回脱敏后的整体状态 */
  configure(payload: { provider?: string; key?: string; baseUrl?: string; workflow?: string }) {
    const provider = String(payload.provider || '').trim();
    if (!DEFAULT_BASE[provider]) {
      return { ok: false, error: `不支持的 provider：${provider}（可用 tripo / rodin / runway / comfy）` };
    }
    const config = this.readConfig();
    const next = { ...(config[provider] || {}) } as Gen3dProviderConfig;
    if (typeof payload.key === 'string') next.key = payload.key.trim();
    if (typeof payload.baseUrl === 'string') next.baseUrl = payload.baseUrl.trim();
    if (typeof payload.workflow === 'string') next.workflow = payload.workflow.trim();
    config[provider] = next;
    fs.mkdirSync(path.dirname(this.configFile()), { recursive: true });
    fs.writeFileSync(this.configFile(), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    return { ...this.status(), ok: true, configured: provider };
  }

  /** 可用性：未配好就是未配好，key 只回脱敏串 */
  status() {
    const config = this.readConfig();
    const providers = Object.keys(DEFAULT_BASE).map((provider) => {
      const item = config[provider] || {};
      const baseUrl = this.baseOf(config, provider);
      const ready = provider === 'comfy'
        ? Boolean(String(item.workflow || '').trim() && String(item.baseUrl || '').trim())
        : Boolean(String(item.key || '').trim());
      return {
        provider,
        label: LABEL[provider],
        configured: ready,
        baseUrl,
        key: maskKey(String(item.key || '')),
        workflow: provider === 'comfy' ? String(item.workflow || '') : undefined,
        note: ready ? '' : (provider === 'comfy'
          ? '未配置 ComfyUI：需要填接口地址与 Hunyuan3D 工作流 JSON 路径'
          : `未配置 ${LABEL[provider]} 的 Key`),
      };
    });
    const running = [...this.jobs.values()].filter((job) => job.state === 'running').length;
    return { ok: true, providers, running, jobs: [...this.jobs.values()].map((job) => this.snapshot(job)) };
  }

  private snapshot(job: Job) {
    return {
      jobId: job.id,
      provider: job.provider,
      mode: job.mode,
      state: job.state,
      progress: job.progress,
      file: job.file,
      error: job.error,
      elapsedMs: Date.now() - job.startedAt,
    };
  }

  async handle(op: string, params: Record<string, any> = {}) {
    // 通道已经按 box3d.gen3d 命名空间隔离，助手工具则带 gen3d. 前缀，这里统一去掉
    const name = String(op || '').replace(/^gen3d\./, '');
    switch (name) {
      case 'status':
        return params.jobId ? this.jobStatus(String(params.jobId)) : this.status();
      case 'config':
        return this.configure(params as any);
      case 'create':
        return this.create(params);
      case 'place':
        return this.place(String(params.jobId || ''));
      default:
        return { ok: false, error: `未知的 gen3d 操作：${op}` };
    }
  }

  jobStatus(jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, error: `没有这个生成任务：${jobId}` };
    return { ok: true, ...this.snapshot(job) };
  }

  private createJob(provider: string, mode: string): Job {
    this.seq += 1;
    const job: Job = {
      id: `g${this.seq}-${Date.now().toString(36)}`,
      provider,
      mode,
      state: 'running',
      progress: 0,
      remoteId: '',
      pollUrl: '',
      responseUrl: '',
      file: '',
      error: '',
      createdAt: Date.now(),
      startedAt: Date.now(),
      timer: null,
    };
    this.jobs.set(job.id, job);
    return job;
  }

  async create(params: Record<string, any>) {
    const provider = String(params.provider || '').trim();
    const mode = params.mode === 'image' ? 'image' : 'text';
    const config = this.readConfig();
    if (!DEFAULT_BASE[provider]) {
      return { ok: false, error: `不支持的 provider：${provider || '（空）'}（可用 tripo / rodin / runway / comfy）` };
    }
    const item = config[provider] || {};
    if (provider === 'comfy') {
      if (!String(item.baseUrl || '').trim()) return { ok: false, error: 'ComfyUI 未配置接口地址（默认 http://127.0.0.1:8188）' };
      if (!String(item.workflow || '').trim()) return { ok: false, error: 'ComfyUI 未配置 Hunyuan3D 工作流 JSON（用 gen3d.config 指定 workflow 路径）' };
    } else if (!String(item.key || '').trim()) {
      return { ok: false, error: `未配置 ${LABEL[provider]} 的 Key（用 gen3d.config 写入）` };
    }
    const prompt = String(params.prompt || '').trim();
    if (mode === 'text' && !prompt) return { ok: false, error: '文生 3D 需要 prompt' };
    if (mode === 'image' && !String(params.imagePath || '').trim()) return { ok: false, error: '图生 3D 需要 imagePath（公网图片地址）' };

    const job = this.createJob(provider, mode);
    // 创建请求同步做：拿不到远端 id 就直接失败，不让助手以为任务已开始
    try {
      const created = await this.submit(job, params, item);
      job.remoteId = created.remoteId;
      job.pollUrl = created.pollUrl;
      job.responseUrl = created.responseUrl || '';
    } catch (err) {
      job.state = 'failed';
      job.error = `提交失败：${(err as Error).message}`;
      return { ok: false, jobId: job.id, error: job.error };
    }
    job.timer = setTimeout(() => { void this.pollLoop(job); }, POLL_INTERVAL_MS);
    return { ok: true, jobId: job.id, provider, mode, state: job.state };
  }

  private async submit(job: Job, params: Record<string, any>, item: Gen3dProviderConfig) {
    const config = this.readConfig();
    const base = this.baseOf(config, job.provider);
    const prompt = String(params.prompt || '');
    const imagePath = String(params.imagePath || '');
    if (job.provider === 'tripo') {
      const body: Record<string, unknown> = job.mode === 'text'
        ? { type: 'text_to_model', prompt }
        : { type: 'image_to_model', file: { type: 'url', url: imagePath } };
      if (params.texture !== false) body.texture = 'standard';
      const data = await httpJson(`${base}/task`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${item.key}` },
        body: JSON.stringify(body),
      });
      const taskId = data?.data?.task_id || data?.task_id;
      if (!taskId) throw new Error(`没有返回 task_id：${JSON.stringify(data).slice(0, 180)}`);
      return { remoteId: String(taskId), pollUrl: `${base}/task/${taskId}` };
    }
    if (job.provider === 'rodin') {
      const data = await httpJson(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Key ${item.key}` },
        body: JSON.stringify(job.mode === 'text' ? { prompt } : { input_image_urls: [imagePath] }),
      });
      if (!data?.status_url && !data?.request_id) throw new Error(`没有返回任务地址：${JSON.stringify(data).slice(0, 180)}`);
      return {
        remoteId: String(data.request_id || ''),
        pollUrl: String(data.status_url || ''),
        responseUrl: String(data.response_url || ''),
      };
    }
    if (job.provider === 'runway') {
      // Runway 的 3D 端点以官方文档为准：这里按「提交返回 id、任务查询返回输出」的通用形状实现
      const data = await httpJson(`${base}/text_to_3d`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${item.key}` },
        body: JSON.stringify({ prompt }),
      });
      const id = data?.id || data?.taskId;
      if (!id) throw new Error(`没有返回任务 id：${JSON.stringify(data).slice(0, 180)}`);
      return { remoteId: String(id), pollUrl: `${base}/tasks/${id}` };
    }
    // comfy：把工作流里的占位换成 prompt，再提交
    const workflow = JSON.parse(fs.readFileSync(String(item.workflow), 'utf8')) as Record<string, any>;
    const filled = JSON.parse(JSON.stringify(workflow).replace(/\{\{PROMPT\}\}/g, prompt.replace(/"/g, '\\"')));
    const data = await httpJson(`${base}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: filled, client_id: job.id }),
    });
    if (!data?.prompt_id) throw new Error(`ComfyUI 没有返回 prompt_id：${JSON.stringify(data).slice(0, 180)}`);
    return { remoteId: String(data.prompt_id), pollUrl: `${base}/history/${data.prompt_id}` };
  }

  private async pollLoop(job: Job) {
    const config = this.readConfig();
    const base = this.baseOf(config, job.provider);
    try {
      while (job.state === 'running') {
        if (Date.now() - job.startedAt > JOB_TIMEOUT_MS) throw new Error('生成超时（10 分钟）');
        const modelUrl = await this.pollOnce(job, base);
        if (modelUrl) {
          const bytes = await httpBytes(modelUrl);
          if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67) {
            throw new Error('下载到的不是 GLB（缺 glTF 头）');
          }
          const dir = this.deps.modelDir();
          fs.mkdirSync(dir, { recursive: true });
          const name = `gen3d-${job.provider}-${Date.now()}.glb`;
          fs.writeFileSync(path.join(dir, name), bytes);
          job.file = name;
          job.progress = 100;
          job.state = 'done';
          return;
        }
        await sleep(POLL_INTERVAL_MS);
      }
    } catch (err) {
      job.state = 'failed';
      job.error = (err as Error).message;
    } finally {
      job.timer = null;
    }
  }

  /** 各家轮询归一到「没完成返回空、完成返回模型地址」 */
  private async pollOnce(job: Job, base: string): Promise<string> {
    if (job.provider === 'tripo') {
      const data = await httpJson(job.pollUrl, { headers: { authorization: `Bearer ${this.readConfig().tripo?.key || ''}` } });
      const status = String(data?.data?.status || data?.status || '');
      job.progress = Number(data?.data?.progress ?? data?.progress ?? job.progress) || job.progress;
      if (status === 'failed' || status === 'banned') throw new Error(`Tripo 任务失败：${status}`);
      if (status !== 'success') return '';
      const output = data?.data?.output || data?.output || {};
      return String(output.pbr_model?.url || output.pbr_model || output.model?.url || output.model || '');
    }
    if (job.provider === 'rodin') {
      const status = await httpJson(job.pollUrl, { headers: { authorization: `Key ${this.readConfig().rodin?.key || ''}` } });
      const state = String(status?.status || '');
      if (state === 'FAILED' || state === 'ERROR') throw new Error(`Rodin 任务失败：${state}`);
      if (state !== 'COMPLETED') return '';
      const result = job.responseUrl
        ? await httpJson(job.responseUrl, { headers: { authorization: `Key ${this.readConfig().rodin?.key || ''}` } })
        : status;
      return String(result?.model_mesh?.url || result?.model?.url || result?.glb?.url || '');
    }
    if (job.provider === 'runway') {
      const data = await httpJson(job.pollUrl, { headers: { authorization: `Bearer ${this.readConfig().runway?.key || ''}` } });
      const state = String(data?.status || '');
      if (state === 'FAILED' || state === 'CANCELED') throw new Error(`Runway 任务失败：${state}`);
      if (state !== 'SUCCEEDED' && state !== 'SUCCESS') return '';
      const output = Array.isArray(data?.output) ? data.output[0] : data?.output;
      return String(output?.url || output || data?.url || '');
    }
    // comfy：history 里有 outputs 才算完成
    const history = await httpJson(job.pollUrl);
    const entry = history?.[job.remoteId];
    if (!entry) return '';
    if (entry.status && entry.status.status_str === 'error') throw new Error(`ComfyUI 执行失败：${JSON.stringify(entry.status).slice(0, 160)}`);
    const outputs = entry.outputs || {};
    for (const node of Object.values<any>(outputs)) {
      for (const key of ['glb', 'gltf', 'models', 'result', 'files']) {
        const list = node?.[key];
        if (!Array.isArray(list)) continue;
        const hit = list.find((item: any) => /\.(glb|gltf)$/i.test(String(item.filename || '')));
        if (hit) {
          return `${base}/view?filename=${encodeURIComponent(hit.filename)}&subfolder=${encodeURIComponent(hit.subfolder || '')}&type=${hit.type || 'output'}`;
        }
      }
    }
    return '';
  }

  async place(jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, error: `没有这个生成任务：${jobId}` };
    if (job.state === 'running') return { ok: false, error: '任务还没完成，先查 gen3d.status', state: job.state };
    if (job.state === 'failed') return { ok: false, error: job.error || '任务失败', state: job.state };
    const file = path.join(this.deps.modelDir(), job.file);
    if (!job.file || !fs.existsSync(file)) return { ok: false, error: '生成结果文件不存在，可能已被清理' };
    const added = await this.deps.addToScene(job.file);
    return { ...added, jobId, file: job.file, provider: job.provider };
  }

  /** 助手侧统一出文本 */
  async text(op: string, params: Record<string, any> = {}): Promise<string> {
    const result = await this.handle(op, params);
    return JSON.stringify(result, null, 2);
  }
}
