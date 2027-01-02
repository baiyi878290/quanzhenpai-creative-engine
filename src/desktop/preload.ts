import { contextBridge, ipcRenderer } from 'electron';
import { CH_ASSISTANT, CH_BOX3D, CH_DESKTOP, CH_EVENT, CH_IPC, CH_LOCAL, CH_MEDIA, CH_MEDIA_KIT, CH_VISION } from './bridge/channels.js';
import { resolveChatEndpoint, splitEndpoint } from './apiProfiles.js';
import type { AssistantAttachment, AssistantSettings } from './assistant/types.js';

/** 渲染层偏好快照：主进程读一次 JSON 同步返回，之后读写都走内存 */
const prefCache: Record<string, string> = (() => {
  try {
    return (ipcRenderer.sendSync(CH_IPC.prefsLoad) as Record<string, string>) || {};
  } catch {
    return {};
  }
})();

contextBridge.exposeInMainWorld('studio', {
  info: () => ipcRenderer.invoke(CH_IPC.studioInfo),
  projects: () => ipcRenderer.invoke(CH_IPC.studioProjects),
  createProject: (name: string) => ipcRenderer.invoke(CH_IPC.studioProjectCreate, { name }),
  getProject: (id: string) => ipcRenderer.invoke(CH_IPC.studioProjectGet, { id }),
  updateProject: (id: string, patch: Record<string, string>) =>
    ipcRenderer.invoke(CH_IPC.studioProjectUpdate, { id, patch }),
  deleteProject: (id: string) => ipcRenderer.invoke(CH_IPC.studioProjectDelete, { id }),
  duplicateProject: (id: string) => ipcRenderer.invoke(CH_IPC.studioProjectDuplicate, { id }),
  exportProject: (id: string) => ipcRenderer.invoke(CH_IPC.studioProjectExport, { id }),
  importAssets: (id: string) => ipcRenderer.invoke(CH_IPC.studioProjectImport, { id }),
  open: (which: 'data' | 'config' | 'pack' | 'path' | 'release', target?: string) =>
    ipcRenderer.invoke(CH_IPC.studioOpen, { which, target }),
  roles: () => ipcRenderer.invoke(CH_IPC.studioRoles),
  saveSettings: (payload: Record<string, unknown>) => ipcRenderer.invoke(CH_IPC.studioSettingsSave, payload),
  packApply: (dir: string, copy?: boolean) => ipcRenderer.invoke(CH_IPC.studioPackApply, { dir, copy }),
  settingsStats: () => ipcRenderer.invoke(CH_IPC.settingsStats),
  settingsStorage: (projectId?: string) => ipcRenderer.invoke(CH_IPC.settingsStorage, { projectId }),
  clearProxies: () => ipcRenderer.invoke(CH_IPC.settingsClearProxies),
  settingsUpdates: () => ipcRenderer.invoke(CH_IPC.settingsUpdates),
  perfMark: (name: string) => ipcRenderer.invoke(CH_IPC.perfMark, { name }),
  /**
   * 渲染层 UI 偏好：用主进程 JSON + 这里的内存快照替代 localStorage。
   * 原因：file:// 源下 localStorage 首次访问实测会同步阻塞 5.6 秒（旧 profile 尤其明显），
   * 而这批偏好只有几 KB，走一次性同步 IPC 拿快照（~1ms），写入异步落盘。
   */
  prefGet: (key: string) => (key in prefCache ? prefCache[key] : null),
  prefSet: (key: string, value: string) => {
    prefCache[key] = String(value);
    ipcRenderer.send(CH_IPC.prefsSave, { key: String(key), value: String(value) });
  },
  packsList: () => ipcRenderer.invoke(CH_IPC.packsList),
  packsInstall: (id: string) => ipcRenderer.invoke(CH_IPC.packsInstall, { id }),
  recipesList: () => ipcRenderer.invoke(CH_IPC.recipesList),
  recipesExport: () => ipcRenderer.invoke(CH_IPC.recipesExport),
  recipesImport: () => ipcRenderer.invoke(CH_IPC.recipesImport),
  exportsList: () => ipcRenderer.invoke(CH_IPC.exportsList),
  exportsRetry: (id: string) => ipcRenderer.invoke(CH_IPC.exportsRetry, { id }),
  exportsSkip: (id: string) => ipcRenderer.invoke(CH_IPC.exportsSkip, { id }),
  shareExport: (id: string) => ipcRenderer.invoke(CH_IPC.shareExport, { id }),
  shareImport: () => ipcRenderer.invoke(CH_IPC.shareImport),
  shareInspect: (manifest: unknown) => ipcRenderer.invoke(CH_IPC.shareInspect, { manifest }),
  updateCheck: () => ipcRenderer.invoke(CH_IPC.updateCheck),
  updateDownload: () => ipcRenderer.invoke(CH_IPC.updateDownload),
  packInstall: () => ipcRenderer.invoke(CH_IPC.packInstall),
  memoryAdd: (text: string) => ipcRenderer.invoke(CH_IPC.memoryAdd, { text }),
  memoryDelete: (id: string) => ipcRenderer.invoke(CH_IPC.memoryDelete, { id }),
  memoryClear: () => ipcRenderer.invoke(CH_IPC.memoryClear),
  settingsTest: (kind: 'chat' | 'image' | 'ollama' | 'comfy') => ipcRenderer.invoke(CH_IPC.settingsTest, { kind }),
  webSearchConfig: (payload: { op?: 'status' | 'save'; provider?: string; apiKey?: string; clearKey?: boolean }) =>
    ipcRenderer.invoke(CH_IPC.settingsWebSearch, payload),
  desktopPolicy: (payload: {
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
  } = {}) => ipcRenderer.invoke(CH_IPC.settingsDesktopPolicy, payload),
  apiConfigList: () => ipcRenderer.invoke(CH_IPC.settingsApiList),
  modelProviders: () => ipcRenderer.invoke(CH_IPC.settingsProviders),
  presets: () => ipcRenderer.invoke(CH_IPC.studioPresets),
  presetsThumbnailsDir: () => ipcRenderer.invoke(CH_IPC.presetsThumbnailsDir),
  presetsThumbnailsGenerate: (styles: { id: string; thumbPrompt: string }[], force?: boolean) =>
    ipcRenderer.invoke(CH_IPC.presetsThumbnailsGenerate, { styles, force }),
  presetBind: (presetId: string, kind: 'provider' | 'comfy' | 'custom', ref?: string, note?: string) =>
    ipcRenderer.invoke(CH_IPC.studioPresetBind, { presetId, kind, ref, note }),
  openExternal: (url: string) => ipcRenderer.invoke(CH_IPC.openExternal, { url }),
  apiConfigSave: (slot: string, config: Record<string, unknown>) =>
    ipcRenderer.invoke(CH_IPC.settingsApiSave, { slot, config }),
  apiConfigReset: (slot: string) => ipcRenderer.invoke(CH_IPC.settingsApiReset, { slot }),
  apiConfigTest: (slot: string) => ipcRenderer.invoke(CH_IPC.settingsApiTest, { slot }),
  /** 地址拆分/预览：与后端同一份实现，界面不再自己拼 /chat/completions */
  apiEndpoint: {
    split: (input: { baseUrl?: string; path?: string }) => splitEndpoint(input || {}),
    resolve: (input: { baseUrl?: string; path?: string }) => resolveChatEndpoint(input || {}),
  },
  /** 多模型档案：一个档案 = 一套 baseUrl/path/model/key，可同时存多条并按用途分工 */
  apiProfiles: {
    list: () => ipcRenderer.invoke(CH_IPC.apiProfilesList),
    save: (profile: Record<string, unknown>) => ipcRenderer.invoke(CH_IPC.apiProfilesSave, { profile }),
    remove: (id: string) => ipcRenderer.invoke(CH_IPC.apiProfilesRemove, { id }),
    setActive: (id: string) => ipcRenderer.invoke(CH_IPC.apiProfilesActive, { id }),
    test: (id: string) => ipcRenderer.invoke(CH_IPC.apiProfilesTest, { id }),
  },
  /** 接口调用记录（只有元数据：时间/模型/状态码/耗时/usage） */
  apiCalls: {
    list: (query?: { date?: string; limit?: number }) => ipcRenderer.invoke(CH_IPC.apiCallLogList, query || {}),
    clear: () => ipcRenderer.invoke(CH_IPC.apiCallLogClear),
  },
  detectLocalTools: () => ipcRenderer.invoke(CH_IPC.toolsDetect),
  canvasLoad: (id: string) => ipcRenderer.invoke(CH_IPC.canvasLoad, { id }),
  canvasImport: (id: string) => ipcRenderer.invoke(CH_IPC.canvasImport, { id }),
  canvasAddPaths: (id: string, paths: string[]) => ipcRenderer.invoke(CH_IPC.canvasAddPaths, { id, paths }),
  canvasSave: (id: string, data: unknown) => ipcRenderer.invoke(CH_IPC.canvasSave, { id, data }),
  canvasSaveDataUrl: (id: string, name: string, dataUrl: string) =>
    ipcRenderer.invoke(CH_IPC.canvasSaveDataUrl, { id, name, dataUrl }),
  videoOps: (req: {
    id: string;
    action: 'trim' | 'speed' | 'grade' | 'transition' | 'extractAudio' | 'removeSub';
    file: string;
    file2?: string;
    start?: number;
    end?: number;
    factor?: number;
    preset?: string;
    region?: { x: number; y: number; w: number; h: number };
  }) => ipcRenderer.invoke(CH_IPC.videoOps, req),
  // 本地媒体处理：画面裁切 / 片段截图 / 音频变速 / 音频切分 / 智能切分
  mediaCrop: (req: { id: string; file: string; ratio: string }) => ipcRenderer.invoke(CH_MEDIA.crop, req),
  mediaFrame: (req: { id: string; file: string; at: number }) => ipcRenderer.invoke(CH_MEDIA.frame, req),
  audioSpeed: (req: { id: string; file: string; factor: number }) => ipcRenderer.invoke(CH_MEDIA.audioSpeed, req),
  audioTrim: (req: { id: string; file: string; start: number; end: number }) =>
    ipcRenderer.invoke(CH_MEDIA.audioTrim, req),
  audioSmartSplit: (req: { id: string; file: string; noise?: number; minSilence?: number }) =>
    ipcRenderer.invoke(CH_MEDIA.audioSplit, req),
  // 逐帧拉片 / 静音切点预览 / 按点切分 / 波形峰值
  mediaShots: (req: { id: string; file: string; threshold?: number }) => ipcRenderer.invoke(CH_MEDIA.shots, req),
  audioCutDetect: (req: { id: string; file: string; noise?: number; minSilence?: number }) =>
    ipcRenderer.invoke(CH_MEDIA.audioDetect, req),
  audioSplitAt: (req: { id: string; file: string; cuts: number[] }) => ipcRenderer.invoke(CH_MEDIA.audioSplitAt, req),
  audioWaveform: (req: { id: string; file: string; peaks?: number }) => ipcRenderer.invoke(CH_MEDIA.waveform, req),
  // 视频超分 / 视频色键抠像 / 创意片头（本地模板）
  mediaUpscale: (req: { id: string; file: string; factor: number; sharpen?: number }) =>
    ipcRenderer.invoke(CH_MEDIA.upscale, req),
  mediaChroma: (req: { id: string; file: string; color?: string; similarity?: number; blend?: number }) =>
    ipcRenderer.invoke(CH_MEDIA.chroma, req),
  mediaCard: (req: { id: string; dataUrl: string; duration: number; fade?: number }) =>
    ipcRenderer.invoke(CH_MEDIA.card, req),
  audioSpeechCuts: (req: { id: string; file: string; language?: string }) =>
    ipcRenderer.invoke(CH_MEDIA.speechCuts, req),
  /** 缩略图缓存：同一张图只算一次，渲染层拿小图，不再逐张解码 4K 原图 */
  mediaThumb: (req: { id: string; file: string; maxEdge?: number; quality?: number }) =>
    ipcRenderer.invoke(CH_MEDIA.thumb, req),
  mediaThumbs: (req: { id: string; files: string[]; maxEdge?: number; quality?: number }) =>
    ipcRenderer.invoke(CH_MEDIA.thumbs, req),
  mediaThumbStats: () => ipcRenderer.invoke(CH_MEDIA.thumbStats),
  /** 语音检测引擎自检（内置 ONNX / Python / ffmpeg 兜底，哪个在用、为什么没用上） */
  mediaVadStatus: () => ipcRenderer.invoke(CH_MEDIA.vadStatus),
  /** 音视频处理套件：op 决定算子（probe / extract_frames / concat / subtitle_burn / make_srt / loudnorm / export_prores） */
  mediaKit: (req: {
    op: string;
    variant?: string;
    projectId?: string;
    [key: string]: unknown;
  }) => ipcRenderer.invoke(CH_MEDIA_KIT.run, req),
  canvasSnapshotSave: (id: string, name: string) => ipcRenderer.invoke(CH_IPC.canvasSnapshotSave, { id, name }),
  canvasSnapshotList: (id: string) => ipcRenderer.invoke(CH_IPC.canvasSnapshotList, { id }),
  canvasSnapshotRestore: (id: string, file: string) => ipcRenderer.invoke(CH_IPC.canvasSnapshotRestore, { id, file }),
  canvasSnapshotDelete: (id: string, file: string) => ipcRenderer.invoke(CH_IPC.canvasSnapshotDelete, { id, file }),
  videoGenerate: (req: {
    id: string;
    nodeId?: string;
    provider?: 'ark' | 'kling' | 'happywan';
    prompt: string;
    ratio?: string;
    duration?: number;
    resolution?: string;
    model?: string;
    mode?: 'text' | 'omni' | 'image' | 'frames' | 'reference' | 'edit' | 'extend';
    imageFile?: string;
    lastFrameFile?: string;
    references?: { kind: 'image' | 'video' | 'audio'; name?: string; path: string }[];
  }) =>
    ipcRenderer.invoke(CH_IPC.videoGenerate, req),
  onVideoProgress: (
    cb: (p: {
      id: string;
      nodeId?: string;
      taskId?: string;
      stage: string;
      percent: number;
      elapsed: number;
      message?: string;
    }) => void,
  ) => {
    const fn = (_event: unknown, p: never) => cb(p);
    ipcRenderer.on(CH_IPC.videoProgress, fn as never);
    return () => ipcRenderer.removeListener(CH_IPC.videoProgress, fn as never);
  },
  // 云端视频能力统一入口：op = vprompt（抽帧反推）/ dub（多语种翻配）/ mocap（动作捕捉）
  videoAi: (req: {
    op: 'vprompt' | 'dub' | 'mocap';
    id: string;
    file?: string;
    frames?: number;
    lang?: string;
    driver?: string;
    subject?: string;
    subjectKind?: 'image' | 'video';
    provider?: 'ark' | 'kling' | 'happywan';
    model?: string;
  }) => ipcRenderer.invoke(CH_IPC.videoAi, req),
  videoCancel: (id: string) => ipcRenderer.invoke(CH_IPC.videoCancel, { id }),
  mediaSaveAs: (req: { file: string; name?: string }) => ipcRenderer.invoke(CH_IPC.mediaSaveAs, req),
  canvasSnapshot: (id: string, rect: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke(CH_IPC.canvasSnapshot, { id, rect }),
  clipboardWrite: (text: string) => ipcRenderer.invoke(CH_IPC.clipboardWrite, { text }),
  exportCanvas: (req: unknown) => ipcRenderer.invoke(CH_IPC.canvasExport, req),
  exportLayers: (req: unknown) => ipcRenderer.invoke(CH_IPC.canvasExportLayers, req),
  pickMedia: (kind: 'audio' | 'subtitle' | 'av') => ipcRenderer.invoke(CH_IPC.mediaPick, { kind }),
  ttsVoices: () => ipcRenderer.invoke(CH_IPC.ttsVoices),
  ttsVoicesRefresh: () => ipcRenderer.invoke(CH_IPC.ttsVoicesRefresh),
  ttsSpeak: (req: { projectId?: string; text: string; voice?: string; rate?: string; volume?: string }) =>
    ipcRenderer.invoke(CH_IPC.ttsSpeak, req),
  /** 云端音乐 / 音效生成（音乐槽位）；未配置时主进程返回明确错误，由调用方回落到 ComfyUI */
  audioGenerate: (req: { projectId?: string; prompt: string; seconds?: number; kind?: 'music' | 'sfx' }) =>
    ipcRenderer.invoke(CH_IPC.audioGenerate, req),
  asrRun: (req: { projectId?: string; file: string; model?: string; language?: string }) =>
    ipcRenderer.invoke(CH_IPC.asrRun, req),
  /** 舞台首页语音输入：传录音数据（base64 webm），返回转写文本 */
  stageAsr: (req: { audio: string; mime?: string; language?: string }) =>
    ipcRenderer.invoke(CH_IPC.stageAsr, req),
  /** 视觉识别：图片读图 / 视频抽帧理解；图片只在主进程内拼 data URI，不经渲染层 */
  vision: {
    analyze: (req: {
      projectId?: string;
      kind: 'image' | 'video';
      file: string;
      prompt?: string;
      frames?: number;
      maxSide?: number;
    }) => ipcRenderer.invoke(CH_VISION.analyze, req),
  },
  onAudioLog: (cb: (text: string) => void) => {
    ipcRenderer.on(CH_IPC.audioLog, (_event, text: string) => cb(text));
  },
  comfyStart: () => ipcRenderer.invoke(CH_IPC.comfyStart),
  comfyStop: () => ipcRenderer.invoke(CH_IPC.comfyStop),
  comfyStatus: () => ipcRenderer.invoke(CH_IPC.comfyStatus),
  pickComfyWorkflow: () => ipcRenderer.invoke(CH_IPC.comfyPickWorkflow),
  comfyRun: (req: {
    projectId: string;
    workflow: string;
    prompt: string;
    negative?: string;
    seed?: number;
    imageFile?: string;
  }) => ipcRenderer.invoke(CH_IPC.comfyRun, req),
  onComfyLog: (cb: (text: string) => void) => {
    ipcRenderer.on(CH_IPC.comfyLog, (_event, text: string) => cb(text));
  },
  pickMask: () => ipcRenderer.invoke(CH_IPC.mediaPickMask),
  processImage: (req: {
    id: string;
    action: 'upscale' | 'delogo';
    file: string;
    factor?: number;
    region?: { x: number; y: number; w: number; h: number };
  }) => ipcRenderer.invoke(CH_IPC.imageProcess, req),
  editImage: (req: {
    id: string;
    file: string;
    prompt: string;
    mask?: string;
    maskPath?: string;
    size?: string;
    model?: string;
    negative?: string;
    seed?: number;
  }) => ipcRenderer.invoke(CH_IPC.imageEdit, req),
  describeImage: (req: { id: string; file: string }) => ipcRenderer.invoke(CH_IPC.imageDescribe, req),
  // 画布内像素处理：源图转 dataURL（file:// 直接画入 canvas 会被判跨域，读不出像素）
  imageDataUrl: (req: { id: string; file: string }) => ipcRenderer.invoke(CH_IPC.imageDataUrl, req),
  // 超大图人像质感：canvas 像素处理上限 4096，超过走主进程 ffmpeg 滤镜链
  imageRetouch: (req: { id: string; file: string; params: Record<string, number> }) =>
    ipcRenderer.invoke(CH_IPC.imageRetouch, req),
  imageOps: (req: {
    id: string;
    action: 'erase' | 'cutout' | 'outpaint' | 'whitemodel' | 'panorama';
    files: string[];
    region?: { x: number; y: number; w: number; h: number };
    pad?: number;
    mode?: string;
  }) => ipcRenderer.invoke(CH_IPC.imageOps, req),
  onExportLog: (cb: (line: string) => void) => {
    ipcRenderer.on(CH_IPC.exportLog, (_event, line: string) => cb(line));
  },
  progressList: () => ipcRenderer.invoke(CH_IPC.progressList),
  progressCancel: (key: string) => ipcRenderer.invoke(CH_IPC.progressCancel, { key }),
  onProgress: (cb: (tasks: unknown) => void) => {
    ipcRenderer.on(CH_IPC.progressUpdate, (_event, tasks: unknown) => cb(tasks));
  },
  assetsList: () => ipcRenderer.invoke(CH_IPC.assetsList),
  assetsDupes: () => ipcRenderer.invoke(CH_IPC.assetsDupes),
  assetsDelete: (paths: string[]) => ipcRenderer.invoke(CH_IPC.assetsDelete, { paths }),
  assetsReveal: (target: string) => ipcRenderer.invoke(CH_IPC.assetsReveal, { path: target }),
  skillsList: () => ipcRenderer.invoke(CH_IPC.skillsList),
  skillsLibList: () => ipcRenderer.invoke(CH_IPC.skillsLibList),
  skillsLibRead: (id: string) => ipcRenderer.invoke(CH_IPC.skillsLibRead, { id }),
  skillsLibSave: (payload: { id?: string; name: string; desc?: string; body?: string; enabled?: boolean }) =>
    ipcRenderer.invoke(CH_IPC.skillsLibSave, payload),
  skillsLibToggle: (id: string, enabled: boolean) => ipcRenderer.invoke(CH_IPC.skillsLibToggle, { id, enabled }),
  skillsLibDelete: (id: string) => ipcRenderer.invoke(CH_IPC.skillsLibDelete, { id }),
  skillsLibImport: () => ipcRenderer.invoke(CH_IPC.skillsLibImport),
  skillsLibOpen: () => ipcRenderer.invoke(CH_IPC.skillsLibOpen),
  appActions: () => ipcRenderer.invoke(CH_IPC.appActions),
  proxyEnsure: (id: string, file: string, height?: number) =>
    ipcRenderer.invoke(CH_IPC.proxyEnsure, { id, file, height }),
  draftJianying: (payload: unknown) => ipcRenderer.invoke(CH_IPC.draftJianying, payload),
  appRun: (action: string, args: Record<string, unknown>) => ipcRenderer.invoke(CH_IPC.appRun, { action, args }),
  appUndo: () => ipcRenderer.invoke(CH_IPC.appUndo),
  hermesIntents: () => ipcRenderer.invoke(CH_IPC.hermesIntents),
  hermesDispatch: (intent: string, projectId?: string) =>
    ipcRenderer.invoke(CH_IPC.hermesDispatch, { intent, projectId }),
  hermesLog: () => ipcRenderer.invoke(CH_IPC.hermesLog),
  lipBuild: (payload: { id: string; file: string; start?: number; fps?: number; maxSeconds?: number }) =>
    ipcRenderer.invoke(CH_IPC.lipBuild, payload),
  onAppLog: (cb: (line: string) => void) => {
    ipcRenderer.on(CH_IPC.appLog, (_event, line: string) => cb(line));
  },
  skillsRun: (req: { script: string; args?: string; projectId?: string }) =>
    ipcRenderer.invoke(CH_IPC.skillsRun, req),
  onSkillLog: (cb: (text: string) => void) => {
    ipcRenderer.on(CH_IPC.skillsLog, (_event, text: string) => cb(text));
  },
  integrationsList: () => ipcRenderer.invoke(CH_IPC.integrationsList),
  integrationsSave: (items: unknown[]) => ipcRenderer.invoke(CH_IPC.integrationsSave, { items }),
  integrationRun: (id: string, payload?: string) =>
    ipcRenderer.invoke(CH_IPC.integrationsRun, { id, payload }),
  onIntegrationLog: (cb: (text: string) => void) => {
    ipcRenderer.on(CH_IPC.integrationLog, (_event, text: string) => cb(text));
  },
  generate: (req: { id: string; prompt: string; size?: string; model?: string; negative?: string; seed?: number }) =>
    ipcRenderer.invoke(CH_IPC.canvasGenerate, req),
  aiJson: (req: { projectId?: string; system: string; prompt: string }) =>
    ipcRenderer.invoke(CH_IPC.aiJson, req),
  readText: (id: string, name: string) => ipcRenderer.invoke(CH_IPC.projectReadText, { id, name }),
  writeText: (id: string, name: string, text: string) =>
    ipcRenderer.invoke(CH_IPC.projectWriteText, { id, name, text }),
  importScript: (id: string) => ipcRenderer.invoke(CH_IPC.projectImportScript, { id }),
  importLibraryImage: (id: string) => ipcRenderer.invoke(CH_IPC.projectImportLibraryImage, { id }),
  run: (req: unknown) => ipcRenderer.invoke(CH_IPC.studioRun, req),
  answer: (id: string, answer: string) => ipcRenderer.send(CH_IPC.studioAnswer, { id, answer }),
  onLog: (cb: (text: string) => void) => {
    ipcRenderer.on(CH_IPC.studioLog, (_event, text: string) => cb(text));
  },
  onAsk: (cb: (payload: { id: string; question: string }) => void) => {
    ipcRenderer.on(CH_IPC.studioAsk, (_event, payload: { id: string; question: string }) => cb(payload));
  },
  onAgentLog: (cb: (text: string) => void) => {
    ipcRenderer.on(CH_IPC.agentLog, (_event, text: string) => cb(text));
  },
  onAgentAsk: (cb: (payload: { id: string; question: string }) => void) => {
    ipcRenderer.on(CH_IPC.agentAsk, (_event, payload: { id: string; question: string }) => cb(payload));
  },
  // 桌面精灵 → 助手：主进程把问候语推过来，渲染层只负责预填，不自动发送
  onAssistantPrefill: (cb: (payload: { text?: string }) => void) => {
    const fn = (_event: unknown, payload: { text?: string }) => cb(payload || {});
    ipcRenderer.on('mcodex:assistant:prefill', fn as never);
    return () => ipcRenderer.removeListener('mcodex:assistant:prefill', fn as never);
  },
  // 托盘「桌面精灵设置…」等入口：主进程指定要打开的设置分区
  onSettingsOpen: (cb: (page: string) => void) => {
    const fn = (_event: unknown, page: string) => cb(page);
    ipcRenderer.on('mcodex:settings:open', fn as never);
    return () => ipcRenderer.removeListener('mcodex:settings:open', fn as never);
  },
  desktop: {
    capabilities: () => ipcRenderer.invoke(CH_DESKTOP.capabilities),
    selfTest: (kind: string) => ipcRenderer.invoke(CH_DESKTOP.selfTest, { kind }),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke(CH_DESKTOP.setEnabled, { enabled }),
  },
  /**
   * 3D-BOX 双向请求通道
   * 方案里的 onBox3dRequest / box3dReply / box3dModels / box3dSaveModel 收进 box3d 命名空间，
   * 与 studio 下其他模块保持一致的调用形态。
   */
  box3d: {
    /** 主进程发来的 op：{ id, op, params } */
    onRequest: (cb: (payload: { id: number; op: string; params: Record<string, unknown> }) => void) => {
      const fn = (_event: unknown, payload: never) => cb(payload);
      ipcRenderer.on(CH_BOX3D.request, fn as never);
      return () => ipcRenderer.removeListener(CH_BOX3D.request, fn as never);
    },
    /** 把执行结果按 id 回传给等待中的主进程 */
    reply: (id: number, result: unknown) => ipcRenderer.send(CH_BOX3D.reply, { id, result }),
    models: (query?: string) => ipcRenderer.invoke(CH_BOX3D.models, { query }),
    /** 读指定模型的 GLB 字节（base64），供渲染层 GLTFLoader 解析 */
    readModel: (id: string) => ipcRenderer.invoke(CH_BOX3D.readModel, { id }),
    /** 云/本地 3D 生成：status / config / create / place */
    gen3d: (op: string, params?: Record<string, unknown>) => ipcRenderer.invoke(CH_BOX3D.gen3d, { op, params }),
    saveModel: (name: string, base64: string) => ipcRenderer.invoke(CH_BOX3D.saveModel, { name, base64 }),
    /** 3D-BOX 集合：主进程持 boxes.json，只走一条通道，用 op 区分动作 */
    box: {
      list: () => ipcRenderer.invoke(CH_BOX3D.box, { op: 'box.list', params: {} }),
      create: (name?: string) => ipcRenderer.invoke(CH_BOX3D.box, { op: 'box.create', params: { name } }),
      rename: (id: string, name: string) => ipcRenderer.invoke(CH_BOX3D.box, { op: 'box.rename', params: { id, name } }),
      remove: (id: string) => ipcRenderer.invoke(CH_BOX3D.box, { op: 'box.remove', params: { id } }),
      setActive: (id: string) => ipcRenderer.invoke(CH_BOX3D.box, { op: 'box.set', params: { id } }),
    },
  },
  mcp: {
    list: () => ipcRenderer.invoke(CH_IPC.mcodexMcpList),
    upsert: (payload: { id?: string; name: string; command: string; args?: string; token?: string; enabled?: boolean }) =>
      ipcRenderer.invoke(CH_IPC.mcodexMcpUpsert, payload),
    remove: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexMcpRemove, { id }),
    toggle: (id: string, enabled: boolean) => ipcRenderer.invoke(CH_IPC.mcodexMcpToggle, { id, enabled }),
    token: (id: string, token: string) => ipcRenderer.invoke(CH_IPC.mcodexMcpToken, { id, token }),
    restart: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexMcpRestart, { id }),
    tools: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexMcpTools, { id }),
    call: (serverId: string, tool: string, args?: Record<string, unknown>) =>
      ipcRenderer.invoke(CH_IPC.mcodexMcpCall, { serverId, tool, args }),
    openDir: () => ipcRenderer.invoke(CH_IPC.mcodexMcpOpenDir),
    /** 一次性连通性诊断：传 id 复现已保存配置，传 command/args 试跑未保存的配置 */
    test: (payload: { id?: string; command?: string; args?: string; token?: string; env?: Record<string, string> }) =>
      ipcRenderer.invoke(CH_IPC.mcodexMcpTest, payload),
    /** 导入小云雀 MCP 便携包：不传 zipPath 时由主进程弹选择框 */
    importBundle: (payload: { zipPath?: string } = {}) =>
      ipcRenderer.invoke(CH_IPC.mcodexMcpImportBundle, payload),
    catalog: () => ipcRenderer.invoke(CH_IPC.mcodexMcpCatalog),
    onChange: (cb: (states: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_IPC.mcodexMcpChanged, fn as never);
      return () => ipcRenderer.removeListener(CH_IPC.mcodexMcpChanged, fn as never);
    },
  },
  /** 小云雀 CLI：状态 / 安装 / 执行，日志与输出走同一条 changed 事件 */
  cli: {
    status: () => ipcRenderer.invoke(CH_IPC.mcodexCliStatus),
    install: () => ipcRenderer.invoke(CH_IPC.mcodexCliInstall),
    run: (payload: { command?: string; args: string; cwd?: string; timeoutMs?: number }) =>
      ipcRenderer.invoke(CH_IPC.mcodexCliRun, payload),
    onChange: (cb: (payload: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_IPC.mcodexCliChanged, fn as never);
      return () => ipcRenderer.removeListener(CH_IPC.mcodexCliChanged, fn as never);
    },
  },
  files: {
    policy: () => ipcRenderer.invoke(CH_IPC.mcodexFilesPolicy),
    grant: (path: string, mode?: 'ro' | 'rw', ttlHours?: number) =>
      ipcRenderer.invoke(CH_IPC.mcodexFilesGrant, { path, mode, ttlHours }),
    revoke: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexFilesRevoke, { id }),
    revokeAll: () => ipcRenderer.invoke(CH_IPC.mcodexFilesRevokeAll),
    mode: (mode: 'workspace-only' | 'granted' | 'all') => ipcRenderer.invoke(CH_IPC.mcodexFilesMode, { mode }),
    resolve: (path: string, need?: 'ro' | 'rw', projectId?: string) =>
      ipcRenderer.invoke(CH_IPC.mcodexFilesResolve, { path, need, projectId }),
    pick: (defaultPath?: string) => ipcRenderer.invoke(CH_IPC.mcodexFilesPick, { defaultPath }),
    onChange: (cb: (state: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_IPC.mcodexFilesChanged, fn as never);
      return () => ipcRenderer.removeListener(CH_IPC.mcodexFilesChanged, fn as never);
    },
  },
  capture: {
    permissions: () => ipcRenderer.invoke(CH_IPC.mcodexCapturePermissions),
    request: (kind: 'camera' | 'microphone') => ipcRenderer.invoke(CH_IPC.mcodexCaptureRequest, { kind }),
    sources: () => ipcRenderer.invoke(CH_IPC.mcodexCaptureSources),
    begin: (projectId?: string, region?: { x: number; y: number; width: number; height: number }) =>
      ipcRenderer.invoke(CH_IPC.mcodexCaptureBegin, { projectId, region }),
    chunk: (id: string, data: Uint8Array) => ipcRenderer.invoke(CH_IPC.mcodexCaptureChunk, { id, data }),
    finish: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexCaptureFinish, { id }),
    cancel: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexCaptureCancel, { id }),
  },
  downloads: {
    list: () => ipcRenderer.invoke(CH_IPC.mcodexDownloadList),
    enqueue: (url: string, name?: string) => ipcRenderer.invoke(CH_IPC.mcodexDownloadEnqueue, { url, name }),
    pause: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexDownloadPause, { id }),
    resume: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexDownloadResume, { id }),
    cancel: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexDownloadCancel, { id }),
    reveal: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexDownloadReveal, { id }),
    openDir: () => ipcRenderer.invoke(CH_IPC.mcodexDownloadOpenDir),
    onChange: (cb: (items: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_IPC.mcodexDownloadChanged, fn as never);
      return () => ipcRenderer.removeListener(CH_IPC.mcodexDownloadChanged, fn as never);
    },
  },
  diag: {
    perf: () => ipcRenderer.invoke(CH_IPC.mcodexDiagPerf),
    trace: (limit?: number) => ipcRenderer.invoke(CH_IPC.mcodexDiagTrace, { limit }),
    mark: (note?: string) => ipcRenderer.invoke(CH_IPC.mcodexDiagMark, { note }),
    export: () => ipcRenderer.invoke(CH_IPC.mcodexDiagExport),
    openDir: () => ipcRenderer.invoke(CH_IPC.mcodexDiagOpenDir),
  },
  local: {
    capabilities: () => ipcRenderer.invoke(CH_LOCAL.capabilities),
    exportProgress: () => ipcRenderer.invoke(CH_LOCAL.exportProgress),
    exportCancel: () => ipcRenderer.invoke(CH_LOCAL.exportCancel),
    notify: (title: string, body?: string) => ipcRenderer.invoke(CH_LOCAL.notify, { title, body }),
    storage: () => ipcRenderer.invoke(CH_LOCAL.storage),
    clearCache: () => ipcRenderer.invoke(CH_LOCAL.clearCache),
    clearLogs: () => ipcRenderer.invoke(CH_LOCAL.clearLogs),
    clearTemp: () => ipcRenderer.invoke(CH_LOCAL.clearTemp),
    cacheGet: (key: string) => ipcRenderer.invoke(CH_LOCAL.cacheGet, { key }),
    cacheSet: (key: string, value: unknown) => ipcRenderer.invoke(CH_LOCAL.cacheSet, { key, value }),
    cacheClear: () => ipcRenderer.invoke(CH_LOCAL.cacheClear),
  },
  dataRoot: {
    info: () => ipcRenderer.invoke(CH_IPC.mcodexDataInfo),
    drives: () => ipcRenderer.invoke(CH_IPC.mcodexDataDrives),
    pick: () => ipcRenderer.invoke(CH_IPC.mcodexDataPick),
    apply: (dir: string, migrate?: boolean) => ipcRenderer.invoke(CH_IPC.mcodexDataApply, { dir, migrate }),
    reset: (migrate?: boolean) => ipcRenderer.invoke(CH_IPC.mcodexDataReset, { migrate }),
    restart: () => ipcRenderer.invoke(CH_IPC.mcodexDataRestart),
    onProgress: (cb: (progress: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_IPC.mcodexDataProgress, fn as never);
      return () => ipcRenderer.removeListener(CH_IPC.mcodexDataProgress, fn as never);
    },
  },
  produce: {
    start: (payload: { projectId: string; script?: string; instruction?: string; size?: string; fps?: number; maxRetries?: number }) =>
      ipcRenderer.invoke(CH_IPC.mcodexProduceStart, payload),
    status: () => ipcRenderer.invoke(CH_IPC.mcodexProduceStatus),
    cancel: () => ipcRenderer.invoke(CH_IPC.mcodexProduceCancel),
    check: (projectId: string) => ipcRenderer.invoke(CH_IPC.mcodexProduceCheck, { projectId }),
    onProgress: (cb: (progress: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_IPC.mcodexProduceProgress, fn as never);
      return () => ipcRenderer.removeListener(CH_IPC.mcodexProduceProgress, fn as never);
    },
  },
  assistant: {
    list: (query?: string) => ipcRenderer.invoke(CH_ASSISTANT.list, { query }),
    get: (id: string) => ipcRenderer.invoke(CH_ASSISTANT.get, { id }),
    create: (payload: { projectId?: string; title?: string } = {}) => ipcRenderer.invoke(CH_ASSISTANT.create, payload),
    rename: (id: string, title: string) => ipcRenderer.invoke(CH_ASSISTANT.rename, { id, title }),
    remove: (id: string) => ipcRenderer.invoke(CH_ASSISTANT.remove, { id }),
    send: (payload: {
      sessionId: string;
      projectId?: string;
      text: string;
      attachments?: AssistantAttachment[];
      model?: string;
      thinking?: AssistantSettings['thinking'];
      permission?: AssistantSettings['permission'];
    }) => ipcRenderer.invoke(CH_ASSISTANT.send, payload),
    cancel: (sessionId: string) => ipcRenderer.invoke(CH_ASSISTANT.cancel, { sessionId }),
    settingsGet: () => ipcRenderer.invoke(CH_ASSISTANT.settingsGet),
    settingsSave: (patch: Partial<AssistantSettings>) => ipcRenderer.invoke(CH_ASSISTANT.settingsSave, patch),
    models: () => ipcRenderer.invoke(CH_ASSISTANT.models),
    plugins: () => ipcRenderer.invoke(CH_ASSISTANT.plugins),
    pick: (payload: { sessionId: string; kind: 'file' | 'folder' | 'asset'; paths?: string[] }) =>
      ipcRenderer.invoke(CH_ASSISTANT.pick, payload),
    float: (sessionId: string) => ipcRenderer.invoke(CH_ASSISTANT.float, { sessionId }),
    browser: (payload: { visible: boolean; url?: string }) => ipcRenderer.invoke(CH_ASSISTANT.browser, payload),
    answer: (id: string, value: string) => ipcRenderer.invoke(CH_ASSISTANT.answer, { id, value }),
    planRead: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke(CH_ASSISTANT.planRead, { sessionId, messageId }),
    agentRead: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke(CH_ASSISTANT.agentRead, { sessionId, messageId }),
    exportSession: (id: string) => ipcRenderer.invoke(CH_ASSISTANT.exportSession, { id }),
    importSession: () => ipcRenderer.invoke(CH_ASSISTANT.importSession),
    onRun: (cb: (payload: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_EVENT.assistantRun, fn as never);
      return () => ipcRenderer.removeListener(CH_EVENT.assistantRun, fn as never);
    },
    onChanged: (cb: (payload: unknown) => void) => {
      const fn = (_event: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(CH_EVENT.assistantChanged, fn as never);
      return () => ipcRenderer.removeListener(CH_EVENT.assistantChanged, fn as never);
    },
    onAsk: (cb: (payload: { id: string; question: string }) => void) => {
      const fn = (_event: unknown, payload: { id: string; question: string }) => cb(payload);
      ipcRenderer.on(CH_EVENT.assistantAsk, fn as never);
      return () => ipcRenderer.removeListener(CH_EVENT.assistantAsk, fn as never);
    },
    onFloatSession: (cb: (payload: { sessionId: string }) => void) => {
      const fn = (_event: unknown, payload: { sessionId: string }) => cb(payload);
      ipcRenderer.on(CH_EVENT.assistantFloatSession, fn as never);
      return () => ipcRenderer.removeListener(CH_EVENT.assistantFloatSession, fn as never);
    },
  },
  learn: {
    candidates: () => ipcRenderer.invoke(CH_IPC.mcodexLearnCandidates),
    adopt: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexLearnAdopt, { id }),
    dismiss: (id: string) => ipcRenderer.invoke(CH_IPC.mcodexLearnDismiss, { id }),
    stats: () => ipcRenderer.invoke(CH_IPC.mcodexLearnStats),
  },
  // 无边框浮窗的自绘标题栏用：最小化当前窗口
  selfMinimize: () => ipcRenderer.send('window:self-minimize'),
  // 主窗口的自绘玻璃标题栏：最小化复用 selfMinimize 同一条通道，其余走独立通道
  appWindow: {
    minimize: () => ipcRenderer.send('window:self-minimize'),
    close: () => ipcRenderer.send('window:close'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
    onMaximizedChange: (cb: (maximized: boolean) => void) => {
      const fn = (_event: unknown, maximized: boolean) => cb(maximized);
      ipcRenderer.on('window:maximized-changed', fn as never);
      return () => ipcRenderer.removeListener('window:maximized-changed', fn as never);
    },
  },
  // 桌面精灵窗口专用：拖拽、右键菜单、尺寸同步
  pet: {
    dragStart: () => ipcRenderer.send('pet:drag-start'),
    dragEnd: () => ipcRenderer.send('pet:drag-end'),
    menu: () => ipcRenderer.send('pet:menu'),
    openMain: () => ipcRenderer.send('pet:open'),
    hide: () => ipcRenderer.send('pet:hide'),
    resize: (size: number) => ipcRenderer.send('pet:resize', size),
    state: () => ipcRenderer.invoke('pet:state'),
    config: () => ipcRenderer.invoke('pet:config'),
    click: (kind: 'single' | 'double') => ipcRenderer.send('pet:click', kind),
    resetPosition: () => ipcRenderer.send('pet:reset-position'),
    onConfig: (cb: (config: unknown) => void) => {
      const fn = (_event: unknown, config: unknown) => cb(config);
      ipcRenderer.on('pet:config', fn as never);
      return () => ipcRenderer.removeListener('pet:config', fn as never);
    },
    onSay: (cb: (text: string) => void) => {
      const fn = (_event: unknown, text: string) => cb(text);
      ipcRenderer.on('pet:say', fn as never);
      return () => ipcRenderer.removeListener('pet:say', fn as never);
    },
    onSize: (cb: (size: number) => void) => {
      const fn = (_event: unknown, size: number) => cb(size);
      ipcRenderer.on('pet:size', fn as never);
      return () => ipcRenderer.removeListener('pet:size', fn as never);
    },
    onAction: (cb: (name: string) => void) => {
      const fn = (_event: unknown, name: string) => cb(name);
      ipcRenderer.on('pet:action', fn as never);
      return () => ipcRenderer.removeListener('pet:action', fn as never);
    },
    onPause: (cb: () => void) => {
      const fn = () => cb();
      ipcRenderer.on('pet:pause', fn as never);
      return () => ipcRenderer.removeListener('pet:pause', fn as never);
    },
    onResume: (cb: () => void) => {
      const fn = () => cb();
      ipcRenderer.on('pet:resume', fn as never);
      return () => ipcRenderer.removeListener('pet:resume', fn as never);
    },
  },
});
