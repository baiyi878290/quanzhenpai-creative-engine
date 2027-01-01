/**
 * 知识库预读（方案 B）：按任务关键词从剧组包的 references/knowledge-router.md 路由表里
 * 取 1–2 份最相关规范，截取前若干行注入本轮上下文。
 * 目的：不依赖模型"自觉去 search_knowledge"，让知识库在普通对话里真正被用上。
 * 失败一律静默降级（返回空串），不影响主流程。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Pack } from '../../pack/loader.js';
import { stripNegated, routeRole } from './route.js';

const ROUTER = 'references/knowledge-router.md';
/** 结构索引（ST-1）：话里没有任何路由表术语时，按"结构形态"再检索一次。见 KD-R 报告 P0-1 */
const STRUCTURE_ROUTER = 'references/structure-index.md';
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

/** 路由表与参考文档在连续对话里会被反复读取，按「大小+修改时间」缓存，内容变了自动失效 */
const fileCache = new Map<string, { stamp: string; text: string }>();

function readCached(file: string): string {
  let stamp = '';
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return '';
  }
  const hit = fileCache.get(file);
  if (hit && hit.stamp === stamp) return hit.text;
  const text = fs.readFileSync(file, 'utf8');
  fileCache.set(file, { stamp, text });
  return text;
}

/** 通用词：计量、泛化、情态。它们几乎出现在任何一句创作指令里，不能用来决定"取哪一行"。
 *
 * 起因（KD-Q 压测）：A4「把一次呼吸写成一场戏，**全片**只有呼吸声」被"呼吸"带去剪辑库、
 * B2「把拓扑学的不动点定理拍成一场**追逐**」被"追逐"带去动作导演库——
 * 真正的专业词（不动点定理 / 呼吸声）没有落点，落点全由泛化词决定。
 *
 * 规则（与用户要求的 P0 一致）：**一行只靠通用词命中时，整行不计分**（score=0）；
 * 有专业词命中时，通用词只按 0.5 加权。这样"只有一个机位"仍能取到 shot-grammar（机位是专业词），
 * 但"全片只有一个"这种纯泛化表述不会把任何库拉进来。 */
const GENERIC_KEYWORDS = new Set([
  '全片', '全部', '整个', '一场', '一段', '一句', '一次', '一个', '两个', '三个', '四个',
  '一分钟', '三分钟', '五分钟', '十分钟', '十年', '三秒', '8 秒', '5 秒', '10 秒',
  '只有', '不许', '不准', '不能', '不要', '怎么', '如何', '要拍', '拍成', '做成',
]);

/** 岗位兜底映射：判到岗、但主路由与结构索引都没取到库时，注入该岗主库。
 *
 * 起因（KD-R 的 Q-07–Q-10）：C1「三秒钟一个镜头不许有人」、C3「所有人背对镜头」、
 * C4「完全静止的镜头」都**判岗正确**（director），但注入 0 字——判岗靠"镜头"这类泛词命中，
 * 取库靠库路由词，两套词表不一致，中间就断了。
 *
 * 设计约束：
 * - 只收**高判频 + 主库明确**的岗；未列出的岗**不兜底**——宁可零注入，也不注错库。
 * - 每岗只给 1 份主库：兜底是"别空手"，不是"给全量"，给多会挤占上下文并诱导偏读。
 * - 这份映射与主理人卡 §5.2「知识库路由与否决权」表保持同源，改那边要回来同步这里。 */
const ROLE_FALLBACK: Record<string, string> = {
  'director': 'mise-en-scene.md',
  'executive-director': 'genre-direction.md',
  'storyboard-director': 'shot-grammar.md',
  'head-writer': 'storycraft-structure.md',
  'script-doctor': 'storycraft-scene-revision.md',
  'acting-coach': 'acting-performance.md',
  'action-director': 'action-design.md',
  'choreographer': 'staging-solver.md',
  'cinematographer': 'lighting-gear-library.md',
  'art-director': 'period-design.md',
  'costume-designer': 'period-design.md',
  'colorist': 'color-science.md',
  'editing-director': 'editing-rhythm.md',
  'senior-editor': 'editing-judgment.md',
  'clip-editor': 'editing-judgment.md',
  'sound-designer': 'sound-music.md',
  'composer': 'sound-music.md',
  'qc-supervisor': 'qc-sampling.md',
  'prompt-engineer': 'model-prompt-matrix.md',
  'line-producer': 'producing-legal.md',
  'supervising-producer': 'project-evaluation.md',
  'continuity-supervisor': 'spatial-continuity.md',
  'dialect-coach': 'dialect-phonology.md',
};

/** 限量前缀：词被"没有 / 只有 / 一句 / 不超过"修饰时，它是**约束**不是**需求**，不计分。
 *
 * 起因（KD-R 的 R-01/R-02，两条都不合格）：
 * - A1「排一场**没有台词**的夫妻争吵」→ "台词"命中台词可读性库，取来 `table-read-generability`；
 * - C2「全片**只有一句台词**，必须正好落在第 47 秒」→ 同样被"台词"带去该库。
 * 用户说的是"台词要少 / 台词要卡点"，不是在问"台词怎么写才顺"。
 *
 * 与 stripNegated 的分工：否定剥离管"不要 X"（用户明确排斥 X），本表管"没有 / 只有 X"
 * （X 是被限量的语境条件）。两者都不改变注入给模型的原话，只影响取库。 */
const LIMIT_PREFIX = [
  '没有', '没', '只有', '仅', '不超过', '不到', '唯一', '一句', '一个字', '无声', '默', '零',
];

/** 该关键词的**每一次**出现是否都被限量词修饰；只要有一处未被修饰，仍按正常命中 */
function isLimited(text: string, kw: string): boolean {
  let from = 0;
  let found = false;
  for (;;) {
    const i = text.indexOf(kw, from);
    if (i < 0) return found;          // 全部出现都被限量 → true；一次都没出现 → false
    found = true;
    const before = text.slice(Math.max(0, i - 4), i);
    if (!LIMIT_PREFIX.some((p) => before.includes(p))) return false;  // 有一处未被限量 → 正常命中
    from = i + kw.length;
  }
}

/** 返回可直接拼进 task 的预读片段；无命中返回空串 */
export function prefetchKnowledge(pack: Pack | null, task: string): string {
  if (!pack || !task) return '';
  const routerFile = path.join(pack.root, ROUTER);
  if (!fs.existsSync(routerFile)) return '';

  let rows: Row[];
  try {
    rows = parseRouter(readCached(routerFile));
  } catch {
    return '';
  }

  // 与 route.ts 同一套否定剥离：「不要云海」不能因为出现"云海"就取来云海库
  const matchable = stripNegated(task).text || task;

  /** 打分：专业词 1 分、通用词 0.5 分；**没有专业词命中时整行不计分**（见 GENERIC_KEYWORDS 注释）。
   * 用加权而不是计数，是为了让"两个专业词"稳定压过"一个专业词 + 三个通用词"。 */
  const pick = (rowSet: Row[]): string[] => {
    const scored = rowSet
      .map((row) => {
        const hits = row.keywords.filter((kw) => matchable.includes(kw) && !isLimited(matchable, kw));
        const strong = hits.filter((kw) => !GENERIC_KEYWORDS.has(kw)).length;
        const weak = hits.length - strong;
        return { row, score: strong === 0 ? 0 : strong + weak * 0.5, strong };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || b.strong - a.strong);
    // 每行只取首个文件：一行代表一个场景，取多份会挤占上下文并降低针对性
    const out: string[] = [];
    for (const { row } of scored) {
      if (out.length >= MAX_ROWS) break;
      const file = row.files[0];
      if (!file || out.includes(file)) continue;
      if (!fs.existsSync(path.join(pack.root, 'references', file))) continue;
      out.push(file);
    }
    return out;
  };

  // ① 主路由：按专业术语匹配
  let picked = pick(rows);

  // ② 二级检索：结构索引（KD-R 的 P0-1）。整句不含任何术语、只有结构描述时，按"结构形态"再找一次。
  //    仅在主路由零命中时启用——主路由命中就说明术语已经够精准，再叠一层只会稀释。
  if (!picked.length) {
    const structText = readCached(path.join(pack.root, STRUCTURE_ROUTER));
    if (structText) picked = pick(parseRouter(structText));
  }

  // ③ 岗位兜底（KD-R 的 P0-2）。判到岗却两份索引都没取到库时，注入该岗主库 1 份。
  //    这一步必然发生在 routeRole 之前（引擎调用顺序是 prefetch → routeRole），
  //    所以这里用 knowledgeHit=false 独立判一次岗，只取 roleId，不影响外层判级。
  if (!picked.length) {
    try {
      const route = routeRole(pack, task, false);
      const lib = route.roleId ? ROLE_FALLBACK[route.roleId] : '';
      if (lib && fs.existsSync(path.join(pack.root, 'references', lib))) picked = [lib];
    } catch {
      // 判岗失败一律静默降级，预读不是主流程
    }
  }

  if (!picked.length) return '';

  const parts = picked.map((file) => {
    let lines: string[];
    try {
      lines = readCached(path.join(pack.root, 'references', file)).split(/\r?\n/);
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
