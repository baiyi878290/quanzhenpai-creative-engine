/**
 * 桌面操作审计
 *
 * 每次写操作一条 JSONL：动作、目标（进程/窗口/控件）、策略判定、结果、耗时。
 * 明确不落输入原文——只存长度与哈希，避免把密码、聊天内容写进日志。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AuditEntry {
  action: string;
  risk?: string;
  decision?: string;
  ok?: boolean;
  ms?: number;
  hwnd?: number;
  title?: string;
  process?: string;
  elementId?: string;
  /** 输入文本只记长度与哈希 */
  textLength?: number;
  textHash?: string;
  note?: string;
  runId?: string;
}

const MAX_AUDIT_BYTES = 8 * 1024 * 1024;

export class DesktopAudit {
  public readonly file: string;
  private writes = 0;
  private failures = 0;

  constructor(file: string) {
    this.file = path.resolve(file);
  }

  record(entry: AuditEntry): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.rotateIfNeeded();
      fs.appendFileSync(this.file, `${line}\n`, 'utf8');
      this.writes += 1;
    } catch {
      // 审计失败不能阻断业务，但要能在自检里看到
      this.failures += 1;
    }
  }

  stats(): { writes: number; failures: number; file: string } {
    return { writes: this.writes, failures: this.failures, file: this.file };
  }

  /** 读取最近 N 条，供排查与门禁断言 */
  tail(limit = 20): Record<string, unknown>[] {
    try {
      const lines = fs.readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  }

  /** 单文件超过 8MB 时滚动一次，避免无限增长 */
  private rotateIfNeeded(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      if (fs.statSync(this.file).size < MAX_AUDIT_BYTES) return;
      fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      /* 滚动失败就继续追加，下一轮再试 */
    }
  }
}

export function hashText(text: string): string {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 12);
}
