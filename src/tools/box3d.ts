/**
 * 3D-BOX 助手工具
 *
 * 只做三件事：校验 op、按风险分级、把回传整理成助手可读的文本。
 * 真正的执行在渲染层（QFrame3D.dispatch），经 box3dBridge 走 IPC 往返。
 *
 * op 白名单与 src/renderer/box3d/index.js 的 dispatch 一一对应：
 * 渲染层没实现的指令不写进来，避免助手调用后拿到「未知的 3D 操作」。
 * 建模 / 布尔 / 模型包 / 云生成属于 box3d_model，等建模层落地后再加，这里不留空壳。
 */
import type { AgentTool } from './types.js';
import { truncate } from './types.js';

interface OpSpec {
  /** 给 risk() 用的确认文案；返回 null 表示免确认 */
  risk?: (params: Record<string, unknown>) => string;
}

/** 场景与相机指令；顺序按「先看现状、再动视角、最后定位」排 */
const SCENE_OPS: Record<string, OpSpec> = {
  state: {},
  open: {},
  close: {},
  reset: {},
  orbit: {},
  zoom: {},
  pan: {},
  'camera.list': {},
  'node.list': {},
  capture: {},
  rebuild: {
    risk: () => '将按当前画布重建 3D 场景（卡片与机位会重新计算）',
  },
  'camera.set': {
    risk: (params) => `将把 3D 视口切到机位 ${String(params.id || '（未指定）')}`,
  },
  'node.focus': {
    risk: (params) => `将把 3D 视角推到节点 ${String(params.nodeId || '（未指定）')}`,
  },
};

const OP_NAMES = Object.keys(SCENE_OPS);

export const box3dTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'box3d',
      description: [
        '控制全帧引擎画布里的 3D-BOX 三维预览（不是第三方建模软件）：开关视口、环绕/缩放/平移、切导演台机位、定位节点、截取视口。',
        '场景是把当前画布节点映射到三维空间盒：卡片大小与画布一致，z 由节点图层决定，坐标是归一化尺度（盒子约 ±0.55）。',
        '视角用绝对角度：yaw 0–360 度，pitch -80–80 度，dist 0.6–8；不确定现状就先 op=state，不要凭猜连续运镜。',
        '视口未打开时会自动打开；单条指令 8 秒内回传，超时会如实报错。',
        'capture 只返回尺寸与状态，不含像素；需要图片节点时让用户在画布上点「截图到节点」。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: OP_NAMES,
            description: [
              'state 读现状；open/close 开关视口；reset 视角复位；',
              'orbit 改 yaw/pitch（或用 dx/dy 增量）；zoom 改 dist（或用 factor 倍率）；pan 用 dx/dy 平移；',
              'camera.list 列机位；camera.set 用 id 切机位；node.list 列卡片；node.focus 用 nodeId 定位；',
              'capture 截视口；rebuild 按当前画布重建。',
            ].join(''),
          },
          params: {
            type: 'object',
            description: '该 op 的参数，按需填写；不填即用默认值',
            properties: {
              yaw: { type: 'number', description: 'orbit：水平角，绝对角度（度）' },
              pitch: { type: 'number', description: 'orbit：俯仰角，绝对角度（度），范围 -80–80' },
              dist: { type: 'number', description: 'zoom：相机距离，0.6–8' },
              factor: { type: 'number', description: 'zoom：相对倍率，>1 拉远，<1 拉近' },
              dx: { type: 'number', description: 'orbit 的增量转角 / pan 的水平位移（像素）' },
              dy: { type: 'number', description: 'orbit 的增量转角 / pan 的垂直位移（像素）' },
              id: { type: 'string', description: 'camera.set：机位 id（先用 camera.list 取）' },
              nodeId: { type: 'string', description: 'node.focus：节点 id（先用 node.list 取）' },
            },
          },
        },
        required: ['op'],
      },
    },
  },
  risk(args) {
    const spec = SCENE_OPS[String(args.op || '')];
    if (!spec || !spec.risk) return null;
    const params = args.params && typeof args.params === 'object' ? (args.params as Record<string, unknown>) : {};
    return spec.risk(params);
  },
  async run(args: Record<string, any>, ctx) {
    if (!ctx.box3d) return '当前会话没有接入 3D 预览：桌面端未启用本机能力，或运行在 CLI 模式';
    if (ctx.signal?.aborted) return '已取消';
    const op = String(args.op || '').trim();
    if (!SCENE_OPS[op]) {
      return `不支持的 op：${op || '（空）'}。可用：${OP_NAMES.join(' / ')}`;
    }
    const params = args.params && typeof args.params === 'object' ? (args.params as Record<string, unknown>) : {};
    try {
      const text = await ctx.box3d(op, params);
      return truncate(text, ctx.maxOutput);
    } catch (err) {
      return `3D-BOX 调用失败：${(err as Error)?.message || String(err)}`;
    }
  },
};

/** 便于后续里程碑把 box3d_model 一起挂进 nativeTools */
export const BOX3D_TOOLS: AgentTool[] = [box3dTool];
