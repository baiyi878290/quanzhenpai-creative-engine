/**
 * 桌面操作分级策略与白名单
 *
 * 三条硬规则：
 *  1. 系统关键进程（lsass/csrss/winlogon 等）与安全桌面：任何写操作一律拒绝；
 *  2. 敏感窗口（密码、银行、支付、密码管理器）里的输入类操作一律拒绝；
 *  3. 配了白名单就只放行白名单内的进程；没配则默认放行（保持现有可用性）。
 *
 * 分级只决定「能否执行」和「是否需要人工确认」；审批本身仍走 Agent 的 risk()/Approval 链路。
 */

export type DesktopRisk = 'read' | 'write-low' | 'write-high' | 'deny';

export interface DesktopPolicySettings {
  /** 是否放行白名单之外的进程；默认 true。一旦配置 allowlist，建议设为 false */
  allowAll?: boolean;
  /** 进程名白名单（大小写不敏感，不带 .exe 也可以） */
  allowlist?: string[];
  /** 额外拒绝的进程名 */
  denyProcesses?: string[];
  /** 是否保护敏感窗口，默认 true */
  protectSensitiveWindows?: boolean;
}

export interface TargetInfo {
  hwnd?: number;
  title?: string;
  process?: string;
  /** 组合键内容，仅 key 动作分级时使用（用来识别系统级热键） */
  keys?: string;
}

export interface PolicyDecision {
  risk: DesktopRisk;
  allowed: boolean;
  /** 需要人工确认的高风险动作 */
  needsConfirmation: boolean;
  reason: string;
}

/** 系统关键进程：允许读，绝不允许写 */
const SYSTEM_PROCESSES = new Set([
  'lsass', 'csrss', 'winlogon', 'logonui', 'services', 'smss', 'wininit', 'consent',
  'securityhealthservice', 'msmpeng', 'registry',
]);

/** 敏感窗口关键词：这些窗口里不做点击以外的输入类操作 */
const SENSITIVE_TITLE = /(密码|口令|password|passwd|银行|网银|支付|付款|收款|支付宝|微信支付|u盾|u ?key|1password|bitwarden|keepass|lastpass|身份验证|verification code|验证码)/i;

/** 输入类动作：落到敏感窗口或敏感进程时直接拒绝 */
const INPUT_ACTIONS = new Set(['type', 'set_value', 'key']);

const READ_ACTIONS = new Set([
  'sys.info', 'sys.capabilities', 'screen.capture', 'window.list',
  'uia.observe', 'uia.tree', 'uia.find', 'clipboard.read', 'list', 'observe', 'find',
]);

const HIGH_RISK_ACTIONS = new Set(['close']);

const WRITE_ACTIONS = new Set([
  'click', 'double_click', 'right_click', 'drag', 'scroll', 'focus',
  'invoke', 'toggle', 'expand', 'collapse', 'select', 'launch',
]);

function normalizeProcess(name: unknown): string {
  return String(name ?? '').trim().toLowerCase().replace(/\.exe$/i, '');
}

export class DesktopPolicy {
  constructor(private readonly settings: DesktopPolicySettings = {}) {}

  /** 动作分级：先看动作本身，再看目标是不是敏感对象 */
  evaluate(action: string, target: TargetInfo = {}): PolicyDecision {
    const name = String(action ?? '').toLowerCase();
    const process = normalizeProcess(target.process);
    const title = String(target.title ?? '');

    if (READ_ACTIONS.has(name)) {
      return { risk: 'read', allowed: true, needsConfirmation: false, reason: '只读动作' };
    }

    // 1. 系统关键进程：读可以，写一律拒绝
    if (process && SYSTEM_PROCESSES.has(process)) {
      return { risk: 'deny', allowed: false, needsConfirmation: false, reason: `拒绝：${process} 是系统关键进程，不允许界面操作` };
    }
    if (this.settings.denyProcesses?.some((item) => normalizeProcess(item) === process)) {
      return { risk: 'deny', allowed: false, needsConfirmation: false, reason: `拒绝：${process} 在拒绝名单中` };
    }

    // 2. 敏感窗口里的输入类动作
    const sensitive = this.settings.protectSensitiveWindows !== false && (SENSITIVE_TITLE.test(title) || SENSITIVE_TITLE.test(process));
    if (sensitive && INPUT_ACTIONS.has(name)) {
      return { risk: 'deny', allowed: false, needsConfirmation: false, reason: `拒绝：目标是敏感窗口「${title || process}」，不允许注入输入或写入` };
    }

    // 3. 白名单：配了就只放行白名单内的进程
    const allowlist = (this.settings.allowlist ?? []).map(normalizeProcess).filter(Boolean);
    const allowAll = this.settings.allowAll !== false || allowlist.length === 0;
    if (!allowAll && process && !allowlist.includes(process)) {
      return { risk: 'deny', allowed: false, needsConfirmation: false, reason: `拒绝：${process} 不在白名单（${allowlist.join('、')}）` };
    }

    if (HIGH_RISK_ACTIONS.has(name)) {
      return { risk: 'write-high', allowed: true, needsConfirmation: true, reason: `高风险动作：${name}，关闭窗口可能丢失未保存内容` };
    }
    if (name === 'key' && this.looksSystemHotkey(String(target.keys ?? ''))) {
      return { risk: 'write-high', allowed: true, needsConfirmation: true, reason: '高风险动作：系统级组合键' };
    }
    if (INPUT_ACTIONS.has(name) || WRITE_ACTIONS.has(name)) {
      return { risk: 'write-low', allowed: true, needsConfirmation: false, reason: `写操作：${name}` };
    }
    // 未知动作按写操作对待，但仍允许（保持向前兼容）
    return { risk: 'write-low', allowed: true, needsConfirmation: false, reason: `未登记动作按写操作处理：${name}` };
  }

  /** 组合键里的系统级热键（注销/关机/任务管理器那类）单独提升为高风险 */
  looksSystemHotkey(keys: string): boolean {
    const normalized = keys.toLowerCase().replace(/\s+/g, '');
    return /(ctrl\+alt\+del|alt\+f4|win\+l|ctrl\+shift\+esc|alt\+tab)/.test(normalized);
  }

  /** 给模型与审计用的文案 */
  describe(decision: PolicyDecision): string {
    return `[${decision.risk}] ${decision.reason}`;
  }
}

/** 从设置里挑出策略字段，避免把整份设置传进桌面层 */
export function policyFromSettings(settings: Record<string, unknown>): DesktopPolicySettings {
  return {
    allowAll: settings.desktopAllowAll !== false,
    allowlist: Array.isArray(settings.desktopAllowlist) ? (settings.desktopAllowlist as string[]) : [],
    denyProcesses: Array.isArray(settings.desktopDenyProcesses) ? (settings.desktopDenyProcesses as string[]) : [],
    protectSensitiveWindows: settings.desktopProtectSensitive !== false,
  };
}
