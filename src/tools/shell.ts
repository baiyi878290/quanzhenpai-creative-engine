import { spawn } from 'node:child_process';
import { riskLabel } from '../shared/commandRisk.js';
import type { AgentTool } from './types.js';

export interface ExecResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

/** 供工具和验证循环共用的命令执行器 */
export function execCommand(root: string, command: string, timeout = 120_000): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    const child = spawn(command, {
      cwd: root,
      shell: true,
      windowsHide: true,
      env: { ...process.env, FORCE_COLOR: '0' },
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({ code: null, output: `${stdout}${stderr}`.trim(), timedOut: true });
    }, timeout);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 200_000) stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 200_000) stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, output: `命令启动失败：${err.message}`, timedOut: false });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const parts = [stdout.trim()];
      if (stderr.trim()) parts.push(`--- stderr ---\n${stderr.trim()}`);
      resolve({ code, output: parts.filter(Boolean).join('\n') || '(无输出)', timedOut: false });
    });
  });
}

export const runShellTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'run_shell',
      description:
        '在工作区根目录执行 shell 命令（Windows 为 PowerShell），返回 exit code 与合并后的输出。用于跑测试、构建、查看状态。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          timeout_ms: { type: 'number', description: '超时毫秒，默认 120000' },
        },
        required: ['command'],
      },
    },
  },
  risk(args) {
    return riskLabel(String(args.command ?? ''));
  },
  async run(args, ctx) {
    const command = String(args.command ?? '').trim();
    if (!command) return '命令为空。';
    const timeout = Math.min(600_000, Math.max(1000, Number(args.timeout_ms ?? 120_000) || 120_000));

    // 桌面端：必须经提案审批，批准后才执行
    if (ctx.commandGate) {
      const proposal = ctx.commandGate.propose({
        command,
        cwd: ctx.root,
        reason: 'Agent 请求执行命令',
        source: 'agent',
      });
      const decided = await ctx.commandGate.waitFor(proposal.id, Math.max(timeout, 120_000));
      if (!decided || decided.status !== 'approved') {
        return `命令未获批准（${decided?.status ?? '超时'}），已跳过执行。请说明原因或改用无需命令的方案。`;
      }
    }

    const res = await execCommand(ctx.root, command, timeout);
    if (res.timedOut) return `执行超时（${timeout}ms），进程已终止。\n${res.output}`;
    return `exit=${res.code ?? 'null'}\n${res.output}`;
  },
};
