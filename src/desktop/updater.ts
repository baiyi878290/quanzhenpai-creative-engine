/**
 * 远程更新：全帧引擎（应用本体）与专家团（pack 内容包）两条独立通道。
 *
 * 边界（刻意不做的事）：
 * - 不自动替换正在运行的 exe：便携版单文件没有安装器，替换交给用户手动覆盖；
 * - 不在没有校验值时假装校验过：发布未提供 sha256 时结果里明确标注 verified=false；
 * - 专家团与本体各自判定版本，一条失败不影响另一条。
 *
 * 发布约定（两条通道都挂在同一个 GitHub Release 上，互不依赖）：
 *   tag: v0.50.0
 *   assets:
 *     app-manifest.json   { "version": "0.50.0", "notes": "...", "file": "QuanFrame 0.50.0.exe", "sha256": "..." }
 *     QuanFrame 0.50.0.exe
 *     pack-manifest.json  { "version": "0.3.2", "notes": "...", "file": "pack-v0.3.2.zip", "sha256": "..." }
 *     pack-v0.3.2.zip
 * 缺少 manifest 时：本体回落到「tag 即版本 + 第一个 .exe 资产」；专家团不回落，直接如实说明该发布未提供专家团包。
 */

import { errorText } from './errors.js';

export const UPDATE_REPO = 'baiyi878290/quanzhenpai-creative-engine';
export const RELEASES_API = `https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=10`;

export type UpdateChannel = 'app' | 'pack';

export const APP_MANIFEST_ASSET = 'app-manifest.json';
export const PACK_MANIFEST_ASSET = 'pack-manifest.json';

export interface ReleaseAsset {
  name: string;
  size: number;
  url: string;
}

export interface ReleaseEntry {
  tag: string;
  name: string;
  notes: string;
  draft: boolean;
  prerelease: boolean;
  publishedAt: string;
  assets: ReleaseAsset[];
}

export interface UpdateManifest {
  version: string;
  notes: string;
  file: string;
  sha256: string;
}

export interface UpdateCheck {
  channel: UpdateChannel;
  ok: boolean;
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  notes: string;
  /** 待下载的文件；没有可用资产时为 null */
  asset: { name: string; url: string; size: number; sha256: string } | null;
  /** 校验值是否由发布方提供；false 表示只能下载不能证明完整性 */
  verified: boolean;
  message: string;
  error?: string;
}

/** 解析 `1.2.3` / `1.2.3-beta.1`；非法返回 null */
export function parseVersion(input: string): { core: number[]; pre: string[] } | null {
  const text = String(input || '').trim().replace(/^v/i, '');
  const match = text.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  };
}

/** 语义化版本比较：a>b 返回正数，相等 0，a<b 负数；无法解析时按字符串兜底 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return String(a).localeCompare(String(b));
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  }
  if (!left.pre.length || !right.pre.length) {
    if (left.pre.length === right.pre.length) return 0;
    return left.pre.length ? -1 : 1;
  }
  const length = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < length; i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x.localeCompare(y);
  }
  return 0;
}

/** 把 GitHub releases 接口的原始 JSON 收敛成内部结构，字段缺失不抛错 */
export function normalizeReleases(payload: unknown): ReleaseEntry[] {
  if (!Array.isArray(payload)) return [];
  return payload.map((raw) => {
    const item = (raw || {}) as Record<string, unknown>;
    const assets = Array.isArray(item.assets) ? item.assets : [];
    return {
      tag: String(item.tag_name || ''),
      name: String(item.name || item.tag_name || ''),
      notes: String(item.body || ''),
      draft: Boolean(item.draft),
      prerelease: Boolean(item.prerelease),
      publishedAt: String(item.published_at || ''),
      assets: assets.map((asset) => {
        const a = (asset || {}) as Record<string, unknown>;
        return {
          name: String(a.name || ''),
          size: Number(a.size || 0),
          url: String(a.browser_download_url || ''),
        };
      }),
    };
  });
}

function findAsset(entry: ReleaseEntry, name: string): ReleaseAsset | null {
  return entry.assets.find((asset) => asset.name.toLowerCase() === name.toLowerCase()) || null;
}

/** manifest 只有带 version 才算有效，避免把空文件当成「已发布」 */
export function readManifest(text: string): UpdateManifest | null {
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const version = String(data.version || '').trim();
    if (!version) return null;
    return {
      version,
      notes: String(data.notes || ''),
      file: String(data.file || ''),
      sha256: String(data.sha256 || '').trim().toLowerCase(),
    };
  } catch {
    return null;
  }
}

export interface CheckOptions {
  channel: UpdateChannel;
  currentVersion: string;
  releases: ReleaseEntry[];
  /** 读取某个发布资产里的文本（通常是 manifest）；缺失时返回 null */
  readAssetText: (entry: ReleaseEntry, asset: ReleaseAsset) => Promise<string | null>;
}

function pickRelease(channel: UpdateChannel, releases: ReleaseEntry[]): ReleaseEntry | null {
  const usable = releases.filter((entry) => !entry.draft && !entry.prerelease);
  if (!usable.length) return null;
  if (channel === 'app') return usable[0];
  // 专家团：挑最近一个真的带了 pack manifest 的发布，避免被「只发本体」的版本挡住
  return usable.find((entry) => findAsset(entry, PACK_MANIFEST_ASSET)) || null;
}

function pickBinaryAsset(channel: UpdateChannel, entry: ReleaseEntry, manifest: UpdateManifest | null): ReleaseAsset | null {
  if (manifest && manifest.file) {
    const named = findAsset(entry, manifest.file);
    if (named) return named;
  }
  const suffix = channel === 'app' ? '.exe' : '.zip';
  return entry.assets.find((asset) => asset.name.toLowerCase().endsWith(suffix)) || null;
}

/**
 * 检查一条通道是否有新版本。
 * 不联网、只吃传入的 releases，便于门禁在本地跑真实分支逻辑。
 */
export async function checkChannel(options: CheckOptions): Promise<UpdateCheck> {
  const { channel, currentVersion, releases, readAssetText } = options;
  const base: UpdateCheck = {
    channel,
    ok: true,
    currentVersion,
    latestVersion: '',
    hasUpdate: false,
    notes: '',
    asset: null,
    verified: false,
    message: '',
  };

  const entry = pickRelease(channel, releases);
  if (!entry) {
    return {
      ...base,
      message: channel === 'pack'
        ? '最近一次发布没有附带专家团包（缺少 pack-manifest.json），专家团保持当前版本'
        : '还没有可用的已发布版本',
    };
  }

  const manifestAsset = findAsset(entry, channel === 'app' ? APP_MANIFEST_ASSET : PACK_MANIFEST_ASSET);
  let manifest: UpdateManifest | null = null;
  if (manifestAsset) {
    const text = await readAssetText(entry, manifestAsset);
    manifest = text ? readManifest(text) : null;
  }

  if (channel === 'pack' && !manifest) {
    return {
      ...base,
      message: `${entry.tag} 的专家团 manifest 读不出来，已跳过（不改动当前专家团）`,
    };
  }

  const latestVersion = manifest?.version || entry.tag.replace(/^v/i, '');
  const latestParsed = parseVersion(latestVersion);
  if (!latestParsed) {
    return {
      ...base,
      ok: false,
      error: `版本号无法解析：${latestVersion}`,
      message: '发布里的版本号不合法，未做任何更新',
    };
  }

  const asset = pickBinaryAsset(channel, entry, manifest);
  const notes = manifest?.notes || entry.notes || '';
  const sha256 = manifest?.sha256 || '';
  const hasUpdate = compareVersions(latestVersion, currentVersion) > 0;

  if (hasUpdate && !asset) {
    return {
      ...base,
      ok: false,
      latestVersion,
      notes,
      error: `发布 ${entry.tag} 缺少${channel === 'app' ? '安装包（.exe）' : '专家团包（.zip）'}`,
      message: '新版本缺少可下载文件，未做任何更新',
    };
  }

  return {
    ...base,
    latestVersion,
    hasUpdate,
    notes,
    asset: asset ? { name: asset.name, url: asset.url, size: asset.size, sha256 } : null,
    verified: Boolean(sha256),
    message: hasUpdate
      ? `发现新版本 ${latestVersion}（当前 ${currentVersion}）${sha256 ? '' : '，该发布未提供 sha256，只能下载无法校验'}`
      : `已是最新（${currentVersion}）`,
  };
}

export interface InstallDeps {
  download: (url: string, destPath: string) => Promise<void>;
  sha256: (filePath: string) => Promise<string>;
  remove: (target: string) => Promise<void>;
}

export interface InstallResult {
  ok: boolean;
  path: string;
  verified: boolean;
  error?: string;
}

/** 下载 + 校验；校验值由发布提供且不一致时删掉坏文件，避免用户误运行 */
export async function downloadVerified(
  deps: InstallDeps,
  check: UpdateCheck,
  destPath: string,
): Promise<InstallResult> {
  if (!check.asset) {
    return { ok: false, path: '', verified: false, error: '没有可下载的文件' };
  }
  try {
    await deps.download(check.asset.url, destPath);
  } catch (err) {
    return { ok: false, path: '', verified: false, error: errorText(err) };
  }
  if (!check.asset.sha256) {
    return {
      ok: true,
      path: destPath,
      verified: false,
      error: `下载完成，但发布未提供 sha256，无法证明文件完整性：${destPath}`,
    };
  }
  let actual = '';
  try {
    actual = (await deps.sha256(destPath)).toLowerCase();
  } catch (err) {
    return { ok: false, path: destPath, verified: false, error: '校验失败：' + errorText(err) };
  }
  if (actual !== check.asset.sha256) {
    await deps.remove(destPath).catch(() => undefined);
    return {
      ok: false,
      path: '',
      verified: true,
      error: `校验不通过：期望 ${check.asset.sha256}，实际 ${actual}（文件已删除）`,
    };
  }
  return { ok: true, path: destPath, verified: true };
}
