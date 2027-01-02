/**
 * 缩略图缓存（卡片 6）
 *
 * 要解决的问题：大项目里一次预览几十张 4K 图，渲染层逐张解码原图、主进程逐张抽帧，
 * 两边都顶不住；同一张图每次重开又要重新算一遍。
 *
 * 做法：主进程按「源文件 + 尺寸 + 质量」算缓存键，只算一次落到缓存目录，
 * 渲染层拿到的是小图路径，不再解码 4K 原图；并发受控（默认 4），同一张图并发请求合并成一次。
 *
 * 为什么用 ffmpeg 而不是 sharp：
 *   sharp 本体 Apache-2.0，但它随附的 libvips 是 LGPL-3.0，闭源分发需要额外满足 LGPL；
 *   而 ffmpeg 已经是本项目的必备外部依赖（抽帧、合成、字幕都靠它），
 *   缩略图只是一条 scale 滤镜，没必要为此引入一个原生二进制依赖。
 *
 * 本模块不依赖 Electron：ffmpeg 执行器与缓存目录都由主进程注入，门禁可注入假执行器。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ThumbRun {
  ok: boolean;
  /** ffmpeg 的 stderr 行（失败时用于给出可读原因） */
  logs?: string[];
  error?: string;
}

export type ThumbRunner = (args: string[], timeoutMs: number) => Promise<ThumbRun>;

export interface ThumbConfig {
  /** 缓存目录（主进程传 app.getPath('userData')/thumb-cache） */
  cacheDir: string;
  /** 并发上限，默认 4 */
  concurrency?: number;
  /** 长边像素，默认 640 */
  maxEdge?: number;
  /** ffmpeg -q:v，2 最好 31 最差，默认 4 */
  quality?: number;
  /** 单张超时，默认 60s */
  timeoutMs?: number;
  /** 缓存体积上限，默认 512MB，超出按最旧优先淘汰 */
  maxBytes?: number;
  /** ffmpeg 执行器 */
  ffmpeg?: ThumbRunner;
}

export interface ThumbRequest {
  /** 源图绝对路径 */
  file: string;
  maxEdge?: number;
  quality?: number;
}

export interface ThumbResult {
  ok: boolean;
  /** 缓存文件绝对路径 */
  file?: string;
  /** 给渲染层直接用的 file:/// URL */
  url?: string;
  bytes?: number;
  /** true = 命中缓存，没有重新计算 */
  cached?: boolean;
  error?: { code: string; hint: string };
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.avif']);
const DEFAULT_MAX_EDGE = 640;
const DEFAULT_QUALITY = 4;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_TIMEOUT = 60_000;
/** 每写这么多张扫一次缓存目录做淘汰，避免每张都全盘扫 */
const PRUNE_EVERY = 64;

let config: ThumbConfig | null = null;
let limiter: Limiter | null = null;
/** 同一缓存键的并发请求合并：key → 进行中的 promise */
const inflight = new Map<string, Promise<ThumbResult>>();
const stats = { hits: 0, misses: 0, computed: 0, failed: 0, pruned: 0, coalesced: 0 };
let writesSincePrune = 0;

/** 有上限的串行队列：超额任务排队，不丢任务也不无限制拉起 ffmpeg */
class Limiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.active += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1;
            const next = this.queue.shift();
            if (next) next();
          });
      };
      if (this.active < this.limit) start();
      else this.queue.push(start);
    });
  }

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.queue.length;
  }
}

export function configureThumbs(next: ThumbConfig): void {
  config = { ...config, ...next };
  const limit = Math.min(16, Math.max(1, Math.round(next.concurrency ?? config.concurrency ?? DEFAULT_CONCURRENCY)));
  limiter = new Limiter(limit);
}

export function resetThumbs(): void {
  config = null;
  limiter = null;
  inflight.clear();
  writesSincePrune = 0;
  for (const key of Object.keys(stats) as Array<keyof typeof stats>) stats[key] = 0;
}

export interface ThumbStats {
  hits: number;
  misses: number;
  computed: number;
  failed: number;
  pruned: number;
  coalesced: number;
  running: number;
  queued: number;
}

export function thumbStats(): ThumbStats {
  return {
    ...stats,
    running: limiter ? limiter.running : 0,
    queued: limiter ? limiter.queued : 0,
  };
}

const fail = (code: string, hint: string): ThumbResult => ({ ok: false, error: { code, hint } });

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 缓存键：源文件路径 + 修改时间 + 大小 + 参数，源图一改就失效（不会拿到旧图） */
export function thumbKey(file: string, mtimeMs: number, size: number, maxEdge: number, quality: number): string {
  const raw = `${path.resolve(file)}|${Math.round(mtimeMs)}|${size}|${maxEdge}|${quality}`;
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 24);
}

function fileUrl(abs: string): string {
  return `file:///${abs.replace(/\\/g, '/')}`;
}

function tail(logs: string[] | undefined, max = 300): string {
  if (!logs || !logs.length) return '';
  return logs.join(' ').slice(-max);
}

export function ensureThumb(request: ThumbRequest): Promise<ThumbResult> {
  const file = String(request?.file ?? '').trim();
  if (!file) return Promise.resolve(fail('thumb_file_missing', '缺少源图路径'));
  if (file.includes('\0')) return Promise.resolve(fail('thumb_file_missing', '源图路径含非法字符'));

  const cfg = config;
  if (!cfg || !cfg.cacheDir) return Promise.resolve(fail('thumb_unavailable', '主进程没有配置缩略图缓存目录'));
  if (typeof cfg.ffmpeg !== 'function') {
    return Promise.resolve(fail('thumb_unavailable', '主进程没有接入 ffmpeg，无法生成缩略图'));
  }

  const abs = path.resolve(file);
  const ext = path.extname(abs).toLowerCase();
  if (!IMAGE_EXT.has(ext)) {
    return Promise.resolve(fail('thumb_unsupported', `只支持图片缩略图，当前扩展名 ${ext || '（无）'} 不在支持列表内`));
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return Promise.resolve(fail('thumb_file_missing', `源图不存在或不可读：${abs}`));
  }
  if (!stat.isFile()) return Promise.resolve(fail('thumb_file_missing', '源路径不是文件'));
  if (stat.size <= 0) return Promise.resolve(fail('thumb_file_empty', '源图是 0 字节文件'));

  const maxEdge = Math.round(clamp(Number(request.maxEdge ?? cfg.maxEdge ?? DEFAULT_MAX_EDGE), 64, 2048));
  const quality = Math.round(clamp(Number(request.quality ?? cfg.quality ?? DEFAULT_QUALITY), 2, 10));
  const key = thumbKey(abs, stat.mtimeMs, stat.size, maxEdge, quality);
  const target = path.join(cfg.cacheDir, `${key}.jpg`);

  // ① 命中缓存：直接返回，不再拉起 ffmpeg
  const hit = readCache(target);
  if (hit) {
    stats.hits += 1;
    return Promise.resolve({ ok: true, file: target, url: fileUrl(target), bytes: hit, cached: true });
  }

  // ② 同一张图并发请求只算一次
  const running = inflight.get(key);
  if (running) {
    stats.coalesced += 1;
    return running;
  }

  const task = (limiter ?? (limiter = new Limiter(DEFAULT_CONCURRENCY)))
    .run(() => compute(abs, target, maxEdge, quality))
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

/** 批量入口：保持入参顺序，并发受 limiter 控制；单张失败不影响其它张 */
export function ensureThumbs(requests: ThumbRequest[]): Promise<ThumbResult[]> {
  const list = Array.isArray(requests) ? requests : [];
  return Promise.all(list.map((item) => ensureThumb(item)));
}

function readCache(target: string): number {
  try {
    const stat = fs.statSync(target);
    // 0 字节半成品不算命中，否则会长期返回一张坏图
    return stat.isFile() && stat.size > 0 ? stat.size : 0;
  } catch {
    return 0;
  }
}

async function compute(abs: string, target: string, maxEdge: number, quality: number): Promise<ThumbResult> {
  const cfg = config;
  if (!cfg || !cfg.ffmpeg) return fail('thumb_unavailable', '主进程没有接入 ffmpeg，无法生成缩略图');
  stats.misses += 1;
  try {
    fs.mkdirSync(cfg.cacheDir, { recursive: true });
  } catch (err) {
    stats.failed += 1;
    return fail('thumb_cache_unavailable', `缓存目录不可写：${(err as Error).message}`);
  }

  // 先写临时文件再改名：中途失败不会留下半张图冒充缓存
  const tmp = `${target}.part-${process.pid}-${Date.now()}`;
  const scale = `scale='min(iw,${maxEdge})':-2:flags=lanczos`;
  const args = ['-y', '-hide_banner', '-i', abs, '-vf', scale, '-frames:v', '1', '-q:v', String(quality), '-f', 'image2', tmp];

  let res: ThumbRun;
  try {
    res = await cfg.ffmpeg(args, Math.max(5_000, cfg.timeoutMs ?? DEFAULT_TIMEOUT));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    stats.failed += 1;
    return fail('thumb_failed', `调用 ffmpeg 失败：${(err as Error).message}`);
  }

  if (!res.ok) {
    fs.rmSync(tmp, { force: true });
    stats.failed += 1;
    const detail = res.error || tail(res.logs) || `退出码非 0`;
    return fail('thumb_failed', `ffmpeg 生成缩略图失败：${detail}`);
  }

  const size = readCache(tmp);
  if (!size) {
    fs.rmSync(tmp, { force: true });
    stats.failed += 1;
    return fail('thumb_failed', `ffmpeg 没有产出有效缩略图${tail(res.logs) ? `：${tail(res.logs)}` : ''}`);
  }

  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    stats.failed += 1;
    return fail('thumb_cache_unavailable', `缩略图落盘失败：${(err as Error).message}`);
  }

  stats.computed += 1;
  writesSincePrune += 1;
  if (writesSincePrune >= PRUNE_EVERY) {
    writesSincePrune = 0;
    pruneCache(cfg.cacheDir, cfg.maxBytes ?? DEFAULT_MAX_BYTES);
  }
  return { ok: true, file: target, url: fileUrl(target), bytes: size, cached: false };
}

/**
 * 缓存淘汰：超过体积上限时按最久未用（mtime 最旧）优先删除。
 * 同步执行但代价可控（只在每 64 次写入后跑一次），失败不影响主流程。
 */
export function pruneCache(dir: string, maxBytes: number): { removed: number; bytes: number } {
  let removed = 0;
  let bytes = 0;
  try {
    const names = fs.readdirSync(dir).filter((name) => name.endsWith('.jpg'));
    const entries = names
      .map((name) => {
        const abs = path.join(dir, name);
        try {
          const stat = fs.statSync(abs);
          return { abs, size: stat.size, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((item): item is { abs: string; size: number; mtimeMs: number } => item !== null);

    bytes = entries.reduce((sum, item) => sum + item.size, 0);
    if (bytes <= maxBytes) return { removed, bytes };

    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (bytes <= maxBytes) break;
      try {
        fs.rmSync(entry.abs, { force: true });
        bytes -= entry.size;
        removed += 1;
      } catch {
        // 单文件删不掉就跳过，继续尝试下一个
      }
    }
  } catch {
    return { removed, bytes };
  }
  stats.pruned += removed;
  return { removed, bytes };
}
