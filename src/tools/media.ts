/**
 * 音视频处理工具（Agent 工具面）
 *
 * 为什么工具这么薄：真正干活的是主进程的 mediaKit（走系统 ffmpeg），
 * 这里的职责只有三件事——把路径收口到项目内、调 runCapability 走兜底链、
 * 把结构化 JSON 回灌给模型。工具里不拼 ffmpeg 命令，模型也永远不会看到裸命令。
 *
 * 能力注册放在本文件模块加载时执行：工具被加载 = 能力就可用，
 * 但注册表本身不并入 agent.ts 的工具列表（模型只看到下面这几个工具）。
 */
import path from 'node:path';
import { registerCapability, runCapability, type CapResult, type CapabilityContext } from '../agent/capabilities.js';
import { resolveInRoot } from '../safety.js';
import type { AgentTool, ToolContext } from './types.js';

const NO_BRIDGE = '当前会话没有接入音视频处理能力（仅桌面端 Studio 可用）';

interface MediaBridgeResult {
  ok?: boolean;
  data?: unknown;
  error?: { code?: string; hint?: string };
}

/**
 * 调主进程桥：桥的返回是 JSON 文本（IPC 只传可序列化值），
 * 这里统一翻译成注册表要的 {ok,data,error}，code/hint 原样透传。
 */
async function callMedia(ctx: CapabilityContext, payload: Record<string, unknown>): Promise<CapResult> {
  if (!ctx.mediaKit) return { ok: false, error: { code: 'no_bridge', hint: NO_BRIDGE, tried: [] } };
  const text = await ctx.mediaKit({ ...payload, root: ctx.root });
  let parsed: MediaBridgeResult;
  try {
    parsed = JSON.parse(text) as MediaBridgeResult;
  } catch (err) {
    return { ok: false, error: { code: 'bridge_error', hint: `音视频桥返回了非 JSON：${(err as Error).message}`, tried: [] } };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: { code: 'bridge_error', hint: '音视频桥没有返回结果', tried: [] } };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      error: { code: parsed.error?.code || 'media_failed', hint: parsed.error?.hint || '音视频处理失败', tried: [] },
    };
  }
  return { ok: true, data: (parsed.data ?? {}) as Record<string, unknown> };
}

/* ── 能力注册（主档 + 低配档） ── */

registerCapability({
  id: 'media.probe',
  title: '探测媒体信息',
  when: '需要知道视频/音频的时长、分辨率、帧率、码率、音轨与采样率时先用它，不要靠猜',
  tier: 2,
  requires: ['ffprobe'],
  timeoutMs: 60_000,
  run: (args, ctx) => callMedia(ctx, { op: 'probe', ...args }),
});

registerCapability({
  id: 'media.extract_frames',
  title: '按时间点抽帧',
  when: '要看画面、做封面、核对分镜时，把视频按时间点或等间隔抽成图片',
  tier: 2,
  requires: ['ffmpeg'],
  timeoutMs: 300_000,
  run: (args, ctx) => callMedia(ctx, { op: 'extract_frames', ...args }),
  // 逐帧 seek 失败（时间点越界/文件损坏）时退到 fps 批量出图，再不行就只剩探测诊断
  fallbacks: ['media.extract_frames.lite', 'media.probe'],
});

registerCapability({
  id: 'media.extract_frames.lite',
  title: '抽帧（fps 批量低配）',
  when: '按时间点抽帧不可用时的一次性批量出图，时间戳为等分推算',
  tier: 2,
  requires: ['ffmpeg'],
  timeoutMs: 180_000,
  run: (args, ctx) => callMedia(ctx, { op: 'extract_frames', ...args, variant: 'lite' }),
  fallbacks: ['media.probe'],
});

registerCapability({
  id: 'media.concat',
  title: '无损拼接片段',
  when: '把多段同参数片段接成一条时用，优先 -c copy 不重编码',
  tier: 2,
  requires: ['ffmpeg', 'ffprobe'],
  timeoutMs: 300_000,
  run: (args, ctx) => callMedia(ctx, { op: 'concat', ...args }),
  // 参数不一致或 copy 失败 → 归一化重编码，再不行就只能给诊断
  fallbacks: ['media.concat.reencode', 'media.probe'],
});

registerCapability({
  id: 'media.concat.reencode',
  title: '重编码拼接（低配）',
  when: '片段分辨率/编码/帧率不一致时的兜底拼接，慢但能成',
  tier: 2,
  requires: ['ffmpeg', 'ffprobe'],
  timeoutMs: 600_000,
  run: (args, ctx) => callMedia(ctx, { op: 'concat', ...args, variant: 'reencode' }),
  fallbacks: ['media.probe'],
});

registerCapability({
  id: 'media.subtitle_burn',
  title: '烧字幕进画面',
  when: '需要把 SRT 字幕直接压进成片画面（交付给不会加载字幕的播放器）',
  tier: 2,
  requires: ['ffmpeg'],
  timeoutMs: 600_000,
  run: (args, ctx) => callMedia(ctx, { op: 'subtitle_burn', ...args }),
  // 带字体/样式失败（字体缺失）时退到只给路径的裸滤镜
  fallbacks: ['media.subtitle_burn.lite', 'media.probe'],
});

registerCapability({
  id: 'media.subtitle_burn.lite',
  title: '烧字幕（无样式低配）',
  when: '指定字体不可用时的兜底烧字幕，用 libass 默认字体',
  tier: 2,
  requires: ['ffmpeg'],
  timeoutMs: 600_000,
  run: (args, ctx) => callMedia(ctx, { op: 'subtitle_burn', ...args, variant: 'lite' }),
  fallbacks: ['media.probe'],
});

registerCapability({
  id: 'media.transcribe',
  title: '语音转字幕（faster-whisper 优先 / whisper.cpp 兜底）',
  when: '要把音频或视频里的说话内容变成带时间码的 SRT 时用',
  tier: 2,
  requires: [],
  // 转写耗时随素材时长线性增长，这里给足预算；底层还有 30 分钟的硬上限
  timeoutMs: 900_000,
  run: (args, ctx) => callMedia(ctx, { op: 'transcribe', ...args }),
  fallbacks: [],
});

registerCapability({
  id: 'media.make_srt',
  title: '生成 SRT 字幕',
  when: '要把分镜台词（board.json）或一段纯文本变成标准 SRT 时用',
  tier: 2,
  requires: [],
  timeoutMs: 60_000,
  run: (args, ctx) => callMedia(ctx, { op: 'make_srt', ...args }),
  fallbacks: ['media.make_srt.lite'],
});

registerCapability({
  id: 'media.make_srt.lite',
  title: '生成 SRT（固定 2 秒低配）',
  when: '语速参数不可用时的兜底，纯文本每行固定 2 秒',
  tier: 2,
  requires: [],
  timeoutMs: 60_000,
  run: (args, ctx) => callMedia(ctx, { op: 'make_srt', ...args, variant: 'lite' }),
  fallbacks: [],
});

registerCapability({
  id: 'media.loudnorm',
  title: '响度归一到 -24 LKFS',
  when: '成片/配音要过平台响度规范（-24 LKFS）时用，两遍法精确归一',
  tier: 2,
  requires: ['ffmpeg', 'ffprobe'],
  timeoutMs: 600_000,
  run: (args, ctx) => callMedia(ctx, { op: 'loudnorm', ...args }),
  // 第一遍测量失败（音轨异常）时退到单遍归一，仍失败就只剩诊断
  fallbacks: ['media.loudnorm.single', 'media.probe'],
});

registerCapability({
  id: 'media.loudnorm.single',
  title: '响度归一（单遍低配）',
  when: '无法完成两遍测量时的兜底归一，偏差可能到 1-2 LU',
  tier: 2,
  requires: ['ffmpeg', 'ffprobe'],
  timeoutMs: 600_000,
  run: (args, ctx) => callMedia(ctx, { op: 'loudnorm', ...args, variant: 'single' }),
  fallbacks: ['media.probe'],
});

registerCapability({
  id: 'media.export_prores',
  title: '导出 4K ProRes 422 HQ 样片',
  when: '要给剪辑/审片交付高码率中间片时用，音频为 PCM 48k',
  tier: 2,
  requires: ['ffmpeg', 'ffprobe'],
  timeoutMs: 900_000,
  run: (args, ctx) => callMedia(ctx, { op: 'export_prores', ...args }),
  // 整段转太慢/超时 → 只导前 2 秒的短样片，参数照样能验证
  fallbacks: ['media.export_prores.short', 'media.probe'],
});

registerCapability({
  id: 'media.export_prores.short',
  title: 'ProRes 短样片（低配）',
  when: '整段导出超时或机器太慢时的兜底，只导前 2 秒',
  tier: 2,
  requires: ['ffmpeg', 'ffprobe'],
  timeoutMs: 300_000,
  run: (args, ctx) => callMedia(ctx, { op: 'export_prores', ...args, variant: 'lite' }),
  fallbacks: ['media.probe'],
});

/* ── 工具面 ── */

/** 项目内路径收口：越界路径连主进程都不进，错误也更早更清楚 */
function projectPath(ctx: ToolContext, value: unknown, need: 'ro' | 'rw' = 'ro'): string {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('缺少文件路径');
  return resolveInRoot(ctx.root, text, need);
}

function capContext(ctx: ToolContext): CapabilityContext {
  return { root: ctx.root, signal: ctx.signal, mediaKit: ctx.mediaKit };
}

/** 统一渲染：成功给产物清单 + 校验结果，失败给 code/hint/降级轨迹 */
function render(label: string, result: CapResult, limit: number): string {
  const text = JSON.stringify(result, null, 2);
  if (text.length <= limit) return `${label}\n${text}`;
  return `${label}\n${text.slice(0, limit)}\n...(输出已截断，原始长度 ${text.length} 字符)`;
}

export const mediaProbeTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_probe',
      description: [
        '用本机 ffprobe 读媒体真实参数：时长、分辨率、帧率、码率、音轨编码与采样率。',
        '什么时候该用：动剪辑/拼接/响度/导出之前先摸清素材；用户问「这段多长、什么分辨率、有没有声音」；',
        '或者上面某个媒体动作失败了，用它诊断到底哪个参数不匹配。',
        '只读工具，不产生任何文件。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的音视频路径，如 assets/xxx.mp4' },
        },
        required: ['file'],
      },
    },
  },
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    const file = projectPath(ctx, args.file);
    const result = await runCapability('media.probe', { file }, capContext(ctx));
    return render(`探测 ${path.basename(file)}`, result, ctx.maxOutput);
  },
};

export const mediaExtractFramesTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_extract_frames',
      description: [
        '把视频抽成图片序列，落到项目 exports/frames/，返回文件清单与每帧时间点。',
        '什么时候该用：做封面/首帧、按分镜核对画面、需要几张真实截帧给用户看。',
        'timings 是按秒指定的时间点（如 [0.5,2,3.8]）；不传 timings 就按 count（默认 4）等间隔取中点。',
        '只看画面内容请优先用 analyze_video（会直接返回描述）；这个是取图产物。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的视频路径' },
          timings: {
            type: 'array',
            items: { type: 'number' },
            description: '按秒指定的抽帧时间点，如 [0.5,2,3.8]',
          },
          count: { type: 'number', description: '等间隔抽帧数量，默认 4' },
          maxWidth: { type: 'number', description: '可选：输出图最大宽度，超过则等比缩小' },
          prefix: { type: 'string', description: '可选：文件名前缀，默认 frame' },
          outDir: { type: 'string', description: '可选：输出目录（必须在项目内），默认 exports/frames' },
        },
        required: ['file'],
      },
    },
  },
  risk: (args) => `Agent 要抽帧到项目 ${String(args.outDir || 'exports/frames')}`,
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    const file = projectPath(ctx, args.file);
    const payload: Record<string, unknown> = {
      file,
      ...(Array.isArray(args.timings) ? { timings: args.timings } : {}),
      ...(Number(args.count) > 0 ? { count: Number(args.count) } : {}),
      ...(Number(args.maxWidth) > 0 ? { maxWidth: Number(args.maxWidth) } : {}),
      ...(args.prefix ? { prefix: String(args.prefix) } : {}),
      outDir: args.outDir ? projectPath(ctx, args.outDir, 'rw') : 'exports/frames',
    };
    const result = await runCapability('media.extract_frames', payload, capContext(ctx));
    return render(`抽帧 ${path.basename(file)}`, result, ctx.maxOutput);
  },
};

export const mediaConcatTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_concat',
      description: [
        '把多段视频拼成一条，产物落到项目 exports/。默认无损（-c copy，不重编码）；',
        '片段分辨率/编码/帧率不一致时自动降级为归一化重编码。',
        '什么时候该用：用户要把几个镜头接成一个粗剪、把片头接进正片。',
        'files 至少 2 个，顺序就是播放顺序。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          files: { type: 'array', items: { type: 'string' }, description: '按播放顺序排列的项目内视频路径' },
          name: { type: 'string', description: '可选：产物文件名前缀，默认 concat' },
          outDir: { type: 'string', description: '可选：输出目录（必须在项目内），默认 exports' },
        },
        required: ['files'],
      },
    },
  },
  risk: (args) => `Agent 要拼接 ${Array.isArray(args.files) ? args.files.length : 0} 段视频`,
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    const files = (Array.isArray(args.files) ? args.files : []).map((item) => projectPath(ctx, item));
    if (files.length < 2) return '拼接至少需要 2 个片段（files）。';
    const payload: Record<string, unknown> = {
      files,
      ...(args.name ? { name: String(args.name) } : {}),
      ...(args.outDir ? { outDir: projectPath(ctx, args.outDir, 'rw') } : {}),
    };
    const result = await runCapability('media.concat', payload, capContext(ctx));
    return render(`拼接 ${files.length} 段`, result, ctx.maxOutput);
  },
};

export const mediaSubtitleBurnTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_subtitle_burn',
      description: [
        '把 SRT 字幕烧进画面（subtitles 滤镜），画面重编码、原音轨保留。',
        '什么时候该用：交付给不会加载外挂字幕的播放器/平台；给用户一份「字幕已经在画面上」的成片。',
        'srt 必须已经在项目内（可用 media_make_srt 先生成）。fontName 可指定中文字体如「Microsoft YaHei」。',
        '烧字幕不可逆，源文件不会被改动，只在 exports/ 里多出成片。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的视频路径' },
          srt: { type: 'string', description: '项目内的 SRT 字幕路径' },
          name: { type: 'string', description: '可选：产物文件名前缀，默认 burn' },
          fontName: { type: 'string', description: '可选：字体名，如 Microsoft YaHei' },
          style: { type: 'string', description: '可选：额外 force_style 片段，如 FontSize=18,Outline=1' },
          outDir: { type: 'string', description: '可选：输出目录（必须在项目内），默认 exports' },
        },
        required: ['file', 'srt'],
      },
    },
  },
  risk: () => 'Agent 要把字幕烧进画面（生成新文件）',
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    const file = projectPath(ctx, args.file);
    const srt = projectPath(ctx, args.srt);
    const payload: Record<string, unknown> = {
      file,
      srt,
      ...(args.name ? { name: String(args.name) } : {}),
      ...(args.fontName ? { fontName: String(args.fontName) } : {}),
      ...(args.style ? { style: String(args.style) } : {}),
      ...(args.outDir ? { outDir: projectPath(ctx, args.outDir, 'rw') } : {}),
    };
    const result = await runCapability('media.subtitle_burn', payload, capContext(ctx));
    return render(`烧字幕 ${path.basename(file)}`, result, ctx.maxOutput);
  },
};

export const mediaMakeSrtTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_make_srt',
      description: [
        '生成标准 SRT 字幕文件（时间码 hh:mm:ss,mmm），落到项目 exports/。',
        '三个来源：source=board 读 board.json 的 dialogue，按每镜 seconds 累计时间轴；',
        'source=text 把 text 里每行当一句，按语速（charsPerSecond，默认 4.5）折算时长；',
        'source=asr 对 file 做语音识别自动出时间轴（内部走 media_transcribe，同一套引擎回落）。',
        '什么时候该用：要交付字幕、或者要接着用 media_subtitle_burn 烧进画面。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['board', 'text', 'asr'], description: '台词来源，默认 board' },
          text: { type: 'string', description: 'source=text 时的台词，一行一句' },
          file: { type: 'string', description: 'source=asr 时要识别的音频或视频文件' },
          language: { type: 'string', description: 'source=asr 时的语言代码，默认 auto' },
          boardFile: { type: 'string', description: '可选：分镜表路径，默认 board.json' },
          name: { type: 'string', description: '可选：产物文件名，默认 subtitle.srt' },
          charsPerSecond: { type: 'number', description: '可选：语速，默认 4.5 字/秒' },
          outDir: { type: 'string', description: '可选：输出目录（必须在项目内），默认 exports' },
        },
      },
    },
  },
  risk: () => 'Agent 要在项目 exports/ 生成字幕文件',
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    // source=asr：不在这里重复实现，直接交给 media.transcribe 走同一套引擎回落
    if (args.source === 'asr') {
      const file = projectPath(ctx, String(args.file || ''));
      if (!file) return 'source=asr 时必须给 file（要识别的音频或视频）';
      const asr = await runCapability(
        'media.transcribe',
        {
          file,
          ...(typeof args.language === 'string' ? { language: args.language } : {}),
          ...(args.name ? { name: String(args.name) } : {}),
          ...(args.outDir ? { outDir: projectPath(ctx, args.outDir, 'rw') } : {}),
        },
        capContext(ctx),
      );
      return render('语音转字幕', asr, ctx.maxOutput);
    }
    const payload: Record<string, unknown> = {
      source: args.source === 'text' ? 'text' : 'board',
      ...(typeof args.text === 'string' ? { text: args.text } : {}),
      ...(args.boardFile ? { boardFile: projectPath(ctx, args.boardFile) } : {}),
      ...(args.name ? { name: String(args.name) } : {}),
      ...(Number(args.charsPerSecond) > 0 ? { charsPerSecond: Number(args.charsPerSecond) } : {}),
      ...(args.outDir ? { outDir: projectPath(ctx, args.outDir, 'rw') } : {}),
    };
    const result = await runCapability('media.make_srt', payload, capContext(ctx));
    return render('生成 SRT', result, ctx.maxOutput);
  },
};

export const mediaLoudnormTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_loudnorm',
      description: [
        '把响度归一到 -24 LKFS（真峰值 -2 dBTP，LRA 7），两遍法精确归一，并返回实测 LUFS。',
        '什么时候该用：成片/配音要过平台响度规范；用户说「声音忽大忽小」「响度不够标准」。',
        '画面流原样 copy，只重编音频（AAC 192k / 48kHz），源文件不动。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的音视频路径' },
          name: { type: 'string', description: '可选：产物文件名前缀，默认 loudnorm' },
          outDir: { type: 'string', description: '可选：输出目录（必须在项目内），默认 exports' },
        },
        required: ['file'],
      },
    },
  },
  risk: () => 'Agent 要做响度归一（生成新文件）',
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    const file = projectPath(ctx, args.file);
    const payload: Record<string, unknown> = {
      file,
      ...(args.name ? { name: String(args.name) } : {}),
      ...(args.outDir ? { outDir: projectPath(ctx, args.outDir, 'rw') } : {}),
    };
    const result = await runCapability('media.loudnorm', payload, capContext(ctx));
    return render(`响度归一 ${path.basename(file)}`, result, ctx.maxOutput);
  },
};

export const mediaExportProresTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_export_prores',
      description: [
        '导出 ProRes 422 HQ 样片（默认 4K 3840x2160，prores_ks profile 3，yuv422p10le，音频 PCM 48k）。',
        '什么时候该用：要交付剪辑/审片用的高码率中间片，或用户明确要 ProRes / 4K 样片。',
        '4K 四二二 十比特编码很吃 CPU（一段几秒的素材可能要几十秒），只验证参数时给 seconds=2。',
        '产物是 .mov，落在项目 exports/，源文件不动。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的视频路径' },
          width: { type: 'number', description: '可选：宽，默认 3840' },
          height: { type: 'number', description: '可选：高，默认 2160' },
          seconds: { type: 'number', description: '可选：只导出前 N 秒（验证参数时给 2）' },
          name: { type: 'string', description: '可选：产物文件名前缀，默认 prores' },
          outDir: { type: 'string', description: '可选：输出目录（必须在项目内），默认 exports' },
        },
        required: ['file'],
      },
    },
  },
  risk: (args) => `Agent 要导出 ProRes 样片（${Number(args.width) || 3840}x${Number(args.height) || 2160}）`,
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    const file = projectPath(ctx, args.file);
    const payload: Record<string, unknown> = {
      file,
      ...(Number(args.width) > 0 ? { width: Number(args.width) } : {}),
      ...(Number(args.height) > 0 ? { height: Number(args.height) } : {}),
      ...(Number(args.seconds) > 0 ? { seconds: Number(args.seconds) } : {}),
      ...(args.name ? { name: String(args.name) } : {}),
      ...(args.outDir ? { outDir: projectPath(ctx, args.outDir, 'rw') } : {}),
    };
    const result = await runCapability('media.export_prores', payload, capContext(ctx));
    return render(`导出 ProRes ${path.basename(file)}`, result, ctx.maxOutput);
  },
};

export const mediaTranscribeTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'media_transcribe',
      description: [
        '对音频或视频做语音识别，产出带时间码的 SRT 字幕，落到项目 exports/。',
        '引擎顺序：本地 faster-whisper 优先（装了 asr 能力包时），不可用时回落 whisper.cpp；',
        '两个引擎都没有时返回安装指引，不会假装成功。',
        '什么时候该用：用户说「给这段配上字幕」「听一下这段录音说了什么」，或要基于台词做剪辑。',
        '只要把已有台词排成 SRT，用 media_make_srt（source=board 或 text）。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '音频或视频文件路径（项目内相对路径或绝对路径）' },
          language: { type: 'string', description: '语言代码，如 zh / en；默认 auto 自动判定' },
          engine: {
            type: 'string',
            enum: ['auto', 'faster-whisper', 'whisper.cpp'],
            description: '可选：指定引擎，默认 auto（faster-whisper 优先，失败回落 whisper.cpp）',
          },
          name: { type: 'string', description: '可选：产物文件名，默认 subtitle.srt' },
          outDir: { type: 'string', description: '可选：输出目录（必须在项目内），默认 exports' },
        },
        required: ['file'],
      },
    },
  },
  risk: () => 'Agent 要跑本地语音识别并在项目 exports/ 写字幕文件',
  async run(args, ctx) {
    if (!ctx.mediaKit) return NO_BRIDGE;
    const file = projectPath(ctx, String(args.file || ''));
    if (!file) return '没有给要识别的文件';
    const payload: Record<string, unknown> = {
      file,
      ...(typeof args.language === 'string' ? { language: args.language } : {}),
      ...(typeof args.engine === 'string' ? { engine: String(args.engine) } : {}),
      ...(args.name ? { name: String(args.name) } : {}),
      ...(args.outDir ? { outDir: projectPath(ctx, args.outDir, 'rw') } : {}),
    };
    const result = await runCapability('media.transcribe', payload, capContext(ctx));
    return render('语音转字幕', result, ctx.maxOutput);
  },
};

export const MEDIA_TOOLS: AgentTool[] = [
  mediaProbeTool,
  mediaExtractFramesTool,
  mediaConcatTool,
  mediaSubtitleBurnTool,
  mediaMakeSrtTool,
  mediaTranscribeTool,
  mediaLoudnormTool,
  mediaExportProresTool,
];
