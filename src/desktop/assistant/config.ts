import type { AssistantSettings, AssistantThinking, AssistantThinkingPreset } from './types.js';

export const DEFAULT_ASSISTANT_SETTINGS: AssistantSettings = {
  version: 1,
  activeSessionId: '',
  model: 'auto',
  thinking: 'default',
  permission: 'manual',
  contextBudget: 120000,
  compactThreshold: 0.8,
  recentMessages: 12,
  panelWidth: 420,
  browserVisible: false,
  autoGenerate: { image: false, video: false, audio: false, script: false },
  budgetReminder: true,
  budgetThreshold: 1000,
  keepAwake: true,
  notifications: { system: true, sound: true },
};

export const THINKING_PRESETS: Record<AssistantThinking, AssistantThinkingPreset> = {
  default: { maxTurns: 20 },
  low: { reasoningEffort: 'low', maxTurns: 10 },
  medium: { reasoningEffort: 'medium', maxTurns: 20 },
  high: { reasoningEffort: 'high', maxTurns: 35 },
  extreme: { reasoningEffort: 'high', maxTurns: 50 },
};

export const AUTO_TITLE_MAX_CHARS = 30;
export const MAX_TOOL_OUTPUT_CHARS = 8000;
export const MAX_EVENTS_PER_MESSAGE = 200;
