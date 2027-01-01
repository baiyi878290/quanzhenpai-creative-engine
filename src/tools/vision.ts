/**
 * 视觉识别工具：给助手「真的看见画面」的能力。
 *
 * 为什么放在工具层而不是让模型读路径：模型拿到 assets/xxx.mp4 只能编造画面。
 * 这两个工具把路径交给主进程（走 ffmpeg 抽帧 + OpenAI 兼容 image_url 请求），
 * 只把文本结论回给模型，图片 base64 从不进入对话上下文。
 */
import path from 'node:path';
import { resolveInRoot } from '../safety.js';
import type { AgentTool } from './types.js';

/** 主进程回的是 JSON 文本；这里挑出模型真正需要看的字段，避免把 warnings 里的噪音整段回灌 */
interface VisionPayload {
  ok?: boolean;
  kind?: string;
  text?: string;
  model?: string;
  elapsedMs?: number;
  warnings?: string[];
  frames?: { t: number; text: string }[];
  error?: string;
}

function render(result: VisionPayload, label: string): string {
  if (!result || typeof result !== 'object') return `${label}失败：主进程没有返回结果`;
  const warnings = Array.isArray(result.warnings) ? result.warnings.filter(Boolean) : [];
  const tail = warnings.length ? `\n（提示 ${warnings.length} 条）\n- ${warnings.join('\n- ')}` : '';
  if (!result.ok) {
    return `${label}失败：${result.error || '未知原因'}${tail}`;
  }
  const head = `${label}完成 · 模型 ${result.model || '未知'} · 耗时 ${Math.round(Number(result.elapsedMs) || 0)}ms`;
  return `${head}\n\n${result.text || '（没有拿到描述）'}${tail}`;
}

const NO_BRIDGE = '当前会话没有接入视觉能力（仅桌面端 Studio 可用）';

export const analyzeImageTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'analyze_image',
      description: [
        '看一张图片并返回画面描述（主体 / 场景 / 构图 / 光线 / 画面内文字）。',
        '什么时候该用：用户让你「看看这张图」「这张图里是什么」；需要核对成片画面、分镜图、',
        '封面或参考图是否符合预期；或者你要判断某张图能不能用、有没有文字/水印/构图问题。',
        '只传项目内路径（相对工作区或绝对路径都行），不要传项目外的文件。',
        '视频画面请用 analyze_video，不要用这个工具。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的图片路径（相对工作区或绝对路径）' },
          prompt: { type: 'string', description: '可选：你希望重点看什么，例如「画面里有几个人物」「字幕有没有被裁掉」' },
        },
        required: ['file'],
      },
    },
  },
  async run(args, ctx) {
    if (!ctx.vision) return NO_BRIDGE;
    const file = String(args.file ?? '').trim();
    if (!file) return '缺少 file 参数（项目内的图片路径）。';
    // 先按工作区收口：越界路径连主进程都不必进，错误也更早更清楚
    const abs = resolveInRoot(ctx.root, file, 'ro');
    const raw = await ctx.vision({
      kind: 'image',
      file: abs,
      prompt: typeof args.prompt === 'string' ? args.prompt : '',
    });
    let parsed: VisionPayload = {};
    try {
      parsed = JSON.parse(raw) as VisionPayload;
    } catch {
      return raw;
    }
    return render(parsed, `读图 ${path.basename(abs)}`);
  },
};

export const analyzeVideoTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'analyze_video',
      description: [
        '看一段视频（按时间均匀抽帧后逐帧理解），返回逐帧描述 + 整体结论 + 时间轴要点。',
        '什么时候该用：用户让你「看看这段视频」「成片画面对不对」；需要判断成片内容是否符合分镜、',
        '有没有黑场/花屏/字幕遮挡；或者要写视频简介、复盘时。',
        '为什么不自己抽帧：这个工具会调本机 ffmpeg 均匀取帧，避免把整段视频上传。',
        'frames 是抽几帧（默认 4，上限 12）；短视频 4 帧够用，长视频可以给到 8–12。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的视频路径（如 assets/xxx.mp4）' },
          prompt: { type: 'string', description: '可选：你希望重点看什么，例如「主体动作」「镜头运动」「画面有没有文字」' },
          frames: { type: 'number', description: '抽帧数，默认 4，上限 12' },
        },
        required: ['file'],
      },
    },
  },
  async run(args, ctx) {
    if (!ctx.vision) return NO_BRIDGE;
    const file = String(args.file ?? '').trim();
    if (!file) return '缺少 file 参数（项目内的视频路径）。';
    const abs = resolveInRoot(ctx.root, file, 'ro');
    const frames = Number(args.frames);
    const raw = await ctx.vision({
      kind: 'video',
      file: abs,
      prompt: typeof args.prompt === 'string' ? args.prompt : '',
      ...(Number.isFinite(frames) && frames > 0 ? { frames: Math.round(frames) } : {}),
    });
    let parsed: VisionPayload = {};
    try {
      parsed = JSON.parse(raw) as VisionPayload;
    } catch {
      return raw;
    }
    return render(parsed, `看视频 ${path.basename(abs)}`);
  },
};

export const VISION_TOOLS: AgentTool[] = [analyzeImageTool, analyzeVideoTool];
