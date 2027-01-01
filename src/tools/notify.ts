/**
 * 主动通知工具（Agent 工具面）
 *
 * 为什么要有：长任务里用户不会一直盯着面板，"跑完了/卡住了/要你确认"需要一个主动信号，
 * 否则只能靠对话里翻日志。工具走注册表 tier 1（本机原生能力，无外部依赖），
 * 系统通知不可用时自动降级成"只推界面事件"，不让模型因为通知失败而以为整件事失败。
 */
import { registerCapability, runCapability, type CapResult, type CapabilityContext } from '../agent/capabilities.js';
import type { AgentTool, ToolContext } from './types.js';

const NO_BRIDGE = '当前会话没有接入通知能力（仅桌面端 Studio 可用）';

interface NotifyBridgeResult {
  ok?: boolean;
  data?: unknown;
  error?: { code?: string; hint?: string };
}

async function callNotify(ctx: CapabilityContext, payload: Record<string, unknown>): Promise<CapResult> {
  if (!ctx.notify) return { ok: false, error: { code: 'no_bridge', hint: NO_BRIDGE, tried: [] } };
  const text = await ctx.notify({ ...payload });
  try {
    const parsed = JSON.parse(text) as NotifyBridgeResult;
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: { code: 'bridge_error', hint: '通知桥没有返回结果', tried: [] } };
    }
    if (!parsed.ok) {
      return {
        ok: false,
        error: { code: parsed.error?.code || 'notify_failed', hint: parsed.error?.hint || '通知发送失败', tried: [] },
      };
    }
    return { ok: true, data: (parsed.data ?? {}) as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: { code: 'bridge_error', hint: `通知桥返回了非 JSON：${(err as Error).message}`, tried: [] } };
  }
}

registerCapability({
  id: 'notify.user',
  title: '给用户发通知',
  when: '长任务跑完/失败、需要用户回来看一眼、或用户明确要求"跑完提醒我"时，主动发一条界面+系统通知',
  tier: 1,
  requires: [],
  timeoutMs: 20_000,
  run: (args, ctx) => callNotify(ctx, { ...args }),
  // 系统通知被禁用/失败时退到"只推界面事件"，通知本身不该成为失败原因
  fallbacks: ['notify.user.event_only'],
});

registerCapability({
  id: 'notify.user.event_only',
  title: '给用户发通知（仅界面低配）',
  when: '系统通知不可用时的兜底：只在应用内事件流里留一条 notice',
  tier: 1,
  requires: [],
  timeoutMs: 20_000,
  run: (args, ctx) => callNotify(ctx, { ...args, silent: true }),
  fallbacks: [],
});

export const notifyUserTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'notify_user',
      description: [
        '给用户发一条主动通知：应用内事件流留一条 notice，同时弹系统通知（系统通知不可用时自动降级）。',
        '什么时候该用：批量导出/抽帧/交付这类要跑很久的活干完了、或者中途失败需要人回来看；',
        '或者用户说「跑完提醒我」「好了叫我一声」。',
        '别拿它报进度（每几秒弹一次很吵），只在"该用户抬一下眼"的节点用；message 写清楚结果，不要写「已完成」这种空话。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '通知标题，如「交付包已生成」' },
          message: { type: 'string', description: '通知正文，说清结果或要用户做什么' },
          level: { type: 'string', enum: ['info', 'success', 'warning', 'error'], description: '级别，默认 info' },
        },
        required: ['title', 'message'],
      },
    },
  },
  async run(args, ctx) {
    if (!ctx.notify) return NO_BRIDGE;
    const title = String(args.title ?? '').trim();
    const message = String(args.message ?? '').trim();
    if (!title) return '缺少 title（通知标题）。';
    if (!message) return '缺少 message（通知正文）。';
    const level = ['info', 'success', 'warning', 'error'].includes(String(args.level))
      ? String(args.level)
      : 'info';
    const result = await runCapability('notify.user', { title, message, level, source: 'agent' }, {
      root: ctx.root,
      signal: ctx.signal,
      mediaKit: ctx.mediaKit,
      editKit: ctx.editKit,
      notify: ctx.notify,
    });
    const text = JSON.stringify(result, null, 2);
    return text.length <= ctx.maxOutput ? text : `${text.slice(0, ctx.maxOutput)}\n...(输出已截断)`;
  },
};

export const NOTIFY_TOOLS: AgentTool[] = [notifyUserTool];
