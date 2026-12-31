/**
 * 阶段 0：Token 基线采集
 *
 * 两部分，都不消耗模型额度：
 * A. 静态组件体积（A 级）：工具 schema、repoMap 的字符/token 量级；
 * B. 历史真实用量（A 级）：扫描 <dataRoot>/assistant/sessions/*.json 与 metrics.jsonl，
 *    聚合 B1/B6/B7 三个指标的真实现值。
 *
 * 不包含：T1–T10 任务重跑（需要已配置对话模型，会产生真实调用费用，需单独授权）。
 *
 * 用法：npx tsx scripts/baseline-tokens.mjs [--out <目录>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CORE_TOOLS, schemas } from '../src/tools/index.js';
import { buildRepoMap } from '../src/context/repoMap.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : '';
const OUT_DIR = outArg || 'C:\\Users\\Administrator\\Documents\\Trae-CN\\default\\.trae\\baseline';

/** token 估算口径与运行时一致：UTF-8 字节 ÷4 */
const tokens = (text) => Math.round(Buffer.byteLength(String(text || ''), 'utf8') / 4);

/** 数据根可能有多个：开发版（指针指向 F:\mCodex Studio）与打包版（文档目录默认值）都会积累真实用量，
 *  两份都要采，否则基线只覆盖一半历史 */
function resolveDataRoots() {
  const found = [];
  const push = (root, source) => {
    if (!root) return;
    const resolved = path.resolve(root);
    if (found.some((item) => item.root.toLowerCase() === resolved.toLowerCase())) return;
    if (!fs.existsSync(path.join(resolved, 'assistant'))) return;
    found.push({ root: resolved, source });
  };
  if (process.env.MCODEX_DATA_DIR) push(process.env.MCODEX_DATA_DIR, 'env');
  for (const name of ['QuanFrame', 'mcodex']) {
    try {
      const dir = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA || '', name, 'data-dir.json'), 'utf8')).dir;
      if (typeof dir === 'string') push(dir, `pointer:${name}`);
    } catch { /* 指针不存在则跳过 */ }
  }
  push(path.join(os.homedir(), 'Documents', 'mCodex Studio'), 'default');
  return found;
}

function listSessions(root) {
  const dir = path.join(root, 'assistant', 'sessions');
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

// ── A. 静态组件体积 ──
const toolSchemaText = JSON.stringify(schemas(CORE_TOOLS), null, 0);
const repoMap = buildRepoMap(ROOT);
const staticPart = {
  toolCount: CORE_TOOLS.length,
  toolSchemaChars: toolSchemaText.length,
  toolSchemaTokens: tokens(toolSchemaText),
  perTool: CORE_TOOLS.map((tool) => ({
    name: tool.schema.function.name,
    schemaTokens: tokens(JSON.stringify(tool.schema)),
    descTokens: tokens(tool.schema.function.description),
  })),
  repoMapChars: repoMap.length,
  repoMapTokens: tokens(repoMap),
  note: 'systemPrompt 静态段与 skills 注入需运行时测量（函数未导出），本项记为待测',
};

// ── B. 历史真实用量（逐个数据根采集后合并） ──
const roots = resolveDataRoots();
const perRoot = [];
const perSession = [];
const promptSamples = [];
let totalPrompt = 0;
let totalCompletion = 0;
let totalCached = 0;
let assistantMessages = 0;
let runs = 0;
let doneRuns = 0;
const turns = [];
const toolCounts = [];
const ttfb = [];

for (const { root, source } of roots) {
  let rootPrompt = 0;
  let rootCached = 0;
  let rootMessages = 0;
  let rootSessions = 0;
  for (const file of listSessions(root)) {
    let session = null;
    try {
      session = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    rootSessions += 1;
    let prompt = 0;
    let completion = 0;
    let cached = 0;
    let count = 0;
    for (const message of session.messages || []) {
      const usage = message.usage;
      if (!usage) continue;
      prompt += Number(usage.prompt) || 0;
      completion += Number(usage.completion) || 0;
      cached += Number(usage.cached) || 0;
      count += 1;
      if (Number(usage.prompt) > 0) promptSamples.push(Number(usage.prompt));
    }
    rootPrompt += prompt;
    rootCached += cached;
    rootMessages += count;
    totalPrompt += prompt;
    totalCompletion += completion;
    totalCached += cached;
    assistantMessages += count;
    perSession.push({
      root: source,
      id: path.basename(file, '.json'),
      title: session.title || '',
      messages: (session.messages || []).length,
      usageMessages: count,
      prompt,
      completion,
      cached,
    });
  }
  const metrics = readJsonl(path.join(root, 'assistant', 'metrics.jsonl'));
  // 只有能对上会话文件的运行才算「用户真实会话」；其余是测试/基准脚本产生的临时会话，
  // 混进指标会虚高运行次数，必须单独标注
  const sessionIds = new Set(listSessions(root).map((file) => path.basename(file, '.json')));
  const realRuns = metrics.filter((item) => sessionIds.has(String(item.sessionId || '')));
  const benchRuns = metrics.filter((item) => !sessionIds.has(String(item.sessionId || '')));
  runs += realRuns.length;
  doneRuns += realRuns.filter((item) => item.status === 'done').length;
  for (const item of realRuns) {
    turns.push(Number(item.turns) || 0);
    toolCounts.push(Number(item.toolCount) || 0);
    const value = Number(item.ttfbMs) || 0;
    if (value > 0) ttfb.push(value);
  }
  perRoot.push({
    root,
    source,
    sessions: rootSessions,
    usageMessages: rootMessages,
    prompt: rootPrompt,
    cached: rootCached,
    cacheHitRate: rootPrompt > 0 ? Number((rootCached / rootPrompt).toFixed(3)) : 0,
    runs: realRuns.length,
    runsExcluded: benchRuns.length,
  });
}

const usagePart = {
  dataRoots: perRoot,
  sessions: perRoot.reduce((sum, item) => sum + item.sessions, 0),
  usageMessages: assistantMessages,
  totals: { prompt: totalPrompt, completion: totalCompletion, cached: totalCached },
  B1_promptMedian: median(promptSamples),
  B1_samples: promptSamples.length,
  B6_cacheHitRate: totalPrompt > 0 ? Number((totalCached / totalPrompt).toFixed(3)) : 0,
  B7_runs: runs,
  B7_doneRate: runs > 0 ? Number((doneRuns / runs).toFixed(3)) : 0,
  B7_turnsMedian: median(turns),
  B7_toolCallsMedian: median(toolCounts),
  B7_ttfbMedianMs: median(ttfb),
  perSession,
  gaps: [
    'metrics.jsonl 无任务类型字段，无法按 T1–T10 分组（需带标记重跑）',
    'metrics.jsonl 无工具级 token 归因（B3 待补）',
    '压缩触发次数与保真率未单独记录（B5 待补）',
  ],
};

fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonFile = path.join(OUT_DIR, 'baseline-tokens.json');
fs.writeFileSync(jsonFile, `${JSON.stringify({ at: new Date().toISOString(), staticPart, usagePart }, null, 2)}\n`, 'utf8');

const lines = [
  '# Token 基线（阶段 0 采集结果）',
  '',
  `采集时间：${new Date().toISOString()}`,
  '',
  '## A. 静态组件体积（A 级，不消耗额度）',
  '',
  '| 项 | 值 |',
  '|---|---|',
  `| 工具数 | ${staticPart.toolCount} |`,
  `| 工具 schema 合计 | ${staticPart.toolSchemaChars} 字符 / ≈${staticPart.toolSchemaTokens} tokens |`,
  `| repoMap（本仓） | ${staticPart.repoMapChars} 字符 / ≈${staticPart.repoMapTokens} tokens |`,
  '',
  '| 工具 | schema tokens | description tokens |',
  '|---|---|---|',
  ...staticPart.perTool.map((item) => `| ${item.name} | ${item.schemaTokens} | ${item.descTokens} |`),
  '',
  '## B. 历史真实用量（A 级）',
  '',
  '### 数据根分布',
  '',
  '| 数据根 | 来源 | 会话 | 有用量消息 | prompt | cached | 命中率 | 真实运行 | 排除(测试/基准) |',
  '|---|---|---|---|---|---|---|---|---|',
  ...perRoot.map((item) => `| \`${item.root}\` | ${item.source} | ${item.sessions} | ${item.usageMessages} | ${item.prompt} | ${item.cached} | ${item.cacheHitRate} | ${item.runs} | ${item.runsExcluded} |`),
  '',
  '### 汇总指标',
  '',
  '| 指标 | 值 | 说明 |',
  '|---|---|---|',
  `| 会话数 | ${usagePart.sessions} | 多个数据根合并 |`,
  `| 有用量的助手消息 | ${usagePart.usageMessages} | 含 usage 字段的消息 |`,
  `| B1 单条 prompt token 中位数 | ${usagePart.B1_promptMedian} | 样本 ${usagePart.B1_samples} 条 |`,
  `| B6 缓存命中率 | ${usagePart.B6_cacheHitRate} | Σcached ÷ Σprompt |`,
  `| B7 运行次数 / 完成率 | ${usagePart.B7_runs} / ${usagePart.B7_doneRate} | 仅统计能对上会话文件的运行 |`,
  `| B7 轮次中位数 | ${usagePart.B7_turnsMedian} | 同上 |`,
  `| B7 工具调用中位数 | ${usagePart.B7_toolCallsMedian} | 同上 |`,
  `| B7 首字节中位数 | ${usagePart.B7_ttfbMedianMs} ms | 同上 |`,
  `| 累计 prompt / completion / cached | ${totalPrompt} / ${totalCompletion} / ${totalCached} | 历史总和 |`,
  '',
  '## C. 尚未采集项',
  '',
  ...usagePart.gaps.map((gap) => `- ${gap}`),
  '- T1–T10 任务基线：需已配置对话模型并授权产生调用费用',
  '',
];
const mdFile = path.join(OUT_DIR, 'baseline-tokens.md');
fs.writeFileSync(mdFile, lines.join('\n'), 'utf8');

console.log(`静态：工具 ${staticPart.toolCount} 个，schema ≈${staticPart.toolSchemaTokens} tokens；repoMap ≈${staticPart.repoMapTokens} tokens`);
console.log(`历史：会话 ${usagePart.sessions}，消息 ${usagePart.usageMessages}，B1 中位 ${usagePart.B1_promptMedian}，B6 ${usagePart.B6_cacheHitRate}`);
console.log(`输出：${jsonFile}`);
console.log(`输出：${mdFile}`);
