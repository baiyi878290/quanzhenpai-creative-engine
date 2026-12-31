/**
 * 记忆抽取/召回的真人对话回放（诊断用，不是门禁）
 *
 * 它跑的是真实代码路径（rememberTurn → MemoryStore → recallBlock），只有"用户说什么"
 * 是写好的脚本——用来回答一个门禁答不了的问题：**召回内容到底有没有用、噪声有多大**。
 *
 * 跑法：npm run replay:memory（或直接用 tsx 执行本文件）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../src/desktop/assistant/memory/store.ts';
import { recallBlock } from '../src/desktop/assistant/memory/recall.ts';
import { memoryBlockFor, rememberTurn } from '../src/desktop/assistant/memory/index.ts';

const SESSION = 'demo-short-drama';

/** 一段真实的短剧前期对话：含设定、偏好、参数、改口、闲聊、口头语、无关话题 */
const DIALOG = [
  '我们做一部竖屏短剧，第一集 90 秒左右',
  '记住：主角叫沈砚，28 岁，律师',
  '女主角就叫苏晚',
  '不要冷色调，整体偏暖',
  '单镜时长 7 秒',
  '色调这块我希望能再亮一点',
  '改成暖橘色的夜戏',
  '帮我拆分镜',
  '今天天气不错',
  '不要紧，我们慢慢来',
  '分辨率 1080x1920，帧率 24fps',
  '以后都按 16:9 出',
  '前面说错了，最终用 9:16',
];

/** 三句"下一轮真实会问的话"，用来看召回是否相关 */
const QUERIES = [
  '第二集的分镜怎么排，色调按什么定',
  '沈砚的台词风格',
  '时长和分辨率是多少',
  '画幅比例用多少',
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-memory-'));
const store = new MemoryStore({ dir });
const pad = (text, width) => `${text}${' '.repeat(Math.max(0, width - [...text].length))}`;

console.log(`记忆库：${dir}\n`);
console.log(`${pad('轮次', 6)}${pad('入库', 6)}${pad('类型/权重', 22)}输入`);
console.log('-'.repeat(96));
DIALOG.forEach((text, index) => {
  const got = rememberTurn(store, { sessionId: SESSION, userText: text });
  const tag = got.length ? got.map((fact) => `${fact.kind}/${fact.weight}`).join(',') : '—';
  console.log(`${pad(String(index + 1), 6)}${pad(got.length ? `${got.length} 条` : '未入库', 6)}${pad(tag, 22)}${text}`);
});

const stats = store.stats();
const factsFile = path.join(dir, 'facts.jsonl');
const bytes = fs.existsSync(factsFile) ? fs.statSync(factsFile).size : 0;
console.log(`\n入库总计：${stats.facts} 条事实｜facts.jsonl ${bytes} 字节｜短期 ${stats.shortTurns} 轮`);

console.log('\n=== 逐条事实（长期层实际内容）===');
const byId = new Map();
for (const line of fs.existsSync(factsFile) ? fs.readFileSync(factsFile, 'utf8').split('\n') : []) {
  if (!line.trim()) continue;
  try {
    const fact = JSON.parse(line);
    byId.set(fact.id, fact);
  } catch {
    // 坏行跳过：这不是校验器，诊断时不该被一行脏数据打断
  }
}
for (const fact of byId.values()) {
  const keys = fact.keys.length ? fact.keys.join('/') : '（空）';
  console.log(`- [${fact.kind}] ${fact.text}｜keys=${keys}｜w=${fact.weight}${fact.pinned ? '｜pinned' : ''}`);
}
console.log(`合计 ${byId.size} 条（含被降权的旧版本）`);

for (const query of QUERIES) {
  const block = memoryBlockFor(store, SESSION, query);
  console.log(`\n=== 召回注入块（query：${query}）${block.length} 字 ===`);
  console.log(block || '（空——本轮不会注入任何记忆）');
}
