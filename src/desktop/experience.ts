/**
 * 经验库：让子 Agent 可自我学习进化。
 * - recordRun：每次作业把「不合格原因 + 修正做法 + 指标」追加到 experience/runs.jsonl；
 * - recall：下次同角色作业前，按角色/标签/问题类型打分召回成功修正经验；
 * - mineCandidates：同类修正成功 ≥3 次生成技能候选（默认禁用），人工采纳后才常驻；
 * - 黄金样本：一次通过的镜头提示词沉淀到项目 golden/shots.jsonl，供后续分镜参考。
 * 只写本地文件，不做在线学习，不改专家包。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Shot } from './actions.js';
import type { SkillLibrary } from './skills.js';

export interface ExperienceEntry {
  at: string;
  projectId: string;
  roleId: string;
  tags: string[];
  issues: string[];
  fixes: string[];
  fixed: boolean;
  metrics: { shots: number; firstPassRate: number; retries: number };
}

export interface RecallHit {
  roleId: string;
  issues: string[];
  fixes: string[];
  score: number;
}

const MAX_RUNS = 500;
const CANDIDATE_THRESHOLD = 3;

function runsFile(root: string): string {
  return path.join(root, 'experience', 'runs.jsonl');
}

export function readRuns(root: string): ExperienceEntry[] {
  try {
    return fs
      .readFileSync(runsFile(root), 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as ExperienceEntry);
  } catch {
    return [];
  }
}

export function recordRun(root: string, entry: ExperienceEntry): void {
  const file = runsFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const runs = [...readRuns(root), entry].slice(-MAX_RUNS);
  fs.writeFileSync(file, runs.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
}

/** 召回相似场景下的成功修正：角色匹配权重最高，其次是问题类型与题材标签 */
export function recall(root: string, query: { roleId: string; tags?: string[]; limit?: number }): RecallHit[] {
  const tags = (query.tags || []).map((tag) => tag.toLowerCase());
  const hits: RecallHit[] = [];
  for (const run of readRuns(root)) {
    if (!run.fixed || !run.fixes.length) continue;
    let score = 0;
    if (run.roleId === query.roleId) score += 2;
    const issueOverlap = run.issues.filter((issue) => tags.some((tag) => issue.toLowerCase().includes(tag))).length;
    score += issueOverlap * 1.5;
    const tagOverlap = run.tags.filter((tag) => tags.includes(tag.toLowerCase())).length;
    score += tagOverlap;
    if (score > 0) hits.push({ roleId: run.roleId, issues: run.issues, fixes: run.fixes, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, query.limit ?? 3);
}

export function recallText(hits: RecallHit[], limit = 600): string {
  if (!hits.length) return '';
  const text = hits
    .map((hit, index) => `经验 ${index + 1}（问题：${hit.issues.join('、') || '未记录'}）：${hit.fixes.join('；')}`)
    .join('\n');
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function slugify(text: string): string {
  const ascii = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii) return ascii.slice(0, 48);
  // 中文修正做法没有 ASCII 可提取时用简单散列保证 id 稳定
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return `x${hash.toString(36)}`;
}

export interface Candidate {
  id: string;
  issue: string;
  fix: string;
  successes: number;
}

/** 同一「问题类型 + 修正做法」成功 ≥3 次 → 生成/更新技能候选（enabled=false，待人工采纳） */
export function mineCandidates(root: string, skills: SkillLibrary): Candidate[] {
  const groups = new Map<string, Candidate>();
  for (const run of readRuns(root)) {
    if (!run.fixed) continue;
    for (const fix of run.fixes) {
      const issue = run.issues[0] || '通用';
      const key = `${issue}::${fix}`;
      const id = `learned-${slugify(key)}`;
      const existing = groups.get(key);
      if (existing) existing.successes += 1;
      else groups.set(key, { id, issue, fix, successes: 1 });
    }
  }
  const created: Candidate[] = [];
  for (const item of groups.values()) {
    if (item.successes < CANDIDATE_THRESHOLD) continue;
    const previous = skills.read(item.id);
    // 已采纳（enabled）的候选只更新来源计数，不改变启用状态
    skills.save({
      id: item.id,
      name: `进化：${item.issue} 修正`,
      desc: `进化候选 · 同类修正成功 ${item.successes} 次 · 采纳后常驻`,
      body: [
        `触发条件：出现「${item.issue}」类问题。`,
        `修正做法：${item.fix}`,
        `来源：经验库中 ${item.successes} 次成功修正（最近于 ${new Date().toISOString()} 汇总）。`,
      ].join('\n'),
      enabled: previous ? previous.enabled : false,
    });
    created.push(item);
  }
  return created;
}

/** 一次通过（未重拍）的镜头提示词沉淀为黄金样本 */
export function recordGolden(projectDir: string, shots: Shot[], retriedNos: Set<number>): number {
  const good = shots.filter((shot) => shot.image && !retriedNos.has(shot.no));
  if (!good.length) return 0;
  const file = path.join(projectDir, 'golden', 'shots.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = good
    .map((shot) => JSON.stringify({ at: new Date().toISOString(), no: shot.no, scene: shot.scene, prompt: shot.prompt, visual: shot.visual }))
    .join('\n');
  fs.appendFileSync(file, lines + '\n', 'utf8');
  return good.length;
}

export function goldenSamples(projectDir: string, limit = 2): string[] {
  try {
    const lines = fs
      .readFileSync(path.join(projectDir, 'golden', 'shots.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim());
    return lines
      .slice(-limit)
      .map((line) => {
        const item = JSON.parse(line) as { prompt?: string; visual?: string };
        return String(item.prompt || item.visual || '');
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function learnStats(root: string, skills: SkillLibrary): {
  runs: number;
  avgFirstPassRate: number;
  avgRetries: number;
  candidates: number;
  adopted: number;
} {
  const runs = readRuns(root);
  const learned = skills.list().filter((item) => item.id.startsWith('learned-'));
  const avg = (values: number[]) => (values.length ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(3)) : 0);
  return {
    runs: runs.length,
    avgFirstPassRate: avg(runs.map((run) => run.metrics.firstPassRate)),
    avgRetries: avg(runs.map((run) => run.metrics.retries)),
    candidates: learned.filter((item) => !item.enabled).length,
    adopted: learned.filter((item) => item.enabled).length,
  };
}
