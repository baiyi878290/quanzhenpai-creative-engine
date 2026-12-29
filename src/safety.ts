import path from 'node:path';
import type { ApprovalMode } from './config.js';

export type AskFn = (question: string) => Promise<string>;

/** 读 / 写需求：ro 只需读取权限，rw 需要写入权限 */
export type AccessNeed = 'ro' | 'rw';

/**
 * 工作区外的第二道判定。桌面端在启动时注入目录授权模型；
 * 未注入（纯 CLI）时保持原来的“越界即报错”行为。
 */
type AccessGuard = (abs: string, need: AccessNeed) => void;
let accessGuard: AccessGuard | null = null;

export function setAccessGuard(guard: AccessGuard | null): void {
  accessGuard = guard;
}

/** 把所有路径限制在工作区内；工作区外需通过已注入的目录授权判定 */
export function resolveInRoot(root: string, target: string, need: AccessNeed = 'rw'): string {
  const abs = path.resolve(root, target);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    if (!accessGuard) throw new Error(`路径超出工作区：${target}`);
    // 授权模型未通过时抛出，通过则放行
    accessGuard(abs, need);
    return abs;
  }
  return abs;
}

/** 三级审批：ask 逐次确认 / auto 全放行 / readonly 拒绝一切写操作 */
export class Approval {
  private always = new Set<string>();

  constructor(
    public readonly mode: ApprovalMode,
    private readonly ask: AskFn,
  ) {}

  get readOnly(): boolean {
    return this.mode === 'readonly';
  }

  async confirm(kind: string, detail: string): Promise<boolean> {
    if (this.mode === 'auto') return true;
    if (this.mode === 'readonly') return false;
    if (this.always.has(kind)) return true;

    const answer = (await this.ask(`\n  ? ${kind}：${detail} [y/N/a=全部允许] `))
      .trim()
      .toLowerCase();
    if (answer === 'a') {
      this.always.add(kind);
      return true;
    }
    return answer === 'y' || answer === 'yes';
  }
}
