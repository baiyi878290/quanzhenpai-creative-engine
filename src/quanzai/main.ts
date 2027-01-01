import { app, BrowserWindow, dialog, Notification, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { register, requireFields } from '../desktop/bridge/router.js';
import { errorText } from '../desktop/errors.js';
import { chat, type ChatMessage } from '../llm.js';
import { toolsFor } from '../tools/index.js';
import type { AgentTool } from '../tools/types.js';
import { PatchQueue, type PatchEntry } from './patchQueue.js';
import { Completer, type FimState } from './complete.js';
import { PluginHost, PluginStore, pluginTools } from './plugins/index.js';
import { MarketStore } from './market/store.js';
import { McpStore } from './mcp/index.js';
import { QzRuntime, type QzPatchView, type QzRunEvent } from './runtime.js';
import { QzSessionStore } from './sessions.js';
import { importLlmFromQuanFrame, publicSettings, readQzSettings, writeQzSettings, type QzLlmConfig } from './settings.js';
import { TeamStore, type QzTeamState } from './team.js';
import { createTeamWindow } from './teamWindow.js';
import { SymbolStore } from './symbols.js';
import { runVerify, preflightVerify, verifyRepairPrompt } from './verify.js';
import { notifyBody, shouldNotify } from './notify.js';
import { createWorkspaceWatcher, type WatcherHandle } from './watcher.js';
import { detectProject, readFileSafe, readTree } from './workspace.js';

// 必须在 ready 之前定好数据目录：全崽与全帧引擎各用各的，避免设置/缓存互相踩
// QZ_USER_DATA 仅供门禁隔离用，正常启动不设置
const ENV_USER_DATA = process.env.QZ_USER_DATA;
const USER_DATA = ENV_USER_DATA ? path.resolve(ENV_USER_DATA) : path.join(app.getPath('appData'), 'QuanZai');
app.setPath('userData', USER_DATA);
app.setName('全崽');

const SESSION_DIR = path.join(USER_DATA, 'quanzai-sessions');
const PLUGINS_DIR = path.join(USER_DATA, 'plugins');
const PLUGIN_STATE = path.join(USER_DATA, 'plugins-state.json');
const PRELOAD = path.join(__dirname, 'preload.cjs');
const PAGE = path.join(__dirname, 'quanzai.html');

let win: BrowserWindow | null = null;
let workspaceRoot: string | null = null;
let queue: PatchQueue | null = null;
let runtime: QzRuntime | null = null;
let symbolStore: SymbolStore | null = null;
let watcher: WatcherHandle | null = null;
/** runId → 开始时间，用来判断「跑了很久」要不要提醒 */
const runStarted = new Map<string, number>();

const sessions = new QzSessionStore(SESSION_DIR);

const pluginStore = new PluginStore({ pluginsDir: PLUGINS_DIR, stateFile: PLUGIN_STATE, appVersion: app.getVersion() });
const pluginHost = new PluginHost({ bootstrapPath: path.join(__dirname, 'plugin-bootstrap.cjs') });
const marketStore = new MarketStore({ userDataDir: USER_DATA, plugins: pluginStore });
const mcpStore = new McpStore({ configFile: path.join(USER_DATA, 'mcp.json'), clientVersion: app.getVersion() });

const teamStore = new TeamStore(USER_DATA);
const teamRuns = new Map<string, AbortController>();

function broadcastTeam(payload: Record<string, unknown>): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('qz:team:event', payload);
  }
}

function llmCfgOf(llm: QzLlmConfig, workspace: string): Config {
  return {
    apiKey: llm.apiKey,
    baseUrl: llm.baseUrl,
    model: llm.model,
    workspace,
    maxTurns: 1,
    concurrency: 1,
    approval: 'auto',
    maxOutput: 12000,
    temperature: llm.temperature,
    verifyCommand: null,
    repairRounds: 0,
  };
}

/** 团队对话历史：只取文本消息，最多 20 条，避免把开场白之外的噪声带进去 */
function teamMessages(state: QzTeamState): ChatMessage[] {
  return state.messages
    .slice(-20)
    .map((msg) => ({ role: msg.role === 'user' ? 'user' : 'assistant', content: msg.text }) as ChatMessage);
}

function emit(event: QzRunEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send('qz:run:event', event);
  if (event.type === 'done') {
    const startedAt = runStarted.get(event.runId);
    runStarted.delete(event.runId);
    const durationMs = startedAt ? Date.now() - startedAt : 0;
    maybeNotify({ ok: event.ok, durationMs }, event.error);
  }
}

/** 任务结束时按设置的开关提醒；没开开关或系统不支持就什么都不做 */
function maybeNotify(outcome: { ok: boolean; durationMs: number }, error?: string): void {
  const enabled = readQzSettings(USER_DATA).notify === true;
  if (!shouldNotify(enabled, outcome)) return;
  if (!Notification.isSupported()) return;
  try {
    new Notification({ title: '全崽', body: notifyBody(outcome, error) }).show();
  } catch {
    // 通知失败不影响主流程
  }
}

function patchView(entry: PatchEntry): QzPatchView {
  let added = 0;
  let removed = 0;
  for (const line of entry.diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { id: entry.id, relPath: entry.relPath, kind: entry.kind, added, removed, diff: entry.diff };
}

function patchViews(): QzPatchView[] {
  return queue ? queue.list().map(patchView) : [];
}

/** 内置工具 + 已装插件的工具名：MCP 工具不许和它们撞名 */
function mcpReservedNames(): Set<string> {
  const names = new Set(toolsFor(null).map((tool) => tool.schema.function.name));
  names.add('apply_patch');
  for (const entry of pluginStore.active()) {
    for (const tool of entry.manifest?.capabilities?.tools ?? []) names.add(tool.name);
  }
  return names;
}

/** 插件工具排在内置工具之后；同名的一律让内置优先，避免第三方遮蔽核心能力 */
function buildExtraTools(root: string | null): AgentTool[] {
  const reserved = mcpReservedNames();
  const { tools } = pluginTools(pluginStore.active(), pluginHost, {
    root: root ?? undefined,
    reservedNames: reserved,
  });
  // MCP 工具已经带 mcp_<server>_ 前缀，reload 时也校验过重名，这里直接追加
  return [...tools, ...mcpStore.tools()];
}

function makeRuntime(llm: QzLlmConfig, root: string, patchQueue: PatchQueue): QzRuntime {
  return new QzRuntime({
    llm,
    root,
    queue: patchQueue,
    sessions,
    emit,
    extraTools: buildExtraTools(root),
    roles: readQzSettings(USER_DATA).roles,
  });
}

function rebuildRuntime(): void {
  if (!workspaceRoot || !queue) return;
  runtime?.cancelAll();
  runtime = makeRuntime(readQzSettings(USER_DATA).llm, workspaceRoot, queue);
}

function pluginList(): Array<Record<string, unknown>> {
  return pluginStore.list().map((entry) => ({
    id: entry.id,
    name: entry.manifest?.name ?? entry.id,
    version: entry.manifest?.version ?? '',
    status: entry.status,
    reason: entry.reason ?? null,
    enabled: entry.enabled,
    tools: (entry.manifest?.capabilities?.tools ?? []).map((tool) => tool.name),
    commands: (entry.manifest?.capabilities?.commands ?? []).map((command) => ({
      id: command.id,
      title: command.title,
      prompt: command.prompt,
    })),
    permissions: entry.manifest?.permissions ?? { fs: 'none', shell: false, net: [] },
  }));
}

/** 工作区变化时重建队列与运行时：旧队列里的补丁属于旧工作区，不能带过去 */
function bindWorkspace(root: string): void {
  runtime?.cancelAll();
  watcher?.close();
  queue = new PatchQueue(root);
  workspaceRoot = root;
  symbolStore = new SymbolStore(root);
  runtime = makeRuntime(readQzSettings(USER_DATA).llm, root, queue);
  // 外部改了文件就把窗口叫醒：树与编辑器不该停在旧内容
  watcher = createWorkspaceWatcher(root, (paths) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send('qz:workspace:touched', { paths, at: Date.now() });
    }
  });
}

/** 补全能力探测结果：存在 settings.json 里，确认不支持后不再每次白打 FIM 请求 */
function fimProbe(): FimState {
  const state = readQzSettings(USER_DATA).completion;
  if (!state) return { supported: null, checkedAt: '', reason: '尚未探测' };
  return { supported: state.fimSupported, checkedAt: state.checkedAt, reason: state.reason };
}

function persistProbe(probe: FimState): void {
  if (!probe.checkedAt || probe.supported === null) return;
  writeQzSettings(USER_DATA, {
    completion: { fimSupported: probe.supported, checkedAt: probe.checkedAt, reason: probe.reason },
  });
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    title: '全崽',
    backgroundColor: '#14161a',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  void win.loadFile(PAGE);
  win.on('closed', () => {
    win = null;
  });
}

function registerIpc(): void {
  register('qz:app:info', () => {
    const settings = readQzSettings(USER_DATA);
    return {
      version: app.getVersion(),
      userData: USER_DATA,
      workspace: workspaceRoot,
      importedFrom: settings.importedFrom ?? null,
      hasKey: settings.llm.apiKey.length > 0,
    };
  });

  register('qz:settings:get', () => publicSettings(readQzSettings(USER_DATA)));

  register('qz:settings:save', (_event: unknown, payload: unknown) => {
    const patch = requireFields(payload, ['llm']) as { llm: Record<string, unknown> };
    const current = readQzSettings(USER_DATA);
    // apiKey 传空串表示「这次没改」，保留原值，避免每次保存都要重填
    const apiKey = String(patch.llm.apiKey ?? '').trim();
    const next = writeQzSettings(USER_DATA, {
      llm: {
        baseUrl: String(patch.llm.baseUrl ?? current.llm.baseUrl),
        model: String(patch.llm.model ?? current.llm.model),
        temperature: Number(patch.llm.temperature ?? current.llm.temperature),
        apiKey: apiKey || current.llm.apiKey,
      },
      roles: (patch as { roles?: Record<string, unknown> }).roles as never,
      notify: (patch as { notify?: boolean }).notify,
    });
    // 角色模型改了也要重建：工具与模型都是在开跑时定下来的
    if (runtime && workspaceRoot) {
      runtime = makeRuntime(next.llm, workspaceRoot, queue!);
    }
    return publicSettings(next);
  });

  register('qz:settings:test', async () => {
    const { llm } = readQzSettings(USER_DATA);
    if (!llm.apiKey) return { ok: false, error: '还没有填写 API Key' };
    try {
      const res = await fetch(`${llm.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${llm.apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status} ${res.statusText}` };
      return { ok: true, status: res.status };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  register('qz:workspace:choose', async () => {
    const picked = await dialog.showOpenDialog({
      title: '选择代码工作区',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true };
    const root = picked.filePaths[0];
    bindWorkspace(root);
    const project = detectProject(root);
    return {
      canceled: false,
      root,
      name: path.basename(root),
      kinds: project.kinds,
      testCommand: project.testCommand,
      tree: readTree(root, '.', 1),
    };
  });

  // 按路径直接打开工作区（等价于选完目录那一步），供脚本与门禁绑定工作区用
  register('qz:workspace:open', (_event: unknown, payload: unknown) => {
    const { path: dir } = requireFields(payload, ['path']) as { path: string };
    const root = path.resolve(dir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(root);
    } catch {
      throw new Error(`目录不存在：${dir}`);
    }
    if (!stat.isDirectory()) throw new Error(`不是目录：${dir}`);
    bindWorkspace(root);
    const project = detectProject(root);
    const opened = {
      root,
      name: path.basename(root),
      kinds: project.kinds,
      testCommand: project.testCommand,
      tree: readTree(root, '.', 1),
    };
    // 工作区可能不是从「打开文件夹」进来的（脚本、门禁、将来的会话恢复），
    // 广播一次让所有窗口自己刷新树与会话，避免界面停在旧状态
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send('qz:workspace:changed', opened);
    }
    return opened;
  });

  register('qz:workspace:tree', (_event: unknown, payload: unknown) => {
    if (!workspaceRoot) throw new Error('还没有打开工作区');
    const { rel } = requireFields(payload, ['rel']) as { rel: string };
    return readTree(workspaceRoot, rel, 1);
  });

  register('qz:workspace:file:read', (_event: unknown, payload: unknown) => {
    if (!workspaceRoot) throw new Error('还没有打开工作区');
    const { rel } = requireFields(payload, ['rel']) as { rel: string };
    return readFileSafe(workspaceRoot, rel);
  });

  register('qz:session:list', () => sessions.list());

  register('qz:session:create', (_event: unknown, payload: unknown) => {
    const input = (payload ?? {}) as { title?: string };
    return sessions.create({ title: input.title, workspace: workspaceRoot });
  });

  register('qz:session:get', (_event: unknown, payload: unknown) => {
    const { id } = requireFields(payload, ['id']) as { id: string };
    return sessions.get(id);
  });

  register('qz:session:rename', (_event: unknown, payload: unknown) => {
    const { id, title } = requireFields(payload, ['id', 'title']) as { id: string; title: string };
    return sessions.rename(id, title);
  });

  register('qz:session:remove', (_event: unknown, payload: unknown) => {
    const { id } = requireFields(payload, ['id']) as { id: string };
    return { removed: sessions.remove(id) };
  });

  register('qz:chat:send', (_event: unknown, payload: unknown) => {
    const { sessionId, text } = requireFields(payload, ['sessionId', 'text']) as { sessionId: string; text: string };
    if (!runtime || !workspaceRoot) throw new Error('还没有打开工作区');
    // 没填 Key 就别把请求发出去：否则用户只会看到一句 fetch failed，不知道该改什么
    if (!readQzSettings(USER_DATA).llm.apiKey) {
      throw new Error('还没有配置模型：点右上角「设置」填好 Base URL 与 API Key 再试');
    }
    const orchestrated = (payload as { orchestrated?: boolean }).orchestrated === true;
    const result = runtime.send(sessionId, text, { orchestrated });
    runStarted.set(result.runId, Date.now());
    return result;
  });

  register('qz:chat:cancel', (_event: unknown, payload: unknown) => {
    const { runId } = requireFields(payload, ['runId']) as { runId: string };
    return { canceled: runtime?.cancel(runId) ?? false };
  });

  register('qz:patch:list', () => patchViews());

  register('qz:patch:accept', (_event: unknown, payload: unknown) => {
    const { ids } = requireFields(payload, ['ids']) as { ids: string[] };
    if (!queue) throw new Error('还没有打开工作区');
    const result = queue.accept(ids);
    return { ...result, patches: patchViews() };
  });

  register('qz:patch:reject', (_event: unknown, payload: unknown) => {
    const { ids } = requireFields(payload, ['ids']) as { ids: string[] };
    if (!queue) throw new Error('还没有打开工作区');
    const rejected = queue.reject(ids);
    return { rejected, patches: patchViews() };
  });

  /**
   * 一键验证：跑项目的测试命令。
   * 有两个前提必须如实拦住，否则验证的是「磁盘上的旧代码」，结论会骗人：
   * 1. 队列里还有待审补丁 —— 先让用户接受/拒绝；
   * 2. 探测不到命令 —— 不猜，直接说自己不知道。
   * 失败时把原文一起返回给渲染层，由它作为新一轮任务发回模型修复。
   */
  register('qz:verify:run', async (_event: unknown, payload: unknown) => {
    if (!workspaceRoot) throw new Error('还没有打开工作区');
    const input = (payload ?? {}) as { command?: string };
    const pending = queue ? queue.size() : 0;
    const check = preflightVerify(workspaceRoot, pending, input.command);
    if (!check.ok) return { ran: false, ok: false, pending, reason: check.reason };
    const result = await runVerify(workspaceRoot, check.plan);
    return {
      ran: true,
      pending: 0,
      ...result,
      repairPrompt: result.ok ? null : verifyRepairPrompt(result),
    };
  });

  /** 符号搜索：轻量索引，回答「这个函数定义在哪个文件第几行」 */
  register('qz:symbols:search', (_event: unknown, payload: unknown) => {
    if (!workspaceRoot || !symbolStore) throw new Error('还没有打开工作区');
    const input = (payload ?? {}) as { query?: string; limit?: number };
    const query = String(input.query ?? '').trim();
    if (!query) return { hits: [], files: 0, truncated: false };
    const limit = Number.isFinite(Number(input.limit)) ? Math.min(Math.max(Number(input.limit), 1), 200) : 50;
    return symbolStore.search(query, limit);
  });

  /**
   * 行内补全：FIM 优先，模型不支持就降级为上下文补全，
   * 并把探测结果落盘，下次不再白打一次 404。
   */
  register('qz:complete:request', async (_event: unknown, payload: unknown) => {
    const input = requireFields(payload, ['rel', 'prefix', 'suffix']) as { rel: string; prefix: string; suffix: string };
    const rel = String(input.rel ?? '').trim();
    const prefix = String(input.prefix ?? '');
    const suffix = String(input.suffix ?? '');
    if (!rel) throw new Error('缺少文件路径');
    if (prefix.length + suffix.length > 40000) throw new Error('文件片段过长：把光标放到需要补全的位置附近再试');
    const { llm } = readQzSettings(USER_DATA);
    if (!llm.apiKey) throw new Error('还没有配置模型：点右上角「设置」填好 Base URL 与 API Key 再试');
    const completer = new Completer({ llm, probe: fimProbe(), timeoutMs: 20000 });
    const outcome = await completer.run({ relPath: rel, prefix, suffix });
    persistProbe(outcome.probe);
    return outcome;
  });

  /** 编辑器内容入待审队列：与 agent 写文件同一条路径，仍然先审后落盘 */
  register('qz:file:stage', (_event: unknown, payload: unknown) => {
    const input = requireFields(payload, ['rel', 'content']) as { rel: string; content: string };
    if (!queue) throw new Error('还没有打开工作区');
    const entry = queue.stageWrite(queue.resolveTarget(String(input.rel)), String(input.content ?? ''));
    return { staged: { id: entry.id, relPath: entry.relPath, kind: entry.kind }, patches: patchViews() };
  });

  register('qz:plugins:list', () => pluginList());

  register('qz:plugins:toggle', (_event: unknown, payload: unknown) => {
    const { id, enabled } = requireFields(payload, ['id']) as { id: string; enabled: boolean };
    const entry = pluginStore.setEnabled(id, enabled !== false);
    if (!entry) throw new Error(`没有找到插件：${id}`);
    // 工具集变了必须重建运行时，否则本轮跑的还是旧工具列表
    rebuildRuntime();
    return pluginList();
  });

  register('qz:notify:state', () => ({
    supported: Notification.isSupported(),
    enabled: readQzSettings(USER_DATA).notify === true,
  }));

  // ── MCP（P3 收尾）：服务器状态与重新加载 ──
  const mcpView = () => ({
    configFile: mcpStore.configFile,
    servers: mcpStore.states(),
    toolCount: mcpStore.tools().length,
  });

  register('qz:mcp:servers', () => mcpView());

  register('qz:mcp:reload', async () => {
    mcpStore.ensureConfig();
    const result = await mcpStore.reload(mcpReservedNames());
    if (workspaceRoot) rebuildRuntime();
    return { ...mcpView(), errors: result.errors, skipped: result.skipped };
  });

  register('qz:mcp:openConfig', async () => {
    mcpStore.ensureConfig();
    const error = await shell.openPath(mcpStore.configFile);
    return { configFile: mcpStore.configFile, error: error || null };
  });

  register('qz:plugins:openDir', async () => {
    pluginStore.ensureDir();
    const error = await shell.openPath(pluginStore.dir);
    return { dir: pluginStore.dir, error: error || null };
  });

  /** 本地安装：只认本地目录，不联网（P2 的「本地市场」范围） */
  register('qz:plugins:install', (_event: unknown, payload: unknown) => {
    const input = (payload ?? {}) as { dir?: string; overwrite?: boolean };
    const dir = String(input.dir ?? '').trim();
    if (!dir) throw new Error('缺少源目录');
    const result = pluginStore.installFrom(dir, { overwrite: input.overwrite === true });
    if (result.ok) rebuildRuntime();
    return result;
  });

  register('qz:plugins:pickInstall', async () => {
    const picked = await dialog.showOpenDialog({
      title: '选择插件目录（需包含 plugin.json）',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true, ok: false, errors: [] };
    const result = pluginStore.installFrom(picked.filePaths[0]);
    if (result.ok) rebuildRuntime();
    return { canceled: false, ...result };
  });

  // ── 市场（P4）：拉索引 → 看签名与信任状态 → 安装 ──
  register('qz:market:index', async (_event: unknown, payload: unknown) => {
    const { url } = requireFields(payload, ['url']) as { url: string };
    return marketStore.fetchIndex(String(url));
  });

  register('qz:market:trusted', () => ({ keys: marketStore.readTrusted() }));

  register('qz:market:trust', (_event: unknown, payload: unknown) => {
    const input = requireFields(payload, ['publicKey']) as { publicKey: string; label?: string };
    return marketStore.trust(String(input.publicKey), String(input.label ?? ''));
  });

  register('qz:market:untrust', (_event: unknown, payload: unknown) => {
    const { fingerprint } = requireFields(payload, ['fingerprint']) as { fingerprint: string };
    return marketStore.untrust(String(fingerprint));
  });

  /**
   * 安装：条目一律从刚拉取的索引里取，不接受渲染层自己拼的 entry——
   * 否则界面传什么就装什么，等于绕过了签名校验。
   */
  register('qz:market:install', async (_event: unknown, payload: unknown) => {
    const { url, id } = requireFields(payload, ['url', 'id']) as { url: string; id: string };
    const fetched = await marketStore.fetchIndex(String(url));
    if (!fetched.ok) return { ok: false, errors: fetched.errors };
    const entry = fetched.index.entries.find((item) => item.id === String(id));
    if (!entry) return { ok: false, errors: [`索引里没有插件：${id}`] };
    const result = await marketStore.install(entry, fetched.index.baseUrl);
    if (result.ok) {
      rebuildRuntime();
      // 装完通知界面刷新插件列表，别让用户以为没装上
      for (const target of BrowserWindow.getAllWindows()) {
        if (!target.isDestroyed()) target.webContents.send('qz:plugins:changed', { id: result.id });
      }
    }
    return result;
  });

  // ── 团队工作台 ──
  register('qz:team:open', () => {
    createTeamWindow();
    return { opened: true };
  });

  register('qz:team:state', () => teamStore.read());

  register('qz:team:save', (_event: unknown, payload: unknown) => teamStore.save((payload ?? {}) as Partial<QzTeamState>));

  register('qz:team:addMember', (_event: unknown, payload: unknown) => {
    const { name } = requireFields(payload, ['name']) as { name: string };
    return teamStore.addMember(name);
  });

  register('qz:team:removeMember', (_event: unknown, payload: unknown) => {
    const { id } = requireFields(payload, ['id']) as { id: string };
    return teamStore.removeMember(id);
  });

  register('qz:team:addTask', (_event: unknown, payload: unknown) => {
    const { title } = requireFields(payload, ['title']) as { title: string };
    return teamStore.addTask(title);
  });

  register('qz:team:addArtifact', (_event: unknown, payload: unknown) => {
    const { name } = requireFields(payload, ['name']) as { name: string };
    const kind = (payload as { kind?: 'doc' | 'code' | 'file' }).kind ?? 'doc';
    return teamStore.addArtifact(name, kind);
  });

  register('qz:team:pickRepo', async () => {
    const picked = await dialog.showOpenDialog({
      title: '关联代码仓库',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths.length) {
      return { canceled: true, state: teamStore.read() };
    }
    const repoPath = picked.filePaths[0];
    const state = teamStore.save({ repo: { path: repoPath, name: path.basename(repoPath) } });
    return { canceled: false, state };
  });

  register('qz:team:chat', (_event: unknown, payload: unknown) => {
    const { text } = requireFields(payload, ['text']) as { text: string };
    const prompt = text.trim();
    if (!prompt) throw new Error('消息不能为空');
    const { llm } = readQzSettings(USER_DATA);
    if (!llm.apiKey) throw new Error('还没有配置模型：点「设置」填好 Base URL 与 API Key 再试');

    const before = teamStore.read();
    // 先把用户消息与任务落盘，再发起模型请求：中途失败也不会丢用户输入
    teamStore.appendMessage({ role: 'user', text: prompt });
    const withTask = teamStore.addTask(prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt);

    const runId = `tr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const controller = new AbortController();
    teamRuns.set(runId, controller);

    void (async () => {
      try {
        const result = await chat(llmCfgOf(llm, before.repo?.path ?? process.cwd()), teamMessages(withTask), [], llm.model, {
          onDelta: (chunk: string) => broadcastTeam({ runId, type: 'delta', text: chunk }),
          signal: controller.signal,
        });
        const answer = result.text || '(无输出)';
        teamStore.appendMessage({ role: 'assistant', text: answer });
        broadcastTeam({ runId, type: 'done', ok: true, text: answer, usage: result.usage });
      } catch (err) {
        const message = errorText(err);
        teamStore.appendMessage({ role: 'assistant', text: `本轮失败：${message}` });
        broadcastTeam({ runId, type: 'done', ok: false, error: message });
      } finally {
        teamRuns.delete(runId);
      }
    })();

    return { runId };
  });

  register('qz:team:cancel', (_event: unknown, payload: unknown) => {
    const { runId } = requireFields(payload, ['runId']) as { runId: string };
    const controller = teamRuns.get(runId);
    if (!controller) return { canceled: false };
    controller.abort();
    return { canceled: true };
  });

  // ── 窗口控制（团队窗是 frame:false，需要自绘按钮） ──
  register('qz:win:minimize', (event: Electron.IpcMainInvokeEvent) => {
    const target = BrowserWindow.fromWebContents(event.sender);
    target?.minimize();
    return { ok: Boolean(target) };
  });

  register('qz:win:maximize', (event: Electron.IpcMainInvokeEvent) => {
    const target = BrowserWindow.fromWebContents(event.sender);
    if (!target) return { ok: false, maximized: false };
    if (target.isMaximized()) target.unmaximize();
    else target.maximize();
    return { ok: true, maximized: target.isMaximized() };
  });

  register('qz:win:close', (event: Electron.IpcMainInvokeEvent) => {
    const target = BrowserWindow.fromWebContents(event.sender);
    target?.close();
    return { ok: Boolean(target) };
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  void app.whenReady().then(async () => {
    // 首次启动自动从全帧引擎拷一次模型连接信息；失败不阻塞启动，UI 里自己填即可
    if (!ENV_USER_DATA) importLlmFromQuanFrame(app.getPath('appData'), USER_DATA);
    registerIpc();
    // MCP 服务器是异步起的：先尝试一次，起不来的在设置里如实标 error，不阻塞窗口
    try {
      mcpStore.ensureConfig();
      await mcpStore.reload(mcpReservedNames());
    } catch {
      // 配置坏了也不能让窗口起不来，错误会通过 qz:mcp:servers 暴露
    }
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // 显式退出：避免只关窗口却留下进程（全帧引擎上踩过的坑）
  app.on('window-all-closed', () => {
    runtime?.cancelAll();
    watcher?.close();
    mcpStore.dispose();
    pluginHost.dispose();
    app.quit();
  });
}
