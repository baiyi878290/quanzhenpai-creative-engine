/**
 * 岗位路由：把一句人话判到「该由谁接、注入多少」（P2 五级触发）
 *
 * 分级（命中即停，不叠加）：
 *   1 点名      文本里出现岗位 id / 花名 / 职务  → 注入该岗全量本能
 *   2 任务类型  入口关键词命中 → 在入口内按岗位触发词选岗 → 注入首产物 + 输出规范
 *               入口一个都没命中时，退回全库触发词匹配（旧行为）
 *   3 关键词    命中知识库路由表                 → 由 prefetchKnowledge 负责注入
 *   4 兜底      有创作语汇但无对口岗             → 只注入主理人 + P1 索引
 *   5 无关      连创作语汇都没有                 → 零注入，且不带专家团工具
 *
 * 设计约束：
 * - 本模块只做判定与文本拼装，不读盘以外的事、不调模型，判据可复算、可被门禁断言。
 * - 注入量逐级递减并硬截断：岗位全量 1200 字 / 任务类型 900 字 / 兜底 800 字。
 * - 第 5 级返回空串，由调用方把 pack 置空，从工具表里摘掉专家团工具。
 * - 入口是检索层不是权限层：入口只负责缩小范围，不改变岗位的 P0–P3 优先级。
 */
import type { Pack, PackEngineCapability, PackEntryPoint, PackEntryPrecheck, PackInstinct } from '../../pack/loader.js';
import { gateBlock, requiredGates } from './gates.js';

export type RouteLevel = 1 | 2 | 3 | 4 | 5;

export interface RoleRoute {
  level: RouteLevel;
  /** 命中的岗位 id；null 表示本轮没有具体岗位 */
  roleId: string | null;
  /** 判定依据，写进可观测日志，便于复盘为什么选了这个岗 */
  reason: string;
  /** 直接拼进本轮 task 的文本；第 5 级为空串 */
  block: string;
  /** 选中岗位适用的前置判定（PC-1 条目）；取不到为空数组 */
  precheck: PackEntryPrecheck[];
  /** 选中岗位在 II-1 里引用的判据 id；取不到为空数组 */
  judgementIds: string[];
}

/** 创作语汇：出现任意一个就认为"这事与影视创作有关"，否则按无关处理 */
const CREATIVE_WORDS = [
  '剧本', '分镜', '镜头', '运镜', '景别', '机位', '灯光', '布光', '美术', '场景',
  '台词', '表演', '演员', '选角', '化妆', '造型', '服装', '道具', '剪辑', '调色',
  '配乐', '配音', '音效', '混音', '字幕', '特效', '后期', '成片', '短剧', '漫剧',
  '剧集', '剧组', '角色', '人物小传', '拍摄', '抽卡', '提示词', '拉片', '质检',
  '宣发', '片头', '片尾', '预告', '拍摄计划', '场记', '统筹',
];

/* ── 场景化工具白名单（C3） ──
   同一套工具表不该在三种完全不同的场景里都挂满：
   - chat    纯问答：只给编码/知识工具，不挂工作台动作、不挂本机控制、不挂外部集成；
   - create  创作与落地：加工作台动作（建项目/生图/拆分镜/导出）与外部集成；
   - control 电脑控制：再加本机原生能力（截屏/鼠标/键盘/窗口）。
   判定只看用户这一轮的原话，可复算、可被门禁断言；判错时用户再补一句就能切场景，
   不会像权限那样把人锁死。 */
export type ToolScene = 'chat' | 'create' | 'control';

export interface ScenePick {
  scene: ToolScene;
  /** 判定依据，写进日志便于核对为什么这么裁 */
  reason: string;
}

/** 电脑控制语汇：出现即按"操作本机"处理，优先级高于创作 */
const CONTROL_WORDS = [
  '截屏', '截图', '鼠标', '键盘', '右键', '双击', '点击', '拖拽窗口', '桌面',
  '剪贴板', '输入框', '快捷键', '切换窗口', '打开软件', '自动化操作', '本机',
  '资源管理器', '任务栏', '窗口大小', '滚动条',
];

/** 创作/落地语汇：在 CREATIVE_WORDS 之外补上工作台动作与产物形态 */
const CREATE_WORDS = [
  '建项目', '新建项目', '工作台', '画布', '节点', '生图', '出图', '生成图片',
  '生成视频', '时间线', '导出', '渲染', '素材', '配方', '模板', '批量',
];

function hitWord(input: string, words: string[]): string {
  return words.find((word) => word && input.includes(word)) ?? '';
}

/** 场景判定：控制 > 创作 > 问答，命中即停 */
export function decideScene(text: string): ScenePick {
  const input = (text || '').trim();
  if (!input) return { scene: 'chat', reason: '空输入按问答处理' };
  const control = hitWord(input, CONTROL_WORDS);
  if (control) return { scene: 'control', reason: `命中控制语汇「${control}」` };
  const create = hitWord(input, [...CREATIVE_WORDS, ...CREATE_WORDS]);
  if (create) return { scene: 'create', reason: `命中创作语汇「${create}」` };
  return { scene: 'chat', reason: '无控制/创作语汇，按纯问答处理' };
}

/** 触发词里这些片段太泛，匹配上纯属噪声 */
const WEAK_TOKENS = ['用户', '什么', '或', '要', '可', '等', '如', '见', '搭配', '跨'];

const LIMIT = { role: 1200, task: 900, fallback: 800, capability: 900 } as const;

/**
 * 引擎能力块：告诉模型「这件事要用引擎的哪个工具、调之前缺什么、失败退给谁」。
 * 与 roleBlock 分开是刻意的——岗位本能回答"该谁做"，能力块回答"用哪个工具做、缺什么不能做"。
 * 工具名只列名不列 schema：schema 走 ET-1，注入里放参数会挤掉本能。
 */
function capabilityBlock(cap: PackEngineCapability): string {
  const tools = cap.tools.length ? cap.tools.join(' / ') : '（无对应工具）';
  const lines = [
    `【引擎能力】${cap.name}（${cap.id}）`,
    `工具：${tools}`,
    `调用前置：${cap.precheck || '无'}`,
    `失败退回：${cap.fallback || '交主理人'}`,
  ];
  if (cap.partners.length) lines.push(`协作：${cap.partners.join('、')}`);
  return lines.join('\n').slice(0, LIMIT.capability);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

/** 把触发表里的自由文本拆成可比对的关键词 */
function triggerTokens(instinct: PackInstinct): string[] {
  return instinct.trigger
    .split(/[、，,；;／/|（）()「」“”"]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && token.length <= 12)
    .filter((token) => !WEAK_TOKENS.some((weak) => token === weak));
}

/** 入口命中数：入口是"门"，先缩小范围，再在门内选岗 */
/**
 * 情态/泛化关键词：任何入口都能成立（"能不能做"既能问项目也能问单镜），
 * 计分时权重减半，避免它们压过「模型」「参数」「镜头」这类专业名词。
 * 只放**情态与商业量词**，不放专业名词——放错会把整类问题挤到 E1。
 */
const GENERIC_KEYWORDS = new Set(['能不能做', '多少钱', '多久', '值不值得做', '规格', '过审']);

/**
 * 入口命中分：命中关键词加权求和。
 * 泛化词 0.5、专业词 1。用加权而不是计数，是因为「这个镜头模型能不能做」
 * 会同时命中 E1（能不能做）、E4（镜头）、E5（模型），计数相等时旧实现按声明顺序取 E1，
 * 结果把「模型可行性」判成「立项」。
 */
function entryScore(entry: PackEntryPoint, input: string): number {
  let score = 0;
  for (const keyword of entry.keywords) {
    if (!keyword || !input.includes(keyword)) continue;
    // 长度加权：更长的词更专指（「知识库」比「参数」更能定位专业域）；上限 6 防空长词刷分
    const weight = Math.min(keyword.length, 6);
    score += (GENERIC_KEYWORDS.has(keyword) ? 0.5 : 1) * weight;
  }
  return score;
}

/** 岗位全量注入：点名时用，含拒绝条件与边界 */
function roleBlock(pack: Pack, instinct: PackInstinct, level: 1 | 2): string {
  const head = level === 1 ? '[岗位注入 · 点名]' : '[岗位注入 · 任务类型命中]';
  const body = [
    `${head} ${instinct.id} · ${instinct.name}（${instinct.priority}）`,
    `触发：${instinct.trigger}`,
    `首产物：${instinct.first}`,
    `输出规范：${instinct.norm}`,
    `边界：${instinct.boundary}`,
    `拒绝条件：${instinct.refuse}`,
    `交接：${instinct.handoff}`,
    level === 1
      ? '需要完整职责与标准时用 load_role 精读；本轮产出必须符合上述输出规范。'
      : '确认要由该岗主笔时用 load_role 精读；不要越过它的边界去写别人的活。',
    gateBlock(requiredGates(instinct.id)),
  ]
    .filter(Boolean)
    .join('\n');
  return clip(body, level === 1 ? LIMIT.role : LIMIT.task);
}

/** 第 4 级兜底：不猜岗位，只给主理人与 P1 索引 */
function fallbackBlock(pack: Pack): string {
  const p1 = pack.instincts.filter((item) => item.priority === 'P1').slice(0, 6);
  const index = p1.map((item) => `- ${item.id}：${item.first}`).join('\n');
  return clip(
    [
      `[剧组装载] 《${pack.displayName}》v${pack.version}，共 ${pack.roles.length} 岗，本轮未匹配到具体岗位。`,
      '先按主理人传译：把用户原话整理成六槽（目标/约束/角色/规范/源/越界），再决定要不要转交。',
      index ? `可优先考虑的 P1 岗（用 list_instincts 或 list_roles 查全量）：\n${index}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    LIMIT.fallback,
  );
}

/**
 * @param pack          已挂载的专家包；为空直接返回第 5 级
 * @param text          用户本轮原话
 * @param knowledgeHit  知识库预读是否命中（由调用方用 prefetchKnowledge 判定后传入，
 *                      避免本模块重复解析 knowledge-router.md）
 */
function decideRole(
  pack: Pack | null,
  text: string,
  knowledgeHit = false,
): Omit<RoleRoute, 'precheck' | 'judgementIds'> {
  const input = (text || '').trim();
  if (!pack || !input) {
    return { level: 5, roleId: null, reason: '未挂载专家包或输入为空', block: '' };
  }

  // 第 1 级：点名。职务与花名优先于 id，取最长命中，避免"导演"吃掉"执行导演"
  const named = pack.roles
    .map((role) => {
      const instinct = pack.instincts.find((item) => item.id === role.id);
      const hits = [role.name, role.profession].filter((value) => value && input.includes(value));
      return { role, instinct, hit: hits.sort((a, b) => b.length - a.length)[0] ?? '' };
    })
    .filter((item) => item.hit)
    .sort((a, b) => b.hit.length - a.hit.length)[0];
  if (named?.instinct) {
    return {
      level: 1,
      roleId: named.role.id,
      reason: `原话点名「${named.hit}」`,
      block: roleBlock(pack, named.instinct, 1),
    };
  }

  // 第 2 级：任务类型。先把触发词在全库算一遍分（入口命中时只在这个结果里收窄）
  const scored = pack.instincts
    .map((instinct) => ({
      instinct,
      score: triggerTokens(instinct).filter((token) => input.includes(token)).length,
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  // 入口关键词加权命中数排序：同分时取**门更小**的入口（岗少＝更专业），
  // 避免同分被声明顺序决定（E1 永远排第一 → 「模型能不能做」被立项吃掉）。
  const entry = (pack.entryPoints ?? [])
    .map((item) => ({ item, score: entryScore(item, input) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.item.roleIds.length - b.item.roleIds.length)[0];

  if (entry) {
    const inEntry = (id: string) => entry.item.roleIds.includes(id);
    const hit = scored.find((item) => inEntry(item.instinct.id));
    if (hit) {
      return {
        level: 2,
        roleId: hit.instinct.id,
        reason: `命中入口「${entry.item.name}」，入口内触发词命中 ${hit.score} 条`,
        block: roleBlock(pack, hit.instinct, 2),
      };
    }
    // 入口命中但入口内无触发词命中：不许跨入口捡最近的岗，取该入口内首个 P1
    const firstP1 = entry.item.roleIds
      .map((id) => pack.instincts.find((item) => item.id === id))
      .find((item) => item?.priority === 'P1');
    if (firstP1) {
      return {
        level: 2,
        roleId: firstP1.id,
        reason: `命中入口「${entry.item.name}」，入口内无触发词命中，取该入口首个 P1 岗`,
        block: roleBlock(pack, firstP1, 2),
      };
    }
  }

  // 入口一个都没命中（或旧包没有入口分组）：退回全库触发词匹配，行为与入口上线前一致
  if (scored.length) {
    const top = scored[0];
    return {
      level: 2,
      roleId: top.instinct.id,
      reason: `触发词命中 ${top.score} 条`,
      block: roleBlock(pack, top.instinct, 2),
    };
  }

  // 第 2.5 级：引擎能力命中（EC-1）。放在 2 与 3 之间是刻意的——
  // IM-1 的触发词是「专业问题」（这场戏对不对），EC-1 的触发词是「引擎动作」（导出/生图/建时间线），
  // 两者不重叠。岗位能判出来时以岗位为准；岗位判不出来但用户明确在说引擎动作时，用能力块兜住。
  const capability = (pack.engineCapabilities ?? [])
    .map((item) => ({
      item,
      score: item.triggers.filter((token) => token && input.includes(token)).length,
    }))
    .filter((entry2) => entry2.score > 0)
    .sort((a, b) => b.score - a.score)[0];
  if (capability) {
    const instinct = capability.item.roleId
      ? pack.instincts.find((item) => item.id === capability.item.roleId)
      : undefined;
    const block = instinct
      ? `${roleBlock(pack, instinct, 2)}\n${capabilityBlock(capability.item)}`
      : capabilityBlock(capability.item);
    return {
      level: 2,
      roleId: capability.item.roleId || null,
      reason: `命中引擎能力「${capability.item.name}」，触发词 ${capability.score} 条`,
      block,
    };
  }

  // 第 3 级：知识库关键词命中，内容由 prefetchKnowledge 注入，这里只标记层级
  if (knowledgeHit) {
    return { level: 3, roleId: null, reason: '命中知识库路由表', block: '' };
  }

  // 第 4 级：有创作语汇但没对口岗
  if (CREATIVE_WORDS.some((word) => input.includes(word))) {
    return { level: 4, roleId: null, reason: '有创作语汇、无对口岗', block: fallbackBlock(pack) };
  }

  // 第 5 级：与创作无关，零注入
  return { level: 5, roleId: null, reason: '与影视创作无关', block: '' };
}

/** II-1「前置判定」列的 PC 代号展开：`PC1–PC4` / `PC1–PC7（全量）` / `PC1,PC3` → 代号数组 */
function precheckCodes(cell: string): string[] {
  const codes = new Set<string>();
  for (const m of cell.matchAll(/PC(\d+)\s*(?:[–—~-]\s*PC(\d+))?/g)) {
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    for (let i = from; i <= to; i += 1) codes.add(`PC${i}`);
  }
  return [...codes];
}

/**
 * 路由入口。分级与取岗完全由 decideRole 决定，这里只在结果上挂两处数据：
 * - `precheck`：选中岗位在 II-1 里写的前置判定，展开代号后从 PC-1 取条目；
 * - `judgementIds`：选中岗位在 II-1 里引用的判据 id。
 * 取不到（旧包没有 II-1 / 该岗不在表里）一律给空数组，不影响分级与注入文本。
 */
export function routeRole(pack: Pack | null, text: string, knowledgeHit = false): RoleRoute {
  const route = decideRole(pack, text, knowledgeHit);
  const row = route.roleId
    ? (pack?.instinctIndex ?? []).find((item) => item.roleId === route.roleId)
    : undefined;
  if (!row) return { ...route, precheck: [], judgementIds: [] };
  const codes = new Set(precheckCodes(row.precheck));
  return {
    ...route,
    precheck: (pack?.entryPrecheck ?? []).filter((item) => codes.has(item.code)),
    judgementIds: row.judgeIds,
  };
}
