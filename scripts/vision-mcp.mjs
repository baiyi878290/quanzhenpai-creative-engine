#!/usr/bin/env node
/**
 * 全帧引擎 · 视觉理解 MCP（stdio）
 *
 * 为什么要单独做成 MCP 进程：全帧引擎的助手工具层会把 MCP 结果 JSON.stringify 成纯文本，
 * 返回图片的 MCP 拿不到任何有用信息；这里在服务端就把画面「看完」并返回中文文字，
 * 于是当前运行的打包版不需要重新打包就能获得看图 / 看视频画面的能力。
 *
 * 协议：按行分隔的 JSON-RPC（不是 Content-Length 头），stdout 只允许出现协议帧，
 * 所有日志一律走 stderr —— 写错一个字节就会直接破坏握手。
 *
 * 依赖：只用 Node 内置模块 + 系统 ffmpeg / ffprobe，不装任何 npm 包。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER_NAME = 'quanframe-vision';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSION = '2024-11-05';

/** 应用数据根（settings.json / 素材都在这里）；可用环境变量改到别处做隔离测试 */
const APP_ROOT = path.resolve(process.env.VISION_MCP_APP_ROOT || 'F:\\mCodex Studio');

const DEFAULT_MAX_SIDE = 1280;
const DEFAULT_FRAMES = 4;
const MAX_FRAMES = 12;
const MIN_MAX_SIDE = 320;
const MAX_MAX_SIDE = 2048;
/** 单文件上限 64MB：再大 base64 后一次请求基本必然超时或被拒 */
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
/** 单次 data URI 上限：与主进程一致，先在本地挡掉，省一次付费调用 */
const MAX_DATA_URI = 16 * 1024 * 1024;
const REQUEST_TIMEOUT = 120_000;

const VISION_PROMPT =
  '观察这张画面，用中文说明：主体、动作、场景、构图、光线、色彩、风格；画面里如果有文字就一并读出来。只输出描述，不要解释、不要 Markdown。';
const NOT_CONFIGURED = '未配置视觉模型：请在设置 → 模型接入配置支持图片输入的模型';

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i;
const VIDEO_EXT = /\.(mp4|mov|mkv|webm|m4v|avi)$/i;

/** 日志只走 stderr：stdout 是协议通道 */
function log(...args) {
  try {
    process.stderr.write(`[vision-mcp] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`);
  } catch {
    /* stderr 被关掉也不影响主流程 */
  }
}

/* ── 子进程与探测 ── */

function run(cmd, args, timeout = 30_000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, out: '', err: (error && error.message) || String(error) });
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
    }, timeout);
    child.stdout?.on('data', (chunk) => {
      out += String(chunk);
      if (out.length > 1_000_000) out = out.slice(0, 1_000_000);
    });
    child.stderr?.on('data', (chunk) => {
      err += String(chunk);
      if (err.length > 20_000) err = err.slice(-20_000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, out, err: (error && error.message) || String(error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out: out.trim(), err: err.trim(), code });
    });
  });
}

/** ffprobe 读时长；读不到就返回 0，由调用方给出明确原因 */
async function probeDuration(file) {
  const res = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
  ], 20_000);
  const value = Number(res.out);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** 读宽高：用来把长边缩到 maxSide，避免把 4K 原图整包上传 */
async function probeSize(file) {
  const res = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0', file,
  ], 20_000);
  const match = /(\d+)\s*,\s*(\d+)/.exec(res.out || '');
  if (!match) return { width: 0, height: 0 };
  return { width: Number(match[1]) || 0, height: Number(match[2]) || 0 };
}

function fitWithin(width, height, maxSide) {
  const long = Math.max(width, height);
  if (!long || long <= maxSide) return { width: Math.max(2, width), height: Math.max(2, height) };
  const ratio = maxSide / long;
  return { width: Math.max(2, Math.round(width * ratio)), height: Math.max(2, Math.round(height * ratio)) };
}

/* ── 模型配置解析（顺序与主进程 chatConfig → visionConfig 保持一致） ── */

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'settings.json'), 'utf8'));
  } catch (error) {
    log('读取 settings.json 失败：', (error && error.message) || String(error));
    return {};
  }
}

function envConfig() {
  const env = process.env;
  const base = env.VISION_BASE_URL || env.OPENAI_BASE_URL || env.AGENT_BASE_URL || '';
  const key = env.VISION_API_KEY || env.OPENAI_API_KEY || env.AGENT_API_KEY || '';
  const model = env.VISION_MODEL || env.OPENAI_MODEL || env.AGENT_MODEL || '';
  if (base && key) return { baseUrl: base, apiKey: key, model: model || 'gpt-4o' };
  // 只给了 DeepSeek 的 Key：按官方端点补全，避免用户还得再填三项
  if (env.DEEPSEEK_API_KEY) {
    return { baseUrl: base || 'https://api.deepseek.com/v1', apiKey: key || env.DEEPSEEK_API_KEY, model: model || 'deepseek-chat' };
  }
  return null;
}

/**
 * 解析顺序：vision 槽位 → apiConfigs.llm → Ollama → 环境变量。
 * 返回 null 表示确实没有任何可用配置，调用方必须如实告知用户，不许瞎猜画面。
 */
function resolveVisionConfig() {
  const settings = readSettings();
  const slots = settings && typeof settings.apiConfigs === 'object' && settings.apiConfigs ? settings.apiConfigs : {};
  const visionModelName = String(settings.visionModel || '').trim();

  const visionSlot = slots.vision;
  if (visionSlot && visionSlot.enabled && String(visionSlot.baseUrl || '').trim()) {
    return {
      baseUrl: String(visionSlot.baseUrl).trim().replace(/\/+$/, ''),
      apiKey: String(visionSlot.apiKey || ''),
      model: visionModelName || String(visionSlot.model || '').trim(),
      source: 'apiConfigs.vision',
    };
  }
  const llm = slots.llm;
  if (llm && llm.enabled && String(llm.baseUrl || '').trim()) {
    return {
      baseUrl: String(llm.baseUrl).trim().replace(/\/+$/, ''),
      apiKey: String(llm.apiKey || ''),
      // 视觉模型留空时沿用对话模型（与设置页语义一致）
      model: visionModelName || String(llm.model || '').trim(),
      source: 'apiConfigs.llm',
    };
  }
  if (settings.chatProvider === 'ollama') {
    return {
      baseUrl: String(settings.ollamaUrl || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '') + '/v1',
      apiKey: 'ollama',
      model: visionModelName || String(settings.ollamaModel || 'qwen2.5:7b').trim(),
      source: 'ollama',
    };
  }
  const fromEnv = envConfig();
  if (fromEnv) return { ...fromEnv, baseUrl: fromEnv.baseUrl.replace(/\/+$/, ''), source: 'env' };
  return null;
}

/** OpenAI 兼容视觉请求；超时 120 秒，失败原因原样带回，不吞错 */
async function visionChat(cfg, content, temperature = 0.2) {
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, temperature, messages: [{ role: 'user', content }] }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      const hint = /image|vision|multimodal|unsupported|invalid.*content/i.test(detail)
        ? '；当前模型接入不支持图片输入（视觉能力）'
        : '';
      return { ok: false, error: `视觉接口返回 ${res.status}：${detail}${hint}` };
    }
    const json = await res.json();
    const raw = json && json.choices && json.choices[0] && json.choices[0].message ? json.choices[0].message.content : '';
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return { ok: false, error: '视觉接口没有返回内容，当前模型可能不支持图片输入' };
    return { ok: true, text };
  } catch (error) {
    const message = (error && error.message) || String(error);
    return {
      ok: false,
      error: /abort|timeout|timed out/i.test(message)
        ? `视觉请求超时（${Math.round(REQUEST_TIMEOUT / 1000)} 秒），请调小 maxSide 或换更快的模型`
        : message,
    };
  }
}

/* ── 路径安全边界 ── */

const SYSTEM_DENY = [
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\$Recycle.Bin',
  'C:\\System Volume Information',
];

function allowedRoots() {
  const roots = [APP_ROOT];
  const extra = String(process.env.VISION_MCP_ALLOW_ROOTS || '')
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
  roots.push(...extra);
  return roots.map((item) => path.resolve(item));
}

/** 统一小写 + 分隔符比较：Windows 盘符大小写不固定，否则 C:\ 与 c:\ 会被误判 */
function isInside(target, root) {
  const withSep = (value) => (value.endsWith(path.sep) ? value : value + path.sep);
  const t = target.toLowerCase();
  const r = root.toLowerCase();
  return t === r || t.startsWith(withSep(r));
}

function guardPath(input) {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: '缺少文件路径（path 必填）' };
  let abs = path.resolve(input.trim().replace(/^"(.*)"$/, '$1'));
  // 解析软链接：防止用 junction 从白名单目录跳到系统目录
  try {
    abs = fs.realpathSync.native(abs);
  } catch {
    /* 不存在会在下面统一报错，这里只影响越界判断的精度 */
  }
  const denied = SYSTEM_DENY.find((dir) => isInside(abs, dir));
  if (denied) return { ok: false, error: `拒绝访问系统目录：${abs}（命中保护规则 ${denied}）` };
  const roots = allowedRoots();
  if (!roots.some((root) => isInside(abs, root))) {
    return {
      ok: false,
      error: `路径不在允许范围内：${abs}；只允许 ${roots.join('、')} 下的文件（可用 VISION_MCP_ALLOW_ROOTS 扩展白名单）`,
    };
  }
  if (!fs.existsSync(abs)) return { ok: false, error: `文件不存在：${abs}` };
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (error) {
    return { ok: false, error: `无法读取文件信息：${(error && error.message) || String(error)}` };
  }
  if (!stat.isFile()) return { ok: false, error: `该路径不是文件：${abs}` };
  if (stat.size > MAX_SOURCE_BYTES) {
    return { ok: false, error: `文件 ${(stat.size / 1024 / 1024).toFixed(1)}MB 超过 ${MAX_SOURCE_BYTES / 1024 / 1024}MB 上限，请先截取片段` };
  }
  return { ok: true, file: abs, size: stat.size };
}

/* ── 画面理解 ── */

function scratchDir() {
  const dir = path.join(os.tmpdir(), `quanframe-vision-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function clampMaxSide(value) {
  const n = Math.round(Number(value) || DEFAULT_MAX_SIDE);
  return Math.max(MIN_MAX_SIDE, Math.min(MAX_MAX_SIDE, n));
}

/** 缩图：ffmpeg 统一输出 PNG（模型侧格式稳定），失败退回原图并留 warning */
async function prepareImage(file, maxSide, scratch, warnings) {
  const size = await probeSize(file);
  const fit = size.width > 0 && size.height > 0 ? fitWithin(size.width, size.height, maxSide) : null;
  const target = path.join(scratch, 'image.png');
  const args = ['-y', '-i', file, ...(fit ? ['-vf', `scale=${fit.width}:${fit.height}`] : []), '-frames:v', '1', target];
  const res = await run('ffmpeg', args, 60_000);
  if (res.ok && fs.existsSync(target) && fs.statSync(target).size > 0) {
    return { file: target, mime: 'image/png', size: fit };
  }
  warnings.push('ffmpeg 缩图失败，改用原图直传：' + (res.err || '').slice(-160));
  const ext = path.extname(file).slice(1).toLowerCase();
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : ext === 'bmp' ? 'image/bmp' : 'image/png';
  return { file, mime, size: null };
}

async function describeImage(args) {
  const started = Date.now();
  const warnings = [];
  const guard = guardPath(args && args.path);
  if (!guard.ok) return { isError: true, text: guard.error };
  if (!IMAGE_EXT.test(guard.file)) {
    return { isError: true, text: `${guard.file} 不是图片；视频画面请用 describe_video` };
  }
  const cfg = resolveVisionConfig();
  if (!cfg || !cfg.baseUrl || !cfg.apiKey) return { isError: true, text: NOT_CONFIGURED };

  const prompt = String((args && args.prompt) || '').trim() || VISION_PROMPT;
  const maxSide = clampMaxSide(args && args.maxSide);
  const scratch = scratchDir();
  try {
    const prepared = await prepareImage(guard.file, maxSide, scratch, warnings);
    const uri = `data:${prepared.mime};base64,${fs.readFileSync(prepared.file).toString('base64')}`;
    if (uri.length > MAX_DATA_URI) {
      return {
        isError: true,
        text: `图片编码后约 ${(uri.length / 1024 / 1024).toFixed(1)}MB，超过单次请求上限 ${MAX_DATA_URI / 1024 / 1024}MB，请调小 maxSide 重试`,
      };
    }
    const res = await visionChat(cfg, [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: uri } },
    ]);
    if (!res.ok) return { isError: true, text: `图片识别失败（模型 ${cfg.model}）：${res.error}` };
    const elapsed = Date.now() - started;
    const dims = prepared.size ? `${prepared.size.width}x${prepared.size.height}` : '原图';
    const tail = [`〔模型 ${cfg.model} · 长边 ≤${maxSide}（实际 ${dims}）· 耗时 ${elapsed}ms〕`];
    if (warnings.length) tail.push(...warnings.map((w) => `提示：${w}`));
    return { isError: false, text: `${res.text}\n\n${tail.join('\n')}`, model: cfg.model, elapsedMs: elapsed };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** 均匀抽帧：取每段中点，避开首尾黑场与转场 */
async function extractFrames(file, count, maxSide, scratch, warnings) {
  const duration = await probeDuration(file);
  if (!(duration > 0)) {
    warnings.push('ffprobe 读不到视频时长，无法按时间均匀抽帧');
    return { duration: 0, frames: [] };
  }
  const size = await probeSize(file);
  const fit = size.width > 0 && size.height > 0 ? fitWithin(size.width, size.height, maxSide) : null;
  const span = duration / count;
  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const t = Number((span * (i + 0.5)).toFixed(3));
    const target = path.join(scratch, `frame-${i}.png`);
    const res = await run('ffmpeg', [
      '-y', '-ss', t.toFixed(3), '-i', file, ...(fit ? ['-vf', `scale=${fit.width}:${fit.height}`] : []),
      '-frames:v', '1', target,
    ], 60_000);
    if (!res.ok || !fs.existsSync(target) || fs.statSync(target).size === 0) {
      warnings.push(`${t}s 抽帧失败：` + (res.err || '').slice(-120));
      continue;
    }
    if (fs.statSync(target).size < 4096) warnings.push(`${t}s 帧画面接近全黑或信息极少`);
    frames.push({ t, file: target });
  }
  return { duration, frames };
}

async function describeVideo(args) {
  const started = Date.now();
  const warnings = [];
  const guard = guardPath(args && args.path);
  if (!guard.ok) return { isError: true, text: guard.error };
  if (!VIDEO_EXT.test(guard.file)) {
    return { isError: true, text: `${guard.file} 不是视频；单张图片请用 describe_image` };
  }
  const cfg = resolveVisionConfig();
  if (!cfg || !cfg.baseUrl || !cfg.apiKey) return { isError: true, text: NOT_CONFIGURED };

  const prompt = String((args && args.prompt) || '').trim() || VISION_PROMPT;
  const maxSide = clampMaxSide(args && args.maxSide);
  const requested = Math.round(Number(args && args.frames) || DEFAULT_FRAMES);
  const count = Math.max(1, Math.min(MAX_FRAMES, requested));
  if (requested > MAX_FRAMES) warnings.push(`请求抽帧数 ${requested} 超过上限，已裁剪为 ${MAX_FRAMES} 帧`);
  else if (requested < 1) warnings.push(`请求抽帧数 ${requested} 无效，已按 1 帧处理`);

  const scratch = scratchDir();
  try {
    const { duration, frames: picked } = await extractFrames(guard.file, count, maxSide, scratch, warnings);
    if (!picked.length) {
      return { isError: true, text: `抽帧失败：${warnings.slice(-1)[0] || '未知原因'}` };
    }
    const described = [];
    for (const shot of picked) {
      const uri = `data:image/png;base64,${fs.readFileSync(shot.file).toString('base64')}`;
      if (uri.length > MAX_DATA_URI) {
        described.push({ t: shot.t, text: '' });
        warnings.push(`${shot.t}s 帧编码后超过单次请求上限，已跳过`);
        continue;
      }
      const res = await visionChat(cfg, [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: uri } },
      ]);
      if (!res.ok) {
        described.push({ t: shot.t, text: '' });
        warnings.push(`${shot.t}s 帧识别失败：${res.error}`);
        continue;
      }
      described.push({ t: shot.t, text: res.text });
    }
    const hits = described.filter((item) => item.text);
    if (!hits.length) {
      return { isError: true, text: `所有帧都没有拿到描述：${warnings.slice(0, 3).join('；')}` };
    }

    // 整体结论走纯文本请求：便宜，且不受模型「多图输入」支持度影响
    const timeline = hits.map((item) => `[${item.t.toFixed(2)}s] ${item.text}`).join('\n');
    const outline = await visionChat(cfg, [
      '以下是同一段视频按时间均匀抽取的画面描述：',
      timeline,
      '',
      '请用中文给出三部分：1) 整体结论（一句话说清这段视频在讲什么）；2) 时间轴要点（每条一行，以时间开头）；3) 画面问题（如果有全黑、字幕遮挡、构图缺陷就说明，没有就写「未见明显问题」）。不要复述逐帧描述。',
    ].join('\n'), 0.3);
    if (!outline.ok) warnings.push('整体结论生成失败，已退回逐帧汇总：' + outline.error);

    const lines = [];
    lines.push(`视频：${path.basename(guard.file)} · 时长 ${duration.toFixed(2)}s · 抽 ${picked.length} 帧 · 模型 ${cfg.model}`);
    lines.push('逐帧描述：');
    described.forEach((item) => lines.push(`[${item.t.toFixed(2)}s] ${item.text || '（本帧未拿到描述）'}`));
    lines.push('');
    lines.push(outline.ok ? outline.text : `整体结论：${hits.length} 帧拿到描述，详见上方逐帧文案。`);
    if (warnings.length) {
      lines.push('');
      warnings.forEach((item) => lines.push(`提示：${item}`));
    }
    const elapsed = Date.now() - started;
    lines.push(`〔耗时 ${elapsed}ms〕`);
    return { isError: false, text: lines.join('\n'), model: cfg.model, elapsedMs: elapsed, frames: picked.length };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/* ── MCP 工具定义：描述里写清「什么时候该用」，模型靠它决定要不要调用 ── */

const TOOLS = [
  {
    name: 'describe_image',
    description:
      '看清一张图片的实际画面。当用户问「这张图里是什么 / 画面怎么样 / 这张图有没有问题」，或需要核对生成的图片、截图、参考图内容时使用。返回中文文字描述（主体、动作、场景、构图、光线、色彩、风格，含画面里的文字）。只接受 png/jpg/webp/bmp/gif 图片。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图片绝对路径，必须位于应用数据目录（F:\\mCodex Studio）之内' },
        prompt: { type: 'string', description: '可选：自定义提问，例如「画面里的人物在做什么」「读出所有字幕」' },
        maxSide: { type: 'number', description: '可选：长边缩放上限，默认 1280，范围 320–2048；越大越清晰但更慢' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'describe_video',
    description:
      '看清一段视频的实际画面。当用户问「这段视频画面是什么 / 成片效果怎么样 / 镜头和转场有没有问题」，或需要核对渲染出来的 mp4 时使用。按时间均匀抽帧逐帧识别，返回「时间轴逐帧描述 + 整体结论」。支持 mp4/mov/mkv/webm。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '视频绝对路径，必须位于应用数据目录（F:\\mCodex Studio）之内' },
        prompt: { type: 'string', description: '可选：自定义提问，例如「人物服装是否前后一致」' },
        frames: { type: 'number', description: '可选：抽帧数，默认 4，上限 12（超出会被裁剪并在结果里注明）' },
        maxSide: { type: 'number', description: '可选：每帧长边缩放上限，默认 1280，范围 320–2048' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

/* ── JSON-RPC 帧处理 ── */

function writeFrame(payload) {
  try {
    process.stdout.write(JSON.stringify(payload) + '\n');
  } catch (error) {
    log('写 stdout 失败：', (error && error.message) || String(error));
  }
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

async function handleCall(params) {
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  const tool = TOOLS.find((item) => item.name === name);
  if (!tool) return textResult(`未知工具：${name}；可用工具：${TOOLS.map((t) => t.name).join('、')}`, true);
  try {
    const result = name === 'describe_image' ? await describeImage(args) : await describeVideo(args);
    return textResult(result.text, Boolean(result.isError));
  } catch (error) {
    // 任何异常都要转成可读文本，绝不让进程崩掉（崩了应用侧只会看到「会话已关闭」）
    const message = (error && error.stack) || String(error);
    log('工具执行异常：', message);
    return textResult(`${name} 执行失败：${(error && error.message) || String(error)}`, true);
  }
}

async function handleMessage(message) {
  const isNotification = message.id === undefined || message.id === null;
  const reply = (result) => writeFrame({ jsonrpc: '2.0', id: message.id, result });
  const fail = (code, msg) => writeFrame({ jsonrpc: '2.0', id: message.id, error: { code, message: msg } });

  switch (message.method) {
    case 'initialize':
      reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return; // 通知不需要回应
    case 'ping':
      reply({});
      return;
    case 'tools/list':
      reply({ tools: TOOLS });
      return;
    case 'tools/call': {
      const result = await handleCall(message.params || {});
      reply(result);
      return;
    }
    default:
      if (isNotification) return;
      fail(-32601, `不支持的方法：${message.method}`);
  }
}

/* ── stdio 主循环 ── */

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf('\n');
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      // 解析不了就没法回 id，只能按协议回 -32700（id 用 null）
      writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败：' + ((error && error.message) || '') } });
      continue;
    }
    void handleMessage(message).catch((error) => {
      log('处理请求异常：', (error && error.stack) || String(error));
      if (message && message.id !== undefined && message.id !== null) {
        writeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: (error && error.message) || String(error) } });
      }
    });
  }
});
process.stdin.on('end', () => process.exit(0));

// 兜底：未捕获异常只记 stderr，不退出，否则应用侧会以为服务崩了
process.on('uncaughtException', (error) => log('uncaughtException：', (error && error.stack) || String(error)));
process.on('unhandledRejection', (error) => log('unhandledRejection：', (error && String(error)) || 'unknown'));

log(`已启动 · appRoot=${APP_ROOT} · protocol=${PROTOCOL_VERSION}`);
