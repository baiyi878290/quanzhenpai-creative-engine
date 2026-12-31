export type AssistantRole = 'user' | 'assistant' | 'system';
export type AssistantMessageStatus = 'done' | 'running' | 'cancelled' | 'error';
export type AssistantThinking = 'default' | 'low' | 'medium' | 'high' | 'extreme';
export type AssistantReasoningEffort = 'low' | 'medium' | 'high';
export type AssistantPermission = 'manual' | 'auto' | 'full';

export interface AssistantSession {
  id: string;
  title: string;
  projectId?: string;
  createdAt: string;
  updatedAt: string;
  summary: string;
  messages: AssistantMessage[];
  /** 手工重命名后锁定，后续首条用户消息不再覆盖标题。 */
  titleLocked?: boolean;
}

/** 计划模式阶段：理解 → 起草 → 待批准 → 执行 → 结束。 */
export type AssistantPlanPhase =
  | 'understand'
  | 'drafting'
  | 'awaiting-approval'
  | 'executing'
  | 'done'
  | 'cancelled'
  | 'error'
  | 'skipped';

export interface AssistantPlanInfo {
  path: string;
  title: string;
  phase: AssistantPlanPhase;
  /** 因结构不完整重试的次数，最多 1 次 */
  attempts: number;
}

export interface AssistantMessage {
  id: string;
  runId?: string;
  role: AssistantRole;
  content: string;
  status: AssistantMessageStatus;
  createdAt: string;
  model?: string;
  attachments: AssistantAttachment[];
  events: AssistantRunEvent[];
  /** 计划模式产物；普通消息不含该字段 */
  plan?: AssistantPlanInfo;
  /** 全崽编排产物；普通消息不含该字段 */
  agent?: AssistantAgentInfo;
  /** 本次运行实际消耗的 token（接口返回真实 usage，缺省为估算值） */
  usage?: AssistantUsage;
}

export interface AssistantUsage {
  prompt: number;
  completion: number;
  total: number;
  /** 接口未返回 usage，数值由字符估算得到 */
  estimated?: boolean;
  /** 命中服务商前缀缓存的输入 token */
  cached?: number;
}

/** 编排阶段：拆解 → 待批准 → 执行 → 验证 → 结束 */
export type AssistantAgentPhase =
  | 'decomposing'
  | 'awaiting-approval'
  | 'executing'
  | 'verifying'
  | 'done'
  | 'cancelled'
  | 'error';

export interface AssistantAgentStepView {
  id: string;
  index: number;
  title: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  summary?: string;
  durationMs?: number;
}

export interface AssistantAgentInfo {
  task: string;
  phase: AssistantAgentPhase;
  steps: AssistantAgentStepView[];
  totalMs?: number;
  verified?: 'pass' | 'fail' | 'skipped';
}

export interface AssistantAttachment {
  id: string;
  kind: 'file' | 'folder' | 'asset' | 'node' | 'plugin' | 'director';
  name: string;
  path?: string;
  nodeId?: string;
  pluginId?: string;
  meta?: Record<string, string | number | boolean>;
}

export type AssistantRunEvent =
  | { type: 'delta'; at: string; text: string }
  | { type: 'tool.started'; at: string; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool.finished'; at: string; callId: string; ok: boolean; output: string; durationMs: number }
  | { type: 'notice'; at: string; level: 'info' | 'warning' | 'error'; text: string }
  | { type: 'plan.stage'; at: string; phase: AssistantPlanPhase; text: string }
  | { type: 'plan.created'; at: string; path: string; title: string; excerpt: string }
  | { type: 'plan.approval'; at: string; decision: 'approve' | 'deny'; instruction?: string }
  | { type: 'plan.skipped'; at: string; reason: string }
  | { type: 'agent.plan'; at: string; task: string; steps: AssistantAgentStepView[] }
  | {
      type: 'agent.step';
      at: string;
      stepId: string;
      index: number;
      total: number;
      status: AssistantAgentStepView['status'];
      title: string;
      summary?: string;
      durationMs?: number;
    }
  | { type: 'agent.done'; at: string; totalMs: number; verified: 'pass' | 'fail' | 'skipped' }
  | { type: 'agent.error'; at: string; stepId?: string; text: string };

export interface AssistantAutoGenerateSettings {
  image: boolean;
  video: boolean;
  audio: boolean;
  script: boolean;
}

export interface AssistantNotificationSettings {
  system: boolean;
  sound: boolean;
}

export interface AssistantSettings {
  version: 1;
  activeSessionId: string;
  /** 助手身份名，默认「全崽」；仅用于提示词角色与卡片文案 */
  assistantName?: string;
  model: string;
  thinking: AssistantThinking;
  permission: AssistantPermission;
  contextBudget: number;
  compactThreshold: number;
  recentMessages: number;
  panelWidth: number;
  browserVisible: boolean;
  autoGenerate: AssistantAutoGenerateSettings;
  budgetReminder: boolean;
  budgetThreshold: number;
  keepAwake: boolean;
  notifications: AssistantNotificationSettings;
}

export interface AssistantThinkingPreset {
  reasoningEffort?: AssistantReasoningEffort;
  maxTurns: number;
}

export interface AssistantCreateInput {
  projectId?: string;
  title?: string;
}

export type AssistantMessageInput = Pick<AssistantMessage, 'role' | 'content'> &
  Partial<Omit<AssistantMessage, 'role' | 'content'>>;

export type AssistantMessagePatch = Partial<Omit<AssistantMessage, 'id' | 'createdAt'>>;

export type AssistantSettingsPatch = Partial<Omit<AssistantSettings, 'autoGenerate' | 'notifications'>> & {
  autoGenerate?: Partial<AssistantAutoGenerateSettings>;
  notifications?: Partial<AssistantNotificationSettings>;
};
