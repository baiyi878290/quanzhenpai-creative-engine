/**
 * 目录授权模型
 *
 * 与 `resolveInRoot` 的分工：
 *  · 工作区内路径：直接放行，不受这里影响
 *  · 工作区外路径：交给本模块判定，只有被显式授权（或被授予 all 档位）才放行
 *
 * 三档策略：
 *  · workspace-only：仅工作区，已授权目录一律失效
 *  · granted（默认）：工作区 + 已授权目录
 *  · all：全部放行（危险档位，需显式切换）
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export type GrantMode = 'ro' | 'rw';
export type AccessMode = 'workspace-only' | 'granted' | 'all';

export interface FileGrant {
  id: string;
  /** 规范化的绝对路径 */
  path: string;
  mode: GrantMode;
  createdAt: string;
  /** null 表示永久授权 */
  expiresAt: string | null;
  /** 命中次数（内存态，重启归零） */
  hits: number;
}

export interface AccessCheck {
  allowed: boolean;
  reason: string;
  grantId?: string;
}

const ACCESS_MODES: AccessMode[] = ['workspace-only', 'granted', 'all'];
const isWin = process.platform === 'win32';

export function normalizePath(target: string): string {
  const abs = path.resolve(target);
  const trimmed = abs.length > 1 ? abs.replace(/[\\/]+$/, '') : abs;
  return isWin ? trimmed.slice(0, 2).toUpperCase() + trimmed.slice(2) : trimmed;
}

/** Windows 大小写不敏感，比较前统一小写 */
function compareKey(target: string): string {
  return isWin ? normalizePath(target).toLowerCase() : normalizePath(target);
}

function covers(parent: string, child: string): boolean {
  const base = compareKey(parent);
  const target = compareKey(child);
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export class FileGrants {
  private readonly grantsFile: string;
  private readonly settingsFile: string;
  private readonly events = new EventEmitter();
  private grants: FileGrant[];
  private accessMode: AccessMode;

  constructor(private readonly dir: string) {
    this.grantsFile = path.join(dir, 'grants.json');
    this.settingsFile = path.join(dir, 'settings.json');
    this.accessMode = this.readAccessMode();
    this.grants = this.readGrants();
    this.prune();
  }

  /* ── 查询 ── */

  getPolicy(): { mode: AccessMode; grants: FileGrant[] } {
    return { mode: this.accessMode, grants: this.list() };
  }

  getAccessMode(): AccessMode {
    return this.accessMode;
  }

  /** 过期与路径已消失的授权不对外可见 */
  list(): FileGrant[] {
    const now = Date.now();
    return this.grants
      .filter((item) => !item.expiresAt || Date.parse(item.expiresAt) > now)
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  /** 供 `resolveInRoot` 调用：未授权直接抛出，错误信息面向用户 */
  assert(absPath: string, need: GrantMode): void {
    const result = this.check(absPath, need);
    if (result.allowed) return;
    throw new Error(`路径未授权：${absPath}（${result.reason}）。可在「目录授权」中添加。`);
  }

  check(absPath: string, need: GrantMode): AccessCheck {
    if (this.accessMode === 'all') return { allowed: true, reason: '全部放行档位' };
    if (this.accessMode === 'workspace-only') {
      return { allowed: false, reason: '当前为仅工作区档位，授权目录已失效' };
    }

    const target = normalizePath(absPath);
    const now = Date.now();
    // 取最具体的一条授权（路径最长者优先）
    const grant = this.list()
      .filter((item) => covers(item.path, target))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!grant) return { allowed: false, reason: '没有覆盖该路径的授权' };
    if (need === 'rw' && grant.mode === 'ro') return { allowed: false, reason: '该目录只授权了只读访问', grantId: grant.id };

    grant.hits += 1;
    return { allowed: true, reason: grant.mode === 'rw' ? '读写授权' : '只读授权', grantId: grant.id };
  }

  /* ── 变更 ── */

  grant(input: { path: string; mode?: GrantMode; ttlHours?: number }): FileGrant {
    const target = normalizePath(input.path);
    if (!target) throw new Error('路径不能为空');
    if (!fs.existsSync(target)) throw new Error(`路径不存在：${target}`);

    const mode: GrantMode = input.mode === 'ro' ? 'ro' : 'rw';
    const ttlMs = Math.max(0, Number(input.ttlHours ?? 0)) * 3600_000;
    const expiresAt = ttlMs > 0 ? new Date(Date.now() + ttlMs).toISOString() : null;

    // 同一路径只保留一条，重复授权视为更新模式与有效期
    const existing = this.grants.find((item) => compareKey(item.path) === compareKey(target));
    if (existing) {
      existing.mode = mode;
      existing.expiresAt = expiresAt;
      existing.createdAt = new Date().toISOString();
      this.saveGrants();
      this.emitChanged();
      return existing;
    }

    const item: FileGrant = {
      id: `grant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      path: target,
      mode,
      createdAt: new Date().toISOString(),
      expiresAt,
      hits: 0,
    };
    this.grants.push(item);
    this.saveGrants();
    this.emitChanged();
    return item;
  }

  revoke(id: string): boolean {
    const before = this.grants.length;
    this.grants = this.grants.filter((item) => item.id !== id);
    if (this.grants.length === before) return false;
    this.saveGrants();
    this.emitChanged();
    return true;
  }

  revokeAll(): number {
    const count = this.grants.length;
    this.grants = [];
    this.saveGrants();
    this.emitChanged();
    return count;
  }

  setAccessMode(mode: AccessMode): { mode: AccessMode; grants: FileGrant[] } {
    const next = ACCESS_MODES.includes(mode) ? mode : 'granted';
    this.accessMode = next;
    this.saveSettings();
    this.emitChanged();
    return this.getPolicy();
  }

  onChange(listener: () => void): () => void {
    this.events.on('changed', listener);
    return () => this.events.off('changed', listener);
  }

  /* ── 内部 ── */

  private readGrants(): FileGrant[] {
    try {
      if (!fs.existsSync(this.grantsFile)) return [];
      const list = JSON.parse(fs.readFileSync(this.grantsFile, 'utf8'));
      if (!Array.isArray(list)) return [];
      return list
        .filter((item) => item && typeof item.path === 'string' && item.path)
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : `grant-${Date.now().toString(36)}`,
          path: normalizePath(item.path),
          mode: item.mode === 'ro' ? 'ro' : 'rw',
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
          expiresAt: typeof item.expiresAt === 'string' ? item.expiresAt : null,
          hits: 0,
        }));
    } catch {
      return [];
    }
  }

  private readAccessMode(): AccessMode {
    try {
      if (!fs.existsSync(this.settingsFile)) return 'granted';
      const raw = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      return ACCESS_MODES.includes(raw?.accessMode) ? raw.accessMode : 'granted';
    } catch {
      return 'granted';
    }
  }

  /** 启动时清理过期与路径已消失的授权 */
  private prune(): void {
    const now = Date.now();
    const kept = this.grants.filter((item) => {
      const alive = !item.expiresAt || Date.parse(item.expiresAt) > now;
      if (!alive) return false;
      try {
        return fs.existsSync(item.path);
      } catch {
        return false;
      }
    });
    if (kept.length === this.grants.length) return;
    this.grants = kept;
    this.saveGrants();
  }

  private saveGrants(): void {
    writeJsonAtomic(
      this.grantsFile,
      this.grants.map(({ id, path: target, mode, createdAt, expiresAt }) => ({ id, path: target, mode, createdAt, expiresAt })),
    );
  }

  private saveSettings(): void {
    writeJsonAtomic(this.settingsFile, { accessMode: this.accessMode });
  }

  private emitChanged(): void {
    this.events.emit('changed');
  }
}
