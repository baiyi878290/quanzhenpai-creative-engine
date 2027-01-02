import { ActionBus, type ActionHost, type ActionResult } from './actions.js';

/**
 * Hermes 动作运行时：把「自然语言指令 → 动作 → 执行 → 事件」收敛到一层，
 * 便于 GUI、Agent、外部编排器（Hermes 框架）共用同一套动作与状态。
 */
export interface HermesEvent {
  id: string;
  at: string;
  intent: string;
  action: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  ms: number;
}

export interface HermesIntentDoc {
  name: string;
  action: string;
  desc: string;
  example: string;
}

interface Rule extends HermesIntentDoc {
  match: RegExp;
  build: (text: string) => Record<string, unknown>;
}

const CN_NUM: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function toNumber(raw: string): number {
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw === '十一') return 11;
  if (raw === '十二') return 12;
  return CN_NUM[raw] || 0;
}

/** 从「第2镜 / 第2个镜头 / 2号镜」里取镜头号 */
function shotOf(text: string): number {
  const hit = text.match(/第?\s*([0-9一二两三四五六七八九十]+)\s*(?:个)?\s*(?:镜|镜头)/);
  return hit ? toNumber(hit[1]) : 0;
}

function secondsOf(text: string): number {
  const hits = [...text.matchAll(/(\d+(?:\.\d+)?)\s*秒/g)];
  return hits.length ? Number(hits[hits.length - 1][1]) : 0;
}

const RULES: Rule[] = [
  {
    name: '加转场',
    action: 'timeline.addTransition',
    desc: '给某个镜头加转场：叠化 / 黑场 / 左擦 / 右擦',
    example: '给第2镜加叠化',
    match: /(叠化|转场|黑场|擦除|擦拭)/,
    build: (text) => {
      const type = /黑场/.test(text)
        ? 'fadeblack'
        : /(左擦|擦除)/.test(text)
          ? 'wipeleft'
          : /右擦/.test(text)
            ? 'wiperight'
            : 'dissolve';
      const duration = secondsOf(text) || 0.5;
      return { shot: shotOf(text), type, duration: Math.min(2, Math.max(0.2, duration)) };
    },
  },
  {
    name: '加字幕',
    action: 'timeline.addSubtitle',
    desc: '在播放头位置加一条字幕，可带文字与时长',
    example: '在 3 秒处加字幕：夜色渐深',
    // 只认「加/插入字幕」。裸「字幕」太泛：「把母版和字幕交到 exports」会被这条规则
    // 抢在模型之前短路成「加一条字幕」，实测返回执行失败，用户看到的就是「功能没实现」。
    match: /(加字幕|加一条字幕|插入字幕|字幕[：:])/,
    build: (text) => {
      const content = (text.match(/字幕[：: ]\s*([^\n]+)/) || [])[1] || '新字幕';
      return { text: content.trim(), start: secondsOf(text) || 0, duration: 2 };
    },
  },
  {
    name: '移动镜头',
    action: 'timeline.moveClip',
    desc: '把某个镜头移到指定秒数',
    example: '把第2镜移到第5秒',
    match: /(移动|移到|挪到|拖到)/,
    build: (text) => ({ shot: shotOf(text), start: secondsOf(text) }),
  },
  {
    name: '改镜头时长',
    action: 'timeline.setClipDuration',
    desc: '修改某个镜头的时长（秒）',
    example: '把第3镜时长改成 2.5 秒',
    match: /时长[^。！？]{0,10}(改成|调整为|调到|设为|变成)|(改成|调整为|调到|设为)[^。！？]{0,10}时长/,
    build: (text) => ({ shot: shotOf(text), duration: secondsOf(text) }),
  },
  {
    name: '拆分镜',
    action: 'board.split',
    desc: '把项目剧本用对话模型拆成分镜表',
    example: '把剧本拆成分镜',
    match: /拆分镜|拆镜头|切分镜|分镜脚本/,
    build: () => ({}),
  },
  {
    name: '逐镜生图',
    action: 'board.images',
    desc: '给还没有成图的镜头批量出图，自动带角色参考图',
    example: '给前 3 镜生图',
    match: /(生图|出图|出画面)/,
    build: (text) => ({ limit: shotOf(text) || 4 }),
  },
  {
    name: '铺时间线',
    action: 'timeline.build',
    desc: '按分镜表生成/重排时间线',
    example: '按分镜重排时间线',
    // 同上：裸「时间线」会把「读一下这个剪辑工程的时间线」这类**读取**请求
    // 抢成「重排时间线」（写动作），实测直接执行失败。这里只认明确的重排/铺轨动作词。
    match: /(重排时间线|铺轨|铺时间线|生成时间线|按分镜[^。！？]{0,8}时间线|时间线[^。！？]{0,6}(重排|铺|生成))/,
    build: () => ({}),
  },
  {
    name: '导出成片',
    action: 'export.video',
    desc: '按已有成图导出 MP4 成片',
    example: '导出成片',
    // 只认「导出/渲染/合成/输出」这类动作词。裸「成片」太泛：
    // 「看看这段成片画面」会被这条规则抢在模型之前短路成导出视频，实测返回执行失败。
    match: /(导出|渲染|合成|输出)/,
    build: () => ({}),
  },
  {
    name: '列出项目',
    action: 'project.list',
    desc: '列出所有项目及 id',
    example: '列出我的项目',
    match: /(项目列表|列出项目|有哪些项目|我的项目)/,
    build: () => ({}),
  },
  {
    name: '新建项目',
    action: 'project.create',
    desc: '新建一个项目',
    example: '新建项目：雨夜追凶',
    match: /(新建项目|建个项目|创建项目)/,
    build: (text) => ({ name: (text.match(/[：:]\s*(.+)$/) || [])[1]?.trim() || '未命名项目' }),
  },
];

export class HermesRuntime {
  private events: HermesEvent[] = [];

  constructor(private readonly bus: ActionBus) {}

  intents(): HermesIntentDoc[] {
    return RULES.map((rule) => ({
      name: rule.name,
      action: rule.action,
      desc: rule.desc,
      example: rule.example,
    }));
  }

  /** 规则解析：命中返回动作与参数，没命中返回 null（交给对话模型兜底） */
  parse(intent: string): { action: string; args: Record<string, unknown>; name: string } | null {
    const text = String(intent || '').trim();
    if (!text) return null;
    for (const rule of RULES) {
      if (!rule.match.test(text)) continue;
      const args = rule.build(text);
      if (args.shot === 0) delete args.shot;
      if ('start' in args && !args.start) delete args.start;
      return { action: rule.action, args, name: rule.name };
    }
    return null;
  }

  async dispatch(
    intent: string,
    projectId: string | undefined,
    host: ActionHost,
  ): Promise<{ ok: boolean; action: string; args: Record<string, unknown>; result?: ActionResult; error?: string; ms: number }> {
    const parsed = this.parse(intent);
    const started = Date.now();
    if (!parsed) {
      const message = '没有匹配到可用动作，请写得更具体，例如「给第2镜加叠化」';
      this.record(intent, 'unknown', {}, false, message, Date.now() - started);
      return { ok: false, action: 'unknown', args: {}, error: message, ms: Date.now() - started };
    }
    const args: Record<string, unknown> = { ...parsed.args };
    if (projectId && !args.projectId) args.projectId = projectId;
    const result = await this.bus.run(parsed.action, args, host);
    this.record(intent, parsed.action, args, result.ok, result.summary, Date.now() - started);
    return { ok: result.ok, action: parsed.action, args, result, ms: Date.now() - started };
  }

  log(limit = 30): HermesEvent[] {
    return this.events.slice(-limit).reverse();
  }

  private record(
    intent: string,
    action: string,
    args: Record<string, unknown>,
    ok: boolean,
    summary: string,
    ms: number,
  ): void {
    this.events.push({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      intent,
      action,
      args,
      ok,
      summary,
      ms,
    });
    if (this.events.length > 200) this.events.shift();
  }
}
