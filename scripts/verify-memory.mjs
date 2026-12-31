/**
 * 三层记忆门禁
 *
 * 记忆系统的失败方式是「悄悄少给或多给上下文」：召回少了模型当没这回事、召回多了挤掉真实需求，
 * 都不会报错。所以这里把跨轮保留、重启还原、任务恢复、隔离、膨胀、合并、蒸馏、预算这些边界逐一钉住。
 *
 * 跑法：npm run verify:memory（即 tsx scripts/verify-memory.mjs）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../src/desktop/assistant/memory/store.ts';
import { recallBlock } from '../src/desktop/assistant/memory/recall.ts';
import { distill } from '../src/desktop/assistant/memory/compact.ts';
import { rememberTurn, trackTask } from '../src/desktop/assistant/memory/index.ts';
import { DEFAULT_MEMORY_LIMITS } from '../src/desktop/assistant/memory/types.ts';

const results = [];
const check = (name, fn) => {
  try {
    const detail = fn();
    results.push({ ok: true, name, detail: detail || '' });
  } catch (error) {
    results.push({ ok: false, name, detail: error.message });
  }
};
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const tmpDirs = [];
const tempDir = (label) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mcodex-memory-${label}-`));
  tmpDirs.push(dir);
  return dir;
};

/** 造一段与其它样本几乎不重叠的中文噪声：用来验证淘汰时不会被相似合并干扰 */
const POOL = Array.from(
  '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光',
);
let seed = 20261231;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const noise = (len) => Array.from({ length: len }, () => POOL[Math.floor(rand() * POOL.length)]).join('');

const SESSION = 'session-shenyan';

// 第 1 项用到的目录要给第 2 项复用（重启还原必须指向同一目录）
const longTermDir = tempDir('longterm');

let firstRecallIds = [];

check('多轮不丢关键信息：40 轮后仍能召回第 3 轮定下的设定', () => {
  const store = new MemoryStore({ dir: longTermDir });
  for (let turn = 1; turn <= 40; turn += 1) {
    const userText = turn === 3 ? '记住：主角叫沈砚，不要冷色调' : `第 ${turn} 轮：把分镜往下推一点`;
    rememberTurn(store, { sessionId: SESSION, userText });
    store.appendTurn(SESSION, 'user', userText);
    store.appendTurn(SESSION, 'assistant', `好的，第 ${turn} 轮已经处理完。`);
  }
  const facts = store.recall('继续第一集分镜，主角还是沈砚，别用冷色调', { sessionId: SESSION });
  assert(facts.length > 0, '40 轮后完全没有召回');
  const joined = facts.map((fact) => fact.text).join('|');
  assert(joined.includes('沈砚'), `召回的文本里没有「沈砚」：${joined}`);
  assert(joined.includes('冷色调'), `召回的文本里没有「冷色调」：${joined}`);
  firstRecallIds = facts.map((fact) => fact.id);
  return `${facts.length} 条召回，含沈砚与冷色调`;
});

check('重启还原：第二个实例指向同一目录，召回结果与第一个一致', () => {
  const store = new MemoryStore({ dir: longTermDir });
  const facts = store.recall('继续第一集分镜，主角还是沈砚，别用冷色调', { sessionId: SESSION });
  const ids = facts.map((fact) => fact.id);
  assert(ids.length === firstRecallIds.length, `条数不一致：${ids.length} vs ${firstRecallIds.length}`);
  assert(ids.join(',') === firstRecallIds.join(','), `召回顺序或内容不一致：${ids.join(',')}`);
  assert(store.corruptLines === 0, `JSONL 出现 ${store.corruptLines} 行坏行`);
  return `${ids.length} 条，顺序一致`;
});

check('会话中断恢复：3/5 步的任务重启后仍是 3/5、状态 active', () => {
  const dir = tempDir('resume');
  const store = new MemoryStore({ dir });
  const task = trackTask(store, {
    sessionId: SESSION,
    title: '第一集分镜',
    steps: ['收人物设定', '定场景', '写分镜', '出图', '粗剪'].map((name) => ({ name, status: 'pending' })),
  });
  for (const step of ['收人物设定', '定场景', '写分镜']) store.setStep(task.id, step, 'done');
  store.upsertTask({
    id: task.id,
    sessionId: SESSION,
    title: task.title,
    status: 'active',
    steps: store.listTasks(SESSION)[0].steps,
    artifacts: ['shots/shot_03.mp4'],
    scope: task.scope,
  });

  const reopened = new MemoryStore({ dir });
  const [restored] = reopened.listTasks(SESSION, 'active');
  assert(restored, '重启后找不到活跃任务');
  const done = restored.steps.filter((step) => step.status === 'done').length;
  assert(done === 3, `期望 3 步完成，实际 ${done}`);
  assert(restored.steps.length === 5, `期望 5 步，实际 ${restored.steps.length}`);
  assert(restored.status === 'active', `状态应为 active，实际 ${restored.status}`);
  assert(restored.artifacts.includes('shots/shot_03.mp4'), '产物路径丢失');
  return `${done}/${restored.steps.length} · ${restored.status}`;
});

check('跨任务隔离：A 任务域的事实不出现在 B 任务域召回里', () => {
  const store = new MemoryStore({ dir: tempDir('scope') });
  store.remember({
    kind: 'fact',
    text: 'A 任务的暗号是青鸟',
    keys: ['青鸟'],
    weight: 0.9,
    scope: 'task-A',
    sessionId: SESSION,
    pinned: false,
  });
  const inA = store.recall('青鸟', { sessionId: SESSION, scope: 'task-A' });
  const inB = store.recall('青鸟', { sessionId: SESSION, scope: 'task-B' });
  assert(inA.length === 1, `A 任务域应召回 1 条，实际 ${inA.length}`);
  assert(inB.length === 0, `B 任务域召回了别的任务域事实：${inB.map((fact) => fact.text).join('|')}`);
  return 'A 命中 1 / B 命中 0';
});

check('作品级事实跨任务域：偏好与设定能跨，任务内推导不能', () => {
  const store = new MemoryStore({ dir: tempDir('scope-cross') });
  store.remember({
    kind: 'preference',
    text: '记住：不要冷色调',
    keys: ['冷色调'],
    weight: 0.9,
    scope: 'task-A',
    sessionId: SESSION,
    pinned: true,
  });
  store.remember({
    kind: 'decision',
    text: '主角就叫沈砚',
    keys: ['沈砚'],
    weight: 0.8,
    scope: 'task-A',
    sessionId: SESSION,
    pinned: false,
  });
  const inB = store.recall('冷色调 沈砚', { sessionId: SESSION, scope: 'task-B' });
  assert(inB.length === 2, `B 任务域应带回 2 条作品级事实，实际 ${inB.length}`);
  return `跨域带回 ${inB.length} 条`;
});

check('膨胀被压住：写 600 条后 prune，总数 ≤ 500 且 pinned 没被淘汰', () => {
  const store = new MemoryStore({ dir: tempDir('bulk') });
  store.remember({
    kind: 'preference',
    text: '记住：主角叫沈砚',
    keys: ['沈砚'],
    weight: 0.9,
    scope: 'bulk',
    sessionId: SESSION,
    pinned: true,
  });
  for (let i = 0; i < 600; i += 1) {
    store.remember({
      kind: 'fact',
      text: `${i} 号道具：${noise(12)}`,
      keys: [`道具${i}`],
      weight: 0.3,
      scope: 'bulk',
      sessionId: SESSION,
      pinned: false,
    });
  }
  const before = store.stats().facts;
  const result = store.prune();
  const after = store.stats().facts;
  assert(before > 500, `写入后应有 >500 条，实际 ${before}`);
  assert(after <= DEFAULT_MEMORY_LIMITS.maxFacts, `prune 后仍有 ${after} 条，超过 ${DEFAULT_MEMORY_LIMITS.maxFacts}`);
  const kept = store.recall('沈砚', { sessionId: SESSION, limit: 50 });
  assert(kept.some((fact) => fact.pinned && fact.text.includes('沈砚')), 'pinned 事实被淘汰了');
  return `${before} → ${after}，merged=${result.merged} evicted=${result.evicted}`;
});

check('相似合并：3 条措辞相近的偏好合并成 1 条，hits 累加', () => {
  const store = new MemoryStore({ dir: tempDir('merge') });
  const base = {
    kind: 'preference',
    keys: ['冷色调'],
    weight: 0.9,
    scope: 'merge',
    sessionId: SESSION,
    pinned: true,
  };
  store.remember({ ...base, text: '不要冷色调' });
  store.recall('冷色调', { sessionId: SESSION });
  store.touch(store.recall('冷色调', { sessionId: SESSION }).map((fact) => fact.id));
  store.remember({ ...base, text: '不要冷色调。' });
  store.remember({ ...base, text: '不要冷色调！' });
  const facts = store.recall('冷色调', { sessionId: SESSION, limit: 10 });
  assert(store.stats().facts === 1, `期望合并成 1 条，实际 ${store.stats().facts} 条`);
  assert(facts.length === 1, `召回应只有 1 条，实际 ${facts.length}`);
  assert(facts[0].hits >= 3, `hits 没有累加，实际 ${facts[0].hits}`);
  return `1 条，hits=${facts[0].hits}`;
});

check('短期蒸馏：20 轮后仍能保住「7 秒」「不许改台词」', () => {
  const turns = Array.from({ length: 20 }, (_, index) => ({
    role: 'user',
    text:
      index === 2
        ? '片头必须是 7 秒，不许改台词'
        : index === 15
          ? '第 15 轮只想聊聊天，没有任何硬要求'
          : `第 ${index} 轮：继续往下推`,
    at: new Date(Date.now() - (20 - index) * 60000).toISOString(),
  }));
  const { kept, distilled } = distill(turns, DEFAULT_MEMORY_LIMITS);
  assert(kept.length === DEFAULT_MEMORY_LIMITS.maxTurns, `保留轮数应为 ${DEFAULT_MEMORY_LIMITS.maxTurns}，实际 ${kept.length}`);
  const joined = distilled.join('|');
  assert(joined.includes('7 秒'), `蒸馏结果里没有「7 秒」：${joined}`);
  assert(joined.includes('不许改台词'), `蒸馏结果里没有「不许改台词」：${joined}`);
  assert(!joined.includes('只想聊聊天'), '蒸馏把没有硬信息的闲聊也留下来了');

  // 走一遍真实写入路径：蒸馏出来的句子必须立刻沉到长期层
  const store = new MemoryStore({ dir: tempDir('distill') });
  for (const turn of turns) store.appendTurn(SESSION, turn.role, turn.text);
  const found = store.recall('改台词 7 秒', { sessionId: SESSION, limit: 10 });
  const texts = found.map((fact) => fact.text).join('|');
  assert(texts.includes('不许改台词'), `长期层里找不到「不许改台词」：${texts}`);
  return `${kept.length} 轮保留 / ${distilled.length} 句蒸馏`;
});

check('预算截断不切半句：budgetChars 很小时每行都是完整句', () => {
  const store = new MemoryStore({ dir: tempDir('budget'), limits: { recallBudgetChars: 120 } });
  const facts = [
    { text: '用户偏好统一使用暖色调，避免冷色调参与夜景调色。', keys: ['暖色调', '冷色调'] },
    { text: '主角沈砚的发色设定为墨黑，不允许中途改成浅色。', keys: ['沈砚'] },
    { text: '夜景分镜统一走 7 秒节奏，不许改台词长度。', keys: ['夜景分镜'] },
  ];
  for (const fact of facts) {
    store.remember({ ...fact, kind: 'preference', weight: 0.9, scope: 'budget', sessionId: SESSION, pinned: true });
  }
  const block = recallBlock(store, SESSION, '暖色调 冷色调 沈砚 夜景分镜', 'budget');
  const lines = block.split('\n').filter((line) => line.startsWith('- '));
  assert(lines.length >= 1, '预算内一条都没放下');
  for (const line of lines) {
    assert(/）$/.test(line), `这一行不是完整句（结尾不是右括号）：${line}`);
    assert(
      facts.some((fact) => line.includes(fact.text.replace(/[。！？]+$/, ''))),
      `这一行有半截内容：${line}`,
    );
  }
  assert(lines.length < facts.length, `预算 120 字却放下了全部 ${facts.length} 条，说明没有截断`);
  return `${lines.length}/${facts.length} 条，均完整`;
});

check('召回幂等：同一 query 两次调用结果一致', () => {
  const store = new MemoryStore({ dir: longTermDir });
  const first = store.recall('主角沈砚 冷色调', { sessionId: SESSION });
  const second = store.recall('主角沈砚 冷色调', { sessionId: SESSION });
  const ids = (list) => list.map((fact) => fact.id).join(',');
  assert(ids(first) === ids(second), `两次召回不一致：${ids(first)} vs ${ids(second)}`);
  const hits = (list) => list.map((fact) => fact.hits).join(',');
  assert(hits(first) === hits(second), 'recall 不该改 hits（计数由 touch 负责）');
  return `${first.length} 条，两次一致`;
});

check('容错：JSONL 坏行跳过并计数，tasks.json 损坏备份成 .bad 后重建', () => {
  const dir = tempDir('corrupt');
  const store = new MemoryStore({ dir });
  store.remember({
    kind: 'fact',
    text: '主角叫沈砚',
    keys: ['沈砚'],
    weight: 0.8,
    scope: 'corrupt',
    sessionId: SESSION,
    pinned: false,
  });
  fs.appendFileSync(path.join(dir, 'facts.jsonl'), '{这行不是合法 JSON\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'tasks.json'), '{坏掉的表', 'utf8');

  const reopened = new MemoryStore({ dir });
  assert(reopened.corruptLines === 1, `坏行计数应为 1，实际 ${reopened.corruptLines}`);
  assert(reopened.stats().facts === 1, `好数据应保留 1 条，实际 ${reopened.stats().facts}`);
  assert(reopened.stats().tasks === 0, `坏任务表应重建为空，实际 ${reopened.stats().tasks}`);
  const bad = fs.readdirSync(dir).filter((name) => name.startsWith('tasks.json.bad-'));
  assert(bad.length === 1, `期望留下 1 个 .bad 备份，实际 ${bad.length}`);
  return `坏行 1 / 备份 ${bad[0]}`;
});

check('抽取扩面：五类句式各归其类', () => {
  const store = new MemoryStore({ dir: tempDir('extract-kinds') });
  const cases = [
    ['不要冷色调，整体偏暖', 'preference'],
    ['我希望能再亮一点', 'preference'],
    ['以后都按 1080p 出', 'preference'],
    ['主角就叫沈砚', 'decision'],
    ['单镜时长 7 秒', 'fact'],
  ];
  const miss = [];
  for (const [text, kind] of cases) {
    const got = rememberTurn(store, { sessionId: SESSION, userText: text });
    if (!got.length || got[0].kind !== kind) {
      miss.push(`${text}→${got[0]?.kind ?? '未入库'}(期望 ${kind})`);
    }
  }
  assert(!miss.length, miss.join('；'));
  return `${cases.length} 句式全对`;
});

check('抽取不越界：闲聊与含糊评价不入库', () => {
  const store = new MemoryStore({ dir: tempDir('extract-negative') });
  const texts = ['你好，继续', '帮我看看这个文件', '嗯这个方案我觉得还行'];
  const got = texts.flatMap((text) => rememberTurn(store, { sessionId: SESSION, userText: text }));
  assert(got.length === 0, `不该入库却记了 ${got.length} 条：${got.map((f) => f.text).join('；')}`);
  return '3 句均未入库';
});

check('单轮上限：长段粘贴最多 3 条', () => {
  const store = new MemoryStore({ dir: tempDir('extract-cap') });
  const text = Array.from({ length: 10 }, (_, i) => `不要用第${i}种冷色`).join('。');
  const got = rememberTurn(store, { sessionId: SESSION, userText: text });
  assert(got.length === 3, `期望 3 条，实际 ${got.length}`);
  return '10 句只取前 3';
});

check('改口择一：新旧冲突只召回最新一条', () => {
  const store = new MemoryStore({ dir: tempDir('supersede') });
  store.remember({
    kind: 'preference',
    text: '不要冷色调',
    keys: ['色调'],
    weight: 0.85,
    scope: 's1',
    sessionId: SESSION,
    pinned: false,
  });
  const latest = store.remember({
    kind: 'preference',
    text: '改成暖色调',
    keys: ['色调'],
    weight: 0.85,
    scope: 's1',
    sessionId: SESSION,
    pinned: false,
  });
  const lines = recallBlock(store, SESSION, '色调').split('\n').filter((line) => line.startsWith('- '));
  assert(lines.length === 1, `应只召回 1 条，实际 ${lines.length}`);
  assert(lines[0].includes('暖色调'), `应保留最新那条，实际：${lines[0]}`);
  return `保留「${latest.text}」`;
});

check('假否定不入库：「不要紧/不得不」不是约束', () => {
  const store = new MemoryStore({ dir: tempDir('extract-fake-neg') });
  const texts = ['不要紧，我们慢慢来', '这里不得不改用替身'];
  const got = texts.flatMap((text) => rememberTurn(store, { sessionId: SESSION, userText: text }));
  assert(got.length === 0, `假否定被记了 ${got.length} 条：${got.map((f) => f.text).join('；')}`);
  return '2 句均未入库';
});

const failed = results.filter((result) => !result.ok);
for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.detail ? `  — ${result.detail}` : ''}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);

for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
