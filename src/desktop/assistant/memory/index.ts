/**
 * 记忆接线：runtime 只需要在这里调几个函数
 *
 *   组装本轮 task 前 → memoryBlockFor(...)  取回一段可直接拼进去的文本
 *   本轮跑完后       → trackTask / rememberTurn  把值得记的东西按确定性规则写进去
 *   会话首次运行     → hydrateShort(...)  用会话消息重建短期层
 *
 * 刻意不调模型：抽取规则是几条正则与工具名判定，可复算、可门禁断言。多调一次模型意味着
 * 每轮都多一次费用与 1–3 秒延迟，而「用户说了记住」「写了哪个文件」这类信号完全不需要模型。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { deriveKeys } from './compact.js';
import { recallBlock } from './recall.js';
import { MemoryStore } from './store.js';
import type { MemoryFact, MemoryKind, MemoryLimits, MemoryTurn, TaskState, TaskStep } from './types.js';

export { recallBlock } from './recall.js';
export { MemoryStore } from './store.js';
export { DEFAULT_MEMORY_LIMITS } from './types.js';
export type { MemoryFact, MemoryKind, MemoryLimits, MemoryTurn, TaskState, TaskStep } from './types.js';

/**
 * 抽取规则表：从上往下匹配，**每句只命中第一条**。
 * 这样「记住：不要冷色调」只写一条 pinned 偏好，不会又被"不要"记成第二条。
 *
 * 扩面的原则是**只收句式明确的话**，不收"我觉得还行"这类含糊评价：
 * 记错比漏记贵——错记会被召回进下一轮，把 Agent 越带越偏。
 */
interface ExtractRule {
  re: RegExp;
  kind: MemoryKind;
  weight: number;
  pinned: boolean;
}

const EXTRACT_RULES: ExtractRule[] = [
  // 显式要求长期记住
  {
    re: /记住|记一下|记下来|别忘了|以后都|以后不|今后|每次都要|一律|统一(?:用|按|成)|坚持|始终|永远/,
    kind: 'preference',
    weight: 0.9,
    pinned: true,
  },
  // 否定式硬约束：短剧里出现频率最高的一类要求，原实现漏掉了"不要"
  {
    re: /不要|别用|不能用|不许|不准|严禁|不得|避免|去掉|删掉|不再|不能出现/,
    kind: 'preference',
    weight: 0.85,
    pinned: false,
  },
  // 明确偏好句式：只认主谓清晰的，不收"我觉得还行"
  {
    re: /我希望|我想要|我倾向|我更倾向|宁愿|宁可|偏好|不太喜欢|不喜欢|最好不要|尽量不要/,
    kind: 'preference',
    weight: 0.8,
    pinned: false,
  },
  // 拍板与改口：改口也算拍板，新旧冲突由召回层按时间择一
  {
    re: /就叫|叫做|名字是|设定为|定为|定了|最终(?:用|选|定)|决定用|确定用|选用|采用|就用|改成|换成|改为|更新为|调整成/,
    kind: 'decision',
    weight: 0.85,
    pinned: false,
  },
  // 参数与出处：含可复算数值或位置，记下来才能跨会话复用
  {
    re: /\d+(?:\.\d+)?\s*(?:秒|分钟|帧|fps|px|%|dB|Hz|K|kb|mb)|分辨率|码率|画幅比|时长|素材在|路径是|文件夹是/,
    kind: 'fact',
    weight: 0.55,
    pinned: false,
  },
];

/**
 * 假否定：这些词看着像约束，其实是口头语或双重否定。
 * 「不要紧」「不得不」「别急」若被记成用户偏好，下次召回就会把一句客套话当成硬约束。
 */
const FALSE_NEGATIVE = /不要紧|别急|不得不用|不得不|不得了|不好意思|别客气|不再犹豫/;

/** 短于这个长度的句子基本没有信息量，"好的""继续"进库只会挤占召回预算 */
const MIN_SENTENCE = 6;
/** 单轮最多抽 3 条：粘贴一整段剧本时不该被拆成几十条记忆 */
const MAX_PER_TURN = 3;
/** 算「产出」的工具：只有这两个会真正改盘 */
const WRITE_TOOLS = new Set(['write_file', 'edit_file']);

/** 记忆库与 AssistantStore 同根：main.ts 里是 new AssistantStore(dataDir())，所以这里就是 <dataDir>/memory */
export function memoryDir(root: string): string {
  return path.join(root, 'memory');
}

/** 建库并做一次启动清理：合并重复、淘汰超限、归档旧任务，避免历史越攒越脏 */
export function createMemoryStore(root: string, limits?: Partial<MemoryLimits>): MemoryStore {
  const store = new MemoryStore({ dir: memoryDir(root), ...(limits ? { limits } : {}) });
  store.prune();
  return store;
}

/** 当前任务域：有活跃任务用任务 id，否则返回 undefined 表示「全库召回」 */
export function scopeOf(store: MemoryStore, sessionId: string): string | undefined {
  const task = store.listTasks(sessionId, 'active')[0];
  return task ? task.scope || task.id : undefined;
}

/**
 * 本轮该注入的记忆块
 * 有活跃任务时只在本任务域里召回（别的任务的角色设定不该串进来）；没有任务时全库召回，
 * 否则「上周说过的偏好」永远只能在本会话里生效。
 */
export function memoryBlockFor(store: MemoryStore, sessionId: string, query: string): string {
  return recallBlock(store, sessionId, query, scopeOf(store, sessionId));
}

/** 从会话消息重建短期层；已有短期层时不动，避免把正在累加的轮次冲掉 */
export function hydrateShort(
  store: MemoryStore,
  sessionId: string,
  messages: { role: string; content: string; createdAt: string }[],
): void {
  if (store.hasShort(sessionId)) return;
  const turns: MemoryTurn[] = messages
    .filter((message) => (message.role === 'user' || message.role === 'assistant') && message.content.trim())
    .map((message) => ({ role: message.role as 'user' | 'assistant', text: message.content, at: message.createdAt }));
  store.hydrateShort(sessionId, turns);
}

/** 工具调用是不是写盘、写的是哪个文件；不是写盘工具返回 null */
export function writeTarget(toolName: string, args: Record<string, unknown> | undefined): string | null {
  if (!WRITE_TOOLS.has(toolName)) return null;
  const target = args?.path;
  return typeof target === 'string' && target.trim() ? target.trim() : null;
}

/** 按句切分：只按句末标点切，逗号不切——「记住：主角叫沈砚，不要冷色调」是一条完整要求 */
function splitSentences(text: string): string[] {
  return text
    .split(/[。！？!?；;\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2);
}

export interface TurnMemoryInput {
  sessionId: string;
  /** 用户本轮原话 */
  userText: string;
  /** 本轮成功写入的文件（来自 write_file / edit_file 的成功事件） */
  wrotePaths?: string[];
}

/**
 * 本轮结束时的记忆抽取（不调模型）
 *
 * 规则优先级：偏好 > 决策。同一句里既有「记住」又有「叫」时按偏好处理并 pin 住，
 * 因为「记住」是更强的用户意图，pin 住之后才不会被淘汰掉。
 */
export function rememberTurn(store: MemoryStore, input: TurnMemoryInput): MemoryFact[] {
  const scope = scopeOf(store, input.sessionId) ?? input.sessionId;
  const facts: MemoryFact[] = [];

  let extracted = 0;
  for (const sentence of splitSentences(input.userText)) {
    if (extracted >= MAX_PER_TURN) break;
    const raw = sentence.trim();
    if (raw.length < MIN_SENTENCE) continue;
    if (FALSE_NEGATIVE.test(raw)) continue;
    const rule = EXTRACT_RULES.find((item) => item.re.test(raw));
    if (!rule) continue;
    // 入库时剥掉「记住：」「前面说错了，」这类前缀：留着它，召回出来像一条命令而不是一条事实
    const text = raw.replace(/^(记住|记一下|记下来|别忘了|前面说错了|说错了)[：:，,、]\s*/, '').trim() || raw;
    facts.push(
      store.remember({
        kind: rule.kind,
        text,
        keys: deriveKeys(text, store.limits.maxKeys),
        weight: rule.weight,
        scope,
        sessionId: input.sessionId,
        pinned: rule.pinned,
      }),
    );
    extracted += 1;
  }

  for (const file of input.wrotePaths ?? []) {
    facts.push(
      store.remember({
        kind: 'artifact',
        text: `本轮产出文件：${file}`,
        keys: deriveKeys(file, store.limits.maxKeys),
        // 0.6：产物路径本身很明确，但它记录的是「做过什么」，不该压过用户明说的偏好
        weight: 0.6,
        scope,
        sessionId: input.sessionId,
        pinned: false,
      }),
    );
  }
  return facts;
}

export interface TurnTaskInput {
  sessionId: string;
  /** 任务标题，取用户原话前若干字；同会话里标题相同视为同一任务 */
  title: string;
  /** 本轮已知的步骤与状态（同名步骤就地更新，不会重复追加） */
  steps?: { name: string; status: TaskStep['status'] }[];
  artifacts?: string[];
  status?: TaskState['status'];
}

/**
 * 中期任务状态的推进
 *
 * 只在「本轮真有产出或真有多步计划」时调用：没有产出的闲聊不该在任务表里留下一条永远 0/0 的空任务。
 */
export function trackTask(store: MemoryStore, input: TurnTaskInput): TaskState {
  const now = new Date().toISOString();
  const title = Array.from(input.title.replace(/\s+/g, ' ').trim()).slice(0, 24).join('') || '未命名任务';
  const existing = store
    .listTasks(input.sessionId)
    .find((task) => task.status !== 'done' && task.title === title);
  const id = existing?.id ?? `t_${crypto.randomUUID()}`;
  const steps: TaskStep[] = [
    ...(existing?.steps ?? []),
    ...(input.steps ?? [])
      .filter((step) => step.name)
      .map((step) => ({ name: step.name, status: step.status, at: now })),
  ];
  return store.upsertTask({
    id,
    sessionId: input.sessionId,
    title,
    status: input.status ?? 'active',
    steps,
    artifacts: [...(existing?.artifacts ?? []), ...(input.artifacts ?? [])],
    scope: existing?.scope || id,
  });
}
