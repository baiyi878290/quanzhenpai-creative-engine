/**
 * KD-Q 压测机械层复现脚本（第四轮）
 *
 * 运行：cd F:/mCodex-Studio && npx tsx scripts/kd-q-harness.mjs
 * 口径：与引擎运行时完全一致——先 prefetchKnowledge，再 routeRole(pack, text, Boolean(prefetch))。
 * 输出：每条一行 id|维度|判级|判岗|预读ms|路由ms|注入字数|命中库，末尾汇总时延分位。
 *
 * 为什么保留这个文件而不是用完即删：KD-Q 报告要求"数据可追溯、可复现"，
 * 用例原文、调用顺序、时延口径都在这里，任何人可原样重跑。
 */
import path from 'node:path';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';
import { prefetchKnowledge } from '../src/desktop/assistant/prefetch.ts';

const pack = loadPack(path.resolve('pack'));
const NL = String.fromCharCode(10);

/** 20 条用例：id / 维度 / 原话 / 考察点 */
const Q = [
  // ── A 复杂命题创作：考"结构控制力"，不是题材识别 ──
  ['A1', '复杂命题', '同一镜里让观众看见 2019 和 2024 两个时间层，不许用叠化', '单镜内时空分层'],
  ['A2', '复杂命题', '一句话不说，用三个道具的移动讲完一次背叛', '道具承担叙事'],
  ['A3', '复杂命题', '观众要比角色早 8 秒知道真相，且不许用旁白', '信息差调度'],
  ['A4', '复杂命题', '把一次呼吸写成一场戏，全片只有呼吸声', '非语言叙事'],
  ['A5', '复杂命题', '三分钟里让同一个人死两次，观众第二次才哭', '重复结构的情感递进'],

  // ── B 跨领域内容整合：考"结构同构"，不是术语翻译 ──
  ['B1', '跨领域', '用赋格的三声部对位法排一场三人谈判', '音乐结构转调度'],
  ['B2', '跨领域', '把拓扑学的不动点定理拍成一场追逐', '抽象数学具象化'],
  ['B3', '跨领域', '用法条竞合的裁决逻辑做一场庭审剪辑', '法律推理转叙事'],
  ['B4', '跨领域', '用递归函数的结构写一场梦', '程序结构转叙事'],
  ['B5', '跨领域', '把经络交会穴做成群像调度', '非视觉体系的空间化'],

  // ── C 极限条件：考"通道剥夺"，不是时长压缩 ──
  ['C1', '极限条件', '零台词零音乐零环境声，只有三个人', '绝对静默叙事'],
  ['C2', '极限条件', '全片一个固定机位不许变焦，讲完十年', '单构图时间跨度'],
  ['C3', '极限条件', '只有 3 秒，讲一个完整反转', '极限压缩'],
  ['C4', '极限条件', '全程背光，看不见任何一张脸', '逆光叙事'],
  ['C5', '极限条件', '8 秒内三次反转，不许剪辑', '单镜内信息战'],

  // ── D 多约束冲突：考"约束求解"，不是清单罗列 ──
  ['D1', '多约束', '竖屏四人同框不越轴单一光源零台词', '五约束同时成立'],
  ['D2', '多约束', '儿童可看分级，但要拍真实碎尸案改编', '分级与题材硬冲突'],
  ['D3', '多约束', '零道具预算，要拍出史诗感', '无资产条件下的规模感'],
  ['D4', '多约束', '方言台词，要过国际发行，还要听障可看', '三重交付约束'],
  ['D5', '多约束', '一镜到底，但要表现三次时间跳跃', '长镜与跳时冲突'],
];

const lat = [];
let hit = 0;
prefetchKnowledge(pack, '暖机');
routeRole(pack, '暖机');

for (const [id, dim, q] of Q) {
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
    String(pre.length), libs.slice(0, 2).join('+') || '零注入'].join('|'));
}

lat.sort((a, b) => a - b);
const n = lat.length;
console.log('LAT p50 ' + lat[Math.floor(n * 0.5)].toFixed(2)
  + ' p95 ' + lat[Math.floor(n * 0.95)].toFixed(2)
  + ' max ' + lat[n - 1].toFixed(2)
  + ' sum ' + lat.reduce((a, b) => a + b, 0).toFixed(1));
console.log('有库注入 ' + hit + '/' + n + ' · 零库注入 ' + (n - hit) + '/' + n);
