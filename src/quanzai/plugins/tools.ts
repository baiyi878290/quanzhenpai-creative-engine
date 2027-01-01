import type { AgentTool } from '../../tools/types.js';
import type { PluginHost } from './host.js';
import type { PluginEntry } from './loader.js';

export interface PluginToolsOptions {
  root?: string;
  timeoutMs?: number;
  /** 内置工具已占用的名字；插件不能覆盖内置工具 */
  reservedNames?: Iterable<string>;
}

export interface PluginToolsResult {
  tools: AgentTool[];
  skipped: Array<{ plugin: string; tool: string; reason: string }>;
}

/**
 * 把插件声明的工具转成 AgentTool：schema 原样透传（模型看到的协议不变），
 * 执行统一走 PluginHost 的子进程隔离。
 */
export function pluginTools(entries: PluginEntry[], host: PluginHost, options: PluginToolsOptions = {}): PluginToolsResult {
  const reserved = new Set(options.reservedNames ?? []);
  const tools: AgentTool[] = [];
  const skipped: PluginToolsResult['skipped'] = [];
  const taken = new Set<string>();

  for (const entry of entries) {
    const declared = entry.manifest?.capabilities?.tools ?? [];
    for (const decl of declared) {
      if (reserved.has(decl.name) || taken.has(decl.name)) {
        skipped.push({ plugin: entry.id, tool: decl.name, reason: '与已有工具同名，已跳过' });
        continue;
      }
      taken.add(decl.name);
      tools.push({
        schema: {
          type: 'function',
          function: { name: decl.name, description: decl.description, parameters: decl.parameters },
        },
        risk: (args) => `调用插件 ${entry.id} 的 ${decl.name}（${JSON.stringify(args).slice(0, 80)}）`,
        async run(args): Promise<string> {
          const result = await host.invoke(entry, decl.name, args, { root: options.root, timeoutMs: options.timeoutMs });
          // 失败以文本回给模型，由它决定换方案；错误原文不做改写
          return result.ok ? String(result.output ?? '') : `插件调用失败：${result.error}`;
        },
      });
    }
  }

  return { tools, skipped };
}
