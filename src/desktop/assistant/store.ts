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

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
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

export class AssistantStore {
  public readonly root: string;
  private readonly baseDir: string;
  private readonly sessionsDir: string;
  private readonly uploadsRoot: string;
  private readonly settingsFile: string;
  private readonly indexFile: string;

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
    const ids = this.readIndex() ?? this.scanSessionIds();
    writeJsonAtomic(this.sessionFile(id), session);
    writeJsonAtomic(this.indexFile, [id, ...ids.filter((item) => item !== id)]);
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
    Object.assign(message, rest);
    if (attachments !== undefined) message.attachments = attachments;
    if (events !== undefined) message.events = normalizeEvents(events);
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
    writeJsonAtomic(this.indexFile, ids.filter((item) => item !== safeId));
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
    if (!fs.existsSync(this.indexFile)) return null;
    try {
      const raw = readJson(this.indexFile);
      const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.sessions) ? raw.sessions : null;
      if (!list) throw new Error('会话索引必须是数组');
      return list
        .map((item) => (typeof item === 'string' ? item : isRecord(item) ? item.id : null))
        .filter(validId);
    } catch {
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
    if (!fs.existsSync(file)) return null;
    try {
      const raw = readJson(file);
      if (!isRecord(raw) || raw.id !== id || !Array.isArray(raw.messages)) throw new Error('会话 JSON 结构无效');
      const session = raw as unknown as AssistantSession;
      session.messages = session.messages.map((message) => ({
        ...message,
        attachments: Array.isArray(message.attachments) ? message.attachments : [],
        events: normalizeEvents(Array.isArray(message.events) ? message.events : []),
      }));
      return session;
    } catch {
      this.quarantine(file);
      return null;
    }
  }

  private saveSession(session: AssistantSession): void {
    writeJsonAtomic(this.sessionFile(session.id), session);
    const ids = this.readIndex() ?? this.scanSessionIds();
    writeJsonAtomic(this.indexFile, [session.id, ...ids.filter((id) => id !== session.id)]);
  }
}
