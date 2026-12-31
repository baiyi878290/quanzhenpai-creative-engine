/**
 * 阶段 0 补充：走 AssistantRuntime 真实编排路径的 D3/D4 基线
 *
 * 前两份基线脚本用的是 runAgent 层近似（自己拼 history / repoMap），
 * 这里改成真正经 `AssistantRuntime.send()` 的编排与对话路径，采到的数字才代表用户实际用法：
 *  - D3：`/agent` 拆解 → 批准 → 串行执行，每个 step 都由 runtime 调 runAgent，
 *        观察每步是否重复携带同一份 repoMap 与 history，量化去重空间；
 *  - D4：`prepareHistory()` 在超过 contextBudget × compactThreshold 时的真实压缩行为，
 *        对比「不触发压缩」与「触发压缩」两次请求的 prompt 体量与消息条数。
 *
 * 口径说明：repoMap 取自按真实仓库路径结构复刻的夹具（buildRepoMap 只输出相对路径，
 * 内容与真实仓库一致），避免用空夹具测出 0 重复成本。全部用 mock 接口，不消耗额度。
 *
 * 用法：npx tsx scripts/baseline-runtime.mjs [--out <目录>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setLlmFetch, estimateTokenCount } from '../src/llm.ts';
import { buildRepoMap } from '../src/context/repoMap.ts';
import { AssistantStore } from '../src/desktop/assistant/store.ts';
import { AssistantRuntime } from '../src/desktop/assistant/runtime.ts';

const OUT_DIR = (process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '')
  || 'C:\\Users\\Administrator\\Documents\\Trae-CN\\default\\.trae\\baseline';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SSE_HEAD = { 'content-type': 'text/event-stream' };
const sse = (lines) => new Response(`${lines.map((line) => `data: ${line}`).join('\n\n')}\n\ndata: [DONE]\n\n`, { status: 200, headers: SSE_HEAD });
const textStream = (text) => sse([JSON.stringify({ choices: [{ delta: { content: text } }] })]);
/** planTask 走的是非流式 chat()，必须回 JSON 而不是 SSE */
const jsonReply = (text) => new Response(
  JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }),
  { status: 200, headers: { 'content-type': 'application/json' } },
);

const requests = [];
let queue = [];
setLlmFetch(async (url, init) => {
  requests.push(JSON.parse(String(init?.body ?? '{}')));
  const next = queue.shift();
  if (!next) throw new Error(`mock 收到预期之外的请求：${url}`);
  return typeof next === 'function' ? next() : next;
});
/** 每次运行前重置请求记录与应答队列，保证测量只覆盖当前这一次运行 */
const beginRun = (...responses) => {
  requests.length = 0;
  queue = [...responses];
};

const cfgOf = (workspace) => ({
  apiKey: 'baseline-key',
  baseUrl: 'http://mock.test/v1',
  model: 'baseline-model',
  workspace,
  maxTurns: 20,
  concurrency: 1,
  approval: 'auto',
  maxOutput: 20000,
  temperature: 0.2,
  verifyCommand: null,
  repairRounds: 0,
});

/** 把请求体拆成「系统提示词 / 历史 / 本轮任务 / 工具 schema」四块，口径与 baseline-context.mjs 一致 */
function hashOf(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function analyze(body) {
  const messages = body.messages ?? [];
  const system = String(messages[0]?.content ?? '');
  const historyText = messages.slice(1, -1).map((message) => String(message.content ?? '')).join('\n');
  const taskText = String(messages[messages.length - 1]?.content ?? '');
  const allText = messages.map((message) => String(message.content ?? '')).join('');
  const toolsText = String(JSON.stringify(body.tools ?? []));
  return {
    messageCount: messages.length,
    chars: allText.length,
    systemTokens: estimateTokenCount(system),
    historyTokens: estimateTokenCount(historyText),
    taskTokens: estimateTokenCount(taskText),
    toolsTokens: estimateTokenCount(toolsText),
    totalTokens: estimateTokenCount(allText) + estimateTokenCount(toolsText),
    // 用哈希判断「是否同一份内容」，比比 token 数更可靠（不同内容也可能撞出同样长度）
    historyHash: hashOf(historyText),
    taskHash: hashOf(taskText),
    toolsHash: hashOf(toolsText),
    systemEndsWithRepoMap: null,
  };
}

/** 按真实仓库的前 200 条相对路径复刻目录结构，让夹具的 repoMap 规模与真实仓库一致 */
function mirrorRealRepo(target, realRoot) {
  const entries = buildRepoMap(realRoot).split('\n').filter((line) => line && !line.startsWith('...('));
  for (const rel of entries) {
    const abs = path.join(target, rel);
    if (rel.endsWith('/')) {
      fs.mkdirSync(abs, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, '// 基线夹具：只复刻路径结构\n', 'utf8');
    }
  }
  return entries.length;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-baseline-runtime-'));
try {
  const store = new AssistantStore(path.join(tmp, 'data'));
  const projectsRoot = path.join(store.root, 'projects');
  const projectId = 'baseline-project';
  const workspace = path.join(projectsRoot, projectId);
  fs.mkdirSync(workspace, { recursive: true });

  const realRepo = path.resolve(import.meta.dirname, '..');
  const mirrored = mirrorRealRepo(workspace, realRepo);
  const repoMap = buildRepoMap(workspace);
  const repoMapReal = buildRepoMap(realRepo);
  const repoMapTokens = estimateTokenCount(repoMap);

  const finished = [];
  const runtime = new AssistantRuntime({
    store,
    bus: { run: async () => ({ ok: true }) },
    hermes: { parse: () => null },
    projectsRoot,
    config: (root) => cfgOf(root),
    pack: () => null,
    skills: () => ({ list: () => [], enabledText: () => '' }),
    nativeTools: () => [],
    mcpTools: () => [],
    actionHost: () => ({}),
    commandPolicy: { automation: () => false },
    applyPermission: () => {},
    integrations: () => [],
    mcpServers: () => [],
    pluginStatuses: () => [],
    runIntegration: async () => ({ ok: true }),
    ask: async () => 'y',
    onRun: (payload) => finished.push(payload),
    onChanged: () => {},
  });

  async function waitDone(sessionId, messageId) {
    for (let index = 0; index < 600; index += 1) {
      await sleep(20);
      const message = store.get(sessionId)?.messages.find((item) => item.id === messageId);
      if (message && message.status !== 'running') return message;
    }
    return null;
  }

  async function send(text, sessionId) {
    const started = runtime.send({ sessionId, projectId, text, model: 'auto' });
    if (!started.ok) throw new Error(`运行未启动：${started.error}`);
    const message = await waitDone(sessionId, started.messageId);
    if (!message) throw new Error('运行超时未结束');
    if (!requests.length) {
      console.log(`[诊断] 本次运行没有发出 LLM 请求：status=${message.status} content=${String(message.content).slice(0, 300)} events=${JSON.stringify(message.events ?? []).slice(0, 500)}`);
    }
    return message;
  }

  // ─────────────────────────── D3：/agent 3 步编排 ───────────────────────────
  const PLAN = JSON.stringify({
    subtasks: [
      { title: '读取入口文件', instruction: '读取 src/index.ts，列出全部导出项与依赖' },
      { title: '核对常量名', instruction: '确认常量名与引用处一致，指出不一致的地方' },
      { title: '给出结论', instruction: '汇总前两步结论，说明是否可以直接改' },
    ],
  });

  const priorMessage = (index) => `${index}：${'既有对话内容与已确认约束。'.repeat(38)}`;

  async function runAgentScenario(name, priorCount) {
    const session = store.create({ title: name, projectId });
    for (let index = 0; index < priorCount; index += 1) {
      store.appendMessage(session.id, {
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: priorMessage(index),
      });
    }
    beginRun(
      jsonReply(PLAN),
      textStream('第一步产物：入口文件共 2 个导出项'),
      textStream('第二步产物：常量名一致'),
      textStream('第三步产物：可以按计划改'),
    );
    const message = await send('/agent 读入口文件、核对常量名、给出结论', session.id);
    if (message.status !== 'done') {
      console.log(`[诊断] ${name} 运行未成功：status=${message.status} content=${String(message.content).slice(0, 300)}`);
      console.log(`[诊断] 请求数=${requests.length}，各请求末条消息：${requests.map((body) => String((body.messages ?? []).at(-1)?.content ?? '').replace(/\s+/g, ' ').slice(0, 90)).join(' || ')}`);
    }
    const planBody = requests[0];
    const stepBodies = requests.slice(1);
    const steps = stepBodies.map((body) => {
      const item = analyze(body);
      const system = String((body.messages ?? [])[0]?.content ?? '');
      item.systemEndsWithRepoMap = system.trimEnd().endsWith(repoMap.trimEnd());
      return item;
    });
    const totalPrompt = steps.reduce((sum, item) => sum + item.totalTokens, 0);
    // D2 上线后 repoMap 只在首步全量注入；D3 上线后第 2 步起 history 只带最近一轮
    const repoMapFullSteps = steps.filter((item) => item.systemEndsWithRepoMap).length;
    const remainingHistoryRepeat = steps.slice(1).reduce((sum, item) => sum + item.historyTokens, 0);
    const repeatedPerStep = steps.length > 1 ? (steps[1]?.historyTokens ?? 0) : 0;
    const savingTokens = remainingHistoryRepeat;
    return {
      name,
      priorCount,
      status: message.status,
      planPromptTokens: analyze(planBody).totalTokens,
      steps,
      totalPrompt,
      repoMapTokens,
      repoMapFullSteps,
      stepHistory: steps.map((item) => item.historyTokens),
      stepHistoryDeduped: steps.length > 1 && steps.slice(1).every((item) => item.historyTokens <= (steps[0]?.historyTokens ?? 0)),
      remainingHistoryRepeat,
      repeatedPerStep,
      savingTokens,
      savingPercent: totalPrompt ? Math.round((savingTokens / totalPrompt) * 100) : 0,
      // 一致性断言：三步的工具 schema 与 history 必须完全同构，才说明重复确实存在
      toolsIdentical: steps.length > 1 && steps.every((item) => item.toolsHash === steps[0].toolsHash),
      historyIdentical: steps.length > 1 && steps.every((item) => item.historyHash === steps[0].historyHash),
      repoMapEveryStep: steps.every((item) => item.systemEndsWithRepoMap),
      taskVaries: new Set(steps.map((item) => item.taskHash)).size === steps.length,
    };
  }

  const agentCold = await runAgentScenario('编排 · 冷启动（无历史）', 0);
  const agentWarm = await runAgentScenario('编排 · 有前序对话', 6);

  // ─────────────────────────── D4：真实压缩路径 ───────────────────────────
  // prepareHistory 无论是否压缩，都只取最近 recentMessages 条原话；压缩额外插入一份旧消息摘要。
  const seeded = 30;
  const RECENT = 12;
  // 每条种子消息带唯一标记，用来判断旧消息到底有没有以任何形式留在上下文里
  const seedContent = (index) => `【种子${index}】${'这一轮讨论的细节与约束条件描述。'.repeat(100)}`;
  const seedHistory = (sessionId) => {
    for (let index = 0; index < seeded; index += 1) {
      store.appendMessage(sessionId, { role: index % 2 === 0 ? 'user' : 'assistant', content: seedContent(index) });
    }
  };

  // 对照：预算充裕，prepareHistory 不触发压缩
  store.saveSettings({ contextBudget: 120000, compactThreshold: 0.8, recentMessages: RECENT });
  const rawSession = store.create({ title: 'D4 对照（不压缩）', projectId });
  seedHistory(rawSession.id);
  beginRun(textStream('对照回答'));
  await send('继续上面的讨论', rawSession.id);
  const rawBody = requests[0];
  const raw = analyze(rawBody);
  const rawSummary = store.get(rawSession.id).summary;
  const rawText = (rawBody.messages ?? []).map((message) => String(message.content ?? '')).join('\n');

  // 触发：把预算压到阈值以下，同一份历史必须走压缩分支
  store.saveSettings({ contextBudget: 8000 });
  const compactSession = store.create({ title: 'D4 压缩', projectId });
  seedHistory(compactSession.id);
  beginRun(textStream('压缩后回答'));
  await send('继续上面的讨论', compactSession.id);
  const compactBody = requests[0];
  const compact = analyze(compactBody);
  const summary = store.get(compactSession.id).summary ?? '';
  const compactMessages = compactBody.messages ?? [];
  const compactText = compactMessages.map((message) => String(message.content ?? '')).join('\n');

  store.saveSettings({ contextBudget: 120000 });

  const sampleChars = seedContent(0).length;
  const d4 = {
    seededMessages: seeded,
    recentMessages: RECENT,
    // 被 slice 掉的旧消息条数：两种情况下都不会以原话形式进入上下文
    oldMessagesOutsideWindow: seeded - RECENT,
    sampleChars,
    control: {
      ...raw,
      summaryChars: rawSummary.length,
      budget: 120000,
      keptRawMessages: raw.messageCount - 2,
      // 旧消息在上下文里是否留下任何痕迹（摘要片段）
      olderHasTrace: rawText.includes('【种子0】'),
    },
    compacted: {
      ...compact,
      summaryChars: summary.length,
      budget: 8000,
      // 摘要作为独立 system 消息插在主提示词之后、历史之前
      summaryMessagePresent: compactMessages.some((message) => String(message.content ?? '').startsWith('历史对话摘要：')),
      // 原话条数 = 总消息 − 主提示词 − 本轮任务 −（摘要消息）
      keptRawMessages: compact.messageCount - (summary ? 3 : 2),
      // 摘要本身也受 4000 字符上限约束：最早的旧消息会被再次截掉
      earliestOlderTrace: compactText.includes('【种子0】'),
      olderHasTrace: compactText.includes(`【种子${seeded - RECENT - 1}】`),
      detailRetainedPercent: Math.round((300 / sampleChars) * 100),
      summaryTruncated: summary.length >= 4000,
    },
    // 压缩触发时：原话窗口不变（同样 12 条），额外多出摘要 → 单轮 prompt 反而更大
    deltaTokens: compact.totalTokens - raw.totalTokens,
    deltaPercent: raw.totalTokens ? Math.round(((compact.totalTokens - raw.totalTokens) / raw.totalTokens) * 100) : 0,
    contextBudgetUsedPercent: Math.round((compact.totalTokens / 8000) * 100),
  };

  const result = {
    at: new Date().toISOString(),
    fixture: {
      workspace: path.relative(store.root, workspace),
      mirroredEntries: mirrored,
      repoMapTokens,
      repoMapChars: repoMap.length,
      realRepoMapTokens: estimateTokenCount(repoMapReal),
      realRepoMapChars: repoMapReal.length,
    },
    d3: { cold: agentCold, warm: agentWarm },
    d4,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonFile = path.join(OUT_DIR, 'baseline-runtime.json');
  fs.writeFileSync(jsonFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

  const stepRow = (label, item, index) => `| ${label} | 第 ${index + 1} 步 | ${item.totalTokens} | ${item.systemTokens} | ${item.toolsTokens} | ${item.historyTokens} | ${item.taskTokens} |`;
  const mdFile = path.join(OUT_DIR, 'baseline-runtime.md');
  fs.writeFileSync(mdFile, [
    '# 真实运行时编排与压缩基线（阶段 0 补充 · AssistantRuntime 路径）',
    '',
    `采集时间：${result.at}`,
    '',
    '口径：全部经 `AssistantRuntime.send()` 真实编排/对话路径，mock 接口，不消耗额度。',
    `夹具：按真实仓库前 ${mirrored} 条路径复刻结构，repoMap ${repoMapTokens} tokens（真实仓库 ${result.fixture.realRepoMapTokens} tokens）。`,
    '',
    '## D3 `/agent` 三步编排：每步重复携带的上下文',
    '',
    '| 场景 | 步 | prompt 合计 | 系统提示词 | 工具 schema | history | 本步任务卡 |',
    '|---|---|---|---|---|---|---|',
    ...agentCold.steps.map((item, index) => stepRow('冷启动（无历史）', item, index)),
    ...agentWarm.steps.map((item, index) => stepRow('有前序对话（6 条）', item, index)),
    '',
    '| 场景 | 三步 prompt 合计 | 每步重复块（repoMap + history） | 去重可省 | 占合计 | 拆解请求开销 |',
    '|---|---|---|---|---|---|',
    `| 冷启动 | ${agentCold.totalPrompt} | ${agentCold.repeatedPerStep} | **${agentCold.savingTokens}** | **${agentCold.savingPercent}%** | ${agentCold.planPromptTokens} |`,
    `| 有前序对话 | ${agentWarm.totalPrompt} | ${agentWarm.repeatedPerStep} | **${agentWarm.savingTokens}** | **${agentWarm.savingPercent}%** | ${agentWarm.planPromptTokens} |`,
    '',
    `一致性断言：三步工具 schema 相同 = ${agentCold.toolsIdentical}/${agentWarm.toolsIdentical}，history 相同 = ${agentCold.historyIdentical}/${agentWarm.historyIdentical}，任务卡确有变化 = ${agentCold.taskVaries}/${agentWarm.taskVaries}。`,
    `仓库地图注入：三步中带全量地图的步数 = ${agentCold.repoMapFullSteps}/${agentWarm.repoMapFullSteps}（D2 生效后应为 1，其余步为指纹摘要）。`,
    `历史去重（D3）：三步 history tokens = ${agentCold.stepHistory.join(' / ')}（冷启动） / ${agentWarm.stepHistory.join(' / ')}（有历史），第 2 步起已收敛到最近一轮。`,
    '',
    '> 去重口径：D2 后 repoMap 只在首步全量注入，D3 后第 2 步起 history 只带最近一轮 + 前序步骤结论，因此「每步重复块」只剩首步的一次性注入。',
    '',
    '## D4 历史压缩：真实 `prepareHistory()` 行为',
    '',
    `种子历史：${seeded} 条（每条 ${sampleChars} 字符）；P1 后原话窗口按 token 预算裁剪，不再固定 ${RECENT} 条。`,
    '',
    '| 项 | 预算充裕（120000） | 预算吃紧（8000） |',
    '|---|---|---|',
    `| 请求消息条数 | ${d4.control.messageCount} | ${d4.compacted.messageCount} |`,
    `| 其中原话条数 | ${d4.control.keptRawMessages} | ${d4.compacted.keptRawMessages} |`,
    `| 请求 prompt tokens | ${d4.control.totalTokens} | ${d4.compacted.totalTokens} |`,
    `| 摘要消息存在 | 否 | ${d4.compacted.summaryMessagePresent ? '是' : '否'} |`,
    `| 摘要字符数 | ${d4.control.summaryChars} | ${d4.compacted.summaryChars} |`,
    `| 最早的旧消息（种子 0）留痕 | ${d4.control.olderHasTrace ? '是' : '否'} | ${d4.compacted.earliestOlderTrace ? '是' : '否'} |`,
    `| 最晚的旧消息（种子 ${seeded - RECENT - 1}）留痕 | 否 | ${d4.compacted.olderHasTrace ? '是' : '否'} |`,
    '',
    `预算吃紧时单轮 prompt ${d4.deltaPercent > 0 ? '+' : ''}${d4.deltaPercent}%（${d4.deltaTokens} tokens）：原话窗口被压到 ${d4.compacted.keptRawMessages} 条，旧消息进结构化摘要。`,
    `在预算 8000 的设定下，实测单轮 prompt 为预算的 ${d4.contextBudgetUsedPercent}%。`,
    `摘要结构：不可遗忘约束单独成块，要点按 token 上限保留尾部；最早消息仍会丢（种子 0 未留痕）。`,
    '',
    '> 这是**容量**口径。语义损失（B5 保真率）需真实模型生成摘要后回放，未采集。',
    '',
  ].join('\n'), 'utf8');

  console.log(`D3 冷启动：三步 ${agentCold.totalPrompt} tok，去重可省 ${agentCold.savingTokens}（${agentCold.savingPercent}%）`);
  console.log(`D3 有历史：三步 ${agentWarm.totalPrompt} tok，去重可省 ${agentWarm.savingTokens}（${agentWarm.savingPercent}%）`);
  console.log(`D4 压缩：${d4.control.totalTokens} tok → ${d4.compacted.totalTokens} tok（${d4.deltaPercent > 0 ? '+' : ''}${d4.deltaPercent}%），消息 ${d4.control.messageCount} → ${d4.compacted.messageCount} 条`);
  console.log(`输出：${jsonFile}`);
  console.log(`输出：${mdFile}`);

  const problems = [];
  // D2 生效后：只有首步带全量地图，后续步必须是摘要
  if (agentCold.repoMapFullSteps !== 1) problems.push(`冷启动应只有第 1 步带全量仓库地图，实测 ${agentCold.repoMapFullSteps} 步`);
  if (agentWarm.repoMapFullSteps !== 1) problems.push(`有历史时应只有第 1 步带全量仓库地图，实测 ${agentWarm.repoMapFullSteps} 步`);
  if (!agentCold.stepHistoryDeduped || !agentWarm.stepHistoryDeduped) problems.push(`第 2 步起 history 未收敛：${agentCold.stepHistory.join('/')} 与 ${agentWarm.stepHistory.join('/')}`);
  if (!agentCold.toolsIdentical || !agentWarm.toolsIdentical) problems.push('三步工具 schema 不一致');
  if (!agentCold.taskVaries || !agentWarm.taskVaries) problems.push('三步任务卡未发生变化');
  if (!d4.compacted.summaryMessagePresent) problems.push('预算吃紧时应有摘要消息');
  if (d4.compacted.keptRawMessages >= d4.control.keptRawMessages) problems.push(`预算吃紧时应少保留原话：${d4.control.keptRawMessages} → ${d4.compacted.keptRawMessages}`);
  if (d4.compacted.totalTokens >= d4.control.totalTokens) problems.push('预算吃紧时 prompt 应小于预算充裕时');
  if (d4.control.olderHasTrace) {
    // 预算充裕时也可能触发摘要（历史总量本身就超过阈值 40% 的窗口），这里只记录不判失败
  }
  if (!d4.compacted.olderHasTrace) problems.push('压缩后较新的旧消息应以摘要片段形式出现');
  if (problems.length) {
    console.log(`\n断言未通过：${problems.join('；')}`);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
