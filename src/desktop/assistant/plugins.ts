import type { AgentTool } from '../../tools/types.js';

export type AssistantPluginState = 'ready' | 'needs-setup' | 'unavailable';

export interface AssistantPluginDefinition {
  id: string;
  name: string;
  group: 'computer' | 'plugin';
  settingsPage: 'integrations' | 'mcp' | 'comfy';
}

export interface AssistantPluginStatus extends AssistantPluginDefinition {
  state: AssistantPluginState;
  detail: string;
  integrationType?: 'http' | 'cli' | 'mcp';
}

export interface IntegrationLike {
  id: string;
  name?: string;
  type: 'http' | 'cli' | 'mcp';
}

export interface McpStateLike {
  id: string;
  name: string;
  status: string;
}

export const ASSISTANT_PLUGINS: AssistantPluginDefinition[] = [
  { id: 'computer-blender', name: 'Blender', group: 'computer', settingsPage: 'integrations' },
  { id: 'computer-davinci', name: 'DaVinci Resolve', group: 'computer', settingsPage: 'integrations' },
  { id: 'computer-ae', name: 'After Effects', group: 'computer', settingsPage: 'integrations' },
  { id: 'comfyui', name: 'ComfyUI', group: 'plugin', settingsPage: 'comfy' },
  { id: 'feishu', name: '飞书', group: 'plugin', settingsPage: 'mcp' },
  { id: 'baidu-netdisk', name: '百度网盘', group: 'plugin', settingsPage: 'mcp' },
  { id: 'github', name: 'GitHub', group: 'plugin', settingsPage: 'mcp' },
  { id: 'notion', name: 'Notion', group: 'plugin', settingsPage: 'mcp' },
  { id: 'opencli', name: 'OpenCLI', group: 'plugin', settingsPage: 'integrations' },
];

const key = (value: string): string => value.trim().toLowerCase();

export function pluginStatuses(deps: {
  integrations: IntegrationLike[];
  mcpServers: McpStateLike[];
  comfyUrl?: string;
}): AssistantPluginStatus[] {
  return ASSISTANT_PLUGINS.map((definition) => {
    if (definition.id === 'comfyui') {
      const ready = Boolean(deps.comfyUrl && /^https?:\/\//i.test(deps.comfyUrl));
      return { ...definition, state: ready ? 'ready' : 'needs-setup', detail: ready ? deps.comfyUrl! : '请配置 ComfyUI 地址' };
    }
    const integration = deps.integrations.find((item) => key(item.id) === definition.id || key(item.name || '') === definition.id);
    const mcp = deps.mcpServers.find((item) => key(item.name) === definition.id || key(item.id) === definition.id);
    if (integration) {
      return { ...definition, state: 'ready', detail: `${integration.type.toUpperCase()} 集成已配置`, integrationType: integration.type };
    }
    if (mcp) {
      return {
        ...definition,
        state: mcp.status === 'ready' ? 'ready' : 'needs-setup',
        detail: mcp.status === 'ready' ? 'MCP 已就绪' : `MCP 状态：${mcp.status}`,
        integrationType: 'mcp',
      };
    }
    return { ...definition, state: 'needs-setup', detail: '未配置本机桥接或 MCP 服务' };
  });
}

export function integrationAgentTools(
  selectedIds: string[],
  statuses: AssistantPluginStatus[],
  runIntegration: (id: string, payload: string, log: (text: string) => void) => Promise<unknown>,
): AgentTool[] {
  const selected = new Set(selectedIds);
  return statuses
    .filter((item) => selected.has(item.id) && item.state === 'ready' && item.id !== 'comfyui')
    .map((item) => ({
      schema: {
        type: 'function' as const,
        function: {
          name: `integration_${item.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
          description: `调用已配置的 ${item.name} 插件。输入要传给插件的指令或JSON字符串。`,
          parameters: {
            type: 'object',
            properties: { payload: { type: 'string', description: '插件指令或JSON字符串' } },
            required: ['payload'],
          },
        },
      },
      risk: () => `调用外部插件：${item.name}`,
      async run(args: Record<string, unknown>) {
        const result = await runIntegration(item.id, String(args.payload || ''), () => {});
        return JSON.stringify(result, null, 2);
      },
    }));
}
