import { checkCommand, policyHint, type CommandPolicyOptions } from '../shared/commandPolicy.js';
import type { AgentTool } from './types.js';

/**
 * 给 run_shell 套一层白名单。
 *
 * 只在全崽里挂（runtime 注入），不改动全帧引擎既有的 Agent 行为；
 * 被拒时不抛异常，而是把「为什么被拒 + 能用什么」当工具结果回给模型，
 * 模型据此换方案，任务不会因为一道闸门就整个失败。
 */
export function withCommandPolicy(tools: AgentTool[], opts: CommandPolicyOptions = {}): AgentTool[] {
  return tools.map((tool) => {
    if (tool.schema.function.name !== 'run_shell') return tool;
    return {
      schema: tool.schema,
      risk: tool.risk,
      async run(args, ctx): Promise<string> {
        const command = String(args.command ?? '').trim();
        if (!command) return '命令为空。';
        const decision = checkCommand(command, opts);
        if (!decision.allow) {
          return [
            `命令被白名单拦下：${decision.reason}`,
            `原命令：${command}`,
            policyHint(),
          ].join('\n');
        }
        return tool.run(args, ctx);
      },
    };
  });
}
