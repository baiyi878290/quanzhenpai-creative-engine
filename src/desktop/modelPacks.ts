/**
 * 能力包（模型资产）管理：把 482M 的 models 与 464M 的 asr 从安装包里挪出来，
 * 改成首次需要时下载安装到 userData/models/<id>，安装包体积因此能降一个数量级。
 *
 * 设计取舍：
 * - 只做「一个包 = 一个 zip + 一个 sha256」，不引入压缩库，解压用系统自带的 tar（Win10+ 内置 bsdtar 支持 zip）；
 * - 路径解析是纯函数，门禁可以直接在 Node 里跑真实分支，不需要起 Electron；
 * - 找不到就返回 null 并给出人话原因，绝不静默回退到"随便找个目录"。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export interface ModelPack {
  /** 包标识，同时作为 userData/models 下的目录名 */
  id: string;
  title: string;
  /** 这个包提供哪些能力，用于 UI 文案与缺失提示 */
  provides: string;
  version: string;
  /** 解压后的相对入口（例如 models/appliances），存在即认为已安装 */
  entry: string;
  file: string;
  sha256: string;
  sizeMB: number;
  url: string;
}

export interface PackState extends ModelPack {
  installed: boolean;
  dir: string;
}

/** 已安装目录：userData/models/<id> */
export function packDir(dataDir: string, id: string): string {
  return path.join(dataDir, 'models', id);
}

export function loadPackRegistry(file: string): ModelPack[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed?.packs) ? parsed.packs : [];
    return list.filter((item: ModelPack) => item && typeof item.id === 'string' && typeof item.file === 'string');
  } catch {
    return [];
  }
}

/** 已安装判定：入口存在且不是空目录 */
export function isPackInstalled(dataDir: string, pack: ModelPack): boolean {
  const entry = path.join(packDir(dataDir, pack.id), pack.entry);
  try {
    const stat = fs.statSync(entry);
    if (stat.isDirectory()) return fs.readdirSync(entry).length > 0;
    return stat.isFile();
  } catch {
    return false;
  }
}

export function packStates(dataDir: string, packs: ModelPack[]): PackState[] {
  return packs.map((pack) => ({
    ...pack,
    installed: isPackInstalled(dataDir, pack),
    dir: packDir(dataDir, pack.id),
  }));
}

/**
 * 资源解析顺序（诚实版）：
 *   1) 已安装的能力包（userData/models/<id>/...）
 *   2) 打包内置（resourcesPath/models，仅 Full 版有）
 *   3) 开发目录（appPath/assets/models）
 * 返回第一个真实存在的路径；都不存在返回 null，由调用方给出明确提示。
 */
export function resolveAsset(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function buildCandidates(input: {
  dataDir: string;
  packId: string;
  entry: string;
  resourcesPath?: string;
  appPath?: string;
  legacySubdir: string;
}): string[] {
  const { dataDir, packId, entry, resourcesPath, appPath, legacySubdir } = input;
  return [
    path.join(packDir(dataDir, packId), entry),
    resourcesPath ? path.join(resourcesPath, legacySubdir) : '',
    appPath ? path.join(appPath, 'assets', legacySubdir) : '',
  ].filter((item) => item.length > 0);
}

/** 缺包时给用户看的原因，而不是一个空路径 */
export function missingPackReason(pack: ModelPack | null, what: string): string {
  if (!pack) return `${what} 需要的能力包未登记，请检查 assets/model-packs.json`;
  return `${what} 需要能力包「${pack.title}」（约 ${pack.sizeMB}MB），当前未安装：请在 设置 → 存储 中下载安装`;
}

export interface DownloadOutcome {
  ok: boolean;
  bytes: number;
  /** 校验不通过时如实回报期望值与实算值，方便用户核对 */
  error?: string;
}

/**
 * 下载能力包并校验：非 2xx 原文透传，哈希不符则删除文件。
 * 没有 sha256 时直接拒绝——宁可不装，也不装一个无法验证的包。
 */
/** 下载进度：total 为 null 表示拿不到总长（不编造百分比） */
export interface DownloadProgress {
  received: number;
  total: number | null;
}

export async function downloadPackZip(
  pack: ModelPack,
  destFile: string,
  fetchImpl: typeof fetch = fetch,
  onProgress?: (info: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<DownloadOutcome> {
  if (!pack.sha256) {
    return { ok: false, bytes: 0, error: `${pack.title} 尚未产出校验值（sha256 为空），拒绝下载未经验证的包` };
  }
  try {
    const response = await fetchImpl(pack.url, signal ? { signal } : undefined);
    if (!response.ok) {
      return { ok: false, bytes: 0, error: `下载失败：HTTP ${response.status}` };
    }
    const lengthHeader = response.headers && typeof response.headers.get === 'function'
      ? Number(response.headers.get('content-length'))
      : NaN;
    const total = Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : null;
    // 流式读取：431MB 的包如果不报进度，用户只能盯着"下载中"三个字发呆
    const chunks: Buffer[] = [];
    let received = 0;
    const body = response.body as ReadableStream<Uint8Array> | null;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const chunk = Buffer.from(step.value);
        chunks.push(chunk);
        received += chunk.byteLength;
        // 取消：这里停手，半包不落盘（调用方负责清理临时文件）
        if (signal && signal.aborted) return { ok: false, bytes: received, error: '已取消下载' };
        if (onProgress) onProgress({ received, total });
      }
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (signal && signal.aborted) return { ok: false, bytes: 0, error: '已取消下载' };
      chunks.push(buffer);
      received = buffer.byteLength;
      if (onProgress) onProgress({ received, total });
    }
    const buffer = Buffer.concat(chunks);
    const actual = createHash('sha256').update(buffer).digest('hex');
    if (actual !== pack.sha256) {
      return { ok: false, bytes: 0, error: `校验不通过：期望 ${pack.sha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…` };
    }
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.writeFileSync(destFile, buffer);
    return { ok: true, bytes: buffer.byteLength };
  } catch (err) {
    return { ok: false, bytes: 0, error: `下载失败：${err instanceof Error ? err.message : String(err)}` };
  }
}
