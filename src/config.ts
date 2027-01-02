import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export type ApprovalMode = 'ask' | 'auto' | 'readonly';
export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface Config {
  apiKey: string;
  baseUrl: string;
  model: string;
  workspace: string;
  maxTurns: number;
  concurrency: number;
  approval: ApprovalMode;
  maxOutput: number;
  temperature: number;
  /** 不设置时不发送 reasoning_effort，保留提供方默认行为 */
  reasoningEffort?: ReasoningEffort;
  /** 验证命令：Agent 改完后自动跑，失败则把报错交回模型修复 */
  verifyCommand: string | null;
  /** 验证失败后允许的最大修复轮次 */
  repairRounds: number;
  /**
   * 完整对话请求地址（由 apiProfiles 的 baseUrl + path 算出）。
   * 设置后优先于 baseUrl，避免调用方各自再拼一次 "/chat/completions"（历史 404 的成因）。
   */
  chatEndpoint?: string;
  /** 请求体风格：minimal 只发标准最小字段，兼容不认扩展参数的第三方网关 */
  compat?: 'openai' | 'minimal';
  /** 调用记录用的档案标识（不参与鉴权，只用于日志归类） */
  profileId?: string;
  profileName?: string;
  profileProvider?: string;
  /** 本次调用用途，仅用于调用记录 */
  purpose?: 'chat' | 'storyboard' | 'vision' | 'test';
}

export interface CliFlags {
  model?: string;
  workspace?: string;
  maxturns?: string;
  parallel?: string;
  approval?: string;
  yes?: boolean;
  readonly?: boolean;
}

/** 读取工作目录下的 .env，不覆盖已有环境变量 */
function loadDotEnv(dir: string): void {
  const file = path.join(dir, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

export function loadConfig(flags: CliFlags): Config {
  // 先读当前目录，再读全局兜底（任何目录下运行都能拿到 Key）
  loadDotEnv(process.cwd());
  loadDotEnv(path.join(os.homedir(), '.mcodex'));

  const approval: ApprovalMode = flags.readonly
    ? 'readonly'
    : flags.yes || flags.approval === 'auto'
      ? 'auto'
      : ((process.env.AGENT_APPROVAL as ApprovalMode | undefined) ?? 'ask');

  return {
    apiKey: process.env.AGENT_API_KEY ?? process.env.OPENAI_API_KEY ?? '',
    baseUrl: process.env.AGENT_BASE_URL ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    model: flags.model ?? process.env.AGENT_MODEL ?? 'gpt-4.1',
    workspace: path.resolve(flags.workspace ?? process.env.AGENT_WORKSPACE ?? process.cwd()),
    maxTurns: Number(flags.maxturns ?? process.env.AGENT_MAX_TURNS ?? 40) || 40,
    concurrency: Math.max(1, Number(flags.parallel ?? process.env.AGENT_PARALLEL ?? 1) || 1),
    approval,
    maxOutput: Number(process.env.AGENT_MAX_OUTPUT ?? 8000) || 8000,
    temperature: Number(process.env.AGENT_TEMPERATURE ?? 0.2),
    verifyCommand: null,
    repairRounds: 2,
  };
}
