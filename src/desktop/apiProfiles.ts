/**
 * 多模型档案（apiProfiles）：让同一台机器上可以同时保存多个云端模型接口。
 *
 * 背景（2027-01-02 用户反馈）：
 *   - `apiConfigs` 是「槽位 → 单份配置」，一个 llm 槽位只能存一个模型，接第二个就把第一个覆盖掉；
 *   - 对话链路把地址硬拼成 `${baseUrl}/chat/completions`，用户粘贴完整地址
 *     （如 https://ai.yuliapi.com/v1/chat/completions）会拼成 `.../chat/completions/chat/completions` → 404；
 *   - 界面上的「接口路径」字段只被测试按钮使用，真实调用完全忽略它，于是「测试通过但对话失败」。
 *
 * 本文件只做纯函数（无 fs、无 Electron），门禁可以直接在 Node 里断言：
 *   splitEndpoint      —— 把用户粘贴的地址拆成 baseUrl + path（幂等）
 *   resolveChatEndpoint—— 唯一出口，任何调用方都不再自己拼 "/chat/completions"
 *   normalizeApiProfiles—— 白名单收敛，防止新增字段被 normalize 丢掉
 *   pickProfileFor     —— 按用途（对话/分镜/看图）取档案
 */

/** 档案服务哪一类调用：一个档案可以同时服务多个用途 */
export type ApiProfilePurpose = 'chat' | 'storyboard' | 'vision';

/** 请求体风格：openai = 现有全量字段；minimal = 只发标准最小字段，兼容第三方网关 */
export type ApiCompatMode = 'openai' | 'minimal';

/** 对话接口的标准路径：全局只在这里出现一次字面量 */
export const CHAT_PATH = '/chat/completions';

export interface ApiProfile {
  id: string;
  /** 用户可读名，例如「yuliapi · gpt-6.1-terra」 */
  name: string;
  /** 服务商模板 id 或 'openai-compatible' */
  provider: string;
  /** 规整后一定不含 /chat/completions */
  baseUrl: string;
  /** 默认 /chat/completions，可改成网关自定路径 */
  path: string;
  model: string;
  apiKey: string;
  /** 附加请求头（JSON 文本） */
  headers: string;
  /** 附加请求体参数（JSON 文本） */
  extra: string;
  compat: ApiCompatMode;
  purposes: ApiProfilePurpose[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

const PURPOSES: ApiProfilePurpose[] = ['chat', 'storyboard', 'vision'];

const isPurpose = (value: unknown): value is ApiProfilePurpose =>
  typeof value === 'string' && (PURPOSES as string[]).includes(value);

/**
 * 把一个地址拆成 baseUrl + path。
 *
 * 规则（按顺序）：
 *  1) 去掉首尾空白与尾部所有斜杠（`https://x/v1/` → `https://x/v1`）；
 *  2) 若地址里出现 `/chat/completions`，把它及之后的部分整体当作 path，
 *     前面留作 baseUrl —— 这样用户粘贴完整接入地址也能直接用；
 *  3) path 为空时补 CHAT_PATH；
 *  4) 幂等：对结果再调一次不会变化。
 *
 * 注意：带查询串的地址（`.../chat/completions?x=1`）会把查询串一并保留在 path 里，
 * 因为那通常意味着网关要求，删掉反而调不通。
 */
export function splitEndpoint(input: { baseUrl?: string; path?: string }): { baseUrl: string; path: string } {
  const rawBase = String(input.baseUrl ?? '').trim();
  const rawPath = String(input.path ?? '').trim();
  const strip = (text: string): string => text.replace(/\/+$/, '');
  let base = strip(rawBase);
  let path = rawPath;

  const marker = base.indexOf(CHAT_PATH);
  if (marker >= 0) {
    // 地址里已经带了 /chat/completions：切出来当路径，避免后面再拼一次
    const tail = base.slice(marker);
    base = strip(base.slice(0, marker));
    // 用户同时填了 path 时以地址里的为准（地址更具体）
    path = tail;
  }
  if (!path) path = CHAT_PATH;
  else if (!path.startsWith('/')) path = `/${path}`;
  // 去掉 path 尾斜杠，但保留查询串原样
  path = path.replace(/\/+$/, '') || CHAT_PATH;
  return { baseUrl: base, path };
}

/** 折叠重复的 /chat/completions（历史配置可能已经被拼坏并存进 settings.json） */
export function collapseChatPath(url: string): string {
  const text = String(url ?? '').trim();
  if (!text) return '';
  const duplicated = `${CHAT_PATH}${CHAT_PATH}`;
  let out = text;
  while (out.includes(duplicated)) out = out.split(duplicated).join(CHAT_PATH);
  return out;
}

/**
 * 唯一出口：算出真正要请求的地址。
 * 对话链路、设置页「测试」按钮、调用记录都必须走这里，避免三处各拼一次（历史 Bug 的成因）。
 */
export function resolveChatEndpoint(profile: { baseUrl?: string; path?: string }): string {
  const { baseUrl, path } = splitEndpoint(profile);
  if (!baseUrl) return '';
  return collapseChatPath(`${baseUrl}${path}`);
}

const text = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value.trim() : fallback;

const newId = (): string => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** 白名单收敛：只认登记字段，避免 normalize 阶段把新字段悄悄丢掉 */
export function normalizeApiProfiles(raw: unknown): ApiProfile[] {
  if (!Array.isArray(raw)) return [];
  const out: ApiProfile[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const src = item as Partial<ApiProfile>;
    const id = text(src.id) || newId();
    if (seen.has(id)) continue;
    const endpoint = splitEndpoint({ baseUrl: src.baseUrl, path: src.path });
    if (!endpoint.baseUrl) continue; // 没有地址的档案没有意义，直接丢弃
    const purposes = Array.isArray(src.purposes)
      ? [...new Set(src.purposes.filter(isPurpose))]
      : [];
    seen.add(id);
    out.push({
      id,
      name: text(src.name) || endpoint.baseUrl,
      provider: text(src.provider) || 'openai-compatible',
      baseUrl: endpoint.baseUrl,
      path: endpoint.path,
      model: text(src.model),
      apiKey: text(src.apiKey),
      headers: text(src.headers),
      extra: text(src.extra),
      compat: src.compat === 'minimal' ? 'minimal' : 'openai',
      // 没写用途时默认当对话模型用：用户新建档案的目的几乎都是接对话
      purposes: purposes.length ? purposes : ['chat'],
      enabled: Boolean(src.enabled),
      createdAt: text(src.createdAt) || new Date().toISOString(),
      updatedAt: text(src.updatedAt) || new Date().toISOString(),
    });
  }
  return out;
}

/** 按用途取第一条「启用且声明了该用途」的档案；没有则返回 null，由调用方回落旧配置 */
export function pickProfileFor(profiles: ApiProfile[], purpose: ApiProfilePurpose): ApiProfile | null {
  for (const profile of profiles) {
    if (!profile || !profile.enabled) continue;
    if (Array.isArray(profile.purposes) && profile.purposes.includes(purpose)) return profile;
  }
  return null;
}

/** 新增档案时的默认值：接口地址留空，其余给安全默认，减少用户填错 */
export function blankProfile(patch: Partial<ApiProfile> = {}): ApiProfile {
  const at = new Date().toISOString();
  const endpoint = splitEndpoint({ baseUrl: patch.baseUrl, path: patch.path });
  const purposes: ApiProfilePurpose[] = Array.isArray(patch.purposes)
    ? patch.purposes.filter(isPurpose)
    : ['chat'];
  return {
    id: text(patch.id) || newId(),
    name: text(patch.name) || '新模型接口',
    provider: text(patch.provider) || 'openai-compatible',
    baseUrl: endpoint.baseUrl,
    path: endpoint.path,
    model: text(patch.model),
    apiKey: text(patch.apiKey),
    headers: text(patch.headers),
    extra: text(patch.extra),
    compat: patch.compat === 'minimal' ? 'minimal' : 'openai',
    purposes: purposes.length ? [...new Set(purposes)] : ['chat'],
    enabled: Boolean(patch.enabled),
    createdAt: text(patch.createdAt) || at,
    updatedAt: at,
  };
}

/** 落盘前把档案收敛成可持久化形态：这里不做二次拆分，normalize 已保证 */
export function profileForSave(patch: Partial<ApiProfile> & { id?: string }): ApiProfile {
  return normalizeApiProfiles([{ ...blankProfile(patch), ...patch }])[0]
    ?? blankProfile(patch);
}
