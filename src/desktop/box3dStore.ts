/**
 * 3D-BOX 集合存储（主进程）
 *
 * 一个应用可以有多个 3D-BOX：集合里只记 id / 名称 / 预设与「当前用哪个」，
 * 每个盒子自己的场景记录仍由渲染层按 id 归档。主进程不再复制一份场景，
 * 避免两处各存一份、关窗或重开页面后对不上。
 *
 * 落盘 dataDir/box3d/boxes.json：先写 .tmp 再改名，掉电最多丢最后一次写入，
 * 不会留下半截 JSON；文件损坏按空集合起步，不让坏文件把应用卡在启动环节。
 */
import fs from 'node:fs';
import path from 'node:path';

export type Box3dPreset = '' | 'three' | 'blender';

export interface Box3dBox {
  id: string;
  name: string;
  preset: Box3dPreset;
  createdAt: string;
  updatedAt: string;
}

export interface Box3dCollection {
  version: 1;
  activeId: string;
  boxes: Box3dBox[];
}

/** 返回体一律写成 type 别名：接口没有隐式索引签名，喂不回桥的 Box3dResult */
export type Box3dListResult = {
  ok: true;
  activeId: string;
  boxes: Box3dBox[];
};

export type Box3dBoxResult = {
  ok: boolean;
  box?: Box3dBox;
  error?: string;
};

export type Box3dRemoveResult = {
  ok: boolean;
  error?: string;
  fallbackActiveId?: string;
};

export type Box3dFlagResult = {
  ok: boolean;
  error?: string;
};

const PRESETS: Box3dPreset[] = ['', 'three', 'blender'];
const NAME_MIN = 1;
const NAME_MAX = 40;

function normalizePreset(input: unknown): Box3dPreset {
  return PRESETS.includes(input as Box3dPreset) ? (input as Box3dPreset) : '';
}

function emptyCollection(): Box3dCollection {
  return { version: 1, activeId: '', boxes: [] };
}

function nowIso(): string {
  return new Date().toISOString();
}

export class Box3dStore {
  private readonly file: string;

  private data: Box3dCollection;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'box3d', 'boxes.json');
    this.data = this.load();
  }

  /** 当前集合；返回副本，调用方改不到落盘数据 */
  list(): Box3dListResult {
    return {
      ok: true,
      activeId: this.data.activeId,
      boxes: this.data.boxes.map((item) => ({ ...item })),
    };
  }

  /** 新建并设为当前：名字按「现有数量 + 1」起算，重名继续往后找 */
  create(name?: string, preset?: string): Box3dBoxResult {
    const stamp = nowIso();
    const box: Box3dBox = {
      id: this.nextId(),
      name: this.uniqueName(String(name ?? '')),
      preset: normalizePreset(preset),
      createdAt: stamp,
      updatedAt: stamp,
    };
    const saved = this.commit({
      version: 1,
      activeId: box.id,
      boxes: [...this.data.boxes, box],
    });
    if (!saved.ok) return saved;
    return { ok: true, box: { ...box } };
  }

  rename(id: string, name: string): Box3dFlagResult {
    if (!this.data.boxes.some((item) => item.id === id)) return { ok: false, error: this.missing(id) };
    const trimmed = String(name ?? '').trim();
    if (trimmed.length < NAME_MIN || trimmed.length > NAME_MAX) {
      return { ok: false, error: `名称需要 ${NAME_MIN}–${NAME_MAX} 个字（当前 ${trimmed.length} 个）` };
    }
    const stamp = nowIso();
    const saved = this.commit({
      version: 1,
      activeId: this.data.activeId,
      boxes: this.data.boxes.map((item) => (item.id === id ? { ...item, name: trimmed, updatedAt: stamp } : item)),
    });
    if (!saved.ok) return saved;
    return { ok: true };
  }

  /** 删除；删掉的正好是当前盒子时切到剩余第一个，一个不剩就留空串 */
  remove(id: string): Box3dRemoveResult {
    if (!this.data.boxes.some((item) => item.id === id)) return { ok: false, error: this.missing(id) };
    const boxes = this.data.boxes.filter((item) => item.id !== id);
    const switched = this.data.activeId === id;
    const fallbackActiveId = switched ? boxes[0]?.id ?? '' : this.data.activeId;
    const saved = this.commit({ version: 1, activeId: fallbackActiveId, boxes });
    if (!saved.ok) return saved;
    return switched ? { ok: true, fallbackActiveId } : { ok: true };
  }

  setActive(id: string): Box3dFlagResult {
    if (!this.data.boxes.some((item) => item.id === id)) return { ok: false, error: this.missing(id) };
    if (this.data.activeId === id) return { ok: true };
    const saved = this.commit({ version: 1, activeId: id, boxes: this.data.boxes });
    if (!saved.ok) return saved;
    return { ok: true };
  }

  /* ── 内部 ── */

  private missing(id: string): string {
    return `没有找到 3D-BOX ${id || '（未指定 id）'}`;
  }

  private nextId(): string {
    const taken = new Set(this.data.boxes.map((item) => item.id));
    let id = '';
    do {
      const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
      id = `box-${Date.now().toString(36)}-${rand}`;
    } while (taken.has(id));
    return id;
  }

  private uniqueName(input: string): string {
    const taken = new Set(this.data.boxes.map((item) => item.name));
    const seed = input.trim().slice(0, NAME_MAX);
    if (!seed) {
      let n = this.data.boxes.length + 1;
      while (taken.has(`3D-BOX ${n}`)) n += 1;
      return `3D-BOX ${n}`;
    }
    if (!taken.has(seed)) return seed;
    let n = 2;
    while (taken.has(`${seed} (${n})`)) n += 1;
    return `${seed} (${n})`;
  }

  private load(): Box3dCollection {
    try {
      if (!fs.existsSync(this.file)) return emptyCollection();
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Box3dCollection> | null;
      const boxes = Array.isArray(raw?.boxes)
        ? raw.boxes
            .filter((item) => item && typeof item.id === 'string' && item.id)
            .map((item) => ({
              id: String(item.id),
              name: String(item.name || item.id),
              preset: normalizePreset(item.preset),
              createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
              updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
            }))
        : [];
      // activeId 指向已不存在的盒子时退回第一个：坏数据不能让「当前盒子」悬空
      const activeId = boxes.some((item) => item.id === raw?.activeId) ? String(raw?.activeId) : boxes[0]?.id ?? '';
      return { version: 1, activeId, boxes };
    } catch {
      // 损坏就按空集合起步：读不动不是用户能处理的错误，不该抛给启动流程
      return emptyCollection();
    }
  }

  /** 写失败只回错误、不改内存态，避免内存与磁盘各一套 */
  private commit(next: Box3dCollection): { ok: true } | { ok: false; error: string } {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      return { ok: false, error: `写入 3D-BOX 集合失败：${(err as Error)?.message || String(err)}` };
    }
    this.data = next;
    return { ok: true };
  }
}
