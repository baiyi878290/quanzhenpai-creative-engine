/** MCP 客户端对外统一出口 */
export { McpClient, MCP_PROTOCOL_VERSION, type McpClientOptions } from './client.js';
export { createMemoryTransport, createStdioTransport, type LineTransport, type MemoryTransport } from './transport.js';
export { mcpTools, toolNameFor, type McpBinding } from './tools.js';
export { McpStore, validateMcpConfig, type McpStoreOptions } from './store.js';
export type { JsonRpcError, McpServerConfig, McpServerState, McpTool } from './types.js';
