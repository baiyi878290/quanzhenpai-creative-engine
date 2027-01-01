import fs from 'node:fs';
import path from 'node:path';
import { satisfiesEngine, validateManifest, type QzPluginManifest } from './manifest.js';

export type PluginStatus = 'ok' | 'incompatible' | 'invalid';

export interface PluginEntry {
  id: string;
  dir: string;
  status: PluginStatus;
  reason?: string;
  manifest?: QzPluginManifest;
  enabled: boolean;
}

export interface PluginStoreOptions {
  pluginsDir: string;
  stateFile: string;
  appVersion: string;
}

/**
 * 插件目录扫描 + 启用状态。
 * 任何单个插件的问题都只落在它自己身上（invalid / incompatible），不影响其它插件加载。
 */
export class PluginStore {
  constructor(private readonly opts: PluginStoreOptions) {}

  get dir(): string {
    return this.opts.pluginsDir;
  }

  ensureDir(): void {
    fs.mkdirSync(this.opts.pluginsDir, { recursive: true });
  }

  private readState(): Record<string, boolean> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.stateFile, 'utf8')) as Record<string, unknown>;
      const state: Record<string, boolean> = {};
      for (const [id, value] of Object.entries(raw)) {
        if (typeof value === 'boolean') state[id] = value;
      }
      return state;
    } catch {
      return {};
    }
  }

  private writeState(state: Record<string, boolean>): void {
    fs.mkdirSync(path.dirname(this.opts.stateFile), { recursive: true });
    const tmp = `${this.opts.stateFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.opts.stateFile);
  }

  list(): PluginEntry[] {
    this.ensureDir();
    const state = this.readState();
    const entries: PluginEntry[] = [];
    for (const dirent of fs.readdirSync(this.opts.pluginsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const dir = path.join(this.opts.pluginsDir, dirent.name);
      const manifestFile = path.join(dir, 'plugin.json');
      if (!fs.existsSync(manifestFile)) {
        entries.push({ id: dirent.name, dir, status: 'invalid', reason: '缺少 plugin.json', enabled: false });
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      } catch (err) {
        entries.push({ id: dirent.name, dir, status: 'invalid', reason: `plugin.json 不是合法 JSON：${(err as Error).message}`, enabled: false });
        continue;
      }
      const checked = validateManifest(raw);
      if (!checked.ok || !checked.manifest) {
        entries.push({ id: dirent.name, dir, status: 'invalid', reason: checked.errors.join('；'), enabled: false });
        continue;
      }
      const manifest = checked.manifest;
      const range = manifest.engines?.quanzai;
      const compatible = satisfiesEngine(range, this.opts.appVersion);
      entries.push({
        id: manifest.id,
        dir,
        status: compatible ? 'ok' : 'incompatible',
        reason: compatible ? undefined : `需要全崽 ${range}，当前 ${this.opts.appVersion}`,
        manifest,
        // 未显式关掉的都算启用；装了就能用，减少一步操作
        enabled: state[manifest.id] !== false,
      });
    }
    return entries.sort((a, b) => a.id.localeCompare(b.id));
  }

  setEnabled(id: string, enabled: boolean): PluginEntry | null {
    const state = this.readState();
    state[id] = enabled;
    this.writeState(state);
    return this.list().find((entry) => entry.id === id) ?? null;
  }

  /** 可直接供 Agent 使用的插件（状态 ok 且已启用） */
  active(): PluginEntry[] {
    return this.list().filter((entry) => entry.status === 'ok' && entry.enabled && (entry.manifest?.capabilities?.tools?.length ?? 0) > 0);
  }

  /**
   * 从本地目录安装（P2 的「本地市场」：不联网，只认目录）。
   *
   * 顺序固定成「先验后用」：源目录必须有自己的 plugin.json 且能过校验 → 目标目录不能重名 →
   * 才复制。复制到临时目录再改名，避免装到一半留下半个插件把自己搞成 invalid。
   */
  installFrom(sourceDir: string, opts: { overwrite?: boolean } = {}): PluginInstallResult {
    const src = path.resolve(sourceDir);
    const manifestFile = path.join(src, 'plugin.json');
    if (!fs.existsSync(manifestFile)) return { ok: false, errors: [`源目录里没有 plugin.json：${src}`] };

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (err) {
      return { ok: false, errors: [`plugin.json 不是合法 JSON：${(err as Error).message}`] };
    }
    const checked = validateManifest(raw);
    if (!checked.ok || !checked.manifest) return { ok: false, errors: checked.errors };

    const manifest = checked.manifest;
    this.ensureDir();
    const target = path.join(this.opts.pluginsDir, manifest.id);
    if (fs.existsSync(target) && !opts.overwrite) {
      return { ok: false, errors: [`已存在同名插件：${manifest.id}（如需覆盖请显式指定 overwrite）`], id: manifest.id };
    }

    const staging = `${target}.installing-${process.pid}`;
    try {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.cpSync(src, staging, { recursive: true });
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(staging, target);
    } catch (err) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        // 暂存目录清不掉也不影响结论，错误已经带回去了
      }
      return { ok: false, errors: [`复制失败：${(err as Error).message}`], id: manifest.id };
    }

    const installed = this.list().find((entry) => entry.id === manifest.id) ?? null;
    return { ok: true, errors: [], id: manifest.id, entry: installed };
  }
}

export interface PluginInstallResult {
  ok: boolean;
  errors: string[];
  id?: string;
  entry?: PluginEntry | null;
}
