import type { AgentTool } from '../../tools/types.js';

export type AssistantPluginState = 'ready' | 'needs-setup' | 'unavailable';

export interface AssistantPluginDefinition {
  id: string;
  name: string;
  group: 'computer' | 'plugin';
  settingsPage: 'integrations' | 'mcp' | 'comfy';
  /** 卡片第二行的用途说明，文案与产品口径保持一致 */
  description: string;
  /** 图标 key，渲染层映射成内联 SVG，不引外部图片资源 */
  icon: string;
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
  url?: string;
  command?: string;
}

/** 条目建了但没填地址/命令时不算就绪，避免清单上出现点不动的「使用」 */
function integrationUsable(item: IntegrationLike): boolean {
  return item.type === 'http' ? Boolean((item.url || '').trim()) : Boolean((item.command || '').trim());
}

export interface McpStateLike {
  id: string;
  name: string;
  status: string;
}

export const ASSISTANT_PLUGINS: AssistantPluginDefinition[] = [
  // 顺序与插件扩展页保持一致：先截图那八项，再接本机已装工具与既有桌面软件
  { id: 'computer-use', name: '操作电脑', group: 'computer', settingsPage: 'integrations', icon: 'screen', description: '操作网页、本地软件与文件' },
  { id: 'baidu-netdisk', name: '百度网盘', group: 'plugin', settingsPage: 'mcp', icon: 'cloud', description: '用官方 bdpan CLI 操作网盘应用目录' },
  { id: 'computer-blender', name: 'Blender', group: 'computer', settingsPage: 'integrations', icon: 'cube', description: '用操作电脑使用原生 Blender' },
  { id: 'comfyui', name: 'ComfyUI', group: 'plugin', settingsPage: 'comfy', icon: 'node', description: 'Operate local ComfyUI workflows' },
  { id: 'feishu', name: '飞书', group: 'plugin', settingsPage: 'mcp', icon: 'plane', description: '飞书文档、表格、消息与日程' },
  { id: 'github', name: 'GitHub', group: 'plugin', settingsPage: 'mcp', icon: 'branch', description: 'Plan and guard GitHub repository operations' },
  { id: 'notion', name: 'Notion', group: 'plugin', settingsPage: 'mcp', icon: 'book', description: '用 Notion 官方 CLI 读写页面、数据库' },
  { id: 'opencli', name: 'OpenCLI', group: 'plugin', settingsPage: 'integrations', icon: 'terminal', description: '将国内外上百个主流网站与已登录 Chrome 打通' },
  { id: 'xiaoyunque', name: '小云雀', group: 'plugin', settingsPage: 'integrations', icon: 'bird', description: '调 CLI 出图、出视频、查余额与短剧' },
  { id: 'libtv', name: 'libTV', group: 'computer', settingsPage: 'integrations', icon: 'film', description: '启动 libTV 并传入素材与参数' },
  { id: 'tapnow', name: 'TapNow', group: 'computer', settingsPage: 'integrations', icon: 'hand', description: '启动 TapNow 并传入素材与参数' },
  { id: 'computer-davinci', name: 'DaVinci Resolve', group: 'computer', settingsPage: 'integrations', icon: 'aperture', description: '用操作电脑使用原生 DaVinci Resolve' },
  { id: 'computer-ae', name: 'After Effects', group: 'computer', settingsPage: 'integrations', icon: 'layers', description: '用操作电脑使用原生 After Effects' },
];

const key = (value: string): string => value.trim().toLowerCase();

export function pluginStatuses(deps: {
  integrations: IntegrationLike[];
  mcpServers: McpStateLike[];
  comfyUrl?: string;
  /** 原生桌面能力是否开启；开启时「操作电脑」直接可用，不需要任何集成条目 */
  nativeReady?: boolean;
}): AssistantPluginStatus[] {
  return ASSISTANT_PLUGINS.map((definition) => {
    if (definition.id === 'comfyui') {
      const ready = Boolean(deps.comfyUrl && /^https?:\/\//i.test(deps.comfyUrl));
      return { ...definition, state: ready ? 'ready' : 'needs-setup', detail: ready ? deps.comfyUrl! : '请配置 ComfyUI 地址' };
    }
    if (definition.id === 'computer-use' && deps.nativeReady) {
      return { ...definition, state: 'ready', detail: '原生本机能力已就绪：截屏 / 鼠标 / 键盘 / 窗口 / UIA' };
    }
    const integration = deps.integrations.find((item) => key(item.id) === definition.id || key(item.name || '') === definition.id);
    const mcp = deps.mcpServers.find((item) => key(item.name) === definition.id || key(item.id) === definition.id);
    if (integration && integrationUsable(integration)) {
      return { ...definition, state: 'ready', detail: `${integration.type.toUpperCase()} 集成已配置`, integrationType: integration.type };
    }
    if (integration) {
      return {
        ...definition,
        state: 'needs-setup',
        detail: `集成条目已建，还没填${integration.type === 'http' ? ' URL' : '命令'}`,
        integrationType: integration.type,
      };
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
