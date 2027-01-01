/**
 * 记忆的清理与合并：全部是纯函数，同样的输入永远得到同样的输出
 *
 * 为什么要单独一个文件而不是塞进 store：清理规则是「记忆能不能长期用得住」的判据来源，
 * 一旦混进读写盘逻辑就只能靠集成测试观察，出了问题也说不清是哪一步吃掉了信息。
 * 这里只做数据变换，store 只负责持久化与调用时机。
 */
import {
  DEFAULT_MEMORY_LIMITS,
  EVICT_DECAY_PER_DAY,
  type MemoryFact,
  type MemoryLimits,
  type MemoryTurn,
  type TaskState,
} from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 否定词：蒸馏时这些句子必须留下来，它们是最容易被截断吃掉的那类信息 */
const NEGATION = /不许|不要|不准|不能|别|禁止|不得|必须|一定要/;
/** 数字：帧数、秒数、条数这类硬指标，丢了就得回头问用户 */
const NUMBER = /\d|[一二三四五六七八九十百千万半]+(秒|分钟|分|小时|天|周|月|年|帧|个|条|张|遍|次|人|字)/;
/** 专有名词：引号/书名号里的名字、英文标识与文件名 */
const PROPER = /[《「“"『][^》」”"』]{1,20}[》」”"』]|\b[A-Za-z][A-Za-z0-9_.-]{1,}\b/;

/** 归一化：丢掉标点与空白，只留可比对的字符，避免「不要冷色调。」与「不要冷色调」被判成不同 */
function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text: string): Set<string> {
  const chars = Array.from(normalize(text));
  const out = new Set<string>();
  if (chars.length === 1) out.add(chars[0]);
  for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  return out;
}

/** 字符二元组 Jaccard；中文没有空格切词，二元组是最省钱又够用的近似 */
export function similarity(a: string, b: string): number {
  if (!a.trim() || !b.trim()) return 0;
  const left = bigrams(a);
  const right = bigrams(b);
  let inter = 0;
  for (const gram of left) if (right.has(gram)) inter += 1;
  const union = left.size + right.size - inter;
  return union > 0 ? inter / union : 0;
}

export function ageDays(iso: string, now: Date): number {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return 0;
  return Math.max(0, (now.getTime() - time) / DAY_MS);
}

/**
 * 把较旧的一条并进较新的一条
 *
 * id 故意跟最早那条：facts.jsonl 是追加写，合并后的版本必须能和旧行对上 id 才能覆盖，
 * 否则重启加载会把一次合并读成两条。
 */
export function mergePair(newer: MemoryFact, older: MemoryFact, maxKeys = DEFAULT_MEMORY_LIMITS.maxKeys): MemoryFact {
  return {
    ...newer,
    id: older.id,
    createdAt: older.createdAt,
    updatedAt: newer.updatedAt,
    keys: [...new Set([...newer.keys, ...older.keys])].slice(0, maxKeys),
    weight: Math.max(newer.weight, older.weight),
    hits: newer.hits + older.hits,
    pinned: newer.pinned || older.pinned,
  };
}

/**
 * 同 scope 且文本相似度 ≥ limits.similarity 的合并
 * @param _now 不参与判定，保留参数位以便与 evict/archiveTasks 同形；合并不会刷新 updatedAt，
 *             否则每轮 prune 都在给所有事实「续命」，时间衰减就失效了
 */
export function mergeSimilar(
  facts: MemoryFact[],
  _now: Date,
  limits: MemoryLimits = DEFAULT_MEMORY_LIMITS,
): { facts: MemoryFact[]; merged: number } {
  const byScope = new Map<string, MemoryFact[]>();
  for (const fact of facts) {
    const group = byScope.get(fact.scope);
    if (group) group.push(fact);
    else byScope.set(fact.scope, [fact]);
  }

  let merged = 0;
  const kept: MemoryFact[] = [];
  for (const group of byScope.values()) {
    // 按创建时间从旧到新过一遍：后来的措辞覆盖先前的，id 与 createdAt 保持最早那条
    const ordered = [...group].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const out: MemoryFact[] = [];
    for (const fact of ordered) {
      const hitIndex = out.findIndex((item) => similarity(item.text, fact.text) >= limits.similarity);
      if (hitIndex < 0) {
        out.push(fact);
        continue;
      }
      out[hitIndex] = mergePair(fact, out[hitIndex], limits.maxKeys);
      merged += 1;
    }
    kept.push(...out);
  }
  return { facts: kept, merged };
}

/** 超上限时按 (weight + hits×0.5 − 天数×0.02) 升序淘汰；pinned 永不淘汰 */
export function evict(
  facts: MemoryFact[],
  limits: MemoryLimits,
  now: Date,
): { facts: MemoryFact[]; evicted: number } {
  const overflow = facts.length - limits.maxFacts;
  if (overflow <= 0) return { facts, evicted: 0 };

  const candidates = facts
    .filter((fact) => !fact.pinned)
    .map((fact) => ({
      id: fact.id,
      score: fact.weight + fact.hits * 0.5 - ageDays(fact.updatedAt, now) * EVICT_DECAY_PER_DAY,
    }))
    .sort((a, b) => a.score - b.score);

  const dropped = new Set(candidates.slice(0, overflow).map((item) => item.id));
  return { facts: facts.filter((fact) => !dropped.has(fact.id)), evicted: dropped.size };
}

/** done 且 updatedAt 超过 limits.archiveDays 的任务移出活跃表（活跃表只装「还要接着干」的） */
export function archiveTasks(
  tasks: TaskState[],
  now: Date,
  limits: MemoryLimits = DEFAULT_MEMORY_LIMITS,
): { tasks: TaskState[]; archived: number } {
  const cutoff = now.getTime() - limits.archiveDays * DAY_MS;
  const kept = tasks.filter((task) => {
    if (task.status !== 'done') return true;
    const time = Date.parse(task.updatedAt);
    return !Number.isFinite(time) || time >= cutoff;
  });
  return { tasks: kept, archived: tasks.length - kept.length };
}

function splitSentences(text: string): string[] {
  return text
    .split(/[。！？!?；;\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 4);
}

/** 硬信息判定：含数字 / 否定词 / 专有名词的句子才值得留成事实 */
export function isHardSentence(sentence: string): boolean {
  return NEGATION.test(sentence) || NUMBER.test(sentence) || PROPER.test(sentence);
}

/**
 * 短期蒸馏：超 maxTurns 时把最老的若干轮压成事实句
 *
 * 不截断、不拼接：只挑出含数字/否定词/专有名词的完整句子，句子集本身就是压缩结果。
 * 这样「7 秒」「不许改台词」这类硬约束不会因为窗口滑动而消失。
 *
 * **只从用户原话里抽**：助手自己的回复也会进短期窗口，但它的措辞可能被工具输出（网页、
 * MCP 返回值）带偏。若让它复述的句子沉淀成长期事实，就形成「外部内容 → 助手复述 →
 * 跨会话记忆」的投毒链。事实只能来自用户说过的话。
 */
export function distill(
  turns: MemoryTurn[],
  limits: MemoryLimits = DEFAULT_MEMORY_LIMITS,
): { kept: MemoryTurn[]; distilled: string[] } {
  if (turns.length <= limits.maxTurns) return { kept: turns, distilled: [] };

  const older = turns.slice(0, turns.length - limits.maxTurns);
  const kept = turns.slice(turns.length - limits.maxTurns);
  const distilled: string[] = [];
  const seen = new Set<string>();

  for (const turn of older) {
    if (turn.role !== 'user') continue;
    for (const sentence of splitSentences(turn.text)) {
      if (!isHardSentence(sentence)) continue;
      // 超过单条上限的句子直接放弃：宁可不收，也不留半句
      if (sentence.length + 1 > limits.maxFactChars) continue;
      const text = sentence.endsWith('。') ? sentence : `${sentence}。`;
      const mark = normalize(text);
      if (seen.has(mark)) continue;
      seen.add(mark);
      distilled.push(text);
    }
  }
  return { kept, distilled: distilled.slice(0, limits.maxTurns * 2) };
}

/** 指令词：抽中文实义片段前先删掉它们，否则会把"以后都""我希望"当成关键词 */
const INSTRUCTION_WORDS =
  /记住|记一下|记下来|别忘了|以后都|以后不|以后|今后|每次都要|每次|一律|统一(?:用|按|成|叫)|坚持|始终|永远|不要|不许|不准|严禁|不得|不能用|不能出现|别用|避免|去掉|删掉|不再|我希望|我想要|我倾向|我更倾向|宁愿|宁可|偏好|不太喜欢|不喜欢|最好不要|尽量不要|就叫|叫做|名字是|设定为|定为|定了|最终(?:用|选|定)|决定用|确定用|选用|采用|就用|改成|换成|改为|更新为|调整成|这个|那个|我们|帮我|请|一下|一点|还是|可以|需要|的话|整体|这块|左右|大约|前面说错了/g;

/**
 * 最长公共子串长度（按字）
 *
 * 召回不能用 includes：中文换个说法就匹配不上——实测里「冷色调」召不回「色调怎么定」，
 * 结果召回退化成"只召回 pinned"，看着在跑，其实没起作用。
 */
export function commonRun(a: string, b: string): number {
  if (!a || !b) return 0;
  let best = 0;
  let prev: number[] = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const cur: number[] = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

/**
 * 主题标签：给事实补一个"领域"关键词
 *
 * 纯字面匹配的死角：「画幅比例用多少」与「最终用 9:16」零重合，再好的关键词也召不回。
 * 加一层有限领域标签，让同义不同词的提问也能命中——标签是写死的几类，不引入语义模型。
 */
const TOPIC_TAGS: Array<{ re: RegExp; tag: string }> = [
  { re: /画幅|比例|竖屏|横屏|\d+:\d+|1080x1920|2160x3840/, tag: '画幅' },
  { re: /色调|色温|冷色|暖色|偏暖|偏冷|橘|蓝调|打光|曝光/, tag: '色调' },
  { re: /时长|秒|帧率|fps|分辨率|像素|码率|大小|体积/, tag: '参数' },
  { re: /主角|女主|男主|人物|角色|就叫|名字|年龄|职业/, tag: '人物' },
  { re: /台词|对白|配音|口音|方言/, tag: '台词' },
  { re: /分镜|镜头|镜号|景别|运镜|机位/, tag: '分镜' },
];

/**
 * 从一句话里抽召回关键词
 *
 * 顺序即优先级：引号里的名字最可靠，其次是「叫/设定为/统一用」后面紧跟的取值，
 * 再次是否定词后面的对象（「不要冷色调」→ 冷色调），最后才是英文标识与文件名。
 */
export function deriveKeys(text: string, maxKeys = DEFAULT_MEMORY_LIMITS.maxKeys): string[] {
  const keys = new Set<string>();
  const push = (raw: string | undefined): void => {
    if (!raw) return;
    const key = raw.trim().replace(/^[的了吧呢，,。、：:]+|[的了吧呢，,。、：:]+$/g, '');
    if (key.length >= 2 && key.length <= 20) keys.add(key);
  };

  for (const match of text.matchAll(/[《「“"'『]([^》」”"'』]{1,20})[》」”"'』]/g)) push(match[1]);
  for (const match of text.matchAll(
    /(?:就叫|叫做|叫|名字是|设定为|设定成|设为|统一用|统一叫|改成|主角是|已经定了|定为)([\u4e00-\u9fa5A-Za-z0-9_]{1,12})/g,
  )) push(match[1]);
  for (const match of text.matchAll(
    /(?:不要|不许|不准|不用|别用|别|禁止|避免|必须|一定要|一律)([\u4e00-\u9fa5A-Za-z0-9_]{2,12})/g,
  )) push(match[1]);
  for (const match of text.matchAll(/[A-Za-z0-9_./-]*[A-Za-z][A-Za-z0-9_./-]*/g)) push(match[0]);
  // 数字+单位与画幅比：参数类事实的唯一抓手。没有这些 key，"7 秒"永远匹配不上"时长多少"
  for (const match of text.matchAll(/\d+(?:\.\d+)?\s*(?:秒|帧|fps|px|%|dB|Hz|k|万|字)/g)) {
    push(match[0].replace(/\s+/g, ''));
  }
  for (const match of text.matchAll(/\d+:\d+/g)) push(match[0]);
  // 中文实义片段：去掉指令词后剩下的 2–6 字块。中文短句除此之外产不出任何 key
  const stripped = text.replace(INSTRUCTION_WORDS, ' ');
  for (const match of stripped.matchAll(/[\u4e00-\u9fa5]{2,6}/g)) push(match[0]);
  for (const { re, tag } of TOPIC_TAGS) {
    if (re.test(text)) keys.add(tag);
  }

  return [...keys].slice(0, maxKeys);
}
