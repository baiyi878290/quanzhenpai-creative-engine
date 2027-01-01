import type { ToolSchema } from '../llm.js';
import type { Pack } from '../pack/loader.js';
import { editFileTool, listDirTool, readFileTool, searchTool, writeFileTool } from './fs.js';
import {
  listEngineCapabilitiesTool,
  listInstinctsTool,
  listRolesTool,
  loadRoleTool,
  readKnowledgeTool,
  runPackScriptTool,
  searchKnowledgeTool,
} from './pack.js';
import { runShellTool } from './shell.js';
import { webFetchTool, webSearchTool } from './web.js';
import { skillsTools } from './skills.js';
import { studioActionTool } from './studio.js';
import { VISION_TOOLS } from './vision.js';
// 音视频处理工具在模块加载时顺带注册能力（media.probe / extract_frames / concat …），
// 但能力注册表本身不并入工具列表，模型只看到这 7 个工具
import { MEDIA_TOOLS } from './media.js';
import { PROJECT_PATCH_TOOLS } from './projectPatch.js';
import { PROJECT_MEMORY_TOOLS } from './projectMemory.js';
// 工程状态/交付口与主动通知同理：都依赖主进程的项目目录与系统通知，只在桌面端挂载
import { EDIT_TOOLS } from './editProject.js';
import { NOTIFY_TOOLS } from './notify.js';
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
  webSearchTool,
  webFetchTool,
];

/** 挂载剧组专家包后才提供的工具 */
export const PACK_TOOLS: AgentTool[] = [
  listRolesTool,
  listInstinctsTool,
  listEngineCapabilitiesTool,
  loadRoleTool,
  readKnowledgeTool,
  searchKnowledgeTool,
  runPackScriptTool,
];

/** 桌面端工作台动作（建项目/写剧本/拆分镜/生图/建时间线/导出）+ 看图/看视频画面
 *  视觉工具跟着工作台一起挂：CLI 里没有主进程的 ffmpeg 与接口配置，挂上去只会多两次「没有接入」的报错。
 *  音视频处理、字段级 patch、项目记忆同理：都依赖项目目录与主进程能力，只在桌面端挂载。 */
export const APP_TOOLS: AgentTool[] = [
  studioActionTool,
  ...VISION_TOOLS,
  ...MEDIA_TOOLS,
  ...PROJECT_PATCH_TOOLS,
  ...PROJECT_MEMORY_TOOLS,
  ...EDIT_TOOLS,
  ...NOTIFY_TOOLS,
];

export function toolsFor(pack?: Pack | null, opts?: { app?: boolean; native?: AgentTool[]; extra?: AgentTool[]; skills?: SkillLibrary }): AgentTool[] {
  const base = pack ? [...CORE_TOOLS, ...PACK_TOOLS] : [...CORE_TOOLS];
  const withApp = opts?.app ? [...base, ...APP_TOOLS] : base;
  // 原生本机能力（截屏/鼠标/键盘/窗口/UIA）排在外部工具之前，避免被同名 MCP 工具遮蔽
  const withNative = opts?.native?.length ? [...withApp, ...opts.native] : withApp;
  // Skills 常驻工具：与知识库、MCP 一起构成子 Agent 的长期能力
  const withSkills = opts?.skills ? [...withNative, ...skillsTools(opts.skills)] : withNative;
  // 外部注入的工具（如常驻 MCP）排在最后，避免遮蔽内置同名工具
  return opts?.extra?.length ? [...withSkills, ...opts.extra] : withSkills;
}

export function schemas(tools: AgentTool[]): ToolSchema[] {
  return tools.map((t) => t.schema);
}

export type { AgentTool, ToolContext } from './types.js';
export { WRITE_TOOLS, truncate, firstLine } from './types.js';
