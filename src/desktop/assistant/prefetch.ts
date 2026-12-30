/**
 * 知识库预读（方案 B）：按任务关键词从剧组包的 references/knowledge-router.md 路由表里
 * 取 1–2 份最相关规范，截取前若干行注入本轮上下文。
 * 目的：不依赖模型"自觉去 search_knowledge"，让知识库在普通对话里真正被用上。
 * 失败一律静默降级（返回空串），不影响主流程。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Pack } from '../../pack/loader.js';

const ROUTER = 'references/knowledge-router.md';
const MAX_ROWS = 2;
const MAX_LINES = 50;
const MAX_CHARS = 9000;

interface Row {
  keywords: string[];
  files: string[];
}

function parseRouter(text: string): Row[] {
  const rows: Row[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const keywordCell = cells[1];
    const fileCell = cells[2];
    if (!keywordCell || keywordCell.includes('关键词')) continue;
    const files = [...fileCell.matchAll(/`([^`]+\.md)`/g)].map((m) => m[1]);
    if (!files.length) continue;
    const keywords = keywordCell
      .split('/')
      .map((item) => item.trim())
      .filter(Boolean);
    if (keywords.length) rows.push({ keywords, files });
  }
  return rows;
}

/** 返回可直接拼进 task 的预读片段；无命中返回空串 */
export function prefetchKnowledge(pack: Pack | null, task: string): string {
  if (!pack || !task) return '';
  const routerFile = path.join(pack.root, ROUTER);
  if (!fs.existsSync(routerFile)) return '';

  let rows: Row[];
  try {
    rows = parseRouter(fs.readFileSync(routerFile, 'utf8'));
  } catch {
    return '';
  }

  const scored = rows
    .map((row) => ({ row, score: row.keywords.filter((kw) => task.includes(kw)).length }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  // 每行只取首个文件：一行代表一个场景，取多份会挤占上下文并降低针对性
  const picked: string[] = [];
  for (const { row } of scored) {
    if (picked.length >= MAX_ROWS) break;
    const file = row.files[0];
    if (!file || picked.includes(file)) continue;
    if (!fs.existsSync(path.join(pack.root, 'references', file))) continue;
    picked.push(file);
  }
  if (!picked.length) return '';

  const parts = picked.map((file) => {
    let lines: string[];
    try {
      lines = fs.readFileSync(path.join(pack.root, 'references', file), 'utf8').split(/\r?\n/);
    } catch {
      return '';
    }
    const body = lines.slice(0, MAX_LINES).join('\n');
    const more =
      lines.length > MAX_LINES
        ? `\n…（共 ${lines.length} 行，需要更多用 read_knowledge path=references/${file} offset=${MAX_LINES}）`
        : '';
    return `### references/${file}\n${body}${more}`;
  });

  let text = parts.filter(Boolean).join('\n\n');
  if (!text) return '';
  if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS)}\n…（预读已截断）`;
  return [
    '[知识库预读] 按任务关键词自动取自剧组包，只作参考；不够再用 search_knowledge / read_knowledge。',
    '',
    text,
  ].join('\n');
}
