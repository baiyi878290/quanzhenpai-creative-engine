/**
 * 专家团注入缓存（C4）
 *
 * 问题：同一轮文本在「编排拆解 → 每步执行 → 校验补跑」里会被反复送进 runtime，
 * 每次都要重新判岗位、重新拼岗位块、重新读知识库路由表；同一会话里同一个岗位的多轮提问
 * 也会把同一段岗位块反复拼一遍。判据没变，算出来的字也一样。
 *
 * 设计：
 * - **两级键**：路由结果按「会话 + 文本」（同文本重跑才命中）；注入块按「包 + 层级 + 岗位」
 *   （同岗位多轮命中，与文本无关）；
 * - **失效靠键**：包换版本/换根目录 → 键自然不同，不需要手动清；会话删除时 `clearSession`；
 * - **有界**：最多留 `maxEntries` 条，超了淘汰最久未用的，长期使用不会越攒越多；
 * - 只缓存纯函数结果（字符串/判据对象），不缓存任何带状态的东西（如工具实例、审批）。
 */
export interface InjectCacheStats {
  hits: number;
  misses: number;
  entries: number;
}

interface Entry<T> {
  value: T;
  /** 单调递增的访问序号，用来做 LRU 淘汰 */
  used: number;
}

export class InjectCache {
  private readonly entries = new Map<string, Entry<unknown>>();
  private tick = 0;
  private hits = 0;
  private misses = 0;

  constructor(private readonly maxEntries = 64) {}

  private get<T>(key: string): T | null {
    const hit = this.entries.get(key);
    if (!hit) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    this.tick += 1;
    hit.used = this.tick;
    return hit.value as T;
  }

  private set(key: string, value: unknown): void {
    this.tick += 1;
    this.entries.set(key, { value, used: this.tick });
    while (this.entries.size > Math.max(1, this.maxEntries)) {
      let oldestKey = '';
      let oldest = Infinity;
      this.entries.forEach((entry, entryKey) => {
        if (entry.used < oldest) {
          oldest = entry.used;
          oldestKey = entryKey;
        }
      });
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
    }
  }

  /** 会话 + 包 + 文本：同一段话被重跑（编排/补校验）时直接命中；换包自然失效 */
  route<T>(sessionId: string, packKey: string, text: string, build: () => T): T {
    const key = `route|${sessionId}|${packKey}|${text}`;
    const hit = this.get<T>(key);
    if (hit !== null) return hit;
    const value = build();
    this.set(key, value);
    return value;
  }

  /** 知识库预读：同一会话里同一段话重跑时不必再解析路由表 */
  prefetch<T>(sessionId: string, packKey: string, text: string, build: () => T): T {
    const key = `prefetch|${sessionId}|${packKey}|${text}`;
    const hit = this.get<T>(key);
    if (hit !== null) return hit;
    const value = build();
    this.set(key, value);
    return value;
  }

  /** 注入块：包 + 层级 + 岗位，同岗位多轮复用（与用户原话无关） */
  block<T>(packKey: string, level: number, roleId: string, build: () => T): T {
    const key = `block|${packKey}|${level}|${roleId || '-'}`;
    const hit = this.get<T>(key);
    if (hit !== null) return hit;
    const value = build();
    this.set(key, value);
    return value;
  }

  /** 会话结束/删除时清掉它的路由与预读，避免长会话列表把缓存撑满 */
  clearSession(sessionId: string): number {
    let removed = 0;
    [...this.entries.keys()].forEach((key) => {
      // 键形如 route|<sessionId>|... 或 prefetch|<sessionId>|...
      if (key.startsWith(`route|${sessionId}|`) || key.startsWith(`prefetch|${sessionId}|`)) {
        this.entries.delete(key);
        removed += 1;
      }
    });
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
    this.tick = 0;
  }

  stats(): InjectCacheStats {
    return { hits: this.hits, misses: this.misses, entries: this.entries.size };
  }
}

/** 包的缓存键：换包（版本/根目录变化）就是另一套注入，不许串用 */
export function packCacheKey(pack: { root?: string; version?: string } | null | undefined): string {
  if (!pack) return '-';
  return `${pack.root || '-'}@${pack.version || '-'}`;
}
