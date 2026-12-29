/**
 * 本地诊断
 *
 * 只落本机 `diagnostics/`，不做任何外发上报。
 *  · Agent 回合轨迹：JSONL 追加，超量自动保留最近部分
 *  · 运行状态快照：内存 / CPU / 运行时版本
 *  · 导出报告：Markdown，便于用户自己看或附到问题反馈里
 */
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface TraceEntry {
  at: string;
  kind: 'turn' | 'note' | 'run';
  role?: string;
  task?: string;
  turn?: number;
  text?: string;
  toolCalls?: string[];
  ok?: boolean;
  note?: string;
}

export interface PerfSnapshot {
  at: string;
  uptimeSec: number;
  memory: { rss: number; heapUsed: number; heapTotal: number };
  system: { totalMem: number; freeMem: number; cpus: number; platform: string };
  runtime: { app: string; electron: string; node: string; chrome: string };
  traceLines: number;
}

const MAX_TRACE_LINES = 2000;
const KEEP_TRACE_LINES = 1500;

export class Diagnostics {
  private readonly dir: string;
  private readonly traceFile: string;

  constructor(root: string) {
    this.dir = path.join(root, 'diagnostics');
    this.traceFile = path.join(this.dir, 'agent-trace.jsonl');
  }

  /* ── 轨迹 ── */

  appendAgentTrace(entry: {
    kind?: TraceEntry['kind'];
    role?: string;
    task?: string;
    turn?: number;
    text?: string;
    toolCalls?: string[];
    ok?: boolean;
  }): TraceEntry {
    const record: TraceEntry = {
      at: new Date().toISOString(),
      kind: entry.kind ?? 'turn',
      role: entry.role,
      task: entry.task ? entry.task.slice(0, 200) : undefined,
      turn: entry.turn,
      text: entry.text ? entry.text.slice(0, 1200) : undefined,
      toolCalls: entry.toolCalls,
      ok: entry.ok,
    };
    this.append(record);
    return record;
  }

  /** 手动标记：复现问题前点一下，轨迹里就有了时间锚点 */
  mark(note: string): TraceEntry {
    const record: TraceEntry = {
      at: new Date().toISOString(),
      kind: 'note',
      note: String(note || '').slice(0, 500) || '手动标记',
    };
    this.append(record);
    return record;
  }

  readTrace(limit = 100): TraceEntry[] {
    const lines = this.readLines();
    const size = Math.max(1, Math.min(500, Number(limit) || 100));
    return lines.slice(-size);
  }

  /* ── 运行状态 ── */

  perfSnapshot(): PerfSnapshot {
    const memory = process.memoryUsage();
    return {
      at: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      memory: {
        rss: Math.round(memory.rss / 1024 / 1024),
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024),
      },
      system: {
        totalMem: Math.round(os.totalmem() / 1024 / 1024),
        freeMem: Math.round(os.freemem() / 1024 / 1024),
        cpus: os.cpus().length,
        platform: `${process.platform} ${process.arch}`,
      },
      runtime: {
        app: app.getVersion(),
        electron: process.versions.electron || '',
        node: process.versions.node || '',
        chrome: process.versions.chrome || '',
      },
      traceLines: this.readLines().length,
    };
  }

  /** 记忆上下文：把最近轨迹与内存占用放在一起，便于判断是否越跑越重 */
  memoryContext(limit = 20): { entries: TraceEntry[]; memory: PerfSnapshot['memory']; uptimeSec: number } {
    const snapshot = this.perfSnapshot();
    return { entries: this.readTrace(limit), memory: snapshot.memory, uptimeSec: snapshot.uptimeSec };
  }

  /* ── 导出 ── */

  exportReport(): { ok: boolean; file: string; entries: number; at: string } {
    fs.mkdirSync(this.dir, { recursive: true });
    const at = new Date();
    const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}-${String(at.getHours()).padStart(2, '0')}${String(at.getMinutes()).padStart(2, '0')}${String(at.getSeconds()).padStart(2, '0')}`;
    const entries = this.readTrace(200);
    const snapshot = this.perfSnapshot();
    const body = [
      '# mCodex 本地诊断报告',
      '',
      `- 生成时间：${at.toISOString()}`,
      `- 应用版本：${snapshot.runtime.app}（Electron ${snapshot.runtime.electron} / Node ${snapshot.runtime.node} / Chromium ${snapshot.runtime.chrome}）`,
      `- 运行时长：${snapshot.uptimeSec} 秒`,
      '',
      '## 运行状态',
      '',
      `- 内存：RSS ${snapshot.memory.rss}MB / Heap ${snapshot.memory.heapUsed}MB（上限 ${snapshot.memory.heapTotal}MB）`,
      `- 系统：${snapshot.system.platform} · ${snapshot.system.cpus} 核 · 可用 ${snapshot.system.freeMem}MB / 共 ${snapshot.system.totalMem}MB`,
      `- 轨迹条数：${snapshot.traceLines}`,
      '',
      '## Agent 轨迹（最近 200 条）',
      '',
      '```jsonl',
      ...entries.map((entry) => JSON.stringify(entry)),
      '```',
      '',
      '> 本报告只写在本机 `diagnostics/` 目录，不会上传到任何服务器。',
      '',
    ].join('\n');
    const file = path.join(this.dir, `report-${stamp}.md`);
    fs.writeFileSync(file, body, 'utf8');
    return { ok: true, file, entries: entries.length, at: at.toISOString() };
  }

  openDir(): string {
    fs.mkdirSync(this.dir, { recursive: true });
    return this.dir;
  }

  /* ── 内部 ── */

  private append(record: TraceEntry): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.traceFile, JSON.stringify(record) + '\n', 'utf8');
    this.rotate();
  }

  private readLines(): TraceEntry[] {
    try {
      if (!fs.existsSync(this.traceFile)) return [];
      return fs
        .readFileSync(this.traceFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as TraceEntry;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is TraceEntry => Boolean(entry));
    } catch {
      return [];
    }
  }

  /** 轨迹过长时只保留最近部分，避免无限膨胀 */
  private rotate(): void {
    try {
      const lines = fs.readFileSync(this.traceFile, 'utf8').split(/\r?\n/).filter(Boolean);
      if (lines.length <= MAX_TRACE_LINES) return;
      fs.writeFileSync(this.traceFile, lines.slice(-KEEP_TRACE_LINES).join('\n') + '\n', 'utf8');
    } catch {
      /* 轮转失败不影响主流程 */
    }
  }
}
