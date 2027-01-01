/**
 * 能力注册表：把「模型想做的事」和「本机真能做的事」解耦。
 *
 * 为什么不直接把能力写成工具：同一个意图往往有多档实现（无损 / 重编码 / 只做诊断），
 * 写成一堆工具会让模型自己挑，挑错就整轮失败。这里注册成「能力 + 兜底链」，
 * 主档失败自动降级到低配实现，只有全链失败才把结构化错误交给模型，
 * 工具层只负责翻译参数与渲染结果（见 src/tools/media.ts）。
 *
 * 与 agent.ts 的关系：注册表不挂进工具列表，模型看不到 registry 里的每个 id，
 * 只看到 tools/*.ts 里那几个工具；因此新增能力不需要动提示词预算。
 */

export interface CapError {
  code: string;
  /** 给模型/用户看的下一步建议：失败后该做什么，而不是只报一句「失败」 */
  hint: string;
  /** 已经试过的能力 id（含降级链），便于排查到底卡在哪一档 */
  tried: string[];
}

export interface CapResult {
  ok: boolean;
  data?: unknown;
  error?: CapError;
}

/** 主进程 IPC 桥的返回是 JSON 文本（Electron IPC 只传可序列化值，字符串最稳） */
export interface CapabilityContext {
  /** 项目工作区绝对路径：所有写产物都收口在它下面 */
  root: string;
  signal?: AbortSignal;
  /** 音视频桥：desktop/main.ts 注入，CLI 下没有，媒体能力会如实报「没有接入」 */
  mediaKit?: (payload: Record<string, unknown>) => Promise<string>;
  /** 工程解析/交付桥：同样由主进程注入，CLI 下没有 */
  editKit?: (payload: Record<string, unknown>) => Promise<string>;
  /** 通知桥：主进程序列化一条 notice（界面事件 + 系统通知） */
  notify?: (payload: Record<string, unknown>) => Promise<string>;
}

export interface Capability {
  /** 点分小写 id，如 media.probe */
  id: string;
  /** 给用户看的中文名 */
  title: string;
  /** 给模型看的一句话：什么时候该用这条能力 */
  when: string;
  /** 1 原生工具 2 IPC/本机能力 3 MCP/外部 */
  tier: 1 | 2 | 3;
  /** 依赖（如 ffmpeg），缺失时不影响注册，只在执行时返回可读错误 */
  requires?: string[];
  /** 单档超时：超时按失败处理，交给 fallbacks 降级 */
  timeoutMs?: number;
  run(args: Record<string, any>, ctx: CapabilityContext): Promise<CapResult>;
  /** 失败后按序尝试的能力 id；最后一档通常指向诊断能力（media.probe） */
  fallbacks?: string[];
}

export interface CapabilityMeta {
  id: string;
  title: string;
  when: string;
  tier: 1 | 2 | 3;
  requires: string[];
  fallbacks: string[];
}

const registry = new Map<string, Capability>();

/** 注册一条能力：同 id 覆盖，便于热更新或测试里替换实现 */
export function registerCapability(capability: Capability): Capability {
  if (!capability?.id || !/^[a-z0-9_.]+$/.test(capability.id)) {
    throw new Error(`能力 id 需为小写点分形式：${String(capability?.id)}`);
  }
  if (typeof capability.run !== 'function') throw new Error(`能力 ${capability.id} 缺少 run`);
  registry.set(capability.id, capability);
  return capability;
}

export function getCapability(id: string): Capability | null {
  return registry.get(id) ?? null;
}

/** 只暴露元信息：给文档、诊断和工具描述用，避免外部拿到 run 直接绕过兜底链 */
export function listCapabilities(filter?: { tier?: 1 | 2 | 3 }): CapabilityMeta[] {
  return [...registry.values()]
    .filter((item) => (filter?.tier ? item.tier === filter.tier : true))
    .map((item) => ({
      id: item.id,
      title: item.title,
      when: item.when,
      tier: item.tier,
      requires: item.requires ?? [],
      fallbacks: item.fallbacks ?? [],
    }));
}

/** 一行一条的能力清单，用于错误提示与调试输出 */
export function describeCapabilities(): string {
  return listCapabilities()
    .map((item) => `${item.id}（${item.title}，T${item.tier}${item.requires.length ? `，需 ${item.requires.join('/')}` : ''}）`)
    .join('\n');
}

/**
 * 超时闸门：没有它，一次卡住的 ffmpeg 会把整轮对话挂死，
 * 也让 fallbacks 永远等不到执行。定时器 unref，避免拖住进程退出。
 */
function withTimeout<T>(work: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`能力超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 执行能力：主档失败 → fallbacks 逐个再试（可多跳，带环路保护）。
 * 返回统一结构 {ok, data?, error?:{code,hint,tried}}；成功时 data 里补 via/tried，
 * 让调用方知道这次究竟是主档还是降级档跑出来的。
 */
export async function runCapability(
  id: string,
  args: Record<string, any>,
  ctx: CapabilityContext,
): Promise<CapResult> {
  const tried: string[] = [];
  const entry = registry.get(id);
  if (!entry) {
    return {
      ok: false,
      error: {
        code: 'unknown_capability',
        hint: `没有注册名为 ${id} 的能力。可用能力：\n${describeCapabilities()}`,
        tried,
      },
    };
  }

  const visited = new Set<string>();
  let cursor: Capability | undefined = entry;
  const failures: { id: string; code: string; hint: string }[] = [];
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    tried.push(cursor.id);
    let result: CapResult;
    try {
      result = await withTimeout(cursor.run(args, ctx), cursor.timeoutMs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result = {
        ok: false,
        error: { code: 'exception', hint: `${cursor.id} 执行异常：${message}`, tried: [] },
      };
    }
    if (result?.ok) {
      const payload = result.data;
      const data = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? { ...(payload as Record<string, unknown>), via: cursor.id, tried }
        : { value: payload, via: cursor.id, tried };
      return { ok: true, data };
    }
    // 记下每一档的失败原因：最后一档往往是诊断能力，它的报错不能盖住真正的根因
    failures.push({
      id: cursor.id,
      code: result?.error?.code || 'failed',
      hint: result?.error?.hint || '未知原因',
    });
    cursor = (cursor.fallbacks ?? []).map((next) => registry.get(next)).find((item): item is Capability => Boolean(item));
  }

  // 对外报第一次失败的原因（根因），再附一行降级轨迹，模型才知道「已经试过什么、下一步该做啥」
  const first = failures[0] ?? { id, code: 'failed', hint: '未知原因' };
  const rest = failures.slice(1);
  const hint = rest.length
    ? `${first.hint}（降级也失败：${rest.map((item) => `${item.id}→${item.code}`).join('、')}）`
    : first.hint;
  return { ok: false, error: { code: first.code, hint, tried } };
}
