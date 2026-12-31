/**
 * 文件写前快照与回滚
 *
 * 只覆盖「可确定还原」的动作：删除、移动、重命名、覆盖复制、新建目录。
 * 做法是破坏性操作前把目标整份复制到备份目录，并写 manifest；回滚按 manifest 逆序还原。
 * 不承诺还原第三方应用内部状态——那没有通用办法。
 */
import fs from 'node:fs';
import path from 'node:path';

export type FileOp = 'delete' | 'move' | 'copy' | 'rename' | 'mkdir';

export interface ManifestEntry {
  op: FileOp;
  from: string;
  to?: string;
  /** 备份目录里的相对路径；删除/移动/覆盖时存在 */
  backup?: string;
  isDir?: boolean;
  ts: string;
}

export interface Manifest {
  runId: string;
  createdAt: string;
  entries: ManifestEntry[];
}

export class FileRollback {
  public readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  runDir(runId: string): string {
    return path.join(this.root, runId);
  }

  manifestFile(runId: string): string {
    return path.join(this.runDir(runId), 'manifest.json');
  }

  /** 破坏性操作前调用：把目标复制进备份目录 */
  backup(runId: string, target: string): { backup?: string; isDir: boolean } {
    const stats = fs.statSync(target);
    const isDir = stats.isDirectory();
    const dir = path.join(this.runDir(runId), 'files');
    fs.mkdirSync(dir, { recursive: true });
    const relative = path.join('files', `${Date.now().toString(36)}-${path.basename(target) || 'root'}`);
    const destination = path.join(this.runDir(runId), relative);
    fs.cpSync(target, destination, { recursive: true });
    return { backup: relative, isDir };
  }

  append(runId: string, entry: ManifestEntry): void {
    const file = this.manifestFile(runId);
    const manifest = this.read(runId) ?? { runId, createdAt: new Date().toISOString(), entries: [] };
    manifest.entries.push(entry);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2), 'utf8');
  }

  read(runId: string): Manifest | null {
    try {
      return JSON.parse(fs.readFileSync(this.manifestFile(runId), 'utf8')) as Manifest;
    } catch {
      return null;
    }
  }

  list(): string[] {
    try {
      return fs.readdirSync(this.root, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name);
    } catch {
      return [];
    }
  }

  /**
   * 逆序还原：后发生的操作先撤销。
   * 返回逐条结果，失败不中断（尽量救回更多），并显式列出失败项。
   */
  rollback(runId: string): { ok: boolean; steps: string[] } {
    const manifest = this.read(runId);
    if (!manifest) return { ok: false, steps: [`没有找到运行 ${runId} 的备份清单`] };
    const steps: string[] = [];
    let failures = 0;
    for (const entry of [...manifest.entries].reverse()) {
      try {
        if (entry.backup) {
          const source = path.join(this.runDir(runId), entry.backup);
          if (!fs.existsSync(source)) throw new Error('备份文件缺失');
          // 移动/重命名：先把已被搬走的那份清掉，再把备份还原回原位
          if ((entry.op === 'move' || entry.op === 'rename') && entry.to) {
            fs.rmSync(entry.to, { recursive: true, force: true });
          }
          fs.rmSync(entry.from, { recursive: true, force: true });
          fs.cpSync(source, entry.from, { recursive: true });
          steps.push(`已还原 ${entry.op}：${entry.from}`);
        } else if (entry.op === 'mkdir') {
          fs.rmSync(entry.from, { recursive: true, force: true });
          steps.push(`已撤销新建目录：${entry.from}`);
        } else {
          steps.push(`跳过 ${entry.op}：${entry.from}（没有备份）`);
        }
      } catch (err) {
        failures += 1;
        steps.push(`还原失败 ${entry.op}：${entry.from}（${err instanceof Error ? err.message : String(err)}）`);
      }
    }
    return { ok: failures === 0, steps };
  }
}
