/**
 * 读工程状态（文件级）+ 回写交付口（主进程侧）
 *
 * 为什么放在主进程：解析要读项目目录里的真实文件、交付要往项目 exports/ 写产物，
 * 两者都必须过同一道路径收口（main.ts 的 guardMediaRoot → 只允许项目目录），
 * 不能让渲染层或模型传任意路径进来。
 *
 * 为什么读工程一律「文件级」：EDL / FCPXML / 达芬奇 timeline JSON / SRT 都是剪辑软件
 * 能导出的纯文本，解析它们不需要驱动任何 GUI，也不依赖软件是否正在运行；
 * 失败时能定位到具体行号/字段，比「连上软件读一手状态」稳得多。
 *
 * 为什么不引 xml 库：FCPXML 只用到 frameDuration / duration / offset / start 四个属性，
 * 上依赖等于给整包加体积与攻击面；正则 + 属性解析够用，坏文件还能指到具体元素。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasFfmpeg } from './mediaKit.js';
// OTIO 优先解析（未装 opentimelineio 时自动回落下面的原生解析）
import { readWithOtio, writeOtioFile, detectOtio, otioCanRead, type OtioUnreadable } from './otio.js';

export interface EditKitIssue {
  code: string;
  hint: string;
}

export interface EditKitResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: EditKitIssue;
}

/** 一条片段：in/out 保留源文件里的时间码写法，duration/startFrame 一律折算成帧（与 fps 同基准） */
export interface EditClip {
  name: string;
  in: string;
  out: string;
  duration: number;
  startFrame: number;
  reel: string;
}

export interface EditTrack {
  index: number;
  name: string;
  kind: 'video' | 'audio' | 'subtitle';
  clips: EditClip[];
}

export interface EditTimeline {
  fps: number;
  durationFrames: number;
  tracks: EditTrack[];
}

export type EditFormat = 'edl' | 'fcpxml' | 'davinci' | 'srt';

const EXPORT_DIR = 'exports';
const MANIFEST_NAME = 'delivery-manifest.json';
/** 清单只留最近 20 次交付：它是对账依据，不是无限增长的历史库 */
const MANIFEST_KEEP = 20;

/* ── 基础工具 ── */

function fail(code: string, hint: string): EditKitResult {
  return { ok: false, error: { code, hint } };
}

/** 路径收口：目标必须落在项目目录内（与 mediaKit 同一判法，Windows 盘符大小写不敏感） */
function resolveInside(root: string, target: string): string | null {
  const base = path.resolve(root);
  const abs = path.resolve(base, target);
  if (abs === base) return base;
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

function relPath(root: string, abs: string): string {
  return path.relative(path.resolve(root), abs).replace(/\\/g, '/');
}

/** 输入文件校验：必须存在、必须是文件、必须在项目内 */
function inputFile(root: string, value: unknown, label: string): { abs?: string; error?: EditKitIssue } {
  if (typeof value !== 'string' || !value.trim()) {
    return { error: { code: 'missing_file', hint: `缺少${label}路径（${label === '时间线' ? 'file' : '路径'}）` } };
  }
  const abs = resolveInside(root, value.trim());
  if (!abs) return { error: { code: 'outside_project', hint: `${label}必须位于项目目录内：${value}` } };
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return { error: { code: 'file_missing', hint: `${label}不存在：${value}` } };
  }
  return { abs };
}

function readTextFile(abs: string): { text?: string; error?: EditKitIssue } {
  try {
    return { text: fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '') };
  } catch (err) {
    return { error: { code: 'read_failed', hint: `读取失败：${(err as Error).message}` } };
  }
}

/** 行号：报错要能指到第几行，否则「解析失败」等于什么都没说 */
function lineOf(text: string, index: number): number {
  return text.slice(0, Math.max(0, index)).split('\n').length;
}

function safeName(value: unknown, fallback: string): string {
  const text = String(value ?? '').trim();
  if (!text) return fallback;
  const cleaned = text.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '-').slice(0, 60);
  return cleaned || fallback;
}

/* ── 时间码 ── */

const TC_RE = /^(\d{1,3}):([0-5]\d):([0-5]\d)(?:[:;.,](\d{1,3}))?$/;

/**
 * 时间码 → 帧。
 * 支持三种常见写法：hh:mm:ss:ff（EDL/FCPXML）、hh:mm:ss;ff（丢帧记法）、hh:mm:ss,mmm（SRT）。
 * 小数部分按分隔符区分：用逗号/点的是毫秒，用冒号/分号的是帧号。
 */
export function timecodeToFrames(value: string, fps: number): number | null {
  const match = TC_RE.exec(String(value ?? '').trim());
  if (!match) return null;
  const rate = fps > 0 ? fps : 25;
  const head = (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * rate;
  if (match[4] === undefined) return Math.round(head);
  const tail = match[4];
  const separator = value.trim().charAt(value.trim().length - tail.length - 1);
  if (separator === ',' || separator === '.') {
    // 毫秒：SRT 只有三位毫秒，按 fps 折算成帧
    const ms = Number(tail.padEnd(3, '0').slice(0, 3));
    return Math.round(head + (ms / 1000) * rate);
  }
  return Math.round(head + Number(tail));
}

/** 帧 → hh:mm:ss:ff（统一成 EDL 风格，方便与源文件对照） */
export function framesToTimecode(frames: number, fps: number): string {
  const rate = fps > 0 ? fps : 25;
  const total = Math.max(0, Math.round(frames));
  const ff = total % Math.round(rate);
  const seconds = Math.floor(total / Math.round(rate));
  const pad = (num: number, len = 2): string => String(num).padStart(len, '0');
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}:${pad(ff)}`;
}

/** FCPXML 时间值：一律以秒为单位带 s 结尾，允许 "100/25s" 这种有理数写法 */
function parseFcpSeconds(value: string): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const body = text.endsWith('s') ? text.slice(0, -1) : text;
  const fraction = /^(\d+)\/(\d+)$/.exec(body);
  if (fraction) {
    const den = Number(fraction[2]);
    if (!den) return null;
    return Number(fraction[1]) / den;
  }
  const plain = Number(body);
  return Number.isFinite(plain) ? plain : null;
}

/** fps 取值归一：25 / "25" / "24/1" / "29.97 fps" 都要认 */
function normalizeFps(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Number(value.toFixed(3)) : null;
  const text = String(value ?? '').trim();
  if (!text) return null;
  const fraction = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(text);
  if (fraction) {
    const den = Number(fraction[2]);
    if (!den) return null;
    return Number((Number(fraction[1]) / den).toFixed(3));
  }
  const plain = Number(text.replace(/\s*fps$/i, ''));
  return Number.isFinite(plain) && plain > 0 ? Number(plain.toFixed(3)) : null;
}

/* ── EDL（CMX3600） ── */

interface EdlEvent {
  line: number;
  number: string;
  reel: string;
  code: string;
  srcIn: string;
  srcOut: string;
  recIn: string;
  recOut: string;
  name: string;
}

function edlKind(code: string): 'video' | 'audio' {
  // CMX3600 的轨道列：V/V1/B 为画面，A/A2/AA/A1 为声音
  return /^A/i.test(code) ? 'audio' : 'video';
}

/**
 * EDL 解析
 * EDL 本身不写帧率，只能从 FCM 行推断（丢帧 = 29.97），推不出时用 25 并如实标注来源，
 * 免得把 30fps 的工程按 25 折算成错的帧数还不吭声。
 */
function parseEdl(text: string, opts: { fps?: number; loose?: boolean }): { timeline?: EditTimeline; error?: EditKitIssue; notes: string[] } {
  const notes: string[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let fps = opts.fps && opts.fps > 0 ? opts.fps : 0;
  let title = '';
  const events: EdlEvent[] = [];
  let cursor: EdlEvent | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const line = raw.trim();
    if (!line) continue;
    if (/^TITLE:/i.test(line)) {
      title = line.slice(6).trim();
      continue;
    }
    if (/^FCM:/i.test(line)) {
      const value = line.slice(4).trim();
      // 注意 "NON-DROP" 里也含 "DROP"：先把丢帧记法排除掉，否则非丢帧工程会被按 29.97 折算
      if (!fps) fps = /DROP/i.test(value) && !/NON[-\s]?DROP/i.test(value) ? 29.97 : 25;
      notes.push(`FCM ${value || '未标注'}`);
      continue;
    }
    if (/^\*\s*FROM CLIP NAME:/i.test(line)) {
      const name = line.replace(/^\*\s*FROM CLIP NAME:\s*/i, '').trim();
      if (cursor && name) cursor.name = name;
      continue;
    }
    if (/^\*/.test(line)) continue; // 其它备注行（* COMMENT / * TO CLIP NAME …）不影响时间线结构
    if (!/^\d+\s/.test(line)) continue; // 非事件行（如 "EFFECTS NAME IS …"）跳过

    const tokens = line.split(/\s+/);
    const tcIndex = tokens.findIndex((token) => TC_RE.test(token));
    if (tcIndex < 0 || tokens.length < tcIndex + 4) {
      return { error: { code: 'edl_bad_timecode', hint: `EDL 第 ${index + 1} 行缺少 4 个时间码：${line.slice(0, 80)}` }, notes };
    }
    const [srcIn, srcOut, recIn, recOut] = tokens.slice(tcIndex, tcIndex + 4);
    const bad = [srcIn, srcOut, recIn, recOut].filter((token) => !TC_RE.test(token));
    if (bad.length) {
      return { error: { code: 'edl_bad_timecode', hint: `EDL 第 ${index + 1} 行时间码格式不对：${bad.join(' / ')}` }, notes };
    }
    const event: EdlEvent = {
      line: index + 1,
      number: tokens[0],
      reel: tokens[1] ?? '',
      code: tokens[2] ?? 'V',
      // 过渡码（C/D/W）在时间码之前；缺省按硬切处理
      srcIn,
      srcOut,
      recIn,
      recOut,
      name: '',
    };
    events.push(event);
    cursor = event;
  }

  if (!events.length) return { error: { code: 'edl_empty', hint: 'EDL 里没有解析到任何事件行（形如 001  AX  V  C  00:00:00:00 …）' }, notes };
  if (!fps) {
    fps = 25;
    notes.push('EDL 未标注 FCM，帧率按 25 处理（可用 fps 参数覆盖）');
  } else if (!opts.fps) {
    notes.push(`帧率 ${fps} 来自 FCM 推断`);
  }

  const rate = fps;
  const byKind = new Map<'video' | 'audio', EditTrack>();
  let durationFrames = 0;
  for (const event of events) {
    const inFrames = timecodeToFrames(event.srcIn, rate);
    const outFrames = timecodeToFrames(event.srcOut, rate);
    const recInFrames = timecodeToFrames(event.recIn, rate);
    const recOutFrames = timecodeToFrames(event.recOut, rate);
    if (inFrames === null || outFrames === null || recInFrames === null || recOutFrames === null) {
      return { error: { code: 'edl_bad_timecode', hint: `EDL 第 ${event.line} 行帧号超出帧率 ${rate}：${event.srcIn} → ${event.srcOut}` }, notes };
    }
    const duration = outFrames - inFrames;
    if (duration <= 0) {
      return {
        error: { code: 'edl_zero_length', hint: `EDL 第 ${event.line} 行（事件 ${event.number}）时长非正：${event.srcIn} → ${event.srcOut}` },
        notes,
      };
    }
    const kind = edlKind(event.code);
    if (!byKind.has(kind)) {
      byKind.set(kind, { index: byKind.size, name: kind === 'video' ? 'V' : 'A', kind, clips: [] });
    }
    byKind.get(kind)!.clips.push({
      name: event.name || `${event.reel || 'clip'}-${event.number}`,
      in: event.srcIn,
      out: event.srcOut,
      duration,
      startFrame: recInFrames,
      reel: event.reel,
    });
    durationFrames = Math.max(durationFrames, recOutFrames);
  }

  if (!durationFrames) {
    return { error: { code: 'edl_zero_length', hint: 'EDL 事件的时间线终点全为 0，无法确定总时长' }, notes };
  }
  if (title) notes.unshift(`TITLE ${title}`);
  return { timeline: { fps: rate, durationFrames, tracks: [...byKind.values()] }, notes };
}

/* ── FCPXML ── */

function xmlAttr(attrs: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
  return match ? match[1] : '';
}

/**
 * FCPXML 解析
 * 只认 spine 里出现的 asset-clip / clip / audio 三类元素；gap 与 transition 不占片段位。
 * 帧率取第一个 <format frameDuration="1/25s">，取不到才退回 25 并标注。
 */
function parseFcpxml(text: string, opts: { fps?: number }): { timeline?: EditTimeline; error?: EditKitIssue; notes: string[] } {
  const notes: string[] = [];
  if (!/<fcpxml\b/i.test(text)) {
    return { error: { code: 'fcpxml_root_missing', hint: '不是 FCPXML：缺少 <fcpxml> 根元素' }, notes };
  }

  let fps = opts.fps && opts.fps > 0 ? opts.fps : 0;
  if (!fps) {
    const formatTag = /<format\b([^>]*)>/.exec(text);
    const frameDuration = formatTag ? xmlAttr(formatTag[1], 'frameDuration') : '';
    const seconds = frameDuration ? parseFcpSeconds(frameDuration) : null;
    if (seconds && seconds > 0) {
      fps = Number((1 / seconds).toFixed(3));
      notes.push(`帧率 ${fps} 来自 format frameDuration="${frameDuration}"`);
    }
  }
  if (!fps) {
    fps = 25;
    notes.push('FCPXML 没有 format frameDuration，帧率按 25 处理（可用 fps 参数覆盖）');
  }

  const sequenceTag = /<sequence\b([^>]*)>/.exec(text);
  if (!sequenceTag) return { error: { code: 'fcpxml_sequence_missing', hint: 'FCPXML 里没有 <sequence> 元素，读不到时间线' }, notes };
  const sequenceDuration = parseFcpSeconds(xmlAttr(sequenceTag[1], 'duration'));
  if (sequenceDuration === null) {
    return {
      error: {
        code: 'fcpxml_sequence_duration',
        hint: `第 ${lineOf(text, sequenceTag.index)} 行 <sequence> 的 duration 无法解析：${xmlAttr(sequenceTag[1], 'duration') || '（缺失）'}`,
      },
      notes,
    };
  }

  const tracks: EditTrack[] = [];
  const ensureTrack = (kind: 'video' | 'audio'): EditTrack => {
    const hit = tracks.find((track) => track.kind === kind);
    if (hit) return hit;
    const track: EditTrack = { index: tracks.length, name: kind === 'video' ? 'V' : 'A', kind, clips: [] };
    tracks.push(track);
    return track;
  };

  const clipRe = /<(asset-clip|clip|audio)\b([^>]*?)\/?>/g;
  let matched: RegExpExecArray | null;
  while ((matched = clipRe.exec(text))) {
    const tag = matched[1];
    const attrs = matched[2];
    const line = lineOf(text, matched.index);
    const durationSeconds = parseFcpSeconds(xmlAttr(attrs, 'duration'));
    if (durationSeconds === null) {
      return {
        error: {
          code: 'fcpxml_clip_duration',
          hint: `第 ${line} 行 <${tag} name="${xmlAttr(attrs, 'name') || '?'}"> 的 duration 无法解析：${xmlAttr(attrs, 'duration') || '（缺失）'}`,
        },
        notes,
      };
    }
    const offsetSeconds = parseFcpSeconds(xmlAttr(attrs, 'offset')) ?? 0;
    const startSeconds = parseFcpSeconds(xmlAttr(attrs, 'start')) ?? 0;
    const lane = Number(xmlAttr(attrs, 'lane'));
    const kind = tag === 'audio' || xmlAttr(attrs, 'audioRole') || (Number.isFinite(lane) && lane < 0) ? 'audio' : 'video';
    const duration = Math.max(1, Math.round(durationSeconds * fps));
    const startFrame = Math.round(offsetSeconds * fps);
    const inFrame = Math.round(startSeconds * fps);
    ensureTrack(kind).clips.push({
      name: xmlAttr(attrs, 'name') || xmlAttr(attrs, 'ref') || `${tag}-${line}`,
      in: framesToTimecode(inFrame, fps),
      out: framesToTimecode(inFrame + duration, fps),
      duration,
      startFrame,
      reel: xmlAttr(attrs, 'ref') || '',
    });
  }

  if (!tracks.length) {
    return { error: { code: 'fcpxml_clip_missing', hint: 'FCPXML 的 <sequence> 里没有 asset-clip/clip 片段' }, notes };
  }
  const durationFrames = Math.round(sequenceDuration * fps) || Math.max(...tracks.flatMap((track) => track.clips.map((clip) => clip.startFrame + clip.duration)));
  return { timeline: { fps, durationFrames, tracks }, notes };
}

/* ── 达芬奇 timeline 导出 JSON ── */

function framesFromLooseValue(value: unknown, fps: number): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (TC_RE.test(text)) return timecodeToFrames(text, fps);
    const num = Number(text);
    return Number.isFinite(num) ? Math.round(num) : null;
  }
  return null;
}

/**
 * JSON 语法错误定位
 * V8 的报错有两副面孔：有的带 "at position 39 (line 4 column 1)"，有的只给
 * "Unexpected token '}' ... is not valid JSON"（不含位置）。后者等于「解析失败但不知道在哪」，
 * 门禁要求的「坏文件给可定位错误」就落空了。这里补一遍括号配对扫描，把结构性错误的行号找回来。
 */
function locateJsonError(text: string): string {
  const body = String(text ?? '');
  const stack: { expect: string; open: string; line: number }[] = [];
  let line = 1;
  let quote = '';
  let escape = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '\n') line += 1;
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (char === '\\') escape = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"') {
      quote = char;
      continue;
    }
    if (char === '{') stack.push({ expect: '}', open: '{', line });
    else if (char === '[') stack.push({ expect: ']', open: '[', line });
    else if (char === '}' || char === ']') {
      const top = stack.pop();
      if (!top || top.expect !== char) {
        return `第 ${line} 行附近多出 '${char}'${top ? `（与第 ${top.line} 行的 '${top.open}' 不匹配）` : ''}`;
      }
    }
  }
  if (stack.length) {
    const top = stack[stack.length - 1];
    return `第 ${top.line} 行附近的 '${top.open}' 没有闭合`;
  }
  if (quote) return `第 ${line} 行附近的字符串没有闭合`;
  return '';
}

/** 达芬奇导出 JSON：结构比 EDL 宽松，字段名有两套（start/end 与 startFrame/endFrame），都要认 */
function parseDavinciJson(text: string): { timeline?: EditTimeline; error?: EditKitIssue; notes: string[] } {
  const notes: string[] = [];
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const message = (err as Error).message;
    const position = Number(/position\s+(\d+)/i.exec(message)?.[1] ?? -1);
    const located = position >= 0 ? `第 ${lineOf(text, position)} 行附近` : locateJsonError(text);
    const where = located ? `${located}：` : '';
    return { error: { code: 'json_invalid', hint: `达芬奇 timeline JSON 解析失败，${where}${message}` }, notes };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: { code: 'json_shape', hint: '达芬奇 timeline JSON 顶层应为对象' }, notes };
  }
  const timelineNode = parsed.timeline && typeof parsed.timeline === 'object' ? parsed.timeline : parsed;
  const fps = normalizeFps(parsed.frameRate ?? parsed.frame_rate ?? parsed.fps ?? timelineNode.frameRate ?? timelineNode.frame_rate);
  if (!fps) {
    return {
      error: {
        code: 'json_fps_missing',
        hint: `字段 frameRate 缺失或无法解析：${JSON.stringify(parsed.frameRate ?? timelineNode.frameRate ?? null)}`,
      },
      notes,
    };
  }
  const rawTracks = Array.isArray(timelineNode.tracks) ? timelineNode.tracks : Array.isArray(parsed.tracks) ? parsed.tracks : [];
  if (!rawTracks.length) return { error: { code: 'json_tracks_missing', hint: '字段 tracks 缺失或为空：没有轨道可读' }, notes };

  const tracks: EditTrack[] = [];
  for (let index = 0; index < rawTracks.length; index += 1) {
    const raw = rawTracks[index] ?? {};
    const rawClips = Array.isArray(raw.clips) ? raw.clips : Array.isArray(raw.items) ? raw.items : [];
    const nameText = String(raw.name ?? raw.trackName ?? raw.id ?? `track${index + 1}`);
    const kindText = String(raw.type ?? raw.trackType ?? raw.kind ?? '').toLowerCase();
    const kind: 'video' | 'audio' | 'subtitle' = /audio|sound/i.test(kindText) || /^A\d*$/i.test(nameText)
      ? 'audio'
      : /subtitle|caption/i.test(kindText) || /^S\d*$/i.test(nameText)
        ? 'subtitle'
        : 'video';
    const clips: EditClip[] = [];
    for (let clipIndex = 0; clipIndex < rawClips.length; clipIndex += 1) {
      const clip = rawClips[clipIndex] ?? {};
      const startFrame = framesFromLooseValue(clip.start ?? clip.startFrame ?? clip.recordIn ?? clip.recordStart, fps);
      const endFrame = framesFromLooseValue(clip.end ?? clip.endFrame ?? clip.recordOut ?? clip.recordEnd, fps);
      if (startFrame === null || endFrame === null) {
        return {
          error: {
            code: 'json_clip_range',
            hint: `tracks[${index}].clips[${clipIndex}] 的 start/end 无法解析：${JSON.stringify({ start: clip.start, end: clip.end })}`,
          },
          notes,
        };
      }
      const duration = endFrame - startFrame;
      if (duration <= 0) {
        return {
          error: { code: 'json_clip_range', hint: `tracks[${index}].clips[${clipIndex}] 时长非正：start=${startFrame} end=${endFrame}` },
          notes,
        };
      }
      const inFrame = framesFromLooseValue(clip.sourceIn ?? clip.in ?? clip.mediaStart, fps) ?? 0;
      clips.push({
        name: String(clip.name ?? clip.clipName ?? clip.sourceName ?? clip.file ?? `clip${clipIndex + 1}`),
        in: framesToTimecode(inFrame, fps),
        out: framesToTimecode(inFrame + duration, fps),
        duration,
        startFrame,
        reel: String(clip.reel ?? clip.sourceReel ?? clip.file ?? ''),
      });
    }
    tracks.push({ index: tracks.length, name: nameText, kind, clips });
  }

  let durationFrames = 0;
  for (const track of tracks) {
    for (const clip of track.clips) durationFrames = Math.max(durationFrames, clip.startFrame + clip.duration);
  }
  const declared = framesFromLooseValue(timelineNode.duration ?? parsed.duration ?? parsed.durationFrames, fps);
  if (declared && declared > 0) durationFrames = declared;
  if (!durationFrames) return { error: { code: 'json_empty', hint: 'JSON 里没有任何带 start/end 的片段' }, notes };
  return { timeline: { fps, durationFrames, tracks }, notes };
}

/* ── SRT ── */

const SRT_TC_RE = /(\d{1,2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2},\d{3})/;

/**
 * SRT 解析：每条字幕当一个 clip，挂到「字幕轨」上。
 * 字幕文件不带帧率，默认按 25 折算帧号（字幕对帧号不敏感，时间码本身完整保留）。
 */
function parseSrt(text: string, opts: { fps?: number }): { timeline?: EditTimeline; error?: EditKitIssue; notes: string[] } {
  const notes: string[] = [];
  const fps = opts.fps && opts.fps > 0 ? opts.fps : 25;
  if (!opts.fps) notes.push('SRT 不含帧率，帧号按 25 折算');
  const blocks = text.replace(/\r\n/g, '\n').split(/\n{2,}/);
  const clips: EditClip[] = [];
  for (const block of blocks) {
    const body = block.trim();
    if (!body) continue;
    const match = SRT_TC_RE.exec(body);
    if (!match) continue;
    const inFrames = timecodeToFrames(match[1], fps);
    const outFrames = timecodeToFrames(match[2], fps);
    if (inFrames === null || outFrames === null || outFrames <= inFrames) {
      return {
        error: { code: 'srt_bad_timecode', hint: `SRT 第 ${lineOf(text, text.indexOf(body))} 行时间码不合法或时长为零：${match[1]} --> ${match[2]}` },
        notes,
      };
    }
    const caption = body.split('\n').filter((line) => !SRT_TC_RE.test(line) && !/^\d+$/.test(line.trim())).join(' ').trim();
    clips.push({
      name: caption.slice(0, 40) || `cue-${clips.length + 1}`,
      in: match[1],
      out: match[2],
      duration: outFrames - inFrames,
      startFrame: inFrames,
      reel: `SUB${clips.length + 1}`,
    });
  }
  if (!clips.length) return { error: { code: 'srt_empty', hint: 'SRT 里没有找到 00:00:00,000 --> 00:00:00,000 形式的时间码' }, notes };
  const durationFrames = Math.max(...clips.map((clip) => clip.startFrame + clip.duration));
  return { timeline: { fps, durationFrames, tracks: [{ index: 0, name: '字幕', kind: 'subtitle', clips }] }, notes };
}

/* ── 格式判定 ── */

/** 扩展名优先、内容兜底：剪辑软件导出的文件扩展名经常写错（.txt/.xml） */
export function detectFormat(file: string, text: string): EditFormat | null {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.edl') return 'edl';
  if (ext === '.srt' || ext === '.sbv') return 'srt';
  if (ext === '.fcpxml') return 'fcpxml';
  if (ext === '.json') return 'davinci';
  if (ext === '.xml') return /<fcpxml\b/i.test(text) ? 'fcpxml' : null;
  const head = text.slice(0, 4000);
  if (/<fcpxml\b/i.test(head)) return 'fcpxml';
  if (/^TITLE:|^FCM:/im.test(head) || /^\d{1,6}\s+\S+\s+\S+\s+\S+\s+\d{2}:\d{2}:\d{2}[:;]\d{2}/m.test(head)) return 'edl';
  if (SRT_TC_RE.test(head)) return 'srt';
  if (/^\s*[{[]/.test(head)) return 'davinci';
  return null;
}

/** 解析任意支持的时间线文件：格式判定 + 分派 + 统一结构 */
export function parseTimelineFile(
  file: string,
  text: string,
  opts: { fps?: number; loose?: boolean } = {},
): { format?: EditFormat; timeline?: EditTimeline; error?: EditKitIssue; notes: string[] } {
  const format = detectFormat(file, text);
  if (!format) {
    return {
      error: {
        code: 'unsupported_format',
        hint: `不认识的工程文件：${path.basename(file)}；支持 EDL(CMX3600) / FCPXML / 达芬奇 timeline JSON / SRT`,
      },
      notes: [],
    };
  }
  const parsed = format === 'edl'
    ? parseEdl(text, opts)
    : format === 'fcpxml'
      ? parseFcpxml(text, opts)
      : format === 'srt'
        ? parseSrt(text, opts)
        : parseDavinciJson(text);
  return { format, ...parsed };
}

/* ── 算子：读时间线 ── */

/**
 * 原生解析不认识的字段：宁可如实列出来，也不要让模型以为「全都读到了」。
 * 只统计能在文本里稳定识别的（转场/备注/变速/特效/标记），不做语义猜测。
 */
function nativeUnreadable(format: EditFormat, text: string): OtioUnreadable[] {
  const out: OtioUnreadable[] = [];
  if (format === 'edl') {
    // CMX3600 的叠化事件形如 `003  AX  V  D  025  00:00:...`：事件码 D 是第 4 列，后面跟转场帧数
    const transitions = (text.match(/^\d{3,6}\s+\S+\s+\S+\s+D\s+\d+\s/gm) || []).length;
    if (transitions) out.push({ field: 'transitions', count: transitions, reason: 'EDL 的 D（叠化）事件未纳入统一模型' });
    const comments = (text.match(/^\*\s+/gm) || []).length;
    if (comments) out.push({ field: 'comments', count: comments, reason: 'EDL 备注行（* 开头）未纳入统一模型' });
    const motion = (text.match(/\bM2\s+/g) || []).length;
    if (motion) out.push({ field: 'motion', count: motion, reason: '变速（M2 运动内存）未纳入统一模型' });
  }
  if (format === 'fcpxml') {
    const effects = (text.match(/<effect\b/gi) || []).length;
    if (effects) out.push({ field: 'effects', count: effects, reason: 'FCPXML effect 节点未纳入统一模型' });
    const transitions = (text.match(/<transition\b/gi) || []).length;
    if (transitions) out.push({ field: 'transitions', count: transitions, reason: 'FCPXML transition 节点未纳入统一模型' });
    const markers = (text.match(/<marker\b/gi) || []).length;
    if (markers) out.push({ field: 'markers', count: markers, reason: 'FCPXML marker 未纳入统一模型' });
  }
  return out;
}

/**
 * 读时间线：OTIO 优先，原生解析兜底。
 *
 * OTIO 能读的是 EDL / FCPXML / .otio（行业标准格式）；达芬奇 JSON 与 SRT 仍走原生解析
 * （OTIO 对这两类没有稳定适配器，硬塞进去只会多做一次格式转换）。
 *
 * 帧率绝不猜：EDL 与 OTIO 都可能读不到帧率，这时返回 fps_required 让调用方显式给，
 * 因为按 25 折算 23.976 的素材，出来的每一帧时间码都是错的。
 */
async function opReadTimeline(root: string, payload: Record<string, unknown>, variant: string): Promise<EditKitResult> {
  const input = inputFile(root, payload.file, '时间线');
  if (!input.abs) return fail(input.error!.code, input.error!.hint);
  const read = readTextFile(input.abs);
  if (read.text === undefined) return fail(read.error!.code, read.error!.hint);
  const fpsOverride = Number(payload.fps) > 0 ? Number(payload.fps) : undefined;
  const ext = path.extname(input.abs).toLowerCase();
  const warnings: string[] = [];

  const xmlIsFcpxml = ext === '.xml' && /<fcpxml\b/i.test(read.text);
  const suffixExt = xmlIsFcpxml ? '.fcpxml' : ext;
  // 注意：OTIO 核心包只带 .otio 适配器，EDL/FCPXML 要装插件包（实测 0.18.1 上 True）。
  // 所以"能 import"不等于"能读这个格式"，这里按实际支持的扩展名判断，缺适配器就回落原生并在 notes 里说明。
  const status = await detectOtio();
  // EDL 且没显式给 fps 时不走 OTIO：OTIO 的 CMX3600 适配器会把无帧率 EDL 一律按 24fps 算，
  // 实测同一份 25fps EDL 在两条链路上得到 192 帧 vs 200 帧——这正是"自猜"。
  // 这种情况交给原生解析（它能从 FCM 头读到真实帧率），读不到就报 fps_required。
  const edlNeedsFps = suffixExt === '.edl' && !fpsOverride;
  // FCPXML 不走 OTIO：实测 OTIO 的 FCPXML 适配器会把没有素材引用的 generator/title 片段丢掉
  // （同一份工程：内置解析 2 个片段 → OTIO 1 个），这属于"静默少读"，比多写一套适配更危险。
  const isFcpxml = suffixExt === '.fcpxml';
  const otioEligible = otioCanRead(status, suffixExt) && !edlNeedsFps && !isFcpxml;
  if (!otioEligible) {
    if (isFcpxml) {
      warnings.push('OTIO 未参与解析：FCPXML 用内置解析（OTIO 会丢掉无素材引用的 generator/title 片段）');
    } else if (edlNeedsFps && otioCanRead(status, suffixExt)) {
      warnings.push('OTIO 未参与解析：EDL 没有显式给 fps，改用原生解析（OTIO 会把无帧率 EDL 当 24fps）');
    } else if (status.ok) {
      warnings.push(
        `OTIO 未参与解析：已装 ${status.version || 'OpenTimelineIO'}，但不支持 .${suffixExt.replace('.', '') || '未知'}（EDL/FCPXML 需另装 otio-cmx3600-adapter / otio-fcpx-xml-adapter）`,
      );
    } else {
      warnings.push(`OTIO 未参与解析：${status.reason}`);
    }
  }
  if (suffixExt === '.otio' && !otioEligible) {
    return fail('otio_missing', status.ok ? `OTIO 无法读取 .otio：${status.reason}` : status.reason);
  }

  if (otioEligible) {
    const otio = await readWithOtio(input.abs, { fps: fpsOverride });
    if (otio.ok && otio.timeline) {
      const timeline = otio.timeline;
      if (!(timeline.fps > 0)) {
        if (variant === 'loose') {
          warnings.push('工程文件里没有帧率信息');
        } else {
          return fail('fps_required', '这个工程文件里没有帧率信息，请显式传 fps（例如 25 / 23.976）——按默认值折算会让时间码全错');
        }
      }
      const fps = timeline.fps > 0 ? timeline.fps : fpsOverride || 0;
      const clipCount = timeline.tracks.reduce((sum, track) => sum + track.clips.length, 0);
      // 交付 .otio：只有明确要求时才写，读操作不该偷偷在项目里生成文件
      let otioFile: string | null = null;
      if (payload.exportOtio === true) {
        const outDir = path.join(root, 'exports');
        const target = path.join(outDir, `${path.basename(input.abs, ext)}.otio`);
        const written = await writeOtioFile(input.abs, target);
        if (written.ok) otioFile = relPath(root, target);
        else warnings.push(`.otio 未产出：${written.error?.hint || '写出失败'}`);
      }
      return {
        ok: true,
        data: {
          op: 'read_timeline',
          variant: variant === 'loose' ? 'loose' : 'default',
          engine: 'otio',
          file: relPath(root, input.abs),
          format: ext === '.otio' ? 'otio' : ext.replace('.', '') || 'otio',
          fps,
          durationFrames: timeline.durationFrames,
          durationSeconds: fps > 0 ? Number((timeline.durationFrames / fps).toFixed(3)) : null,
          trackCount: timeline.tracks.length,
          clipCount,
          tracks: timeline.tracks,
          unreadable: timeline.unreadable,
          otioVersion: timeline.otioVersion,
          ...(otioFile ? { otioFile } : {}),
          notes: warnings,
        },
      };
    }
    // OTIO 读不了：.otio 只能靠它，其余格式回落原生解析
    warnings.push(`OTIO 未参与解析：${otio.error?.hint || '未知原因'}`);
    if (ext === '.otio') return fail(otio.error?.code || 'otio_failed', otio.error?.hint || '.otio 文件需要 OpenTimelineIO 才能读取');
  }

  const parsed = parseTimelineFile(input.abs, read.text, { fps: fpsOverride, loose: variant === 'loose' });
  const notes = [...parsed.notes, ...warnings];
  if (parsed.error) {
    if (variant !== 'loose') return fail(parsed.error.code, parsed.error.hint);
    // loose 档：解析不出来不算失败，但必须如实说「一条都没读到」，不能编造片段
    return {
      ok: true,
      data: {
        op: 'read_timeline',
        variant: 'loose',
        engine: 'native',
        file: relPath(root, input.abs),
        format: parsed.format ?? null,
        fps: fpsOverride ?? 0,
        durationFrames: 0,
        tracks: [],
        unreadable: [],
        notes: [...notes, `宽松解析仍失败：${parsed.error.hint}`],
      },
    };
  }
  // EDL 帧率必须显式给：全崽在 2027-01-02 问询里明确要求「绝不自猜」。
  // 但 FCM 头或注释里已声明帧率的 EDL 不算自猜，那种情况解析器能读到真实值，不拦。
  const edlDeclaresRate = /^FCM:/im.test(read.text) || /\b\d{2}(?:\.\d+)?\s*fps\b/i.test(read.text);
  if (parsed.format === 'edl' && !fpsOverride && !edlDeclaresRate && variant !== 'loose') {
    return fail('fps_required', '这条 EDL 没有声明帧率（无 FCM 头），请显式传 fps（例如 25 / 23.976）——按默认值折算会让时间码全错');
  }
  const timeline = parsed.timeline!;
  const clipCount = timeline.tracks.reduce((sum, track) => sum + track.clips.length, 0);
  return {
    ok: true,
    data: {
      op: 'read_timeline',
      variant: variant === 'loose' ? 'loose' : 'default',
      engine: 'native',
      file: relPath(root, input.abs),
      format: parsed.format,
      fps: timeline.fps,
      durationFrames: timeline.durationFrames,
      durationSeconds: Number((timeline.durationFrames / timeline.fps).toFixed(3)),
      trackCount: timeline.tracks.length,
      clipCount,
      tracks: timeline.tracks,
      unreadable: nativeUnreadable(parsed.format as EditFormat, read.text),
      notes,
    },
  };
}

/* ── 算子：回写交付口 ── */

function hashFile(abs: string): Promise<{ bytes: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const stream = fs.createReadStream(abs);
    stream.on('data', (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ bytes, sha256: hash.digest('hex') }));
  });
}

/**
 * 流式复制并校验：母版动辄几百 MB，不能整块读进内存；
 * 复制完再把目标文件重新算一遍 sha256，和源对比——这才是「校验通过」，不是复制返回 0 就算成功。
 */
async function copyStreamVerified(src: string, dest: string): Promise<{ bytes: number; sha256: string }> {
  const source = await hashFile(src);
  await new Promise<void>((resolve, reject) => {
    const reader = fs.createReadStream(src);
    const writer = fs.createWriteStream(dest);
    reader.on('error', reject);
    writer.on('error', reject);
    writer.on('finish', () => resolve());
    reader.pipe(writer);
  });
  const copy = await hashFile(dest);
  if (copy.sha256 !== source.sha256 || copy.bytes !== source.bytes) {
    throw new Error(`复制后校验不一致（${path.basename(src)}：${source.bytes}B/${source.sha256.slice(0, 12)} ≠ ${copy.bytes}B/${copy.sha256.slice(0, 12)}）`);
  }
  return copy;
}

/** 重名不覆盖：已有同名交付物就加 -2 / -3 后缀（用户可能一次交付多个版本，旧件必须留着） */
function uniqueTarget(dir: string, name: string): string {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let candidate = path.join(dir, name);
  let seq = 1;
  while (fs.existsSync(candidate)) {
    seq += 1;
    candidate = path.join(dir, `${base}-${seq}${ext}`);
  }
  return candidate;
}

function extractFrame(src: string, at: number, target: string): { ok: boolean; hint?: string } {
  if (!hasFfmpeg()) return { ok: false, hint: '未检测到 ffmpeg，无法从视频里取封面帧（可改传一张 jpg 图片作封面）' };
  const args = at > 0
    ? ['-y', '-ss', at.toFixed(3), '-i', src, '-frames:v', '1', '-q:v', '2', target]
    : ['-y', '-i', src, '-frames:v', '1', '-q:v', '2', target];
  const res = spawnSync('ffmpeg', args, { windowsHide: true, timeout: 60_000, encoding: 'utf8' });
  if (res.status !== 0 || !fs.existsSync(target)) {
    const tail = String(res.stderr || '').trim().split('\n').slice(-1)[0] || '无输出';
    return { ok: false, hint: `取封面帧失败：${tail}` };
  }
  return { ok: true };
}

interface DeliveryFile {
  name: string;
  size: number;
  sha256: string;
}

/**
 * 交付口
 * default：四个产物全给，缺一个就算失败（交给 fallbacks 降级到 partial）
 * partial：缺件记进 missing 并照常返回清单——真实交付里「少个封面」比「整单失败」有用得多
 */
async function opWriteDelivery(root: string, payload: Record<string, unknown>, variant: string): Promise<EditKitResult> {
  const subdir = typeof payload.subdir === 'string' && payload.subdir.trim() ? payload.subdir.trim() : EXPORT_DIR;
  const outDir = resolveInside(root, subdir);
  if (!outDir) return fail('outside_project', `交付目录必须在项目目录内：${subdir}`);
  if (outDir === path.resolve(root)) return fail('bad_delivery_dir', '交付目录不能是项目根目录，请放进 exports/ 或某个子目录');

  const wantsMaster = typeof payload.master === 'string' && payload.master.trim() !== '';
  const wantsSubtitles = typeof payload.subtitles === 'string' && payload.subtitles.trim() !== '';
  const wantsCover = typeof payload.cover === 'string' && payload.cover.trim() !== '';
  const wantsTimeline = typeof payload.timeline === 'string' && payload.timeline.trim() !== '';
  if (!wantsMaster && !wantsSubtitles && !wantsCover && !wantsTimeline) {
    return fail('nothing_to_deliver', '至少指定一个交付物：master / subtitles / cover / timeline');
  }

  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (err) {
    return fail('mkdir_failed', `无法创建交付目录 ${subdir}：${(err as Error).message}`);
  }

  const files: DeliveryFile[] = [];
  const missing: { name: string; reason: string }[] = [];
  const sources: Record<string, string> = {};
  const tmpDir = path.join(outDir, '.tmp');
  const stamp = `${Date.now()}-${process.pid}`;

  const record = async (target: string, extra?: { from?: string }): Promise<void> => {
    const info = await hashFile(target);
    files.push({ name: path.basename(target), size: info.bytes, sha256: info.sha256 });
    if (extra?.from) sources[path.basename(target)] = extra.from;
  };

  // 1) 母版：流式复制 + sha256 校验
  if (wantsMaster) {
    const src = inputFile(root, payload.master, '母版');
    if (!src.abs) missing.push({ name: 'master', reason: src.error!.hint });
    else {
      const target = uniqueTarget(outDir, safeName(payload.masterName, path.basename(src.abs)));
      try {
        await copyStreamVerified(src.abs, target);
        await record(target, { from: relPath(root, src.abs) });
      } catch (err) {
        fs.rmSync(target, { force: true });
        missing.push({ name: path.basename(target), reason: (err as Error).message });
      }
    }
  }

  // 2) 字幕：media_make_srt 的产物直接改名成固定交付名（管线里下游按名字找文件）
  if (wantsSubtitles) {
    const src = inputFile(root, payload.subtitles, '字幕');
    if (!src.abs) missing.push({ name: 'subtitles.srt', reason: src.error!.hint });
    else if (!/\.srt$/i.test(src.abs)) missing.push({ name: 'subtitles.srt', reason: `字幕只接受 .srt：${path.basename(src.abs)}` });
    else {
      const target = uniqueTarget(outDir, 'subtitles.srt');
      try {
        await copyStreamVerified(src.abs, target);
        await record(target, { from: relPath(root, src.abs) });
      } catch (err) {
        fs.rmSync(target, { force: true });
        missing.push({ name: 'subtitles.srt', reason: (err as Error).message });
      }
    }
  }

  // 3) 封面：视频按时间点取帧；图片是 jpg 就直接复制，其它格式用 ffmpeg 转一张
  if (wantsCover) {
    const src = inputFile(root, payload.cover, '封面来源');
    if (!src.abs) missing.push({ name: 'cover.jpg', reason: src.error!.hint });
    else {
      const isJpeg = /\.jpe?g$/i.test(src.abs);
      const target = uniqueTarget(outDir, 'cover.jpg');
      try {
        if (isJpeg && Number(payload.coverAt) <= 0) {
          await copyStreamVerified(src.abs, target);
        } else {
          fs.mkdirSync(tmpDir, { recursive: true });
          const tmp = path.join(tmpDir, `cover-${stamp}.jpg`);
          const made = extractFrame(src.abs, Number(payload.coverAt) || 0, tmp);
          if (!made.ok) {
            missing.push({ name: 'cover.jpg', reason: made.hint || '取封面失败' });
          } else {
            await copyStreamVerified(tmp, target);
            fs.rmSync(tmp, { force: true });
          }
        }
        if (fs.existsSync(target)) await record(target, { from: relPath(root, src.abs) });
      } catch (err) {
        fs.rmSync(target, { force: true });
        missing.push({ name: 'cover.jpg', reason: (err as Error).message });
      }
    }
  }

  // 4) 时间线：解析成统一结构再原样落盘，剪辑软件/下游脚本都能直接吃
  if (wantsTimeline) {
    const src = inputFile(root, payload.timeline, '时间线');
    if (!src.abs) missing.push({ name: 'timeline.json', reason: src.error!.hint });
    else {
      const read = readTextFile(src.abs);
      const parsed = read.text === undefined
        ? { error: read.error, notes: [] as string[] }
        : parseTimelineFile(src.abs, read.text, { fps: Number(payload.fps) > 0 ? Number(payload.fps) : undefined });
      if (!parsed.timeline) {
        missing.push({ name: 'timeline.json', reason: parsed.error?.hint || '时间线解析失败' });
      } else {
        const target = uniqueTarget(outDir, 'timeline.json');
        const body = JSON.stringify({
          format: parsed.format ?? null,
          fps: parsed.timeline.fps,
          durationFrames: parsed.timeline.durationFrames,
          durationSeconds: Number((parsed.timeline.durationFrames / parsed.timeline.fps).toFixed(3)),
          tracks: parsed.timeline.tracks,
          source: relPath(root, src.abs),
          generatedAt: new Date().toISOString(),
        }, null, 2);
        const tmp = `${target}.tmp-${stamp}`;
        fs.writeFileSync(tmp, body, 'utf8');
        fs.renameSync(tmp, target);
        await record(target, { from: relPath(root, src.abs) });
      }
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });

  if (!files.length) {
    const reason = missing.map((item) => `${item.name}：${item.reason}`).join('；') || '没有任何产物';
    return fail('delivery_failed', `交付没有产出任何文件（${reason}）`);
  }
  if (variant !== 'partial' && missing.length) {
    return fail('delivery_incomplete', `交付缺件：${missing.map((item) => `${item.name}（${item.reason}）`).join('；')}`);
  }

  // 清单落在 exports/ 根：它记的是「这个项目交付过什么」，与本次子目录无关
  const ledgerDir = resolveInside(root, EXPORT_DIR) ?? outDir;
  fs.mkdirSync(ledgerDir, { recursive: true });
  const manifestFile = path.join(ledgerDir, MANIFEST_NAME);
  let deliveries: Record<string, unknown>[] = [];
  if (fs.existsSync(manifestFile)) {
    try {
      const previous = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (Array.isArray(previous?.deliveries)) deliveries = previous.deliveries as Record<string, unknown>[];
    } catch {
      // 清单坏了不影响本次交付：重置成新的，旧内容本来也只是对账用的
      deliveries = [];
    }
  }
  const entry = {
    at: new Date().toISOString(),
    dir: relPath(root, outDir),
    sources,
    files,
    missing,
  };
  deliveries.push(entry);
  const trimmed = deliveries.slice(-MANIFEST_KEEP);
  const tmpManifest = `${manifestFile}.tmp-${stamp}`;
  fs.writeFileSync(tmpManifest, `${JSON.stringify({ updatedAt: entry.at, deliveries: trimmed }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpManifest, manifestFile);

  return {
    ok: true,
    data: {
      op: 'write_delivery',
      variant: variant === 'partial' ? 'partial' : 'default',
      dir: outDir.replace(/\\/g, '/'),
      relDir: relPath(root, outDir),
      manifest: relPath(root, manifestFile),
      files,
      missing,
      totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    },
  };
}

/* ── 统一入口 ── */

const OPS = new Set(['read_timeline', 'write_delivery']);

/** 主进程统一入口：payload = { op, root, variant?, ...参数 }；工具层与 IPC 走同一条实现 */
export async function runEditKit(payload: Record<string, unknown>): Promise<EditKitResult> {
  const op = String(payload?.op ?? '').trim();
  if (!OPS.has(op)) return fail('unknown_op', `不支持的操作 ${op || '(空)'}；可用：${[...OPS].join('、')}`);
  if (typeof payload?.root !== 'string' || !payload.root.trim()) return fail('missing_root', '缺少项目根目录（root）');
  const root = path.resolve(String(payload.root));
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return fail('bad_root', `项目目录不存在：${root}`);
  const variant = String(payload?.variant ?? 'default');
  try {
    return op === 'read_timeline'
      ? await opReadTimeline(root, payload, variant)
      : await opWriteDelivery(root, payload, variant);
  } catch (err) {
    return fail('exception', `${op} 执行异常：${(err as Error).message}`);
  }
}
