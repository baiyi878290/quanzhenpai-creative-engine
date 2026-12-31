/**
 * 桌面控制后端的公共契约。
 *
 * 把「动作名 + 参数 + 读写分级」从具体通道里抽出来，让 PowerShell 通道与常驻宿主通道
 * 共用同一份动作表；新增通道只需要实现 DesktopBackend。
 */

export interface DesktopResult {
  ok: boolean;
  error?: string;
  /** 通道级错误码：UNSUPPORTED_IN_HOST 会让门面回退到另一条通道 */
  errorCode?: string;
  [key: string]: unknown;
}

export interface DesktopStats {
  calls: number;
  queued: number;
  active: number;
  maxConcurrent: number;
  lastMs: number;
  /** 当前实际生效的通道名，设置页与门禁都用它判断 */
  backend: string;
}

export interface DesktopBackend {
  readonly name: string;
  /** 通道是否具备执行条件（脚本或宿主文件存在） */
  readonly available: boolean;
  run(action: string, args?: Record<string, unknown>): Promise<DesktopResult>;
  runLocked(action: string, args?: Record<string, unknown>): Promise<DesktopResult>;
  stats(): Omit<DesktopStats, 'backend'>;
  /** 自检前清零并发峰值，保证 'lock' 自检每次判定一致 */
  resetStats?(): void;
  capabilities(): Promise<Record<string, unknown>>;
  dispose?(): void;
}

/** 每个动作的参数名 → 脚本/宿主参数；写操作标记 locked */
export const ACTION_SPEC: Record<string, { args: string[]; locked: boolean; timeout: number }> = {
  'sys.info': { args: [], locked: false, timeout: 15000 },
  'sys.capabilities': { args: [], locked: false, timeout: 15000 },
  'sys.idle': { args: [], locked: false, timeout: 10000 },
  'screen.capture': { args: ['path', 'x', 'y', 'w', 'h'], locked: false, timeout: 25000 },
  'input.move': { args: ['x', 'y'], locked: true, timeout: 15000 },
  'input.click': { args: ['x', 'y', 'button', 'count'], locked: true, timeout: 20000 },
  'input.drag': { args: ['fromX', 'fromY', 'toX', 'toY', 'button', 'duration'], locked: true, timeout: 30000 },
  'input.scroll': { args: ['x', 'y', 'delta'], locked: true, timeout: 15000 },
  'input.type': { args: ['text'], locked: true, timeout: 30000 },
  'input.hotkey': { args: ['keys'], locked: true, timeout: 15000 },
  'window.list': { args: [], locked: false, timeout: 15000 },
  'window.focus': { args: ['hwnd', 'title'], locked: true, timeout: 20000 },
  'window.close': { args: ['hwnd', 'title'], locked: true, timeout: 20000 },
  'uia.tree': { args: ['hwnd', 'title', 'depth'], locked: false, timeout: 20000 },
  'uia.find': { args: ['hwnd', 'title', 'name', 'automationId', 'type'], locked: false, timeout: 20000 },
  'uia.invoke': { args: ['hwnd', 'title', 'name', 'automationId', 'type', 'op', 'value'], locked: true, timeout: 20000 },
  'uia.scroll': { args: ['hwnd', 'elementId', 'direction', 'amount'], locked: false, timeout: 15000 },
  'uia.postkey': { args: ['hwnd', 'elementId', 'keys'], locked: true, timeout: 15000 },
  'clipboard.read': { args: [], locked: false, timeout: 15000 },
  'clipboard.write': { args: ['text'], locked: true, timeout: 15000 },
};

/**
 * 会抢占焦点或注入真实鼠标键盘的动作：后台静默模式下必须拒绝。
 * 这份集合与宿主 Actions.cs 里的 ForegroundOnly 必须保持一致（门禁有断言）。
 */
export const FOREGROUND_ACTIONS = new Set([
  'input.move',
  'input.click',
  'input.drag',
  'input.scroll',
  'input.type',
  'input.hotkey',
  'window.focus',
]);

export function needsForeground(action: string): boolean {
  return FOREGROUND_ACTIONS.has(action);
}

export type DesktopInteractionMode = 'background' | 'foreground';


export function isLockedAction(action: string): boolean {
  return ACTION_SPEC[action]?.locked === true;
}

export function timeoutOf(action: string): number {
  return ACTION_SPEC[action]?.timeout ?? 20000;
}
