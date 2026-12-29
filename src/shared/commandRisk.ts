/**
 * 命令风险分类器
 *
 * 由 tools/shell.ts 与 desktop/commandPolicy.ts 共用，保证「终端确认」与
 * 「桌面提案审批」对同一条命令给出完全一致的判定，不会出现两套标准。
 */

export type CommandRiskLevel = 'safe' | 'normal' | 'composite' | 'danger';

export interface CommandRisk {
  level: CommandRiskLevel;
  /** 面向用户的简短说明；safe 为 null */
  label: string | null;
}

const SAFE_PATTERNS = [
  /^(ls|dir|pwd|cat|type|head|tail|wc|echo|where|Get-ChildItem|Get-Content)\b/i,
  /^git\s+(status|diff|log|show|branch|remote)\b/i,
  /^(npm|pnpm|yarn)\s+(test|ls|run\s+[\w:-]+)\b/i,
  /^(npx\s+tsc|tsc|node\s+-v|node\s+--version|npm\s+-v)\b/i,
  /^(rg|grep|find)\b/i,
];

const DANGER_PATTERNS = [
  /\b(rm|del|rmdir|rd|format|mv|move)\b/i,
  /git\s+(push|reset\s+--hard|clean|checkout\s+--)/i,
  /(curl|wget|iwr|Invoke-WebRequest|ssh|scp)\b/i,
  /npm\s+publish/i,
  /(shutdown|reboot|taskkill|Stop-Process)\b/i,
];

/** 危险命令优先判断，其次看是否含管道/重定向/组合 */
export function classifyCommand(command: string): CommandRisk {
  const text = command.trim();
  if (!text) return { level: 'normal', label: '命令为空' };
  if (DANGER_PATTERNS.some((re) => re.test(text))) {
    return { level: 'danger', label: '危险命令' };
  }
  if (/[>|&;]/.test(text)) {
    return { level: 'composite', label: '含管道/重定向/组合的命令' };
  }
  if (SAFE_PATTERNS.some((re) => re.test(text))) {
    return { level: 'safe', label: null };
  }
  return { level: 'normal', label: '命令' };
}

/** 供 AgentTool.risk() 使用：safe 免确认，其余返回说明 */
export function riskLabel(command: string): string | null {
  return classifyCommand(command).label;
}

/** 按命令首词归并出「同类」键，用于白名单里的 kind 级授权 */
export function commandKind(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? '';
  return first.replace(/[^\w.-]/g, '').toLowerCase() || 'unknown';
}
