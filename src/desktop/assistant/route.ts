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

/* ── 禁止词剥离（2027-01-02 · KD-O） ──
   用户说「古装戏，不要云海」时，词面匹配会把「云海」当成正向需求，直接拉来
   云海/水墨类库——正好是要禁的东西。这里先剥离「不要X」「不许X」「避免X」
   这类**否定辖域**，再做匹配；剥离结果只用于「选岗与取库」，
   注入给模型的仍是用户原话（改口不可能，删字才是失真）。
   ⚠️ 只剥离紧邻否定的短辖域（≤12 字，遇标点即止），不做长距离否定分析：
   句法层面的否定辖域无法用正则完备求解，宁可少剥，不可错剥。 */
export const NEGATION_PREFIX = ['不要', '不许', '不准', '不能有', '不能出现', '别出现', '别用', '避免', '禁止', '禁用', '去掉', '不用'] as const;

/** 否定辖域的最大长度（字符）：超过就认为不是紧邻否定，不剥 */
const NEGATION_SPAN = 12;

export interface StripResult {
  /** 剥离否定辖域后的文本（用于匹配） */
  text: string;
  /** 被剥掉的片段，写进日志便于复盘 */
  removed: string[];
}

/** 剥离「不要/不许/避免…＋紧邻名词短语」，返回用于匹配的干净文本 */
export function stripNegated(text: string): StripResult {
  const input = text || '';
  const removed: string[] = [];
  // 以标点为界：否定只作用于紧邻短语，不跨标点，也不跨行
  const STOP = '\n';
  const pat = new RegExp(`(?:${NEGATION_PREFIX.join('|')})([^，。！？；、,.!?;${STOP}]{1,${NEGATION_SPAN}})`, 'g');
  const cleaned = input.replace(pat, (_whole, body: string) => {
    removed.push(body.trim());
    return '';
  });
  return { text: cleaned, removed };
}

/* ── 元任务锚点（2027-01-02 · KD-O） ──
   有三类指令是「关于创作的任务」，本身不含任何具体题材词，因此永远命中不了
   岗位触发词，会掉到第 5 级零注入：
     比较 / 两版 / 合成 / 没人拍过
   实测证据（KD-L、KD-N）：同一场戏做短剧版和电影版 → 零注入；
   用配方里的对峙加暴雨合成一场 → 零注入；给我一个没人拍过的时间表达 → 零注入。
   命中后给第 4 级兜底（主理人 + P1 索引），而不是硬塞某个具体岗——
   元任务的正确接法是「先谈清楚再分工」，不是「假装某个岗能干」。 */
export interface MetaAnchor {
  kind: '比较' | '两版' | '合成' | '没人拍过';
  words: readonly string[];
}

export const META_ANCHORS: readonly MetaAnchor[] = [
  { kind: '比较', words: ['比较', '对比', '比一下', '哪个更好', '哪个好', '区别在哪', '差别在哪', '有什么不同'] },
  { kind: '两版', words: ['两版', '两个版本', '两套方案', '短剧版', '电影版', '一版是', '另一版'] },
  { kind: '合成', words: ['合成', '结合', '融合', '拼起来', '拼成', '混搭', '结合起来', '揉在一起'] },
  { kind: '没人拍过', words: ['没人拍过', '没见过', '没看过这样', '新的表达', '突破一下', '来点新的', '不俗套'] },
];

/** 命中元任务锚点则返回类型，未命中返回 null（取最长命中词，避免"比较"被"比"截断这类噪声） */
export function hitMetaAnchor(input: string): { kind: MetaAnchor['kind']; word: string } | null {
  let best: { kind: MetaAnchor['kind']; word: string } | null = null;
  for (const anchorItem of META_ANCHORS) {
    for (const word of anchorItem.words) {
      if (word && input.includes(word) && (!best || word.length > best.word.length)) {
        best = { kind: anchorItem.kind, word };
      }
    }
  }
  return best;
}

/* ── 结构命题锚点（2027-01-02 · KD-P） ──
   上一轮压测最锋利的一条证据：C1「用三镜讲一个人撒谎，不许出现脸的正面」判 L5 零注入。
   这句话里"三镜""撒谎""脸"全在 CREATIVE_WORDS 里，却因为没有岗位触发词而掉到第 5 级。
   同类问法共 4 条（C1–C4）全部零注入，形态都是「用 A 讲 B」「把 A 拍成 B」「N 镜完成」「同时讲 N 条线」——
   即**形式约束型命题**：有具体题材，但没有一个词属于任何岗位的触发词表。
   与元任务锚点的区别：元任务是"关于创作的任务"（比较/两版），结构命题是"带着形式约束的创作任务"，
   两者都该给第 4 级兜底（主理人 + P1 索引），不要硬塞某个具体岗。
   ⚠️ 这里用正则而不是 includes 词表：单字「用」「把」「以」太泛，按词表匹配会把
   「把预算压到 30 万」也判成结构命题。正则限定"动词必须在 12 字内出现、不跨标点"。 */
export interface StructureAnchor {
  kind: string;
  re: RegExp;
}

export const STRUCTURE_ANCHORS: readonly StructureAnchor[] = [
  // 用三镜讲撒谎 / 用声音讲分手 / 用中医问诊的逻辑排一场审讯（"排"是调度常用动词，不能漏）
  { kind: '用X讲Y', re: /用[^，。！？；、\n]{1,12}(讲|说|拍|表现|交代|呈现|做完|排|设|搭)/ },
  // 把一首诗的意象拍成 15 秒 / 把菜谱做成节奏
  { kind: '把X拍成Y', re: /把[^，。！？；、\n]{1,12}(拍成|拍出|做成|变成|改造成|讲成)/ },
  // 以…讲…（书面体，多见于剧本阐述）
  { kind: '以X讲Y', re: /以[^，。！？；、\n]{1,12}(讲|说|拍|呈现|表现)/ },
  // 三镜讲时间倒流 / 十个镜头讲完一生
  { kind: 'N镜完成', re: /[0-9一二两三四五六七八九十百]+(镜|个镜头|场)(讲|说|拍|完成|做|讲完|拍完|说完)/ },
  // 一场戏同时讲三个人的秘密
  { kind: '同时多线', re: /同时(讲|说|交代|呈现|走|推)/ },
  // 只有一个机位 / 只有一面白墙 / 只有一盏灯
  { kind: '只有一个X', re: /只(有|用|给|留)一[个盏面块束道处]/ },
];

/** 命中结构命题锚点则返回类型，未命中返回 null（按声明顺序取首个，避免多条同时命中时判据漂移） */
export function hitStructureAnchor(input: string): { kind: string; hit: string } | null {
  for (const anchorItem of STRUCTURE_ANCHORS) {
    const m = input.match(anchorItem.re);
    if (m) return { kind: anchorItem.kind, hit: m[0] };
  }
  return null;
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
  // 音视频处理与项目记忆：这些词的请求只有挂上 mediaKit / projectMemory 工具才做得了，
  // 漏在这里就会被判成纯问答，模型只能回「我没有这个能力」
  '抽帧', '拼接', '烧字幕', '响度', '母版', '转码', 'prores', 'ProRes', '记忆',
  // 「帮我记住这个项目的主角锚点是短发」实测被判成纯问答：用户说的是记忆/锚点，
  // 不含任何题材词。这两个词补进来以后，写记忆的请求才会挂上 memory_* 工具。
  '记住', '记一下', '锚点', '备注', '存档',
  // 工程与交付：剪辑工程/镜号/交付包同样可能一句纯操作里出现，不该掉回纯问答
  '工程', '镜号', '时间码', '帧率', '交付', '交付包', '定剪',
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

/* ── 能力意图通道（2027-01-02 · 真实反馈「刚才那些功能都没有实现」） ──
   实测证据（dev 构建 + CDP，主进程日志）：
     「帮我记住这个项目的主角锚点是短发」 → 场景=chat（无控制/创作语汇）工具=10，里面没有 memory_append；
     「你能做什么」                      → 场景=chat 路由=L5 工具=10，模型只能照着 10 个文件工具回答。
   工具其实一直装着，是 decideScene 只认题材/控制语汇，把这类「纯能力请求」判成闲聊，
   runtime 再把 APP_TOOLS 整批摘掉，模型手里没工具就只能自我否定。
   这里补一条**窄**通道：只按原话判「这轮要哪个能力」，不参与场景判定（场景仍由 decideScene 说了算），
   命中几个能力就只挂那几个能力组的工具，避免把 40 多个工具全塞进闲聊。
   ⚠️ 总览性问题（「你能做什么」）必须挂全量能力工具：这类问题的答案就是工具清单本身，
   少挂一个模型就会漏答一项。 */
export type CapabilityGroup = 'media' | 'memory' | 'board' | 'edit' | 'notify';

export interface CapabilityPick {
  groups: CapabilityGroup[];
  /** 总览性问题：要求列举能力，需要全量能力工具，否则模型必然答漏/答错 */
  overview: boolean;
}

/** 能力语汇表：只收「说出来必然对应某个工具」的词，不收泛化的「帮我/处理」 */
const CAPABILITY_WORDS: ReadonlyArray<{ group: CapabilityGroup; words: readonly string[] }> = [
  {
    group: 'memory',
    words: ['记住', '记一下', '记忆', '锚点', '备注', '存档', '别忘', '偏好', '设定', '一致性'],
  },
  {
    group: 'media',
    words: ['抽帧', '抽几帧', '截帧', '转码', '响度', '音轨', '配音轨', '烧字幕', '字幕', '拼接',
      '合并素材', 'prores', 'ProRes', '码率', '分辨率', '采样率', '波形'],
  },
  {
    group: 'board',
    words: ['分镜', '镜号', '第几个镜', 'board', '画布', '节点', '回滚', '字段级'],
  },
  {
    group: 'edit',
    words: ['时间线', '时间码', '工程', '剪辑工程', '帧率', 'fps', 'edl', 'EDL', 'fcpxml', 'FCPXML',
      '交付', '交付包', '母版', 'exports', '定剪', '达芬奇'],
  },
  {
    group: 'notify',
    words: ['通知我', '提醒我', '跑完告诉我', '做完告诉我', '发通知', '完成后通知'],
  },
];

/**
 * 需要正则的能力语汇：口语里夹数字或空格时纯词表匹配会漏。
 * 实测两例（门禁 verify:tool-surface 里就是这两条）：
 *   「帮我抽 4 帧看看画面」——「抽」「4」「帧」之间都有空格，词表里的「抽帧」匹配不上，
 *   结果只挂了视觉工具、没挂 media_extract_frames，抽帧这一步直接做不了；
 *   「把第2镜改成3秒」——镜号带数字，词表里的「镜号」「第几个镜」都匹配不上，
 *   字段级写入 board_patch 不会挂载。
 */
const CAPABILITY_PATTERNS: ReadonlyArray<{ group: CapabilityGroup; pattern: RegExp }> = [
  { group: 'media', pattern: /[抽截]\s*[0-9一两二三四五六七八九十]*\s*帧/ },
  { group: 'board', pattern: /第\s*[0-9]+\s*(?:个)?\s*镜/ },
];

/** 总览性问法：这些句子的「答案」就是能力清单，必须全量挂载 */
const OVERVIEW_WORDS = [
  '你能做什么', '你会做什么', '能做什么', '能干什么', '会干什么', '有什么能力', '有哪些能力',
  '有哪些功能', '支持什么', '能力清单', '都能干', '可以做什么', '能帮我做什么', '你都能',
];

/** 工具名前缀 → 能力组：用前缀而不是逐个工具名，新增工具自动纳入，不会漏挂 */
export function capabilityGroupOf(toolName: string): CapabilityGroup | null {
  if (/^media_/.test(toolName)) return 'media';
  if (/^memory_/.test(toolName)) return 'memory';
  if (/^(board_|canvas_|project_)/.test(toolName)) return 'board';
  if (/^edit_/.test(toolName)) return 'edit';
  if (/^notify_/.test(toolName)) return 'notify';
  return null;
}

/** 本轮该挂哪些能力：总览问法挂全量（含看图），否则按语汇命中收窄 */
export function capabilityIntent(text: string): CapabilityPick {
  const input = (text || '').trim();
  if (!input) return { groups: [], overview: false };
  if (OVERVIEW_WORDS.some((word) => input.includes(word))) {
    return { groups: ['media', 'memory', 'board', 'edit', 'notify'], overview: true };
  }
  const groups: CapabilityGroup[] = [];
  for (const item of CAPABILITY_WORDS) {
    if (item.words.some((word) => word && input.includes(word))) groups.push(item.group);
  }
  for (const item of CAPABILITY_PATTERNS) {
    if (item.pattern.test(input) && !groups.includes(item.group)) groups.push(item.group);
  }
  return { groups, overview: false };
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

  // 禁止词剥离：匹配用干净文本，注入仍用原话（见 stripNegated 注释）。
  // 若剥离后连创作语汇都不剩（例如「古装戏，不要云海，也不要水墨」被剥掉两个题材词），
  // 回退到原文判级——剥离的目的是"别取到被禁的库"，不是"把整句判成无关"。
  const negative = stripNegated(input);
  const strippedText = negative.text || input;
  const strippedKeepsCreative = CREATIVE_WORDS.some((word) => strippedText.includes(word));
  const matchable = strippedKeepsCreative ? strippedText : input;
  const negativeNote = negative.removed.length ? `；已剥离否定辖域「${negative.removed.join('、')}」` : '';

  // 第 1 级：点名。职务与花名优先于 id，取最长命中，避免"导演"吃掉"执行导演"
  const named = pack.roles
    .map((role) => {
      const instinct = pack.instincts.find((item) => item.id === role.id);
      const hits = [role.name, role.profession].filter((value) => value && matchable.includes(value));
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
      score: triggerTokens(instinct).filter((token) => matchable.includes(token)).length,
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  // 入口关键词加权命中数排序：同分时取**门更小**的入口（岗少＝更专业），
  // 避免同分被声明顺序决定（E1 永远排第一 → 「模型能不能做」被立项吃掉）。
  const entry = (pack.entryPoints ?? [])
    .map((item) => ({ item, score: entryScore(item, matchable) }))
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
      score: item.triggers.filter((token) => token && matchable.includes(token)).length,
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

  // 第 3.4 级：结构命题锚点（KD-P）。放在元任务之前——结构命题比元任务更具体：
  // 「用三镜讲撒谎」已经给了形式约束，只是没有对口语汇；先认它，再认"比较/两版"。
  const struct = hitStructureAnchor(matchable);
  if (struct) {
    return {
      level: 4,
      roleId: null,
      reason: `命中结构命题锚点「${struct.kind}：${struct.hit}」，无对口岗，交主理人${negativeNote}`,
      block: fallbackBlock(pack),
    };
  }

  // 第 3.5 级：元任务锚点。位置在「无对口岗」之前是刻意的——
  // 元任务（比较/两版/合成/没人拍过）本身就是"没有对口岗"的任务，
  // 但它不该零注入，应当给主理人 + P1 索引，先谈清楚再分工。
  const meta = hitMetaAnchor(matchable);
  if (meta) {
    return {
      level: 4,
      roleId: null,
      reason: `命中元任务锚点「${meta.kind}：${meta.word}」，无对口岗，交主理人${negativeNote}`,
      block: fallbackBlock(pack),
    };
  }

  // 第 4 级：有创作语汇但没对口岗
  if (CREATIVE_WORDS.some((word) => matchable.includes(word))) {
    return { level: 4, roleId: null, reason: `有创作语汇、无对口岗${negativeNote}`, block: fallbackBlock(pack) };
  }

  // 第 5 级：与创作无关，零注入
  return { level: 5, roleId: null, reason: `与影视创作无关${negativeNote}`, block: '' };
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
