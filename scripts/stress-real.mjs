/**
 * 真实用户语料压测（KD-H 第三轮 · 2027-01-01）
 *
 * 与第二轮的区别：前两轮用的是**按触发词自动生成的探针句**与**我写的语料**，
 * 这一轮只用**真实使用记录**，两类来源分开统计，绝不混在一起算命中率：
 *
 *   1) 会话日志：引擎的 assistant/sessions/*.json 里 role=user 的原话（真日志）
 *   2) 转录引用：包内 samples / references 里带引号的用户原话（我当年记下来的，非日志）
 *
 * 判据（与前面几轮不同，因为真实句子不预设"该派哪个岗"）：
 *   - **元问题不许派岗**：问"你能做什么""为什么报错"这类，落 4/5 级才算对
 *   - **创作问法必须派得到岗**：出现创作语汇的句子，落 1/2 级且 roleId 非空
 *   - 预读命中率单列（真实句子里能自动取到库的比例）
 *
 * 跑法：
 *   npx tsx scripts/stress-real.mjs                 # 用默认会话目录
 *   SESSIONS_DIR="<dir>" npx tsx scripts/stress-real.mjs
 *   REAL_CORPUS="<md 文件>" npx tsx scripts/stress-real.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole, decideScene } from '../src/desktop/assistant/route.ts';
import { prefetchKnowledge } from '../src/desktop/assistant/prefetch.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const pack = loadPack(path.join(repoRoot, 'pack'));
if (!pack) {
  console.log('FAIL  专家包不可加载');
  process.exit(1);
}

const SESSIONS_DIR = process.env.SESSIONS_DIR
  || 'F:/mCodex Studio/assistant/sessions';
const REAL_CORPUS = process.env.REAL_CORPUS
  || path.resolve(repoRoot, '..', 'quanzhenpai-studio', 'samples', 'kd-h-real-corpus.md');

/* 元问题特征：问工具/系统/自己，而不是问题材 */
const META_PAT = /(你能做什么|你什么做不了|你是谁|为什么.*(报错|启动|失败|不工作)|怎么用你|还有.*吗[？?]?$|^你好|介绍一下你|命令审批|MCP|余额|为什么[？?]?$|你帮我做$)/;
/* 创作语汇（与 route.ts 的 CREATIVE_WORDS 口径一致，用于判断"这句是不是创作问题"） */
const CREATIVE_PAT = /(剧本|分镜|镜头|运镜|景别|机位|灯光|布光|美术|场景|台词|表演|演员|选角|化妆|造型|服装|道具|剪辑|调色|配乐|配音|音效|混音|字幕|特效|后期|成片|短剧|漫剧|剧集|剧组|角色|拍摄|抽卡|提示词|拉片|质检|宣发|片头|片尾|预告|场记|统筹|美学|调性|走位|调度|连戏)/;

/* ───────── 1 读真实会话日志 ───────── */
function readSessions(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || f === 'index.json') continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      continue;
    }
    for (const m of data.messages ?? []) {
      if (m?.role !== 'user') continue;
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      const clean = text.replace(/\s+/g, ' ').trim();
      if (clean.length >= 2) out.push({ text: clean, from: f.slice(0, 8), kind: '日志' });
    }
  }
  return out;
}

/* ───────── 2 读转录引用（包内带引号的用户原话） ───────── */
function readQuotes(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^-\s+[「“"](.+?)[」”"]/.exec(line.trim());
    if (m && m[1].trim().length >= 4) out.push({ text: m[1].trim(), from: '转录', kind: '引用' });
  }
  return out;
}

// 日志与快照常常同源（快照就是从日志落的），必须**按原话去重**，否则同一条被算两次、把 N 吹大
const seen = new Set();
const rows = [...readSessions(SESSIONS_DIR), ...readQuotes(REAL_CORPUS)]
  .filter((r) => (seen.has(r.text) ? false : (seen.add(r.text), true)));
if (!rows.length) {
  console.log('FAIL  没有取到任何真实语料（检查 SESSIONS_DIR / REAL_CORPUS）');
  process.exit(1);
}

/* ───────── 3 逐条判 ───────── */
const judged = rows.map((r) => {
  const route = routeRole(pack, r.text);
  const pre = prefetchKnowledge(pack, r.text);
  const scene = decideScene(r.text);
  const meta = META_PAT.test(r.text);
  const creative = CREATIVE_PAT.test(r.text);
  // 判对判错：元问题→必须 4/5 级；创作问题→必须 1/2 级且有岗；两者都不沾→只要不硬派岗（4/5 级）
  let verdict;
  if (meta && !creative) verdict = route.level >= 4 && !route.roleId ? 'ok' : 'over';
  else if (creative) verdict = route.level <= 2 && route.roleId ? 'ok' : 'miss';
  else verdict = route.level >= 4 && !route.roleId ? 'ok' : 'over';
  return {
    ...r,
    level: route.level,
    role: route.roleId ?? '',
    pre: pre.includes('.md') ? 'hit' : 'none',
    scene: scene.scene,
    meta, creative, verdict,
  };
});

const group = (kind) => judged.filter((r) => r.kind === kind);
const rate = (list) => (list.length ? Math.round((list.filter((r) => r.verdict === 'ok').length / list.length) * 100) : 0);

for (const kind of ['日志', '引用']) {
  const list = group(kind);
  if (!list.length) continue;
  const ok = list.filter((r) => r.verdict === 'ok').length;
  const preHit = list.filter((r) => r.pre === 'hit').length;
  console.log(`\n[${kind}] ${list.length} 句 · 判定正确 ${ok}/${list.length}（${rate(list)}%）· 预读命中 ${preHit}/${list.length}`);
  for (const r of list) {
    const flag = r.verdict === 'ok' ? ' ' : (r.verdict === 'over' ? '!' : 'x');
    console.log(`  ${flag} L${r.level} ${(r.role || '(无岗)').padEnd(24)} pre=${r.pre.padEnd(4)} ${r.meta ? '[元]' : r.creative ? '[创作]' : '[其他]'} 「${r.text.slice(0, 46)}」`);
  }
}

const all = judged;
const okAll = all.filter((r) => r.verdict === 'ok').length;
const over = all.filter((r) => r.verdict === 'over');
const miss = all.filter((r) => r.verdict === 'miss');
console.log(`\n合计 ${all.length} 句：判对 ${okAll}（${rate(all)}%）· 误派 ${over.length} · 漏派 ${miss.length}`);

const out = process.env.REAL_OUT;
if (out) {
  fs.writeFileSync(out, JSON.stringify({ sessionsDir: SESSIONS_DIR, corpus: REAL_CORPUS, total: all.length, ok: okAll, rows: judged }, null, 2));
  console.log(`明细已写：${out}`);
}
process.exit(okAll / all.length >= 0.85 ? 0 : 1);
