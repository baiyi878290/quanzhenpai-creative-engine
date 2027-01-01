import { contextBridge, ipcRenderer } from 'electron';

/** 渲染层唯一入口：只暴露白名单方法，不给 ipcRenderer 本体 */
const api = {
  appInfo: () => ipcRenderer.invoke('qz:app:info'),

  settingsGet: () => ipcRenderer.invoke('qz:settings:get'),
  settingsSave: (patch: Record<string, unknown>) => ipcRenderer.invoke('qz:settings:save', patch),
  settingsTest: () => ipcRenderer.invoke('qz:settings:test'),

  workspaceChoose: () => ipcRenderer.invoke('qz:workspace:choose'),
  workspaceTree: (rel: string) => ipcRenderer.invoke('qz:workspace:tree', { rel }),
  workspaceRead: (rel: string) => ipcRenderer.invoke('qz:workspace:file:read', { rel }),

  sessionList: () => ipcRenderer.invoke('qz:session:list'),
  sessionCreate: (input?: Record<string, unknown>) => ipcRenderer.invoke('qz:session:create', input ?? {}),
  sessionGet: (id: string) => ipcRenderer.invoke('qz:session:get', { id }),
  sessionRename: (id: string, title: string) => ipcRenderer.invoke('qz:session:rename', { id, title }),
  sessionRemove: (id: string) => ipcRenderer.invoke('qz:session:remove', { id }),

  chatSend: (sessionId: string, text: string) => ipcRenderer.invoke('qz:chat:send', { sessionId, text }),
  chatCancel: (runId: string) => ipcRenderer.invoke('qz:chat:cancel', { runId }),

  patchList: () => ipcRenderer.invoke('qz:patch:list'),
  patchAccept: (ids: string[]) => ipcRenderer.invoke('qz:patch:accept', { ids }),
  patchReject: (ids: string[]) => ipcRenderer.invoke('qz:patch:reject', { ids }),

  pluginsList: () => ipcRenderer.invoke('qz:plugins:list'),
  pluginsToggle: (id: string, enabled: boolean) => ipcRenderer.invoke('qz:plugins:toggle', { id, enabled }),
  pluginsOpenDir: () => ipcRenderer.invoke('qz:plugins:openDir'),

  /** 订阅本轮事件，返回取消订阅函数 */
  onRunEvent: (handler: (event: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => handler(payload);
    ipcRenderer.on('qz:run:event', listener);
    return () => ipcRenderer.removeListener('qz:run:event', listener);
  },
};

contextBridge.exposeInMainWorld('quanzai', api);

export type QuanzaiApi = typeof api;
