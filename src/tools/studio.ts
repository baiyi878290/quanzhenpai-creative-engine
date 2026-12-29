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

/** 口令总线动作，Agent 通过这一个工具操作用户的工作台 */
export const studioActionTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'studio_action',
      description: [
        '调用 mCodex Studio 工作台动作，直接在应用里产出真实文件。',
        '可用动作：project.list（查项目 id）、project.create、script.write、board.split（AI 拆分镜）、',
        'board.read、board.images（逐镜生图，自动复用角色参考图）、board.shotImage（单镜重拍）、timeline.build（生成 timeline.json）、',
        'timeline.get、timeline.addTransition（给第 N 镜加转场）、timeline.moveClip、timeline.setClipDuration、',
        'timeline.addSubtitle、export.video（导出成片）。',
        'params 是动作参数对象，例如 {"projectId":"20261226-ab12cd","shot":2,"type":"dissolve"}。',
        '第一次操作项目前先跑 project.list 拿到真实 projectId，不要编造。',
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
    return MUTATING.has(action) ? `Agent 要执行工作台动作：${action}` : null;
  },
  async run(args, ctx) {
    if (!ctx.app) return '当前会话没有接入工作台动作总线（仅桌面端 Studio 可用）';
    const action = String(args.action || '');
    if (!action) return '缺少 action';
    const params = (args.params || {}) as Record<string, unknown>;
    return ctx.app(action, params);
  },
};
