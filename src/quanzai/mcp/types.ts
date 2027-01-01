/** MCP 客户端用到的类型：只覆盖 tools 能力，够全崽用即可 */

export interface McpServerConfig {
  /** 唯一 id，用来给工具名加前缀 */
  id: string;
  /** 可执行命令，例如 npx / node / python */
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** 单次请求超时，默认 20000ms */
  timeoutMs?: number;
  disabled?: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  /** MCP 的 inputSchema，直接当 AgentTool 的 parameters 用 */
  inputSchema: Record<string, unknown>;
}

export interface McpServerState {
  id: string;
  command: string;
  disabled: boolean;
  status: 'ready' | 'error' | 'stopped';
  tools: McpTool[];
  error?: string;
  serverInfo?: { name: string; version: string };
}

/** JSON-RPC 2.0 帧 */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}
