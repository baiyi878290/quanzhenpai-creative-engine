import fs from 'node:fs';
import path from 'node:path';

/**
 * OpenTimelineIO 桥（卡片 3）
 *
 * 为什么走 Python 子进程：OTIO 官方只有 C++/Python 绑定，没有 JS 实现。
 * 项目约定是不新增 npm 依赖，而 `asr.py` 已经证明"Python 脚本 + 主进程 spawn"这条路可用，
 * 所以这里复用同一套模式：能装上 opentimelineio 就用它做格式归一，装不上就如实回落原生解析。
 *
 * 硬约束：
 * 1. 不猜：文件没有帧率就返回 fps_required，绝不默认 25
 * 2. 不藏：OTIO 折算不了的字段（转场/特效/标记/嵌套）全部进 unreadable[]，说清"没纳入模型"而不是假装读过
 * 3. 不假成功：Python 未安装 / 脚本报错时返回明确错误码，由上层决定是否回落
 */

export interface OtioRunResult {
  ok: boolean;
  /** 脚本 stdout（JSON 文本） */
  stdout: string;
  /** 失败时的可读原因 */
  error?: string;
}

export type PythonRunner = (args: string[], timeoutMs: number) => Promise<OtioRunResult>;

let runner: PythonRunner | null = null;
let probe: OtioStatus | null = null;

/** 由主进程注入真实 Python 执行器（Electron 之外不可用，所以不写死在模块里） */
export function configureOtio(next: PythonRunner | null): void {
  runner = next;
  probe = null;
}

export interface OtioStatus {
  ok: boolean;
  version: string;
  /** OPENTimelineIO 当前能读的扩展名（不含点）；EDL/FCPXML 需要额外插件包才有 */
  suffixes: string[];
  reason: string;
}

/** 探测脚本：一次拿到版本与可用扩展名，避免"能 import 但读不了 EDL"这种半可用状态被当成可用 */
const PROBE_CODE = [
  'import json, opentimelineio as o',
  'suffixes = set()',
  'names = list(o.adapters.available_adapter_names())',
  'for n in names:',
  '    try:',
  '        suffixes.update(getattr(o.adapters.from_name(n), "suffixes", []) or [])',
  '    except Exception:',
  '        pass',
  'print(json.dumps({"version": getattr(o, "__version__", ""), "suffixes": sorted(suffixes)}))',
].join('\n');

/**
 * 探测 opentimelineio 是否可用。
 * 结果缓存：探测一次要起 Python（几百毫秒），不能每次读时间线都付这个代价；
 * configureOtio 会清空缓存，主进程重配后能立即生效。
 */
export async function detectOtio(): Promise<OtioStatus> {
  if (probe) return probe;
  if (!runner) {
    probe = { ok: false, version: '', suffixes: [], reason: '主进程没有接入 Python 执行器' };
    return probe;
  }
  const res = await runner(['-c', PROBE_CODE], 20_000);
  if (!res.ok) {
    probe = { ok: false, version: '', suffixes: [], reason: res.error || '未安装 opentimelineio' };
    return probe;
  }
  let info: { version?: string; suffixes?: string[] } = {};
  try {
    info = JSON.parse(String(res.stdout).trim().split('\n').pop() || '{}');
  } catch {
    probe = { ok: false, version: '', suffixes: [], reason: `探测输出无法解析：${String(res.stdout).slice(0, 120)}` };
    return probe;
  }
  const suffixes = (info.suffixes || []).map((item) => String(item).toLowerCase());
  const version = String(info.version || '');
  probe = {
    ok: true,
    version,
    suffixes,
    reason: `OpenTimelineIO ${version || '(版本未知)'} 可用，支持 ${suffixes.join('/') || '(无)'}`,
  };
  return probe;
}

/** 这个扩展名能不能交给 OTIO：核心只带 .otio，EDL/FCPXML 依赖插件包 */
export function otioCanRead(status: OtioStatus, ext: string): boolean {
  const suffix = ext.replace(/^\./, '').toLowerCase();
  return status.ok && status.suffixes.includes(suffix);
}

/** 统一结构里的一条片段（与 editProject.ts 的 EditClip 对齐，时间单位都是秒/帧同基准） */
export interface OtioClip {
  name: string;
  in: number;
  out: number;
  duration: number;
  startFrame: number;
  reel: string;
  media?: string;
}

export interface OtioTrack {
  index: number;
  name: string;
  kind: string;
  clips: OtioClip[];
}

export interface OtioUnreadable {
  field: string;
  count: number;
  reason: string;
}

export interface OtioTimeline {
  fps: number;
  durationFrames: number;
  tracks: OtioTrack[];
  unreadable: OtioUnreadable[];
  otioVersion: string;
}

export interface OtioReadResult {
  ok: boolean;
  timeline?: OtioTimeline;
  error?: { code: string; hint: string };
}

const SCRIPT = (): string => {
  // 开发态在仓库 scripts/media/，打包后随 resources/media 分发（与 asr.py 同一约定）
  const dev = path.join(process.cwd(), 'scripts', 'media', 'otio_read.py');
  return dev;
};

/** 把 Python 输出解析成统一结构；解析不了就报错，不返回半成品 */
function parseOutput(stdout: string): OtioReadResult {
  let json: any;
  try {
    json = JSON.parse(String(stdout || '').trim() || '{}');
  } catch {
    return { ok: false, error: { code: 'otio_bad_output', hint: `OTIO 脚本输出不是 JSON：${String(stdout).slice(0, 200)}` } };
  }
  if (!json.ok) {
    return {
      ok: false,
      error: { code: json.error?.code || 'otio_failed', hint: json.error?.hint || 'OTIO 读取失败' },
    };
  }
  const data = json.data ?? {};
  const tracks: OtioTrack[] = Array.isArray(data.tracks) ? data.tracks : [];
  if (!tracks.length) {
    return { ok: false, error: { code: 'otio_empty', hint: 'OTIO 读到了文件，但里面没有轨道' } };
  }
  return {
    ok: true,
    timeline: {
      fps: Number(data.fps) > 0 ? Number(data.fps) : 0,
      durationFrames: Number(data.durationFrames) || 0,
      tracks,
      unreadable: Array.isArray(data.unreadable) ? data.unreadable : [],
      otioVersion: String(data.otioVersion || ''),
    },
  };
}

/** 用 OTIO 读时间线。未装 OTIO 返回 otio_missing，由调用方决定是否回落原生解析 */
export async function readWithOtio(file: string, opts: { fps?: number; timeoutMs?: number } = {}): Promise<OtioReadResult> {
  const status = await detectOtio();
  if (!status.ok) return { ok: false, error: { code: 'otio_missing', hint: status.reason } };
  if (!fs.existsSync(file)) return { ok: false, error: { code: 'otio_input_missing', hint: `找不到工程文件：${file}` } };
  const args = [SCRIPT(), '--input', file];
  if (opts.fps && opts.fps > 0) args.push('--fps', String(opts.fps));
  const res = await runner!(args, opts.timeoutMs ?? 120_000);
  if (!res.ok) return { ok: false, error: { code: 'otio_failed', hint: res.error || 'OTIO 执行失败' } };
  return parseOutput(res.stdout);
}

/** 转成 .otio 交付文件（达芬奇 / Premiere / FCP 都能直接导入） */
export async function writeOtioFile(file: string, out: string, opts: { timeoutMs?: number } = {}): Promise<{ ok: boolean; error?: { code: string; hint: string } }> {
  const status = await detectOtio();
  if (!status.ok) return { ok: false, error: { code: 'otio_missing', hint: status.reason } };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const res = await runner!([SCRIPT(), '--input', file, '--out', out], opts.timeoutMs ?? 120_000);
  if (!res.ok) return { ok: false, error: { code: 'otio_failed', hint: res.error || 'OTIO 写出失败' } };
  // 写模式只认两件事：脚本报 ok + 文件真的在。
  // 不能复用 readWithOtio 的解析（那条路要求有轨道，写模式本来不返回轨道）。
  let json: any;
  try {
    json = JSON.parse(String(res.stdout || '').trim() || '{}');
  } catch {
    return { ok: false, error: { code: 'otio_bad_output', hint: `OTIO 脚本输出不是 JSON：${String(res.stdout).slice(0, 200)}` } };
  }
  if (json.ok !== true) {
    return { ok: false, error: { code: json.error?.code || 'otio_write_failed', hint: json.error?.hint || 'OTIO 写出失败' } };
  }
  if (!fs.existsSync(out)) return { ok: false, error: { code: 'otio_no_output', hint: 'OTIO 脚本报告成功但没有生成文件' } };
  return { ok: true };
}
