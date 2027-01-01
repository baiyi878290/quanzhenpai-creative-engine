/**
 * 异步通知出口（主进程侧）
 *
 * 为什么单独一个文件：导出完成、素材导入完成、Agent 主动提醒这三件事都要"告诉用户"，
 * 但三个调用点原本各写一份 new Notification(...)，声音/文案/降级规则迟早会分叉。
 * 这里收成一条出口：一份 payload → 渲染层事件 + 系统通知，两条路互相不阻塞。
 *
 * 三条约束：
 * 1. 复用现有事件通道（CH_EVENT.assistantRun 上的 assistant.notice），不新造通道；
 * 2. 系统通知失败一律静默降级——通知本身失败不能把导出/导入的返回值带崩；
 * 3. 内存里留最近 N 条，出了问题能核对"到底发过什么"，而不是只能翻 console。
 */
import { CH_EVENT } from './bridge/channels.js';

export type NoticeLevel = 'info' | 'success' | 'warning' | 'error';

export const NOTICE_LEVELS: NoticeLevel[] = ['info', 'success', 'warning', 'error'];

export interface NoticeInput {
  title?: string;
  message: string;
  level?: NoticeLevel;
  /** 来源标记（export / import / agent / delivery），便于事件日志里区分是谁发的 */
  source?: string;
  /** 是否伴随提示音；默认跟随设置 */
  sound?: boolean;
  /** 只推渲染层、不弹系统通知（系统通知不可用时的兜底档） */
  silent?: boolean;
}

export interface NoticePayload {
  id: string;
  at: string;
  level: NoticeLevel;
  title: string;
  text: string;
  source: string;
  sound: boolean;
  /** 是否真的弹出了系统通知：false 表示降级成"只有界面提示" */
  systemShown: boolean;
}

export interface NotifierDeps {
  /** 往渲染层推事件：main.ts 传 assistantBroadcast（窗口全关时它自己会跳过） */
  send: (channel: string, payload: unknown) => void;
  /** 系统通知：返回 false 表示平台不支持或弹窗失败 */
  systemNotify?: (opts: { title: string; body: string }) => boolean;
  /** 用户在设置里是否允许系统通知；缺省视为允许 */
  systemEnabled?: () => boolean;
  now?: () => number;
  /** 保留多少条历史，默认 50 */
  keep?: number;
}

export interface Notifier {
  notify(input: NoticeInput): NoticePayload;
  /** 最近的通知（时间正序），供诊断/验证核对 */
  history(): NoticePayload[];
}

const DEFAULT_TITLE = '全帧引擎';
/** 单条通知正文上限：系统通知本身显示不下，留太多会被系统截断成半句话 */
const MAX_TEXT = 300;

function normalizeLevel(value: unknown): NoticeLevel {
  const text = String(value ?? '').trim().toLowerCase();
  return (NOTICE_LEVELS as string[]).includes(text) ? (text as NoticeLevel) : 'info';
}

export function createNotifier(deps: NotifierDeps): Notifier {
  const buffer: NoticePayload[] = [];
  const keep = Math.max(1, Math.floor(deps.keep ?? 50));
  let seq = 0;

  return {
    notify(input: NoticeInput): NoticePayload {
      const text = String(input?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
      const title = String(input?.title ?? '').trim().slice(0, 60) || DEFAULT_TITLE;
      const level = normalizeLevel(input?.level);
      const at = new Date(deps.now ? deps.now() : Date.now()).toISOString();

      let systemShown = false;
      // 系统通知与渲染层事件互不影响：先弹系统通知，再推界面（推不动也不影响前面的结果）
      if (!input?.silent && deps.systemNotify && (deps.systemEnabled ? deps.systemEnabled() : true)) {
        try {
          systemShown = deps.systemNotify({ title, body: text || title }) === true;
        } catch {
          // 通知中心被禁用/平台不支持：静默降级成只有界面提示
          systemShown = false;
        }
      }

      const payload: NoticePayload = {
        id: `nt${++seq}`,
        at,
        level,
        title,
        text: text || title,
        source: String(input?.source ?? 'app').slice(0, 32),
        sound: Boolean(input?.sound),
        systemShown,
      };

      try {
        deps.send(CH_EVENT.assistantRun, { type: 'assistant.notice', ...payload });
      } catch {
        // 渲染层全关（最小化到托盘/已退出）：事件推不到是常态，历史里仍留痕
      }

      buffer.push(payload);
      while (buffer.length > keep) buffer.shift();
      return payload;
    },

    history(): NoticePayload[] {
      return buffer.map((item) => ({ ...item }));
    },
  };
}
