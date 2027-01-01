import fs from 'node:fs';
import path from 'node:path';
import type { RoleModels } from './router.js';

/** 全崽自己的模型连接配置；与全帧引擎的 apiConfigs 解耦，只做一次性导入 */
export interface QzLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
}

export interface QzSettings {
  llm: QzLlmConfig;
  /** 记录首次从哪个应用导入了连接信息；非空后不再自动导入，避免覆盖用户后来的修改 */
  importedFrom?: string;
  /** 行内补全的能力探测结果：确认不支持后就不再每次白打一次 FIM 请求 */
  completion?: QzCompletionState;
  /** 角色模型：规划 / 编码 / 审查分别用哪个模型，空串表示跟随主模型 */
  roles?: RoleModels;
  /** 长任务完成后是否弹系统通知（默认关，不打扰） */
  notify?: boolean;
}

function normalizeRoles(raw: unknown): RoleModels {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pick = (key: string): string => (typeof value[key] === 'string' ? String(value[key]).trim() : '');
  return { plan: pick('plan'), code: pick('code'), review: pick('review') };
}

export interface QzCompletionState {
  /** null 表示还没探测过 */
  fimSupported: boolean | null;
  checkedAt: string;
  reason: string;
}

/** 对外可见的设置（apiKey 只给打码串，不把原文递给渲染层） */
export interface QzPublicSettings {
  llm: Omit<QzLlmConfig, 'apiKey'>;
  apiKeyMasked: string;
  hasKey: boolean;
  importedFrom?: string;
  roles: RoleModels;
  notify: boolean;
}

export const DEFAULT_LLM: QzLlmConfig = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4.1',
  temperature: 0.2,
};

export function settingsPath(dir: string): string {
  return path.join(dir, 'settings.json');
}

function normalizeCompletion(raw: unknown): QzCompletionState {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const supported = value.fimSupported;
  return {
    fimSupported: typeof supported === 'boolean' ? supported : null,
    checkedAt: typeof value.checkedAt === 'string' ? value.checkedAt : '',
    reason: typeof value.reason === 'string' && value.reason ? value.reason : '尚未探测',
  };
}

function normalizeLlm(raw: unknown): QzLlmConfig {
  const llm = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const baseUrl = typeof llm.baseUrl === 'string' && llm.baseUrl.trim() ? llm.baseUrl.trim() : DEFAULT_LLM.baseUrl;
  const model = typeof llm.model === 'string' && llm.model.trim() ? llm.model.trim() : DEFAULT_LLM.model;
  return {
    // 统一去掉尾部斜杠与可能粘上的接口路径，内部一律按「baseUrl + /chat/completions」拼接
    baseUrl: baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, ''),
    apiKey: typeof llm.apiKey === 'string' ? llm.apiKey : '',
    model,
    temperature: Number.isFinite(Number(llm.temperature)) ? Number(llm.temperature) : DEFAULT_LLM.temperature,
  };
}

export function readQzSettings(dir: string): QzSettings {
  const file = settingsPath(dir);
  if (!fs.existsSync(file)) return { llm: { ...DEFAULT_LLM }, completion: normalizeCompletion(null), roles: normalizeRoles(null), notify: false };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    return {
      ...raw,
      llm: normalizeLlm(raw.llm),
      completion: normalizeCompletion(raw.completion),
      roles: normalizeRoles(raw.roles),
      notify: raw.notify === true,
    } as QzSettings;
  } catch {
    // 文件损坏时不抛错也不删用户数据，回退默认值；下次保存会整体重写
    return { llm: { ...DEFAULT_LLM }, completion: normalizeCompletion(null), roles: normalizeRoles(null), notify: false };
  }
}

export function writeQzSettings(dir: string, patch: Partial<QzSettings>): QzSettings {
  const current = readQzSettings(dir);
  const next: QzSettings = {
    ...current,
    ...patch,
    llm: normalizeLlm({ ...current.llm, ...(patch.llm ?? {}) }),
    completion: patch.completion ? normalizeCompletion(patch.completion) : current.completion,
    roles: patch.roles ? normalizeRoles({ ...current.roles, ...patch.roles }) : current.roles,
    notify: patch.notify === undefined ? current.notify : patch.notify === true,
  };
  fs.mkdirSync(dir, { recursive: true });
  const file = settingsPath(dir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

/** 只露头尾，够用户确认「填的是哪把钥匙」，不泄漏全文 */
export function maskKey(key: string): string {
  if (!key) return '';
  return `${key.slice(0, 3)}***${key.slice(-4)}`;
}

export function publicSettings(s: QzSettings): QzPublicSettings {
  const { apiKey, ...rest } = s.llm;
  return {
    llm: rest,
    apiKeyMasked: maskKey(apiKey),
    hasKey: apiKey.length > 0,
    importedFrom: s.importedFrom,
    roles: normalizeRoles(s.roles),
    notify: s.notify === true,
  };
}

/**
 * 首次启动时从全帧引擎（%APPDATA%\mCodex\settings.json 的 apiConfigs.llm）拷一次连接信息。
 * 已导入过就直接返回失败原因，不覆盖——用户后续在全崽里改的 Key 优先。
 */
export function importLlmFromQuanFrame(appDataDir: string, targetDir: string): { ok: boolean; reason?: string } {
  const current = readQzSettings(targetDir);
  if (current.importedFrom) return { ok: false, reason: '已经导入过，不再覆盖' };
  const src = path.join(appDataDir, 'mCodex', 'settings.json');
  if (!fs.existsSync(src)) return { ok: false, reason: '没找到全帧引擎的配置文件' };
  try {
    const raw = JSON.parse(fs.readFileSync(src, 'utf8')) as Record<string, unknown>;
    const configs = raw.apiConfigs as Record<string, unknown> | undefined;
    const llm = configs?.llm as Record<string, unknown> | undefined;
    if (!llm || typeof llm !== 'object') return { ok: false, reason: '全帧引擎里没有配置过文本模型' };
    const baseUrl = String(llm.baseUrl ?? '').trim();
    const apiKey = String(llm.apiKey ?? '').trim();
    if (!baseUrl || !apiKey) return { ok: false, reason: '全帧引擎的文本模型缺少 baseUrl 或 apiKey' };
    writeQzSettings(targetDir, {
      llm: { ...current.llm, baseUrl, apiKey, model: String(llm.model ?? '').trim() || current.llm.model },
      importedFrom: 'mCodex',
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `读取配置失败：${(err as Error).message}` };
  }
}
