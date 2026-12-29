import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface ProjectMeta {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  mode: string;
  note: string;
  group?: string;
}

export interface AssetItem {
  name: string;
  size: number;
  mtime: number;
}

export interface AssetRow extends AssetItem {
  path: string;
  projectId: string;
  projectName: string;
}

export interface DuplicateGroup {
  size: number;
  hash: string;
  files: AssetRow[];
}

const META_FILE = 'project.json';
const ASSET_DIR = 'assets';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as T;
  } catch {
    return null;
  }
}

/** 每个项目 = 一个文件夹（project.json + assets/），可直接用资源管理器打开 */
export class ProjectStore {
  constructor(public readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
  }

  private safeId(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`非法项目 id：${id}`);
    return id;
  }

  dir(id: string): string {
    return path.join(this.root, this.safeId(id));
  }

  list(): ProjectMeta[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: ProjectMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = readJson<ProjectMeta>(path.join(this.root, entry.name, META_FILE));
      if (meta && meta.id && meta.name) out.push(meta);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): ProjectMeta | null {
    return readJson<ProjectMeta>(path.join(this.dir(id), META_FILE));
  }

  create(name: string, mode = '国内流量剧'): ProjectMeta {
    const now = new Date().toISOString();
    const id = `${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = this.dir(id);
    fs.mkdirSync(path.join(dir, ASSET_DIR), { recursive: true });
    const meta: ProjectMeta = {
      id,
      name: name.trim() || '未命名项目',
      createdAt: now,
      updatedAt: now,
      mode,
      note: '',
    };
    fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  touch(id: string): void {
    const meta = this.get(id);
    if (!meta) return;
    meta.updatedAt = new Date().toISOString();
    fs.writeFileSync(path.join(this.dir(id), META_FILE), JSON.stringify(meta, null, 2), 'utf8');
  }

  update(id: string, patch: Partial<Pick<ProjectMeta, 'name' | 'mode' | 'note' | 'group'>>): ProjectMeta | null {
    const meta = this.get(id);
    if (!meta) return null;
    const next: ProjectMeta = {
      ...meta,
      ...patch,
      id: meta.id,
      updatedAt: new Date().toISOString(),
    };
    next.name = (next.name || '').trim() || meta.name;
    fs.writeFileSync(path.join(this.dir(id), META_FILE), JSON.stringify(next, null, 2), 'utf8');
    return next;
  }

  remove(id: string): boolean {
    const dir = this.dir(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  duplicate(id: string): ProjectMeta | null {
    const meta = this.get(id);
    if (!meta) return null;
    const copy = this.create(`${meta.name} 副本`, meta.mode);
    copy.group = meta.group;
    copy.note = meta.note;
    fs.writeFileSync(path.join(this.dir(copy.id), META_FILE), JSON.stringify(copy, null, 2), 'utf8');
    const from = path.join(this.dir(id), ASSET_DIR);
    if (fs.existsSync(from)) {
      fs.cpSync(from, path.join(this.dir(copy.id), ASSET_DIR), { recursive: true });
    }
    const canvasFile = path.join(this.dir(id), 'canvas.json');
    if (fs.existsSync(canvasFile)) {
      fs.copyFileSync(canvasFile, path.join(this.dir(copy.id), 'canvas.json'));
    }
    return copy;
  }

  assets(id: string): AssetItem[] {
    const dir = path.join(this.dir(id), ASSET_DIR);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: AssetItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(path.join(dir, entry.name));
        out.push({ name: entry.name, size: stat.size, mtime: stat.mtimeMs });
      } catch {
        // 忽略读不到的文件
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  /** 全库素材清单（带项目归属与绝对路径），用于资产页表格 */
  allAssets(): AssetRow[] {
    const out: AssetRow[] = [];
    for (const meta of this.list()) {
      for (const item of this.assets(meta.id)) {
        out.push({
          ...item,
          path: path.join(this.dir(meta.id), ASSET_DIR, item.name),
          projectId: meta.id,
          projectName: meta.name,
        });
      }
    }
    return out.sort((a, b) => b.size - a.size);
  }

  /** 重复素材检测：先按体积分组，再对同体积文件算 md5，避免全量哈希 */
  duplicates(): DuplicateGroup[] {
    const rows = this.allAssets();
    const bySize = new Map<number, AssetRow[]>();
    for (const row of rows) {
      if (row.size <= 0) continue;
      const list = bySize.get(row.size) ?? [];
      list.push(row);
      bySize.set(row.size, list);
    }
    const groups: DuplicateGroup[] = [];
    for (const [size, list] of bySize) {
      if (list.length < 2) continue;
      const byHash = new Map<string, AssetRow[]>();
      for (const row of list) {
        try {
          const hash = crypto.createHash('md5').update(fs.readFileSync(row.path)).digest('hex');
          const same = byHash.get(hash) ?? [];
          same.push(row);
          byHash.set(hash, same);
        } catch {
          // 读不到就跳过
        }
      }
      for (const [hash, same] of byHash) {
        if (same.length > 1) groups.push({ size, hash, files: same });
      }
    }
    return groups.sort((a, b) => b.size * b.files.length - a.size * a.files.length);
  }

  /** 读取项目内的文本产物（剧本、分镜、库文件等），文件名白名单校验 */
  readText(id: string, name: string): string | null {
    if (!/^[\w.-]+\.(md|txt|json|srt)$/i.test(name)) throw new Error('非法文件名：' + name);
    try {
      return fs.readFileSync(path.join(this.dir(id), name), 'utf8').replace(/^\uFEFF/, '');
    } catch {
      return null;
    }
  }

  writeText(id: string, name: string, text: string): void {
    if (!/^[\w.-]+\.(md|txt|json|srt)$/i.test(name)) throw new Error('非法文件名：' + name);
    const dir = this.dir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), text, 'utf8');
    this.touch(id);
  }

  /** 把导入的参考图复制到项目 library/ 目录 */
  importLibraryImage(id: string, file: string): string {
    const dir = path.join(this.dir(id), 'library');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, path.basename(file));
    fs.copyFileSync(file, target);
    this.touch(id);
    return target;
  }

  importFiles(id: string, files: string[]): { added: number; failed: string[] } {
    const dir = path.join(this.dir(id), ASSET_DIR);
    fs.mkdirSync(dir, { recursive: true });
    let added = 0;
    const failed: string[] = [];
    for (const file of files) {
      try {
        fs.copyFileSync(file, path.join(dir, path.basename(file)));
        added++;
      } catch {
        failed.push(path.basename(file));
      }
    }
    this.touch(id);
    return { added, failed };
  }
}
