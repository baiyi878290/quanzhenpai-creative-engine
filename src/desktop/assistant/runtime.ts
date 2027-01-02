import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, type AgentResult } from '../../agent/agent.js';
import { planTask } from '../../agent/orchestrator.js';
import { detectVerifyCommand, runVerification } from '../../agent/verify.js';
import { buildRepoMap, repoMapDigest, repoMapFingerprint } from '../../context/repoMap.js';
import type { Config } from '../../config.js';
import type { ChatMessage, TokenUsage } from '../../llm.js';
import type { Pack } from '../../pack/loader.js';
import { Approval } from '../../safety.js';
import { APP_TOOLS, toolsFor } from '../../tools/index.js';
// 项目级记忆摘要注入：<项目>/.trae/memory.md 每分区最近 3 条，跨会话自动带进上下文
import { projectMemorySummary } from '../../tools/projectMemory.js';
// 原生视觉工具显式引入：纯问答场景不挂 APP_TOOLS，但"看图/看画面"必须能用原生能力兜底，
// 否则 vision MCP 掉线时这类请求会静默降级成"模型答不出画面"。
import { VISION_TOOLS } from '../../tools/vision.js';
import type { AgentTool, ToolContext, WebSearchConfig } from '../../tools/types.js';
import { prefetchKnowledge } from './prefetch.js';
import { capabilityGroupOf, capabilityIntent, decideScene, routeRole, type CapabilityPick } from './route.js';
import { InjectCache, packCacheKey } from './injectCache.js';
import { missingGates, requiredGates } from './gates.js';
import type { ActionBus, ActionHost } from '../actions.js';
import type { HermesRuntime } from '../hermes.js';
import type { SkillLibrary } from '../skills.js';
import { THINKING_PRESETS } from './config.js';
import {
  AGENT_USAGE,
  parseAgentCommand,
  shouldAutoUpgrade,
  toAgentSteps,
  validateAgentPlan,
  type AgentCommand,
  type AgentStep,
} from './delegate.js';
import {
  extractPlanMarkdown,
  NO_PLAN_MARK,
  parsePlanCommand,
  PLAN_RESEARCH_PROMPT,
  PLAN_USAGE,
  planDocumentPath,
  planExecutePrompt,
  planRepairPrompt,
  SCOPE_CHANGE_MARK,
  validatePlanDocument,
  writePlanDocument,
  type PlanCommand,
} from './plan.js';
import { integrationAgentTools, type AssistantPluginStatus, type IntegrationLike, type McpStateLike } from './plugins.js';
import {
  createMemoryStore,
  hydrateShort,
  memoryBlockFor,
  rememberTurn,
  trackTask,
  writeTarget,
} from './memory/index.js';
import type { MemoryStore } from './memory/store.js';
import type { AssistantStore } from './store.js';
import type {
  AssistantAgentInfo,
  AssistantAgentStepView,
  AssistantAttachment,
  AssistantMessage,
  AssistantPermission,
  AssistantPlanInfo,
  AssistantRunEvent,
  AssistantSettings,
  AssistantThinking,
} from './types.js';

export interface AssistantSendRequest {
  sessionId: string;
  projectId?: string;
  text: string;
  attachments?: AssistantAttachment[];
  model?: string;
  thinking?: AssistantThinking;
  permission?: AssistantPermission;
}

export interface AssistantRuntimeDeps {
  store: AssistantStore;
  bus: ActionBus;
  hermes: HermesRuntime;
  projectsRoot: string;
  config: (workspace: string) => Config;
  pack: () => Pack | null;
  skills: () => SkillLibrary;
  mcpTools: () => AgentTool[];
  /** 原生本机能力工具（截屏/鼠标/键盘/窗口/UIA），关闭时返回空数组 */
  nativeTools: () => AgentTool[];
  actionHost: (log: (line: string) => void) => ActionHost;
  /** 3D-BOX 指令桥；桌面端未接入时为空，box3d 工具会如实报「没有接入」 */
  box3d?: (op: string, params: Record<string, unknown>) => Promise<string>;
  /** 视觉能力桥（图片读图 / 视频抽帧理解）；未接入时视觉工具如实报「没有接入」 */
  vision?: (payload: Record<string, unknown>) => Promise<string>;
  /** 音视频处理桥（主进程 mediaKit，走系统 ffmpeg）；未接入时媒体工具如实报「没有接入」 */
  mediaKit?: (payload: Record<string, unknown>) => Promise<string>;
  /** 工程解析与交付桥（主进程 editProject，文件级读工程 + 写 exports/ 交付口）；未接入时工具如实报错 */
  editKit?: (payload: Record<string, unknown>) => Promise<string>;
  /** 通知桥：Agent 主动发通知（界面事件 + 系统通知）；未接入时 notify_user 如实报错 */
  notify?: (payload: Record<string, unknown>) => Promise<string>;
  /** 联网检索配置（dataDir()/websearch.json）；缺失时工具回退 DuckDuckGo */
  web?: () => WebSearchConfig;
  applyPermission: (permission: AssistantPermission) => void;
  integrations: () => IntegrationLike[];
  mcpServers: () => McpStateLike[];
  pluginStatuses: () => AssistantPluginStatus[];
  runIntegration: (id: string, payload: string, log: (text: string) => void) => Promise<unknown>;
  ask: (question: string, context?: Record<string, unknown>) => Promise<string>;
  onRun: (payload: Record<string, unknown>) => void;
  onChanged: (payload: { sessionId: string }) => void;
  onNotice?: (settings: AssistantSettings, text: string) => void;
  onTrace?: (record: { turn: number; text: string; toolCalls: string[]; role: string; task: string }) => void;
  /** 三层记忆库；桌面端由 main.ts 注入（<dataDir>/memory）。未注入时按同一根目录就地建 */
  memory?: MemoryStore;
}

interface ActiveRun {
  runId: string;
  messageId: string;
  controller: AbortController;
}

const newId = (): string => crypto.randomUUID();
const estimateTokens = (text: string): number => Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
/** 历史摘要统一以 system 消息注入，模型能明确区分「摘要是事实，不是本轮任务」 */
const summaryMessage = (summary: string): ChatMessage => ({ role: 'system', content: `历史对话摘要：\n${summary}` });

export class AssistantRuntime {
  private readonly active = new Map<string, ActiveRun>();
  /** 每个会话最近一次真实请求的上下文 token 数（来自接口 usage），用来替代纯字符估算 */
  private readonly measuredPrompt = new Map<string, number>();
  /** 记忆库实例：与 AssistantStore 同根（<dataDir>/memory），进程内共用一份 */
  private memoryStore: MemoryStore | null = null;
  /** 每个会话最近一次注入的仓库地图指纹：结构没变就不再重发整张地图 */
  private readonly repoMapSeen = new Map<string, string>();
  /** 上下文承压标记：真实 prompt 逼近预算时，历史窗口与降级策略随之收紧（D8） */
  private readonly pressure = new Map<string, boolean>();
  /** 专家团注入缓存（C4）：路由判定、知识库预读、岗位块按会话/包/岗位复用 */
  private readonly injectCache = new InjectCache();
  /** 能力探测缓存：settings.json 的 stat 戳变了才重读，避免每次工具调用都碰磁盘 */
  private capabilityCache: { stamp: string; image: boolean | null } | null = null;

  constructor(private deps: AssistantRuntimeDeps) {}

  /**
   * 按需注入仓库地图：同一会话第一次给全量，之后只要指纹没变就只给顶层摘要。
   * 结构真的变了（增删文件）会自动回到全量，模型不会拿到过期地图。
   */
  private repoMapFor(sessionId: string, repoMap: string): string {
    const fingerprint = repoMapFingerprint(repoMap);
    const seen = this.repoMapSeen.get(sessionId);
    this.repoMapSeen.set(sessionId, fingerprint);
    return seen === fingerprint ? repoMapDigest(repoMap) : repoMap;
  }

  /**
   * 取记忆库
   *
   * 桌面端由 main.ts 注入（根目录与 AssistantStore 完全一致）；测试或子进程没有注入时，
   * 用 store.root 按同一规则就地建，避免两处各写一遍路径拼接。
   */
  private memory(): MemoryStore {
    if (!this.memoryStore) this.memoryStore = this.deps.memory ?? createMemoryStore(this.deps.store.root);
    return this.memoryStore;
  }

  /**
   * 工具面留痕：每轮把「实际挂了哪些工具名」写到 <workspace>/.trae/tool-surface.jsonl。
   *
   * 只记数量没有用——上一轮的现象是「工具=10」但看不出少了哪几个，
   * 而能力缺失的故障恰恰表现为「某个工具没被挂上」。这里带上完整名字清单与判定依据（场景/路由层级/能力组）。
   * 写失败不影响对话；文件超过 2MB 停止追加，避免长期运行把项目目录写大。
   */
  private traceToolSurface(workspace: string, record: Record<string, unknown>): void {
    try {
      const dir = path.join(workspace, '.trae');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'tool-surface.jsonl');
      if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) return;
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8');
    } catch {
      // 留痕失败不影响这一轮对话
    }
  }

  send(req: AssistantSendRequest): { ok: boolean; runId?: string; messageId?: string; error?: string } {
    const text = req.text.trim();
    if (!text) return { ok: false, error: '消息不能为空' };
    if (this.active.has(req.sessionId)) return { ok: false, error: '当前会话正在运行，请先停止或等待完成' };
    const session = this.deps.store.get(req.sessionId);
    if (!session) return { ok: false, error: '会话不存在' };

    const runId = newId();
    const settings = this.deps.store.getSettings();
    const thinking = req.thinking || settings.thinking;
    const permission = req.permission || settings.permission;
    const model = req.model || settings.model;
    const attachments = req.attachments || [];
    this.deps.store.appendMessage(req.sessionId, {
      runId,
      role: 'user',
      content: text,
      attachments,
      status: 'done',
    });
    const assistant = this.deps.store.appendMessage(req.sessionId, {
      runId,
      role: 'assistant',
      content: '',
      model,
      attachments: [],
      status: 'running',
      events: [],
    });
    if (!assistant) return { ok: false, error: '无法创建助手消息' };
    if (req.projectId && req.projectId !== session.projectId) this.deps.store.setProject(req.sessionId, req.projectId);
    this.deps.store.saveSettings({ activeSessionId: req.sessionId, model, thinking, permission });
    this.deps.applyPermission(permission);

    const controller = new AbortController();
    this.active.set(req.sessionId, { runId, messageId: assistant.id, controller });
    const base = { sessionId: req.sessionId, runId, messageId: assistant.id };
    this.deps.onRun({ ...base, type: 'run.started' });
    this.deps.onChanged({ sessionId: req.sessionId });
    void this.execute({ ...req, text, attachments, model, thinking, permission }, assistant, controller, base).finally(() => {
      this.active.delete(req.sessionId);
    });
    return { ok: true, runId, messageId: assistant.id };
  }

  cancel(sessionId: string): { ok: boolean; error?: string } {
    const active = this.active.get(sessionId);
    if (!active) return { ok: false, error: '当前会话没有运行中的任务' };
    active.controller.abort();
    this.deps.onRun({ sessionId, runId: active.runId, messageId: active.messageId, type: 'run.cancelling' });
    return { ok: true };
  }

  status(sessionId: string): { running: boolean; runId?: string; messageId?: string } {
    const active = this.active.get(sessionId);
    return active ? { running: true, runId: active.runId, messageId: active.messageId } : { running: false };
  }

  private async execute(
    req: AssistantSendRequest & { text: string; attachments: AssistantAttachment[]; model: string; thinking: AssistantThinking; permission: AssistantPermission },
    assistant: AssistantMessage,
    controller: AbortController,
    base: Record<string, unknown>,
  ): Promise<void> {
    const startedAt = Date.now();
    let firstTokenMs = 0;
    let content = '';
    let events: AssistantRunEvent[] = [];
    let planState: AssistantPlanInfo | null = null;
    let agentState: AssistantAgentInfo | null = null;
    let persistTimer: NodeJS.Timeout | null = null;
    let toolCount = 0;
    let toolMs = 0;
    let turnCount = 0;
    let finalStatus: AssistantMessage['status'] = 'running';
    let usageTotal: TokenUsage = { prompt: 0, completion: 0, total: 0 };
    /** 三层记忆库：本进程共用一份，@see AssistantRuntime.memory */
    const memory = this.memory();

    /** 累计本次运行每个回合的真实用量；接口未返回 usage 时这里是估算值（estimated=true） */
    const noteUsage = (next: TokenUsage): void => {
      usageTotal = {
        prompt: usageTotal.prompt + next.prompt,
        completion: usageTotal.completion + next.completion,
        total: usageTotal.total + next.total,
        ...(usageTotal.estimated || next.estimated ? { estimated: true } : {}),
        cached: (usageTotal.cached ?? 0) + (next.cached ?? 0),
      };
      // 单回合的 prompt 就是这一次请求真实携带的上下文长度，用最大值代表会话水位
      const level = Math.max(next.prompt, this.measuredPrompt.get(req.sessionId) ?? 0);
      this.measuredPrompt.set(req.sessionId, level);
      // D8 降级闸门：逼近预算就收紧历史窗口；回落到 60% 以下再放开
      const budget = Math.max(1, this.deps.store.getSettings().contextBudget);
      if (level > budget * 0.9) this.pressure.set(req.sessionId, true);
      else if (level < budget * 0.6) this.pressure.set(req.sessionId, false);
    };

    /**
     * 本轮防护记账：把每次 runAgent 的循环拦截/提醒与注入命中累计起来，
     * 最终一起写进 metrics.jsonl。没有这层数据，就无从判断防护到底起没起作用、误报有多少。
     */
    const guardTotals = { blocks: 0, warns: 0, injectionHits: 0 };
    const trackGuard = (result: AgentResult): AgentResult => {
      if (result.guard) {
        guardTotals.blocks += result.guard.blocks;
        guardTotals.warns += result.guard.warns;
        guardTotals.injectionHits += result.guard.injectionHits;
      }
      return result;
    };

    const persist = (): void => {
      this.deps.store.updateMessage(req.sessionId, assistant.id, {
        content,
        events,
        status: finalStatus,
        ...(planState ? { plan: planState } : {}),
        ...(agentState ? { agent: agentState } : {}),
        ...(usageTotal.total > 0 ? { usage: usageTotal } : {}),
      });
    };
    const schedulePersist = (): void => {
      if (persistTimer) return;
      persistTimer = setTimeout(() => { persistTimer = null; persist(); }, 80);
    };
    const emit = (event: AssistantRunEvent): void => {
      events = [...events, event].slice(-200);
      this.deps.onRun({ ...base, ...event });
      schedulePersist();
    };
    const delta = (text: string): void => {
      if (!text) return;
      if (!firstTokenMs) firstTokenMs = Date.now() - startedAt;
      content += text;
      this.deps.onRun({ ...base, type: 'message.delta', at: new Date().toISOString(), text });
      schedulePersist();
    };

    try {
      const projectId = req.projectId || this.deps.store.get(req.sessionId)?.projectId;
      const workspace = projectId ? path.join(this.deps.projectsRoot, projectId) : this.deps.projectsRoot;
      fs.mkdirSync(workspace, { recursive: true });
      // 放 .trae 下：仓库地图会跳过点目录，否则每轮新增的引用清单文件都会让地图指纹变化
      const contextFile = path.join(workspace, '.trae', `assistant-context-${base.runId}.json`);
      fs.mkdirSync(path.dirname(contextFile), { recursive: true });
      fs.writeFileSync(contextFile, JSON.stringify({ projectId, attachments: req.attachments }, null, 2), 'utf8');
      /** 助手身份名：默认「全崽」，可在设置里改；仅影响提示词角色与卡片文案 */
      const personaName = this.deps.store.getSettings().assistantName?.trim() || '全崽';
      // 短期记忆随会话消息重建：进程重启后内存是空的，原文在会话文件里，不必另存一份。
      // 排除本轮消息，否则 finally 里再记一次就成了重复轮次。
      hydrateShort(
        memory,
        req.sessionId,
        (this.deps.store.get(req.sessionId)?.messages ?? []).filter((item) => item.runId !== assistant.runId),
      );

      /** 计划模式：只读调研 → 计划落盘 → 唯一批准闸门 → 执行并验证。 */
      const runPlanFlow = async (command: PlanCommand): Promise<void> => {
        const now = (): string => new Date().toISOString();
        const planTitle = command.request.slice(0, 60) || '实施计划';
        let planExcerpt = '';
        const setPhase = (phase: AssistantPlanInfo['phase'], text: string): void => {
          planState = {
            path: planState?.path || '',
            title: planTitle,
            phase,
            attempts: planState?.attempts || 0,
          };
          emit({ type: 'plan.stage', at: now(), phase, text });
        };

        if (!projectId) {
          delta('请在某个项目内使用 /plan：计划需要保存到该项目的 .trae/documents 目录。');
          finalStatus = 'error';
          return;
        }
        if (!command.request) {
          delta(PLAN_USAGE);
          finalStatus = 'done';
          return;
        }
        const pending = this.deps.store
          .get(req.sessionId)
          ?.messages.find((item) => item.id !== assistant.id && item.role === 'assistant' && item.plan?.phase === 'awaiting-approval');
        if (pending?.plan) {
          delta(`上一条计划仍在等待批准：${pending.plan.path}\n请先批准或拒绝，再发起新的 /plan。`);
          finalStatus = 'error';
          return;
        }

        const planPath = planDocumentPath(workspace, command.request);
        const pack = this.deps.pack();
        const pluginIds = req.attachments.map((item) => item.pluginId).filter((id): id is string => Boolean(id));
        const planTools = this.withCapabilityGuard(toolsFor(pack, {
          app: true,
          native: this.deps.nativeTools(),
          extra: [
            ...this.deps.mcpTools(),
            ...integrationAgentTools(pluginIds, this.deps.pluginStatuses(), this.deps.runIntegration),
          ],
          skills: this.deps.skills(),
        }));
        const baseIo = {
          isTTY: false,
          print: (text: string) => {
            if (text.startsWith('[!]') || text.startsWith('[警告]')) {
              emit({ type: 'notice', at: now(), level: 'warning', text });
            }
          },
          ask: (question: string) => this.deps.ask(question, base),
          close: () => {},
        };
        const role = pack ? `${personaName} · ${pack.displayName} 创作助理` : `${personaName} 创作助理`;
        const history = this.prepareHistory(req.sessionId, assistant.runId);
        const repoMap = buildRepoMap(workspace);
        const maxOutput = this.deps.config(workspace).maxOutput;
        const appBridge = async (action: string, params: Record<string, unknown>): Promise<string> => {
          const result = await this.deps.bus.run(action, params, this.deps.actionHost(() => {}));
          return JSON.stringify(result, null, 2);
        };
        const researchCtx: ToolContext = {
          root: workspace,
          approval: new Approval('ask', (question) => this.deps.ask(question, base)),
          readOnly: true,
          maxOutput,
          readCache: new Map(),
          pack,
          box3d: this.deps.box3d,
          vision: this.deps.vision,
          mediaKit: this.deps.mediaKit,
          editKit: this.deps.editKit,
          notify: this.deps.notify,
          web: this.deps.web?.(),
          signal: controller.signal,
          app: appBridge,
        };

        const research = async (instruction: string, repair: string[]) =>
          trackGuard(await runAgent({
            cfg: this.agentConfig(workspace, req.model, req.thinking),
            io: baseIo,
            ctx: researchCtx,
            tools: planTools,
            role,
            task: [
              PLAN_RESEARCH_PROMPT,
              `需求：${command.request}`,
              `项目目录：${workspace}`,
              instruction ? `用户对上一版计划的修改意见：${instruction}` : '',
              repair.length ? planRepairPrompt(repair) : '',
            ].filter(Boolean).join('\n\n'),
            history,
            repoMap: this.repoMapFor(req.sessionId, repoMap),
            verify: null,
            skills: this.deps.skills().enabledText(),
            signal: controller.signal,
            onEvent: (event) => {
              if (event.type === 'tool.started') {
                toolCount += 1;
                emit({ ...event, at: event.at || now() });
              } else if (event.type === 'tool.finished') {
                toolMs += event.durationMs;
                emit({ ...event, at: event.at || now() });
              } else if (event.type === 'notice') {
                emit({ ...event, at: event.at || now() });
              }
            },
            onTurn: (record) => {
              turnCount = record.turn;
              this.deps.onTrace?.({ ...record, role: 'assistant', task: req.text });
            },
            onUsage: noteUsage,
          }));

        let instruction = '';
        let approved = false;
        for (let round = 0; round < 3 && !approved; round += 1) {
          setPhase(round === 0 ? 'understand' : 'drafting', round === 0 ? '正在只读调研并起草计划…' : '正在按修改意见更新计划…');
          let result = await research(instruction, []);
          if (result.cancelled || controller.signal.aborted) {
            setPhase('cancelled', '计划任务已取消');
            finalStatus = 'cancelled';
            delta('任务已取消。');
            return;
          }
          if (round === 0 && result.text.includes(NO_PLAN_MARK)) {
            delta(result.text.split(NO_PLAN_MARK).join('').trim() || '该请求不需要改动代码，未生成计划。');
            emit({ type: 'plan.skipped', at: now(), reason: '非编辑类请求' });
            planState = null;
            finalStatus = 'done';
            return;
          }
          if (result.text.includes(SCOPE_CHANGE_MARK)) {
            delta(`调研发现需要扩大范围：\n${result.text.split(SCOPE_CHANGE_MARK).join('').trim()}\n请确认范围后重新发起 /plan。`);
            emit({ type: 'notice', at: now(), level: 'warning', text: '计划范围需要扩大，已停止并等待确认' });
            finalStatus = 'done';
            return;
          }

          let candidate = extractPlanMarkdown(result.text);
          let validation = validatePlanDocument(candidate);
          if (!validation.ok) {
            setPhase('drafting', `计划结构不完整（缺少 ${validation.missing.join('、')}），正在补全一次…`);
            result = await research(instruction, validation.missing);
            if (result.cancelled || controller.signal.aborted) {
              setPhase('cancelled', '计划任务已取消');
              finalStatus = 'cancelled';
              delta('任务已取消。');
              return;
            }
            candidate = extractPlanMarkdown(result.text);
            validation = validatePlanDocument(candidate);
          }
          if (!validation.ok) {
            const missing = validation.missing.join('、');
            setPhase('error', `计划缺少必需小节：${missing}`);
            emit({ type: 'notice', at: now(), level: 'error', text: `计划未通过结构校验，缺少：${missing}` });
            delta(`计划生成失败：缺少 ${missing}，未写入文件，也未进入执行。请补充需求后重试。`);
            finalStatus = 'error';
            return;
          }

          writePlanDocument(workspace, planPath, candidate);
          planExcerpt = candidate.slice(0, 2000);
          planState = { path: planPath, title: planTitle, phase: 'awaiting-approval', attempts: round };
          emit({ type: 'plan.created', at: now(), path: planPath, title: planTitle, excerpt: candidate.slice(0, 800) });
          setPhase('awaiting-approval', '计划已生成，等待批准');
          delta(`计划已生成：${planPath}\n确认后将按计划执行并验证。`);

          const answer = await this.awaitPlanAnswer(
            `计划已生成：${planPath}\n批准后我开始执行；回复 n 放弃；也可直接回复修改意见。`,
            controller,
            base,
            planPath,
          );
          if (answer === null) {
            setPhase('cancelled', '计划任务已取消');
            finalStatus = 'cancelled';
            delta(`任务已取消，计划已保留：${planPath}`);
            return;
          }
          const verdict = this.classifyPlanAnswer(answer);
          if (verdict === 'approve') {
            emit({ type: 'plan.approval', at: now(), decision: 'approve' });
            approved = true;
            break;
          }
          if (verdict === 'deny') {
            emit({ type: 'plan.approval', at: now(), decision: 'deny' });
            setPhase('done', '已取消执行，计划已保留');
            delta('已取消执行。计划文件保留，可稍后再处理。');
            finalStatus = 'done';
            return;
          }
          instruction = answer;
          emit({ type: 'plan.approval', at: now(), decision: 'deny', instruction: answer });
          setPhase('drafting', '已收到修改意见，正在更新计划…');
        }

        if (!approved) {
          delta('计划修改轮次过多，已停止。请简化需求后重新发起 /plan。');
          finalStatus = 'error';
          return;
        }

        setPhase('executing', '已批准，开始按计划执行并验证…');
        const execute = trackGuard(await runAgent({
          cfg: this.agentConfig(workspace, req.model, req.thinking),
          io: baseIo,
          ctx: {
            root: workspace,
            approval: new Approval(req.permission === 'manual' ? 'ask' : 'auto', (question) => this.deps.ask(question, base)),
            readOnly: false,
            maxOutput,
            pack,
            box3d: this.deps.box3d,
            vision: this.deps.vision,
            mediaKit: this.deps.mediaKit,
          editKit: this.deps.editKit,
          notify: this.deps.notify,
          web: this.deps.web?.(),
            signal: controller.signal,
            app: appBridge,
          },
          tools: planTools,
          role,
          task: planExecutePrompt(planPath, planExcerpt),
          history,
          repoMap: this.repoMapFor(req.sessionId, repoMap),
          verify: null,
          skills: this.deps.skills().enabledText(),
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === 'delta') {
              delta(event.text);
            } else if (event.type === 'tool.started') {
              toolCount += 1;
              emit({ ...event, at: event.at || now() });
            } else if (event.type === 'tool.finished') {
              toolMs += event.durationMs;
              emit({ ...event, at: event.at || now() });
            } else if (event.type === 'notice') {
              emit({ ...event, at: event.at || now() });
            }
          },
          onTurn: (record) => {
            turnCount = record.turn;
            this.deps.onTrace?.({ ...record, role: 'assistant', task: req.text });
          },
          onUsage: noteUsage,
        }));
        const executed = `${execute.text || ''}\n${content}`;
        if (executed.includes(SCOPE_CHANGE_MARK)) {
          setPhase('awaiting-approval', '执行中发现需要扩大范围，已暂停');
          emit({ type: 'notice', at: now(), level: 'warning', text: '执行检测到范围变更，已按约定停止' });
          delta('执行已暂停：检测到需要扩大计划范围。\n请确认后重新发起 /plan，或说明新范围。');
          finalStatus = 'done';
          return;
        }
        if (execute.cancelled || controller.signal.aborted) {
          setPhase('cancelled', '执行已取消');
          finalStatus = 'cancelled';
          delta('任务已取消。');
          return;
        }
        if (!execute.ok) {
          setPhase('error', '执行未通过，请查看执行过程');
          finalStatus = 'error';
          if (!content) delta(execute.text || '计划执行失败。');
          return;
        }
        setPhase('done', '计划已执行完成');
        finalStatus = 'done';
        if (!content) delta(execute.text || '计划执行完成。');
      };

      /** 全崽编排：拆解 → 批准 → 严格串行执行 → 汇总。 */
      const runAgentFlow = async (command: AgentCommand): Promise<void> => {
        const now = (): string => new Date().toISOString();
        const task = command.task.trim();
        if (!task) {
          delta(AGENT_USAGE);
          finalStatus = 'done';
          return;
        }
        if (!projectId) {
          delta('请在某个项目内使用 /agent：编排需要在项目工作区里读写文件。');
          finalStatus = 'error';
          return;
        }

        let steps: AgentStep[] = [];
        const stepViews = (): AssistantAgentStepView[] =>
          steps.map((step) => ({
            id: step.id,
            index: step.index,
            title: step.title,
            status: step.status,
            ...(step.summary ? { summary: step.summary } : {}),
            ...(step.durationMs ? { durationMs: step.durationMs } : {}),
          }));
        const syncState = (phase: AssistantAgentInfo['phase']): void => {
          agentState = {
            task,
            phase,
            steps: stepViews(),
            ...(agentState?.totalMs ? { totalMs: agentState.totalMs } : {}),
            ...(agentState?.verified ? { verified: agentState.verified } : {}),
          };
        };
        const emitStep = (step: AgentStep): void => {
          emit({
            type: 'agent.step',
            at: now(),
            stepId: step.id,
            index: step.index,
            total: steps.length,
            status: step.status,
            title: step.title,
            ...(step.summary ? { summary: step.summary } : {}),
            ...(step.durationMs ? { durationMs: step.durationMs } : {}),
          });
        };
        const awaitAgentAnswer = async (question: string): Promise<string | null> => {
          if (controller.signal.aborted) return null;
          const aborted = new Promise<null>((resolve) => {
            controller.signal.addEventListener('abort', () => resolve(null), { once: true });
          });
          const answer = await Promise.race([
            this.deps.ask(question, { ...base, kind: 'agent-plan-approval' }),
            aborted,
          ]);
          return answer === null ? null : String(answer ?? '');
        };

        const cfg = this.agentConfig(workspace, req.model, req.thinking);
        const pack = this.deps.pack();
        const agentIo = {
          isTTY: false,
          print: (text: string): void => {
            if (text.startsWith('[!]') || text.startsWith('[警告]')) {
              emit({ type: 'notice', at: now(), level: 'warning', text });
            }
          },
          ask: (question: string) => this.deps.ask(question, base),
          close: (): void => {},
        };
        const repoMap = buildRepoMap(workspace);
        const role = pack ? `${personaName} · ${pack.displayName} 创作助理` : `${personaName} 创作助理`;
        const tools = this.withCapabilityGuard(toolsFor(pack, {
          app: true,
          native: this.deps.nativeTools(),
          extra: [
            ...this.deps.mcpTools(),
            ...integrationAgentTools(
              req.attachments.map((item) => item.pluginId).filter((id): id is string => Boolean(id)),
              this.deps.pluginStatuses(),
              this.deps.runIntegration,
            ),
          ],
          skills: this.deps.skills(),
        }));
        const execCtx: ToolContext = {
          root: workspace,
          approval: new Approval(req.permission === 'manual' ? 'ask' : 'auto', (question) => this.deps.ask(question, base)),
          readOnly: false,
          maxOutput: cfg.maxOutput,
          readCache: new Map(),
          pack,
          box3d: this.deps.box3d,
          vision: this.deps.vision,
          mediaKit: this.deps.mediaKit,
          editKit: this.deps.editKit,
          notify: this.deps.notify,
          web: this.deps.web?.(),
          signal: controller.signal,
          app: async (action: string, params: Record<string, unknown>) => {
            const result = await this.deps.bus.run(action, params, this.deps.actionHost(() => {}));
            return JSON.stringify(result, null, 2);
          },
        };

        // 1) 拆解：复用 orchestrator 的规划器，失败按校验意见重试一次
        syncState('decomposing');
        let repairNote = '';
        for (let round = 0; round < 2; round += 1) {
          const subtasks = await planTask(cfg, agentIo, repairNote ? `${task}\n\n上一版拆解不合格：${repairNote}` : task, repoMap, pack);
          const candidate = toAgentSteps(subtasks);
          const validation = validateAgentPlan(candidate);
          if (validation.ok) {
            steps = candidate;
            break;
          }
          repairNote = validation.reason;
        }
        if (!steps.length) {
          // 拆解不合格：整体作为一步执行，保证任务不被丢掉
          steps = toAgentSteps([{ title: task.slice(0, 40), instruction: task }]);
          emit({ type: 'notice', at: now(), level: 'warning', text: '拆解未通过校验，已按单步执行' });
        }

        emit({ type: 'agent.plan', at: now(), task, steps: stepViews() });
        syncState('awaiting-approval');
        delta(`全崽把这件事拆成 ${steps.length} 步：\n${steps.map((s) => `${s.index}. ${s.title}`).join('\n')}\n确认后按顺序执行，也可以在对话里直接回修改意见。`);

        // 2) 批准闸门
        const answer = await awaitAgentAnswer(
          `编排计划（${steps.length} 步）已生成，批准后全崽开始逐步执行；回复 n 放弃。`,
        );
        if (answer === null) {
          syncState('cancelled');
          finalStatus = 'cancelled';
          delta('任务已取消，未执行任何步骤。');
          return;
        }
        const verdict = this.classifyPlanAnswer(answer);
        if (verdict === 'deny') {
          syncState('cancelled');
          finalStatus = 'cancelled';
          delta('已按你的意思停下，没有执行任何步骤。');
          return;
        }
        if (verdict === 'revise') {
          repairNote = `用户修改意见：${answer}`;
          const subtasks = await planTask(cfg, agentIo, `${task}\n\n${repairNote}`, repoMap, pack);
          const candidate = toAgentSteps(subtasks);
          if (validateAgentPlan(candidate).ok) {
            steps = candidate;
            emit({ type: 'agent.plan', at: now(), task, steps: stepViews() });
            delta(`已按修改意见重排为 ${steps.length} 步，继续执行。`);
          }
        }

        // 3) 严格串行执行
        syncState('executing');
        const startedAll = Date.now();
        let failed = false;
        let wroteFiles = false;
        /** 前序步骤结论：后续步只带这些结论，不再回灌完整历史（D3） */
        const priorConclusions: string[] = [];
        for (const step of steps) {
          if (controller.signal.aborted) {
            step.status = 'failed';
            syncState('cancelled');
            emitStep(step);
            finalStatus = 'cancelled';
            delta('任务已取消，剩余步骤未执行。');
            return;
          }
          step.status = 'running';
          syncState('executing');
          emitStep(step);
          const stepStarted = Date.now();
          // 第 1 步需要完整会话上下文；后续步改由「前序结论 + 最近一轮对话」承接，省掉重复注入
          const stepHistory = step.index === 1
            ? this.prepareHistory(req.sessionId, assistant.runId)
            : this.prepareHistory(req.sessionId, assistant.runId).slice(-2);
          const result = trackGuard(await runAgent({
            cfg: { ...cfg, maxTurns: Math.min(Number(cfg.maxTurns) || 40, 40) },
            io: agentIo,
            ctx: execCtx,
            tools,
            role,
            task: [
              `你是「${personaName}」的多步编排执行者，现在只做第 ${step.index}/${steps.length} 步。`,
              `整件事：${task}`,
              priorConclusions.length ? `已完成的前序步骤（可直接引用，不要重做）：\n${priorConclusions.join('\n')}` : '',
              `本步目标：${step.title}`,
              `本步要求：${step.instruction}`,
              prefetchKnowledge(pack, `${step.title}\n${step.instruction}`),
              '只完成本步，不要越界处理其它步骤；结束时用一句话说明本步产物。',
            ]
              .filter(Boolean)
              .join('\n'),
            history: stepHistory,
            repoMap: this.repoMapFor(req.sessionId, repoMap),
            verify: null,
            skills: this.deps.skills().enabledText(),
            signal: controller.signal,
            onEvent: (event) => {
              if (event.type === 'tool.started') {
                toolCount += 1;
                wroteFiles = wroteFiles || event.name !== 'read_file' && event.name !== 'list_dir';
                emit({ ...event, at: event.at || now() });
              } else if (event.type === 'tool.finished') {
                toolMs += event.durationMs;
                emit({ ...event, at: event.at || now() });
              } else if (event.type === 'notice') {
                emit({ ...event, at: event.at || now() });
              }
            },
            onTurn: (record) => {
              turnCount = record.turn;
              this.deps.onTrace?.({ ...record, role: 'assistant', task });
            },
            onUsage: noteUsage,
          }));
          step.durationMs = Date.now() - stepStarted;
          step.status = result.cancelled || controller.signal.aborted ? 'failed' : result.ok ? 'done' : 'failed';
          step.summary = (result.text || '').trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 160) || (result.ok ? '已完成' : '未完成');
          emitStep(step);
          if (step.status === 'done') priorConclusions.push(`${step.index}. ${step.title}：${step.summary}`);
          if (step.status === 'failed') {
            failed = true;
            syncState('error');
            emit({ type: 'agent.error', at: now(), stepId: step.id, text: step.summary });
            finalStatus = result.cancelled ? 'cancelled' : 'error';
            delta(`第 ${step.index} 步没有完成：${step.summary}\n后续 ${steps.length - step.index} 步未执行。`);
            return;
          }
        }

        // 4) 有写操作时跑一次验证
        let verified: 'pass' | 'fail' | 'skipped' = 'skipped';
        if (wroteFiles && !failed) {
          syncState('verifying');
          const command = detectVerifyCommand(workspace);
          if (command) {
            const verifyResult = await runVerification(workspace, command, agentIo, cfg.maxOutput);
            verified = verifyResult.ok ? 'pass' : 'fail';
            if (!verifyResult.ok) emit({ type: 'notice', at: now(), level: 'warning', text: '验证未通过，请查看输出' });
          }
        }

        const totalMs = Date.now() - startedAll;
        // 编排流程的步骤就是中期任务步骤，直接落进记忆：多步任务最怕「做到第几步」丢失
        trackTask(memory, {
          sessionId: req.sessionId,
          title: req.text,
          steps: steps.map((item) => ({
            name: item.title,
            status: item.status === 'done' ? 'done' : item.status === 'running' ? 'doing' : 'pending',
          })),
          status: failed ? 'active' : 'done',
        });
        agentState = { task, phase: 'done', steps: stepViews(), totalMs, verified };
        emit({ type: 'agent.done', at: now(), totalMs, verified });
        if (!content) {
          delta(
            [
              `${personaName} 已按 ${steps.length} 步完成（${(totalMs / 1000).toFixed(1)}s）。`,
              ...steps.map((s) => `${s.status === 'done' ? '✓' : '✕'} ${s.title}${s.summary ? `：${s.summary}` : ''}`),
              verified === 'skipped' ? '未检测到验证命令，跳过自动验证。' : verified === 'pass' ? '验证通过。' : '验证未通过，详见上方输出。',
            ].join('\n'),
          );
        }
        finalStatus = 'done';
      };

      const planCommand = parsePlanCommand(req.text);
      const agentCommand = parseAgentCommand(req.text);
      const autoAgent =
        !planCommand && !agentCommand && shouldAutoUpgrade(req.text, { attachmentCount: req.attachments.length });
      const parsed = planCommand || agentCommand || autoAgent ? null : this.deps.hermes.parse(req.text);
      const needsShot = parsed && ['timeline.addTransition', 'timeline.moveClip', 'timeline.setClipDuration'].includes(parsed.action);
      if (planCommand) {
        await runPlanFlow(planCommand);
      } else if (agentCommand) {
        await runAgentFlow(agentCommand);
      } else if (autoAgent) {
        emit({ type: 'notice', at: new Date().toISOString(), level: 'info', text: '识别为多步任务，已切换到编排模式' });
        await runAgentFlow({ task: req.text });
      } else if (parsed && (!needsShot || parsed.args.shot !== undefined)) {
        if (controller.signal.aborted) throw new Error('任务已取消');
        const callId = newId();
        const callStarted = Date.now();
        toolCount = 1;
        emit({ type: 'tool.started', at: new Date().toISOString(), callId, name: parsed.action, args: parsed.args });
        const result = await this.deps.hermes.dispatch(req.text, projectId, this.deps.actionHost(() => {}));
        toolMs = Date.now() - callStarted;
        const resultText = result.result?.summary || result.error || (result.ok ? '动作已执行' : '动作执行失败');
        emit({
          type: 'tool.finished', at: new Date().toISOString(), callId, ok: result.ok,
          output: resultText, durationMs: toolMs,
        });
        delta(resultText);
        finalStatus = result.ok ? 'done' : 'error';
      } else {
        const cfg = this.agentConfig(workspace, req.model, req.thinking);

        const pack = this.deps.pack();
        // 五级触发：先判本轮该带多少专家内容；第 5 级（与创作无关）直接摘掉专家团工具，
        // 避免每次闲聊都背着一整套剧组工具与提示词。
        // C4：包没变、话没变的时候，预读与岗位判定直接复用上一轮的结果
        // （编排拆解 → 每步执行 → 补校验会把同一段话反复送进来）
        const cacheKey = packCacheKey(pack);
        const prefetch = this.injectCache.prefetch(req.sessionId, cacheKey, req.text, () => prefetchKnowledge(pack, req.text));
        const route = this.injectCache.route(req.sessionId, cacheKey, req.text, () => routeRole(pack, req.text, Boolean(prefetch)));
        const selectedPlugins = req.attachments.map((item) => item.pluginId).filter((id): id is string => Boolean(id));
        // 工具面装配收敛到 buildToolSurface：与门禁共用同一份实现，避免两边漂移
        const surface = buildToolSurface(req.text, route.level, {
          pack,
          nativeTools: this.deps.nativeTools(),
          extra: [
            ...this.deps.mcpTools(),
            ...integrationAgentTools(selectedPlugins, this.deps.pluginStatuses(), this.deps.runIntegration),
          ],
          skills: this.deps.skills(),
        });
        const { scene, visualLook, capability, packWeak } = surface;
        // 不再按 L5 把专家包整包摘掉：摘掉后模型连「列出岗位/查知识库」都做不到，
        // 实测表现为「22/30 条能力一条都调不了」；这里只标注弱相关。
        const effectivePack = pack;
        const tools = this.withCapabilityGuard(surface.tools);
        const cacheStats = this.injectCache.stats();
        console.log(`[assistant] 场景=${scene.scene}（${scene.reason}）路由=L${route.level}（${route.reason}）包=${packWeak ? '弱相关' : '相关'} 工具=${tools.length} 能力=${capability.overview ? '总览' : (capability.groups.join('+') || '无')} 注入缓存=${cacheStats.hits}命中/${cacheStats.misses}未命中`);
        // 工具面留痕：能力"看不见"的问题只能靠这个复现，光有数量看不出少了哪个
        this.traceToolSurface(workspace, {
          runId: base.runId,
          text: req.text,
          scene: scene.scene,
          level: route.level,
          groups: capability.groups,
          overview: capability.overview,
          visualLook,
          packWeak,
          count: tools.length,
          names: tools.map((tool) => tool.schema?.function?.name ?? '').filter(Boolean),
        });
        const io = {
          isTTY: false,
          print: (text: string) => {
            if (text.startsWith('[!]') || text.startsWith('[警告]')) {
              emit({ type: 'notice', at: new Date().toISOString(), level: 'warning', text });
            }
          },
          ask: (question: string) => this.deps.ask(question, base),
          close: () => {},
        };
        const ctx: ToolContext = {
          root: workspace,
          approval: new Approval(req.permission === 'manual' ? 'ask' : 'auto', (question) => this.deps.ask(question, base)),
          readOnly: false,
          maxOutput: cfg.maxOutput,
          readCache: new Map(),
          pack: effectivePack,
          box3d: this.deps.box3d,
          vision: this.deps.vision,
          mediaKit: this.deps.mediaKit,
          editKit: this.deps.editKit,
          notify: this.deps.notify,
          web: this.deps.web?.(),
          signal: controller.signal,
          app: async (action: string, params: Record<string, unknown>) => {
            const result = await this.deps.bus.run(action, params, this.deps.actionHost(() => {}));
            return JSON.stringify(result, null, 2);
          },
        };
        const history = this.prepareHistory(req.sessionId, assistant.runId);
        // 注入顺序：项目记忆（跨会话设定）→ 会话记忆（已确认的事实）→ 岗位（由谁干）→ 知识预读（规范依据）
        // 先给事实再给角色，模型不必在「角色本能」和「用户此前说过的设定」之间自己做取舍；
        // 项目记忆排在最前，因为它是用户手工维护、跨会话最该守的那一层（摘要 ≤1500 字，超出会注明截断）
        const projectMemory = projectMemorySummary(workspace);
        const memoryBlock = memoryBlockFor(this.memory(), req.sessionId, req.text);
        const injected = [projectMemory, memoryBlock, route.block, prefetch].filter(Boolean).join('\n\n');
        const task = `${req.text}\n\n${injected ? `${injected}\n\n` : ''}[本轮引用]\n真实引用清单位于 ${contextFile}。\n${JSON.stringify(req.attachments, null, 2)}`;
        // P3 校验闭环：记录本轮实际跑过哪些专家包脚本，用于对照岗位的"必跑校验"
        const ranScripts: string[] = [];
        // 本轮真正落盘的文件：写盘成功才算产出，失败或取消的不记
        const wrotePaths: string[] = [];
        const pendingWrite = new Map<string, string>();
        const requiredScripts = requiredGates(route.roleId);
        const runOnce = async (taskText: string) => trackGuard(await runAgent({
          cfg,
          io,
          ctx,
          tools,
          role: effectivePack ? `${personaName} · ${effectivePack.displayName} 创作助理` : `${personaName} 创作助理`,
          task: taskText,
          history,
          repoMap: this.repoMapFor(req.sessionId, buildRepoMap(workspace)),
          verify: null,
          skills: this.deps.skills().enabledText(),
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === 'delta') {
              delta(event.text);
            } else if (event.type === 'tool.started') {
              if (event.name === 'run_pack_script') {
                const script = String((event.args as Record<string, unknown> | undefined)?.script ?? '');
                if (script) ranScripts.push(script);
              }
              const target = writeTarget(event.name, event.args as Record<string, unknown> | undefined);
              if (target) pendingWrite.set(event.callId, target);
              toolCount += 1;
              emit({ ...event, at: event.at || new Date().toISOString() });
            } else if (event.type === 'tool.finished') {
              toolMs += event.durationMs;
              const target = pendingWrite.get(event.callId);
              if (event.ok && target) wrotePaths.push(target);
              emit({ ...event, at: event.at || new Date().toISOString() });
            } else if (event.type === 'notice') {
              emit({ ...event, at: event.at || new Date().toISOString() });
            }
          },
          onTurn: (record) => {
            turnCount = record.turn;
            this.deps.onTrace?.({ ...record, role: 'assistant', task: req.text });
          },
          onUsage: noteUsage,
        }));

        let result = await runOnce(task);
        // 命中岗位却没跑它要求的校验：补跑一轮（只补一次，避免无限重试烧钱）
        const missing = missingGates(requiredScripts, ranScripts);
        if (missing.length && !controller.signal.aborted) {
          emit({
            type: 'notice',
            at: new Date().toISOString(),
            level: 'warning',
            text: `交付前缺跑校验：${missing.join('、')}，补跑一轮`,
          });
          result = await runOnce(
            `${task}\n\n[补齐校验] 本轮还缺 ${missing.join('、')}：先调用 run_pack_script 执行，`
            + '不通过就改到通过再交付，不许只解释原因。',
          );
        }
        if (!content && result.text) delta(result.text);
        // 状态落定前写记忆：有产出才推进任务，偏好与决策按用户原话抽取（不调模型）
        this.commitMemory(req.sessionId, req.text, wrotePaths);
        finalStatus = result.cancelled || controller.signal.aborted ? 'cancelled' : result.ok ? 'done' : 'error';
      }
      if (controller.signal.aborted) finalStatus = 'cancelled';
    } catch (error) {
      finalStatus = controller.signal.aborted ? 'cancelled' : 'error';
      const text = controller.signal.aborted ? '任务已取消。' : (error as Error).message;
      emit({ type: 'notice', at: new Date().toISOString(), level: finalStatus === 'cancelled' ? 'info' : 'error', text });
      if (!content) delta(text);
    } finally {
      if (persistTimer) clearTimeout(persistTimer);
      persist();
      const attribution = this.toolAttribution(events);
      this.recordMetrics(req.sessionId, String(base.runId), {
        ttfbMs: firstTokenMs,
        totalMs: Date.now() - startedAt,
        toolMs,
        turns: turnCount,
        toolCount,
        contextPercent: this.contextPercent(req.sessionId),
        tokensPrompt: usageTotal.prompt,
        tokensCompletion: usageTotal.completion,
        tokensTotal: usageTotal.total,
        tokensEstimated: Boolean(usageTotal.estimated),
        tokensCached: usageTotal.cached ?? 0,
        // D5：缓存命中率随 metrics 一起落盘，便于判断前缀缓存是否真的生效
        tokensCachedRate: usageTotal.prompt
          ? Number(((usageTotal.cached ?? 0) / usageTotal.prompt).toFixed(3))
          : 0,
        // D8：按工具归因本轮工具输出体量，定位「哪个工具在吃 token」
        toolTokensTotal: attribution.total,
        toolTokensTop: attribution.top,
        // 防护记账：本轮拦了几次循环、提醒几次、几段工具输出命中注入规则
        loopBlocks: guardTotals.blocks,
        loopWarns: guardTotals.warns,
        injectionHits: guardTotals.injectionHits,
        status: finalStatus,
      });
      this.recordBudget(events);
      // 短期层：本轮原话与回复进内存窗口，超 maxTurns 时由 store 自动蒸馏成事实
      memory.appendTurn(req.sessionId, 'user', req.text);
      if (content) memory.appendTurn(req.sessionId, 'assistant', content);
      const settings = this.deps.store.getSettings();
      this.deps.onRun({ ...base, type: 'run.finished', status: finalStatus, content, usage: usageTotal });
      this.deps.onChanged({ sessionId: req.sessionId });
      this.deps.onNotice?.(settings, finalStatus === 'done' ? 'AI 助手已完成任务' : finalStatus === 'cancelled' ? '任务已取消' : 'AI 助手执行失败');
    }
  }

  /**
   * 每轮结束写记忆（不调模型）
   *
   * 放在 runAgent 返回之后、finalStatus 落定之前：先入库再宣布结果，避免「界面已经显示完成、
   * 记忆却没写进去」的中间态。写盘产出同时进中期任务（步骤 + 产物）与长期事实（artifact）。
   */
  private commitMemory(sessionId: string, text: string, wrotePaths: string[]): void {
    const memory = this.memory();
    if (wrotePaths.length) {
      trackTask(memory, {
        sessionId,
        title: text,
        steps: wrotePaths.map((file) => ({ name: `产出 ${file}`, status: 'done' as const })),
        artifacts: wrotePaths,
      });
    }
    rememberTurn(memory, { sessionId, userText: text, wrotePaths });
  }

  private agentConfig(workspace: string, model: string, thinking: AssistantThinking): Config {
    const cfg = this.deps.config(workspace);
    if (model !== 'auto' && model.trim()) cfg.model = model;
    const preset = THINKING_PRESETS[thinking];
    cfg.maxTurns = this.maxTurnsFor(preset.maxTurns);
    if (preset.reasoningEffort) cfg.reasoningEffort = preset.reasoningEffort;
    cfg.verifyCommand = null;
    return cfg;
  }

  /**
   * 单轮轮次上限（C1）：设置里显式填了就用设置，没填（0/读不到）沿用思考强度的预设值。
   * 设置项没写进 AssistantSettings 类型，是因为它属于「运行参数」而不是助手偏好；
   * store 的 settings 合并是按对象展开的，多出来的键会原样保存，旧版本读到时会被忽略。
   */
  private maxTurnsFor(preset: number): number {
    const raw = (this.deps.store.getSettings() as unknown as Record<string, unknown>).assistantMaxTurns;
    const value = Math.round(Number(raw));
    return Number.isFinite(value) && value > 0 ? Math.min(value, 200) : preset;
  }

  /**
   * 图像接口是否可用（C2）：判定来源与 main.ts 一致（settings.imageKey / apiConfigs.image / 环境变量）。
   * 设置文件读不到时返回 null＝「判断不出来」，此时绝不拦截工具：宁可放过，不可误杀。
   */
  private imageCapability(): boolean | null {
    const file = path.join(this.deps.store.root, 'settings.json');
    let stamp = '';
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return null;
    }
    if (this.capabilityCache && this.capabilityCache.stamp === stamp) return this.capabilityCache.image;
    let image: boolean | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      const configs = raw.apiConfigs as Record<string, { apiKey?: string; baseUrl?: string; path?: string }> | undefined;
      const slot = configs?.image;
      const slotReady = Boolean(
        slot
        && String(slot.apiKey ?? '').trim()
        && (String(slot.baseUrl ?? '').trim() || String(slot.path ?? '').trim()),
      );
      const envKey = String(process.env.AGENT_API_KEY ?? process.env.OPENAI_API_KEY ?? '').trim();
      image = Boolean(String(raw.imageKey ?? '').trim() || envKey) || slotReady;
    } catch {
      image = null;
    }
    this.capabilityCache = { stamp, image };
    return image;
  }

  /**
   * 工具层能力闸门（C2）：缺图像接口时在工具执行前直接返回结构化失败，
   * 避免模型对着「沉默失败」反复重试空转。
   * 只拦「确定需要图像接口」的动作（工作台的批量生分镜图 / 重拍单镜图），其余一律放过；
   * 这里包的是 tool.run 外层，注入扫描与循环防护在 agent.ts 里已先行跑完，不受影响。
   */
  private withCapabilityGuard(tools: AgentTool[]): AgentTool[] {
    const runtime = this;
    return tools.map((tool) => {
      if (tool.schema?.function?.name !== 'studio_action') return tool;
      return {
        ...tool,
        risk: tool.risk,
        async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
          const action = String(args?.action ?? '');
          if ((action === 'board.images' || action === 'board.shotImage') && runtime.imageCapability() === false) {
            throw new Error('未配置图像接口，已跳过；可在设置 → 模型接入 配置');
          }
          return tool.run(args, ctx);
        },
      };
    });
  }

  /** 计划批准闸门：等待用户回答；运行被取消时返回 null。 */
  private async awaitPlanAnswer(
    question: string,
    controller: AbortController,
    base: Record<string, unknown>,
    planPath: string,
  ): Promise<string | null> {
    if (controller.signal.aborted) return null;
    const aborted = new Promise<null>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    const answer = await Promise.race([
      this.deps.ask(question, { ...base, kind: 'plan-approval', planPath }),
      aborted,
    ]);
    return answer === null ? null : String(answer ?? '');
  }

  private classifyPlanAnswer(answer: string): 'approve' | 'deny' | 'revise' {
    const text = answer.trim().toLowerCase();
    if (!text) return 'deny';
    if (/^(y|yes|ok|okay|approve|confirm|批准|同意|执行|继续|可以)$/.test(text)) return 'approve';
    if (/^(n|no|cancel|reject|deny|拒绝|取消|不执行|不要)$/.test(text)) return 'deny';
    return 'revise';
  }

  /**
   * 历史装配（P1 · D4/D8）：
   * - 原话窗口按 **token 预算** 裁剪，不再按「最近 N 条」硬切（此前超出部分直接丢失且不留摘要）；
   * - 被裁掉的旧消息生成 **结构化摘要**：不可遗忘约束单独成块，要点按 token 上限保留尾部；
   * - 上下文承压时窗口减半，给当前任务腾出空间。
   */
  private prepareHistory(sessionId: string, runId?: string): ChatMessage[] {
    const session = this.deps.store.get(sessionId);
    if (!session) return [];
    const settings = this.deps.store.getSettings();
    const eligible = session.messages.filter(
      (message) => message.runId !== runId && message.status === 'done' && message.role !== 'system',
    );
    if (!eligible.length) return session.summary ? [summaryMessage(session.summary)] : [];

    const pressured = this.pressure.get(sessionId) === true;
    // 这里必须严格按预算算：加下限会让小预算的会话永远不压缩（历史总量直接顶满上下文）
    const thresholdTokens = Math.max(1, settings.contextBudget * settings.compactThreshold);
    // 历史只占阈值的一部分，剩下的留给系统提示词、工具 schema、仓库地图与当前任务
    const historyBudget = Math.floor(thresholdTokens * (pressured ? 0.2 : 0.4));
    const maxMessages = Math.max(4, settings.recentMessages * (pressured ? 1 : 2));

    const recent: ChatMessage[] = [];
    let used = 0;
    for (let index = eligible.length - 1; index >= 0 && recent.length < maxMessages; index -= 1) {
      const message = eligible[index];
      const cost = estimateTokens(message.content);
      // 至少保留最近一轮问答，避免预算特别小时把上下文清空
      if (recent.length >= 2 && used + cost > historyBudget) break;
      recent.unshift({ role: message.role as 'user' | 'assistant', content: message.content });
      used += cost;
    }

    const older = eligible.slice(0, eligible.length - recent.length);
    const summary = older.length ? this.buildSummary(session.summary, older) : session.summary;
    if (older.length) this.deps.store.setSummary(sessionId, summary);
    return summary ? [summaryMessage(summary), ...recent] : recent;
  }

  /**
   * 结构化摘要：约束与要点分开，约束不会被要点挤掉，且跨多次压缩累积保留。
   * 上限按字符折算 token（1 token ≈ 4 字节），不再用无脑 slice(-4000)。
   */
  private buildSummary(previous: string, older: Array<{ role: string; content: string }>): string {
    const CONSTRAINTS = /(不要|必须|禁止|务必|只能|别|不允许|不能用)/;
    const constraints: string[] = [];
    const points: string[] = [];
    for (const message of older) {
      const text = message.content.replace(/\s+/g, ' ').trim();
      for (const sentence of text.split(/[。；!?\n]/)) {
        if (CONSTRAINTS.test(sentence)) constraints.push(sentence.trim().slice(0, 120));
      }
      points.push(`${message.role === 'user' ? '用户' : '助手'}：${text.slice(0, 160)}`);
    }
    const uniqueConstraints = [...new Set(constraints)].filter(Boolean).slice(-12);
    const pointBudgetChars = 2400; // ≈600 tokens
    let pointText = points.join('\n');
    if (pointText.length > pointBudgetChars) {
      // 早期事实（项目代号、客户名、约定）和最近进展同样重要：两头都留，中间省略
      const headChars = 1600;
      const tailChars = pointBudgetChars - headChars - 6;
      pointText = `${pointText.slice(0, headChars)}\n……\n${pointText.slice(-tailChars)}`;
    }
    const parts = [
      uniqueConstraints.length ? `【不可遗忘约束】\n${uniqueConstraints.join('\n')}` : '',
      pointText ? `【历史要点】\n${pointText}` : '',
    ].filter(Boolean);
    return parts.join('\n\n') || previous.slice(-2400);
  }

  contextPercent(sessionId: string): number {
    const session = this.deps.store.get(sessionId);
    if (!session) return 0;
    const settings = this.deps.store.getSettings();
    // 优先用接口返回的真实 prompt token 数；没有实测值时退回字符估算
    const measured = this.measuredPrompt.get(sessionId);
    const used = measured && measured > 0
      ? measured
      : estimateTokens(session.messages.map((message) => message.content).join('\n')) + estimateTokens(session.summary);
    return Math.min(100, Math.round((used / Math.max(1, settings.contextBudget)) * 100));
  }

  /** D8：按工具归因本轮工具输出 token（工具名来自 tool.started 的 callId 映射） */
  private toolAttribution(events: AssistantRunEvent[]): { total: number; top: Array<{ name: string; tokens: number }> } {
    const nameByCall = new Map<string, string>();
    const tokensByName = new Map<string, number>();
    for (const event of events) {
      if (event.type === 'tool.started') nameByCall.set(event.callId, event.name);
      else if (event.type === 'tool.finished') {
        const name = nameByCall.get(event.callId) ?? 'unknown';
        tokensByName.set(name, (tokensByName.get(name) ?? 0) + estimateTokens(event.output));
      }
    }
    const top = [...tokensByName.entries()]
      .map(([name, tokens]) => ({ name, tokens }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 5);
    const total = [...tokensByName.values()].reduce((sum, value) => sum + value, 0);
    return { total, top };
  }

  private recordMetrics(sessionId: string, runId: string, metrics: Record<string, unknown>): void {
    const file = path.join(this.deps.store.root, 'assistant', 'metrics.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), sessionId, runId, ...metrics })}\n`, 'utf8');
  }

  private recordBudget(events: AssistantRunEvent[]): void {
    const actions = events.filter((event) => {
      if (event.type !== 'tool.finished' || !event.ok) return false;
      const started = events.find((item) => item.type === 'tool.started' && item.callId === event.callId);
      return started?.type === 'tool.started' && /board\.|export\.video|script\.write|audio/i.test(started.name);
    }).length;
    if (!actions) return;
    const file = path.join(this.deps.store.root, 'assistant', 'budget.json');
    let used = 0;
    try { used = Number(JSON.parse(fs.readFileSync(file, 'utf8')).used) || 0; } catch { /* 首次记录 */ }
    const settings = this.deps.store.getSettings();
    used += actions;
    fs.writeFileSync(file, JSON.stringify({ used, unit: '本地生成预算单位（非计费）' }, null, 2), 'utf8');
    if (settings.budgetReminder && used >= settings.budgetThreshold) {
      this.deps.onNotice?.(settings, `本地生成预算单位已达到 ${used}`);
    }
  }
}

/**
 * 视觉意图：句子里同时出现「看/读/识别」类动词与「图片/画面/视频」类名词。
 * 只做保守判定——宁可漏判（退回原行为）也不要误判（把闲聊变成带工具的重活）。
 */
function wantsVisualLook(text: string): boolean {
  const input = (text || '').trim();
  if (!input) return false;
  const verb = /(看|读|识别|辨认|检查|分析|描述|解读)/.test(input);
  const media = /(图片|图像|画面|截图|视频|影片|成片|mp4|帧)/i.test(input);
  return verb && media;
}

/** 视觉类工具：原生 analyze_* 与 vision MCP 暴露的两个工具（工具名在 schema.function.name 上） */
function isVisionTool(tool: { schema: { function: { name: string } } }): boolean {
  return /vision|analyze_(image|video)|describe_(image|video)/i.test(tool.schema?.function?.name ?? '');
}

/**
 * 纯问答场景的额外工具（2027-01-02 真实反馈）
 *
 * 闲聊不该背一整套工作台工具，但「记住这个锚点」「读一下时间线」「你能做什么」这类请求
 * 不挂对应工具模型就只能回「没这个能力/没实现」。折中做法：
 *   - 视觉意图 → 视觉工具（原有行为）
 *   - 能力意图 → 只挂命中能力组的工具（按工具名前缀收窄，见 route.capabilityGroupOf）
 *   - 总览问法 → 全量能力工具（含看图），因为答案就是这份清单
 * 兜底一律按工具名去重：APP_TOOLS 与 VISION_TOOLS 有重叠，重名会让模型看到两份同名 schema。
 */
function chatExtras(extra: AgentTool[], visualLook: boolean, capability: CapabilityPick): AgentTool[] {
  const picked: AgentTool[] = [];
  // 总览问法（「你能做什么」）的答案本身就是工具清单：必须挂全量工作台动作，
  // 少挂一个模型就漏答一项，实测会被回答成「这些功能没有实现」。
  if (capability.overview) picked.push(...APP_TOOLS);
  if (visualLook) picked.push(...VISION_TOOLS, ...extra.filter(isVisionTool));
  for (const tool of APP_TOOLS) {
    const name = tool.schema?.function?.name ?? '';
    const group = capabilityGroupOf(name);
    // 总览问法把看图/看视频也算一项能力，但只在总览时挂，免得每次闲聊都带视觉 schema
    if (group && capability.groups.includes(group)) picked.push(tool);
    else if (capability.overview && /^analyze_/.test(name)) picked.push(tool);
  }
  const seen = new Set<string>();
  return picked.filter((tool) => {
    const name = tool.schema?.function?.name ?? '';
    if (!name || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/* ── 工具面装配（唯一实现） ──
   为什么抽成导出函数：2027-01-02 的真实问询里，同一个会话的工具数在 10–43 之间波动，
   全崽因此自述「22/30 条能力一条都调不了」，而代码里这些能力全都在。
   装配逻辑必须能被门禁（scripts/verify-tool-surface.mjs）按同一份实现断言，
   否则门禁和运行时各写一套，又会漂移成「门禁绿了、用户还是看不见」。 */

export interface ToolSurfaceDeps {
  pack: Pack | null;
  /** 原生本机能力（截屏/鼠标/键盘/窗口），只有控制场景才挂 */
  nativeTools: AgentTool[];
  /** MCP 工具 + 集成插件工具 */
  extra: AgentTool[];
  skills?: SkillLibrary;
}

export interface ToolSurface {
  tools: AgentTool[];
  scene: ReturnType<typeof decideScene>;
  visualLook: boolean;
  capability: CapabilityPick;
  /** 路由判成与影视创作无关（L5）时只标注弱相关，不再把专家包整包摘掉 */
  packWeak: boolean;
}

export function buildToolSurface(text: string, level: number, deps: ToolSurfaceDeps): ToolSurface {
  const scene = decideScene(text);
  const visualLook = wantsVisualLook(text);
  const capability = capabilityIntent(text);
  const packWeak = level >= 5;
  const tools = toolsFor(deps.pack, {
    // 场景化裁剪：纯问答不带工作台动作与本机控制，创作不带本机控制，
    // 只有明确在说「操作电脑」时才挂原生能力（截屏/鼠标/键盘/窗口）。
    // 注意：纯问答仍会通过 chatExtras 按能力组补挂工作台动作，不是"什么都不挂"。
    app: scene.scene !== 'chat',
    native: scene.scene === 'control' ? deps.nativeTools : [],
    extra: scene.scene === 'chat' ? chatExtras(deps.extra, visualLook, capability) : deps.extra,
    skills: deps.skills,
  });
  return { tools, scene, visualLook, capability, packWeak };
}
