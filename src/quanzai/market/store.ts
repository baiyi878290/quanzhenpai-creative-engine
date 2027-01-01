/**
 * 市场安装器：受信任发布者 + 签名校验 + 清单哈希 + 委托 PluginStore 落盘
 *
 * 安装顺序不可交换：
 *   1 签名先验（条目被篡改过就别往下走）
 *   2 发布者必须已被信任（否则提示指纹，由用户显式信任）
 *   3 逐个文件下载并按 sha256 校验
 *   4 交给 PluginStore.installFrom 做清单校验与原子复制
 */
import fs from 'node:fs';
import path from 'node:path';
import { PluginStore, type PluginEntry } from '../plugins/loader.js';
import { MarketClient, marketTempDir, type MarketClientOptions } from './client.js';
import { entryStatus, isValidPublicKey, keyFingerprint, type MarketEntry } from './index.js';

export interface TrustedKey {
  fingerprint: string;
  publicKey: string;
  label: string;
  addedAt: string;
}

interface TrustFile {
  keys: TrustedKey[];
}

export class MarketStore {
  private readonly client: MarketClient;

  constructor(
    private readonly opts: {
      userDataDir: string;
      plugins: PluginStore;
      fetchImpl?: MarketClientOptions['fetchImpl'];
      client?: MarketClient;
    },
  ) {
    this.client = opts.client ?? new MarketClient({ fetchImpl: opts.fetchImpl });
  }

  private trustFile(): string {
    return path.join(this.opts.userDataDir, 'market-trusted.json');
  }

  readTrusted(): TrustedKey[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.trustFile(), 'utf8')) as TrustFile;
      if (!Array.isArray(raw.keys)) return [];
      return raw.keys.filter((key) => key && typeof key.fingerprint === 'string' && typeof key.publicKey === 'string');
    } catch {
      return [];
    }
  }

  private writeTrusted(keys: TrustedKey[]): void {
    const file = this.trustFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ keys } satisfies TrustFile, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  /** 信任一个发布者公钥；不合法直接拒绝，重复信任是幂等的 */
  trust(publicKey: string, label = ''): { ok: boolean; fingerprint?: string; errors: string[] } {
    const key = String(publicKey ?? '').trim();
    if (!isValidPublicKey(key)) return { ok: false, errors: ['不是合法的 ed25519 公钥（SPKI base64）'] };
    const fingerprint = keyFingerprint(key);
    const keys = this.readTrusted();
    if (!keys.some((item) => item.fingerprint === fingerprint)) {
      keys.push({ fingerprint, publicKey: key, label: String(label).slice(0, 60), addedAt: new Date().toISOString() });
      this.writeTrusted(keys);
    }
    return { ok: true, fingerprint, errors: [] };
  }

  untrust(fingerprint: string): { ok: boolean; removed: number } {
    const keys = this.readTrusted();
    const next = keys.filter((key) => key.fingerprint !== fingerprint);
    this.writeTrusted(next);
    return { ok: true, removed: keys.length - next.length };
  }

  async fetchIndex(url: string) {
    const result = await this.client.fetchIndex(url);
    if (!result.ok) return result;
    const trusted = this.readTrusted().map((key) => key.fingerprint);
    return {
      ok: true as const,
      index: result.index,
      entries: result.index.entries.map((entry) => entryStatus(entry, trusted)),
    };
  }

  /** 安装一个条目：签名 → 信任 → 下载校验 → 交给插件存储 */
  async install(entry: MarketEntry, baseUrl: string): Promise<{ ok: boolean; id?: string; errors: string[]; entry?: PluginEntry | null }> {
    const trusted = this.readTrusted().map((key) => key.fingerprint);
    const status = entryStatus(entry, trusted);

    if (!status.signatureOk) return { ok: false, id: entry.id, errors: [`签名校验失败：${status.signatureReason}`] };
    if (!status.trusted) {
      return {
        ok: false,
        id: entry.id,
        errors: [`发布者未被信任（指纹 ${status.fingerprint}）：确认来源后先点「信任此发布者」`],
      };
    }

    const temp = marketTempDir(this.opts.plugins.dir, entry.id);
    fs.rmSync(temp, { recursive: true, force: true });
    fs.mkdirSync(temp, { recursive: true });
    try {
      const downloaded = await this.client.download(entry, baseUrl, temp);
      if (!downloaded.ok) return { ok: false, id: entry.id, errors: downloaded.errors };

      const installed = this.opts.plugins.installFrom(temp, { overwrite: true });
      if (!installed.ok) return { ok: false, id: entry.id, errors: installed.errors };
      return { ok: true, id: entry.id, errors: [], entry: installed.entry };
    } finally {
      // 无论成败都不留临时目录：半截文件比没有文件更危险
      try {
        fs.rmSync(temp, { recursive: true, force: true });
      } catch {
        // 清理失败不影响结论
      }
    }
  }
}
