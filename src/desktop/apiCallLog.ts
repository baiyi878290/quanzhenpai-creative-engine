/**
 * 接口调用记录（只存元数据）。
 *
 * 为什么单独一个模块：调用发生在 src/llm.ts（Node 侧，CLI 与桌面端共用），
 * 而落盘目录由主进程决定，所以这里用 configureApiCallLog() 注入根目录，
 * 未注入时退到 `<os.tmpdir()>/mcodex-api-calls`，保证 CLI/单测也不会崩。
 *
 * 硬约束（用户选择「只存元数据」）：
 *   - 绝不落 apiKey、Authorization 头、messages 正文、响应正文；
 *   - host 只存 origin，不存完整 URL（避免把网关的签名参数写进日志）；
 *   - 出错只留 ≤200 字的摘要。
 *
 * 落盘形态：<root>/YYYY-MM-DD.ndjson，一行一条；保留 30 天；单文件 5MB 上限，
 * 超限后停止追加并返回警告（宁可少记，也不能把磁盘写满或静默丢数据）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ApiCallRecord {
  at: string;
  /** 档案 id；走旧 apiConfigs 或默认配置时为空串 */
  profileId: string;
  profileName: string;
  purpose: 'chat' | 'storyboard' | 'vision' | 'test';
  provider: string;
  model: string;
  /** 只保留 origin，如 ai.yuliapi.com */
  host: string;
  /** HTTP 状态码；网络层失败（没有响应）时为 0 */
  status: number;
  ok: boolean;
  ms: number;
  stream: boolean;
  usage?: { prompt: number; completion: number; total: number };
  errorCode?: string;
  errorBrief?: string;
}

export interface ApiCallLogQuery {
  /** YYYY-MM-DD；缺省读最近一份 */
  date?: string;
  limit?: number;
}

const MAX_DAYS = 30;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.ndjson$/;

let rootOverride: string | null = null;
let lastWarn = '';

/** 主进程启动时注入真实数据目录；传空串清空覆盖（测试用） */
export function configureApiCallLog(dataDir?: string): void {
  rootOverride = dataDir ? path.join(dataDir, 'api-calls') : null;
  lastWarn = '';
}

export function apiCallLogDir(): string {
  return rootOverride ?? path.join(os.tmpdir(), 'mcodex-api-calls');
}

function ensureDir(): string {
  const dir = apiCallLogDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

function fileOf(date: string): string {
  return path.join(apiCallLogDir(), `${date}.ndjson`);
}

/** 只保留白名单字段：即使调用方多传了东西（比如整个 body），也不会被写进磁盘 */
function sanitize(record: ApiCallRecord): ApiCallRecord {
  const brief = typeof record.errorBrief === 'string' ? record.errorBrief.slice(0, 200) : undefined;
  return {
    at: record.at,
    profileId: String(record.profileId ?? ''),
    profileName: String(record.profileName ?? ''),
    purpose: record.purpose,
    provider: String(record.provider ?? ''),
    model: String(record.model ?? ''),
    host: String(record.host ?? ''),
    status: Number.isFinite(record.status) ? record.status : 0,
    ok: Boolean(record.ok),
    ms: Math.max(0, Math.round(Number(record.ms) || 0)),
    stream: Boolean(record.stream),
    ...(record.usage ? { usage: record.usage } : {}),
    ...(record.errorCode ? { errorCode: String(record.errorCode).slice(0, 60) } : {}),
    ...(brief ? { errorBrief: brief } : {}),
  };
}

/** 从完整地址里只取 origin，取不到就返回原串的前 60 字（绝不写查询串） */
export function hostOf(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return url.host;
  } catch {
    return String(endpoint ?? '').slice(0, 60);
  }
}

/**
 * 追加一条记录。返回 {ok:false, warning} 表示没写进去（目录只读/超限），
 * 调用方拿到 warning 后可以选择提示用户，但**不要**因此让业务失败。
 */
export function recordApiCall(record: ApiCallRecord): { ok: boolean; warning?: string } {
  try {
    const dir = ensureDir();
    const file = fileOf(dayOf(new Date(record.at || Date.now())));
    const stat = fs.existsSync(file) ? fs.statSync(file) : null;
    if (stat && stat.size >= MAX_FILE_BYTES) {
      const warning = `今天的调用记录已达 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB 上限，后续记录不再写入`;
      if (lastWarn !== warning) {
        lastWarn = warning;
        console.warn('[api-call-log]', warning, dir);
      }
      return { ok: false, warning };
    }
    fs.appendFileSync(file, `${JSON.stringify(sanitize(record))}\n`, 'utf8');
    return { ok: true };
  } catch (err) {
    const warning = `调用记录写入失败：${(err as Error).message}`;
    if (lastWarn !== warning) {
      lastWarn = warning;
      console.warn('[api-call-log]', warning);
    }
    return { ok: false, warning };
  }
}

function listDates(): string[] {
  try {
    return fs
      .readdirSync(apiCallLogDir())
      .map((name) => FILE_RE.exec(name)?.[1] ?? '')
      .filter(Boolean)
      .sort();
  } catch {
    return [];
  }
}

/** 读记录：默认最近一天、最近 50 条，按时间倒序（最新的在最前） */
export function readApiCalls(query: ApiCallLogQuery = {}): ApiCallRecord[] {
  const limit = Math.max(1, Math.min(500, Math.round(Number(query.limit) || 50)));
  const dates = listDates();
  const date = query.date && FILE_RE.test(`${query.date}.ndjson`) ? query.date : dates[dates.length - 1];
  if (!date) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(fileOf(date), 'utf8');
  } catch {
    return [];
  }
  const out: ApiCallRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      out.push(JSON.parse(text) as ApiCallRecord);
    } catch {
      // 半行（写入中断）直接跳过，不让整份日志读不出来
    }
  }
  return out.reverse().slice(0, limit);
}

/** 清空全部记录文件，返回删除数量 */
export function clearApiCalls(): number {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(apiCallLogDir())) {
      if (!FILE_RE.test(name)) continue;
      fs.rmSync(path.join(apiCallLogDir(), name), { force: true });
      removed++;
    }
  } catch {
    // 目录不存在＝没有记录
  }
  return removed;
}

/** 启动时清理过期文件（保留 MAX_DAYS 天）：只删自己的 ndjson，不碰目录里别的文件 */
export function pruneApiCalls(now = new Date()): number {
  const keep = new Set<string>();
  for (let i = 0; i < MAX_DAYS; i += 1) {
    const day = new Date(now.getTime() - i * 86400000);
    keep.add(dayOf(day));
  }
  let removed = 0;
  for (const date of listDates()) {
    if (keep.has(date)) continue;
    try {
      fs.rmSync(fileOf(date), { force: true });
      removed++;
    } catch {
      // 删不掉就留着，下次再试
    }
  }
  return removed;
}
