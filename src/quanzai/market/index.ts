/**
 * 插件市场 v1：索引格式、规范化序列化、签名与哈希校验
 *
 * 这一层刻意不碰网络，全是纯函数，方便门禁逐条断言。
 * 三条硬规矩：
 *  1. 签名对象是「去掉 signature 后的条目」的**规范化 JSON**，键序无关，否则换个字段顺序就验不过；
 *  2. 每个文件都要带 sha256，下载后逐个校验，任何一个不匹配整体作废；
 *  3. 发布者公钥必须先进受信任列表，签名有效但没被信任同样不装。
 */
import crypto from 'node:crypto';

export interface MarketFile {
  /** 插件目录内的相对路径 */
  path: string;
  sha256: string;
}

export interface MarketEntry {
  id: string;
  name: string;
  version: string;
  /** 发布者公钥：SPKI DER 的 base64（与 PEM 等价，省掉换行转义） */
  publisherKey: string;
  description?: string;
  files: MarketFile[];
  /** 对「去掉 signature 的条目」按 canonicalJson 序列化后的 ed25519 签名（base64） */
  signature: string;
}

export interface MarketIndex {
  schema: 'qz-market/1';
  updatedAt: string;
  baseUrl: string;
  entries: MarketEntry[];
}

export const MARKET_SCHEMA = 'qz-market/1';

/** 稳定序列化：对象按键名排序、数组保序；用于签名与校验，两边必须用同一实现 */
export function canonicalJson(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        if (source[key] === undefined) continue;
        out[key] = walk(source[key]);
      }
      return out;
    }
    return input;
  };
  return JSON.stringify(walk(value));
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 公钥指纹：sha256(SPKI DER) 的前 16 个 hex，给人看的一串 */
export function keyFingerprint(spkiBase64: string): string {
  const hex = sha256Hex(Buffer.from(String(spkiBase64), 'base64'));
  return hex.slice(0, 16).match(/.{4}/g)?.join('-') ?? hex.slice(0, 16);
}

/** 是否是合法的 ed25519 SPKI 公钥（不合法的直接拒绝，不猜） */
export function isValidPublicKey(spkiBase64: string): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spkiBase64, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

/** 被签名的负载：条目去掉 signature 后的规范化 JSON */
export function signedPayload(entry: MarketEntry): string {
  const { signature, ...rest } = entry;
  void signature;
  return canonicalJson(rest);
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export function verifyEntrySignature(entry: MarketEntry): VerifyResult {
  if (!isValidPublicKey(entry.publisherKey)) return { ok: false, reason: '发布者公钥不是合法的 ed25519 SPKI' };
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(entry.publisherKey, 'base64'), format: 'der', type: 'spki' });
    const ok = crypto.verify(null, Buffer.from(signedPayload(entry), 'utf8'), key, Buffer.from(entry.signature, 'base64'));
    return ok ? { ok: true } : { ok: false, reason: '签名校验不通过（条目可能被改动）' };
  } catch (err) {
    return { ok: false, reason: `签名校验异常：${(err as Error).message}` };
  }
}

/** 索引结构校验：宁可直接判坏，也不要半截数据进 UI */
export function parseIndex(raw: unknown): { ok: true; index: MarketIndex } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['索引必须是 JSON 对象'] };
  const data = raw as Record<string, unknown>;
  if (data.schema !== MARKET_SCHEMA) errors.push(`schema 必须是 ${MARKET_SCHEMA}`);
  const baseUrl = String(data.baseUrl ?? '').trim();
  if (!/^https?:\/\//.test(baseUrl) && !/^file:\/\//.test(baseUrl)) errors.push('baseUrl 必须是 http(s):// 或 file:// 地址');
  if (!Array.isArray(data.entries)) errors.push('entries 必须是数组');

  const entries: MarketEntry[] = [];
  if (Array.isArray(data.entries)) {
    data.entries.forEach((item, index) => {
      const entry = (item ?? {}) as Record<string, unknown>;
      const label = String(entry.id ?? `#${index + 1}`);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(String(entry.id ?? ''))) errors.push(`${label} 的 id 不合法`);
      if (!String(entry.name ?? '').trim()) errors.push(`${label} 缺少 name`);
      if (!/^v?\d+\.\d+\.\d+/.test(String(entry.version ?? ''))) errors.push(`${label} 的 version 必须是 x.y.z`);
      if (!isValidPublicKey(String(entry.publisherKey ?? ''))) errors.push(`${label} 的 publisherKey 不是合法 ed25519 公钥`);
      if (!String(entry.signature ?? '').trim()) errors.push(`${label} 缺少 signature`);
      const files = Array.isArray(entry.files) ? entry.files : null;
      if (!files || !files.length) errors.push(`${label} 的 files 不能为空`);
      else {
        files.forEach((file, fileIndex) => {
          const item2 = (file ?? {}) as Record<string, unknown>;
          const rel = String(item2.path ?? '');
          if (!rel || rel.startsWith('/') || rel.split(/[\\/]/).includes('..')) errors.push(`${label} 第 ${fileIndex + 1} 个文件路径非法`);
          if (!/^[0-9a-f]{64}$/i.test(String(item2.sha256 ?? ''))) errors.push(`${label} 第 ${fileIndex + 1} 个文件的 sha256 必须是 64 位十六进制`);
        });
        if (!files.some((file) => String((file as Record<string, unknown>).path ?? '') === 'plugin.json')) {
          errors.push(`${label} 的 files 必须包含 plugin.json`);
        }
      }
      if (errors.length) return;
      entries.push({
        id: String(entry.id),
        name: String(entry.name),
        version: String(entry.version),
        publisherKey: String(entry.publisherKey),
        description: entry.description === undefined ? undefined : String(entry.description),
        signature: String(entry.signature),
        files: (files ?? []).map((file) => {
          const item2 = (file ?? {}) as Record<string, unknown>;
          return { path: String(item2.path), sha256: String(item2.sha256).toLowerCase() };
        }),
      });
    });
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    index: { schema: MARKET_SCHEMA, updatedAt: String(data.updatedAt ?? ''), baseUrl, entries },
  };
}

/** 给界面用的条目摘要：把「能不能装」的前置条件一次算清 */
export interface EntryStatus {
  entry: MarketEntry;
  fingerprint: string;
  signatureOk: boolean;
  signatureReason: string;
  trusted: boolean;
}

export function entryStatus(entry: MarketEntry, trustedFingerprints: string[]): EntryStatus {
  const verify = verifyEntrySignature(entry);
  const fingerprint = keyFingerprint(entry.publisherKey);
  return {
    entry,
    fingerprint,
    signatureOk: verify.ok,
    signatureReason: verify.ok ? '' : verify.reason,
    trusted: trustedFingerprints.includes(fingerprint),
  };
}
