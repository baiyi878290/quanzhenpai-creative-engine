import type { ToolSchema } from '../llm.js';
import type { Pack } from '../pack/loader.js';
import type { Approval } from '../safety.js';

export interface ToolContext {
  root: string;
  approval: Approval;
  readOnly: boolean;
  maxOutput: number;
  /** 支持取消的工具应在信号中止时尽快返回 */
  signal?: AbortSignal;
  /** 挂载的剧组专家包；未挂载时 pack 工具不可用 */
  pack?: Pack | null;
  /** 桌面端工作台动作总线；CLI 模式下没有，相关工具会直接报错 */
  app?: (action: string, params: Record<string, unknown>) => Promise<string>;
  /** 3D-BOX 指令桥：op 由渲染层执行，返回可直接给模型看的文本；CLI 模式下没有 */
  box3d?: (op: string, params: Record<string, unknown>) => Promise<string>;
  /** 视觉能力桥：图片读图 / 视频抽帧理解；CLI 模式下没有，相关工具会如实报「没有接入」 */
  vision?: (payload: Record<string, unknown>) => Promise<string>;
  /** 音视频处理桥：主进程 mediaKit（走系统 ffmpeg），CLI 模式下没有，媒体工具会如实报「没有接入」 */
  mediaKit?: (payload: Record<string, unknown>) => Promise<string>;
  /** 工程解析与交付桥：主进程 editProject（文件级读工程 + 写 exports/ 交付口），CLI 下没有 */
  editKit?: (payload: Record<string, unknown>) => Promise<string>;
  /** 通知桥：主进程序列化 notice（界面事件 + 系统通知），CLI 下没有 */
  notify?: (payload: Record<string, unknown>) => Promise<string>;
  /** 联网检索配置：桌面端从 dataDir()/websearch.json 注入，CLI 走环境变量，缺失时回退 DuckDuckGo */
  web?: WebSearchConfig;
  /**
   * 本会话已读过的文件戳（D9 去重）：同一次运行里重复读同一份文件且内容未变时，
   * 不再整段回灌，只回一句「未变化」，避免多步编排里反复付同样的 token。
   */
  readCache?: Map<string, { size: number; mtimeMs: number }>;
}

/** 联网检索配置：provider 为空时按 apiKey 推断，都没有就回退 bing（国内可直连） */
export interface WebSearchConfig {
  provider?: 'tavily' | 'brave' | 'serper' | 'bing' | 'duckduckgo' | '';
  apiKey?: string;
}

export interface AgentTool {
  schema: ToolSchema;
  /** 返回需要人工确认的描述；返回 null 表示免确认 */
  risk?(args: Record<string, any>): string | null;
  run(args: Record<string, any>, ctx: ToolContext): Promise<string>;
}

/** 只读模式下禁止使用的工具（含字段级 patch、项目记忆写入与交付口：它们都会写项目内文件） */
export const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'run_shell',
  'board_patch',
  'canvas_patch',
  'project_rollback',
  'memory_write',
  'memory_append',
  'edit_write_delivery',
]);

/** 工具输出必须截断，否则一次 cat 就能撑爆上下文 */
export function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...(输出已截断，原始长度 ${text.length} 字符)`;
}

export function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
}
