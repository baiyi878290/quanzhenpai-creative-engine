import { contextBridge, ipcRenderer } from 'electron';

/** 渲染层唯一入口：只暴露白名单方法，不给 ipcRenderer 本体 */
const api = {
  appInfo: () => ipcRenderer.invoke('qz:app:info'),

  settingsGet: () => ipcRenderer.invoke('qz:settings:get'),
  settingsSave: (patch: Record<string, unknown>) => ipcRenderer.invoke('qz:settings:save', patch),
  settingsTest: () => ipcRenderer.invoke('qz:settings:test'),

  workspaceChoose: () => ipcRenderer.invoke('qz:workspace:choose'),
  workspaceOpen: (path: string) => ipcRenderer.invoke('qz:workspace:open', { path }),
  workspaceTree: (rel: string) => ipcRenderer.invoke('qz:workspace:tree', { rel }),
  onWorkspaceChanged: (cb: (payload: Record<string, unknown>) => void) => {
    const listener = (_event: unknown, payload: Record<string, unknown>) => cb(payload);
    ipcRenderer.on('qz:workspace:changed', listener);
    return () => ipcRenderer.removeListener('qz:workspace:changed', listener);
  },
  onWorkspaceTouched: (cb: (payload: Record<string, unknown>) => void) => {
    const listener = (_event: unknown, payload: Record<string, unknown>) => cb(payload);
    ipcRenderer.on('qz:workspace:touched', listener);
    return () => ipcRenderer.removeListener('qz:workspace:touched', listener);
  },
  notifyState: () => ipcRenderer.invoke('qz:notify:state'),
  workspaceRead: (rel: string) => ipcRenderer.invoke('qz:workspace:file:read', { rel }),

  sessionList: () => ipcRenderer.invoke('qz:session:list'),
  sessionCreate: (input?: Record<string, unknown>) => ipcRenderer.invoke('qz:session:create', input ?? {}),
  sessionGet: (id: string) => ipcRenderer.invoke('qz:session:get', { id }),
  sessionRename: (id: string, title: string) => ipcRenderer.invoke('qz:session:rename', { id, title }),
  sessionRemove: (id: string) => ipcRenderer.invoke('qz:session:remove', { id }),

  chatSend: (sessionId: string, text: string, orchestrated?: boolean) =>
    ipcRenderer.invoke('qz:chat:send', { sessionId, text, orchestrated }),
  chatCancel: (runId: string) => ipcRenderer.invoke('qz:chat:cancel', { runId }),

  patchList: () => ipcRenderer.invoke('qz:patch:list'),
  patchAccept: (ids: string[]) => ipcRenderer.invoke('qz:patch:accept', { ids }),
  patchReject: (ids: string[]) => ipcRenderer.invoke('qz:patch:reject', { ids }),

  // 一键验证：跑项目测试命令；失败时返回原文与回灌提示词
  verifyRun: (input?: Record<string, unknown>) => ipcRenderer.invoke('qz:verify:run', input ?? {}),

  // P2：符号索引与行内补全
  symbolsSearch: (query: string, limit?: number) => ipcRenderer.invoke('qz:symbols:search', { query, limit }),
  completeRequest: (rel: string, prefix: string, suffix: string) =>
    ipcRenderer.invoke('qz:complete:request', { rel, prefix, suffix }),
  fileStage: (rel: string, content: string) => ipcRenderer.invoke('qz:file:stage', { rel, content }),

  pluginsList: () => ipcRenderer.invoke('qz:plugins:list'),
  pluginsToggle: (id: string, enabled: boolean) => ipcRenderer.invoke('qz:plugins:toggle', { id, enabled }),
  pluginsOpenDir: () => ipcRenderer.invoke('qz:plugins:openDir'),
  pluginsInstall: (dir: string, overwrite?: boolean) => ipcRenderer.invoke('qz:plugins:install', { dir, overwrite }),
  pluginsPickInstall: () => ipcRenderer.invoke('qz:plugins:pickInstall'),
  onPluginsChanged: (cb: (payload: Record<string, unknown>) => void) => {
    const listener = (_event: unknown, payload: Record<string, unknown>) => cb(payload);
    ipcRenderer.on('qz:plugins:changed', listener);
    return () => ipcRenderer.removeListener('qz:plugins:changed', listener);
  },

  // P4：市场
  marketIndex: (url: string) => ipcRenderer.invoke('qz:market:index', { url }),
  marketTrusted: () => ipcRenderer.invoke('qz:market:trusted'),
  marketTrust: (publicKey: string, label?: string) => ipcRenderer.invoke('qz:market:trust', { publicKey, label }),
  marketUntrust: (fingerprint: string) => ipcRenderer.invoke('qz:market:untrust', { fingerprint }),
  marketInstall: (url: string, id: string) => ipcRenderer.invoke('qz:market:install', { url, id }),

  // MCP
  mcpServers: () => ipcRenderer.invoke('qz:mcp:servers'),
  mcpReload: () => ipcRenderer.invoke('qz:mcp:reload'),
  mcpOpenConfig: () => ipcRenderer.invoke('qz:mcp:openConfig'),

  // 团队工作台
  teamOpen: () => ipcRenderer.invoke('qz:team:open'),
  teamState: () => ipcRenderer.invoke('qz:team:state'),
  teamSave: (patch: Record<string, unknown>) => ipcRenderer.invoke('qz:team:save', patch),
  teamChat: (text: string) => ipcRenderer.invoke('qz:team:chat', { text }),
  teamCancel: (runId: string) => ipcRenderer.invoke('qz:team:cancel', { runId }),
  teamPickRepo: () => ipcRenderer.invoke('qz:team:pickRepo'),
  teamAddMember: (name: string) => ipcRenderer.invoke('qz:team:addMember', { name }),
  teamRemoveMember: (id: string) => ipcRenderer.invoke('qz:team:removeMember', { id }),
  teamAddTask: (title: string) => ipcRenderer.invoke('qz:team:addTask', { title }),
  teamAddArtifact: (name: string, kind?: string) => ipcRenderer.invoke('qz:team:addArtifact', { name, kind }),
  onTeamEvent: (handler: (event: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => handler(payload);
    ipcRenderer.on('qz:team:event', listener);
    return () => ipcRenderer.removeListener('qz:team:event', listener);
  },

  // 自绘窗口控制
  winMinimize: () => ipcRenderer.invoke('qz:win:minimize'),
  winMaximize: () => ipcRenderer.invoke('qz:win:maximize'),
  winClose: () => ipcRenderer.invoke('qz:win:close'),

  /** 订阅本轮事件，返回取消订阅函数 */
  onRunEvent: (handler: (event: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => handler(payload);
    ipcRenderer.on('qz:run:event', listener);
    return () => ipcRenderer.removeListener('qz:run:event', listener);
  },
};

contextBridge.exposeInMainWorld('quanzai', api);

export type QuanzaiApi = typeof api;
