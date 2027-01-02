/**
 * 进程内音视频处理（主进程侧）
 *
 * 为什么单独一个文件：这些算子都要真的跑 ffmpeg / ffprobe，落在主进程里
 * 才能共用同一个 spawn 队列、超时和日志收口；工具层（src/tools/media.ts）只通过 IPC 桥调进来，
 * 不在渲染层或模型侧拼命令——否则一条路径拼错就是「整段处理失败，且不知道为什么」。
 *
 * 三条硬约束（与项目其它媒体算子一致）：
 * 1. 输入文件必须在项目目录内，输出目录也只能在项目目录内（默认 exports/）
 * 2. 不新增 npm 依赖，ffmpeg/ffprobe 走系统 PATH，缺失时回一条可读错误
 * 3. 每个算子返回结构化 JSON：产物路径 + 字节数 + ffprobe 校验结果，工具层直接回灌给模型
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// 语音识别引擎选择（faster-whisper 优先 / whisper.cpp 兜底）统一在 asrKit，避免两套定位逻辑各写一遍
import { configureAsr, transcribe } from './asrKit.js';

export interface MediaKitIssue {
  code: string;
  hint: string;
}

export interface MediaKitResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: MediaKitIssue;
}

export interface MediaInfo {
  file: string;
  seconds: number;
  bytes: number;
  bitRate: number;
  formatName: string;
  video: { codec: string; width: number; height: number; fps: number; pixFmt: string; bitRate: number } | null;
  audio: { codec: string; sampleRate: number; channels: number; bitRate: number } | null;
}

const FFMPEG_MISSING = '未检测到 ffmpeg/ffprobe，请先安装并加入系统 PATH 后再试';
const EXPORT_DIR = 'exports';

/* ── 基础工具 ── */

let ffmpegReady: boolean | null = null;

/** 系统 ffmpeg 是否可用：结果缓存，避免每帧抽图都 spawn 一次 -version */
export function hasFfmpeg(): boolean {
  if (ffmpegReady !== null) return ffmpegReady;
  try {
    ffmpegReady = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
  } catch {
    ffmpegReady = false;
  }
  return ffmpegReady;
}

interface ProcResult {
  ok: boolean;
  logs: string[];
  timedOut: boolean;
}

/** 跑子进程并收日志；超时就 kill，避免卡死的 ffmpeg 把整轮对话挂住 */
function runProc(bin: string, args: string[], timeoutMs: number): Promise<ProcResult> {
  return new Promise((resolve) => {
    const logs: string[] = [];
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true });
    } catch (err) {
      resolve({ ok: false, logs: [`启动 ${bin} 失败：${(err as Error).message}`], timedOut: false });
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* 已经退出就不用再杀 */
      }
    }, Math.max(1000, timeoutMs));
    timer.unref?.();
    const push = (chunk: Buffer): void => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) logs.push(line.trim());
      }
    };
    child.stdout?.on('data', push);
    child.stderr?.on('data', push);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, logs: [...logs, `启动 ${bin} 失败：${err.message}`], timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, logs, timedOut });
    });
  });
}

function tail(logs: string[], max = 400): string {
  const text = logs.filter(Boolean).join(' | ');
  if (!text) return '无输出';
  return text.length > max ? `…${text.slice(-max)}` : text;
}

function fail(code: string, hint: string): MediaKitResult {
  return { ok: false, error: { code, hint } };
}

function bad(code: string, hint: string, logs: string[]): MediaKitResult {
  return { ok: false, error: { code, hint: `${hint}｜ffmpeg 末行：${tail(logs)}` } };
}

/** 路径收口：目标必须落在项目目录内（Windows 盘符大小写不固定，统一交给 path.relative 判） */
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
function inputFile(root: string, value: unknown): { abs?: string; error?: MediaKitIssue } {
  if (typeof value !== 'string' || !value.trim()) {
    return { error: { code: 'missing_file', hint: '缺少输入文件路径（file）' } };
  }
  const abs = resolveInside(root, value.trim());
  if (!abs) return { error: { code: 'outside_project', hint: `输入文件必须位于项目目录内：${value}` } };
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return { error: { code: 'file_missing', hint: `文件不存在：${value}` } };
  }
  return { abs };
}

/** 输出目录：默认 exports/，指定时也必须在项目内；顺手建好目录 */
function outputDir(root: string, value: unknown): { dir?: string; error?: MediaKitIssue } {
  const rel = typeof value === 'string' && value.trim() ? value.trim() : EXPORT_DIR;
  const abs = resolveInside(root, rel);
  if (!abs) return { error: { code: 'outside_project', hint: `输出目录必须在项目目录内：${rel}` } };
  try {
    fs.mkdirSync(abs, { recursive: true });
  } catch (err) {
    return { error: { code: 'mkdir_failed', hint: `无法创建输出目录 ${rel}：${(err as Error).message}` } };
  }
  return { dir: abs };
}

function safeName(value: unknown, fallback: string): string {
  const text = String(value ?? '').trim();
  if (!text) return fallback;
  const cleaned = text.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '-').slice(0, 60);
  return cleaned || fallback;
}

function fileEntry(root: string, abs: string): Record<string, unknown> {
  let bytes = 0;
  try {
    bytes = fs.statSync(abs).size;
  } catch {
    bytes = 0;
  }
  return { path: abs.replace(/\\/g, '/'), rel: relPath(root, abs), bytes };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/* ── ffprobe ── */

function probeJson(file: string): Record<string, any> | null {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { encoding: 'utf8', timeout: 30000, windowsHide: true },
    );
    return JSON.parse(out) as Record<string, any>;
  } catch {
    return null;
  }
}

function parseFps(value: string): number {
  const [num, den] = String(value || '0/1').split('/').map((item) => Number(item));
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
  return Number((num / den).toFixed(3));
}

/** 读媒体信息：时长/分辨率/帧率/码率/音轨/采样率，读不到返回 null（由调用方给可读错误） */
export function probeMedia(file: string): MediaInfo | null {
  const json = probeJson(file);
  if (!json) return null;
  const streams = Array.isArray(json.streams) ? (json.streams as Record<string, any>[]) : [];
  const video = streams.find((item) => item.codec_type === 'video');
  const audio = streams.find((item) => item.codec_type === 'audio');
  const format = (json.format ?? {}) as Record<string, any>;
  const seconds = Number(format.duration);
  return {
    file: file.replace(/\\/g, '/'),
    seconds: Number.isFinite(seconds) ? Number(seconds.toFixed(3)) : 0,
    bytes: Number(format.size) || 0,
    bitRate: Number(format.bit_rate) || 0,
    formatName: String(format.format_name ?? ''),
    video: video
      ? {
          codec: String(video.codec_name ?? ''),
          width: Number(video.width) || 0,
          height: Number(video.height) || 0,
          fps: parseFps(String(video.r_frame_rate ?? '')),
          pixFmt: String(video.pix_fmt ?? ''),
          bitRate: Number(video.bit_rate) || 0,
        }
      : null,
    audio: audio
      ? {
          codec: String(audio.codec_name ?? ''),
          sampleRate: Number(audio.sample_rate) || 0,
          channels: Number(audio.channels) || 0,
          bitRate: Number(audio.bit_rate) || 0,
        }
      : null,
  };
}

/* ── 各算子 ── */

async function opProbe(root: string, payload: Record<string, unknown>): Promise<MediaKitResult> {
  const input = inputFile(root, payload.file);
  if (!input.abs) return fail(input.error!.code, input.error!.hint);
  const info = probeMedia(input.abs);
  if (!info) return fail('probe_failed', 'ffprobe 读不出媒体信息：文件可能损坏或不是音视频');
  return { ok: true, data: { op: 'probe', variant: 'default', inputs: [fileEntry(root, input.abs)], probe: info } };
}

/**
 * 抽帧
 * default：按时间点（timings）或等间隔取中点逐帧抽，时间可控、每帧都有准确时间戳
 * lite：一次 ffmpeg 走 fps 滤镜批量出图（更快，但时间戳是等分推算）
 */
async function opExtractFrames(root: string, payload: Record<string, unknown>, variant: string): Promise<MediaKitResult> {
  const input = inputFile(root, payload.file);
  if (!input.abs) return fail(input.error!.code, input.error!.hint);
  const out = outputDir(root, payload.outDir);
  if (!out.dir) return fail(out.error!.code, out.error!.hint);
  const info = probeMedia(input.abs);
  if (!info) return fail('probe_failed', 'ffprobe 读不出时长，无法抽帧');
  const count = clamp(Math.round(Number(payload.count) || 4), 1, 60);
  const maxWidth = Math.round(Number(payload.maxWidth) || 0);
  const prefix = safeName(payload.prefix, 'frame');
  const scale = maxWidth > 0 ? `scale=${maxWidth}:-2` : '';
  const stamp = Date.now();

  if (variant === 'lite') {
    if (!(info.seconds > 0)) return fail('no_duration', 'ffprobe 读不到时长，lite 抽帧不可用');
    const pattern = path.join(out.dir, `${prefix}-lite-${stamp}-%03d.jpg`);
    const args = ['-y', '-i', input.abs];
    const filters = [`fps=${(count / info.seconds).toFixed(6)}`];
    if (scale) filters.push(scale);
    args.push('-vf', filters.join(','), '-frames:v', String(count), '-q:v', '3', pattern);
    const res = await runProc('ffmpeg', args, 60_000);
    if (!res.ok) return bad('extract_failed', 'lite 抽帧失败', res.logs);
    const files = fs.readdirSync(out.dir)
      .filter((name) => name.startsWith(`${prefix}-lite-${stamp}-`))
      .sort()
      .map((name) => fileEntry(root, path.join(out.dir!, name)));
    if (!files.length) return fail('no_output', 'lite 抽帧没有产出文件');
    return { ok: true, data: { op: 'extract_frames', variant: 'lite', dir: out.dir, count: files.length, files, probe: info } };
  }

  const timings = Array.isArray(payload.timings)
    ? (payload.timings as unknown[]).map((item) => Number(item)).filter((item) => Number.isFinite(item) && item >= 0)
    : [];
  let points = timings;
  if (!points.length) {
    if (!(info.seconds > 0)) return fail('no_duration', 'ffprobe 读不到时长；请用 timings 直接指定秒数');
    const span = info.seconds / count;
    points = Array.from({ length: count }, (_, index) => Number((span * (index + 0.5)).toFixed(3)));
  }
  const files: Record<string, unknown>[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const at = Math.min(points[index], Math.max(0, info.seconds - 0.05));
    const target = path.join(out.dir, `${prefix}-${stamp}-${String(index + 1).padStart(3, '0')}-${at.toFixed(2)}s.jpg`);
    const args = ['-y', '-ss', at.toFixed(3), '-i', input.abs, '-frames:v', '1'];
    if (scale) args.push('-vf', scale);
    args.push('-q:v', '2', target);
    const res = await runProc('ffmpeg', args, 45_000);
    if (!res.ok || !fs.existsSync(target)) {
      return bad('extract_failed', `第 ${index + 1} 帧（${at.toFixed(2)}s）抽帧失败`, res.logs);
    }
    files.push({ ...fileEntry(root, target), t: at });
  }
  if (!files.length) return fail('no_output', '没有抽到任何帧');
  return { ok: true, data: { op: 'extract_frames', variant: 'default', dir: out.dir, count: files.length, files, probe: info } };
}

/** 片段参数是否一致：copy 拼接的前提，不一致就只能重编码 */
function sameParams(a: MediaInfo, b: MediaInfo): string | null {
  if (!a.video || !b.video) return '缺少视频轨';
  if (a.video.codec !== b.video.codec) return `编码不同（${a.video.codec} / ${b.video.codec}）`;
  if (a.video.width !== b.video.width || a.video.height !== b.video.height) {
    return `分辨率不同（${a.video.width}x${a.video.height} / ${b.video.width}x${b.video.height}）`;
  }
  if (a.video.fps && b.video.fps && Math.abs(a.video.fps - b.video.fps) > 0.5) {
    return `帧率不同（${a.video.fps} / ${b.video.fps}）`;
  }
  const hasAudio = Boolean(a.audio) || Boolean(b.audio);
  if (hasAudio) {
    if (!a.audio || !b.audio) return '音轨有无不一致';
    if (a.audio.codec !== b.audio.codec) return `音频编码不同（${a.audio.codec} / ${b.audio.codec}）`;
    if (a.audio.sampleRate !== b.audio.sampleRate) return `采样率不同（${a.audio.sampleRate} / ${b.audio.sampleRate}）`;
    if (a.audio.channels !== b.audio.channels) return `声道数不同（${a.audio.channels} / ${b.audio.channels}）`;
  }
  return null;
}

/**
 * 无损拼接
 * default：concat demuxer + -c copy（不重编码，秒级完成），前提是参数一致
 * reencode：filter_complex 归一化后重编码，参数不一致也能接上（慢，但不会失败）
 */
async function opConcat(root: string, payload: Record<string, unknown>, variant: string): Promise<MediaKitResult> {
  const rawFiles = Array.isArray(payload.files) ? (payload.files as unknown[]).map((item) => String(item ?? '').trim()) : [];
  const inputs = rawFiles.filter(Boolean);
  if (inputs.length < 2) return fail('need_two_inputs', '拼接至少需要 2 个片段（files）');
  const resolved: string[] = [];
  for (const item of inputs) {
    const hit = inputFile(root, item);
    if (!hit.abs) return fail(hit.error!.code, `${hit.error!.hint}（片段 ${item}）`);
    resolved.push(hit.abs);
  }
  const infos: MediaInfo[] = [];
  for (const file of resolved) {
    const info = probeMedia(file);
    if (!info) return fail('probe_failed', `ffprobe 读不出片段信息：${path.basename(file)}`);
    infos.push(info);
  }
  const out = outputDir(root, payload.outDir);
  if (!out.dir) return fail(out.error!.code, out.error!.hint);
  const name = `${safeName(payload.name, 'concat')}-${Date.now()}.mp4`;
  const target = path.join(out.dir, name);
  const totalSeconds = Number(infos.reduce((sum, item) => sum + item.seconds, 0).toFixed(3));

  if (variant !== 'reencode') {
    for (let index = 1; index < infos.length; index += 1) {
      const mismatch = sameParams(infos[0], infos[index]);
      if (mismatch) {
        return fail('incompatible_streams', `片段参数不一致=${mismatch}；已改用重编码拼接`);
      }
    }
    // concat demuxer 的清单文件只是中间产物：放 exports/.tmp，最后一定清理
    const tmpDir = path.join(out.dir, '.tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const listFile = path.join(tmpDir, `concat-${Date.now()}.txt`);
    const listBody = resolved
      .map((file) => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
      .join('\n');
    fs.writeFileSync(listFile, `${listBody}\n`, 'utf8');
    try {
      const res = await runProc(
        'ffmpeg',
        ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', target],
        180_000,
      );
      if (!res.ok || !fs.existsSync(target)) return bad('concat_failed', '无损拼接失败', res.logs);
    } finally {
      fs.rmSync(listFile, { force: true });
    }
    const result = probeMedia(target);
    if (!result) return fail('verify_failed', '拼接产物无法用 ffprobe 校验');
    if (Math.abs(result.seconds - totalSeconds) > Math.max(0.5, infos.length * 0.2)) {
      return fail('duration_mismatch', `拼接后时长 ${result.seconds}s 与片段合计 ${totalSeconds}s 相差过大`);
    }
    return {
      ok: true,
      data: {
        op: 'concat',
        variant: 'default',
        outputs: [fileEntry(root, target)],
        expectedSeconds: totalSeconds,
        probe: result,
      },
    };
  }

  // 重编码兜底：所有片段先统一到首条的尺寸/帧率/48k 立体声，再 concat 滤镜串起来
  const width = infos[0].video?.width ?? 1920;
  const height = infos[0].video?.height ?? 1080;
  const fps = infos[0].video?.fps || 30;
  const withAudio = infos.every((item) => Boolean(item.audio));
  const chains: string[] = [];
  const labels: string[] = [];
  infos.forEach((_info, index) => {
    chains.push(
      `[${index}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,`
      + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}[v${index}]`,
    );
    if (withAudio) {
      chains.push(`[${index}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${index}]`);
      labels.push(`[v${index}][a${index}]`);
    } else {
      labels.push(`[v${index}]`);
    }
  });
  chains.push(`${labels.join('')}concat=n=${infos.length}:v=1:a=${withAudio ? 1 : 0}[v]${withAudio ? '[a]' : ''}`);
  const args = ['-y'];
  for (const file of resolved) args.push('-i', file);
  args.push('-filter_complex', chains.join(';'), '-map', '[v]');
  if (withAudio) args.push('-map', '[a]');
  args.push('-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast');
  if (withAudio) args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  args.push('-movflags', '+faststart', target);
  const res = await runProc('ffmpeg', args, 600_000);
  if (!res.ok || !fs.existsSync(target)) return bad('concat_failed', '重编码拼接失败', res.logs);
  const result = probeMedia(target);
  if (!result) return fail('verify_failed', '拼接产物无法用 ffprobe 校验');
  return {
    ok: true,
    data: {
      op: 'concat',
      variant: 'reencode',
      outputs: [fileEntry(root, target)],
      expectedSeconds: totalSeconds,
      probe: result,
    },
  };
}

/** ffmpeg 滤镜里的路径转义：反斜杠统一成 /，冒号与单引号按 level-1 规则转义 */
function escapeFilterPath(abs: string): string {
  const normalized = abs.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  return `'${normalized}'`;
}

/**
 * 烧字幕
 * default：subtitles 滤镜 + 可选 force_style，画面重编码、音轨原样 copy
 * lite：只给路径不给样式（字体不存在的环境下更稳）
 */
async function opSubtitleBurn(root: string, payload: Record<string, unknown>, variant: string): Promise<MediaKitResult> {
  const input = inputFile(root, payload.file);
  if (!input.abs) return fail(input.error!.code, input.error!.hint);
  const srt = inputFile(root, payload.srt);
  if (!srt.abs) return fail(srt.error!.code, `${srt.error!.hint}（字幕文件 srt）`);
  const out = outputDir(root, payload.outDir);
  if (!out.dir) return fail(out.error!.code, out.error!.hint);
  const before = probeMedia(input.abs);
  if (!before) return fail('probe_failed', 'ffprobe 读不出源视频信息');
  const name = `${safeName(payload.name, 'burn')}-${Date.now()}.mp4`;
  const target = path.join(out.dir, name);

  let filter = `subtitles=filename=${escapeFilterPath(srt.abs)}`;
  if (variant !== 'lite') {
    const style = typeof payload.style === 'string' ? payload.style.trim() : '';
    const fontName = typeof payload.fontName === 'string' ? payload.fontName.trim() : '';
    const styleBody = [fontName ? `FontName=${fontName}` : '', style].filter(Boolean).join(',');
    if (styleBody) filter += `:force_style=${`'${styleBody.replace(/'/g, "\\'")}'`}`;
  }
  const res = await runProc(
    'ffmpeg',
    ['-y', '-i', input.abs, '-vf', filter, '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast',
      '-c:a', 'copy', '-movflags', '+faststart', target],
    600_000,
  );
  if (!res.ok || !fs.existsSync(target)) return bad('subtitle_failed', '烧字幕失败（字幕滤镜或字体不可用）', res.logs);
  const after = probeMedia(target);
  if (!after) return fail('verify_failed', '烧字幕产物无法用 ffprobe 校验');
  // 音轨必须还在：subtitles 滤镜只动画面，音轨丢了说明命令拼错了
  if (before.audio && !after.audio) return fail('audio_lost', '烧字幕产物丢失音轨，已中止');
  if (before.seconds && Math.abs(after.seconds - before.seconds) > 0.5) {
    return fail('duration_mismatch', `烧字幕产物时长 ${after.seconds}s 与源 ${before.seconds}s 相差过大`);
  }
  return {
    ok: true,
    data: {
      op: 'subtitle_burn',
      variant: variant === 'lite' ? 'lite' : 'default',
      outputs: [fileEntry(root, target)],
      audioKept: Boolean(after.audio),
      filter,
      probe: after,
    },
  };
}

function timecode(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const hh = Math.floor(ms / 3_600_000);
  const mm = Math.floor(ms / 60_000) % 60;
  const ss = Math.floor(ms / 1000) % 60;
  const milli = ms % 1000;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(milli).padStart(3, '0')}`;
}

interface Cue {
  start: number;
  end: number;
  text: string;
}

function renderSrt(cues: Cue[]): string {
  return cues
    .map((cue, index) => `${index + 1}\n${timecode(cue.start)} --> ${timecode(cue.end)}\n${cue.text}\n`)
    .join('\n');
}

/**
 * 生成 SRT
 * default：从 board.json 的 dialogue 按镜头 seconds 累计，或把纯文本按语速折算时长
 * lite：纯文本按固定 2 秒切（没有语速参数时的最粗档）
 */
async function opMakeSrt(root: string, payload: Record<string, unknown>, variant: string): Promise<MediaKitResult> {
  const source = String(payload.source || 'board').trim();
  const cues: Cue[] = [];
  let cursor = 0;
  const boardUsed: Record<string, unknown>[] = [];

  if (source === 'text') {
    const lines = String(payload.text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) return fail('empty_text', '纯文本台词为空：请传 text（每行一句）');
    const cps = Number(payload.charsPerSecond) > 0 ? Number(payload.charsPerSecond) : 4.5;
    for (const line of lines) {
      const seconds = variant === 'lite' ? 2 : clamp(line.length / cps, 1, 8);
      cues.push({ start: cursor, end: Number((cursor + seconds).toFixed(3)), text: line });
      cursor += seconds;
    }
  } else {
    const boardRel = String(payload.boardFile || 'board.json');
    const boardAbs = resolveInside(root, boardRel);
    if (!boardAbs) return fail('outside_project', `分镜表必须在项目目录内：${boardRel}`);
    if (!fs.existsSync(boardAbs)) return fail('board_missing', `找不到分镜表：${boardRel}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(boardAbs, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      return fail('board_invalid', `分镜表不是合法 JSON：${(err as Error).message}`);
    }
    if (!Array.isArray(parsed)) return fail('board_invalid', '分镜表应是数组（每项一个镜头）');
    for (const item of parsed as Record<string, any>[]) {
      const dialogue = String(item?.dialogue ?? '').trim();
      if (!dialogue) continue;
      const seconds = clamp(Number(item?.seconds) || 2, 0.5, 20);
      cues.push({ start: cursor, end: Number((cursor + seconds).toFixed(3)), text: dialogue });
      cursor += seconds;
      boardUsed.push({ no: Number(item?.no) || boardUsed.length + 1, seconds });
    }
    if (!cues.length) return fail('empty_srt', '分镜表里 dialogue 全为空，没有可生成的台词');
  }

  const out = outputDir(root, payload.outDir);
  if (!out.dir) return fail(out.error!.code, out.error!.hint);
  const name = `${safeName(payload.name, 'subtitle').replace(/\.srt$/i, '')}.srt`;
  const target = path.join(out.dir, name);
  const body = renderSrt(cues);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, target);

  // 自校验：重新解析一遍，数目与时间码格式不对就当场报错，别等到烧字幕才发现
  const back = fs.readFileSync(target, 'utf8');
  const blocks = back.split(/\r?\n\r?\n/).filter((block) => block.includes('-->'));
  const badTimecode = blocks.some((block) => !/\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/.test(block));
  if (blocks.length !== cues.length || badTimecode) {
    return fail('srt_invalid', `SRT 自校验失败（${blocks.length}/${cues.length} 段，时间码${badTimecode ? '不合规' : '正常'}）`);
  }
  return {
    ok: true,
    data: {
      op: 'make_srt',
      variant: variant === 'lite' ? 'lite' : 'default',
      source,
      outputs: [fileEntry(root, target)],
      cues: cues.length,
      totalSeconds: Number(cursor.toFixed(3)),
      preview: cues.slice(0, 3),
      ...(boardUsed.length ? { boardMatched: boardUsed.length } : {}),
    },
  };
}

/** 从 loudnorm 的 JSON 报表里取实测值（ffmpeg 把它打在 stderr 的尾部） */
function parseLoudnorm(logs: string[]): Record<string, string> | null {
  const text = logs.join('\n');
  const key = text.lastIndexOf('"input_i"');
  if (key < 0) return null;
  const start = text.lastIndexOf('{', key);
  const end = text.indexOf('}', key);
  if (start < 0 || end < 0) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, string>;
  } catch {
    return null;
  }
}

async function measureLoudness(file: string, target: { I: number; TP: number; LRA: number }, timeoutMs: number) {
  const res = await runProc(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', file, '-vn',
      '-af', `loudnorm=I=${target.I}:TP=${target.TP}:LRA=${target.LRA}:print_format=json`,
      '-f', 'null', '-'],
    timeoutMs,
  );
  const report = parseLoudnorm(res.logs);
  return { ok: Boolean(report), report, logs: res.logs };
}

/**
 * 响度归一
 * default：两遍法（先测 input_i/tp/lra/thresh/offset，再带 measured_* 精确归一），结果可复现
 * lite：单遍 loudnorm（不测参数，速度快但偏差可能到 1-2 LU）
 */
async function opLoudnorm(root: string, payload: Record<string, unknown>, variant: string): Promise<MediaKitResult> {
  const input = inputFile(root, payload.file);
  if (!input.abs) return fail(input.error!.code, input.error!.hint);
  const info = probeMedia(input.abs);
  if (!info) return fail('probe_failed', 'ffprobe 读不出源文件信息');
  if (!info.audio) return fail('no_audio', '源文件没有音轨，无法做响度归一');
  const out = outputDir(root, payload.outDir);
  if (!out.dir) return fail(out.error!.code, out.error!.hint);
  const targetLoudness = { I: -24, TP: -2, LRA: 7 };
  const ext = info?.video ? '.mp4' : '.m4a';
  const name = `${safeName(payload.name, 'loudnorm')}-${Date.now()}${ext}`;
  const target = path.join(out.dir, name);

  const measured = variant === 'single' ? null : await measureLoudness(input.abs, targetLoudness, 300_000);
  if (variant !== 'single' && (!measured || !measured.ok || !measured.report)) {
    return fail('measure_failed', '第一遍响度测量失败（源文件可能没有音轨）');
  }
  const report = measured?.report;
  const filterParts = [
    `loudnorm=I=${targetLoudness.I}:TP=${targetLoudness.TP}:LRA=${targetLoudness.LRA}`,
    report ? `measured_I=${report.input_i}` : '',
    report ? `measured_TP=${report.input_tp}` : '',
    report ? `measured_LRA=${report.input_lra}` : '',
    report ? `measured_thresh=${report.input_thresh}` : '',
    report ? `offset=${report.target_offset}` : '',
    report ? 'linear=true' : '',
    'print_format=summary',
  ].filter(Boolean);

  const args = ['-y', '-i', input.abs];
  if (info?.video) args.push('-map', '0:v:0', '-c:v', 'copy');
  args.push('-map', '0:a:0', '-af', filterParts.join(':'), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  if (!info?.video) args.push('-vn');
  args.push(target);
  const res = await runProc('ffmpeg', args, 600_000);
  if (!res.ok || !fs.existsSync(target)) return bad('loudnorm_failed', '响度归一失败', res.logs);

  // 归一后必须实测一次：只报「已归一」而不给实测 LUFS，等于没验证
  const check = await measureLoudness(target, targetLoudness, 300_000);
  const actual = Number(check.report?.input_i);
  const after = probeMedia(target);
  if (!after) return fail('verify_failed', '响度归一产物无法用 ffprobe 校验');
  return {
    ok: true,
    data: {
      op: 'loudnorm',
      variant: variant === 'single' ? 'single' : 'default',
      outputs: [fileEntry(root, target)],
      target: targetLoudness,
      measuredBefore: report ? { inputLufs: Number(report.input_i), inputTp: Number(report.input_tp), inputLra: Number(report.input_lra) } : null,
      measuredAfter: Number.isFinite(actual) ? { inputLufs: actual, inputTp: Number(check.report?.input_tp) } : null,
      withinTolerance: Number.isFinite(actual) ? Math.abs(actual - targetLoudness.I) <= 1 : false,
      probe: after,
    },
  };
}

/**
 * 导出 ProRes 422 HQ 样片（默认 4K）
 * default：按源时长整段转，profile 3 = 422 HQ，yuv422p10le，音频 PCM 48k
 * lite：只导前 2 秒（4K 4:2:2 10bit 很吃 CPU，参数验证用短样片就够）
 */
async function opExportProres(root: string, payload: Record<string, unknown>, variant: string): Promise<MediaKitResult> {
  const input = inputFile(root, payload.file);
  if (!input.abs) return fail(input.error!.code, input.error!.hint);
  const info = probeMedia(input.abs);
  if (!info) return fail('probe_failed', 'ffprobe 读不出源视频信息');
  const out = outputDir(root, payload.outDir);
  if (!out.dir) return fail(out.error!.code, out.error!.hint);
  const width = Math.round(Number(payload.width) || 3840);
  const height = Math.round(Number(payload.height) || 2160);
  const profile = clamp(Math.round(Number(payload.profile) || 3), 0, 5);
  const requested = Number(payload.seconds) > 0 ? Number(payload.seconds) : 0;
  const seconds = variant === 'lite' ? Math.min(requested || 2, 2) : requested;
  const name = `${safeName(payload.name, 'prores')}-${width}x${height}-${Date.now()}.mov`;
  const target = path.join(out.dir, name);

  const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,`
    + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv422p10le`;
  const args = ['-y', '-i', input.abs];
  if (seconds > 0) args.push('-t', String(seconds));
  args.push('-vf', filter, '-c:v', 'prores_ks', '-profile:v', String(profile), '-vendor', 'apl0',
    '-pix_fmt', 'yuv422p10le', '-map', '0:v:0');
  if (info.audio) args.push('-map', '0:a:0', '-c:a', 'pcm_s16le', '-ar', '48000');
  args.push(target);
  const res = await runProc('ffmpeg', args, variant === 'lite' ? 180_000 : 900_000);
  if (!res.ok || !fs.existsSync(target)) return bad('prores_failed', 'ProRes 导出失败', res.logs);

  const after = probeMedia(target);
  if (!after || !after.video) return fail('verify_failed', 'ProRes 产物无法用 ffprobe 校验');
  const problems: string[] = [];
  if (!/prores/i.test(after.video.codec)) problems.push(`编码不是 prores（${after.video.codec}）`);
  if (after.video.width !== width || after.video.height !== height) {
    problems.push(`分辨率 ${after.video.width}x${after.video.height} ≠ ${width}x${height}`);
  }
  if (after.video.pixFmt !== 'yuv422p10le') problems.push(`像素格式 ${after.video.pixFmt} ≠ yuv422p10le`);
  if (info.audio && !after.audio) problems.push('音轨丢失');
  if (info.audio && after.audio && after.audio.sampleRate !== 48000) problems.push(`音频采样率 ${after.audio.sampleRate} ≠ 48000`);
  if (problems.length) return fail('verify_failed', `ProRes 参数校验不通过：${problems.join('；')}`);
  return {
    ok: true,
    data: {
      op: 'export_prores',
      variant: variant === 'lite' ? 'lite' : 'default',
      outputs: [fileEntry(root, target)],
      codec: { name: 'prores_ks', profile, pixFmt: 'yuv422p10le', size: `${width}x${height}` },
      audio: info.audio ? { codec: 'pcm_s16le', sampleRate: 48000 } : null,
      secondsLimited: seconds > 0 ? seconds : null,
      probe: after,
    },
  };
}


/* ── 字幕转写（引擎选择与执行都交给 asrKit，这里只负责落盘与返回值） ── */

/**
 * 每进程只注入一次：把 mediaKit 的 ffmpeg 抽取与进程执行器交给 asrKit。
 * 放懒加载而不是模块顶层，是因为 runProc 需要先拿到默认的 ffmpeg 路径解析结果。
 */
let asrWired = false;
function wireAsr(): void {
  if (asrWired) return;
  asrWired = true;
  configureAsr({
    extractAudio: (input, wav) =>
      runProc('ffmpeg', ['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', wav], 300_000),
    runProc: (bin, args, timeoutMs) => runProc(bin, args, timeoutMs),
  });
}

/**
 * 语音转字幕：引擎顺序与失败回落由 asrKit 决定（faster-whisper 优先，whisper.cpp 兜底），
 * 这里只把拿到的时间轴渲染成 SRT 并返回消息给模型。
 */
async function opTranscribe(root: string, payload: Record<string, unknown>): Promise<MediaKitResult> {
  const input = inputFile(root, payload.file);
  if (input.error) return { ok: false, error: input.error };
  const out = outputDir(root, payload.outDir);
  if (out.error) return { ok: false, error: out.error };
  const name = safeName(payload.name, 'subtitle');
  const srtName = name.toLowerCase().endsWith('.srt') ? name : `${name}.srt`;
  const srtAbs = path.join(out.dir as string, srtName);
  const language = String(payload.language ?? 'auto').trim() || 'auto';
  const engine = (['auto', 'faster-whisper', 'whisper.cpp'] as const).find((item) => item === payload.engine) ?? 'auto';

  wireAsr();
  const result = await transcribe(input.abs as string, {
    language,
    engine,
    dataDir: typeof payload.dataDir === 'string' ? payload.dataDir : undefined,
  });
  if (!result.ok) {
    const hint = result.error?.hint || '语音识别失败';
    const extra = result.warnings.length ? `｜已尝试：${result.warnings.join('；')}` : '';
    return fail(result.error?.code || 'asr_failed', `${hint}${extra}`);
  }

  fs.writeFileSync(srtAbs, renderSrt(result.cues), 'utf8');
  return {
    ok: true,
    data: {
      ...fileEntry(root, srtAbs),
      op: 'transcribe',
      engine: result.engine,
      cues: result.cues.length,
      language,
      firstCue: result.cues[0],
      lastCue: result.cues[result.cues.length - 1],
      // 回落原因原样带回：模型据此能说清"为什么这次用了兜底引擎"
      warnings: result.warnings,
    },
  };
}

/* ── 统一入口 ── */

const OPS = new Set([
  'probe',
  'extract_frames',
  'concat',
  'subtitle_burn',
  'make_srt',
  'transcribe',
  'loudnorm',
  'export_prores',
]);

/**
 * 主进程统一入口：payload = { op, root, variant?, ...参数 }
 * 工具层与 IPC 处理器都走这里，保证两条路的能力完全一致。
 */
export async function runMediaKit(payload: Record<string, unknown>): Promise<MediaKitResult> {
  const op = String(payload?.op ?? '').trim();
  if (!OPS.has(op)) return fail('unknown_op', `不支持的操作 ${op || '(空)'}；可用：${[...OPS].join('、')}`);
  if (typeof payload?.root !== 'string' || !payload.root.trim()) return fail('missing_root', '缺少项目根目录（root）');
  const root = path.resolve(String(payload.root));
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return fail('bad_root', `项目目录不存在：${root}`);
  if (!hasFfmpeg()) return fail('ffmpeg_missing', FFMPEG_MISSING);
  const variant = String(payload?.variant ?? 'default');

  try {
    switch (op) {
      case 'probe':
        return await opProbe(root, payload);
      case 'extract_frames':
        return await opExtractFrames(root, payload, variant);
      case 'concat':
        return await opConcat(root, payload, variant);
      case 'subtitle_burn':
        return await opSubtitleBurn(root, payload, variant);
      case 'make_srt':
        return await opMakeSrt(root, payload, variant);
      case 'transcribe':
        return await opTranscribe(root, payload);
      case 'loudnorm':
        return await opLoudnorm(root, payload, variant);
      case 'export_prores':
        return await opExportProres(root, payload, variant);
      default:
        return fail('unknown_op', `不支持的操作 ${op}`);
    }
  } catch (err) {
    return fail('exception', `${op} 执行异常：${(err as Error).message}`);
  }
}
