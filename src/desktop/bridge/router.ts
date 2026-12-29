/**
 * IPC 路由器
 *
 * 只做三件事：防重复注册、统一异常归一、统一日志前缀。
 * 不改变 handler 的返回值语义，避免影响已有渲染层调用。
 */
import { ipcMain } from 'electron';

const registered = new Set<string>();

type Handler = (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;

export function register(channel: string, handler: Handler): void {
  if (registered.has(channel)) {
    throw new Error(`IPC 通道重复注册：${channel}`);
  }
  registered.add(channel);
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await handler(event, ...args);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.error(`[ipc] ${channel} 失败：${message}`);
      throw new Error(`${channel} 失败：${message}`);
    }
  });
}

/** 校验入参必填字段，缺失直接抛错，避免把 undefined 带进业务层 */
export function requireFields(payload: unknown, fields: string[]): Record<string, any> {
  if (!payload || typeof payload !== 'object') {
    throw new Error(`参数必须是对象，缺少 ${fields.join(' / ')}`);
  }
  const record = payload as Record<string, any>;
  const missing = fields.filter((key) => record[key] === undefined || record[key] === null || record[key] === '');
  if (missing.length) throw new Error(`参数缺失：${missing.join(' / ')}`);
  return record;
}

export function registeredChannels(): string[] {
  return [...registered];
}
