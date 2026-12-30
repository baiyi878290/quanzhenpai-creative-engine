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
  // 运镜只动相机，不动场景内容，免确认
  'sequence.play': {},
  // 背景位只影响观感、不动场景内容，免确认
  'splat.load': {},
  'splat.clear': {},
  rebuild: {
    risk: () => '将按当前画布重建 3D 场景（卡片与机位会重新计算）',
  },
  'camera.set': {
    risk: (params) => `将把 3D 视口切到机位 ${String(params.id || '（未指定）')}`,
  },
  'node.focus': {
    risk: (params) => `将把 3D 视角推到节点 ${String(params.nodeId || '（未指定）')}`,
  },
  // 3D-BOX 集合只改主进程里的盒子清单，不动场景内容，免确认
  'box.list': {},
  'box.create': {},
  'box.set': {},
  'box.rename': {},
  'box.remove': {
    risk: (params) => `将删除 3D-BOX ${String(params.boxId || '（未指定）')} 及其场景记录`,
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
        'splat.load 给场景铺高斯泼溅背景（.splat 或 3DGS 的 .ply，file 传本机绝对路径），只影响观感；splat.clear 去掉背景。',
        'sequence.play 做运镜：keyframes 至少两帧，按顺序缓动到末帧，结束时视角精确停在末帧；总时长上限 7 秒，更长请拆成多段。',
        'box.* 管 3D-BOX 集合：box.list 列现有盒子，box.create 新建并设为当前，box.rename / box.set / box.remove 改名、切换、删除；',
        '集合由主进程落盘，关掉视口不会丢，也不影响画布节点。',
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
              'capture 截视口；rebuild 按当前画布重建；',
              'box.list 列 3D-BOX 集合；box.create 新建；box.rename 改名；box.set 切当前；box.remove 删除。',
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
              name: { type: 'string', description: 'box.create / box.rename：盒子名称，1–40 字' },
              boxId: { type: 'string', description: 'box.set / box.remove / box.rename：盒子 id（先用 box.list 取）' },
              file: { type: 'string', description: 'splat.load：本机 .splat / .ply 背景文件绝对路径' },
              scale: { type: 'number', description: 'splat.load：点尺寸倍率，默认 1' },
              keyframes: {
                type: 'array',
                description: 'sequence.play：关键帧数组，至少 2 个（起点+终点）；每帧 {yaw,pitch,dist,target?,duration?}，duration 单位毫秒，默认 800',
                items: { type: 'object' },
              },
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

/** 便于后续里程碑把模型包与云端生成一起挂进 nativeTools */
export const BOX3D_TOOLS: AgentTool[] = [box3dTool];

/* ── 参数化建模：box3d_model ─────────────────────────────────────────── */

/**
 * 建模指令一律需要确认：它们会改场景内容，且布尔等操作不可逆。
 * 模型包（model.add/list）与云端生成（gen3d.*）不在这一轮。
 */
const MODEL_OPS: Record<string, ((params: Record<string, unknown>) => string) | null> = {
  'model.list': null,
  'prim.create': (p) => `将新建基础体 ${String(p.kind || 'box')}`,
  'object.transform': (p) => `将移动/旋转/缩放对象 ${String(p.id || '（未指定）')}`,
  'object.duplicate': (p) => `将复制对象 ${String(p.id || '（未指定）')}`,
  'object.delete': (p) => `将删除对象 ${String(p.id || '（未指定）')}`,
  'object.group': () => '将把多个对象打成一个组',
  'object.align': (p) => `将按 ${String(p.axis || 'y')} 轴重新对齐对象`,
  'mesh.extrude': (p) => `将把对象 ${String(p.id || '（未指定）')} 挤出为立体`,
  'mesh.bevel': (p) => `将给对象 ${String(p.id || '（未指定）')} 加倒角`,
  'mesh.boolean': (p) => `将执行布尔 ${String(p.op || 'subtract')}（两个对象会合并成一个，不可逆）`,
  'material.set': (p) => `将修改对象 ${String(p.id || '（未指定）')} 的材质`,
  'texture.assign': (p) => `将给对象 ${String(p.id || '（未指定）')} 贴图`,
  'model.add': (p) => `将从模型库把 ${String(p.id || '（未指定）')} 加进场景`,
  'model.remove': (p) => `将把场景对象 ${String(p.objectId || p.id || '（未指定）')} 移出场景`,
  'gen3d.status': null,
  'gen3d.create': (p) => `将用 ${String(p.provider || '（未指定）')} 生成 3D 模型（会消耗该服务商额度）`,
  'gen3d.place': (p) => `将把生成任务 ${String(p.jobId || '（未指定）')} 的结果加进场景`,
  'model.export': (p) => `将把对象 ${String(p.id || '（未指定）')} 导出为 GLB 并入库`,
};

const MODEL_OP_NAMES = Object.keys(MODEL_OPS);

export const box3dModelTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'box3d_model',
      description: [
        '在 3D-BOX 里做参数化建模：基础体、变换、复制/删除/打组/对齐、挤出/倒角、布尔、材质与贴图、导出 GLB。',
        'size 与 position 都是画布空间盒的归一化尺度（盒子约 ±0.55）：box 用 size.x/y/z，plane 只用 x/y，',
        'sphere 的 x 是直径，cylinder/cone 的 x 是底面直径、y 是高，torus 的 x 是外径。rotation 传角度（度）不是弧度。',
        '每一次建模都会返回新的对象 id；动手前先 op=state 看清已有 id，布尔会吃掉两个对象且不可逆，必要时先 object.duplicate 留底。',
        '挤出/倒角只对 box、plane 这类有 XY 轮廓的基础体有意义；其它体请用 object.transform 缩放。',
        '用模型库先用 model.list（可带 query 关键词检索，免确认）拿到 id，再 model.add 加进场景；model.remove 把场景对象移出。',
        '云端生成走 gen3d.create（tripo / rodin / runway / comfy，消耗额度）→ 用 gen3d.status 查进度 → gen3d.place 把结果加进场景；',
        '未配置 Key 或 ComfyUI 工作流时会明确报错，不要反复重试；生成通常要几十秒到几分钟，先 status 再决定是否继续等。',
        '模型是会话级的：关闭 3D 视口不会丢，但重开应用会清空。需要长期保存请 model.export 成 GLB。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: MODEL_OP_NAMES,
            description: '建模操作，具体参数见 params',
          },
          params: {
            type: 'object',
            description: '该 op 的参数；id 用 state 或上一步返回值里的对象 id',
            properties: {
              kind: { type: 'string', enum: ['box', 'plane', 'sphere', 'cylinder', 'cone', 'torus'], description: 'prim.create：基础体类型' },
              size: { type: 'object', description: 'prim.create：{x,y,z} 包围盒尺寸（归一化尺度，默认 0.3）' },
              position: { type: 'object', description: 'prim.create / object.transform：{x,y,z} 世界坐标' },
              id: { type: 'string', description: '目标对象 id' },
              ids: { type: 'array', items: { type: 'string' }, description: 'object.group / object.align：对象 id 列表' },
              rotation: { type: 'object', description: 'object.transform：{x,y,z} 角度（度）' },
              scale: { type: 'number', description: 'object.transform：等比缩放；也可传 {x,y,z}' },
              axis: { type: 'string', enum: ['x', 'y', 'z'], description: 'object.align：对齐轴' },
              mode: {
                type: 'string',
                enum: ['min', 'center', 'max', 'text', 'image'],
                description: 'object.align 用 min/center/max；gen3d.create 用 text/image（文生或图生）',
              },
              depth: { type: 'number', description: 'mesh.extrude：挤出深度' },
              amount: { type: 'number', description: 'mesh.bevel：倒角大小' },
              a: { type: 'string', description: 'mesh.boolean：第一个对象 id' },
              b: { type: 'string', description: 'mesh.boolean：第二个对象 id' },
              op: { type: 'string', enum: ['union', 'subtract', 'intersect'], description: 'mesh.boolean：运算类型（外层 op 是建模操作，这里的 op 是布尔类型）' },
              color: { type: 'string', description: 'prim.create / material.set：#rrggbb' },
              roughness: { type: 'number', description: 'material.set：0–1' },
              metalness: { type: 'number', description: 'material.set：0–1' },
              emissive: { type: 'string', description: 'material.set：#rrggbb 自发光' },
              opacity: { type: 'number', description: 'material.set：0–1，小于 1 会自动开透明' },
              asset: { type: 'string', description: 'texture.assign：贴图地址（项目素材路径或 data URL）' },
              name: { type: 'string', description: 'model.export：入库文件名' },
              query: { type: 'string', description: 'model.list：关键词，匹配 id / 名称 / 标签；留空列出全部' },
              objectId: { type: 'string', description: 'model.remove：要移出场景的对象 id' },
              provider: { type: 'string', enum: ['tripo', 'rodin', 'runway', 'comfy'], description: 'gen3d.create：生成服务商' },
              prompt: { type: 'string', description: 'gen3d.create：文生 3D 的提示词' },
              imagePath: { type: 'string', description: 'gen3d.create：图生 3D 的公网图片地址' },
              texture: { type: 'boolean', description: 'gen3d.create：是否要带贴图（默认要）' },
              jobId: { type: 'string', description: 'gen3d.status / gen3d.place：任务 id' },
            },
          },
        },
        required: ['op'],
      },
    },
  },
  risk(args) {
    const op = String(args.op || '');
    if (!(op in MODEL_OPS)) return null;
    const build = MODEL_OPS[op];
    if (!build) return null;
    const params = args.params && typeof args.params === 'object' ? (args.params as Record<string, unknown>) : {};
    return build(params);
  },
  async run(args: Record<string, any>, ctx) {
    if (!ctx.box3d) return '当前会话没有接入 3D 预览：桌面端未启用本机能力，或运行在 CLI 模式';
    if (ctx.signal?.aborted) return '已取消';
    const op = String(args.op || '').trim();
    if (!MODEL_OPS[op]) {
      return `不支持的建模 op：${op || '（空）'}。可用：${MODEL_OP_NAMES.join(' / ')}`;
    }
    const params = args.params && typeof args.params === 'object' ? (args.params as Record<string, unknown>) : {};
    try {
      const text = await ctx.box3d(op, params);
      return truncate(text, ctx.maxOutput);
    } catch (err) {
      return `3D-BOX 建模调用失败：${(err as Error)?.message || String(err)}`;
    }
  },
};

BOX3D_TOOLS.push(box3dModelTool);
