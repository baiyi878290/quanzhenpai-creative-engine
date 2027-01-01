/**
 * 市场客户端：拉索引、按清单下载并逐个校验 sha256
 *
 * 不用 zip：条目直接给出文件清单，逐个 HTTP GET 取回并按哈希校验。
 * 这样只需要 HTTP + fs，不需要解压库，也更容易把「哪个文件坏了」说清楚。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseIndex, sha256Hex, type MarketEntry, type MarketIndex } from './index.js';

export interface MarketFetch {
  (url: string): Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

export interface MarketClientOptions {
  /** 门禁注入假实现用；默认用全局 fetch */
  fetchImpl?: MarketFetch;
  timeoutMs?: number;
}

export class MarketClient {
  private readonly fetchImpl: MarketFetch;

  constructor(private readonly opts: MarketClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? ((url) => fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 20000) }));
  }

  async fetchIndex(url: string): Promise<{ ok: true; index: MarketIndex } | { ok: false; errors: string[] }> {
    const target = String(url ?? '').trim();
    if (!target) return { ok: false, errors: ['缺少索引地址'] };
    let text: string;
    try {
      const res = await this.fetchImpl(target);
      if (!res.ok) return { ok: false, errors: [`拉取索引失败：HTTP ${res.status}`] };
      text = await res.text();
    } catch (err) {
      return { ok: false, errors: [`拉取索引失败：${(err as Error).message}`] };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      return { ok: false, errors: [`索引不是合法 JSON：${(err as Error).message}`] };
    }
    return parseIndex(raw);
  }

  /**
   * 把条目里的文件全部取回到 targetDir：每个文件边下边校验哈希，
   * 任何一个不匹配就整体失败，并把已写下的临时目录交给调用方清理。
   */
  async download(entry: MarketEntry, baseUrl: string, targetDir: string): Promise<{ ok: true; written: string[] } | { ok: false; errors: string[] }> {
    const errors: string[] = [];
    const written: string[] = [];
    const base = String(baseUrl).replace(/\/+$/, '');

    for (const file of entry.files) {
      const url = `${base}/${String(file.path).replace(/^\/+/, '')}`;
      const abs = path.join(targetDir, file.path);
      try {
        const res = await this.fetchImpl(url);
        if (!res.ok) {
          errors.push(`${file.path} 下载失败：HTTP ${res.status}`);
          continue;
        }
        const text = await res.text();
        const buffer = Buffer.from(text, 'utf8');
        const actual = sha256Hex(buffer);
        if (actual !== file.sha256.toLowerCase()) {
          errors.push(`${file.path} 的 sha256 不匹配（期望 ${file.sha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
          continue;
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, buffer);
        written.push(file.path);
      } catch (err) {
        errors.push(`${file.path} 下载异常：${(err as Error).message}`);
      }
    }

    if (errors.length) return { ok: false, errors };
    if (!fs.existsSync(path.join(targetDir, 'plugin.json'))) {
      return { ok: false, errors: ['下载完成但缺少 plugin.json，拒绝安装'] };
    }
    return { ok: true, written };
  }
}

/** 下载 + 校验用同一个临时目录，避免残留 */
export function marketTempDir(pluginsDir: string, id: string): string {
  return path.join(pluginsDir, `.market-tmp-${id}`);
}
