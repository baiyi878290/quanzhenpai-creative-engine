/**
 * KD-R 压测机械层复现脚本（第五轮 · 2026-01-02）
 *
 * 运行：cd F:/mCodex-Studio && npx tsx scripts/kd-r-harness.mjs
 * 口径：与引擎运行时完全一致——先 prefetchKnowledge，再 routeRole(pack, text, Boolean(prefetch))。
 * 输出：每条一行 id|维度|判级|判岗|预读ms|路由ms|注入字数|命中库，末尾汇总时延分位。
 *
 * 与 KD-Q 的差异（刻意避开已被 3.143–3.147 修复的题型）：
 * - KD-Q 用过「两个时间层」「赋格三声部」「零台词零音乐」「一镜到底」，这些已被路由表/触发词覆盖；
 * - KD-R 全部换成**未被任何一轮覆盖**的命题（诗学结构、复式记账、抗原呈递、劫争、承重结构、
 *   锋面过境、三秒无人、背对镜头、静止镜头、尺度双轨、禁特效求超自然、素材三用途）。
 * - 难度自评依据与评审记录见报告 §二。
 *
 * 为什么保留而不是用完即删：报告要求"数据可追溯、可复现"，用例原文、调用顺序、
 * 时延口径、测试起止时间都在这里，任何人可原样重跑并得到同一判级。
 */
import path from 'node:path';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';
import { prefetchKnowledge } from '../src/desktop/assistant/prefetch.ts';

const pack = loadPack(path.resolve('pack'));
const NL = String.fromCharCode(10);

/** 20 条用例：id / 维度 / 原话 / 考察点（考察点即该条的专业能力考察维度） */
const Q = [
  // ── A 复杂命题创作：考"结构控制力"，不是题材识别 ──
  ['A1', '复杂命题', '用一首五言绝句的起承转合，排一场没有台词的夫妻争吵', '古典诗学结构→场面结构'],
  ['A2', '复杂命题', '一场戏里同时存在三个人各自的三个时间流速，不许用分屏', '多主体时间轴并置'],
  ['A3', '复杂命题', '让观众第三次看同一场戏才明白凶手是谁，且每次看都成立', '信息分层与重看价值'],
  ['A4', '复杂命题', '用一个动作的重复把二十年演完，中间不换景', '母题重复与时间压缩'],
  ['A5', '复杂命题', '拍一场什么都没发生的戏，但观众必须感到威胁', '负空间悬念的纯技法构建'],

  // ── B 跨领域内容整合：考"结构同构"，不是术语翻译 ──
  ['B1', '跨领域', '用会计的复式记账法结构，排一场三人分赃的戏', '非艺术领域结构迁移'],
  ['B2', '跨领域', '用免疫系统的抗原呈递机制，设计一场审讯的信息释放节奏', '生物机制→叙事节奏'],
  ['B3', '跨领域', '用围棋的劫争规则，写一场可以反复争夺的谈判', '规则系统→冲突机制'],
  ['B4', '跨领域', '用建筑学的承重结构，安排一场群戏的站位与力量关系', '工程结构→场面调度'],
  ['B5', '跨领域', '用气象学的锋面过境，写一场家族关系的转变', '自然过程→情感曲线'],

  // ── C 极限条件：考"通道剥夺"，不是时长压缩 ──
  ['C1', '极限条件', '三秒钟，一个镜头，不许有人，讲完这个人已经死了', '极短时长＋无人＋信息完整'],
  ['C2', '极限条件', '全片只有一句台词，且必须正好落在第 47 秒', '台词位置的精确控制'],
  ['C3', '极限条件', '一场戏里所有人都背对镜头，不许露脸', '表演通道剥夺'],
  ['C4', '极限条件', '用完全静止的镜头，表现一个人正在崩溃', '运动剥夺'],
  ['C5', '极限条件', '预算只够一个景别一个机位一个光源，拍完一场完整冲突', '资源极限下的完整性'],

  // ── D 多约束冲突：考"约束求解"，不是清单罗列 ──
  ['D1', '多约束', '竖屏四人同框单光源全程不超轴零台词，四分钟讲完一次决裂', '五约束同时成立'],
  ['D2', '多约束', '同一场戏要同时满足国内 L2 尺度与海外 R 级尺度', '尺度双轨冲突'],
  ['D3', '多约束', '十五秒内完成建置反转释放，且不许用剪辑', '单镜叙事容量'],
  ['D4', '多约束', '古装题材，禁一切特效，但必须有超自然感', '手段禁用与效果需求的矛盾'],
  ['D5', '多约束', '一场戏的素材同时用作片头正片预告三种用途', '素材多用途冲突'],
];

const lat = [];
let hit = 0;
const t0 = new Date();
prefetchKnowledge(pack, '暖机');
routeRole(pack, '暖机');

for (const [id, dim, q, focus] of Q) {
  const s = process.hrtime.bigint();
  const pre = prefetchKnowledge(pack, q);
  const preMs = Number(process.hrtime.bigint() - s) / 1e6;
  const s2 = process.hrtime.bigint();
  const r = routeRole(pack, q, Boolean(pre));
  const routeMs = Number(process.hrtime.bigint() - s2) / 1e6;
  lat.push(preMs + routeMs);
  const libs = pre.split(NL).filter((l) => l.indexOf('### references/') === 0)
    .map((l) => l.replace('### references/', '').replace('.md', ''));
  if (libs.length) hit += 1;
  console.log([id, dim, 'L' + r.level, r.roleId || '无岗', preMs.toFixed(2), routeMs.toFixed(2),
    String(pre.length), libs.slice(0, 2).join('+') || '零注入', focus].join('|'));
}

lat.sort((a, b) => a - b);
const n = lat.length;
console.log('LAT p50 ' + lat[Math.floor(n * 0.5)].toFixed(2)
  + ' p95 ' + lat[Math.floor(n * 0.95)].toFixed(2)
  + ' max ' + lat[n - 1].toFixed(2)
  + ' sum ' + lat.reduce((a, b) => a + b, 0).toFixed(1));
console.log('有库注入 ' + hit + '/' + n + ' · 零库注入 ' + (n - hit) + '/' + n);
console.log('测试窗口 ' + t0.toISOString() + ' → ' + new Date().toISOString());
