/**
 * 电脑控制的语义工具面（P1）
 *
 * 与旧的 desktop_* 相比，模型不再自己算像素、也不一步一次调用：
 *  - 先 observe 拿「元素 id + 语义树 + 增量」，再按 id 操作；
 *  - act 支持一次下发多个动作，宿主内串行执行，只付一次决策与往返；
 *  - 每个动作都能带 expect 校验（观察变化），把「点了但没反应」变成可观测结果。
 *
 * 全部动作最终落到 DesktopControl，两条通道共用同一契约。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DesktopControl } from '../desktop/desktopControl.js';
import { DesktopPolicy, type PolicyDecision, type TargetInfo } from '../desktop/desktopPolicy.js';
import { hashText, type DesktopAudit } from '../desktop/audit.js';
import type { DesktopKillSwitch } from '../desktop/killSwitch.js';
import type { DesktopInteractionMode } from '../desktop/backends/types.js';
import { backgroundSafeActionType, countActionable, isUiaPoor, uiaPoorReason } from '../desktop/backgroundGuard.js';
import { BudgetExceeded, DesktopBudget, type BudgetLimits } from '../desktop/budget.js';
import { yieldToUser, type YieldOptions } from '../desktop/presence.js';
import type { AgentTool, ToolContext } from './types.js';

const SHOT_DIR = path.join(os.tmpdir(), 'mcodex-shots');

interface Target {
  id?: string;
  role?: string;
  name?: string;
  automationId?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

function cancelled(ctx: { signal?: AbortSignal }): boolean {
  return ctx.signal?.aborted === true;
}

function fail(result: { ok: boolean; error?: string }): string {
  return `失败：${result.error || '未知原因'}`;
}

/** 把 observe 的结果压成模型好读的文本：树 + 目标数 + 增量摘要 */
function renderObserve(result: Record<string, any>, screenshot?: string): string {
  const diff = result.diff as { first?: boolean; added?: string[]; removed?: string[]; changed?: string[] } | undefined;
  const lines: string[] = [];
  lines.push(`窗口「${result.title || '未知'}」(${result.hwnd}) 节点 ${result.count}${result.truncated ? '（已截断）' : ''}`);
  if (diff && !diff.first) {
    lines.push(`变化：新增 ${diff.added?.length ?? 0} / 消失 ${diff.removed?.length ?? 0} / 改变 ${diff.changed?.length ?? 0}`);
    if (diff.added?.length) lines.push(`新增 id：${diff.added.slice(0, 12).join(' ')}`);
  }
  if (screenshot) lines.push(`截图：${screenshot}`);
  lines.push(String(result.tree || '').trim() || '（没有可操作元素，可能窗口未渲染或应用未开启无障碍）');
  return lines.join('\n');
}

function resolveWindowArgs(args: Record<string, unknown>): Record<string, unknown> {
  const hwnd = Number(args.hwnd ?? 0);
  return Number.isFinite(hwnd) && hwnd > 0 ? { hwnd } : {};
}

/** 取目标窗口的进程与标题：策略判断要用，读一次比误操作便宜 */
export async function resolveTarget(control: DesktopControl, hwnd: number): Promise<TargetInfo> {
  if (hwnd > 0) {
    const list = await control.run('window.list');
    const hit = (Array.isArray(list.windows) ? (list.windows as Record<string, any>[]) : []).find((item) => Number(item.hwnd) === hwnd);
    if (hit) return { hwnd, title: String(hit.title ?? ''), process: String(hit.process ?? '') };
    return { hwnd };
  }
  const info = await control.run('sys.info');
  const foreground = (info.foreground ?? {}) as { hwnd?: number; title?: string; process?: string };
  return { hwnd: foreground.hwnd, title: String(foreground.title ?? ''), process: String(foreground.process ?? '') };
}

export interface ComputerToolDeps {
  audit?: DesktopAudit;
  killSwitch?: DesktopKillSwitch;
  /** 交互模式：默认跟随门面（background＝绝不抢焦点/注入真实键鼠） */
  mode?: DesktopInteractionMode;
  /** 单任务配额，默认 20 动作 / 60 秒 / 120 次界面查询 */
  budget?: Partial<BudgetLimits>;
  /** 用户正在输入时让路的参数 */
  yieldOptions?: Partial<YieldOptions>;
}

export function createComputerTools(
  control: DesktopControl,
  policy = new DesktopPolicy(),
  deps: ComputerToolDeps = {},
): AgentTool[] {
  const mode: DesktopInteractionMode = deps.mode ?? control.interactionMode;
  const observeTool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'computer_observe',
        description: [
          '观察一个窗口的界面结构：返回语义树（每个节点带元素 id、角色、名称、位置）与相对上次的变化。',
          '操作界面前先调用它，用返回的 id 去 computer_act，不要凭坐标猜。',
          'hwnd 省略时看当前前台窗口；screenshot=true 额外截一张图（窗口矩形）便于核对视觉。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            hwnd: { type: 'number', description: '窗口句柄，省略则用前台窗口' },
            title: { type: 'string', description: '按标题关键词找窗口（与 hwnd 二选一）' },
            depth: { type: 'number', description: '遍历深度，默认 6' },
            diff: { type: 'boolean', description: '是否只关注变化，默认 true' },
            includeOffscreen: { type: 'boolean', description: '是否包含不可见元素，默认 false' },
            screenshot: { type: 'boolean', description: '是否附带截图（默认 false，省 token）' },
          },
        },
      },
    },
    risk: () => null,
    run: async (args, ctx) => {
      if (cancelled(ctx)) return '已取消';
      const params = resolveWindowArgs(args);
      if (!params.hwnd && args.title) {
        const list = await control.run('window.list');
        const windows = (Array.isArray(list.windows) ? list.windows : []) as { hwnd: number; title: string }[];
        const needle = String(args.title).toLowerCase();
        const hit = windows.find((item) => item.title.toLowerCase().includes(needle));
        if (!hit) return `失败：没有标题包含「${args.title}」的窗口。可用窗口：${windows.slice(0, 8).map((w) => w.title).join(' / ')}`;
        params.hwnd = hit.hwnd;
      }
      const result = await control.run('uia.observe', {
        ...params,
        depth: Number(args.depth ?? 6),
        diff: args.diff !== false,
        includeOffscreen: args.includeOffscreen === true,
      });
      if (!result.ok) return fail(result);

      let screenshot: string | undefined;
      if (args.screenshot) {
        fs.mkdirSync(SHOT_DIR, { recursive: true });
        const file = path.join(SHOT_DIR, `observe-${Date.now()}.png`);
        const shot = await control.run('screen.capture', { path: file, ...(params.hwnd ? { hwnd: params.hwnd } : {}) });
        if (shot.ok) screenshot = `${file}（${shot.width}×${shot.height}）`;
      }
      return renderObserve(result as Record<string, any>, screenshot);
    },
  };

  const actTool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'computer_act',
        description: [
          '对界面执行一串动作，一次调用可下发多个步骤，宿主内按顺序执行并在第一个失败处停止。',
          '优先用 elementId（来自 computer_observe）；只有拿不到元素时才用 x/y 坐标。',
          'type 取值：click/right_click/double_click/type/key/scroll/drag/set_value/invoke/toggle/expand/select/focus。',
          '每个动作可带 expect：{"changed":true} 表示该动作后界面必须发生变化，否则标记 verified=false。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            hwnd: { type: 'number', description: '目标窗口句柄，省略则用前台窗口' },
            actions: {
              type: 'array',
              description: '按顺序执行的动作列表',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', description: '动作类型' },
                  elementId: { type: 'string', description: 'computer_observe 返回的元素 id' },
                  x: { type: 'number' },
                  y: { type: 'number' },
                  text: { type: 'string', description: 'type 动作要输入的文本' },
                  keys: { type: 'string', description: 'key 动作的组合键，如 ctrl+s' },
                  value: { type: 'string', description: 'set_value 写入的值' },
                  button: { type: 'string', description: 'left/right/middle' },
                  count: { type: 'number', description: '点击次数' },
                  delta: { type: 'number', description: '滚轮增量，正数向上' },
                  duration: { type: 'number', description: '拖拽时长毫秒' },
                  toX: { type: 'number' },
                  toY: { type: 'number' },
                  expect: {
                    type: 'object',
                    description: '执行后的校验条件',
                    properties: { changed: { type: 'boolean' } },
                  },
                },
                required: ['type'],
              },
            },
          },
          required: ['actions'],
        },
      },
    },
    risk: () => '将要操作本机界面（点击/输入），会移动鼠标与前台窗口',
    run: async (args, ctx) => {
      if (cancelled(ctx)) return '已取消';
      const hwnd = Number(args.hwnd ?? 0);
      const windowArgs = hwnd > 0 ? { hwnd } : {};
      const actions = Array.isArray(args.actions) ? (args.actions as Record<string, any>[]) : [];
      if (actions.length === 0) return '失败：actions 为空';
      if (actions.length > 30) return '失败：单次最多 30 个动作，请拆成多次调用';

      const log: string[] = [];
      const target = await resolveTarget(control, hwnd);
      // 急停优先于一切：拒绝期间连只写的动作都不下发
      const guarded = deps.killSwitch?.guard();
      if (guarded) return guarded;
      const budget = new DesktopBudget(deps.budget);
      // 后台模式先确认目标窗口有没有可用语义树：没有就直接说明原因，绝不降级去点坐标
      if (mode === 'background') {
        const probe = await control.run('uia.observe', { ...windowArgs, depth: 5, diff: false, maxNodes: 160 });
        if (probe.ok) {
          const targets = Array.isArray(probe.targets) ? probe.targets : [];
          const actionable = countActionable(targets);
          if (isUiaPoor(actionable)) return uiaPoorReason(targets.length, actionable);
        }
      }
      for (let index = 0; index < actions.length; index += 1) {
        if (cancelled(ctx)) {
          log.push(`第 ${index + 1}/${actions.length} 步被取消`);
          break;
        }
        const action = actions[index];
        // 后台静默：需要真实鼠标键盘的动作在执行前拒绝，并给出替代方案
        const background = backgroundSafeActionType(String(action.type), mode);
        if (!background.allowed) {
          deps.audit?.record({
            action: String(action.type), risk: 'write-high', decision: 'deny', ok: false,
            hwnd: target.hwnd, title: target.title, process: target.process, note: `background:${background.reason}`,
          });
          log.push(`第 ${index + 1}/${actions.length} 步 ${action.type} 被拒绝：${background.reason}。建议：${background.suggestion}（后续未执行）`);
          return log.join('\n');
        }
        try {
          budget.spend('action');
        } catch (err) {
          deps.audit?.record({
            action: String(action.type), risk: 'write-low', decision: 'deny', ok: false,
            hwnd: target.hwnd, title: target.title, process: target.process, note: 'aborted:budget',
          });
          return `失败：${err instanceof BudgetExceeded ? err.detail : String(err)}`;
        }
        // 分级策略：系统进程与敏感窗口的写操作在执行前拦下，白名单外的目标同样拒绝
        const decision: PolicyDecision = policy.evaluate(String(action.type), {
          ...target,
          keys: String(action.keys ?? ''),
        });
        if (!decision.allowed) {
          deps.audit?.record({
            action: String(action.type), risk: decision.risk, decision: 'deny', ok: false,
            hwnd: target.hwnd, title: target.title, process: target.process,
            elementId: action.elementId ? String(action.elementId) : undefined, note: decision.reason,
          });
          log.push(`第 ${index + 1}/${actions.length} 步 ${action.type} 被拦截：${decision.reason}（后续未执行）`);
          return log.join('\n');
        }
        // 后台模式给用户让路：用户刚动过键鼠就先等一会儿，避免和手头操作抢同一个界面
        if (mode === 'background') await yieldToUser(control, deps.yieldOptions);
        const started = Date.now();
        const result = await executeOne(control, action, windowArgs);
        const elapsed = Date.now() - started;
        deps.killSwitch?.noteResult(result.ok);
        deps.audit?.record({
          action: String(action.type), risk: decision.risk, decision: 'allow', ok: result.ok, ms: elapsed,
          hwnd: target.hwnd, title: target.title, process: target.process,
          elementId: action.elementId ? String(action.elementId) : undefined,
          ...(typeof action.text === 'string' ? { textLength: action.text.length, textHash: hashText(action.text) } : {}),
          ...(result.ok ? {} : { note: String(result.error ?? '失败') }),
        });
        if (!result.ok) {
          log.push(`第 ${index + 1}/${actions.length} 步 ${action.type} 失败：${result.error || '未知原因'}（已停止，后续未执行）`);
          return log.join('\n');
        }
        let line = `第 ${index + 1}/${actions.length} 步 ${action.type} ok（${elapsed}ms）`;
        if (decision.needsConfirmation) line += `，${decision.reason}`;
        if (action.expect?.changed) {
          const verified = await verifyChanged(control, windowArgs, action);
          line += verified ? '，已验证界面变化' : '，⚠ 界面无变化';
        }
        log.push(line);
      }
      return log.join('\n');
    },
  };

  const appTool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'computer_app',
        description: [
          '管理本机应用与窗口：list 列出可见窗口，launch 启动程序，focus 切到前台，close 发送关闭。',
          'reset_killswitch 用于在急停后恢复写操作（确认安全后再调用）。',
          'launch 只接受可执行文件绝对路径、已注册应用名或 URI（如 ms-settings:display），不要用它执行任意命令。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            op: { type: 'string', description: 'list / launch / focus / close / reset_killswitch' },
            path: { type: 'string', description: 'launch：可执行文件、应用名或 URI' },
            args: { type: 'string', description: 'launch：命令行参数' },
            hwnd: { type: 'number', description: 'focus/close：窗口句柄' },
            title: { type: 'string', description: 'focus/close：窗口标题关键词' },
          },
          required: ['op'],
        },
      },
    },
    risk: (args) => {
      const op = String((args as Record<string, unknown>)?.op ?? '');
      if (op === 'close') return '将关闭一个窗口，未保存的内容可能丢失';
      if (op === 'launch') return `将启动程序：${String((args as Record<string, unknown>)?.path ?? '')}`;
      if (op === 'focus') return '将把窗口切到前台并抢走焦点';
      return null;
    },
    run: async (args, ctx) => {
      if (cancelled(ctx)) return '已取消';
      const op = String(args.op ?? '');
      // 后台静默：focus 会把窗口顶到前台、launch 会弹出新窗口抢焦点，两者都拒绝
      if (mode === 'background' && (op === 'focus' || op === 'launch')) {
        return `失败：后台静默模式不允许 ${op}（${op === 'focus' ? '会把目标窗口顶到前台' : '新窗口会抢走焦点'}）；需要时请在设置 →「桌面操控权限」里临时切到「允许前台」`;
      }
      if (op === 'reset_killswitch') {
        deps.killSwitch?.reset();
        deps.audit?.record({ action: 'killswitch.reset', ok: true });
        return '急停已解除，写操作恢复';
      }
      // 急停期间只读仍可用（排查问题时需要看窗口），写操作一律拒绝
      if (op !== 'list') {
        const guarded = deps.killSwitch?.guard();
        if (guarded) return guarded;
      }
      if (op === 'list') {
        const result = await control.run('window.list');
        if (!result.ok) return fail(result);
        const windows = (Array.isArray(result.windows) ? result.windows : []) as Record<string, any>[];
        return windows
          .slice(0, 40)
          .map((item) => `${item.hwnd}  ${String(item.process || '').padEnd(16)} ${String(item.title).slice(0, 60)}${item.foreground ? '  ← 前台' : ''}`)
          .join('\n') || '没有可见窗口';
      }
      if (op === 'launch') {
        if (!args.path) return '失败：launch 需要 path';
        const launched = policy.evaluate('launch', {});
        if (!launched.allowed) return `失败：${launched.reason}`;
        const result = await control.runLocked('app.launch', { path: String(args.path), args: args.args ? String(args.args) : '' });
        return result.ok ? `已启动 ${args.path}${result.pid ? `（pid ${result.pid}）` : ''}` : fail(result);
      }
      if (op === 'focus' || op === 'close') {
        const target = { ...(Number(args.hwnd ?? 0) > 0 ? { hwnd: Number(args.hwnd) } : {}), ...(args.title ? { title: String(args.title) } : {}) };
        if (!target.hwnd && !target.title) return `失败：${op} 需要 hwnd 或 title`;
        // 策略需要目标的进程名：先按 hwnd/title 找到窗口再判定
        const list = await control.run('window.list');
        const windows = (Array.isArray(list.windows) ? list.windows : []) as Record<string, any>[];
        const hit = target.hwnd
          ? windows.find((item) => Number(item.hwnd) === target.hwnd)
          : windows.find((item) => String(item.title).toLowerCase().includes(String(target.title).toLowerCase()));
        if (!hit) return `失败：没有匹配的窗口`;
        const decision = policy.evaluate(op, { hwnd: Number(hit.hwnd), title: String(hit.title), process: String(hit.process) });
        if (!decision.allowed) return `失败：${decision.reason}`;
        const result = await control.runLocked(op === 'focus' ? 'window.focus' : 'window.close', { hwnd: Number(hit.hwnd) });
        const note = decision.needsConfirmation ? `（${decision.reason}）` : '';
        return result.ok ? `${op === 'focus' ? '已切到前台' : '已发送关闭'}：${String(result.title || hit.title)}${note}` : fail(result);
      }
      return `失败：未知 op「${op}」，可用 list/launch/focus/close`;
    },
  };

  return [observeTool, actTool, appTool];
}

/** 单个动作 → 具体后台动作；返回统一的 {ok,error} 结构 */
export async function executeOne(
  control: DesktopControl,
  action: Record<string, any>,
  windowArgs: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string }> {
  const elementId = action.elementId ? { elementId: String(action.elementId) } : {};
  const coords = Number.isFinite(Number(action.x)) || Number.isFinite(Number(action.y))
    ? { x: Number(action.x ?? 0), y: Number(action.y ?? 0) }
    : {};
  switch (String(action.type)) {
    case 'click':
    case 'double_click':
    case 'right_click':
      return control.runLocked('input.click', {
        ...windowArgs,
        ...elementId,
        ...coords,
        count: action.type === 'double_click' ? 2 : Number(action.count ?? 1),
        button: action.type === 'right_click' ? 'right' : String(action.button ?? 'left'),
      });
    case 'type':
      return control.runLocked('input.type', { ...windowArgs, ...elementId, text: String(action.text ?? '') });
    case 'key':
      return control.runLocked('input.hotkey', { ...windowArgs, keys: String(action.keys ?? '') });
    case 'scroll':
      return control.runLocked('input.scroll', { ...windowArgs, ...elementId, ...coords, delta: Number(action.delta ?? 120) });
    case 'drag':
      return control.runLocked('input.drag', {
        fromX: Number(action.x ?? 0),
        fromY: Number(action.y ?? 0),
        toX: Number(action.toX ?? 0),
        toY: Number(action.toY ?? 0),
        duration: Number(action.duration ?? 300),
      });
    case 'set_value':
      return control.runLocked('uia.invoke', { ...windowArgs, ...elementId, op: 'setvalue', value: String(action.value ?? action.text ?? '') });
    case 'invoke':
    case 'toggle':
    case 'expand':
    case 'collapse':
    case 'select':
    case 'focus':
      return control.runLocked('uia.invoke', { ...windowArgs, ...elementId, op: String(action.type) });
    default:
      return { ok: false, error: `不支持的动作类型：${String(action.type)}` };
  }
}

/** 校验：动作后重新观察，看目标元素或整棵树的指纹是否变化 */
export async function verifyChanged(
  control: DesktopControl,
  windowArgs: Record<string, unknown>,
  action: Record<string, any>,
): Promise<boolean> {
  const before = await control.run('uia.observe', { ...windowArgs, depth: 6, diff: true });
  if (!before.ok) return false;
  await new Promise((resolve) => setTimeout(resolve, 180));
  const after = await control.run('uia.observe', { ...windowArgs, depth: 6, diff: true });
  if (!after.ok) return false;
  const diff = (after.diff || {}) as { added?: string[]; removed?: string[]; changed?: string[] };
  const changed = (diff.added?.length ?? 0) + (diff.removed?.length ?? 0) + (diff.changed?.length ?? 0);
  void action;
  return changed > 0;
}

/** 供 tests/门禁断言的动作名清单 */
export const COMPUTER_TOOL_NAMES = ['computer_observe', 'computer_act', 'computer_app'];
