/**
 * 联网检索配置：dataDir()/websearch.json
 *
 * 与其他配置分开存放（同 gen3d.json 的做法）：里面有 Key，读写只在本模块，
 * 对外一律脱敏。provider 留空时由工具侧按 Key 推断，都没有就回退 DuckDuckGo。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WebSearchConfig } from '../tools/types.js';

export type WebProvider = NonNullable<WebSearchConfig['provider']>;

export const WEB_PROVIDERS: Array<{ id: WebProvider; label: string; needKey: boolean }> = [
  { id: 'bing', label: 'Bing（免 Key）', needKey: false },
  { id: 'duckduckgo', label: 'DuckDuckGo（免 Key）', needKey: false },
  { id: 'tavily', label: 'Tavily', needKey: true },
  { id: 'brave', label: 'Brave Search', needKey: true },
  { id: 'serper', label: 'Serper（Google）', needKey: true },
];

export function webSearchConfigFile(dataDir: string): string {
  return path.join(dataDir, 'websearch.json');
}

export function readWebSearchConfig(dataDir: string): WebSearchConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(webSearchConfigFile(dataDir), 'utf8')) as WebSearchConfig;
    const provider = String(raw?.provider ?? '').trim().toLowerCase();
    return {
      provider: (provider as WebProvider) || '',
      apiKey: String(raw?.apiKey ?? '').trim(),
    };
  } catch {
    return { provider: '', apiKey: '' };
  }
}

/** 当前生效的检索方式：有 Key 用 Key，没有就 Bing（国内可直连） */
export function effectiveWebProvider(config: WebSearchConfig): WebProvider {
  const provider = String(config.provider || '').trim().toLowerCase() as WebProvider;
  if (provider && provider !== 'bing' && provider !== 'duckduckgo' && !config.apiKey) return 'bing';
  return provider || 'bing';
}

export function maskWebKey(key: string): string {
  const text = String(key || '');
  if (!text) return '';
  if (text.length <= 8) return `${text.slice(0, 2)}····`;
  return `${text.slice(0, 4)}····${text.slice(-4)}`;
}

export interface WebSearchSaveResult {
  ok: boolean;
  error?: string;
  provider: WebProvider;
  key: string;
  status: string;
}

/** 保存配置：apiKey 留空表示「不改动」，显式传空串清空需用 clearKey */
export function saveWebSearchConfig(
  dataDir: string,
  input: { provider?: string; apiKey?: string; clearKey?: boolean },
): WebSearchSaveResult {
  const current = readWebSearchConfig(dataDir);
  const provider = String(input.provider ?? current.provider ?? '').trim().toLowerCase() as WebProvider;
  if (provider && !WEB_PROVIDERS.some((item) => item.id === provider)) {
    return { ok: false, error: `未知服务商：${provider}`, provider: 'duckduckgo', key: '', status: '' };
  }
  const nextKey = input.clearKey
    ? ''
    : String(input.apiKey ?? '').trim() || current.apiKey || '';
  const next: WebSearchConfig = { provider, apiKey: nextKey };
  fs.mkdirSync(dataDir, { recursive: true });
  const file = webSearchConfigFile(dataDir);
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
  const effective = effectiveWebProvider(next);
  const label = WEB_PROVIDERS.find((item) => item.id === effective)?.label ?? effective;
  return {
    ok: true,
    provider: effective,
    key: maskWebKey(nextKey),
    status: nextKey
      ? `已保存（Key ${maskWebKey(nextKey)}）· 生效：${label}`
      : `已保存 · 生效：${label}（无需 Key）`,
  };
}
