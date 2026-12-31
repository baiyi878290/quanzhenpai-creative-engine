import type { AgentTool } from './types.js';

const MUTATING = new Set([
  'project.create',
  'script.write',
  'board.split',
  'board.images',
  'timeline.build',
  'timeline.addTransition',
  'timeline.moveClip',
  'timeline.setClipDuration',
  'timeline.addSubtitle',
  'export.video',
]);

/** 动作 id → 中文业务名：给用户看的文字统一用中文，参数里仍用英文 id */
export const STUDIO_ACTION_LABELS: Record<string, string> = {
  'project.list': '查项目列表',
  'project.create': '新建项目',
  'script.write': '写剧本',
  'board.split': 'AI 拆分镜',
  'board.read': '读分镜',
  'board.images': '批量生分镜图',
  'board.shotImage': '重拍单镜图',
  'timeline.build': '生成时间线',
  'timeline.get': '读时间线',
  'timeline.addTransition': '加转场',
  'timeline.moveClip': '移动片段',
  'timeline.setClipDuration': '改片段时长',
  'timeline.addSubtitle': '加字幕',
  'export.video': '导出成片',
};

const actionName = (action: string): string => STUDIO_ACTION_LABELS[action] || action;

/** 口令总线动作，Agent 通过这一个工具操作用户的工作台 */
export const studioActionTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'studio_action',
      description: [
        '调用全帧引擎 工作台动作，直接在应用里产出真实文件。',
        '可用动作（括号里是中文名，对用户说明时用中文名）：',
        'project.list（查项目列表，拿到真实 id）、project.create（新建项目）、script.write（写剧本）、',
        'board.split（AI 拆分镜）、board.read（读分镜）、board.images（批量生分镜图，自动复用角色参考图）、',
        'board.shotImage（重拍单镜图）、timeline.build（生成时间线）、timeline.get（读时间线）、',
        'timeline.addTransition（给第 N 镜加转场）、timeline.moveClip（移动片段）、',
        'timeline.setClipDuration（改片段时长）、timeline.addSubtitle（加字幕）、export.video（导出成片）。',
        'params 是动作参数对象，例如 {"projectId":"20261226-ab12cd","shot":2,"type":"dissolve"}。',
        '第一次操作项目前先跑 project.list 拿到真实 projectId，不要编造。',
        '回复用户时不要直接写英文动作 id，用中文名说明做了什么。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'project.list',
              'project.create',
              'script.write',
              'board.split',
              'board.read',
              'board.images',
              'board.shotImage',
              'timeline.build',
              'timeline.get',
              'timeline.addTransition',
              'timeline.moveClip',
              'timeline.setClipDuration',
              'timeline.addSubtitle',
              'export.video',
            ],
            description: '动作 id',
          },
          params: {
            type: 'object',
            description: '动作参数，键随动作而定（projectId、text、limit、size、fps…）',
          },
        },
        required: ['action'],
      },
    },
  },
  risk: (args) => {
    const action = String(args.action || '');
    return MUTATING.has(action) ? `Agent 要执行工作台动作：${actionName(action)}` : null;
  },
  async run(args, ctx) {
    if (!ctx.app) return '当前会话没有接入工作台动作总线（仅桌面端 Studio 可用）';
    const action = String(args.action || '');
    if (!action) return '缺少 action';
    const params = (args.params || {}) as Record<string, unknown>;
    return ctx.app(action, params);
  },
};
