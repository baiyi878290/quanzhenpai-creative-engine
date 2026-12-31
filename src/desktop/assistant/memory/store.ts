/**
 * MemoryStore：三层记忆的落盘与读取
 *
 * 落盘位置（与 AssistantStore 同根，路径由调用方给，绝不在类里自己造）：
 *   <dir>/facts.jsonl 长期事实，一行一条，追加写；只有 prune 时才整体重写
 *   <dir>/tasks.json  中期任务状态，条数少，整体原子写
 *   短期层不落盘，只在内存里，进程重启后由会话消息重建（原文在会话文件里，别存两份）
 *
 * 容错原则：读坏了不许让助手起不来。JSONL 坏行跳过并计数，tasks.json 坏则备份成 .bad 再重建空表。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ageDays, archiveTasks, commonRun, deriveKeys, distill, evict, mergePair, mergeSimilar, similarity } from './compact.js';
import {
  DEFAULT_MEMORY_LIMITS,
  RECENT_DAYS,
  STALE_DAYS,
  type MemoryFact,
  type MemoryKind,
  type MemoryLimits,
  type MemoryTurn,
  type TaskState,
  type TaskStep,
} from './types.js';

const MEMORY_KINDS: MemoryKind[] = ['preference', 'decision', 'fact', 'artifact'];
const STEP_STATUSES: TaskStep['status'][] = ['pending', 'doing', 'done'];
/** 跨任务域可见的记忆类型：用户偏好与拍板设定属于"作品级"，其余留在任务内 */
const CROSS_SCOPE_KINDS: ReadonlySet<MemoryKind> = new Set<MemoryKind>(['preference', 'decision']);
/** 改口信号：只有这些说法才该让旧设定降权，补充说明（"再亮一点"）不算 */
const REVISE_HINT = /改成|换成|改为|更新为|调整成|最终用|前面说错|说错了|定稿/;
/** 低于这个权重视为"已被改口替换的旧值"，召回时让位给新值 */
const SUPERSEDED_WEIGHT = 0.3;
/** 短期层单轮最多留多少字：短期层是上下文补丁不是存档，贴了整份剧本时只留开头【待实测】 */
const SHORT_TURN_MAX_CHARS = 4000;

export interface MemoryStoreOptions {
  dir: string;
  limits?: Partial<MemoryLimits>;
}

export interface RecallOptions {
  sessionId: string;
  scope?: string;
  limit?: number;
  budgetChars?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 与 AssistantStore.writeJsonAtomic 同一套做法：先写临时文件再 rename，避免半截 JSON */
function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

function toFact(raw: unknown): MemoryFact | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (!MEMORY_KINDS.includes(raw.kind as MemoryKind)) return null;
  if (typeof raw.text !== 'string' || !raw.text.trim()) return null;
  const fallback = new Date(0).toISOString();
  return {
    id: raw.id,
    kind: raw.kind as MemoryKind,
    text: raw.text,
    keys: Array.isArray(raw.keys) ? raw.keys.filter((key): key is string => typeof key === 'string') : [],
    weight: typeof raw.weight === 'number' && Number.isFinite(raw.weight) ? Math.min(1, Math.max(0, raw.weight)) : 0,
    scope: typeof raw.scope === 'string' && raw.scope ? raw.scope : 'unknown',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : fallback,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : fallback,
    hits: typeof raw.hits === 'number' && Number.isFinite(raw.hits) ? raw.hits : 0,
    pinned: raw.pinned === true,
  };
}

function toStep(raw: unknown, at: string): TaskStep | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || !raw.name) return null;
  const status = STEP_STATUSES.includes(raw.status as TaskStep['status']) ? (raw.status as TaskStep['status']) : 'pending';
  return { name: raw.name, status, at: typeof raw.at === 'string' ? raw.at : at };
}

function toTask(raw: unknown): TaskState | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.title !== 'string') return null;
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString();
  const status = raw.status === 'active' || raw.status === 'done' || raw.status === 'paused' ? raw.status : 'active';
  return {
    id: raw.id,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    title: raw.title,
    status,
    steps: Array.isArray(raw.steps) ? raw.steps.map((step) => toStep(step, updatedAt)).filter((step): step is TaskStep => Boolean(step)) : [],
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts.filter((item): item is string => typeof item === 'string') : [],
    scope: typeof raw.scope === 'string' && raw.scope ? raw.scope : raw.id,
    updatedAt,
  };
}

/** 关键词命中数：按最长公共子串 ≥2 字判断，中文换个说法也能召回 */
function hitCount(fact: MemoryFact, lowerQuery: string): number {
  return (
    fact.keys.filter((key) => key && commonRun(key.toLowerCase(), lowerQuery) >= 2).length +
    (fact.text.length >= 2 && lowerQuery.includes(fact.text.toLowerCase()) ? 1 : 0)
  );
}

/**
 * 单条事实的召回分
 *
 * 公式：关键词命中数 × 3 + 类型权重（preference/decision 各 +2）+ 时间衰减（7 天内 +1 / 30 天以上 −1）
 *       + 命中史 × 0.5
 * 与本轮完全无关且不是用户明令记住的事实直接归零：宁可少给，也不要往上下文里灌无关旧事。
 * pinned 的兜底 0.5 是为了让「三天前记住的偏好」在过期后仍然能被带回来。
 */
function scoreFact(fact: MemoryFact, query: string, now: Date): number {
  const text = (query || '').toLowerCase();
  const keyHits = hitCount(fact, text);
  const kindBoost = fact.kind === 'preference' || fact.kind === 'decision' ? 2 : 0;
  const days = ageDays(fact.updatedAt, now);
  const decay = days <= RECENT_DAYS ? 1 : days >= STALE_DAYS ? -1 : 0;
  const history = fact.hits * 0.5;

  if (keyHits > 0) return keyHits * 3 + kindBoost + decay + history;
  return fact.pinned ? Math.max(0.5, kindBoost + decay + history) : 0;
}

function mergeSteps(previous: TaskStep[], next: TaskStep[], maxSteps: number): TaskStep[] {
  const merged = previous.map((step) => ({ ...step }));
  for (const step of next) {
    const hit = merged.find((item) => item.name === step.name);
    if (hit) {
      hit.status = step.status;
      hit.at = step.at;
    } else {
      merged.push({ ...step });
    }
  }
  return merged.slice(-maxSteps);
}

export class MemoryStore {
  public readonly dir: string;
  public readonly limits: MemoryLimits;
  private readonly factsFile: string;
  private readonly tasksFile: string;
  private facts: MemoryFact[] = [];
  private tasks: TaskState[] = [];
  /** 上一次写记忆的时间戳（毫秒）：时间戳既是排序键也是冲突择一的依据，必须单调 */
  private lastStamp = 0;
  private readonly short = new Map<string, MemoryTurn[]>();
  private badFactLines = 0;

  constructor(options: MemoryStoreOptions) {
    this.dir = path.resolve(options.dir);
    this.limits = { ...DEFAULT_MEMORY_LIMITS, ...(options.limits ?? {}) };
    this.factsFile = path.join(this.dir, 'facts.jsonl');
    this.tasksFile = path.join(this.dir, 'tasks.json');
    fs.mkdirSync(this.dir, { recursive: true });
    this.loadFacts();
    this.loadTasks();
  }

  /** JSONL 里被跳过的坏行数：坏行只影响那一条，不影响整库 */
  get corruptLines(): number {
    return this.badFactLines;
  }

  // ---------- 长期事实 ----------

  remember(input: Omit<MemoryFact, 'id' | 'createdAt' | 'updatedAt' | 'hits'>): MemoryFact {
    // 同一毫秒内连写两条会让"谁更新"失去依据，召回时就可能留下旧的那条，所以强制 +1ms
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    const now = new Date(this.lastStamp).toISOString();
    const text = this.clipText(input.text);
    if (!text) throw new Error('记忆文本不能为空');
    const scope = (input.scope || '').trim() || input.sessionId;
    const draft: MemoryFact = {
      id: `m_${crypto.randomUUID()}`,
      kind: input.kind,
      text,
      keys: [...new Set(input.keys.map((key) => key.trim()).filter(Boolean))].slice(0, this.limits.maxKeys),
      weight: Math.min(1, Math.max(0, Number(input.weight) || 0)),
      scope,
      sessionId: input.sessionId,
      createdAt: now,
      updatedAt: now,
      hits: 0,
      pinned: Boolean(input.pinned),
    };

    const same = this.facts.find(
      (fact) => fact.scope === draft.scope && similarity(fact.text, draft.text) >= this.limits.similarity,
    );
    if (same) {
      // 同一件事又被说了一遍算一次确认：hits +1，措辞换成最新那版，id 与 createdAt 跟最早那条
      const merged = mergePair({ ...draft, hits: 1 }, same, this.limits.maxKeys);
      this.facts[this.facts.indexOf(same)] = merged;
      this.appendFact(merged);
      return merged;
    }
    // 只有「改口」才压低旧值：「我希望再亮一点」这类补充不该动旧设定的权重
    if (REVISE_HINT.test(draft.text) && (draft.kind === 'preference' || draft.kind === 'decision')) {
      for (const old of this.facts) {
        if (old.scope !== draft.scope) continue;
        if (old.kind !== 'preference' && old.kind !== 'decision') continue;
        if (commonRun(old.text, draft.text) < 2) continue;
        // 改口后旧值不再是"明令"：必须取消 pinned，否则 pinned 兜底会让错误旧值反超新值
        const decayed = { ...old, weight: Math.max(0.1, old.weight * 0.3), pinned: false };
        if (old.pinned) draft.pinned = true;
        this.facts[this.facts.indexOf(old)] = decayed;
        this.appendFact(decayed);
      }
    }
    this.facts.push(draft);
    this.appendFact(draft);
    return draft;
  }

  /** 只查不改：调用它是纯读取，命中计数由 touch 负责，这样同一 query 两次调用结果一致 */
  recall(query: string, opts: RecallOptions): MemoryFact[] {
    const now = new Date();
    const limit = Math.max(0, opts.limit ?? this.limits.recallLimit);
    const budget = Math.max(0, opts.budgetChars ?? this.limits.recallBudgetChars);
    if (!limit || !budget) return [];

    // 跨域可见的两类：用户明说的偏好、拍板的设定。下一集必须知道「主角叫沈砚」，
    // 否则"跨任务保持一致性"就是句空话；任务内推导的 fact 与产物 artifact 仍严格留在本域。
    const pool = opts.scope
      ? this.facts.filter(
          (fact) => fact.scope === opts.scope || fact.pinned || CROSS_SCOPE_KINDS.has(fact.kind),
        )
      : this.facts;
    // 被改口压到 0.3 以下的旧设定不再召回：它和新值共享同一个主题标签，
    // 一起注入只会让模型拿到两个互相打脸的取值（「16:9」与「9:16」就是实测撞到的）
    const isSetting = (fact: MemoryFact) => fact.kind === 'preference' || fact.kind === 'decision';
    const usable = pool.filter((fact) => {
      if (!isSetting(fact) || fact.weight >= SUPERSEDED_WEIGHT) return true;
      return !pool.some(
        (other) =>
          other !== fact &&
          isSetting(other) &&
          other.weight >= 0.5 &&
          other.keys.some((key) => fact.keys.includes(key)),
      );
    });
    const scored = usable
      .map((fact) => ({ fact, score: scoreFact(fact, query, now), hit: hitCount(fact, (query || '').toLowerCase()) }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          // 同分时本会话自己的事实优先，避免别的会话的旧事实抢位
          Number(b.fact.sessionId === opts.sessionId) - Number(a.fact.sessionId === opts.sessionId) ||
          b.fact.updatedAt.localeCompare(a.fact.updatedAt) ||
          a.fact.id.localeCompare(b.fact.id),
      );

    const picked: MemoryFact[] = [];
    let used = 0;
    let filler = 0;
    for (const item of scored) {
      if (picked.length >= limit) break;
      // 零命中的 pinned 只在"一条命中都没有"时补 1 条兜底：
      // 有命中还硬塞旧事，会把名额和预算花在本轮用不上的信息上
      if (!item.hit && (filler >= 1 || picked.length > 0)) continue;
      // 一行「- 用户偏好：…（3 天前，已召回 2 次）」的固定开销按 24 字估
      const cost = item.fact.text.length + 24;
      if (used + cost > budget) continue; // 超预算就整条少放，不截半句
      picked.push(item.fact);
      used += cost;
    }
    return picked;
  }

  /**
   * 记一次真实召回
   *
   * 故意不动 updatedAt：召回次数和「这条事实有多新」是两件事，混在一起会让时间衰减失效，
   * 被召回过的旧事实就永远淘汰不掉。
   */
  touch(ids: string[]): void {
    if (!ids.length) return;
    const wanted = new Set(ids);
    for (const fact of this.facts) {
      if (!wanted.has(fact.id)) continue;
      fact.hits += 1;
      this.appendFact(fact);
    }
  }

  // ---------- 中期任务 ----------

  upsertTask(task: Omit<TaskState, 'updatedAt'>): TaskState {
    const now = new Date().toISOString();
    const steps = task.steps
      .map((step) => toStep(step, now))
      .filter((step): step is TaskStep => Boolean(step))
      .slice(-this.limits.maxSteps);
    const artifacts = [...new Set(task.artifacts.filter(Boolean))].slice(-this.limits.maxArtifacts);
    const title = task.title.trim() || '未命名任务';
    const scope = (task.scope || '').trim() || task.id;

    const existing = this.tasks.find((item) => item.id === task.id);
    if (existing) {
      existing.title = title;
      existing.status = task.status;
      existing.scope = scope;
      existing.steps = mergeSteps(existing.steps, steps, this.limits.maxSteps);
      existing.artifacts = [...new Set([...existing.artifacts, ...artifacts])].slice(-this.limits.maxArtifacts);
      existing.updatedAt = now;
      this.saveTasks();
      return existing;
    }

    const created: TaskState = {
      id: task.id,
      sessionId: task.sessionId,
      title,
      status: task.status,
      steps,
      artifacts,
      scope,
      updatedAt: now,
    };
    this.tasks.push(created);
    this.saveTasks();
    return created;
  }

  setStep(taskId: string, step: string, status: TaskStep['status']): void {
    const task = this.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    const now = new Date().toISOString();
    const name = step.trim();
    if (!name) throw new Error('步骤名不能为空');
    const hit = task.steps.find((item) => item.name === name);
    if (hit) {
      hit.status = status;
      hit.at = now;
    } else {
      task.steps.push({ name, status, at: now });
    }
    if (task.steps.length > this.limits.maxSteps) task.steps = task.steps.slice(-this.limits.maxSteps);
    task.updatedAt = now;
    this.saveTasks();
  }

  listTasks(sessionId: string, status?: TaskState['status']): TaskState[] {
    return this.tasks
      .filter((task) => task.sessionId === sessionId && (!status || task.status === status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ---------- 短期层 ----------

  hasShort(sessionId: string): boolean {
    return this.short.has(sessionId);
  }

  /** 从会话消息重建短期层：进程重启后内存是空的，原文在会话文件里，数最后 maxTurns 条即可 */
  hydrateShort(sessionId: string, turns: MemoryTurn[]): void {
    if (this.short.has(sessionId)) return;
    this.short.set(
      sessionId,
      turns.slice(-this.limits.maxTurns).map((turn) => ({
        role: turn.role,
        text: turn.text.slice(0, SHORT_TURN_MAX_CHARS),
        at: turn.at,
      })),
    );
  }

  appendTurn(sessionId: string, role: MemoryTurn['role'], text: string, at?: string): void {
    const body = (text || '').trim();
    if (!body) return;
    const list = [
      ...(this.short.get(sessionId) ?? []),
      { role, text: body.slice(0, SHORT_TURN_MAX_CHARS), at: at ?? new Date().toISOString() },
    ];
    const { kept, distilled } = distill(list, this.limits);
    this.short.set(sessionId, kept);
    // 蒸馏出来的硬信息立刻沉到长期层，否则窗口一滑就没了
    for (const sentence of distilled) {
      this.remember({
        kind: 'fact',
        text: sentence,
        keys: deriveKeys(sentence, this.limits.maxKeys),
        // 0.4：脱离上下文的单句，可信度低于用户明说的偏好，但仍高于纯噪声【待实测】
        weight: 0.4,
        scope: sessionId,
        sessionId,
        pinned: false,
      });
    }
  }

  shortTurns(sessionId: string): MemoryTurn[] {
    return [...(this.short.get(sessionId) ?? [])];
  }

  // ---------- 清理 ----------

  /** 合并 → 淘汰 → 归档，最后把 facts.jsonl 整体重写一次（这是唯一允许重写它的时机） */
  prune(now: Date = new Date()): { merged: number; evicted: number; archived: number } {
    const mergedResult = mergeSimilar(this.facts, now, this.limits);
    const evictedResult = evict(mergedResult.facts, this.limits, now);
    const archivedResult = archiveTasks(this.tasks, now, this.limits);

    this.facts = evictedResult.facts;
    this.tasks = archivedResult.tasks;
    this.rewriteFacts();
    this.saveTasks();
    return {
      merged: mergedResult.merged,
      evicted: evictedResult.evicted,
      archived: archivedResult.archived,
    };
  }

  stats(): { facts: number; tasks: number; shortTurns: number } {
    let shortTurns = 0;
    for (const turns of this.short.values()) shortTurns += turns.length;
    return { facts: this.facts.length, tasks: this.tasks.length, shortTurns };
  }

  // ---------- 内部 ----------

  private clipText(text: string): string {
    const value = (text || '').replace(/\s+/g, ' ').trim();
    if (value.length <= this.limits.maxFactChars) return value;
    return `${value.slice(0, this.limits.maxFactChars - 1)}…`;
  }

  private appendFact(fact: MemoryFact): void {
    fs.mkdirSync(this.dir, { recursive: true });
    // 单行追加：不重写整表，崩溃最多丢最后一行；同 id 多行在加载时以后写的为准
    fs.appendFileSync(this.factsFile, `${JSON.stringify(fact)}\n`, 'utf8');
  }

  private rewriteFacts(): void {
    const body = this.facts.map((fact) => JSON.stringify(fact)).join('\n');
    writeAtomic(this.factsFile, body ? `${body}\n` : '');
  }

  private saveTasks(): void {
    writeAtomic(this.tasksFile, JSON.stringify(this.tasks, null, 2));
  }

  private loadFacts(): void {
    if (!fs.existsSync(this.factsFile)) return;
    let raw = '';
    try {
      raw = fs.readFileSync(this.factsFile, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      return;
    }
    const byId = new Map<string, MemoryFact>();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.badFactLines += 1;
        continue;
      }
      const fact = toFact(parsed);
      if (!fact) {
        this.badFactLines += 1;
        continue;
      }
      byId.set(fact.id, fact);
    }
    this.facts = [...byId.values()];
  }

  private loadTasks(): void {
    if (!fs.existsSync(this.tasksFile)) return;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.tasksFile, 'utf8').replace(/^\uFEFF/, ''));
      const list = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.tasks)
          ? parsed.tasks
          : null;
      if (!list) throw new Error('tasks.json 根节点必须是数组');
      this.tasks = list.map(toTask).filter((task): task is TaskState => Boolean(task));
    } catch {
      // 坏文件留证据并让位：用户还能从 .bad 里捞出原文，助手不至于因为一张任务表起不来
      this.quarantineTasks();
      this.tasks = [];
    }
  }

  private quarantineTasks(): void {
    if (!fs.existsSync(this.tasksFile)) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = `${this.tasksFile}.bad-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
    try {
      fs.renameSync(this.tasksFile, target);
    } catch {
      /* 改名失败也不能挡住启动 */
    }
  }
}
