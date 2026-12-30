/**
 * 原生桌面能力工具
 *
 * 四个工具覆盖截屏 / 窗口 / UI 自动化 / 鼠标键盘，全部走 DesktopControl，
 * 不依赖外部 MCP 服务。只读动作免确认，写动作在 risk() 里返回文案走审批流。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DesktopControl } from '../desktop/desktopControl.js';
import type { AgentTool } from './types.js';

const SHOT_DIR = path.join(os.tmpdir(), 'mcodex-shots');

function cancelled(ctx: { signal?: AbortSignal }): boolean {
  return ctx.signal?.aborted === true;
}

function summarize(result: { ok: boolean; error?: string }, text: string): string {
  return result.ok ? text : `失败：${result.error || '未知原因'}`;
}

export function createDesktopTools(control: DesktopControl): AgentTool[] {
  const screenTool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'desktop_screen',
        description: [
          '截取屏幕并保存为 PNG，返回文件绝对路径与尺寸。',
          '可选 region 只截一块区域：{"x":0,"y":0,"w":800,"h":600}。',
          '执行任何鼠标点击前，先用它确认目标位置，不要凭猜。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            region: {
              type: 'object',
              description: '可选截图区域（屏幕绝对像素）',
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                w: { type: 'number' },
                h: { type: 'number' },
              },
            },
          },
        },
      },
    },
    async run(args: Record<string, any>, ctx) {
      if (cancelled(ctx)) return '已取消';
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      const file = path.join(SHOT_DIR, `shot-${Date.now()}.png`);
      const region = (args.region || {}) as { x?: number; y?: number; w?: number; h?: number };
      const result = await control.run('screen.capture', {
        path: file,
        x: region.x,
        y: region.y,
        w: region.w,
        h: region.h,
      });
      if (!result.ok) return summarize(result, '');
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      return JSON.stringify({ path: file, width: result.width, height: result.height, bytes: size, displays: result.displays }, null, 2);
    },
  };

  const windowTool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'desktop_window',
        description: [
          '列出 / 聚焦 / 关闭本机窗口。action=list 返回所有可见窗口（hwnd、标题、进程、位置、是否前台）。',
          'action=focus 需要 hwnd 或 title；action=close 会先尝试正常关闭窗口。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'focus', 'close'], description: '动作' },
            hwnd: { type: 'number', description: '窗口句柄，优先于 title' },
            title: { type: 'string', description: '窗口标题片段' },
          },
          required: ['action'],
        },
      },
    },
    risk(args) {
      if (args.action === 'list') return null;
      return `将${args.action === 'close' ? '关闭' : '切换到'}窗口「${args.title || args.hwnd || ''}」`;
    },
    async run(args: Record<string, any>, ctx) {
      if (cancelled(ctx)) return '已取消';
      if (args.action === 'list') {
        const result = await control.run('window.list');
        if (!result.ok) return summarize(result, '');
        const windows = Array.isArray(result.windows) ? result.windows : [];
        return JSON.stringify({ count: windows.length, windows }, null, 2);
      }
      const action = args.action === 'close' ? 'window.close' : 'window.focus';
      const result = await (control.runLocked as (typeof control.run))(action, { hwnd: args.hwnd, title: args.title });
      return summarize(result, JSON.stringify(result, null, 2));
    },
  };

  const uiaTool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'desktop_uia',
        description: [
          '读取与操作窗口内部控件（UI Automation）。',
          'tree：按 hwnd/title 取控件树；find：按 name/automationId/type 查控件；',
          'invoke/getText/setValue：对命中的第一个控件点击、读文本、写值。',
          '现代应用（记事本、设置等）的控件树可能很慢，tree 建议 depth 2。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['tree', 'find', 'invoke', 'getText', 'setValue'], description: '动作' },
            hwnd: { type: 'number', description: '窗口句柄' },
            title: { type: 'string', description: '窗口标题片段' },
            name: { type: 'string', description: '控件名称（模糊匹配）' },
            automationId: { type: 'string', description: '控件 AutomationId（精确）' },
            type: { type: 'string', description: '控件类型，如 Button / Edit / Document' },
            value: { type: 'string', description: 'setValue 写入的文本' },
            depth: { type: 'number', description: 'tree 的遍历深度，默认 3' },
          },
          required: ['action'],
        },
      },
    },
    risk(args) {
      if (args.action === 'tree' || args.action === 'find' || args.action === 'getText') return null;
      return `将对控件「${args.name || args.automationId || args.type || ''}」执行 ${args.action}`;
    },
    async run(args: Record<string, any>, ctx) {
      if (cancelled(ctx)) return '已取消';
      const base = { hwnd: args.hwnd, title: args.title };
      if (args.action === 'tree') {
        const result = await control.run('uia.tree', { ...base, depth: args.depth });
        return summarize(result, JSON.stringify(result, null, 2));
      }
      if (args.action === 'find') {
        const result = await control.run('uia.find', {
          ...base,
          name: args.name,
          automationId: args.automationId,
          type: args.type,
        });
        return summarize(result, JSON.stringify(result, null, 2));
      }
      const result = await control.runLocked('uia.invoke', {
        ...base,
        name: args.name,
        automationId: args.automationId,
        type: args.type,
        op: args.action,
        value: args.value,
      });
      return summarize(result, JSON.stringify(result, null, 2));
    },
  };

  const inputTool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'desktop_input',
        description: [
          '控制鼠标与键盘（屏幕绝对像素坐标）。',
          'move/click/drag/scroll 需要坐标；type 输入文本（支持中文）；hotkey 例如 "ctrl+shift+s"。',
          '点击前建议先 desktop_screen 截图确认位置；多个会话同时操作时由全局锁串行执行。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['move', 'click', 'drag', 'scroll', 'type', 'hotkey'], description: '动作' },
            x: { type: 'number' },
            y: { type: 'number' },
            fromX: { type: 'number' },
            fromY: { type: 'number' },
            toX: { type: 'number' },
            toY: { type: 'number' },
            button: { type: 'string', enum: ['left', 'right', 'middle'] },
            count: { type: 'number', description: '点击次数，默认 1' },
            duration: { type: 'number', description: '拖拽时长毫秒，默认 300' },
            delta: { type: 'number', description: '滚轮增量，正数向上' },
            text: { type: 'string', description: 'type 动作要输入的文本' },
            keys: { type: 'string', description: 'hotkey 组合键，如 ctrl+c' },
          },
          required: ['action'],
        },
      },
    },
    risk(args) {
      return `将向桌面注入${args.action}操作${args.text ? `：「${String(args.text).slice(0, 24)}」` : ''}`;
    },
    async run(args: Record<string, any>, ctx) {
      if (cancelled(ctx)) return '已取消';
      const map: Record<string, string> = {
        move: 'input.move',
        click: 'input.click',
        drag: 'input.drag',
        scroll: 'input.scroll',
        type: 'input.type',
        hotkey: 'input.hotkey',
      };
      const action = map[String(args.action)];
      if (!action) return `未知动作：${String(args.action)}`;
      const result = await control.runLocked(action, {
        x: args.x,
        y: args.y,
        fromX: args.fromX,
        fromY: args.fromY,
        toX: args.toX,
        toY: args.toY,
        button: args.button,
        count: args.count,
        duration: args.duration,
        delta: args.delta,
        text: args.text,
        keys: args.keys,
      });
      return summarize(result, JSON.stringify(result, null, 2));
    },
  };

  return [screenTool, windowTool, uiaTool, inputTool];
}
