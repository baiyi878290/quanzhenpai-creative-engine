import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeTheme, net, Notification, powerSaveBlocker, session, shell, Tray } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { loadConfig } from '../config.js';
import { runAgent } from '../agent/agent.js';
import { runOrchestrated } from '../agent/orchestrator.js';
import { chat, setLlmFetch } from '../llm.js';
import { detectVerifyCommand } from '../agent/verify.js';
import { buildRepoMap } from '../context/repoMap.js';
import { loadPack, type Pack } from '../pack/loader.js';
import { Approval } from '../safety.js';
import { toolsFor } from '../tools/index.js';
import { c, type IO } from '../tui.js';
import type { AgentTool, ToolContext } from '../tools/types.js';
import { ProjectStore } from './store.js';
import { runMediaKit } from './mediaKit.js';
// 语音识别引擎统一走 asrKit：模型定位与执行顺序只保留一份实现
import { configureAsr, pickModelDir } from './asrKit.js';
import { configureOtio } from './otio.js';
import { configureVadOnnx, onnxStatus } from './vadOnnx.js';
import { alignCuts, configureVad, detectSpeech, detectVad } from './vadKit.js';
import { configureThumbs, ensureThumb, ensureThumbs, thumbStats } from './thumbCache.js';
import { runEditKit } from './editProject.js';
import { createNotifier } from './notify.js';
import {
  API_SLOTS,
  defaultApiConfigs,
  normalizeApiConfigs,
  resolveEndpoint,
  validateApiConfig,
  PROVIDER_PRESETS,
  type ApiEndpointConfig,
} from './apiConfig.js';
import {
  blankProfile,
  normalizeApiProfiles,
  pickProfileFor,
  profileForSave,
  resolveChatEndpoint,
  splitEndpoint,
  type ApiProfile,
  type ApiProfilePurpose,
} from './apiProfiles.js';
import { apiCallLogDir, clearApiCalls, configureApiCallLog, pruneApiCalls, readApiCalls } from './apiCallLog.js';
import { runVideoProvider, type VideoProviderId } from './videoProviders.js';
import { generateAudio } from './audioProviders.js';
import {
  checkChannel,
  downloadVerified,
  normalizeReleases,
  RELEASES_API,
  UPDATE_REPO,
  type ReleaseAsset,
  type ReleaseEntry,
  type UpdateCheck,
} from './updater.js';
import { appendCappedLog, createPerfTrace, PERF_MAX_ENTRIES } from './perf.js';
import { buildCandidates, downloadPackZip, loadPackRegistry, missingPackReason, packDir, packStates, resolveAsset as resolveAssetPath } from './modelPacks.js';
import {
  buildRecipePackage,
  emptyRecipeStore,
  importRecipePackage,
  RECIPE_SCHEMA,
  RECIPE_VERSION,
  validateRecipePackage,
  type RecipeStore,
} from './recipes.js';
import { errorText } from './errors.js';
import os from 'node:os';
import {
  buildShareManifest,
  collectShareRefs,
  planShareFiles,
  remapShareBoard,
  sanitizeShareName,
  validateShareManifest,
} from './share.js';
import { ExportQueue } from './exportJobs.js';
import { buildZip, collectZipFiles } from './zip.js';
import { extractZip } from './unzip.js';
import { configureOrtRuntime, resetOrt } from './ortRuntime.js';
import { TaskProgress, type TaskSnapshot } from './taskProgress.js';
import { uploadHappywanVideo, uploadTosVideo } from './mediaUpload.js';
import { ActionBus, type ActionHost, type Shot, type VideoExportRequest } from './actions.js';
import { HermesRuntime } from './hermes.js';
import { SkillLibrary } from './skills.js';
import { McpSessionManager } from './mcpSession.js';
import { cliStatus, initCliInstaller, installCli, runCli } from './cliInstaller.js';
import { mcpToolTitle } from './mcpToolLabels.js';
import { importXyqMcpBundle } from './xyqMcpImport.js';
import { FileGrants, type AccessMode, type GrantMode } from './fileGrants.js';
import { CaptureService } from './capture.js';
import { DownloadQueue } from './downloads.js';
import { Diagnostics } from './diagnostics.js';
import { CH_BOX3D, CH_CAPTURE, CH_CLI, CH_DATA, CH_DESKTOP, CH_DIAG, CH_DOWNLOAD, CH_EVENT, CH_FILES, CH_IPC, CH_LEARN, CH_LOCAL, CH_MCP, CH_MEDIA, CH_MEDIA_KIT, CH_PRODUCE, CH_VISION } from './bridge/channels.js';
import { runProduction, type RoleAgentRequest } from './production.js';
import { emptyReport, machineCheck, writeQualityFiles } from './quality.js';
import { learnStats, mineCandidates, recall, recallText } from './experience.js';
import {
  copyTree,
  defaultDataRoot,
  listDrives,
  normalizeDir,
  readPointer,
  recommendedTarget,
  resolveDataRoot,
  rewriteRootPaths,
  scanTree,
  validateTarget,
  volumeSpace,
  writePointer,
  ROOT_NAME,
} from './dataRoot.js';
import { register, requireFields } from './bridge/router.js';
import { resolveInRoot, setAccessGuard } from '../safety.js';
import { CANVAS_CATALOG, getVideoModelCapabilities, type VideoGenerationMode } from './presets/canvasCatalog.js';
import { PROMPT_TEMPLATES } from './presets/promptTemplates.js';
import { AssistantStore } from './assistant/store.js';
import { createMemoryStore } from './assistant/memory/index.js';
import { AssistantRuntime } from './assistant/runtime.js';
import { AssistantWindows } from './assistant/windows.js';
import { registerAssistantIpc } from './assistant/ipc.js';
import { pluginStatuses as assistantPluginStates } from './assistant/plugins.js';
import type { AssistantPluginStatus } from './assistant/plugins.js';
import { detectLocalTools, commandAvailable } from './localTools.js';
import { DesktopControl } from './desktopControl.js';
import type { DesktopSelfTestKind } from './desktopControl.js';
import { MCP_CATALOG } from './mcpCatalog.js';
import { createDesktopTools } from '../tools/desktop.js';
import { createComputerTools } from '../tools/computer.js';
import { createFileTools } from '../tools/file.js';
import { createFlowTools } from '../tools/flow.js';
import { AdapterRegistry } from './adapters.js';
import { DesktopPolicy, policyFromSettings } from './desktopPolicy.js';
import { DesktopAudit } from './audit.js';
import { FileRollback } from './rollback.js';
import { desktopKillSwitch } from './killSwitch.js';
import { BOX3D_TOOLS } from '../tools/box3d.js';
import type { AssistantPermission, AssistantSettings } from './assistant/types.js';
import { DesktopPet, DEFAULT_PET_SETTINGS, PET_SIZES, type PetSettings } from './pet.js';
import { Box3dBridge } from './box3dBridge.js';
import { Gen3dService } from './gen3d.js';
import {
  WEB_PROVIDERS,
  effectiveWebProvider,
  maskWebKey,
  readWebSearchConfig,
  saveWebSearchConfig,
} from './webSearch.js';
import { matteVideo } from './matting.js';
import { upscaleVideoAuto } from './videoUpscale.js';
import { VideoSrError } from './videoSuperRes.js';
import { extractSkeleton } from './pose.js';

// 对外品牌已改为「全帧引擎 QuanFrame」：用户数据目录（含 data-dir.json 指针）仍沿用旧名，
// 避免升级后找不到自定义数据目录；测试用 --user-data-dir 隔离时不覆盖，保证验证互不影响。
if (!process.argv.some((arg) => arg.startsWith('--user-data-dir'))) {
  app.setPath('userData', path.join(app.getPath('appData'), 'mCodex'));
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let closePromptOpen = false;
const pending = new Map<string, (answer: string) => void>();
let comfyProc: ReturnType<typeof spawn> | null = null;
/** 进行中的视频生成任务：节点 id → 取消标记（供 video:cancel 使用） */
const videoJobs = new Map<string, { aborted: boolean }>();
/** 当前 ffmpeg 子进程，供导出取消使用 */
let activeFfmpeg: ReturnType<typeof spawn> | null = null;
/** 导出任务状态：供 export-progress / export-cancel 使用 */
const exportJob = {
  running: false,
  cancelled: false,
  startedAt: 0,
  index: 0,
  total: 0,
  percent: 0,
  lastLog: '',
  error: '',
};

function videoProgress(payload: {
  id: string;
  nodeId?: string;
  taskId?: string;
  stage: 'uploading' | 'queued' | 'running' | 'downloading' | 'done';
  percent: number;
  elapsed: number;
  message?: string;
}) {
  win?.webContents.send(CH_IPC.videoProgress, payload);
}

interface MemoryItem {
  id: string;
  text: string;
  updatedAt: string;
}

interface PresetBinding {
  kind: 'provider' | 'comfy' | 'custom';
  ref: string;
  note?: string;
}

interface PresetDefaults {
  imagePresetId: string;
  imageRatio: string;
  imageCount: number;
  videoPresetId: string;
  videoDuration: number;
  audioPresetId: string;
  musicPresetId: string;
  templateId: string;
}

interface CanvasPrefs {
  snap: boolean;
  showGrid: boolean;
  showEdges: boolean;
  autosaveMs: number;
  nodeLimit: number;
  defaultGenMode: 'cloud' | 'local';
  exportDefaults: { ratio: string; fps: number; duration: number; quality: string; format: string };
}

interface Settings {
  packDir: string;
  imageBaseUrl: string;
  imageModel: string;
  imageKey: string;
  imageSize: string;
  ollamaUrl: string;
  ollamaModel: string;
  /** 首页/画布对话选中的模型；空串或 auto 表示跟随接口默认 */
  chatModel: string;
  /** 视觉模型：读图/看视频画面时用；空串表示沿用对话模型（对接同一 baseUrl + Key） */
  visionModel: string;
  chatProvider: 'cloud' | 'ollama';
  comfyUrl: string;
  comfyDir: string;
  language: 'zh-CN';
  theme: 'system' | 'dark' | 'light';
  /** 界面皮肤 id，取值见渲染层 SKINS；未知值回退 gold */
  skin: string;
  floatingLayout: boolean;
  aiSuggestions: boolean;
  removeWatermark: boolean;
  closeBehavior: 'ask' | 'tray' | 'quit';
  openAtLogin: boolean;
  trayEnabled: boolean;
  accountName: string;
  networkMode: 'system' | 'direct' | 'proxy';
  proxyUrl: string;
  memoryEnabled: boolean;
  memories: MemoryItem[];
  hardwareAcceleration: boolean;
  /** 原生桌面能力（截屏/鼠标/键盘/窗口/UIA）总开关，默认开启 */
  nativeEnabled: boolean;
  /** 兼容开关：恢复旧的坐标式 desktop_* 工具（默认关闭，语义工具面优先） */
  legacyDesktopTools?: boolean;
  /** 桌面写操作是否放行白名单外的进程（默认 true；配了白名单后建议置 false） */
  desktopAllowAll?: boolean;
  /** 桌面写操作进程白名单（进程名，大小写不敏感） */
  desktopAllowlist?: string[];
  /** 额外拒绝的进程名 */
  desktopDenyProcesses?: string[];
  /** 是否保护敏感窗口（密码/银行/支付），默认 true */
  desktopProtectSensitive?: boolean;
  /** 急停热键（Electron accelerator 语法），默认 Control+Alt+Shift+Escape */
  desktopHotkey?: string;
  /** 交互模式：background＝后台静默（默认，不抢焦点、不动真实键鼠）；foreground＝允许真实注入 */
  desktopInteractionMode?: 'background' | 'foreground';
  /** 单任务资源配额：动作数 / 时长 / 界面查询次数 */
  desktopBudget?: { maxActions: number; maxWallMs: number; maxUiaCalls: number };
  /** 用户正在输入时，后台任务是否让路 */
  desktopYieldToUser?: boolean;
  /** 宿主空闲多少秒自动退出（0＝常驻） */
  desktopIdleExitSeconds?: number;
  presetBindings: Record<string, PresetBinding>;
  presetDefaults: PresetDefaults;
  canvasPrefs: CanvasPrefs;
  recentVisualPresets: { kind: string; id: string; at: number }[];
  customVisualPresets: { id: string; name: string; affix: string }[];
  /** 各功能槽位的自定义接口配置，持久化在 settings.json */
  apiConfigs: Record<string, ApiEndpointConfig>;
  /**
   * 多模型档案（对话类）：同一台机器可同时保存多个云端模型，按用途（对话/分镜/看图）分工。
   * 旧的 apiConfigs.llm 保留为兼容回退，不删除。
   */
  apiProfiles: ApiProfile[];
  /** 当前选中的档案 id（空串＝按用途自动匹配或回落旧配置） */
  activeProfileId: string;
  /** 桌面精灵配置：显示、尺寸与交互行为（位置 x/y 仍是运行时状态，存 pet.json） */
  pet: PetSettings;
}

/** 数据根目录在启动时解析一次：环境变量 > 用户选择 > 默认；切换目录需重启生效 */
const dataRootInfo = resolveDataRoot();

function dataDir(): string {
  return dataRootInfo.root;
}

/** 指针已指向新目录、但当前进程仍用旧根时返回新路径，否则返回 null */
function pendingDataRoot(): string | null {
  const pointer = readPointer();
  if (!pointer) return null;
  return pointer.toLowerCase() === path.resolve(dataDir()).toLowerCase() ? null : pointer;
}

function settingsFile(): string {
  return path.join(dataDir(), 'settings.json');
}

function defaultSettings(): Settings {
  return {
    // 空串＝交给 resolvePackDir() 自动解析（设置 → AGENT_PACK → resources/pack → 仓库内），
    // 不再写死本机绝对路径：写死会让换机后专家团静默消失
    packDir: '',
    imageBaseUrl: 'https://api.siliconflow.cn/v1',
    imageModel: 'Kwai-Kolors/Kolors',
    imageKey: '',
    imageSize: '1024x1024',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'qwen2.5:7b',
    chatModel: '',
    visionModel: '',
    chatProvider: 'cloud',
    comfyUrl: 'http://127.0.0.1:8188',
    comfyDir: '',
    language: 'zh-CN',
    theme: 'system',
    skin: 'gold',
    floatingLayout: true,
    aiSuggestions: true,
    removeWatermark: true,
    closeBehavior: 'ask',
    openAtLogin: false,
    trayEnabled: true,
    accountName: '本机创作者',
    networkMode: 'system',
    proxyUrl: '',
    memoryEnabled: true,
    memories: [],
    hardwareAcceleration: true,
    nativeEnabled: true,
    // 桌面写操作默认不限进程（保持可用），但敏感窗口保护与系统进程拦截始终生效
    desktopAllowAll: true,
    desktopAllowlist: [],
    desktopDenyProcesses: [],
    desktopProtectSensitive: true,
    desktopHotkey: 'Control+Alt+Shift+Escape',
    // 默认后台静默：AI 在后台用 UIA 语义动作干活，不抢焦点、不碰真实鼠标键盘
    desktopInteractionMode: 'background',
    desktopBudget: { maxActions: 20, maxWallMs: 60000, maxUiaCalls: 120 },
    desktopYieldToUser: true,
    desktopIdleExitSeconds: 30,
    presetBindings: {},
    recentVisualPresets: [],
    customVisualPresets: [],
    presetDefaults: {
      imagePresetId: '',
      imageRatio: '1:1',
      imageCount: 1,
      videoPresetId: '',
      videoDuration: 5,
      audioPresetId: '',
      musicPresetId: '',
      templateId: '',
    },
    canvasPrefs: {
      snap: true,
      showGrid: true,
      showEdges: true,
      autosaveMs: 1500,
      nodeLimit: 30,
      defaultGenMode: 'cloud',
      exportDefaults: { ratio: '16:9', fps: 30, duration: 10, quality: 'high', format: 'mp4' },
    },
    apiConfigs: defaultApiConfigs(),
    apiProfiles: [],
    activeProfileId: '',
    pet: { ...DEFAULT_PET_SETTINGS },
  };
}

const IMAGE_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2'] as const;
const BIND_REFS = ['llm', 'image', 'video', 'tts', 'asr', 'comfy'] as const;

function normalizePresetBindings(raw: unknown): Record<string, PresetBinding> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, PresetBinding> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(key)) continue;
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    const kind = item.kind === 'provider' || item.kind === 'comfy' || item.kind === 'custom' ? item.kind : null;
    if (!kind) continue;
    const ref = typeof item.ref === 'string' ? item.ref.slice(0, 200) : '';
    if (kind === 'provider' && !(BIND_REFS as readonly string[]).includes(ref)) continue;
    if (kind === 'comfy' && (!ref || /[\\/]/.test(ref))) continue;
    out[key] = { kind, ref, note: typeof item.note === 'string' ? item.note.slice(0, 200) : undefined };
  }
  return out;
}

function normalizePresetDefaults(raw: unknown, fallback: PresetDefaults): PresetDefaults {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback };
  const item = raw as Record<string, unknown>;
  const text = (key: keyof PresetDefaults, max = 80) =>
    typeof item[key] === 'string' ? String(item[key]).slice(0, max) : String(fallback[key]);
  return {
    imagePresetId: text('imagePresetId'),
    imageRatio: (IMAGE_RATIOS as readonly string[]).includes(String(item.imageRatio))
      ? String(item.imageRatio)
      : fallback.imageRatio,
    imageCount: item.imageCount === 2 || item.imageCount === 4 ? Number(item.imageCount) : 1,
    videoPresetId: text('videoPresetId'),
    videoDuration: item.videoDuration === 10 ? 10 : 5,
    audioPresetId: text('audioPresetId'),
    musicPresetId: text('musicPresetId'),
    templateId: text('templateId'),
  };
}

function normalizeCanvasPrefs(raw: unknown, fallback: CanvasPrefs): CanvasPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback, exportDefaults: { ...fallback.exportDefaults } };
  const item = raw as Record<string, unknown>;
  const bool = (key: 'snap' | 'showGrid' | 'showEdges') =>
    typeof item[key] === 'boolean' ? Boolean(item[key]) : fallback[key];
  const num = (value: unknown, min: number, max: number, def: number) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return def;
    return Math.min(max, Math.max(min, Math.round(parsed)));
  };
  const exp = (item.exportDefaults && typeof item.exportDefaults === 'object')
    ? item.exportDefaults as Record<string, unknown>
    : {};
  return {
    snap: bool('snap'),
    showGrid: bool('showGrid'),
    showEdges: bool('showEdges'),
    autosaveMs: num(item.autosaveMs, 500, 10000, fallback.autosaveMs),
    nodeLimit: num(item.nodeLimit, 10, 60, fallback.nodeLimit),
    defaultGenMode: item.defaultGenMode === 'local' ? 'local' : 'cloud',
    exportDefaults: {
      ratio: ['16:9', '9:16', '1:1'].includes(String(exp.ratio)) ? String(exp.ratio) : fallback.exportDefaults.ratio,
      fps: [24, 25, 30, 60].includes(Number(exp.fps)) ? Number(exp.fps) : fallback.exportDefaults.fps,
      duration: num(exp.duration, 1, 600, fallback.exportDefaults.duration),
      quality: ['standard', 'high', 'original'].includes(String(exp.quality)) ? String(exp.quality) : fallback.exportDefaults.quality,
      format: ['mp4', 'gif'].includes(String(exp.format)) ? String(exp.format) : fallback.exportDefaults.format,
    },
  };
}

function normalizeMemories(raw: unknown): MemoryItem[] {
  if (!Array.isArray(raw)) return [];
  const memories: MemoryItem[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id || typeof item.text !== 'string' || !item.text.trim()) continue;
    memories.push({
      id: item.id,
      text: item.text.trim(),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    });
  }
  return memories;
}

function normalizeVisualPresetLists(source: Record<string, unknown>, patch: Partial<Settings>): void {
  if (source.recentVisualPresets !== undefined) {
    const list = Array.isArray(source.recentVisualPresets) ? source.recentVisualPresets : [];
    patch.recentVisualPresets = list.slice(0, 30).map((item) => ({
      kind: String((item as { kind?: unknown }).kind || ''),
      id: String((item as { id?: unknown }).id || ''),
      at: Number((item as { at?: unknown }).at) || Date.now(),
    })).filter((item) => item.kind && item.id);
  }
  if (source.customVisualPresets !== undefined) {
    const list = Array.isArray(source.customVisualPresets) ? source.customVisualPresets : [];
    patch.customVisualPresets = list.slice(0, 50).map((item) => {
      const entry = item as { id?: unknown; name?: unknown; affix?: unknown };
      return {
        id: String(entry.id || '').replace(/[^\w\-]/g, '').slice(0, 40),
        name: String(entry.name || '').slice(0, 30),
        affix: String(entry.affix || '').slice(0, 400),
      };
    }).filter((item) => item.id && item.name && item.affix);
  }
}

/** 桌面精灵配置兜底：非法值回落到 base，保证设置页读写永远是 9 个合法字段 */
function normalizePetSettings(raw: unknown, base: PetSettings = DEFAULT_PET_SETTINGS): PetSettings {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const out: PetSettings = { ...base };
  for (const key of ['enabled', 'alwaysOnTop', 'pauseWhenHidden', 'contextMenu'] as const) {
    if (typeof source[key] === 'boolean') out[key] = source[key] as boolean;
  }
  if (PET_SIZES.includes(source.size as never)) out.size = Number(source.size);
  if (source.clickAction === 'greet' || source.clickAction === 'assistant' || source.clickAction === 'none') {
    out.clickAction = source.clickAction;
  }
  if (source.dblclickAction === 'float' || source.dblclickAction === 'main'
    || source.dblclickAction === 'assistant' || source.dblclickAction === 'none') {
    out.dblclickAction = source.dblclickAction;
  }
  if (typeof source.name === 'string' && source.name.trim()) out.name = source.name.trim().slice(0, 24);
  if (typeof source.greeting === 'string' && source.greeting.trim()) out.greeting = source.greeting.trim().slice(0, 60);
  return out;
}

/** 老用户迁移：settings 里还没有 pet 字段时，沿用 pet.json 的显隐与尺寸，其余取默认 */
function migratePetSettings(): Partial<PetSettings> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir(), 'pet.json'), 'utf8')) as Record<string, unknown>;
    const patch: Partial<PetSettings> = {};
    if (typeof raw.enabled === 'boolean') patch.enabled = raw.enabled;
    if (PET_SIZES.includes(raw.size as never)) patch.size = Number(raw.size);
    return patch;
  } catch {
    return {};
  }
}

function normalizeSettingsPatch(next: Partial<Settings>): Partial<Settings> {
  const source = next as Record<string, unknown>;
  const patch: Partial<Settings> = {};
  normalizeVisualPresetLists(source, patch);
  const stringKeys = [
    'packDir', 'imageBaseUrl', 'imageModel', 'imageKey', 'imageSize',
    'ollamaUrl', 'ollamaModel', 'chatModel', 'visionModel', 'comfyUrl', 'comfyDir', 'accountName', 'proxyUrl',
  ] as const;
  for (const key of stringKeys) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`设置字段类型无效：${key}`);
    Object.assign(patch, { [key]: value });
  }
  const booleanKeys = [
    'floatingLayout', 'aiSuggestions', 'removeWatermark', 'openAtLogin', 'trayEnabled',
    'memoryEnabled', 'hardwareAcceleration', 'nativeEnabled',
  ] as const;
  for (const key of booleanKeys) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new Error(`设置字段类型无效：${key}`);
    Object.assign(patch, { [key]: value });
  }
  if (source.chatProvider !== undefined) {
    if (source.chatProvider !== 'cloud' && source.chatProvider !== 'ollama') throw new Error('对话来源无效');
    patch.chatProvider = source.chatProvider;
  }
  if (source.language !== undefined) {
    if (source.language !== 'zh-CN') throw new Error('当前仅支持简体中文');
    patch.language = source.language;
  }
  if (source.theme !== undefined) {
    if (source.theme !== 'system' && source.theme !== 'dark' && source.theme !== 'light') throw new Error('主题设置无效');
    patch.theme = source.theme;
  }
  if (source.skin !== undefined) {
    if (typeof source.skin !== 'string' || !/^[a-z][a-z0-9-]{1,23}$/.test(source.skin)) throw new Error('皮肤设置无效');
    patch.skin = source.skin;
  }
  if (source.closeBehavior !== undefined) {
    if (source.closeBehavior !== 'ask' && source.closeBehavior !== 'tray' && source.closeBehavior !== 'quit') {
      throw new Error('关闭行为设置无效');
    }
    patch.closeBehavior = source.closeBehavior;
  }
  if (source.networkMode !== undefined) {
    if (source.networkMode !== 'system' && source.networkMode !== 'direct' && source.networkMode !== 'proxy') {
      throw new Error('网络模式无效');
    }
    patch.networkMode = source.networkMode;
  }
  if (source.memories !== undefined) {
    if (!Array.isArray(source.memories)) throw new Error('记忆数据无效');
    patch.memories = normalizeMemories(source.memories);
  }
  if (source.apiConfigs !== undefined) patch.apiConfigs = normalizeApiConfigs(source.apiConfigs);
  // 多模型档案：白名单收敛在 apiProfiles 里，这里只做类型闸门；
  // 不做收敛的字段会在下一次读取时被 normalize 丢掉，等于"存了就不见"（历史坑）。
  if (source.apiProfiles !== undefined) {
    if (!Array.isArray(source.apiProfiles)) throw new Error('模型档案数据无效');
    patch.apiProfiles = normalizeApiProfiles(source.apiProfiles);
  }
  if (source.activeProfileId !== undefined) {
    if (typeof source.activeProfileId !== 'string') throw new Error('当前模型档案无效');
    patch.activeProfileId = source.activeProfileId.trim();
  }
  if (source.pet !== undefined) {
    if (!source.pet || typeof source.pet !== 'object' || Array.isArray(source.pet)) throw new Error('桌面精灵设置无效');
    patch.pet = normalizePetSettings(source.pet, defaultSettings().pet);
  }
  if (source.presetBindings !== undefined) patch.presetBindings = normalizePresetBindings(source.presetBindings);
  if (source.presetDefaults !== undefined) {
    patch.presetDefaults = normalizePresetDefaults(source.presetDefaults, defaultSettings().presetDefaults);
  }
  if (source.canvasPrefs !== undefined) {
    patch.canvasPrefs = normalizeCanvasPrefs(source.canvasPrefs, defaultSettings().canvasPrefs);
  }
  return patch;
}

function readSettings(): Settings {
  const fallback = defaultSettings();
  try {
    const json = JSON.parse(fs.readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    const parsed = json && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : {};
    const merged = { ...fallback, ...parsed } as Settings;
    merged.language = 'zh-CN';
    merged.theme = parsed.theme === 'dark' || parsed.theme === 'light' || parsed.theme === 'system'
      ? parsed.theme
      : fallback.theme;
    merged.skin = typeof parsed.skin === 'string' && /^[a-z][a-z0-9-]{1,23}$/.test(parsed.skin)
      ? parsed.skin
      : fallback.skin;
    merged.closeBehavior = parsed.closeBehavior === 'tray' || parsed.closeBehavior === 'quit' || parsed.closeBehavior === 'ask'
      ? parsed.closeBehavior
      : fallback.closeBehavior;
    merged.networkMode = parsed.networkMode === 'direct' || parsed.networkMode === 'proxy' || parsed.networkMode === 'system'
      ? parsed.networkMode
      : fallback.networkMode;
    for (const key of [
      'floatingLayout', 'aiSuggestions', 'removeWatermark', 'openAtLogin', 'trayEnabled',
      'memoryEnabled', 'hardwareAcceleration', 'nativeEnabled',
    ] as const) {
      merged[key] = typeof parsed[key] === 'boolean' ? parsed[key] : fallback[key];
    }
    merged.accountName = typeof parsed.accountName === 'string' ? parsed.accountName : fallback.accountName;
    merged.proxyUrl = typeof parsed.proxyUrl === 'string' ? parsed.proxyUrl : fallback.proxyUrl;
    merged.memories = normalizeMemories(parsed.memories);
    merged.presetBindings = normalizePresetBindings(parsed.presetBindings);
    merged.presetDefaults = normalizePresetDefaults(parsed.presetDefaults, fallback.presetDefaults);
    merged.canvasPrefs = normalizeCanvasPrefs(parsed.canvasPrefs, fallback.canvasPrefs);
    const visualPatch: Partial<Settings> = {};
    normalizeVisualPresetLists(parsed, visualPatch);
    merged.recentVisualPresets = visualPatch.recentVisualPresets || [];
    merged.customVisualPresets = visualPatch.customVisualPresets || [];
    merged.apiConfigs = normalizeApiConfigs(merged.apiConfigs);
    merged.pet = normalizePetSettings(parsed.pet === undefined ? migratePetSettings() : parsed.pet);
    return merged;
  } catch {
    return fallback;
  }
}

function validateNetworkSettings(settings: Settings): void {
  if (settings.networkMode !== 'proxy') return;
  try {
    const url = new URL(settings.proxyUrl.trim());
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) throw new Error();
  } catch {
    throw new Error('代理模式需要合法的 HTTP/HTTPS 代理地址');
  }
}

function writeSettings(next: Partial<Settings>): Settings {
  const patch = normalizeSettingsPatch(next);
  const merged = { ...readSettings(), ...patch };
  fs.mkdirSync(dataDir(), { recursive: true });
  const target = settingsFile();
  const tmp = `${target}.tmp`;
  // 原子写：先写同目录临时文件再 rename。原来是直接覆盖写，
  // 写入过程中崩溃/断电会把 settings.json 截断，用户看到的就是「配置全丢了」。
  try {
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 临时文件清不掉不掩盖原始错误
    }
    throw err;
  }
  return merged;
}

function desktopFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return net.fetch(input instanceof URL ? input.toString() : input, init);
}

/* ── 启动度量（S0）：后续所有性能优化都以这里的数据为准，不靠感觉 ── */
const perf = createPerfTrace(Date.now());
perf.mark('process-start');

function flushPerfReport(): void {
  try {
    const file = path.join(app.getPath('userData'), 'perf.log');
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const block = perf.report().trim();
    // 首帧落盘与 20 秒兜底会各触发一次，内容完全相同时不重复追加
    if (existing.trim().endsWith(block)) return;
    fs.writeFileSync(file, appendCappedLog(existing, block, PERF_MAX_ENTRIES), 'utf8');
  } catch {
    /* 度量落盘失败不该影响启动，静默忽略 */
  }
}

/* 渲染层 UI 偏好（导航折叠、面板宽度、助手开关等）：JSON 落盘，替代 localStorage。
   file:// 源下 localStorage 首次访问在本机实测阻塞 5.6 秒，这批偏好只有几 KB，不值得付这个代价。 */
function rendererPrefsFile(): string {
  return path.join(app.getPath('userData'), 'renderer-prefs.json');
}

function readRendererPrefs(): Record<string, string> {
  try {
    const raw = fs.readFileSync(rendererPrefsFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

ipcMain.on(CH_IPC.prefsLoad, (event) => {
  event.returnValue = readRendererPrefs();
});

ipcMain.on(CH_IPC.prefsSave, (_event, payload: { key?: string; value?: string } = {}) => {
  const key = String(payload?.key || '');
  if (!key) return;
  const next = { ...readRendererPrefs(), [key]: String(payload?.value ?? '') };
  void fs.promises
    .mkdir(path.dirname(rendererPrefsFile()), { recursive: true })
    .then(() => fs.promises.writeFile(rendererPrefsFile(), JSON.stringify(next, null, 2), 'utf8'))
    .catch(() => undefined);
});

/* ── 模板 / 配方（D2）：用户自定义提示词模板与画布生成配方 ──
   先全量校验再落盘；写盘先写临时文件再改名，避免断电/异常留下半个文件。 */
function recipesFile(): string {
  return path.join(app.getPath('userData'), 'recipes.json');
}

function readRecipeStoreFrom(file: string): RecipeStore {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    // 读盘也走同一套校验：手工改坏的文件不至于把整块设置炸掉，坏条目直接丢弃
    return validateRecipePackage({ schema: RECIPE_SCHEMA, version: RECIPE_VERSION, ...JSON.parse(raw) }).store;
  } catch {
    return emptyRecipeStore();
  }
}

function writeRecipeStoreTo(file: string, store: RecipeStore): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(buildRecipePackage(store, new Date().toISOString()), null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

ipcMain.handle(CH_IPC.recipesList, () => {
  const store = readRecipeStoreFrom(recipesFile());
  return { ok: true, promptTemplates: store.promptTemplates, canvasRecipes: store.canvasRecipes };
});

ipcMain.handle(CH_IPC.recipesExport, async () => {
  const store = readRecipeStoreFrom(recipesFile());
  if (!store.promptTemplates.length && !store.canvasRecipes.length) {
    return { ok: false, error: '当前没有自定义模板或配方可导出' };
  }
  const target = await dialog.showSaveDialog({
    title: '导出模板与配方',
    defaultPath: path.join(app.getPath('documents'), `全帧引擎-配方-${new Date().toISOString().slice(0, 10)}.json`),
    filters: [{ name: '配方包', extensions: ['json'] }],
  });
  if (target.canceled || !target.filePath) return { ok: false, error: '已取消导出' };
  try {
    fs.writeFileSync(target.filePath, JSON.stringify(buildRecipePackage(store, new Date().toISOString()), null, 2), 'utf8');
    return { ok: true, path: target.filePath, templates: store.promptTemplates.length, recipes: store.canvasRecipes.length };
  } catch (err) {
    return { ok: false, error: `写入失败：${errorText(err)}` };
  }
});

ipcMain.handle(CH_IPC.recipesImport, async () => {
  const picked = await dialog.showOpenDialog({
    title: '导入模板与配方',
    properties: ['openFile'],
    filters: [{ name: '配方包', extensions: ['json'] }],
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: false, error: '已取消导入' };
  let raw: unknown = null;
  try {
    raw = JSON.parse(fs.readFileSync(picked.filePaths[0], 'utf8'));
  } catch (err) {
    // 解析失败也属于「校验不过」，一个字节都不写
    return { ok: false, error: `文件不是合法 JSON：${errorText(err)}`, issues: [] };
  }
  const file = recipesFile();
  const result = importRecipePackage(
    { read: () => readRecipeStoreFrom(file), write: (store) => writeRecipeStoreTo(file, store) },
    raw,
  );
  return {
    ok: result.ok,
    error: result.error,
    issues: result.issues,
    added: result.added,
    replaced: result.replaced,
    templates: result.store.promptTemplates.length,
    recipes: result.store.canvasRecipes.length,
  };
});

/* ── 分享包（D4）：画布 + 引用素材 + manifest 打成 zip ──
   素材清单里的缺失项如实写进 manifest 并回报，不静默丢；只收项目目录内的文件。 */
ipcMain.handle(CH_IPC.shareExport, async (_event, payload: { id?: string } = {}) => {
  const id = String(payload?.id || '');
  if (!id) return { ok: false, error: '缺少项目 id' };
  const dir = store().dir(id);
  const canvasFile = path.join(dir, 'canvas.json');
  if (!fs.existsSync(canvasFile)) return { ok: false, error: '这个项目还没有画布数据（canvas.json 不存在）' };
  let board: unknown = null;
  try {
    board = JSON.parse(fs.readFileSync(canvasFile, 'utf8'));
  } catch (error) {
    return { ok: false, error: `画布数据不是合法 JSON：${errorText(error)}` };
  }
  const refs = collectShareRefs(board);
  const planned = planShareFiles(refs, {
    projectDir: dir,
    exists: (file) => fs.existsSync(file),
  });
  const meta = store().get(id);
  const projectName = String((meta && meta.name) || id);
  const task = taskProgress.start(`share:${id}`, `导出分享包 · ${projectName}`, {
    phase: '收集素材',
    percent: null,
    detail: `${planned.files.length} 个素材${planned.missing.length ? `，缺 ${planned.missing.length} 个` : ''}`,
  });
  const manifest = buildShareManifest({
    projectId: id,
    projectName,
    exportedAt: new Date().toISOString(),
    files: planned.files,
    missing: planned.missing,
    bytesOf: (file) => {
      try {
        return fs.statSync(file).size;
      } catch {
        return 0;
      }
    },
    counts: {
      nodes: Array.isArray((board as { nodes?: unknown[] }).nodes) ? (board as { nodes: unknown[] }).nodes.length : 0,
      edges: Array.isArray((board as { edges?: unknown[] }).edges) ? (board as { edges: unknown[] }).edges.length : 0,
      groups: Array.isArray((board as { groups?: unknown[] }).groups) ? (board as { groups: unknown[] }).groups.length : 0,
    },
  });
  const target = await dialog.showSaveDialog({
    title: '导出画布分享包',
    defaultPath: path.join(app.getPath('documents'), `${sanitizeShareName(projectName)}-分享包.zip`),
    filters: [{ name: '分享包', extensions: ['zip'] }],
  });
  if (target.canceled || !target.filePath) {
    task.fail('已取消导出');
    return { ok: false, error: '已取消导出' };
  }
  // canvas.json 与 manifest.json 先落临时文件，再和素材一起进 zip（buildZip 只吃磁盘路径）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-share-'));
  try {
    const canvasTmp = path.join(tmpDir, 'canvas.json');
    const manifestTmp = path.join(tmpDir, 'manifest.json');
    fs.writeFileSync(canvasTmp, JSON.stringify(board, null, 2), 'utf8');
    fs.writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2), 'utf8');
    const entries = [
      { name: 'canvas.json', file: canvasTmp },
      { name: 'manifest.json', file: manifestTmp },
      ...planned.files,
    ];
    const buf = buildZip(entries);
    fs.writeFileSync(target.filePath, buf);
    task.done(`${planned.files.length} 个素材，${(buf.length / 1024).toFixed(0)}KB`);
    return {
      ok: true,
      path: target.filePath,
      bytes: buf.length,
      files: planned.files.length,
      missing: planned.missing,
    };
  } catch (error) {
    task.fail(`打包失败：${errorText(error)}`);
    return { ok: false, error: `打包失败：${errorText(error)}` };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

ipcMain.handle(CH_IPC.shareInspect, (_event, payload: { manifest?: unknown } = {}) => {
  const checked = validateShareManifest(payload?.manifest);
  return { ok: checked.ok, issues: checked.issues };
});

/* ── 分享包导入（D4）：解压 → 校验 manifest → 建新项目 → 素材落 assets/ → 改写画布引用 ──
   失败不留半成品：建项目之后的任何异常都回滚该目录；匹配不上的引用保留原值并如实回报。 */
ipcMain.handle(CH_IPC.shareImport, async () => {
  const picked = await dialog.showOpenDialog({
    title: '导入画布分享包',
    filters: [{ name: '分享包', extensions: ['zip'] }],
    properties: ['openFile'],
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: false, error: '已取消导入' };
  const zip = picked.filePaths[0];
  const task = taskProgress.start('share:import', `导入分享包 · ${path.basename(zip)}`, {
    phase: '解压中',
    percent: null,
    detail: zip,
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-share-in-'));
  let createdId = '';
  try {
    try {
      // 统一走 unzip.ts：PATH 上的 GNU tar 读不了 zip
      extractZip(zip, tmp);
    } catch (err) {
      const message = `分享包解压失败：${errorText(err)}（请确认是本站导出的 ZIP 分享包）`;
      task.fail(message);
      return { ok: false, error: message };
    }
    const manifestFile = path.join(tmp, 'manifest.json');
    if (!fs.existsSync(manifestFile)) {
      const message = '分享包里没有 manifest.json，不是本站导出的分享包';
      task.fail(message);
      return { ok: false, error: message };
    }
    let manifestRaw: unknown = null;
    try {
      manifestRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (err) {
      const message = `manifest.json 不是合法 JSON：${errorText(err)}`;
      task.fail(message);
      return { ok: false, error: message };
    }
    const checked = validateShareManifest(manifestRaw);
    if (!checked.ok) {
      const message = `分享包校验不通过：${checked.issues.join('；')}`;
      task.fail(message);
      return { ok: false, error: message };
    }
    const boardFile = path.join(tmp, 'canvas.json');
    if (!fs.existsSync(boardFile)) {
      const message = '分享包里没有 canvas.json，无法还原画布';
      task.fail(message);
      return { ok: false, error: message };
    }
    let board: unknown = null;
    try {
      board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
    } catch (err) {
      const message = `分享包里的 canvas.json 不是合法 JSON：${errorText(err)}`;
      task.fail(message);
      return { ok: false, error: message };
    }
    task.update({ phase: '还原项目', percent: null, detail: path.basename(zip) });
    const files = collectZipFiles(tmp, 'assets');
    const mapped = remapShareBoard(board, files);
    const manifest = manifestRaw as { project?: { name?: string }; missing?: unknown[] };
    const baseName = String((manifest.project && manifest.project.name) || '分享包');
    const meta = store().create(`${baseName}（导入）`);
    createdId = meta.id;
    const targetDir = store().dir(meta.id);
    for (const item of files) {
      // zip 内是 assets/<相对项目目录>：剥掉这层前缀，还原成项目里的原位置
      const dest = path.join(targetDir, item.name.replace(/^assets\//, ''));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(item.file, dest, { force: true });
    }
    fs.writeFileSync(path.join(targetDir, 'canvas.json'), JSON.stringify(mapped.board, null, 2), 'utf8');
    task.done(`${files.length} 个素材，改写 ${mapped.rewritten} 个引用`);
    return {
      ok: true,
      id: meta.id,
      name: meta.name,
      files: files.length,
      rewritten: mapped.rewritten,
      unresolved: mapped.unresolved,
      missing: Array.isArray(manifest.missing) ? manifest.missing : [],
    };
  } catch (err) {
    if (createdId) {
      try {
        store().remove(createdId);
      } catch {
        /* 目录可能还没建全，回滚尽力而为 */
      }
    }
    const message = `导入失败：${errorText(err)}`;
    task.fail(message);
    return { ok: false, error: message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* 能力包：models/asr 已从安装包移出，首次需要时下载安装到 userData/models/<id> */
function modelPackRegistryFile(): string {
  const packaged = path.join(process.resourcesPath || '', 'model-packs.json');
  return fs.existsSync(packaged) ? packaged : path.join(app.getAppPath(), 'assets', 'model-packs.json');
}

ipcMain.handle(CH_IPC.packsList, () => packStates(dataDir(), loadPackRegistry(modelPackRegistryFile())));

/* ── 长任务进度（C5）：所有耗时操作登记到同一个 hub，统一广播给窗口 ──
   percent 允许为 null（例如下载总长未知）——显示"进行中"而不是编一个假百分数。 */
const taskProgress = new TaskProgress({
  keepFinished: 5,
  onChange: (tasks) => broadcastProgress(tasks),
});

function broadcastProgress(tasks: TaskSnapshot[]): void {
  BrowserWindow.getAllWindows().forEach((win) => {
    try {
      if (!win.isDestroyed()) win.webContents.send(CH_IPC.progressUpdate, tasks);
    } catch {
      /* 窗口正在关闭，丢弃这次推送 */
    }
  });
}

ipcMain.handle(CH_IPC.progressList, () => taskProgress.list());

ipcMain.handle(CH_IPC.progressCancel, (_event, payload: { key?: string } = {}) => ({
  ok: taskProgress.cancel(String(payload?.key || '')),
  tasks: taskProgress.list(),
}));

ipcMain.handle(CH_IPC.packsInstall, async (_event, payload: { id?: string } = {}) => {
  const packs = loadPackRegistry(modelPackRegistryFile());
  const pack = packs.find((item) => item.id === String(payload?.id || ''));
  if (!pack) return { ok: false, error: '未找到该能力包登记（assets/model-packs.json）' };
  const zip = path.join(app.getPath('temp'), `qf-${pack.id}-${pack.version}.zip`);
  const task = taskProgress.start(`pack:${pack.id}`, `安装能力包 ${pack.title || pack.id}`, {
    phase: '下载中',
    percent: null,
    detail: pack.file || '',
    cancelable: true,
  });
  try {
    let lastPush = 0;
    const download = await downloadPackZip(pack, zip, fetch, (info) => {
      // 每 250ms 推一次就够：再密只会把 IPC 灌满，进度条也不会更顺
      const now = Date.now();
      if (now - lastPush < 250 && info.received < (info.total || Infinity)) return;
      lastPush = now;
      const mb = (value: number) => (value / 1024 / 1024).toFixed(1);
      task.update({
        phase: '下载中',
        percent: info.total ? (info.received / info.total) * 100 : null,
        detail: info.total ? `${mb(info.received)}MB / ${mb(info.total)}MB` : `已下载 ${mb(info.received)}MB（总长未知）`,
      });
    }, task.signal);
    if (!download.ok) {
      task.fail(download.error || '下载失败');
      // 取消/失败都不留半包：临时 zip 直接清掉，下次重下即可
      try {
        fs.rmSync(zip, { force: true });
      } catch {
        /* 文件可能还没生成 */
      }
      return { ok: false, error: download.error || '下载失败' };
    }
    task.update({ phase: '解压中', percent: null, detail: `已下载 ${(download.bytes / 1024 / 1024).toFixed(1)}MB` });
    const target = packDir(dataDir(), pack.id);
    // 解压统一走系统自带 bsdtar（见 unzip.ts：PATH 上的 GNU tar 读不了 zip）
    extractZip(zip, target);
    // 刚装好的推理运行时必须让解析缓存失效，否则要重启才生效
    if (pack.id === 'ort') resetOrt();
    task.done(`已解压到 ${target}`);
    return { ok: true, bytes: download.bytes, dir: target, states: packStates(dataDir(), packs) };
  } catch (err) {
    const message = `解压失败：${err instanceof Error ? err.message : String(err)}`;
    task.fail(message);
    return { ok: false, error: message };
  }
});

setLlmFetch(desktopFetch);

async function applyNetworkSettings(settings: Settings): Promise<void> {
  validateNetworkSettings(settings);
  if (settings.networkMode === 'system') {
    await session.defaultSession.setProxy({ mode: 'system' });
  } else if (settings.networkMode === 'direct') {
    await session.defaultSession.setProxy({ mode: 'direct' });
  } else {
    await session.defaultSession.setProxy({ mode: 'fixed_servers', proxyRules: settings.proxyUrl.trim() });
  }
}

function store(): ProjectStore {
  return new ProjectStore(path.join(dataDir(), 'projects'));
}

function skillLib(): SkillLibrary {
  const lib = new SkillLibrary(path.join(dataDir(), 'skills'));
  lib.seed();
  return lib;
}

/** 指令总线：全局一份，撤销栈跨调用保留 */
const bus = new ActionBus();
/** Hermes 运行时：自然语言指令解析 + 动作分发 + 事件记录 */
const hermes = new HermesRuntime(bus);
/** 命令安全链：提案与授权落盘到 dataDir()/command-policy，跨会话保留 */
/** 常驻 MCP 会话：服务配置与 stderr 轨迹落盘到 dataDir()/mcp */
const mcpManager = new McpSessionManager(path.join(dataDir(), 'mcp'));
// CLI 安装状态落盘到数据目录，与 MCP 配置同级，便于随应用数据整体迁移
initCliInstaller(dataDir());

/**
 * 资源定位：开发态资源在仓库内，安装包里经 extraResources 放到 resourcesPath。
 * 两条都试，避免打包后路径写死导致桌面能力整体失效。
 */
function resolveAsset(candidates: string[]): string {
  const roots = app.isPackaged ? [process.resourcesPath, app.getAppPath()] : [app.getAppPath(), process.resourcesPath];
  for (const root of roots) {
    for (const rel of candidates) {
      const full = path.join(root, rel);
      if (fs.existsSync(full)) return full;
    }
  }
  return path.join(app.getAppPath(), candidates[candidates.length - 1]);
}

/** 原生桌面能力：脚本随仓库/安装包分发，缺失时自检会直接报出来 */
function createDesktopControl(): DesktopControl {
  const settings = readSettings();
  return new DesktopControl(
    resolveAsset(['desktop-scripts/desktop-control.ps1', 'scripts/desktop/desktop-control.ps1']),
    {
      // 默认自动：宿主存在就优先常驻宿主，缺失或连不上时回落 PowerShell 通道
      mode: (process.env.MCODEX_DESKTOP_BACKEND as 'auto' | 'pipe' | 'powershell' | undefined) ?? 'auto',
      hostPath: resolveAsset(['native/QFrame.DesktopHost.exe', 'resources/native/QFrame.DesktopHost.exe']),
      // 默认后台静默：只走 UIA 语义动作，不抢焦点、不动真实鼠标键盘
      interactionMode: settings.desktopInteractionMode === 'foreground' ? 'foreground' : 'background',
      idleExitSeconds: Number.isFinite(Number(settings.desktopIdleExitSeconds)) ? Number(settings.desktopIdleExitSeconds) : 30,
    },
  );
}
let desktopControl = createDesktopControl();

function nativeEnabled(): boolean {
  return readSettings().nativeEnabled === true && desktopControl.available;
}

/** 桌面审计与文件快照都放在数据根的 assistant 目录下，随数据根迁移 */
const desktopAudit = new DesktopAudit(path.join(dataDir(), 'assistant', 'desktop-audit.jsonl'));
const fileRollback = new FileRollback(path.join(dataDir(), 'assistant', 'backups'));
/** 应用适配器：仓库 adapters/ 下按 JSON 声明，打包后随 extraResources 一起分发 */
const adapterRegistry = new AdapterRegistry(resolveAsset(['adapters']));
try {
  adapterRegistry.load();
} catch {
  // 目录缺失不影响其它桌面能力，list 时会显示加载告警
}

const DEFAULT_DESKTOP_HOTKEY = 'Control+Alt+Shift+Escape';
let registeredDesktopHotkey = '';

/** 桌面权限与急停的当前状态：设置页展示用，避免前端各自猜默认值 */
function desktopSafetyState(): Record<string, unknown> {
  const settings = readSettings();
  return {
    allowAll: settings.desktopAllowAll !== false,
    allowlist: Array.isArray(settings.desktopAllowlist) ? settings.desktopAllowlist : [],
    denyProcesses: Array.isArray(settings.desktopDenyProcesses) ? settings.desktopDenyProcesses : [],
    protectSensitive: settings.desktopProtectSensitive !== false,
    hotkey: settings.desktopHotkey || DEFAULT_DESKTOP_HOTKEY,
    hotkeyRegistered: registeredDesktopHotkey === (settings.desktopHotkey || DEFAULT_DESKTOP_HOTKEY),
    killSwitch: desktopKillSwitch.detail,
    audit: desktopAudit.stats(),
    backend: desktopControl.backendName,
    interactionMode: desktopControl.interactionMode,
    budget: {
      maxActions: Number(settings.desktopBudget?.maxActions ?? 20),
      maxWallMs: Number(settings.desktopBudget?.maxWallMs ?? 60000),
      maxUiaCalls: Number(settings.desktopBudget?.maxUiaCalls ?? 120),
    },
    yieldToUser: settings.desktopYieldToUser !== false,
    idleExitSeconds: Number(settings.desktopIdleExitSeconds ?? 30),
  };
}

/** 重新注册急停热键：设置变更后可即时生效，不需要重启 */
function applyDesktopHotkey(): { ok: boolean; hotkey: string; error?: string } {
  const hotkey = (readSettings().desktopHotkey || DEFAULT_DESKTOP_HOTKEY).trim();
  if (registeredDesktopHotkey) {
    try {
      globalShortcut.unregister(registeredDesktopHotkey);
    } catch {
      /* 旧热键注销失败不影响新注册 */
    }
    registeredDesktopHotkey = '';
  }
  let ok = false;
  try {
    ok = globalShortcut.register(hotkey, () => {
      desktopKillSwitch.trip(`用户按下急停热键 ${hotkey}`);
      desktopAudit.record({ action: 'killswitch.trip', ok: true, note: '全局热键' });
      new Notification({ title: '全帧引擎：桌面操作已急停', body: '后续写操作被拒绝。确认安全后可在设置页或让助手调用 reset_killswitch 恢复。' }).show();
    });
  } catch (err) {
    return { ok: false, hotkey, error: err instanceof Error ? err.message : String(err) };
  }
  if (ok) registeredDesktopHotkey = hotkey;
  else console.warn(`[desktop] 急停热键注册失败（可能被其它程序占用）：${hotkey}`);
  return ok ? { ok, hotkey } : { ok, hotkey, error: '注册失败，可能被其它程序占用' };
}

function nativeTools(): AgentTool[] {
  // 3D-BOX 与桌面能力同开关：都是「助手能直接操作本机」的能力面
  if (!nativeEnabled()) return [];
  // 默认下线旧的 desktop_*（坐标式），避免和语义工具面同时出现在模型面前；
  // legacyDesktopTools 开关用于快速回到旧行为
  const policy = new DesktopPolicy(policyFromSettings(readSettings() as unknown as Record<string, unknown>));
  const settings = readSettings();
  const shared = {
    audit: desktopAudit,
    killSwitch: desktopKillSwitch,
    mode: desktopControl.interactionMode,
    budget: settings.desktopBudget,
  };
  const tools = createComputerTools(desktopControl, policy, {
    ...shared,
    yieldOptions: { enabled: settings.desktopYieldToUser !== false },
  });
  const flow = createFlowTools(desktopControl, adapterRegistry, { policy, ...shared });
  const legacy = readSettings().legacyDesktopTools === true ? createDesktopTools(desktopControl) : [];
  return [...tools, ...flow, ...createFileTools(fileRollback, desktopAudit), ...legacy, ...BOX3D_TOOLS];
}

/** 设置页与 info() 用的能力清单：只报脚本是否存在 + 总开关，具体可用性靠自检 */
function desktopCapabilities(): Record<string, unknown> {
  const enabled = readSettings().nativeEnabled === true;
  const available = desktopControl.available;
  const ready = enabled && available;
  return {
    enabled,
    available,
    backend: desktopControl.backendName,
    lastMs: desktopControl.stats().lastMs,
    items: [
      { kind: 'screen', name: '截屏', detail: '全屏或指定区域截图', ready },
      { kind: 'input', name: '鼠标', detail: '移动 / 点击 / 拖拽 / 滚轮', ready },
      { kind: 'keyboard', name: '键盘', detail: '输入文本 / 组合键', ready },
      { kind: 'window', name: '窗口', detail: '列出 / 聚焦 / 关闭', ready },
      { kind: 'uia', name: 'UI 自动化', detail: '控件树 / 查找 / 点击 / 读写', ready },
      { kind: 'clipboard', name: '剪贴板', detail: '读 / 写', ready },
    ],
  };
}
/** 目录授权：工作区之外的读写必须先授权，配置落盘到 dataDir()/file-grants */
const fileGrants = new FileGrants(path.join(dataDir(), 'file-grants'));
setAccessGuard((abs, need) => fileGrants.assert(abs, need));
/** 录屏：分片临时文件与成品分别落 capture-temp / projects/<id>/assets */
const captureService = new CaptureService(dataDir());
/** 下载队列：分片与成品落 dataDir()/downloads */
const downloadQueue = new DownloadQueue(dataDir());
/** 本地诊断：轨迹与报告只写 dataDir()/diagnostics，不外发 */
const diagnostics = new Diagnostics(dataDir());
/** 参照画布对等助手：会话与运行状态均在当前数据目录内，窗口能力复用同一 preload。 */
const assistantStore = new AssistantStore(dataDir());
/** 三层记忆：与助手数据同根，落在 dataDir()/memory（facts.jsonl + tasks.json） */
const assistantMemory = createMemoryStore(dataDir());
/**
 * 异步通知出口：导出完成/失败、素材导入完成、Agent 主动提醒都从这里出。
 * 两条路各走各的——系统通知失败只静默降级，不影响事件推给渲染层。
 */
const notifier = createNotifier({
  send: (channel, payload) => assistantBroadcast(channel, payload),
  systemNotify: ({ title, body }) => {
    if (!Notification.isSupported()) return false;
    new Notification({ title, body }).show();
    return true;
  },
  systemEnabled: () => assistantStore.getSettings().notifications.system !== false,
  keep: 50,
});
const assistantWindows = new AssistantWindows(
  path.join(__dirname, 'preload.cjs'),
  path.join(app.getAppPath(), 'src/desktop/renderer/studio.html'),
  appIconPath(),
);
let assistantPowerBlocker: number | null = null;
/** 桌面精灵 → 助手对话入口：打开主窗口并预填问候语，只填不发，避免误触消耗额度 */
function openPetAssistant(prompt?: string): void {
  restoreWindow();
  send('mcodex:assistant:prefill', { text: prompt?.trim() || '' });
}

/** 桌面精灵 → 设置中心的「桌面精灵」分区 */
function openPetSettings(): void {
  restoreWindow();
  send('mcodex:settings:open', 'pet');
}

/** 桌面精灵 → 独立小助手窗口：不打断主界面，问候语作为草稿预填（不自动发送） */
function openPetAssistantWindow(prompt?: string): void {
  assistantWindows.float(null, assistantStore.getSettings().activeSessionId || '', prompt?.trim() || '');
}

/** 桌面精灵：透明置顶小窗，位置状态存 dataDir()/pet.json，配置在 settings.json 的 pet 字段 */
const desktopPet = new DesktopPet(path.join(dataDir(), 'pet.json'), {
  openMain: () => restoreWindow(),
  openAssistant: (prompt) => openPetAssistant(prompt),
  openAssistantWindow: (prompt) => openPetAssistantWindow(prompt),
  openSettings: () => openPetSettings(),
  getConfig: () => readSettings().pet,
  updateConfig: (patch) => {
    writeSettings({ pet: normalizePetSettings({ ...readSettings().pet, ...patch }) });
  },
});

function applyAssistantPermission(permission: AssistantPermission): void {
  fileGrants.setAccessMode(permission === 'full' ? 'all' : 'granted');
}

function applyAssistantSettings(settings: AssistantSettings): void {
  applyAssistantPermission(settings.permission);
  if (settings.keepAwake && assistantPowerBlocker === null) {
    assistantPowerBlocker = powerSaveBlocker.start('prevent-display-sleep');
  } else if (!settings.keepAwake && assistantPowerBlocker !== null) {
    powerSaveBlocker.stop(assistantPowerBlocker);
    assistantPowerBlocker = null;
  }
}

function assistantBroadcast(channel: string, payload: unknown): void {
  for (const target of BrowserWindow.getAllWindows()) {
    if (!target.isDestroyed()) target.webContents.send(channel, payload);
  }
}

function assistantPlugins(): AssistantPluginStatus[] {
  const settings = readSettings();
  return assistantPluginStates({
    integrations: readIntegrations(),
    mcpServers: mcpManager.listStates(),
    comfyUrl: settings.comfyUrl,
    nativeReady: nativeEnabled(),
  });
}

/**
 * 3D-BOX 请求桥：主进程只负责推 op、等回传、超时与模型落盘。
 * 场景状态与自动打开都在渲染层，避免主进程维护一份会失真的窗口状态。
 */
const box3dBridge = new Box3dBridge({
  send: (channel, payload) => {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
    win.webContents.send(channel, payload);
    return true;
  },
  userModelDir: () => path.join(dataDir(), 'models'),
  dataDir: () => dataDir(),
  packDir: () => {
    // 解析顺序：已安装能力包 → 打包内置（仅 Full 版）→ 开发目录。
    // models 与 asr 已从安装包移出（见 assets/model-packs.json），到处都找不到时
    // 返回开发目录让调用方按"缺失"处理，由 UI 提示去装包，而不是用空路径假装成功。
    return (
      resolveAssetPath(
        buildCandidates({
          dataDir: dataDir(),
          packId: 'models',
          entry: '.',
          resourcesPath: process.resourcesPath || '',
          appPath: app.getAppPath(),
          legacySubdir: 'models',
        }),
      ) || path.join(app.getAppPath(), 'assets', 'models')
    );
  },
});
box3dBridge.install();

/**
 * 云 / 本地 3D 生成：任务态与密钥都在主进程，生成完成后经 box3d 桥把 GLB 加进场景。
 * 配置存 dataDir()/gen3d.json，与 settings.json 分开，避免密钥散落在设置文件里。
 */
const gen3d = new Gen3dService({
  modelDir: () => path.join(dataDir(), 'models'),
  addToScene: async (fileName) => box3dBridge.request('model.add', { id: `user:${fileName}` }, 30000),
});
register(CH_BOX3D.gen3d, (_event, payload: { op?: string; params?: Record<string, unknown> }) =>
  gen3d.handle(String(payload?.op || ''), payload?.params || {}));

/** 助手工具侧的 3D 调用：gen3d 走主进程任务，其余走渲染层；回传里的 dataUrl 一律省略 */
async function box3dCall(op: string, params: Record<string, unknown>): Promise<string> {
  if (op.startsWith('gen3d.')) return gen3d.text(op, params);
  const result = await box3dBridge.request(op, params);
  return JSON.stringify(
    result,
    (key, value) => (key === 'dataUrl' && typeof value === 'string'
      ? `（PNG ${value.length} 字符已省略；需要图片请用画布上的「截图到节点」）`
      : value),
    2,
  );
}

const assistantRuntime = new AssistantRuntime({
  store: assistantStore,
  memory: assistantMemory,
  bus,
  hermes,
  projectsRoot: path.join(dataDir(), 'projects'),
  config: chatConfig,
  pack: currentPack,
  skills: skillLib,
  mcpTools: mcpAgentTools,
  nativeTools,
  actionHost,
  box3d: box3dCall,
  vision: visionCall,
  mediaKit: mediaKitCall,
  editKit: editKitCall,
  notify: notifyCall,
  web: () => readWebSearchConfig(dataDir()),
  applyPermission: applyAssistantPermission,
  integrations: readIntegrations,
  mcpServers: () => mcpManager.listStates(),
  pluginStatuses: assistantPlugins,
  runIntegration: executeIntegration,
  ask: (question: string, context) => new Promise<string>((resolve) => {
    const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    pending.set(id, resolve);
    assistantBroadcast(CH_EVENT.assistantAsk, { id, question, ...(context || {}) });
  }),
  onRun: (payload) => assistantBroadcast(CH_EVENT.assistantRun, payload),
  onChanged: (payload) => assistantBroadcast(CH_EVENT.assistantChanged, payload),
  onTrace: (record) => diagnostics.appendAgentTrace({ kind: 'turn', ...record }),
  onNotice: (settings, text) => {
    if (settings.notifications.system && Notification.isSupported()) new Notification({ title: '全帧引擎 AI 助手', body: text }).show();
    assistantBroadcast(CH_EVENT.assistantRun, { type: 'assistant.notice', text, sound: settings.notifications.sound });
  },
});

registerAssistantIpc({
  store: assistantStore,
  runtime: assistantRuntime,
  windows: assistantWindows,
  projectsRoot: path.join(dataDir(), 'projects'),
  models: assistantModels,
  plugins: assistantPlugins,
  applyPermission: applyAssistantPermission,
  applySettings: applyAssistantSettings,
  authorizeUpload: (dir) => fileGrants.grant({ path: dir, mode: 'ro' }),
  onChanged: (payload) => assistantBroadcast(CH_EVENT.assistantChanged, payload),
  answer: (id, value) => {
    const resolve = pending.get(id);
    if (!resolve) return false;
    pending.delete(id);
    resolve(value);
    return true;
  },
});

/** 包目录解析结果的来源，用于把「为什么没挂上」如实告诉用户 */
type PackDirSource = 'settings' | 'env' | 'resources' | 'repo' | 'sibling' | 'none';

interface PackDirHit {
  dir: string;
  source: PackDirSource;
}

/**
 * 专家包目录解析链（优先级从高到低）：
 *   1. settings.packDir                    用户手动指定
 *   2. AGENT_PACK                          开发 / CI 注入
 *   3. resources/pack                      随安装包分发（electron-builder extraResources）
 *   4. <app>/pack                          仓库内自带
 *   5. <app>/../quanzhenpai-studio         同机开发时与专家包仓库同级
 * 判据是「目录内存在 .codebuddy-plugin/plugin.json」，目录存在不算数——
 * 否则会挂上一个空壳目录，表现为"有包但零角色"。
 */
function resolvePackDir(): PackDirHit {
  const candidates: Array<{ dir: string; source: PackDirSource }> = [
    { dir: readSettings().packDir, source: 'settings' },
    { dir: process.env.AGENT_PACK ?? '', source: 'env' },
    { dir: process.resourcesPath ? path.join(process.resourcesPath, 'pack') : '', source: 'resources' },
    { dir: path.join(app.getAppPath(), 'pack'), source: 'repo' },
    { dir: path.join(app.getAppPath(), '..', 'quanzhenpai-studio'), source: 'sibling' },
  ];
  for (const item of candidates) {
    const dir = (item.dir || '').trim();
    if (!dir) continue;
    if (!fs.existsSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'))) continue;
    return { dir: path.resolve(dir), source: item.source };
  }
  return { dir: '', source: 'none' };
}

/** 解析出的包目录；空串表示没找到，调用方必须显式告知用户，不允许静默降级 */
function packDirResolved(): string {
  return resolvePackDir().dir;
}

function currentPack(): Pack | null {
  const dir = packDirResolved();
  return dir ? loadPack(dir) : null;
}

/** 把一条模型档案套到运行配置上：地址统一走 resolveChatEndpoint，避免各处再拼一次路径 */
function applyProfile(cfg: ReturnType<typeof loadConfig>, profile: ApiProfile): void {
  cfg.baseUrl = profile.baseUrl;
  cfg.apiKey = profile.apiKey || cfg.apiKey;
  cfg.model = profile.model || cfg.model;
  cfg.chatEndpoint = resolveChatEndpoint(profile);
  cfg.compat = profile.compat;
  cfg.profileId = profile.id;
  cfg.profileName = profile.name;
  cfg.profileProvider = profile.provider;
}

/** 本轮用途该用哪条档案：先按用途命中，再退到「当前选中」，都没有返回 null */
function profileFor(purpose: ApiProfilePurpose): ApiProfile | null {
  const settings = readSettings();
  const profiles = settings.apiProfiles ?? [];
  const byPurpose = pickProfileFor(profiles, purpose);
  if (byPurpose) return byPurpose;
  const id = (settings.activeProfileId || '').trim();
  if (!id) return null;
  return profiles.find((item) => item.id === id && item.enabled) ?? null;
}

/** 对话配置：多模型档案 > 旧自定义 llm 槽位 > Ollama > 环境/默认 */
function chatConfig(workspace: string, purpose: ApiProfilePurpose = 'chat'): ReturnType<typeof loadConfig> {
  const cfg = loadConfig({ workspace });
  const settings = readSettings();
  if (settings.chatProvider === 'ollama') {
    cfg.baseUrl = (settings.ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '') + '/v1';
    cfg.apiKey = 'ollama';
    cfg.model = settings.ollamaModel || 'qwen2.5:7b';
  }
  // ① 多模型档案（对话/分镜/看图可各绑一条）
  const profile = profileFor(purpose);
  if (profile) {
    applyProfile(cfg, profile);
  } else {
    // ② 旧的自定义大语言模型接口（兼容历史配置，不删除）
    const llm = settings.apiConfigs ? settings.apiConfigs.llm : undefined;
    if (llm && llm.enabled && llm.baseUrl.trim()) {
      const endpoint = splitEndpoint({ baseUrl: llm.baseUrl, path: llm.path });
      cfg.baseUrl = endpoint.baseUrl;
      cfg.apiKey = llm.apiKey || cfg.apiKey;
      cfg.model = llm.model || cfg.model;
      cfg.chatEndpoint = resolveChatEndpoint(endpoint);
    }
  }
  cfg.purpose = purpose;
  // 首页/画布的模型选择：空串或 auto 表示沿用上面的接口默认模型；
  // 历史值可能是模型名，也可能被新界面写成档案 id，两种都认。
  const picked = (settings.chatModel || '').trim();
  if (picked && picked !== 'auto') {
    const byId = (settings.apiProfiles ?? []).find((item) => item.id === picked && item.enabled);
    if (byId) applyProfile(cfg, byId);
    else cfg.model = picked;
  }
  return cfg;
}

/**
 * 一次性迁移：旧的「自定义大语言模型接口」升级成第一条模型档案。
 *
 * 只搬不改：apiConfigs.llm 原值保留（删掉会让用户失去回滚手段），
 * 迁移后新链路优先用档案，档案被删光时自动回落旧配置。
 */
function migrateApiProfiles(): void {
  const settings = readSettings();
  if ((settings.apiProfiles ?? []).length) return;
  const llm = settings.apiConfigs ? settings.apiConfigs.llm : undefined;
  if (!llm || !llm.enabled || !String(llm.baseUrl || '').trim()) return;
  const endpoint = splitEndpoint({ baseUrl: llm.baseUrl, path: llm.path });
  const profile = blankProfile({
    name: `${llm.label || '自定义对话模型'}${llm.model ? ` · ${llm.model}` : ''}`,
    provider: 'openai-compatible',
    baseUrl: endpoint.baseUrl,
    path: endpoint.path,
    model: llm.model,
    apiKey: llm.apiKey,
    headers: llm.headers,
    extra: llm.extra,
    compat: 'openai',
    purposes: ['chat'],
    enabled: true,
  });
  writeSettings({ apiProfiles: [profile], activeProfileId: profile.id });
  console.log(`[api-profiles] 已把旧自定义对话接口迁移为模型档案：${profile.name}`);
}

async function assistantModels() {
  const cfg = chatConfig(path.join(dataDir(), 'projects'));
  const current = { id: cfg.model, name: cfg.model, provider: cfg.baseUrl.includes('11434') ? 'ollama' : 'openai-compatible' };
  const automatic = { id: 'auto', name: '自动智能匹配', description: '使用当前已配置模型' };
  if (!cfg.baseUrl) return { ok: true, offline: true, models: [automatic, current] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await desktopFetch(`${cfg.baseUrl.replace(/\/+$/, '')}/models`, {
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json() as { data?: Array<{ id?: string }>; models?: Array<{ name?: string }> };
    const remote = (json.data || json.models || []).map((item) => {
      const id = 'id' in item ? item.id : 'name' in item ? item.name : undefined;
      return id ? { id, name: id, provider: 'openai-compatible' } : null;
    }).filter((item): item is { id: string; name: string; provider: string } => Boolean(item));
    const models = [automatic, ...remote];
    if (!models.some((item) => item.id === cfg.model)) models.push(current);
    return { ok: true, offline: false, models };
  } catch (error) {
    return { ok: true, offline: true, error: (error as Error).message, models: [automatic, current] };
  } finally {
    clearTimeout(timer);
  }
}

function send(channel: string, payload: unknown): void {
  win?.webContents.send(channel, payload);
}

function hasTray(): boolean {
  return Boolean(tray && !tray.isDestroyed());
}

function restoreWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  const target = win;
  if (target.isMinimized()) target.restore();
  if (!target.isVisible()) target.show();
  target.setSkipTaskbar(false);
  // Windows 上从托盘恢复时 show() 未必抢到前台，先置顶再取消可稳定前置
  target.setAlwaysOnTop(true);
  target.focus();
  target.setAlwaysOnTop(false);
  app.focus({ steal: true });
}

function trayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: '显示全帧引擎', click: () => restoreWindow() },
    {
      label: desktopPet.isVisible() ? '隐藏桌面精灵' : '显示桌面精灵',
      click: () => desktopPet.setEnabled(!desktopPet.isVisible()),
    },
    { label: '桌面精灵设置…', click: () => openPetSettings() },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } },
  ]);
}

/** 按存在性选择图标：原生 Tray 传入不存在的路径会阻塞主线程，必须先校验。 */
function appIconPath(): string | null {
  const candidates = [
    path.join(process.resourcesPath || '', 'icon.ico'),
    path.join(app.getAppPath(), 'build', 'icon.ico'),
    path.join(__dirname, '..', 'build', 'icon.ico'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function ensureTray(): void {
  if (hasTray()) return;
  const icon = appIconPath();
  // 图标缺失时放弃托盘，绝不能因此卡住启动
  if (!icon) return;
  const created = new Tray(icon);
  created.setToolTip('全帧引擎 QuanFrame');
  // 不调用 setContextMenu：Windows 上托盘菜单会吞掉左键单击，导致单击无法恢复窗口
  created.on('click', () => restoreWindow());
  created.on('double-click', () => restoreWindow());
  created.on('right-click', () => created.popUpContextMenu(trayMenu()));
  tray = created;
}

function removeTray(): void {
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

async function applyMainProcessSettings(settings: Settings): Promise<void> {
  nativeTheme.themeSource = settings.theme;
  app.setLoginItemSettings({ openAtLogin: settings.openAtLogin });
  desktopPet.applySettings(settings.pet);
  if (settings.trayEnabled || settings.closeBehavior === 'tray') {
    ensureTray();
  } else {
    if (win && !win.isDestroyed() && !win.isVisible()) win.show();
    removeTray();
  }
  await applyNetworkSettings(settings);
}

function createWindow(): void {
  if (win && !win.isDestroyed()) {
    restoreWindow();
    return;
  }
  const windowIcon = appIconPath();
  // 舞台页（--stage-home）是全屏展示页，没有自绘标题栏，必须保留系统标题栏，否则无法关闭窗口
  const useStageHome = process.argv.includes('--stage-home');
  const next = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1000,
    minHeight: 620,
    backgroundColor: '#121212',
    title: '全帧引擎',
    ...(windowIcon ? { icon: windowIcon } : {}),
    // 主界面用无边框 + 自绘玻璃标题栏；hidden 会移除系统标题栏但保留窗口边框、阴影与 resize 热区
    ...(useStageHome ? {} : { titleBarStyle: 'hidden' as const }),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win = next;
  perf.mark('window-created');
  next.webContents.on('did-finish-load', () => {
    perf.mark('window-loaded');
    // 兜底：即使渲染层没上报画布首帧（例如没进画布页），20 秒后也把度量落盘
    setTimeout(flushPerfReport, 20000);
  });
  next.loadFile(path.join(app.getAppPath(), 'src/desktop/renderer', useStageHome ? 'stage-home.html' : 'studio.html'));
  // 最大化状态要推给渲染进程，否则自绘标题栏的按钮图标与还原态会不同步
  const pushMaximized = () => {
    if (next.isDestroyed()) return;
    next.webContents.send('window:maximized-changed', next.isMaximized());
  };
  next.on('maximize', pushMaximized);
  next.on('unmaximize', pushMaximized);
  next.on('close', (event) => {
    if (isQuitting) return;
    const settings = readSettings();
    event.preventDefault();
    if (settings.closeBehavior === 'quit') {
      isQuitting = true;
      app.quit();
      return;
    }
    if (settings.closeBehavior === 'tray') {
      try {
        ensureTray();
        next.hide();
      } catch (err) {
        dialog.showErrorBox('无法最小化到托盘', (err as Error).message);
      }
      return;
    }
    if (closePromptOpen) return;
    closePromptOpen = true;
    void dialog.showMessageBox(next, {
      type: 'question',
      title: '关闭全帧引擎',
      message: '要最小化到系统托盘，还是退出应用？',
      buttons: ['最小化到托盘', '退出', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    }).then(({ response }) => {
      if (response === 0) {
        ensureTray();
        if (!next.isDestroyed()) next.hide();
      } else if (response === 1) {
        isQuitting = true;
        app.quit();
      }
    }).catch((err) => {
      dialog.showErrorBox('关闭窗口失败', (err as Error).message);
    }).finally(() => {
      closePromptOpen = false;
    });
  });
  next.on('closed', () => {
    if (win === next) win = null;
  });
}

ipcMain.handle(CH_IPC.studioInfo, () => {
  const cfg = chatConfig(dataDir());
  const cloud = loadConfig({});
  const settings = readSettings();
  let openAtLoginActual = settings.openAtLogin;
  try {
    openAtLoginActual = app.getLoginItemSettings().openAtLogin;
  } catch {
    // 某些系统不允许读取登录项时仍返回已保存的原值
  }
  // 专家包只解析一次：currentPack() 每次都要读盘，而这里还要一并带回来源与失败原因
  const packHit = resolvePackDir();
  const pack = packHit.dir ? loadPack(packHit.dir) : null;
  return {
    version: app.getVersion(),
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    hasKey: Boolean(cfg.apiKey),
    chatProvider: settings.chatProvider,
    ollamaModel: settings.ollamaModel,
    visionModel: settings.visionModel,
    dataDir: dataDir(),
    projectRoot: path.join(dataDir(), 'projects'),
    dataRootDefault: defaultDataRoot(),
    dataRootSource: dataRootInfo.source,
    dataRootPending: pendingDataRoot(),
    packDir: packHit.dir,
    // 来源与失败原因一起下发，UI 才能说清「没挂上」是哪种情况
    packSource: packHit.source,
    packError: packHit.source === 'none'
      ? '未找到专家包：请在设置里指定目录，或把包放到应用 resources/pack'
      : '',
    imageBaseUrl: settings.imageBaseUrl,
    imageModel: settings.imageModel,
    ollamaUrl: settings.ollamaUrl,
    comfyUrl: settings.comfyUrl,
    comfyDir: settings.comfyDir,
    hasImageKey: Boolean(settings.imageKey || cloud.apiKey),
    packName: pack?.displayName ?? '',
    packRoles: pack?.roles.length ?? 0,
    language: settings.language,
    theme: settings.theme,
    skin: settings.skin,
    floatingLayout: settings.floatingLayout,
    aiSuggestions: settings.aiSuggestions,
    removeWatermark: settings.removeWatermark,
    closeBehavior: settings.closeBehavior,
    openAtLogin: settings.openAtLogin,
    openAtLoginActual,
    trayEnabled: settings.trayEnabled,
    trayActive: hasTray(),
    accountName: settings.accountName,
    networkMode: settings.networkMode,
    proxyUrl: settings.proxyUrl,
    memoryEnabled: settings.memoryEnabled,
    memories: settings.memories,
    hardwareAcceleration: settings.hardwareAcceleration,
    presetBindings: settings.presetBindings,
    recentVisualPresets: settings.recentVisualPresets,
    customVisualPresets: settings.customVisualPresets,
    presetDefaults: settings.presetDefaults,
    canvasPrefs: settings.canvasPrefs,
    pet: settings.pet,
    // 常驻插件清单及其状态，主窗口「扩展接入」直接渲染
    assistantPlugins: assistantPlugins(),
    desktopCapabilities: desktopCapabilities(),
  };
});

ipcMain.handle(CH_IPC.studioProjects, () => store().list());

ipcMain.handle(CH_IPC.studioProjectCreate, (_event, payload: { name: string }) => {
  const meta = store().create(payload.name);
  return meta;
});

ipcMain.handle(CH_IPC.studioProjectGet, (_event, payload: { id: string }) => {
  const s = store();
  return { meta: s.get(payload.id), assets: s.assets(payload.id), dir: s.dir(payload.id) };
});

ipcMain.handle(CH_IPC.studioProjectUpdate, (_event, payload: { id: string; patch: Record<string, string> }) => {
  return store().update(payload.id, payload.patch);
});

ipcMain.handle(CH_IPC.studioProjectDelete, (_event, payload: { id: string }) => {
  return store().remove(payload.id);
});

ipcMain.handle(CH_IPC.studioProjectDuplicate, (_event, payload: { id: string }) => {
  return store().duplicate(payload.id);
});

/* zip 写入与目录收集已迁到 ./zip.ts（D4 会话分享也要用同一份实现） */

/** 导出项目到「项目上级目录」（projects/），返回落盘路径 */
/* ── 导出队列（D3）：成片 / 抽帧 / 分享包三类共用一个串行队列 ──
   串行是为了不让两个 ffmpeg 抢 CPU；失败自动重试 1 次，"已取消"这类明确拒绝重跑。 */
const exportJobs = new ExportQueue({ maxAttempts: 2, keep: 30 });

function sendExportLog(event: Electron.IpcMainInvokeEvent | null, line: string): void {
  try {
    if (event && event.sender && !event.sender.isDestroyed()) event.sender.send(CH_IPC.exportLog, line);
  } catch {
    /* 窗口已关，日志丢弃即可 */
  }
}

async function runExportJob(
  event: Electron.IpcMainInvokeEvent | null,
  kind: 'video' | 'frame' | 'share',
  title: string,
  task: () => Promise<{ ok: boolean; path?: string; error?: string }> | { ok: boolean; path?: string; error?: string },
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const ahead = exportJobs.queuedCount();
  sendExportLog(event, `[导出队列] ${title} 已入队${ahead ? `（前面还有 ${ahead} 项）` : ''}`);
  const result = await exportJobs.run(kind, title, async () => {
    const out = await task();
    // 取消不是失败：标记成不可重试，避免又跑一遍同样的工作
    if (out && out.ok === false && /已取消/.test(String(out.error || ''))) return { ...out, retryable: false };
    return out;
  });
  const job = exportJobs.list().at(-1);
  const tried = job && job.kind === kind ? job.attempts : 1;
  sendExportLog(
    event,
    result.ok
      ? `[导出队列] ${title} 完成`
      : `[导出队列] ${title} 失败：${result.error || '未知原因'}${tried > 1 ? `（已自动重试 ${tried - 1} 次）` : ''}`,
  );
  // 导出是长任务：用户这时大概率不在这一页，界面事件 + 系统通知才叫得住人
  notifier.notify({
    title: result.ok ? '导出完成' : '导出失败',
    message: result.ok
      ? `${title} 已完成${result.path ? `：${path.basename(String(result.path))}` : ''}`
      : `${title} 失败：${result.error || '未知原因'}`,
    level: result.ok ? 'success' : 'error',
    source: 'export',
  });
  return result;
}

function runProjectZipExport(payload: { id: string }) {
  try {
    const dir = store().dir(payload.id);
    if (!fs.existsSync(dir)) return { ok: false, error: '项目目录不存在' };
    const meta = store().get(payload.id);
    const files = collectZipFiles(dir);
    const buf = buildZip(files);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    const base = String((meta && meta.name) || payload.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
    const out = path.join(dataDir(), 'projects', `${base}_${stamp}.zip`);
    fs.writeFileSync(out, buf);
    return { ok: true, path: out, files: files.length, bytes: buf.length };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

ipcMain.handle(CH_IPC.studioProjectExport, (event, payload: { id: string }) =>
  runExportJob(event, 'share', `分享包 ${payload?.id || ''}`, () => runProjectZipExport(payload)));

ipcMain.handle(CH_IPC.exportsList, () => exportJobs.list());

ipcMain.handle(CH_IPC.exportsRetry, (_event, payload: { id?: string } = {}) => ({
  ok: exportJobs.retry(String(payload?.id || '')),
  jobs: exportJobs.list(),
}));

ipcMain.handle(CH_IPC.exportsSkip, (_event, payload: { id?: string } = {}) => ({
  ok: exportJobs.skip(String(payload?.id || '')),
  jobs: exportJobs.list(),
}));

ipcMain.handle(CH_IPC.studioProjectImport, async (_event, payload: { id: string }) => {
  const result = await dialog.showOpenDialog({
    title: '选择要导入项目的素材',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '媒体与文档', extensions: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'mov', 'mp3', 'wav', 'md', 'txt', 'json'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return { added: 0, failed: [] as string[] };
  return store().importFiles(payload.id, result.filePaths);
});

ipcMain.handle(CH_IPC.studioOpen, (_event, payload: { which: 'data' | 'config' | 'pack' | 'path' | 'release'; target?: string }) => {
  if (payload.which === 'data') return shell.openPath(dataDir());
  if (payload.which === 'pack') {
    const dir = packDirResolved();
    return dir ? shell.openPath(dir) : '未找到专家包目录';
  }
  if (payload.which === 'path' && payload.target) return shell.openPath(payload.target);
  if (payload.which === 'release') return shell.openPath(findLocalUpdates().releaseDir);
  const envFile = path.join(app.getPath('home'), '.mcodex', '.env');
  return shell.openPath(envFile);
});

/** 统计目录下的 Markdown 文件数（角色正文与知识库共用） */
function countMarkdown(dir: string): number {
  try {
    return fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.md')).length;
  } catch {
    return 0;
  }
}

/**
 * 专家包目录切换：AI 全自动制片与质检依赖 agents 角色正文与 references 知识库，
 * 因此只允许切到 plugin.json + agents + references 三者齐全的包；
 * 空目录必须显式 copy=true 才会把当前包整包复制过去，源目录保留。
 */
ipcMain.handle(CH_IPC.studioPackApply, async (_event, payload: { dir?: string; copy?: boolean }) => {
  const target = normalizeDir(payload?.dir);
  if (!target) return { ok: false, error: '请选择绝对路径目录' };
  const packInfo = (dir: string) => {
    const pack = loadPack(dir);
    if (!pack) return null;
    return {
      pack,
      roles: pack.roles.length,
      agents: countMarkdown(path.join(dir, 'agents')),
      knowledge: countMarkdown(path.join(dir, 'references')),
    };
  };
  const exists = fs.existsSync(target);
  let nonEmpty = false;
  if (exists) {
    try {
      nonEmpty = fs.readdirSync(target).length > 0;
    } catch {
      nonEmpty = true;
    }
  }
  const info = exists ? packInfo(target) : null;
  if (info) {
    if (!info.roles || !info.agents || !info.knowledge) {
      return { ok: false, error: '该目录缺少角色或知识库（agents/references），切换会让 AI 制片与质检失效' };
    }
    writeSettings({ packDir: target });
    return { ok: true, dir: target, copied: false, roles: info.roles, knowledge: info.knowledge, packName: info.pack.displayName };
  }
  if (nonEmpty) return { ok: false, error: '该目录不是合规专家包：缺 .codebuddy-plugin/plugin.json' };
  if (payload?.copy !== true) return { ok: false, code: 'empty', error: '目录为空' };
  const source = packDirResolved();
  if (!source || !fs.existsSync(source)) return { ok: false, error: '当前专家包目录不可用，无法复制' };
  const src = path.resolve(source).toLowerCase();
  const dst = target.toLowerCase();
  const withSep = (value: string) => (value.endsWith(path.sep) ? value : value + path.sep);
  if (dst === src || dst.startsWith(withSep(src)) || src.startsWith(withSep(dst))) {
    return { ok: false, error: '新目录不能与当前专家包互相包含' };
  }
  const files = copyTree(source, target);
  const copied = packInfo(target);
  if (!copied) return { ok: false, error: '复制后校验失败，未切换专家包目录' };
  writeSettings({ packDir: target });
  return { ok: true, dir: target, copied: true, files, roles: copied.roles, knowledge: copied.knowledge, packName: copied.pack.displayName };
});

ipcMain.handle(CH_IPC.studioRoles, () => {
  const pack = currentPack();
  return pack ? pack.roles : [];
});

/* ── 自定义接口配置：分槽位保存 / 读取 / 重置 / 连通测试 ── */
ipcMain.handle(CH_IPC.settingsApiList, () => {
  const settings = readSettings();
  return {
    slots: API_SLOTS.map((item) => ({ slot: item.slot, title: item.title, desc: item.desc })),
    configs: settings.apiConfigs,
  };
});

ipcMain.handle(CH_IPC.settingsApiSave, (_event, payload: { slot: string; config: Partial<ApiEndpointConfig> }) => {
  const slotDef = API_SLOTS.find((item) => item.slot === payload.slot);
  if (!slotDef) return { ok: false, error: '未知接口槽位' };
  const settings = readSettings();
  const current = settings.apiConfigs[slotDef.slot] || defaultApiConfigs()[slotDef.slot];
  const next: ApiEndpointConfig = {
    ...current,
    ...payload.config,
    method: payload.config.method === 'GET' ? 'GET' : 'POST',
    enabled: Boolean(payload.config.enabled),
    updatedAt: new Date().toISOString(),
  };
  // 对话槽位：地址如果是粘贴来的完整接入地址（含 /chat/completions），
  // 这里就拆开存，避免旧入口继续制造「地址被拼两次」的坏配置。
  if (slotDef.slot === 'llm') {
    const endpoint = splitEndpoint({ baseUrl: next.baseUrl, path: next.path });
    next.baseUrl = endpoint.baseUrl;
    next.path = endpoint.path;
  }
  const issues = validateApiConfig(next);
  const errors = issues.filter((issue) => issue.level === 'error');
  if (errors.length) return { ok: false, error: errors.map((issue) => issue.message).join('；'), issues };
  const configs = { ...settings.apiConfigs, [slotDef.slot]: next };
  writeSettings({ apiConfigs: configs });
  return { ok: true, config: next, issues, endpoint: resolveEndpoint(next) };
});

ipcMain.handle(CH_IPC.settingsApiReset, (_event, payload: { slot: string }) => {
  const slotDef = API_SLOTS.find((item) => item.slot === payload.slot);
  if (!slotDef) return { ok: false, error: '未知接口槽位' };
  const settings = readSettings();
  const configs = { ...settings.apiConfigs, [slotDef.slot]: defaultApiConfigs()[slotDef.slot] };
  writeSettings({ apiConfigs: configs });
  return { ok: true, config: configs[slotDef.slot] };
});

/* ── 多模型档案：列表 / 保存 / 删除 / 设为当前 / 单条连通测试 ── */

/** 用一组地址参数真实发一次最小对话请求，返回可读结论（不回传密钥） */
async function probeChat(target: {
  baseUrl: string;
  path: string;
  model: string;
  apiKey: string;
  compat?: 'openai' | 'minimal';
  profileId?: string;
  profileName?: string;
  provider?: string;
}): Promise<{ ok: boolean; msg: string; endpoint: string; ms: number; text?: string }> {
  const endpoint = resolveChatEndpoint({ baseUrl: target.baseUrl, path: target.path });
  if (!endpoint) return { ok: false, msg: '还没有填写接口地址', endpoint: '', ms: 0 };
  if (!target.model.trim()) return { ok: false, msg: '还没有填写模型名', endpoint, ms: 0 };
  const started = Date.now();
  try {
    const base = loadConfig({ workspace: dataDir() });
    const res = await chat(
      {
        ...base,
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        model: target.model,
        chatEndpoint: endpoint,
        compat: target.compat ?? 'openai',
        profileId: target.profileId ?? '',
        profileName: target.profileName ?? '',
        profileProvider: target.provider ?? '',
        purpose: 'test',
        // 测试不跑思考强度，避免网关因可选参数拒请求
        reasoningEffort: undefined,
        temperature: 1,
      },
      [{ role: 'user', content: 'ping' }],
      [],
      target.model,
    );
    const ms = Date.now() - started;
    const text = (res.text || '').trim().slice(0, 200);
    return {
      ok: true,
      msg: `连通正常 · ${ms}ms · ${endpoint}${text ? ` · 返回：${text}` : ''}`,
      endpoint,
      ms,
      text,
    };
  } catch (err) {
    const ms = Date.now() - started;
    return { ok: false, msg: `${(err as Error).message} · ${endpoint}`, endpoint, ms };
  }
}

ipcMain.handle(CH_IPC.apiProfilesList, () => {
  const settings = readSettings();
  return {
    ok: true,
    profiles: settings.apiProfiles ?? [],
    activeProfileId: settings.activeProfileId || '',
    // 给界面显示「实际请求地址」用，避免前端自己拼
    endpoints: Object.fromEntries(
      (settings.apiProfiles ?? []).map((item) => [item.id, resolveChatEndpoint(item)]),
    ),
  };
});

ipcMain.handle(CH_IPC.apiProfilesSave, (_event, payload: { profile?: Partial<ApiProfile> } = {}) => {
  const input = payload.profile;
  if (!input || typeof input !== 'object') return { ok: false, error: '缺少档案内容' };
  const settings = readSettings();
  const profiles = settings.apiProfiles ?? [];
  const existing = input.id ? profiles.find((item) => item.id === input.id) : null;
  const merged = normalizeApiProfiles([
    profileForSave({ ...(existing ?? blankProfile()), ...input, updatedAt: new Date().toISOString() }),
  ])[0];
  if (!merged) return { ok: false, error: '档案校验失败：接口地址必填' };
  const issues = validateApiConfig({
    label: merged.name,
    baseUrl: merged.baseUrl,
    path: merged.path,
    method: 'POST',
    model: merged.model,
    apiKey: merged.apiKey,
    headers: merged.headers,
    extra: merged.extra,
    enabled: merged.enabled,
    updatedAt: merged.updatedAt,
  });
  const errors = issues.filter((issue) => issue.level === 'error');
  if (errors.length) return { ok: false, error: errors.map((issue) => issue.message).join('；'), issues };
  const next = existing
    ? profiles.map((item) => (item.id === merged.id ? merged : item))
    : [...profiles, merged];
  const patch: Partial<Settings> = { apiProfiles: next };
  if (!(settings.activeProfileId || '').trim()) patch.activeProfileId = merged.id;
  writeSettings(patch);
  return { ok: true, profile: merged, endpoint: resolveChatEndpoint(merged), issues };
});

ipcMain.handle(CH_IPC.apiProfilesRemove, (_event, payload: { id?: string } = {}) => {
  const id = String(payload.id ?? '').trim();
  if (!id) return { ok: false, error: '缺少档案 id' };
  const settings = readSettings();
  const next = (settings.apiProfiles ?? []).filter((item) => item.id !== id);
  const patch: Partial<Settings> = { apiProfiles: next };
  if ((settings.activeProfileId || '') === id) patch.activeProfileId = next[0]?.id ?? '';
  writeSettings(patch);
  return { ok: true, profiles: next, activeProfileId: patch.activeProfileId };
});

ipcMain.handle(CH_IPC.apiProfilesActive, (_event, payload: { id?: string } = {}) => {
  const id = String(payload.id ?? '').trim();
  const settings = readSettings();
  if (id && !(settings.apiProfiles ?? []).some((item) => item.id === id)) {
    return { ok: false, error: '档案不存在' };
  }
  writeSettings({ activeProfileId: id });
  return { ok: true, activeProfileId: id };
});

ipcMain.handle(CH_IPC.apiProfilesTest, async (_event, payload: { id?: string } = {}) => {
  const id = String(payload.id ?? '').trim();
  const settings = readSettings();
  const profile = (settings.apiProfiles ?? []).find((item) => item.id === id);
  if (!profile) return { ok: false, msg: '档案不存在' };
  return probeChat(profile);
});

/** 调用记录：只读元数据，界面用于排查「到底发出去了没有」 */
ipcMain.handle(CH_IPC.apiCallLogList, (_event, payload: { date?: string; limit?: number } = {}) => ({
  ok: true,
  dir: apiCallLogDir(),
  records: readApiCalls(payload || {}),
}));

ipcMain.handle(CH_IPC.apiCallLogClear, () => {
  const removed = clearApiCalls();
  return { ok: true, removed };
});

/* ── 服务商模板（纯读）与外链（仅 http/https） ── */
ipcMain.handle(CH_IPC.settingsProviders, () => ({ presets: PROVIDER_PRESETS }));

/** 联网检索配置：status 读当前生效方式，save 写 dataDir()/websearch.json 并回显脱敏 Key */
ipcMain.handle(CH_IPC.settingsDesktopPolicy, (_event, payload: {
  op?: 'status' | 'save' | 'trip' | 'reset';
  allowAll?: boolean;
  allowlist?: string[];
  denyProcesses?: string[];
  protectSensitive?: boolean;
  hotkey?: string;
  interactionMode?: 'background' | 'foreground';
  maxActions?: number;
  maxWallSeconds?: number;
  yieldToUser?: boolean;
} = {}) => {
  if (payload.op === 'save') {
    const patch: Partial<Settings> = {};
    if (typeof payload.allowAll === 'boolean') patch.desktopAllowAll = payload.allowAll;
    if (Array.isArray(payload.allowlist)) {
      patch.desktopAllowlist = payload.allowlist.map((item) => String(item).trim()).filter(Boolean);
    }
    if (Array.isArray(payload.denyProcesses)) {
      patch.desktopDenyProcesses = payload.denyProcesses.map((item) => String(item).trim()).filter(Boolean);
    }
    if (typeof payload.protectSensitive === 'boolean') patch.desktopProtectSensitive = payload.protectSensitive;
    if (typeof payload.hotkey === 'string' && payload.hotkey.trim()) patch.desktopHotkey = payload.hotkey.trim();
    if (payload.interactionMode === 'background' || payload.interactionMode === 'foreground') {
      patch.desktopInteractionMode = payload.interactionMode;
    }
    if (typeof payload.maxActions === 'number' && Number.isFinite(payload.maxActions)) {
      const current = readSettings().desktopBudget ?? { maxActions: 20, maxWallMs: 60000, maxUiaCalls: 120 };
      patch.desktopBudget = { ...current, maxActions: Math.max(1, Math.round(payload.maxActions)) };
    }
    if (typeof payload.maxWallSeconds === 'number' && Number.isFinite(payload.maxWallSeconds)) {
      const current = readSettings().desktopBudget ?? { maxActions: 20, maxWallMs: 60000, maxUiaCalls: 120 };
      patch.desktopBudget = { ...(patch.desktopBudget ?? current), maxWallMs: Math.max(5, Math.round(payload.maxWallSeconds)) * 1000 };
    }
    if (typeof payload.yieldToUser === 'boolean') patch.desktopYieldToUser = payload.yieldToUser;
    writeSettings(patch);
    // 交互模式变化需要重建门面：宿主启动参数（--background）只在建进程时给一次
    if (patch.desktopInteractionMode && patch.desktopInteractionMode !== desktopControl.interactionMode) {
      try {
        desktopControl.dispose();
      } catch {
        /* 旧门面释放失败不影响重建 */
      }
      desktopControl = createDesktopControl();
    }
    const hotkey = applyDesktopHotkey();
    return { ok: true, hotkeyState: hotkey, ...desktopSafetyState() };
  }
  if (payload.op === 'trip') {
    desktopKillSwitch.trip('用户在设置页点击急停');
    desktopAudit.record({ action: 'killswitch.trip', ok: true, note: '设置页' });
    return { ok: true, ...desktopSafetyState() };
  }
  if (payload.op === 'reset') {
    desktopKillSwitch.reset();
    desktopAudit.record({ action: 'killswitch.reset', ok: true, note: '设置页' });
    return { ok: true, ...desktopSafetyState() };
  }
  return { ok: true, ...desktopSafetyState() };
});

ipcMain.handle(CH_IPC.settingsWebSearch, (_event, payload: { op?: string; provider?: string; apiKey?: string; clearKey?: boolean } = {}) => {
  const dir = dataDir();
  if (payload.op === 'save') {
    const result = saveWebSearchConfig(dir, {
      provider: payload.provider,
      apiKey: payload.apiKey,
      clearKey: payload.clearKey,
    });
    const current = readWebSearchConfig(dir);
    return {
      ...result,
      current,
      key: maskWebKey(current.apiKey || ''),
      effective: effectiveWebProvider(current),
      providers: WEB_PROVIDERS,
    };
  }
  const current = readWebSearchConfig(dir);
  return {
    ok: true,
    current,
    key: maskWebKey(current.apiKey || ''),
    effective: effectiveWebProvider(current),
    providers: WEB_PROVIDERS,
  };
});

let presetsCache: Record<string, unknown> | null = null;

/** 预设目录：参照画布模型预设 + 提示词模板（纯读，进程内缓存） */
ipcMain.handle(CH_IPC.studioPresets, () => {
  if (!presetsCache) {
    presetsCache = { ...CANVAS_CATALOG, promptTemplates: PROMPT_TEMPLATES };
  }
  return presetsCache;
});

/* ── 风格缩略图：AI 生成并缓存到应用数据目录，可离线使用 ── */
function thumbnailsDir(): string {
  const dir = path.join(app.getPath('documents'), 'mCodex Studio', 'thumbnails');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

ipcMain.handle(CH_IPC.presetsThumbnailsDir, () => `file:///${thumbnailsDir().replace(/\\/g, '/')}/`);

ipcMain.handle(
  'presets:thumbnails:generate',
  async (_event, payload: { styles: { id: string; thumbPrompt: string }[]; force?: boolean }) => {
    const list = Array.isArray(payload.styles) ? payload.styles.slice(0, 40) : [];
    const results: { id: string; ok: boolean; path?: string; error?: string; skipped?: boolean }[] = [];
    for (const style of list) {
      const id = String(style.id || '').replace(/[^\w\-]/g, '').slice(0, 40);
      if (!id || !style.thumbPrompt) {
        results.push({ id, ok: false, error: '缺少风格 ID 或生成提示词' });
        continue;
      }
      const target = path.join(thumbnailsDir(), `${id}.png`);
      if (fs.existsSync(target) && !payload.force) {
        results.push({ id, ok: true, skipped: true, path: `file:///${target.replace(/\\/g, '/')}` });
        continue;
      }
      const res = await generateImageToAssets({
        id: 'thumbnails',
        prompt: style.thumbPrompt,
        size: '1024x1024',
        targetDir: thumbnailsDir(),
        fileName: `${id}.png`,
      });
      results.push({ id, ok: res.ok, path: res.path, error: res.error });
    }
    return { ok: results.every((item) => item.ok), results };
  },
);

ipcMain.handle(CH_IPC.studioPresetBind, (_event, payload: { presetId: string; kind: string; ref?: string; note?: string }) => {
  const id = String(payload?.presetId || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) return { ok: false, error: '预设标识无效' };
  if (payload.kind !== 'provider' && payload.kind !== 'comfy' && payload.kind !== 'custom') {
    return { ok: false, error: '绑定类型无效' };
  }
  const next = normalizePresetBindings({
    [id]: { kind: payload.kind, ref: String(payload.ref || '').trim(), note: payload.note },
  });
  if (!next[id]) {
    return { ok: false, error: payload.kind === 'provider' ? '接入槽位无效' : '请填写工作流文件名（不含路径）' };
  }
  const bindings = { ...readSettings().presetBindings, [id]: next[id] };
  writeSettings({ presetBindings: bindings });
  return { ok: true, bindings };
});

/** 画布本地变换/拼接结果落盘：仅接受 PNG dataURL，最大 30MB */
ipcMain.handle(CH_IPC.canvasSaveDataUrl, (_event, payload: { id: string; name: string; dataUrl: string }) => {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(payload?.dataUrl || ''));
  if (!match) return { ok: false, error: '仅支持 PNG 数据' };
  const buffer = Buffer.from(match[1], 'base64');
  if (!buffer.length) return { ok: false, error: '图片数据为空' };
  if (buffer.length > 30 * 1024 * 1024) return { ok: false, error: '图片超过 30MB 限制' };
  const name = String(payload.name || 'canvas').replace(/[^\w\-.\u4e00-\u9fa5]/g, '_').slice(0, 60) || 'canvas';
  const dir = path.join(store().dir(payload.id), 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const file = `${name}-${Date.now()}.png`;
  fs.writeFileSync(path.join(dir, file), buffer);
  store().touch(payload.id);
  return { ok: true, path: path.join('assets', file), name: file, bytes: buffer.length };
});

/* ── 分层导出：两张 PNG + layers.json + 最小 PSD（8BPS / RGB 8bit / 不压缩），不引依赖 ── */
interface PsdLayerInput {
  name: string;
  /** 图层平面像素：W×H×4（RGBA） */
  rgba: Buffer;
}

/** PSD 图层名：Pascal 串，整体补齐到 4 字节 */
function psdPascalName(name: string): Buffer {
  const raw = Buffer.from(String(name || 'Layer'), 'utf8');
  const len = Math.min(raw.length, 200);
  const body = Buffer.concat([Buffer.from([len]), raw.subarray(0, len)]);
  const pad = (4 - (body.length % 4)) % 4;
  return Buffer.concat([body, Buffer.alloc(pad)]);
}

/** 写入最小合法 PSD：header + color mode + resources + layer records/channel data + 合并图 */
function buildPsd(width: number, height: number, layers: PsdLayerInput[], composite: Buffer): Buffer {
  const header = Buffer.alloc(26);
  header.write('8BPS', 0, 'ascii');
  header.writeUInt16BE(1, 4); // version
  header.writeUInt16BE(3, 12); // 合并图通道数：RGB
  header.writeUInt32BE(height, 14);
  header.writeUInt32BE(width, 18);
  header.writeUInt16BE(8, 22); // depth
  header.writeUInt16BE(3, 24); // RGB 颜色模式
  const colorMode = Buffer.alloc(4);
  const resources = Buffer.alloc(4);

  const planeLen = width * height;
  const records: Buffer[] = [];
  const channelData: Buffer[] = [];
  // PSD 图层记录按自下而上存放：调用方传入的顺序即「背景 → 前景」
  layers.forEach((layer) => {
    const record = Buffer.alloc(16 + 2 + 4 * 6 + 12 + 4);
    record.writeInt32BE(0, 0); // top
    record.writeInt32BE(0, 4); // left
    record.writeInt32BE(height, 8); // bottom
    record.writeInt32BE(width, 12); // right
    record.writeUInt16BE(4, 16); // 通道数 R/G/B/A
    const ids = [0, 1, 2, -1];
    ids.forEach((id, index) => {
      const at = 18 + index * 6;
      record.writeInt16BE(id, at);
      record.writeUInt32BE(planeLen + 2, at + 2); // 含 2 字节压缩标记
    });
    record.write('8BIM', 18 + 4 * 6, 'ascii');
    record.write('norm', 22 + 4 * 6, 'ascii');
    record.writeUInt8(255, 26 + 4 * 6); // opacity
    record.writeUInt8(0, 27 + 4 * 6); // clipping
    record.writeUInt8(0, 28 + 4 * 6); // flags
    record.writeUInt8(0, 29 + 4 * 6); // filler
    const nameBuf = psdPascalName(layer.name);
    const extra = Buffer.alloc(4 + 4 + nameBuf.length);
    extra.writeUInt32BE(0, 0); // 图层蒙版数据：无
    extra.writeUInt32BE(0, 4); // 混合范围：无
    nameBuf.copy(extra, 8);
    record.writeUInt32BE(extra.length, 30 + 4 * 6);
    records.push(record, extra);

    // 通道数据：R/G/B/A 各一段，压缩方式 0（raw）+ 原样像素
    for (let plane = 0; plane < 4; plane += 1) {
      const body = Buffer.alloc(2 + planeLen);
      body.writeUInt16BE(0, 0);
      for (let i = 0; i < planeLen; i += 1) body[2 + i] = layer.rgba[i * 4 + plane];
      channelData.push(body);
    }
  });

  const layerInfoBody = Buffer.concat([
    (() => {
      const count = Buffer.alloc(2);
      count.writeInt16BE(layers.length, 0);
      return count;
    })(),
    ...records,
    ...channelData,
  ]);
  // 层信息长度需为偶数（这里按 4 对齐，Photoshop 与其他解析器都能接受）
  const layerInfoPad = Buffer.alloc((4 - (layerInfoBody.length % 4)) % 4);
  const layerInfoLenField = Buffer.alloc(4);
  layerInfoLenField.writeUInt32BE(layerInfoBody.length + layerInfoPad.length, 0);
  const globalMask = Buffer.alloc(4); // 全局图层蒙版：长度 0
  const layerMaskBody = Buffer.concat([layerInfoLenField, layerInfoBody, layerInfoPad, globalMask]);
  const layerMaskLen = Buffer.alloc(4);
  layerMaskLen.writeUInt32BE(layerMaskBody.length, 0);

  const imageHeader = Buffer.alloc(2); // 合并图压缩方式 0（raw）
  const compositePlanes: Buffer[] = [];
  for (let plane = 0; plane < 3; plane += 1) {
    const body = Buffer.alloc(planeLen);
    for (let i = 0; i < planeLen; i += 1) body[i] = composite[i * 4 + plane];
    compositePlanes.push(body);
  }
  const imageData = Buffer.concat([imageHeader, ...compositePlanes]);

  return Buffer.concat([header, colorMode, resources, layerMaskLen, layerMaskBody, imageData]);
}

ipcMain.handle(
  CH_IPC.canvasExportLayers,
  (
    _event,
    payload: {
      id: string;
      stamp?: string;
      width: number;
      height: number;
      layers: { name: string; role: string; visible?: boolean; order?: number; png: string; rgba: string }[];
      composite: string;
    },
  ) => {
    try {
      const width = Math.round(Number(payload?.width) || 0);
      const height = Math.round(Number(payload?.height) || 0);
      if (!(width > 0 && height > 0)) return { ok: false, error: '分层尺寸无效' };
      if (width > 8192 || height > 8192) return { ok: false, error: '分层尺寸超过 8192，暂不支持' };
      const list = Array.isArray(payload.layers) ? payload.layers : [];
      if (list.length < 2) return { ok: false, error: '至少需要前景层与背景层两张图' };
      const planeLen = width * height * 4;
      const decoded = list.map((item) => {
        const png = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(item.png || ''));
        if (!png) throw new Error(`图层「${item.name || item.role}」的 PNG 数据无效`);
        const rgba = Buffer.from(String(item.rgba || ''), 'base64');
        if (rgba.length !== planeLen) throw new Error(`图层「${item.name || item.role}」像素长度不符（${rgba.length}≠${planeLen}）`);
        return { name: String(item.name || item.role || 'layer'), role: String(item.role || 'layer'), visible: item.visible !== false, order: Number(item.order) || 0, png: Buffer.from(png[1], 'base64'), rgba };
      });
      const comp = Buffer.from(String(payload.composite || ''), 'base64');
      if (comp.length !== planeLen) return { ok: false, error: '合并图像素长度不符' };

      const stamp = String(payload.stamp || '').replace(/[^\w\-]/g, '') || new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const dir = path.join(store().dir(payload.id), 'exports', `layers-${stamp}`);
      fs.mkdirSync(dir, { recursive: true });
      const files: string[] = [];
      decoded.forEach((item) => {
        const file = `${item.role.replace(/[^\w\-]/g, '') || 'layer'}.png`;
        fs.writeFileSync(path.join(dir, file), item.png);
        files.push(file);
      });
      const psdFile = 'layers.psd';
      // PSD 图层名用 ASCII（role），避免非 ASCII 名字在 Photoshop / 解析器里变乱码；中文名保留在 layers.json
      const psd = buildPsd(
        width,
        height,
        decoded.map((item) => ({ name: item.role, rgba: item.rgba })),
        comp,
      );
      fs.writeFileSync(path.join(dir, psdFile), psd);
      const meta = {
        version: 'layers-1',
        width,
        height,
        createdAt: new Date().toISOString(),
        psd: { file: psdFile, signature: '8BPS', magic: '8BPS', version: 1, colorMode: 'RGB', depth: 8, layers: decoded.length },
        files: [...files, psdFile, 'layers.json'],
        layers: decoded.map((item, index) => ({
          name: item.name,
          role: item.role,
          file: `${item.role}.png`,
          visible: item.visible,
          order: item.order ?? index,
          size: { width, height },
        })),
      };
      fs.writeFileSync(path.join(dir, 'layers.json'), JSON.stringify(meta, null, 2), 'utf8');
      store().touch(payload.id);
      return { ok: true, dir, files: meta.files, psd: path.join(dir, psdFile), psdBytes: psd.length };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },
);

ipcMain.handle(CH_IPC.openExternal, (_event, payload: { url: string }) => {
  try {
    const url = new URL(payload.url || '');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: '只允许打开 http/https 链接' };
    void shell.openExternal(url.toString());
    return { ok: true };
  } catch {
    return { ok: false, error: '链接格式不正确' };
  }
});

ipcMain.handle(CH_IPC.settingsApiTest, async (_event, payload: { slot: string }) => {
  const settings = readSettings();
  const config = settings.apiConfigs[payload.slot];
  if (!config) return { ok: false, msg: '未找到该接口配置' };
  // 对话槽位必须发一次真实最小请求：历史实现只把 model 塞进 body 发出去，
  // 地址还被拼了两次也没人发现，于是出现「测试通过、真正对话 404」。
  if (payload.slot === 'llm') {
    const result = await probeChat({
      baseUrl: config.baseUrl,
      path: config.path,
      model: config.model,
      apiKey: config.apiKey,
      compat: 'openai',
    });
    return { ok: result.ok, msg: result.msg };
  }
  const endpoint = resolveEndpoint(config);
  if (!endpoint) return { ok: false, msg: '还没有填写接口地址' };
  const errors = validateApiConfig(config).filter((issue) => issue.level === 'error');
  if (errors.length) return { ok: false, msg: errors.map((issue) => issue.message).join('；') };
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    if (config.headers.trim()) Object.assign(headers, JSON.parse(config.headers) as Record<string, string>);
    const body =
      config.method === 'GET'
        ? undefined
        : JSON.stringify({
            ...(config.extra.trim() ? (JSON.parse(config.extra) as Record<string, unknown>) : {}),
            ...(config.model ? { model: config.model } : {}),
          });
    const res = await desktopFetch(endpoint, {
      method: config.method,
      headers,
      body,
      signal: AbortSignal.timeout(6000),
    });
    return { ok: true, msg: `HTTP ${res.status} · ${endpoint}（配置可保存并连通，业务对接留给你实现）` };
  } catch (err) {
    return { ok: false, msg: '连不上：' + (err as Error).message };
  }
});

ipcMain.handle(CH_IPC.toolsDetect, () => detectLocalTools());

ipcMain.handle(CH_IPC.studioSettingsSave, async (_event, payload: Partial<Settings>) => {
  const previous = readSettings();
  try {
    const patch = normalizeSettingsPatch(payload);
    const candidate = { ...previous, ...patch };
    validateNetworkSettings(candidate);
    await applyMainProcessSettings(candidate);
    writeSettings(patch);
    return { ok: true };
  } catch (err) {
    try { await applyMainProcessSettings(previous); } catch { /* 保留原始错误 */ }
    return { ok: false, error: (err as Error).message };
  }
});

/** 画布数据加载侧兜底：补齐后加的字段，保证旧项目能直接打开（不在加载时写盘） */
function normalizeCanvasData(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const data = raw as Record<string, unknown>;
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  return {
    ...data,
    nodes: nodes.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const node = item as Record<string, unknown>;
      return {
        ...node,
        visible: node.visible !== false,
        z: Number.isFinite(Number(node.z)) ? Number(node.z) : 1,
      };
    }),
    edges: Array.isArray(data.edges) ? data.edges : [],
    groups: Array.isArray(data.groups) ? data.groups : [],
  };
}

ipcMain.handle(CH_IPC.canvasLoad, (_event, payload: { id: string }) => {
  const file = path.join(store().dir(payload.id), 'canvas.json');
  try {
    return normalizeCanvasData(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  } catch {
    return null;
  }
});

ipcMain.handle(CH_IPC.canvasSave, (_event, payload: { id: string; data: unknown }) => {
  const file = path.join(store().dir(payload.id), 'canvas.json');
  try {
    fs.writeFileSync(file, JSON.stringify(payload.data, null, 2), 'utf8');
    store().touch(payload.id);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

/* ── 分享：复制到剪贴板 / 导出画布预览图 ── */
ipcMain.handle(CH_IPC.clipboardWrite, (_event, payload: { text: string }) => {
  clipboard.writeText(String(payload.text || ''));
  return { ok: true };
});

ipcMain.handle(
  'canvas:snapshot',
  async (_event, payload: { id: string; rect: { x: number; y: number; width: number; height: number } }) => {
    if (!win) return { ok: false, error: '窗口还没准备好' };
    const rect = {
      x: Math.max(0, Math.round(payload.rect.x)),
      y: Math.max(0, Math.round(payload.rect.y)),
      width: Math.max(1, Math.round(payload.rect.width)),
      height: Math.max(1, Math.round(payload.rect.height)),
    };
    const image = await win.webContents.capturePage(rect);
    const dir = path.join(store().dir(payload.id), 'exports');
    fs.mkdirSync(dir, { recursive: true });
    const name = `画布预览-${Date.now()}.png`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, image.toPNG());
    store().touch(payload.id);
    return { ok: true, name, path: `file:///${file.replace(/\\/g, '/')}` };
  },
);

function collectStorageStats(projectId?: string) {
  const root = path.join(dataDir(), 'projects');
  let assets = 0;
  let bytes = 0;
  let proxyFiles = 0;
  let proxyBytes = 0;
  let currentAssets = 0;
  let projectDirs: string[] = [];

  const walk = (dir: string, onFile?: (full: string, size: number) => void): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, onFile);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          // 忽略读不到的文件
        }
        if (onFile) onFile(full, size);
        else {
          bytes += size;
          if (/\.(png|jpe?g|webp|gif|mp4|mov|webm|mp3|wav)$/i.test(entry.name)) assets++;
        }
      }
    }
  };

  try {
    projectDirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    projectDirs = [];
  }
  walk(root);
  for (const projectDir of projectDirs) {
    walk(path.join(projectDir, 'proxies'), (_full, size) => {
      proxyFiles++;
      proxyBytes += size;
    });
  }
  if (projectId) {
    try {
      currentAssets = store().assets(projectId).length;
    } catch {
      currentAssets = 0;
    }
  }

  return {
    projects: projectDirs.length,
    assets,
    bytes,
    sizeMB: Math.round((bytes / 1024 / 1024) * 10) / 10,
    proxyFiles,
    proxyBytes,
    currentAssets,
    dataDir: dataDir(),
  };
}

ipcMain.handle(CH_IPC.settingsStats, () => {
  const stats = collectStorageStats();
  const pack = currentPack();
  let knowledgeFiles = 0;
  const resolvedDir = packDirResolved();
  if (resolvedDir) {
    const ref = path.join(resolvedDir, 'references');
    try {
      knowledgeFiles = fs.readdirSync(ref).filter((f) => f.endsWith('.md')).length;
    } catch {
      knowledgeFiles = 0;
    }
  }

  return {
    projects: stats.projects,
    assets: stats.assets,
    sizeMB: stats.sizeMB,
    packRoles: pack ? pack.roles.length : 0,
    knowledgeFiles,
  };
});

ipcMain.handle(CH_IPC.settingsStorage, (_event, payload: { projectId?: string } = {}) => {
  return collectStorageStats(payload.projectId);
});

ipcMain.handle(CH_IPC.settingsClearProxies, () => {
  const root = path.join(dataDir(), 'projects');
  let removed = 0;
  let releasedBytes = 0;
  let failed = 0;
  let projectDirs: string[] = [];
  try {
    projectDirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    projectDirs = [];
  }

  const clearFiles = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        clearFiles(full);
      } else if (entry.isFile()) {
        try {
          const size = fs.statSync(full).size;
          fs.rmSync(full, { force: true });
          removed++;
          releasedBytes += size;
        } catch {
          failed++;
        }
      }
    }
  };
  for (const projectDir of projectDirs) clearFiles(path.join(projectDir, 'proxies'));
  return {
    ok: failed === 0,
    removed,
    releasedBytes,
    ...(failed ? { error: `${failed} 个代理文件清理失败` } : {}),
  };
});

function memoryText(): string {
  const settings = readSettings();
  if (!settings.memoryEnabled || !settings.memories.length) return '';
  return `用户长期偏好与约定：\n${settings.memories.map((item) => `- ${item.text}`).join('\n')}`;
}

ipcMain.handle(CH_IPC.memoryAdd, (_event, payload: { text: string }) => {
  const settings = readSettings();
  const text = String(payload.text ?? '').trim();
  if (!text) return { ok: false, memories: settings.memories, error: '记忆内容不能为空' };
  try {
    const saved = writeSettings({
      memories: [...settings.memories, { id: crypto.randomUUID(), text, updatedAt: new Date().toISOString() }],
    });
    return { ok: true, memories: saved.memories };
  } catch (err) {
    return { ok: false, memories: settings.memories, error: (err as Error).message };
  }
});

ipcMain.handle(CH_IPC.memoryDelete, (_event, payload: { id: string }) => {
  const settings = readSettings();
  try {
    const saved = writeSettings({ memories: settings.memories.filter((item) => item.id !== payload.id) });
    return { ok: true, memories: saved.memories };
  } catch (err) {
    return { ok: false, memories: settings.memories, error: (err as Error).message };
  }
});

ipcMain.handle(CH_IPC.memoryClear, () => {
  const settings = readSettings();
  try {
    const saved = writeSettings({ memories: [] });
    return { ok: true, memories: saved.memories };
  } catch (err) {
    return { ok: false, memories: settings.memories, error: (err as Error).message };
  }
});

interface ParsedVersion {
  core: [number, number, number];
  prerelease: (number | string)[];
}

function parseVersion(value: string): ParsedVersion | null {
  const match = value.trim().match(
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  );
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((part) => /^\d+$/.test(part) && !/^(0|[1-9]\d*)$/.test(part))) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: prerelease.map((part) => /^\d+$/.test(part) ? Number(part) : part),
  };
}

function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1;
  }
  if (!left.prerelease.length || !right.prerelease.length) {
    if (left.prerelease.length === right.prerelease.length) return 0;
    return left.prerelease.length ? -1 : 1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i++) {
    const aPart = left.prerelease[i];
    const bPart = right.prerelease[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    if (typeof aPart === 'number' && typeof bPart === 'number') return aPart > bPart ? 1 : -1;
    if (typeof aPart === 'number') return -1;
    if (typeof bPart === 'number') return 1;
    return aPart > bPart ? 1 : -1;
  }
  return 0;
}

function releaseSearchDirs(): string[] {
  const execDir = path.dirname(process.execPath);
  return [...new Set([
    path.resolve(process.cwd(), 'release'),
    path.resolve(app.getAppPath(), 'release'),
    path.resolve(execDir, 'release'),
    path.resolve(execDir),
  ])];
}

function findLocalUpdates() {
  const currentVersion = app.getVersion();
  const dirs = releaseSearchDirs();
  let latest: { version: string; path: string; dir: string } | null = null;
  for (const dir of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = entry.name.match(/^(?:mCodex|QuanFrame)\s+v?(.+)\.exe$/i);
      if (!match || !parseVersion(match[1])) continue;
      if (!latest || compareVersions(match[1], latest.version) > 0) {
        latest = { version: match[1], path: path.join(dir, entry.name), dir };
      }
    }
  }
  const hasUpdate = Boolean(latest && compareVersions(latest.version, currentVersion) > 0);
  const existingReleaseDir = dirs.find((dir) => path.basename(dir).toLowerCase() === 'release' && fs.existsSync(dir));
  const releaseDir = latest?.dir ?? existingReleaseDir ?? (app.isPackaged ? path.dirname(process.execPath) : dirs[0]);
  return {
    currentVersion,
    buildType: '便携版',
    releaseDir,
    hasUpdate,
    latestVersion: latest?.version ?? '',
    latestPath: latest?.path ?? '',
    message: hasUpdate && latest ? `发现本地新版本 ${latest.version}，可手动运行安装包更新` : '暂无更新的本地安装包',
  };
}

ipcMain.handle(CH_IPC.settingsUpdates, () => findLocalUpdates());

/** 渲染层打点入口：首屏可交互、画布首帧这些只有渲染层知道 */
ipcMain.handle(CH_IPC.perfMark, (_event, payload: { name?: string } = {}) => {
  const entry = perf.mark(String(payload?.name || ''), 'renderer');
  // 画布首帧是终点阶段，到了就立刻落盘，不必等兜底超时
  if (entry && entry.name === 'canvas-first-frame') flushPerfReport();
  return perf.entries();
});

/* ── 远程更新：全帧引擎（本体）与专家团（pack）两条独立通道 ── */

function remoteUpdatesDir(): string {
  return path.join(dataDir(), 'updates');
}

function currentPackVersion(): string {
  try {
    const dir = packDirResolved();
    if (!dir) return '0.0.0';
    return loadPack(dir)?.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function fetchReleases(): Promise<ReleaseEntry[]> {
  const res = await desktopFetch(RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'QuanFrame-Updater' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`GitHub Releases 返回 ${res.status}${text ? '：' + text : ''}`);
  }
  return normalizeReleases(await res.json());
}

async function readReleaseAssetText(_entry: ReleaseEntry, asset: ReleaseAsset): Promise<string | null> {
  try {
    const res = await desktopFetch(asset.url, {
      headers: { 'User-Agent': 'QuanFrame-Updater' },
      signal: AbortSignal.timeout(15000),
    });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

async function downloadToFile(url: string, destPath: string): Promise<void> {
  const res = await desktopFetch(url, { headers: { 'User-Agent': 'QuanFrame-Updater' } });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`下载失败：HTTP ${res.status}${text ? '：' + text : ''}`);
  }
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const body = res.body;
  if (!body) {
    await fs.promises.writeFile(destPath, Buffer.from(await res.arrayBuffer()));
    return;
  }
  await pipeline(Readable.fromWeb(body as never), fs.createWriteStream(destPath));
}

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });
  return hash.digest('hex');
}

/** 两条通道各自独立判定：一条失败不拖累另一条 */
ipcMain.handle(CH_IPC.updateCheck, async () => {
  const currentVersion = app.getVersion();
  const packVersion = currentPackVersion();
  try {
    const releases = await fetchReleases();
    const [appCheck, packCheck] = await Promise.all([
      checkChannel({ channel: 'app', currentVersion, releases, readAssetText: readReleaseAssetText }),
      checkChannel({ channel: 'pack', currentVersion: packVersion, releases, readAssetText: readReleaseAssetText }),
    ]);
    return { ok: true, repo: UPDATE_REPO, checkedAt: new Date().toISOString(), app: appCheck, pack: packCheck };
  } catch (err) {
    const message = (err as Error).message;
    const failed = (channel: 'app' | 'pack', version: string): UpdateCheck => ({
      channel,
      ok: false,
      currentVersion: version,
      latestVersion: '',
      hasUpdate: false,
      notes: '',
      asset: null,
      verified: false,
      message: '检查失败：' + message,
      error: message,
    });
    return {
      ok: false,
      repo: UPDATE_REPO,
      checkedAt: new Date().toISOString(),
      app: failed('app', currentVersion),
      pack: failed('pack', packVersion),
      error: message,
    };
  }
});

ipcMain.handle(CH_IPC.updateDownload, async () => {
  const currentVersion = app.getVersion();
  try {
    const releases = await fetchReleases();
    const check = await checkChannel({ channel: 'app', currentVersion, releases, readAssetText: readReleaseAssetText });
    if (!check.hasUpdate || !check.asset) {
      return { ok: false, error: check.message, path: '', verified: false };
    }
    const dest = path.join(remoteUpdatesDir(), check.asset.name);
    const result = await downloadVerified(
      {
        download: downloadToFile,
        sha256: sha256File,
        remove: async (target) => { await fs.promises.unlink(target); },
      },
      check,
      dest,
    );
    if (result.ok) await shell.openPath(path.dirname(dest));
    return { ...result, version: check.latestVersion };
  } catch (err) {
    return { ok: false, error: (err as Error).message, path: '', verified: false };
  }
});

/** 找到解压目录里真正含 pack.json 的那一层 */
function findPackRoot(dir: string, depth = 0): string | null {
  if (depth > 3) return null;
  if (fs.existsSync(path.join(dir, 'pack.json'))) return dir;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const hit = findPackRoot(path.join(dir, entry.name), depth + 1);
    if (hit) return hit;
  }
  return null;
}

ipcMain.handle(CH_IPC.packInstall, async () => {
  const previousDir = readSettings().packDir;
  const previousResolved = packDirResolved();
  try {
    const releases = await fetchReleases();
    const check = await checkChannel({
      channel: 'pack',
      currentVersion: currentPackVersion(),
      releases,
      readAssetText: readReleaseAssetText,
    });
    if (!check.hasUpdate || !check.asset) {
      return { ok: false, error: check.message, version: '', packDir: '' };
    }
    const stage = path.join(app.getPath('temp'), `quanframe-pack-${Date.now()}`);
    await fs.promises.mkdir(stage, { recursive: true });
    const zipPath = path.join(stage, check.asset.name);
    const result = await downloadVerified(
      {
        download: downloadToFile,
        sha256: sha256File,
        remove: async (target) => { await fs.promises.unlink(target); },
      },
      check,
      zipPath,
    );
    if (!result.ok) return { ok: false, error: result.error || '下载或校验失败', version: '', packDir: '' };

    const extractDir = path.join(stage, 'unpacked');
    await fs.promises.mkdir(extractDir, { recursive: true });
    // 用系统自带 tar（Windows 10+ 的 bsdtar 支持 zip），避免为一个解压再引入依赖
    await new Promise<void>((resolve, reject) => {
      execFile('tar', ['-xf', zipPath, '-C', extractDir], (err, _stdout, stderr) => {
        if (err) reject(new Error(`解压失败：${String(stderr || err.message).trim()}`));
        else resolve();
      });
    });
    const root = findPackRoot(extractDir);
    if (!root) throw new Error('这个专家团包里没有 pack.json，已放弃安装');

    const target = path.join(dataDir(), 'packs', check.latestVersion);
    await fs.promises.rm(target, { recursive: true, force: true });
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.cp(root, target, { recursive: true });

    writeSettings({ packDir: target });
    const installed = loadPack(target);
    if (!installed) {
      // 装上去读不出来就退回原来的专家团，避免用户打开应用发现专家团消失
      writeSettings({ packDir: previousDir });
      throw new Error(`新专家团 ${check.latestVersion} 无法加载，已回滚到 ${previousResolved || '原目录'}`);
    }
    await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => undefined);
    return {
      ok: true,
      version: check.latestVersion,
      packDir: target,
      displayName: installed.displayName,
      verified: result.verified,
      warning: result.verified ? '' : '该发布未提供 sha256，已安装但无法校验完整性',
    };
  } catch (err) {
    writeSettings({ packDir: previousDir });
    return { ok: false, error: (err as Error).message, version: '', packDir: '' };
  }
});

ipcMain.handle(CH_IPC.settingsTest, async (_event, payload: { kind: 'chat' | 'image' | 'ollama' | 'comfy' }) => {
  const cfg = chatConfig(dataDir());
  const settings = readSettings();

  if (payload.kind === 'ollama') {
    const base = (settings.ollamaUrl || '').replace(/\/+$/, '');
    if (!base) return { ok: false, msg: '未填写 Ollama 地址' };
    try {
      const res = await desktopFetch(`${base}/api/tags`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return { ok: false, msg: `Ollama 返回 ${res.status}` };
      const json = (await res.json()) as { models?: { name: string }[] };
      const names = (json.models || []).map((m) => m.name).slice(0, 4).join('、');
      return { ok: true, msg: `Ollama 可用，本地模型：${names || '（尚未拉取模型）'}` };
    } catch (err) {
      return { ok: false, msg: '连不上 Ollama：' + (err as Error).message };
    }
  }

  if (payload.kind === 'comfy') {
    const base = (settings.comfyUrl || '').replace(/\/+$/, '');
    if (!base) return { ok: false, msg: '未填写 ComfyUI 地址' };
    try {
      const res = await desktopFetch(`${base}/system_stats`, { signal: AbortSignal.timeout(4000) });
      return res.ok
        ? { ok: true, msg: 'ComfyUI 可用（可跑本地工作流出图）' }
        : { ok: false, msg: `ComfyUI 返回 ${res.status}` };
    } catch (err) {
      return { ok: false, msg: '连不上 ComfyUI：' + (err as Error).message };
    }
  }

  if (payload.kind === 'chat') {
    const base = (cfg.baseUrl || '').replace(/\/+$/, '');
    if (!cfg.apiKey) return { ok: false, msg: '未配置对话 API Key' };
    try {
      const res = await desktopFetch(`${base}/models`, { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
      return res.ok
        ? { ok: true, msg: `对话接口可用（${cfg.model}）` }
        : { ok: false, msg: `对话接口返回 ${res.status}` };
    } catch (err) {
      return { ok: false, msg: (err as Error).message };
    }
  }

  const base = (settings.imageBaseUrl || '').replace(/\/+$/, '');
  const key = settings.imageKey || cfg.apiKey || '';
  if (!base) return { ok: false, msg: '未填写图片接口地址' };
  if (!key) return { ok: false, msg: '未填写图片 API Key' };
  try {
    const res = await desktopFetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` } });
    return res.ok
      ? { ok: true, msg: `图片接口可用（${settings.imageModel}）` }
      : { ok: false, msg: `图片接口返回 ${res.status}` };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
});

interface GenerateRequest {
  id: string;
  prompt: string;
  size?: string;
  model?: string;
  negative?: string;
  seed?: number;
  /** 内部专用：指定输出目录与文件名（如风格缩略图），跳过项目 assets 与 touch */
  targetDir?: string;
  fileName?: string;
}

ipcMain.handle(CH_IPC.canvasImport, async (_event, payload: { id: string }) => {
  const result = await dialog.showOpenDialog({
    title: '选择图片、视频或音频加入画布',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '媒体', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mov', 'mp3', 'wav'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (result.canceled) return [];
  return copyIntoProject(payload.id, result.filePaths);
});

/** 拖拽或选择进来的文件，复制到项目 assets 并返回可渲染的路径 */
ipcMain.handle(CH_IPC.canvasAddPaths, (_event, payload: { id: string; paths: string[] }) => {
  return copyIntoProject(payload.id, payload.paths);
});

function copyIntoProject(id: string, files: string[]): { name: string; path: string; kind: 'image' | 'video' | 'audio' }[] {
  store().importFiles(id, files);
  const dir = path.join(store().dir(id), 'assets');
  const copied = files.map((file) => {
    const name = path.basename(file);
    const kind: 'image' | 'video' | 'audio' = /\.(mp3|wav)$/i.test(name) ? 'audio' : /\.(mp4|webm|mov)$/i.test(name) ? 'video' : 'image';
    return { name, kind, path: `file:///${path.join(dir, name).replace(/\\/g, '/')}` };
  });
  // 导入是批量动作：拷完才通知一次，别每文件弹一条
  if (copied.length) {
    notifier.notify({
      title: '素材导入完成',
      message: `${copied.length} 个文件已加入项目素材（${copied.slice(0, 3).map((item) => item.name).join('、')}${copied.length > 3 ? ' 等' : ''}）`,
      level: 'success',
      source: 'import',
    });
  }
  return copied;
}

/** 调 OpenAI 兼容的 /images/generations，兼容 size / image_size 两种参数风格 */
async function generateImageToAssets(
  req: GenerateRequest,
): Promise<{ ok: boolean; name?: string; path?: string; error?: string }> {
  const settings = readSettings();
  const base = (settings.imageBaseUrl || '').replace(/\/+$/, '');
  const key = settings.imageKey || process.env.AGENT_API_KEY || '';
  if (!base) return { ok: false, error: '未配置图片接口地址，去设置里填 Base URL' };
  if (!key) return { ok: false, error: '未配置图片 API Key，去设置里填' };

  const model = req.model || settings.imageModel;
  const size = req.size || settings.imageSize || '1024x1024';
  const prompt = settings.removeWatermark
    ? `${req.prompt}\n\n画面中不出现水印、台标、品牌标志或签名。`
    : req.prompt;
  // 负向提示词 / 种子：仅在选择时附加，失败时再退回不带扩展参数的请求
  const extras: Record<string, unknown> = {};
  if (req.negative && req.negative.trim()) extras.negative_prompt = req.negative.trim();
  if (typeof req.seed === 'number' && Number.isFinite(req.seed)) extras.seed = Math.floor(req.seed);
  const plain: Record<string, unknown>[] = [
    { model, prompt, n: 1, size },
    { model, prompt, batch_size: 1, image_size: size },
  ];
  const bodies: Record<string, unknown>[] = plain.map((body) => ({ ...body, ...extras }));
  if (Object.keys(extras).length) bodies.push(...plain);

  let lastError = '';
  for (const body of bodies) {
    try {
      const res = await desktopFetch(`${base}/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        lastError = `${res.status} ${(await res.text()).slice(0, 300)}`;
        continue;
      }
      const json = (await res.json()) as {
        data?: { url?: string; b64_json?: string }[];
        images?: { url?: string }[];
        image?: string;
      };
      const item = (json.data?.[0] ?? json.images?.[0]) as { url?: string; b64_json?: string } | undefined;
      const url = item?.url;
      const b64 = item?.b64_json;

      const assetsDir = req.targetDir || path.join(store().dir(req.id), 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      const name = req.fileName || `gen-${Date.now()}.png`;
      const target = path.join(assetsDir, name);

      if (b64) {
        fs.writeFileSync(target, Buffer.from(b64, 'base64'));
      } else if (url) {
        const img = await desktopFetch(url);
        const buf = Buffer.from(new Uint8Array(await img.arrayBuffer()));
        fs.writeFileSync(target, buf);
      } else {
        lastError = '接口返回里没有图片数据';
        continue;
      }
      if (!req.targetDir) store().touch(req.id);
      return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}` };
    } catch (err) {
      lastError = (err as Error).message;
    }
  }
  return { ok: false, error: lastError || '生成失败' };
}

ipcMain.handle(CH_IPC.canvasGenerate, (_event, req: GenerateRequest) => generateImageToAssets(req));

/** 项目素材根目录，删除/读取都限定在这里，避免误删用户其它文件 */
function projectsRoot(): string {
  return path.resolve(path.join(dataDir(), 'projects')) + path.sep;
}

ipcMain.handle(CH_IPC.assetsList, () => {
  const rows = store().allAssets();
  const total = rows.reduce((sum, r) => sum + r.size, 0);
  return { rows, total };
});

ipcMain.handle(CH_IPC.assetsDupes, () => store().duplicates());

ipcMain.handle(CH_IPC.assetsDelete, (_event, payload: { paths: string[] }) => {
  const root = projectsRoot();
  let removed = 0;
  for (const target of payload.paths) {
    const full = path.resolve(target);
    if (!full.startsWith(root)) continue;
    try {
      fs.rmSync(full, { force: true });
      removed++;
    } catch {
      // 忽略单个删除失败
    }
  }
  return { removed };
});

ipcMain.handle(CH_IPC.assetsReveal, (_event, payload: { path: string }) => {
  shell.showItemInFolder(payload.path);
  return { ok: true };
});

/* ── 技能库：skills/<id>/SKILL.md ── */
ipcMain.handle(CH_IPC.skillsLibList, () => skillLib().list());

ipcMain.handle(CH_IPC.skillsLibRead, (_event, payload: { id: string }) => skillLib().read(payload.id));

ipcMain.handle(
  'skills:lib:save',
  (_event, payload: { id?: string; name: string; desc?: string; body?: string; enabled?: boolean }) =>
    skillLib().save(payload),
);

ipcMain.handle(CH_IPC.skillsLibToggle, (_event, payload: { id: string; enabled: boolean }) =>
  skillLib().setEnabled(payload.id, payload.enabled),
);

ipcMain.handle(CH_IPC.skillsLibDelete, (_event, payload: { id: string }) => ({ ok: skillLib().remove(payload.id) }));

ipcMain.handle(CH_IPC.skillsLibImport, async () => {
  const result = await dialog.showOpenDialog({
    title: '选择技能文件（SKILL.md）',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (result.canceled || !result.filePaths.length) return [];
  return result.filePaths.map((file) => skillLib().importFrom(file));
});

ipcMain.handle(CH_IPC.skillsLibOpen, () => shell.openPath(path.join(dataDir(), 'skills')));

/* ── 指令总线：Agent 与应用共用同一套动作 ── */
function actionHost(log: (line: string) => void): ActionHost {
  return {
    store: store(),
    log,
    aiJson: (req) => aiJsonCall(req.projectId, req.system, req.prompt),
    generateImage: (req) => generateImageToAssets(req),
    editImage: (req) => editImageFile(req),
    exportVideo: (req) => exportTimeline(req, log),
  };
}

ipcMain.handle(CH_IPC.appActions, () => bus.list());

ipcMain.handle(CH_IPC.appRun, async (event, payload: { action: string; args?: Record<string, unknown> }) => {
  const log = (line: string): void => event.sender.send(CH_IPC.appLog, line);
  return bus.run(payload.action, payload.args || {}, actionHost(log));
});

ipcMain.handle(CH_IPC.appUndo, () => bus.undo());

/* ── Hermes：自然语言指令入口 ── */
ipcMain.handle(CH_IPC.hermesIntents, () => hermes.intents());

ipcMain.handle(CH_IPC.hermesDispatch, async (event, payload: { intent: string; projectId?: string }) => {
  const log = (line: string): void => event.sender.send(CH_IPC.appLog, line);
  return hermes.dispatch(payload.intent, payload.projectId, actionHost(log));
});

ipcMain.handle(CH_IPC.hermesLog, () => hermes.log());

/* ── 口型对齐：按音频能量生成逐帧口型关键帧（帧基与时间线 fps 一致） ── */
ipcMain.handle(
  'lip:build',
  (_event, payload: { id: string; file: string; start?: number; fps?: number; maxSeconds?: number }) => {
    try {
      if (!payload.file || !fs.existsSync(payload.file)) return { ok: false, error: '音频文件不存在' };
      const fps = Math.min(60, Math.max(12, Math.round(payload.fps || 24)));
      const sampleRate = 8000;
      const limit = Math.min(120, Math.max(1, payload.maxSeconds || 30));
      const pcm = spawnSync(
        'ffmpeg',
        ['-v', 'error', '-i', payload.file, '-t', String(limit), '-f', 's16le', '-ac', '1', '-ar', String(sampleRate), '-'],
        { maxBuffer: 256 * 1024 * 1024 },
      );
      if (pcm.status !== 0 || !pcm.stdout || !pcm.stdout.length) {
        return { ok: false, error: '音频解码失败' };
      }
      const buffer = pcm.stdout;
      const perFrame = Math.round(sampleRate / fps);
      const rmsList: number[] = [];
      let peak = 0;
      for (let offset = 0; offset < buffer.length; offset += perFrame * 2) {
        const count = Math.min(perFrame, Math.floor((buffer.length - offset) / 2));
        let sum = 0;
        for (let i = 0; i < count; i += 1) {
          const value = buffer.readInt16LE(offset + i * 2) / 32768;
          sum += value * value;
        }
        const rms = Math.sqrt(sum / Math.max(1, count));
        rmsList.push(rms);
        if (rms > peak) peak = rms;
      }
      const scale = peak > 0 ? 1 / peak : 0;
      const frames = rmsList.map((rms, frame) => {
        const open = Math.min(1, Math.round(rms * scale * 100) / 100);
        const shape = open < 0.12 ? 'closed' : open < 0.35 ? 'small' : open < 0.7 ? 'medium' : 'wide';
        return { frame, time: Math.round((frame / fps) * 1000) / 1000, open, shape };
      });
      const doc = {
        fps,
        source: path.basename(payload.file),
        start: Number(payload.start) || 0,
        createdAt: new Date().toISOString(),
        frames,
      };
      const target = path.join(store().dir(payload.id), 'lipsync.json');
      fs.writeFileSync(target, JSON.stringify(doc, null, 2), 'utf8');
      return { ok: true, frames: frames.length, fps, data: frames, path: target };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },
);

/* ── 技能脚本：专家包 scripts/*.py ── */
function readScriptDescription(file: string): string {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const hit = text.match(/"""([\s\S]*?)"""/);
    if (hit) {
      const line = hit[1]
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .find((s) => !/^[—\-=_]+$/.test(s));
      if (line) return line.slice(0, 120);
    }
    return 'Python 脚本';
  } catch {
    return 'Python 脚本';
  }
}

ipcMain.handle(CH_IPC.skillsList, () => {
  const packDir = packDirResolved();
  if (!packDir) {
    return { dir: '', scripts: [] as { name: string; desc: string; size: number; internal: boolean }[] };
  }
  const dir = path.join(packDir, 'scripts');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.py'));
  } catch {
    return { dir, scripts: [] as { name: string; desc: string; size: number; internal: boolean }[] };
  }
  const scripts = names
    .sort()
    .map((name) => {
      const full = path.join(dir, name);
      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        size = 0;
      }
      return { name, desc: readScriptDescription(full), size, internal: name.startsWith('_') };
    });
  return { dir, scripts };
});

function tokenizeArgs(input: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return out.filter((s) => s.length > 0);
}

interface SkillRunRequest {
  script: string;
  args?: string;
  projectId?: string;
}

ipcMain.handle(CH_IPC.skillsRun, (event, payload: SkillRunRequest) => {
  return new Promise<{ ok: boolean; code: number | null; output: string }>((resolve) => {
    const packDir = packDirResolved();
    if (!packDir) {
      resolve({ ok: false, code: null, output: '未找到专家包目录，无法运行脚本' });
      return;
    }
    const scriptsDir = path.resolve(path.join(packDir, 'scripts'));
    const name = path.basename(payload.script || '');
    const full = path.join(scriptsDir, name);
    if (!name.endsWith('.py') || !full.startsWith(scriptsDir + path.sep) || !fs.existsSync(full)) {
      resolve({ ok: false, code: null, output: '脚本不存在：' + name });
      return;
    }
    let cwd = scriptsDir;
    // 项目级脚本用项目目录当工作目录，包级自检脚本留在包内
    const projectScoped = new Set(['qc_assert.py', 'calc_cost.py', 'evaluate_project.py', 'audit_evidence.py', '_audit4.py']);
    if (payload.projectId && projectScoped.has(name)) {
      const projectDir = store().dir(payload.projectId);
      if (fs.existsSync(projectDir)) cwd = projectDir;
    }
    const sender = event.sender;
    const run = (bin: string): Promise<{ ok: boolean; code: number | null; output: string }> =>
      new Promise((done) => {
        const args = [full, ...tokenizeArgs(payload.args || '')];
        const child = spawn(bin, args, {
          cwd,
          windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
        });
        let output = '';
        const push = (chunk: Buffer): void => {
          const text = chunk.toString('utf8');
          output += text;
          if (output.length > 200000) output = output.slice(-200000);
          sender.send(CH_IPC.skillsLog, text);
        };
        child.stdout.on('data', push);
        child.stderr.on('data', push);
        child.on('error', (err) => {
          done({ ok: false, code: null, output: output + '\n' + err.message });
        });
        child.on('close', (code) => {
          done({ ok: code === 0, code, output });
        });
      });

    run('python')
      .then((res) => {
        if (res.code !== null || !/ENOENT/.test(res.output)) return res;
        return run('py');
      })
      .then(resolve)
      .catch((err) => resolve({ ok: false, code: null, output: String(err && err.message ? err.message : err) }));
  });
});

/* ── 本地媒体能力：Edge-TTS 配音 / faster-whisper 字幕 ── */
function mediaScript(name: string): string {
  const devPath = path.join(app.getAppPath(), 'scripts', 'media', name);
  if (fs.existsSync(devPath)) return devPath;
  return path.join(process.resourcesPath, 'media', name);
}

/** 本地 ASR 模型目录：优先已安装能力包，其次打包内置，最后开发态 assets；都没有返回空串（回落在线 small） */
function asrModelDir(): string {
  const candidates = buildCandidates({
    dataDir: dataDir(),
    packId: 'asr',
    entry: 'faster-whisper-small',
    resourcesPath: process.resourcesPath || '',
    appPath: app.getAppPath(),
    legacySubdir: 'asr',
  });
  return pickModelDir(candidates);
}

/** 内置兜底音色（离线或未装 edge-tts 时使用），含哈萨克语 / 蒙古语 / 朝鲜语 */
const TTS_VOICES: { id: string; locale: string; gender: string; name: string }[] = [
  { id: 'zh-CN-XiaoxiaoNeural', locale: 'zh-CN', gender: 'Female', name: '晓晓 · 女声（温柔）' },
  { id: 'zh-CN-XiaoyiNeural', locale: 'zh-CN', gender: 'Female', name: '晓伊 · 女声（活泼）' },
  { id: 'zh-CN-YunxiNeural', locale: 'zh-CN', gender: 'Male', name: '云希 · 男声（青年）' },
  { id: 'zh-CN-YunjianNeural', locale: 'zh-CN', gender: 'Male', name: '云健 · 男声（浑厚）' },
  { id: 'zh-CN-YunyangNeural', locale: 'zh-CN', gender: 'Male', name: '云扬 · 男声（播音）' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', locale: 'zh-CN-liaoning', gender: 'Female', name: '晓北 · 东北女声' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', locale: 'zh-CN-shaanxi', gender: 'Female', name: '晓妮 · 陕西女声' },
  { id: 'zh-HK-HiuMaanNeural', locale: 'zh-HK', gender: 'Female', name: '曉曼 · 粤语女声' },
  { id: 'zh-TW-HsiaoChenNeural', locale: 'zh-TW', gender: 'Female', name: '曉臻 · 台湾女声' },
  { id: 'en-US-AriaNeural', locale: 'en-US', gender: 'Female', name: 'Aria · 英文女声' },
  { id: 'kk-KZ-AigulNeural', locale: 'kk-KZ', gender: 'Female', name: 'Aigul · 哈萨克语女声' },
  { id: 'kk-KZ-DauletNeural', locale: 'kk-KZ', gender: 'Male', name: 'Daulet · 哈萨克语男声' },
  { id: 'mn-MN-YesuiNeural', locale: 'mn-MN', gender: 'Female', name: 'Yesui · 蒙古语女声' },
  { id: 'mn-MN-BataaNeural', locale: 'mn-MN', gender: 'Male', name: 'Bataa · 蒙古语男声' },
  { id: 'ko-KR-SunHiNeural', locale: 'ko-KR', gender: 'Female', name: 'SunHi · 朝鲜语女声' },
];

const LANG_LABELS: Record<string, string> = {
  'zh-CN': '普通话',
  'zh-CN-liaoning': '东北话',
  'zh-CN-shaanxi': '陕西话',
  'zh-HK': '粤语',
  'zh-TW': '台湾国语',
  'en-US': '英语',
  'en-GB': '英语',
  'kk-KZ': '哈萨克语',
  'mn-MN': '蒙古语',
  'ko-KR': '朝鲜语',
};

interface TtsVoice {
  id: string;
  name: string;
  locale: string;
  langLabel: string;
  gender: string;
}

function langLabelOf(locale: string): string {
  return LANG_LABELS[locale] || locale || '其他';
}

function voiceDisplayName(id: string, locale: string, gender: string): string {
  const known = TTS_VOICES.find((item) => item.id === id);
  if (known) return known.name;
  const bare = id.split('-').slice(2).join('-').replace(/Neural$/, '');
  const genderLabel = /female/i.test(gender) ? '女声' : /male/i.test(gender) ? '男声' : '';
  return `${bare} · ${langLabelOf(locale)}${genderLabel}`;
}

function voicesCacheFile(): string {
  return path.join(dataDir(), 'tts-voices.json');
}

function readVoicesCache(): { voices: TtsVoice[]; updatedAt: string } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(voicesCacheFile(), 'utf8').replace(/^\uFEFF/, '')) as {
      voices?: TtsVoice[];
      updatedAt?: string;
    };
    if (Array.isArray(raw.voices) && raw.voices.length) return { voices: raw.voices, updatedAt: raw.updatedAt || '' };
  } catch {
    // 无缓存或损坏，走实时拉取
  }
  return null;
}

function builtinVoices(): TtsVoice[] {
  return TTS_VOICES.map((item) => ({
    id: item.id,
    name: item.name,
    locale: item.locale,
    langLabel: langLabelOf(item.locale),
    gender: item.gender,
  }));
}

/** 实时拉取 Edge-TTS 全部音色并写入缓存；失败抛出真实错误由调用方兜底 */
async function fetchEdgeVoices(): Promise<TtsVoice[]> {
  const res = await spawnPython(mediaScript('voices.py'), ['--list'], 'audio:log', { send: () => {} });
  if (!res.ok) throw new Error(res.output.slice(-300) || '获取音色失败');
  const line = res.output
    .split(/\r?\n/)
    .reverse()
    .find((text) => text.trim().startsWith('['));
  if (!line) throw new Error('音色列表为空');
  const list = JSON.parse(line) as { id: string; locale: string; gender: string }[];
  const voices = list
    .filter((item) => item.id)
    .map((item) => ({
      id: item.id,
      name: voiceDisplayName(item.id, item.locale, item.gender),
      locale: item.locale,
      langLabel: langLabelOf(item.locale),
      gender: item.gender,
    }));
  if (!voices.length) throw new Error('音色列表为空');
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(voicesCacheFile(), JSON.stringify({ updatedAt: new Date().toISOString(), voices }, null, 2), 'utf8');
  return voices;
}

function voicesPayload(voices: TtsVoice[], source: 'edge' | 'builtin', updatedAt: string) {
  const counter = new Map<string, number>();
  for (const voice of voices) counter.set(voice.locale, (counter.get(voice.locale) || 0) + 1);
  return {
    voices,
    langs: [...counter.entries()]
      .map(([locale, count]) => ({ locale, label: langLabelOf(locale), count }))
      .sort((a, b) => b.count - a.count),
    source,
    updatedAt,
  };
}

ipcMain.handle(CH_IPC.ttsVoices, async () => {
  const cached = readVoicesCache();
  if (cached) return voicesPayload(cached.voices, 'edge', cached.updatedAt);
  try {
    const voices = await fetchEdgeVoices();
    return voicesPayload(voices, 'edge', new Date().toISOString());
  } catch {
    return voicesPayload(builtinVoices(), 'builtin', '');
  }
});

ipcMain.handle(CH_IPC.ttsVoicesRefresh, async () => {
  try {
    const voices = await fetchEdgeVoices();
    return voicesPayload(voices, 'edge', new Date().toISOString());
  } catch (err) {
    const cached = readVoicesCache();
    const fallback = cached
      ? voicesPayload(cached.voices, 'edge', cached.updatedAt)
      : voicesPayload(builtinVoices(), 'builtin', '');
    return { ...fallback, error: (err as Error).message };
  }
});

function spawnPython(
  script: string,
  args: string[],
  channel: string,
  sender: { send: (channel: string, payload: unknown) => void },
): Promise<{ ok: boolean; code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn('python', [script, ...args], {
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        // 国内网络直连 HuggingFace 常常超时，默认走镜像
        HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
      },
    });
    let output = '';
    const push = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      output += text;
      if (output.length > 200000) output = output.slice(-200000);
      sender.send(channel, text);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => resolve({ ok: false, code: null, output: output + '\n' + err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, code, output }));
  });
}

/** 把本地语音识别的原始输出翻成可操作提示；原始尾行保留，便于继续排查 */
function explainAsrError(output: string): string {
  const text = String(output || '');
  const tail = text.trim().split('\n').filter(Boolean).slice(-1)[0] || '';
  if (/No module named ['"]faster_whisper['"]/i.test(text)) {
    return '未安装 faster-whisper，执行 pip install faster-whisper 后重试';
  }
  if (/LocalEntryNotFoundError|couldn't connect|requires? internet|Max retries|ConnectionError|timed out/i.test(text)) {
    return `本地语音识别模型未下载，需联网一次自动下载（约 480MB，默认走 hf-mirror 镜像）${tail ? `｜原始末行：${tail}` : ''}`;
  }
  if (/ffmpeg/i.test(text)) return `未找到 ffmpeg，请安装后重试${tail ? `｜原始末行：${tail}` : ''}`;
  if (/CUDA|cuDNN|cublas/i.test(text)) return `GPU 推理不可用：${tail || text.slice(-200)}`;
  return tail ? `识别脚本报错：${tail}` : '识别脚本无任何输出';
}

ipcMain.handle(
  'tts:speak',
  async (
    event,
    payload: { projectId?: string; text: string; voice?: string; rate?: string; volume?: string },
  ) => {
    if (!payload.text.trim()) return { ok: false, error: '文本为空' };
    // 语速 / 音量按 Edge-TTS 的 ±百分比格式校验，非法值回落到 +0%
    const percent = (value: string | undefined) => (/^[+-]\d{1,3}%$/.test(String(value || '')) ? String(value) : '+0%');
    const dir = payload.projectId
      ? path.join(store().dir(payload.projectId), 'audio')
      : path.join(dataDir(), 'audio');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    const textFile = path.join(dir, `tts-${stamp}.txt`);
    const outFile = path.join(dir, `tts-${stamp}.mp3`);
    fs.writeFileSync(textFile, payload.text, 'utf8');
    const res = await spawnPython(
      mediaScript('tts.py'),
      [
        '--text-file', textFile,
        '--voice', payload.voice || 'zh-CN-XiaoxiaoNeural',
        '--rate', percent(payload.rate),
        '--volume', percent(payload.volume),
        '--out', outFile,
      ],
      'audio:log',
      event.sender,
    );
    fs.rmSync(textFile, { force: true });
    if (res.ok && fs.existsSync(outFile)) {
      return {
        ok: true,
        path: `file:///${outFile.replace(/\\/g, '/')}`,
        raw: outFile,
        name: path.basename(outFile),
      };
    }
    return { ok: false, error: res.output.slice(-500) || '配音失败' };
  },
);

/* ── 云端音乐 / 音效生成：读音乐槽位配置，产物落盘到项目 audio 目录 ── */
ipcMain.handle(
  'audio:generate',
  async (
    _event,
    payload: { projectId?: string; prompt: string; seconds?: number; kind?: 'music' | 'sfx' },
  ) => {
    const config: ApiEndpointConfig | undefined = readSettings().apiConfigs?.music;
    const outDir = payload.projectId
      ? path.join(store().dir(payload.projectId), 'audio')
      : path.join(dataDir(), 'audio');
    const result = await generateAudio(config, payload, { outDir, fetchImpl: desktopFetch as typeof fetch });
    if (result.ok && payload.projectId) {
      try {
        store().touch(payload.projectId);
      } catch {
        /* 项目已被删除时忽略，产物仍已落盘 */
      }
    }
    return result;
  },
);

/* ── 子进程能力桥（Python / ffmpeg） ── */
/**
 * Python 通道：OTIO 与 Silero VAD 共用同一个执行器。
 * 两种调用形态都要支持：`python -c "..."`（能力探测）与 `python <脚本> --input ...`（执行）。
 */
const runPython = (args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; error?: string }> =>
  new Promise((resolve) => {
    const head = String(args[0] || '');
    // 首参是选项时不能当成脚本路径去补 resources/media 前缀，否则探测永远失败、能力永远用不上
    const isOption = head.startsWith('-');
    const scriptArg = isOption
      ? ''
      : fs.existsSync(head)
        ? head
        : path.join(process.resourcesPath || '', 'media', path.basename(head));
    const finalArgs = isOption ? args : [scriptArg, ...args.slice(1)];
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (payload: { ok: boolean; stdout: string; error?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const child = spawn('python', finalArgs, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 进程可能已退出 */ }
      finish({ ok: false, stdout, error: `调用超时（${timeoutMs}ms）` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') });
    child.on('error', (err) => finish({ ok: false, stdout, error: `无法启动 python：${err.message}` }));
    child.on('close', (code) => finish({
      ok: code === 0,
      stdout,
      error: code === 0 ? undefined : (stderr || stdout).slice(-400) || `python 退出码 ${code}`,
    }));
  });

/* ── OpenTimelineIO：未装 opentimelineio 时 editProject 自动回落原生解析 ── */
configureOtio(runPython);

/* ── VAD：内置 silero ONNX 优先，其次 Python silero，最后 ffmpeg silencedetect ── */
configureVad({
  python: runPython,
  ffmpeg: async (args) => {
    const lines: string[] = [];
    const ok = await runFfmpeg(args, (line) => lines.push(line));
    return { ok, stdout: '', stderr: lines.join('\n') };
  },
});
// VAD 用内置 wasm 运行时（随包进 resources/ort-wasm），不依赖「AI 推理运行时」能力包；
// 加载失败时 detectSpeechOnnx 会如实报错，智能切分自动退回 ffmpeg 兜底
configureVadOnnx({});

/* ── 缩略图缓存：主进程算一次落盘，渲染层只读小图（并发受控，缓存有体积上限） ── */
configureThumbs({
  cacheDir: path.join(app.getPath('userData'), 'thumb-cache'),
  concurrency: 4,
  maxEdge: 640,
  quality: 4,
  maxBytes: 512 * 1024 * 1024,
  ffmpeg: async (args, timeoutMs) => {
    const lines: string[] = [];
    const ok = await runFfmpeg(args, (line) => lines.push(line), undefined, timeoutMs);
    return { ok, logs: lines };
  },
});

/* ── 统一 ASR：把本地 faster-whisper 通道交给 asrKit，工具层与界面共用同一条链路 ──
   注入而非写死：asrKit 不依赖 Electron，模型定位（能力包/内置/开发态）与 Python 执行留在主进程。 */
configureAsr({
  modelDir: asrModelDir,
  fasterWhisper: async (input, outSrt, model, language) => {
    const res = await spawnPython(
      mediaScript('asr.py'),
      ['--input', input, '--out', outSrt, '--model', model, '--language', language],
      'audio:log',
      { send: () => {} },
    );
    return { ok: res.ok, logs: [String(res.output || '').slice(-400)] };
  },
});

ipcMain.handle(
  'asr:run',
  async (
    event,
    payload: { projectId?: string; file: string; model?: string; language?: string },
  ) => {
    if (!fs.existsSync(payload.file)) return { ok: false, error: '文件不存在' };
    const dir = payload.projectId ? store().dir(payload.projectId) : path.join(dataDir(), 'subtitles');
    fs.mkdirSync(dir, { recursive: true });
    const outFile = path.join(dir, `字幕-${Date.now()}.srt`);
    const res = await spawnPython(
      mediaScript('asr.py'),
      [
        '--input', payload.file,
        '--out', outFile,
        '--model', payload.model && payload.model !== 'small' ? payload.model : (asrModelDir() || 'small'),
        '--language', payload.language || 'zh',
      ],
      'audio:log',
      event.sender,
    );
    if (res.ok && fs.existsSync(outFile)) {
      return {
        ok: true,
        path: `file:///${outFile.replace(/\\/g, '/')}`,
        raw: outFile,
        name: path.basename(outFile),
        srt: fs.readFileSync(outFile, 'utf8'),
      };
    }
    return { ok: false, error: res.output.slice(-600) || '识别失败' };
  },
);

/* ── 3D 舞台首页语音输入：录音字节落临时文件后复用本地 faster-whisper ── */
ipcMain.handle(
  'stage:asr',
  async (event, payload: { audio: string; mime?: string; language?: string }) => {
    const base64 = String(payload?.audio || '').replace(/^data:[^,]*,/, '');
    if (!base64) return { ok: false, error: '没有收到录音数据' };
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length < 2048) return { ok: false, error: '录音太短（不足 2KB），请按住多说几个字' };
    const dir = path.join(dataDir(), 'stage-asr');
    fs.mkdirSync(dir, { recursive: true });
    const ext = /wav/i.test(String(payload.mime || '')) ? 'wav' : 'webm';
    const src = path.join(dir, `voice-${Date.now()}.${ext}`);
    const srt = path.join(dir, `voice-${Date.now()}.srt`);
    fs.writeFileSync(src, buffer);
    try {
      const res = await spawnPython(
        mediaScript('asr.py'),
        ['--input', src, '--out', srt, '--model', asrModelDir() || 'small', '--language', payload.language || 'zh'],
        'audio:log',
        event.sender,
      );
      if (!res.ok || !fs.existsSync(srt)) return { ok: false, error: explainAsrError(res.output) };
      // 只要纯文本：去掉序号行与时间轴行
      const text = fs
        .readFileSync(srt, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() && !/^\d+$/.test(line.trim()) && !/-->/.test(line))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return { ok: false, error: '识别结果为空，换个安静环境再说一次' };
      return { ok: true, text };
    } finally {
      fs.rmSync(src, { force: true });
    }
  },
);

/* ── 时间线导出成片 ── */
interface ExportItem {
  path: string;
  kind: 'image' | 'video';
  duration?: number;
  start?: number;
  /** 在时间线上的起点（秒），有重叠时走 xfade 转场合成 */
  at?: number;
  xfade?: { type: string; duration: number };
}

interface ExportAudio {
  path: string;
  volume?: number;
  /** 时间线起点（秒），用于把音频按片段位置延后混入 */
  start?: number;
  /** 片段时长（秒），只取音频开头这么长 */
  duration?: number;
}

interface ExportRequest {
  id: string;
  items: ExportItem[];
  size?: string;
  fps?: number;
  audio?: string;
  audioVolume?: number;
  audios?: ExportAudio[];
  subtitle?: string;
  fade?: boolean;
  /** 画质：CRF 数值档（18/23/28）与 x264 preset，直接决定成片体积 */
  crf?: number;
  preset?: string;
  /** 输出容器：mp4（默认）或 gif（两遍调色板法） */
  format?: 'mp4' | 'gif';
  gif?: { fps?: number; width?: number; loop?: boolean };
}

function runFfmpeg(args: string[], onLog: (line: string) => void, cwd?: string, timeoutMs?: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, cwd });
    activeFfmpeg = child;
    // 可选超时：只杀自己这一个子进程，避免缩略图这类短任务挂死时留孤儿进程
    const timer = timeoutMs && timeoutMs > 0
      ? setTimeout(() => {
        onLog(`ffmpeg 超时（${timeoutMs}ms），已终止`);
        try { child.kill() } catch { /* 进程可能已退出 */ }
      }, timeoutMs)
      : null;
    const push = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim()) onLog(line.trim());
      }
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('close', () => { if (timer) clearTimeout(timer); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      activeFfmpeg = null;
      onLog('ffmpeg 启动失败：' + err.message);
      resolve(false);
    });
    child.on('close', (code) => {
      activeFfmpeg = null;
      resolve(code === 0);
    });
  });
}

ipcMain.handle(CH_IPC.mediaPick, async (_event, payload: { kind: 'audio' | 'subtitle' | 'av' | 'image' }) => {
  const isAudio = payload.kind === 'audio';
  const isSubtitle = payload.kind === 'subtitle';
  const isImage = payload.kind === 'image';
  const result = await dialog.showOpenDialog({
    title: isAudio
      ? '选择背景音乐或配音'
      : isSubtitle
        ? '选择字幕文件'
        : isImage
          ? '选择参考图'
          : '选择视频或音频',
    properties: ['openFile'],
    filters: isAudio
      ? [{ name: '音频', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'] }]
      : isSubtitle
        ? [{ name: '字幕', extensions: ['srt', 'ass', 'vtt'] }]
        : isImage
          ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
          : [{ name: '音视频', extensions: ['mp4', 'mov', 'mkv', 'webm', 'mp3', 'wav', 'm4a', 'aac', 'flac'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return { path: result.filePaths[0], name: path.basename(result.filePaths[0]) };
});

/** 用 ffprobe 读时长，混音时按画面长度截断，避免 -shortest 把成片剪短 */
function probeSeconds(file: string): number {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { encoding: 'utf8' },
    );
    const value = parseFloat(out.trim());
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * 异步版 probe：导出时每段素材都要读一次时长，同步版会阻塞主进程，
 * 导出期间界面与 IPC 都会卡。数值来源仍是 ffprobe 实测，与同步版完全一致。
 * 缓存键带文件大小与修改时间，文件被覆盖时会自动重新探测。
 */
const probeCache = new Map<string, { key: string; seconds: number }>();

async function probeSecondsAsync(file: string): Promise<number> {
  let stamp = '';
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return probeSeconds(file);
  }
  const hit = probeCache.get(file);
  if (hit && hit.key === stamp) return hit.seconds;
  const seconds = await new Promise<number>((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          resolve(0);
          return;
        }
        const value = parseFloat(String(stdout).trim());
        resolve(Number.isFinite(value) && value > 0 ? value : 0);
      },
    );
  });
  probeCache.set(file, { key: stamp, seconds });
  return seconds;
}

/** 单条音轨滤镜链：先按片段时长裁剪，再调音量，最后按时间线位置延后 */
function audioChain(track: ExportAudio): string {
  const parts: string[] = [];
  if (track.duration && track.duration > 0) {
    parts.push(`atrim=0:${track.duration.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
  }
  const volume = Math.min(2, Math.max(0, track.volume ?? 1));
  parts.push(`volume=${volume}`);
  if (track.start && track.start > 0) {
    const ms = Math.round(track.start * 1000);
    parts.push(`adelay=${ms}|${ms}`);
  }
  return parts.join(',');
}

/** 剪映/ffmpeg 的转场名对应关系 */
function xfadeName(type?: string): string {
  if (type === 'fadeblack') return 'fadeblack';
  if (type === 'wipeleft') return 'wipeleft';
  if (type === 'wiperight') return 'wiperight';
  if (type === 'circleopen') return 'circleopen';
  return 'fade';
}

async function exportTimeline(
  payload: ExportRequest,
  log: (line: string) => void,
): Promise<{ ok: boolean; path?: string; dir?: string; error?: string }> {
  if (!payload.items.length) return { ok: false, error: '没有可导出的图片或视频' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };

  const dir = path.join(store().dir(payload.id), 'exports');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, 'tmp-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });

  // 画质档：CRF 越小越清晰、体积越大；preset 与画质同档位一起给出
  const crf = Math.min(51, Math.max(0, Math.round(Number(payload.crf) || 23)));
  const preset = /^(ultrafast|superfast|veryfast|faster|fast|medium|slow|slower|veryslow)$/.test(
    String(payload.preset || ''),
  )
    ? String(payload.preset)
    : 'medium';
  const qualityArgs = ['-crf', String(crf), '-preset', preset];
  log(`画质：CRF ${crf} · preset ${preset}`);

  const [w, h] = (payload.size || '1280x720').split('x').map((n) => parseInt(n, 10) || 0);
  const W = w || 1280;
  const H = h || 720;
  const fps = payload.fps || 30;
  const baseVf = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;

  const clips: string[] = [];
  const durations: number[] = [];
  const hasAt = payload.items.every((item) => typeof item.at === 'number');
  let overlaps: number[] = [];
  const xfadeMode = hasAt && payload.items.length > 1;
  try {
    for (let i = 0; i < payload.items.length; i++) {
      const item = payload.items[i];
      const clip = path.join(tmp, `clip-${String(i).padStart(3, '0')}.mp4`);
      log(`[${i + 1}/${payload.items.length}] ${item.kind === 'image' ? '转图片' : '转视频'}：${path.basename(item.path)}`);
      let args: string[];
      if (item.kind === 'image') {
        const seconds = Math.min(20, Math.max(0.2, item.duration || 1.5));
        let vf = baseVf;
        if (payload.fade && !xfadeMode && seconds > 0.8) {
          vf += `,fade=t=in:st=0:d=0.3,fade=t=out:st=${(seconds - 0.3).toFixed(2)}:d=0.3`;
        }
        args = [
          '-y', '-loop', '1',
          '-t', String(seconds),
          '-i', item.path,
          '-vf', vf, '-r', String(fps),
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...qualityArgs, '-an', clip,
        ];
      } else {
        const trim: string[] = [];
        if (item.start && item.start > 0) trim.push('-ss', String(item.start));
        if (item.duration && item.duration > 0) trim.push('-t', String(item.duration));
        args = [
          '-y', ...trim, '-i', item.path,
          '-vf', baseVf, '-r', String(fps),
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...qualityArgs, '-an', clip,
        ];
      }
      const ok = await runFfmpeg(args, log);
      if (!ok) throw new Error('片段转码失败：' + path.basename(item.path));
      clips.push(clip);
      durations.push((await probeSecondsAsync(clip)) || item.duration || 1.5);
    }

    if (xfadeMode) {
      for (let i = 1; i < payload.items.length; i++) {
        const prev = payload.items[i - 1];
        const cur = payload.items[i];
        overlaps.push(Math.max(0, (prev.at || 0) + durations[i - 1] - (cur.at || 0)));
      }
      const anyOverlap = overlaps.some((value) => value > 0.02);
      if (anyOverlap) {
        log('应用转场（xfade 合成）…');
        const args: string[] = ['-y'];
        for (const clip of clips) args.push('-i', clip);
        const parts: string[] = [];
        let accumulated = durations[0];
        let lastLabel = '[0:v]';
        for (let i = 1; i < clips.length; i++) {
          const boundary = Math.min(overlaps[i - 1] || 0, durations[i - 1] - 0.1, durations[i] - 0.1);
          const dur = Math.max(0.04, boundary);
          const type = xfadeName(payload.items[i].xfade?.type);
          const offset = Math.max(0, accumulated - dur);
          const label = `[v${i}]`;
          parts.push(
            `${lastLabel}[${i}:v]xfade=transition=${type}:duration=${dur.toFixed(3)}:offset=${offset.toFixed(3)}${label}`,
          );
          accumulated = accumulated + durations[i] - dur;
          lastLabel = label;
        }
        parts.push(`${lastLabel}null[vout]`);
        const ok = await runFfmpeg(
          [
            ...args,
            '-filter_complex', parts.join(';'),
            '-map', '[vout]',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...qualityArgs,
            '-r', String(fps), path.join(tmp, 'xfade.mp4'),
          ],
          log,
        );
        if (!ok) throw new Error('转场合成失败');
        fs.renameSync(path.join(tmp, 'xfade.mp4'), path.join(tmp, 'mixed.mp4'));
      }
    }

    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const outFile = path.join(dir, `成片-${stamp}.mp4`);
    let current: string;
    if (fs.existsSync(path.join(tmp, 'mixed.mp4'))) {
      current = path.join(tmp, 'mixed.mp4');
    } else {
      const listFile = path.join(tmp, 'list.txt');
      fs.writeFileSync(
        listFile,
        clips.map((c) => `file '${c.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8',
      );
      const silent = path.join(tmp, 'silent.mp4');
      log('拼接成片…');
      const joined = await runFfmpeg(
        ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', silent],
        log,
      );
      if (!joined) throw new Error('拼接失败');
      current = silent;
    }
    if (payload.subtitle && fs.existsSync(payload.subtitle)) {
      const ext = path.extname(payload.subtitle) || '.srt';
      const subCopy = path.join(tmp, 'sub' + ext);
      fs.copyFileSync(payload.subtitle, subCopy);
      const subbed = path.join(tmp, 'subbed.mp4');
      log('烧录字幕…');
      const ok = await runFfmpeg(
        ['-y', '-i', current, '-vf', `subtitles=sub${ext}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...qualityArgs, '-an', subbed],
        log,
        tmp,
      );
      if (!ok) throw new Error('字幕烧录失败');
      current = subbed;
    }

    const tracks: ExportAudio[] = (payload.audios && payload.audios.length
      ? payload.audios
      : payload.audio
        ? [{ path: payload.audio, volume: payload.audioVolume ?? 1 }]
        : []
    ).filter((track) => track.path && fs.existsSync(track.path));

    const videoSeconds = await probeSecondsAsync(current);

    if (tracks.length === 1) {
      log('混入音频…');
      const ok = await runFfmpeg(
        [
          '-y', '-i', current, '-i', tracks[0].path,
          '-map', '0:v:0', '-map', '1:a:0',
          '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
          '-filter:a', audioChain(tracks[0]),
          ...(videoSeconds ? ['-t', videoSeconds.toFixed(3)] : ['-shortest']),
          outFile,
        ],
        log,
      );
      if (!ok) throw new Error('音频混入失败');
    } else if (tracks.length > 1) {
      log(`混入 ${tracks.length} 条音轨…`);
      const volumes = tracks.map((track, index) => `[${index + 1}:a:0]${audioChain(track)}[a${index}]`);
      const mix = tracks.map((_, index) => `[a${index}]`).join('') +
        `amix=inputs=${tracks.length}:duration=longest:normalize=0[aout]`;
      const inputs = tracks.flatMap((track) => ['-i', track.path]);
      const ok = await runFfmpeg(
        [
          '-y', '-i', current, ...inputs,
          '-filter_complex', `${volumes.join(';')};${mix}`,
          '-map', '0:v:0', '-map', '[aout]',
          '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
          ...(videoSeconds ? ['-t', videoSeconds.toFixed(3)] : ['-shortest']),
          outFile,
        ],
        log,
      );
      if (!ok) throw new Error('多轨混音失败');
    } else {
      fs.copyFileSync(current, outFile);
    }

    if (payload.format === 'gif') {
      // 两遍法：先用 palettegen 统计调色板，再用 paletteuse 上色，避免 256 色抖成噪点
      const gifFps = Math.min(30, Math.max(1, Math.round(Number(payload.gif?.fps) || 12)));
      const gifW = Math.min(1920, Math.max(64, Math.round(Number(payload.gif?.width) || 480)));
      const gifScale = `scale=${gifW}:-1:flags=lanczos`;
      const palette = path.join(tmp, 'palette.png');
      const gifFile = path.join(dir, `成片-${stamp}.gif`);
      log(`转 GIF：${gifW}px 宽 · ${gifFps}fps · ${payload.gif?.loop === false ? '不循环' : '循环'}`);
      const pass1 = await runFfmpeg(
        ['-y', '-i', outFile, '-vf', `fps=${gifFps},${gifScale},palettegen=stats_mode=diff`, palette],
        log,
      );
      if (!pass1) throw new Error('GIF 调色板生成失败');
      const pass2 = await runFfmpeg(
        [
          '-y', '-i', outFile, '-i', palette,
          '-lavfi', `fps=${gifFps},${gifScale}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5`,
          '-loop', payload.gif?.loop === false ? '-1' : '0',
          gifFile,
        ],
        log,
      );
      if (!pass2) throw new Error('GIF 合成失败');
      log('完成：' + gifFile);
      store().touch(payload.id);
      return { ok: true, path: gifFile, dir };
    }

    log('完成：' + outFile);
    store().touch(payload.id);
    return { ok: true, path: outFile, dir };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

ipcMain.handle(CH_IPC.canvasExport, (event, payload: ExportRequest) =>
  runExportJob(event, 'video', `成片导出 · ${Array.isArray(payload?.items) ? payload.items.length : 0} 段`, () => runCanvasExport(event, payload)));

function runCanvasExport(event: Electron.IpcMainInvokeEvent, payload: ExportRequest) {
  exportJob.running = true;
  exportJob.cancelled = false;
  exportJob.startedAt = Date.now();
  exportJob.index = 0;
  exportJob.total = payload.items.length;
  exportJob.percent = 0;
  exportJob.lastLog = '';
  exportJob.error = '';
  return exportTimeline(payload, (line) => {
    exportJob.lastLog = line.slice(0, 200);
    const progress = /^\[(\d+)\/(\d+)\]/.exec(line.trim());
    if (progress) {
      exportJob.index = Number(progress[1]);
      exportJob.total = Number(progress[2]) || exportJob.total;
      exportJob.percent = Math.round(((exportJob.index - 1) / Math.max(1, exportJob.total)) * 100);
    }
    event.sender.send(CH_IPC.exportLog, line);
  }).then((result) => {
    exportJob.running = false;
    if (exportJob.cancelled) {
      exportJob.error = '已取消导出';
      return { ok: false, error: '已取消导出' };
    }
    if (!result.ok) exportJob.error = result.error || '导出失败';
    else exportJob.percent = 100;
    return result;
  });
}

/* ── 剪映草稿：把时间线写成 draft_content.json 草稿包（拖进剪映草稿目录即可打开） ── */
interface DraftPayload {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  videos: { path: string; kind: 'image' | 'video'; start: number; duration: number; name: string }[];
  audios: { path: string; start: number; duration: number; volume?: number; name: string }[];
  texts: { text: string; start: number; duration: number }[];
}

ipcMain.handle(CH_IPC.draftJianying, (_event, payload: DraftPayload) => {
  try {
    const us = (sec: number): number => Math.max(0, Math.round((Number(sec) || 0) * 1e6));
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const safe = (payload.name || '项目').replace(/[\\/:*?"<>|]/g, '_');
    const dir = path.join(store().dir(payload.id), 'exports', `剪映草稿-${safe}-${stamp}`);
    fs.mkdirSync(dir, { recursive: true });

    const videos = (payload.videos || []).filter((item) => item.path && fs.existsSync(item.path));
    const audios = (payload.audios || []).filter((item) => item.path && fs.existsSync(item.path));
    const texts = (payload.texts || []).filter((item) => item.text && item.text.trim());
    const width = Number(payload.width) || 1920;
    const height = Number(payload.height) || 1080;

    const segmentClip = (): Record<string, unknown> => ({
      alpha: 1.0,
      flip: { horizontal: false, vertical: false },
      rotation: 0.0,
      scale: { x: 1.0, y: 1.0 },
      transform: { x: 0.0, y: 0.0 },
    });

    const videoMaterials = videos.map((item) => ({
      id: crypto.randomUUID(),
      type: item.kind === 'video' ? 'video' : 'photo',
      path: item.path,
      material_name: item.name || path.basename(item.path),
      duration: us(item.duration),
      width,
      height,
      has_audio: false,
      volume: 1.0,
    }));
    const videoSegments = videos.map((item, index) => ({
      id: crypto.randomUUID(),
      material_id: videoMaterials[index].id,
      target_timerange: { start: us(item.start), duration: us(item.duration) },
      source_timerange: { start: 0, duration: us(item.duration) },
      speed: 1.0,
      volume: 1.0,
      visible: true,
      clip: segmentClip(),
      extra_material_refs: [] as string[],
    }));

    const audioMaterials = audios.map((item) => ({
      id: crypto.randomUUID(),
      type: 'music',
      path: item.path,
      material_name: item.name || path.basename(item.path),
      duration: us(item.duration),
      has_audio: true,
      volume: 1.0,
    }));
    const audioSegments = audios.map((item, index) => ({
      id: crypto.randomUUID(),
      material_id: audioMaterials[index].id,
      target_timerange: { start: us(item.start), duration: us(item.duration) },
      source_timerange: { start: 0, duration: us(item.duration) },
      speed: 1.0,
      volume: Math.min(1, Math.max(0, item.volume == null ? 1 : item.volume)),
      visible: true,
      clip: segmentClip(),
      extra_material_refs: [] as string[],
    }));

    const textMaterials = texts.map((item) => ({
      id: crypto.randomUUID(),
      type: 'text',
      content: JSON.stringify({ text: item.text.trim() }),
      material_name: item.text.trim().slice(0, 20),
      duration: us(item.duration),
    }));
    const textSegments = texts.map((item, index) => ({
      id: crypto.randomUUID(),
      material_id: textMaterials[index].id,
      target_timerange: { start: us(item.start), duration: us(item.duration) },
      source_timerange: { start: 0, duration: us(item.duration) },
      speed: 1.0,
      volume: 1.0,
      visible: true,
      clip: segmentClip(),
      extra_material_refs: [] as string[],
    }));

    const ends: number[] = [];
    for (const item of videos) ends.push((item.start || 0) + (item.duration || 0));
    for (const item of audios) ends.push((item.start || 0) + (item.duration || 0));
    for (const item of texts) ends.push((item.start || 0) + (item.duration || 0));
    const total = ends.length ? Math.max(...ends) : 0;

    const tracks: Record<string, unknown>[] = [];
    if (videoSegments.length) tracks.push({ id: crypto.randomUUID(), type: 'video', attribute: 0, segments: videoSegments });
    if (audioSegments.length) tracks.push({ id: crypto.randomUUID(), type: 'audio', attribute: 0, segments: audioSegments });
    if (textSegments.length) tracks.push({ id: crypto.randomUUID(), type: 'text', attribute: 0, segments: textSegments });

    const content = {
      canvas_config: { width, height, ratio: 'original' },
      color_space: 0,
      duration: us(total),
      fps: Number(payload.fps) || 24,
      id: crypto.randomUUID(),
      materials: { videos: videoMaterials, audios: audioMaterials, texts: textMaterials },
      tracks,
      version: 360000,
    };
    fs.writeFileSync(path.join(dir, 'draft_content.json'), JSON.stringify(content, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, 'draft_meta_info.json'),
      JSON.stringify(
        {
          draft_id: content.id,
          draft_name: safe,
          draft_fold_path: dir.replace(/\\/g, '/'),
          draft_root_path: path.dirname(dir).replace(/\\/g, '/'),
          draft_timeline_materials_size: 0,
          tm_draft_create: Date.now() * 1000,
          tm_draft_modified: Date.now() * 1000,
          draft_version: '6.0.0',
        },
        null,
        2,
      ),
      'utf8',
    );
    return { ok: true, path: dir, tracks: tracks.length };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

/* ── 代理预览：把 4K 素材转成低码率小图，剪辑只吃代理，导出仍用原片 ── */
ipcMain.handle(CH_IPC.proxyEnsure, async (_event, payload: { id: string; file: string; height?: number }) => {
  if (!payload.file || !fs.existsSync(payload.file)) return { ok: false, error: '源文件不存在' };
  const height = Math.min(1080, Math.max(240, payload.height || 540));
  const dir = path.join(store().dir(payload.id), 'proxies');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(payload.file, path.extname(payload.file));
  const target = path.join(dir, `${base}-${height}p.mp4`);
  const url = (): string => `file:///${target.replace(/\\/g, '/')}`;
  try {
    if (fs.existsSync(target) && fs.statSync(target).mtimeMs >= fs.statSync(payload.file).mtimeMs) {
      return { ok: true, path: url(), cached: true };
    }
  } catch {
    // 读不到缓存就重新生成
  }
  const ok = await runFfmpeg(
    [
      '-y', '-i', payload.file,
      '-vf', `scale=-2:${height}`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      '-pix_fmt', 'yuv420p', '-an', target,
    ],
    () => {},
  );
  if (!ok || !fs.existsSync(target)) return { ok: false, error: '代理转码失败' };
  return { ok: true, path: url(), cached: false };
});

/* ── 图片工具：超分 / 擦除区域 / 图生图重绘 ── */
ipcMain.handle(CH_IPC.mediaPickMask, async () => {
  const result = await dialog.showOpenDialog({
    title: '选择蒙版图（白色为重绘区域）',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return { path: result.filePaths[0], name: path.basename(result.filePaths[0]) };
});

function saveImageResult(id: string, action: string, buffer: Buffer): { ok: boolean; path: string; name: string } {
  const assetsDir = path.join(store().dir(id), 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const name = `${action}-${Date.now()}.png`;
  const target = path.join(assetsDir, name);
  fs.writeFileSync(target, buffer);
  store().touch(id);
  return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}` };
}

ipcMain.handle(
  'image:process',
  async (
    _event,
    payload: {
      id: string;
      action: 'upscale' | 'delogo';
      file: string;
      factor?: number;
      region?: { x: number; y: number; w: number; h: number };
    },
  ) => {
    if (!fs.existsSync(payload.file)) return { ok: false, error: '源图片不存在' };
    const tmpOut = path.join(store().dir(payload.id), `tmp-${Date.now()}.png`);
    try {
      const filter =
        payload.action === 'upscale'
          ? `scale=iw*${payload.factor || 2}:ih*${payload.factor || 2}:flags=lanczos,unsharp=5:5:0.8`
          : (() => {
              const r = payload.region || { x: 0, y: 0, w: 0, h: 0 };
              return `delogo=x=${Math.max(0, r.x)}:y=${Math.max(0, r.y)}:w=${Math.max(2, r.w)}:h=${Math.max(2, r.h)}`;
            })();
      const ok = await runFfmpeg(['-y', '-i', payload.file, '-vf', filter, '-frames:v', '1', tmpOut], () => {});
      if (!ok) throw new Error('ffmpeg 处理失败');
      const buffer = fs.readFileSync(tmpOut);
      const saved = saveImageResult(payload.id, payload.action === 'upscale' ? 'upscale' : 'delogo', buffer);
      return saved;
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      fs.rmSync(tmpOut, { force: true });
    }
  },
);

/** 项目内图片 → dataURL：渲染层做像素级处理 / 全景贴图必须先拿到同源数据，file:// 会污染 canvas */
ipcMain.handle(CH_IPC.imageDataUrl, (_event, payload: { id: string; file: string }) => {
  const id = String(payload?.id || '');
  const file = String(payload?.file || '');
  if (!id) return { ok: false, error: '缺少项目 ID' };
  if (!file) return { ok: false, error: '缺少源图片路径' };
  const root = path.resolve(store().dir(id)) + path.sep;
  const source = path.resolve(file);
  if (!source.startsWith(root)) return { ok: false, error: '源图片必须位于当前项目目录内' };
  if (!fs.existsSync(source)) return { ok: false, error: '源图片不存在' };
  const stat = fs.statSync(source);
  if (stat.size > 80 * 1024 * 1024) return { ok: false, error: '图片超过 80MB，无法在画布内做像素处理' };
  const ext = path.extname(source).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg'
    ? 'image/jpeg'
    : ext === '.webp'
      ? 'image/webp'
      : ext === '.gif'
        ? 'image/gif'
        : ext === '.bmp'
          ? 'image/bmp'
          : 'image/png';
  try {
    return { ok: true, dataUrl: `data:${mime};base64,${fs.readFileSync(source).toString('base64')}`, bytes: stat.size };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

/** 人像质感（超大图专用）：gblur 磨皮 + blend 回原图 + eq 亮度对比度 + colorbalance 冷暖 + unsharp 收尾 */
ipcMain.handle(
  CH_IPC.imageRetouch,
  async (
    _event,
    payload: { id: string; file: string; params?: Record<string, number> },
  ) => {
    const id = String(payload?.id || '');
    const file = String(payload?.file || '');
    if (!id) return { ok: false, error: '缺少项目 ID' };
    const root = path.resolve(store().dir(id)) + path.sep;
    const source = path.resolve(file);
    if (!source.startsWith(root)) return { ok: false, error: '源图片必须位于当前项目目录内' };
    if (!fs.existsSync(source)) return { ok: false, error: '源图片不存在' };
    const p = payload?.params || {};
    const num = (value: unknown, fallback: number): number => {
      const n = Number(value);
      return Math.max(0, Math.min(100, Number.isFinite(n) ? n : fallback));
    };
    const smooth = num(p.smooth, 40);
    const warm = num(p.warm, 50);
    const bright = num(p.bright, 50);
    const contrast = num(p.contrast, 50);
    const highlight = num(p.highlight, 30);
    const sigma = (0.5 + (smooth / 100) * 3.5).toFixed(2);
    const opacity = ((smooth / 100) * 0.75).toFixed(3);
    const eqBright = (((bright - 50) / 50) * 0.22).toFixed(3);
    const eqContrast = (0.55 + (contrast / 100) * 0.9).toFixed(3);
    const shift = ((warm - 50) / 50) * 0.18;
    const softHigh = ((highlight / 100) * 1.1).toFixed(2);
    const chain = [
      `[0:v]format=rgba,gblur=sigma=${sigma}[b]`,
      `[0:v]format=rgba[o]`,
      `[o][b]blend=all_mode=normal:all_opacity=${opacity}[s]`,
      `[s]eq=brightness=${eqBright}:contrast=${eqContrast}[e]`,
      `[e]colorbalance=rs=${shift.toFixed(3)}:bs=${(-shift).toFixed(3)}[c]`,
      highlight > 1 ? `[c]unsharp=7:7:-${softHigh}[v]` : `[c]null[v]`,
    ].join(';');
    const tmpOut = path.join(store().dir(id), `tmp-retouch-${Date.now()}.png`);
    const logs: string[] = [];
    try {
      const ok = await runFfmpeg(
        ['-y', '-i', source, '-filter_complex', chain, '-map', '[v]', '-frames:v', '1', tmpOut],
        (line) => logs.push(line),
      );
      if (!ok) throw new Error('ffmpeg 处理失败：' + (logs.slice(-4).join(' | ') || '无输出'));
      return saveImageResult(id, 'portrait', fs.readFileSync(tmpOut));
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      fs.rmSync(tmpOut, { force: true });
    }
  },
);

interface ImageEditRequest {
  id: string;
  file: string;
  prompt: string;
  mask?: string;
  /** 掩膜文件路径，与 mask 等价；云端图片能力统一用它传 */
  maskPath?: string;
  size?: string;
  model?: string;
  negative?: string;
  seed?: number;
}

/** 云端图片能力的路径校验：源图必须落在项目目录内；掩膜允许外部文件，会先复制进项目目录 */
function guardEditImageFiles(
  id: string,
  file: string,
  mask?: string,
): { ok: boolean; file?: string; mask?: string; error?: string } {
  if (!id || typeof id !== 'string') return { ok: false, error: '缺少项目 ID' };
  if (!file || typeof file !== 'string') return { ok: false, error: '缺少源图片路径' };
  const root = path.resolve(store().dir(id)) + path.sep;
  const source = path.resolve(file);
  if (!source.startsWith(root)) return { ok: false, error: '源图片必须位于当前项目目录内' };
  if (!fs.existsSync(source)) return { ok: false, error: '源图片不存在' };
  let maskPath = '';
  if (mask && typeof mask === 'string') {
    const full = path.resolve(mask);
    if (!fs.existsSync(full)) return { ok: false, error: '掩膜文件不存在' };
    if (!/\.(png|jpe?g|webp)$/i.test(full)) return { ok: false, error: '掩膜必须是 PNG / JPG / WebP 图片' };
    if (fs.statSync(full).size > 32 * 1024 * 1024) return { ok: false, error: '掩膜文件超过 32MB' };
    if (full.startsWith(root)) {
      maskPath = full;
    } else {
      // 外部掩膜复制进项目目录，后续请求只读项目内文件
      const assetsDir = path.join(store().dir(id), 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      const target = path.join(assetsDir, `mask-${Date.now()}.png`);
      fs.copyFileSync(full, target);
      maskPath = target;
    }
  }
  return { ok: true, file: source, mask: maskPath };
}

async function editImageFile(
  payload: ImageEditRequest,
): Promise<{ ok: boolean; name?: string; path?: string; error?: string }> {
  const settings = readSettings();
    const prompt = settings.removeWatermark
      ? `${payload.prompt}\n\n画面中不出现水印、台标、品牌标志或签名。`
      : payload.prompt;
    const base = (settings.imageBaseUrl || '').replace(/\/+$/, '');
    const key = settings.imageKey || process.env.AGENT_API_KEY || '';
    if (!base) return { ok: false, error: '未配置图片接口地址，请在设置 → 模型接入配置图片接口' };
    if (!key) return { ok: false, error: '未配置图片 API Key，请在设置 → 模型接入配置图片接口' };
    const guarded = guardEditImageFiles(payload.id, payload.file, payload.maskPath || payload.mask);
    if (!guarded.ok || !guarded.file) return { ok: false, error: guarded.error || '源图片校验失败' };
    try {
      const form = new FormData();
      form.append('model', payload.model || settings.imageModel);
      form.append('prompt', prompt);
      form.append('size', payload.size || settings.imageSize || '1024x1024');
      if (payload.negative && payload.negative.trim()) form.append('negative_prompt', payload.negative.trim());
      if (typeof payload.seed === 'number' && Number.isFinite(payload.seed)) form.append('seed', String(Math.floor(payload.seed)));
      form.append('image', new Blob([fs.readFileSync(guarded.file)]), path.basename(guarded.file));
      if (guarded.mask) {
        form.append('mask', new Blob([fs.readFileSync(guarded.mask)]), path.basename(guarded.mask));
      }
      const res = await desktopFetch(`${base}/images/edits`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      });
      if (!res.ok) return { ok: false, error: `图片编辑接口返回 ${res.status}：${(await res.text()).slice(0, 200)}` };
      const json = (await res.json()) as {
        data?: { url?: string; b64_json?: string }[];
      };
      const item = json.data?.[0];
      if (!item) return { ok: false, error: '接口没有返回图片' };
      let buffer: Buffer;
      if (item.b64_json) buffer = Buffer.from(item.b64_json, 'base64');
      else if (item.url) {
        const img = await desktopFetch(item.url);
        buffer = Buffer.from(new Uint8Array(await img.arrayBuffer()));
      } else return { ok: false, error: '接口没有返回图片数据' };
      return saveImageResult(payload.id, 'edit', buffer);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
}

ipcMain.handle(CH_IPC.imageEdit, (_event, payload: ImageEditRequest) => editImageFile(payload));

/** 图片提示词反推：复用大语言模型接入（需视觉能力）读图，返回提示词原文 */
async function describeImagePrompt(
  payload: { id: string; file: string },
): Promise<{ ok: boolean; prompt?: string; error?: string }> {
  const guarded = guardEditImageFiles(payload.id, payload.file);
  if (!guarded.ok || !guarded.file) return { ok: false, error: guarded.error || '源图片校验失败' };
  const cfg = chatConfig(path.join(dataDir(), 'projects', payload.id), 'vision');
  if (!cfg.baseUrl) return { ok: false, error: '未配置大语言模型接口，请在设置 → 模型接入配置模型' };
  if (!cfg.apiKey) return { ok: false, error: '未配置大语言模型 API Key，请在设置 → 模型接入配置模型' };
  try {
    const buffer = fs.readFileSync(guarded.file);
    const ext = path.extname(guarded.file).slice(1).toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
    const res = await desktopFetch(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.3,
        messages: [{
          role: 'user',
          content: [
            {
              type: 'text',
              text: '观察这张图片，输出一段可直接用于文生图的中文提示词：主体、动作、场景、构图、光线、色彩、风格。只输出提示词本身，不要解释、不要 Markdown。',
            },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` } },
          ],
        }],
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      const visionHint = /image|vision|multimodal|unsupported|content/i.test(detail)
        ? '；当前模型接入不支持图片输入（视觉能力）'
        : '';
      return { ok: false, error: `图片反推接口返回 ${res.status}：${detail}${visionHint}` };
    }
    const json = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const raw = json.choices?.[0]?.message?.content;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return { ok: false, error: '图片反推没有返回内容，当前模型接入可能不支持图片输入' };
    return { ok: true, prompt: text };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

ipcMain.handle(CH_IPC.imageDescribe, (_event, payload: { id: string; file: string }) => describeImagePrompt(payload));

/* ── 视觉识别：图片读图 / 视频抽帧理解 ──
   为什么要有这一层：助手以前只能从 assets 目录拿到文件名与时长，看不到画面本身。
   请求协议与上面的图片反推完全一致（OpenAI 兼容 image_url + data URI），
   多做的三件事是：路径收口到项目目录、用 ffmpeg 把图缩到模型吃得下的尺寸、视频按时间均匀抽帧。
   projectId 允许省略：IPC 调用方一定带项目 id，而 Agent 工具只拿到工作区内的绝对路径，
   从路径反推 id 才能让两条调用栈共用同一套越界校验。 */
interface VisionRequest {
  projectId?: string;
  kind: 'image' | 'video';
  file: string;
  prompt?: string;
  frames?: number;
  maxSide?: number;
}

interface VisionReply {
  ok: boolean;
  kind: 'image' | 'video';
  frames?: { t: number; text: string }[];
  text: string;
  model: string;
  elapsedMs: number;
  warnings: string[];
  error?: string;
}

const VISION_DEFAULT_MAX_SIDE = 1280;
const VISION_DEFAULT_FRAMES = 4;
const VISION_MAX_FRAMES = 12;
const VISION_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
/** 单次请求 data URI 上限：再大模型侧基本必然超时或被拒，先在本地挡掉，省一次付费调用 */
const VISION_MAX_DATA_URI = 16 * 1024 * 1024;
const VISION_PROMPT =
  '观察这张画面，用中文说明：主体、动作、场景、构图、光线、色彩、风格；画面里如果有文字就一并读出来。只输出描述，不要解释、不要 Markdown。';
const VISION_NOT_CONFIGURED = '未配置视觉模型，请在设置 → 模型接入中配置支持图片输入的模型';

/** 视觉模型配置：设置里的视觉模型优先，留空则沿用对话模型（同一 baseUrl + Key，可指向本地 Ollama） */
function visionConfig(workspace: string): { baseUrl: string; apiKey: string; model: string } {
  // 看图走 'vision' 用途：允许单独绑一条支持图片输入的档案（对话模型可能不支持图片）
  const cfg = chatConfig(workspace, 'vision');
  const picked = (readSettings().visionModel || '').trim();
  return { baseUrl: (cfg.baseUrl || '').replace(/\/+$/, ''), apiKey: cfg.apiKey || '', model: picked || cfg.model };
}

/** 视觉识别的路径校验：文件必须落在某个项目的目录内，避免把任意路径交给 ffmpeg 或上传 */
function guardVisionFile(
  projectId: unknown,
  file: unknown,
): { ok: boolean; id?: string; file?: string; error?: string } {
  if (typeof file !== 'string' || !file.trim()) return { ok: false, error: '缺少文件路径' };
  const projectsRoot = path.join(dataDir(), 'projects');
  const abs = path.resolve(file);
  let id = typeof projectId === 'string' ? projectId.trim() : '';
  if (!id) {
    const rel = path.relative(projectsRoot, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, error: '文件必须位于当前项目目录内' };
    }
    id = rel.split(path.sep)[0];
  }
  if (!/^[\w-]+$/.test(id)) return { ok: false, error: '非法项目 id' };
  // Windows 盘符大小写不固定，统一小写比较，否则 C:\ 与 c:\ 会被误判成越界
  const root = (path.resolve(path.join(projectsRoot, id)) + path.sep).toLowerCase();
  if (!abs.toLowerCase().startsWith(root)) return { ok: false, error: '文件必须位于当前项目目录内' };
  if (!fs.existsSync(abs)) return { ok: false, error: '文件不存在' };
  if (!fs.statSync(abs).isFile()) return { ok: false, error: '该路径不是文件' };
  return { ok: true, id, file: abs };
}

/** 等比缩到长边 ≤ maxSide；已经够小也照缩一次，保证输出统一是 PNG */
function fitWithin(width: number, height: number, maxSide: number): { width: number; height: number } {
  const long = Math.max(width, height);
  if (!long || long <= maxSide) return { width: Math.max(2, width), height: Math.max(2, height) };
  const ratio = maxSide / long;
  return { width: Math.max(2, Math.round(width * ratio)), height: Math.max(2, Math.round(height * ratio)) };
}

function visionMime(file: string): string {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'bmp') return 'image/bmp';
  return 'image/png';
}

/** 统一的 OpenAI 兼容视觉请求：content 可以是纯文本，也可以是 text + image_url 数组 */
async function visionChat(
  cfg: { baseUrl: string; apiKey: string; model: string },
  content: unknown,
  temperature = 0.2,
): Promise<{ ok: boolean; text?: string; error?: string }> {
  try {
    const res = await desktopFetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, temperature, messages: [{ role: 'user', content }] }),
      // 视觉请求比纯文本慢得多；没有超时会让一次抽帧把 IPC 挂死
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      const hint = /image|vision|multimodal|unsupported|invalid.*content/i.test(detail)
        ? '；当前模型接入不支持图片输入（视觉能力）'
        : '';
      return { ok: false, error: `视觉接口返回 ${res.status}：${detail}${hint}` };
    }
    const json = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const raw = json.choices?.[0]?.message?.content;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return { ok: false, error: '视觉接口没有返回内容，当前模型可能不支持图片输入' };
    return { ok: true, text };
  } catch (err) {
    const message = (err as Error).message;
    return { ok: false, error: /abort/i.test(message) ? '视觉请求超时（120 秒），请调小 maxSide 或换更快的模型' : message };
  }
}

/** 缩图：失败不阻断识别，退回原图直传并留下 warning */
async function prepareVisionImage(
  source: string,
  maxSide: number,
  scratch: string,
  warnings: string[],
): Promise<string | null> {
  if (!hasFfmpeg()) {
    warnings.push('未检测到 ffmpeg，图片按原样直传（大图可能超时）');
    return null;
  }
  const dims = probeVideoSize(source);
  const fit = dims.width > 0 && dims.height > 0 ? fitWithin(dims.width, dims.height, maxSide) : null;
  const target = path.join(scratch, 'vision-image.png');
  const logs: string[] = [];
  const ok = await runFfmpeg(
    ['-y', '-i', source, ...(fit ? ['-vf', `scale=${fit.width}:${fit.height}`] : []), '-frames:v', '1', target],
    (line) => logs.push(line),
  );
  if (ok && fs.existsSync(target) && fs.statSync(target).size > 0) return target;
  warnings.push('ffmpeg 缩图失败，改用原图直传：' + ffmpegTail(logs, 160));
  return null;
}

/** 均匀抽帧：取每段中点，首尾的转场黑场不会成为代表画面 */
async function extractVisionFrames(
  source: string,
  count: number,
  maxSide: number,
  scratch: string,
  warnings: string[],
): Promise<{ t: number; file: string }[]> {
  const duration = probeSeconds(source);
  if (!(duration > 0)) {
    warnings.push('ffprobe 读不到视频时长，无法按时间均匀抽帧');
    return [];
  }
  const dims = probeVideoSize(source);
  const fit = dims.width > 0 && dims.height > 0 ? fitWithin(dims.width, dims.height, maxSide) : null;
  const span = duration / count;
  const out: { t: number; file: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = Number((span * (i + 0.5)).toFixed(3));
    const target = path.join(scratch, `vision-frame-${i}.png`);
    const logs: string[] = [];
    const ok = await runFfmpeg(
      ['-y', '-ss', t.toFixed(3), '-i', source, ...(fit ? ['-vf', `scale=${fit.width}:${fit.height}`] : []), '-frames:v', '1', target],
      (line) => logs.push(line),
    );
    if (!ok || !fs.existsSync(target)) {
      warnings.push(`第 ${i + 1} 帧（${t}s）抽帧失败：` + ffmpegTail(logs, 120));
      continue;
    }
    // 全黑画面压出来的 PNG 极扁；只提示不拦截，模型仍会如实看到「黑色画面」这个事实
    if (fs.statSync(target).size < 4096) warnings.push(`第 ${i + 1} 帧（${t}s）画面接近全黑或信息极少`);
    out.push({ t, file: target });
  }
  return out;
}

async function analyzeVision(payload: VisionRequest): Promise<VisionReply> {
  const started = Date.now();
  const warnings: string[] = [];
  const kind: 'image' | 'video' = payload?.kind === 'video' ? 'video' : 'image';
  const failed = (error: string, extra?: Partial<VisionReply>): VisionReply => ({
    ok: false,
    kind,
    text: '',
    model: '',
    elapsedMs: Date.now() - started,
    warnings,
    error,
    ...extra,
  });
  const guard = guardVisionFile(payload?.projectId, payload?.file);
  if (!guard.ok || !guard.file || !guard.id) return failed(guard.error || '文件校验失败');
  const isImageExt = /\.(png|jpe?g|webp|bmp|gif)$/i.test(guard.file);
  if (kind === 'image' && !isImageExt) return failed('图片识别只接受 PNG / JPG / WebP / BMP / GIF；视频请用视频理解');
  if (kind === 'video' && isImageExt) return failed('视频理解需要视频文件（mp4 / mov / mkv / webm）');
  if (fs.statSync(guard.file).size > VISION_MAX_SOURCE_BYTES) {
    return failed(`文件超过 ${Math.round(VISION_MAX_SOURCE_BYTES / 1024 / 1024)}MB，请先用「片段截图」取帧再识别`);
  }
  const cfg = visionConfig(path.join(dataDir(), 'projects', guard.id));
  if (!cfg.baseUrl || !cfg.apiKey) return failed(VISION_NOT_CONFIGURED);
  const prompt = (payload.prompt || '').trim() || VISION_PROMPT;
  const maxSide = Math.max(320, Math.min(2048, Math.round(Number(payload.maxSide) || VISION_DEFAULT_MAX_SIDE)));
  const scratch = path.join(app.getPath('temp'), `mcodex-vision-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(scratch, { recursive: true });
  try {
    if (kind === 'image') {
      const prepared = await prepareVisionImage(guard.file, maxSide, scratch, warnings);
      const source = prepared || guard.file;
      const uri = `data:${prepared ? 'image/png' : visionMime(guard.file)};base64,${fs.readFileSync(source).toString('base64')}`;
      if (uri.length > VISION_MAX_DATA_URI) {
        return failed(`图片编码后约 ${Math.round(uri.length / 1024 / 1024)}MB，超过单次请求上限，请调小 maxSide 后重试`);
      }
      const res = await visionChat(cfg, [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: uri } },
      ]);
      if (!res.ok) return failed(res.error || '图片识别失败', { model: cfg.model });
      return {
        ok: true,
        kind,
        text: res.text || '',
        model: cfg.model,
        elapsedMs: Date.now() - started,
        warnings,
      };
    }

    const requested = Math.round(Number(payload.frames) || VISION_DEFAULT_FRAMES);
    const count = Math.max(1, Math.min(VISION_MAX_FRAMES, requested));
    if (requested > VISION_MAX_FRAMES) warnings.push(`抽帧数 ${requested} 超过上限，已裁剪为 ${VISION_MAX_FRAMES} 帧`);
    else if (requested < 1) warnings.push(`抽帧数 ${requested} 无效，已按 1 帧处理`);
    const picked = await extractVisionFrames(guard.file, count, maxSide, scratch, warnings);
    if (!picked.length) return failed('抽帧失败：' + warnings.slice(-1)[0], { model: cfg.model });
    const frames: { t: number; text: string }[] = [];
    for (const shot of picked) {
      const uri = `data:image/png;base64,${fs.readFileSync(shot.file).toString('base64')}`;
      if (uri.length > VISION_MAX_DATA_URI) {
        frames.push({ t: shot.t, text: '' });
        warnings.push(`${shot.t}s 帧编码后超过单次请求上限，已跳过`);
        continue;
      }
      const res = await visionChat(cfg, [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: uri } },
      ]);
      if (!res.ok) {
        frames.push({ t: shot.t, text: '' });
        warnings.push(`${shot.t}s 帧识别失败：${res.error || '未知原因'}`);
        continue;
      }
      frames.push({ t: shot.t, text: res.text || '' });
    }
    const described = frames.filter((frame) => frame.text);
    if (!described.length) {
      return failed(warnings[0] || '所有帧都没有拿到描述', { model: cfg.model, frames });
    }
    // 整体结论：拿逐帧文案再问一次纯文本（便宜且不受多图支持度影响），失败就退回确定性汇总
    const timeline = described.map((frame) => `[${frame.t.toFixed(2)}s] ${frame.text}`).join('\n');
    const outline = await visionChat(
      cfg,
      [
        '以下是同一段视频按时间均匀抽取的画面描述：',
        timeline,
        '',
        '请用中文给出三部分：1) 整体结论（一句话说清这段视频在讲什么）；2) 时间轴要点（每条一行，以时间开头）；3) 画面问题（如果有全黑、字幕遮挡、构图缺陷就说明，没有就写「未见明显问题」）。不要复述逐帧描述。',
      ].join('\n'),
      0.3,
    );
    if (!outline.ok) warnings.push('整体结论生成失败，已退回逐帧汇总：' + (outline.error || '未知原因'));
    const lines = ['逐帧描述：'];
    frames.forEach((frame) => lines.push(`[${frame.t.toFixed(2)}s] ${frame.text || '（本帧未拿到描述）'}`));
    lines.push('', outline.ok && outline.text ? outline.text : `整体结论：${described.length} 帧拿到描述，详见上方逐帧文案。`);
    return {
      ok: true,
      kind,
      frames,
      text: lines.join('\n'),
      model: cfg.model,
      elapsedMs: Date.now() - started,
      warnings,
    };
  } catch (err) {
    return failed((err as Error).message);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

register(CH_VISION.analyze, (_event, payload: VisionRequest) => analyzeVision(payload || ({} as VisionRequest)));

/** 助手工具侧的视觉调用：统一回 JSON 文本，工具层负责挑字段给模型看 */
async function visionCall(payload: Record<string, unknown>): Promise<string> {
  return JSON.stringify(await analyzeVision(payload as unknown as VisionRequest), null, 2);
}

/* ── 音视频处理套件（mediaKit）：能力执行前先收口项目根目录 ── */

/**
 * 项目根目录校验：mediaKit 的所有写产物都收口在它下面，
 * 所以这里必须先把 root 限死在 <dataDir>/projects/<id>，不让渲染层传任意路径进来。
 */
function guardMediaRoot(root: unknown): string | null {
  if (typeof root !== 'string' || !root.trim()) return null;
  const abs = path.resolve(root);
  const base = path.resolve(path.join(dataDir(), 'projects'));
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

async function mediaKitRun(payload: Record<string, unknown>): Promise<unknown> {
  const root = guardMediaRoot(payload?.root);
  if (!root) {
    return {
      ok: false,
      error: { code: 'root_outside_projects', hint: '音视频处理只能作用于项目目录内的文件' },
    };
  }
  // dataDir 一并下发：whisper 模型默认从 <数据目录>/models/whisper 自动发现
  return runMediaKit({ ...payload, root, dataDir: dataDir() });
}

/** 助手工具侧的媒体调用：与 IPC 同一条实现，统一回 JSON 文本 */
async function mediaKitCall(payload: Record<string, unknown>): Promise<string> {
  return JSON.stringify(await mediaKitRun(payload || {}));
}

register(CH_MEDIA_KIT.run, (_event, payload: Record<string, unknown>) => mediaKitRun(payload || {}));

/* ── 工程状态/交付口（editProject）：与 mediaKit 同一道路径闸门 ── */

/**
 * 助手工具侧的工程调用：沿用 guardMediaRoot，root 只可能是 <dataDir>/projects/<id>；
 * 交付物写 exports/、读工程读项目内文件，越界路径在这一层就被挡掉。
 */
async function editKitCall(payload: Record<string, unknown>): Promise<string> {
  const root = guardMediaRoot(payload?.root);
  if (!root) {
    return JSON.stringify({
      ok: false,
      error: { code: 'root_outside_projects', hint: '工程解析与交付只能作用于项目目录内的文件' },
    });
  }
  return JSON.stringify(await runEditKit({ ...payload, root }));
}

/** 助手工具侧的主动通知：走同一条 notifier 出口，返回值给模型看「发没发出去、有没有降级」 */
async function notifyCall(payload: Record<string, unknown>): Promise<string> {
  const title = String(payload?.title ?? '').trim();
  const message = String(payload?.message ?? '').trim();
  if (!title || !message) {
    return JSON.stringify({ ok: false, error: { code: 'missing_fields', hint: '通知需要 title 与 message' } });
  }
  const notice = notifier.notify({
    title,
    message,
    level: (['info', 'success', 'warning', 'error'].includes(String(payload?.level))
      ? String(payload.level)
      : 'info') as 'info' | 'success' | 'warning' | 'error',
    source: String(payload?.source ?? 'agent'),
    sound: Boolean(payload?.sound),
    silent: payload?.silent === true,
  });
  return JSON.stringify({ ok: true, data: notice });
}

/** 本地图像处理：消除 / 抠图 / 扩图 / 白模参考 / 全景拼接（OpenCV，无需模型） */
ipcMain.handle(
  'image:ops',
  async (
    _event,
    payload: {
      id: string;
      action: 'erase' | 'cutout' | 'outpaint' | 'whitemodel' | 'panorama';
      files: string[];
      region?: { x: number; y: number; w: number; h: number };
      pad?: number;
      mode?: string;
    },
  ) => {
    const actions = ['erase', 'cutout', 'outpaint', 'whitemodel', 'panorama'];
    if (!actions.includes(payload.action)) return { ok: false, error: '未知处理类型' };
    const files = Array.isArray(payload.files)
      ? payload.files.filter((file) => typeof file === 'string' && fs.existsSync(file))
      : [];
    if (!files.length) return { ok: false, error: '源图片不存在' };
    if (payload.action !== 'panorama' && files.length !== 1) return { ok: false, error: '该操作只支持单张图片' };
    if (payload.action === 'panorama' && files.length < 2) return { ok: false, error: '全景拼接至少需要两张图片' };
    const tmpOut = path.join(store().dir(payload.id), `tmp-ops-${Date.now()}.png`);
    const args = ['--action', payload.action, '--out', tmpOut];
    for (const file of files) args.push('--in', file);
    if (payload.region) {
      const r = payload.region;
      args.push(
        '--x', String(Math.max(0, Math.round(r.x))),
        '--y', String(Math.max(0, Math.round(r.y))),
        '--w', String(Math.max(2, Math.round(r.w))),
        '--h', String(Math.max(2, Math.round(r.h))),
      );
    }
    if (payload.action === 'outpaint') {
      args.push('--pad', String(Math.max(1, Math.min(1024, Math.round(payload.pad || 128)))));
      args.push('--mode', payload.mode === 'reflect' ? 'reflect' : 'replicate');
    }
    if (payload.action === 'panorama') args.push('--mode', payload.mode === 'stitch' ? 'stitch' : 'concat');
    try {
      const res = await spawnPython(mediaScript('image_ops.py'), args, 'app:log', { send: () => {} });
      if (!res.ok) return { ok: false, error: res.output.slice(-300) || '本地处理失败' };
      const buffer = fs.readFileSync(tmpOut);
      return saveImageResult(payload.id, payload.action, buffer);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      fs.rmSync(tmpOut, { force: true });
    }
  },
);

/* ── 本地视频编辑（FFmpeg，无需模型） ── */
function probeDuration(file: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
      { windowsHide: true },
    );
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.on('error', () => resolve(0));
    child.on('close', () => {
      const value = Number(out.trim());
      resolve(Number.isFinite(value) ? value : 0);
    });
  });
}

const GRADE_PRESETS: Record<string, string> = {
  cinema: 'eq=contrast=1.08:brightness=-0.02:saturation=1.15',
  fresh: 'eq=brightness=0.03:contrast=1.02:saturation=1.12',
  mono: 'hue=s=0',
  contrast: 'eq=contrast=1.25:saturation=1.05',
  warm: 'colorbalance=rs=0.08:gs=0.02:bs=-0.06',
  cool: 'colorbalance=rs=-0.05:bs=0.08',
};

function atempoChain(factor: number): string {
  const parts: string[] = [];
  let rest = factor;
  while (rest > 2) { parts.push('atempo=2.0'); rest /= 2; }
  while (rest < 0.5) { parts.push('atempo=0.5'); rest /= 0.5; }
  parts.push(`atempo=${rest.toFixed(4)}`);
  return parts.join(',');
}

ipcMain.handle(
  'video:ops',
  async (
    _event,
    payload: {
      id: string;
      action: 'trim' | 'speed' | 'grade' | 'transition' | 'extractAudio' | 'removeSub' | 'objectRemove' | 'elementReplace' | 'motionBrush' | 'matteAI' | 'upscaleAI' | 'poseExtract' | 'frameAt';
      file: string;
      file2?: string;
      start?: number;
      end?: number;
      factor?: number;
      preset?: string;
      region?: { x: number; y: number; w: number; h: number };
      image?: string;
      samples?: number;
      motion?: { dx?: number; dy?: number; power?: number; duration?: number };
    },
  ) => {
    const actions = ['trim', 'speed', 'grade', 'transition', 'extractAudio', 'removeSub', 'objectRemove', 'elementReplace', 'motionBrush', 'matteAI', 'upscaleAI', 'poseExtract', 'frameAt'];
    if (!actions.includes(payload.action)) return { ok: false, error: '未知视频操作' };
    if (!payload.file || !fs.existsSync(payload.file)) return { ok: false, error: '源视频不存在' };
    const dir = store().dir(payload.id);
    const isAudio = payload.action === 'extractAudio';
    const outDir = path.join(dir, isAudio ? 'audio' : 'exports');
    fs.mkdirSync(outDir, { recursive: true });
    const name = `${payload.action}-${Date.now()}.${isAudio ? 'mp3' : payload.action === 'matteAI' ? 'mov' : 'mp4'}`;
    const target = path.join(outDir, name);
    const args: string[] = ['-y'];
    try {
      // 区域级本地处理：逐帧按区域做时域中值重建（主体消除）或贴图合成（元素替换）
      if (payload.action === 'objectRemove' || payload.action === 'elementReplace') {
        const r = payload.region;
        if (!r || !Number.isFinite(r.w) || !Number.isFinite(r.h) || r.w < 8 || r.h < 8) {
          return { ok: false, error: '请先框选要处理的主体区域（宽高需 ≥ 8 像素）' };
        }
        if (payload.action === 'elementReplace') {
          if (!payload.image || !fs.existsSync(payload.image)) {
            return { ok: false, error: '元素替换需要先选一张替换用的图片' };
          }
        }
        const regionArgs = [
          '--action', payload.action === 'objectRemove' ? 'remove' : 'replace',
          '--in', payload.file,
          '--out', target,
          '--x', String(Math.max(0, Math.round(r.x))),
          '--y', String(Math.max(0, Math.round(r.y))),
          '--w', String(Math.max(8, Math.round(r.w))),
          '--h', String(Math.max(8, Math.round(r.h))),
          '--samples', String(Math.max(5, Math.min(60, Math.round(Number(payload.samples) || 25)))),
        ];
        if (payload.action === 'elementReplace') regionArgs.push('--image', payload.image as string);
        const regionRun = await spawnPython(mediaScript('video_region.py'), regionArgs, 'app:log', { send: () => {} });
        if (!regionRun.ok || !fs.existsSync(target)) {
          return { ok: false, error: regionRun.output.slice(-300) || '本地视频区域处理失败' };
        }
        store().touch(payload.id);
        return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}` };
      }
      // 抽帧：给「续写 / 重拍」取首帧或末帧，作为图生视频的首帧输入
      if (payload.action === 'frameAt') {
        const at = Math.max(0, Number(payload.start) || 0);
        const frameTarget = target.replace(/\.mp4$/, '.png');
        const args = ['-y', '-ss', String(at), '-i', payload.file, '-frames:v', '1', frameTarget];
        const ok = await runFfmpeg(args, () => {});
        if (!ok || !fs.existsSync(frameTarget)) return { ok: false, error: '抽帧失败：请检查视频是否可解码' };
        return { ok: true, name: path.basename(frameTarget), path: `file:///${frameTarget.replace(/\\/g, '/')}` };
      }
      // 深度动作捕捉（本地段）：DWPose 逐帧提骨架并落盘 skeleton.json，不产出视频、不下发服务商
      if (payload.action === 'poseExtract') {
        const result = await extractSkeleton(payload.file, path.join(dir, 'pose'), (percent) =>
          videoProgress({ id: payload.id, nodeId: payload.id, stage: 'running', percent, elapsed: 0 }),
        );
        store().touch(payload.id);
        return {
          ok: true,
          name: path.basename(result.jsonPath),
          json: `file:///${result.jsonPath.replace(/\\/g, '/')}`,
          pose: { frames: result.frames, persons: result.persons, keypointCount: result.keypointCount, provider: result.provider },
        };
      }
      // AI 超分：按分辨率分档调度（低分辨率走 NanoVSR 时序模型，高分辨率走 Real-ESRGAN 逐帧分块）
      if (payload.action === 'upscaleAI') {
        const factor = Number(payload.factor) === 2 ? 2 : 4;
        try {
          const result = await upscaleVideoAuto({
            input: payload.file,
            output: target,
            factor,
            onProgress: (percent) =>
              videoProgress({ id: payload.id, nodeId: payload.id, stage: 'running', percent, elapsed: 0 }),
          });
          store().touch(payload.id);
          return {
            ok: true,
            name,
            path: `file:///${target.replace(/\\/g, '/')}`,
            upscale: {
              provider: result.provider,
              factor: result.factor,
              width: result.width,
              height: result.height,
              route: result.route,
            },
          };
        } catch (error) {
          // 只有权重缺失才降级；取消、素材损坏、编码失败等如实上报，不产出"假超分"
          if (!(VideoSrError.is(error) && error.code === 'MODEL_MISSING')) throw error;
        }
        // 权重缺失时不阻断：回退到插值放大，并在返回值里标明已降级，避免用户以为拿到了 AI 超分
        const fallbackArgs = [
          '-y', '-i', payload.file,
          '-vf', `scale=iw*${factor}:ih*${factor}:flags=lanczos,unsharp=5:5:0.6:5:5:0`,
          '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
          '-c:a', 'copy', '-movflags', '+faststart', target,
        ];
        const fallbackOk = await runFfmpeg(fallbackArgs, () => {});
        if (!fallbackOk || !fs.existsSync(target)) {
          return { ok: false, error: 'AI 超分权重缺失，且插值回退也失败，请检查 ffmpeg 与素材格式' };
        }
        store().touch(payload.id);
        return {
          ok: true,
          name,
          path: `file:///${target.replace(/\\/g, '/')}`,
          upscale: { provider: 'interpolate', factor, fallback: true, route: 'interpolate' },
        };
      }
      // 发丝级抠像：RMBG-1.4 逐帧推理 alpha，输出带 Alpha 的 ProRes 4444（权重缺失时明确报错并要求放置权重）
      if (payload.action === 'matteAI') {
        const result = await matteVideo(payload.file, target, (percent) =>
          videoProgress({ id: payload.id, nodeId: payload.id, stage: 'running', percent, elapsed: 0 }),
        );
        store().touch(payload.id);
        return {
          ok: true,
          name,
          path: `file:///${target.replace(/\\/g, '/')}`,
          matte: { provider: result.provider, frames: result.frames, width: result.width, height: result.height },
        };
      }
      // 运动笔刷：把图片指定区域按方向与强度持续位移，生成局部运动短视频（本机实现，不吃外部接口）
      if (payload.action === 'motionBrush') {
        const r = payload.region;
        if (!r || !Number.isFinite(r.w) || !Number.isFinite(r.h) || r.w < 8 || r.h < 8) {
          return { ok: false, error: '运动笔刷需要先框选区域（宽高需 ≥ 8 像素）' };
        }
        if (!/\.(png|jpe?g|webp|bmp)$/i.test(payload.file)) {
          return { ok: false, error: '运动笔刷的输入必须是图片（先选中一张图片节点）' };
        }
        const motion = payload.motion || {};
        const brushArgs = [
          '--image', payload.file,
          '--out', target,
          '--x', String(Math.max(0, Math.round(r.x))),
          '--y', String(Math.max(0, Math.round(r.y))),
          '--w', String(Math.max(8, Math.round(r.w))),
          '--h', String(Math.max(8, Math.round(r.h))),
          '--dx', String(Number(motion.dx) || 1),
          '--dy', String(Number(motion.dy) || 0),
          '--power', String(Math.max(0, Math.min(400, Number(motion.power) || 28))),
          '--duration', String(Math.max(0.5, Math.min(20, Number(motion.duration) || 3))),
        ];
        const brushRun = await spawnPython(mediaScript('motion_brush.py'), brushArgs, 'app:log', { send: () => {} });
        if (!brushRun.ok || !fs.existsSync(target)) {
          return { ok: false, error: brushRun.output.slice(-300) || '运动笔刷渲染失败' };
        }
        store().touch(payload.id);
        return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}` };
      }
      if (payload.action === 'trim') {
        const start = Math.max(0, Number(payload.start) || 0);
        const end = Number(payload.end) || 0;
        if (end <= start) return { ok: false, error: '结束时间必须大于开始时间' };
        args.push('-ss', String(start), '-to', String(end), '-i', payload.file,
          '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', target);
      } else if (payload.action === 'speed') {
        const factor = Number(payload.factor) || 1;
        if (factor < 0.25 || factor > 4) return { ok: false, error: '倍速范围为 0.25–4' };
        args.push('-i', payload.file, '-filter_complex',
          `[0:v]setpts=PTS/${factor}[v];[0:a]${atempoChain(factor)}[a]`,
          '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', target);
      } else if (payload.action === 'grade') {
        const filter = GRADE_PRESETS[String(payload.preset || '')];
        if (!filter) return { ok: false, error: '未知调色预设' };
        args.push('-i', payload.file, '-vf', filter, '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-c:a', 'copy', target);
      } else if (payload.action === 'removeSub') {
        const r = payload.region;
        if (!r || r.w < 2 || r.h < 2) return { ok: false, error: '请先框选字幕区域' };
        args.push('-i', payload.file, '-vf',
          `delogo=x=${Math.max(0, Math.round(r.x))}:y=${Math.max(0, Math.round(r.y))}:w=${Math.round(r.w)}:h=${Math.round(r.h)}`,
          '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-c:a', 'copy', target);
      } else if (payload.action === 'extractAudio') {
        args.push('-i', payload.file, '-vn', '-c:a', 'libmp3lame', '-q:a', '3', target);
      } else {
        if (!payload.file2 || !fs.existsSync(payload.file2)) return { ok: false, error: '转场需要第二段视频' };
        const duration = await probeDuration(payload.file);
        if (duration <= 1.2) return { ok: false, error: '第一段视频时长不足（需 > 1.2 秒）' };
        const offset = Math.max(0, duration - 1).toFixed(3);
        const prep = 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p';
        args.push('-i', payload.file, '-i', payload.file2, '-filter_complex',
          `[0:v]${prep}[v0];[1:v]${prep}[v1];[v0][v1]xfade=transition=fade:duration=1:offset=${offset}[v];[0:a][1:a]acrossfade=d=1[a]`,
          '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-c:a', 'aac', target);
      }
      const ok = await runFfmpeg(args, () => {});
      if (!ok || !fs.existsSync(target)) return { ok: false, error: 'FFmpeg 处理失败' };
      store().touch(payload.id);
      return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}` };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },
);

/* ── 本地媒体处理：画面裁切 / 片段截图 / 音频变速 / 音频切分 / 智能切分 ── */
const CROP_RATIOS: Record<string, number> = { '9:16': 9 / 16, '1:1': 1, '16:9': 16 / 9, '4:5': 4 / 5 };
const AUDIO_SPEED_FACTORS = [0.5, 0.75, 1.25, 1.5, 2];

/** 源文件必须落在项目目录内，避免把任意路径交给 ffmpeg */
function projectSource(id: unknown, file: unknown): string | null {
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) return null;
  if (typeof file !== 'string' || !file.trim()) return null;
  let root = '';
  try {
    root = path.resolve(store().dir(id));
  } catch {
    return null;
  }
  const abs = path.resolve(file);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return fs.existsSync(abs) ? abs : null;
}

/** ffmpeg 失败时把尾部日志带给渲染层，避免只回一句“失败” */
function ffmpegTail(lines: string[], max = 500): string {
  const text = lines.filter((line) => line && line.trim()).join('\n');
  if (!text) return '无输出';
  return text.length > max ? '…' + text.slice(-max) : text;
}

/** 系统 ffmpeg 是否可用，缺失时给可读提示而不是让 spawn 异常冒出去 */
function hasFfmpeg(): boolean {
  try {
    return spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

const FFMPEG_MISSING = '未检测到 ffmpeg，请先安装 ffmpeg 并加入系统 PATH 后再试';

/** 读视频首条流的像素尺寸，失败返回 0 */
function probeVideoSize(file: string): { width: number; height: number } {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file],
      { encoding: 'utf8' },
    ).trim();
    const [width, height] = out.split('x').map((value) => parseInt(value, 10) || 0);
    return { width, height };
  } catch {
    return { width: 0, height: 0 };
  }
}

/** 画面裁切：按比例居中裁切，输出新 mp4 落到项目 exports */
ipcMain.handle(CH_MEDIA.crop, async (_event, payload: { id: string; file: string; ratio: string }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源视频不存在或不在项目目录内' };
  const ratio = CROP_RATIOS[String(payload?.ratio)];
  if (!ratio) return { ok: false, error: '裁切比例只支持 9:16 / 1:1 / 16:9 / 4:5' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const size = probeVideoSize(source);
  if (!size.width || !size.height) return { ok: false, error: '读取源视频尺寸失败，无法按比例裁切' };
  let cw = size.width;
  let ch = size.height;
  if (size.width / size.height > ratio) cw = Math.round(size.height * ratio);
  else ch = Math.round(size.width / ratio);
  cw -= cw % 2;
  ch -= ch % 2;
  if (cw < 16 || ch < 16) return { ok: false, error: `裁切后尺寸过小（${cw}×${ch}）` };
  const x = Math.floor((size.width - cw) / 2);
  const y = Math.floor((size.height - ch) / 2);
  const outDir = path.join(store().dir(payload.id), 'exports');
  fs.mkdirSync(outDir, { recursive: true });
  const name = `crop-${Date.now()}.mp4`;
  const target = path.join(outDir, name);
  const logs: string[] = [];
  const ok = await runFfmpeg(
    ['-y', '-i', source, '-vf', `crop=${cw}:${ch}:${x}:${y},setsar=1`,
      '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-c:a', 'copy', '-movflags', '+faststart', target],
    (line) => logs.push(line),
  );
  if (!ok || !fs.existsSync(target)) return { ok: false, error: 'FFmpeg 裁切失败：' + ffmpegTail(logs) };
  store().touch(payload.id);
  return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}`, size: `${cw}x${ch}` };
});

/** 读首条视频流的像素格式，用于确认抠像输出是否真的带 Alpha 通道 */
function probePixFmt(file: string): string {
  try {
    return execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt', '-of', 'csv=p=0', file],
      { encoding: 'utf8' },
    ).trim();
  } catch {
    return '';
  }
}

/** 视频超分（本地）：lanczos 重采样 + unsharp 锐化，输出新 mp4；不冒充 AI 超分模型 */
ipcMain.handle(CH_MEDIA.upscale, async (_event, payload: { id: string; file: string; factor: number; sharpen?: number }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源视频不存在或不在项目目录内' };
  const factor = Number(payload?.factor);
  if (factor !== 2 && factor !== 4) return { ok: false, error: '放大倍数只支持 2 倍或 4 倍' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const size = probeVideoSize(source);
  if (!size.width || !size.height) return { ok: false, error: '读取源视频尺寸失败，无法超分' };
  const width = size.width * factor;
  const height = size.height * factor;
  if (width > 7680 || height > 4320) {
    return { ok: false, error: `放大后尺寸超出上限 7680×4320（本次 ${width}×${height}）` };
  }
  const sharpen = Math.min(1.5, Math.max(0, Number(payload?.sharpen ?? 0.6) || 0));
  const outDir = path.join(store().dir(payload.id), 'exports');
  fs.mkdirSync(outDir, { recursive: true });
  const name = `upscale-${Date.now()}.mp4`;
  const target = path.join(outDir, name);
  const filter = `scale=${width}:${height}:flags=lanczos${sharpen > 0 ? `,unsharp=5:5:${sharpen.toFixed(2)}` : ''}`;
  const logs: string[] = [];
  const ok = await runFfmpeg(
    ['-y', '-i', source, '-vf', filter, '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast',
      '-c:a', 'copy', '-movflags', '+faststart', target],
    (line) => logs.push(line),
  );
  if (!ok || !fs.existsSync(target)) return { ok: false, error: 'FFmpeg 超分失败：' + ffmpegTail(logs) };
  store().touch(payload.id);
  return {
    ok: true,
    name,
    path: `file:///${target.replace(/\\/g, '/')}`,
    from: `${size.width}x${size.height}`,
    size: `${width}x${height}`,
  };
});

/** 视频抠像（本地色键）：chromakey 抠掉纯色背景，优先 ProRes 4444（带 Alpha），失败回退 VP9 WebM */
ipcMain.handle(CH_MEDIA.chroma, async (
  _event,
  payload: { id: string; file: string; color?: string; similarity?: number; blend?: number },
) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源视频不存在或不在项目目录内' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const hex = String(payload?.color || '#00ff00').replace(/^#/, '').toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(hex)) return { ok: false, error: '键色需为 #RRGGBB 格式' };
  const similarity = Math.min(1, Math.max(0.01, Number(payload?.similarity ?? 0.25) || 0.25));
  const blend = Math.min(1, Math.max(0, Number(payload?.blend ?? 0.1)));
  const outDir = path.join(store().dir(payload.id), 'exports');
  fs.mkdirSync(outDir, { recursive: true });
  const filter = `chromakey=0x${hex}:${similarity.toFixed(2)}:${blend.toFixed(2)},format=yuva444p10le`;
  const stamp = Date.now();
  const attempts = [
    {
      name: `chroma-${stamp}.mov`,
      args: ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-c:a', 'copy'],
    },
    {
      name: `chroma-${stamp}.webm`,
      args: ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '2M', '-auto-alt-ref', '0', '-c:a', 'libopus'],
    },
  ];
  const logs: string[] = [];
  for (const attempt of attempts) {
    const target = path.join(outDir, attempt.name);
    const ok = await runFfmpeg(['-y', '-i', source, '-vf', filter, ...attempt.args, target], (line) => logs.push(line));
    if (!ok || !fs.existsSync(target)) continue;
    store().touch(payload.id);
    const pixFmt = probePixFmt(target);
    return {
      ok: true,
      name: attempt.name,
      path: `file:///${target.replace(/\\/g, '/')}`,
      color: `#${hex}`,
      pixFmt: pixFmt || 'unknown',
      alpha: /yuva|rgba|argb|abgr/.test(pixFmt),
      container: attempt.name.endsWith('.mov') ? 'mov' : 'webm',
    };
  }
  return { ok: false, error: 'FFmpeg 抠像失败：' + ffmpegTail(logs) };
});

/** 创意片头（本地模板）：渲染层画好标题卡 PNG → ffmpeg 定格 + 淡入淡出成 mp4 */
ipcMain.handle(CH_MEDIA.card, async (_event, payload: { id: string; dataUrl: string; duration: number; fade?: number }) => {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(payload?.dataUrl || ''));
  if (!match) return { ok: false, error: '仅支持 PNG 图片数据' };
  const duration = Number(payload?.duration);
  if (![3, 5, 8].includes(duration)) return { ok: false, error: '片头时长只支持 3 / 5 / 8 秒' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const dir = store().dir(payload.id);
  const image = path.join(dir, `tmp-card-${Date.now()}.png`);
  fs.writeFileSync(image, Buffer.from(match[1], 'base64'));
  const outDir = path.join(dir, 'exports');
  fs.mkdirSync(outDir, { recursive: true });
  const name = `card-${Date.now()}.mp4`;
  const target = path.join(outDir, name);
  const fade = Math.min(duration / 2, Math.max(0.2, Number(payload?.fade ?? 0.8) || 0.8));
  const logs: string[] = [];
  try {
    const ok = await runFfmpeg(
      ['-y', '-loop', '1', '-i', image, '-t', String(duration),
        '-vf', `fade=t=in:st=0:d=${fade.toFixed(2)},fade=t=out:st=${(duration - fade).toFixed(2)}:d=${fade.toFixed(2)},format=yuv420p`,
        '-r', '30', '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-movflags', '+faststart', target],
      (line) => logs.push(line),
    );
    if (!ok || !fs.existsSync(target)) return { ok: false, error: 'FFmpeg 片头渲染失败：' + ffmpegTail(logs) };
    store().touch(payload.id);
    return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}`, duration, fade };
  } finally {
    fs.rmSync(image, { force: true });
  }
});

/** 解析 SRT 为「起止秒 + 台词」列表，供按台词边界切分使用 */
function parseSrtSegments(text: string): { start: number; end: number; text: string }[] {
  const toSeconds = (stamp: string): number => {
    const match = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(stamp);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4].padEnd(3, '0')) / 1000;
  };
  const segments: { start: number; end: number; text: string }[] = [];
  String(text || '').split(/\r?\n\r?\n/).forEach((block) => {
    const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const timeLine = lines.find((line) => line.includes('-->'));
    if (!timeLine) return;
    const [from, to] = timeLine.split('-->').map((part) => part.trim());
    const body = lines.filter((line) => line !== timeLine && !/^\d+$/.test(line)).join(' ');
    if (!body) return;
    segments.push({ start: toSeconds(from), end: toSeconds(to), text: body });
  });
  return segments;
}

/** 智能切分（台词边界）：本地 faster-whisper 识别每句起止，句首作为切点返回，供预览微调 */
ipcMain.handle(CH_MEDIA.speechCuts, async (_event, payload: { id: string; file: string; language?: string }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源音频不存在或不在项目目录内' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const dir = store().dir(payload.id);
  const audioDir = path.join(dir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  const stamp = Date.now();
  const wav = path.join(audioDir, `speech-src-${stamp}.mp3`);
  const logs: string[] = [];
  try {
    const extracted = await runFfmpeg(['-y', '-i', source, '-vn', '-c:a', 'libmp3lame', '-q:a', '3', wav],
      (line) => logs.push(line));
    if (!extracted || !fs.existsSync(wav)) return { ok: false, error: '抽音轨失败：' + ffmpegTail(logs) };
    const srt = path.join(audioDir, `speech-${stamp}.srt`);
    const language = String(payload?.language || 'auto');
    const asr = await spawnPython(
      mediaScript('asr.py'),
      ['--input', wav, '--out', srt, '--model', asrModelDir() || 'small', '--language', language],
      'audio:log',
      { send: () => undefined },
    );
    if (!asr.ok) return { ok: false, error: '本地语音识别失败：' + explainAsrError(asr.output) };
    if (!fs.existsSync(srt)) return { ok: false, error: '语音识别未产出文本，无法按台词切分' };
    const segments = parseSrtSegments(fs.readFileSync(srt, 'utf8'));
    if (!segments.length) return { ok: false, error: '语音识别没有识别到台词（可能整段无人声）' };
    const duration = probeSeconds(source);
    // VAD 对齐：把 ASR 段映射到真实语音区间，丢掉落在静音里的幻觉段，切点夹到语音段内。
    // VAD 不可用时不阻断，退化为原来的「按句首切」，并在返回里说明。
    const vad = await detectSpeech(wav, { duration: duration || undefined, engine: 'auto' });
    let cuts: { time: number; text: string }[] = [];
    let vadNote = '';
    if (vad.ok) {
      const aligned = alignCuts(segments, vad.speech, duration || vad.duration);
      cuts = aligned.cuts.map((cut) => ({ time: cut.time, text: cut.text.slice(0, 24) }));
      // 引擎必须写清楚：内置 ONNX / Python / ffmpeg 兜底三者的精度不在一个档位
      const engineLabel = vad.engine === 'silero-onnx'
        ? 'Silero VAD（内置）'
        : vad.engine === 'silero'
          ? 'Silero VAD（Python）'
          : 'ffmpeg 静音检测（兜底，精度较低）';
      vadNote = `${engineLabel}对齐：语音 ${vad.speech.length} 段，丢弃静音段 ${aligned.dropped} 条，夹取 ${aligned.clamped} 条`;
    } else {
      const fallback = alignCuts(segments, [{ start: 0, end: duration || segments[segments.length - 1].end }], duration);
      cuts = fallback.cuts.map((cut) => ({ time: cut.time, text: cut.text.slice(0, 24) }));
      const why = vad.warnings.filter(Boolean).slice(-1)[0] || vad.error?.hint || vad.error?.code || '未知原因';
      vadNote = `VAD 未参与（${why}）：按句首切`;
    }
    if (!cuts.length) return { ok: false, error: `只识别到 ${segments.length} 句，没有可用的句间切点` };
    store().touch(payload.id);
    return {
      ok: true,
      duration: duration || segments[segments.length - 1].end,
      srt,
      segments,
      cuts,
      vad: { engine: vad.engine || '', ok: vad.ok, note: vadNote, speech: vad.ok ? vad.speech : [] },
    };
  } finally {
    fs.rmSync(wav, { force: true });
  }
});

/**
 * 缩略图源校验：只接受项目目录内的图片。
 * 渲染层传来的是 `file:///` URL（画布节点里存的就是这个形态），先还原成本地路径再判断归属。
 */
function thumbSource(id: string, file: string): { abs?: string; error?: string } {
  const projectId = String(id || '').trim();
  if (!projectId) return { error: '缺少项目 ID' };
  const raw = String(file || '').trim();
  if (!raw) return { error: '缺少源图路径' };
  let local = raw;
  if (/^file:\/\/\//i.test(raw)) {
    try {
      local = decodeURIComponent(raw.replace(/^file:\/\/\//i, '')).replace(/\//g, path.sep);
    } catch {
      return { error: '源图路径转义非法' };
    }
  }
  let root = '';
  try {
    root = path.resolve(store().dir(projectId)) + path.sep;
  } catch (err) {
    return { error: `项目目录不可用：${(err as Error).message}` };
  }
  const abs = path.resolve(local);
  if (!abs.startsWith(root)) return { error: '源图必须位于当前项目目录内' };
  if (!fs.existsSync(abs)) return { error: '源图不存在' };
  const stat = fs.statSync(abs);
  if (!stat.isFile()) return { error: '源图不是文件' };
  if (stat.size > 200 * 1024 * 1024) return { error: '源图超过 200MB，不适合做缩略图' };
  return { abs };
}

/** 单张缩略图：命中缓存直接回小图路径，没有缓存才拉起一次 ffmpeg */
ipcMain.handle(
  CH_MEDIA.thumb,
  async (_event, payload: { id: string; file: string; maxEdge?: number; quality?: number }) => {
    const src = thumbSource(payload?.id, payload?.file);
    if (!src.abs) return { ok: false, error: src.error };
    if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
    const res = await ensureThumb({ file: src.abs, maxEdge: payload?.maxEdge, quality: payload?.quality });
    if (!res.ok) return { ok: false, code: res.error?.code || 'thumb_failed', error: res.error?.hint || '缩略图生成失败' };
    return { ok: true, url: res.url, file: res.file, bytes: res.bytes, cached: Boolean(res.cached) };
  },
);

/** 批量缩略图：保持入参顺序，单张失败只回该张失败，不影响整批 */
ipcMain.handle(
  CH_MEDIA.thumbs,
  async (_event, payload: { id: string; files: string[]; maxEdge?: number; quality?: number }) => {
    const files = Array.isArray(payload?.files) ? payload.files.slice(0, 128) : [];
    if (!files.length) return { ok: false, error: '没有要生成缩略图的文件' };
    if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
    const items = await Promise.all(
      files.map(async (file) => {
        const src = thumbSource(payload?.id, file);
        if (!src.abs) return { ok: false, file, error: src.error };
        const res = await ensureThumb({ file: src.abs, maxEdge: payload?.maxEdge, quality: payload?.quality });
        if (!res.ok) return { ok: false, file, code: res.error?.code || 'thumb_failed', error: res.error?.hint };
        return { ok: true, file, url: res.url, bytes: res.bytes, cached: Boolean(res.cached) };
      }),
    );
    return { ok: true, items };
  },
);

/** 缩略图缓存自检：命中/未命中/合并/淘汰计数，供诊断面板与门禁读取 */
ipcMain.handle(CH_MEDIA.thumbStats, () => ({ ok: true, stats: thumbStats() }));

/** 语音检测引擎自检：哪个引擎在用、没走内置 silero 的原因（支持排查用，不涉隐私） */
ipcMain.handle(CH_MEDIA.vadStatus, async () => {
  const status = await detectVad();
  const onnx = await onnxStatus();
  return {
    ok: true,
    preferred: status.preferred,
    engines: {
      sileroOnnx: { ok: onnx.ok, reason: onnx.reason, modelPath: onnx.modelPath, runtime: onnx.runtime },
      silero: status.silero,
      ffmpegSilence: status.ffmpegSilence,
    },
  };
});

/** 片段截图：按时间点取一帧 PNG 落到项目 assets */
ipcMain.handle(CH_MEDIA.frame, (event, payload: { id: string; file: string; at: number }) =>
  runExportJob(event, 'frame', `抽帧 ${Number(payload?.at || 0).toFixed(2)}s`, () => runFrameExport(payload)));

async function runFrameExport(payload: { id: string; file: string; at: number }) {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源视频不存在或不在项目目录内' };
  const at = Number(payload?.at);
  if (!Number.isFinite(at) || at < 0) return { ok: false, error: '截图时间点需为大于或等于 0 的数字' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const duration = probeSeconds(source);
  if (duration > 0 && at > duration + 0.05) {
    return { ok: false, error: `截图时间点超出视频时长（${duration.toFixed(2)} 秒）` };
  }
  const tmp = path.join(store().dir(payload.id), `tmp-frame-${Date.now()}.png`);
  const logs: string[] = [];
  try {
    const ok = await runFfmpeg(
      ['-y', '-ss', at.toFixed(3), '-i', source, '-frames:v', '1', '-q:v', '2', tmp],
      (line) => logs.push(line),
    );
    if (!ok || !fs.existsSync(tmp)) return { ok: false, error: 'FFmpeg 截图失败：' + ffmpegTail(logs) };
    const saved = saveImageResult(payload.id, 'frame', fs.readFileSync(tmp));
    return { ...saved, at };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** 音频变速：atempo 链路（0.5–2.0 单级即可），输出新 mp3 落到项目 audio */
ipcMain.handle(CH_MEDIA.audioSpeed, async (_event, payload: { id: string; file: string; factor: number }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源音频不存在或不在项目目录内' };
  const factor = Number(payload?.factor);
  if (!AUDIO_SPEED_FACTORS.includes(factor)) {
    return { ok: false, error: '音频倍速只支持 0.5 / 0.75 / 1.25 / 1.5 / 2.0' };
  }
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const outDir = path.join(store().dir(payload.id), 'audio');
  fs.mkdirSync(outDir, { recursive: true });
  const name = `speed-${Date.now()}.mp3`;
  const target = path.join(outDir, name);
  const logs: string[] = [];
  const ok = await runFfmpeg(
    ['-y', '-i', source, '-vn', '-filter:a', atempoChain(factor), '-c:a', 'libmp3lame', '-q:a', '2', target],
    (line) => logs.push(line),
  );
  if (!ok || !fs.existsSync(target)) return { ok: false, error: 'FFmpeg 变速失败：' + ffmpegTail(logs) };
  store().touch(payload.id);
  return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}`, factor };
});

/** 自定义切分：按起止秒裁出音频片段，输出新 mp3 落到项目 audio */
ipcMain.handle(CH_MEDIA.audioTrim, async (_event, payload: { id: string; file: string; start: number; end: number }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源音频不存在或不在项目目录内' };
  const start = Number(payload?.start);
  const end = Number(payload?.end);
  if (!Number.isFinite(start) || start < 0) return { ok: false, error: '开始秒需为大于或等于 0 的数字' };
  if (!Number.isFinite(end) || end <= start) return { ok: false, error: '结束秒需为数字，且必须大于开始秒' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const duration = probeSeconds(source);
  if (duration > 0 && end > duration + 0.05) {
    return { ok: false, error: `结束秒超出音频时长（${duration.toFixed(2)} 秒）` };
  }
  const outDir = path.join(store().dir(payload.id), 'audio');
  fs.mkdirSync(outDir, { recursive: true });
  const name = `trim-${Date.now()}.mp3`;
  const target = path.join(outDir, name);
  const logs: string[] = [];
  const ok = await runFfmpeg(
    ['-y', '-ss', start.toFixed(3), '-i', source, '-t', (end - start).toFixed(3),
      '-vn', '-c:a', 'libmp3lame', '-q:a', '2', target],
    (line) => logs.push(line),
  );
  if (!ok || !fs.existsSync(target)) return { ok: false, error: 'FFmpeg 切分失败：' + ffmpegTail(logs) };
  store().touch(payload.id);
  return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}`, start, end };
});

/** 从 silencedetect 日志里还原静音区间（unfinished 的尾部静音按音频总长补齐） */
function parseSilences(lines: string[], duration: number): { start: number; end: number }[] {
  const list: { start: number; end: number }[] = [];
  let open: number | null = null;
  for (const line of lines) {
    const startHit = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (startHit) {
      open = Math.max(0, Number(startHit[1]));
      continue;
    }
    const endHit = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (endHit && open !== null) {
      list.push({ start: open, end: Math.max(open, Number(endHit[1])) });
      open = null;
    }
  }
  if (open !== null && duration > open) list.push({ start: open, end: duration });
  return list;
}

/** 按给定区间切出多段 mp3：智能切分与「按预览切点切分」共用同一落盘逻辑 */
async function sliceAudioRanges(
  id: string,
  source: string,
  ranges: { start: number; end: number }[],
  prefix: string,
): Promise<{ ok: true; items: { name: string; path: string; start: number; end: number; duration: number }[] } | { ok: false; error: string }> {
  const outDir = path.join(store().dir(id), 'audio');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = Date.now();
  const items: { name: string; path: string; start: number; end: number; duration: number }[] = [];
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index];
    const name = `${prefix}-${stamp}-${String(index + 1).padStart(2, '0')}.mp3`;
    const target = path.join(outDir, name);
    const logs: string[] = [];
    const ok = await runFfmpeg(
      ['-y', '-ss', range.start.toFixed(3), '-i', source, '-t', (range.end - range.start).toFixed(3),
        '-vn', '-c:a', 'libmp3lame', '-q:a', '2', target],
      (line) => logs.push(line),
    );
    if (!ok || !fs.existsSync(target)) {
      return { ok: false, error: `第 ${index + 1} 段切分失败：` + ffmpegTail(logs) };
    }
    items.push({
      name,
      path: `file:///${target.replace(/\\/g, '/')}`,
      start: range.start,
      end: range.end,
      duration: Number((range.end - range.start).toFixed(3)),
    });
  }
  return { ok: true, items };
}

/** 智能切分：silencedetect 探静音段，按静音中点切成多段音频 */
ipcMain.handle(
  CH_MEDIA.audioSplit,
  async (_event, payload: { id: string; file: string; noise?: number; minSilence?: number }) => {
    const source = projectSource(payload?.id, payload?.file);
    if (!source) return { ok: false, error: '源音频不存在或不在项目目录内' };
    const noise = Math.min(-10, Math.max(-60, Number(payload?.noise) || -30));
    const minSilence = Math.min(5, Math.max(0.1, Number(payload?.minSilence) || 0.4));
    if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
    const duration = probeSeconds(source);
    if (duration <= 0) return { ok: false, error: '读取音频时长失败，无法智能切分' };
    const detect: string[] = [];
    const detected = await runFfmpeg(
      ['-y', '-i', source, '-af', `silencedetect=noise=${noise}dB:d=${minSilence}`, '-f', 'null', '-'],
      (line) => detect.push(line),
    );
    if (!detected) return { ok: false, error: '静音检测失败：' + ffmpegTail(detect) };
    const silences = parseSilences(detect, duration);
    const cuts: number[] = [];
    silences.forEach((item) => {
      const mid = (item.start + item.end) / 2;
      if (mid > 0.25 && mid < duration - 0.25) cuts.push(Number(mid.toFixed(3)));
    });
    if (!cuts.length) {
      return {
        ok: false,
        error: `未检测到可用静音段（阈值 ${noise}dB / 最短 ${minSilence}s），可放宽阈值或缩短最短静音后再试`,
      };
    }
    // 开头整段静音直接跳过，避免首段是空白
    let from = 0;
    for (const item of silences) {
      if (item.start <= 0.05) {
        from = Math.min(item.end, duration);
        break;
      }
    }
    const ranges: { start: number; end: number }[] = [];
    for (const cut of cuts) {
      if (cut - from >= 0.2) {
        ranges.push({ start: from, end: cut });
        from = cut;
      }
    }
    if (duration - from >= 0.2) ranges.push({ start: from, end: duration });
    if (!ranges.length) return { ok: false, error: '静音段都集中在首尾或间隔过短，切不出有效片段，请调整阈值后再试' };
    const limited = ranges.slice(0, 10);
    const sliced = await sliceAudioRanges(payload.id, source, limited, 'split');
    if (!sliced.ok) return { ok: false, error: sliced.error };
    const items = sliced.items;
    store().touch(payload.id);
    return { ok: true, items, total: items.length, truncated: ranges.length > limited.length };
  },
);

/** 波形与能量采样率：8kHz 单声道足够画峰值包络，10 分钟音频也只要约 9.6MB 内存 */
const PCM_RATE = 8000;

/** 解码成 16bit 单声道 PCM（写临时 raw 再读回，避免二进制走日志通道） */
async function decodePcmMono(
  id: string,
  source: string,
): Promise<{ ok: true; data: Int16Array } | { ok: false; error: string }> {
  const tmp = path.join(store().dir(id), `tmp-pcm-${Date.now()}.raw`);
  const logs: string[] = [];
  try {
    const ok = await runFfmpeg(
      ['-y', '-i', source, '-vn', '-ac', '1', '-ar', String(PCM_RATE), '-f', 's16le', tmp],
      (line) => logs.push(line),
    );
    if (!ok || !fs.existsSync(tmp)) return { ok: false, error: '音频解码失败：' + ffmpegTail(logs) };
    const buf = fs.readFileSync(tmp);
    const bytes = buf.length - (buf.length % 2);
    if (!bytes) return { ok: false, error: '音频为空（解码后没有采样数据）' };
    const view = buf.subarray(0, bytes);
    if (view.byteOffset % 2 === 0) {
      return { ok: true, data: new Int16Array(view.buffer, view.byteOffset, bytes / 2) };
    }
    const copy = new Int16Array(bytes / 2);
    for (let i = 0; i < copy.length; i += 1) copy[i] = view.readInt16LE(i * 2);
    return { ok: true, data: copy };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** 指定时间窗的 RMS 能量（dBFS，-80 表示近乎静音） */
function windowDb(data: Int16Array, from: number, to: number): number | null {
  const start = Math.max(0, Math.floor(from * PCM_RATE));
  const end = Math.min(data.length, Math.ceil(to * PCM_RATE));
  if (end <= start) return null;
  let sum = 0;
  for (let i = start; i < end; i += 1) {
    const v = data[i] / 32768;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / (end - start));
  if (!(rms > 0)) return -80;
  return Math.max(-80, Math.round(20 * Math.log10(rms) * 10) / 10);
}

/** 从 showinfo 日志里还原镜头切换时间点（相邻过近的合并，首尾各留 0.05 秒余量） */
function parseSceneTimes(lines: string[], duration: number): number[] {
  const list: number[] = [];
  for (const line of lines) {
    const hit = /pts_time:\s*(-?[\d.]+)/.exec(line);
    if (!hit) continue;
    const t = Number(hit[1]);
    if (!Number.isFinite(t) || t <= 0.05) continue;
    if (duration > 0 && t >= duration - 0.05) continue;
    if (list.length && t - list[list.length - 1] < 0.15) continue;
    list.push(Number(t.toFixed(3)));
  }
  return list.sort((a, b) => a - b);
}

/** 逐帧拉片：select 场景切分 + showinfo 取时间点，返回镜头表 */
ipcMain.handle(CH_MEDIA.shots, async (_event, payload: { id: string; file: string; threshold?: number }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源视频不存在或不在项目目录内' };
  const raw = Number(payload?.threshold);
  const threshold = Number.isFinite(raw) ? Math.min(0.9, Math.max(0.1, raw)) : 0.4;
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const duration = probeSeconds(source);
  if (duration <= 0) return { ok: false, error: '读取视频时长失败，无法做镜头切分' };
  const logs: string[] = [];
  const ok = await runFfmpeg(
    ['-y', '-i', source, '-an', '-vf', `select='gt(scene,${threshold.toFixed(2)})',showinfo`, '-f', 'null', '-'],
    (line) => logs.push(line),
  );
  if (!ok) return { ok: false, error: '镜头检测失败：' + ffmpegTail(logs) };
  const cuts = parseSceneTimes(logs, duration);
  const starts = [0].concat(cuts);
  const shots = starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : Number(duration.toFixed(3));
    return {
      index: index + 1,
      start: Number(start.toFixed(3)),
      end,
      duration: Number((end - start).toFixed(3)),
    };
  });
  return { ok: true, duration: Number(duration.toFixed(3)), threshold, boundaries: cuts.length, shots };
});

/** 静音切点检测：只返回切点与前后能量，不落盘，供面板预览微调 */
ipcMain.handle(
  CH_MEDIA.audioDetect,
  async (_event, payload: { id: string; file: string; noise?: number; minSilence?: number }) => {
    const source = projectSource(payload?.id, payload?.file);
    if (!source) return { ok: false, error: '源音频不存在或不在项目目录内' };
    const noise = Math.min(-10, Math.max(-60, Number(payload?.noise) || -30));
    const minSilence = Math.min(5, Math.max(0.1, Number(payload?.minSilence) || 0.4));
    if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
    const duration = probeSeconds(source);
    if (duration <= 0) return { ok: false, error: '读取音频时长失败，无法检测切点' };
    const detect: string[] = [];
    const detected = await runFfmpeg(
      ['-y', '-i', source, '-af', `silencedetect=noise=${noise}dB:d=${minSilence}`, '-f', 'null', '-'],
      (line) => detect.push(line),
    );
    if (!detected) return { ok: false, error: '静音检测失败：' + ffmpegTail(detect) };
    const silences = parseSilences(detect, duration);
    const cuts: { time: number; before: number | null; after: number | null; from: number; to: number }[] = [];
    silences.forEach((item) => {
      const mid = (item.start + item.end) / 2;
      if (mid > 0.25 && mid < duration - 0.25) {
        cuts.push({
          time: Number(mid.toFixed(3)),
          before: null,
          after: null,
          from: Number(item.start.toFixed(3)),
          to: Number(item.end.toFixed(3)),
        });
      }
    });
    if (!cuts.length) {
      return {
        ok: false,
        error: `未检测到可用静音段（阈值 ${noise}dB / 最短 ${minSilence}s），可放宽阈值或缩短最短静音后再试`,
      };
    }
    // 能量用于判断切点是否落在真正的静音谷：解码失败不影响切点返回
    const pcm = await decodePcmMono(payload.id, source);
    if (pcm.ok) {
      cuts.forEach((cut) => {
        cut.before = windowDb(pcm.data, cut.time - 0.2, cut.time);
        cut.after = windowDb(pcm.data, cut.time, cut.time + 0.2);
      });
    }
    return {
      ok: true,
      duration: Number(duration.toFixed(3)),
      noise,
      minSilence,
      silences: silences.map((item) => ({ start: Number(item.start.toFixed(3)), end: Number(item.end.toFixed(3)) })),
      cuts,
    };
  },
);

/** 按预览确认后的切点切分：切点由渲染层回传，主进程不再重新检测 */
ipcMain.handle(CH_MEDIA.audioSplitAt, async (_event, payload: { id: string; file: string; cuts: number[] }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源音频不存在或不在项目目录内' };
  if (!Array.isArray(payload?.cuts) || !payload.cuts.length) {
    return { ok: false, error: '请先检测或手动补上至少 1 个切点' };
  }
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const duration = probeSeconds(source);
  if (duration <= 0) return { ok: false, error: '读取音频时长失败，无法切分' };
  const cuts: number[] = [];
  for (const value of payload.cuts) {
    const time = Number(value);
    if (!Number.isFinite(time)) return { ok: false, error: '切点需为数字' };
    if (time <= 0.05 || time >= duration - 0.05) {
      return { ok: false, error: `切点 ${time} 超出可用范围（0.05–${(duration - 0.05).toFixed(2)} 秒）` };
    }
    cuts.push(Number(time.toFixed(3)));
  }
  cuts.sort((a, b) => a - b);
  for (let i = 1; i < cuts.length; i += 1) {
    if (cuts[i] - cuts[i - 1] < 0.05) {
      return { ok: false, error: `切点 ${cuts[i - 1]}s 与 ${cuts[i]}s 间隔不足 0.05 秒，请微调后再切` };
    }
  }
  if (cuts.length > 9) return { ok: false, error: '切点最多 9 个（切出 10 段以内）' };
  const ranges: { start: number; end: number }[] = [];
  let from = 0;
  for (const cut of cuts) {
    ranges.push({ start: from, end: cut });
    from = cut;
  }
  ranges.push({ start: from, end: Number(duration.toFixed(3)) });
  const sliced = await sliceAudioRanges(payload.id, source, ranges, 'cut');
  if (!sliced.ok) return { ok: false, error: sliced.error };
  store().touch(payload.id);
  return {
    ok: true,
    items: sliced.items,
    total: sliced.items.length,
    cuts,
    duration: Number(duration.toFixed(3)),
  };
});

/** 波形峰值：按请求宽度抽桶取峰值并归一化，供前端 canvas 直接绘制 */
ipcMain.handle(CH_MEDIA.waveform, async (_event, payload: { id: string; file: string; peaks?: number }) => {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源音频不存在或不在项目目录内' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const buckets = Math.min(4000, Math.max(100, Math.round(Number(payload?.peaks) || 800)));
  const pcm = await decodePcmMono(payload.id, source);
  if (!pcm.ok) return { ok: false, error: pcm.error };
  const data = pcm.data;
  if (!data.length) return { ok: false, error: '音频为空（解码后没有采样数据）' };
  const per = data.length / buckets;
  const values: number[] = [];
  let max = 0;
  for (let i = 0; i < buckets; i += 1) {
    const start = Math.floor(i * per);
    const end = Math.min(data.length, Math.max(start + 1, Math.floor((i + 1) * per)));
    let peak = 0;
    for (let j = start; j < end; j += 1) {
      const v = Math.abs(data[j]);
      if (v > peak) peak = v;
    }
    values.push(peak / 32768);
    if (peak > max) max = peak;
  }
  const peaksOut = values.map((v) => (max > 0 ? Math.round((v / max) * 1000) / 1000 : 0));
  const duration = Number((data.length / PCM_RATE).toFixed(3));
  return { ok: true, peaks: peaksOut, buckets, duration, sampleRate: PCM_RATE };
});

/* ── 画布命名版本 / 快照 ── */
function snapshotDir(id: string): string {
  return path.join(store().dir(id), 'snapshots');
}

function snapshotName(file: string): string {
  const base = path.basename(file);
  if (!/^[\w\-\u4e00-\u9fa5.]+\.json$/.test(base)) throw new Error('快照文件名无效');
  return base;
}

ipcMain.handle(CH_IPC.canvasSnapshotSave, (_event, payload: { id: string; name?: string }) => {
  const canvasFile = path.join(store().dir(payload.id), 'canvas.json');
  if (!fs.existsSync(canvasFile)) return { ok: false, error: '画布还没有内容可保存' };
  const dir = snapshotDir(payload.id);
  fs.mkdirSync(dir, { recursive: true });
  const label = String(payload.name || '未命名版本').replace(/[^\w\-\u4e00-\u9fa5]/g, '_').slice(0, 40) || '版本';
  const file = `${Date.now()}-${label}.json`;
  fs.copyFileSync(canvasFile, path.join(dir, file));
  return { ok: true, file, name: label };
});

ipcMain.handle(CH_IPC.canvasSnapshotList, (_event, payload: { id: string }) => {
  const dir = snapshotDir(payload.id);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => {
      let nodes = 0;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, ''));
        nodes = Array.isArray(data.nodes) ? data.nodes.length : 0;
      } catch { /* 忽略损坏快照 */ }
      const stat = fs.statSync(path.join(dir, file));
      return { file, name: file.replace(/^\d+-/, '').replace(/\.json$/, ''), createdAt: stat.mtimeMs, nodes };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
});

ipcMain.handle(CH_IPC.canvasSnapshotRestore, (_event, payload: { id: string; file: string }) => {
  try {
    const file = snapshotName(payload.file);
    const source = path.join(snapshotDir(payload.id), file);
    if (!fs.existsSync(source)) return { ok: false, error: '快照不存在' };
    const canvasFile = path.join(store().dir(payload.id), 'canvas.json');
    if (fs.existsSync(canvasFile)) {
      const dir = snapshotDir(payload.id);
      fs.copyFileSync(canvasFile, path.join(dir, `${Date.now()}-恢复前自动备份.json`));
    }
    fs.copyFileSync(source, canvasFile);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

ipcMain.handle(CH_IPC.canvasSnapshotDelete, (_event, payload: { id: string; file: string }) => {
  try {
    const target = path.join(snapshotDir(payload.id), snapshotName(payload.file));
    if (!fs.existsSync(target)) return { ok: false, error: '快照不存在' };
    fs.rmSync(target, { force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

/* ── 云端视频能力（video:ai）：提示词反推 / 多语种翻配 / 动作捕捉 ──
   创意片头不走这里，直接复用 video:generate。 */
const VIDEO_LANG_LABELS: Record<string, string> = { en: '英语', ja: '日语', ko: '韩语', es: '西班牙语', zh: '中文' };

/** 抽帧反推：本地均匀抽 3–5 帧 → 视觉模型读图 → 合成一段视频提示词 */
async function describeVideoFrames(
  payload: { id: string; file: string; frames?: number },
): Promise<{ ok: boolean; prompt?: string; frames?: number; duration?: number; error?: string }> {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源视频不存在或不在项目目录内' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const duration = probeSeconds(source);
  if (!(duration > 0)) return { ok: false, error: '读取视频时长失败，无法按间隔抽帧' };
  const count = Math.max(3, Math.min(5, Math.round(Number(payload?.frames) || 4)));
  const cfg = chatConfig(store().dir(payload.id));
  if (!cfg.baseUrl) return { ok: false, error: '未配置大语言模型接口，请在设置 → 模型接入配置模型' };
  if (!cfg.apiKey) return { ok: false, error: '未配置大语言模型 API Key，请在设置 → 模型接入配置模型' };
  const tmpDir = path.join(store().dir(payload.id), `tmp-vframes-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const images: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const at = (duration * (i + 0.5)) / count;
      const frame = path.join(tmpDir, `frame-${i + 1}.png`);
      const logs: string[] = [];
      const ok = await runFfmpeg(['-y', '-ss', at.toFixed(3), '-i', source, '-frames:v', '1', '-q:v', '2', frame], (line) => logs.push(line));
      if (!ok || !fs.existsSync(frame)) return { ok: false, error: `第 ${i + 1} 帧抽取失败：${ffmpegTail(logs)}` };
      images.push(`data:image/png;base64,${fs.readFileSync(frame).toString('base64')}`);
    }
    const res = await desktopFetch(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.3,
        messages: [{
          role: 'user',
          content: [
            {
              type: 'text',
              text: `这是一段视频按时间顺序均匀抽出的 ${count} 帧画面。请据此输出一段可直接用于文生视频的中文提示词：主体、动作走向、场景、镜头运动、光线、色彩、风格与节奏。只输出提示词本身，不要解释、不要 Markdown。`,
            },
            ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
          ],
        }],
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      const visionHint = /image|vision|multimodal|unsupported|content/i.test(detail)
        ? '；当前模型接入不支持图片输入（视觉能力）'
        : '';
      return { ok: false, error: `视频提示词反推接口返回 ${res.status}：${detail}${visionHint}` };
    }
    const json = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const raw = json.choices?.[0]?.message?.content;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return { ok: false, error: '视频提示词反推没有返回内容，当前模型接入可能不支持图片输入' };
    return { ok: true, prompt: text, frames: count, duration: Math.round(duration * 100) / 100 };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 多语种翻配：抽音轨（本地）→ 语音识别 → 翻译 → 语音合成 → 与画面合成（本地） */
async function dubVideo(
  payload: { id: string; file: string; lang?: string },
): Promise<{ ok: boolean; name?: string; path?: string; lang?: string; langLabel?: string; steps?: string[]; error?: string }> {
  const source = projectSource(payload?.id, payload?.file);
  if (!source) return { ok: false, error: '源视频不存在或不在项目目录内' };
  if (!hasFfmpeg()) return { ok: false, error: FFMPEG_MISSING };
  const lang = VIDEO_LANG_LABELS[String(payload?.lang || 'en')] ? String(payload.lang) : 'en';
  const settings = readSettings();
  const asr = settings.apiConfigs ? settings.apiConfigs.asr : undefined;
  const tts = settings.apiConfigs ? settings.apiConfigs.tts : undefined;
  const ready = (cfg?: ApiEndpointConfig) => Boolean(
    cfg && String(cfg.baseUrl || '').trim() && !String(cfg.baseUrl).includes('{') && String(cfg.apiKey || '').trim(),
  );
  // 语音识别与语音合成都有本地引擎兜底：未配置云端时走本机 faster-whisper / Edge-TTS
  const localAsr = !ready(asr);
  const localTts = !ready(tts);
  const steps: string[] = [];
  const dir = store().dir(payload.id);
  const audioDir = path.join(dir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  try {
    // 第一步：抽音轨（本地 ffmpeg，可独立完成）
    const srcAudio = path.join(audioDir, `dub-src-${Date.now()}.mp3`);
    const extractLogs: string[] = [];
    const extracted = await runFfmpeg(['-y', '-i', source, '-vn', '-c:a', 'libmp3lame', '-q:a', '3', srcAudio], (line) => extractLogs.push(line));
    if (!extracted || !fs.existsSync(srcAudio)) return { ok: false, error: '抽音轨失败：' + ffmpegTail(extractLogs), steps };
    steps.push('抽音轨');
    // 第二步：语音识别（云端 /audio/transcriptions；未配置时用本地 faster-whisper）
    let transcript = '';
    if (localAsr) {
      const srtFile = path.join(audioDir, `dub-asr-${Date.now()}.srt`);
      const silentSender = { send: () => undefined };
      const localRes = await spawnPython(
        mediaScript('asr.py'),
        ['--input', srcAudio, '--out', srtFile, '--model', asrModelDir() || 'small', '--language', 'auto'],
        'audio:log',
        silentSender,
      );
      if (!localRes.ok || !fs.existsSync(srtFile)) return { ok: false, error: '本地语音识别失败：' + explainAsrError(localRes.output), steps };
      transcript = fs.readFileSync(srtFile, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() && !/^\d+$/.test(line.trim()) && !line.includes('-->'))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
    } else {
      const form = new FormData();
      form.append('model', asr?.model || 'whisper-1');
      form.append('language', lang);
      form.append('file', new Blob([fs.readFileSync(srcAudio)]), path.basename(srcAudio));
      const asrRes = await desktopFetch(resolveEndpoint(asr as ApiEndpointConfig), {
        method: 'POST',
        headers: { Authorization: `Bearer ${asr?.apiKey}` },
        body: form,
      });
      if (!asrRes.ok) return { ok: false, error: `语音识别接口返回 ${asrRes.status}：${(await asrRes.text()).slice(0, 200)}`, steps };
      const asrJson = (await asrRes.json()) as { text?: string; segments?: { text?: string }[] };
      transcript = String(asrJson.text || (asrJson.segments || []).map((item) => item.text || '').join('')).trim();
    }
    if (!transcript) return { ok: false, error: '语音识别没有返回文本', steps };
    steps.push(`语音识别 ${transcript.length} 字（${localAsr ? '本地 faster-whisper' : '云端'}）`);
    // 第三步：翻译（走设置 → 模型接入的大语言模型）
    const cfg = chatConfig(dir);
    if (!cfg.baseUrl || !cfg.apiKey) return { ok: false, error: '未配置大语言模型接口，请在设置 → 模型接入配置模型', steps };
    const translateRes = await desktopFetch(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: `你是专业影视译制翻译。把用户台词完整翻译为${VIDEO_LANG_LABELS[lang]}，保留语气与口语感，只输出译文本身。` },
          { role: 'user', content: transcript },
        ],
      }),
    });
    if (!translateRes.ok) return { ok: false, error: `翻译接口返回 ${translateRes.status}：${(await translateRes.text()).slice(0, 200)}`, steps };
    const translateJson = (await translateRes.json()) as { choices?: { message?: { content?: unknown } }[] };
    const rawTranslated = translateJson.choices?.[0]?.message?.content;
    const translated = typeof rawTranslated === 'string' ? rawTranslated.trim() : '';
    if (!translated) return { ok: false, error: '翻译没有返回内容', steps };
    steps.push(`翻译为${VIDEO_LANG_LABELS[lang]}`);
    // 第四步：语音合成（云端 /audio/speech；未配置时用本地 Edge-TTS）
    let ttsFile = '';
    if (localTts) {
      const voiceByLang: Record<string, string> = {
        en: 'en-US-AriaNeural',
        ja: 'ja-JP-NanamiNeural',
        ko: 'ko-KR-SunHiNeural',
        es: 'es-ES-ElviraNeural',
        zh: 'zh-CN-XiaoxiaoNeural',
      };
      const textFile = path.join(audioDir, `dub-text-${Date.now()}.txt`);
      fs.writeFileSync(textFile, translated, 'utf8');
      const ttsOut = path.join(audioDir, `dub-tts-${Date.now()}.mp3`);
      const ttsRes = await spawnPython(
        mediaScript('tts.py'),
        ['--text-file', textFile, '--voice', voiceByLang[lang] || 'en-US-AriaNeural', '--out', ttsOut],
        'audio:log',
        { send: () => undefined },
      );
      fs.rmSync(textFile, { force: true });
      if (!ttsRes.ok || !fs.existsSync(ttsOut) || fs.statSync(ttsOut).size === 0) {
        return { ok: false, error: '本地语音合成失败：' + ttsRes.output.slice(-400), steps };
      }
      ttsFile = ttsOut;
    } else {
      let ttsExtra: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(tts?.extra || '').trim() || '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ttsExtra = parsed as Record<string, unknown>;
      } catch {
        ttsExtra = {};
      }
      const ttsRes = await desktopFetch(resolveEndpoint(tts as ApiEndpointConfig), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tts?.apiKey}` },
        body: JSON.stringify({
          model: tts?.model || 'tts-1',
          input: translated,
          voice: String(ttsExtra.voice || 'alloy'),
          response_format: 'mp3',
        }),
      });
      if (!ttsRes.ok) return { ok: false, error: `语音合成接口返回 ${ttsRes.status}：${(await ttsRes.text()).slice(0, 200)}`, steps };
      ttsFile = path.join(audioDir, `dub-tts-${Date.now()}.mp3`);
      fs.writeFileSync(ttsFile, Buffer.from(new Uint8Array(await ttsRes.arrayBuffer())));
      if (!fs.existsSync(ttsFile) || fs.statSync(ttsFile).size === 0) return { ok: false, error: '语音合成接口没有返回音频数据', steps };
    }
    steps.push(`语音合成（${localTts ? '本地 Edge-TTS' : '云端'}）`);
    // 第五步：与画面合成（画面直接 copy，音轨换成译制配音）
    const outDir = path.join(dir, 'exports');
    fs.mkdirSync(outDir, { recursive: true });
    const name = `dub-${Date.now()}-${lang}.mp4`;
    const target = path.join(outDir, name);
    const muxLogs: string[] = [];
    const muxed = await runFfmpeg(
      ['-y', '-i', source, '-i', ttsFile, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-shortest', target],
      (line) => muxLogs.push(line),
    );
    if (!muxed || !fs.existsSync(target)) return { ok: false, error: '与画面合成失败：' + ffmpegTail(muxLogs), steps };
    steps.push('与画面合成');
    store().touch(payload.id);
    return { ok: true, name, path: `file:///${target.replace(/\\/g, '/')}`, lang, langLabel: VIDEO_LANG_LABELS[lang], steps };
  } catch (err) {
    return { ok: false, error: (err as Error).message, steps };
  }
}

/** 视频接口配置里是否暴露了动作驱动类参数：只在附加参数 / 附加请求头里找 motion 类键 */
function videoMotionKeys(): string[] {
  const settings = readSettings();
  const hits: string[] = [];
  for (const slot of ['video', 'videoKling', 'videoHappywan'] as const) {
    const cfg = settings.apiConfigs ? settings.apiConfigs[slot] : undefined;
    if (!cfg) continue;
    for (const field of ['extra', 'headers'] as const) {
      const text = String(cfg[field] || '').trim();
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        for (const key of Object.keys(parsed || {})) {
          if (/motion|pose|driv|action|reference.?video/i.test(key)) hits.push(`${cfg.label || slot}.${key}`);
        }
      } catch {
        if (/motion|pose|driv|action|reference.?video/i.test(text)) hits.push(`${cfg.label || slot}.${field}`);
      }
    }
  }
  return hits;
}

/** 深度动作捕捉：校验驱动视频与目标素材并构造请求；接口没有动作驱动参数时如实拒绝，不发普通图生视频 */
function mocapRequest(payload: {
  id: string;
  driver?: string;
  subject?: string;
  subjectKind?: 'image' | 'video';
  provider?: VideoProviderId;
  model?: string;
}): { ok: boolean; error?: string; request?: Record<string, unknown> } {
  const driver = projectSource(payload?.id, payload?.driver);
  if (!driver) return { ok: false, error: '驱动视频不存在或不在项目目录内' };
  const subject = projectSource(payload?.id, payload?.subject);
  if (!subject) return { ok: false, error: '目标素材不存在或不在项目目录内' };
  if (path.resolve(driver) === path.resolve(subject)) return { ok: false, error: '驱动视频与目标素材不能是同一个文件' };
  if (!/\.(mp4|mov|mkv|webm|avi)$/i.test(driver)) return { ok: false, error: '驱动素材必须是视频文件' };
  const kind = payload.subjectKind === 'video' ? 'video' : 'image';
  if (kind === 'image' && !/\.(png|jpe?g|webp)$/i.test(subject)) return { ok: false, error: '目标素材按图片处理时必须是 PNG / JPG / WebP' };
  const request = {
    op: 'mocap',
    mode: 'reference',
    provider: payload.provider || 'ark',
    model: payload.model || '',
    driverVideo: driver,
    target: subject,
    targetKind: kind,
    references: [
      { kind: 'video', name: path.basename(driver), path: driver },
      { kind, name: path.basename(subject), path: subject },
    ],
  };
  const hits = videoMotionKeys();
  if (!hits.length) return { ok: false, error: '当前视频接口不支持动作驱动（需 reference video / motion 参数）', request };
  return {
    ok: false,
    error: `视频接口附加参数里有动作用键（${hits.slice(0, 4).join('、')}），但视频服务商实现目前只透传附加请求头，请求体附加参数尚未接入，动作驱动仍不可用`,
    request,
  };
}

ipcMain.handle(
  CH_IPC.videoAi,
  async (
    _event,
    payload: {
      op: 'vprompt' | 'dub' | 'mocap';
      id: string;
      file?: string;
      frames?: number;
      lang?: string;
      driver?: string;
      subject?: string;
      subjectKind?: 'image' | 'video';
      provider?: VideoProviderId;
      model?: string;
    },
  ) => {
    if (!payload || typeof payload.op !== 'string') return { ok: false, error: '未知的云端视频能力' };
    if (payload.op === 'vprompt') return describeVideoFrames({ id: payload.id, file: String(payload.file || ''), frames: payload.frames });
    if (payload.op === 'dub') return dubVideo({ id: payload.id, file: String(payload.file || ''), lang: payload.lang });
    if (payload.op === 'mocap') return mocapRequest(payload);
    return { ok: false, error: '未知的云端视频能力' };
  },
);

/* ── 视频生成：按模型所属服务商直连（火山方舟 Seedance / 可灵 / 阿里云百炼 HappyWan） ── */
ipcMain.handle(
  'video:generate',
  async (
    _event,
    payload: {
      id: string;
      nodeId?: string;
      provider?: VideoProviderId;
      prompt: string;
      ratio?: string;
      duration?: number;
      resolution?: string;
      model?: string;
      mode?: VideoGenerationMode;
      imageFile?: string;
      lastFrameFile?: string;
      references?: { kind: 'image' | 'video' | 'audio'; name?: string; path: string }[];
      camera?: { type: string; strength?: number };
    },
  ) => {
    const settings = readSettings();
    const provider = (payload.provider || 'ark') as VideoProviderId;
    const slot = provider === 'kling' ? 'videoKling' : provider === 'happywan' ? 'videoHappywan' : 'video';
    const slotLabel = provider === 'kling' ? '视频 · 可灵' : provider === 'happywan' ? '视频 · HappyWan' : '视频 · 火山方舟';
    const cfg = settings.apiConfigs ? settings.apiConfigs[slot] : undefined;
    if (!cfg || !cfg.baseUrl) {
      return { ok: false, error: `请先在 设置 → 模型接入 → ${slotLabel} 填写接口地址` };
    }
    const key = cfg.apiKey || (provider === 'ark' ? process.env.AGENT_API_KEY || '' : '');
    if (!key) return { ok: false, error: `请先在 设置 → 模型接入 → ${slotLabel} 填写 API Key` };
    if (!payload.prompt || !payload.prompt.trim()) return { ok: false, error: '请填写视频提示词' };
    const model = (payload.model && payload.model.trim()) || cfg.model;
    const capabilities = getVideoModelCapabilities(model);
    const mode = String(payload.mode || (payload.lastFrameFile ? 'frames' : payload.imageFile ? 'image' : 'text')) as VideoGenerationMode;
    if (!capabilities.modes.includes(mode) || (provider === 'kling' && mode !== 'text' && mode !== 'image')) {
      return { ok: false, error: `${model} 不支持该生成模式` };
    }
    if (mode === 'image' && !payload.imageFile) return { ok: false, error: '图生视频请先上传或关联首帧图片' };
    if (mode === 'frames' && (!payload.imageFile || !payload.lastFrameFile)) {
      return { ok: false, error: '首尾帧模式需要同时选择首帧和尾帧' };
    }
    const modeRule = capabilities.modeRules[mode] || {};
    const requestedRatio = String(payload.ratio || '');
    const ratio = modeRule.ratio || (capabilities.ratios.includes(requestedRatio) ? requestedRatio : '16:9');
    const requestedDuration = Math.round(Number(payload.duration) || capabilities.duration.default);
    const duration = modeRule.duration ?? Math.min(
      capabilities.duration.max,
      Math.max(capabilities.duration.min, requestedDuration),
    );
    const resolutionIds = capabilities.resolutions.map((item) => item.id);
    const requestedResolution = String(payload.resolution || '').toUpperCase();
    const resolution = resolutionIds.includes(requestedResolution)
      ? requestedResolution
      : (resolutionIds.includes('1080P') ? '1080P' : resolutionIds[0]);
    const references = Array.isArray(payload.references) ? payload.references : [];
    const advanced = mode === 'omni' || mode === 'reference' || mode === 'edit' || mode === 'extend';
    const referenceRule = capabilities.referenceLimits[mode];
    if (advanced && !referenceRule) return { ok: false, error: `${model} 不支持该参考模式` };
    if (advanced && !references.length) return { ok: false, error: '当前模式至少需要一项参考素材' };
    if (referenceRule) {
      for (const kind of ['image', 'video', 'audio'] as const) {
        const count = references.filter((item) => item.kind === kind).length;
        const kindName = { image: '图片', video: '视频', audio: '音频' }[kind];
        if (count > referenceRule[kind]) return { ok: false, error: `当前模式最多允许 ${referenceRule[kind]} 项${kindName}素材` };
      }
      if (referenceRule.minVideo && references.filter((item) => item.kind === 'video').length < referenceRule.minVideo) {
        return { ok: false, error: '视频编辑 / 续写至少需要一个参考视频' };
      }
      if (references.some((item) => !['image', 'video', 'audio'].includes(item.kind))) {
        return { ok: false, error: '参考素材类型无效' };
      }
    }
    const readImage = (file?: string) => {
      if (!file || !fs.existsSync(file)) return undefined;
      const ext = path.extname(file).replace('.', '').toLowerCase();
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
      return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
    };
    const jobKey = payload.nodeId || payload.id;
    const outDir = path.join(store().dir(payload.id), 'exports');
    fs.mkdirSync(outDir, { recursive: true });
    const name = `video-${Date.now()}.mp4`;
    const target = path.join(outDir, name);
    videoJobs.set(jobKey, { aborted: false });
    try {
      const referenceMedia: { kind: 'image' | 'video' | 'audio'; source: string }[] = [];
      for (const item of references) {
        const raw = String(item.path || '').trim();
        if (!raw) throw new Error('参考素材路径为空');
        if (/^(https?:\/\/|asset:\/\/|oss:\/\/)/i.test(raw)) {
          referenceMedia.push({ kind: item.kind, source: raw });
          continue;
        }
        const local = raw.startsWith('file://') ? decodeURIComponent(raw.replace(/^file:\/\/\//, '')) : raw;
        if (!fs.existsSync(local)) throw new Error(`参考素材不存在：${item.name || path.basename(local)}`);
        const stat = fs.statSync(local);
        const ext = path.extname(local).slice(1).toLowerCase();
        if (item.kind === 'image') {
          if (stat.size > 30 * 1024 * 1024) throw new Error('单张参考图片不能超过 30 MB');
          const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : `image/${ext || 'png'}`;
          referenceMedia.push({ kind: 'image', source: `data:${mime};base64,${fs.readFileSync(local).toString('base64')}` });
          continue;
        }
        if (item.kind === 'audio') {
          if (!['mp3', 'wav'].includes(ext)) throw new Error('参考音频仅支持 mp3 / wav');
          if (stat.size > 15 * 1024 * 1024) throw new Error('单段参考音频不能超过 15 MB');
          const mime = ext === 'mp3' ? 'audio/mpeg' : 'audio/wav';
          referenceMedia.push({ kind: 'audio', source: `data:${mime};base64,${fs.readFileSync(local).toString('base64')}` });
          continue;
        }
        videoProgress({ id: payload.id, nodeId: jobKey, stage: 'uploading', percent: 1, elapsed: 0 });
        if (provider === 'ark') {
          const storage = settings.apiConfigs.mediaStorage;
          if (!storage || !storage.enabled || !storage.baseUrl || !storage.model || !storage.apiKey.includes(':')) {
            throw new Error('请在设置 → 模型接入 → 素材存储配置并启用 TOS（Endpoint / Bucket / AccessKeyId:AccessKeySecret）');
          }
          const separator = storage.apiKey.indexOf(':');
          let storageExtra: { region?: string; prefix?: string } = {};
          try {
            storageExtra = storage.extra ? JSON.parse(storage.extra) : {};
          } catch {
            throw new Error('素材存储的附加参数不是合法 JSON');
          }
          referenceMedia.push({
            kind: 'video',
            source: await uploadTosVideo(local, {
              endpoint: storage.baseUrl,
              bucket: storage.model,
              accessKeyId: storage.apiKey.slice(0, separator),
              accessKeySecret: storage.apiKey.slice(separator + 1),
              region: storageExtra.region || 'cn-beijing',
              prefix: storageExtra.prefix || 'mcodex/',
            }),
          });
        } else if (provider === 'happywan') {
          const region = cfg.baseUrl.match(/\.([a-z0-9-]+)\.maas\.aliyuncs\.com/i)?.[1] || 'cn-beijing';
          referenceMedia.push({
            kind: 'video',
            source: await uploadHappywanVideo(local, {
              apiKey: key,
              model,
              region,
              fetchImpl: (url, init) => desktopFetch(url, init),
            }),
          });
        } else {
          throw new Error('可灵 4.5 不支持参考视频');
        }
      }
      const result = await runVideoProvider(
        {
          provider,
          baseUrl: cfg.baseUrl,
          path: cfg.path,
          apiKey: key,
          model,
          headers: cfg.headers,
        },
        {
          prompt: payload.prompt.trim(),
          ratio,
          duration,
          resolution,
          model,
          mode,
          imageData: readImage(payload.imageFile),
          lastFrameData: readImage(payload.lastFrameFile),
          referenceMedia,
          camera: payload.camera,
        },
        {
          onStage: (stage, percent, elapsed, taskId) =>
            videoProgress({ id: payload.id, nodeId: jobKey, taskId, stage, percent, elapsed }),
          isAborted: () => Boolean(videoJobs.get(jobKey)?.aborted),
        },
        target,
        (url, init) => desktopFetch(url, init),
      );
      store().touch(payload.id);
      return {
        ok: true,
        name,
        path: `file:///${target.replace(/\\/g, '/')}`,
        taskId: result.taskId,
        elapsedMs: result.elapsedMs,
        size: result.size,
      };
    } catch (err) {
      const failed = err as Error & { canceled?: boolean };
      if (failed.canceled) return { ok: false, error: '已取消', canceled: true };
      return { ok: false, error: failed.message };
    } finally {
      videoJobs.delete(jobKey);
    }
  },
);

ipcMain.handle(CH_IPC.videoCancel, (_event, payload: { id: string }) => {
  const job = videoJobs.get(payload.id);
  if (job) job.aborted = true;
  return { ok: true, canceled: Boolean(job) };
});

ipcMain.handle(CH_IPC.mediaSaveAs, async (_event, payload: { file: string; name?: string }) => {
  const file = String((payload && payload.file) || '');
  if (!file || !fs.existsSync(file)) return { ok: false, error: '源文件不存在' };
  const fallback = payload.name || path.basename(file);
  const result = await dialog.showSaveDialog({
    title: '另存视频',
    defaultPath: path.join(app.getPath('downloads'), fallback),
    filters: [{ name: '视频', extensions: ['mp4', 'webm', 'mov', 'mkv'] }],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  try {
    fs.copyFileSync(file, result.filePath);
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

function comfyBase(): string {
  return (readSettings().comfyUrl || 'http://127.0.0.1:8188').replace(/\/+$/, '');
}

ipcMain.handle(CH_IPC.comfyStart, () => {
  const { comfyDir } = readSettings();
  if (!comfyDir) return { ok: false, error: '先在设置里填写 ComfyUI 安装目录' };
  const mainPy = path.join(comfyDir, 'main.py');
  if (!fs.existsSync(mainPy)) return { ok: false, error: '该目录下没有 main.py' };
  if (comfyProc) return { ok: true, msg: 'ComfyUI 已在运行中' };
  comfyProc = spawn('python', [mainPy, '--listen', '127.0.0.1', '--port', '8188'], {
    cwd: comfyDir,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
  });
  comfyProc.on('close', () => {
    comfyProc = null;
  });
  comfyProc.on('error', () => {
    comfyProc = null;
  });
  return { ok: true, msg: '已启动 ComfyUI，首次加载模型需要时间' };
});

ipcMain.handle(CH_IPC.comfyStop, () => {
  if (comfyProc) {
    comfyProc.kill();
    comfyProc = null;
  }
  return { ok: true };
});

ipcMain.handle(CH_IPC.comfyStatus, async () => {
  try {
    const res = await desktopFetch(`${comfyBase()}/system_stats`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { ok: false, running: false, error: `ComfyUI 返回 ${res.status}` };
    return { ok: true, running: true, started: Boolean(comfyProc) };
  } catch (err) {
    return { ok: false, running: false, error: (err as Error).message };
  }
});

ipcMain.handle(CH_IPC.comfyPickWorkflow, async () => {
  const result = await dialog.showOpenDialog({
    title: '选择 ComfyUI 工作流（API 格式 JSON）',
    properties: ['openFile'],
    filters: [{ name: '工作流 JSON', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  try {
    return {
      name: path.basename(result.filePaths[0]),
      path: result.filePaths[0],
      text: fs.readFileSync(result.filePaths[0], 'utf8').replace(/^\uFEFF/, ''),
    };
  } catch (err) {
    return null;
  }
});

interface ComfyRequest {
  projectId: string;
  workflow: string;
  prompt: string;
  negative?: string;
  seed?: number;
  imageFile?: string;
}

ipcMain.handle(CH_IPC.comfyRun, async (event, payload: ComfyRequest) => {
  const log = (text: string): void => event.sender.send(CH_IPC.comfyLog, text + '\n');
  const base = comfyBase();
  try {
    const probe = await desktopFetch(`${base}/system_stats`, { signal: AbortSignal.timeout(3000) });
    if (!probe.ok) throw new Error(`ComfyUI 未就绪（${probe.status}），请先启动`);
    log('ComfyUI 已连接');

    let uploaded = '';
    if (payload.imageFile && fs.existsSync(payload.imageFile)) {
      const form = new FormData();
      form.append('image', new Blob([fs.readFileSync(payload.imageFile)]), path.basename(payload.imageFile));
      form.append('overwrite', 'true');
      const up = await desktopFetch(`${base}/upload/image`, { method: 'POST', body: form });
      if (!up.ok) throw new Error(`上传参考图失败（${up.status}）`);
      const meta = (await up.json()) as { name: string; subfolder?: string };
      uploaded = meta.subfolder ? `${meta.subfolder}/${meta.name}` : meta.name;
      log('参考图已上传：' + uploaded);
    }

    const seed =
      payload.seed && Number.isFinite(payload.seed) ? Math.floor(payload.seed) : Math.floor(Math.random() * 1e9);
    const escape = (text: string): string => JSON.stringify(text).slice(1, -1);
    let text = payload.workflow
      .replace(/"\{\{seed\}\}"/g, String(seed))
      .replace(/\{\{prompt\}\}/g, escape(payload.prompt || ''))
      .replace(/\{\{negative\}\}/g, escape(payload.negative || ''))
      .replace(/\{\{seed\}\}/g, String(seed))
      .replace(/\{\{image\}\}/g, escape(uploaded))
      .replace(/\{\{width\}\}/g, '1024')
      .replace(/\{\{height\}\}/g, '1024');

    let workflow: unknown;
    try {
      workflow = JSON.parse(text);
    } catch (err) {
      throw new Error('工作流不是合法 JSON：' + (err as Error).message);
    }

    const clientId = 'mcodex-' + Date.now();
    const submit = await desktopFetch(`${base}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    });
    const submitted = (await submit.json()) as { prompt_id?: string; error?: unknown; node_errors?: unknown };
    if (!submit.ok || !submitted.prompt_id) {
      throw new Error('提交失败：' + JSON.stringify(submitted).slice(0, 400));
    }
    log('已提交任务 ' + submitted.prompt_id + '，等待生成…');

    const startedAt = Date.now();
    let outputs: { filename: string; subfolder?: string; type?: string }[] = [];
    while (Date.now() - startedAt < 10 * 60 * 1000) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const history = await desktopFetch(`${base}/history/${submitted.prompt_id}`, { signal: AbortSignal.timeout(5000) });
      if (!history.ok) continue;
      const data = (await history.json()) as Record<string, any>;
      const entry = data[submitted.prompt_id];
      if (!entry) continue;
      if (entry.status && entry.status.status_str === 'error') {
        throw new Error('ComfyUI 执行出错：' + JSON.stringify(entry.status).slice(0, 400));
      }
      if (entry.outputs && Object.keys(entry.outputs).length) {
        outputs = Object.values(entry.outputs).flatMap((node: any) => node.images || node.gifs || node.videos || []);
        break;
      }
    }
    if (!outputs.length) throw new Error('等待超时，没有产出');

    const assetsDir = path.join(store().dir(payload.projectId), 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const saved: { path: string; name: string }[] = [];
    for (const item of outputs) {
      const query = new URLSearchParams({
        filename: item.filename,
        subfolder: item.subfolder || '',
        type: item.type || 'output',
      });
      const file = await desktopFetch(`${base}/view?${query.toString()}`);
      if (!file.ok) continue;
      const buffer = Buffer.from(new Uint8Array(await file.arrayBuffer()));
      const ext = path.extname(item.filename) || '.png';
      const name = `comfy-${Date.now()}-${saved.length}${ext}`;
      const target = path.join(assetsDir, name);
      fs.writeFileSync(target, buffer);
      saved.push({ name, path: `file:///${target.replace(/\\/g, '/')}` });
      log('已保存 ' + name);
    }
    if (!saved.length) throw new Error('产出下载失败');
    store().touch(payload.projectId);
    return { ok: true, items: saved, seed };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

/* ── 结构化 AI：直接调对话模型产出 JSON（分镜、角色锚点等） ── */
function extractJson(text: string): unknown {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const tryParse = (value: string): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  };
  const direct = tryParse(candidate);
  if (direct !== undefined) return direct;
  const start = candidate.search(/[{[]/);
  if (start < 0) return null;
  const close = candidate[start] === '{' ? '}' : ']';
  const end = candidate.lastIndexOf(close);
  if (end <= start) return null;
  return tryParse(candidate.slice(start, end + 1)) ?? null;
}

async function aiJsonCall(
  projectId: string | undefined,
  system: string,
  userPrompt: string,
): Promise<{ ok: boolean; data: unknown; raw: string; error: string }> {
  const root = path.join(dataDir(), 'projects');
  const workspace = projectId ? path.join(root, projectId) : root;
  const cfg = chatConfig(workspace, 'storyboard');
  if (!cfg.apiKey) return { ok: false, error: '未配置对话接口（云端 Key 或本地 Ollama）', data: null, raw: '' };
  const memory = memoryText();
  try {
    const res = await chat(
      { ...cfg, temperature: 0.4 },
      [
        { role: 'system', content: memory ? `${memory}\n\n${system}` : system },
        { role: 'user', content: userPrompt },
      ],
      [],
      cfg.model,
    );
    const data = extractJson(res.text);
    return {
      ok: data !== null,
      data,
      raw: res.text,
      error: data === null ? '模型返回不是合法 JSON' : '',
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message, data: null, raw: '' };
  }
}

ipcMain.handle(CH_IPC.aiJson, (_event, payload: { projectId?: string; system: string; prompt: string }) =>
  aiJsonCall(payload.projectId, payload.system, payload.prompt),
);

/* ── 项目文本产物：剧本 / 分镜 / 角色库 ── */
ipcMain.handle(CH_IPC.projectReadText, (_event, payload: { id: string; name: string }) => {
  return store().readText(payload.id, payload.name);
});

ipcMain.handle(CH_IPC.projectWriteText, (_event, payload: { id: string; name: string; text: string }) => {
  store().writeText(payload.id, payload.name, payload.text);
  return { ok: true };
});

ipcMain.handle(CH_IPC.projectImportScript, async (_event, payload: { id: string }) => {
  const result = await dialog.showOpenDialog({
    title: '选择剧本文件',
    properties: ['openFile'],
    filters: [
      { name: '文本剧本', extensions: ['txt', 'md'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const text = fs.readFileSync(result.filePaths[0], 'utf8').replace(/^\uFEFF/, '');
  store().writeText(payload.id, 'script.md', text);
  return { name: path.basename(result.filePaths[0]), text };
});

ipcMain.handle(CH_IPC.projectImportLibraryImage, async (_event, payload: { id: string }) => {
  const result = await dialog.showOpenDialog({
    title: '选择参考图',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const target = store().importLibraryImage(payload.id, result.filePaths[0]);
  return { name: path.basename(target), path: `file:///${target.replace(/\\/g, '/')}` };
});

/* ── 自定义接入：HTTP API / CLI / MCP(stdio) ── */
interface Integration {
  id: string;
  name: string;
  type: 'http' | 'cli' | 'mcp';
  method?: string;
  url?: string;
  headers?: string;
  body?: string;
  command?: string;
  args?: string;
  cwd?: string;
}

function integrationsFile(): string {
  return path.join(dataDir(), 'integrations.json');
}

function readIntegrations(): Integration[] {
  try {
    const json = JSON.parse(fs.readFileSync(integrationsFile(), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return Array.isArray(json) ? (json as Integration[]) : [];
  } catch {
    return [];
  }
}

ipcMain.handle(CH_IPC.integrationsList, () => readIntegrations());

ipcMain.handle(CH_IPC.integrationsSave, (_event, payload: { items: Integration[] }) => {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(integrationsFile(), JSON.stringify(payload.items || [], null, 2), 'utf8');
  return { ok: true };
});

function fillTemplate(text: string, input: string): string {
  return (text || '').replace(/\{\{input\}\}/g, input);
}

async function runHttpIntegration(
  item: Integration,
  payload: string,
  log: (text: string) => void,
): Promise<{ ok: boolean; status?: number; output: string }> {
  const method = (item.method || 'GET').toUpperCase();
  const url = fillTemplate(item.url || '', encodeURIComponent(payload));
  if (!url) return { ok: false, output: '未填写 URL' };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  try {
    Object.assign(headers, JSON.parse(item.headers || '{}') as Record<string, string>);
  } catch {
    // 忽略非法 headers
  }
  const body = method === 'GET' || method === 'HEAD' ? undefined : fillTemplate(item.body || '', payload);
  const res = await desktopFetch(url, { method, headers, body });
  const text = await res.text();
  log(text.slice(0, 4000));
  return { ok: res.ok, status: res.status, output: text };
}

function runProcessIntegration(
  item: Integration,
  payload: string,
  log: (text: string) => void,
): Promise<{ ok: boolean; code: number | null; output: string }> {
  return new Promise((resolve) => {
    if (!item.command) {
      resolve({ ok: false, code: null, output: '未填写命令' });
      return;
    }
    // 参数模板恰好是 {{input}} 时，input 本身就是一整行命令，需要再分词，不能当成单个参数
    const template = (item.args || '').trim();
    const args =
      template === '{{input}}'
        ? tokenizeArgs(payload)
        : tokenizeArgs(template).map((arg) => fillTemplate(arg, payload));
    // .cmd/.bat 在 Windows 上不能直接 spawn，交给 cmd.exe 执行
    const batch = /\.(cmd|bat)$/i.test(item.command);
    const child = batch
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', item.command, ...args], {
          cwd: item.cwd || undefined,
          windowsHide: true,
          env: { ...process.env },
        })
      : spawn(item.command, args, {
          cwd: item.cwd || undefined,
          windowsHide: true,
          env: { ...process.env },
        });
    let output = '';
    const push = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      output += text;
      log(text);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => resolve({ ok: false, code: null, output: output + '\n' + err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, code, output }));
    if ((item.args || '').includes('{{input}}') === false && payload) {
      try {
        child.stdin.write(payload);
        child.stdin.end();
      } catch {
        // 忽略
      }
    }
  });
}

async function runMcpIntegration(
  item: Integration,
  payload: string,
  log: (text: string) => void,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    if (!item.command) {
      resolve({ ok: false, output: '未填写 MCP 启动命令' });
      return;
    }
    const child = spawn(item.command, tokenizeArgs(item.args || ''), {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const pending = new Map<number, (msg: any) => void>();
    let nextId = 1;
    let buf = '';
    let finished = false;
    const done = (result: { ok: boolean; output: string }): void => {
      if (finished) return;
      finished = true;
      resolve(result);
      try {
        child.stdin.end();
      } catch {
        // 忽略
      }
      setTimeout(() => child.kill(), 400);
    };
    const call = (method: string, params: unknown): Promise<any> =>
      new Promise((accept) => {
        const id = nextId++;
        pending.set(id, accept);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            accept({ error: { message: '超时' } });
          }
        }, 30000);
      });

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          let msg: any = null;
          try {
            msg = JSON.parse(line);
          } catch {
            log(line + '\n');
          }
          if (msg && typeof msg.id === 'number') {
            const resolver = pending.get(msg.id);
            if (resolver) {
              resolver(msg);
              pending.delete(msg.id);
            }
          }
        }
        idx = buf.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => log(chunk.toString('utf8')));
    child.on('error', (err) => done({ ok: false, output: 'MCP 启动失败：' + err.message }));

    (async () => {
      const init = await call('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mcodex-studio', version: app.getVersion() },
      });
      if (init.error) {
        done({ ok: false, output: 'initialize 失败：' + JSON.stringify(init.error) });
        return;
      }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const raw = (payload || '').trim();
      let result: any;
      let ok = true;
      if (!raw || raw === 'list') {
        result = await call('tools/list', {});
      } else {
        let req: any;
        try {
          req = JSON.parse(raw);
        } catch {
          req = { name: raw, arguments: {} };
        }
        result = await call('tools/call', {
          name: req.tool || req.name,
          arguments: req.arguments || req.args || {},
        });
        ok = !result.error;
      }
      const text = JSON.stringify(result, null, 2);
      log(text.slice(0, 4000));
      done({ ok, output: text });
    })().catch((err: Error) => done({ ok: false, output: String(err.message || err) }));

    setTimeout(() => done({ ok: false, output: 'MCP 调用超时' }), 65000);
  });
}

async function executeIntegration(id: string, payload: string, log: (text: string) => void) {
  const item = readIntegrations().find((it) => it.id === id);
  if (!item) return { ok: false, output: '找不到该集成' };
  try {
    if (item.type === 'http') return await runHttpIntegration(item, payload, log);
    if (item.type === 'cli') return await runProcessIntegration(item, payload, log);
    return await runMcpIntegration(item, payload, log);
  } catch (err) {
    return { ok: false, output: (err as Error).message };
  }
}

ipcMain.handle(CH_IPC.integrationsRun, async (event, payload: { id: string; payload?: string }) => {
  const log = (text: string): void => event.sender.send(CH_IPC.integrationLog, text);
  return executeIntegration(payload.id, payload.payload || '', log);
});

/* ── 常驻 MCP 会话 ── */

mcpManager.onChange(() => send(CH_EVENT.mcpChanged, mcpManager.listStates()));

/** 把就绪服务的工具包装成 Agent 工具；名字加服务前缀避免与内置工具重名 */
function mcpAgentTools(): AgentTool[] {
  return mcpManager.allTools().map(({ serverId, serverName, tool }) => ({
    schema: {
      type: 'function',
      function: {
        name: `mcp_${serverId}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60),
        description: `[MCP ${serverName}] ${mcpToolTitle(tool.name, tool.description || '')}`,
        parameters: (tool.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
      },
    },
    risk: () => `MCP 工具调用：${serverName} / ${tool.name}`,
    async run(args: Record<string, any>) {
      const result = await mcpManager.callTool(serverId, tool.name, args ?? {});
      return JSON.stringify(result, null, 2);
    },
  }));
}

register(CH_MCP.list, () => mcpManager.listStates());

register(
  CH_MCP.test,
  (_event, payload: { id?: string; command?: string; args?: string; token?: string; env?: Record<string, string> }) => {
    // 按 id 时用已保存的原始配置复现；直接给 command 时用于「保存前先试一下」
    if (payload && payload.id) return mcpManager.testSaved(payload.id);
    return mcpManager.testConnection({
      command: String(payload?.command || ''),
      args: payload?.args,
      token: payload?.token,
      env: payload?.env,
    });
  },
);

register(CH_MCP.importBundle, async (event, payload: { zipPath?: string }) => {
  let zipPath = String(payload?.zipPath || '').trim();
  if (!zipPath) {
    // 让主进程弹选择框：渲染进程拿不到真实文件路径，走 webUtils 反而更绕
    const picked = await dialog.showOpenDialog({
      title: '选择小云雀 MCP 便携包',
      properties: ['openFile'],
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, error: '已取消选择' };
    zipPath = picked.filePaths[0];
  }
  const sender = event.sender;
  const result = importXyqMcpBundle(zipPath, path.join(dataDir(), 'mcp-vendor'), (line) => {
    if (!sender.isDestroyed()) sender.send(CH_CLI.changed, { kind: 'log', line });
  });
  if (!result.ok) return result;
  const saved = mcpManager.upsert({
    name: '小云雀 MCP',
    command: String(result.command),
    args: String(result.args),
    env: result.env,
    enabled: true,
  });
  await mcpManager.start(saved.id);
  return { ok: true, id: saved.id, dir: result.dir };
});

register(CH_CLI.status, () => cliStatus());

register(CH_CLI.install, async (event) => {
  const sender = event.sender;
  try {
    return {
      ok: true,
      status: await installCli((line) => {
        if (!sender.isDestroyed()) sender.send(CH_CLI.changed, { kind: 'log', line });
      }),
    };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
});

register(
  CH_CLI.run,
  async (event, payload: { command?: string; args: string; cwd?: string; timeoutMs?: number }) => {
    const sender = event.sender;
    const result = await runCli(String(payload?.args || ''), {
      command: payload?.command,
      cwd: payload?.cwd,
      timeoutMs: payload?.timeoutMs,
      onOutput: (chunk) => {
        if (!sender.isDestroyed()) sender.send(CH_CLI.changed, { kind: 'output', chunk });
      },
    });
    return { ok: result.code === 0, ...result };
  },
);

register(
  CH_MCP.upsert,
  (_event, payload: { id?: string; name: string; command: string; args?: string; token?: string; enabled?: boolean }) => {
    const { name, command } = requireFields(payload, ['name', 'command']);
    return mcpManager.upsert({ ...payload, name, command });
  },
);

register(CH_MCP.remove, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return { ok: mcpManager.remove(id) };
});

register(CH_MCP.toggle, (_event, payload: { id: string; enabled: boolean }) => {
  const { id } = requireFields(payload, ['id']);
  return mcpManager.setEnabled(id, Boolean(payload.enabled));
});

register(CH_MCP.token, (_event, payload: { id: string; token: string }) => {
  const { id } = requireFields(payload, ['id']);
  return { ok: mcpManager.setToken(id, String(payload.token ?? '')) };
});

register(CH_MCP.restart, async (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return await mcpManager.restart(id);
});

register(CH_MCP.tools, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return mcpManager.tools(id);
});

register(
  CH_MCP.call,
  async (_event, payload: { serverId: string; tool: string; args?: Record<string, unknown> }) => {
    const { serverId, tool } = requireFields(payload, ['serverId', 'tool']);
    return await mcpManager.callTool(serverId, tool, payload.args ?? {});
  },
);

register(CH_MCP.openDir, () => shell.openPath(path.join(dataDir(), 'mcp')));

/* ── 原生桌面能力 ── */

register(CH_DESKTOP.capabilities, () => desktopCapabilities());

register(CH_DESKTOP.selfTest, async (_event, payload: { kind?: string }) => {
  const kind = String(payload?.kind || '') as DesktopSelfTestKind;
  const legal: DesktopSelfTestKind[] = ['screen', 'input', 'keyboard', 'window', 'uia', 'clipboard', 'lock'];
  if (!legal.includes(kind)) return { ok: false, ms: 0, detail: `未知自检项：${String(payload?.kind)}` };
  return desktopControl.selfTest(kind);
});

register(CH_DESKTOP.setEnabled, (_event, payload: { enabled?: boolean }) => {
  writeSettings({ nativeEnabled: payload?.enabled === true });
  return desktopCapabilities();
});

register(CH_IPC.mcodexMcpCatalog, () =>
  MCP_CATALOG.map((item) => ({
    ...item,
    available: item.requires.every((command) => commandAvailable(command)),
  })),
);

/* ── 目录授权 ── */

fileGrants.onChange(() => send(CH_EVENT.filesChanged, fileGrants.getPolicy()));

/** Agent 工作区：有项目时是项目目录，否则是项目根 */
function agentWorkspace(projectId?: string): string {
  const projectRoot = path.join(dataDir(), 'projects');
  return projectId ? path.join(projectRoot, projectId) : projectRoot;
}

register(CH_FILES.policy, () => fileGrants.getPolicy());

register(CH_FILES.grant, (_event, payload: { path: string; mode?: GrantMode; ttlHours?: number }) => {
  const { path: target } = requireFields(payload, ['path']);
  return fileGrants.grant({ path: target, mode: payload.mode, ttlHours: Number(payload.ttlHours) || 0 });
});

register(CH_FILES.revoke, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return { ok: fileGrants.revoke(id) };
});

register(CH_FILES.revokeAll, () => ({ revoked: fileGrants.revokeAll() }));

register(CH_FILES.mode, (_event, payload: { mode: AccessMode }) => fileGrants.setAccessMode(payload.mode));

/** 校验通道：与工具层共用 resolveInRoot，便于验证授权是否真正生效 */
register(CH_FILES.resolve, (_event, payload: { path: string; need?: 'ro' | 'rw'; projectId?: string }) => {
  const { path: target } = requireFields(payload, ['path']);
  try {
    const abs = resolveInRoot(agentWorkspace(payload.projectId), target, payload.need === 'ro' ? 'ro' : 'rw');
    return { ok: true, abs };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

register(CH_FILES.pick, async (_event, payload: { defaultPath?: string }) => {
  const defaultPath = typeof payload?.defaultPath === 'string' && payload.defaultPath.trim()
    ? payload.defaultPath.trim()
    : undefined;
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    ...(defaultPath ? { defaultPath } : {}),
  });
  return result.canceled ? '' : result.filePaths[0] || '';
});

/* ── 录屏与设备权限 ── */

register(CH_CAPTURE.permissions, () => captureService.permissions());

register(CH_CAPTURE.request, (_event, payload: { kind: 'camera' | 'microphone' }) => {
  const { kind } = requireFields(payload, ['kind']);
  return captureService.request(kind === 'camera' ? 'camera' : 'microphone');
});

register(CH_CAPTURE.sources, () => captureService.sources());

register(CH_CAPTURE.begin, (_event, payload: { projectId?: string; region?: { x: number; y: number; width: number; height: number } }) =>
  captureService.begin({ projectId: payload?.projectId, region: payload?.region }),
);

register(CH_CAPTURE.chunk, (_event, payload: { id: string; data: Uint8Array }) => {
  const { id } = requireFields(payload, ['id']);
  const bytes = captureService.appendChunk(id, payload.data);
  return { ok: bytes >= 0, bytes };
});

register(CH_CAPTURE.finish, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return captureService.finish(id);
});

register(CH_CAPTURE.cancel, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return captureService.cancel(id);
});

/* ── 下载队列 ── */

downloadQueue.onChange(() => send(CH_EVENT.downloadChanged, downloadQueue.list()));

register(CH_DOWNLOAD.list, () => downloadQueue.list());

register(CH_DOWNLOAD.enqueue, (_event, payload: { url: string; name?: string }) => {
  const { url } = requireFields(payload, ['url']);
  return downloadQueue.enqueue({ url, name: payload.name });
});

register(CH_DOWNLOAD.pause, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return downloadQueue.pause(id);
});

register(CH_DOWNLOAD.resume, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return downloadQueue.resume(id);
});

register(CH_DOWNLOAD.cancel, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return downloadQueue.cancel(id);
});

register(CH_DOWNLOAD.reveal, (_event, payload: { id: string }) => {
  const { id } = requireFields(payload, ['id']);
  return downloadQueue.reveal(id);
});

register(CH_DOWNLOAD.openDir, () => shell.openPath(downloadQueue.openDir()));

/* ── 本地诊断 ── */

register(CH_DIAG.perf, () => diagnostics.perfSnapshot());

register(CH_DIAG.trace, (_event, payload: { limit?: number }) => diagnostics.readTrace(payload?.limit ?? 60));

register(CH_DIAG.mark, (_event, payload: { note?: string }) => diagnostics.mark(payload?.note ?? '手动标记'));

register(CH_DIAG.export, () => diagnostics.exportReport());

register(CH_DIAG.openDir, () => shell.openPath(diagnostics.openDir()));

/* ── 单机能力 / 通知 / 存储 / 查询缓存 ── */

/** 目录体积（递归，失败即跳过） */
function dirSize(target: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) total += dirSize(full);
      else {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* 文件已删除 */
        }
      }
    }
  } catch {
    /* 目录不存在 */
  }
  return total;
}

/** shell 查询缓存：跨面板复用的轻量键值缓存，只在内存里 */
const shellCache = new Map<string, { value: unknown; at: number }>();

register(CH_LOCAL.capabilities, () => ({
  version: app.getVersion(),
  runtime: {
    electron: process.versions.electron || '',
    node: process.versions.node || '',
    chrome: process.versions.chrome || '',
    platform: `${process.platform} ${process.arch}`,
  },
  features: {
    mcp: true,
    fileGrants: true,
    capture: true,
    downloads: true,
    diagnostics: true,
    exportProgress: true,
    notifications: Notification.isSupported(),
    localOnly: true,
  },
  counts: {
    mcpServers: mcpManager.listStates().length,
    mcpTools: mcpManager.allTools().length,
    grants: fileGrants.getPolicy().grants.length,
  },
}));

register(CH_LOCAL.exportProgress, () => ({
  running: exportJob.running,
  cancelled: exportJob.cancelled,
  index: exportJob.index,
  total: exportJob.total,
  percent: exportJob.percent,
  elapsedMs: exportJob.startedAt ? Date.now() - exportJob.startedAt : 0,
  lastLog: exportJob.lastLog,
  error: exportJob.error,
}));

register(CH_LOCAL.exportCancel, () => {
  if (!exportJob.running) return { ok: false, error: '当前没有导出任务' };
  exportJob.cancelled = true;
  try {
    activeFfmpeg?.kill();
  } catch {
    /* 进程已退出 */
  }
  return { ok: true };
});

register(CH_LOCAL.notify, (_event, payload: { title: string; body?: string }) => {
  if (!Notification.isSupported()) return { ok: false, error: '系统通知不可用' };
  const { title } = requireFields(payload, ['title']);
  new Notification({ title: String(title), body: String(payload.body ?? '') }).show();
  return { ok: true };
});

register(CH_LOCAL.storage, () => {
  const root = dataDir();
  const buckets = ['projects', 'downloads', 'diagnostics', 'capture-temp', 'mcp', 'command-policy', 'file-grants'];
  const sizes = buckets.map((name) => ({ name, bytes: dirSize(path.join(root, name)) }));
  return { root, totalBytes: sizes.reduce((sum, item) => sum + item.bytes, 0), buckets: sizes };
});

register(CH_LOCAL.clearCache, async () => {
  const before = shellCache.size;
  shellCache.clear();
  try {
    await session.defaultSession.clearCache();
  } catch {
    /* 清理失败不影响返回值 */
  }
  return { ok: true, entries: before };
});

register(CH_LOCAL.clearLogs, () => {
  let removed = 0;
  const removeDir = (target: string) => {
    try {
      if (!fs.existsSync(target)) return;
      for (const name of fs.readdirSync(target)) {
        try {
          fs.unlinkSync(path.join(target, name));
          removed += 1;
        } catch {
          /* 单个文件失败跳过 */
        }
      }
    } catch {
      /* 目录不可用 */
    }
  };
  removeDir(path.join(dataDir(), 'mcp', 'traces'));
  removeDir(path.join(dataDir(), 'diagnostics'));
  return { ok: true, removed };
});

register(CH_LOCAL.clearTemp, () => {
  let removed = 0;
  const removeFiles = (target: string, match: (name: string) => boolean) => {
    try {
      if (!fs.existsSync(target)) return;
      for (const name of fs.readdirSync(target)) {
        if (!match(name)) continue;
        try {
          fs.unlinkSync(path.join(target, name));
          removed += 1;
        } catch {
          /* 文件被占用 */
        }
      }
    } catch {
      /* 目录不可用 */
    }
  };
  removeFiles(path.join(dataDir(), 'capture-temp'), () => true);
  removeFiles(path.join(dataDir(), 'downloads'), (name) => name.endsWith('.part'));
  try {
    const projects = path.join(dataDir(), 'projects');
    if (fs.existsSync(projects)) {
      for (const id of fs.readdirSync(projects)) {
        const exportsDir = path.join(projects, id, 'exports');
        if (!fs.existsSync(exportsDir)) continue;
        for (const name of fs.readdirSync(exportsDir)) {
          if (!name.startsWith('tmp-')) continue;
          try {
            fs.rmSync(path.join(exportsDir, name), { recursive: true, force: true });
            removed += 1;
          } catch {
            /* 目录被占用 */
          }
        }
      }
    }
  } catch {
    /* 项目目录不可用 */
  }
  return { ok: true, removed };
});

register(CH_LOCAL.cacheGet, (_event, payload: { key: string }) => {
  const { key } = requireFields(payload, ['key']);
  return shellCache.get(String(key)) ?? null;
});

register(CH_LOCAL.cacheSet, (_event, payload: { key: string; value: unknown }) => {
  const { key } = requireFields(payload, ['key']);
  shellCache.set(String(key), { value: payload.value, at: Date.now() });
  // 简单上限，避免长时间运行后无限增长
  if (shellCache.size > 200) {
    const oldest = [...shellCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) shellCache.delete(oldest[0]);
  }
  return { ok: true, size: shellCache.size };
});

register(CH_LOCAL.cacheClear, () => {
  const size = shellCache.size;
  shellCache.clear();
  return { ok: true, cleared: size };
});

/* ── 数据根目录：查看 / 扫描盘符 / 选择 / 迁移 / 恢复默认 / 重启 ── */

register(CH_DATA.info, () => {
  const root = dataDir();
  const def = defaultDataRoot();
  const space = volumeSpace(root);
  return {
    root,
    defaultRoot: def,
    source: dataRootInfo.source,
    isDefault: path.resolve(root).toLowerCase() === path.resolve(def).toLowerCase(),
    pending: pendingDataRoot(),
    freeBytes: space.freeBytes,
    totalBytes: space.totalBytes,
  };
});

register(CH_DATA.drives, () => {
  const drives = listDrives().map((item) => ({ ...item, target: path.join(item.root, ROOT_NAME) }));
  const best = recommendedTarget();
  return {
    drives,
    recommended: best,
    suggestion: best
      ? `建议使用 ${best.dir}（可用 ${(best.freeBytes / 1024 ** 3).toFixed(1)} GB / 共 ${(best.totalBytes / 1024 ** 3).toFixed(1)} GB）`
      : '未检测到可用磁盘',
  };
});

register(CH_DATA.pick, async () => {
  const best = recommendedTarget();
  const result = await dialog.showOpenDialog({
    title: '选择数据目录',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: best ? best.dir : defaultDataRoot(),
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true, dir: '' };
  const dir = result.filePaths[0];
  return { canceled: false, dir, freeBytes: volumeSpace(dir).freeBytes };
});

register(CH_DATA.apply, async (_event, payload: { dir?: string; migrate?: boolean }) => {
  const raw = typeof payload?.dir === 'string' ? payload.dir : '';
  const migrate = payload?.migrate !== false;
  const error = validateTarget(raw, dataDir());
  if (error) return { ok: false, error };
  const next = path.resolve(raw);
  let files = 0;
  let bytes = 0;
  let rewritten = 0;
  if (migrate) {
    bytes = scanTree(dataDir()).bytes;
    files = copyTree(dataDir(), next, (progress) => send(CH_EVENT.dataProgress, progress));
    // 画布节点存的是旧根的绝对路径，不改写会在切换后断链
    rewritten = rewriteRootPaths(next, dataDir(), next);
  }
  writePointer(next);
  return { ok: true, root: next, files, bytes, rewritten, needRestart: true };
});

register(CH_DATA.reset, async (_event, payload: { migrate?: boolean }) => {
  const def = defaultDataRoot();
  const migrate = payload?.migrate === true;
  if (path.resolve(def).toLowerCase() === path.resolve(dataDir()).toLowerCase()) {
    writePointer(null);
    return { ok: true, root: def, files: 0, bytes: 0, rewritten: 0, reused: true, needRestart: false };
  }
  let reused = false;
  try {
    reused = fs.existsSync(def) && fs.readdirSync(def).length > 0;
  } catch {
    reused = false;
  }
  let files = 0;
  let bytes = 0;
  let rewritten = 0;
  if (migrate && !reused) {
    bytes = scanTree(dataDir()).bytes;
    files = copyTree(dataDir(), def, (progress) => send(CH_EVENT.dataProgress, progress));
    rewritten = rewriteRootPaths(def, dataDir(), def);
  }
  writePointer(null);
  return { ok: true, root: def, files, bytes, rewritten, reused, needRestart: true };
});

register(CH_DATA.restart, () => {
  isQuitting = true;
  app.relaunch();
  app.exit(0);
  return { ok: true };
});

/* ── 一键制片：专家团/知识库/Skills/常驻 MCP 协同作业 + 质检重拍 + 经验学习 ── */
interface ProductionJob {
  projectId: string;
  stage: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  cancelled: boolean;
  result?: unknown;
  error?: string;
}
let productionJob: ProductionJob | null = null;

register(CH_PRODUCE.start, async (_event, payload: { projectId?: string; script?: string; instruction?: string; size?: string; fps?: number; maxRetries?: number }) => {
  const { projectId } = requireFields(payload, ['projectId']);
  if (productionJob && productionJob.status === 'running') return { ok: false, error: '已有制片任务在跑，请先完成或取消' };
  const id = String(projectId);
  productionJob = { projectId: id, stage: 'script', status: 'running', cancelled: false };
  const job = productionJob;
  const emitLog = (line: string) => send(CH_EVENT.produceProgress, { projectId: id, stage: 'log', current: 0, total: 0, message: line });
  const host = actionHost(emitLog);
  const cfg = chatConfig(dataDir());
  const pack = currentPack();
  // 有可用 LLM 时注入角色子 Agent；无 Key 时角色阶段全部走确定性管线
  const runRoleAgent = cfg.apiKey
    ? async (req: RoleAgentRequest) => {
        const io: IO = {
          isTTY: false,
          print: (text: string) => emitLog(text),
          ask: () => Promise.resolve(''),
          close: () => {},
        };
        const ctx: ToolContext = {
          root: cfg.workspace,
          approval: new Approval('ask', (q: string) => io.ask(q)),
          readOnly: false,
          maxOutput: cfg.maxOutput,
          pack,
          box3d: box3dCall,
          vision: visionCall,
          mediaKit: mediaKitCall,
          editKit: editKitCall,
          notify: notifyCall,
          app: async (action: string, params: Record<string, unknown>) =>
            JSON.stringify(await bus.run(action, params, actionHost(emitLog)), null, 2),
        };
        const res = await runAgent({
          cfg,
          io,
          ctx,
          tools: toolsFor(pack, { app: true, native: nativeTools(), extra: mcpAgentTools(), skills: skillLib() }),
          role: req.roleName || `制片角色 ${req.stage}`,
          task: req.task,
          repoMap: '',
          verify: null,
          skills: skillLib().enabledText(),
        });
        return { ok: res.ok, summary: res.text || '' };
      }
    : undefined;
  void runProduction({
    bus,
    host,
    dataRoot: dataDir(),
    skills: skillLib(),
    roles: pack?.roles || [],
    runRoleAgent,
    onProgress: (progress) => {
      if (productionJob === job && progress.stage !== 'log') job.stage = progress.stage;
      send(CH_EVENT.produceProgress, progress);
    },
    shouldCancel: () => job.cancelled,
  }, {
    projectId: id,
    script: payload.script,
    instruction: payload.instruction,
    size: payload.size,
    fps: payload.fps,
    maxRetries: payload.maxRetries,
  })
    .then((result) => {
      // 取消请求一旦落到任务上，即使流水线刚好跑完也不再报「完成」：
      // 用户点取消后看到的最终状态必须是已取消，否则就是取消无效
      if (job.cancelled) {
        job.status = 'cancelled';
        job.error = '已取消';
        return;
      }
      job.status = 'done';
      job.result = result;
    })
    .catch((err) => {
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.error = (err as Error).message;
    });
  return { ok: true, projectId: id };
});

register(CH_PRODUCE.status, () => productionJob || { status: 'idle' });

register(CH_PRODUCE.cancel, () => {
  if (productionJob && productionJob.status === 'running') productionJob.cancelled = true;
  return { ok: true };
});

register(CH_PRODUCE.check, async (_event, payload: { projectId?: string }) => {
  const { projectId } = requireFields(payload, ['projectId']);
  const projectStore = new ProjectStore(path.join(dataDir(), 'projects'));
  const id = String(projectId);
  let shots: Shot[] = [];
  try {
    shots = JSON.parse(projectStore.readText(id, 'board.json') || '[]') as Shot[];
  } catch {
    shots = [];
  }
  if (!shots.length) return { ok: false, error: '项目还没有分镜' };
  const report = emptyReport(id, shots.length);
  report.issues = await machineCheck(projectStore.dir(id), shots);
  report.passed = shots.length - new Set(report.issues.map((issue) => issue.no)).size;
  writeQualityFiles(projectStore.dir(id), report);
  return { ok: true, report };
});

/* ── 学习进化：技能候选采纳与学习统计 ── */
register(CH_LEARN.candidates, () => {
  const lib = skillLib();
  // 刷新候选列表时顺带挖掘经验库（幂等）：同类修正成功 ≥3 次才会出现
  mineCandidates(dataDir(), lib);
  return lib
    .list()
    .filter((item) => item.id.startsWith('learned-') && !item.enabled)
    .map((item) => ({ ...item, body: lib.read(item.id)?.body || '' }));
});

register(CH_LEARN.adopt, (_event, payload: { id?: string }) => {
  const { id } = requireFields(payload, ['id']);
  return { ok: true, doc: skillLib().setEnabled(String(id), true) };
});

register(CH_LEARN.dismiss, (_event, payload: { id?: string }) => {
  const { id } = requireFields(payload, ['id']);
  return { ok: true, removed: skillLib().remove(String(id)) };
});

register(CH_LEARN.stats, () => ({
  ...learnStats(dataDir(), skillLib()),
  // 只读快照：真实构造一次制片/对话同款工具表，便于验证 Skills 与常驻 MCP 的注入
  agentTools: toolsFor(currentPack(), { app: true, native: nativeTools(), extra: mcpAgentTools(), skills: skillLib() }).map((tool) => tool.schema.function.name),
  enabledSkills: skillLib().list().filter((item) => item.enabled).map((item) => item.id),
  recallSample: recallText(recall(dataDir(), { roleId: 'production', tags: ['制片'], limit: 1 })),
}));

interface RunRequest {
  projectId?: string;
  task: string;
  single: boolean;
  useVerify: boolean;
  sink?: 'editor' | 'agent';
}

ipcMain.handle(CH_IPC.studioRun, async (_event, req: RunRequest) => {
  const projectRoot = path.join(dataDir(), 'projects');
  const workspace = req.projectId ? path.join(projectRoot, req.projectId) : projectRoot;
  fs.mkdirSync(workspace, { recursive: true });

  const cfg = chatConfig(workspace);
  const pack = currentPack();
  const memory = memoryText();
  const task = memory ? `${memory}\n\n${req.task}` : req.task;

  const explicitVerify = process.env.AGENT_VERIFY ?? null;
  if (!req.useVerify) cfg.verifyCommand = null;
  else if (explicitVerify && explicitVerify !== 'off') cfg.verifyCommand = explicitVerify;
  else cfg.verifyCommand = detectVerifyCommand(cfg.workspace);
  cfg.repairRounds = 2;

  const logChannel = req.sink === 'agent' ? CH_IPC.agentLog : CH_IPC.studioLog;
  const askChannel = req.sink === 'agent' ? CH_IPC.agentAsk : CH_IPC.studioAsk;

  const io: IO = {
    isTTY: false,
    print: (text: string) => send(logChannel, text),
    ask: (question: string) =>
      new Promise<string>((resolve) => {
        const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        pending.set(id, resolve);
        send(askChannel, { id, question });
      }),
    close: () => {},
  };

  const ctx: ToolContext = {
    root: cfg.workspace,
    approval: new Approval('ask', (q: string) => io.ask(q)),
    readOnly: false,
    maxOutput: cfg.maxOutput,
    pack,
    // 桌面端由提案审批面板接管确认，不再走终端式 ask
    box3d: box3dCall,
    vision: visionCall,
    mediaKit: mediaKitCall,
    editKit: editKitCall,
    notify: notifyCall,
    app: async (action: string, params: Record<string, unknown>) => {
      const res = await bus.run(action, params, actionHost((line) => send(logChannel, c.dim(`[动作] ${line}`))));
      return JSON.stringify(res, null, 2);
    },
  };

  const repoMap = buildRepoMap(cfg.workspace);
  const tools = toolsFor(pack, { app: true, native: nativeTools(), extra: mcpAgentTools(), skills: skillLib() });
  const skills = skillLib().enabledText();
  const verify = cfg.verifyCommand ? { command: cfg.verifyCommand, rounds: cfg.repairRounds } : null;

  send(logChannel, c.dim(`工作目录 ${cfg.workspace}`));
  if (pack) send(logChannel, c.dim(`专家包 ${pack.displayName} v${pack.version} · ${pack.roles.length} 个角色`));

  try {
    if (req.single) {
      const role = req.sink === 'agent'
        ? (pack ? `${pack.displayName} 制作助理` : '创作助理')
        : '编码 Agent';
      const res = await runAgent({
        cfg,
        io,
        ctx,
        tools,
        role,
        task,
        repoMap,
        verify,
        skills,
        // 每个回合落一条本地轨迹，便于事后回放
        onTurn: (record) =>
          diagnostics.appendAgentTrace({
            kind: 'turn',
            role,
            task,
            turn: record.turn,
            text: record.text,
            toolCalls: record.toolCalls,
          }),
      });
      if (req.projectId) store().touch(req.projectId);
      return { ok: res.ok, text: res.text, toolCount: res.toolCount };
    }
    const text = await runOrchestrated({ cfg, io, ctx, tools, repoMap, task, verify });
    if (req.projectId) store().touch(req.projectId);
    return { ok: true, text, toolCount: 0 };
  } catch (err) {
    return { ok: false, text: (err as Error).message, toolCount: 0 };
  }
});

ipcMain.on(CH_IPC.studioAnswer, (_event, payload: { id: string; answer: string }) => {
  const resolve = pending.get(payload.id);
  if (resolve) {
    pending.delete(payload.id);
    resolve(payload.answer);
  }
});

if (!readSettings().hardwareAcceleration) app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  perf.mark('app-ready');
  // 推理运行时解析根：数据目录确定后立刻注入，后续抠像/超分/姿态都走它找能力包
  configureOrtRuntime({ dataDir: dataDir(), resourcesPath: process.resourcesPath, appPath: app.getAppPath() });
  // 调用记录落 <dataDir>/api-calls：注入目录并清掉 30 天前的旧文件（清理失败不影响启动）
  configureApiCallLog(dataDir());
  try {
    const pruned = pruneApiCalls();
    if (pruned > 0) console.log(`[api-call-log] 已清理 ${pruned} 份过期调用记录`);
  } catch (err) {
    console.warn('[api-call-log] 清理过期记录失败：', (err as Error).message);
  }
  try {
    migrateApiProfiles();
  } catch (err) {
    console.warn('[api-profiles] 迁移旧接口配置失败：', (err as Error).message);
  }
  try {
    await applyMainProcessSettings(readSettings());
  } catch (err) {
    dialog.showErrorBox('应用设置失败', (err as Error).message);
  }
  // 后台预热 Edge-TTS 音色表，避免首次打开音频页等待
  void fetchEdgeVoices().catch(() => { /* 失败时使用内置音色表 */ });
  // 全局急停：桌面失控时按一次就停掉所有后续写操作（只读不受影响）
  applyDesktopHotkey();
  // 去掉 Electron 默认的 File/Edit/View/Window 菜单栏（浅色横条会破坏深色界面）
  Menu.setApplicationMenu(null);
  // 无边框浮窗自绘标题栏用：最小化发送方所在窗口
  ipcMain.on('window:self-minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  // 自绘玻璃标题栏：关闭走 win.close()，复用原有的「托盘 / 退出」询问流程，不绕开既有行为
  ipcMain.on('window:close', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  ipcMain.handle('window:toggle-maximize', (event) => {
    const target = BrowserWindow.fromWebContents(event.sender);
    if (!target) return false;
    if (target.isMaximized()) target.unmaximize();
    else target.maximize();
    return target.isMaximized();
  });
  ipcMain.handle('window:is-maximized', (event) => Boolean(BrowserWindow.fromWebContents(event.sender)?.isMaximized()));
  createWindow();
  applyAssistantSettings(assistantStore.getSettings());
  // 桌面精灵的显隐已由 applyMainProcessSettings → desktopPet.applySettings 按配置恢复
  // 拉起已启用的常驻 MCP 服务（不阻塞窗口显示）
  void mcpManager.startEnabled().catch(() => { /* 单个服务失败已在会话内记录 */ });
  // 让 getDisplayMedia 也能直接拿到主屏，供渲染层备选路径使用
  captureService.installDisplayMediaHandler();
});
app.on('before-quit', () => {
  isQuitting = true;
  if (registeredDesktopHotkey) {
    try {
      globalShortcut.unregister(registeredDesktopHotkey);
    } catch {
      /* 退出阶段忽略 */
    }
    registeredDesktopHotkey = '';
  }
  desktopControl.dispose();
  assistantWindows.dispose();
  if (assistantPowerBlocker !== null) {
    powerSaveBlocker.stop(assistantPowerBlocker);
    assistantPowerBlocker = null;
  }
  mcpManager.shutdownAll();
});
app.on('window-all-closed', () => {
  if (!isQuitting && !hasTray()) app.quit();
});
