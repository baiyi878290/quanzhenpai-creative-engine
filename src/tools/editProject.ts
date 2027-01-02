/**
 * 工程状态 + 交付口（Agent 工具面）
 *
 * 与 media.ts 同一套路：解析/写盘都在主进程（src/desktop/editProject.ts），
 * 这里只做三件事——把路径收口到项目内、走 runCapability 的兜底链、把结构化结果回灌给模型。
 * 工具里不出现任何"直接读某个软件工程"的旁路，读工程永远是文件级。
 */
import path from 'node:path';
import { registerCapability, runCapability, type CapResult, type CapabilityContext } from '../agent/capabilities.js';
import { resolveInRoot } from '../safety.js';
import type { AgentTool, ToolContext } from './types.js';

const NO_BRIDGE = '当前会话没有接入工程解析能力（仅桌面端 Studio 可用）';

interface EditBridgeResult {
  ok?: boolean;
  data?: unknown;
  error?: { code?: string; hint?: string };
}

/** 调主进程桥：返回 JSON 文本，这里翻译成注册表要的 {ok,data,error} */
async function callEdit(ctx: CapabilityContext, payload: Record<string, unknown>): Promise<CapResult> {
  if (!ctx.editKit) return { ok: false, error: { code: 'no_bridge', hint: NO_BRIDGE, tried: [] } };
  const text = await ctx.editKit({ ...payload, root: ctx.root });
  let parsed: EditBridgeResult;
  try {
    parsed = JSON.parse(text) as EditBridgeResult;
  } catch (err) {
    return { ok: false, error: { code: 'bridge_error', hint: `工程桥返回了非 JSON：${(err as Error).message}`, tried: [] } };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: { code: 'bridge_error', hint: '工程桥没有返回结果', tried: [] } };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      error: { code: parsed.error?.code || 'edit_failed', hint: parsed.error?.hint || '工程处理失败', tried: [] },
    };
  }
  return { ok: true, data: (parsed.data ?? {}) as Record<string, unknown> };
}

/* ── 能力注册（主档 + 低配档） ── */

registerCapability({
  id: 'edit.read_timeline',
  title: '读工程时间线',
  when: '用户给了 EDL / FCPXML / 达芬奇 timeline JSON / SRT 工程文件，想知道帧率、轨道、每个片段的时间码时用',
  tier: 2,
  requires: [],
  timeoutMs: 60_000,
  run: (args, ctx) => callEdit(ctx, { op: 'read_timeline', ...args }),
  // 严格解析失败（个别行不规范）时退到宽松档：能读多少报多少，绝不编造片段
  fallbacks: ['edit.read_timeline.loose'],
});

registerCapability({
  id: 'edit.read_timeline.loose',
  title: '读工程时间线（宽松低配）',
  when: '工程文件有坏行/非标准字段时的兜底解析，读不出来的部分如实标空',
  tier: 2,
  requires: [],
  timeoutMs: 60_000,
  run: (args, ctx) => callEdit(ctx, { op: 'read_timeline', ...args, variant: 'loose' }),
  fallbacks: [],
});

registerCapability({
  id: 'edit.write_delivery',
  title: '写交付包',
  when: '要把母版、字幕、封面、时间线整理到项目 exports/ 下交付，并给出可校验的清单与 sha256',
  tier: 2,
  requires: [],
  timeoutMs: 900_000,
  run: (args, ctx) => callEdit(ctx, { op: 'write_delivery', ...args }),
  // 缺封面/缺字幕就整单失败太浪费：降级成"能交多少交多少"，缺件进 missing
  fallbacks: ['edit.write_delivery.partial'],
});

registerCapability({
  id: 'edit.write_delivery.partial',
  title: '写交付包（缺件不中断低配）',
  when: '某个交付物做不出来时的兜底，其余产物照常写出并把缺件列进 missing',
  tier: 2,
  requires: [],
  timeoutMs: 900_000,
  run: (args, ctx) => callEdit(ctx, { op: 'write_delivery', ...args, variant: 'partial' }),
  fallbacks: [],
});

/* ── 工具面 ── */

function projectPath(ctx: ToolContext, value: unknown, need: 'ro' | 'rw' = 'ro'): string {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('缺少文件路径');
  return resolveInRoot(ctx.root, text, need);
}

function capContext(ctx: ToolContext): CapabilityContext {
  return { root: ctx.root, signal: ctx.signal, mediaKit: ctx.mediaKit, editKit: ctx.editKit };
}

function render(label: string, result: CapResult, limit: number): string {
  const text = JSON.stringify(result, null, 2);
  if (text.length <= limit) return `${label}\n${text}`;
  return `${label}\n${text.slice(0, limit)}\n...(输出已截断，原始长度 ${text.length} 字符)`;
}

export const editReadTimelineTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'edit_read_timeline',
      description: [
        '读剪辑工程的真实结构（文件级解析，不用打开剪辑软件）：fps、总帧数、每条轨道、每个片段的入点/出点/时长/起始帧。',
        '支持：OTIO(.otio) / EDL（CMX3600）/ FCPXML / 达芬奇 timeline JSON / SRT（每条字幕算一个字幕轨片段）。',
        '装了 opentimelineio 时 EDL/FCPXML/.otio 走 OTIO 行业标准解析（engine=otio），没装则用内置解析（engine=native）。',
        '返回里的 unreadable[] 是本次「读到但没纳入统一模型」的字段（转场/特效/标记/嵌套堆栈），据此判断信息是否够用，',
        '不要因为字段不在 tracks 里就断定原文件没有。',
        'EDL 不含帧率：必须显式传 fps，否则返回 fps_required（按默认值折算会让时间码全错，这里不做猜测）。',
        '什么时候该用：用户说「这版剪辑多少帧」「第 3 个镜头在哪」「对一下字幕和画面的时间码」；',
        '或要把工程交给下游（写交付包、对时长、核帧率）之前先读清楚。只读，不改任何文件。',
        '解析失败会指到具体行号或字段，别自己猜时间码。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '项目内的工程文件路径，如 exports/timeline.edl、edit/cut.fcpxml、edit/timeline.otio、assets/sub.srt' },
          fps: { type: 'number', description: 'EDL 必填；SRT 可选。如 23.976 / 25 / 29.97 / 30' },
          exportOtio: {
            type: 'boolean',
            description: '可选：同时把工程转成 exports/<同名>.otio 交付（需要本机装了 opentimelineio）',
          },
        },
        required: ['file'],
      },
    },
  },
  async run(args, ctx) {
    if (!ctx.editKit) return NO_BRIDGE;
    const file = projectPath(ctx, args.file);
    const payload: Record<string, unknown> = {
      file,
      ...(Number(args.fps) > 0 ? { fps: Number(args.fps) } : {}),
      ...(args.exportOtio === true ? { exportOtio: true } : {}),
    };
    const result = await runCapability('edit.read_timeline', payload, capContext(ctx));
    return render(`读工程 ${path.basename(file)}`, result, ctx.maxOutput);
  },
};

export const editWriteDeliveryTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'edit_write_delivery',
      description: [
        '把交付物写进项目 exports/（可用 subdir 指定项目内的子目录），返回文件清单（名字/字节/sha256）与缺件列表，',
        '并在 exports/delivery-manifest.json 追加一条交付记录（时间、来源、sha256）供事后对账。',
        '四类产物各自可选：master 母版（流式复制并校验 sha256）、subtitles 字幕（.srt，可用 media_make_srt 先生成）、',
        'cover 封面 cover.jpg（cover 给视频时用 coverAt 指定秒数取帧，给 jpg 时直接用它）、timeline 时间线（解析后落成 timeline.json）。',
        '什么时候该用：用户说「交付这版」「出个交付包」「把字幕封面一起给我」。',
        '已有同名文件不会被覆盖（自动加 -2 后缀），所以重复交付不会毁掉上一版。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          master: { type: 'string', description: '可选：项目内的母版文件路径（视频/音频/工程文件都可）' },
          subtitles: { type: 'string', description: '可选：项目内的 .srt 字幕路径' },
          cover: { type: 'string', description: '可选：封面来源，视频或图片的项目内路径' },
          coverAt: { type: 'number', description: '可选：cover 是视频时取第几秒的画面当封面，默认 0（首帧）' },
          timeline: { type: 'string', description: '可选：项目内的时间线文件（EDL/FCPXML/JSON/SRT），会落成 timeline.json' },
          subdir: { type: 'string', description: '可选：交付子目录（必须在项目内），默认 exports' },
          masterName: { type: 'string', description: '可选：母版交付文件名，默认沿用原文件名' },
        },
      },
    },
  },
  risk: (args) => `Agent 要往项目 ${String(args.subdir || 'exports')} 写交付物（母版/字幕/封面/时间线）`,
  async run(args, ctx) {
    if (!ctx.editKit) return NO_BRIDGE;
    if (ctx.readOnly) return '当前处于只读模式（计划调研），不能写交付物。';
    const payload: Record<string, unknown> = {};
    if (args.master) payload.master = projectPath(ctx, args.master);
    if (args.subtitles) payload.subtitles = projectPath(ctx, args.subtitles);
    if (args.cover) payload.cover = projectPath(ctx, args.cover);
    if (Number(args.coverAt) > 0) payload.coverAt = Number(args.coverAt);
    if (args.timeline) payload.timeline = projectPath(ctx, args.timeline);
    if (args.subdir) payload.subdir = projectPath(ctx, args.subdir, 'rw');
    if (args.masterName) payload.masterName = String(args.masterName);
    if (!payload.master && !payload.subtitles && !payload.cover && !payload.timeline) {
      return '至少指定一个交付物：master / subtitles / cover / timeline。';
    }
    const result = await runCapability('edit.write_delivery', payload, capContext(ctx));
    return render('写交付包', result, ctx.maxOutput);
  },
};

export const EDIT_TOOLS: AgentTool[] = [editReadTimelineTool, editWriteDeliveryTool];
