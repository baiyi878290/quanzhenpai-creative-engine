/**
 * IPC 通道常量表
 *
 * 命名规范：mcodex:<域>:<动作>
 * 新增通道一律先在这里登记，禁止在 main / preload 里直接写裸字符串，
 * 否则拼写错误只能在运行时暴露。
 */

/** 主进程 → 渲染层的推送通道 */
export const CH_EVENT = {
  mcpChanged: 'mcodex:mcp:changed',
  filesChanged: 'mcodex:files:changed',
  downloadChanged: 'mcodex:download:changed',
  dataProgress: 'mcodex:data:progress',
  produceProgress: 'mcodex:produce:progress',
  assistantRun: 'mcodex:event:assistant:run',
  assistantChanged: 'mcodex:event:assistant:changed',
  assistantAsk: 'mcodex:event:assistant:ask',
  assistantFloatSession: 'mcodex:assistant:float-session',
} as const;

/** 一键制片：协同作业 / 进度 / 取消 / 仅质检 */
export const CH_PRODUCE = {
  start: 'mcodex:produce:start',
  status: 'mcodex:produce:status',
  cancel: 'mcodex:produce:cancel',
  check: 'mcodex:produce:check',
} as const;

/** 学习进化：技能候选 / 采纳 / 忽略 / 学习统计 */
export const CH_LEARN = {
  candidates: 'mcodex:learn:candidates',
  adopt: 'mcodex:learn:adopt',
  dismiss: 'mcodex:learn:dismiss',
  stats: 'mcodex:learn:stats',
} as const;

/** 数据根目录：查看 / 扫描盘符 / 选择 / 迁移 / 恢复默认 / 重启 */
export const CH_DATA = {
  info: 'mcodex:data:info',
  drives: 'mcodex:data:drives',
  pick: 'mcodex:data:pick',
  apply: 'mcodex:data:apply',
  reset: 'mcodex:data:reset',
  restart: 'mcodex:data:restart',
} as const;

/** 目录授权 */
export const CH_FILES = {
  policy: 'mcodex:files:policy',
  grant: 'mcodex:files:grant',
  revoke: 'mcodex:files:revoke',
  revokeAll: 'mcodex:files:revoke-all',
  mode: 'mcodex:files:mode',
  resolve: 'mcodex:files:resolve',
  pick: 'mcodex:files:pick',
} as const;

/** 录屏与设备权限 */
export const CH_CAPTURE = {
  permissions: 'mcodex:capture:permissions',
  request: 'mcodex:capture:request',
  sources: 'mcodex:capture:sources',
  begin: 'mcodex:capture:begin',
  chunk: 'mcodex:capture:chunk',
  finish: 'mcodex:capture:finish',
  cancel: 'mcodex:capture:cancel',
} as const;

/** 下载队列 */
export const CH_DOWNLOAD = {
  list: 'mcodex:download:list',
  enqueue: 'mcodex:download:enqueue',
  pause: 'mcodex:download:pause',
  resume: 'mcodex:download:resume',
  cancel: 'mcodex:download:cancel',
  reveal: 'mcodex:download:reveal',
  openDir: 'mcodex:download:open-dir',
} as const;

/** 本地诊断 */
export const CH_DIAG = {
  perf: 'mcodex:diag:perf',
  trace: 'mcodex:diag:trace',
  mark: 'mcodex:diag:mark',
  export: 'mcodex:diag:export',
  openDir: 'mcodex:diag:open-dir',
} as const;

/** 单机能力与运行环境（studio-local 对应面） */
export const CH_LOCAL = {
  capabilities: 'mcodex:local:capabilities',
  exportProgress: 'mcodex:local:export-progress',
  exportCancel: 'mcodex:local:export-cancel',
  notify: 'mcodex:local:notify',
  storage: 'mcodex:local:storage',
  clearCache: 'mcodex:local:clear-cache',
  clearLogs: 'mcodex:local:clear-logs',
  clearTemp: 'mcodex:local:clear-temp',
  cacheGet: 'mcodex:local:cache-get',
  cacheSet: 'mcodex:local:cache-set',
  cacheClear: 'mcodex:local:cache-clear',
} as const;

/** 本地媒体处理（FFmpeg）：画面裁切 / 片段截图 / 音频变速 / 音频切分 / 智能切分 / 镜头切分 / 波形 */
export const CH_MEDIA = {
  crop: 'mcodex:media:crop',
  frame: 'mcodex:media:frame',
  audioSpeed: 'mcodex:media:audio-speed',
  audioTrim: 'mcodex:media:audio-trim',
  audioSplit: 'mcodex:media:audio-split',
  shots: 'mcodex:media:shots',
  audioDetect: 'mcodex:media:audio-detect',
  audioSplitAt: 'mcodex:media:audio-split-at',
  waveform: 'mcodex:media:waveform',
  upscale: 'mcodex:media:upscale',
  chroma: 'mcodex:media:chroma',
  card: 'mcodex:media:card',
  speechCuts: 'mcodex:media:speech-cuts',
  /** 缩略图缓存：单张 / 批量（主进程算一次落盘，渲染层只读小图） */
  thumb: 'mcodex:media:thumb',
  thumbs: 'mcodex:media:thumbs',
  thumbStats: 'mcodex:media:thumb-stats',
  /** VAD 引擎自检：为什么切点用了/没用 silero，供诊断与支持排查 */
  vadStatus: 'mcodex:media:vad-status',
} as const;

/** 音视频处理套件（mediaKit）：探测 / 抽帧 / 拼接 / 烧字幕 / 生成 SRT / 响度归一 / ProRes 导出
 *  与 CH_MEDIA 分开是因为这一组按「能力 id + 兜底链」调度（op 字段区分），不是固定算子表 */
export const CH_MEDIA_KIT = {
  run: 'mcodex:media-kit:run',
} as const;

/** 视觉识别：图片读图 / 视频抽帧理解（走 OpenAI 兼容的 image_url 协议，可指向云端或本地 Ollama） */
export const CH_VISION = {
  analyze: 'mcodex:vision:analyze',
} as const;

/** 常驻 MCP 会话 */
export const CH_MCP = {
  list: 'mcodex:mcp:list',
  upsert: 'mcodex:mcp:upsert',
  remove: 'mcodex:mcp:remove',
  toggle: 'mcodex:mcp:toggle',
  token: 'mcodex:mcp:token',
  restart: 'mcodex:mcp:restart',
  tools: 'mcodex:mcp:tools',
  call: 'mcodex:mcp:call',
  catalog: 'mcodex:mcp:catalog',
  openDir: 'mcodex:mcp:open-dir',
  /** 一次性连通性诊断：不落配置，返回握手结果与 stderr 尾部 */
  test: 'mcodex:mcp:test',
  /** 导入小云雀 MCP 便携包：解压到数据目录并写入配置 */
  importBundle: 'mcodex:mcp:import-bundle',
} as const;

/** 小云雀 CLI：状态校验 / 安装 / 执行 */
export const CH_CLI = {
  status: 'mcodex:cli:status',
  install: 'mcodex:cli:install',
  run: 'mcodex:cli:run',
  /** 安装与执行过程中的日志/输出推送 */
  changed: 'mcodex:cli:changed',
} as const;

/** 原生桌面能力：状态 / 自检 / 总开关 */
export const CH_DESKTOP = {
  capabilities: 'mcodex:desktop:capabilities',
  selfTest: 'mcodex:desktop:self-test',
  setEnabled: 'mcodex:desktop:set-enabled',
} as const;

/** 3D-BOX 双向请求通道：主进程发 op → 渲染层 QFrame3D 执行 → 回传结果 */
export const CH_BOX3D = {
  request: 'mcodex:box3d:request',
  reply: 'mcodex:box3d:reply',
  models: 'mcodex:box3d:models',
  readModel: 'mcodex:box3d:read-model',
  gen3d: 'mcodex:box3d:gen3d',
  saveModel: 'mcodex:box3d:save-model',
  /** 3D-BOX 集合管理（list / create / rename / remove / set），主进程本地处理 */
  box: 'mcodex:box3d:box',
} as const;

/** 参照画布对等 AI 助手：会话、运行、模型、插件和窗口 */
export const CH_ASSISTANT = {
  list: 'mcodex:assistant:list',
  get: 'mcodex:assistant:get',
  create: 'mcodex:assistant:create',
  rename: 'mcodex:assistant:rename',
  remove: 'mcodex:assistant:remove',
  send: 'mcodex:assistant:send',
  cancel: 'mcodex:assistant:cancel',
  settingsGet: 'mcodex:assistant:settings-get',
  settingsSave: 'mcodex:assistant:settings-save',
  models: 'mcodex:assistant:models',
  plugins: 'mcodex:assistant:plugins',
  pick: 'mcodex:assistant:pick',
  float: 'mcodex:assistant:float',
  browser: 'mcodex:assistant:browser',
  answer: 'mcodex:assistant:answer',
  planRead: 'mcodex:assistant:plan-read',
  agentRead: 'mcodex:assistant:agent-read',
  exportSession: 'mcodex:assistant:export-session',
  importSession: 'mcodex:assistant:import-session',
} as const;

export const CH_IPC = {
  agentAsk: 'agent:ask',
  agentLog: 'agent:log',
  aiJson: 'ai:json',
  appActions: 'app:actions',
  appLog: 'app:log',
  appRun: 'app:run',
  appUndo: 'app:undo',
  asrRun: 'asr:run',
  /** 3D 舞台首页：麦克风录音（webm base64）临时落盘后走本地 faster-whisper 转写 */
  stageAsr: 'stage:asr',
  assetsDelete: 'assets:delete',
  assetsDupes: 'assets:dupes',
  assetsList: 'assets:list',
  assetsReveal: 'assets:reveal',
  audioLog: 'audio:log',
  canvasAddPaths: 'canvas:addPaths',
  canvasExport: 'canvas:export',
  canvasExportLayers: 'canvas:exportLayers',
  canvasGenerate: 'canvas:generate',
  canvasImport: 'canvas:import',
  canvasLoad: 'canvas:load',
  canvasSave: 'canvas:save',
  canvasSaveDataUrl: 'canvas:saveDataUrl',
  canvasSnapshot: 'canvas:snapshot',
  canvasSnapshotDelete: 'canvas:snapshot:delete',
  canvasSnapshotList: 'canvas:snapshot:list',
  canvasSnapshotRestore: 'canvas:snapshot:restore',
  canvasSnapshotSave: 'canvas:snapshot:save',
  clipboardWrite: 'clipboard:write',
  comfyLog: 'comfy:log',
  comfyPickWorkflow: 'comfy:pickWorkflow',
  comfyRun: 'comfy:run',
  comfyStart: 'comfy:start',
  comfyStatus: 'comfy:status',
  comfyStop: 'comfy:stop',
  draftJianying: 'draft:jianying',
  exportLog: 'export:log',
  hermesDispatch: 'hermes:dispatch',
  hermesIntents: 'hermes:intents',
  hermesLog: 'hermes:log',
  imageDataUrl: 'image:dataUrl',
  imageDescribe: 'image:describe',
  imageEdit: 'image:edit',
  imageRetouch: 'image:retouch',
  imageOps: 'image:ops',
  imageProcess: 'image:process',
  integrationLog: 'integration:log',
  integrationsList: 'integrations:list',
  integrationsRun: 'integrations:run',
  integrationsSave: 'integrations:save',
  lipBuild: 'lip:build',
  mcodexCaptureBegin: 'mcodex:capture:begin',
  mcodexCaptureCancel: 'mcodex:capture:cancel',
  mcodexCaptureChunk: 'mcodex:capture:chunk',
  mcodexCaptureFinish: 'mcodex:capture:finish',
  mcodexCapturePermissions: 'mcodex:capture:permissions',
  mcodexCaptureRequest: 'mcodex:capture:request',
  mcodexCaptureSources: 'mcodex:capture:sources',
  mcodexDataApply: 'mcodex:data:apply',
  mcodexDataDrives: 'mcodex:data:drives',
  mcodexDataInfo: 'mcodex:data:info',
  mcodexDataPick: 'mcodex:data:pick',
  mcodexDataProgress: 'mcodex:data:progress',
  mcodexDataReset: 'mcodex:data:reset',
  mcodexDataRestart: 'mcodex:data:restart',
  mcodexDiagExport: 'mcodex:diag:export',
  mcodexDiagMark: 'mcodex:diag:mark',
  mcodexDiagOpenDir: 'mcodex:diag:open-dir',
  mcodexDiagPerf: 'mcodex:diag:perf',
  mcodexDiagTrace: 'mcodex:diag:trace',
  mcodexDownloadCancel: 'mcodex:download:cancel',
  mcodexDownloadChanged: 'mcodex:download:changed',
  mcodexDownloadEnqueue: 'mcodex:download:enqueue',
  mcodexDownloadList: 'mcodex:download:list',
  mcodexDownloadOpenDir: 'mcodex:download:open-dir',
  mcodexDownloadPause: 'mcodex:download:pause',
  mcodexDownloadResume: 'mcodex:download:resume',
  mcodexDownloadReveal: 'mcodex:download:reveal',
  mcodexFilesChanged: 'mcodex:files:changed',
  mcodexFilesGrant: 'mcodex:files:grant',
  mcodexFilesMode: 'mcodex:files:mode',
  mcodexFilesPick: 'mcodex:files:pick',
  mcodexFilesPolicy: 'mcodex:files:policy',
  mcodexFilesResolve: 'mcodex:files:resolve',
  mcodexFilesRevoke: 'mcodex:files:revoke',
  mcodexFilesRevokeAll: 'mcodex:files:revoke-all',
  mcodexLearnAdopt: 'mcodex:learn:adopt',
  mcodexLearnCandidates: 'mcodex:learn:candidates',
  mcodexLearnDismiss: 'mcodex:learn:dismiss',
  mcodexLearnStats: 'mcodex:learn:stats',
  mcodexMcpCall: 'mcodex:mcp:call',
  mcodexMcpCatalog: 'mcodex:mcp:catalog',
  mcodexMcpChanged: 'mcodex:mcp:changed',
  mcodexMcpTest: 'mcodex:mcp:test',
  mcodexMcpImportBundle: 'mcodex:mcp:import-bundle',
  mcodexCliStatus: 'mcodex:cli:status',
  mcodexCliInstall: 'mcodex:cli:install',
  mcodexCliRun: 'mcodex:cli:run',
  mcodexCliChanged: 'mcodex:cli:changed',
  mcodexMcpList: 'mcodex:mcp:list',
  mcodexMcpOpenDir: 'mcodex:mcp:open-dir',
  mcodexMcpRemove: 'mcodex:mcp:remove',
  mcodexMcpRestart: 'mcodex:mcp:restart',
  mcodexMcpToggle: 'mcodex:mcp:toggle',
  mcodexMcpToken: 'mcodex:mcp:token',
  mcodexMcpTools: 'mcodex:mcp:tools',
  mcodexMcpUpsert: 'mcodex:mcp:upsert',
  mcodexProduceCancel: 'mcodex:produce:cancel',
  mcodexProduceCheck: 'mcodex:produce:check',
  mcodexProduceProgress: 'mcodex:produce:progress',
  mcodexProduceStart: 'mcodex:produce:start',
  mcodexProduceStatus: 'mcodex:produce:status',
  mediaPick: 'media:pick',
  mediaPickMask: 'media:pickMask',
  mediaSaveAs: 'media:saveAs',
  memoryAdd: 'memory:add',
  memoryClear: 'memory:clear',
  memoryDelete: 'memory:delete',
  openExternal: 'open:external',
  presetsThumbnailsDir: 'presets:thumbnails:dir',
  presetsThumbnailsGenerate: 'presets:thumbnails:generate',
  projectImportLibraryImage: 'project:importLibraryImage',
  projectImportScript: 'project:importScript',
  projectReadText: 'project:readText',
  projectWriteText: 'project:writeText',
  proxyEnsure: 'proxy:ensure',
  settingsApiList: 'settings:api:list',
  settingsApiReset: 'settings:api:reset',
  settingsApiSave: 'settings:api:save',
  settingsApiTest: 'settings:api:test',
  /** 多模型档案：列表 / 保存 / 删除 / 设为当前 / 单条连通测试 */
  apiProfilesList: 'settings:api:profiles:list',
  apiProfilesSave: 'settings:api:profiles:save',
  apiProfilesRemove: 'settings:api:profiles:remove',
  apiProfilesActive: 'settings:api:profiles:active',
  apiProfilesTest: 'settings:api:profiles:test',
  /** 接口调用记录（只读元数据） */
  apiCallLogList: 'settings:api:calls:list',
  apiCallLogClear: 'settings:api:calls:clear',
  settingsWebSearch: 'settings:websearch',
  settingsDesktopPolicy: 'settings:desktop-policy',
  settingsClearProxies: 'settings:clearProxies',
  settingsProviders: 'settings:providers',
  settingsStats: 'settings:stats',
  settingsStorage: 'settings:storage',
  settingsTest: 'settings:test',
  settingsUpdates: 'settings:updates',
  perfMark: 'perf:mark',
  prefsLoad: 'prefs:load',
  prefsSave: 'prefs:save',
  packsList: 'packs:list',
  packsInstall: 'packs:install',
  recipesList: 'recipes:list',
  recipesExport: 'recipes:export',
  recipesImport: 'recipes:import',
  exportsList: 'exports:list',
  exportsRetry: 'exports:retry',
  exportsSkip: 'exports:skip',
  shareExport: 'share:export',
  shareImport: 'share:import',
  shareInspect: 'share:inspect',
  progressUpdate: 'progress:update',
  progressList: 'progress:list',
  progressCancel: 'progress:cancel',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  packInstall: 'pack:install',
  toolsDetect: 'tools:detect',
  skillsLibDelete: 'skills:lib:delete',
  skillsLibImport: 'skills:lib:import',
  skillsLibList: 'skills:lib:list',
  skillsLibOpen: 'skills:lib:open',
  skillsLibRead: 'skills:lib:read',
  skillsLibSave: 'skills:lib:save',
  skillsLibToggle: 'skills:lib:toggle',
  skillsList: 'skills:list',
  skillsLog: 'skills:log',
  skillsRun: 'skills:run',
  studioAnswer: 'studio:answer',
  studioAsk: 'studio:ask',
  studioInfo: 'studio:info',
  studioLog: 'studio:log',
  studioOpen: 'studio:open',
  studioPackApply: 'studio:pack:apply',
  studioPresetBind: 'studio:preset:bind',
  studioPresets: 'studio:presets',
  studioProjectCreate: 'studio:project:create',
  studioProjectDelete: 'studio:project:delete',
  studioProjectDuplicate: 'studio:project:duplicate',
  studioProjectExport: 'studio:project:export',
  studioProjectGet: 'studio:project:get',
  studioProjectImport: 'studio:project:import',
  studioProjectUpdate: 'studio:project:update',
  studioProjects: 'studio:projects',
  studioRoles: 'studio:roles',
  studioRun: 'studio:run',
  studioSettingsSave: 'studio:settings:save',
  ttsSpeak: 'tts:speak',
  /** 云端音乐 / 音效生成（音乐槽位），产物落盘后交回画布与音频页 */
  audioGenerate: 'audio:generate',
  ttsVoices: 'tts:voices',
  ttsVoicesRefresh: 'tts:voices:refresh',
  videoAi: 'video:ai',
  videoCancel: 'video:cancel',
  videoGenerate: 'video:generate',
  videoOps: 'video:ops',
  videoProgress: 'video:progress',
} as const;
