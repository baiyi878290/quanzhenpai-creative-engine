import fs from 'node:fs';
import path from 'node:path';

export interface QzToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  output: string;
  durationMs: number;
}

export interface QzMessage {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  at: string;
  toolCalls?: QzToolCallRecord[];
  /** 本条消息产生的待审补丁 id，便于 UI 回看 */
  patchIds?: string[];
}

export interface QzSession {
  id: string;
  title: string;
  workspace: string | null;
  createdAt: string;
  updatedAt: string;
  messages: QzMessage[];
}

export interface QzSessionSummary {
  id: string;
  title: string;
  workspace: string | null;
  updatedAt: string;
  messageCount: number;
}

const MAX_MESSAGES = 400;
const MAX_SESSIONS = 200;

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 会话存储：一个会话一个 JSON 文件，直接扫目录列举。
 * 不用中心索引文件，避免「索引与文件不一致」这类只有并发时才暴露的故障。
 */
export class QzSessionStore {
  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  get root(): string {
    return this.dir;
  }

  private file(id: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`非法的会话 id：${id}`);
    return path.join(this.dir, `${id}.json`);
  }

  list(): QzSessionSummary[] {
    const out: QzSessionSummary[] = [];
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(this.dir, name);
      try {
        const s = JSON.parse(fs.readFileSync(full, 'utf8')) as QzSession;
        out.push({
          id: s.id,
          title: s.title,
          workspace: s.workspace ?? null,
          updatedAt: s.updatedAt,
          messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
        });
      } catch {
        // 单个会话损坏不影响其它会话的列举
      }
    }
    return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  create(input: { title?: string; workspace?: string | null } = {}): QzSession {
    const at = nowIso();
    const session: QzSession = {
      id: newId('s'),
      title: input.title?.trim() || '新的会话',
      workspace: input.workspace ?? null,
      createdAt: at,
      updatedAt: at,
      messages: [],
    };
    this.save(session);
    this.trim();
    return session;
  }

  get(id: string): QzSession | null {
    try {
      const file = this.file(id);
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8')) as QzSession;
    } catch {
      return null;
    }
  }

  save(session: QzSession): QzSession {
    const next: QzSession = {
      ...session,
      messages: session.messages.slice(-MAX_MESSAGES),
      updatedAt: nowIso(),
    };
    const file = this.file(next.id);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return next;
  }

  rename(id: string, title: string): QzSession | null {
    const s = this.get(id);
    if (!s) return null;
    s.title = title.trim() || s.title;
    return this.save(s);
  }

  remove(id: string): boolean {
    const file = this.file(id);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  append(id: string, message: Omit<QzMessage, 'id' | 'at'>): QzMessage | null {
    const s = this.get(id);
    if (!s) return null;
    const full: QzMessage = { ...message, id: newId('m'), at: nowIso() };
    s.messages.push(full);
    this.save(s);
    return full;
  }

  /** 会话总数超限时按 updatedAt 淘汰最旧的，返回删除数量 */
  trim(): number {
    const all = this.list();
    if (all.length <= MAX_SESSIONS) return 0;
    const doomed = all.slice(MAX_SESSIONS);
    for (const s of doomed) this.remove(s.id);
    return doomed.length;
  }
}
