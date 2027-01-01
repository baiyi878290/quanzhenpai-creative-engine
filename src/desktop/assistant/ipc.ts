import { app, BrowserWindow, dialog } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CH_ASSISTANT } from '../bridge/channels.js';
import { register, requireFields } from '../bridge/router.js';
import { readPlanDocument } from './plan.js';
import { buildZip, collectZipFiles } from '../zip.js';
import { extractZip } from '../unzip.js';
import { sanitizeShareName } from '../share.js';
import {
  buildSessionManifest,
  collectSessionAttachments,
  planSessionFiles,
  remapSessionForImport,
  validateSessionManifest,
} from './sessionShare.js';
import type { AssistantRuntime, AssistantSendRequest } from './runtime.js';
import type { AssistantStore } from './store.js';
import type { AssistantWindows } from './windows.js';
import type { AssistantAttachment, AssistantSession, AssistantSettingsPatch, AssistantPermission } from './types.js';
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

  /* ── 会话分享（D4）：session.json + manifest.json + attachments/** ──
     不打包项目素材；带不走的附件写进 external 如实回报，不静默丢。 */
  register(CH_ASSISTANT.exportSession, async (event, payload: { id?: string }) => {
    const { id } = requireFields(payload, ['id']);
    const session = deps.store.get(id);
    if (!session) throw new Error('会话不存在');
    const owner = BrowserWindow.fromWebContents(event.sender);
    const uploadDir = deps.store.uploadDir(id);
    const planned = planSessionFiles({
      attachments: collectSessionAttachments(session),
      uploadDir,
      exists: (file) => fs.existsSync(file),
    });
    const manifest = buildSessionManifest({
      session,
      exportedAt: new Date().toISOString(),
      files: planned.files,
      external: planned.external,
      bytesOf: (file) => {
        try {
          return fs.statSync(file).size;
        } catch {
          return 0;
        }
      },
    });
    const options: Electron.SaveDialogOptions = {
      title: '导出会话分享包',
      defaultPath: path.join(app.getPath('documents'), `${sanitizeShareName(session.title)}-会话.zip`),
      filters: [{ name: '会话分享包', extensions: ['zip'] }],
    };
    const target = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    if (target.canceled || !target.filePath) return { ok: false, error: '已取消导出' };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-session-share-'));
    try {
      const sessionTmp = path.join(tmp, 'session.json');
      const manifestTmp = path.join(tmp, 'manifest.json');
      fs.writeFileSync(sessionTmp, JSON.stringify(session, null, 2), 'utf8');
      fs.writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2), 'utf8');
      const buf = buildZip([
        { name: 'session.json', file: sessionTmp },
        { name: 'manifest.json', file: manifestTmp },
        ...planned.files,
      ]);
      fs.writeFileSync(target.filePath, buf);
      return {
        ok: true,
        path: target.filePath,
        bytes: buf.length,
        files: planned.files.length,
        external: planned.external,
      };
    } catch (err) {
      return { ok: false, error: `导出失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  register(CH_ASSISTANT.importSession, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: '导入会话分享包',
      filters: [{ name: '会话分享包', extensions: ['zip'] }],
      properties: ['openFile'],
    };
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths.length) return { ok: false, error: '已取消导入' };
    const zip = picked.filePaths[0];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-session-in-'));
    let createdId = '';
    try {
      // 统一走 unzip.ts：PATH 上的 GNU tar 读不了 zip
      extractZip(zip, tmp);
      const manifestFile = path.join(tmp, 'manifest.json');
      if (!fs.existsSync(manifestFile)) return { ok: false, error: '会话分享包里没有 manifest.json' };
      let manifestRaw: unknown = null;
      try {
        manifestRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      } catch (err) {
        return { ok: false, error: `manifest.json 不是合法 JSON：${err instanceof Error ? err.message : String(err)}` };
      }
      const checked = validateSessionManifest(manifestRaw);
      if (!checked.ok) return { ok: false, error: `会话分享包校验不通过：${checked.issues.join('；')}` };
      const sessionFile = path.join(tmp, 'session.json');
      if (!fs.existsSync(sessionFile)) return { ok: false, error: '会话分享包里没有 session.json' };
      let raw: AssistantSession | null = null;
      try {
        raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as AssistantSession;
      } catch (err) {
        return { ok: false, error: `session.json 不是合法 JSON：${err instanceof Error ? err.message : String(err)}` };
      }
      if (!raw || !Array.isArray(raw.messages)) return { ok: false, error: 'session.json 结构不对（缺少 messages 数组）' };
      const manifest = manifestRaw as { files?: Array<{ name?: string; attachmentId?: string }> };
      const layout = new Map<string, string>();
      (Array.isArray(manifest.files) ? manifest.files : []).forEach((item) => {
        if (item && item.attachmentId && item.name) layout.set(String(item.attachmentId), String(item.name));
      });
      const created = deps.store.create({ title: `${String(raw.title || '会话')}（导入）` });
      createdId = created.id;
      const uploadDir = deps.store.uploadDir(created.id);
      // 上传目录要显式授权，否则导入进来的附件会被文件访问守卫拦住
      deps.authorizeUpload(uploadDir);
      const files = collectZipFiles(tmp, 'attachments');
      for (const item of files) {
        const dest = path.join(uploadDir, item.name.replace(/^attachments\//, ''));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(item.file, dest, { force: true });
      }
      const next = remapSessionForImport(raw, {
        newId: created.id,
        uploadDir,
        layout,
        now: new Date().toISOString(),
      });
      deps.store.adopt(next);
      deps.onChanged({ sessionId: created.id });
      return { ok: true, sessionId: created.id, title: next.title, messages: next.messages.length, files: files.length };
    } catch (err) {
      if (createdId) {
        try {
          deps.store.remove(createdId);
        } catch {
          /* 目录可能还没建全，回滚尽力而为 */
        }
      }
      return { ok: false, error: `导入失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
