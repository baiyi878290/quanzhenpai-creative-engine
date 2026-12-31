/**
 * 召回：把「与本轮相关、此前已确认」的事实渲染成一段可直接拼进 task 的文本
 *
 * 为什么要渲染成固定格式而不是丢 JSON：这段文字会和岗位注入、知识预读一起挤在 task 里，
 * 模型对它只有一次扫读的机会。表头写清「不是本轮新要求」，避免模型把历史偏好当成新指令重做一遍。
 */
import { ageDays } from './compact.js';
import type { MemoryStore } from './store.js';
import type { MemoryFact, MemoryKind, TaskState } from './types.js';

const KIND_LABEL: Record<MemoryKind, string> = {
  preference: '用户偏好',
  decision: '已定事实',
  fact: '已确认',
  artifact: '已产出',
};

const HEADER = '[记忆召回] 与本轮相关、此前已确认的信息（不是本轮新要求）：';

/** 任务标题最长显示多少字：标题取自用户原话，太长会把这一行撑成一整段 */
const TASK_TITLE_MAX = 24;

function ageText(iso: string, now: Date): string {
  const days = Math.floor(ageDays(iso, now));
  if (days <= 0) return '今天';
  if (days < 30) return `${days} 天前`;
  return `${Math.floor(days / 30)} 个月前`;
}

/**
 * 一行一条事实，末尾统一以右括号收口
 * 括号里放时间与召回史，是给模型判断「这条还算不算数」的依据。
 */
function factLine(fact: MemoryFact, now: Date): string {
  const body = fact.text.trim().replace(/[。！？]+$/, '');
  const history = fact.hits > 0 ? `，已召回 ${fact.hits} 次` : '';
  return `- ${KIND_LABEL[fact.kind]}：${body}（${ageText(fact.updatedAt, now)}${history}）`;
}

function taskLine(task: TaskState): string {
  const done = task.steps.filter((step) => step.status === 'done').length;
  const status = task.status === 'active' ? '进行中' : task.status === 'paused' ? '已暂停' : '已完成';
  const title = Array.from(task.title).slice(0, TASK_TITLE_MAX).join('');
  // 只报最近 3 个产物：产物的用途是「让模型知道已经做到哪」，不是完整清单
  const artifacts = task.artifacts.slice(-3);
  return `[任务状态] 当前任务《${title}》${status}：已完 ${done}/${task.steps.length} 步${
    artifacts.length ? `，产物 ${artifacts.join('、')}` : ''
  }`;
}

/**
 * 冲突择一：同一 kind 下若两条记忆的关键词有交集，只保留最近更新的那条。
 * 不做这一步，「不要冷色调」和「改成暖色调」会同时被召回，模型收到的是自相矛盾的两句话——
 * 这正是"前后逻辑矛盾"最常见的来源。
 */
function dropSuperseded(facts: MemoryFact[]): MemoryFact[] {
  const kept: MemoryFact[] = [];
  const isSetting = (kind: MemoryKind) => kind === 'preference' || kind === 'decision';
  for (const fact of facts) {
    // 只有"设定类"才有改口冲突；参数、产物是并列事实，共享"参数"标签不代表互相取代
    if (!isSetting(fact.kind)) {
      kept.push(fact);
      continue;
    }
    const clash = kept.findIndex(
      (other) => isSetting(other.kind) && other.keys.some((key) => fact.keys.includes(key)),
    );
    if (clash === -1) {
      kept.push(fact);
      continue;
    }
    if (fact.updatedAt > kept[clash].updatedAt) kept[clash] = fact;
  }
  return kept;
}

/**
 * @param scope 任务域；传 undefined 表示全库召回（没有活跃任务时用，偏好才能跨会话生效）
 * @returns 可直接拼进 task 的文本；无命中返回空串（不输出「没有记忆」这类废话）
 */
export function recallBlock(store: MemoryStore, sessionId: string, query: string, scope?: string): string {
  const now = new Date();
  const facts = dropSuperseded(store.recall(query, { sessionId, ...(scope ? { scope } : {}) }));
  // 只有真正注入了才算一次召回；召回打分本身是纯函数，两次同参数必须给同样的结果
  if (facts.length) store.touch(facts.map((fact) => fact.id));

  const task = store.listTasks(sessionId, 'active')[0];
  const parts: string[] = [];
  if (facts.length) parts.push(HEADER, ...facts.map((fact) => factLine(fact, now)));
  if (task) parts.push(taskLine(task));
  return parts.join('\n');
}
