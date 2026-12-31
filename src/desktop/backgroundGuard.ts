/**
 * 后台静默模式的判定中心
 *
 * 为什么单独成文件：规则要在工具面（computer_act / computer_flow）、门面（desktopControl）、
 * 宿主（Actions.cs）三处保持一致，散落在各处一定会漂移。这里只放纯函数，方便门禁直接断言。
 *
 * 核心结论：真实鼠标键盘注入（SendInput / mouse_event / 光标移动 / 切前台）无法做到不干扰用户，
 * 所以后台模式下这些动作一律拒绝，只允许 UIA 语义调用与后台消息投递。
 */
import type { DesktopInteractionMode } from './backends/types.js';

/** 后台模式下 computer_act 允许的 type（全部走 UIA，不碰系统输入队列） */
export const BACKGROUND_ACTION_TYPES = new Set(['invoke', 'toggle', 'expand', 'collapse', 'select', 'set_value']);

/** 前台动作的替代建议：拒绝时要告诉模型「那该怎么办」，否则它只会换个写法再撞一次 */
const SUGGESTIONS: Record<string, string> = {
  click: '用 computer_observe 拿到目标控件的 elementId，改用 invoke 或 set_value',
  right_click: '后台模式不支持右键菜单；可改用 invoke/expand，或请用户手动操作一次',
  double_click: '用 invoke 触发该控件的默认动作（列表/按钮通常等价于双击）',
  type: '用 set_value 直接写入控件值；或先 invoke 聚焦该控件再 set_value',
  key: '用 uia.postkey 向控件后台投递按键；快捷键序列在后台模式下大多不可用',
  scroll: '用 uia.scroll（ScrollPattern，不动光标）',
  drag: '后台模式不支持拖拽；可改用 UIA 的属性/模式操作，或请用户手动完成',
  focus: '后台模式不需要聚焦；直接对目标控件 invoke / set_value',
};

export interface BackgroundVerdict {
  allowed: boolean;
  reason?: string;
  suggestion?: string;
}

/** 判定单个 computer_act 动作类型是否可在后台执行 */
export function backgroundSafeActionType(type: string, mode: DesktopInteractionMode): BackgroundVerdict {
  if (mode !== 'background') return { allowed: true };
  if (BACKGROUND_ACTION_TYPES.has(type)) return { allowed: true };
  return {
    allowed: false,
    reason: `${type} 需要真实鼠标键盘或前台焦点，后台静默模式不支持（会让你的键鼠输入被吞或错位）`,
    suggestion: SUGGESTIONS[type] ?? '改用 UIA 语义动作（invoke / set_value / expand / select）',
  };
}

/** 判定适配器步骤是否可在后台执行：适配器步骤的 type 与 computer_act 同构 */
export function backgroundSafeFlowStep(type: string, mode: DesktopInteractionMode): BackgroundVerdict {
  if (mode !== 'background') return { allowed: true };
  if (type === 'key') {
    return {
      allowed: false,
      reason: '该适配器依赖快捷键序列，后台静默模式不支持（快捷键必须由前台窗口接收）',
      suggestion: '请用户手动执行，或在设置里临时切到「允许前台」',
    };
  }
  return backgroundSafeActionType(type, mode);
}

/** 语义树里「真的能操作」的角色：只有窗口/面板壳子的窗口（Chromium 未开无障碍）一个都没有 */
const ACTIONABLE_ROLES = new Set([
  'button', 'menuitem', 'menuitemcheckbox', 'splitbutton', 'hyperlink', 'edit', 'document',
  'listitem', 'tab', 'tabitem', 'checkbox', 'radiobutton', 'combobox', 'spinner', 'slider',
  'treeitem', 'dataitem', 'text', 'toolbar',
]);

export function countActionable(targets: unknown[]): number {
  return targets.filter((item) => {
    const node = item as { role?: string; offscreen?: boolean; enabled?: boolean };
    if (!node?.role) return false;
    if (!ACTIONABLE_ROLES.has(String(node.role))) return false;
    return node.offscreen !== true;
  }).length;
}

/** 可操作控件少于 2 个：判定为「没有可用语义树」 */
export function isUiaPoor(actionableCount: number): boolean {
  return actionableCount < 2;
}

export function uiaPoorReason(targetCount: number, actionable = 0): string {
  return [
    `失败：该窗口没有可用的无障碍语义树（共 ${targetCount} 个节点，其中可操作控件 ${actionable} 个），后台静默模式无法操作。`,
    'Chromium / Electron 类应用（浏览器、TRAE 等）在未开启无障碍访问时就是这种状态。',
    '可选做法：改用应用自身快捷键或 API；或在设置 →「桌面操控权限」里临时切到「允许前台」。',
  ].join('');
}
