/** 自定义接口配置：按功能槽位分别存储，持久化在 settings.json 的 apiConfigs 里 */
import { splitEndpoint } from './apiProfiles.js';

export type ApiSlot = 'llm' | 'image' | 'video' | 'videoKling' | 'videoHappywan' | 'mediaStorage' | 'tts' | 'asr' | 'music' | 'lipsync' | 'comfy';

export interface ApiEndpointConfig {
  label: string;
  baseUrl: string;
  path: string;
  method: 'POST' | 'GET';
  model: string;
  apiKey: string;
  /** 附加请求头，JSON 文本 */
  headers: string;
  /** 附加请求体参数，JSON 文本 */
  extra: string;
  enabled: boolean;
  updatedAt: string;
}

export interface ApiSlotDef {
  slot: ApiSlot;
  title: string;
  desc: string;
  defaults: Partial<ApiEndpointConfig>;
}

export const API_SLOTS: ApiSlotDef[] = [
  {
    slot: 'llm',
    title: '大语言模型（对话 / 分镜）',
    desc: 'OpenAI 兼容的 chat 接口；启用后会覆盖默认对话配置',
    defaults: { path: '/chat/completions', model: '', label: '大语言模型' },
  },
  {
    slot: 'image',
    title: '文生图 / 图生图',
    desc: 'images/generations 与 images/edits，用于分镜出图与角色参考图复用',
    defaults: { path: '/images/generations', label: '图片生成' },
  },
  {
    slot: 'video',
    title: '视频 · 火山方舟 Seedance',
    desc: 'Seedance 2.5 / 2.6 直连（4~30s、支持 4K 与全模态参考）。API Key 从方舟控制台获取；模型 ID 已预置官方 2.5 正式版，可换成 2.6',
    defaults: {
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      path: '/contents/generations/tasks',
      model: 'doubao-seedance-2-5-260628',
      label: '视频 · 火山方舟',
    },
  },
  {
    slot: 'videoKling',
    title: '视频 · 可灵 Kling 4.5',
    desc: '可灵 4.5 直连（3~45s、1080p / 480p 草稿）。API Key 支持 AccessKey:Secret 形式，自动签发 JWT',
    defaults: {
      baseUrl: 'https://api-beijing.klingai.com',
      path: '/v1/videos/text2video',
      model: '',
      label: '视频 · 可灵',
    },
  },
  {
    slot: 'videoHappywan',
    title: '视频 · 阿里云百炼 HappyWan',
    desc: 'HappyWan 直连（2~45s、4K 仅 happywan-prime）。必须填业务空间域名，不支持 dashscope 域名',
    defaults: {
      baseUrl: 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com',
      path: '/api/v1/services/aigc/video-generation/video-synthesis',
      model: 'happywan',
      label: '视频 · HappyWan',
    },
  },
  {
    slot: 'mediaStorage',
    title: '素材存储 · 火山 TOS',
    desc: '方舟参考视频 / 编辑 / 续写需要公网 URL；本地视频将上传到该 Bucket，并使用 24 小时签名地址',
    defaults: {
      baseUrl: 'https://tos-cn-beijing.volces.com',
      path: '',
      model: '',
      extra: '{"region":"cn-beijing","prefix":"mcodex/"}',
      label: '素材存储 · 火山 TOS',
    },
  },
  {
    slot: 'tts',
    title: '语音合成',
    desc: '配音音色合成；默认使用本地 Edge-TTS',
    defaults: { path: '/audio/speech', label: '语音合成' },
  },
  {
    slot: 'asr',
    title: '语音识别 / 字幕',
    desc: '转写与对齐；默认使用本地 faster-whisper',
    defaults: { path: '/audio/transcriptions', label: '语音识别' },
  },
  {
    slot: 'music',
    title: '音乐 / 音效生成',
    desc: '按提示词生成音乐或音效；未配置时画布与音频页仍可用本机 ComfyUI 音乐工作流',
    defaults: { path: '/audio/generations', label: '音乐生成' },
  },
  {
    slot: 'lipsync',
    title: '口型驱动',
    desc: '把配音与口型关键帧交给云端口型模型',
    defaults: { path: '/lipsync', label: '口型驱动' },
  },
  {
    slot: 'comfy',
    title: '本地 ComfyUI 工作流',
    desc: '本地出图/出视频的 /prompt 接口',
    defaults: { path: '/prompt', label: 'ComfyUI' },
  },
];

function blank(def: ApiSlotDef): ApiEndpointConfig {
  return {
    label: def.title,
    baseUrl: '',
    path: def.defaults.path || '',
    method: 'POST',
    model: '',
    apiKey: '',
    headers: '',
    extra: '',
    enabled: false,
    updatedAt: '',
    ...def.defaults,
  };
}

export function defaultApiConfigs(): Record<ApiSlot, ApiEndpointConfig> {
  const out = {} as Record<ApiSlot, ApiEndpointConfig>;
  for (const def of API_SLOTS) out[def.slot] = blank(def);
  return out;
}

/** 读取时做一次收敛，保证字段齐全、类型正确 */
export function normalizeApiConfigs(raw: unknown): Record<ApiSlot, ApiEndpointConfig> {
  const base = defaultApiConfigs();
  if (!raw || typeof raw !== 'object') return base;
  const source = raw as Record<string, Partial<ApiEndpointConfig>>;
  for (const def of API_SLOTS) {
    const item = source[def.slot];
    if (!item || typeof item !== 'object') continue;
    const merged = { ...base[def.slot] };
    for (const key of ['label', 'baseUrl', 'path', 'model', 'apiKey', 'headers', 'extra', 'updatedAt'] as const) {
      if (typeof item[key] === 'string') merged[key] = item[key] as string;
    }
    if (item.method === 'GET' || item.method === 'POST') merged.method = item.method;
    merged.enabled = Boolean(item.enabled);
    // 对话槽位：历史上可能存进了「完整接入地址」（含 /chat/completions），
    // 这里统一拆成 baseUrl + path，保证后续只有一处拼接逻辑。
    if (def.slot === 'llm') {
      const endpoint = splitEndpoint({ baseUrl: merged.baseUrl, path: merged.path });
      merged.baseUrl = endpoint.baseUrl;
      merged.path = endpoint.path;
    }
    base[def.slot] = merged;
  }
  return base;
}

export interface ApiConfigIssue {
  level: 'error' | 'warn';
  message: string;
}

/** 校验：地址格式、JSON 附件、密钥提示；不发起网络请求 */
export function validateApiConfig(config: ApiEndpointConfig): ApiConfigIssue[] {
  const issues: ApiConfigIssue[] = [];
  const url = (config.baseUrl || '').trim();
  if (url && !/^https?:\/\//i.test(url)) {
    issues.push({ level: 'error', message: '接口地址需以 http:// 或 https:// 开头' });
  }
  const path = (config.path || '').trim();
  if (path && !path.startsWith('/')) {
    issues.push({ level: 'warn', message: '接口路径建议以 / 开头' });
  }
  for (const [field, label] of [
    ['headers', '附加请求头'],
    ['extra', '附加参数'],
  ] as const) {
    const text = (config[field] || '').trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        issues.push({ level: 'error', message: `${label}必须是 JSON 对象` });
      }
    } catch (err) {
      issues.push({ level: 'error', message: `${label}不是合法 JSON：${(err as Error).message}` });
    }
  }
  if (config.enabled && !url) {
    issues.push({ level: 'error', message: '启用自定义接口时必须填写接口地址' });
  }
  if (config.enabled && !config.apiKey) {
    issues.push({ level: 'warn', message: '没有填写密钥，部分云接口会拒绝请求' });
  }
  return issues;
}

/** 拼出最终请求地址，供后续实际对接使用 */
export function resolveEndpoint(config: ApiEndpointConfig): string {
  const base = (config.baseUrl || '').trim().replace(/\/+$/, '');
  const path = (config.path || '').trim();
  if (!base) return '';
  return path ? `${base}${path.startsWith('/') ? '' : '/'}${path}` : base;
}

/* ── 服务商模板：傻瓜化选择服务商即自动带出地址、路径与推荐模型 ── */

export type ProviderKind = 'llm' | 'image' | 'video' | 'tts' | 'asr' | 'music';

export interface ProviderPreset {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  path: string;
  models: string[];
  modelHint?: string;
  keyHint: string;
  keyUrl?: string;
  note?: string;
  /** 视频分服务商时落库的槽位；缺省按 kind 存 */
  slot?: ApiSlot;
}

/**
 * 模板地址按各厂商 OpenAI 兼容入口写死；模型名只作建议，界面允许自由输入。
 * 仅收录地址确定性高的服务商，避免给出错误默认值。
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  // 对话
  {
    id: 'deepseek',
    name: 'DeepSeek 深度求索',
    kind: 'llm',
    baseUrl: 'https://api.deepseek.com/v1',
    path: '/chat/completions',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'dashscope',
    name: '阿里云百炼（通义千问）',
    kind: 'llm',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    path: '/chat/completions',
    models: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://bailian.console.aliyun.com/',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    kind: 'llm',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    path: '/chat/completions',
    models: ['glm-4-plus', 'glm-4-air', 'glm-4-flash'],
    keyHint: 'id.secret 形式',
    keyUrl: 'https://bigmodel.cn/usercenter/apikeys',
  },
  {
    id: 'moonshot',
    name: 'Kimi（Moonshot）',
    kind: 'llm',
    baseUrl: 'https://api.moonshot.cn/v1',
    path: '/chat/completions',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
  },
  {
    id: 'siliconflow-llm',
    name: '硅基流动',
    kind: 'llm',
    baseUrl: 'https://api.siliconflow.cn/v1',
    path: '/chat/completions',
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  {
    id: 'openai-llm',
    name: 'OpenAI',
    kind: 'llm',
    baseUrl: 'https://api.openai.com/v1',
    path: '/chat/completions',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'llm',
    baseUrl: 'https://openrouter.ai/api/v1',
    path: '/chat/completions',
    models: ['openai/gpt-4o-mini', 'deepseek/deepseek-chat'],
    keyHint: 'sk-or- 开头',
    keyUrl: 'https://openrouter.ai/keys',
  },
  {
    id: 'ark',
    name: '火山方舟（豆包）',
    kind: 'llm',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    path: '/chat/completions',
    models: [],
    modelHint: '填方舟模型名或推理接入点 ID（ep-…）',
    keyHint: '方舟 API Key',
    keyUrl: 'https://console.volcengine.com/ark',
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    kind: 'llm',
    baseUrl: 'http://127.0.0.1:11434/v1',
    path: '/chat/completions',
    models: ['qwen2.5:7b', 'llama3.1:8b', 'qwen2.5-coder:7b'],
    keyHint: '本地无需 Key',
    note: '模型需先在 Ollama 中 pull 下来',
  },
  // 图片
  {
    id: 'siliconflow-image',
    name: '硅基流动',
    kind: 'image',
    baseUrl: 'https://api.siliconflow.cn/v1',
    path: '/images/generations',
    models: ['Kwai-Kolors/Kolors', 'black-forest-labs/FLUX.1-schnell'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  {
    id: 'openai-image',
    name: 'OpenAI',
    kind: 'image',
    baseUrl: 'https://api.openai.com/v1',
    path: '/images/generations',
    models: ['gpt-image-1', 'dall-e-3'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'zhipu-image',
    name: '智谱 CogView',
    kind: 'image',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    path: '/images/generations',
    models: ['cogview-3-flash', 'cogview-4'],
    keyHint: 'id.secret 形式',
    keyUrl: 'https://bigmodel.cn/usercenter/apikeys',
  },
  // 视频：四个常用系列，三家服务商各占一个槽位
  {
    id: 'ark-video',
    name: '火山方舟 Seedance 2.5 / 2.6',
    kind: 'video',
    slot: 'video',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    path: '/contents/generations/tasks',
    models: [
      'doubao-seedance-2-5-260628',
      'doubao-seedance-2-5-flash-261115',
      'doubao-seedance-2-6-261215',
      'doubao-seedance-2-6-flash-261215',
    ],
    modelHint: '官方 Model ID：2.5=doubao-seedance-2-5-260628；2.6=doubao-seedance-2-6-261215',
    keyHint: '火山方舟 API Key',
    keyUrl: 'https://console.volcengine.com/ark',
    note: '4~30s、4K、全模态参考 / 编辑 / 续写；本地参考视频需配置素材存储 TOS',
  },
  {
    id: 'kling-video',
    name: '可灵 Kling 4.5',
    kind: 'video',
    slot: 'videoKling',
    baseUrl: 'https://api-beijing.klingai.com',
    path: '/v1/videos/text2video',
    models: ['kling-v4-5'],
    modelHint: '模型名以可灵控制台为准（4.5 预览版）',
    keyHint: 'AccessKey:Secret 或现成 JWT',
    keyUrl: 'https://app.klingai.com/cn/dev/console/application',
    note: '3~45s、1080p（480p 草稿）；密钥留空不影响其他服务商',
  },
  {
    id: 'happywan-video',
    name: '阿里云百炼 HappyWan',
    kind: 'video',
    slot: 'videoHappywan',
    baseUrl: 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com',
    path: '/api/v1/services/aigc/video-generation/video-synthesis',
    models: ['happywan', 'happywan-prime'],
    modelHint: 'happywan 或 happywan-prime（4K/HDR 仅 prime）',
    keyHint: '百炼 DASHSCOPE_API_KEY',
    keyUrl: 'https://bailian.console.aliyun.com/',
    note: '2~45s、最高 4K；必须把 {WorkspaceId} 换成业务空间 ID',
  },
  // 语音合成（本地默认 + 云端预留）
  {
    id: 'edge-tts',
    name: '本地 Edge-TTS',
    kind: 'tts',
    baseUrl: '',
    path: '',
    models: [],
    modelHint: '本地引擎，按音色选择',
    keyHint: '无需 Key',
    note: '默认可用，支持哈萨克语、蒙古语、朝鲜语、粤语',
  },
  {
    id: 'siliconflow-tts',
    name: '硅基流动 CosyVoice',
    kind: 'tts',
    baseUrl: 'https://api.siliconflow.cn/v1',
    path: '/audio/speech',
    models: ['FunAudioLLM/CosyVoice2-0.5B'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    note: '预留：保存后接入云端配音',
  },
  {
    id: 'openai-tts',
    name: 'OpenAI TTS',
    kind: 'tts',
    baseUrl: 'https://api.openai.com/v1',
    path: '/audio/speech',
    models: ['gpt-4o-mini-tts', 'tts-1'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://platform.openai.com/api-keys',
    note: '预留：保存后接入云端配音',
  },
  // 语音识别
  {
    id: 'local-whisper',
    name: '本地 faster-whisper',
    kind: 'asr',
    baseUrl: '',
    path: '',
    models: [],
    modelHint: '本地引擎，默认 small 模型',
    keyHint: '无需 Key',
    note: '默认可用，字幕支持中文、哈萨克语、蒙古语、藏语、朝鲜语',
  },
  {
    id: 'openai-asr',
    name: 'OpenAI Whisper',
    kind: 'asr',
    baseUrl: 'https://api.openai.com/v1',
    path: '/audio/transcriptions',
    models: ['whisper-1'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://platform.openai.com/api-keys',
    note: '预留：保存后接入云端识别',
  },
  {
    id: 'siliconflow-asr',
    name: '硅基流动 SenseVoice',
    kind: 'asr',
    baseUrl: 'https://api.siliconflow.cn/v1',
    path: '/audio/transcriptions',
    models: ['FunAudioLLM/SenseVoiceSmall'],
    keyHint: 'sk- 开头',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    note: '预留：保存后接入云端识别',
  },
  // 音乐 / 音效：只给端点骨架，model 留空由用户按服务商文档填写（不预置未经验证的模型名）
  {
    id: 'ark-music',
    name: '火山方舟（音乐 / 音效）',
    kind: 'music',
    slot: 'music',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    path: '/contents/generations/tasks',
    models: [],
    modelHint: '填方舟控制台里的音乐 / 音效模型 ID（此处不预置，避免填错不可用）',
    keyHint: '火山方舟 API Key',
    keyUrl: 'https://console.volcengine.com/ark',
    note: '提交后按任务 ID 轮询取音频地址；模型名以控制台为准',
  },
  {
    id: 'openai-music',
    name: 'OpenAI 兼容（音频生成）',
    kind: 'music',
    slot: 'music',
    baseUrl: 'https://api.openai.com/v1',
    path: '/audio/generations',
    models: [],
    modelHint: '填服务商文档里的音频生成模型名（此处不预置）',
    keyHint: 'sk- 开头',
    keyUrl: 'https://platform.openai.com/api-keys',
    note: '一次请求直接返回音频 url 或 b64_json',
  },
  {
    id: 'custom-music',
    name: '自定义（自有音频服务）',
    kind: 'music',
    slot: 'music',
    baseUrl: '',
    path: '',
    models: [],
    modelHint: '按自有服务填写模型名，可留空',
    keyHint: '按自有服务要求填写',
    note: '完全自定义：附加参数里用 provider / responsePath 指定取址方式',
  },
];

export function providerPresets(kind: ProviderKind): ProviderPreset[] {
  return PROVIDER_PRESETS.filter((item) => item.kind === kind);
}

/** 按 baseUrl 反查模板，用于把老配置自动归位到对应服务商 */
export function findProviderByBase(kind: ProviderKind, baseUrl: string): ProviderPreset | null {
  const target = (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  if (!target) return null;
  const list = providerPresets(kind).filter((item) => item.baseUrl);
  for (const item of list) {
    if (target === item.baseUrl.replace(/\/+$/, '').toLowerCase()) return item;
  }
  for (const item of list) {
    if (target.startsWith(item.baseUrl.replace(/\/+$/, '').toLowerCase())) return item;
  }
  return null;
}
