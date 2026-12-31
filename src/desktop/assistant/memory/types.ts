/**
 * 三层记忆的数据结构
 *
 * 为什么按三层切：现在的会话里只有 messages 和 prepareHistory 的截断式摘要，
 * 真实使用中会同时踩两个坑——「这个任务做到第几步、产出了哪些文件」无处存放，
 * 「上周说过的偏好」在新会话里彻底丢失。按生命周期切开后各层职责才不重叠：
 *
 *   长期 facts 跨会话、跨任务都成立的事实（偏好 / 决策 / 已确认 / 已产出）
 *   中期 tasks 任务级状态（步骤、产物），跟着任务推进就地更新，不随会话结束消失
 *   短期 turns 当前会话最近若干轮原话，只在内存里，用来补近因窗口之外的一点上下文
 */

export type MemoryKind = 'preference' | 'decision' | 'fact' | 'artifact';

export interface MemoryFact {
  id: string;
  kind: MemoryKind;
  /** 一句话事实，必须是可独立读懂的中文，不超过 maxFactChars 字 */
  text: string;
  /** 召回用关键词（角色名、文件名、术语） */
  keys: string[];
  /** 0–1，用户明说的偏好/决策给高权重 */
  weight: number;
  /** 任务域：有活跃任务时是任务 id，否则是 sessionId；见 index.ts 的 scopeOf */
  scope: string;
  /** 来源会话 */
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  /** 被召回次数，用于淘汰打分 */
  hits: number;
  /** 用户显式要求记住的，永不淘汰，且不依赖关键词命中也会被召回 */
  pinned: boolean;
}

export interface TaskStep {
  name: string;
  status: 'pending' | 'doing' | 'done';
  at: string;
}

export interface TaskState {
  id: string;
  sessionId: string;
  title: string;
  status: 'active' | 'paused' | 'done';
  steps: TaskStep[];
  /** 已产出文件路径 */
  artifacts: string[];
  scope: string;
  updatedAt: string;
}

/** 短期层的一轮：只存必要字段，避免把 attachments/events 整包扛在内存里 */
export interface MemoryTurn {
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface MemoryLimits {
  /** 长期事实总数上限 */
  maxFacts: number;
  /** 短期层保留轮数，超出即蒸馏 */
  maxTurns: number;
  /** 单次召回最多条数 */
  recallLimit: number;
  /** 单次召回注入的字符预算 */
  recallBudgetChars: number;
  /** 文本相似度合并阈值（字符二元组 Jaccard） */
  similarity: number;
  /** 已完成任务在活跃表里再留几天 */
  archiveDays: number;
  /** 单条事实最大字数 */
  maxFactChars: number;
  /** 单条事实最多关键词数 */
  maxKeys: number;
  /** 单个任务最多保留步骤数 */
  maxSteps: number;
  /** 单个任务最多保留产物数 */
  maxArtifacts: number;
}

/**
 * 默认限额与依据
 *
 * - maxFacts 500：按单条 ≤200 字估，满表约 10 万字 ≈ 25k token，占默认 contextBudget
 *   120000 的 20% 左右；但召回只取 6 条，满表对上下文没有实际压力，这个数是「磁盘与
 *   prune 耗时」的折中。【待实测】真实用户的年积累量。
 * - maxTurns 12：对齐 DEFAULT_ASSISTANT_SETTINGS.recentMessages（也是 12）。两套窗口
 *   用同一个数，避免「近因窗口保留 12 条、短期记忆却保留 40 轮」这种互相矛盾的配置。
 * - recallLimit 6 / recallBudgetChars 1200：6 条、每条约 40–60 字 ≈ 300 字，留足余量
 *   给任务状态行。【待实测】6 条是否够、1200 是否浪费。
 * - similarity 0.85：需求给定值，不另拍。
 * - archiveDays 7：需求给定值。一周内用户还可能回看「刚做完的任务」，一周后只留结论。
 * - maxFactChars 200：需求给定值。超过 200 字的「事实」通常已经该拆成两条。
 * - maxKeys 8 / maxSteps 20 / maxArtifacts 30：防止单条记录无界膨胀【待实测】。
 */
export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  maxFacts: 500,
  maxTurns: 12,
  recallLimit: 6,
  recallBudgetChars: 1200,
  similarity: 0.85,
  archiveDays: 7,
  maxFactChars: 200,
  maxKeys: 8,
  maxSteps: 20,
  maxArtifacts: 30,
};

/** 召回打分：7 天内算「新鲜」，加 1 分；30 天以上算「陈旧」，减 1 分【待实测】 */
export const RECENT_DAYS = 7;
export const STALE_DAYS = 30;
/** 淘汰打分里每过一天扣的分：一天 0.02，一年 7.3 分，足以让一年前的低权重噪声沉底【待实测】 */
export const EVICT_DECAY_PER_DAY = 0.02;
