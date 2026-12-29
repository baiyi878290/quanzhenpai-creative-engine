import { BrowserWindow, dialog } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CH_ASSISTANT } from '../bridge/channels.js';
import { register, requireFields } from '../bridge/router.js';
import { readPlanDocument } from './plan.js';
import type { AssistantRuntime, AssistantSendRequest } from './runtime.js';
import type { AssistantStore } from './store.js';
import type { AssistantWindows } from './windows.js';
import type { AssistantAttachment, AssistantSettingsPatch, AssistantPermission } from './types.js';
import type { AssistantPluginStatus } from './plugins.js';

export interface AssistantIpcDeps {
  store: AssistantStore;
  runtime: AssistantRuntime;
  windows: AssistantWindows;
  projectsRoot: string;
  models: () => Promise<unknown>;
  plugins: () => AssistantPluginStatus[];
  applyPermission: (permission: AssistantPermission) => void;
  applySettings: (settings: ReturnType<AssistantStore['getSettings']>) => void;
  authorizeUpload: (dir: string) => void;
  onChanged: (payload: { sessionId?: string }) => void;
  answer: (id: string, value: string) => boolean;
}

const inside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
};

function copyAttachment(source: string, sessionDir: string, kind: AssistantAttachment['kind']): AssistantAttachment {
  const resolved = path.resolve(source);
  if (!fs.existsSync(resolved)) throw new Error(`附件不存在：${resolved}`);
  const stat = fs.statSync(resolved);
  if (kind === 'folder' && !stat.isDirectory()) throw new Error('所选附件不是文件夹');
  if (kind !== 'folder' && !stat.isFile()) throw new Error('所选附件不是文件');
  const id = crypto.randomUUID();
  const target = path.join(sessionDir, `${path.basename(resolved, path.extname(resolved))}-${id.slice(0, 8)}${path.extname(resolved)}`);
  fs.cpSync(resolved, target, { recursive: stat.isDirectory(), force: false, errorOnExist: true });
  return { id, kind: stat.isDirectory() ? 'folder' : kind, name: path.basename(resolved), path: target };
}

export function registerAssistantIpc(deps: AssistantIpcDeps): void {
  register(CH_ASSISTANT.list, (_event, payload: { query?: string }) => deps.store.list(payload?.query));
  register(CH_ASSISTANT.get, (_event, payload: { id?: string }) => {
    const { id } = requireFields(payload, ['id']);
    const session = deps.store.get(id);
    if (!session) throw new Error('会话不存在');
    return { ...session, contextPercent: deps.runtime.contextPercent(id), running: deps.runtime.status(id).running };
  });
  register(CH_ASSISTANT.create, (_event, payload: { projectId?: string; title?: string }) => {
    const session = deps.store.create(payload || {});
    deps.store.setActiveSession(session.id);
    deps.onChanged({ sessionId: session.id });
    return session;
  });
  register(CH_ASSISTANT.rename, (_event, payload: { id?: string; title?: string }) => {
    const { id, title } = requireFields(payload, ['id', 'title']);
    const session = deps.store.rename(id, title);
    if (!session) throw new Error('会话不存在');
    deps.onChanged({ sessionId: id });
    return session;
  });
  register(CH_ASSISTANT.remove, (_event, payload: { id?: string }) => {
    const { id } = requireFields(payload, ['id']);
    deps.runtime.cancel(id);
    const removed = deps.store.remove(id);
    deps.onChanged({ sessionId: id });
    return { ok: removed };
  });
  register(CH_ASSISTANT.send, (_event, payload: AssistantSendRequest) => {
    requireFields(payload, ['sessionId', 'text']);
    return deps.runtime.send(payload);
  });
  register(CH_ASSISTANT.cancel, (_event, payload: { sessionId?: string }) => {
    const { sessionId } = requireFields(payload, ['sessionId']);
    return deps.runtime.cancel(sessionId);
  });
  register(CH_ASSISTANT.settingsGet, () => {
    const settings = deps.store.getSettings();
    return {
      ...settings,
      contextPercent: settings.activeSessionId ? deps.runtime.contextPercent(settings.activeSessionId) : 0,
      windows: deps.windows.state(),
    };
  });
  register(CH_ASSISTANT.settingsSave, (_event, patch: AssistantSettingsPatch) => {
    const settings = deps.store.saveSettings(patch || {});
    if (patch.permission) deps.applyPermission(patch.permission);
    deps.applySettings(settings);
    return settings;
  });
  register(CH_ASSISTANT.models, () => deps.models());
  register(CH_ASSISTANT.plugins, () => deps.plugins());
  register(CH_ASSISTANT.pick, async (event, payload: { sessionId?: string; kind?: 'file' | 'folder' | 'asset'; paths?: string[] }) => {
    const { sessionId, kind } = requireFields(payload, ['sessionId', 'kind']);
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) throw new Error('找不到附件选择窗口');
    let sources: string[] = [];
    if (kind === 'asset') {
      sources = (payload.paths || []).map((item) => path.resolve(item));
      const projectRoot = path.resolve(deps.projectsRoot);
      if (!sources.length || sources.some((item) => !inside(projectRoot, item))) throw new Error('素材库附件必须位于项目目录内');
    } else {
      const result = await dialog.showOpenDialog(owner, {
        properties: kind === 'folder' ? ['openDirectory'] : ['openFile', 'multiSelections'],
      });
      if (result.canceled) return { ok: true, attachments: [] };
      sources = result.filePaths;
    }
    const target = deps.store.uploadDir(sessionId);
    deps.authorizeUpload(target);
    const attachments = sources.map((source) => copyAttachment(source, target, kind));
    return { ok: true, attachments };
  });
  register(CH_ASSISTANT.float, (event, payload: { sessionId?: string }) => {
    const { sessionId } = requireFields(payload, ['sessionId']);
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) throw new Error('找不到助手主窗口');
    return deps.windows.float(owner, sessionId);
  });
  register(CH_ASSISTANT.browser, async (event, payload: { visible: boolean; url?: string }) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) throw new Error('找不到浏览器宿主窗口');
    const state = await deps.windows.toggleBrowser(owner, Boolean(payload?.visible), payload?.url);
    deps.store.saveSettings({ browserVisible: state.visible });
    return state;
  });
  register(CH_ASSISTANT.answer, (_event, payload: { id?: string; value?: string }) => {
    const { id, value } = requireFields(payload, ['id', 'value']);
    return { ok: deps.answer(id, value) };
  });
  register(CH_ASSISTANT.planRead, (_event, payload: { sessionId?: string; messageId?: string }) => {
    const { sessionId, messageId } = requireFields(payload, ['sessionId', 'messageId']);
    const session = deps.store.get(sessionId);
    if (!session) throw new Error('会话不存在');
    const message = session.messages.find((item) => item.id === messageId);
    if (!message?.plan) throw new Error('该消息没有计划文档');
    if (!session.projectId) throw new Error('会话未关联项目，无法定位计划文件');
    const workspace = path.join(deps.projectsRoot, session.projectId);
    const content = readPlanDocument(workspace, message.plan.path);
    return { path: message.plan.path, exists: content !== null, content: content || '' };
  });
  register(CH_ASSISTANT.agentRead, (_event, payload: { sessionId?: string; messageId?: string }) => {
    const { sessionId, messageId } = requireFields(payload, ['sessionId', 'messageId']);
    const session = deps.store.get(sessionId);
    if (!session) throw new Error('会话不存在');
    const message = session.messages.find((item) => item.id === messageId);
    if (!message?.agent) throw new Error('该消息没有编排记录');
    return { agent: message.agent };
  });
}
