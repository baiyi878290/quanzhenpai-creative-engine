import fs from 'node:fs';
import path from 'node:path';

export interface QzTeamMember {
  id: string;
  name: string;
  role: string;
  online: boolean;
}

export interface QzTeamTask {
  id: string;
  title: string;
  status: 'todo' | 'doing' | 'done';
  createdAt: string;
}

export interface QzTeamArtifact {
  id: string;
  name: string;
  kind: 'doc' | 'code' | 'file';
  createdAt: string;
}

export interface QzTeamMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface QzTeamCapability {
  model: string;
  temperature: number;
  tools: { web: boolean; shell: boolean };
}

export interface QzTeamState {
  name: string;
  owner: string;
  plan: string;
  members: QzTeamMember[];
  repo: { path: string; name: string } | null;
  repoCardSkipped: boolean;
  pinned: boolean;
  tasks: QzTeamTask[];
  artifacts: QzTeamArtifact[];
  messages: QzTeamMessage[];
  spec: string;
  capability: QzTeamCapability;
  im: { connected: boolean; channel: string };
  filter: { source: string; mode: 'Auto' | 'Manual' };
  updatedAt: string;
}

export const ASSISTANT_MEMBER_ID = 'assistant';
export const MAX_MESSAGES = 300;
export const MAX_SPEC = 8000;

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function defaultTeamState(): QzTeamState {
  return {
    name: '白的团队',
    owner: '白一',
    plan: 'Pro+',
    members: [{ id: ASSISTANT_MEMBER_ID, name: '团队助理', role: 'Super Agent', online: true }],
    repo: null,
    repoCardSkipped: false,
    pinned: true,
    tasks: [],
    artifacts: [],
    messages: [
      { id: 'm-welcome-1', role: 'assistant', text: '你好，欢迎来到白的团队，我是团队助理。', at: nowIso() },
      { id: 'm-welcome-2', role: 'assistant', text: '我可以帮你搭建一支 AI 团队，让不同角色分工干活。', at: nowIso() },
    ],
    spec: '',
    capability: { model: '', temperature: 0.2, tools: { web: false, shell: false } },
    im: { connected: false, channel: '未连接' },
    filter: { source: '由我发起', mode: 'Auto' },
    updatedAt: nowIso(),
  };
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

/** 逐字段归一到合法值：任何非法输入都回退默认，不抛错也不写坏数据 */
export function normalizeTeamState(raw: unknown): QzTeamState {
  const base = defaultTeamState();
  if (!raw || typeof raw !== 'object') return base;
  const data = raw as Record<string, unknown>;

  const membersRaw = Array.isArray(data.members) ? data.members : [];
  const members: QzTeamMember[] = [base.members[0]];
  for (const item of membersRaw) {
    const member = (item ?? {}) as Record<string, unknown>;
    const id = str(member.id, '');
    if (!id || id === ASSISTANT_MEMBER_ID) continue;
    if (members.some((m) => m.id === id)) continue;
    members.push({
      id,
      name: str(member.name, '未命名 Agent'),
      role: str(member.role, 'Agent'),
      online: member.online === true,
    });
  }

  const tasks = (Array.isArray(data.tasks) ? data.tasks : [])
    .map((item) => {
      const task = (item ?? {}) as Record<string, unknown>;
      const title = str(task.title, '');
      if (!title) return null;
      const status = task.status === 'doing' || task.status === 'done' ? task.status : 'todo';
      return { id: str(task.id, newId('t')), title, status, createdAt: str(task.createdAt, nowIso()) } as QzTeamTask;
    })
    .filter((task): task is QzTeamTask => task !== null);

  const artifacts = (Array.isArray(data.artifacts) ? data.artifacts : [])
    .map((item) => {
      const art = (item ?? {}) as Record<string, unknown>;
      const name = str(art.name, '');
      if (!name) return null;
      const kind = art.kind === 'code' || art.kind === 'file' ? art.kind : 'doc';
      return { id: str(art.id, newId('a')), name, kind, createdAt: str(art.createdAt, nowIso()) } as QzTeamArtifact;
    })
    .filter((art): art is QzTeamArtifact => art !== null);

  const messages = (Array.isArray(data.messages) ? data.messages : base.messages)
    .map((item) => {
      const msg = (item ?? {}) as Record<string, unknown>;
      const text = str(msg.text, '');
      if (!text) return null;
      return {
        id: str(msg.id, newId('m')),
        role: msg.role === 'user' ? 'user' : 'assistant',
        text,
        at: str(msg.at, nowIso()),
      } as QzTeamMessage;
    })
    .filter((msg): msg is QzTeamMessage => msg !== null)
    .slice(-MAX_MESSAGES);

  const repoRaw = data.repo as Record<string, unknown> | null | undefined;
  const repoPath = repoRaw ? str(repoRaw.path, '') : '';

  const cap = (data.capability ?? {}) as Record<string, unknown>;
  const tools = (cap.tools ?? {}) as Record<string, unknown>;
  const im = (data.im ?? {}) as Record<string, unknown>;
  const filter = (data.filter ?? {}) as Record<string, unknown>;

  return {
    name: str(data.name, base.name),
    owner: str(data.owner, base.owner),
    plan: str(data.plan, base.plan),
    members,
    repo: repoPath ? { path: repoPath, name: str(repoRaw?.name, path.basename(repoPath)) } : null,
    repoCardSkipped: data.repoCardSkipped === true,
    pinned: data.pinned !== false,
    tasks,
    artifacts,
    messages: messages.length ? messages : base.messages,
    spec: typeof data.spec === 'string' ? data.spec.slice(0, MAX_SPEC) : '',
    capability: {
      model: str(cap.model, ''),
      temperature: Number.isFinite(Number(cap.temperature)) ? Number(cap.temperature) : base.capability.temperature,
      tools: { web: tools.web === true, shell: tools.shell === true },
    },
    im: { connected: im.connected === true, channel: str(im.channel, base.im.channel) },
    filter: { source: str(filter.source, base.filter.source), mode: filter.mode === 'Manual' ? 'Manual' : 'Auto' },
    updatedAt: str(data.updatedAt, nowIso()),
  };
}

/** 团队数据：单文件原子写，读坏就回退默认，绝不把界面搞成不可加载 */
export class TeamStore {
  constructor(private readonly dir: string) {}

  get file(): string {
    return path.join(this.dir, 'team.json');
  }

  read(): QzTeamState {
    try {
      if (!fs.existsSync(this.file)) return defaultTeamState();
      return normalizeTeamState(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      return defaultTeamState();
    }
  }

  private write(state: QzTeamState): QzTeamState {
    const next: QzTeamState = { ...state, updatedAt: nowIso() };
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.file);
    return next;
  }

  save(patch: Partial<QzTeamState>): QzTeamState {
    const current = this.read();
    const merged = normalizeTeamState({ ...current, ...patch });
    return this.write(merged);
  }

  appendMessage(message: Omit<QzTeamMessage, 'id' | 'at'>): QzTeamState {
    const current = this.read();
    const next: QzTeamMessage = { ...message, id: newId('m'), at: nowIso() };
    return this.write({ ...current, messages: [...current.messages, next].slice(-MAX_MESSAGES) });
  }

  addMember(name: string): QzTeamState {
    const current = this.read();
    const member: QzTeamMember = { id: newId('ag'), name: name.trim() || '未命名 Agent', role: 'Agent', online: true };
    return this.write({ ...current, members: [...current.members, member] });
  }

  removeMember(id: string): QzTeamState {
    const current = this.read();
    if (id === ASSISTANT_MEMBER_ID) return current;
    return this.write({ ...current, members: current.members.filter((m) => m.id !== id) });
  }

  addTask(title: string): QzTeamState {
    const current = this.read();
    const task: QzTeamTask = { id: newId('t'), title: title.trim() || '未命名任务', status: 'todo', createdAt: nowIso() };
    return this.write({ ...current, tasks: [task, ...current.tasks] });
  }

  addArtifact(name: string, kind: QzTeamArtifact['kind']): QzTeamState {
    const current = this.read();
    const artifact: QzTeamArtifact = { id: newId('a'), name: name.trim() || '未命名产物', kind, createdAt: nowIso() };
    return this.write({ ...current, artifacts: [artifact, ...current.artifacts] });
  }
}
