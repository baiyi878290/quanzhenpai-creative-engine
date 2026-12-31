/**
 * 阶段 0 补充：编排重复（D3）与历史压缩容量（D4）的确定性基线
 *
 * 两项都不需要真实模型：
 *  - C2 编排重复：同一任务分 3 步跑，比较「现行为（每步全量注入 repoMap + 累计历史）」
 *    与「去重后（第 2/3 步只带任务卡 + 前序结论）」的 prompt token 差，直接量化 D3 收益；
 *  - C1 压缩容量：按运行时常量（旧消息 300 字符/条、摘要 4000 字符）计算压缩后的信息容量比，
 *    量化 D4 的现有上限（保真率需真实模型，另计）。
 *
 * 用法：npx tsx scripts/baseline-context.mjs [--out <目录>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setLlmFetch, estimateTokenCount } from '../src/llm.ts';
import { runAgent } from '../src/agent/agent.ts';
import { buildRepoMap } from '../src/context/repoMap.ts';
import { toolsFor } from '../src/tools/index.ts';
import { Approval } from '../src/safety.ts';

const OUT_DIR = (process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '')
  || 'C:\\Users\\Administrator\\Documents\\Trae-CN\\default\\.trae\\baseline';

const io = { isTTY: false, print: () => {}, ask: async () => 'y', close: () => {} };
const SSE_HEAD = { 'content-type': 'text/event-stream' };
const sse = (lines) => new Response(`${lines.map((line) => `data: ${line}`).join('\n\n')}\n\ndata: [DONE]\n\n`, { status: 200, headers: SSE_HEAD });
const textStream = (text) => sse([JSON.stringify({ choices: [{ delta: { content: text } }] })]);

function mockLlm(responses) {
  const requests = [];
  setLlmFetch(async (url, init) => {
    requests.push(JSON.parse(String(init?.body ?? '{}')));
    const next = responses.shift();
    if (!next) throw new Error(`mock 接口收到预期之外的请求：${url}`);
    return next();
  });
  return requests;
}

const cfgOf = (root) => ({
  apiKey: 'baseline-key',
  baseUrl: 'http://mock.test/v1',
  model: 'baseline-model',
  workspace: root,
  maxTurns: 6,
  concurrency: 1,
  approval: 'auto',
  maxOutput: 20000,
  temperature: 0.2,
  verifyCommand: null,
  repairRounds: 0,
});

/** 请求体里真正要付钱的 prompt 体量 = messages 文本 + tools schema */
const promptTokensOf = (body) => {
  const messages = String((body.messages ?? []).map((message) => String(message.content ?? '')).join(''));
  const tools = String(JSON.stringify(body.tools ?? []));
  return { messages: estimateTokenCount(messages), tools: estimateTokenCount(tools), total: estimateTokenCount(messages) + estimateTokenCount(tools) };
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-baseline-ctx-'));
try {
  const root = path.join(tmp, 'work');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(root, 'README.md'), '# 基线夹具\n', 'utf8');
  const tools = [...toolsFor(null, { app: true })];
  // repoMap 必须取真实仓库规模（夹具目录只有 19 tokens，测不出 D3 的重复成本）
  const repoMap = buildRepoMap(path.resolve(import.meta.dirname, '..'));
  // 前序结论按真实步骤产出的量级（≈800 字符）构造，否则 history 太短会把重复成本抹平
  const longConclusion = (step) => `${step}：${'步骤结论与关键约束说明。'.repeat(60)}`;

  // ── C2 编排重复：同一 3 步任务，两种注入方式 ──
  const stepTasks = ['第一步：读 src/index.ts 并说明内容', '第二步：确认导出的常量名', '第三步：给出结论'];
  const priorConclusions = [];

  // 现行为：每步都带完整 repoMap，并把前面所有步骤的问答塞进 history
  const fullHistory = [];
  const fullSteps = [];
  for (const task of stepTasks) {
    const requests = mockLlm([() => textStream(`结论：${task}`)]);
    await runAgent({
      cfg: cfgOf(root), io,
      ctx: { root, approval: new Approval('auto'), readOnly: false, maxOutput: 20000 },
      tools, role: '基线采集', task, repoMap,
      history: fullHistory,
      verify: null, onUsage: () => {},
    });
    const measure = promptTokensOf(requests[0]);
    fullSteps.push(measure);
    fullHistory.push({ role: 'user', content: task });
    fullHistory.push({ role: 'assistant', content: longConclusion(task) });
  }

  // 去重后：第 1 步带 repoMap，第 2/3 步不带；历史只带前序结论一句
  const leanSteps = [];
  for (let index = 0; index < stepTasks.length; index += 1) {
    const task = stepTasks[index];
    const requests = mockLlm([() => textStream(`结论：${task}`)]);
    await runAgent({
      cfg: cfgOf(root), io,
      ctx: { root, approval: new Approval('auto'), readOnly: false, maxOutput: 20000 },
      tools, role: '基线采集', task: index === 0 ? task : `${task}\n\n前序结论：${priorConclusions.join('；')}`,
      repoMap: index === 0 ? repoMap : '',
      history: [],
      verify: null, onUsage: () => {},
    });
    leanSteps.push(promptTokensOf(mockLast(requests)));
    priorConclusions.push(longConclusion(task));
  }

  const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);
  const orchestration = {
    full: { steps: fullSteps, totalPrompt: sum(fullSteps, 'total') },
    lean: { steps: leanSteps, totalPrompt: sum(leanSteps, 'total') },
    saving: {
      tokens: sum(fullSteps, 'total') - sum(leanSteps, 'total'),
      percent: Math.round((1 - sum(leanSteps, 'total') / Math.max(1, sum(fullSteps, 'total'))) * 100),
    },
  };

  // ── C1 历史压缩容量：按运行时常量计算 ──
  const CAP = { perMessageChars: 300, summaryChars: 4000, recent: 12, rawMessageChars: 2000, messageCount: 40 };
  const rawChars = CAP.messageCount * CAP.rawMessageChars;
  const compactedChars = CAP.recent * CAP.rawMessageChars + (CAP.messageCount - CAP.recent) * CAP.perMessageChars + CAP.summaryChars;
  const compaction = {
    constants: CAP,
    rawChars,
    compactedChars,
    retainedPercent: Math.round((compactedChars / rawChars) * 100),
    rawTokens: estimateTokenCount('x'.repeat(rawChars)),
    compactedTokens: estimateTokenCount('x'.repeat(compactedChars)),
    droppedCharsPerOldMessage: CAP.rawMessageChars - CAP.perMessageChars,
    risk: `每条第 300 字符之后的内容都会丢失；${CAP.messageCount - CAP.recent} 条旧消息共丢 ${(CAP.messageCount - CAP.recent) * (CAP.rawMessageChars - CAP.perMessageChars)} 字符`,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonFile = path.join(OUT_DIR, 'baseline-context.json');
  fs.writeFileSync(jsonFile, `${JSON.stringify({ at: new Date().toISOString(), orchestration, compaction }, null, 2)}\n`, 'utf8');
  const mdFile = path.join(OUT_DIR, 'baseline-context.md');
  fs.writeFileSync(mdFile, [
    '# 编排重复与压缩容量基线（阶段 0 补充 · 确定性口径）',
    '',
    `采集时间：${new Date().toISOString()}`,
    '',
    '## C2 三步编排：现行注入 vs 去重注入',
    '',
    '| 步 | 现行 prompt tokens | 去重后 prompt tokens |',
    '|---|---|---|',
    ...fullSteps.map((item, index) => `| 第 ${index + 1} 步 | ${item.total} | ${leanSteps[index]?.total ?? 0} |`),
    `| **合计** | **${orchestration.full.totalPrompt}** | **${orchestration.lean.totalPrompt}** |`,
    '',
    `去重可省 **${orchestration.saving.tokens} tokens（${orchestration.saving.percent}%）**。`,
    '',
    '## C1 历史压缩容量（按运行时常量推算）',
    '',
    '| 项 | 值 |',
    '|---|---|',
    `| 压缩前（${compaction.constants.messageCount} 条 × ${compaction.constants.rawMessageChars} 字符） | ${compaction.rawChars} 字符 ≈ ${compaction.rawTokens} tokens |`,
    `| 压缩后（近 ${compaction.constants.recent} 条原话 + 旧消息各 ${compaction.constants.perMessageChars} 字符 + 摘要 ${compaction.constants.summaryChars} 字符） | ${compaction.compactedChars} 字符 ≈ ${compaction.compactedTokens} tokens |`,
    `| 保留比例 | ${compaction.retainedPercent}% |`,
    `| 每条旧消息丢弃 | ${compaction.droppedCharsPerOldMessage} 字符（第 300 字符之后全部丢失） |`,
    '',
    `风险：${compaction.risk}`,
    '',
    '> 保真率（B5）需真实模型生成摘要后才能回放，本文件只给容量口径。',
    '',
  ].join('\n'), 'utf8');

  console.log(`编排：现行 ${orchestration.full.totalPrompt} tok → 去重 ${orchestration.lean.totalPrompt} tok（省 ${orchestration.saving.percent}%）`);
  console.log(`压缩容量：${compaction.rawTokens} tok → ${compaction.compactedTokens} tok（保留 ${compaction.retainedPercent}%）`);
  console.log(`输出：${jsonFile}`);
  console.log(`输出：${mdFile}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

/** 取最后一次请求（lean 分支里 requests 已被 mockLlm 返回，避免重复读取造成误解） */
function mockLast(requests) {
  return requests[requests.length - 1] ?? {};
}
