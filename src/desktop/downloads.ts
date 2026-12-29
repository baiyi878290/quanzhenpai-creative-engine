/**
 * 下载队列
 *
 * 主进程用 Electron `net` 拉取，边下边写盘：
 *  · 未完成时落在 `<目标>.part`，支持 Range 断点续传
 *  · 暂停 = 中止请求但保留分片；继续 = 带 Range 续传
 *  · 取消 = 中止并删除分片与成品，不留残片
 */
import { net, shell } from 'electron';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export type DownloadStatus = 'queued' | 'running' | 'paused' | 'done' | 'error' | 'cancelled';

export interface DownloadItem {
  id: string;
  url: string;
  name: string;
  file: string;
  status: DownloadStatus;
  bytes: number;
  total: number;
  percent: number;
  error: string;
  createdAt: number;
  updatedAt: number;
}

interface InternalItem extends DownloadItem {
  part: string;
  cancelled: boolean;
  request: ReturnType<typeof net.request> | null;
  stream: fs.WriteStream | null;
}

const MAX_ITEMS = 100;

function sanitizeName(raw: string): string {
  const trimmed = String(raw || '').trim().replace(/[\\/:*?"<>|]/g, '_');
  return trimmed.slice(0, 120) || `download-${Date.now()}`;
}

export class DownloadQueue {
  private readonly dir: string;
  private readonly events = new EventEmitter();
  private readonly items = new Map<string, InternalItem>();
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private active = false;

  constructor(root: string) {
    this.dir = path.join(root, 'downloads');
  }

  /* ── 对外 ── */

  list(): DownloadItem[] {
    return [...this.items.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ part: _part, cancelled: _cancelled, request: _request, stream: _stream, ...item }) => item);
  }

  enqueue(input: { url: string; name?: string }): DownloadItem {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new Error('下载地址格式不正确');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('只支持 http/https 下载地址');

    fs.mkdirSync(this.dir, { recursive: true });
    const base = decodeURIComponent(path.basename(parsed.pathname)) || `download-${Date.now()}`;
    const name = sanitizeName(input.name || base);
    const id = `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const file = path.join(this.dir, name);

    const item: InternalItem = {
      id,
      url: parsed.toString(),
      name,
      file,
      status: 'queued',
      bytes: 0,
      total: 0,
      percent: 0,
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      part: `${file}.part`,
      cancelled: false,
      request: null,
      stream: null,
    };
    this.items.set(id, item);
    this.trim();
    this.emit();
    void this.pump();
    return this.list().find((entry) => entry.id === id)!;
  }

  pause(id: string): DownloadItem | null {
    const item = this.items.get(id);
    if (!item || (item.status !== 'running' && item.status !== 'queued')) return null;
    const wasRunning = item.status === 'running';
    item.status = 'paused';
    item.updatedAt = Date.now();
    this.abort(item);
    // 只有暂停的是当前活动项才释放队列，避免误让其它项并发
    if (wasRunning) this.active = false;
    this.emit();
    void this.pump();
    return this.list().find((entry) => entry.id === id) ?? null;
  }

  resume(id: string): DownloadItem | null {
    const item = this.items.get(id);
    if (!item || (item.status !== 'paused' && item.status !== 'error')) return null;
    item.status = 'queued';
    item.error = '';
    item.updatedAt = Date.now();
    this.emit();
    void this.pump();
    return this.list().find((entry) => entry.id === id) ?? null;
  }

  cancel(id: string): { ok: boolean } {
    const item = this.items.get(id);
    if (!item) return { ok: false };
    const wasRunning = item.status === 'running';
    item.cancelled = true;
    item.status = 'cancelled';
    item.updatedAt = Date.now();
    this.abort(item);
    this.removeFile(item.part);
    this.removeFile(item.file);
    if (wasRunning) this.active = false;
    this.emit();
    void this.pump();
    return { ok: true };
  }

  reveal(id: string): { ok: boolean } {
    const item = this.items.get(id);
    if (!item) return { ok: false };
    if (item.status === 'done') shell.showItemInFolder(item.file);
    else shell.openPath(this.dir);
    return { ok: true };
  }

  openDir(): string {
    fs.mkdirSync(this.dir, { recursive: true });
    return this.dir;
  }

  onChange(listener: () => void): () => void {
    this.events.on('changed', listener);
    return () => this.events.off('changed', listener);
  }

  /* ── 内部 ── */

  private trim(): void {
    if (this.items.size <= MAX_ITEMS) return;
    const stale = [...this.items.values()]
      .filter((item) => item.status === 'done' || item.status === 'cancelled' || item.status === 'error')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const item of stale) {
      if (this.items.size <= MAX_ITEMS) break;
      this.items.delete(item.id);
    }
  }

  private async pump(): Promise<void> {
    if (this.active) return;
    const next = [...this.items.values()]
      .filter((item) => item.status === 'queued')
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!next) return;
    this.active = true;
    this.start(next);
  }

  private start(item: InternalItem): void {
    item.status = 'running';
    item.error = '';
    item.updatedAt = Date.now();
    this.emit();

    const startByte = fs.existsSync(item.part) ? fs.statSync(item.part).size : 0;
    const request = net.request({ url: item.url, method: 'GET' });
    item.request = request;
    if (startByte > 0) request.setHeader('Range', `bytes=${startByte}-`);

    request.on('response', (response) => {
      if (item.cancelled) return;
      const status = response.statusCode || 0;
      const length = Number(response.headers['content-length'] || 0) || 0;
      if (status === 206) {
        item.bytes = startByte;
        item.total = startByte + length;
      } else if (status >= 200 && status < 300) {
        item.bytes = 0;
        item.total = length;
      } else {
        item.status = 'error';
        item.error = `HTTP ${status}`;
        this.finish(item);
        return;
      }

      const stream = fs.createWriteStream(item.part, { flags: item.bytes > 0 ? 'a' : 'w' });
      item.stream = stream;
      response.on('data', (chunk: Buffer) => {
        if (item.cancelled) return;
        item.bytes += chunk.length;
        item.percent = item.total ? Math.min(100, Math.round((item.bytes / item.total) * 1000) / 10) : 0;
        item.updatedAt = Date.now();
        stream.write(chunk);
        this.emitSoon();
      });
      response.on('end', () => {
        stream.end(() => {
          if (item.cancelled) return;
          if (item.total && item.bytes < item.total) {
            item.status = 'error';
            item.error = `连接提前结束（${item.bytes}/${item.total}）`;
          } else {
            try {
              fs.renameSync(item.part, item.file);
              item.status = 'done';
              item.percent = 100;
            } catch (err) {
              item.status = 'error';
              item.error = (err as Error).message;
            }
          }
          this.finish(item);
        });
      });
      response.on('error', (err: Error) => {
        if (item.cancelled || item.status === 'paused') return;
        item.status = 'error';
        item.error = err.message;
        this.finish(item);
      });
    });

    request.on('error', (err: Error) => {
      if (item.cancelled || item.status === 'paused') return;
      item.status = 'error';
      item.error = err.message;
      this.finish(item);
    });

    request.end();
  }

  private abort(item: InternalItem): void {
    try {
      item.request?.abort();
    } catch {
      /* 请求已结束 */
    }
    item.request = null;
    try {
      item.stream?.end();
    } catch {
      /* 流已关闭 */
    }
    item.stream = null;
  }

  private finish(item: InternalItem): void {
    this.abort(item);
    item.updatedAt = Date.now();
    this.active = false;
    this.emit();
    void this.pump();
  }

  private removeFile(file: string): void {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 文件不存在 */
    }
  }

  private emitSoon(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit();
    }, 200);
  }

  private emit(): void {
    this.events.emit('changed');
  }
}
