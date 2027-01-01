import type { AgentEvent } from '../agent/agent.js';
import { runAgent } from '../agent/agent.js';
import type { Config } from '../config.js';
import { buildRepoMap } from '../context/repoMap.js';
import { errorText } from '../desktop/errors.js';
import type { ChatMessage, TokenUsage } from '../llm.js';
import { Approval } from '../safety.js';
import { toolsFor, type AgentTool } from '../tools/index.js';
import { applyPatchTool } from '../tools/patch.js';
import { withCommandPolicy } from '../tools/shellPolicy.js';
import type { IO } from '../tui.js';
import { compactMessages } from './compress.js';
import { diffStat, type PatchQueue } from './patchQueue.js';
import { withPatchQueue } from './patchTools.js';
import type { QzLlmConfig } from './settings.js';
import type { QzSessionStore, QzToolCallRecord } from './sessions.js';

/** 补丁在 IPC 里只传展示所需字段，不把整份文件内容丢给渲染层 */
export interface QzPatchView {
  id: string;
  relPath: string;
  kind: 'create' | 'update' | 'delete';
  added: number;
  removed: number;
  diff: string;
}

export type QzRunEvent =
  | { runId: string; type: 'delta'; text: string }
  | { runId: string; type: 'tool.started'; callId: string; name: string; args: Record<string, unknown> }
  | { runId: string; type: 'tool.finished'; callId: string; name: string; ok: boolean; output: string; durationMs: number }
  | { runId: string; type: 'patch'; patches: QzPatchView[] }
  | { runId: string; type: 'notice'; level: 'info' | 'warning' | 'error'; text: string }
  | { runId: string; type: 'done'; ok: boolean; text: string; usage?: TokenUsage; error?: string };

export interface QzRuntimeDeps {
  llm: QzLlmConfig;
  root: string;
  queue: PatchQueue;
  sessions: QzSessionStore;
  emit: (event: QzRunEvent) => void;
  /** 外部能力（插件等）：排在内置工具之后，与内置工具一同经 toolsFor 注入 */
  extraTools?: AgentTool[];
}

const ROLE_PROMPT =
  '你是一个本地编码助手，在用户打开的工作区里工作。' +
  '写文件和改文件会进入「待确认队列」，只有用户在界面点了接受才会真正落盘；' +
  '工具返回「已暂存补丁」表示修改已被记录，不要重复写入同一个文件。' +
  '回答保持简短，先给结论再给依据，不要复述工具输出。';

/** 压缩前的硬上限：先按条数盖住成本，再交给 compress 决定是否压成摘要 */
const MAX_HISTORY = 60;
const ANSI = /\u001b\[[0-9;]*m/g;

/** 全崽的工具清单：内置 → apply_patch → 外部能力（插件），并整体套上 shell 白名单与待审队列 */
function toolsOf(extra: AgentTool[] | undefined, queue: PatchQueue): AgentTool[] {
  const base = [...toolsFor(null), applyPatchTool, ...(extra ?? [])];
  return withPatchQueue(withCommandPolicy(base), queue);
}

function cfgOf(llm: QzLlmConfig, root: string): Config {
  return {
    apiKey: llm.apiKey,
    baseUrl: llm.baseUrl,
    model: llm.model,
    workspace: root,
    maxTurns: 24,
    concurrency: 1,
    approval: 'auto',
    maxOutput: 24000,
    temperature: llm.temperature,
    verifyCommand: null,
    repairRounds: 1,
  };
}

/**
 * 把 agent 内核接到 Electron 事件流上：
 * - AgentEvent 四类事件映射成 QzRunEvent
 * - 每轮结束把补丁队列全量推一次，UI 不靠猜
 * - 错误一律透传原文（不美化、不改写）
 */
export class QzRuntime {
  private readonly runs = new Map<string, AbortController>();

  constructor(private readonly deps: QzRuntimeDeps) {}

  isRunning(runId: string): boolean {
    return this.runs.has(runId);
  }

  runningCount(): number {
    return this.runs.size;
  }

  cancel(runId: string): boolean {
    const controller = this.runs.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  cancelAll(): number {
    let n = 0;
    for (const controller of this.runs.values()) {
      controller.abort();
      n++;
    }
    this.runs.clear();
    return n;
  }

  private emit(event: QzRunEvent): void {
    this.deps.emit(event);
  }

  /**
   * 会话历史：先按条数截断，再按字符阈值做抽取式压缩。
   * 压缩后仍然保留用户原话与已定结论，所以模型还能引用前文的关键决定。
   */
  private historyOf(sessionId: string): { messages: ChatMessage[]; note: string | null } {
    const session = this.deps.sessions.get(sessionId);
    if (!session) return { messages: [], note: null };
    const all = session.messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text.trim().length > 0)
      .slice(-MAX_HISTORY)
      .map((m) => ({ role: m.role, content: m.text }) as ChatMessage);
    const compacted = compactMessages(all);
    if (!compacted.compacted) return { messages: compacted.messages, note: null };
    return {
      messages: compacted.messages,
      note: `已压缩 ${compacted.dropped} 条早期对话（摘要 ${compacted.summaryChars} 字），关键要求与结论已保留。`,
    };
  }

  send(sessionId: string, text: string): { runId: string } {
    const { sessions, root } = this.deps;
    const session = sessions.get(sessionId);
    if (!session) throw new Error('会话不存在，请先新建会话');
    const prompt = text.trim();
    if (!prompt) throw new Error('消息不能为空');

    const runId = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const controller = new AbortController();
    this.runs.set(runId, controller);
    sessions.append(sessionId, { role: 'user', text: prompt });
    void this.execute(runId, sessionId, prompt, root, controller.signal);
    return { runId };
  }

  private async execute(runId: string, sessionId: string, task: string, root: string, signal: AbortSignal): Promise<void> {
    const { llm, queue, sessions } = this.deps;
    const records: QzToolCallRecord[] = [];
    const pending = new Map<string, { name: string; args: Record<string, unknown>; at: number }>();
    let usage: TokenUsage | undefined;
    let finalText = '';
    const patchIds: string[] = [];

    const io: IO = {
      isTTY: false,
      ask: async () => '',
      print: (line: string) => {
        const text = line.replace(ANSI, '').trim();
        if (text) this.emit({ runId, type: 'notice', level: 'info', text });
      },
      close: () => {},
    };

    const onEvent = (event: AgentEvent): void => {
      if (event.type === 'delta') {
        this.emit({ runId, type: 'delta', text: event.text });
        return;
      }
      if (event.type === 'tool.started') {
        pending.set(event.callId, { name: event.name, args: event.args, at: Date.now() });
        this.emit({ runId, type: 'tool.started', callId: event.callId, name: event.name, args: event.args });
        return;
      }
      if (event.type === 'tool.finished') {
        const info = pending.get(event.callId);
        pending.delete(event.callId);
        const record: QzToolCallRecord = {
          id: event.callId,
          name: info?.name ?? 'tool',
          args: info?.args ?? {},
          ok: event.ok,
          output: event.output,
          durationMs: event.durationMs,
        };
        records.push(record);
        this.emit({
          runId,
          type: 'tool.finished',
          callId: event.callId,
          name: record.name,
          ok: event.ok,
          output: event.output,
          durationMs: event.durationMs,
        });
        const staged = queue.list();
        if (staged.length) this.emitPatches(runId, staged);
        return;
      }
      this.emit({ runId, type: 'notice', level: event.level, text: event.text });
    };

    try {
      const history = this.historyOf(sessionId);
      if (history.note) this.emit({ runId, type: 'notice', level: 'info', text: history.note });
      const result = await runAgent({
        cfg: cfgOf(llm, root),
        io,
        ctx: {
          root,
          approval: new Approval('auto', async () => 'y'),
          readOnly: false,
          maxOutput: 24000,
          signal,
        },
        tools: toolsOf(this.deps.extraTools, queue),
        role: 'coding',
        task: `${task}\n\n（当前工作区：${root}）`,
        repoMap: buildRepoMap(root),
        // 全崽的写入先入队待审，磁盘上的代码还没变；所以这里不挂 agent 内置验证，
        // 验证由界面的「验证」按钮在补丁被接受后显式触发（见 qz:verify:run）。
        verify: null,
        history: history.messages,
        signal,
        onEvent,
        onUsage: (u) => {
          usage = u;
        },
      });
      finalText = result.text || '';
      const staged = queue.list();
      if (staged.length) this.emitPatches(runId, staged);
      for (const entry of staged) patchIds.push(entry.id);
      if (result.ok) {
        sessions.append(sessionId, { role: 'assistant', text: finalText, toolCalls: records, patchIds });
        this.emit({ runId, type: 'done', ok: true, text: finalText, usage });
      } else {
        // agent 把模型错误转成了 ok:false 的结果文本，这里原样透传，不二次包装
        const reason = finalText || '本轮失败（无错误详情）';
        sessions.append(sessionId, { role: 'notice', text: `本轮失败：${reason}`, toolCalls: records });
        this.emit({ runId, type: 'done', ok: false, text: finalText, usage, error: reason });
      }
    } catch (err) {
      const message = errorText(err);
      this.emit({ runId, type: 'done', ok: false, text: finalText, error: message });
      sessions.append(sessionId, { role: 'notice', text: `本轮失败：${message}`, toolCalls: records });
    } finally {
      this.runs.delete(runId);
    }
  }

  private emitPatches(runId: string, entries: Array<{ id: string; relPath: string; kind: 'create' | 'update' | 'delete'; diff: string }>): void {
    this.emit({
      runId,
      type: 'patch',
      patches: entries.map((entry) => {
        const stat = diffStat(entry.diff);
        return { id: entry.id, relPath: entry.relPath, kind: entry.kind, added: stat.added, removed: stat.removed, diff: entry.diff };
      }),
    });
  }
}
