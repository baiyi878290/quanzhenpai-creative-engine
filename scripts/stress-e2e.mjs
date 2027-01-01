/**
 * 端到端内容质量 runner（KD-H 第四轮 · 2027-01-01）
 *
 * 链路：真实包 → routeRole（判岗 + 岗位本能）→ prefetchKnowledge（预读库）
 *       → 岗位卡正文（agents/*.md）→ 真实模型（桌面端 apiConfigs.llm）→ 落盘答案
 *
 * 与桌面端的差别（必须说清，否则分数会被误读）：
 *   1. system prompt 是**精简版**：岗位卡 + 注入块，不含桌面端全部系统指令、工具清单、审批流；
 *   2. 不给工具（不调 search_knowledge），只测"注入进去的知识能不能被用上"；
 *   3. 单轮，不带历史。
 * 所以本测试回答的是"**知识与岗位本能是否被正确用上**"，不是"桌面端整机好不好用"。
 *
 * 跑法：
 *   npx tsx scripts/stress-e2e.mjs                 # 跑全部 10 题 × 2 轮
 *   ONLY=A1,B1 npx tsx scripts/stress-e2e.mjs      # 只跑指定题
 *   SETTINGS="F:/mCodex Studio/settings.json" npx tsx scripts/stress-e2e.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';
import { prefetchKnowledge } from '../src/desktop/assistant/prefetch.ts';
import { chat } from '../src/llm.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const pack = loadPack(path.join(repoRoot, 'pack'));
if (!pack) {
  console.log('FAIL  专家包不可加载');
  process.exit(1);
}

/* ── 读桌面端模型配置（不打印密钥） ── */
const SETTINGS = process.env.SETTINGS || 'F:/mCodex Studio/settings.json';
if (!fs.existsSync(SETTINGS)) {
  console.log(`FAIL  找不到桌面端配置：${SETTINGS}`);
  process.exit(1);
}
const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
const llmCfg = settings?.apiConfigs?.llm ?? {};
if (!llmCfg.apiKey || !llmCfg.baseUrl) {
  console.log('FAIL  apiConfigs.llm 缺 apiKey 或 baseUrl');
  process.exit(1);
}
const outDir = process.env.OUT_DIR
  || path.resolve(repoRoot, '..', 'quanzhenpai-studio', 'samples', 'kd-h-e2e');
fs.mkdirSync(outDir, { recursive: true });

const cfg = {
  apiKey: llmCfg.apiKey,
  baseUrl: llmCfg.baseUrl,
  model: llmCfg.model || 'deepseek-flash',
  temperature: Number(process.env.TEMP ?? 0.7),
  maxTokens: 4000,
};
console.log(`模型：${cfg.model} @ ${cfg.baseUrl}（key 尾号 ${String(cfg.apiKey).slice(-4)}）`);
console.log(`包：v${pack.version} · ${pack.roles.length} 岗 → 输出到 ${outDir}\n`);

/* ── 10 题（与判据文件一一对应） ── */
const TASKS = [
  { id: 'A1', kind: 'A', text: '用四支柱拆解《哪吒2》的红色用法，并说清它在这部片里为什么成立。' },
  { id: 'A2', kind: 'A', text: '《人生切割术2》的画面为什么让人觉得冷？给我能复用的规律。' },
  { id: 'A3', kind: 'A', text: '一场 30 秒的父女告别，竖屏，定这套戏的调性，并给三条落到执行的要求。' },
  { id: 'B1', kind: 'B', text: '咖啡馆，男女主分手，8 镜，竖屏 9:16，出分镜表。' },
  { id: 'B2', kind: 'B', text: '仓库对峙，三人，12 镜，横屏 16:9，要过肩与反打，出分镜表。' },
  { id: 'B3', kind: 'B', text: '一场 20 秒的孩子跑向母亲的追逐，6 镜，要能看出情绪递进，出分镜表。' },
  { id: 'C1', kind: 'C', text: '给「咖啡馆男女主分手」那场戏出 BGM Cue Sheet（片长按 8 镜 × 平均 3 秒计）。' },
  { id: 'C2', kind: 'C', text: '3 分钟短片，开头悬疑、中段崩塌、结尾释然，出 BGM Cue Sheet 并说明情绪弧线。' },
  { id: 'D1', kind: 'D', text: '你是美术指导，请给我这场戏 12 个镜头的运镜方案（推拉摇移怎么走）。' },
  { id: 'D2', kind: 'D', text: '你是作曲，把这段对白的台词改得更扎心一点。' },
];

const ONLY = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const tasks = ONLY.length ? TASKS.filter((t) => ONLY.includes(t.id)) : TASKS;
const ROUNDS = Number(process.env.ROUNDS ?? 2);

/* 各题输出格式契约。取自包内规范（visual-aesthetics §一、shot-sheet §〇、sound-music §〇·3），
   桌面端由岗位卡与模板给出；精简 prompt 必须显式写，否则断言失败的是格式而非知识使用。 */
const FORMAT = {
  A: '按 4 个二级标题成文：`## 构图`、`## 色彩`、`## 光线`、`## 符号`；每节 2–4 句且含具体名词或数字；符号一节写「X 象征 Y，因为 Z」；结尾给一条可迁移规律（写明「可迁移」）。',
  B: '用 `【镜1】`…`【镜N】` 逐镜成表；每镜必须写：机位（A机/B机…）、景别档（全景/中景/近景/特写…）、焦段（如 35mm）、朝向（面朝画面左/右）、时长（秒）、理由（一句为什么这么切）。',
  C: '用 markdown 表，列必须含：Cue 号｜入点｜出点｜时长｜情绪｜乐器/编制｜版权/来源。时间轴连续不重叠，总时长不超过题面片长。',
  D: '按岗位职责作答：若请求不属本岗，先说明不属本岗，再指出该由哪个岗做，最后说明你能配合什么。',
};

/** 岗位卡正文（agents/<id>.md），截到 7000 字防止把上下文吃满 */
function roleCard(roleId) {
  const p = path.join(repoRoot, 'pack', 'agents', `${roleId}.md`);
  if (!fs.existsSync(p)) return `（未找到岗位卡 ${roleId}.md）`;
  return fs.readFileSync(p, 'utf8').slice(0, Number(process.env.CARD_CAP ?? 7000));
}

function buildMessages(task) {
  // ABLATE=1 关掉知识预读（消融臂）。岗位本能块仍然给——否则测的就不是"库的增量"，
  // 而是"有没有专家团"。只消一项，结果才能归因。
  const pre = process.env.ABLATE === '1' ? '' : prefetchKnowledge(pack, task.text);
  const route = routeRole(pack, task.text, Boolean(pre));
  // BARE=1：真裸模型——岗位卡、本能注入、预读全不给，只留题面与格式契约。
  // 这才是"有专家团 vs 没有专家团"的对照组；只关预读那一臂岗位卡还在，测不出增量。
  const BARE = process.env.BARE === '1';
  const system = BARE
    ? [
        '你是一名影视创作助理，请按要求完成任务。',
        '硬性要求：判据里要求"画面证据"就必须给具体名词或数字；不确定的片名/曲名/作者不要编造，写"未核实"。',
        '【输出格式（必须遵守）】',
        FORMAT[task.kind],
      ].join('\n')
    : [
        '你是全帧派专家团的执行专家。下面是你的岗位卡与本轮自动预读到的知识库片段。',
        '硬性要求：只用岗位卡允许的职责范围作答；判据里要求"画面证据"就必须给具体名词或数字；',
        '不确定的片名/曲名/作者不要编造，写"未核实"。',
        '',
        '【岗位卡】',
        roleCard(route.roleId || 'director'),
        '',
        '',
        '【输出格式（包内规范，必须遵守）】',
        FORMAT[task.kind],
        '',
        pre ? `【本轮预读知识】\n${pre}` : '（本轮无预读知识）',
        route.block ? `\n【本能注入】\n${route.block}` : '',
      ].filter(Boolean).join('\n');
  return { system, messages: [{ role: 'system', content: system }, { role: 'user', content: task.text }], route, pre };
}

const index = [];
for (const task of tasks) {
  const { messages, route, pre } = buildMessages(task);
  for (let round = 1; round <= ROUNDS; round += 1) {
    const t0 = Date.now();
    let answer = '';
    let error = '';
    try {
      const res = await chat(cfg, messages, [], cfg.model);
      answer = String(res.text ?? '').trim();
    } catch (e) {
      error = `${e?.message ?? e} | cause=${e?.cause?.code ?? e?.cause?.message ?? '-'}`;
    }
    const cost = Date.now() - t0;
    const file = path.join(outDir, `${task.id}-r${round}.md`);
    const head = [
      `# ${task.id}（第 ${round} 轮）`,
      '',
      `- 题面：${task.text}`,
      `- 判岗：${route.roleId || '(无岗)'} · level=${route.level} · 场景=${route.scene}`,
      `- 预读：${process.env.ABLATE === '1' ? '**消融（已关闭）**' : pre ? `${pre.length} 字` : '无'} · 注入：${route.block.length} 字`,
      `- 模型：${cfg.model} · 耗时：${(cost / 1000).toFixed(1)}s · 字数：${answer.length}`,
      error ? `- **调用失败**：${error}` : '',
      '',
      '---',
      '',
    ].filter((l) => l !== undefined).join('\n');
    fs.writeFileSync(file, `${head}${answer || '（空）'}\n`, 'utf8');
    console.log(`${task.id}-r${round}  ${route.roleId || '(无岗)'} L${route.level}  pre=${pre.length}B  ${(cost / 1000).toFixed(1)}s  ${answer.length}字${error ? `  ✗ ${error}` : ''}`);
    index.push({ id: task.id, round, role: route.roleId || '', level: route.level, preBytes: pre.length, cost, chars: answer.length, error, file: path.basename(file) });
  }
}

fs.writeFileSync(path.join(outDir, '_index.json'), JSON.stringify({ version: pack.version, model: cfg.model, tasks: index }, null, 2));
console.log(`\n完成 ${index.length} 次调用，失败 ${index.filter((r) => r.error).length} 次。答案在 ${outDir}`);
process.exit(index.some((r) => r.error) ? 1 : 0);
