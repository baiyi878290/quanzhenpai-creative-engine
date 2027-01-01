/**
 * 云端音乐 / 音效生成：三种分支（ark 任务轮询 / openai 一次性返回 / custom 自定义取值），
 * 产物统一下载落盘后交回画布与音频页，失败一律原文透传。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveEndpoint, type ApiEndpointConfig } from './apiConfig.js';
import { errorText } from './errors.js';

export type AudioProviderKind = 'ark' | 'openai' | 'custom';

export interface AudioGenRequest {
  prompt: string;
  /** 期望时长（秒），服务商不支持时忽略 */
  seconds?: number;
  kind?: 'music' | 'sfx';
}

export interface AudioGenResult {
  ok: boolean;
  /** file:/// 形式，可直接给渲染层 */
  path?: string;
  /** 本地绝对路径 */
  raw?: string;
  name?: string;
  model?: string;
  provider?: AudioProviderKind;
  error?: string;
}

export interface AudioGenDeps {
  /** 产物目录（项目 audio 目录或全局 audio 目录） */
  outDir: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  pollAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const AUDIO_NOT_CONFIGURED =
  '未配置云端音乐/音效模型（设置 → 模型接入 → 音乐 / 音效生成）；画布与音频页仍可用本机 ComfyUI 工作流出音乐';

const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|flac)(\?|$)/i;

function extraOf(config: ApiEndpointConfig): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(config.extra || '').trim() || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* 附加参数不是合法 JSON 时按空处理，配置校验里已会提示 */
  }
  return {};
}

/** 附加参数里写 provider 可强制指定分支；否则按地址与路径猜 */
export function providerOf(config: ApiEndpointConfig): AudioProviderKind {
  const declared = String(extraOf(config).provider || '').trim().toLowerCase();
  if (declared === 'ark' || declared === 'openai' || declared === 'custom') return declared;
  const base = String(config.baseUrl || '').toLowerCase();
  if (base.includes('ark.cn-beijing.volces.com')) return 'ark';
  if (base.includes('api.openai.com') || /\/audio\/generations/i.test(String(config.path || ''))) return 'openai';
  return 'custom';
}

function headersOf(config: ApiEndpointConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  try {
    const extra = JSON.parse(String(config.headers || '').trim() || '{}') as unknown;
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
      Object.assign(headers, extra as Record<string, string>);
    }
  } catch {
    /* 请求头不是合法 JSON 时只用默认头 */
  }
  return headers;
}

/** 从任意响应结构里找出音频地址：优先音频后缀，其次 url 类键名 */
export function pickAudioUrl(node: unknown, depth = 0): string {
  if (depth > 6 || node === null || node === undefined) return '';
  if (typeof node === 'string') return AUDIO_EXT.test(node) && /^(https?:|data:)/i.test(node) ? node : '';
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = pickAudioUrl(item, depth + 1);
      if (hit) return hit;
    }
    return '';
  }
  if (typeof node !== 'object') return '';
  const record = node as Record<string, unknown>;
  for (const key of ['audio_url', 'audioUrl', 'url', 'src', 'file_url', 'fileUrl']) {
    const value = record[key];
    if (typeof value === 'string' && /^(https?:|data:)/i.test(value)) return value;
  }
  for (const value of Object.values(record)) {
    const hit = pickAudioUrl(value, depth + 1);
    if (hit) return hit;
  }
  return '';
}

/** 按 a.b.0.c 取值，供 custom 分支指定取址路径 */
function valueAtPath(node: unknown, dotted: string): unknown {
  if (!dotted) return undefined;
  let cursor: unknown = node;
  for (const part of dotted.split('.')) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      cursor = cursor[index];
      continue;
    }
    if (typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function extFrom(contentType: string, url: string): string {
  const byType = /audio\/(mpeg|wav|mp4|x-m4a|aac|ogg|flac)/i.exec(contentType || '');
  if (byType) {
    const map: Record<string, string> = { mpeg: 'mp3', wav: 'wav', mp4: 'm4a', 'x-m4a': 'm4a', aac: 'aac', ogg: 'ogg', flac: 'flac' };
    return map[byType[1].toLowerCase()] || 'mp3';
  }
  const byUrl = /\.(mp3|wav|m4a|aac|ogg|flac)/i.exec(url || '');
  return byUrl ? byUrl[1].toLowerCase() : 'mp3';
}

async function saveRemote(value: string, deps: AudioGenDeps, fetcher: typeof fetch): Promise<{ raw: string; name: string }> {
  fs.mkdirSync(deps.outDir, { recursive: true });
  const stamp = Date.now();
  if (/^data:/i.test(value)) {
    const match = /^data:([^;,]+)?;base64,(.*)$/i.exec(value);
    if (!match) throw new Error('音频数据不是合法的 base64 data URL');
    const ext = extFrom(match[1] || '', '');
    const raw = path.join(deps.outDir, `music-${stamp}.${ext}`);
    fs.writeFileSync(raw, Buffer.from(match[2], 'base64'));
    return { raw, name: path.basename(raw) };
  }
  const res = await fetcher(value, { method: 'GET' });
  if (!res.ok) throw new Error(`音频下载失败 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  const buffer = Buffer.from(new Uint8Array(await res.arrayBuffer()));
  if (!buffer.length) throw new Error('音频下载结果为空');
  const raw = path.join(deps.outDir, `music-${stamp}.${extFrom(res.headers.get('content-type') || '', value)}`);
  fs.writeFileSync(raw, buffer);
  return { raw, name: path.basename(raw) };
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`接口返回的不是 JSON：${text.slice(0, 200)}`);
  }
}

export async function generateAudio(
  config: ApiEndpointConfig | undefined,
  req: AudioGenRequest,
  deps: AudioGenDeps,
): Promise<AudioGenResult> {
  const prompt = String(req.prompt || '').trim();
  if (!prompt) return { ok: false, error: '先写一句音乐 / 音效描述' };
  if (!config || !config.enabled || !resolveEndpoint(config)) return { ok: false, error: AUDIO_NOT_CONFIGURED };

  const fetcher = deps.fetchImpl || fetch;
  const endpoint = resolveEndpoint(config);
  const provider = providerOf(config);
  const extra = extraOf(config);
  const sleep = deps.sleep || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const extraBody = (() => {
    const body = extra.body;
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  })();
  const headers = headersOf(config);

  const finish = async (url: string): Promise<AudioGenResult> => {
    const saved = await saveRemote(url, deps, fetcher);
    return {
      ok: true,
      path: `file:///${saved.raw.replace(/\\/g, '/')}`,
      raw: saved.raw,
      name: saved.name,
      model: config.model || '',
      provider,
    };
  };

  try {
    if (provider === 'ark') {
      const body = {
        ...extraBody,
        ...(config.model ? { model: config.model } : {}),
        content: [{ type: 'text', text: prompt }],
        ...(req.seconds ? { duration: req.seconds } : {}),
      };
      const res = await fetcher(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!res.ok) return { ok: false, error: `音乐接口返回 ${res.status}：${(await res.text()).slice(0, 300)}` };
      const created = await readJson(res);
      const direct = pickAudioUrl(created);
      if (direct) return finish(direct);
      const record = created as Record<string, unknown>;
      const id = String(record.id || (record.data as Record<string, unknown> | undefined)?.id || '');
      if (!id) return { ok: false, error: '音乐接口没有返回任务 ID，也没有音频地址' };
      const attempts = deps.pollAttempts ?? 60;
      const gap = deps.pollIntervalMs ?? 2000;
      for (let i = 0; i < attempts; i += 1) {
        await sleep(gap);
        const poll = await fetcher(`${endpoint}/${id}`, { method: 'GET', headers });
        if (!poll.ok) return { ok: false, error: `查询任务返回 ${poll.status}：${(await poll.text()).slice(0, 200)}` };
        const state = await readJson(poll);
        const url = pickAudioUrl(state);
        if (url) return finish(url);
        const status = String((state as Record<string, unknown>).status || '');
        if (/failed|error|cancelled/i.test(status)) return { ok: false, error: `任务失败：${JSON.stringify(state).slice(0, 300)}` };
      }
      return { ok: false, error: `任务 ${id} 轮询 ${attempts} 次仍未产出音频` };
    }

    const body = {
      ...extraBody,
      ...(config.model ? { model: config.model } : {}),
      prompt,
      ...(req.seconds ? { duration: req.seconds } : {}),
    };
    const res = await fetcher(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) return { ok: false, error: `音乐接口返回 ${res.status}：${(await res.text()).slice(0, 300)}` };
    const payload = await readJson(res);
    const custom = valueAtPath(payload, String(extra.responsePath || ''));
    const target = typeof custom === 'string' ? custom : pickAudioUrl(payload);
    if (!target) return { ok: false, error: '接口没有返回音频地址（自定义服务可用附加参数 responsePath 指定取值路径）' };
    return finish(target);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}
