/**
 * 把 MCP 工具映射成全崽的 AgentTool
 *
 * 命名统一加前缀 mcp_<server>_，并把非法字符换成下划线：
 * 模型看到的名字必须稳定、可读，且不能和内置/插件工具撞名。
 */
import type { AgentTool } from '../../tools/types.js';
import type { McpClient } from './client.js';
import type { McpTool } from './types.js';

export interface McpBinding {
  id: string;
  client: McpClient;
  tools: McpTool[];
}

/** 规范化工具名：只留 [a-z0-9_]，其余字符变下划线 */
export function toolNameFor(serverId: string, toolName: string): string {
  const clean = (value: string) => String(value ?? '').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_');
  return `mcp_${clean(serverId)}_${clean(toolName)}`.slice(0, 64);
}

export function mcpTools(bindings: McpBinding[], opts: { reservedNames?: Set<string> } = {}): { tools: AgentTool[]; skipped: string[] } {
  const reserved = opts.reservedNames ?? new Set<string>();
  const tools: AgentTool[] = [];
  const skipped: string[] = [];
  const used = new Set<string>(reserved);

  for (const binding of bindings) {
    for (const tool of binding.tools) {
      const name = toolNameFor(binding.id, tool.name);
      if (used.has(name)) {
        skipped.push(`${binding.id}/${tool.name}（工具名重复：${name}）`);
        continue;
      }
      used.add(name);
      tools.push({
        schema: {
          type: 'function',
          function: {
            name,
            description: `[MCP ${binding.id}] ${tool.description || tool.name}`,
            parameters: tool.inputSchema,
          },
        },
        risk: () => `MCP 工具：${binding.id}/${tool.name}`,
        async run(args) {
          const result = await binding.client.callTool(tool.name, args ?? {});
          // 失败也以文本返回，不抛异常：一轮对话不该因为一个外部工具挂掉
          return result.ok ? result.text : `MCP 工具失败（${binding.id}/${tool.name}）：${result.text}`;
        },
      });
    }
  }

  return { tools, skipped };
}
