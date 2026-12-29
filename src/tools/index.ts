import type { ToolSchema } from '../llm.js';
import type { Pack } from '../pack/loader.js';
import { editFileTool, listDirTool, readFileTool, searchTool, writeFileTool } from './fs.js';
import {
  listRolesTool,
  loadRoleTool,
  readKnowledgeTool,
  runPackScriptTool,
  searchKnowledgeTool,
} from './pack.js';
import { runShellTool } from './shell.js';
import { skillsTools } from './skills.js';
import { studioActionTool } from './studio.js';
import type { AgentTool } from './types.js';
import type { SkillLibrary } from '../desktop/skills.js';

/** 通用编码工具，任何项目都能用 */
export const CORE_TOOLS: AgentTool[] = [
  listDirTool,
  readFileTool,
  searchTool,
  editFileTool,
  writeFileTool,
  runShellTool,
];

/** 挂载剧组专家包后才提供的工具 */
export const PACK_TOOLS: AgentTool[] = [
  listRolesTool,
  loadRoleTool,
  readKnowledgeTool,
  searchKnowledgeTool,
  runPackScriptTool,
];

/** 桌面端工作台动作（建项目/写剧本/拆分镜/生图/建时间线/导出） */
export const APP_TOOLS: AgentTool[] = [studioActionTool];

export function toolsFor(pack?: Pack | null, opts?: { app?: boolean; extra?: AgentTool[]; skills?: SkillLibrary }): AgentTool[] {
  const base = pack ? [...CORE_TOOLS, ...PACK_TOOLS] : [...CORE_TOOLS];
  const withApp = opts?.app ? [...base, ...APP_TOOLS] : base;
  // Skills 常驻工具：与知识库、MCP 一起构成子 Agent 的长期能力
  const withSkills = opts?.skills ? [...withApp, ...skillsTools(opts.skills)] : withApp;
  // 外部注入的工具（如常驻 MCP）排在最后，避免遮蔽内置同名工具
  return opts?.extra?.length ? [...withSkills, ...opts.extra] : withSkills;
}

export function schemas(tools: AgentTool[]): ToolSchema[] {
  return tools.map((t) => t.schema);
}

export type { AgentTool, ToolContext } from './types.js';
export { WRITE_TOOLS, truncate, firstLine } from './types.js';
