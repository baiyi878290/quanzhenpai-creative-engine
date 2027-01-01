/**
 * 联网工具：web_search（检索）+ web_fetch（抓正文）
 *
 * 设计取舍：
 * 1. 两个工具都是只读能力，不写入 WRITE_TOOLS，只读模式（/plan 调研）也能用；
 * 2. 检索默认不依赖 Key：provider 未配置时走 DuckDuckGo HTML，配了
 *    tavily / brave / serper 才走对应官方接口（质量更好、限额更稳）；
 * 3. 抓取只接受 http/https，file: 等协议直接拒绝，避免代理读本地文件；
 * 4. 输出统一截断到 ctx.maxOutput，网页再大也不会一次撑爆上下文。
 */
import { truncate } from './types.js';
import type { AgentTool, ToolContext, WebSearchConfig } from './types.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/126.0.0.0 Safari/537.36 QuanFrame/1.0 (+https://quanzhenpai.local)';

/** 单次抓取最多读 4MB，超过部分直接丢，避免被大文件拖死 */
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 20000;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…',
  mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  middot: '·', times: '×', bindent: ' ', ensp: ' ', emsp: ' ',
};

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (all, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? all);
}

/** 粗略的 HTML → 纯文本：去掉脚本样式、块级标签转换行、压缩空白 */
export function htmlToText(html: string): { title: string; text: string } {
  const title = decodeEntities(
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim();
  let body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<template[\s\S]*?<\/template>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  body = body
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<h([1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  body = decodeEntities(body);
  return {
    title,
    text: body
      .replace(/[ \t\f\v\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  };
}

interface FetchResult {
  status: number;
  contentType: string;
  text: string;
  finalUrl: string;
}

async function fetchRaw(url: string, init: RequestInit = {}): Promise<FetchResult> {
  const response = await fetch(url, {
    redirect: 'follow',
    ...init,
    headers: {
      'user-agent': UA,
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
      ...(init.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const buffer = await response.arrayBuffer();
  const sliced = buffer.byteLength > MAX_BYTES ? buffer.slice(0, MAX_BYTES) : buffer;
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    text: new TextDecoder('utf-8').decode(sliced),
    finalUrl: response.url || url,
  };
}

function assertHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`不是合法 URL：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`只支持 http/https，当前协议 ${url.protocol} 被拒绝`);
  }
  return url;
}

/** 从页面里抽出可继续访问的链接，按出现顺序去重 */
function collectLinks(html: string, base: string, limit = 30): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /<a[^>]+href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let matched: RegExpExecArray | null;
  while ((matched = re.exec(html)) && out.length < limit) {
    const href = matched[1].trim();
    if (!href || href.startsWith('javascript:') || href.startsWith('mailto:')) continue;
    let abs: string;
    try {
      abs = new URL(href, base).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(abs) || seen.has(abs)) continue;
    const label = decodeEntities(matched[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!label) continue;
    seen.add(abs);
    out.push(`- ${label.slice(0, 80)} → ${abs}`);
  }
  return out;
}

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** 命中片段的长度上限：够判断"这句是不是我要的"，又不至于把结果列表撑成半个网页 */
const QUOTE_LIMIT = 200;

function nowIso(): string {
  return new Date().toISOString();
}

/** 中文/英文混排的一句话按"词"切：英文按空格，中文按连续汉字段，避免整句当关键词匹配不到 */
function queryTokens(query: string): string[] {
  const tokens = String(query ?? '')
    .split(/[\s,，、。;；:：!！?？"'“”()（）[\]【】]+/)
    .flatMap((part) => {
      const words = part.split(/\s+/).filter(Boolean);
      const cjk = part.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
      return [...words.filter((item) => item.length >= 2), ...cjk];
    })
    .filter((item) => item.length >= 2);
  return [...new Set(tokens)];
}

/**
 * 取"命中片段"：正文里包含查询词的一段，最多 QUOTE_LIMIT 字。
 * 拿不到就返回空字符串——宁可空着，也不能把不相关的句子当引用贴给用户（那是编造出处）。
 */
export function quoteFrom(text: string, query: string, limit = QUOTE_LIMIT): string {
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return '';
  const tokens = queryTokens(query);
  if (!tokens.length) return '';
  const lower = body.toLowerCase();
  let hit = -1;
  let hitToken = '';
  for (const token of tokens) {
    const index = lower.indexOf(token.toLowerCase());
    if (index >= 0 && (hit < 0 || index < hit)) {
      hit = index;
      hitToken = token;
    }
  }
  if (hit < 0) return '';
  // 片段以命中词为中心向前后各留一段，保证引用里能看到关键词本身
  const half = Math.floor((limit - hitToken.length) / 2);
  const start = Math.max(0, hit - half);
  const slice = body.slice(start, start + limit).trim();
  return start > 0 ? `…${slice}` : slice;
}

function resolveProvider(config?: WebSearchConfig): { provider: string; apiKey: string } {
  const envKey =
    process.env.TAVILY_API_KEY || process.env.BRAVE_API_KEY || process.env.SERPER_API_KEY || '';
  const configKey = String(config?.apiKey || '').trim();
  const apiKey = configKey || envKey;
  let provider = String(config?.provider || process.env.WEB_SEARCH_PROVIDER || '').trim().toLowerCase();
  if (!provider) {
    if (apiKey === String(process.env.BRAVE_API_KEY || '') && apiKey) provider = 'brave';
    else if (apiKey === String(process.env.SERPER_API_KEY || '') && apiKey) provider = 'serper';
    else if (apiKey) provider = 'tavily';
    else provider = 'bing';
  }
  if (provider !== 'bing' && provider !== 'duckduckgo' && !apiKey) provider = 'bing';
  return { provider, apiKey };
}

async function searchTavily(query: string, count: number, apiKey: string): Promise<SearchHit[]> {
  const data = await fetchRaw('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: count, search_depth: 'basic' }),
  }).then((res) => JSON.parse(res.text));
  return (data?.results ?? []).map((item: any) => ({
    title: String(item.title ?? ''),
    url: String(item.url ?? ''),
    snippet: String(item.content ?? ''),
  }));
}

async function searchBrave(query: string, count: number, apiKey: string): Promise<SearchHit[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`;
  const res = await fetchRaw(url, { headers: { 'x-subscription-token': apiKey, accept: 'application/json' } });
  const data = JSON.parse(res.text);
  return (data?.web?.results ?? []).map((item: any) => ({
    title: String(item.title ?? ''),
    url: String(item.url ?? ''),
    snippet: String(item.description ?? ''),
  }));
}

async function searchSerper(query: string, count: number, apiKey: string): Promise<SearchHit[]> {
  const res = await fetchRaw('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ q: query, num: count }),
  });
  const data = JSON.parse(res.text);
  return (data?.organic ?? []).map((item: any) => ({
    title: String(item.title ?? ''),
    url: String(item.link ?? ''),
    snippet: String(item.snippet ?? ''),
  }));
}

/** 无 Key 兜底一：Bing 网页版（国内可直连），解析 b_algo 结果块 */
async function searchBing(query: string, count: number): Promise<SearchHit[]> {
  const res = await fetchRaw(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN`);
  const hits: SearchHit[] = [];
  const blocks = res.text.split(/<li class="b_algo"/i);
  for (const block of blocks.slice(1)) {
    const link = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const href = decodeEntities(link[1]);
    const title = htmlToText(link[2]).text.replace(/\s+/g, ' ').trim();
    const snippetRaw = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetRaw ? htmlToText(snippetRaw[1]).text.replace(/\s+/g, ' ').trim() : '';
    if (!title || !/^https?:/i.test(href)) continue;
    hits.push({ title, url: href, snippet });
    if (hits.length >= count) break;
  }
  return hits;
}

/** 无 Key 兜底二：DuckDuckGo HTML 版（部分网络不可达，放在 Bing 之后） */
async function searchDuckDuckGo(query: string, count: number): Promise<SearchHit[]> {
  const res = await fetchRaw(`https://duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=cn-zh`);
  const hits: SearchHit[] = [];
  const blocks = res.text.split(/<div[^>]+class="[^"]*result__body[^"]*"/i);
  for (const block of blocks.slice(1)) {
    const link = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    let href = decodeEntities(link[1]);
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    const title = htmlToText(link[2]).text.replace(/\s+/g, ' ').trim();
    const snippetRaw = block.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    const snippet = snippetRaw ? htmlToText(snippetRaw[1]).text.replace(/\s+/g, ' ').trim() : '';
    if (!title || !/^https?:/i.test(href)) continue;
    hits.push({ title, url: href, snippet });
    if (hits.length >= count) break;
  }
  return hits;
}

/** 免 Key 检索：先用配置指定的免费引擎，拿不到结果再换另一个 */
async function searchFree(provider: string, query: string, count: number): Promise<{ provider: string; hits: SearchHit[] }> {
  const order = provider === 'duckduckgo' ? ['duckduckgo', 'bing'] : ['bing', 'duckduckgo'];
  const errors: string[] = [];
  for (const engine of order) {
    try {
      const hits = engine === 'bing' ? await searchBing(query, count) : await searchDuckDuckGo(query, count);
      if (hits.length > 0) return { provider: engine, hits };
      errors.push(`${engine} 无结果`);
    } catch (error) {
      errors.push(`${engine}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(errors.join('；'));
}

export const webSearchTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        '联网检索：输入关键词，返回标题 + 链接 + 命中片段 + 抓取时间（每条都带 url/fetchedAt/quote）。'
        + '需要查资料、找参考、确认时效信息时用它；拿到链接后可用 web_fetch 读正文。'
        + '未配置检索 Key 时依次走 Bing / DuckDuckGo。'
        + '回答里涉及这些外部事实时必须带出处链接与抓取时间，quote 为空说明没找到包含查询词的原文，不要自己补写引用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词，可带站点限定，如「Kling 4.5 官方文档」' },
          count: { type: 'number', description: '返回条数，默认 5，最多 10' },
        },
        required: ['query'],
      },
    },
  },
  async run(args, ctx: ToolContext) {
    const query = String(args.query ?? '').trim();
    if (!query) throw new Error('query 不能为空');
    const count = Math.min(Math.max(Number(args.count ?? 5) || 5, 1), 10);
    const { provider, apiKey } = resolveProvider(ctx.web);
    let hits: SearchHit[];
    let engine = provider;
    try {
      if (provider === 'tavily') hits = await searchTavily(query, count, apiKey);
      else if (provider === 'brave') hits = await searchBrave(query, count, apiKey);
      else if (provider === 'serper') hits = await searchSerper(query, count, apiKey);
      else {
        const free = await searchFree(provider, query, count);
        engine = free.provider;
        hits = free.hits;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `检索失败（${engine}）：${reason}。可检查网络，或配置 tavily/brave/serper 的 Key 提高稳定性`,
      );
    }
    if (hits.length === 0) return `没有检索到结果（引擎 ${engine}，关键词「${query}」）`;
    const fetchedAt = nowIso();
    const lines = [`引擎：${engine}　关键词：${query}　条数：${hits.length}　抓取时间：${fetchedAt}`, ''];
    hits.forEach((hit, index) => {
      // 每条结果都必须能独立成为一处出处：标题 + URL + 抓取时间 + 命中片段
      const quote = quoteFrom(`${hit.title}\n${hit.snippet}`, query);
      lines.push(`${index + 1}. ${hit.title}`);
      lines.push(`   url: ${hit.url}`);
      lines.push(`   fetchedAt: ${fetchedAt}`);
      lines.push(`   quote: ${quote || '（无命中片段）'}`);
    });
    lines.push('', '提示：用 web_fetch 读其中某条链接的正文；回答涉及外部事实时，必须带上 url 与 fetchedAt。');
    return truncate(lines.join('\n'), Math.min(ctx.maxOutput, 12000));
  },
};

export const webFetchTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'web_fetch',
      description:
        '抓取网页正文并转成纯文本（去脚本样式），返回标题/URL/抓取时间/命中片段（title/url/fetchedAt/quote）。'
        + '用于读文档、文章、API 说明；需要继续跟进页面里的链接时带 links=true 一并返回链接列表。'
        + '要看这一页是否回答了某个问题，把问题关键词放进 query，quote 会取正文里包含它的那一段（找不到就为空，不会编造）。'
        + '引用这一页的内容时，必须带上这里的 URL 与抓取时间。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要抓取的 http/https 链接' },
          maxChars: { type: 'number', description: '正文最多返回多少字符，默认 8000，最大 30000' },
          links: { type: 'boolean', description: '是否同时返回页面内链接列表，默认 false' },
          query: { type: 'string', description: '可选：要核对的查询词，用于取命中片段（quote）' },
        },
        required: ['url'],
      },
    },
  },
  async run(args, ctx: ToolContext) {
    const target = assertHttpUrl(String(args.url ?? '').trim());
    const maxChars = Math.min(Math.max(Number(args.maxChars ?? 8000) || 8000, 500), 30000);
    const wantLinks = Boolean(args.links);
    const query = String(args.query ?? '').trim();
    const fetchedAt = nowIso();
    let res: FetchResult;
    try {
      res = await fetchRaw(target.toString());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`抓取失败：${reason}（${target.toString()}）`);
    }
    if (res.status >= 400) {
      throw new Error(`抓取失败：HTTP ${res.status}（${res.finalUrl}）`);
    }
    const isHtml = /html|xml/i.test(res.contentType) || /^\s*</.test(res.text.slice(0, 200));
    const parsed = isHtml ? htmlToText(res.text) : { title: '', text: res.text.trim() };
    // quote 只在给了 query 时才有意义：没给查询词就留空，不拿正文首段冒充"命中片段"
    const quote = query ? quoteFrom(parsed.text, query) : '';
    const head = [
      parsed.title ? `标题：${parsed.title}` : '标题：（无）',
      `URL：${res.finalUrl}`,
      `fetchedAt：${fetchedAt}`,
      `quote：${quote || (query ? '（正文里没有包含查询词的片段）' : '（未提供 query，未取命中片段）')}`,
      `状态：${res.status}　类型：${res.contentType || '未知'}`,
    ].join('\n');
    const body = parsed.text.slice(0, maxChars);
    const parts = [head, '', '--- 正文 ---', body || '（空）'];
    if (body.length < parsed.text.length) {
      parts.push('', `（正文已截断，原文 ${parsed.text.length} 字符，可用 maxChars 提高上限）`);
    }
    if (wantLinks && isHtml) {
      const links = collectLinks(res.text, res.finalUrl);
      if (links.length > 0) parts.push('', '--- 页面链接 ---', ...links);
    }
    return truncate(parts.join('\n'), ctx.maxOutput);
  },
};
