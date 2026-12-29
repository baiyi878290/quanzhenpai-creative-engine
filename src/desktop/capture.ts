/**
 * 录屏与设备权限
 *
 * 分工：
 *  · 主进程负责：屏幕源枚举、权限查询、分片落盘与成品归档、display-media 处理器
 *  · 渲染层负责：选区、MediaRecorder 采集、区域裁剪（canvas 绘制）
 *
 * 分片写盘：渲染层每 1 秒把 WebM 分片经 IPC 送过来追加写入临时文件，
 * 结束或取消时统一收尾，避免把整段视频攒在内存里。
 */
import { desktopCapturer, session, systemPreferences } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

export type MediaAccessKind = 'screen' | 'camera' | 'microphone';

export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureSourceInfo {
  id: string;
  name: string;
  displayId: string;
  /** 缩略图 dataURL，供选区遮罩显示；为空表示系统未返回 */
  thumbnail: string;
}

export interface CaptureResult {
  ok: boolean;
  name?: string;
  path?: string;
  bytes?: number;
  durationMs?: number;
  error?: string;
}

interface CaptureSession {
  id: string;
  projectId: string;
  file: string;
  bytes: number;
  chunks: number;
  startedAt: number;
  region: CaptureRect | null;
}

/** 临时分片最多留一天，避免异常退出后堆积 */
const TEMP_TTL = 24 * 3600_000;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function stamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export class CaptureService {
  private readonly tempDir: string;
  private readonly capturesDir: string;
  private readonly sessions = new Map<string, CaptureSession>();

  constructor(private readonly root: string) {
    this.tempDir = path.join(root, 'capture-temp');
    this.capturesDir = path.join(root, 'captures');
    this.pruneTemp();
  }

  /* ── 设备权限 ── */

  permissions(): Record<MediaAccessKind, string> {
    const read = (kind: MediaAccessKind): string => {
      try {
        return systemPreferences.getMediaAccessStatus(kind);
      } catch {
        return 'unknown';
      }
    };
    return { screen: read('screen'), camera: read('camera'), microphone: read('microphone') };
  }

  /** macOS 会弹系统授权框；Windows 由系统在首次采集时统一弹窗，这里只回报当前状态 */
  async request(kind: 'camera' | 'microphone'): Promise<{ ok: boolean; status: string; note?: string }> {
    if (process.platform !== 'darwin') {
      const status = this.permissions()[kind];
      return {
        ok: status === 'granted',
        status,
        note: 'Windows 会在首次采集时弹出系统授权，可在「设置 → 隐私和安全性」中调整',
      };
    }
    try {
      const ok = await systemPreferences.askForMediaAccess(kind);
      return { ok, status: this.permissions()[kind] };
    } catch (err) {
      return { ok: false, status: this.permissions()[kind], note: (err as Error).message };
    }
  }

  /* ── 屏幕源 ── */

  async sources(): Promise<CaptureSourceInfo[]> {
    const list = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 640, height: 360 },
      fetchWindowIcons: false,
    });
    return list.map((source) => {
      let thumbnail = '';
      try {
        if (!source.thumbnail.isEmpty()) thumbnail = source.thumbnail.toDataURL();
      } catch {
        /* 系统不提供缩略图时选区遮罩退化为纯框选 */
      }
      return { id: source.id, name: source.name, displayId: source.display_id || '', thumbnail };
    });
  }

  /**
   * 注册 getDisplayMedia 处理器：给渲染层留一条标准入口。
   * 显式 sourceId 的采集不依赖它，注册失败不影响主路径。
   */
  installDisplayMediaHandler(): void {
    try {
      session.defaultSession.setDisplayMediaRequestHandler(
        async (_request, callback) => {
          const list = await desktopCapturer.getSources({ types: ['screen'] });
          if (!list.length) {
            callback({});
            return;
          }
          callback({ video: list[0] });
        },
        { useSystemPicker: false },
      );
    } catch {
      /* 旧环境不支持该 API 时忽略 */
    }
  }

  /* ── 采集会话 ── */

  begin(input: { projectId?: string; region?: CaptureRect }): { id: string } {
    const id = `cap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    fs.mkdirSync(this.tempDir, { recursive: true });
    const file = path.join(this.tempDir, `${id}.webm`);
    fs.writeFileSync(file, Buffer.alloc(0));
    this.sessions.set(id, {
      id,
      projectId: String(input.projectId ?? ''),
      file,
      bytes: 0,
      chunks: 0,
      startedAt: Date.now(),
      region: input.region ?? null,
    });
    return { id };
  }

  /** 追加一个分片，返回累计字节数；会话不存在时返回 -1 */
  appendChunk(id: string, data: Uint8Array): number {
    const capture = this.sessions.get(id);
    if (!capture) return -1;
    try {
      fs.appendFileSync(capture.file, Buffer.from(data));
      capture.bytes += data.byteLength;
      capture.chunks += 1;
      return capture.bytes;
    } catch {
      return -1;
    }
  }

  /** 收尾：把临时文件归档到项目 assets（无项目时落到 captures） */
  finish(id: string): CaptureResult {
    const capture = this.sessions.get(id);
    if (!capture) return { ok: false, error: '采集会话不存在' };
    this.sessions.delete(id);

    const size = fs.existsSync(capture.file) ? fs.statSync(capture.file).size : 0;
    if (size === 0) {
      this.removeFile(capture.file);
      return { ok: false, error: '没有采集到画面（分片为空）' };
    }

    const dir = capture.projectId
      ? path.join(this.root, 'projects', capture.projectId, 'assets')
      : this.capturesDir;
    fs.mkdirSync(dir, { recursive: true });
    const name = `录屏-${stamp()}.webm`;
    const target = path.join(dir, name);
    try {
      fs.renameSync(capture.file, target);
    } catch {
      fs.copyFileSync(capture.file, target);
      this.removeFile(capture.file);
    }
    return {
      ok: true,
      name,
      path: `file:///${target.replace(/\\/g, '/')}`,
      bytes: size,
      durationMs: Date.now() - capture.startedAt,
    };
  }

  /** 取消：丢掉临时分片，不留残片 */
  cancel(id: string): { ok: boolean } {
    const capture = this.sessions.get(id);
    if (!capture) return { ok: false };
    this.sessions.delete(id);
    this.removeFile(capture.file);
    return { ok: true };
  }

  listSessions(): { id: string; projectId: string; bytes: number; chunks: number }[] {
    return [...this.sessions.values()].map((item) => ({
      id: item.id,
      projectId: item.projectId,
      bytes: item.bytes,
      chunks: item.chunks,
    }));
  }

  /* ── 内部 ── */

  private removeFile(file: string): void {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 文件已不存在 */
    }
  }

  private pruneTemp(): void {
    try {
      if (!fs.existsSync(this.tempDir)) return;
      const now = Date.now();
      for (const name of fs.readdirSync(this.tempDir)) {
        const file = path.join(this.tempDir, name);
        try {
          if (now - fs.statSync(file).mtimeMs > TEMP_TTL) fs.unlinkSync(file);
        } catch {
          /* 单个文件失败不影响整体 */
        }
      }
    } catch {
      /* 临时目录不可用时忽略 */
    }
  }
}
