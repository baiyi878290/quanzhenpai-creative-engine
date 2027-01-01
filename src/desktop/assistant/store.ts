import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTO_TITLE_MAX_CHARS,
  DEFAULT_ASSISTANT_SETTINGS,
  MAX_EVENTS_PER_MESSAGE,
  MAX_TOOL_OUTPUT_CHARS,
} from './config.js';
import type {
  AssistantCreateInput,
  AssistantMessage,
  AssistantMessageInput,
  AssistantMessagePatch,
  AssistantRunEvent,
  AssistantSession,
  AssistantSettings,
  AssistantSettingsPatch,
} from './types.js';

function writeJsonAtomicText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

function writeJsonAtomic(file: string, data: unknown): void {
  writeJsonAtomicText(file, JSON.stringify(data, null, 2));
}

/** 文件版本戳：大小 + 修改时间，用来判断内存副本是否还能用 */
function fileStamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return '';
  }
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id) && id !== 'index';
}

function truncateToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  const marker = `\n…[工具输出已截断：原文共 ${output.length} 字符]…\n`;
  const available = MAX_TOOL_OUTPUT_CHARS - marker.length;
  const headLength = Math.ceil(available / 2);
  const tailLength = Math.floor(available / 2);
  return output.slice(0, headLength) + marker + output.slice(output.length - tailLength);
}

function normalizeEvents(events: AssistantRunEvent[]): AssistantRunEvent[] {
  return events.slice(0, MAX_EVENTS_PER_MESSAGE).map((event) =>
    event.type === 'tool.finished' ? { ...event, output: truncateToolOutput(event.output) } : { ...event },
  );
}

function defaultSettings(): AssistantSettings {
  return {
    ...DEFAULT_ASSISTANT_SETTINGS,
    autoGenerate: { ...DEFAULT_ASSISTANT_SETTINGS.autoGenerate },
    notifications: { ...DEFAULT_ASSISTANT_SETTINGS.notifications },
  };
}

function mergeSettings(value: unknown): AssistantSettings {
  const defaults = defaultSettings();
  if (!isRecord(value)) return defaults;
  const autoGenerate = isRecord(value.autoGenerate) ? value.autoGenerate : {};
  const notifications = isRecord(value.notifications) ? value.notifications : {};
  return {
    ...defaults,
    ...value,
    version: 1,
    autoGenerate: { ...defaults.autoGenerate, ...autoGenerate },
    notifications: { ...defaults.notifications, ...notifications },
  } as AssistantSettings;
}

/** 会话副本：缓存里的对象不能直接交给调用方，否则跨调用持有的引用会绕过写盘造成状态分叉 */
function cloneSession(session: AssistantSession): AssistantSession {
  return {
    ...session,
    messages: session.messages.map((message) => ({
      ...message,
      attachments: message.attachments.map((item) => ({ ...item })),
      events: message.events.map((event) => ({ ...event })),
    })),
  };
}

export class AssistantStore {
  public readonly root: string;
  private readonly baseDir: string;
  private readonly sessionsDir: string;
  private readonly uploadsRoot: string;
  private readonly settingsFile: string;
  private readonly indexFile: string;
  /** 文件 → 上次写入的文本：内容没变就不重复写盘（流式输出时同样的内容会被反复保存） */
  private readonly written = new Map<string, string>();
  /** 写入后落盘的版本戳：文件被外部改过时缓存失效，避免误跳过必要的写 */
  private readonly writtenStamp = new Map<string, string>();
  /** 会话内存副本：stat 戳没变就不再读盘、不再解析整份 JSON */
  private readonly sessionCache = new Map<string, { stamp: string; session: AssistantSession }>();
  private indexCache: { stamp: string; ids: string[] } | null = null;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.baseDir = path.join(this.root, 'assistant');
    this.sessionsDir = path.join(this.baseDir, 'sessions');
    this.uploadsRoot = path.join(this.baseDir, 'uploads');
    this.settingsFile = path.join(this.baseDir, 'settings.json');
    this.indexFile = path.join(this.sessionsDir, 'index.json');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.uploadsRoot, { recursive: true });
  }

  create(input: AssistantCreateInput = {}): AssistantSession {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const title = input.title?.trim() || '新对话';
    const session: AssistantSession = {
      id,
      title,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      createdAt: now,
      updatedAt: now,
      summary: '',
      messages: [],
      ...(input.title?.trim() ? { titleLocked: true } : {}),
    };
    this.saveSession(session);
    return session;
  }

  get(id: string): AssistantSession | null {
    return this.readSession(this.safeId(id));
  }

  list(query?: string): AssistantSession[] {
    const indexed = this.readIndex();
    const ids = indexed ?? this.scanSessionIds();
    const sessions: AssistantSession[] = [];
    for (const id of ids) {
      const session = this.readSession(id);
      if (session) sessions.push(session);
    }
    const validIds = sessions.map((session) => session.id);
    if (indexed === null || validIds.length !== ids.length) writeJsonAtomic(this.indexFile, validIds);

    const needle = query?.trim().toLocaleLowerCase();
    const filtered = needle
      ? sessions.filter((session) => {
          const haystack = [
            session.title,
            session.summary,
            session.projectId ?? '',
            ...session.messages.map((message) => message.content),
          ]
            .join('\n')
            .toLocaleLowerCase();
          return haystack.includes(needle);
        })
      : sessions;
    return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  appendMessage(sessionId: string, input: AssistantMessageInput): AssistantMessage | null {
    const session = this.readSession(this.safeId(sessionId));
    if (!session) return null;
    const now = new Date().toISOString();
    const hasUserMessage = session.messages.some((message) => message.role === 'user');
    const message: AssistantMessage = {
      id: input.id || crypto.randomUUID(),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      role: input.role,
      content: input.content,
      status: input.status ?? 'done',
      createdAt: input.createdAt ?? now,
      ...(input.model !== undefined ? { model: input.model } : {}),
      attachments: input.attachments ?? [],
      events: normalizeEvents(input.events ?? []),
    };
    session.messages.push(message);
    if (input.role === 'user' && !hasUserMessage && !session.titleLocked) {
      session.title = Array.from(input.content.trim()).slice(0, AUTO_TITLE_MAX_CHARS).join('') || '新对话';
    }
    session.updatedAt = now;
    this.saveSession(session);
    return message;
  }

  updateMessage(sessionId: string, messageId: string, patch: AssistantMessagePatch): AssistantMessage | null {
    const session = this.readSession(this.safeId(sessionId));
    if (!session) return null;
    const message = session.messages.find((item) => item.id === messageId);
    if (!message) return null;
    const { events, attachments, ...rest } = patch;
    const nextEvents = events === undefined ? undefined : normalizeEvents(events);
    // 内容完全没变化时直接返回：流式输出会把同一状态反复提交，此时推进 updatedAt 只会带来一次全量写盘
    const sameRest = Object.entries(rest).every(
      ([key, value]) => (message as unknown as Record<string, unknown>)[key] === value,
    );
    const sameAttachments = attachments === undefined
      || JSON.stringify(message.attachments) === JSON.stringify(attachments);
    const sameEvents = nextEvents === undefined || JSON.stringify(message.events) === JSON.stringify(nextEvents);
    if (sameRest && sameAttachments && sameEvents) return message;
    Object.assign(message, rest);
    if (attachments !== undefined) message.attachments = attachments;
    if (nextEvents !== undefined) message.events = nextEvents;
    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return message;
  }

  rename(id: string, title: string): AssistantSession | null {
    const session = this.readSession(this.safeId(id));
    if (!session) return null;
    const nextTitle = title.trim();
    if (!nextTitle) throw new Error('会话标题不能为空');
    session.title = nextTitle;
    session.titleLocked = true;
    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return session;
  }

  setSummary(id: string, summary: string): AssistantSession | null {
    const session = this.readSession(this.safeId(id));
    if (!session) return null;
    session.summary = summary.slice(0, 4000);
    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return session;
  }

  setProject(id: string, projectId?: string): AssistantSession | null {
    const session = this.readSession(this.safeId(id));
    if (!session) return null;
    if (projectId) session.projectId = projectId;
    else delete session.projectId;
    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return session;
  }

  remove(id: string): boolean {
    const safeId = this.safeId(id);
    const file = this.sessionFile(safeId);
    const uploads = this.uploadPath(safeId);
    const existed = fs.existsSync(file);
    fs.rmSync(file, { force: true });
    fs.rmSync(uploads, { recursive: true, force: true });
    const ids = this.readIndex() ?? this.scanSessionIds();
    const next = ids.filter((item) => item !== safeId);
    this.writeJsonIfChanged(this.indexFile, next);
    this.indexCache = { stamp: fileStamp(this.indexFile), ids: next };
    this.sessionCache.delete(safeId);
    this.written.delete(file);
    this.writtenStamp.delete(file);
    if (this.getSettings().activeSessionId === safeId) this.saveSettings({ activeSessionId: '' });
    return existed;
  }

  getSettings(): AssistantSettings {
    if (!fs.existsSync(this.settingsFile)) return defaultSettings();
    try {
      const raw = readJson(this.settingsFile);
      if (!isRecord(raw)) throw new Error('设置 JSON 根节点必须是对象');
      return mergeSettings(raw);
    } catch {
      this.quarantine(this.settingsFile);
      const settings = defaultSettings();
      writeJsonAtomic(this.settingsFile, settings);
      return settings;
    }
  }

  saveSettings(patch: AssistantSettingsPatch): AssistantSettings {
    const current = this.getSettings();
    const next = mergeSettings({
      ...current,
      ...patch,
      autoGenerate: { ...current.autoGenerate, ...patch.autoGenerate },
      notifications: { ...current.notifications, ...patch.notifications },
    });
    writeJsonAtomic(this.settingsFile, next);
    return next;
  }

  setActiveSession(id: string | null): AssistantSettings {
    const activeSessionId = id ? this.safeId(id) : '';
    return this.saveSettings({ activeSessionId });
  }

  uploadDir(sessionId: string): string {
    const dir = this.uploadPath(this.safeId(sessionId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 导入会话：用调用方给定的 id 覆盖写盘（id 仍要过 safeId 边界检查，不接受任意路径） */
  adopt(session: AssistantSession): AssistantSession {
    const id = this.safeId(String(session && session.id));
    const next: AssistantSession = { ...session, id };
    this.saveSession(next);
    return cloneSession(next);
  }

  private safeId(id: string): string {
    if (!validId(id)) throw new Error(`非法会话 id：${String(id)}`);
    return id;
  }

  private assertInRoot(target: string): string {
    const resolved = path.resolve(target);
    const relative = path.relative(this.root, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Assistant 路径超出数据根目录');
    }
    return resolved;
  }

  private sessionFile(id: string): string {
    return this.assertInRoot(path.join(this.sessionsDir, `${id}.json`));
  }

  private uploadPath(id: string): string {
    return this.assertInRoot(path.join(this.uploadsRoot, id));
  }

  private quarantine(file: string): void {
    if (!fs.existsSync(file)) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = this.assertInRoot(`${file}.corrupt-${stamp}-${crypto.randomBytes(3).toString('hex')}`);
    fs.renameSync(file, target);
  }

  private readIndex(): string[] | null {
    const stamp = fileStamp(this.indexFile);
    if (!stamp) return null;
    if (this.indexCache && this.indexCache.stamp === stamp) return this.indexCache.ids.slice();
    try {
      const raw = readJson(this.indexFile);
      const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.sessions) ? raw.sessions : null;
      if (!list) throw new Error('会话索引必须是数组');
      const ids = list
        .map((item) => (typeof item === 'string' ? item : isRecord(item) ? item.id : null))
        .filter(validId);
      this.indexCache = { stamp, ids };
      return ids.slice();
    } catch {
      this.indexCache = null;
      this.quarantine(this.indexFile);
      return null;
    }
  }

  private scanSessionIds(): string[] {
    try {
      return fs
        .readdirSync(this.sessionsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name !== 'index.json' && /^[A-Za-z0-9_-]+\.json$/.test(entry.name))
        .map((entry) => entry.name.slice(0, -'.json'.length));
    } catch {
      return [];
    }
  }

  private readSession(id: string): AssistantSession | null {
    const file = this.sessionFile(id);
    const stamp = fileStamp(file);
    if (!stamp) {
      this.sessionCache.delete(id);
      return null;
    }
    const cached = this.sessionCache.get(id);
    if (cached && cached.stamp === stamp) return cloneSession(cached.session);
    try {
      const raw = readJson(file);
      if (!isRecord(raw) || raw.id !== id || !Array.isArray(raw.messages)) throw new Error('会话 JSON 结构无效');
      const session = raw as unknown as AssistantSession;
      session.messages = session.messages.map((message) => ({
        ...message,
        attachments: Array.isArray(message.attachments) ? message.attachments : [],
        events: normalizeEvents(Array.isArray(message.events) ? message.events : []),
      }));
      this.sessionCache.set(id, { stamp, session: cloneSession(session) });
      return session;
    } catch {
      this.sessionCache.delete(id);
      this.quarantine(file);
      return null;
    }
  }

  /** 内容与上次写入一致时跳过写盘；同一次运行里流式更新会把相同内容反复提交 */
  private writeJsonIfChanged(file: string, data: unknown): void {
    const text = JSON.stringify(data, null, 2);
    if (this.written.get(file) === text && this.writtenStamp.get(file) === fileStamp(file)) return;
    writeJsonAtomicText(file, text);
    this.written.set(file, text);
    this.writtenStamp.set(file, fileStamp(file));
  }

  private saveSession(session: AssistantSession): void {
    const file = this.sessionFile(session.id);
    this.writeJsonIfChanged(file, session);
    this.sessionCache.set(session.id, { stamp: fileStamp(file), session: cloneSession(session) });
    const ids = this.readIndex() ?? this.scanSessionIds();
    const next = [session.id, ...ids.filter((id) => id !== session.id)];
    this.writeJsonIfChanged(this.indexFile, next);
    this.indexCache = { stamp: fileStamp(this.indexFile), ids: next };
  }
}
