/**
 * MCP 预设目录
 *
 * 只读清单：列出经过核对的公开 MCP 实现，供设置页「一键添加」。
 * 这些服务都需要外部运行时（npx / uvx），因此一律标注依赖与联网要求，
 * 默认不启用；真正开箱即用的是原生桌面能力（见 tools/desktop.ts）。
 */
export interface McpCatalogItem {
  id: string;
  name: string;
  description: string;
  command: string;
  args: string;
  /** 需要的外部运行时命令，缺失时界面标红 */
  requires: ('npx' | 'python' | 'uvx')[];
  /** 是否能在断网下工作 */
  offline: boolean;
  source: string;
}

export const MCP_CATALOG: McpCatalogItem[] = [
  {
    id: 'mcp-windows',
    name: 'Windows-MCP',
    description: 'Windows 桌面控制 MCP：点击、键盘、窗口、剪贴板（CursorTouch/Windows-MCP）',
    command: 'uvx',
    args: 'windows-mcp',
    requires: ['uvx', 'python'],
    offline: false,
    source: 'https://github.com/CursorTouch/Windows-MCP',
  },
  {
    id: 'mcp-playwright',
    name: 'Playwright MCP',
    description: '浏览器自动化：打开页面、点击、填表、截图（microsoft/playwright-mcp）',
    command: 'npx',
    args: '-y @playwright/mcp@latest',
    requires: ['npx'],
    offline: false,
    source: 'https://github.com/microsoft/playwright-mcp',
  },
  {
    id: 'mcp-filesystem',
    name: 'Filesystem MCP',
    description: '受控目录读写与检索（官方 modelcontextprotocol/servers 的 filesystem）',
    command: 'npx',
    args: '-y @modelcontextprotocol/server-filesystem',
    requires: ['npx'],
    offline: false,
    source: 'https://github.com/modelcontextprotocol/servers',
  },
  {
    id: 'mcp-git',
    name: 'Git MCP',
    description: '仓库状态、提交历史、差异读取（官方 servers 的 git）',
    command: 'npx',
    args: '-y @modelcontextprotocol/server-git',
    requires: ['npx'],
    offline: false,
    source: 'https://github.com/modelcontextprotocol/servers',
  },
  {
    id: 'mcp-fetch',
    name: 'Fetch MCP',
    description: '网页抓取并转成 Markdown（官方 servers 的 fetch）',
    command: 'npx',
    args: '-y @modelcontextprotocol/server-fetch',
    requires: ['npx'],
    offline: false,
    source: 'https://github.com/modelcontextprotocol/servers',
  },
];
